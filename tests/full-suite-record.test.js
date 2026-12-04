"use strict";
const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const { KEEP_RECORDS, readSuiteRecord, suiteRecordDir, writeSuiteRecord } = require("../src/full-suite-record");
const { tmpFixture } = require("./helpers/tmp-fixture");

const dir = tmpFixture("full-suite-record-");
const revision = (index) => `content:${index.toString(16).padStart(64, "0")}`;

// Records live in Pi's agent directory, so every checkout of a revision shares one.
assert.equal(suiteRecordDir({ PI_CODING_AGENT_DIR: dir }), path.join(dir, "memory-rollout", "suite-records"));

const passed = writeSuiteRecord({ dir, revision: revision(1), failed: 0, testFiles: 12, now: Date.parse("2026-11-01T00:00:00Z") });
assert.deepEqual(readSuiteRecord({ dir, revision: revision(1) }), passed);
assert.equal(passed.ok, true);
assert.equal((fs.statSync(path.join(dir, `${"0".repeat(63)}1.json`)).mode & 0o777), 0o600);
assert.equal(readSuiteRecord({ dir, revision: revision(2) }), null, "another revision has no record");
assert.equal(readSuiteRecord({ dir, revision: "content:not-a-hash" }), null);
assert.throws(() => writeSuiteRecord({ dir, revision: "../escape", failed: 0, testFiles: 1 }), /invalid implementation revision/);

// The latest run for a revision replaces the earlier one, passing or not.
assert.equal(writeSuiteRecord({ dir, revision: revision(1), failed: 2, testFiles: 12 }).ok, false);
assert.equal(readSuiteRecord({ dir, revision: revision(1) }).failed, 2);

// Retention is bounded across runs: only the newest records are kept.
for (let index = 2; index <= KEEP_RECORDS + 5; index += 1) {
  writeSuiteRecord({ dir, revision: revision(index), failed: 0, testFiles: 1 });
  const file = path.join(dir, `${index.toString(16).padStart(64, "0")}.json`);
  const at = new Date(Date.parse("2026-11-01T00:00:00Z") + index * 1000);
  fs.utimesSync(file, at, at);
}
writeSuiteRecord({ dir, revision: revision(KEEP_RECORDS + 6), failed: 0, testFiles: 1 });
assert.equal(fs.readdirSync(dir).length, KEEP_RECORDS);
assert.notEqual(readSuiteRecord({ dir, revision: revision(KEEP_RECORDS + 6) }), null, "the newest record is kept");
assert.equal(readSuiteRecord({ dir, revision: revision(2) }), null, "the oldest records are pruned");

fs.rmSync(dir, { recursive: true, force: true });
console.log("full suite record tests passed");
