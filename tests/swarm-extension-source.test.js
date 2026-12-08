"use strict";

/**
 * Source contracts for the `/swarm` command surface.
 *
 * A run that settles `succeeded` while its board and evidence are empty is a
 * false green: the default `/swarm <task>` tasks must declare the evidence
 * packet the runtime then requires before it can settle the run. The command
 * handler is the only place that shape is defined, so it is pinned here.
 *
 * The default run is read-only, so its members cannot change files: the lead
 * registers its plan as roadmapPlan (the runtime hands it to the dependent as
 * input) and the worker checks and details that plan. Neither task may ask for
 * execution or for a board post the runtime does not require, and the operator
 * is pointed at `/swarm mutation` for implementation.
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
assert.match(createBlock, /taskId: "task_refine"[\s\S]*dependencies: \["task_plan"\][\s\S]*expectedArtifacts: \["evidence_packet"\]/, "the refine task depends on the plan and declares an evidence packet");
assert.match(createBlock, /submit a bounded execution plan as roadmapPlan/, "the plan task asks for the plan in the typed submission");
assert.doesNotMatch(createBlock, /Execute the declared scope|publish an execution plan to @worker|A bounded plan is posted/, "a read-only run never asks for execution or a board post it does not need");
assert.match(createBlock, /no files change in this run/, "the worker task states that the run is read-only");
assert.match(createBlock, /Use \/swarm mutation <task> to implement changes/, "the operator is pointed at the mutation run for implementation");

const toolBlock = source.slice(source.indexOf('name: "swarm_orchestrate"'), source.indexOf('if (operation === "post")', source.indexOf('name: "swarm_orchestrate"')));
assert.match(toolBlock, /swarms\.artifacts\(runId, \{ includeBodies: params\.includeBodies === true \}\)/, "the artifacts operation exposes registered bodies on request");

const viewBlock = source.slice(source.indexOf("function swarmRunView("), source.indexOf("function swarmSnapshot("));
assert.ok(viewBlock.length > 0, "the Fleet publisher view is present");
assert.match(viewBlock, /terminalReason: run\.terminalReason \|\| null/, "the view carries the terminal reason");
assert.match(viewBlock, /blockedReason: run\.blockedReason \|\| null/, "the view carries why a run is blocked");
assert.match(viewBlock, /unverified: \(run\.unverified \|\| \[\]\)[\s\S]*?taskId:[\s\S]*?reason:/, "the view forwards the unverified artifact detail");
assert.match(viewBlock, /inputArtifactIds: attempt\.inputArtifactIds \|\| \[\]/, "the view carries the prerequisite evidence each attempt received");
for (const field of ["expectedArtifacts", "artifactId", "verificationOutcome"]) {
  assert.match(viewBlock, new RegExp(`${field}:`), `the view carries each task's declared evidence and result: ${field}`);
}

const applyBlock = source.slice(source.indexOf('if (operation === "apply")'), source.indexOf('if (operation === "recover")'));
assert.ok(applyBlock.length > 0, "the /swarm apply handler is present");
assert.match(applyBlock, /receipt\.warnings\.map\(\(warning: string\) => `Warning: \$\{warning\}`\)/, "apply turns each receipt warning into an output line");
assert.match(applyBlock, /\[\.\.\.warnings, JSON\.stringify\(receipt, null, 2\)\]\.join\("\\n"\), warnings\.length \? "warning" : "info"/, "apply prints warnings before the receipt at warning level");

console.log("swarm extension source tests passed");
