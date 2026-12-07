"use strict";

const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const { tmpFixture } = require("./helpers/tmp-fixture");
const { assertPrivateMode, CAPABILITIES } = require("./helpers/capabilities");
const { SwarmJournal, processIdentity, describeOwnerLiveness } = require("../src/swarm-journal");
const { stateDigest } = require("../src/swarm-reducer");

const RUN = "swarm_00000000000000aa";
const tmp = tmpFixture("pi-swarm-journal-");
const cwd = tmp;

function freshJournal(runId = RUN) {
  const journal = new SwarmJournal({ cwd, runId });
  journal.createManifest({ task: "Audit", title: "Audit", mutation: "read-only", limits: { maxPosts: 8 } });
  const ownership = journal.acquireOwner({ reason: "test" });
  assert.equal(ownership.owned, true);
  return journal;
}

function appendCreated(journal) {
  return journal.append({
    type: "run.created",
    actor: { kind: "operator", id: "operator" },
    payload: { task: "Audit", title: "Audit", limits: { maxPosts: 8 }, mutation: "read-only", deadlineAt: "2026-01-01T01:00:00.000Z" },
    idempotencyKey: `${journal.runId}:created`,
  });
}

// Manifest, owner and journal files live under private storage.
const journal = freshJournal();
appendCreated(journal);
const runDir = path.join(cwd, ".pi", "swarm", "runs", RUN);
assert.ok(fs.existsSync(path.join(runDir, "manifest.json")));
assert.ok(fs.existsSync(path.join(runDir, "owner.json")));
assert.ok(fs.existsSync(path.join(runDir, "events.jsonl")));
if (CAPABILITIES.posixModes) {
  assertPrivateMode(runDir, 0o700);
  assertPrivateMode(path.join(runDir, "events.jsonl"), 0o600);
  assertPrivateMode(path.join(runDir, "owner.json"), 0o600);
}

// Append is idempotent by key and refuses a conflicting reuse.
const first = appendCreated(journal);
assert.equal(first.deduped, true, "repeating the same event is deduplicated");
assert.equal(journal.readEvents().events.length, 1);
assert.throws(
  () => journal.append({ type: "run.created", actor: { kind: "operator", id: "operator" }, payload: { task: "different" }, idempotencyKey: `${RUN}:created` }),
  /idempotency key reused with different content/,
);
assert.throws(() => journal.append({ type: "run.paused", actor: { kind: "operator", id: "operator" }, payload: {}, idempotencyKey: "" }), /idempotencyKey/);

// Replay produces the same state and digest as the incremental cache.
const replayState = journal.state();
assert.equal(replayState.run.state, "planning");
const digest = stateDigest(replayState);

// Content is stored privately with a verifiable digest and refuses tampering.
const stored = journal.writeContent({ contentId: "content_1", body: "evidence body" });
assert.equal(journal.readContent("content_1").body, "evidence body");
assert.equal(stored.digest, journal.readContent("content_1").sha256);
const contentFile = path.join(runDir, "content", "content_1.json");
const tampered = JSON.parse(fs.readFileSync(contentFile, "utf8"));
tampered.body = "tampered body";
fs.writeFileSync(contentFile, JSON.stringify(tampered), { mode: 0o600 });
assert.throws(() => journal.readContent("content_1"), /content digest mismatch/);

// A snapshot is disposable: it is compared with replay and never overwrites it.
journal.writeSnapshot(replayState);
assert.equal(journal.snapshotCheck(replayState).consistent, true);
const snapshotFile = path.join(runDir, "snapshot.json");
const snapshot = JSON.parse(fs.readFileSync(snapshotFile, "utf8"));
snapshot.digest = "0".repeat(64);
fs.writeFileSync(snapshotFile, JSON.stringify(snapshot), { mode: 0o600 });
assert.equal(journal.snapshotCheck(replayState).consistent, false, "a stale snapshot is reported, replay wins");
assert.equal(stateDigest(journal.state()), digest);

// A corrupt line is refused, not skipped.
const eventsFile = path.join(runDir, "events.jsonl");
const corruptJournal = freshJournal("swarm_00000000000000bb");
appendCreated(corruptJournal);
fs.appendFileSync(eventsFile.replace(RUN, "swarm_00000000000000bb"), "{not json}\n");
assert.throws(() => corruptJournal.readEvents(), /is corrupt at line/);

// A partial trailing write is quarantined and excluded, preserving evidence.
const truncatedJournal = freshJournal("swarm_00000000000000cc");
appendCreated(truncatedJournal);
const truncatedFile = eventsFile.replace(RUN, "swarm_00000000000000cc");
fs.appendFileSync(truncatedFile, '{"schemaVersion":1,"runId":"swarm_00000000000000cc","seq":2');
const read = truncatedJournal.readEvents();
assert.equal(read.events.length, 1, "the complete event survives");
assert.ok(read.diagnostics.truncatedTail, "the interrupted tail is reported");
assert.ok(read.diagnostics.quarantinedFile && fs.existsSync(read.diagnostics.quarantinedFile), "the interrupted tail is preserved for recovery");
assert.equal(truncatedJournal.state().seq, 1);

// Sequence gaps and duplicates are diagnostics, not silently reordered state.
const gapJournal = freshJournal("swarm_00000000000000dd");
const gapFile = eventsFile.replace(RUN, "swarm_00000000000000dd");
fs.writeFileSync(gapFile, `${JSON.stringify({
  schemaVersion: 1,
  runId: "swarm_00000000000000dd",
  seq: 1,
  eventId: "evt_1",
  type: "run.created",
  recordedAt: new Date().toISOString(),
  ownerEpoch: 1,
  actor: { kind: "operator", id: "operator" },
  idempotencyKey: "k1",
  causationId: null,
  correlationId: null,
  payload: { task: "t", title: "t", limits: {}, mutation: "read-only" },
})}\n${JSON.stringify({
  schemaVersion: 1,
  runId: "swarm_00000000000000dd",
  seq: 3,
  eventId: "evt_3",
  type: "run.paused",
  recordedAt: new Date().toISOString(),
  ownerEpoch: 1,
  actor: { kind: "operator", id: "operator" },
  idempotencyKey: "k3",
  causationId: null,
  correlationId: null,
  payload: { reason: "gap" },
})}\n`, { mode: 0o600 });
const gapRead = gapJournal.readEvents();
assert.deepEqual(gapRead.diagnostics.gaps, [{ after: 1, before: 3 }]);
assert.equal(gapJournal.state().run.state, "planning", "the fold refuses to apply an event after a gap");

// Ownership: a live owner cannot be stolen; a provably dead one needs takeover.
const fencingJournal = freshJournal("swarm_00000000000000ee");
const ownerFile = path.join(cwd, ".pi", "swarm", "runs", "swarm_00000000000000ee", "owner.json");
const deadOwner = { schemaVersion: 1, runId: "swarm_00000000000000ee", epoch: 1, pid: 999999, startTicks: 1, bootId: processIdentity().bootId, host: processIdentity().host, acquiredAt: new Date().toISOString(), reason: "dead" };
fs.writeFileSync(ownerFile, JSON.stringify(deadOwner), { mode: 0o600 });
const replacement = new SwarmJournal({ cwd, runId: "swarm_00000000000000ee" });
const refused = replacement.acquireOwner({ reason: "recover" });
assert.equal(refused.owned, false);
assert.equal(refused.reason, "stale-owner-requires-explicit-takeover");
const taken = replacement.acquireOwner({ takeover: true, reason: "recover" });
assert.equal(taken.owned, true);
assert.equal(taken.epoch, 2);
assert.equal(taken.replaced.epoch, 1);
assert.throws(() => fencingJournal.append({ type: "run.paused", actor: { kind: "operator", id: "operator" }, payload: {}, idempotencyKey: "stale" }), /ownership changed/);

// An owner on another host is uncertain: only an operator-forced takeover applies.
const uncertainJournal = new SwarmJournal({ cwd, runId: "swarm_00000000000000ff" });
uncertainJournal.createManifest({ task: "t", title: "t", mutation: "read-only", limits: {} });
const uncertainOwnerFile = path.join(cwd, ".pi", "swarm", "runs", "swarm_00000000000000ff", "owner.json");
fs.writeFileSync(uncertainOwnerFile, JSON.stringify({ schemaVersion: 1, runId: "swarm_00000000000000ff", epoch: 1, pid: 4242, startTicks: 7, bootId: "other-boot", host: "other-host" }), { mode: 0o600 });
const uncertain = new SwarmJournal({ cwd, runId: "swarm_00000000000000ff" });
assert.equal(uncertain.acquireOwner({ reason: "recover" }).reason, "owner-liveness-uncertain");
assert.equal(uncertain.acquireOwner({ takeover: true, reason: "recover" }).owned, false, "a dead-boot owner is not a certain-death case across hosts");
const forced = uncertain.acquireOwner({ force: true, reason: "operator-forced" });
assert.equal(forced.owned, true);
assert.equal(forced.uncertain, true);
assert.equal(forced.epoch, 2);
assert.equal(uncertain.readOwner().uncertainTakeover, true);

// Liveness classification distinguishes same-process, dead and uncertain owners.
const identity = processIdentity();
assert.equal(describeOwnerLiveness(identity, identity).reason, "same-process");
assert.equal(describeOwnerLiveness({ pid: 999999, host: identity.host, bootId: identity.bootId, startTicks: 1 }, identity).certainDead, true);
assert.equal(describeOwnerLiveness({ pid: 4242, host: "elsewhere", bootId: identity.bootId, startTicks: 1 }, identity).certainDead, false);
assert.equal(describeOwnerLiveness({ pid: 0 }, identity).reason, "owner-record-invalid");
assert.equal(describeOwnerLiveness({ pid: identity.pid, host: identity.host, bootId: "previous-boot", startTicks: 1 }, identity).reason, "owner-from-previous-boot");

// Release is epoch-fenced and idempotent.
assert.deepEqual(uncertain.releaseOwner({ epoch: 1 }), { released: false, reason: "stale-owner-epoch" });
assert.deepEqual(uncertain.releaseOwner(), { released: true });
assert.deepEqual(uncertain.releaseOwner(), { released: true, alreadyReleased: true });
assert.equal(uncertain.ownerEpoch, null);

// A missing journal is an empty run, not an error.
const empty = new SwarmJournal({ cwd, runId: "swarm_0000000000000100" });
assert.deepEqual(empty.readEvents().events, []);
assert.equal(empty.state().run.state, "created");

console.log("swarm-journal tests passed");
