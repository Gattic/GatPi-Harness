#!/usr/bin/env node
"use strict";
// Usage-side evidence: the degradation hint decision is pure and testable, and
// the extension emits the feature signals the portfolio gate counts.
const { globalNpmRoot } = require("./helpers/global-root");

const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const { execFileSync } = require("node:child_process");
const { mock } = require("node:test");
const { tmpFixture } = require("./helpers/tmp-fixture");
const { codegraphMissingIndexHint } = require("../src/code-context-service.js");

// --- hint decision ---
const eligibleMissing = { eligible: true, initialized: false, root: "/repo" };
const degraded = { providerDiagnostics: [{ provider: "codegraph", requests: 2, degradedRequests: 2 }] };
assert.match(codegraphMissingIndexHint(degraded, eligibleMissing), /index missing for \/repo/);
assert.match(codegraphMissingIndexHint(degraded, eligibleMissing), /lexical-only/);
assert.equal(codegraphMissingIndexHint(degraded, { ...eligibleMissing, initialized: true }), null, "a stale but existing index is not a missing index");
assert.equal(codegraphMissingIndexHint(degraded, { ...eligibleMissing, eligible: false }), null, "an ineligible directory must never suggest indexing");
assert.equal(codegraphMissingIndexHint({ providerDiagnostics: [{ provider: "codegraph", requests: 2, degradedRequests: 0 }] }, eligibleMissing), null);
assert.match(codegraphMissingIndexHint({ providers: { codegraph: { ok: false } } }, eligibleMissing), /index missing/, "a failed provider row also degrades the result");
assert.equal(codegraphMissingIndexHint(null, eligibleMissing), null);

(async () => {
  let passed = false;
  try {
    const sandbox = tmpFixture("pi-codegraph-usage-");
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
else if (operation === 'sync') console.log('synced');
else throw new Error('unexpected operation: ' + operation);
`);
    fs.chmodSync(fake, 0o755);

    process.env.PI_CODEGRAPH = "1";
    process.env.PI_CODEGRAPH_AUTO_INIT = "1";
    process.env.PI_CODEGRAPH_AUTO_SYNC = "1";
    process.env.PI_CODEGRAPH_AUTO_SYNC_DEBOUNCE_MS = "100";
    process.env.PI_CODEGRAPH_AUTO_SYNC_MAX_PER_SESSION = "1";
    process.env.PI_CODEGRAPH_BIN = fake;
    process.env.PI_CODEGRAPH_DENY_PATHS = "";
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
    mock.method(global, "setTimeout", (callback, delay) => {
      const id = ++nextTimer;
      timers.set(id, { callback, delay });
      return id;
    });
    mock.method(global, "clearTimeout", (id) => timers.delete(id));
    async function flush() {
      while (timers.size) {
        const [id, timer] = timers.entries().next().value;
        timers.delete(id);
        await timer.callback();
      }
    }
    const ctx = { cwd: repo, sessionManager: { getSessionId: () => "usage-fixture" } };

    const events = () => fs.readFileSync(path.join(repo, ".pi", "extension-telemetry", "events.jsonl"), "utf8").trim().split("\n").filter(Boolean).map((line) => JSON.parse(line));
    const signals = () => events().filter((event) => event.kind === "feature-signal");

    await hooks.get("session_start")({}, ctx);
    await flush();
    assert.equal(fs.existsSync(path.join(repo, ".codegraph", "codegraph.db")), true, "session start must build a missing index in the background");
    const initSignals = signals().filter((event) => event.feature === "codegraph-init" && event.action === "settled");
    assert.equal(initSignals.length, 1);
    assert.equal(initSignals[0].reason, "auto-init");
    assert.equal(initSignals[0].outcome, "succeeded");
    assert.equal(typeof initSignals[0].durationMs, "number");

    await hooks.get("tool_result")({ toolCallId: "q1", toolName: "codegraph_query", details: { degradation: { code: "not_initialized" }, indexFootprint: { initialized: false } } }, ctx);
    const degradedSignals = signals().filter((event) => event.feature === "codegraph-degraded");
    assert.equal(degradedSignals.length, 1);
    assert.equal(degradedSignals[0].tool, "codegraph_query");
    assert.equal(degradedSignals[0].reason, "query:not_initialized:indexed-no");
    assert.equal(degradedSignals[0].outcome, "infrastructure-failed");

    await hooks.get("tool_call")({ toolCallId: "w1", toolName: "write", input: { path: "src/foo.js" } }, ctx);
    fs.writeFileSync(path.join(repo, "src", "foo.js"), "module.exports = 2;\n");
    await hooks.get("tool_result")({ toolCallId: "w1", toolName: "write" }, ctx);
    const [syncTimerId, syncTimer] = timers.entries().next().value;
    assert.equal(syncTimer.delay, 100, "auto-sync is debounced");
    timers.delete(syncTimerId);
    await syncTimer.callback();
    const syncSignals = signals().filter((event) => event.feature === "codegraph-sync" && event.action === "settled");
    assert.equal(syncSignals.length, 1);
    assert.equal(syncSignals[0].reason, "tool-result");
    assert.equal(syncSignals[0].outcome, "succeeded");

    await hooks.get("tool_call")({ toolCallId: "w2", toolName: "write", input: { path: "src/foo.js" } }, ctx);
    fs.writeFileSync(path.join(repo, "src", "foo.js"), "module.exports = 3;\n");
    await hooks.get("tool_result")({ toolCallId: "w2", toolName: "write" }, ctx);
    assert.equal(timers.size, 0, "the per-session cap stops further background syncs");
    const capped = signals().filter((event) => event.feature === "codegraph-sync" && event.action === "bypassed");
    assert.equal(capped.length, 1);
    assert.equal(capped[0].reason, "session-cap");

    hooks.get("session_shutdown")();
    assert.equal(timers.size, 0);
    passed = true;
  } finally {
    mock.restoreAll();
    if (!passed) process.exitCode = 1;
  }
  console.log("codegraph usage checks passed");
})().catch((error) => {
  console.error(error);
  process.exitCode = 1;
});
