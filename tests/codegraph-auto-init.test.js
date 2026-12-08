#!/usr/bin/env node
"use strict";

// Session-start indexing: the hook must never wait on git, the index, or the
// CodeGraph CLI, must initialize exactly once per revision, and must refuse any
// directory that is not an ordinary Git working tree.

const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const { spawnSync } = require("node:child_process");
const { mock } = require("node:test");
const { CAPABILITIES, skipFile } = require("./helpers/capabilities");
const { writeFakeExecutable } = require("./helpers/fake-executable");
const { tmpFixture } = require("./helpers/tmp-fixture");
const { globalNpmRoot } = require("./helpers/global-root");

if (!CAPABILITIES.fakeExecutables) skipFile("codegraph auto-init tests", "single-executable build");

const { autoInitState, freshness } = require("../src/codegraph-adapter.js");

const sandbox = tmpFixture("pi-codegraph-auto-init-");
const log = path.join(sandbox, "codegraph.log");
const fake = writeFakeExecutable(path.join(sandbox, "bin", "codegraph"), `
const fs = require("node:fs");
const path = require("node:path");
const args = process.argv.slice(2);
fs.appendFileSync(${JSON.stringify(log)}, args.join(" ") + "\\n");
const root = args[args.length - 1];
if (args[0] === "init") {
  if (fs.existsSync(path.join(root, "fail-init"))) { console.error("fixture init failure"); process.exit(1); }
  fs.mkdirSync(path.join(root, ".codegraph"), { recursive: true });
  fs.writeFileSync(path.join(root, ".codegraph", "codegraph.db"), "fixture index\\n");
  console.log("indexed");
} else if (args[0] === "status") {
  console.log("initialized");
} else {
  console.log("synced");
}
`);

function git(cwd, ...args) {
  const result = spawnSync("git", args, { cwd, encoding: "utf8", env: { ...process.env, GIT_OPTIONAL_LOCKS: "0" } });
  assert.equal(result.status, 0, `git ${args.join(" ")} failed: ${result.stderr}`);
}
function makeRepo(name, files = { "src/foo.js": "module.exports = 1;\n" }) {
  const directory = path.join(sandbox, name);
  fs.mkdirSync(directory, { recursive: true });
  for (const [file, content] of Object.entries(files)) {
    fs.mkdirSync(path.dirname(path.join(directory, file)), { recursive: true });
    fs.writeFileSync(path.join(directory, file), content);
  }
  git(directory, "init", "-q");
  git(directory, "config", "user.email", "fixture@example.invalid");
  git(directory, "config", "user.name", "Fixture");
  git(directory, "add", ".");
  git(directory, "commit", "-qm", "fixture");
  return directory;
}

const repo = makeRepo("repo");
const failingRepo = makeRepo("failing-repo", { "src/foo.js": "module.exports = 2;\n", "fail-init": "fail\n" });
const plain = path.join(sandbox, "plain");
fs.mkdirSync(plain, { recursive: true });
fs.writeFileSync(path.join(plain, "notes.md"), "# notes\n");

process.env.PI_CODEGRAPH = "1";
process.env.PI_CODEGRAPH_BIN = fake;
process.env.PI_CODEGRAPH_AUTO_INIT = "1";
process.env.PI_CODEGRAPH_AUTO_SYNC = "0";
process.env.PI_CODEGRAPH_ALLOW_OUTSIDE = "0";
process.env.PI_CODEGRAPH_DENY_PATHS = "";
process.env.PI_CODEGRAPH_TIMEOUT_MS = "10000";
process.env.PI_CODEGRAPH_AUTO_INIT_TIMEOUT_MS = "10000";
process.env.PI_EXTENSION_TELEMETRY = "0";

function cliLines() {
  try { return fs.readFileSync(log, "utf8").split("\n").filter(Boolean); }
  catch { return []; }
}
function initCalls(root) { return cliLines().filter((line) => line === `init ${root}`).length; }

(async () => {
  const piRoot = fs.realpathSync(path.join(globalNpmRoot(), "@earendil-works", "pi-coding-agent"));
  const { createJiti } = require(require.resolve("jiti", { paths: [piRoot] }));
  const extensionFile = path.resolve(__dirname, "..", ".pi", "extensions", "codegraph", "index.ts");
  const jiti = createJiti(extensionFile, {
    interopDefault: true,
    alias: { typebox: require.resolve("typebox", { paths: [piRoot] }), "@earendil-works/pi-coding-agent": piRoot },
  });
  const extension = await jiti.import(extensionFile);
  const hooks = new Map();
  const commands = new Map();
  (extension.default || extension)({
    on: (event, handler) => hooks.set(event, handler),
    registerCommand: (name, definition) => commands.set(name, definition),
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
  async function flushAll() {
    let guard = 0;
    while (timers.size && guard++ < 20) {
      const [id, timer] = timers.entries().next().value;
      timers.delete(id);
      await timer.callback();
    }
    assert.equal(guard < 20, true, "timer flush did not settle");
  }

  const sessionStart = hooks.get("session_start");
  assert.ok(sessionStart, "the extension registers a session_start hook");
  assert.ok(commands.has("codegraph-init"), "an explicit init command exists");
  assert.ok(commands.has("codegraph-eligibility"), "eligibility can be explained to the operator");
  assert.ok(commands.has("codegraph-prune"), "orphan reporting is available");

  // The hook returns immediately: nothing runs until the background timer fires.
  const ui = { notify() {} };
  const hasUI = true;
  const ctx = { cwd: repo, ui, hasUI, sessionManager: { getSessionId: () => "session_fixture" } };
  const startedAt = Date.now();
  await sessionStart({}, ctx);
  const elapsed = Date.now() - startedAt;
  assert.equal(timers.size, 1, "session start schedules background work");
  assert.equal(cliLines().length, 0, "session start must not invoke CodeGraph synchronously");
  assert.ok(elapsed < 50, `session start returned in ${elapsed}ms`);

  await flushAll();
  assert.equal(initCalls(repo), 1, "one initialization for the repository root");
  assert.equal(cliLines().filter((line) => line.startsWith("sync")).length, 0, "auto-sync is disabled in this fixture");
  assert.equal(fs.existsSync(path.join(repo, ".codegraph", "codegraph.db")), true);
  assert.equal(freshness(repo).gatingSafe, true, "a successful initialization records a fresh revision");
  assert.equal(autoInitState(repo).lastAttempt.outcome, "succeeded");

  // An already-initialized repository is not initialized again.
  await sessionStart({}, ctx);
  await flushAll();
  assert.equal(initCalls(repo), 1, "an existing index is left alone");
  assert.equal(autoInitState(repo).lastAttempt.outcome, "succeeded");

  // A failed attempt is memoized for the same revision instead of retried.
  const failingCtx = { cwd: failingRepo, ui, hasUI, sessionManager: { getSessionId: () => "session_fixture" } };
  await sessionStart({}, failingCtx);
  await flushAll();
  assert.equal(initCalls(failingRepo), 1);
  assert.equal(autoInitState(failingRepo).lastAttempt.outcome, "failed");
  assert.equal(autoInitState(failingRepo).memoActive, true);
  await sessionStart({}, failingCtx);
  await flushAll();
  assert.equal(initCalls(failingRepo), 1, "the failure memo suppresses a second attempt");
  assert.equal(autoInitState(failingRepo).lastAttempt.reason.startsWith("memo:"), true);

  // --force overrides the memo, and the attempt is recorded again.
  await commands.get("codegraph-init").handler("--force", failingCtx);
  assert.equal(initCalls(failingRepo), 2, "--force retries a memoized failure");

  // A non-repository directory is refused without invoking the CLI.
  const plainCtx = { cwd: plain, ui, hasUI, sessionManager: { getSessionId: () => "session_fixture" } };
  const before = cliLines().length;
  await sessionStart({}, plainCtx);
  await flushAll();
  assert.equal(cliLines().length, before, "a non-git directory must not reach the CLI");
  const plainState = autoInitState(plain);
  assert.equal(plainState.lastAttempt.outcome, "skipped");
  assert.equal(plainState.lastAttempt.reason, "no-git-repo");

  // Shutdown clears pending timers.
  await sessionStart({}, ctx);
  assert.equal(timers.size, 1);
  hooks.get("session_shutdown")();
  assert.equal(timers.size, 0, "session shutdown clears pending work");

  mock.restoreAll();
  console.log("codegraph auto-init checks passed");
})().catch((error) => { console.error(error); process.exitCode = 1; });
