#!/usr/bin/env node
"use strict";

const assert = require("node:assert/strict");
const childProcess = require("node:child_process");
const fs = require("node:fs");
const path = require("node:path");

// Every tree fingerprint capture launches the tree-fingerprint worker, so counting
// those launches counts captures. tree-fingerprint.js binds spawnSync when it is
// first required, so the wrapper must be installed before run-deck.js loads.
const realSpawnSync = childProcess.spawnSync;
let captures = 0;
childProcess.spawnSync = (command, args, ...rest) => {
  if (String(args?.[0]).endsWith("tree-fingerprint-worker.js")) captures += 1;
  return realSpawnSync(command, args, ...rest);
};

const { attachRun, finishRun, listRunSummaries } = require("../src/run-deck.js");
const { tmpFixture } = require("./helpers/tmp-fixture");

const tmp = tmpFixture("pi-run-deck-list-fingerprint-");
fs.writeFileSync(path.join(tmp, "work.txt"), "before\n");
const RUNS = 5;
for (let index = 0; index < RUNS; index++) {
  const run = attachRun(tmp, { name: `run ${index}`, logPath: "none.log" });
  finishRun(tmp, run.runId, { status: "finished" });
}

captures = 0;
const current = listRunSummaries(tmp);
assert.equal(current.length, RUNS);
assert(current.every((row) => row.evidenceFreshness === "current"), "terminal evidence matches the unchanged tree");
assert.equal(captures, 1, "a listing fingerprints the tree once, not once per run");

fs.appendFileSync(path.join(tmp, "work.txt"), "after\n");
captures = 0;
const stale = listRunSummaries(tmp);
assert(stale.every((row) => row.evidenceFreshness === "stale-tree"), "a changed tree still marks every run's evidence stale");
assert.equal(captures, 1);

captures = 0;
assert.deepEqual(listRunSummaries(tmpFixture("pi-run-deck-list-fingerprint-empty-")), []);
assert.equal(captures, 0, "an empty deck fingerprints nothing");

console.log("run-deck list fingerprint tests passed");
