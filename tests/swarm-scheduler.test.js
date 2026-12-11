"use strict";

const assert = require("node:assert/strict");
const {
  nextActivations,
  deliveryPacket,
  runOutcomeCandidate,
  applicationDue,
  watchdogFindings,
  dependencyBlockers,
  projectedMemberStatus,
  activeAttempts,
} = require("../src/swarm-scheduler");
const { reduceSwarmEvents } = require("../src/swarm-reducer");
const { DEFAULT_SWARM_LIMITS, SWARM_EVENT_VERSION } = require("../src/swarm-contracts");

const RUN = "swarm_0000000000000002";
const OPERATOR = { kind: "operator", id: "operator" };
const SYSTEM = { kind: "system", id: "swarm-runtime" };
const NOW = Date.parse("2026-01-01T00:30:00.000Z");

function ev(seq, type, payload, actor = OPERATOR) {
  return {
    schemaVersion: SWARM_EVENT_VERSION,
    runId: RUN,
    seq,
    eventId: `evt_${seq}`,
    type,
    recordedAt: new Date(NOW + seq * 1000).toISOString(),
    ownerEpoch: 1,
    actor,
    idempotencyKey: `key-${seq}`,
    causationId: null,
    correlationId: null,
    payload,
  };
}

const limits = { ...DEFAULT_SWARM_LIMITS, maxConcurrentAttempts: 1 };

function stateFor(tasks, extra = []) {
  const members = [
    ev(3, "member.registered", { memberId: "member_a", handle: "alpha", roleId: "researcher", brief: "a", groupIds: [] }),
    ev(4, "member.registered", { memberId: "member_b", handle: "beta", roleId: "reviewer", brief: "b", groupIds: [] }),
  ];
  const events = [
    ev(1, "owner.acquired", { epoch: 1, pid: 1 }),
    ev(2, "run.created", { task: "task", title: "run", limits, mutation: "read-only" }),
    ...members,
    ev(5, "run.plan_proposed", { revision: 1, title: "Plan", milestones: [{ title: "M", goals: ["g"] }] }),
    ev(6, "run.plan_approved", { revision: 1 }),
    ...tasks.map((task, index) => ev(7 + index, "task.assigned", task)),
    ...extra.map((event, index) => ({
      ...event,
      seq: 7 + tasks.length + index,
      eventId: `evt_x${index}`,
      idempotencyKey: `key-x${index}`,
    })),
  ];
  return reduceSwarmEvents(events, RUN);
}

const collectTask = { taskId: "task_collect", revision: 1, ownerMemberId: "member_a", scope: "collect", acceptanceCriteria: ["a"], dependencies: [], expectedArtifacts: [], priority: 5 };
const reviewTask = { taskId: "task_review", revision: 1, ownerMemberId: "member_b", scope: "review", acceptanceCriteria: ["b"], dependencies: ["task_collect"], expectedArtifacts: [], priority: 1 };

// Dependency readiness gates activation: the dependent member waits.
const dependent = stateFor([collectTask, reviewTask]);
const firstWave = nextActivations(dependent, { now: NOW, limits });
assert.deepEqual(firstWave.activations.map((entry) => entry.memberId), ["member_a"]);
assert.ok(firstWave.deferred.some((entry) => entry.memberId === "member_b" && entry.reason === "task-not-ready"));
assert.deepEqual(dependencyBlockers(dependent).map((entry) => entry.taskId), ["task_review"]);
assert.deepEqual(firstWave.activations[0].inputArtifactIds, [], "a task without prerequisites has no inputs");

// A ready dependent receives the newest current evidence packet of each
// prerequisite as activation input; a superseded packet is never delivered.
const handedOff = stateFor([collectTask, reviewTask], [
  ev(0, "attempt.reserved", { attemptId: "attempt_a1", memberId: "member_a", taskId: "task_collect", taskRevision: 1, leaseEpoch: 1 }, SYSTEM),
  ev(0, "attempt.launched", { attemptId: "attempt_a1", subagentId: "sub_a" }, SYSTEM),
  ev(0, "attempt.settled", { attemptId: "attempt_a1", resultStatus: "succeeded", disposition: "completed" }, SYSTEM),
  ev(0, "artifact.registered", { artifactId: "artifact_old", taskId: "task_collect", producerAttemptId: "attempt_a1", type: "evidence_packet", digest: "sha256:old", artifact: { summary: "old" } }, SYSTEM),
  ev(0, "artifact.registered", { artifactId: "artifact_new", taskId: "task_collect", producerAttemptId: "attempt_a1", type: "evidence_packet", digest: "sha256:new", supersedes: "artifact_old", artifact: { summary: "new" } }, SYSTEM),
]);
assert.equal(handedOff.tasks.task_collect.status, "settled");
const handoffWave = nextActivations(handedOff, { now: NOW, limits });
assert.deepEqual(handoffWave.activations.map((entry) => [entry.memberId, entry.inputArtifactIds]), [["member_b", ["artifact_new"]]]);

// A member that yielded blocked_dependency while woken by a post before its
// task was ready resumes with that task once the prerequisite settles, and is
// never woken again by posts alone while blocked.
const yielded = [
  ev(0, "post.accepted", { postId: "post_1", authorId: "member_a", authorKind: "member", recipientIds: ["member_b"], kind: "progress_summary", bodyChars: 10 }, SYSTEM),
  ev(0, "attempt.reserved", { attemptId: "attempt_b0", memberId: "member_b", taskId: null, taskRevision: null, leaseEpoch: 1, wakeReason: "posts", deliveredSeqs: [] }, SYSTEM),
  ev(0, "attempt.launched", { attemptId: "attempt_b0", subagentId: "sub_b0" }, SYSTEM),
  ev(0, "attempt.settled", { attemptId: "attempt_b0", resultStatus: "succeeded", disposition: "blocked_dependency" }, SYSTEM),
  ev(0, "post.accepted", { postId: "post_2", authorId: "member_a", authorKind: "member", recipientIds: ["member_b"], kind: "progress_summary", bodyChars: 10 }, SYSTEM),
];
const blockedOnCollect = stateFor([collectTask, reviewTask], yielded);
assert.equal(blockedOnCollect.members.member_b.status, "blocked_dependency");
const whileBlocked = nextActivations(blockedOnCollect, { now: NOW, limits: { ...limits, maxConcurrentAttempts: 2 } });
assert.deepEqual(whileBlocked.activations.map((entry) => entry.memberId), ["member_a"], "a member blocked on a dependency is not woken by posts alone");
assert.ok(whileBlocked.deferred.some((entry) => entry.memberId === "member_b" && entry.reason === "member-blocked_dependency"));
const collectSettled = stateFor([collectTask, reviewTask], [
  ...yielded,
  ev(0, "attempt.reserved", { attemptId: "attempt_a1", memberId: "member_a", taskId: "task_collect", taskRevision: 1, leaseEpoch: 1 }, SYSTEM),
  ev(0, "attempt.launched", { attemptId: "attempt_a1", subagentId: "sub_a" }, SYSTEM),
  ev(0, "attempt.settled", { attemptId: "attempt_a1", resultStatus: "succeeded", disposition: "completed" }, SYSTEM),
]);
assert.equal(collectSettled.members.member_b.status, "blocked_dependency");
const resumed = nextActivations(collectSettled, { now: NOW, limits });
assert.deepEqual(resumed.activations.map((entry) => [entry.memberId, entry.taskId, entry.wakeReason]), [["member_b", "task_review", "task-and-posts"]], "the blocked member resumes with its now-ready task");

// Concurrency admission admits exactly one attempt per step.
assert.equal(firstWave.activations.length, 1);
const twoIndependent = stateFor([collectTask, { ...reviewTask, dependencies: [] }]);
const limited = nextActivations(twoIndependent, { now: NOW, limits: { ...limits, maxConcurrentAttempts: 1 } });
assert.equal(limited.activations.length, 1);
assert.ok(limited.deferred.some((entry) => entry.reason === "concurrency-limit"));
const wider = nextActivations(twoIndependent, { now: NOW, limits: { ...limits, maxConcurrentAttempts: 2 } });
assert.deepEqual(wider.activations.map((entry) => entry.memberId).sort(), ["member_a", "member_b"]);

// Stable ordering: priority desc, then readiness seq, then member id.
const priorityState = stateFor([
  { ...collectTask, priority: 1 },
  { ...reviewTask, dependencies: [], priority: 9 },
]);
const ordered = nextActivations(priorityState, { now: NOW, limits: { ...limits, maxConcurrentAttempts: 2 } });
assert.deepEqual(ordered.activations.map((entry) => entry.memberId), ["member_b", "member_a"]);

// Neither the run nor a member has an activation budget: only concurrency
// bounds a batch, however many attempts a member has already used.
const veteran = stateFor([collectTask, { ...reviewTask, dependencies: [] }]);
veteran.members.member_a.attemptCount = 1000;
const unbudgeted = nextActivations(veteran, { now: NOW, limits: { ...limits, maxConcurrentAttempts: 2 } });
assert.deepEqual(unbudgeted.activations.map((entry) => entry.memberId).sort(), ["member_a", "member_b"]);
assert.equal(unbudgeted.reason, null);

// An already-active member is never double-activated.
const activeState = stateFor([collectTask], [
  ev(9, "attempt.reserved", { attemptId: "attempt_a1", memberId: "member_a", taskId: "task_collect", taskRevision: 1, leaseEpoch: 1 }, SYSTEM),
]);
const activePlan = nextActivations(activeState, { now: NOW, limits });
assert.equal(activePlan.activations.length, 0);
assert.ok(activePlan.deferred.some((entry) => entry.memberId === "member_a" && entry.reason === "member-active"));
assert.equal(activeAttempts(activeState).length, 1);

// A run has no deadline: a year later it still admits its ready work.
const yearLater = nextActivations(dependent, { now: NOW + 365 * 24 * 60 * 60_000, limits });
assert.deepEqual(yearLater.activations.map((entry) => entry.memberId), ["member_a"]);
assert.equal(yearLater.quiescent, false);

// A dependency deadlock is quiescent and surfaces an advisory finding, not a spawn.
const deadlocked = stateFor([
  { ...collectTask, dependencies: ["task_review"] },
  { ...reviewTask, dependencies: ["task_collect"] },
]);
const deadPlan = nextActivations(deadlocked, { now: NOW, limits });
assert.equal(deadPlan.activations.length, 0);
assert.equal(deadPlan.quiescent, true);
assert.equal(deadPlan.reason, "dependency-deadlock");
const findings = watchdogFindings(deadlocked);
assert.ok(findings.some((finding) => finding.code === "dependency-deadlock"));
assert.ok(findings.every((finding) => typeof finding.dedupeKey === "string" && finding.dedupeKey.length > 0));

// No work and no posts is quiescent, not an activation.
const idle = stateFor([collectTask]);
idle.tasks.task_collect.status = "settled";
const idlePlan = nextActivations(idle, { now: NOW, limits });
assert.equal(idlePlan.quiescent, true);
assert.equal(idlePlan.reason, "all-tasks-settled");

// Delivery packets are bounded by count and are deterministic.
const posted = stateFor([collectTask, reviewTask], [
  ev(9, "post.accepted", { postId: "post_1", authorId: "member_a", authorKind: "member", recipientIds: ["member_b"], kind: "evidence", contentRef: "content_1", contentSha256: "sha", bodyChars: 100 }),
  ev(10, "post.accepted", { postId: "post_2", authorId: "member_a", authorKind: "member", recipientIds: ["member_b"], kind: "question", contentRef: "content_2", contentSha256: "sha", bodyChars: 100 }),
]);
const packet = deliveryPacket(posted, "member_b", { ...limits, maxDeliveryPosts: 1, maxDeliveryBytes: 4096 });
assert.deepEqual(packet.posts.map((post) => post.postId), ["post_1"]);
assert.equal(packet.truncated, true);
assert.deepEqual(packet.seqs, [9]);

// Outcome candidates: a declared evidence packet is satisfied by registration
// (a read-only run has no independent verifier for its own evidence), while a
// task that declares an artifact and registers nothing still fails.
const outcomeMissing = stateFor([
  { ...collectTask, expectedArtifacts: ["evidence_packet"], status: "settled" },
], []);
outcomeMissing.tasks.task_collect.status = "settled";
const missingOutcome = runOutcomeCandidate(outcomeMissing);
assert.equal(missingOutcome.state, "failed");
assert.equal(missingOutcome.reason, "declared-artifacts-unverified");
assert.deepEqual(missingOutcome.unverified, [{ taskId: "task_collect", reason: "missing-artifact" }], "a settled task with no registered evidence cannot settle the run green");

const outcomeEvidence = stateFor([
  { ...collectTask, expectedArtifacts: ["evidence_packet"], status: "settled" },
], [
  ev(9, "artifact.registered", { artifactId: "artifact_a1", taskId: "task_collect", producerAttemptId: null, type: "evidence_packet", digest: "sha256:a", changedPaths: [], artifact: {} }, SYSTEM),
]);
outcomeEvidence.tasks.task_collect.status = "settled";
const evidenceOutcome = runOutcomeCandidate(outcomeEvidence);
assert.equal(evidenceOutcome.state, "succeeded");
assert.equal(evidenceOutcome.applied, false, "a read-only run settles without an apply receipt");
assert.equal(evidenceOutcome.reason, "declared-scope-settled");

// A proposed patch still requires a verified receipt; registration alone is not
// evidence that the change was checked.
const outcomePatch = stateFor([
  { ...collectTask, expectedArtifacts: ["proposed_patch"], status: "settled" },
], [
  ev(9, "artifact.registered", { artifactId: "artifact_p1", taskId: "task_collect", producerAttemptId: null, type: "proposed_patch", digest: "sha256:p", changedPaths: [], artifact: {} }, SYSTEM),
]);
outcomePatch.tasks.task_collect.status = "settled";
const patchOutcome = runOutcomeCandidate(outcomePatch);
assert.equal(patchOutcome.state, "failed");
assert.equal(patchOutcome.reason, "declared-artifacts-unverified");
assert.deepEqual(patchOutcome.unverified, [{ taskId: "task_collect", reason: "artifact-unverified" }]);

// A settled task with a failed member is partial, and unfinished work blocks settlement.
const partialState = stateFor([collectTask]);
partialState.tasks.task_collect.status = "settled";
partialState.members.member_a.status = "failed";
assert.equal(runOutcomeCandidate(partialState).state, "partial");
const unfinished = stateFor([collectTask]);
assert.equal(runOutcomeCandidate(unfinished), null, "unfinished tasks never produce a terminal outcome");
assert.equal(projectedMemberStatus(dependent, dependent.members.member_b), "waiting", "a member whose only task is blocked projects as waiting");
assert.equal(projectedMemberStatus(dependent, dependent.members.member_a), "runnable");

// A failed task and the dependents blocked behind it are terminal: the run
// settles failed instead of reporting a dependency deadlock on every pump.
const failedPrerequisite = stateFor([collectTask, reviewTask]);
failedPrerequisite.tasks.task_collect.status = "failed";
failedPrerequisite.tasks.task_collect.failureReason = "SUBAGENT_EMPTY_PATCH";
failedPrerequisite.tasks.task_review.status = "blocked";
failedPrerequisite.tasks.task_review.blockedReason = "prerequisite-failed";
failedPrerequisite.members.member_a.status = "failed";
assert.deepEqual(dependencyBlockers(failedPrerequisite), [], "a failed prerequisite is not an open dependency");
assert.equal(nextActivations(failedPrerequisite, { now: NOW, limits }).reason, "task-failed");
assert.deepEqual(watchdogFindings(failedPrerequisite).filter((entry) => entry.code === "dependency-deadlock"), [], "no deadlock is reported once the failed prerequisite is terminal");
assert.deepEqual(watchdogFindings(failedPrerequisite).filter((entry) => entry.code === "task-failed").map((entry) => entry.detail.map((task) => task.taskId)), [["task_collect"]]);
const failedOutcome = runOutcomeCandidate(failedPrerequisite);
assert.equal(failedOutcome.state, "failed");
assert.equal(failedOutcome.reason, "task-failed");
assert.deepEqual(failedOutcome.tasks.map((entry) => entry.taskId), ["task_collect"]);
assert.deepEqual(failedOutcome.blocked, ["task_review"]);

// The terminal cascade covers dependents of dependents.
const publishTask = { taskId: "task_publish", revision: 1, ownerMemberId: "member_b", scope: "publish", acceptanceCriteria: ["p"], dependencies: ["task_review"], expectedArtifacts: [], priority: 1 };
const cascadedFailure = stateFor([collectTask, reviewTask, publishTask]);
cascadedFailure.tasks.task_collect.status = "failed";
cascadedFailure.tasks.task_review.status = "blocked";
cascadedFailure.tasks.task_review.blockedReason = "prerequisite-failed";
cascadedFailure.tasks.task_publish.status = "blocked";
cascadedFailure.tasks.task_publish.blockedReason = "prerequisite-failed";
cascadedFailure.members.member_a.status = "failed";
assert.deepEqual(dependencyBlockers(cascadedFailure), []);
assert.equal(runOutcomeCandidate(cascadedFailure).reason, "task-failed");

// A failed leaf task (its owner exhausted the automatic retries) settles the
// run failed instead of leaving it running with nothing to drive it.
const failedLeaf = stateFor([collectTask]);
failedLeaf.tasks.task_collect.status = "failed";
failedLeaf.tasks.task_collect.failureReason = "SUBAGENT_INVALID_RESULT";
failedLeaf.members.member_a.status = "failed";
const leafOutcome = runOutcomeCandidate(failedLeaf);
assert.equal(leafOutcome.state, "failed");
assert.equal(leafOutcome.reason, "task-failed");
assert.deepEqual(leafOutcome.tasks, [{ taskId: "task_collect", ownerHandle: "alpha", failureReason: "SUBAGENT_INVALID_RESULT" }]);
assert.deepEqual(leafOutcome.blocked, []);
assert.ok(watchdogFindings(failedLeaf).some((entry) => entry.code === "task-failed"));
assert.deepEqual(watchdogFindings(failedLeaf).filter((entry) => entry.code === "dependency-deadlock"), []);

// An editing run applies its verified candidate before it settles, and settles
// on the application of the current passing verification.
function verifiedEditingRun(applyReceipt) {
  const state = stateFor([collectTask]);
  state.tasks.task_collect.status = "settled";
  state.run.mutation = "isolated";
  state.candidate = { candidateId: "candidate_1", digest: "d".repeat(64), invalidatedSeq: null };
  state.verifications = { verification_1: { verificationId: "verification_1", candidateDigest: "d".repeat(64), outcome: "passed", testCommands: ["npm test"], recordedSeq: 20, invalidatedSeq: null } };
  state.run.applyReceipt = applyReceipt;
  return state;
}
const unapplied = verifiedEditingRun(null);
assert.equal(applicationDue(unapplied), true, "a verified candidate is applied before the run settles");
assert.equal(runOutcomeCandidate(unapplied), null, "a verified candidate is never settled unapplied");
const pausedApplication = verifiedEditingRun(null);
pausedApplication.run.state = "paused";
assert.equal(applicationDue(pausedApplication), false, "a paused run applies nothing");
const applied = verifiedEditingRun({ verificationId: "verification_1", outcome: "applied", applied: true });
assert.equal(applicationDue(applied), false, "each passing verification is applied once");
assert.deepEqual(runOutcomeCandidate(applied), { state: "succeeded", reason: "applied-and-tested", candidateDigest: "d".repeat(64), applied: true });
assert.equal(runOutcomeCandidate(verifiedEditingRun({ verificationId: "verification_1", outcome: "tests-failed", applied: false })).reason, "post-apply-tests-failed");
assert.equal(runOutcomeCandidate(verifiedEditingRun({ verificationId: "verification_1", outcome: "stale", applied: false })).reason, "apply-failed");
const interruptedApplication = verifiedEditingRun({ verificationId: "verification_1", outcome: "interrupted", applied: false });
assert.equal(applicationDue(interruptedApplication), true, "tests stopped by a closing session are run again");
assert.equal(runOutcomeCandidate(interruptedApplication), null);
const earlierApplication = verifiedEditingRun({ verificationId: "verification_0", outcome: "tests-failed", applied: false });
assert.equal(applicationDue(earlierApplication), true, "an earlier candidate's failed application does not settle the corrected one");

console.log("swarm-scheduler tests passed");
