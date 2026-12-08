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
 * prerequisite member choosing to post before its budget closes.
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

function runDeadlineExceeded(state, now) {
  const deadline = state.run.deadlineAt ? Date.parse(state.run.deadlineAt) : null;
  return Number.isFinite(deadline) && now >= deadline;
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
  if (runDeadlineExceeded(state, now)) {
    result.quiescent = true;
    result.reason = "run-deadline-exceeded";
    return result;
  }
  const active = activeAttempts(state);
  const capacity = Math.max(0, limits.maxConcurrentAttempts - active.length);
  const candidates = [];
  for (const member of Object.values(state.members)) {
    if (TERMINAL_MEMBER_STATES.includes(member.status)) continue;
    if (!ELIGIBLE_MEMBER_STATES.includes(member.status)) {
      result.deferred.push({ memberId: member.memberId, reason: `member-${member.status}` });
      continue;
    }
    if (activeAttemptFor(state, member.memberId)) {
      result.deferred.push({ memberId: member.memberId, reason: "member-active" });
      continue;
    }
    if (Number(member.attemptCount || 0) >= limits.maxAttemptsPerMember) {
      result.deferred.push({ memberId: member.memberId, reason: "member-attempt-budget-exhausted" });
      continue;
    }
    const task = readyTaskFor(state, member.memberId);
    const packet = deliveryPacket(state, member.memberId, limits);
    if (!task && !packet.posts.length) {
      result.deferred.push({ memberId: member.memberId, reason: task ? "no-unread-posts" : "task-not-ready" });
      continue;
    }
    candidates.push({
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
    });
  }
  candidates.sort((left, right) => (right.priority - left.priority) || (left.readySeq - right.readySeq) || left.memberId.localeCompare(right.memberId));
  const activations = candidates.slice(0, capacity);
  for (const candidate of candidates.slice(capacity)) result.deferred.push({ memberId: candidate.memberId, reason: "concurrency-limit" });
  const activationsUsed = Number(state.run.activationsUsed || 0);
  const budgetRoom = Math.max(0, limits.maxActivations - activationsUsed);
  result.activations = activations.slice(0, budgetRoom).map(clone);
  if (activations.length > result.activations.length) {
    result.reason = "activation-budget-exhausted";
  }
  if (!result.activations.length && !active.length) {
    const blockers = dependencyBlockers(state);
    result.quiescent = true;
    if (blockers.length) {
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
 * A failed task, and a task blocked because a prerequisite failed, can never
 * settle. Treating them as unfinished would report a dependency deadlock on
 * every pump until the run deadline instead of settling the run.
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

/**
 * Whether the run can settle now. Proposal workflows settle as `succeeded` only
 * when every declared task is settled and every expected artifact has a current
 * verification; a run whose declared scope was verified but not applied stays
 * `succeeded` with `applied: false`, and the projection says so.
 */
function candidateVerification(state) {
  if (!state.candidate || state.candidate.invalidatedSeq) return null;
  return Object.values(state.verifications)
    .filter((verification) => verification.candidateDigest === state.candidate.digest && !verification.invalidatedSeq && verification.outcome === "passed")
    .sort((left, right) => right.recordedSeq - left.recordedSeq)[0] || null;
}

function runOutcomeCandidate(state) {
  if (activeAttempts(state).length) return null;
  const unfinished = unfinishedTasks(state);
  if (unfinished.length) return null;
  const tasks = Object.values(state.tasks);
  if (!tasks.length) return { state: "failed", reason: "no-tasks-assigned" };
  const failedMembers = Object.values(state.members).filter((member) => member.status === "failed");
  const applied = Boolean(state.run.applyReceipt?.applied);
  // A failed prerequisite blocks every dependent, so the run cannot make
  // progress: settle it failed instead of reporting a deadlock until the
  // deadline. A failed task with no dependents blocks nothing and stays open
  // for operator correction; the watchdog reports it as task-failed.
  const failedTasks = tasks.filter((task) => task.status === "failed");
  const blockedByFailure = tasks.filter((task) => task.status === "blocked" && task.blockedReason === "prerequisite-failed");
  if (blockedByFailure.length) return { state: "failed", reason: "task-failed", applied, tasks: failedTasks.map((task) => ({ taskId: task.taskId, ownerHandle: task.ownerHandle, failureReason: task.failureReason || null })), blocked: blockedByFailure.map((task) => task.taskId) };
  if (failedTasks.length) return null;
  if (state.run.mutation === "isolated") {
    if (!state.candidate) return { state: "failed", reason: "candidate-missing", applied };
    if (state.candidate.invalidatedSeq) return { state: "failed", reason: "candidate-invalidated", applied };
    if (!candidateVerification(state)) return { state: "failed", reason: "candidate-unverified", applied };
    if (failedMembers.length) return { state: "partial", reason: "member-failed", members: failedMembers.map((member) => member.memberId), applied };
    return { state: "succeeded", reason: "verified-proposal-not-applied", candidateDigest: state.candidate.digest, applied };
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
 * spawn workers, raise budgets, apply patches or resume a run by itself.
 */
function watchdogFindings(state, { now = Date.now(), limits = DEFAULT_SWARM_LIMITS } = {}) {
  const findings = [];
  if (state.run.state !== "running" && state.run.state !== "blocked") return findings;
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
  if (runDeadlineExceeded(state, now)) {
    findings.push({ code: "deadline-exceeded", dedupeKey: `deadline:${state.run.deadlineAt}`, detail: { deadlineAt: state.run.deadlineAt } });
  }
  const quotaBlocked = Object.values(state.members).filter((member) => member.status === "blocked_quota");
  if (quotaBlocked.length) {
    findings.push({ code: "quota-blocked", dedupeKey: `quota:${quotaBlocked.map((member) => member.memberId).sort().join(",")}`, detail: quotaBlocked.map((member) => ({ memberId: member.memberId, reason: member.statusReason })) });
  }
  const staleLeases = active.filter((attempt) => {
    const started = Date.parse(attempt.startedAt || 0);
    return Number.isFinite(started) && now - started > Math.max(limits.wallClockMs, 5 * 60_000);
  });
  if (staleLeases.length) {
    findings.push({ code: "stale-lease", dedupeKey: `stale:${staleLeases.map((attempt) => attempt.attemptId).sort().join(",")}`, detail: staleLeases.map((attempt) => ({ attemptId: attempt.attemptId, memberId: attempt.memberId, startedAt: attempt.startedAt })) });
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
  runOutcomeCandidate,
  waitingMembers,
  watchdogFindings,
  projectedMemberStatus,
  runDeadlineExceeded,
};
