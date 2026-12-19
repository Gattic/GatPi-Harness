"use strict";

const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const { execFileSync } = require("node:child_process");
const { setup, put, git } = require("./fixtures/workspace");
const { query } = require("../src/workspace/query");
const { createCodegraphAdapter, codegraphAffectedTests } = require("../src/codegraph-adapter");
const { createSemgrepAdapter } = require("../src/semgrep-adapter");

test("installed providers: checkout-local index, two clean consumer scans, no scan state or implicit indexing", async t => {
  const { shop, billing, money } = setup(t);
  process.env.SEMGREP_ENABLE_VERSION_CHECK = "0";
  process.env.SEMGREP_SEND_METRICS = "off";
  for (const bin of ["rg", "semgrep", "codegraph"]) {
    try { execFileSync(bin, ["--version"], { timeout: 10000 }); }
    catch (error) { if (error.code === "ENOENT") return t.skip(`${bin} unavailable`); throw error; }
  }
  const graph = createCodegraphAdapter();
  execFileSync("codegraph", ["init", money], { cwd: money, timeout: 30000 });
  await graph.sync({ cwd: money }, { fullIndex: true, quiet: true });
  const baseline = await graph.queryStructured({ cwd: money }, { search: "roundTax" });
  const lib = await query(shop, "graph", { targets: "dependencies", search: "roundTax" });
  assert(baseline.candidates.length);
  assert.equal(lib.results[0].items[0].name, baseline.candidates[0].name);
  assert.equal(lib.results[0].items[0].path, "src/main.js");
  assert.equal(lib.results[0].items[0].evidence, "export");
  const impact = await query(money, "graph", { targets: "consumers", search: "roundTax" });
  assert.equal(impact.results[0].assessment, "matched-export-and-import", JSON.stringify(impact));
  assert.equal(impact.results[1].assessment, "upgrade-risk-not-current-break");
  put(money, "src/main.js", "export function roundTax(x){return x;}\n");
  const stale = await query(shop, "graph", { targets: "dependencies", search: "roundTax" });
  assert(!stale.complete);
  const rows = (await query(money, "inventory", { targets: "consumers" })).results;
  const files = ["src/main.js"];
  const result = await query(money, "scan", { targets: "consumers", filesByTarget: Object.fromEntries(rows.map(row => [row.key, files])) });
  for (const [i, cwd] of [shop, billing].entries()) {
    const row = result.results[i];
    assert.equal(row.status, "partial", JSON.stringify(row));
    assert.deepEqual(row.scanned, files);
    assert.equal(row.items.length, 1);
    assert(!fs.existsSync(path.join(cwd, ".pi")));
    assert(!fs.existsSync(path.join(cwd, ".codegraph")));
    const direct = await createSemgrepAdapter({ readOnly: true }).scan({ cwd }, { config: path.join(cwd, "rules.yml"), files });
    assert.deepEqual(row.items.map(f => f.rule), direct.details.findings.map(f => f.checkId));
    assert.equal(git(cwd, "status", "--porcelain"), "");
  }
  put(billing, "rules.yml", "rules: []\n");
  const blocked = await query(money, "scan", { targets: [rows[1].key], filesByTarget: { [rows[1].key]: files } });
  assert.equal(blocked.results[0].reason, "unapproved-rules");
  put(billing, "rules.yml", "rules:\n  - id: missing-pattern\n    languages: [javascript]\n");
  const invalid = await createSemgrepAdapter({ readOnly: true }).scan({ cwd: billing }, { config: path.join(billing, "rules.yml"), files });
  assert.equal(invalid.details.ok, false, "invalid local rules must not be mistaken for a clean scan");
  assert.equal(invalid.details.scanStatus, "infrastructure-failed");
  console.log(JSON.stringify({ graph: lib.results[0].providerVersion, semgrep: result.results[0].providerVersion, scanned: result.results.map(r => r.scanned.length) }));
});

test("library impact recommends the indexed consumer's actual test without borrowing it for another consumer", async t => {
  const { shop, billing, money } = setup(t);
  for (const bin of ["rg", "codegraph"]) {
    try { execFileSync(bin, ["--version"], { timeout: 10000 }); }
    catch (error) { if (error.code === "ENOENT") return t.skip(`${bin} unavailable`); throw error; }
  }
  put(shop, "src/main.js", "import { roundTax as cents } from 'money';\nexport function cartTotal(x) { return cents(x); }\n");
  const testFile = "tests/cart.test.js";
  put(shop, testFile, `import test from 'node:test';
import assert from 'node:assert/strict';
import { cartTotal } from '../src/main.js';
test('cart rounds the total', () => assert.equal(cartTotal(2.1), 2));
`);
  git(shop, "add", "."); git(shop, "commit", "-m", "consumer with a dependent test");
  execFileSync("codegraph", ["init", shop], { cwd: shop, timeout: 30000 });
  await createCodegraphAdapter().sync({ cwd: shop }, { fullIndex: true, quiet: true });
  const direct = codegraphAffectedTests(shop, ["src/main.js"], { timeoutMs: 4000 });
  assert(direct.ok && !direct.parseError);
  const expected = direct.tests.map(file => path.relative(shop, path.resolve(shop, file)).split(path.sep).join("/"));
  assert(expected.includes(testFile), JSON.stringify(expected));
  const impact = await query(money, "graph", { targets: "consumers", search: "roundTax" });
  const indexed = impact.results.find(row => row.project === "shop");
  assert.equal(indexed.testStatus, "advisory");
  assert.deepEqual(indexed.tests, expected);
  const missing = impact.results.find(row => row.project === "billing");
  assert.equal(missing.reason, "missing-local-index");
  assert.deepEqual(missing.tests, []);
  assert(!fs.existsSync(path.join(billing, ".codegraph")));
});

test("pinned consumer queries join only current imports to the public package entry", async t => {
  const { shop, money, host } = setup(t);
  for (const bin of ["rg", "codegraph"]) {
    try { execFileSync(bin, ["--version"], { timeout: 10000 }); }
    catch (error) { if (error.code === "ENOENT") return t.skip(`${bin} unavailable`); throw error; }
  }
  const graph = createCodegraphAdapter();
  execFileSync("codegraph", ["init", money], { cwd: money, timeout: 30000 });
  async function index(entries) {
    put(money, "package.json", { name: "money", version: "2.0.0", main: "./src/main.js", exports: entries });
    git(money, "add", "."); git(money, "commit", "-m", "set public API");
    await graph.sync({ cwd: money }, { fullIndex: true, quiet: true });
  }
  const targets = [`${host}:shop`];
  const impact = snapshots => query(money, "graph", { targets, search: "roundTax", snapshots });
  await index({ ".": "./src/main.js" });
  const consumer = (await query(money, "inventory", { targets })).results[0];
  const pins = { [consumer.key]: consumer.snapshot.digest };
  const pinned = await impact(pins);
  assert.equal(pinned.exportLookup.status, "complete");
  assert.equal(pinned.results[0].assessment, "matched-export-and-import");
  const sourcePin = { [pinned.source]: pinned.exportLookup.snapshot.digest };
  put(shop, "src/main.js", "import { roundTax as cents } from 'money';\ncents(456);\n");
  const moved = (await impact(sourcePin)).results[0];
  assert.equal(moved.status, "partial"); // unindexed, but the caller did not pin this consumer
  assert.equal(moved.assessment, "matched-export-and-import");
  const stale = (await impact({ ...pins, ...sourcePin })).results[0];
  assert.equal(stale.status, "stale");
  assert.equal(stale.assessment, "candidate-import");
  put(money, "src/public.js", "export const unrelated = 0;\n");
  await index({ ".": "./src/public.js", "./private": "./src/main.js" });
  const hidden = await impact();
  assert.equal(hidden.exportLookup.status, "complete");
  assert.equal(hidden.exportLookup.definitions.length, 1);
  assert.equal(hidden.results[0].assessment, "candidate-import");
  assert.equal((await impact(sourcePin)).exportLookup.status, "stale");
  put(money, "src/main.js", "export default function roundTax(x) { return Math.round(x); }\n");
  await index("./src/main.js");
  const defaultOnly = await impact();
  assert.equal(defaultOnly.exportLookup.status, "complete");
  assert.equal(defaultOnly.results[0].assessment, "candidate-import", "a default export is not a named export");
});
