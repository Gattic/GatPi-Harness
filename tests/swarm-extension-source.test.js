"use strict";

/**
 * Source contracts for the `/swarm` command surface.
 *
 * The default `/swarm <task>` run edits files: a lead registers a plan, a coder
 * implements that plan (delivered as its task input) in an isolated workspace
 * and an independent verifier checks the one candidate against the same plan;
 * the runtime then applies the verified candidate to the parent and runs the
 * verifier's test commands there in the session's shell. There is no `mutation`
 * or `apply` subcommand; `/swarm readonly <task>` is the opt-in analysis run.
 *
 * A run that settles `succeeded` while its board and evidence are empty is a
 * false green, so every task declares the artifact the runtime then requires
 * before it can settle the run. The run templates are the only place these
 * shapes are defined, and the command handler creates runs only from them, so
 * both are pinned here.
 *
 * A read-only run's members cannot change files: the lead registers its plan
 * as roadmapPlan (the runtime hands it to the dependent as input) and the
 * worker checks and details that plan. Neither task may ask for execution or
 * for a board post the runtime does not require, and the operator is pointed
 * at `/swarm <task>` for implementation.
 *
 * The same handler publishes the Fleet run view. A terminal run reports the
 * declared artifacts it could not verify, so the view must forward that detail
 * instead of only the terminal reason; otherwise an operator sees a failed run
 * with no explanation of the missing evidence. A blocked run likewise forwards
 * why it stopped admitting work, and an editing run forwards its candidate
 * digest and whether the candidate was applied.
 */

const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const { editingRunInput, readOnlyRunInput } = require("../src/swarm-run-templates");

const source = fs.readFileSync(path.join(__dirname, "..", ".pi", "extensions", "reasoning-runtime", "index.ts"), "utf8");

// Other handlers share these operation names, so every block is located from the /swarm registration.
const swarmCommand = source.indexOf('pi.registerCommand("swarm"');
const swarmBlock = (from, to) => source.slice(source.indexOf(from, swarmCommand), source.indexOf(to, swarmCommand));
const commandBlock = swarmBlock('pi.registerCommand("swarm"', 'if (operation === "create")');
assert.match(commandBlock, /"create", "readonly", "candidate"/, "readonly is a /swarm operation");
assert.doesNotMatch(commandBlock, /"mutation"/, "there is no mutation subcommand: editing is the default");
assert.doesNotMatch(commandBlock, /"apply"/, "there is no apply subcommand: an editing run applies and tests its own verified candidate");
assert.doesNotMatch(source, /applyCandidate|\/swarm apply/, "no operator apply path remains");
assert.match(source, /swarm: \{ \.\.\.config\.swarm, shell: sessionShellOrNull\(\) \}/, "the applied candidate's tests run in the session's shell");
assert.match(source, /mutationApply: "after-verification"/, "the service descriptor says the run applies after verification");

const createBlock = swarmBlock('if (operation === "create")', 'if (operation === "readonly")');
assert.ok(createBlock.length > 0, "the default /swarm create handler is present");
assert.match(createBlock, /swarms\.createEditingRun\(remainder, swarmContextFor\(ctx\)\)/, "the default /swarm run is the editing template, bound to this session's launch context");
assert.match(createBlock, /\/swarm readonly <task>/, "the usage names the read-only opt-in");
assert.match(createBlock, /applied to the run worktree and the verifier's test commands run there/, "the usage says the verified candidate is applied and tested in the run worktree");
assert.match(createBlock, /This checkout is never written/, "the usage says the session checkout is not changed");
assert.match(createBlock, /worktree\.uncommittedPaths/, "the reply counts the uncommitted paths the run worktree does not include");

const editing = editingRunInput("Ship the feature");
assert.equal(editing.mutation, "isolated", "the default run is an isolated editing run");
assert.equal(editing.planApproved, true);
assert.equal(editing.bindRoadmap, true, "the default run binds the parent roadmap");
assert.deepEqual(editing.members.map((member) => [member.handle, member.roleId]), [["lead", "researcher"], ["coder", "coder"], ["verifier", "patch-reviewer"]], "a read-only lead plans, a coder edits and an independent patch reviewer verifies");
const editingTask = (taskId) => editing.tasks.find((task) => task.taskId === taskId);
assert.equal(editingTask("task_plan").ownerHandle, "lead");
assert.match(editingTask("task_plan").scope, /submit a bounded execution plan as roadmapPlan/, "the plan task registers the plan as typed evidence");
assert.deepEqual(editingTask("task_plan").expectedArtifacts, ["evidence_packet"]);
assert.deepEqual([editingTask("task_code").ownerHandle, editingTask("task_code").dependencies, editingTask("task_code").expectedArtifacts], ["coder", ["task_plan"], ["proposed_patch"]], "the code task receives the plan and declares a proposed patch");
assert.match(editingTask("task_code").scope, /Implement every milestone of the plan/);
assert.deepEqual([editingTask("task_verify").ownerHandle, editingTask("task_verify").dependencies, editingTask("task_verify").expectedArtifacts], ["verifier", ["task_plan", "task_code"], ["verification_receipt"]], "the verify task checks the candidate against the plan and declares a verification receipt");
assert.match(editingTask("task_verify").scope, /run the repository's checks/);

const readOnlyBlock = swarmBlock('if (operation === "readonly")', 'if (operation === "doctor")');
assert.ok(readOnlyBlock.length > 0, "the /swarm readonly handler is present");
assert.match(readOnlyBlock, /swarms\.createReadOnlyRun\(readOnlyTask, swarmContextFor\(ctx\)\)/, "/swarm readonly creates the read-only template");
assert.match(readOnlyBlock, /Use \/swarm <task> to implement changes/, "the operator is pointed at the default editing run for implementation");
const readOnly = readOnlyRunInput("Survey the code");
assert.equal(readOnly.mutation, undefined, "a readonly run is not an editing run");
const readOnlyTask = (taskId) => readOnly.tasks.find((task) => task.taskId === taskId);
assert.deepEqual(readOnlyTask("task_plan").expectedArtifacts, ["evidence_packet"], "the plan task declares an evidence packet");
assert.match(readOnlyTask("task_plan").scope, /submit a bounded execution plan as roadmapPlan/, "the plan task asks for the plan in the typed submission");
assert.deepEqual([readOnlyTask("task_refine").dependencies, readOnlyTask("task_refine").expectedArtifacts], [["task_plan"], ["evidence_packet"]], "the refine task depends on the plan and declares an evidence packet");
assert.match(readOnlyTask("task_refine").scope, /no files change in this run/, "the worker task states that the run is read-only");
assert.doesNotMatch(JSON.stringify(readOnly), /Execute the declared scope|publish an execution plan to @worker|A bounded plan is posted/, "a read-only run never asks for execution or a board post it does not need");

const toolBlock = source.slice(source.indexOf('name: "swarm_orchestrate"'), source.indexOf('if (operation === "post")', source.indexOf('name: "swarm_orchestrate"')));
assert.match(toolBlock, /swarms\.artifacts\(runId, \{ includeBodies: params\.includeBodies === true \}\)/, "the artifacts operation exposes registered bodies on request");
assert.match(toolBlock, /\["post", "assign", "propose_plan", "approve_plan"\]\.includes\(operation\)\) swarms\.bindContext\(runId, swarmContextFor\(ctx\)\)/, "tool operations that can wake members bind this session's launch context first");
const messageBlock = swarmBlock('if (operation === "message")', 'if (["pause", "resume", "cancel"].includes(operation))');
assert.match(messageBlock, /swarms\.bindContext\(runId, swarmContextFor\(ctx\)\);\s*return ctx\.ui\.notify\(JSON\.stringify\(swarms\.post\(/, "/swarm message binds the launch context before waking its recipient");
const controlBlock = swarmBlock('if (["pause", "resume", "cancel"].includes(operation))', 'if (operation === "status")');
assert.match(controlBlock, /if \(operation === "resume"\) swarms\.bindContext\(runId, swarmContextFor\(ctx\)\);\s*const projection = swarms\.control\(/, "/swarm resume binds the launch context before re-admitting members");

const viewBlock = source.slice(source.indexOf("function swarmRunView("), source.indexOf("function swarmSnapshot("));
assert.ok(viewBlock.length > 0, "the Fleet publisher view is present");
assert.match(viewBlock, /terminalReason: run\.terminalReason \|\| null/, "the view carries the terminal reason");
assert.match(viewBlock, /blockedReason: run\.blockedReason \|\| null/, "the view carries why a run is blocked");
assert.match(viewBlock, /unverified: \(run\.unverified \|\| \[\]\)[\s\S]*?taskId:[\s\S]*?reason:/, "the view forwards the unverified artifact detail");
assert.match(viewBlock, /inputArtifactIds: attempt\.inputArtifactIds \|\| \[\]/, "the view carries the prerequisite evidence each attempt received");
assert.match(viewBlock, /candidate: run\.candidate \? \{ digest: run\.candidate\.digest,/, "the view carries the candidate digest");
assert.match(viewBlock, /applied: run\.applied === true/, "the view says whether the candidate was applied");
for (const field of ["expectedArtifacts", "artifactId", "verificationOutcome"]) {
  assert.match(viewBlock, new RegExp(`${field}:`), `the view carries each task's declared evidence and result: ${field}`);
}

console.log("swarm extension source tests passed");
