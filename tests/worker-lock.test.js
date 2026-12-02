"use strict";

// The worker-slot lease: exclusive creation names a live owner, a released slot
// is reusable, and a record whose owner is gone is reclaimed rather than
// blocking capacity forever.
const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const { acquireWorkerSlot, lockPath, releaseWorkerSlot, verifyWorkerSlot } = require("../src/worker-lock.js");
const { processIdentity } = require("../src/process-data.js");
const { tmpFixture } = require("./helpers/tmp-fixture");

const root = tmpFixture("pi-worker-lock-");
fs.mkdirSync(root, { recursive: true, mode: 0o700 });

const first = acquireWorkerSlot(root, 2);
assert.ok(first, "the first slot is available");
assert.equal(first.index, 0);
const second = acquireWorkerSlot(root, 2);
assert.ok(second, "the second slot is available");
assert.equal(second.index, 1);
assert.equal(acquireWorkerSlot(root, 2), null, "capacity is exhausted while both records are live");

// The record names the owner and its creation time, not just a bare token.
const record = JSON.parse(fs.readFileSync(lockPath(root, 0), "utf8"));
assert.equal(record.pid, process.pid);
assert.equal(record.startTime, String(processIdentity(process.pid).startTime));
assert.equal(verifyWorkerSlot(root, 0, first.token).index, 0, "the owning token verifies");
assert.throws(() => verifyWorkerSlot(root, 0, "not-the-token"), /no longer owned/, "a foreign token is refused");

releaseWorkerSlot(first);
assert.equal(fs.existsSync(lockPath(root, 0)), false, "release removes the record");
const reused = acquireWorkerSlot(root, 2);
assert.ok(reused, "a released slot is reusable");
assert.equal(reused.index, 0);
releaseWorkerSlot(second);
releaseWorkerSlot(reused);

// A record naming a dead process is stale and is reclaimed by the next acquirer.
fs.writeFileSync(lockPath(root, 1), JSON.stringify({ token: "dead-owner", pid: 999_999_999, startTime: "1" }), { mode: 0o600 });
const free = acquireWorkerSlot(root, 2);
assert.equal(free.index, 0, "the free slot is taken first");
const reclaimed = acquireWorkerSlot(root, 2);
assert.ok(reclaimed, "a stale record does not block capacity");
assert.equal(reclaimed.index, 1);
releaseWorkerSlot(free);
releaseWorkerSlot(reclaimed);

// An unreadable record is treated as stale, not as a permanent lock.
const occupied = acquireWorkerSlot(root, 2);
assert.equal(occupied.index, 0);
fs.writeFileSync(lockPath(root, 1), "not json", { mode: 0o600 });
const recovered = acquireWorkerSlot(root, 2);
assert.ok(recovered, "an unreadable record is reclaimed");
assert.equal(recovered.index, 1);
releaseWorkerSlot(occupied);
releaseWorkerSlot(recovered);
assert.equal(fs.readdirSync(root).filter((name) => name.endsWith(".lock")).length, 0, "no records remain");

fs.rmSync(root, { recursive: true, force: true });
console.log("worker-lock tests passed");
