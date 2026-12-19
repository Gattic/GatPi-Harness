"use strict";

const fs = require("node:fs");
const path = require("node:path");
const { execFile } = require("node:child_process");
const { promisify } = require("node:util");
const { sha256 } = require("../code-context-revision");
const { maskCommentsAndStrings } = require("../lsp-fallback");
const { createLexicalSearchAdapter } = require("../lexical-search-adapter");
const { createCodegraphAdapter, codegraphAffectedTests } = require("../codegraph-adapter");
const { createSemgrepAdapter } = require("../semgrep-adapter");
const { check } = require("./registry");
const { nestedRoot, safeFile } = require("./resolve");

async function version(bin, signal) {
  try {
    const run = await promisify(execFile)(bin, ["--version"], { signal, timeout: 4000, maxBuffer: 4096, env: { ...process.env, CODEGRAPH_TELEMETRY: "0", SEMGREP_ENABLE_VERSION_CHECK: "0", SEMGREP_SEND_METRICS: "off" } });
    return run.stdout.match(/\d+\.\d+(?:\.\d+)?/)?.[0] || "unknown";
  } catch { return "unknown"; }
}
// rg ignores hidden paths by default, but visible nested repositories and
// bound subpackages must be excluded even when the outer repo tracks them.
function exclusions(config, root) {
  const result = [];
  const queue = [root];
  let remaining = 100000;
  while (queue.length) {
    const current = queue.pop();
    for (const entry of fs.readdirSync(current, { withFileTypes: true })) {
      check(--remaining >= 0, "Checkout inventory exceeded");
      if (!entry.isDirectory() || entry.name.startsWith(".") || entry.name === "node_modules") continue;
      const dir = path.join(current, entry.name);
      if (nestedRoot(config, dir)) {
        const rel = path.relative(root, dir).split(path.sep).join("/");
        check(/^[\w./ -]+$/.test(rel) && result.length < 256, "Cannot safely exclude nested checkout");
        result.push(rel);
      } else queue.push(dir);
    }
  }
  return result;
}
function pathIn(root, file, config) {
  const relative = path.isAbsolute(file) ? path.relative(root, file).split(path.sep).join("/") : file.replace(/^\.\//, "");
  safeFile(root, relative, config);
  return relative;
}
function indexAvailable(root, graph) {
  const index = path.join(root, ".codegraph");
  return graph.config.enabled && graph.resolveProjectPath({ cwd: root }, ".") === root && fs.lstatSync(index, { throwIfNoEntry: false })?.isDirectory() && fs.lstatSync(path.join(index, "codegraph.db"), { throwIfNoEntry: false })?.isFile();
}
async function lexical(config, binding, request, signal, snippets) {
  const { root } = binding;
  const adapter = createLexicalSearchAdapter({ excludedDirectories: exclusions(config, root), maxBuffer: 4 * 1024 * 1024 });
  const result = await adapter.search(root, { query: request.query, mode: request.mode, limit: request.limit }, signal);
  const items = result.items.map(card => ({ path: pathIn(root, card.path, config), range: card.range, evidence: "lexical-lead", ...(snippets ? { snippet: card.snippet.slice(0, 300) } : {}) }));
  return { provider: "ripgrep", version: await version(adapter.config.bin, signal), status: result.truncated || result.degradation ? "partial" : "complete", truncated: Boolean(result.truncated), items };
}
// A direct named import establishes a binding, not a runtime call graph.
// Only report syntactic uses; shadowing and dynamic imports need review.
async function bindings(config, root, dep, request, signal) {
  if (!dep?.package || !/^[a-zA-Z_$][\w$]*$/.test(request.query)) return { items: [] };
  const pkg = dep.package + (dep.subpath ? `/${dep.subpath}` : "");
  const adapter = createLexicalSearchAdapter({ excludedDirectories: exclusions(config, root) });
  const matches = await adapter.search(root, { query: pkg, mode: "fixed", distinctPaths: true, limit: 50 }, signal);
  const items = [];
  let truncated = matches.truncated;
  for (const card of matches.items) {
    if (!/\.[cm]?[jt]sx?$/.test(card.path)) continue;
    const file = safeFile(root, card.path, config);
    if (fs.statSync(file).size > 512000) { truncated = true; continue; }
    const text = fs.readFileSync(file, "utf8");
    const code = maskCommentsAndStrings(text);
    const lines = code.split("\n");
    // Parse specifiers in masked code; consult the original only for the
    // literal module name, whose position the mask preserves.
    for (const match of code.matchAll(/^[ \t]*import\s*\{([^}]{1,2048})\}\s*from\b/gm)) {
      const moduleName = text.slice(match.index + match[0].length).match(/^\s*(["'])([^"']+)\1/);
      if (moduleName?.[2] !== pkg) continue;
      for (const spec of match[1].split(",")) {
        const [symbol, alias = symbol] = spec.trim().split(/\s+as\s+/);
        if (symbol !== request.query || !/^[a-zA-Z_$][\w$]*$/.test(alias)) continue;
        const calls = new RegExp(`(?<![.$\\w])${alias.replaceAll("$", "\\$")}\\s*\\(`, "g");
        const uses = lines.flatMap((line, n) => { calls.lastIndex = 0; return calls.test(line) ? [n + 1] : []; });
        items.push({ path: card.path, evidence: "named-import", symbol, alias, package: pkg, range: { startLine: text.slice(0, match.index).split("\n").length }, possibleCalls: uses.slice(0, 12) });
        if (uses.length > 12) truncated = true;
      }
    }
  }
  return { items, truncated };
}
// CodeGraph also marks `export default function name()` as exported. For a
// named import, require a direct named declaration at the indexed location.
function directNamedExport(file, range, name) {
  if (!range.startLine || fs.statSync(file).size > 512000) return false;
  const code = maskCommentsAndStrings(fs.readFileSync(file, "utf8"));
  const line = code.split("\n")[range.startLine - 1];
  const declaration = line?.match(/^\s*export\s+(?:async\s+)?(?:function|class|const|let|var)\s+([\w$]+)/);
  return declaration?.[1] === name;
}
async function graphLookup(config, binding, dep, request, signal) {
  const { root } = binding;
  const graph = createCodegraphAdapter({ timeoutMs: 10000 });
  const data = { provider: "codegraph", version: await version(graph.config.bin, signal), items: [], tests: [] };
  if (dep && binding.ops.includes("search")) {
    const imports = await bindings(config, root, dep, request, signal);
    data.items = imports.items;
    data.truncated = imports.truncated;
  }
  if (!indexAvailable(root, graph)) return { ...data, status: data.items.length ? "partial" : "unavailable", reason: "missing-local-index" };
  const result = await graph.queryStructured({ cwd: root }, { search: request.query, limit: request.limit }, signal);
  for (const row of result.candidates) {
    try {
      const file = pathIn(root, row.path, config);
      const range = row.range || { startLine: row.startLine, endLine: row.endLine };
      const exact = row.name === request.query;
      const exported = exact && row.isExported === true;
      const named = exported && binding.ops.includes("search") ? directNamedExport(path.join(root, file), range, row.name) : undefined;
      data.items.push({ path: file, name: row.name, kind: row.kind, range, named, evidence: exported ? "export" : exact ? "symbol" : "symbol-lead" });
    } catch { data.truncated = true; }
  }
  if (data.items.some(i => i.name === request.query)) {
    try {
      const callers = await graph.relationsStructured({ cwd: root }, { symbol: request.query, direction: "incoming", limit: request.limit }, signal);
      data.references = callers.degradation ? "unavailable" : "name-based-advisory";
      data.truncated ||= callers.truncated;
      for (const caller of callers.items) {
        const file = pathIn(root, caller.path, config);
        data.items.push({ path: file, range: caller.range, evidence: "possible-caller" });
      }
    } catch {
      signal.throwIfAborted();
      data.references = "unavailable";
    }
  }
  const files = [...new Set(data.items.map(x => x.path))];
  const hints = files.length && codegraphAffectedTests(root, files, { timeoutMs: 4000 });
  if (hints) {
    data.testStatus = hints.ok && !hints.parseError ? "advisory" : "unavailable";
    for (const file of hints.tests) {
      try { data.tests.push(pathIn(root, file, config)); } catch { data.truncated = true; }
    }
  }
  data.truncated ||= result.candidates.length >= request.limit;
  data.freshness = result.freshness.freshness;
  data.status = data.freshness === "stale" ? "stale" : result.degradation || !result.freshness.gatingSafe || data.truncated || data.testStatus === "unavailable" || data.references === "unavailable" ? "partial" : "complete";
  return data;
}
async function scan(config, binding, state, request, signal) {
  const { root, rules, ruleHash } = binding;
  const paths = request.files ?? state.paths.filter(p => fs.lstatSync(path.join(root, p), { throwIfNoEntry: false })?.isFile());
  const data = { provider: "semgrep", ruleset: ruleHash, items: [], scanned: [], tests: [] };
  if (!paths.length) return { ...data, status: "not-run", reason: "no-files" };
  check(paths.length <= 80);
  paths.forEach(file => safeFile(root, file, config));
  const rule = rules && path.join(root, rules);
  const pinned = () => rule && fs.lstatSync(rule, { throwIfNoEntry: false })?.isFile() && sha256(fs.readFileSync(rule)) === ruleHash;
  if (!pinned()) return { ...data, status: "unavailable", reason: "unapproved-rules" };
  const adapter = createSemgrepAdapter({ readOnly: true, metrics: "off", timeoutMs: 25000 });
  if (!adapter.config.enabled) return { ...data, status: "unavailable", reason: "disabled" };
  const graph = createCodegraphAdapter();
  const supplement = binding.ops.includes("graph") && indexAvailable(root, graph);
  const { details } = await adapter.codegraph({ cwd: root }, { files: paths, config: rule, codegraph: supplement }, signal);
  check(pinned(), "Rule content changed");
  const result = details.semgrep;
  data.version = await version(adapter.config.bin, signal);
  data.scanStatus = result.scanStatus;
  data.graph = { status: details.codegraph.status, freshness: details.codegraph.freshness, version: supplement ? await version(graph.config.bin, signal) : undefined };
  data.scanned = (result.summary.scanned || []).filter(f => paths.includes(f));
  data.items = result.findings.filter(f => paths.includes(f.path)).map(f => ({ path: f.path, rule: f.checkId, severity: f.severity, range: { startLine: f.start?.line, endLine: f.end?.line }, evidence: "finding" }));
  data.truncated = Boolean(result.summary.truncatedFindings);
  for (const file of details.affectedTests) {
    try { data.tests.push(pathIn(root, file, config)); } catch { data.truncated = true; }
  }
  data.status = !result.ok ? "unavailable" : data.truncated || result.summary.errors || !paths.every(p => data.scanned.includes(p)) || !details.codegraph.ok || details.codegraph.freshness !== "fresh" ? "partial" : "complete";
  return data;
}
module.exports = { lexical, graphLookup, scan };
