#!/usr/bin/env node
"use strict";

// Commit-time CodeGraph freshness: hooks sync an existing index quietly, never
// initialize one, never fail a Git operation, and never overwrite a hook the
// operator owns.

const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const { spawnSync } = require("node:child_process");
const { CAPABILITIES, skipFile } = require("./helpers/capabilities");
const { writeFakeExecutable } = require("./helpers/fake-executable");
const { tmpFixture } = require("./helpers/tmp-fixture");

if (process.platform === "win32" || !CAPABILITIES.posixModes) skipFile("codegraph hooks tests", "POSIX shell hooks");
if (!CAPABILITIES.fakeExecutables) skipFile("codegraph hooks tests", "single-executable build");

const installer = path.resolve(__dirname, "..", "scripts", "install-codegraph-hooks.mjs");
const MARKER = "pi-harness-codegraph-hook v1";

const sandbox = tmpFixture("pi-codegraph-hooks-");
const syncLog = path.join(sandbox, "sync.log");
const fake = writeFakeExecutable(path.join(sandbox, "bin", "codegraph"), `
const fs = require("node:fs");
const path = require("node:path");
const args = process.argv.slice(2);
if (args[0] === "sync") {
  const root = args[args.length - 1];
  if (fs.existsSync(path.join(root, ".pi", "fail-sync"))) { console.error("fixture sync failure"); process.exit(1); }
  fs.appendFileSync(${JSON.stringify(syncLog)}, args.join(" ") + "\\n");
  console.log("synced");
} else if (args[0] === "init") {
  console.log("indexed");
} else {
  console.log("initialized");
}
`);

function git(cwd, ...args) {
  return spawnSync("git", args, { cwd, encoding: "utf8", env: { ...process.env, GIT_OPTIONAL_LOCKS: "0" } });
}
function makeRepo(name, { index = true, ignore } = {}) {
  const directory = path.join(sandbox, name);
  fs.mkdirSync(path.join(directory, "src"), { recursive: true });
  fs.writeFileSync(path.join(directory, "src", "foo.js"), "module.exports = 1;\n");
  if (ignore) fs.writeFileSync(path.join(directory, ".gitignore"), ignore);
  assert.equal(git(directory, "init", "-q").status, 0);
  assert.equal(git(directory, "config", "user.email", "fixture@example.invalid").status, 0);
  assert.equal(git(directory, "config", "user.name", "Fixture").status, 0);
  assert.equal(git(directory, "add", ".").status, 0);
  assert.equal(git(directory, "commit", "-qm", "fixture").status, 0);
  if (index) {
    fs.mkdirSync(path.join(directory, ".codegraph"), { recursive: true });
    fs.writeFileSync(path.join(directory, ".codegraph", "codegraph.db"), "fixture index\n");
  }
  return directory;
}
function install(root, extra = []) {
  return spawnSync(process.execPath, [installer, "--root", root, ...extra], { encoding: "utf8", env: { ...process.env } });
}
function commit(root, message) {
  fs.appendFileSync(path.join(root, "src", "foo.js"), `// ${message}\n`);
  assert.equal(git(root, "add", "src/foo.js").status, 0);
  return spawnSync("git", ["commit", "-qm", message], { cwd: root, encoding: "utf8", env: { ...process.env, PI_CODEGRAPH_BIN: fake } });
}
function syncLines() {
  try { return fs.readFileSync(syncLog, "utf8").split("\n").filter(Boolean); }
  catch { return []; }
}
function hookLog(root) {
  const file = path.join(root, ".pi", "codegraph", "hooks.jsonl");
  if (!fs.existsSync(file)) return [];
  return fs.readFileSync(file, "utf8").split("\n").filter(Boolean).map((line) => JSON.parse(line));
}

const repo = makeRepo("repo", { ignore: ".pi/\n.codegraph/\n" });

// A directory outside a Git working tree is refused.
const outside = path.join(sandbox, "outside");
fs.mkdirSync(outside, { recursive: true });
const refused = install(outside);
assert.equal(refused.status, 1);
assert.match(refused.stderr, /not inside a Git working tree/);

// Dry run writes nothing.
const dry = install(repo, ["--dry-run"]);
assert.equal(dry.status, 0);
assert.match(dry.stdout, /post-commit: create/);
assert.equal(fs.existsSync(path.join(repo, ".git", "hooks", "post-commit")), false, "dry run must not write hooks");

// Install is idempotent and marks its own files.
assert.equal(install(repo).status, 0);
const hookFile = path.join(repo, ".git", "hooks", "post-commit");
assert.equal(fs.existsSync(hookFile), true);
assert.match(fs.readFileSync(hookFile, "utf8"), new RegExp(MARKER));
assert.equal(fs.statSync(hookFile).mode & 0o111, 0o111, "hooks must be executable");
const again = install(repo);
assert.equal(again.status, 0);
assert.match(again.stdout, /post-commit: unchanged/);

// A commit syncs the existing index quietly.
const first = commit(repo, "first");
assert.equal(first.status, 0, `commit must succeed: ${first.stderr}`);
assert.deepEqual(syncLines(), [`sync -q ${repo}`]);
const log = hookLog(repo);
assert.equal(log.length, 1);
assert.equal(log[0].hook, "post-commit");
assert.equal(log[0].exit, 0);
assert.equal(log[0].version, 1);

// A failing CLI never fails the commit.
fs.mkdirSync(path.join(repo, ".pi"), { recursive: true });
fs.writeFileSync(path.join(repo, ".pi", "fail-sync"), "fail\n");
const second = commit(repo, "second");
assert.equal(second.status, 0, "a failing CodeGraph sync must not fail the commit");
assert.equal(syncLines().length, 1, "the failing sync produced no success line");
assert.equal(hookLog(repo).length, 2);
assert.notEqual(hookLog(repo)[1].exit, 0);
fs.rmSync(path.join(repo, ".pi", "fail-sync"));

// PI_CODEGRAPH=0 disables the hook entirely.
const disabled = spawnSync("git", ["commit", "--allow-empty", "-qm", "disabled"], { cwd: repo, encoding: "utf8", env: { ...process.env, PI_CODEGRAPH_BIN: fake, PI_CODEGRAPH: "0" } });
assert.equal(disabled.status, 0);
assert.equal(syncLines().length, 1, "a disabled extension must not sync");

// A repository without an index is never initialized from a hook.
const unindexed = makeRepo("unindexed", { index: false });
assert.equal(install(unindexed).status, 0);
const noIndex = commit(unindexed, "no index");
assert.equal(noIndex.status, 0);
assert.equal(syncLines().length, 1, "hooks must not sync or create an index");

// A foreign hook is reported and never overwritten.
const foreignRepo = makeRepo("foreign", { index: true });
const foreignHook = path.join(foreignRepo, ".git", "hooks", "post-merge");
fs.mkdirSync(path.dirname(foreignHook), { recursive: true });
fs.writeFileSync(foreignHook, "#!/bin/sh\necho operator hook\n", { mode: 0o755 });
const conflict = install(foreignRepo);
assert.equal(conflict.status, 1);
assert.match(conflict.stderr, /Refused 1 foreign hook/);
assert.equal(fs.readFileSync(foreignHook, "utf8"), "#!/bin/sh\necho operator hook\n");
assert.equal(fs.existsSync(path.join(foreignRepo, ".git", "hooks", "post-commit")), true, "other hooks are still installed");

// Hook installation can be disabled fleet-wide.
const blocked = spawnSync(process.execPath, [installer, "--root", foreignRepo], { encoding: "utf8", env: { ...process.env, PI_CODEGRAPH_AUTO_INDEX_GIT_HOOKS: "0" } });
assert.equal(blocked.status, 1);
assert.match(blocked.stderr, /disabled by PI_CODEGRAPH_AUTO_INDEX_GIT_HOOKS=0/);

console.log("codegraph hooks checks passed");
