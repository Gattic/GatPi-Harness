#!/usr/bin/env node
"use strict";

const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const { spawnSync } = require("node:child_process");
const { CAPABILITIES, skipFile } = require("./helpers/capabilities");
const { writeFakeExecutable } = require("./helpers/fake-executable");

if (!CAPABILITIES.fakeExecutables) skipFile("codegraph adapter tests", "single-executable build");

const {
  createCodegraphAdapter,
  codegraphAffectedTests,
  codegraphDoctor,
  freshness,
  normalizeProjectFile,
  parseCliArgs,
  parseStatusStatistics,
  autoInitMemoAllows,
  autoInitState,
  hooksState,
  indexFootprint,
  pruneReport,
  recordAutoInit,
  recordMutation,
  recordSyncState,
  shouldMarkStaleFromTool,
  touchedFilesFromTool,
} = require("../src/codegraph-adapter.js");
const { tmpFixture } = require("./helpers/tmp-fixture");

const tmp = tmpFixture("pi-codegraph-test-");
fs.mkdirSync(path.join(tmp, "src"), { recursive: true });
fs.mkdirSync(path.join(tmp, "tests"), { recursive: true });
fs.writeFileSync(path.join(tmp, "src", "foo.js"), "module.exports = 1;\n");
fs.writeFileSync(path.join(tmp, "tests", "foo.test.js"), "require('../src/foo');\n");
fs.writeFileSync(path.join(tmp, ".gitignore"), ".pi/\n");
for (const args of [["init", "-q"], ["config", "user.email", "fixture@example.invalid"], ["config", "user.name", "Fixture"], ["add", "."], ["commit", "-qm", "fixture"]]) assert.equal(spawnSync("git", args, { cwd: tmp }).status, 0);

assert.equal(normalizeProjectFile(tmp, "src/foo.js"), "src/foo.js");
assert.throws(() => normalizeProjectFile(tmp, "../outside.js"), /Affected file must stay inside/);
assert.equal(shouldMarkStaleFromTool("edit", { path: "src/foo.js" }).stale, true);
assert.equal(shouldMarkStaleFromTool("bash", { command: "rg foo" }).stale, false);
assert.equal(shouldMarkStaleFromTool("bash", { command: "sed -i s/a/b/ src/foo.js" }).stale, true);
assert.deepEqual(touchedFilesFromTool(tmp, "write", { path: "src/foo.js" }), ["src/foo.js"]);
for (const input of [{}, { mode: "preview" }, { operation: "status" }, { input: { mode: "preview" } }]) assert.equal(shouldMarkStaleFromTool("ast_refactor", input).stale, false);
assert.equal(shouldMarkStaleFromTool("ast_refactor", { mode: "apply" }, { summary: { files: 0 } }).stale, false);
assert.equal(shouldMarkStaleFromTool("ast_refactor", { input: { mode: "apply" } }, { summary: { files: 1 } }).stale, true);
assert.equal(shouldMarkStaleFromTool("ast_refactor", { operation: "rollback" }, { restored: [{ ok: false }] }).stale, false);
assert.equal(shouldMarkStaleFromTool("ast_refactor", { operation: "rollback" }, { restored: [{ ok: true }, { ok: false }] }).stale, true);
assert.deepEqual(parseCliArgs('--max-files 7 "find context"'), { opts: { maxFiles: "7" }, positional: ["find context"] });
assert.deepEqual(parseCliArgs('--verbose --budget-tokens=120 --include-source foo'), { opts: { verbose: true, budgetTokens: 120, includeSource: true }, positional: ["foo"] });
assert.throws(() => parseCliArgs('--quiet'), /Unknown CodeGraph option.*--verbose/);

const unproven = freshness(tmp);
assert.equal(unproven.freshness, "unknown");
assert.equal(unproven.gatingSafe, false);
assert.equal(unproven.degradation.code, "index_revision_unproven");
recordMutation(tmp, { toolName: "write", changedFiles: ["src/foo.js"], reason: "test mutation" });
assert.equal(freshness(tmp).stale, true);
recordSyncState(tmp, "sync", { command: "codegraph sync", stdout: "ok", stderr: "" });
assert.equal(freshness(tmp).stale, false);
assert.equal(freshness(tmp).gatingSafe, true);
fs.writeFileSync(path.join(tmp, "src", "foo.js"), "module.exports = 2;\n");
const stale = freshness(tmp);
assert.equal(stale.freshness, "stale");
assert.equal(stale.gatingSafe, false);
assert.equal(stale.pendingChanges.modified, 1);
assert.ok(stale.revisionId.includes("+"));

const missing = codegraphDoctor(tmp, { bin: path.join(tmp, "missing-codegraph"), timeoutMs: 200 });
assert.equal(missing.binary.found, false);
assert.ok(missing.risks.some((r) => /not installed|not on PATH/.test(r)));

const fakeLog = path.join(tmpFixture("pi-codegraph-log-"), "fake.log");
const fake = writeFakeExecutable(path.join(tmp, "fake-codegraph.js"), `
const args = process.argv.slice(2);
require("node:fs").appendFileSync(${JSON.stringify(fakeLog)}, args.join(" ") + "\\n");
if (args[0] === "affected") console.log(JSON.stringify({ tests: ["tests/foo.test.js"], other: ["src/foo.js"] }));
else if (args[0] === "status") {
  // The real CLI runs \`git status\`; without this it can take and orphan the index lock.
  if (process.env.GIT_OPTIONAL_LOCKS !== "0") { console.error("status would refresh the Git index"); process.exitCode = 1; }
  else console.log("initialized\\n\\n  Files:     924\\n  Nodes:     17,761\\n  Edges:     62,815\\n  DB Size:   77.15 MB");
}
else if (args[0] === "init") {
  const fs = require("node:fs");
  const path = require("node:path");
  const root = args[args.length - 1];
  fs.mkdirSync(path.join(root, ".codegraph"), { recursive: true });
  fs.writeFileSync(path.join(root, ".codegraph", "codegraph.db"), "fixture index\\n");
  console.log("indexed");
}
else if (args[0] === "sync") console.log("synced");
else if (args[0] === "index") console.log("reindexed");
else if (args[0] === "query") {
  if (args.at(-1) === "malformed") console.log("not-json");
  else if (args.at(-1) === "large") console.log(JSON.stringify(Array.from({ length: 80 }, (_, i) => ({ score: 80 - i, node: { name: "handler" + i, filePath: "src/foo.js", startLine: i + 1, privateField: "provider-only-".repeat(100) } }))));
  else console.log("[]");
}
else if (args[0] === "callers" || args[0] === "callees") {
  if (args.at(-1) === "malformed") console.log('{}');
  else if (args.at(-1) === "missing") console.log('Symbol "missing" not found');
  else if (args.at(-1) === "bad-row") console.log(JSON.stringify({ [args[0]]: [{}] }));
  else console.log(JSON.stringify({ symbol: args.at(-1), [args[0]]: [{ name: args[0] === 'callers' ? 'caller' : 'callee', filePath: 'src/foo.js', startLine: 1 }] }));
}
else if (args[0] === "explore") console.log("explored context");
else if (args[0] === "files") console.log("src/foo.js");
else if (args[0] === "--version" || args[0] === "version") console.log("fake-codegraph 1.0.0");
else { console.error(\`unknown command '\${args[0] || ""}'\`); process.exitCode = 1; }
`);
// The adapter must disable optional Git locks for the CLI whatever the inherited environment says.
process.env.GIT_OPTIONAL_LOCKS = "1";
recordSyncState(tmp, "sync", { command: "codegraph sync", stdout: "ok", stderr: "" });
const affected = codegraphAffectedTests(tmp, ["src/foo.js"], { bin: fake, timeoutMs: 1000 });
assert.equal(affected.ok, true);
assert.deepEqual(affected.tests, ["tests/foo.test.js"]);
assert.equal(affected.freshness, "fresh");
assert.equal(affected.gatingSafe, false, "affected-test suggestions remain advisory even when the index is fresh");
assert.equal(affected.authority, "advisory-affected-tests");
assert.ok(affected.revisionId);
assert.equal(typeof affected.pendingChanges.total, "number");
const healthy = codegraphDoctor(tmp, { bin: fake, timeoutMs: 1000 });
assert.equal(healthy.binary.found, true);
assert.equal(healthy.initialized, true);

(async () => {
  const adapter = createCodegraphAdapter({ bin: fake, timeoutMs: 1000 });
  const results = await Promise.all([
    adapter.status({ cwd: tmp }, {}),
    adapter.query({ cwd: tmp }, { search: "foo" }),
    adapter.context({ cwd: tmp }, { task: "foo", maxFiles: 7 }),
    adapter.affected({ cwd: tmp }, { files: ["src/foo.js"] }),
    adapter.files({ cwd: tmp }, {}),
  ]);
  for (const result of results) {
    for (const field of ["freshness", "revision", "revisionId", "pendingChanges", "degradation", "gatingSafe", "authority"]) assert.ok(Object.hasOwn(result.details, field), `missing ${field}`);
  }
  assert.match(results[0].content[0].text, /CodeGraph adapter freshness: fresh/);
  assert.doesNotMatch(results[0].content[0].text, /would refresh the Git index/);
  assert.match(results[2].content[0].text, /explored context/);
  assert.match(results[2].content[0].text, /fresh, gating-safe/);
  assert.equal(results[2].details.operation, "explore");
  assert.deepEqual(results[2].details.args, ["explore", "-p", tmp, "--max-files", "7", "foo"]);
  assert.equal(results[0].details.freshnessStatus, healthy.freshnessVerdict.status, "status and doctor consume the same adapter freshness verdict");
  assert.equal(results[0].details.revisionId, healthy.freshnessVerdict.revisionId);
  assert.equal(results[0].details.gatingSafe, healthy.freshnessVerdict.gatingSafe);
  const shortStatus = await adapter.status({ cwd: tmp }, { maxLines: 1 });
  assert.equal(shortStatus.content[0].text.split("\n").length, 2, "status includes its verdict within the report line limit plus omission notice");
  assert.match(shortStatus.content[0].text, /CodeGraph adapter freshness: fresh/);
  assert.equal(results[3].details.gatingSafe, false);
  assert.equal(results[3].details.authority, "advisory-affected-tests");
  const boundedAdapter = createCodegraphAdapter({ bin: fake, timeoutMs: 1000, outputMaxBytes: 1024 });
  const large = await boundedAdapter.query({ cwd: tmp }, { search: "large" });
  assert.equal(large.details.items.length, 80, "parse full provider JSON, not the display-truncated prefix");
  assert.equal(JSON.parse(large.details.raw).length, 80, "complete provider records survive compact rendering");
  assert.match(large.details.raw, /privateField/);
  const formatted = await boundedAdapter.query({ cwd: tmp }, { search: "large", json: false, budgetTokens: 120 });
  assert.equal(formatted.details.schemaVersion, 1, "format options cannot bypass the retrieval envelope");
  assert(formatted.details.metrics.tokensReturned <= 120, "the requested budget applies to every compact query");
  const quiet = await adapter.affected({ cwd: tmp }, { files: ["src/foo.js"], quiet: true, budgetTokens: 120 });
  assert.equal(quiet.details.schemaVersion, 1, "affected results use the same envelope even with old format input");
  assert.match(quiet.content[0].text, /tests\/foo.test.js/);
  assert(large.details.rendering.rawChars > large.details.rendering.modelChars);
  const verbose = await boundedAdapter.query({ cwd: tmp }, { search: "large", verbose: true });
  assert.equal(verbose.content[0].text, verbose.details.raw, "verbose returns the raw provider output");
  const malformed = await adapter.query({ cwd: tmp }, { search: "malformed" });
  assert.equal(malformed.details.gatingSafe, false);
  assert.equal(malformed.details.advisory, true);
  assert.equal(malformed.details.authority, "advisory-index");
  assert.equal(malformed.details.degradation.code, "malformed_codegraph_json");
  assert.match(malformed.content[0].text, /malformed_codegraph_json/);
  const relations = await adapter.relationsStructured({ cwd: tmp }, { symbol: "foo", direction: "both" });
  assert.equal(relations.items.length, 2);
  assert(relations.items.some(row => row.direction === "incoming" && row.toId === "foo"));
  assert(relations.items.some(row => row.direction === "outgoing" && row.fromId === "foo"));
  assert(relations.items.every(row => !row.gatingSafe));
  assert.equal((await adapter.relationsStructured({ cwd: tmp }, { symbol: "foo", depth: 2 })).degradation.code, "unsupported_relation_request");
  assert.equal((await adapter.relationsStructured({ cwd: tmp }, { symbol: "foo", relationKinds: ["imports"] })).degradation.code, "unsupported_relation_request");
  assert.equal((await adapter.relationsStructured({ cwd: tmp }, { symbol: "malformed" })).degradation.code, "malformed_codegraph_json");
  assert.equal((await adapter.relationsStructured({ cwd: tmp }, { symbol: "bad-row" })).degradation.code, "malformed_codegraph_json");
  assert.equal((await adapter.relationsStructured({ cwd: tmp }, { symbol: "missing" })).degradation.code, "symbol_not_found");
  assert.equal((await adapter.relationsStructured({ cwd: tmp }, { symbolId: "function:opaque" })).degradation.code, "unsupported_relation_request");
  fs.writeFileSync(path.join(tmp, "src", "foo.js"), "module.exports = 3;\n");
  const staleEmpty = await adapter.queryStructured({ cwd: tmp }, { search: "absent" });
  assert.deepEqual(staleEmpty.candidates, []);
  assert.equal(staleEmpty.freshness.status, "stale");
  assert.equal(staleEmpty.degradation.code, "stale_index", "an empty stale query must carry explicit degradation");
  assert.equal(staleEmpty.gatingSafe, false);
  assert.equal((await adapter.relationsStructured({ cwd: tmp }, { symbol: "foo" })).degradation.code, "stale_index");

  // --- automatic initialization, quiet sync, doctor state, prune reporting ---
  const stats = parseStatusStatistics("initialized\n\n  Files:     924\n  Nodes:     17,761\n  Edges:     62,815\n  DB Size:   77.15 MB");
  assert.equal(stats.files, 924);
  assert.equal(stats.nodes, 17761);
  assert.equal(stats.edges, 62815);
  assert.equal(Math.round(stats.databaseBytes / (1024 * 1024)), 77);

  const autoAdapter = createCodegraphAdapter({ bin: fake, timeoutMs: 2000, denyPaths: [], autoInit: true });
  const plainDir = tmpFixture("pi-codegraph-plain-");
  const refused = await autoAdapter.ensureIndex({ cwd: plainDir }, {});
  assert.equal(refused.action, "none");
  assert.equal(refused.reason, "no-git-repo");
  assert.equal(refused.ok, false);
  assert.equal(fs.existsSync(path.join(plainDir, ".codegraph")), false, "a non-git directory must never be indexed");

  const initCalls = () => fs.readFileSync(fakeLog, "utf8").split("\n").filter((line) => line.startsWith("init ")).length;
  const initResult = await autoAdapter.ensureIndex({ cwd: tmp }, {});
  assert.equal(initResult.action, "init");
  assert.equal(initResult.ok, true);
  assert.equal(initResult.root, fs.realpathSync(tmp));
  assert.equal(fs.existsSync(path.join(tmp, ".codegraph", "codegraph.db")), true);
  assert.equal(initCalls(), 1);
  const alreadyIndexed = await autoAdapter.ensureIndex({ cwd: tmp }, {});
  assert.equal(alreadyIndexed.action, "none");
  assert.equal(alreadyIndexed.reason, "already-initialized");
  assert.equal(initCalls(), 1, "an existing index is never rebuilt automatically");

  const quietSync = await autoAdapter.sync({ cwd: tmp }, { quiet: true, trigger: "fixture" });
  assert.deepEqual(quietSync.details.args, ["sync", "-q", tmp]);
  assert.equal(quietSync.details.quiet, true);
  assert.equal(quietSync.details.trigger, "fixture");
  assert.match(quietSync.content[0].text, /sync completed/);
  const fullQuiet = await autoAdapter.sync({ cwd: tmp }, { fullIndex: true, quiet: true });
  assert.deepEqual(fullQuiet.details.args, ["index", tmp], "a full index never takes the hook's quiet flag");

  recordAutoInit(tmp, { outcome: "failed", reason: "fixture-failure", root: tmp });
  assert.equal(autoInitMemoAllows(tmp, { ttlMs: 60000 }).allowed, false);
  assert.equal(autoInitMemoAllows(tmp, { force: true }).allowed, true);
  assert.equal(autoInitMemoAllows(tmp, { ttlMs: 0 }).allowed, true);
  assert.equal(autoInitState(tmp).memoActive, true);
  recordAutoInit(tmp, { outcome: "succeeded", root: tmp });
  assert.equal(autoInitState(tmp).memoActive, false, "a success clears the failure memo");
  assert.equal(autoInitState(tmp).lastAttempt.outcome, "succeeded");
  assert.ok(autoInitState(tmp).attempts >= 2);

  const doctorResult = await autoAdapter.doctor({ cwd: tmp }, {});
  assert.equal(doctorResult.details.eligibility.eligible, true);
  assert.equal(doctorResult.details.eligibility.reason, "already-initialized");
  assert.equal(doctorResult.details.autoInit.enabled, true);
  assert.equal(doctorResult.details.autoInit.maxFiles, 20000);
  assert.deepEqual(doctorResult.details.hooks.installed, []);
  assert.equal(doctorResult.details.indexFootprint.initialized, true);
  assert.equal(doctorResult.details.indexFootprint.files, 924);
  assert.equal(doctorResult.details.indexFootprint.nodes, 17761);
  assert.match(doctorResult.content[0].text, /eligible: yes/);
  assert.match(doctorResult.content[0].text, /auto-init: enabled/);
  assert.match(doctorResult.content[0].text, /hooks: not installed/);

  const orphan = path.join(tmp, ".worktrees", "gone");
  fs.mkdirSync(path.join(orphan, ".codegraph"), { recursive: true });
  fs.writeFileSync(path.join(orphan, ".codegraph", "codegraph.db"), "orphan index\n");
  const report = autoAdapter.prune({ cwd: tmp }, {});
  assert.equal(report.applied, false);
  assert.deepEqual(report.candidates.map((entry) => entry.worktree), [orphan]);
  assert.equal(report.candidates[0].reason, "missing-worktree");
  assert.equal(fs.existsSync(path.join(orphan, ".codegraph", "codegraph.db")), true, "reporting must not delete anything");
  const applied = autoAdapter.prune({ cwd: tmp }, { apply: true });
  assert.equal(applied.applied, true);
  assert.equal(applied.removed.length, 1);
  assert.equal(fs.existsSync(path.join(orphan, ".codegraph")), false);
  assert.equal(pruneReport(tmp, { bin: fake }).candidates.length, 0);

  const footprint = indexFootprint(tmp, { bin: fake, timeoutMs: 2000 });
  assert.equal(footprint.initialized, true);
  assert.equal(footprint.files, 924);
  assert.equal(hooksState(tmp).installed.length, 0);

  // Untracked harness state and generated indexes must not make a graph stale.
  const cleanRepo = tmpFixture("pi-codegraph-noignore-");
  fs.mkdirSync(path.join(cleanRepo, "src"), { recursive: true });
  fs.writeFileSync(path.join(cleanRepo, "src", "foo.js"), "module.exports = 1;\n");
  for (const args of [["init", "-q"], ["config", "user.email", "fixture@example.invalid"], ["config", "user.name", "Fixture"], ["add", "."], ["commit", "-qm", "fixture"]]) assert.equal(spawnSync("git", args, { cwd: cleanRepo }).status, 0);
  recordSyncState(cleanRepo, "sync", { command: "fixture", stdout: "ok" });
  fs.mkdirSync(path.join(cleanRepo, ".pi", "codegraph"), { recursive: true });
  fs.writeFileSync(path.join(cleanRepo, ".pi", "codegraph", "auto-init.json"), "{}\n");
  assert.equal(freshness(cleanRepo).gatingSafe, true, "untracked harness state must not make a repository stale");

  console.log("codegraph adapter checks passed");
})().catch((error) => { console.error(error); process.exitCode = 1; });
