import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { Type } from "typebox";
import { createRequire } from "node:module";
import { fileURLToPath } from "node:url";
import { dirname, join, resolve } from "node:path";

const require = createRequire(import.meta.url);
const { workspaceFields, workspaceTool } = require("../../../src/project-scope.js");
const LIB_ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "..", "..", "..");
const {
  createCodegraphAdapter,
  parseCliArgs,
} = require(join(LIB_ROOT, "src", "codegraph-adapter.js"));
const {
  notify,
  createExtensionTelemetry,
  contextSessionKind,
} = require(join(LIB_ROOT, "src", "pi-extension-kit.js"));
const { createCodegraphUtilityTracker } = require(join(LIB_ROOT, "src", "codegraph-utility.js"));
const { sourceFingerprintForFile } = require(join(LIB_ROOT, "src", "extension-telemetry.js"));

// Env knobs are parsed in src/codegraph-adapter.js: process.env.PI_CODEGRAPH process.env.PI_CODEGRAPH_BIN process.env.PI_CODEGRAPH_TIMEOUT_MS process.env.PI_CODEGRAPH_MAX_BUFFER process.env.PI_CODEGRAPH_MAX_LINES process.env.PI_CODEGRAPH_MAX_BYTES process.env.PI_CODEGRAPH_ALLOW_OUTSIDE process.env.PI_CODEGRAPH_AUTO_SYNC process.env.PI_CODEGRAPH_AUTO_SYNC_DEBOUNCE_MS process.env.PI_CODEGRAPH_AUTO_SYNC_MAX_PER_SESSION process.env.PI_CODEGRAPH_AUTO_INIT process.env.PI_CODEGRAPH_AUTO_INIT_MAX_FILES process.env.PI_CODEGRAPH_AUTO_INIT_MAX_DB_BYTES process.env.PI_CODEGRAPH_AUTO_INIT_TIMEOUT_MS process.env.PI_CODEGRAPH_AUTO_INIT_FAILURE_TTL_MS process.env.PI_CODEGRAPH_HOOK_TIMEOUT_MS process.env.PI_CODEGRAPH_ADVISORY process.env.PI_CODEGRAPH_ADVISORY_TIMEOUT_MS
const adapter = createCodegraphAdapter();
const ENABLED = adapter.config.enabled;
const EXTENSION_VERSION = "codegraph-2026-12-08.1";
const SOURCE_FILE = fileURLToPath(import.meta.url);
const SOURCE_FINGERPRINT = sourceFingerprintForFile(SOURCE_FILE);

const PathField = Type.Optional(Type.String({ description: "Project path. Defaults to the current Pi working directory. By default this must stay inside cwd; set PI_CODEGRAPH_ALLOW_OUTSIDE=1 to override." }));
const TimeoutField = Type.Optional(Type.Number({ description: "Command timeout in milliseconds." }));
const VerboseField = Type.Optional(Type.Boolean({ description: "Return the raw provider output instead of the bounded retrieval view." }));
const BudgetField = Type.Optional(Type.Number({ description: "Token budget for the model-facing retrieval view." }));
const LinesField = Type.Optional(Type.Number({ description: "Maximum model-facing report lines." }));

async function notifyResult(ctx: any, promise: Promise<any>) {
  try {
    const result = await promise;
    const text = result.content?.[0]?.text || JSON.stringify(result.details, null, 2);
    notify(ctx, text, "info");
  } catch (e: any) {
    notify(ctx, String(e?.message || e), "error");
  }
}
function describeEnsureIndex(result: any) {
  if (result.action !== "init") {
    if (result.reason === "already-initialized") return `CodeGraph index already present for ${result.root}.`;
    return `CodeGraph init skipped (${result.reason})${result.eligibility?.root ? ` for ${result.eligibility.root}` : ""}.`;
  }
  if (result.ok) return `CodeGraph index built for ${result.root} in ${result.durationMs}ms.`;
  return `CodeGraph init failed for ${result.root}: ${result.error?.message || result.reason}`;
}
function describePrune(report: any) {
  if (!report.candidates.length) return `No orphaned CodeGraph indexes under ${report.root}.`;
  const lines = [`Orphaned CodeGraph indexes under ${report.root} (${report.totalBytes} bytes):`];
  for (const candidate of report.candidates) lines.push(`- ${candidate.path} (${candidate.reason}, ${candidate.databaseBytes} bytes)`);
  if (!report.applied) lines.push("", "Reporting only. Re-run with --apply to remove these index directories.");
  else lines.push("", `Removed: ${report.removed.map((entry: any) => (typeof entry === "string" ? entry : entry.path)).join(", ") || "none"}`);
  return lines.join("\n");
}

export default function codegraphExtension(pi: ExtensionAPI) {
  pi = require("../../../src/pi-extension-kit.js").instrumentExtensionCommands(pi, { extension: "codegraph", version: EXTENSION_VERSION }) as ExtensionAPI;
  if (!ENABLED) return;

  const pending = new Map<string, any>();
  const autoSyncTimers = new Map<string, ReturnType<typeof setTimeout>>();
  const autoInitTimers = new Map<string, ReturnType<typeof setTimeout>>();
  const autoInitInFlight = new Set<string>();
  const syncCounts = new Map<string, number>();
  let sessionTimer: ReturnType<typeof setTimeout> | null = null;
  const utility = createCodegraphUtilityTracker({
    adapter,
    emitOpportunity: (row: any) => {
      try {
        const telemetry = createExtensionTelemetry({ cwd: row.root || row.cwd, extension: "codegraph", version: EXTENSION_VERSION, sourceFingerprint: SOURCE_FINGERPRINT });
        telemetry.opportunity("codegraph-query-intent", "eligible", row.acted === true, "unknown", "not-applicable", row.sessionKind, telemetry.sessionToken(row.sessionId), row.utility);
      } catch {}
    },
  });

  function sessionId(ctx: any) { try { return String(ctx?.sessionManager?.getSessionId?.() || ""); } catch { return ""; } }
  function record(ctx: any, feature: string, action: string, input: any = {}, projectPath = ctx.cwd) {
    try {
      // Telemetry belongs to the project being indexed, not to a session
      // subdirectory: writing it under ctx.cwd could create .pi/ in a source tree.
      const telemetry = createExtensionTelemetry({ cwd: projectPath, extension: "codegraph", version: EXTENSION_VERSION });
      telemetry.featureSignal(feature, action, { sessionKind: contextSessionKind(ctx), sessionToken: telemetry.sessionToken(sessionId(ctx)), ...input });
    } catch {}
  }

  // Debounced, quiet sync: `codegraph sync -q` exists for background maintenance,
  // and the per-session cap stops a churny session from syncing on every edit.
  function scheduleAutoSync(projectPath: string, trigger: string, ctx: any) {
    if (!adapter.config.autoSync) return;
    if ((syncCounts.get(projectPath) || 0) >= adapter.config.autoSyncMaxPerSession) {
      record(ctx, "codegraph-sync", "bypassed", { reason: "session-cap", trigger }, projectPath);
      return;
    }
    const previous = autoSyncTimers.get(projectPath);
    if (previous) clearTimeout(previous);
    autoSyncTimers.set(projectPath, setTimeout(async () => {
      autoSyncTimers.delete(projectPath);
      syncCounts.set(projectPath, (syncCounts.get(projectPath) || 0) + 1);
      try {
        await adapter.sync({ cwd: projectPath }, { path: projectPath, quiet: true, trigger });
        record(ctx, "codegraph-sync", "settled", { reason: trigger, outcome: "succeeded" }, projectPath);
      } catch (e: any) {
        try { adapter.recordCodegraphError(projectPath, "auto-sync", e); } catch {}
        record(ctx, "codegraph-sync", "error", { reason: String(e?.code || "command-failed"), trigger, outcome: "infrastructure-failed" }, projectPath);
      }
    }, adapter.config.autoSyncDebounceMs));
  }

  function scheduleAutoInit(projectPath: string, ctx: any) {
    if (autoInitTimers.has(projectPath) || autoInitInFlight.has(projectPath)) return;
    autoInitTimers.set(projectPath, setTimeout(async () => {
      autoInitTimers.delete(projectPath);
      autoInitInFlight.add(projectPath);
      try {
        const result = await adapter.ensureIndex(ctx, {});
        if (result.action === "init") {
          record(ctx, "codegraph-init", result.ok ? "settled" : "error", {
            reason: result.ok ? "auto-init" : String(result.error?.code || result.reason),
            outcome: result.ok ? "succeeded" : "infrastructure-failed",
            durationMs: result.durationMs || 0,
          }, projectPath);
          notify(ctx, describeEnsureIndex(result), result.ok ? "info" : "warning");
        } else {
          record(ctx, "codegraph-init", "bypassed", { reason: result.reason, outcome: "not-applicable" }, projectPath);
        }
      } finally {
        autoInitInFlight.delete(projectPath);
      }
    }, 0));
  }

  // Session-start work runs behind a timer so the hook itself never waits on
  // git, the index, or the CodeGraph CLI.
  function ensureIndexAndSync(ctx: any) {
    let assessment: any;
    try { assessment = adapter.eligibility(ctx, {}); }
    catch (error: any) {
      try { adapter.recordAutoInit(ctx.cwd, { outcome: "skipped", reason: `eligibility-error:${error?.code || "unknown"}` }); } catch {}
      record(ctx, "codegraph-init", "error", { reason: "eligibility-error", outcome: "infrastructure-failed" });
      return;
    }
    if (!assessment.eligible) {
      try { adapter.recordAutoInit(ctx.cwd, { outcome: "skipped", reason: assessment.reason, root: assessment.root, trackedFiles: assessment.trackedFiles }); } catch {}
      record(ctx, "codegraph-init", "bypassed", { reason: assessment.reason, outcome: "not-applicable" }, assessment.root || ctx.cwd);
      return;
    }
    if (!assessment.initialized) {
      if (!adapter.config.autoInit) {
        try { adapter.recordAutoInit(assessment.root, { outcome: "skipped", reason: "auto-init-disabled", trackedFiles: assessment.trackedFiles }); } catch {}
        record(ctx, "codegraph-init", "bypassed", { reason: "auto-init-disabled", outcome: "not-applicable" }, assessment.root);
        return;
      }
      scheduleAutoInit(assessment.root, ctx);
      return;
    }
    if (adapter.freshness(assessment.root).stale) scheduleAutoSync(assessment.root, "session-start", ctx);
  }

  pi.on("session_start" as any, async (_event: any, ctx: any) => {
    syncCounts.clear();
    utility.reset();
    if (sessionTimer) clearTimeout(sessionTimer);
    sessionTimer = setTimeout(() => { sessionTimer = null; ensureIndexAndSync(ctx); }, 0);
  });
  pi.on("input" as any, (event: any, ctx: any) => { utility.input(event, ctx); });
  pi.on("tool_call" as any, async (event: any, ctx: any) => {
    const toolName = event.toolName || event.name;
    const input = event.input || event.args || {};
    utility.toolCall({ toolName, input }, ctx);
    pending.set(event.toolCallId, { toolName, input, cwd: ctx.cwd, snapshot: await adapter.toolMutationSnapshot(ctx.cwd, toolName, input) });
  });
  pi.on("tool_result" as any, async (event: any, ctx: any) => {
    const pre = pending.get(event.toolCallId);
    pending.delete(event.toolCallId);
    const details: any = event.details || {};
    const toolName = pre?.toolName || event.toolName || event.name || "";
    utility.toolResult({ toolName, input: pre?.input || event.input || event.args || {}, details, isError: event.isError === true || Boolean(event.error) }, ctx, pre);
    // Every degraded graph result is counted so the portfolio can tell "no
    // opportunity" apart from "opportunity that could not be served".
    if (details.degradation && /^codegraph_/.test(toolName)) {
      const operation = toolName.replace(/^codegraph_/, "");
      const code = String(details.degradation.code || "unknown").replace(/[^A-Za-z0-9_.:+-]/g, "-");
      const indexed = details.indexFootprint?.initialized;
      // The telemetry schema keeps a fixed field set, so the operation, code and
      // index state travel in the reason and tool fields.
      record(ctx, "codegraph-degraded", "observed", {
        tool: toolName,
        reason: `${operation}:${code}:indexed-${indexed === true ? "yes" : indexed === false ? "no" : "unknown"}`,
        outcome: "infrastructure-failed",
      }, pre?.cwd || ctx.cwd);
    }
    if (!pre || !pre.snapshot.size) return;
    const after = await adapter.toolMutationSnapshot(pre.cwd, pre.toolName, pre.input);
    const mark = adapter.shouldMarkStaleFromTool(pre.toolName, pre.input, event.details);
    for (const { projectPath, changedFiles } of adapter.changedMutationProjects(pre.snapshot, after)) {
      adapter.recordMutation(projectPath, { source: "tool_result", toolName: pre.toolName, reason: mark.reason || `CodeGraph may be stale after ${pre.toolName}`, changedFiles });
      scheduleAutoSync(projectPath, "tool-result", ctx);
    }
  });
  pi.on("tool_execution_end" as any, (event: any, ctx: any) => {
    const result = event?.result || {};
    utility.toolResult({ toolName: event?.toolName || event?.name, input: event?.args || event?.input || {}, details: result?.details || event?.details || {}, isError: event?.isError === true || Boolean(event?.error) }, ctx);
  });
  pi.on("agent_settled" as any, (_event: any, ctx: any) => { utility.settle(ctx); });
  pi.on("session_shutdown", (_event: any, ctx: any) => {
    utility.shutdown(ctx);
    if (sessionTimer) clearTimeout(sessionTimer);
    sessionTimer = null;
    for (const timer of autoSyncTimers.values()) clearTimeout(timer);
    autoSyncTimers.clear();
    for (const timer of autoInitTimers.values()) clearTimeout(timer);
    autoInitTimers.clear();
    autoInitInFlight.clear();
    syncCounts.clear();
    pending.clear();
  });

  pi.registerCommand("codegraph-status", { description: "Show CodeGraph index status for this repo", handler: async (args: string, ctx: any) => { const parsed = parseCliArgs(args); await notifyResult(ctx, adapter.status(ctx, { ...parsed.opts, path: parsed.opts.path || parsed.positional[0] })); } });
  pi.registerCommand("codegraph-init", { description: "Initialize and index this Git repository; --force ignores a failure memo", handler: async (args: string, ctx: any) => { const parsed = parseCliArgs(args); const result = await adapter.ensureIndex(ctx, { path: parsed.opts.path || parsed.positional[0], force: parsed.opts.force === true }); notify(ctx, describeEnsureIndex(result), result.ok ? "info" : "warning"); } });
  pi.registerCommand("codegraph-eligibility", { description: "Explain whether this directory may receive automatic CodeGraph work", handler: async (args: string, ctx: any) => { const parsed = parseCliArgs(args); notify(ctx, JSON.stringify(adapter.eligibility(ctx, { path: parsed.opts.path || parsed.positional[0] }), null, 2), "info"); } });
  pi.registerCommand("codegraph-prune", { description: "Report orphaned .codegraph indexes under .worktrees; --apply removes them", handler: async (args: string, ctx: any) => { const parsed = parseCliArgs(args); const report = adapter.prune(ctx, { apply: parsed.opts.apply === true }); notify(ctx, describePrune(report), report.candidates.length && !report.applied ? "warning" : "info"); } });
  pi.registerCommand("codegraph-sync", { description: "Sync CodeGraph changes for this repo; use --full for full index", handler: async (args: string, ctx: any) => { const parsed = parseCliArgs(args); await notifyResult(ctx, adapter.sync(ctx, { ...parsed.opts, path: parsed.opts.path || parsed.positional[0], trigger: "manual" })); } });
  pi.registerCommand("codegraph-query", { description: "Search CodeGraph symbols: /codegraph-query [--kind kind] [--limit n] <search>", handler: async (args: string, ctx: any) => { const parsed = parseCliArgs(args); const search = parsed.positional.join(" "); if (!search) return notify(ctx, "Usage: /codegraph-query [--kind kind] [--limit n] <search>", "warning"); await notifyResult(ctx, adapter.query(ctx, { ...parsed.opts, search })); } });
  pi.registerCommand("codegraph-context", { description: "Build CodeGraph task context: /codegraph-context [--max-files n] <task>", handler: async (args: string, ctx: any) => { const parsed = parseCliArgs(args); const task = parsed.positional.join(" "); if (!task) return notify(ctx, "Usage: /codegraph-context [--max-files n] <task>", "warning"); await notifyResult(ctx, adapter.context(ctx, { ...parsed.opts, task })); } });
  pi.registerCommand("codegraph-affected", { description: "Find tests affected by changed source files", handler: async (args: string, ctx: any) => { const parsed = parseCliArgs(args); await notifyResult(ctx, adapter.affected(ctx, { ...parsed.opts, files: parsed.positional })); } });
  pi.registerCommand("codegraph-files", { description: "Show project file structure from the CodeGraph index", handler: async (args: string, ctx: any) => { const parsed = parseCliArgs(args); await notifyResult(ctx, adapter.files(ctx, parsed.opts)); } });
  pi.registerCommand("codegraph-doctor", { description: "Diagnose CodeGraph binary, index, freshness, eligibility, hooks and env knobs", handler: async (args: string, ctx: any) => { const parsed = parseCliArgs(args); await notifyResult(ctx, adapter.doctor(ctx, { ...parsed.opts, path: parsed.opts.path || parsed.positional[0] })); } });

  pi.registerTool({
    name: "codegraph_status",
    label: "CodeGraph status",
    description: "Show CodeGraph index health/statistics. Returns the freshness verdict plus a bounded report; verbose=true returns the raw output.",
    promptSnippet: "Show CodeGraph index health and statistics for the current project",
    parameters: Type.Object({ path: PathField, verbose: VerboseField, maxLines: LinesField, timeoutMs: TimeoutField }),
    async execute(_id: string, params: any, signal: AbortSignal | undefined, _update: any, ctx: any) { return adapter.status(ctx, params || {}, signal); },
  });

  pi.registerTool({
    name: "codegraph_query",
    label: "CodeGraph query",
    description: "Search CodeGraph symbols/nodes. Returns ranked symbol cards within a token budget; verbose=true returns raw JSON.",
    promptSnippet: "Search indexed symbols/nodes with CodeGraph",
    promptGuidelines: ["Use codegraph_query for an explicit graph-backed lookup or provider diagnosis; do not repeat sufficient code_context results."],
    parameters: Type.Object({ ...workspaceFields(Type), search: Type.String({ description: "Symbol or text to search for." }), path: PathField, limit: Type.Optional(Type.Number({ description: "Maximum results; default 10, maximum 200." })), kind: Type.Optional(Type.String({ description: "Optional node kind filter, e.g. function, class, method, file." })), verbose: VerboseField, budgetTokens: BudgetField, timeoutMs: TimeoutField }),
    async execute(_id: string, params: any, signal: AbortSignal | undefined, _update: any, ctx: any) { return params?.targets !== undefined ? workspaceTool(ctx, "graph", params, signal, _update) : adapter.query(ctx, params || {}, signal); },
  });

  pi.registerTool({
    name: "codegraph_context",
    label: "CodeGraph context",
    description: "Build task-focused CodeGraph context: symbols, blast radius and relationship counts. Verbatim source is omitted unless includeSource=true; verbose=true returns raw output.",
    promptSnippet: "Build task-focused code context from CodeGraph",
    promptGuidelines: ["Use codegraph_context only when source plus dependency context is needed beyond code_context cards, not as an additional mandatory lookup."],
    parameters: Type.Object({ task: Type.String({ description: "Task or question to explore." }), path: PathField, maxFiles: Type.Optional(Type.Number({ description: "Maximum files to include source from; default 10, maximum 100." })), includeSource: Type.Optional(Type.Boolean({ description: "Append the verbatim source section; omitted by default to keep explore cheap." })), verbose: VerboseField, budgetTokens: BudgetField, timeoutMs: TimeoutField }),
    async execute(_id: string, params: any, signal: AbortSignal | undefined, _update: any, ctx: any) { return adapter.context(ctx, params || {}, signal); },
  });

  pi.registerTool({
    name: "codegraph_affected",
    label: "CodeGraph affected tests",
    description: "Find test files affected by changed source files. Returns an advisory test list within a token budget; verbose=true returns raw JSON.",
    promptSnippet: "Find likely affected tests for changed source files with CodeGraph",
    promptGuidelines: ["Use one impact lookup (code_context changeImpact, codegraph_affected, or semgrep_codegraph) when it adds relevant test hints. Graph suggestions are additive; never omit baseline tests because the graph is empty."],
    parameters: Type.Object({ files: Type.Optional(Type.Array(Type.String(), { description: "Changed files. Defaults to CodeGraph's changed-file detection when omitted." })), path: PathField, depth: Type.Optional(Type.Number({ description: "Dependency traversal depth; default 5, maximum 50." })), filter: Type.Optional(Type.String({ description: "Custom glob filter for test files." })), verbose: VerboseField, budgetTokens: BudgetField, timeoutMs: TimeoutField }),
    async execute(_id: string, params: any, signal: AbortSignal | undefined, _update: any, ctx: any) { return adapter.affected(ctx, params || {}, signal); },
  });

  pi.registerTool({
    name: "codegraph_sync",
    label: "CodeGraph sync",
    description: "Sync CodeGraph changes, or run a full index with fullIndex=true. Returns a bounded report; verbose=true returns the raw output.",
    promptSnippet: "Sync or fully index CodeGraph for the current project",
    promptGuidelines: ["Sync only when the next graph operation needs freshness and auto-sync has not already caught up; use fullIndex=true only when incremental sync is insufficient."],
    parameters: Type.Object({ path: PathField, fullIndex: Type.Optional(Type.Boolean({ description: "Run `codegraph index` instead of incremental `codegraph sync`." })), verbose: VerboseField, maxLines: LinesField, timeoutMs: TimeoutField }),
    async execute(_id: string, params: any, signal: AbortSignal | undefined, _update: any, ctx: any) { return adapter.sync(ctx, params || {}, signal); },
  });

  pi.registerTool({
    name: "codegraph_doctor",
    label: "CodeGraph doctor",
    description: "Diagnose CodeGraph binary availability, version, project initialization, eligibility, auto-init/hook state, index footprint, freshness, env knobs, and non-blocking advisory-mode risks.",
    promptSnippet: "Diagnose CodeGraph integration health",
    parameters: Type.Object({ path: PathField, timeoutMs: TimeoutField }),
    async execute(_id: string, params: any, _signal: AbortSignal | undefined, _update: any, ctx: any) { return adapter.doctor(ctx, params || {}); },
  });
}
