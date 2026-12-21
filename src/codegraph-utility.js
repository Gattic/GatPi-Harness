"use strict";

const { contextSessionKind } = require("./extension-telemetry.js");

const CODEGRAPH_QUERY_TRIGGER = "codegraph-query-intent";
// Reviewed fixed trigger for interactive graph questions. A bare mention of
// the CodeGraph extension or its plan docs is discussion, not a graph query;
// require explicit query wording or a CodeGraph tool name. Only the derived
// category is persisted; prompt text never enters telemetry.
const CODEGRAPH_QUERY_INTENT_PATTERN = /\b(?:codegraph_(?:query|search|context|affected)|(?:use|using|run|call|query|search|with|via)\s+(?:the\s+)?codegraph\b|codegraph\s+(?:query|search)\b|dependency graph|affected tests?|symbol graph|which tests?|test files? (?:for|covering)|callers? of|callees? of|call graph|references? to|definitions? of|dependencies of)\b/i;
const GRAPH_RESULT_TOOLS = new Set(["codegraph_query", "codegraph_context", "codegraph_affected"]);
const LEXICAL_LOOKUP_TOOLS = new Set(["grep", "find"]);

function codegraphQueryQuestion(text) {
  return CODEGRAPH_QUERY_INTENT_PATTERN.test(String(text || ""));
}

/** Whether a tool result actually used the graph rather than a lexical fallback. */
function graphResultUsed(toolName, input = {}, details = {}, isError = false) {
  if (isError) return false;
  if (GRAPH_RESULT_TOOLS.has(toolName)) return !details?.degradation;
  if (toolName !== "code_context") return false;
  const operation = String(input?.operation || "repoMap");
  if (operation === "repoMap") {
    const row = (details?.providerDiagnostics || []).find((item) => item?.provider === "codegraph");
    return Boolean(row && Number(row.requests) > 0 && Number(row.degradedRequests) === 0 && row.gatingSafe === true);
  }
  if (operation === "changeImpact") return details?.providers?.codegraph?.ok === true && details.providers.codegraph.freshness?.stale !== true;
  if (operation === "symbolRelations") return details?.provider === "codegraph" && !details?.degradation;
  return false;
}

/** A repeated lexical search for the same question after a graph result. */
function duplicateLexicalLookup(toolName, input = {}) {
  if (LEXICAL_LOOKUP_TOOLS.has(toolName)) return true;
  return toolName === "code_context" && String(input?.operation || "repoMap") === "search";
}

function freshIndexFor(adapter, ctx) {
  let assessment;
  try { assessment = adapter.eligibility(ctx, {}); } catch { return null; }
  if (!assessment?.eligible || !assessment?.initialized) return null;
  let freshness;
  try { freshness = adapter.freshness(assessment.root); } catch { return null; }
  if (!freshness || freshness.freshness !== "fresh" || freshness.stale === true) return null;
  return { root: assessment.root };
}

function sessionId(ctx) {
  try { return String(ctx?.sessionManager?.getSessionId?.() || ""); } catch { return ""; }
}

function sessionKey(ctx) {
  return sessionId(ctx) || `cwd:${String(ctx?.cwd || "")}`;
}

/**
 * Track trigger-eligible CodeGraph use per interactive session.
 *
 * The denominator is a graph question asked while the index is fresh. The
 * numerator is a graph result used without a subsequent duplicate lexical
 * lookup. Values and prompt text are never stored.
 */
function createCodegraphUtilityTracker({ adapter, emitOpportunity } = {}) {
  if (!adapter) throw new Error("codegraph utility tracker requires adapter");
  if (typeof emitOpportunity !== "function") throw new Error("codegraph utility tracker requires emitOpportunity");
  const pending = new Map();

  function utilityFor(row) {
    return !row.acted ? "unused" : row.duplicateLexical ? "duplicate-lexical" : "valued";
  }

  function emit(row, reason) {
    const utility = utilityFor(row);
    emitOpportunity({ ...row, utility, reason });
    return utility;
  }

  function flush(ctx, reason = "settled") {
    const key = sessionKey(ctx);
    const row = pending.get(key);
    if (!row) return null;
    pending.delete(key);
    return { ...row, utility: emit(row, reason), reason };
  }

  function input(event, ctx) {
    const key = sessionKey(ctx);
    if (pending.has(key)) flush(ctx, "superseded");
    if (event?.source !== "interactive" || event?.streamingBehavior || String(event?.text || "").trim().startsWith("/")) return false;
    if (!codegraphQueryQuestion(event?.text)) return false;
    const fresh = freshIndexFor(adapter, ctx);
    if (!fresh) return false;
    pending.set(key, { cwd: fresh.root, root: fresh.root, sessionId: sessionId(ctx), sessionKind: contextSessionKind(ctx), acted: false, duplicateLexical: false });
    return true;
  }

  function observeTool({ toolName, input: toolInput, details, isError } = {}, ctx, isResult) {
    const row = pending.get(sessionKey(ctx));
    if (!row) return false;
    if (isResult && graphResultUsed(toolName, toolInput || {}, details || {}, isError === true)) {
      row.acted = true;
      return true;
    }
    if (row.acted && duplicateLexicalLookup(toolName, toolInput || {})) {
      row.duplicateLexical = true;
      return true;
    }
    return false;
  }

  function toolCall(event, ctx) {
    return observeTool({ toolName: event?.toolName || event?.name, input: event?.input || event?.args || {}, details: null, isError: false }, ctx, false);
  }

  function toolResult(event, ctx, pre = null) {
    return observeTool({
      toolName: event?.toolName || event?.name || pre?.toolName,
      input: event?.input || event?.args || pre?.input || {},
      details: event?.details || event?.result?.details || {},
      isError: event?.isError === true || Boolean(event?.error),
    }, ctx, true);
  }

  function settle(ctx) {
    if (typeof ctx?.isIdle === "function" && !ctx.isIdle()) return null;
    if (typeof ctx?.hasPendingMessages === "function" && ctx.hasPendingMessages()) return null;
    return flush(ctx, "settled");
  }

  function reset() { pending.clear(); }

  function shutdown(ctx) {
    if (ctx) {
      const flushed = flush(ctx, "shutdown");
      if (flushed) return 1;
    }
    const rows = Array.from(pending.values());
    pending.clear();
    for (const row of rows) emit(row, "shutdown");
    return rows.length;
  }

  return { input, toolCall, toolResult, settle, shutdown, flush, reset, pending };
}

module.exports = {
  CODEGRAPH_QUERY_TRIGGER,
  CODEGRAPH_QUERY_INTENT_PATTERN,
  codegraphQueryQuestion,
  duplicateLexicalLookup,
  graphResultUsed,
  freshIndexFor,
  createCodegraphUtilityTracker,
};
