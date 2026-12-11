"use strict";

/**
 * Deterministic swarm state reducer.
 *
 * `reduceSwarmEvents` is a pure fold: replaying a run's journal produces the
 * same public state, with no model calls, commands, patch application or
 * delivery. Events that violate a run invariant (stale owner epoch, unknown
 * member, terminal resurrection) are recorded as anomalies instead of being
 * applied, so a corrupted journal cannot silently resurrect a finished run.
 */

const {
  SWARM_SCHEMA_VERSION,
  TERMINAL_RUN_STATES,
  TERMINAL_MEMBER_STATES,
  TERMINAL_TASK_STATES,
  IDLE_MEMBER_STATES,
  clone,
  sha256,
} = require("./swarm-contracts");

function emptyState(runId) {
  return {
    schemaVersion: SWARM_SCHEMA_VERSION,
    runId,
    seq: 0,
    ownerEpoch: 0,
    run: {
      runId,
      state: "created",
      task: null,
      title: null,
      createdAt: null,
      startedAt: null,
      settledAt: null,
      terminalReason: null,
      unverified: [],
      planRevision: 0,
      planTitle: null,
      planMilestones: [],
      planApproved: false,
      roadmapBinding: null,
      roadmapReconciliation: null,
      limits: null,
      mutation: "read-only",
      parentSessionId: null,
      parentBranchId: null,
      corrections: {},
      applyReceipt: null,
    },
    members: {},
    handles: {},
    tasks: {},
    posts: [],
    attempts: {},
    artifacts: {},
    candidate: null,
    verifications: {},
    applications: [],
    alerts: [],
    anomalies: [],
  };
}

function anomaly(state, event, code, detail) {
  state.anomalies.push({ seq: event.seq, type: event.type, code, detail: String(detail || "") });
}

function memberOf(state, memberId) {
  return state.members[memberId] || null;
}

function taskOf(state, taskId) {
  return state.tasks[taskId] || null;
}

function isActiveAttempt(attempt) {
  return Boolean(attempt) && ["reserved", "launched"].includes(attempt.status);
}

function activeAttemptFor(state, memberId) {
  const member = memberOf(state, memberId);
  if (!member?.attemptId) return null;
  const attempt = state.attempts[member.attemptId];
  return isActiveAttempt(attempt) ? attempt : null;
}

/** Posts a member has not been delivered yet, in journal order. */
function unreadPosts(state, memberId, { sinceSeq = null } = {}) {
  const member = memberOf(state, memberId);
  if (!member) return [];
  const cursor = member.mailboxCursor || 0;
  const floor = sinceSeq == null ? cursor : Math.max(cursor, sinceSeq);
  return state.posts.filter((post) => post.seq > floor && post.recipientIds.includes(memberId));
}

function applyRunCreated(state, event) {
  const payload = event.payload;
  state.run.state = "planning";
  state.run.task = payload.task || null;
  state.run.title = payload.title || null;
  state.run.createdAt = event.recordedAt;
  state.run.limits = payload.limits || null;
  state.run.mutation = payload.mutation || "read-only";
  state.run.parentSessionId = payload.parentSessionId || null;
  state.run.parentBranchId = payload.parentBranchId || null;
  if (payload.worktree) state.run.worktree = clone(payload.worktree);
}

function applyMemberRegistered(state, event) {
  const payload = event.payload;
  if (state.members[payload.memberId]) {
    anomaly(state, event, "member-already-registered", payload.memberId);
    return;
  }
  if (state.handles[payload.handle]) {
    anomaly(state, event, "handle-already-registered", payload.handle);
    return;
  }
  state.members[payload.memberId] = {
    memberId: payload.memberId,
    handle: payload.handle,
    roleId: payload.roleId,
    roleRevision: payload.roleRevision || null,
    brief: payload.brief || "",
    groupIds: [...(payload.groupIds || [])],
    status: "registered",
    statusReason: null,
    registeredSeq: event.seq,
    attemptId: null,
    attemptCount: 0,
    mailboxCursor: 0,
    requestedModel: payload.requestedModel || null,
    requestedThinkingLevel: payload.requestedThinkingLevel || null,
    effectiveModel: payload.requestedModel || null,
    effectiveThinkingLevel: payload.requestedThinkingLevel || null,
    profileChangedAt: null,
    retiredAt: null,
    lastWakeSeq: null,
    waitingSinceSeq: event.seq,
    lastDisposition: null,
  };
  state.handles[payload.handle] = payload.memberId;
}

function applyPlanProposed(state, event) {
  const payload = event.payload;
  state.run.planRevision = Math.max(state.run.planRevision + 1, Number(payload.revision || 1));
  state.run.planTitle = payload.title || null;
  state.run.planMilestones = clone(payload.milestones || []);
  // A revised plan is parent-owned and must be approved again before any
  // further activation.
  state.run.planApproved = false;
  if (state.run.state === "running") state.run.state = "planning";
}

function applyPlanApproved(state, event) {
  const payload = event.payload;
  if (Number(payload.revision) !== state.run.planRevision) {
    anomaly(state, event, "plan-revision-mismatch", `${payload.revision} != ${state.run.planRevision}`);
    return;
  }
  state.run.planApproved = true;
  state.run.roadmapBinding = payload.roadmapBinding || null;
  if (state.run.state === "planning") state.run.state = "running";
  // A member becomes runnable once the plan is approved and it owns work.
  const owned = new Set(Object.values(state.tasks).map((task) => task.ownerMemberId));
  for (const member of Object.values(state.members)) {
    if (member.status !== "registered") continue;
    member.status = owned.has(member.memberId) ? "runnable" : "waiting";
    member.statusReason = "plan-approved";
    member.waitingSinceSeq = event.seq;
  }
  if (!state.run.startedAt) state.run.startedAt = event.recordedAt;
}

function applyTaskAssigned(state, event, { revised = false } = {}) {
  const payload = event.payload;
  const task = taskOf(state, payload.taskId);
  if (task && !revised) {
    anomaly(state, event, "task-already-assigned", payload.taskId);
    return;
  }
  state.tasks[payload.taskId] = {
    taskId: payload.taskId,
    revision: Number(payload.revision || (task ? task.revision + 1 : 1)),
    ownerMemberId: payload.ownerMemberId,
    scope: payload.scope,
    acceptanceCriteria: clone(payload.acceptanceCriteria || []),
    dependencies: clone(payload.dependencies || []),
    expectedArtifacts: clone(payload.expectedArtifacts || []),
    priority: Number(payload.priority || 0),
    status: task ? "pending" : "assigned",
    assignedSeq: task ? task.assignedSeq : event.seq,
    revisedSeq: revised ? event.seq : null,
    settledSeq: null,
    correctionOf: payload.correctionOf || null,
    artifactIds: [],
    correctionRounds: task?.correctionRounds || 0,
  };
  const owner = memberOf(state, payload.ownerMemberId);
  // An operator assigning or revising a task is the explicit retry of a member
  // whose last attempt failed; a retired member stays retired, and a system
  // revision never re-admits a failed member.
  const readmitted = owner?.status === "failed" && event.actor?.kind === "operator";
  if (owner && state.run.planApproved && (readmitted || ["registered", "waiting"].includes(owner.status))) {
    owner.status = "runnable";
    owner.statusReason = readmitted ? "operator-readmitted" : "task-assigned";
    owner.waitingSinceSeq = event.seq;
  }
  if (task) {
    if (payload.correctionOf) {
      const rounds = (state.run.corrections[payload.taskId] || 0) + 1;
      state.run.corrections[payload.taskId] = rounds;
      state.tasks[payload.taskId].correctionRounds = rounds;
    }
    // A revision supersedes the previous artifact expectations: dependent
    // verification bound to the older revision is stale from here on.
    for (const artifact of Object.values(state.artifacts)) {
      if (artifact.taskId === payload.taskId && artifact.validation !== "superseded") {
        artifact.validation = "superseded";
        artifact.supersededByTaskRevision = state.tasks[payload.taskId].revision;
      }
    }
    for (const verification of Object.values(state.verifications)) {
      if (verification.taskId === payload.taskId && !verification.invalidatedSeq) {
        verification.invalidatedSeq = event.seq;
        verification.invalidatedReason = "task-revised";
      }
    }
  }
}

function applyAttemptReserved(state, event) {
  const payload = event.payload;
  const member = memberOf(state, payload.memberId);
  if (!member) return anomaly(state, event, "attempt-member-unknown", payload.memberId);
  if (activeAttemptFor(state, payload.memberId)) return anomaly(state, event, "member-already-active", payload.memberId);
  if (state.attempts[payload.attemptId]) return anomaly(state, event, "attempt-id-reused", payload.attemptId);
  state.attempts[payload.attemptId] = {
    attemptId: payload.attemptId,
    memberId: payload.memberId,
    taskId: payload.taskId || null,
    taskRevision: payload.taskRevision || null,
    status: "reserved",
    leaseEpoch: Number(payload.leaseEpoch || event.ownerEpoch),
    reservedSeq: event.seq,
    launchedSeq: null,
    settledSeq: null,
    subagentId: null,
    receiptId: null,
    continuityMode: payload.continuityMode || null,
    predecessorAttemptId: payload.predecessorAttemptId || null,
    deliveredSeqs: clone(payload.deliveredSeqs || []),
    inputArtifactIds: clone(payload.inputArtifactIds || []),
    tokenSha256: payload.tokenSha256 || null,
    wakeReason: payload.wakeReason || null,
    resultStatus: null,
    disposition: null,
    usage: null,
    startedAt: event.recordedAt,
    settledAt: null,
    ambiguous: false,
    reconcileReason: null,
  };
  member.status = "active";
  member.statusReason = null;
  member.attemptId = payload.attemptId;
  member.attemptCount = (member.attemptCount || 0) + 1;
  member.lastWakeSeq = event.seq;
  // Delivery is acknowledged only once the child launch receipt exists, so
  // reserving an activation does not advance the mailbox cursor.
  if (payload.taskId) {
    const task = taskOf(state, payload.taskId);
    if (task) task.status = "in_progress";
  }
}

function applyAttemptLaunched(state, event) {
  const payload = event.payload;
  const attempt = state.attempts[payload.attemptId];
  if (!attempt) return anomaly(state, event, "attempt-unknown", payload.attemptId);
  if (attempt.status !== "reserved") return anomaly(state, event, "attempt-not-reserved", payload.attemptId);
  attempt.status = "launched";
  attempt.launchedSeq = event.seq;
  attempt.subagentId = payload.subagentId || null;
  attempt.receiptId = payload.receiptId || null;
  attempt.continuityMode = payload.continuityMode || attempt.continuityMode;
}

function deriveMemberStatus(state, member, attempt) {
  // A quota or approval block is an admission decision, not an execution
  // outcome: it supersedes the attempt's classification so the member stays
  // retryable once the block clears.
  if (member.status === "blocked_quota" || member.status === "blocked_approval") return member.status;
  if (attempt.resultStatus === "succeeded") {
    const disposition = attempt.disposition;
    if (disposition === "blocked_dependency") return "blocked_dependency";
    if (disposition === "blocked_approval") return "blocked_approval";
    if (disposition === "needs_input") return "waiting";
    return unreadPosts(state, member.memberId).length ? "runnable" : "waiting";
  }
  if (attempt.resultStatus === "timed_out") return "blocked_dependency";
  if (attempt.resultStatus === "cancelled") return "waiting";
  // A child that ended asking for input or approval is waiting on an operator,
  // not dead. Treating it as terminally failed would strand its task and
  // deadlock every dependent behind it.
  if (attempt.disposition === "blocked_approval") return "blocked_approval";
  if (attempt.disposition === "needs_input") return "waiting";
  // A failed attempt (an invalid submission, an empty patch, a crashed child) is
  // retried automatically up to the run's recorded bound; only then is the
  // member failed. A run journaled without the bound keeps its recorded
  // no-retry behavior on replay.
  const retries = Number(state.run.limits?.maxAttemptRetries || 0);
  return consecutiveFailures(state, member.memberId) <= retries ? "runnable" : "failed";
}

/** Settled failed attempts of one member since its last non-failed attempt. */
function consecutiveFailures(state, memberId) {
  const settled = Object.values(state.attempts)
    .filter((attempt) => attempt.memberId === memberId && attempt.status === "settled")
    .sort((left, right) => right.settledSeq - left.settledSeq);
  let count = 0;
  for (const attempt of settled) {
    // An unavailable model provider blocks the whole run instead; it says
    // nothing about the member's work, so it neither counts nor resets.
    if (attempt.providerUnavailable) continue;
    if (attempt.resultStatus !== "failed" || ["needs_input", "blocked_approval"].includes(attempt.disposition)) break;
    count += 1;
  }
  return count;
}

/**
 * A task whose owning member is terminally failed can never settle. Fail it and
 * block its dependents transitively so the run settles on a declared failure
 * instead of reporting a dependency deadlock on every pump.
 */
function failTask(state, task, event, reason) {
  if (TERMINAL_TASK_STATES.includes(task.status)) return;
  task.status = "failed";
  task.failedSeq = event.seq;
  task.failureReason = reason || "member-failed";
  const queue = [task.taskId];
  while (queue.length) {
    const failedId = queue.shift();
    for (const dependent of Object.values(state.tasks)) {
      if (!(dependent.dependencies || []).includes(failedId)) continue;
      if (dependent.status === "blocked" && dependent.blockedReason === "prerequisite-failed") continue;
      if (TERMINAL_TASK_STATES.includes(dependent.status)) continue;
      dependent.status = "blocked";
      dependent.blockedReason = "prerequisite-failed";
      dependent.blockedSeq = event.seq;
      queue.push(dependent.taskId);
    }
  }
}

function applyAttemptSettled(state, event) {
  const payload = event.payload;
  const attempt = state.attempts[payload.attemptId];
  if (!attempt) return anomaly(state, event, "attempt-unknown", payload.attemptId);
  if (!["reserved", "launched"].includes(attempt.status)) {
    anomaly(state, event, "attempt-already-settled", payload.attemptId);
    return;
  }
  attempt.status = "settled";
  attempt.settledSeq = event.seq;
  attempt.settledAt = event.recordedAt;
  attempt.resultStatus = payload.resultStatus || "failed";
  attempt.disposition = payload.disposition || null;
  attempt.usage = clone(payload.usage || null);
  attempt.subagentId = payload.subagentId || attempt.subagentId;
  attempt.receiptId = payload.receiptId || attempt.receiptId;
  if (payload.providerUnavailable) attempt.providerUnavailable = clone(payload.providerUnavailable);
  if (payload.retryAfter) attempt.retryAfter = payload.retryAfter;
  const member = memberOf(state, attempt.memberId);
  if (member && member.attemptId === attempt.attemptId) {
    member.attemptId = null;
    member.lastDisposition = attempt.disposition;
    member.status = deriveMemberStatus(state, member, attempt);
    member.statusReason = payload.reason || null;
    if (attempt.resultStatus === "failed" && member.status === "runnable") member.statusReason = `retrying:${(typeof payload.reason === "string" ? payload.reason : payload.reason?.code) || "attempt-failed"}`;
    if (IDLE_MEMBER_STATES.includes(member.status)) member.waitingSinceSeq = event.seq;
  }
  if (attempt.taskId) {
    const task = taskOf(state, attempt.taskId);
    if (task) {
      // A member that asked a question keeps its task open for the answer. One
      // woken because nobody answered settles whatever it submits next, so an
      // unanswerable question cannot loop.
      const awaitsAnswer = attempt.disposition === "needs_input" && attempt.wakeReason !== "no-reply";
      if (attempt.resultStatus === "succeeded" && !awaitsAnswer) {
        if (task.status === "in_progress") task.status = "settled";
        task.settledSeq = event.seq;
      } else if (member && TERMINAL_MEMBER_STATES.includes(member.status)) {
        failTask(state, task, event, typeof payload.reason === "string" ? payload.reason : payload.reason?.code || attempt.resultStatus);
      } else if (task.status === "in_progress") {
        // A waiting or retryable outcome releases the task for another activation.
        task.status = "assigned";
      }
    }
  }
}

function applyAttemptReconciled(state, event) {
  const payload = event.payload;
  const attempt = state.attempts[payload.attemptId];
  if (!attempt) return anomaly(state, event, "attempt-unknown", payload.attemptId);
  // Reconciliation resolves an in-flight attempt; a settled attempt keeps its
  // recorded outcome rather than being rewritten by a late receipt.
  if (!["reserved", "launched"].includes(attempt.status)) return anomaly(state, event, "attempt-not-active", payload.attemptId);
  attempt.status = "reconciled";
  attempt.ambiguous = payload.ambiguous === true;
  attempt.reconcileReason = payload.reason || null;
  const member = memberOf(state, attempt.memberId);
  if (member && member.attemptId === attempt.attemptId) {
    member.attemptId = null;
    member.status = payload.ambiguous === true ? "blocked_approval" : "waiting";
    member.statusReason = payload.reason || "reconciled";
  }
}

function applyPostAccepted(state, event) {
  const payload = event.payload;
  if (state.posts.some((post) => post.postId === payload.postId)) {
    anomaly(state, event, "post-id-reused", payload.postId);
    return;
  }
  const post = {
    postId: payload.postId,
    seq: event.seq,
    authorId: payload.authorId,
    authorKind: payload.authorKind || "member",
    recipientIds: clone(payload.recipientIds || []),
    kind: payload.kind,
    taskId: payload.taskId || null,
    taskRevision: payload.taskRevision || null,
    correlationId: payload.correlationId || null,
    causationId: payload.causationId || null,
    contentRef: payload.contentRef || null,
    contentSha256: payload.contentSha256 || null,
    bodyChars: Number(payload.bodyChars || 0),
    idempotencyKey: payload.idempotencyKey || null,
    deliveredTo: [],
  };
  state.posts.push(post);
  for (const memberId of post.recipientIds) {
    const member = memberOf(state, memberId);
    if (member && member.status === "waiting") {
      member.status = "runnable";
      member.statusReason = "post-received";
    }
  }
}

function applyPostDelivered(state, event) {
  const payload = event.payload;
  const member = memberOf(state, payload.memberId);
  if (!member) return anomaly(state, event, "delivery-member-unknown", payload.memberId);
  for (const postId of payload.postIds || []) {
    const post = state.posts.find((candidate) => candidate.postId === postId);
    if (post && !post.deliveredTo.includes(payload.memberId)) post.deliveredTo.push(payload.memberId);
  }
  member.mailboxCursor = Math.max(member.mailboxCursor || 0, Number(payload.throughSeq || 0));
}

// The settlement reports which declared artifacts were never registered or
// never verified. Keep the bounded detail so an operator sees why a run failed
// instead of only the terminal reason.
const MAX_UNVERIFIED_ROWS = 32;
function boundedUnverified(value) {
  if (!Array.isArray(value)) return [];
  return value
    .slice(0, MAX_UNVERIFIED_ROWS)
    .map((entry) => ({ taskId: String(entry?.taskId || "").slice(0, 80), reason: String(entry?.reason || "").slice(0, 80) }))
    .filter((entry) => entry.taskId || entry.reason);
}

function applyRunSettled(state, event) {
  const payload = event.payload;
  const runState = String(payload.state || "failed");
  if (!TERMINAL_RUN_STATES.includes(runState)) return anomaly(state, event, "run-state-not-terminal", runState);
  state.run.state = runState;
  state.run.settledAt = event.recordedAt;
  state.run.terminalReason = payload.reason || null;
  state.run.unverified = boundedUnverified(payload.unverified);
  const reconciliation = payload.roadmapReconciliation;
  state.run.roadmapReconciliation = reconciliation
    ? { reconciled: reconciliation.reconciled === true, outcome: reconciliation.outcome || null, error: reconciliation.error ? String(reconciliation.error).slice(0, 400) : null }
    : null;
  for (const member of Object.values(state.members)) {
    if (member.status === "active") member.status = "waiting";
    if (!["retired", "failed"].includes(member.status)) member.statusReason = `run-${runState}`;
  }
  for (const attempt of Object.values(state.attempts)) {
    if (["reserved", "launched"].includes(attempt.status)) {
      attempt.status = "abandoned";
      attempt.reconcileReason = `run-${runState}`;
    }
  }
}

function invalidateCandidate(state, event, reason) {
  if (!state.candidate || state.candidate.invalidatedSeq) return;
  state.candidate.invalidatedSeq = event.seq;
  state.candidate.invalidatedReason = reason;
  for (const verification of Object.values(state.verifications)) {
    if (verification.invalidatedSeq) continue;
    if (verification.candidateDigest !== state.candidate.digest) continue;
    verification.invalidatedSeq = event.seq;
    verification.invalidatedReason = reason;
  }
}

function applyCandidateBuilt(state, event) {
  const payload = event.payload;
  if (!payload.digest || !/^[a-f0-9]{64}$/.test(payload.digest)) return anomaly(state, event, "candidate-digest-invalid", payload.digest);
  if (state.candidate && !state.candidate.invalidatedSeq) invalidateCandidate(state, event, "candidate-superseded");
  for (const verification of Object.values(state.verifications)) {
    if (verification.invalidatedSeq) continue;
    if (verification.candidateDigest && verification.candidateDigest !== payload.digest) {
      verification.invalidatedSeq = event.seq;
      verification.invalidatedReason = "candidate-superseded";
    }
  }
  state.candidate = {
    candidateId: payload.candidateId,
    digest: payload.digest,
    patchHash: payload.patchHash,
    patchBytes: payload.patchBytes,
    patchFile: payload.patchFile,
    changedPaths: clone(payload.changedPaths || []),
    baseFingerprint: payload.baseFingerprint,
    parentRevision: payload.parentRevision,
    parentStatusFingerprint: clone(payload.parentStatusFingerprint || null),
    candidateFileHash: payload.candidateFileHash,
    workspacePath: payload.workspacePath || null,
    workspaceCwd: payload.workspaceCwd || null,
    subagentId: payload.subagentId || null,
    artifactIds: clone(payload.artifactIds || []),
    builtSeq: event.seq,
    invalidatedSeq: null,
    invalidatedReason: null,
    verifiedSeq: null,
    verifiedVerificationId: null,
    capture: clone(payload.capture || {}),
  };
}

function applyCandidateInvalidated(state, event) {
  if (!state.candidate) return anomaly(state, event, "candidate-unknown", event.payload.candidateId);
  if (state.candidate.candidateId !== event.payload.candidateId) return anomaly(state, event, "candidate-id-mismatch", event.payload.candidateId);
  invalidateCandidate(state, event, event.payload.reason || "invalidated");
}

function applyArtifactRegistered(state, event) {
  const payload = event.payload;
  if (payload.type === "proposed_patch" && state.candidate && !state.candidate.invalidatedSeq) invalidateCandidate(state, event, "artifact-registered");
  if (state.artifacts[payload.artifactId]) return anomaly(state, event, "artifact-id-reused", payload.artifactId);
  state.artifacts[payload.artifactId] = {
    artifactId: payload.artifactId,
    revision: Number(payload.revision || 1),
    taskId: payload.taskId || null,
    producerAttemptId: payload.producerAttemptId || null,
    type: payload.type,
    digest: payload.digest,
    baseFingerprint: payload.baseFingerprint || null,
    changedPaths: clone(payload.changedPaths || []),
    validation: "unverified",
    supersedes: payload.supersedes || null,
    registeredSeq: event.seq,
    payload: clone(payload.artifact || {}),
  };
  const task = payload.taskId ? taskOf(state, payload.taskId) : null;
  if (task) task.artifactIds.push(payload.artifactId);
  if (payload.supersedes && state.artifacts[payload.supersedes]) {
    state.artifacts[payload.supersedes].validation = "superseded";
  }
}

function applyVerificationRecorded(state, event) {
  const payload = event.payload;
  if (state.candidate && payload.candidateDigest === state.candidate.digest && !state.candidate.invalidatedSeq) {
    state.candidate.verifiedSeq = event.seq;
    state.candidate.verifiedVerificationId = payload.verificationId;
  }
  state.verifications[payload.verificationId] = {
    verificationId: payload.verificationId,
    candidateDigest: payload.candidateDigest || null,
    policyRevision: payload.policyRevision || null,
    verifierAttemptId: payload.verifierAttemptId || null,
    taskId: payload.taskId || null,
    artifactId: payload.artifactId || null,
    checks: clone(payload.checks || []),
    testCommands: clone(payload.testCommands || []),
    outcome: payload.outcome,
    recordedSeq: event.seq,
    invalidatedSeq: null,
    invalidatedReason: null,
  };
  // Only a verdict changes validation: a check that never ran (a read-only
  // evidence packet has no verifier) leaves the artifact unverified, not rejected.
  if (payload.artifactId && state.artifacts[payload.artifactId]) {
    const artifact = state.artifacts[payload.artifactId];
    if (payload.outcome === "passed") artifact.validation = "verified";
    else if (payload.outcome === "failed") artifact.validation = "rejected";
  }
}

function applyVerificationInvalidated(state, event) {
  const payload = event.payload;
  const verification = state.verifications[payload.verificationId];
  if (!verification) return anomaly(state, event, "verification-unknown", payload.verificationId);
  if (verification.invalidatedSeq) return anomaly(state, event, "verification-already-invalidated", payload.verificationId);
  verification.invalidatedSeq = event.seq;
  verification.invalidatedReason = payload.reason || "invalidated";
  if (state.candidate?.verifiedVerificationId === payload.verificationId) {
    state.candidate.verifiedSeq = null;
    state.candidate.verifiedVerificationId = null;
  }
}

function applyEvent(state, event) {
  const runState = state.run.state;
  // A gap means an event was lost or reordered. Applying it would let a
  // tampered journal mutate state out of order, so the fold stops at the last
  // contiguous sequence and records the anomaly instead.
  if (event.seq !== state.seq + 1) {
    anomaly(state, event, "sequence-gap", `${event.seq} != ${state.seq + 1}`);
    return;
  }
  if (event.ownerEpoch < state.ownerEpoch) return anomaly(state, event, "stale-owner-epoch", `${event.ownerEpoch} < ${state.ownerEpoch}`);
  state.ownerEpoch = Math.max(state.ownerEpoch, event.ownerEpoch);
  state.seq = Math.max(state.seq, event.seq);
  if (TERMINAL_RUN_STATES.includes(runState) && !["owner.acquired", "owner.released", "run.recovered", "run.reopened", "application.recorded"].includes(event.type)) {
    return anomaly(state, event, "terminal-run-immutable", runState);
  }
  switch (event.type) {
    case "owner.acquired":
      state.ownerEpoch = Math.max(state.ownerEpoch, Number(event.payload.epoch || event.ownerEpoch));
      return;
    case "owner.released":
      return;
    case "run.created":
      return applyRunCreated(state, event);
    case "run.plan_proposed":
      return applyPlanProposed(state, event);
    case "run.plan_approved":
      return applyPlanApproved(state, event);
    case "run.paused":
      if (runState !== "running" && runState !== "planning") return anomaly(state, event, "pause-not-applicable", runState);
      state.run.state = "paused";
      for (const member of Object.values(state.members)) if (member.status === "runnable") member.status = "paused";
      return;
    case "run.resumed":
      if (runState !== "paused" && runState !== "blocked") return anomaly(state, event, "resume-not-applicable", runState);
      state.run.state = state.run.planApproved ? "running" : "planning";
      delete state.run.blockedReason;
      delete state.run.blockedDetail;
      delete state.run.blockedProvider;
      for (const member of Object.values(state.members)) {
        if (member.status === "paused") member.status = state.run.planApproved ? "runnable" : "registered";
        // An explicit resume clears a recovery ambiguity block, but a real
        // approval block (e.g. a correction cap) stays until it is resolved.
        const recoveryBlock = member.status === "blocked_approval" && (String(member.statusReason || "").startsWith("recovery") || member.statusReason === "unknown-execution-outcome");
        if (recoveryBlock && state.run.planApproved) {
          member.status = "runnable";
          member.statusReason = "recovery-resume";
        }
      }
      return;
    case "run.blocked":
      if (TERMINAL_RUN_STATES.includes(runState)) return anomaly(state, event, "block-not-applicable", runState);
      state.run.state = "blocked";
      state.run.blockedReason = event.payload.reason || "blocked";
      state.run.blockedDetail = event.payload.detail || null;
      if (event.payload.provider) state.run.blockedProvider = { ...clone(event.payload.provider), blockedSeq: event.seq };
      else delete state.run.blockedProvider;
      for (const member of Object.values(state.members)) {
        if (member.status === "runnable") {
          member.status = "blocked_approval";
          member.statusReason = event.payload.reason || "run-blocked";
        }
      }
      return;
    case "run.cancel_requested":
      if (TERMINAL_RUN_STATES.includes(runState)) return anomaly(state, event, "cancel-not-applicable", runState);
      state.run.state = "cancelling";
      return;
    case "run.settled":
      return applyRunSettled(state, event);
    case "run.reopened": {
      // Only journals from before editing runs applied their own candidates
      // reopen a verified, unapplied run; replay still folds them.
      if (!TERMINAL_RUN_STATES.includes(runState) || runState !== "succeeded" || state.run.mutation !== "isolated" || state.run.applyReceipt?.applied === true) return anomaly(state, event, "reopen-not-applicable", runState);
      state.run.state = "running";
      state.run.settledAt = null;
      state.run.terminalReason = null;
      for (const member of Object.values(state.members)) {
        if (member.status === "waiting" && !member.attemptId) member.status = "runnable";
        if (String(member.statusReason || "").startsWith("run-")) member.statusReason = "run-reopened";
      }
      return;
    }
    case "run.recovered":
      state.run.recovery = {
        seq: event.seq,
        at: event.recordedAt,
        ambiguousAttemptIds: clone(event.payload.ambiguousAttemptIds || []),
        outcome: event.payload.outcome || "read-only",
      };
      return;
    case "member.registered":
      return applyMemberRegistered(state, event);
    case "member.retired": {
      const member = memberOf(state, event.payload.memberId);
      if (!member) return anomaly(state, event, "member-unknown", event.payload.memberId);
      member.status = "retired";
      member.retiredAt = event.recordedAt;
      member.statusReason = event.payload.reason || "retired";
      member.attemptId = null;
      for (const task of Object.values(state.tasks)) {
        if (task.ownerMemberId === member.memberId && ["pending", "assigned", "in_progress"].includes(task.status)) failTask(state, task, event, "member-retired");
      }
      return;
    }
    case "member.profile_changed": {
      const member = memberOf(state, event.payload.memberId);
      if (!member) return anomaly(state, event, "member-unknown", event.payload.memberId);
      if (member.status === "active") return anomaly(state, event, "profile-change-while-active", member.memberId);
      member.requestedModel = event.payload.requestedModel ?? member.requestedModel;
      member.requestedThinkingLevel = event.payload.requestedThinkingLevel ?? member.requestedThinkingLevel;
      member.effectiveModel = event.payload.effectiveModel ?? member.effectiveModel;
      member.effectiveThinkingLevel = event.payload.effectiveThinkingLevel ?? member.effectiveThinkingLevel;
      member.profileChangedAt = event.recordedAt;
      member.profileChangeReason = event.payload.reason || null;
      return;
    }
    case "task.assigned":
      return applyTaskAssigned(state, event);
    case "task.revised":
      return applyTaskAssigned(state, event, { revised: true });
    case "task.blocked": {
      const task = taskOf(state, event.payload.taskId);
      if (!task) return anomaly(state, event, "task-unknown", event.payload.taskId);
      task.status = "blocked";
      task.blockedReason = event.payload.reason || null;
      return;
    }
    case "task.settled": {
      const task = taskOf(state, event.payload.taskId);
      if (!task) return anomaly(state, event, "task-unknown", event.payload.taskId);
      task.status = "settled";
      task.settledSeq = event.seq;
      return;
    }
    case "post.accepted":
      return applyPostAccepted(state, event);
    case "post.delivered":
      return applyPostDelivered(state, event);
    case "attempt.reserved":
      return applyAttemptReserved(state, event);
    case "attempt.launched":
      return applyAttemptLaunched(state, event);
    case "attempt.settled":
      return applyAttemptSettled(state, event);
    case "attempt.reconciled":
      return applyAttemptReconciled(state, event);
    case "artifact.registered":
      return applyArtifactRegistered(state, event);
    case "candidate.built":
      return applyCandidateBuilt(state, event);
    case "candidate.invalidated":
      return applyCandidateInvalidated(state, event);
    case "artifact.superseded": {
      const artifact = state.artifacts[event.payload.artifactId];
      if (!artifact) return anomaly(state, event, "artifact-unknown", event.payload.artifactId);
      artifact.validation = "superseded";
      return;
    }
    case "verification.recorded":
      return applyVerificationRecorded(state, event);
    case "verification.invalidated":
      return applyVerificationInvalidated(state, event);
    case "budget.blocked": {
      const member = memberOf(state, event.payload.memberId);
      // A quota or approval block is an admission decision, not a role failure:
      // it supersedes a failed classification so the member can be retried once
      // the block clears, while a retired member stays retired.
      if (member && member.status !== "retired") {
        member.status = event.payload.kind === "approval" ? "blocked_approval" : "blocked_quota";
        member.statusReason = event.payload.reason || "budget-blocked";
        member.attemptId = null;
      }
      state.alerts.push({ seq: event.seq, kind: "budget", code: event.payload.kind === "approval" ? "approval" : "quota", reason: event.payload.reason || "budget-blocked", memberId: event.payload.memberId || null, dedupeKey: event.payload.dedupeKey || null });
      return;
    }
    case "watchdog.finding":
      state.alerts.push({ seq: event.seq, kind: "watchdog", code: event.payload.code, detail: event.payload.detail || null, dedupeKey: event.payload.dedupeKey || null });
      return;
    case "application.recorded":
      state.run.applyReceipt = clone(event.payload);
      state.applications.push(clone(event.payload));
      return;
    default:
      return anomaly(state, event, "unhandled-event-type", event.type);
  }
}

function reduceSwarmEvents(events = [], runId) {
  const state = emptyState(runId || events[0]?.runId || null);
  for (const event of events) applyEvent(state, event);
  return state;
}

/** Stable digest of the reducer's public state, used to compare replays and exports. */
function stateDigest(state) {
  return sha256({
    run: state.run,
    members: state.members,
    handles: state.handles,
    tasks: state.tasks,
    posts: state.posts,
    attempts: state.attempts,
    artifacts: state.artifacts,
    candidate: state.candidate,
    verifications: state.verifications,
    applications: state.applications,
    alerts: state.alerts,
    anomalies: state.anomalies,
    ownerEpoch: state.ownerEpoch,
    seq: state.seq,
  });
}

module.exports = {
  emptyState,
  applyEvent,
  reduceSwarmEvents,
  stateDigest,
  unreadPosts,
  activeAttemptFor,
  memberOf,
  taskOf,
  deriveMemberStatus,
  consecutiveFailures,
};
