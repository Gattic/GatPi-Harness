"use strict";

const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const { execFileSync } = require("node:child_process");
const { setup, git, put } = require("./fixtures/workspace");
const registry = require("../src/workspace/registry");
const { query } = require("../src/workspace/query");
const { heartbeat, observation } = require("../src/workspace/presence");
const { workspaceMemory } = require("../src/integration-boundary");
const { review } = require("../src/workspace/sharing");
const fleet = process.env.GATPI_TEST_FLEET;

function home(dir) {
  process.env.HOME = dir;
  process.env.USERPROFILE = dir;
  process.env.PI_CODING_AGENT_DIR = path.join(dir, "agent");
  process.env.PI_OBSIDIAN_VAULT = path.join(dir, "vault");
  fs.mkdirSync(path.join(dir, "vault"), { recursive: true });
}
function publish(root, content) {
  const saved = workspaceMemory(root).save({ kind: "decision", title: "Units", content, verification: "verified", sourceFingerprints: ["fixture"], evidenceIds: ["proof"] }, { apply: true, explicit: true });
  const input = { entry: saved.entry.id, audience: ["shop"], topic: "units" };
  review(root, "publish", input, review(root, "publish", input).digest);
  return input;
}

test("isolated hosts, real stdio relay, disconnected/conflicting publications and revocation", { skip: !fleet || process.platform === "win32" ? "set GATPI_TEST_FLEET to the Fleet source worktree on Unix" : false }, async t => {
  const { tmp, input, shop, money, billing } = setup(t);
  const desk = path.join(tmp, "workstation");
  const copy = path.join(desk, "somewhere", "checkout");
  fs.mkdirSync(path.dirname(copy), { recursive: true });
  git(tmp, "clone", "--quiet", shop, copy);
  const cli = path.resolve("src/workspace/cli.js");
  const relay = path.join(fleet, "src/relay/main.ts");
  const runtime = path.join(fleet, "src/manager/remote/workspace.ts");
  // No network: replace ssh inside this fixture only. The receiver is a
  // separate Node process with a different HOME, vault and scope.
  const bin = path.join(tmp, "bin");
  put(bin, "ssh", `#!/bin/sh
set -eu
case "$*" in *StrictHostKeyChecking=yes*workspace) ;; *) exit 21 ;; esac
case "$*" in *" todesk "*) HOME="$TEST_DESK" ;; *" totop "*) HOME="$TEST_TOP" ;; *) exit 22 ;; esac
export HOME USERPROFILE="$HOME" PI_CODING_AGENT_DIR="$HOME/agent" PI_OBSIDIAN_VAULT="$HOME/vault"
export PI_HARNESS_PROJECT_DIRS="$(cat "$HOME/scope")"
cd "$HOME"
if [ -f offline ]; then exit 23; fi
if [ -f slow ]; then exec sleep 3; fi
exec "$TEST_NODE" "$TEST_RELAY" workspace
`);
  fs.chmodSync(path.join(bin, "ssh"), 0o700);
  Object.assign(process.env, { TEST_TOP: tmp, TEST_DESK: desk, TEST_NODE: process.execPath, TEST_RELAY: relay, PATH: `${bin}:${process.env.PATH}` });
  const topID = registry.init();
  const topLocal = input.local;
  const other = [{ ...topLocal[0], id: "copy", label: "Shop desk", root: copy }];
  home(desk);
  const deskID = registry.init();
  const allowed = [...registry.operations];
  function configure(isTop, receive = allowed, peerKey) {
    const dir = isTop ? tmp : desk;
    home(dir);
    const local = isTop ? topLocal : other;
    const remote = isTop ? other : topLocal;
    const scope = local.map(c => c.root).join(path.delimiter);
    process.env.PI_HARNESS_PROJECT_DIRS = scope;
    put(dir, "scope", scope);
    const peer = { publicKey: peerKey || (isTop ? deskID : topID).publicKey, alias: isTop ? "todesk" : "totop", checkouts: remote.map(({ id, project, label }) => ({ id, project, label })), routes: ["shop", "money"].map(id => ({ here: isTop ? id : "copy", there: isTop ? "copy" : id, send: allowed, receive })) };
    const plan = { catalog: input.catalog, local, peers: [peer] };
    const cwd = local[0].root;
    registry.configure(cwd, plan, registry.configure(cwd, plan).digest);
    execFileSync(process.execPath, [cli, "link", runtime], { cwd });
  }
  configure(false);
  const stop = heartbeat(copy);
  const seen = observation(registry.load().local[0]);
  assert.equal(seen.presence, "active");
  assert.equal(observation(registry.load().local[0], Date.now() + 60000).presence, "unknown");
  const policy = publish(copy, "Units use decimal numbers.");
  put(copy, "src/main.js", "import { roundTax as cents } from 'money';\ncents(123);\nconst side = 'desk';\n");
  configure(true);
  put(shop, "src/main.js", "const side = 'laptop';\n");
  put(billing, "private.js", "side PRIVATE_CANARY\n");
  const remoteKey = `${deskID.host}:copy`;
  const privateSearch = await query(shop, "search", { targets: [remoteKey], query: `token = ${"A".repeat(40)}` });
  assert.equal(privateSearch.results[0].status, "unavailable");
  const started = Date.now();
  let first;
  const result = await query(shop, "search", { targets: "copies", query: "side" }, { progress: () => { first = Date.now() - started; } });
  assert(result.complete, JSON.stringify(result));
  assert.equal(result.results[1].key, remoteKey);
  assert.match(result.results[0].items[0].snippet, /laptop/);
  assert.match(result.results[1].items[0].snippet, /desk/);
  assert.equal(result.results[0].snapshot.head, result.results[1].snapshot.head);
  assert.notEqual(result.results[0].snapshot.digest, result.results[1].snapshot.digest);
  assert(!JSON.stringify(result).includes("PRIVATE_CANARY"));
  console.log(JSON.stringify({ firstLocalMs: first, totalMs: Date.now() - started, bytes: Buffer.byteLength(JSON.stringify(result)), version: result.results[1].providerVersion }));
  const graph = await query(money, "graph", { targets: [remoteKey], search: "roundTax" });
  assert.equal(graph.results[0].reason, "missing-local-index", JSON.stringify(graph));
  assert.equal(graph.results[0].items[0].alias, "cents");
  const scan = await query(money, "scan", { targets: [remoteKey], filesByTarget: { [remoteKey]: ["src/main.js"] } });
  assert.equal(scan.results[0].items?.[0]?.evidence, "finding", JSON.stringify(scan));
  assert.equal(scan.results[0].status, "partial");
  assert(!fs.existsSync(path.join(copy, ".codegraph")));
  git(copy, "switch", "-c", "other");
  const live = await query(shop, "presence", { targets: "copies" });
  assert.equal(live.results[1].presence, "active");
  assert.equal(live.results[1].snapshot.branch, "other");
  assert.deepEqual(live.overlaps[0].paths, ["src/main.js"]);
  put(desk, "offline", "1");
  publish(shop, "Units use integer cents.");
  const recall = () => query(shop, "recall", { targets: "copies", shared: true, query: "Units" });
  const offline = await recall();
  assert.equal(offline.results[1].status, "unavailable");
  assert.equal(offline.shared[0].coverage, "incomplete");
  assert.equal(offline.shared[0].reviewRequired, true);
  assert(!JSON.stringify(offline).includes("decimal numbers"));
  fs.unlinkSync(path.join(desk, "offline"));
  put(desk, "slow", "1");
  let localProgress = false;
  const abort = new AbortController();
  const partial = await query(shop, "search", { targets: "copies", query: "side" }, { signal: abort.signal, progress: () => { localProgress = true; abort.abort(); } });
  assert(localProgress && !partial.complete);
  fs.unlinkSync(path.join(desk, "slow"));
  const shared = await recall();
  assert(shared.shared[0].reviewRequired, JSON.stringify(shared));
  const asymmetric = await query(shop, "recall", { targets: "copies", shared: true, query: "integer" });
  assert.equal(asymmetric.shared[0].coverage, "complete");
  assert.equal(asymmetric.shared[0].claims.length, 2);
  assert.equal(asymmetric.shared[0].reviewRequired, true);
  assert.equal(asymmetric.results[1].items[0].content, "Units use decimal numbers.");
  configure(false);
  const reverse = await query(copy, "search", { targets: "copies", query: "side" });
  assert.match(reverse.results[1].items[0].snippet, /laptop/);
  const withdrawal = { entry: policy.entry };
  review(copy, "withdraw", withdrawal, review(copy, "withdraw", withdrawal).digest);
  stop();
  configure(true);
  const withdrawn = await recall();
  assert(!JSON.stringify(withdrawn).includes("decimal numbers"));
  assert.equal(withdrawn.shared[0].coverage, "complete");
  assert.equal(withdrawn.shared[0].reviewRequired, false);
  configure(false, ["inventory", "search"]);
  configure(true);
  const noText = await query(shop, "search", { targets: [remoteKey], query: "side" });
  assert.equal(noText.results[0].items[0].snippet, undefined);
  configure(false, []);
  configure(true);
  const denied = await query(shop, "search", { targets: [remoteKey], query: "side" });
  assert.equal(denied.results[0].status, "denied");
  assert(!JSON.stringify(denied).includes("desk';"));
  for (const dir of [tmp, desk]) {
    const audit = fs.readFileSync(path.join(dir, ".config", "gatpi-workspace", "requests.jsonl"), "utf8");
    assert.doesNotMatch(audit, /side|src\/main|integer|decimal|PRIVATE_CANARY/);
    const events = audit.trim().split("\n").map(line => JSON.parse(line));
    for (const event of events) {
      assert.deepEqual(Object.keys(event).sort(), ["counts", "decision", "ms", "op", "peer", "time"]);
      assert.deepEqual(Object.keys(event.counts).sort(), ["items", "paths", "scanned", "sessions", "tests"]);
      assert(Object.values(event.counts).every(n => Number.isInteger(n) && n >= 0 && n <= 65536));
    }
    assert(events.some(e => e.op === "search" && e.decision === "complete" && e.counts.items === 1));
    assert(events.some(e => e.op === "scan" && e.counts.scanned === 1 && e.counts.items === 1));
    assert(events.some(e => e.decision === "denied" && Object.values(e.counts).every(n => n === 0)));
  }
  home(path.join(tmp, "replacement"));
  const otherIdentity = registry.init();
  configure(true, allowed, otherIdentity.publicKey);
  const rekeyed = await query(shop, "search", { targets: "copies", query: "side" });
  assert.equal(rekeyed.results[1].status, "unavailable");
  assert(!rekeyed.results[1].items);
  assert.equal(git(money, "status", "--porcelain"), "");
});
