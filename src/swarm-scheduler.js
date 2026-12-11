"use strict";

/**
 * Deterministic swarm scheduler.
 *
 * Pure functions over reduced state: no clock, provider or filesystem access
 * beyond the injected `now`. Selection is dependency readiness, then resource
 * admission, then execution. Ordering is stable (priority, then the sequence at
 * which the member became ready, then member id), so replaying the same journal
 * with the same limits produces the same activation order and no member starves
 * behind a broadcast storm.
 */

const {
  IDLE_MEMBER_STATES,
  TERMINAL_MEMBER_STATES,
  TERMINAL_TASK_STATES,
  DEFAULT_SWARM_LIMITS,
  clone,
} = require("./swarm-contracts");
const { activeAttemptFor, unreadPosts, deriveMemberStatus } = require("./swarm-reducer");

const ELIGIBLE_MEMBER_STATES = Object.freeze(["registered", "runnable", "waiting"]);

function activeAttempts(state) {
  return Object.values(state.attempts).filter((attempt) => ["reserved", "launched"].includes(attempt.status));
}

function taskReadiness(state, task) {
  const missing = [];
  for (const dependency of task.dependencies || []) {
    const predecessor = state.tasks[dependency];
    if (!predecessor || predecessor.status !== "settled") missing.push(dependency);
  }
  return { ready: missing.length === 0, missing };
}

/** The open task a member should work on next: assigned, unsettled, ready. */
function readyTaskFor(state, memberId) {
  const tasks = Object.values(state.tasks)
    .filter((task) => task.ownerMemberId === memberId && ["assigned", "pending", "in_progress"].includes(task.status))
    .map((task) => ({ task, readiness: taskReadiness(state, task) }))
    .filter((entry) => entry.readiness.ready);
  tasks.sort((left, right) => (right.task.priority - left.task.priority) || (left.task.assignedSeq - right.task.assignedSeq) || left.task.taskId.localeCompare(right.task.taskId));
  return tasks[0] || null;
}

/**
 * The newest current evidence packet of each prerequisite, in dependency order.
 * A dependent receives its prerequisites' registered evidence (including a
 * submitted plan) as activation input, so the handoff never depends on a
 * prerequisite member choosing to post.
 */
function dependencyInputIds(state, task) {
  const inputs = [];
  for (const dependency of task.dependencies || []) {
    const newest = (state.tasks[dependency]?.artifactIds || [])
      .map((artifactId) => state.artifacts[artifactId])
      .filter((artifact) => artifact && artifact.type === "evidence_packet" && artifact.validation !== "superseded")
      .sort((left, right) => right.registeredSeq - left.registeredSeq)[0];
    if (newest) inputs.push(newest.artifactId);
  }
  return inputs;
}

/** Unread posts bounded by count and projected bytes, oldest first. */
function deliveryPacket(state, memberId, limits) {
  const unread = unreadPosts(state, memberId);
  const packet = [];
  let bytes = 0;
  for (const post of unread) {
    if (packet.length >= limits.maxDeliveryPosts) break;
    const size = Number(post.bodyChars || 0) + 256;
    if (packet.length && bytes + size > limits.maxDeliveryBytes) break;
    packet.push(post);
    bytes += size;
  }
  return { posts: packet, seqs: packet.map((post) => post.seq), bytes, truncated: packet.length < unread.length };
}

/**
 * Compute the next batch of activations. The runtime reserves leases for each
 * entry, writes the delivery packet and launches exactly one attempt per member.
 */
function nextActivations(state, { now = Date.now(), limits = DEFAULT_SWARM_LIMITS } = {}) {
  const result = {
    schemaVersion: 1,
    now,
    runId: state.runId,
    runState: state.run.state,
    activations: [],
    deferred: [],
    activeAttemptCount: activeAttempts(state).length,
    quiescent: false,
    terminalCandidate: null,
    reason: null,
  };
  if (state.run.state !== "running") {
    result.reason = `run-${state.run.state}`;
    return result;
  }
  if (!state.run.planApproved) {
    result.reason = "plan-not-approved";
    return result;
  }
  const active = activeAttempts(state);
  const capacity = Math.max(0, limits.maxConcurrentAttempts - active.length);
  const candidates = [];
  const awaitingReply = [];
  for (const member of Object.values(state.members)) {
    if (TERMINAL_MEMBER_STATES.includes(member.status)) continue;
    // A member that yielded on an unsettled dependency (for example, one woken
    // by a post before its task was ready) resumes once its task is ready.
    const dependencyResolved = member.status === "blocked_dependency" && Boolean(readyTaskFor(state, member.memberId));
    if (!ELIGIBLE_MEMBER_STATES.includes(member.status) && !dependencyResolved) {
      result.deferred.push({ memberId: member.memberId, reason: `member-${member.status}` });
      continue;
    }
    if (activeAttemptFor(state, member.memberId)) {
      result.deferred.push({ memberId: member.memberId, reason: "member-active" });
      continue;
    }
    const retryAt = retryBackoffUntil(state, member.memberId);
    if (retryAt !== null && retryAt > now) {
      result.deferred.push({ memberId: member.memberId, reason: "retry-backoff" });
      result.wakeAt = Math.min(result.wakeAt ?? Infinity, retryAt);
      continue;
    }
    const task = readyTaskFor(state, member.memberId);
    const packet = deliveryPacket(state, member.memberId, limits);
    if (!task && !packet.posts.length) {
      result.deferred.push({ memberId: member.memberId, reason: task ? "no-unread-posts" : "task-not-ready" });
      continue;
    }
    const candidate = {
      memberId: member.memberId,
      handle: member.handle,
      taskId: task?.task.taskId || null,
      taskRevision: task?.task.revision || null,
      deliveredPostIds: packet.posts.map((post) => post.postId),
      deliveredSeqs: packet.seqs,
      inputArtifactIds: task ? dependencyInputIds(state, task.task) : [],
      deliveryBytes: packet.bytes,
      deliveryTruncated: packet.truncated,
      priority: task?.task.priority ?? 0,
      readySeq: member.waitingSinceSeq || member.registeredSeq || 0,
      wakeReason: task ? (packet.posts.length ? "task-and-posts" : "task") : "posts",
    };
    // A member that asked a question waits for a reply before resuming its task.
    if (member.lastDisposition === "needs_input" && !packet.posts.length) {
      awaitingReply.push({ ...candidate, wakeReason: "no-reply" });
      result.deferred.push({ memberId: member.memberId, reason: "awaiting-reply" });
      continue;
    }
    candidates.push(candidate);
  }
  // A question nobody can answer must not stall the run: once nothing else can
  // run, the asking members resume and proceed on their own judgment.
  if (!candidates.length && !active.length && awaitingReply.length) {
    result.deferred = result.deferred.filter((entry) => entry.reason !== "awaiting-reply");
    candidates.push(...awaitingReply);
  }
  candidates.sort((left, right) => (right.priority - left.priority) || (left.readySeq - right.readySeq) || left.memberId.localeCompare(right.memberId));
  result.activations = candidates.slice(0, capacity).map(clone);
  for (const candidate of candidates.slice(capacity)) result.deferred.push({ memberId: candidate.memberId, reason: "concurrency-limit" });
  if (!result.activations.length && !active.length) {
    const blockers = dependencyBlockers(state);
    result.quiescent = true;
    if (result.wakeAt) {
      result.reason = "retry-backoff";
    } else if (blockers.length) {
      result.blockedTasks = blockers;
      result.reason = "dependency-deadlock";
    } else if (Object.values(state.tasks).some((task) => task.status === "failed")) {
      result.reason = "task-failed";
    } else if (unfinishedTasks(state).length) {
      result.reason = "no-eligible-activation";
    } else {
      result.reason = "all-tasks-settled";
    }
  }
  return result;
}

/**
 * When a member whose last attempt failed may be retried, in epoch ms, or null
 * when it may run now. Only a failed model request carries a retry time.
 */
function retryBackoffUntil(state, memberId) {
  let latest = null;
  for (const attempt of Object.values(state.attempts)) {
    if (attempt.memberId !== memberId || attempt.status !== "settled") continue;
    if (!latest || attempt.settledSeq > latest.settledSeq) latest = attempt;
  }
  if (!latest?.retryAfter || latest.resultStatus !== "failed") return null;
  const at = Date.parse(latest.retryAfter);
  return Number.isFinite(at) ? at : null;
}

/**
 * A failed task, and a task blocked because a prerequisite failed, can never
 * settle. Treating them as unfinished would report a dependency deadlock on
 * every pump instead of settling the run.
 */
function isTerminalTask(task) {
  return TERMINAL_TASK_STATES.includes(task.status) || (task.status === "blocked" && task.blockedReason === "prerequisite-failed");
}

function unfinishedTasks(state) {
  return Object.values(state.tasks).filter((task) => !isTerminalTask(task));
}

/** Tasks that cannot progress because their prerequisites are not settled. */
function dependencyBlockers(state) {
  return unfinishedTasks(state)
    .map((task) => ({ taskId: task.taskId, revision: task.revision, missing: taskReadiness(state, task).missing }))
    .filter((entry) => entry.missing.length > 0);
}

/** The newest current passing verification of the current candidate, or null. */
function candidateVerification(state) {
  if (!state.candidate || state.candidate.invalidatedSeq) return null;
  return Object.values(state.verifications)
    .filter((verification) => verification.candidateDigest === state.candidate.digest && !verification.invalidatedSeq && verification.outcome === "passed")
    .sort((left, right) => right.recordedSeq - left.recordedSeq)[0] || null;
}

/** The newest current verdict on the current candidate, or null when none was recorded. */
function latestCandidateVerdict(state) {
  if (!state.candidate || state.candidate.invalidatedSeq) return null;
  const latest = Object.values(state.verifications)
    .filter((verification) => verification.candidateDigest === state.candidate.digest && !verification.invalidatedSeq)
    .sort((left, right) => right.recordedSeq - left.recordedSeq)[0];
  return latest?.outcome || null;
}

/**
 * The run's application receipt for the current passing verification, or null.
 * Tests stopped by a cancel or a closing session say nothing about the
 * candidate, so an interrupted application is retried.
 */
function currentApplication(state, verification) {
  const receipt = state.run.applyReceipt;
  return receipt && verification && receipt.verificationId === verification.verificationId && receipt.outcome !== "interrupted" ? receipt : null;
}

/**
 * Whether an editing run must now apply its verified candidate to the parent
 * tree and test it there: every task settled, nothing failed, the current
 * candidate passed independent verification and that verification has not been
 * applied yet. Each passing verification is applied at most once.
 */
function applicationDue(state) {
  if (state.run.mutation !== "isolated" || state.run.state !== "running") return false;
  if (activeAttempts(state).length || unfinishedTasks(state).length) return false;
  if (Object.values(state.tasks).some((task) => task.status === "failed")) return false;
  if (Object.values(state.members).some((member) => member.status === "failed")) return false;
  const verification = candidateVerification(state);
  return Boolean(verification) && !currentApplication(state, verification);
}

/**
 * Whether the run can settle now. An editing run settles once its verified
 * candidate was applied to the run worktree and tested there (`succeeded`), or
 * once that application failed; a read-only run settles `succeeded` only when
 * every declared task is settled and every expected artifact is registered.
 */
function runOutcomeCandidate(state) {
  if (activeAttempts(state).length) return null;
  const unfinished = unfinishedTasks(state);
  if (unfinished.length) return null;
  const tasks = Object.values(state.tasks);
  if (!tasks.length) return { state: "failed", reason: "no-tasks-assigned" };
  const failedMembers = Object.values(state.members).filter((member) => member.status === "failed");
  const applied = Boolean(state.run.applyReceipt?.applied);
  // A task fails only after its owner exhausted the automatic retries, so once
  // nothing else can progress the run settles failed and names the task,
  // instead of idling as `running` with nothing left to drive it.
  const failedTasks = tasks.filter((task) => task.status === "failed");
  const blockedByFailure = tasks.filter((task) => task.status === "blocked" && task.blockedReason === "prerequisite-failed");
  if (failedTasks.length) return { state: "failed", reason: "task-failed", applied, tasks: failedTasks.map((task) => ({ taskId: task.taskId, ownerHandle: state.members[task.ownerMemberId]?.handle || null, failureReason: task.failureReason || null })), blocked: blockedByFailure.map((task) => task.taskId) };
  if (state.run.mutation === "isolated") {
    if (!state.candidate) return { state: "failed", reason: "candidate-missing", applied };
    if (state.candidate.invalidatedSeq) return { state: "failed", reason: "candidate-invalidated", applied };
    const verification = candidateVerification(state);
    if (!verification) return { state: "failed", reason: latestCandidateVerdict(state) === "failed" ? "verification-failed" : "candidate-unverified", applied };
    if (failedMembers.length) return { state: "partial", reason: "member-failed", members: failedMembers.map((member) => member.memberId), applied };
    // The runtime applies and tests the verified candidate before the run settles.
    const application = currentApplication(state, verification);
    if (!application) return null;
    if (application.applied === true) return { state: "succeeded", reason: "applied-and-tested", candidateDigest: state.candidate.digest, applied: true };
    return { state: "failed", reason: application.outcome === "tests-failed" ? "post-apply-tests-failed" : "apply-failed", candidateDigest: state.candidate.digest, applied: false };
  }
  const tasksWithArtifacts = tasks.filter((task) => (task.expectedArtifacts || []).length);
  const unverified = [];
  for (const task of tasksWithArtifacts) {
    const current = (task.artifactIds || [])
      .map((artifactId) => state.artifacts[artifactId])
      .filter((artifact) => artifact && artifact.validation !== "superseded");
    // An evidence packet is the evidence itself and a read-only run has no
    // independent verifier for it, so registration satisfies the declaration.
    // Patches and verification receipts still require a verified receipt, which
    // is why a run cannot claim success from a settled task alone.
    if (!current.length) unverified.push({ taskId: task.taskId, reason: "missing-artifact" });
    else if (!current.some((artifact) => artifact.validation === "verified" || artifact.type === "evidence_packet")) unverified.push({ taskId: task.taskId, reason: "artifact-unverified" });
  }
  if (unverified.length) return { state: "failed", reason: "declared-artifacts-unverified", unverified, applied };
  if (failedMembers.length) return { state: "partial", reason: "member-failed", members: failedMembers.map((member) => member.memberId), applied };
  return { state: "succeeded", reason: "declared-scope-settled", applied };
}

/** Members that are waiting with nothing to wake them; used for actionable alerts. */
function waitingMembers(state) {
  return Object.values(state.members)
    .filter((member) => IDLE_MEMBER_STATES.includes(member.status) && member.status !== "registered")
    .map((member) => ({ memberId: member.memberId, handle: member.handle, status: member.status, statusReason: member.statusReason || null, unread: unreadPosts(state, member.memberId).length, task: readyTaskFor(state, member.memberId)?.task.taskId || null }));
}

/**
 * Deterministic watchdog findings. Findings are advisory: the monitor cannot
 * spawn workers, apply patches or resume a run by itself.
 */
function watchdogFindings(state) {
  const findings = [];
  if (state.run.state !== "running" && state.run.state !== "blocked") return findings;
  // While the provider is unavailable, idle members and unsettled dependencies
  // are its consequence, not a deadlock.
  if (state.run.state === "blocked" && state.run.blockedProvider) {
    const provider = state.run.blockedProvider;
    return [{ code: "provider-unavailable", dedupeKey: `provider:${provider.blockedSeq}`, detail: { failureClass: provider.failureClass, model: provider.model, message: state.run.blockedDetail || null } }];
  }
  const active = activeAttempts(state);
  const waiting = waitingMembers(state);
  const blockers = dependencyBlockers(state);
  if (!active.length && waiting.length && blockers.length) {
    findings.push({ code: "dependency-deadlock", dedupeKey: `deadlock:${blockers.map((entry) => entry.taskId).sort().join(",")}`, detail: blockers });
  }
  if (!active.length && !blockers.length && waiting.length && !unfinishedTasks(state).length) {
    findings.push({ code: "settlement-pending", dedupeKey: `settlement:${state.seq}`, detail: { waiting: waiting.length } });
  }
  const failedTasks = Object.values(state.tasks).filter((task) => task.status === "failed");
  if (failedTasks.length) {
    findings.push({ code: "task-failed", dedupeKey: `failed:${failedTasks.map((task) => task.taskId).sort().join(",")}`, detail: failedTasks.map((task) => ({ taskId: task.taskId, ownerHandle: task.ownerHandle, failureReason: task.failureReason || null })) });
  }
  const quotaBlocked = Object.values(state.members).filter((member) => member.status === "blocked_quota");
  if (quotaBlocked.length) {
    findings.push({ code: "quota-blocked", dedupeKey: `quota:${quotaBlocked.map((member) => member.memberId).sort().join(",")}`, detail: quotaBlocked.map((member) => ({ memberId: member.memberId, reason: member.statusReason })) });
  }
  return findings;
}

/** Derive a member's logical status without mutating state; used by projections. */
function projectedMemberStatus(state, member) {
  const attempt = state.attempts[member.attemptId];
  if (attempt && ["reserved", "launched"].includes(attempt.status)) return "active";
  if (TERMINAL_MEMBER_STATES.includes(member.status)) return member.status;
  const derived = deriveMemberStatus(state, member, attempt || { resultStatus: "succeeded", disposition: member.lastDisposition });
  // A member with an unread post or a ready task has work to do even though the
  // reducer records it as waiting between activations.
  if (derived === "waiting" && readyTaskFor(state, member.memberId)) return "runnable";
  return derived;
}

module.exports = {
  ELIGIBLE_MEMBER_STATES,
  activeAttempts,
  taskReadiness,
  readyTaskFor,
  deliveryPacket,
  nextActivations,
  unfinishedTasks,
  dependencyBlockers,
  candidateVerification,
  applicationDue,
  runOutcomeCandidate,
  waitingMembers,
  watchdogFindings,
  projectedMemberStatus,
};
