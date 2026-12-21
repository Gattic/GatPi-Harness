#!/usr/bin/env node
"use strict";

// Trigger-eligible utility: a graph question on a fresh index creates one
// opportunity per session, and is valued only when a graph result is used
// without a duplicate lexical lookup in the same task.

const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const { execFileSync } = require("node:child_process");
const { mock } = require("node:test");
const { CAPABILITIES, skipFile } = require("./helpers/capabilities");
const { writeFakeExecutable } = require("./helpers/fake-executable");
const { tmpFixture } = require("./helpers/tmp-fixture");
const { globalNpmRoot } = require("./helpers/global-root");
const { codegraphQueryQuestion, duplicateLexicalLookup, graphResultUsed } = require("../src/codegraph-utility.js");
const { sourceFingerprintForFile, readExtensionTelemetry } = require("../src/extension-telemetry.js");
const { portfolioRecords, opportunityRows } = require("../src/extension-portfolio.js");

if (!CAPABILITIES.fakeExecutables) skipFile("codegraph utility tests", "single-executable build");

assert.equal(codegraphQueryQuestion("Which tests cover src/foo.js?"), true);
assert.equal(codegraphQueryQuestion("Find callers of renderCard"), true);
assert.equal(codegraphQueryQuestion("Find dependencies of parseConfig"), true);
assert.equal(codegraphQueryQuestion("Run codegraph_query for parseConfig"), true);
assert.equal(codegraphQueryQuestion("Use CodeGraph to find callers of renderCard"), true);
assert.equal(codegraphQueryQuestion("Fix the typo in README.md"), false);
assert.equal(codegraphQueryQuestion("Review the CodeGraph extension diff"), false, "meta-discussion of the extension is not a graph query");
assert.equal(codegraphQueryQuestion("Implement docs/codegraph-auto-index-plan.md"), false, "plan document mentions are not graph queries");
assert.equal(codegraphQueryQuestion("Fix the broken CodeGraph context extension"), false, "extension debugging is not a graph query");
assert.equal(duplicateLexicalLookup("grep", { pattern: "foo" }), true);
assert.equal(duplicateLexicalLookup("find", { pattern: "foo.js" }), true);
assert.equal(duplicateLexicalLookup("code_context", { operation: "search", query: "foo" }), true);
assert.equal(duplicateLexicalLookup("code_context", { operation: "repoMap", task: "foo" }), false);
assert.equal(duplicateLexicalLookup("read", { path: "src/foo.js" }), false);
assert.equal(graphResultUsed("codegraph_query", {}, { degradation: null }), true);
assert.equal(graphResultUsed("codegraph_query", {}, { degradation: { code: "stale_index" } }), false);
assert.equal(graphResultUsed("codegraph_affected", {}, {}, true), false);
assert.equal(graphResultUsed("code_context", { operation: "repoMap" }, { providerDiagnostics: [{ provider: "codegraph", requests: 1, degradedRequests: 0, gatingSafe: true }] }), true);
assert.equal(graphResultUsed("code_context", { operation: "repoMap" }, { providerDiagnostics: [{ provider: "codegraph", requests: 1, degradedRequests: 1, gatingSafe: false }] }), false);
assert.equal(graphResultUsed("code_context", { operation: "search" }, { provider: "ripgrep" }), false);
assert.equal(graphResultUsed("code_context", { operation: "changeImpact" }, { providers: { codegraph: { ok: true, freshness: { stale: false } } } }), true);

(async () => {
  let passed = false;
  try {
    const sandbox = tmpFixture("pi-codegraph-utility-");
    const repo = path.join(sandbox, "repo");
    fs.mkdirSync(path.join(repo, "src"), { recursive: true });
    fs.writeFileSync(path.join(repo, "src", "foo.js"), "module.exports = 1;\n");
    fs.writeFileSync(path.join(repo, ".gitignore"), ".pi/\n.codegraph/\n");
    for (const args of [["init", "-q"], ["config", "user.email", "fixture@example.invalid"], ["config", "user.name", "Fixture"], ["add", "."], ["commit", "-qm", "fixture"]]) execFileSync("git", args, { cwd: repo, stdio: ["ignore", "pipe", "pipe"] });

    const fake = path.join(sandbox, "fake-codegraph.js");
    fs.writeFileSync(fake, `#!/usr/bin/env node
const fs = require('node:fs');
const path = require('node:path');
const args = process.argv.slice(2);
const operation = args[0];
const root = args[args.length - 1];
if (operation === 'status') console.log(fs.existsSync(path.join(root, '.codegraph', 'codegraph.db')) ? 'initialized' : 'not initialized');
else if (operation === 'init') {
  fs.mkdirSync(path.join(root, '.codegraph'), { recursive: true });
  fs.writeFileSync(path.join(root, '.codegraph', 'codegraph.db'), 'fixture index\\n');
  console.log('indexed');
}
else console.log('[]');
`);
    fs.chmodSync(fake, 0o755);

    process.env.PI_CODEGRAPH = "1";
    process.env.PI_CODEGRAPH_AUTO_INIT = "1";
    process.env.PI_CODEGRAPH_AUTO_SYNC = "0";
    process.env.PI_CODEGRAPH_BIN = fake;
    process.env.PI_CODEGRAPH_DENY_PATHS = "";
    process.env.PI_CODEGRAPH_TIMEOUT_MS = "10000";
    process.env.PI_CODEGRAPH_AUTO_INIT_TIMEOUT_MS = "10000";
    process.env.PI_EXTENSION_TELEMETRY = "1";

    const piRoot = fs.realpathSync(path.join(globalNpmRoot(), "@earendil-works", "pi-coding-agent"));
    const { createJiti } = require(require.resolve("jiti", { paths: [piRoot] }));
    const extensionFile = path.resolve(__dirname, "..", ".pi", "extensions", "codegraph", "index.ts");
    const jiti = createJiti(extensionFile, {
      interopDefault: true,
      alias: { typebox: require.resolve("typebox", { paths: [piRoot] }), "@earendil-works/pi-coding-agent": piRoot },
    });
    const extension = await jiti.import(extensionFile);
    const hooks = new Map();
    (extension.default || extension)({
      on: (event, handler) => hooks.set(event, handler),
      registerCommand() {},
      registerTool() {},
    });

    const timers = new Map();
    let nextTimer = 0;
    const setTimeoutMock = mock.method(global, "setTimeout", (callback, delay) => {
      const id = ++nextTimer;
      timers.set(id, { callback, delay });
      return id;
    });
    mock.method(global, "clearTimeout", (id) => timers.delete(id));
    async function flushTimers() {
      while (timers.size) {
        const [id, timer] = timers.entries().next().value;
        timers.delete(id);
        await timer.callback();
      }
    }
    const ctxFor = (sessionId) => ({
      cwd: repo,
      mode: "tui",
      hasUI: true,
      isIdle: () => true,
      hasPendingMessages: () => false,
      sessionManager: { getSessionId: () => sessionId },
    });

    const initCtx = ctxFor("utility-init");
    await hooks.get("session_start")({}, initCtx);
    await flushTimers();
    setTimeoutMock.mock.restore();
    assert.equal(fs.existsSync(path.join(repo, ".codegraph", "codegraph.db")), true);

    // A graph question and a used graph result are valued.
    const valuedCtx = ctxFor("utility-valued");
    hooks.get("input")({ source: "interactive", text: "Which tests cover src/foo.js?" }, valuedCtx);
    await hooks.get("tool_call")({ toolCallId: "g1", toolName: "codegraph_query", input: { search: "foo" } }, valuedCtx);
    await hooks.get("tool_result")({ toolCallId: "g1", toolName: "codegraph_query", details: { degradation: null } }, valuedCtx);
    hooks.get("agent_settled")({}, valuedCtx);

    // A graph-backed code_context result without a duplicate lookup is valued too.
    const contextCtx = ctxFor("utility-context");
    hooks.get("input")({ source: "interactive", text: "Find dependencies of src/foo.js" }, contextCtx);
    await hooks.get("tool_call")({ toolCallId: "c1", toolName: "code_context", input: { operation: "repoMap", task: "foo" } }, contextCtx);
    await hooks.get("tool_result")({
      toolCallId: "c1",
      toolName: "code_context",
      details: { providerDiagnostics: [{ provider: "codegraph", requests: 1, degradedRequests: 0, gatingSafe: true }] },
    }, contextCtx);
    hooks.get("agent_settled")({}, contextCtx);

    // A possible opportunity that is never used remains possible but unvalued.
    const unusedCtx = ctxFor("utility-unused");
    hooks.get("input")({ source: "interactive", text: "Find callers of foo" }, unusedCtx);
    hooks.get("agent_settled")({}, unusedCtx);

    // A graph result followed by a lexical lookup is not valued.
    const duplicateCtx = ctxFor("utility-duplicate");
    hooks.get("input")({ source: "interactive", text: "Which tests touch src/foo.js?" }, duplicateCtx);
    await hooks.get("tool_call")({ toolCallId: "a1", toolName: "codegraph_affected", input: { files: ["src/foo.js"] } }, duplicateCtx);
    await hooks.get("tool_result")({ toolCallId: "a1", toolName: "codegraph_affected", details: { degradation: null } }, duplicateCtx);
    await hooks.get("tool_call")({ toolCallId: "l1", toolName: "grep", input: { pattern: "foo" } }, duplicateCtx);
    await hooks.get("tool_result")({ toolCallId: "l1", toolName: "grep", details: {} }, duplicateCtx);
    hooks.get("agent_settled")({}, duplicateCtx);

    const telemetryFile = path.join(repo, ".pi", "extension-telemetry", "events.jsonl");
    const rawTelemetry = fs.readFileSync(telemetryFile, "utf8");
    const events = rawTelemetry.trim().split("\n").filter(Boolean).map((line) => JSON.parse(line));
    const opportunities = events.filter((event) => event.kind === "opportunity");
    assert.equal(opportunities.length, 4);
    assert(opportunities.every((event) => event.triggerId === "codegraph-query-intent" && event.eligibility === "eligible" && event.sessionKind === "interactive" && /^session_[a-f0-9]{24}$/.test(event.sessionToken) && /^source_[a-f0-9]{16}$/.test(event.sourceFingerprint)));
    assert.equal(sourceFingerprintForFile(extensionFile), opportunities[0].sourceFingerprint);
    assert.equal(opportunities.filter((event) => event.utility === "valued" && event.acted === true).length, 2);
    assert.equal(opportunities.filter((event) => event.utility === "unused" && event.acted === false).length, 1);
    assert.equal(opportunities.filter((event) => event.utility === "duplicate-lexical" && event.acted === true).length, 1);
    for (const phrase of ["Which tests cover", "Find dependencies", "Find callers", "Which tests touch"]) assert.equal(rawTelemetry.includes(phrase), false, "prompt text must not be persisted");

    // A stale index is not a possible opportunity.
    fs.appendFileSync(path.join(repo, "src", "foo.js"), "// changed outside the graph\n");
    const staleCtx = ctxFor("utility-stale");
    hooks.get("input")({ source: "interactive", text: "Which tests cover src/foo.js?" }, staleCtx);
    hooks.get("agent_settled")({}, staleCtx);
    const afterStale = fs.readFileSync(telemetryFile, "utf8").trim().split("\n").filter(Boolean).map((line) => JSON.parse(line));
    assert.equal(afterStale.filter((event) => event.kind === "opportunity").length, 4, "a stale graph must not create a possible opportunity");

    const summary = readExtensionTelemetry({ cwd: repo });
    const sessionRow = summary.opportunities.sessions.find((row) => row.extension === "codegraph");
    assert.deepEqual({ eligible: sessionRow.eligible, acted: sessionRow.acted, valued: sessionRow.valued, duplicateLexical: sessionRow.duplicateLexical, unused: sessionRow.unused }, { eligible: 4, acted: 3, valued: 2, duplicateLexical: 1, unused: 1 });
    assert.equal(summary.opportunities.observedValued, 2);
    const utility = opportunityRows(portfolioRecords(), summary).find((row) => row.extensionId === "codegraph");
    assert.equal(utility.eligibleSessions, 4);
    assert.equal(utility.actedSessions, 3);
    assert.equal(utility.valuedSessions, 2);
    assert.equal(utility.observedValued, 2);
    assert.equal(utility.duplicateLexical, 1);
    assert.equal(utility.unused, 1);
    assert.equal(utility.sessionDenominator, "distinct-interactive-sessions");

    hooks.get("session_shutdown")({}, initCtx);
    passed = true;
  } finally {
    mock.restoreAll();
    if (!passed) process.exitCode = 1;
  }
  console.log("codegraph utility checks passed");
})().catch((error) => {
  console.error(error);
  process.exitCode = 1;
});
