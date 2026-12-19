"use strict";

const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const { setup, put, create } = require("./fixtures/workspace");
const { query } = require("../src/workspace/query");
const { review, publications } = require("../src/workspace/sharing");
const { workspaceMemory } = require("../src/integration-boundary");

function save(cwd, content, title = "Rounding") {
  const service = workspaceMemory(cwd);
  assert(service.enabled, "synthetic vault not ready");
  const result = service.save({ kind: "decision", title, content, verification: "verified", sourceFingerprints: ["fixture"], evidenceIds: ["synthetic"] }, { apply: true, explicit: true });
  assert(result.applied, result.reason);
  return result.entry.id;
}
function approve(cwd, input, op = "publish") {
  const preview = review(cwd, op, input);
  assert.equal(preview.applied, false);
  assert.throws(() => review(cwd, op, input, "wrong"));
  review(cwd, op, input, preview.digest);
}
const recall = (cwd, targets = "dependencies") => query(cwd, "recall", { shared: true, query: "rounding", targets });

test("only reviewed facts, direct audience and installed version; integrity rejection, disabled posture and withdrawal", async t => {
  const { shop, billing, money } = setup(t);
  const entry = save(money, "Rounding ties go to even cents.");
  save(money, "Rounding PRIVATE_CANARY stays local.", "Private rounding");
  assert.equal((await recall(shop)).shared.length, 0);
  const policy = { entry, topic: "rounding", audience: ["shop", "billing"], version: "2" };
  approve(money, policy);
  assert(!JSON.stringify(publications()).includes("even cents"));
  const hit = await recall(shop);
  assert.equal(hit.shared.length, 1);
  assert(!JSON.stringify(hit).includes("PRIVATE_CANARY"));
  put(shop, "package-lock.json", { packages: { "../money": { version: "2.0.0" }, "node_modules/money": { link: true, resolved: "../money" } } });
  put(money, "package.json", { name: "money", version: "3.0.0" });
  assert.equal((await recall(shop)).shared.length, 0, "a contradictory link cannot qualify for the v2 rule");
  put(money, "package.json", { name: "money", version: "2.0.0" });
  assert.equal((await recall(billing)).shared.length, 0);
  put(billing, "package-lock.json", { packages: { "node_modules/money": { version: "2.0.0" } } });
  assert.equal((await recall(billing)).shared.length, 1);
  approve(money, { entry }, "withdraw");
  assert.equal((await recall(shop)).shared.length, 0);
  approve(money, policy);
  fs.appendFileSync(workspaceMemory(money).store.notePath("decision"), "altered");
  assert.equal((await recall(shop)).results[0].reason, "integrity");
  process.env.PI_PROJECT_MEMORY = "0";
  assert.equal((await recall(shop)).complete, false);
  assert((await query(shop, "search", { targets: "self", query: "roundTax" })).results[0].items.length);
});

test("copies retain independent decisions: same topic conflicts need review and cannot be published sideways", async t => {
  const { tmp, shop, local, apply, billing } = setup(t);
  const copy = create(path.join(tmp, "copy"), "shop");
  local.push({ ...local[0], root: copy, id: "copy" }); apply();
  for (const [cwd, rule] of [[shop, "Rounding requires integers."], [copy, "Rounding requires decimals."]]) {
    const entry = save(cwd, rule);
    assert.throws(() => review(cwd, "publish", { entry, topic: "rounding", audience: ["billing"] }));
    approve(cwd, { entry, topic: "rounding", audience: ["shop"] });
  }
  const shared = (await recall(copy, "copies")).shared;
  assert.equal(shared[0].claims.length, 2);
  assert.equal(shared[0].reviewRequired, true);
  const unrelated = save(shop, "Shopping carts expire daily.", "Expiration");
  approve(shop, { entry: unrelated, topic: "cart", audience: ["shop"] });
  const search = () => query(copy, "recall", { targets: "copies", shared: true, query: "decimals" });
  const asymmetric = await search();
  assert.equal(asymmetric.shared.length, 1);
  assert.equal(asymmetric.shared[0].claims.length, 2);
  assert.equal(asymmetric.shared[0].reviewRequired, true);
  assert.deepEqual(asymmetric.results.flatMap(row => row.items.map(item => item.content)).sort(),
    ["Rounding requires decimals.", "Rounding requires integers."]);
  assert.equal((await recall(billing)).shared.length, 0);
  local[0].ops = ["inventory"]; apply();
  const denied = await search();
  assert.equal(denied.complete, false);
  assert.equal(denied.shared[0].coverage, "incomplete");
  assert.equal(denied.shared[0].reviewRequired, true);
  assert(!JSON.stringify(denied).includes("requires integers"));
});

test("same-owner topic conflicts survive asymmetric search; capped and paged claims require review", async t => {
  const { tmp, shop, local, apply } = setup(t);
  for (const [title, content] of [["Daily", "Carts expire daily."], ["Weekly", "Carts expire weekly."]]) {
    approve(shop, { entry: save(shop, content, title), topic: "cart", audience: ["shop"] });
  }
  const search = (options = {}) => query(shop, "recall", { shared: true, targets: "copies", query: "weekly", ...options });
  const both = await search();
  assert.equal(both.shared[0].claims.length, 2);
  assert.equal(both.shared[0].coverage, "complete");
  const capped = await search({ limit: 1 });
  assert.equal(capped.complete, false);
  assert.equal(capped.results[0].items[0].title, "Weekly");
  assert.equal(capped.shared[0].coverage, "incomplete");
  assert.equal(capped.shared[0].reviewRequired, true);
  for (let i = 0; i < 8; i++) {
    const root = create(path.join(tmp, `extra${i}`), "shop");
    local.push({ ...local[0], id: `extra${i}`, root });
  }
  apply();
  const paged = await search();
  assert.equal(paged.remainingCount, 1);
  assert.equal(paged.shared[0].coverage, "incomplete");
  assert.equal(paged.shared[0].reviewRequired, true);
});
