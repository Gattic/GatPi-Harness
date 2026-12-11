"use strict";

const assert = require("node:assert/strict");
const {
  reduceSwarmEvents,
  stateDigest,
  unreadPosts,
  activeAttemptFor,
} = require("../src/swarm-reducer");
const { SWARM_EVENT_VERSION } = require("../src/swarm-contracts");

const RUN = "swarm_0000000000000001";
const OPERATOR = { kind: "operator", id: "operator" };
const SYSTEM = { kind: "system", id: "swarm-runtime" };

/** Build a valid envelope; seq is explicit so gaps and epochs can be tested. */
function ev(seq, type, payload, { epoch = 1, actor = OPERATOR } = {}) {
  return {
    schemaVersion: SWARM_EVENT_VERSION,
    runId: RUN,
    seq,
    eventId: `evt_${seq}`,
    type,
    recordedAt: `2026-01-01T00:00:${String(seq).padStart(2, "0")}.000Z`,
    ownerEpoch: epoch,
    actor,
    idempotencyKey: `key-${seq}`,
    causationId: null,
    correlationId: null,
    payload,
  };
}

function baseEvents() {
  return [
    ev(1, "owner.acquired", { epoch: 1, pid: 1, reason: "run-create" }),
    ev(2, "run.created", { task: "Audit recovery", title: "Recovery audit", limits: { maxDeliveryPosts: 16, maxConcurrentAttempts: 2 }, mutation: "read-only" }),
    ev(3, "member.registered", { memberId: "member_a", handle: "scout", roleId: "researcher", roleRevision: "sha256:aa", brief: "collect", groupIds: ["field"] }),
    ev(4, "member.registered", { memberId: "member_b", handle: "critic", roleId: "reviewer", roleRevision: "sha256:bb", brief: "review", groupIds: [] }),
    ev(5, "run.plan_proposed", { revision: 1, title: "Recovery audit", milestones: [{ title: "Audit", goals: ["collect", "review"] }] }),
    ev(6, "run.plan_approved", { revision: 1, roadmapBinding: { applied: true, roadmapId: "roadmap_x" } }),
    ev(7, "task.assigned", { taskId: "task_collect", revision: 1, ownerMemberId: "member_a", scope: "collect", acceptanceCriteria: ["packet"], dependencies: [], expectedArtifacts: ["evidence_packet"], priority: 5 }),
    ev(8, "task.assigned", { taskId: "task_review", revision: 1, ownerMemberId: "member_b", scope: "review", acceptanceCriteria: ["review"], dependencies: ["task_collect"], expectedArtifacts: ["evidence_packet"], priority: 1 }),
    ev(9, "post.accepted", { postId: "post_1", authorId: "member_a", authorKind: "member", recipientIds: ["member_b"], kind: "evidence", taskId: "task_collect", contentRef: "content_1", contentSha256: "sha", bodyChars: 10 }),
    ev(10, "attempt.reserved", { attemptId: "attempt_a1", memberId: "member_a", taskId: "task_collect", taskRevision: 1, leaseEpoch: 1, continuityMode: "context-packet", predecessorAttemptId: null, deliveredSeqs: [], deliveredPostIds: [], tokenSha256: "sha256:tok" }, { actor: SYSTEM }),
    ev(11, "attempt.launched", { attemptId: "attempt_a1", subagentId: "sub_a", receiptId: "rcpt_a", continuityMode: "context-packet" }, { actor: SYSTEM }),
    ev(12, "attempt.settled", { attemptId: "attempt_a1", resultStatus: "succeeded", disposition: "completed", reason: null, subagentId: "sub_a", receiptId: "rcpt_a", usage: { totalTokens: 10 } }, { actor: SYSTEM }),
    ev(13, "artifact.registered", { artifactId: "artifact_a1", revision: 1, taskId: "task_collect", producerAttemptId: "attempt_a1", type: "evidence_packet", digest: "sha256:art", changedPaths: [], artifact: { summary: "evidence" } }, { actor: SYSTEM }),
    ev(14, "verification.recorded", { verificationId: "verification_a1", candidateDigest: "sha256:art", artifactId: "artifact_a1", taskId: "task_collect", checks: [{ name: "packet", outcome: "passed" }], outcome: "passed" }, { actor: SYSTEM }),
  ];
}

// Replay is a pure fold: the same journal produces the same state and digest.
const first = reduceSwarmEvents(baseEvents(), RUN);
const second = reduceSwarmEvents(baseEvents(), RUN);
assert.equal(stateDigest(first), stateDigest(second), "replay is deterministic");
assert.equal(first.run.state, "running");
assert.equal(first.members.member_a.status, "waiting", "a settled member with no unread post is waiting");
assert.equal(first.members.member_b.status, "runnable", "a member owning a ready task is runnable");
assert.equal(first.members.member_a.attemptCount, 1, "a reservation counts one attempt for its member");
assert.equal(first.tasks.task_collect.status, "settled");
assert.equal(first.artifacts.artifact_a1.validation, "verified", "a passed verification validates its artifact");
assert.equal(first.posts.length, 1);

// Only a verdict changes validation: a check that never ran leaves the artifact
// unverified, and only a failed check rejects it.
function validationAfter(outcome) {
  const events = baseEvents();
  events[events.length - 1] = ev(14, "verification.recorded", { verificationId: "verification_a1", candidateDigest: null, artifactId: "artifact_a1", taskId: "task_collect", checks: [], outcome }, { actor: SYSTEM });
  return reduceSwarmEvents(events, RUN).artifacts.artifact_a1.validation;
}
assert.equal(validationAfter("not-run"), "unverified");
assert.equal(validationAfter("not-applicable"), "unverified");
assert.equal(validationAfter("failed"), "rejected");

// A delivery acknowledges exactly the posts it names and advances the cursor.
const delivered = reduceSwarmEvents([...baseEvents(), ev(15, "post.delivered", { memberId: "member_b", attemptId: "attempt_b1", postIds: ["post_1"], throughSeq: 9 }, { actor: SYSTEM })], RUN);
assert.equal(delivered.members.member_b.mailboxCursor, 9);
assert.equal(unreadPosts(delivered, "member_b").length, 0);
assert.equal(unreadPosts(first, "member_b").length, 1, "before delivery the post is still unread");

// Reserving an attempt does not advance the mailbox cursor; only launch delivery does.
const reservedOnly = reduceSwarmEvents([...baseEvents(), ev(15, "attempt.reserved", { attemptId: "attempt_b1", memberId: "member_b", taskId: "task_review", taskRevision: 1, leaseEpoch: 1, continuityMode: "context-packet", deliveredSeqs: [9], deliveredPostIds: ["post_1"], tokenSha256: "sha256:tok2" }, { actor: SYSTEM })], RUN);
assert.equal(reservedOnly.members.member_b.mailboxCursor, 0, "reservation alone does not consume the mailbox");
assert.equal(reservedOnly.members.member_b.status, "active");
assert.equal(activeAttemptFor(reservedOnly, "member_b").attemptId, "attempt_b1");

// Sequence gaps are recorded as anomalies but the fold continues.
const gapped = reduceSwarmEvents([...baseEvents(), ev(16, "run.paused", { reason: "operator" })], RUN);
assert.ok(gapped.anomalies.some((entry) => entry.code === "sequence-gap" && entry.seq === 16));
assert.equal(gapped.run.state, "running", "a gap does not silently apply a pause out of order");

// A stale epoch cannot mutate the run.
const stale = reduceSwarmEvents([...baseEvents(), ev(15, "run.paused", { reason: "stale" }, { epoch: 0 })], RUN);
assert.ok(stale.anomalies.some((entry) => entry.code === "stale-owner-epoch"));
assert.equal(stale.run.state, "running");

// A terminal run cannot be resurrected by a later activation.
const terminal = reduceSwarmEvents([
  ...baseEvents(),
  ev(15, "run.settled", { state: "succeeded", reason: "declared-scope-settled", applied: false }, { actor: SYSTEM }),
  ev(16, "attempt.reserved", { attemptId: "attempt_b9", memberId: "member_b", taskId: "task_review", taskRevision: 1, leaseEpoch: 1 }, { actor: SYSTEM }),
], RUN);
assert.equal(terminal.run.state, "succeeded");
assert.ok(terminal.anomalies.some((entry) => entry.code === "terminal-run-immutable"));
assert.equal(terminal.attempts.attempt_b9, undefined, "no attempt is created after settlement");
assert.equal(terminal.members.member_a.status, "waiting");
assert.equal(terminal.run.terminalReason, "declared-scope-settled");

// The settlement's unverified detail survives the fold, bounded and sanitized.
const unverifiedRun = reduceSwarmEvents([
  ...baseEvents(),
  ev(15, "run.settled", {
    state: "failed",
    reason: "declared-artifacts-unverified",
    applied: false,
    unverified: [
      { taskId: "task_collect", reason: "missing-artifact" },
      { taskId: "task_review", reason: "artifact-unverified" },
      { reason: "" },
      "not-an-entry",
    ],
  }, { actor: SYSTEM }),
], RUN);
assert.equal(unverifiedRun.run.terminalReason, "declared-artifacts-unverified");
assert.deepEqual(unverifiedRun.run.unverified, [
  { taskId: "task_collect", reason: "missing-artifact" },
  { taskId: "task_review", reason: "artifact-unverified" },
], "rows without a task or reason are dropped");
assert.deepEqual(reduceSwarmEvents([...baseEvents(), ev(15, "run.settled", { state: "succeeded", reason: "declared-scope-settled" }, { actor: SYSTEM })], RUN).run.unverified, [], "a clean settlement records no unverified rows");

// Unknown ids are anomalies, never new state.
const unknown = reduceSwarmEvents([...baseEvents(), ev(15, "attempt.settled", { attemptId: "attempt_ghost", resultStatus: "succeeded" }, { actor: SYSTEM })], RUN);
assert.ok(unknown.anomalies.some((entry) => entry.code === "attempt-unknown"));
assert.equal(unknown.attempts.attempt_ghost, undefined);

// A revised plan revokes approval and returns the run to planning.
const replanned = reduceSwarmEvents([...baseEvents(), ev(15, "run.plan_proposed", { revision: 2, title: "Revised", milestones: [{ title: "M", goals: ["g"] }] })], RUN);
assert.equal(replanned.run.planRevision, 2);
assert.equal(replanned.run.planApproved, false, "a revision must be approved again");
assert.equal(replanned.run.state, "planning");

// Approving a stale revision is refused as an anomaly.
const staleApproval = reduceSwarmEvents([...baseEvents(), ev(15, "run.plan_proposed", { revision: 2, title: "Revised", milestones: [{ title: "M", goals: ["g"] }] }), ev(16, "run.plan_approved", { revision: 1 })], RUN);
assert.ok(staleApproval.anomalies.some((entry) => entry.code === "plan-revision-mismatch"));
assert.equal(staleApproval.run.planApproved, false);

// Blocking a run blocks its runnable members without losing their tasks.
const blocked = reduceSwarmEvents([...baseEvents(), ev(15, "run.blocked", { reason: "candidate-build-failed" })], RUN);
assert.equal(blocked.run.state, "blocked");
assert.equal(blocked.members.member_b.status, "blocked_approval");
assert.equal(blocked.tasks.task_review.status, "assigned");

// Resuming a blocked run re-admits only paused members.
const resumed = reduceSwarmEvents([...baseEvents(), ev(15, "run.blocked", { reason: "x" }), ev(16, "run.resumed", { reason: "operator" })], RUN);
assert.equal(resumed.run.state, "running");
assert.equal(resumed.members.member_b.status, "blocked_approval", "resume does not silently clear an approval block");
assert.equal(resumed.run.blockedReason, undefined, "a running run reports no block reason");
const recoveryResumed = reduceSwarmEvents([...baseEvents(), ev(15, "run.blocked", { reason: "recovery-pump-failed:ENOTDIR" }), ev(16, "run.resumed", { reason: "operator" })], RUN);
assert.equal(recoveryResumed.members.member_b.status, "runnable", "resume re-admits members a recovery block stopped");

// A task revision supersedes older artifacts, invalidates verification and counts corrections.
const corrected = reduceSwarmEvents([
  ...baseEvents(),
  ev(15, "task.revised", { taskId: "task_collect", revision: 2, ownerMemberId: "member_a", scope: "collect again", acceptanceCriteria: ["packet"], dependencies: [], expectedArtifacts: ["evidence_packet"], priority: 5, correctionOf: "task_collect" }),
], RUN);
assert.equal(corrected.tasks.task_collect.revision, 2);
assert.equal(corrected.tasks.task_collect.correctionRounds, 1);
assert.equal(corrected.run.corrections.task_collect, 1);
assert.equal(corrected.artifacts.artifact_a1.validation, "superseded");
assert.ok(corrected.verifications.verification_a1.invalidatedSeq, "task revision invalidates the prior verification");
assert.equal(corrected.artifacts.artifact_a1.supersededByTaskRevision, 2);

// An explicit invalidation is recorded once and repeats are anomalies.
const invalidated = reduceSwarmEvents([...baseEvents(), ev(15, "verification.invalidated", { verificationId: "verification_a1", reason: "correction-requested" }), ev(16, "verification.invalidated", { verificationId: "verification_a1", reason: "again" })], RUN);
assert.equal(invalidated.verifications.verification_a1.invalidatedReason, "correction-requested");
assert.ok(invalidated.anomalies.some((entry) => entry.code === "verification-already-invalidated"));

// Budget blocks move a member out of eligibility and surface an alert.
const quota = reduceSwarmEvents([...baseEvents(), ev(15, "budget.blocked", { memberId: "member_b", kind: "quota", reason: "provider-quota", dedupeKey: "quota:b" }, { actor: SYSTEM })], RUN);
assert.equal(quota.members.member_b.status, "blocked_quota");

// A failed attempt on an unavailable provider is not counted against the
// member: the run blocks with the provider, and a resume re-admits the member.
// The same failure without the provider mark fails it (no retries in RUN).
const providerSettled = (extra) => ev(12, "attempt.settled", { attemptId: "attempt_a1", resultStatus: "failed", disposition: null, reason: "SUBAGENT_PROVIDER_UNREACHABLE", subagentId: "sub_a", receiptId: "rcpt_a", ...extra }, { actor: SYSTEM });
const providerPrefix = [...baseEvents().slice(0, 10), ev(11, "attempt.launched", { attemptId: "attempt_a1", subagentId: "sub_a", receiptId: "rcpt_a", continuityMode: "context-packet" }, { actor: SYSTEM })];
const provider = { failureClass: "provider-unreachable", model: "stub/stub-model" };
const providerBlocked = reduceSwarmEvents([
  ...providerPrefix,
  providerSettled({ providerUnavailable: provider }),
  ev(13, "run.blocked", { reason: "recovery-provider-unavailable:provider-unreachable:stub/stub-model", code: "SUBAGENT_PROVIDER_UNREACHABLE", detail: "Connection error.", provider }, { actor: SYSTEM }),
], RUN);
assert.equal(providerBlocked.run.state, "blocked");
assert.equal(providerBlocked.members.member_a.status, "blocked_approval", "the member waits with the run instead of failing");
assert.equal(providerBlocked.tasks.task_collect.status, "assigned", "its task stays open");
assert.deepEqual(providerBlocked.run.blockedProvider, { ...provider, blockedSeq: 13 });
assert.equal(providerBlocked.run.blockedDetail, "Connection error.");
const providerResumed = reduceSwarmEvents([...providerPrefix, providerSettled({ providerUnavailable: provider }), ev(13, "run.blocked", { reason: "recovery-provider-unavailable:provider-unreachable:stub/stub-model", provider }, { actor: SYSTEM }), ev(14, "run.resumed", { reason: "provider-available:stub/stub-model" }, { actor: { kind: "system", id: "swarm-provider-probe" } })], RUN);
assert.equal(providerResumed.members.member_a.status, "runnable", "the resume re-admits the member");
assert.equal(providerResumed.run.blockedProvider, undefined);
assert.equal(reduceSwarmEvents([...providerPrefix, providerSettled({})], RUN).members.member_a.status, "failed", "an unmarked failure still counts");
assert.equal(quota.alerts.length, 1);
assert.equal(quota.alerts[0].dedupeKey, "quota:b");

// Recovered runs record recovery metadata without resuming.
const recovered = reduceSwarmEvents([
  ...baseEvents(),
  ev(15, "attempt.reserved", { attemptId: "attempt_b1", memberId: "member_b", taskId: "task_review", taskRevision: 1, leaseEpoch: 1 }, { actor: SYSTEM }),
  ev(16, "attempt.reconciled", { attemptId: "attempt_b1", ambiguous: true, reason: "unknown-execution-outcome" }, { actor: SYSTEM }),
], RUN);
assert.equal(recovered.run.state, "running", "reconcile alone does not resume or settle a run");
assert.equal(recovered.members.member_b.status, "blocked_approval", "an ambiguous attempt blocks its member");
assert.equal(recovered.attempts.attempt_b1.ambiguous, true);

// A late receipt cannot rewrite an already settled attempt.
const lateReceipt = reduceSwarmEvents([...baseEvents(), ev(15, "attempt.reconciled", { attemptId: "attempt_a1", ambiguous: false, reason: "receipt-found" }, { actor: SYSTEM })], RUN);
assert.ok(lateReceipt.anomalies.some((entry) => entry.code === "attempt-not-active"));
assert.equal(lateReceipt.attempts.attempt_a1.status, "settled");
assert.equal(lateReceipt.members.member_a.status, "waiting");

// Empty journal produces the initial state and a stable digest.
const empty = reduceSwarmEvents([], RUN);
assert.equal(empty.run.state, "created");
assert.equal(empty.seq, 0);
assert.equal(stateDigest(empty), stateDigest(reduceSwarmEvents([], RUN)));

// A terminally failed attempt fails its task and blocks its dependents: the task
// can never settle, so leaving it open would deadlock the run.
const failedAttempt = reduceSwarmEvents([
  ...baseEvents().slice(0, 10),
  ev(11, "attempt.launched", { attemptId: "attempt_a1", subagentId: "sub_a", receiptId: "rcpt_a", continuityMode: "context-packet" }, { actor: SYSTEM }),
  ev(12, "attempt.settled", { attemptId: "attempt_a1", resultStatus: "failed", disposition: null, reason: { code: "SUBAGENT_BUDGET_MODEL_CALLS", message: "budget_model_calls limit exceeded" }, subagentId: "sub_a", receiptId: "rcpt_a" }, { actor: SYSTEM }),
], RUN);
assert.equal(failedAttempt.members.member_a.status, "failed");
assert.equal(failedAttempt.tasks.task_collect.status, "failed", "a task owned by a terminal member cannot stay open");
assert.equal(failedAttempt.tasks.task_collect.failureReason, "SUBAGENT_BUDGET_MODEL_CALLS");
assert.equal(failedAttempt.tasks.task_review.status, "blocked");
assert.equal(failedAttempt.tasks.task_review.blockedReason, "prerequisite-failed");

// The cascade reaches dependents of dependents.
const cascaded = reduceSwarmEvents([
  ...baseEvents().slice(0, 10),
  ev(11, "task.assigned", { taskId: "task_publish", revision: 1, ownerMemberId: "member_b", scope: "publish", acceptanceCriteria: ["publish"], dependencies: ["task_review"], expectedArtifacts: [], priority: 1 }),
  ev(12, "attempt.launched", { attemptId: "attempt_a1", subagentId: "sub_a", receiptId: "rcpt_a", continuityMode: "context-packet" }, { actor: SYSTEM }),
  ev(13, "attempt.settled", { attemptId: "attempt_a1", resultStatus: "failed", disposition: null, reason: { code: "SUBAGENT_PREFLIGHT_BLOCKED" }, subagentId: "sub_a", receiptId: "rcpt_a" }, { actor: SYSTEM }),
], RUN);
assert.equal(cascaded.tasks.task_review.status, "blocked");
assert.equal(cascaded.tasks.task_publish.status, "blocked");
assert.equal(cascaded.tasks.task_publish.blockedReason, "prerequisite-failed");

// An operator revision of a failed task is the explicit retry of its failed
// owner: the member is re-admitted and the task is pending again. A system
// revision does not re-admit it, and a retired member stays retired.
const failedReview = [
  ...baseEvents(),
  ev(15, "attempt.reserved", { attemptId: "attempt_b1", memberId: "member_b", taskId: "task_review", taskRevision: 1, leaseEpoch: 1, continuityMode: "context-packet", predecessorAttemptId: null, deliveredSeqs: [], deliveredPostIds: [], tokenSha256: "sha256:tok" }, { actor: SYSTEM }),
  ev(16, "attempt.launched", { attemptId: "attempt_b1", subagentId: "sub_b", receiptId: "rcpt_b", continuityMode: "context-packet" }, { actor: SYSTEM }),
  ev(17, "attempt.settled", { attemptId: "attempt_b1", resultStatus: "failed", disposition: null, reason: { code: "SUBAGENT_INVALID_RESULT" }, subagentId: "sub_b", receiptId: "rcpt_b" }, { actor: SYSTEM }),
];
const reviseReview = (seq, actor) => ev(seq, "task.revised", { taskId: "task_review", revision: 2, ownerMemberId: "member_b", scope: "review within the result bound", acceptanceCriteria: ["review"], dependencies: ["task_collect"], expectedArtifacts: ["evidence_packet"], priority: 1 }, { actor });
const failedReviewState = reduceSwarmEvents(failedReview, RUN);
assert.equal(failedReviewState.members.member_b.status, "failed");
assert.equal(failedReviewState.tasks.task_review.status, "failed");
const readmitted = reduceSwarmEvents([...failedReview, reviseReview(18, OPERATOR)], RUN);
assert.equal(readmitted.members.member_b.status, "runnable", "an operator revision re-admits the failed owner");
assert.equal(readmitted.members.member_b.statusReason, "operator-readmitted");
assert.equal(readmitted.tasks.task_review.status, "pending");
assert.equal(readmitted.tasks.task_review.revision, 2);
assert.equal(reduceSwarmEvents([...failedReview, reviseReview(18, SYSTEM)], RUN).members.member_b.status, "failed", "a system revision never re-admits a failed member");
// A run that records a retry bound re-admits a member after a failed attempt
// and releases its task; the member fails only once the bound is exhausted.
const withRetries = (events) => events.map((event) => (event.type === "run.created" ? { ...event, payload: { ...event.payload, limits: { ...event.payload.limits, maxAttemptRetries: 1 } } } : event));
const retried = reduceSwarmEvents(withRetries(failedReview), RUN);
assert.equal(retried.members.member_b.status, "runnable", "the first failure is retried");
assert.equal(retried.members.member_b.statusReason, "retrying:SUBAGENT_INVALID_RESULT");
assert.equal(retried.tasks.task_review.status, "assigned", "the retried task is released, not failed");
const exhausted = reduceSwarmEvents(withRetries([
  ...failedReview,
  ev(18, "attempt.reserved", { attemptId: "attempt_b2", memberId: "member_b", taskId: "task_review", taskRevision: 1, leaseEpoch: 1, continuityMode: "linked-continuation", predecessorAttemptId: "attempt_b1", deliveredSeqs: [], deliveredPostIds: [], tokenSha256: "sha256:tok2" }, { actor: SYSTEM }),
  ev(19, "attempt.launched", { attemptId: "attempt_b2", subagentId: "sub_b2", receiptId: "rcpt_b2", continuityMode: "linked-continuation" }, { actor: SYSTEM }),
  ev(20, "attempt.settled", { attemptId: "attempt_b2", resultStatus: "failed", disposition: null, reason: "SUBAGENT_INVALID_RESULT", subagentId: "sub_b2", receiptId: "rcpt_b2" }, { actor: SYSTEM }),
]), RUN);
assert.equal(exhausted.members.member_b.status, "failed", "a failure past the bound fails the member");
assert.equal(exhausted.tasks.task_review.status, "failed");
assert.equal(failedReviewState.members.member_b.status, "failed", "a run journaled without the bound replays its recorded no-retry outcome");

const retiredReviewer = reduceSwarmEvents([...failedReview, ev(18, "member.retired", { memberId: "member_b", reason: "operator" }), reviseReview(19, OPERATOR)], RUN);
assert.equal(retiredReviewer.members.member_b.status, "retired", "a retired member stays retired");

// A child that ended asking for input or approval is waiting on an operator, not
// dead: the member stays non-terminal and its task stays retryable.
const waitingInput = reduceSwarmEvents([
  ...baseEvents().slice(0, 10),
  ev(11, "attempt.launched", { attemptId: "attempt_a1", subagentId: "sub_a", receiptId: "rcpt_a", continuityMode: "context-packet" }, { actor: SYSTEM }),
  ev(12, "attempt.settled", { attemptId: "attempt_a1", resultStatus: "failed", disposition: "needs_input", reason: null }, { actor: SYSTEM }),
], RUN);
assert.equal(waitingInput.members.member_a.status, "waiting");
assert.equal(waitingInput.tasks.task_collect.status, "assigned", "a waiting member keeps its task retryable");
assert.equal(waitingInput.tasks.task_review.status, "assigned");

const waitingApproval = reduceSwarmEvents([
  ...baseEvents().slice(0, 10),
  ev(11, "attempt.launched", { attemptId: "attempt_a1", subagentId: "sub_a", receiptId: "rcpt_a", continuityMode: "context-packet" }, { actor: SYSTEM }),
  ev(12, "attempt.settled", { attemptId: "attempt_a1", resultStatus: "failed", disposition: "blocked_approval", reason: null }, { actor: SYSTEM }),
], RUN);
assert.equal(waitingApproval.members.member_a.status, "blocked_approval");
assert.equal(waitingApproval.tasks.task_collect.status, "assigned");

console.log("swarm-reducer tests passed");
