"use strict";

const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const { tmpFixture } = require("./helpers/tmp-fixture");
const { makeService, baseInput, roadmapStub } = require("./helpers/swarm-fixture");
const channel = require("../src/swarm-child-channel");
const { sha256 } = require("../src/swarm-contracts");

const TOKEN = "b".repeat(64);

function controlDirFor(cwd, runId) {
  return channel.ensureSwarmControlDirs(path.join(cwd, ".pi", "swarm", "runs", runId, "control"));
}

function bindingFor(runId, memberId, attemptId, controlDir) {
  return { schemaVersion: channel.CHANNEL_SCHEMA_VERSION, runId, memberId, attemptId, token: TOKEN, controlDir, maxPostChars: 4096 };
}

function evidenceHandler({ task }) {
  if (!task) return { resultStatus: "succeeded", disposition: "completed" };
  const artifactId = `artifact_${task.taskId}_${task.revision}`;
  return {
    resultStatus: "succeeded",
    disposition: "completed",
    artifacts: [{ artifactId, type: "evidence_packet", taskId: task.taskId, digest: `sha256:${task.taskId}:${task.revision}`, artifact: {} }],
    verification: { artifactId, taskId: task.taskId, candidateDigest: `sha256:${task.taskId}:${task.revision}`, checks: [], outcome: "passed" },
  };
}

function reserveAttempt(service, runId, { memberId, attemptId, taskId }) {
  const journal = service.journal(runId);
  journal.append({
    type: "attempt.reserved",
    actor: { kind: "system", id: "swarm-runtime" },
    payload: { attemptId, memberId, taskId, taskRevision: 1, leaseEpoch: journal.ownerEpoch, continuityMode: "context-packet", predecessorAttemptId: null, deliveredSeqs: [], deliveredPostIds: [], tokenSha256: sha256(TOKEN) },
    idempotencyKey: `${runId}:reserve:${attemptId}`,
  });
}

// The packet the runtime writes before launching an attempt; swarm_post needs its roster.
function deliverPacket(service, runId, { memberId, attemptId, taskId }, controlDir) {
  const journal = service.journal(runId);
  const state = journal.state();
  channel.writeDelivered(controlDir, attemptId, service.buildDeliveryPacket(state, state.members[memberId], attemptId, { taskId }, journal));
}

(async () => {
  // ---- Posts, dedupe and negative controls -----------------------------------
  const postCwd = tmpFixture("pi-swarm-posts-");
  const posts = makeService(postCwd).service;
  const deferred = posts.create({ ...baseInput(), defer: true });
  const runId = deferred.runId;
  const scoutId = deferred.members.find((member) => member.handle === "scout").memberId;
  const criticId = deferred.members.find((member) => member.handle === "critic").memberId;

  const first = posts.post({ runId, recipients: ["@critic"], kind: "operator_instruction", text: "check the recovery evidence" });
  assert.deepEqual(first.recipientIds, [criticId]);
  posts.post({ runId, recipients: ["@critic"], kind: "operator_instruction", text: "check the recovery evidence", idempotencyKey: `${runId}:post:${first.postId}` });
  assert.equal(posts.detail(runId).posts.length, 1, "a repeated post idempotency key is deduplicated");

  assert.throws(() => posts.post({ runId, recipients: ["@ghost"], kind: "question", text: "anyone?" }), /unknown swarm recipient/);
  assert.throws(() => posts.post({ runId, recipients: ["@critic"], kind: "question", text: "sk-Q7fL2mZ9xR4tY8nB3vC6kD1sH5jG0pWa" }), /credential pattern/);
  assert.throws(() => posts.post({ runId, recipients: ["@scout"], kind: "chat", text: "hello" }), /invalid swarm post kind/);
  assert.throws(() => posts.post({ runId, author: { kind: "member", id: scoutId }, recipients: ["@critic"], kind: "question", text: "hello" }), /has no active activation/);
  assert.throws(() => posts.post({ runId, author: { kind: "member", id: "member_ghost" }, recipients: ["@critic"], kind: "question", text: "hello" }), /not a run member/);
  assert.throws(() => posts.post({ runId, author: { kind: "member", id: scoutId }, recipients: ["@scout"], kind: "question", text: "self" }), /has no active activation/);

  // ---- Child mailbox ingest ---------------------------------------------------
  const ingestCwd = tmpFixture("pi-swarm-ingest-");
  const ingest = makeService(ingestCwd).service;
  const ingestRun = ingest.create({ ...baseInput(), defer: true });
  const ingestRunId = ingestRun.runId;
  const ingestScout = ingestRun.members.find((member) => member.handle === "scout").memberId;
  const ingestCritic = ingestRun.members.find((member) => member.handle === "critic").memberId;
  const controlDir = controlDirFor(ingestCwd, ingestRunId);
  const attemptA = "attempt_00000000000000a1";
  const attemptB = "attempt_00000000000000b1";
  reserveAttempt(ingest, ingestRunId, { memberId: ingestScout, attemptId: attemptA, taskId: "task_collect" });
  reserveAttempt(ingest, ingestRunId, { memberId: ingestCritic, attemptId: attemptB, taskId: "task_review" });
  deliverPacket(ingest, ingestRunId, { memberId: ingestScout, attemptId: attemptA, taskId: "task_collect" }, controlDir);
  deliverPacket(ingest, ingestRunId, { memberId: ingestCritic, attemptId: attemptB, taskId: "task_review" }, controlDir);

  // A bare handle, as the board shows it, is what a member replying to an author writes.
  channel.writeSwarmPost({ binding: bindingFor(ingestRunId, ingestScout, attemptA, controlDir), kind: "progress_summary", recipients: ["critic"], text: "half way", taskId: "task_collect" });
  const wrongToken = channel.writeSwarmPost({ binding: bindingFor(ingestRunId, ingestScout, attemptA, controlDir), kind: "question", recipients: ["@critic"], text: "wrong token record" });
  const wrongRecord = JSON.parse(fs.readFileSync(wrongToken.file, "utf8"));
  wrongRecord.token = "c".repeat(64);
  fs.writeFileSync(wrongToken.file, JSON.stringify(wrongRecord), { mode: 0o600 });
  const siblingPost = channel.writeSwarmPost({ binding: bindingFor(ingestRunId, ingestCritic, attemptB, controlDir), kind: "review_finding", recipients: ["@scout"], text: "sibling record" });
  const unknownAttempt = channel.writeSwarmPost({ binding: bindingFor(ingestRunId, ingestScout, attemptA, controlDir), kind: "question", recipients: ["@critic"], text: "stale record" });
  const staleRecord = JSON.parse(fs.readFileSync(unknownAttempt.file, "utf8"));
  staleRecord.attemptId = "attempt_00000000000000ff";
  fs.writeFileSync(unknownAttempt.file, JSON.stringify(staleRecord), { mode: 0o600 });

  const ingested = ingest.ingestInbound(ingestRunId, attemptA);
  assert.equal(ingested.accepted, 1, "the correctly bound record addressed by bare handle is accepted");
  assert.equal(ingested.rejected + ingested.quarantined, 2, "a wrong token and an unknown attempt are refused");
  assert.deepEqual(channel.listInbound(controlDir), [siblingPost.file], "a concurrent sibling's record is left for its own ingest");
  assert.ok(fs.readdirSync(path.join(controlDir, "quarantine")).length >= 2, "rejected records are quarantined, not deleted");

  const siblingIngest = ingest.ingestInbound(ingestRunId, attemptB);
  assert.equal(siblingIngest.accepted, 1, "the sibling record is accepted by its own attempt");
  assert.equal(channel.listInbound(controlDir).length, 0);

  const acceptedPost = ingest.detail(ingestRunId, { includeBodies: true }).posts[0];
  assert.equal(acceptedPost.kind, "progress_summary");
  assert.equal(acceptedPost.body, "half way");
  assert.equal(acceptedPost.causationId, attemptA);

  // ---- Operator correction rounds are unlimited -------------------------------
  // The reviewer waits on an approval, which keeps the run open while the
  // operator corrects the collected evidence again and again.
  const correctionCwd = tmpFixture("pi-swarm-correction-");
  const correction = makeService(correctionCwd, {
    config: { limits: { maxConcurrentAttempts: 2 } },
    handler: ({ task, binding }) => {
      if (task?.taskId === "task_review") return { resultStatus: "failed", disposition: "blocked_approval", reason: "reviewer-awaiting-approval" };
      const artifactId = `artifact_${task.taskId}_${task.revision}`;
      channel.writeSwarmPost({ binding, kind: "artifact_ready", recipients: ["@critic"], text: `${task.taskId} r${task.revision}`, taskId: task.taskId });
      return {
        resultStatus: "succeeded",
        disposition: "completed",
        artifacts: [{ artifactId, type: "evidence_packet", taskId: task.taskId, digest: `sha256:${task.taskId}:${task.revision}`, artifact: {} }],
        verification: { artifactId, taskId: task.taskId, candidateDigest: `sha256:${task.taskId}:${task.revision}`, checks: [], outcome: "passed" },
      };
    },
  }).service;
  const correctionRun = correction.create({ ...baseInput(), defer: true });
  const correctionRunId = correctionRun.runId;
  await correction.drive(correctionRunId);
  const afterFirst = correction.projection(correctionRunId);
  assert.equal(afterFirst.run.state, "running", "a reviewer awaiting approval keeps the run open");
  assert.equal(afterFirst.tasks.find((task) => task.taskId === "task_collect").verificationOutcome, "passed");

  const firstCorrection = correction.requestCorrection({ runId: correctionRunId, taskId: "task_collect", artifactId: "artifact_task_collect_1", note: "the packet misses the second check" });
  assert.equal(firstCorrection.revision, 2);
  assert.equal(firstCorrection.invalidatedVerifications.length, 1);
  await correction.drive(correctionRunId);
  const afterCorrection = correction.projection(correctionRunId);
  const collectTask = afterCorrection.tasks.find((task) => task.taskId === "task_collect");
  assert.equal(collectTask.revision, 2);
  assert.equal(collectTask.correctionRounds, 1);
  assert.equal(collectTask.verificationOutcome, "passed", "the corrected revision is verified again");
  assert.equal(afterCorrection.artifacts.filter((artifact) => artifact.taskId === "task_collect").length, 2, "the obsolete artifact stays historical");
  assert.equal(afterCorrection.verifications.filter((verification) => verification.taskId === "task_collect" && verification.invalidated).length, 1);

  // There is no cap on operator corrections: every further correction creates a
  // new revision that is driven and verified again.
  for (const [index, note] of ["second correction", "third correction", "fourth correction"].entries()) {
    const next = correction.requestCorrection({ runId: correctionRunId, taskId: "task_collect", note });
    assert.equal(next.revision, 3 + index);
    await correction.drive(correctionRunId);
  }
  const afterUnlimited = correction.projection(correctionRunId);
  assert.equal(afterUnlimited.run.state, "running", "no correction round blocks the run");
  const unlimitedTask = afterUnlimited.tasks.find((task) => task.taskId === "task_collect");
  assert.equal(unlimitedTask.revision, 5);
  assert.equal(unlimitedTask.correctionRounds, 4);
  assert.equal(unlimitedTask.verificationOutcome, "passed");

  // ---- A failed attempt is retried, then the run settles on the failure -------
  // Each failed attempt is retried automatically with its cause posted to the
  // member; once the retries are exhausted the run settles failed and names the
  // task instead of idling as running with nothing left to drive it.
  const retryCwd = tmpFixture("pi-swarm-retry-");
  const reviewerAttempts = [];
  const failingReviewer = ({ task, packet }) => {
    if (task?.taskId === "task_review") {
      reviewerAttempts.push(packet.posts.map((post) => post.kind));
      return { resultStatus: "failed", disposition: null, reason: "SUBAGENT_INVALID_RESULT", detail: "role-v2 result validation failed: $.dossier: dangling-evidenceIds:C1" };
    }
    const artifactId = `artifact_${task.taskId}_${task.revision}`;
    return { resultStatus: "succeeded", disposition: "completed", artifacts: [{ artifactId, type: "evidence_packet", taskId: task.taskId, digest: `sha256:${task.taskId}`, artifact: {} }] };
  };
  const retrying = makeService(retryCwd, { handler: failingReviewer }).service;
  const retryRun = retrying.create({ ...baseInput(), defer: true });
  await retrying.drive(retryRun.runId);
  const afterRetries = retrying.projection(retryRun.runId);
  assert.equal(reviewerAttempts.length, 3, "one attempt plus the two default automatic retries");
  assert.deepEqual(reviewerAttempts.map((kinds) => kinds.includes("system_notice")), [false, true, true], "every retry is told why the previous attempt failed");
  const retryNotices = retrying.detail(retryRun.runId, { includeBodies: true }).posts.filter((post) => post.kind === "system_notice");
  assert.equal(retryNotices.length, 2);
  assert.match(retryNotices[0].body, /SUBAGENT_INVALID_RESULT: role-v2 result validation failed: \$\.dossier: dangling-evidenceIds:C1\)\. This is automatic retry 1 of 2/);
  assert.equal(afterRetries.run.state, "failed");
  assert.equal(afterRetries.run.terminalReason, "task-failed");
  assert.equal(afterRetries.tasks.find((task) => task.taskId === "task_review").status, "failed");
  assert.equal(afterRetries.members.find((member) => member.handle === "critic").status, "failed");

  // A zero bound fails the member on its first failure, as every run journaled
  // before the bound existed does on replay.
  const noRetryCwd = tmpFixture("pi-swarm-no-retry-");
  reviewerAttempts.length = 0;
  const noRetry = makeService(noRetryCwd, { config: { limits: { maxAttemptRetries: 0 } }, handler: failingReviewer }).service;
  const noRetryRun = noRetry.create({ ...baseInput(), defer: true });
  await noRetry.drive(noRetryRun.runId);
  assert.equal(reviewerAttempts.length, 1, "a zero bound fails the member on its first failure");
  assert.equal(noRetry.projection(noRetryRun.runId).run.terminalReason, "task-failed");

  // ---- Cancellation -----------------------------------------------------------
  const cancelCwd = tmpFixture("pi-swarm-cancel-");
  const cancelRoadmap = roadmapStub();
  const cancel = makeService(cancelCwd, {
    roadmap: cancelRoadmap,
    handler: ({ signal }) => new Promise((resolve) => {
      signal.addEventListener("abort", () => resolve({ resultStatus: "cancelled", disposition: null, reason: "aborted" }));
    }),
  });
  const cancelRun = cancel.service.create({ ...baseInput(), defer: true, bindRoadmap: true });
  const pumping = cancel.service.step(cancelRun.runId);
  await new Promise((resolve) => setImmediate(resolve));
  assert.equal(cancel.service.cancel({ runId: cancelRun.runId }).run.state, "cancelling");
  const cancelResult = await pumping;
  assert.equal(cancelResult.terminal, true);
  const cancelled = cancel.service.projection(cancelRun.runId);
  assert.equal(cancelled.run.state, "cancelled");
  assert.equal(cancelled.run.terminalReason, "operator-cancel");
  assert.equal(cancel.executor.interrupts.length, 1);
  assert.equal(cancelRoadmap.reconciled.length, 1);
  assert.equal(cancelRoadmap.reconciled[0].status, "failed", "a cancelled run shelves its bound roadmap");
  assert.equal(cancelled.counts.activeAttempts, 0);
  assert.equal(cancelled.attempts[cancelled.attempts.length - 1].resultStatus, "cancelled");

  // ---- No run deadline ---------------------------------------------------------
  // A run driven long after it was created still runs its work to settlement.
  const lateCwd = tmpFixture("pi-swarm-late-");
  let now = Date.parse("2026-02-01T00:00:00.000Z");
  const late = makeService(lateCwd, {
    clock: () => now,
    handler: ({ task }) => {
      if (!task) return { resultStatus: "succeeded", disposition: "completed" };
      const artifactId = `artifact_${task.taskId}_${task.revision}`;
      return {
        resultStatus: "succeeded",
        disposition: "completed",
        artifacts: [{ artifactId, type: "evidence_packet", taskId: task.taskId, digest: `sha256:${artifactId}`, artifact: {} }],
        verification: { artifactId, taskId: task.taskId, candidateDigest: `sha256:${artifactId}`, checks: [], outcome: "passed" },
      };
    },
  });
  const lateRun = late.service.create({ ...baseInput(), defer: true });
  assert.equal(late.service.projection(lateRun.runId).run.deadlineAt, undefined, "a run records no deadline");
  now += 30 * 24 * 60 * 60_000;
  const lateResult = await late.service.drive(lateRun.runId);
  assert.equal(lateResult.terminal, true);
  assert.equal(lateResult.reason, "succeeded");
  assert.equal(late.executor.calls.length, 2, "a month-old run launches its members");

  // ---- An unreachable provider blocks the run; a probe resumes it -------------
  // Every attempt fails on the provider until the probe reports it reachable.
  // More such failures than maxAttemptRetries neither fail the member nor post
  // a retry notice: the outage is the run's, not the member's.
  const outageCwd = tmpFixture("pi-swarm-provider-outage-");
  let providerUp = false;
  const probes = [];
  const unreachable = { resultStatus: "failed", reason: "SUBAGENT_PROVIDER_UNREACHABLE", detail: "model request to stub/stub-model failed (provider-unreachable): Connection error.: connect ECONNREFUSED 127.0.0.1:9", providerFailure: { failureClass: "provider-unreachable", model: "stub/stub-model" } };
  const outage = makeService(outageCwd, {
    config: { limits: { providerBackoffMs: 100, maxAttemptRetries: 1 } },
    handler: (context) => (providerUp ? evidenceHandler(context) : unreachable),
    providerProbe: async ({ model }) => {
      probes.push(model);
      // The provider comes back after the third probe.
      if (probes.length === 3) providerUp = true;
      return { reachable: probes.length >= 3, detail: probes.length >= 3 ? "HTTP 401" : "ECONNREFUSED" };
    },
  });
  const outageRun = outage.service.create({ ...baseInput(), defer: true });
  const blockedResult = await outage.service.drive(outageRun.runId);
  assert.equal(blockedResult.terminal, false);
  assert.equal(blockedResult.code, "SWARM_PROVIDER_UNAVAILABLE");
  const blockedView = outage.service.projection(outageRun.runId);
  assert.equal(blockedView.run.state, "blocked", "an unreachable provider blocks the run instead of failing the member");
  assert.equal(blockedView.run.blockedReason, "recovery-provider-unavailable:provider-unreachable:stub/stub-model");
  assert.match(blockedView.run.blockedDetail, /ECONNREFUSED 127\.0\.0\.1:9/, "the status shows the provider's own message");
  assert.ok(blockedView.alerts.some((alert) => alert.code === "provider-unavailable"), "the block raises a watchdog alert");
  assert.ok(!blockedView.alerts.some((alert) => alert.code === "dependency-deadlock"), "the members the block holds are not reported as a deadlock");
  const outageSettled = await (async () => {
    for (let waited = 0; waited < 10_000; waited += 50) {
      const view = outage.service.projection(outageRun.runId);
      if (view.run.terminal) return view;
      await new Promise((resolve) => setTimeout(resolve, 50));
    }
    throw new Error("the provider outage run did not settle");
  })();
  assert.equal(outageSettled.run.state, "succeeded", "the run resumes on its own once the provider answers and then settles");
  assert.deepEqual(probes, ["stub/stub-model", "stub/stub-model", "stub/stub-model"], "the probe targets the blocked model until it answers");
  assert.equal(outage.executor.calls.filter((call) => call.memberHandle === "scout").length, 2, "the member is retried once after the provider returns");
  const outageDetail = outage.service.detail(outageRun.runId, { includeBodies: true });
  assert.ok(!outageDetail.posts.some((post) => post.kind === "system_notice"), "a provider outage posts no retry notice to the member");
  const resumes = outage.service.journal(outageRun.runId).readEvents().events.filter((event) => event.type === "run.resumed");
  assert.deepEqual(resumes.map((event) => [event.actor.kind, event.actor.id, event.payload.reason]), [["system", "swarm-provider-probe", "provider-available:stub/stub-model"]]);

  // ---- A provider limit waits out its backoff without probing ----------------
  const limitCwd = tmpFixture("pi-swarm-provider-limit-");
  let limited = 3;
  const limitProbes = [];
  const limit = makeService(limitCwd, {
    config: { limits: { providerBackoffMs: 100, maxAttemptRetries: 1 } },
    handler: (context) => (context.member.handle === "scout" && limited-- > 0
      ? { resultStatus: "failed", reason: "SUBAGENT_PROVIDER_LIMIT", detail: "429 Too Many Requests", providerFailure: { failureClass: "provider-limit", model: "stub/stub-model" } }
      : evidenceHandler(context)),
    providerProbe: async () => { limitProbes.push(true); return { reachable: true }; },
  });
  const limitRun = limit.service.create({ ...baseInput(), defer: true });
  await limit.service.drive(limitRun.runId);
  for (let waited = 0; waited < 10_000 && !limit.service.projection(limitRun.runId).run.terminal; waited += 50) await new Promise((resolve) => setTimeout(resolve, 50));
  assert.equal(limit.service.projection(limitRun.runId).run.state, "succeeded", "three limit blocks past maxAttemptRetries still end in success");
  assert.equal(limitProbes.length, 0, "a limit is not probed; the run re-admits its members after the backoff");

  // ---- Any other provider error is a counted failure, retried after a backoff --
  const errorCwd = tmpFixture("pi-swarm-provider-error-");
  let errorNow = Date.parse("2026-12-11T00:00:00.000Z");
  const providerError = makeService(errorCwd, {
    clock: () => errorNow,
    config: { limits: { providerBackoffMs: 60_000, maxAttemptRetries: 1 } },
    handler: () => ({ resultStatus: "failed", reason: "SUBAGENT_PROVIDER_ERROR", detail: "model request failed (provider-error): RingFailed", providerFailure: { failureClass: "provider-error", model: "stub/stub-model" } }),
  });
  const errorRun = providerError.service.create({ ...baseInput(), defer: true });
  const firstError = await providerError.service.drive(errorRun.runId);
  assert.equal(firstError.reason, "retry-backoff", "a failed model request waits before its retry");
  assert.equal(firstError.wakeAt, errorNow + 60_000);
  assert.equal(providerError.executor.calls.length, 1);
  const waiting = await providerError.service.drive(errorRun.runId);
  assert.equal(waiting.reason, "retry-backoff");
  assert.equal(providerError.executor.calls.length, 1, "the member is not relaunched before its backoff ends");
  errorNow += 60_000;
  const secondError = await providerError.service.drive(errorRun.runId);
  assert.equal(secondError.terminal, true, "the retry is counted: the member fails past maxAttemptRetries");
  assert.equal(providerError.service.projection(errorRun.runId).run.state, "failed");
  assert.equal(providerError.executor.calls.length, 2);

  // ---- Recovery: ambiguous attempts block, then an explicit resume continues --
  const recoveryCwd = tmpFixture("pi-swarm-recovery-");
  const recovery = makeService(recoveryCwd, { handler: evidenceHandler });
  const recoveryRun = recovery.service.create({ ...baseInput(), defer: true });
  const recoveryRunId = recoveryRun.runId;
  const recoveryScout = recoveryRun.members.find((member) => member.handle === "scout").memberId;
  reserveAttempt(recovery.service, recoveryRunId, { memberId: recoveryScout, attemptId: "attempt_00000000000000c1", taskId: "task_collect" });
  const ambiguous = await recovery.service.reconcile({ runId: recoveryRunId });
  assert.equal(ambiguous.ambiguous.length, 1);
  assert.equal(ambiguous.resolved[0].outcome, "ambiguous");
  assert.equal(ambiguous.projection.run.state, "blocked");
  assert.equal(recovery.executor.calls.length, 0, "reconcile never re-executes an ambiguous attempt");
  assert.equal(ambiguous.projection.ownership.live, true);

  const resumed = await recovery.service.reconcile({ runId: recoveryRunId, resume: true });
  assert.equal(resumed.ambiguous.length, 0, "the reconciled attempt is no longer in flight");
  assert.equal(resumed.projection.run.state, "running");
  const recoveryResult = await recovery.service.drive(recoveryRunId);
  assert.equal(recoveryResult.terminal, true);
  assert.equal(recovery.service.projection(recoveryRunId).run.state, "succeeded");
  assert.equal(recovery.executor.calls.length, 2, "the explicit resume re-runs the interrupted task and its dependent");

  // ---- Mutation artifacts are refused ----------------------------------------
  const mutationCwd = tmpFixture("pi-swarm-artifact-");
  const mutation = makeService(mutationCwd).service;
  const mutationRun = mutation.create({ ...baseInput(), defer: true });
  assert.throws(() => mutation.registerArtifact(mutationRun.runId, { type: "proposed_patch", taskId: "task_collect", artifact: {} }), /proposed patches are refused outside an admitted mutation run/);
  assert.throws(() => mutation.registerArtifact(mutationRun.runId, { type: "mystery" }), /unsupported swarm artifact type/);
  assert.throws(() => mutation.recordVerification(mutationRun.runId, { outcome: "probably" }), /typed outcome/);

  // ---- Terminal runs refuse further control ----------------------------------
  const terminalCwd = tmpFixture("pi-swarm-terminal-");
  const terminal = makeService(terminalCwd);
  const terminalRun = terminal.service.create({ ...baseInput(), defer: true });
  terminal.service.journal(terminalRun.runId).append({ type: "run.settled", actor: { kind: "system", id: "swarm-runtime" }, payload: { state: "failed", reason: "test" }, idempotencyKey: `${terminalRun.runId}:settled` });
  for (const operation of [
    () => terminal.service.pause({ runId: terminalRun.runId }),
    () => terminal.service.resume({ runId: terminalRun.runId }),
    () => terminal.service.cancel({ runId: terminalRun.runId }),
    () => terminal.service.retireMember({ runId: terminalRun.runId, memberId: terminalRun.members[0].memberId }),
    () => terminal.service.changeProfile({ runId: terminalRun.runId, memberId: terminalRun.members[0].memberId, requestedModel: "x/y" }),
    () => terminal.service.requestCorrection({ runId: terminalRun.runId, taskId: "task_collect" }),
    () => terminal.service.proposePlan({ runId: terminalRun.runId, plan: { title: "again", milestones: [{ title: "M", goals: ["g"] }] } }),
  ]) {
    assert.throws(operation, /is failed|settled run/);
  }

  // ---- Retire and profile changes apply only to idle members ------------------
  const controlCwd = tmpFixture("pi-swarm-control-");
  const control = makeService(controlCwd).service;
  const controlRun = control.create({ ...baseInput(), defer: true });
  const controlCritic = controlRun.members.find((member) => member.handle === "critic").memberId;
  const profiled = control.changeProfile({ runId: controlRun.runId, memberId: controlCritic, requestedModel: "openai/gpt-5", requestedThinkingLevel: "high" });
  assert.equal(profiled.members.find((member) => member.memberId === controlCritic).requestedModel, "openai/gpt-5");
  assert.throws(() => control.changeProfile({ runId: controlRun.runId, memberId: controlCritic, requestedModel: "not a model!" }), /provider\/model pattern/);
  reserveAttempt(control, controlRun.runId, { memberId: controlCritic, attemptId: "attempt_00000000000000d1", taskId: "task_review" });
  assert.throws(() => control.changeProfile({ runId: controlRun.runId, memberId: controlCritic, requestedModel: "openai/gpt-5" }), /keeps its pinned profile/);
  const retired = control.retireMember({ runId: controlRun.runId, memberId: controlCritic, reason: "operator-retired" });
  assert.equal(retired.members.find((member) => member.memberId === controlCritic).status, "retired");

  // ---- Operator controls are stale-target and confirmation bound ----------------
  const staleCwd = tmpFixture("pi-swarm-stale-");
  const stale = makeService(staleCwd).service;
  const staleRun = stale.create({ ...baseInput(), defer: true });
  const staleId = staleRun.runId;
  const current = stale.projection(staleId);
  assert.throws(() => stale.pause({ runId: staleId, expectedSeq: current.seq + 10 }), /changed since it was reviewed/);
  assert.equal(stale.projection(staleId).run.state, "running", "a stale pause changes nothing");
  assert.throws(() => stale.cancel({ runId: staleId, confirmation: "swarm_other" }), /confirmation does not name run/);
  assert.throws(() => stale.post({ runId: staleId, recipients: ["@scout"], kind: "operator_instruction", text: "go", expectedSeq: current.seq + 1 }), /changed since it was reviewed/);
  const paused = stale.pause({ runId: staleId, expectedSeq: current.seq, expectedState: "running", confirmation: staleId });
  assert.equal(paused.run.state, "paused");
  assert.throws(() => stale.resume({ runId: staleId, expectedSeq: current.seq }), /changed since it was reviewed/);
  const resumedControl = stale.resume({ runId: staleId, expectedSeq: paused.seq, expectedState: "paused", confirmation: staleId });
  assert.equal(resumedControl.run.state, "running");

  await Promise.all([posts.close(), ingest.close(), correction.close(), cancel.service.close(), late.service.close(), outage.service.close(), limit.service.close(), providerError.service.close(), recovery.service.close(), mutation.close(), terminal.service.close(), control.close(), stale.close()]);
  console.log("swarm-runtime control tests passed");
})().catch((error) => {
  console.error(error);
  process.exitCode = 1;
});
