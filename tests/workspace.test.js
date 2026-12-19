"use strict";

const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const { setup, git, put, create } = require("./fixtures/workspace");
const { query } = require("../src/workspace/query");
const { active, load, configure, operations } = require("../src/workspace/registry");
const { createCodeContextService } = require("../src/code-context-service");

test("root binding, most-specific package, catalog import, revocation and redirected checkout", async t => {
  const { shop, money, tmp, input, local, apply } = setup(t);
  const pkg = path.join(shop, "pkg");
  const fork = create(path.join(tmp, "other", "shop"), "shop");
  fs.mkdirSync(pkg);
  input.catalog.projects.push({ id: "fork", name: "Shop fork" });
  input.catalog.workspaces[0].projects.push("fork");
  local.push({ id: "pkg", project: "shop", root: pkg, label: "Package", ops: operations }, { id: "fork", project: "fork", root: fork, label: "Fork", ops: operations });
  apply();
  assert.equal(active(load(), pkg).id, "pkg");
  assert.equal(active(load(), fork).project, "fork");
  assert.throws(() => configure(shop, { ...input.catalog, local }, undefined, true));
  assert.throws(() => configure(shop, input, "wrong"));
  await assert.rejects(query(shop, "inventory", { targets: "dependencies", path: "." }));
  process.env.PI_HARNESS_PROJECT_DIRS = "";
  assert.equal((await query(shop, "inventory", { targets: "dependencies" })).results[0].status, "denied");
  apply();
  fs.renameSync(money, `${money}-old`);
  fs.mkdirSync(money);
  assert.equal((await query(shop, "inventory", { targets: "dependencies" })).results[0].status, "denied");
  fs.rmdirSync(money); fs.symlinkSync(fork, money, "junction");
  assert.equal((await query(shop, "inventory", { targets: "dependencies" })).results[0].status, "denied");
});

test("both directions, exact source vs upgrade, isolated hits, ignored nested checkout and options as data", async t => {
  const { shop, money, billing } = setup(t);
  const nested = create(path.join(shop, "other"), "shop");
  put(nested, "hidden.js", "roundTax PRIVATE_CANARY");
  const service = createCodeContextService({ mode: "on" });
  const result = await service.execute({ cwd: money }, "search", { targets: "consumers", query: "roundTax" });
  const { structuredToolResult, TOOL_OUTPUT_SCHEMAS } = require("../src/tool-result-contracts");
  structuredToolResult(TOOL_OUTPUT_SCHEMAS.code_context, { details: result });
  assert.deepEqual(result.results.map(r => r.project), ["shop", "billing"]);
  assert.equal(result.results[0].dependency.match, "linked");
  assert.equal(result.results[1].dependency.match, "mismatch");
  assert.equal(result.results[1].dependency.resolved, "1.0.0");
  assert(!JSON.stringify(result).includes("PRIVATE_CANARY"));
  for (const row of result.results) assert.deepEqual(row.items.map(h => h.path), ["src/main.js"]);
  const back = await query(shop, "search", { targets: "dependencies", query: "roundTax" });
  assert.match(back.results[0].items[0].snippet, /export function/);
  const dash = await query(billing, "search", { targets: "self", query: "--help" });
  assert.equal(dash.results[0].items.length, 0);
  const old = back.results[0];
  put(money, "src/main.js", "roundTax();\nroundTax();\n");
  const changed = await query(shop, "search", { targets: "dependencies", query: "roundTax", limit: 1, snapshots: { [old.key]: old.snapshot.digest } });
  assert.equal(changed.results[0].status, "stale");
  assert.equal(changed.results[0].truncated, true);
});

test("parent presence excludes tracked subpackages and nested repositories, including overlap", async t => {
  const { tmp, shop, local, apply } = setup(t);
  const copy = create(path.join(tmp, "copy"), "shop");
  local.push({ ...local[0], id: "copy", root: copy });
  for (const [i, root] of [shop, copy].entries()) {
    put(root, "pkg/private.js", "original");
    put(root, "visible.js", "original");
    git(root, "add", "."); git(root, "commit", "-m", "tracked package");
    local.push({ ...local[0], id: `pkg${i}`, project: "billing", root: path.join(root, "pkg"), rules: undefined });
    put(root, "pkg/private.js", "changed");
    put(root, "visible.js", "changed");
    create(path.join(root, "nested"), "shop");
  }
  apply();
  const result = await query(shop, "presence", { targets: "copies" });
  assert.deepEqual(result.results.map(row => row.paths), [["visible.js"], ["visible.js"]]);
  assert.deepEqual(result.overlaps.map(row => row.paths), [["visible.js"]]);
  const child = await query(path.join(shop, "pkg"), "presence", { targets: "self" });
  assert.deepEqual(child.results[0].paths, ["private.js"]);
});

test("a linked checkout retains its identity but discloses conflicting lock evidence in both directions", async t => {
  const { shop, money } = setup(t);
  put(shop, "package-lock.json", { packages: { "../money": { version: "2.0.0" }, "node_modules/money": { link: true, resolved: "../money" } } });
  put(money, "package.json", { name: "money", version: "3.0.0" });
  const forward = await query(shop, "inventory", { targets: "dependencies" });
  const reverse = await query(money, "graph", { targets: "consumers", search: "roundTax" });
  for (const row of [forward.results[0], reverse.results.find(r => r.project === "shop")]) {
    assert.equal(row.dependency.match, "linked");
    assert.equal(row.dependency.resolved, "2.0.0");
    assert.equal(row.dependency.checkoutVersion, "3.0.0");
    assert.equal(row.dependency.versionMismatch, true);
    assert.equal(row.assessment, "linked-version-conflict");
  }
  put(money, "package.json", { name: "money", version: "2.0.0" });
  const restored = await query(shop, "inventory", { targets: "dependencies" });
  assert.equal(restored.results[0].dependency.match, "linked");
  assert.equal(restored.results[0].dependency.versionMismatch, undefined);
});

test("linked worktrees are never merged; page pins selection and refuses configuration changes", async t => {
  const { host, tmp, local, shop, apply } = setup(t);
  git(shop, "worktree", "add", "--detach", path.join(tmp, "copy0"));
  for (let i = 0; i < 9; i++) {
    const root = path.join(tmp, `copy${i}`);
    if (i) fs.mkdirSync(root);
    local.push({ id: `copy${i}`, label: `Copy ${i}`, project: "shop", root, ops: operations });
  }
  apply();
  const page = await query(shop, "inventory", { targets: "copies" });
  assert.equal(page.results.length, 8);
  assert.equal(page.results[1].key, `${host}:copy0`);
  assert.equal(page.remaining.length, 2);
  const more = await query(shop, "inventory", { targets: "copies", after: page.next });
  assert.deepEqual(more.results.map(r => r.key), page.remaining);
  assert.equal(more.results[0].snapshot.digest, null);
  local.pop(); apply();
  await assert.rejects(query(shop, "inventory", { targets: "copies", after: page.next }));
});

test("graph without index retains static import aliases and scan without files does not run", async t => {
  const { money, shop } = setup(t);
  const graph = await query(money, "graph", { targets: "consumers", search: "roundTax" });
  for (const row of graph.results) {
    assert.equal(row.status, "partial");
    assert.equal(row.items[0].alias, "cents");
    assert.deepEqual(row.items[0].possibleCalls, [2]);
  }
  assert(!fs.existsSync(path.join(shop, ".codegraph")));
  const empty = await query(money, "scan", { targets: "consumers" });
  assert.deepEqual(empty.results.map(r => r.status), ["not-run", "not-run"]);
  const denied = await query(money, "scan", { targets: "consumers", filesByTarget: { [graph.results[0].key]: ["../other.js"] } });
  assert(!denied.complete);
  assert.equal(denied.results[1].status, "not-run");
});

test("declared, locked, linked and copied packages have distinct evidence in both directions", async t => {
  const { shop, money } = setup(t);
  const installed = path.join(shop, "node_modules/money");
  async function inspect(kind, match, resolved) {
    const forward = await query(shop, "inventory", { targets: "dependencies" });
    const reverse = await query(money, "inventory", { targets: "consumers" });
    const consumer = reverse.results.find(r => r.project === "shop");
    for (const { dependency } of [forward.results[0], consumer]) {
      assert.equal(dependency.match, match);
      assert.equal(dependency.kind, kind);
      assert.equal(dependency.resolved, resolved);
      assert.equal(dependency.consumerSnapshot, consumer.snapshot.digest);
      assert(!JSON.stringify(dependency).includes(shop));
    }
    return consumer;
  }
  fs.unlinkSync(installed);
  await inspect("declared-link", "candidate", undefined);
  put(shop, "package-lock.json", { packages: { "../money": { version: "2.0.0" }, "node_modules/money": { link: true, resolved: "../money" } } });
  const locked = await inspect("locked-link", "linked", "2.0.0");
  fs.symlinkSync(money, installed, "junction");
  const linked = await inspect("installed-link", "linked", "2.0.0");
  assert.notEqual(linked.snapshot.digest, locked.snapshot.digest);
  fs.unlinkSync(installed);
  put(installed, "package.json", { name: "money", version: "2.0.0" });
  await inspect("installed-copy", "candidate", "2.0.0");
  put(installed, "package.json", { name: "money", version: "1.0.0" });
  const copy = await inspect("installed-copy", "mismatch", "1.0.0");
  assert.equal(copy.dependency.lockedVersion, "2.0.0");
  assert.equal(copy.assessment, "upgrade-risk-not-current-break");
});

test("unapproved installation links are not followed or confused with the declared library", async t => {
  const { shop, tmp } = setup(t);
  const installed = path.join(shop, "node_modules/money");
  const other = path.join(tmp, "private");
  put(other, "package.json", "PRIVATE_CANARY not JSON");
  fs.unlinkSync(installed);
  fs.symlinkSync(other, installed, "junction");
  const row = (await query(shop, "inventory", { targets: "dependencies" })).results[0];
  assert.equal(row.status, "complete");
  assert.equal(row.dependency.match, "candidate");
  assert.equal(row.dependency.resolved, undefined);
  assert(!JSON.stringify(row).includes(other));
  fs.unlinkSync(installed);
  fs.symlinkSync(other, path.join(shop, "node_modules/redirect"), "junction");
  // Lexical collapse of redirect/.. would falsely point at the approved money checkout.
  if (process.platform !== "win32") {
    fs.symlinkSync("redirect/../../../money", installed);
    const redirected = (await query(shop, "inventory", { targets: "dependencies" })).results[0];
    assert.notEqual(redirected.dependency.match, "linked");
  }
});

test("workspace locks respect approved ancestors from inside the package and invalidate consumer pins", async t => {
  const { tmp, local, apply } = setup(t);
  const mono = path.join(tmp, "mono");
  const pkg = path.join(mono, "apps/shop");
  const lib = path.join(mono, "packages/money");
  put(pkg, "package.json", { name: "shop", dependencies: { money: "workspace:*" } });
  put(lib, "package.json", { name: "money", version: "2.0.0" });
  const lock = version => put(mono, "package-lock.json", { packages: { "apps/shop": {}, "packages/money": { version }, "node_modules/money": { link: true, resolved: "packages/money" } } });
  lock("2.0.0");
  git(mono, "init", "-b", "main"); git(mono, "add", "."); git(mono, "commit", "-m", "workspace");
  local[0] = { ...local[0], root: pkg, rules: undefined };
  local[2] = { ...local[2], root: lib, rules: undefined };
  apply();
  const forward = snapshots => query(pkg, "inventory", { targets: "dependencies", snapshots });
  assert.equal((await forward()).results[0].dependency.match, "candidate");
  process.env.PI_HARNESS_PROJECT_DIRS += path.delimiter + mono;
  const preview = await forward();
  const dep = preview.results[0].dependency;
  assert.equal(dep.match, "linked");
  assert.equal(dep.resolved, "2.0.0");
  const selected = { targets: [preview.source] };
  const consumer = (await query(lib, "inventory", selected)).results[0];
  assert.equal(consumer.snapshot.digest, dep.consumerSnapshot);
  const snapshots = { [preview.source]: consumer.snapshot.digest };
  assert.equal((await forward(snapshots)).results[0].status, "complete");
  lock("1.0.0");
  const changed = (await query(lib, "inventory", { ...selected, snapshots })).results[0];
  assert.equal(changed.status, "stale");
  assert.equal(changed.dependency.resolved, "1.0.0");
  assert.equal((await forward(snapshots)).results[0].status, "stale");
  git(pkg, "init", "-b", "main");
  assert.equal((await forward()).results[0].dependency.match, "candidate");
});

test("workspace picker only adds the explicitly confirmed subpackage and no remote route", async t => {
  const { shop, money } = setup(t);
  const picker = require("../src/project-scope").pickWorkspace;
  const cwd = money;
  put(shop, "pkg/package.json", { name: "extra" });
  async function choose(answer) {
    const selections = [shop, "commerce", "New project…"];
    const inputs = ["pkg", "Extra", "Subpackage"];
    await picker({ cwd, hasUI: true, ui: { select: async () => selections.shift(), input: async () => inputs.shift(), confirm: async () => answer, notify() {} } });
  }
  await choose(false);
  assert.equal(load().local.length, 3);
  await choose(true);
  assert.equal(load().local.length, 4);
  assert.equal(load().peers.length, 0);
  assert.equal(active(load(), path.join(shop, "pkg")).label, "Subpackage");
});

test("commented and quoted imports and calls do not become consumer evidence", async t => {
  const { shop, money, host } = setup(t);
  put(shop, "src/main.js", `/*
import { roundTax } from 'money';
*/
const sample = \`
import { roundTax as fake } from 'money';
\`;
import { roundTax as cents } from 'money';
// cents(1);
const doc = 'cents(2)';
cents(3);
import { other /*, roundTax as hidden, */ } from 'money';
`);
  const row = (await query(money, "graph", { targets: [`${host}:shop`], search: "roundTax" })).results[0];
  assert.deepEqual(row.items.map(item => [item.alias, item.range.startLine, item.possibleCalls]), [["cents", 7, [10]]]);
});
