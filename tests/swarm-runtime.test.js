"use strict";

const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const { tmpFixture } = require("./helpers/tmp-fixture");
const { makeService, baseInput, fakeExecutor, roadmapStub } = require("./helpers/swarm-fixture");
const channel = require("../src/swarm-child-channel");
const { SwarmService } = require("../src/swarm-runtime");

(async () => {

function evidenceHandler({ task, binding, member }) {
  if (!task) return { resultStatus: "succeeded", disposition: "completed" };
  const artifactId = `artifact_${task.taskId}_${task.revision}`;
  channel.writeSwarmPost({
    binding,
    kind: "artifact_ready",
    recipients: member.handle === "scout" ? ["@critic"] : ["@scout"],
    text: `${task.taskId} revision ${task.revision} evidence from ${member.handle}`,
    taskId: task.taskId,
  });
  channel.writeSwarmYield({ binding, disposition: "completed", note: `${task.taskId} settled` });
  return {
    resultStatus: "succeeded",
    disposition: "completed",
    usage: { totalTokens: 42 },
    artifacts: [{ artifactId, type: "evidence_packet", taskId: task.taskId, digest: `sha256:${task.taskId}:${task.revision}`, artifact: { summary: `${task.taskId} r${task.revision}` } }],
    verification: { artifactId, taskId: task.taskId, candidateDigest: `sha256:${task.taskId}:${task.revision}`, checks: [{ name: "packet", outcome: "passed" }], outcome: "passed" },
  };
}

// Admission is explicit: a disabled service refuses before touching storage.
const disabledCwd = tmpFixture("pi-swarm-disabled-");
const disabled = new SwarmService({ cwd: disabledCwd, config: { enabled: false }, roleRegistry: makeService(disabledCwd).service.roleRegistry, executor: fakeExecutor() });
assert.equal(disabled.enabled, false);
assert.throws(() => disabled.create(baseInput()), /swarm orchestration is disabled/);
assert.equal(fs.existsSync(path.join(disabledCwd, ".pi", "swarm")), false, "a refused run creates no state");

// A read-only run refuses mutation-capable and handler-only roles before any run starts.
const mutationCwd = tmpFixture("pi-swarm-mutation-");
const mutation = makeService(mutationCwd, { roles: ["coder"] }).service;
assert.throws(() => mutation.create(baseInput({ members: [{ handle: "coder", roleId: "coder", brief: "edit" }], tasks: [{ taskId: "task_edit", ownerHandle: "coder", scope: "Edit the owned file", acceptanceCriteria: ["Patch captured"] }] })), /a read-only run cannot include members that change files \(@coder\)/);
const handlerOnly = makeService(mutationCwd, { roles: ["coordinator"] }).service;
assert.throws(() => handlerOnly.create(baseInput({ members: [{ handle: "coord", roleId: "coordinator", brief: "aggregate" }], tasks: [{ taskId: "task_aggregate", ownerHandle: "coord", scope: "Aggregate evidence", acceptanceCriteria: ["Summary recorded"] }] })), /handler-only/);
assert.equal(fs.existsSync(path.join(mutationCwd, ".pi", "swarm")), false);

// A run without an executor is refused rather than left unrunnable.
const noExecutorCwd = tmpFixture("pi-swarm-noexec-");
const noExecutor = new SwarmService({ cwd: noExecutorCwd, config: { enabled: true }, roleRegistry: makeService(noExecutorCwd).service.roleRegistry });
assert.equal(noExecutor.executor, null);
assert.throws(() => noExecutor.create(baseInput()), /requires a subagent executor/);

// Task graph validation happens before the run is created.
const invalidCwd = tmpFixture("pi-swarm-invalid-");
const invalid = makeService(invalidCwd).service;
assert.throws(() => invalid.create(baseInput({ tasks: [{ taskId: "task_a", ownerHandle: "scout", scope: "s", acceptanceCriteria: ["a"], dependencies: ["task_b"] }, { taskId: "task_b", ownerHandle: "critic", scope: "s", acceptanceCriteria: ["a"], dependencies: ["task_a"] }] })), /dependencies contain a cycle/);
assert.throws(() => invalid.create(baseInput({ members: [{ handle: "scout", roleId: "researcher", brief: "a" }, { handle: "scout", roleId: "reviewer", brief: "b" }] })), /duplicate swarm member handle/);
assert.throws(() => invalid.create(baseInput({ members: [{ handle: "ghost", roleId: "nobody", brief: "a" }] })), /unregistered role/);

// Happy path: dependency ordering, typed settlement, roadmap binding and replay.
const cwd = tmpFixture("pi-swarm-runtime-");
const stub = roadmapStub();
const { service, executor } = makeService(cwd, { handler: evidenceHandler, roadmap: stub, config: { limits: { maxConcurrentAttempts: 1 } } });
const created = service.create({ ...baseInput(), bindRoadmap: true, roadmapParentId: "1" });
assert.equal(created.run.state, "running");
assert.equal(created.run.planApproved, true);
assert.equal(created.run.mutation, "read-only");
assert.equal(created.run.applied, false);
assert.equal(created.run.roadmapBinding.applied, true);
assert.equal(created.run.roadmapBinding.parentItemId, "1");
assert.equal(stub.applied.length, 1);

const runId = created.runId;
const driven = await service.drive(runId);
assert.equal(driven.terminal, true);
assert.equal(driven.reason, "succeeded");
assert.equal(executor.calls.length, 2, "exactly two activations for two tasks");
assert.deepEqual(executor.calls.map((call) => call.taskId), ["task_collect", "task_review"], "the dependency is delivered before its dependent");
assert.deepEqual(executor.calls.map((call) => call.memberHandle), ["scout", "critic"]);
assert.equal(executor.calls[1].deliveredPosts, 1, "the second attempt receives the first member's post");
assert.equal(stub.reconciled.length, 1);
assert.equal(stub.reconciled[0].status, "succeeded");
assert.equal(stub.reconciled[0].roadmapId, created.run.roadmapBinding.roadmapId);

const settled = service.projection(runId);
assert.equal(settled.run.state, "succeeded");
assert.equal(settled.run.terminal, true);
assert.equal(settled.run.applied, false, "a read-only run never claims an applied patch");
assert.equal(settled.counts.attempts, 2);
assert.equal(settled.counts.activeAttempts, 0);
assert.ok(settled.tasks.every((task) => task.status === "settled"));
assert.ok(settled.tasks.every((task) => task.verificationOutcome === "passed"), "every declared artifact carries a passing verification");
assert.ok(settled.artifacts.every((artifact) => artifact.validation === "verified"));
assert.equal(settled.artifacts.length, 2);
assert.equal(settled.posts, undefined, "the run projection carries no posts or bodies");
assert.equal(settled.diagnostics.anomalyCount, 0);

// A run whose tasks declare an evidence packet cannot settle green when the
// attempt registered none: the failure names the missing evidence instead of
// leaving an empty board that looks successful.
const missingCwd = tmpFixture("pi-swarm-missing-evidence-");
const missing = makeService(missingCwd, { handler: () => ({ resultStatus: "succeeded", disposition: "completed" }) }).service;
const missingCreated = missing.create(baseInput());
const missingDriven = await missing.drive(missingCreated.runId);
assert.equal(missingDriven.terminal, true);
assert.equal(missingDriven.reason, "failed");
const missingProjection = missing.projection(missingCreated.runId);
assert.equal(missingProjection.run.state, "failed");
assert.equal(missingProjection.run.terminalReason, "declared-artifacts-unverified");
assert.equal(missingProjection.counts.artifacts, 0);
assert.deepEqual(missingProjection.run.unverified, [
  { taskId: "task_collect", reason: "missing-artifact" },
  { taskId: "task_review", reason: "missing-artifact" },
], "the projection names each task whose declared evidence never arrived");

// Dependency handoff: a prerequisite member that never posted still hands its
// registered plan to the dependent. The runtime delivers
// the prerequisite's evidence packet as activation input, the child reads it
// through its inbox, and the attempt records which evidence it received.
const handoffCwd = tmpFixture("pi-swarm-handoff-");
const handoffPlan = { title: "Recovery repair plan", milestones: [{ title: "Trace the replay", goals: ["Name the failing fold"] }] };
const received = [];
const handoff = makeService(handoffCwd, {
  handler: ({ task, packet, binding }) => {
    received.push({ taskId: task.taskId, posts: packet.posts.length, inputs: packet.inputs, inbox: channel.readSwarmInbox({ binding }).inputs });
    const artifactId = `artifact_${task.taskId}`;
    const artifact = task.taskId === "task_collect"
      ? { summary: "recovery plan", evidence: [{ id: "E1", source: "src/swarm-journal.js" }], findings: [{ id: "F1", statement: "replay folds twice" }], roadmapPlan: handoffPlan }
      : { summary: "plan checked", evidence: [{ id: "E2", source: "src/swarm-reducer.js" }], findings: [], roadmapPlan: null };
    return {
      resultStatus: "succeeded",
      disposition: "completed",
      artifacts: [{ artifactId, type: "evidence_packet", taskId: task.taskId, digest: `sha256:${artifactId}`, artifact }],
      verification: { artifactId, taskId: task.taskId, checks: ["read-only inspection"], outcome: "not-run" },
    };
  },
});
const handoffRun = handoff.service.create(baseInput());
assert.equal((await handoff.service.drive(handoffRun.runId)).reason, "succeeded");
assert.deepEqual(received.map((entry) => entry.taskId), ["task_collect", "task_review"]);
assert.deepEqual(received[0].inputs, [], "a task without prerequisites receives no inputs");
assert.equal(received[1].posts, 0, "the prerequisite member posted nothing");
assert.equal(received[1].inputs.length, 1, "the dependent still receives the prerequisite evidence");
assert.equal(received[1].inputs[0].taskId, "task_collect");
assert.equal(received[1].inputs[0].artifactId, "artifact_task_collect");
assert.equal(received[1].inputs[0].producerHandle, "scout");
assert.deepEqual(received[1].inputs[0].roadmapPlan, handoffPlan);
assert.deepEqual(received[1].inputs[0].findings, [{ id: "F1", statement: "replay folds twice" }]);
assert.deepEqual(received[1].inbox, received[1].inputs, "the child reads the same inputs through swarm_inbox");
const handoffProjection = handoff.service.projection(handoffRun.runId);
assert.deepEqual(handoffProjection.attempts.map((attempt) => attempt.inputArtifactIds), [[], ["artifact_task_collect"]], "each attempt records the evidence it received");
// A check that never ran is not a rejection: read-only evidence stays unverified.
assert.deepEqual(handoffProjection.artifacts.map((artifact) => artifact.validation), ["unverified", "unverified"]);
assert.deepEqual(handoffProjection.tasks.map((task) => task.verificationOutcome), ["not-run", "not-run"]);
// Artifact bodies, including the plan, are readable on explicit request only.
assert.equal(handoff.service.artifacts({ runId: handoffRun.runId })[0].body, undefined);
assert.deepEqual(handoff.service.artifacts({ runId: handoffRun.runId, includeBodies: true })[0].body.roadmapPlan, handoffPlan);
await handoff.service.close();

// The board is paginated and only exposes bodies on explicit request.
const metadataOnly = service.detail(runId, { limit: 1 });
assert.equal(metadataOnly.posts.length, 1);
assert.equal(metadataOnly.posts[0].body, null);
assert.equal(metadataOnly.posts[0].bodyChars > 0, true);
assert.equal(metadataOnly.hasMore, true);
const withBodies = service.detail(runId, { limit: 10, includeBodies: true });
assert.equal(withBodies.posts.length, 2);
assert.ok(withBodies.posts.every((post) => typeof post.body === "string" && post.body.length > 0));
assert.ok(withBodies.posts.every((post) => post.authorHandle === "scout" || post.authorHandle === "critic"));
assert.deepEqual(withBodies.posts.map((post) => post.seq), [...withBodies.posts.map((post) => post.seq)].sort((left, right) => left - right));

// Export is replayable and reproduces the same digest without side effects.
const packet = service.export({ runId });
assert.equal(packet.digest, settled.digest);
assert.ok(packet.events.some((event) => event.type === "post.delivered"), "delivery is acknowledged at launch");
assert.ok(packet.events.some((event) => event.type === "verification.recorded"));
const replay = service.replayExport(packet);
assert.equal(replay.matches, true);
assert.equal(replay.projection.run.state, "succeeded");
assert.equal(replay.projection.digest, packet.digest);
assert.deepEqual(packet.events.map((event) => event.seq), packet.events.map((_, index) => index + 1));

// Replayed state has no owner, so an export cannot be used to resume a run.
assert.equal(replay.projection.ownership.present, false);

// Listing is bounded and reports the same digest.
assert.equal(service.list().length, 1);
assert.equal(service.list()[0].runId, runId);

// Regression: run ids are random, so a list bounded by sorting ids kept an
// arbitrary subset and hid the newest run. Creation order here is the reverse of
// id order, so the most recently created runs have the smallest ids.
{
  const listing = makeService(tmpFixture("pi-swarm-list-")).service;
  const runIds = [0, 1, 2, 3].map(() => listing.create({ ...baseInput(), defer: true }).runId);
  const byCreation = [...runIds].sort().reverse();
  byCreation.forEach((id, index) => {
    const journal = listing.journal(id);
    journal.storage.writeJson(journal.manifestKey(), { ...journal.readManifest(), createdAt: new Date(Date.parse("2026-12-01T00:00:00.000Z") + index * 60_000).toISOString() });
  });
  // A directory without a manifest is not a run that can be ordered.
  fs.mkdirSync(path.join(listing.cwd, ".pi", "swarm", "runs", "swarm_ffffffffffffffff"));
  assert.deepEqual(listing.list().map((row) => row.runId), byCreation, "runs are listed in creation order");
  assert.deepEqual(listing.list({ limit: 2 }).map((row) => row.runId), byCreation.slice(-2), "a bounded list keeps the newest runs, not the largest ids");
  assert.deepEqual(listing.list({ limit: 1 }).map((row) => row.runId), [byCreation.at(-1)], "the latest run is the newest created");
  await listing.close();
}

async function waitFor(predicate, timeoutMs = 5000) {
  const deadline = Date.now() + timeoutMs;
  while (!predicate()) {
    if (Date.now() > deadline) throw new Error("timed out waiting for the scheduled pump");
    await new Promise((resolve) => setTimeout(resolve, 5));
  }
}

// Nobody awaits the pump create() schedules, so a failure there must block the
// run with its cause instead of leaving it `running` with nothing driving it;
// an explicit resume then re-admits its members.
const failingCwd = tmpFixture("pi-swarm-pump-failure-");
const failing = makeService(failingCwd, { handler: evidenceHandler });
const failingRun = failing.service.create(baseInput());
// The pump runs on a microtask: a file where the control directory belongs
// makes it throw before any attempt is reserved.
const controlPath = path.join(failingCwd, ".pi", "swarm", "runs", failingRun.runId, "control");
fs.writeFileSync(controlPath, "");
await waitFor(() => failing.service.projection(failingRun.runId).run.state === "blocked");
assert.match(failing.service.projection(failingRun.runId).run.blockedReason, /^recovery-pump-failed:ENOTDIR$/);
assert.equal(failing.executor.calls.length, 0);
fs.rmSync(controlPath);
failing.service.resume({ runId: failingRun.runId });
await waitFor(() => failing.service.projection(failingRun.runId).run.terminal);
const recovered = failing.service.projection(failingRun.runId);
assert.equal(recovered.run.state, "succeeded");
assert.equal(recovered.run.blockedReason, null, "resuming clears the block reason");
assert.equal(failing.executor.calls.length, 2);
await failing.service.close();

await service.close();
assert.equal(service.closed, true);
assert.equal(service.runs.size, 0);

// A closed service never pumps again, so it refuses work instead of leaving a
// run `running` under a live owner with no activation.
const closedError = (error) => error.code === "SWARM_SERVICE_CLOSED";
const runsDir = path.join(cwd, ".pi", "swarm", "runs");
const runCount = fs.readdirSync(runsDir).length;
assert.throws(() => service.create(baseInput()), closedError);
assert.equal(fs.readdirSync(runsDir).length, runCount, "a refused run creates no state");
assert.throws(() => service.post({ runId, recipients: ["@scout"], kind: "operator_instruction", text: "late instruction" }), closedError);
await assert.rejects(service.reconcile({ runId, resume: true }), closedError);

// ---- Members ask and answer each other ------------------------------------
// A member that asks a question keeps its task open and waits for the answer;
// the asked member is woken by the question and its answer wakes the asker.
function conversation({ answer }) {
  const calls = [];
  return {
    calls,
    handler: ({ task, packet, binding, member }) => {
      calls.push({ handle: member.handle, taskId: task?.taskId || null, wakeReason: packet.wakeReason, posts: packet.posts.map((post) => `${post.authorHandle}:${post.kind}:${post.body}`) });
      if (member.handle === "scout" && task?.taskId === "task_collect" && calls.filter((call) => call.handle === "scout").length === 1) {
        channel.writeSwarmPost({ binding, kind: "question", recipients: ["@critic"], text: "Which recovery path should the evidence cover?", taskId: "task_collect" });
        channel.writeSwarmYield({ binding, disposition: "needs_input", note: "waiting for @critic" });
        return { resultStatus: "succeeded", disposition: "needs_input" };
      }
      if (member.handle === "critic" && !task) {
        if (answer) channel.writeSwarmPost({ binding, kind: "answer", recipients: ["@scout"], text: "Cover the journal replay path.", taskId: "task_collect" });
        return { resultStatus: "succeeded", disposition: "completed" };
      }
      // Asking again after an unanswered question settles the task with what was submitted.
      if (member.handle === "scout" && task && packet.wakeReason === "no-reply") return { resultStatus: "succeeded", disposition: "needs_input", artifacts: [{ artifactId: "artifact_task_collect_assumed", type: "evidence_packet", taskId: task.taskId, artifact: { summary: "Covered the journal replay path by assumption" } }] };
      return { resultStatus: "succeeded", disposition: "completed", artifacts: task ? [{ artifactId: `artifact_${task.taskId}_${calls.length}`, type: "evidence_packet", taskId: task.taskId, artifact: { summary: `${task.taskId} done` } }] : [] };
    },
  };
}

const askCwd = tmpFixture("pi-swarm-ask-");
const answered = conversation({ answer: true });
const asking = makeService(askCwd, { handler: answered.handler, config: { limits: { maxConcurrentAttempts: 1 } } });
const askRun = asking.service.create({ ...baseInput(), defer: true });
await asking.service.drive(askRun.runId);
assert.equal(asking.service.projection(askRun.runId).run.state, "succeeded");
assert.deepEqual(answered.calls.map((call) => `${call.handle}/${call.taskId}/${call.wakeReason}`), [
  "scout/task_collect/task",
  "critic/null/posts",
  "scout/task_collect/task-and-posts",
  "critic/task_review/task",
], "the asker waits for the answer instead of being re-activated at once");
assert.deepEqual(answered.calls[1].posts, ["scout:question:Which recovery path should the evidence cover?"]);
assert.deepEqual(answered.calls[2].posts, ["critic:answer:Cover the journal replay path."], "the answer reaches the asker with its still-open task");
const askedTask = asking.service.projection(askRun.runId).tasks.find((task) => task.taskId === "task_collect");
assert.equal(askedTask.revision, 1, "the question kept the same task revision open");
await asking.service.close();

// A question nobody answers cannot stall the run: once nothing else can run,
// the asker resumes on its own judgment, and asking again settles its task.
const unansweredCwd = tmpFixture("pi-swarm-unanswered-");
const unanswered = conversation({ answer: false });
const silent = makeService(unansweredCwd, { handler: unanswered.handler, config: { limits: { maxConcurrentAttempts: 1 } } });
const silentRun = silent.service.create({ ...baseInput(), defer: true });
await silent.service.drive(silentRun.runId);
assert.equal(silent.service.projection(silentRun.runId).run.state, "succeeded");
assert.deepEqual(unanswered.calls.map((call) => `${call.handle}/${call.taskId}/${call.wakeReason}`), [
  "scout/task_collect/task",
  "critic/null/posts",
  "scout/task_collect/no-reply",
  "critic/task_review/task",
]);
assert.equal(silent.service.projection(silentRun.runId).tasks.find((task) => task.taskId === "task_collect").artifactId, "artifact_task_collect_assumed");
await silent.service.close();

console.log("swarm-runtime happy-path tests passed");
})().catch((error) => {
  console.error(error);
  process.exitCode = 1;
});
