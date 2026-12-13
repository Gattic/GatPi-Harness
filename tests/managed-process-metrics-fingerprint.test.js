#!/usr/bin/env node
"use strict";

const assert = require("node:assert/strict");
const childProcess = require("node:child_process");
const fs = require("node:fs");
const path = require("node:path");

// Every tree fingerprint capture launches the tree-fingerprint worker, so counting
// those launches counts captures. tree-fingerprint.js binds spawnSync when it is
// first required, so the wrapper must be installed before the modules below load.
const realSpawnSync = childProcess.spawnSync;
let captures = 0;
childProcess.spawnSync = (command, args, ...rest) => {
  if (String(args?.[0]).endsWith("tree-fingerprint-worker.js")) captures += 1;
  return realSpawnSync(command, args, ...rest);
};

const { attachRun, finishRun } = require("../src/run-deck.js");
const { emptyUsage, managedProcessMetrics, recordManagedProcessEvent, writePrivateJson } = require("../src/managed-process-metrics.js");
const { tmpFixture } = require("./helpers/tmp-fixture");

function finishedRun(cwd, name) {
  const run = attachRun(cwd, { name, logPath: "none.log" });
  finishRun(cwd, run.runId, { status: "finished" });
}

function finishedJob(cwd, id) {
  writePrivateJson(path.join(cwd, ".pi", "jobs", `${id}.json`), { startedAt: new Date().toISOString(), managedUsage: { ...emptyUsage(), starts: 1 } });
  recordManagedProcessEvent(cwd, "bg_run", id, "final-evidence", { category: "succeeded" });
}

// final evidence recorded without a tree fingerprint, which cannot be current
function runWithoutFingerprint(cwd) {
  writePrivateJson(path.join(cwd, ".pi", "run-deck", "run-no-fingerprint-0000.json"), {
    runId: "run-no-fingerprint-0000",
    startedAt: new Date().toISOString(),
    managedUsage: { ...emptyUsage(), starts: 1, finalEvidence: 1, finalEvidenceRecorded: true, finalCategory: "succeeded" },
  });
}

// One metrics call summarizes jobs, runs and their total over the same tree.
const shared = tmpFixture("pi-managed-metrics-fingerprint-");
fs.writeFileSync(path.join(shared, "work.txt"), "before\n");
for (let index = 0; index < 3; index++) finishedRun(shared, `run ${index}`);
for (const id of ["job-aaaa", "job-bbbb"]) finishedJob(shared, id);

captures = 0;
const current = managedProcessMetrics(shared);
assert.equal(captures, 1, "jobs, runs and total share one capture");
assert.equal(current.byKind.bg_run.currentFinalEvidence, 2);
assert.equal(current.byKind.run_deck.currentFinalEvidence, 3);
assert.equal(current.total.currentFinalEvidence, 5);
assert.equal(current.total.staleFinalEvidence, 0);

fs.appendFileSync(path.join(shared, "work.txt"), "after\n");
captures = 0;
const stale = managedProcessMetrics(shared);
assert.equal(stale.total.staleFinalEvidence, 5, "a changed tree still makes all the evidence stale");
assert.equal(stale.total.currentFinalEvidence, 0);
assert.equal(captures, 1);

// Nothing to compare: no capture.
const bare = tmpFixture("pi-managed-metrics-fingerprint-bare-");
attachRun(bare, { name: "never finished", logPath: "none.log" });
captures = 0;
assert.equal(managedProcessMetrics(bare).total.targets, 1);
assert.equal(captures, 0, "records without final evidence need no tree");

runWithoutFingerprint(bare);
captures = 0;
const noFingerprint = managedProcessMetrics(bare).total;
assert.equal(noFingerprint.staleFinalEvidence, 1, "evidence without a fingerprint is stale");
assert.equal(noFingerprint.currentFinalEvidence, 0);
assert.equal(captures, 0, "no record has a fingerprint, so the tree is never captured");

// One fingerprinted record is enough to need the tree, once.
finishedRun(bare, "finished run");
captures = 0;
const mixed = managedProcessMetrics(bare).total;
assert.equal(mixed.currentFinalEvidence, 1);
assert.equal(mixed.staleFinalEvidence, 1);
assert.equal(captures, 1);

console.log("managed process metrics fingerprint tests passed");
