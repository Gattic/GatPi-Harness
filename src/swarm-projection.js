"use strict";

/**
 * Read-only swarm projections.
 *
 * Everything here is derived from reducer state: no journal writes, no child
 * execution, no content bodies unless the caller explicitly asked for them.
 * The shapes are the contract shared with the Fleet dashboard, so they are
 * versioned independently of the journal schema.
 */

const {
  SWARM_PROJECTION_VERSION,
  SWARM_SCHEMA_VERSION,
  TERMINAL_RUN_STATES,
  clone,
} = require("./swarm-contracts");

const { candidateVerification } = require("./swarm-scheduler");

const MAX_ROWS = 60;
const MAX_TEXT = 240;

function clip(value, max = MAX_TEXT) {
  if (value == null) return null;
  const text = typeof value === "string" ? value : JSON.stringify(value);
  return text.length > max ? `${text.slice(0, max - 1)}…` : text;
}

function tail(values, max = MAX_ROWS) {
  return values.length > max ? values.slice(-max) : values.slice();
}

function handleOf(state, memberId) {
  if (!memberId) return null;
  return state.members[memberId]?.handle || (memberId === "operator" ? "operator" : memberId);
}

function runSummary(state, { ownership, digest }) {
  const run = state.run;
  const verification = candidateVerification(state);
  return {
    schemaVersion: SWARM_PROJECTION_VERSION,
    journalSchemaVersion: SWARM_SCHEMA_VERSION,
    runId: state.runId,
    digest,
    seq: state.seq,
    run: {
      state: run.state,
      task: clip(run.task, 600),
      title: clip(run.title, MAX_TEXT),
      createdAt: run.createdAt,
      startedAt: run.startedAt,
      settledAt: run.settledAt,
      terminalReason: run.terminalReason,
      unverified: clone(run.unverified || []),
      blockedReason: run.blockedReason || null,
      blockedDetail: clip(run.blockedDetail, 600),
      roadmapReconciliation: clone(run.roadmapReconciliation || null),
      terminal: TERMINAL_RUN_STATES.includes(run.state),
      mutation: run.mutation,
      worktree: run.worktree ? { root: run.worktree.root, branch: run.worktree.branch, baseRevision: run.worktree.baseRevision, uncommittedPaths: run.worktree.uncommittedPaths } : null,
      applied: run.applyReceipt?.applied === true,
      applyReceipt: run.applyReceipt
        ? {
            outcome: run.applyReceipt.outcome || null,
            applied: run.applyReceipt.applied === true,
            candidateDigest: run.applyReceipt.candidateDigest || null,
            patchHash: run.applyReceipt.patchHash || null,
            verificationId: run.applyReceipt.verificationId || null,
            previewId: run.applyReceipt.previewId || null,
            appliedAt: run.applyReceipt.appliedAt || null,
            error: run.applyReceipt.error || null,
            recoveryFile: run.applyReceipt.recoveryFile || null,
            tests: (run.applyReceipt.tests || []).map((test) => ({
              command: clip(test.command),
              status: test.status || null,
              exitCode: test.exitCode ?? null,
              timedOut: test.timedOut === true,
              durationMs: test.durationMs ?? null,
              error: clip(test.error),
              outputTail: clip(test.outputTail, 2000),
            })),
          }
        : null,
      candidate: state.candidate
        ? {
            candidateId: state.candidate.candidateId,
            digest: state.candidate.digest,
            patchHash: state.candidate.patchHash,
            patchBytes: state.candidate.patchBytes,
            changedPaths: clone(state.candidate.changedPaths),
            baseFingerprint: state.candidate.baseFingerprint,
            parentRevision: state.candidate.parentRevision,
            candidateFileHash: state.candidate.candidateFileHash,
            builtSeq: state.candidate.builtSeq,
            invalidated: Boolean(state.candidate.invalidatedSeq),
            invalidatedReason: state.candidate.invalidatedReason,
            verified: Boolean(verification),
            verifiedVerificationId: verification?.verificationId ?? null,
          }
        : null,
      planRevision: run.planRevision,
      planApproved: run.planApproved,
      planTitle: clip(run.planTitle, MAX_TEXT),
      parentSessionId: run.parentSessionId,
      parentBranchId: run.parentBranchId,
      roadmapBinding: run.roadmapBinding
        ? {
            applied: run.roadmapBinding.applied === true,
            roadmapId: run.roadmapBinding.roadmapId || null,
            parentItemId: run.roadmapBinding.parentItemId || null,
            itemCount: run.roadmapBinding.itemCount ?? null,
            appliedAt: run.roadmapBinding.appliedAt || null,
          }
        : null,
    },
    counts: {
      members: Object.keys(state.members).length,
      tasks: Object.keys(state.tasks).length,
      attempts: Object.keys(state.attempts).length,
      artifacts: Object.keys(state.artifacts).length,
      verifications: Object.keys(state.verifications).length,
      posts: state.posts.length,
      activeAttempts: Object.values(state.attempts).filter((attempt) => ["reserved", "launched"].includes(attempt.status)).length,
    },
    ownership: {
      present: ownership?.present === true,
      live: ownership?.live === true,
      epoch: ownership?.epoch ?? null,
      reason: ownership?.reason || null,
    },
  };
}

function projectSwarmRun(state, { ownership = null, digest = null } = {}) {
  const summary = runSummary(state, { ownership, digest });
  const members = Object.values(state.members)
    .sort((left, right) => (left.registeredSeq || 0) - (right.registeredSeq || 0))
    .map((member) => ({
      memberId: member.memberId,
      handle: member.handle,
      roleId: member.roleId,
      status: member.status,
      statusReason: member.statusReason,
      brief: clip(member.brief, 200),
      groupIds: clone(member.groupIds),
      attemptCount: member.attemptCount,
      lastDisposition: member.lastDisposition,
      requestedModel: member.requestedModel,
      requestedThinkingLevel: member.requestedThinkingLevel,
      effectiveModel: member.effectiveModel,
      effectiveThinkingLevel: member.effectiveThinkingLevel,
      currentAttemptId: member.attemptId,
      retiredAt: member.retiredAt,
    }));
  const tasks = Object.values(state.tasks)
    .sort((left, right) => (left.assignedSeq || 0) - (right.assignedSeq || 0))
    .map((task) => {
      const artifactId = task.artifactIds[task.artifactIds.length - 1] || null;
      const verification = artifactId ? Object.values(state.verifications).filter((entry) => entry.artifactId === artifactId && !entry.invalidatedSeq).sort((left, right) => right.recordedSeq - left.recordedSeq)[0] || null : null;
      return {
        taskId: task.taskId,
        revision: task.revision,
        ownerHandle: handleOf(state, task.ownerMemberId),
        ownerMemberId: task.ownerMemberId,
        status: task.status,
        scope: clip(task.scope, 300),
        dependencies: clone(task.dependencies),
        expectedArtifacts: clone(task.expectedArtifacts),
        correctionRounds: task.correctionRounds || 0,
        artifactId,
        verificationOutcome: verification ? verification.outcome : null,
        verificationInvalidated: Boolean(verification && verification.invalidatedSeq),
      };
    });
  const attempts = tail(Object.values(state.attempts).sort((left, right) => (left.reservedSeq || 0) - (right.reservedSeq || 0)))
    .map((attempt) => ({
      attemptId: attempt.attemptId,
      memberHandle: handleOf(state, attempt.memberId),
      taskId: attempt.taskId,
      status: attempt.status,
      resultStatus: attempt.resultStatus,
      disposition: attempt.disposition,
      ambiguous: attempt.ambiguous === true,
      continuityMode: attempt.continuityMode,
      inputArtifactIds: attempt.inputArtifactIds || [],
      subagentId: attempt.subagentId,
      receiptId: attempt.receiptId,
      startedAt: attempt.startedAt,
      settledAt: attempt.settledAt,
      usage: attempt.usage ? { totalTokens: attempt.usage.totalTokens ?? null, costUsd: attempt.usage.costUsd ?? null } : null,
    }));
  const artifacts = Object.values(state.artifacts)
    .sort((left, right) => (left.registeredSeq || 0) - (right.registeredSeq || 0))
    .map((artifact) => ({
      artifactId: artifact.artifactId,
      taskId: artifact.taskId,
      producerHandle: handleOf(state, state.attempts[artifact.producerAttemptId]?.memberId),
      type: artifact.type,
      revision: artifact.revision,
      digest: artifact.digest,
      validation: artifact.validation,
      baseFingerprint: artifact.baseFingerprint,
      changedPaths: clone(artifact.changedPaths),
      supersedes: artifact.supersedes,
    }));
  const verifications = Object.values(state.verifications)
    .sort((left, right) => (left.recordedSeq || 0) - (right.recordedSeq || 0))
    .map((verification) => ({
      verificationId: verification.verificationId,
      artifactId: verification.artifactId,
      taskId: verification.taskId,
      outcome: verification.outcome,
      candidateDigest: verification.candidateDigest,
      testCommands: (verification.testCommands || []).map((command) => clip(command)),
      invalidated: Boolean(verification.invalidatedSeq),
      invalidatedReason: verification.invalidatedReason,
    }));
  const alerts = tail(state.alerts).map((alert) => ({
    code: alert.code || alert.kind || "alert",
    seq: alert.seq,
    reason: clip(alert.reason, 200),
    detail: clip(alert.detail, 200),
    memberHandle: handleOf(state, alert.memberId),
    acknowledged: alert.acknowledged === true,
  }));
  return {
    ...summary,
    members,
    tasks,
    attempts,
    artifacts,
    verifications,
    alerts,
    diagnostics: {
      anomalyCount: state.anomalies.length,
      recentAnomalies: tail(state.anomalies, 10).map((entry) => ({ seq: entry.seq, code: entry.code, detail: clip(entry.detail, 160) })),
    },
  };
}

/**
 * Paginated board detail. Bodies are supplied by the caller from private
 * content storage and are only included when it explicitly asked for them.
 */
function projectSwarmDetail(state, { afterSeq = 0, limit = 50, bodies = null } = {}) {
  const summary = projectSwarmRun(state);
  const boundedLimit = Math.max(1, Math.min(Number(limit) || 50, 200));
  const posts = state.posts
    .filter((post) => post.seq > afterSeq)
    .sort((left, right) => left.seq - right.seq)
    .slice(0, boundedLimit)
    .map((post) => {
      const body = bodies ? bodies.get(post.postId) ?? null : null;
      return {
        postId: post.postId,
        seq: post.seq,
        authorHandle: handleOf(state, post.authorId),
        authorKind: post.authorKind,
        recipientHandles: post.recipientIds.map((memberId) => handleOf(state, memberId)),
        kind: post.kind,
        taskId: post.taskId,
        taskRevision: post.taskRevision,
        correlationId: post.correlationId,
        causationId: post.causationId,
        bodyChars: post.bodyChars,
        body: body == null ? null : clip(body, 4000),
        deliveredTo: clone(post.deliveredTo),
      };
    });
  return {
    ...summary,
    afterSeq,
    limit: boundedLimit,
    posts,
    nextSeq: posts.length ? posts[posts.length - 1].seq : afterSeq,
    hasMore: state.posts.some((post) => post.seq > (posts.length ? posts[posts.length - 1].seq : afterSeq)),
  };
}

/** Minimal envelope for the Fleet bridge's `swarm:changed` notification. */
function swarmChangedEnvelope(state, { now = Date.now(), digest = null, reason = null } = {}) {
  const summary = projectSwarmRun(state, { digest });
  return {
    type: "swarm:changed",
    runId: state.runId,
    digest,
    seq: state.seq,
    state: summary.run.state,
    terminal: summary.run.terminal,
    reason,
    counts: summary.counts,
    emittedAt: new Date(now).toISOString(),
  };
}

module.exports = { projectSwarmRun, projectSwarmDetail, swarmChangedEnvelope, MAX_ROWS };
