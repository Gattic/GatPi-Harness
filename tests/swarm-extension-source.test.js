"use strict";

/**
 * Source contracts for the `/swarm` command surface.
 *
 * A run that settles `succeeded` while its board and evidence are empty is a
 * false green: the default `/swarm <task>` tasks must declare the evidence
 * packet the runtime then requires before it can settle the run. The command
 * handler is the only place that shape is defined, so it is pinned here.
 *
 * The same handler publishes the Fleet run view. A terminal run reports the
 * declared artifacts it could not verify, so the view must forward that detail
 * instead of only the terminal reason; otherwise an operator sees a failed run
 * with no explanation of the missing evidence. A blocked run likewise forwards
 * why it stopped admitting work.
 *
 * `/swarm apply` prints each receipt warning ahead of the receipt, so a change a
 * producer made to an excluded path is reported instead of silently omitted.
 */

const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");

const source = fs.readFileSync(path.join(__dirname, "..", ".pi", "extensions", "reasoning-runtime", "index.ts"), "utf8");

const createBlock = source.slice(source.indexOf('if (operation === "create")'), source.indexOf('if (operation === "mutation")'));
assert.ok(createBlock.length > 0, "the /swarm create handler is present");
assert.match(createBlock, /taskId: "task_plan"[\s\S]*expectedArtifacts: \["evidence_packet"\]/, "the plan task declares an evidence packet");
assert.match(createBlock, /taskId: "task_execute"[\s\S]*expectedArtifacts: \["evidence_packet"\]/, "the execute task declares an evidence packet");

const viewBlock = source.slice(source.indexOf("function swarmRunView("), source.indexOf("function swarmSnapshot("));
assert.ok(viewBlock.length > 0, "the Fleet publisher view is present");
assert.match(viewBlock, /terminalReason: run\.terminalReason \|\| null/, "the view carries the terminal reason");
assert.match(viewBlock, /blockedReason: run\.blockedReason \|\| null/, "the view carries why a run is blocked");
assert.match(viewBlock, /unverified: \(run\.unverified \|\| \[\]\)[\s\S]*?taskId:[\s\S]*?reason:/, "the view forwards the unverified artifact detail");
for (const field of ["expectedArtifacts", "artifactId", "verificationOutcome"]) {
  assert.match(viewBlock, new RegExp(`${field}:`), `the view carries each task's declared evidence and result: ${field}`);
}

const applyBlock = source.slice(source.indexOf('if (operation === "apply")'), source.indexOf('if (operation === "recover")'));
assert.ok(applyBlock.length > 0, "the /swarm apply handler is present");
assert.match(applyBlock, /receipt\.warnings\.map\(\(warning: string\) => `Warning: \$\{warning\}`\)/, "apply turns each receipt warning into an output line");
assert.match(applyBlock, /\[\.\.\.warnings, JSON\.stringify\(receipt, null, 2\)\]\.join\("\\n"\), warnings\.length \? "warning" : "info"/, "apply prints warnings before the receipt at warning level");

console.log("swarm extension source tests passed");
