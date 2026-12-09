"use strict";

/**
 * Subagent-backed swarm executor.
 *
 * The swarm runtime never launches a child itself: this adapter maps one swarm
 * attempt onto the existing SubagentService lifecycle, so branch lineage,
 * preflight, provider admission, receipts, interruption and recovery all stay in
 * the one runtime that already owns them. The child receives the attempt's
 * capability binding through `PI_SWARM_*` environment variables, which the RPC
 * launcher forwards only for that prefix.
 */

const path = require("node:path");
const channel = require("./swarm-child-channel");
const { sanitizePostText, clone } = require("./swarm-contracts");
const { grantSwarmChannelTools, validateRoleContract } = require("./role-contracts");

const MAX_TASK_TEXT = 12000;
const MAX_INPUT_TEXT = 6000;

function clip(value, max) {
  const text = String(value ?? "");
  return text.length > max ? `${text.slice(0, max - 1)}…` : text;
}

/**
 * Prerequisite evidence rendered into the task text. The plan is the handoff a
 * dependent most needs, so it comes before findings; the full packets stay
 * readable through swarm_inbox when this section is clipped.
 */
function inputLines(inputs) {
  const lines = ["Inputs from settled prerequisite tasks (full packets via swarm_inbox):"];
  for (const input of inputs) {
    lines.push(`- ${input.taskId} by @${input.producerHandle} (${input.artifactId}): ${clip(input.summary, 1500)}`);
    if (input.roadmapPlan) {
      lines.push(`  Plan: ${clip(input.roadmapPlan.title, 200)}`);
      (input.roadmapPlan.milestones || []).forEach((milestone, index) => {
        lines.push(`  ${index + 1}. ${clip(milestone.title, 200)}: ${(milestone.goals || []).map((goal) => clip(goal, 300)).join("; ")}`);
      });
    }
    for (const finding of input.findings || []) {
      lines.push(`  Finding: ${clip(finding?.statement || finding?.summary || finding?.claim || JSON.stringify(finding), 300)}`);
    }
  }
  return clip(lines.join("\n"), MAX_INPUT_TEXT);
}

/** Deterministic task text: run scope, member brief, one task revision, bounded inbox. */
function composeAttemptTask({ runId, state, member, task, packet, limits, candidate = null }) {
  const lines = [
    `Swarm run ${runId} — you are @${member.handle} (role ${member.roleId}).`,
    `Run task: ${clip(state.run.task, 1200)}`,
    `Member brief: ${clip(member.brief, 1200)}`,
  ];
  if (task) {
    lines.push(`Task ${task.taskId} revision ${task.revision}: ${clip(task.scope, 1600)}`);
    lines.push(`Acceptance criteria: ${task.acceptanceCriteria.map((item) => clip(item, 200)).join("; ")}`);
    lines.push(`Expected artifacts: ${task.expectedArtifacts.length ? task.expectedArtifacts.join(", ") : "none declared"}`);
    lines.push(`Dependencies: ${task.dependencies.length ? task.dependencies.join(", ") : "none"}`);
    if (packet.inputs?.length) lines.push(inputLines(packet.inputs));
    else if (task.dependencies.length) lines.push("Inputs: no prerequisite registered an evidence packet.");
  } else {
    lines.push("No open task is assigned to you for this activation; respond to your inbox only.");
  }
  if (packet.posts.length) {
    lines.push("Inbox (oldest first):");
    for (const post of packet.posts) {
      lines.push(`- @${post.authorHandle} [${post.kind}]${post.taskId ? ` (${post.taskId})` : ""}: ${clip(post.body, 1500)}`);
    }
    if (packet.postsTruncated) lines.push("- (additional posts were withheld to keep this activation bounded)");
  } else {
    lines.push("Inbox: empty.");
  }
  lines.push(
    "Collaboration: use swarm_post to message another member, swarm_inbox to read this activation's bounded delivery packet, and swarm_yield to declare how the activation ended.",
    `Limits: at most ${limits.maxPostChars} characters per post.`,
  );
  if (state.run.mutation === "isolated" && member.roleId !== "patch-reviewer") {
    lines.push("Mutation: work only inside your leased isolated Git workspace and leave the parent working tree untouched. Your changed files become one immutable proposed patch; never claim the parent was changed or apply it yourself.");
  } else if (state.run.mutation === "isolated") {
    lines.push("Mutation: the parent working tree is unchanged. You are the independent verifier for one integrated candidate; inspect only that candidate and report an exact passed/failed verdict with checks.");
  } else {
    lines.push("You may not modify the repository in this run: this is a read-only swarm. Register evidence through your typed role submission instead of editing files.");
  }
  if (candidate) {
    lines.push(`Integrated candidate ${candidate.digest} (${candidate.changedPaths.length} changed paths, patch ${candidate.patchHash}). Verify this exact candidate digest and report checks; a different digest cannot be accepted.`);
  }
  return clip(lines.join("\n"), MAX_TASK_TEXT);
}

class SwarmSubagentExecutor {
  constructor({
    subagents,
    roleRegistry,
    parentSessionId,
    parentBranchId = null,
    launchContext = {},
    resolveContext = null,
    workspaces = null,
    maxTaskText = MAX_TASK_TEXT,
  } = {}) {
    if (!subagents || typeof subagents.createSubagent !== "function" || typeof subagents.launchSubagent !== "function" || typeof subagents.awaitSubagent !== "function") {
      throw new Error("SwarmSubagentExecutor requires a SubagentService");
    }
    if (!roleRegistry || typeof roleRegistry.resolve !== "function") throw new Error("SwarmSubagentExecutor requires the role registry");
    if (!parentSessionId) throw new Error("SwarmSubagentExecutor requires the parent session id");
    this.subagents = subagents;
    this.roleRegistry = roleRegistry;
    this.parentSessionId = parentSessionId;
    this.parentBranchId = parentBranchId;
    this.launchContext = launchContext;
    this.resolveContext = resolveContext;
    this.workspaces = workspaces;
    this.maxTaskText = maxTaskText;
    this.attemptSubagents = new Map();
    this.subagentAttempts = new Map();
  }

  /** Map a subagent result envelope onto a swarm settlement. */
  static mapResult(result, { attempt, task, created, capture = null }) {
    const status = String(result?.status || "");
    const resultStatus = status === "succeeded" ? "succeeded" : status === "cancelled" ? "cancelled" : status === "timed_out" ? "timed_out" : "failed";
    const submission = result?.submitted_result && typeof result.submitted_result === "object" ? result.submitted_result : null;
    const artifacts = [];
    if (submission) {
      artifacts.push({
        artifactId: `artifact_${attempt.attemptId}`,
        type: "evidence_packet",
        taskId: task?.taskId || null,
        artifact: {
          summary: clip(submission.summary || result.final_response || "", 4000),
          dossier: clone(submission.dossier || null),
          evidence: clone(submission.evidence || []),
          findings: clone(submission.findings || []),
          roadmapPlan: clone(submission.roadmapPlan || null),
        },
      });
    }
    if (capture && (task?.expectedArtifacts || []).includes("proposed_patch")) {
      artifacts.push({
        artifactId: `artifact_${attempt.attemptId}_patch`,
        type: "proposed_patch",
        taskId: task?.taskId || null,
        revision: task?.revision || 1,
        baseFingerprint: capture.parentStatusFingerprint?.statusHash || null,
        changedPaths: capture.changedPaths.map((entry) => ({ path: entry.path, beforeHash: entry.beforeHash, afterHash: entry.afterHash })),
        artifact: {
          patchHash: capture.patchHash,
          patchBytes: capture.patchBytes,
          patchFile: capture.patchFile,
          candidateFileHash: capture.candidateFileHash,
          parentRevision: capture.parentRevision,
          parentStatusFingerprint: clone(capture.parentStatusFingerprint),
          workspacePath: capture.workspacePath,
          workspaceCwd: capture.workspaceCwd,
          subagentId: capture.subagentId,
          changedPaths: capture.changedPaths.map((entry) => ({ path: entry.path, beforeHash: entry.beforeHash, afterHash: entry.afterHash, bytes: entry.bytes, type: entry.type })),
        },
      });
    }
    const rawVerification = submission?.verification && typeof submission.verification === "object" ? submission.verification : null;
    const verificationStatus = String(rawVerification?.status || rawVerification?.outcome || "unchecked");
    const outcome = verificationStatus === "passed" ? "passed" : verificationStatus === "failed" ? "failed" : verificationStatus === "not-applicable" ? "not-applicable" : "not-run";
    const verification = rawVerification
      ? {
          artifactId: `artifact_${attempt.attemptId}`,
          taskId: task?.taskId || null,
          checks: clone(rawVerification.checks || rawVerification.evidence || []),
          outcome,
          candidateDigest: rawVerification.candidateDigest || null,
        }
      : null;
    // Diagnostics errors are serialized Error objects; the journal and run view
    // carry a reason code string, never an object.
    const firstError = result?.diagnostics?.errors?.[0];
    const usage = result?.diagnostics?.token_usage
      ? { totalTokens: Number(result.diagnostics.token_usage.totalTokens || 0) || null, costUsd: Number(result.diagnostics.token_usage.cost?.total || 0) || null }
      : null;
    return {
      resultStatus,
      disposition: submission?.disposition && ["completed", "needs_input", "blocked_dependency", "blocked_approval", "handoff"].includes(submission.disposition) ? submission.disposition : null,
      reason: result?.reasonCode || firstError?.code || firstError?.message || null,
      subagentId: created?.id || result?.subagent_id || null,
      receiptId: result?.receiptId || created?.launchDigest || null,
      usage,
      artifacts,
      verification,
    };
  }

  /**
   * Whether this session can launch the run's members. With a per-run resolver,
   * a run reloaded after a restart has no launch context until an operator
   * drive, step or reconcile binds one, and a child launched without it is
   * refused before any model call, failing its member.
   */
  launchReady(runId) {
    return typeof this.resolveContext !== "function" || Boolean(this.resolveContext({ runId }));
  }

  /** Per-run session/launch context, falling back to the constructor binding. */
  contextFor(runId, state = null) {
    const bound = this.resolveContext?.({ runId, state }) || null;
    return {
      parentSessionId: bound?.parentSessionId || this.parentSessionId,
      parentBranchId: bound?.parentBranchId ?? this.parentBranchId,
      launchContext: bound?.launchContext || this.launchContext,
    };
  }

  async executeAttempt({ runId, state, member, attempt, task, packet, limits, signal, token, controlDir, onLaunched }) {
    // A member child must be able to read its inbox and post to the board, so
    // its launch contract carries the swarm channel tools in addition to the
    // role's own tool policy. Swarm members are unbudgeted: no model-call,
    // tool-call or wall-clock limit closes an attempt before the member submits
    // or fails; only an operator cancel or closing the parent session interrupts it.
    const contract = validateRoleContract({ ...grantSwarmChannelTools(this.roleRegistry.resolve(member.roleId)), budget: null });
    const context = this.contextFor(runId, state);
    const candidate = state.run.mutation === "isolated" && state.candidate && !state.candidate.invalidatedSeq ? state.candidate : null;
    const verifier = Boolean(task && (task.expectedArtifacts || []).includes("verification_receipt") && contract.mutationPolicy === "isolated-only");
    if (verifier && !candidate) throw new Error("a candidate verification attempt requires a built integrated candidate");
    const taskText = composeAttemptTask({ runId, state, member, task, packet, limits, candidate: verifier ? candidate : null });
    if (taskText.length > this.maxTaskText) throw new Error("swarm attempt task text exceeds its bound");
    const created = this.subagents.createSubagent({
      parentSessionId: context.parentSessionId,
      parentBranchId: context.parentBranchId,
      role: member.roleId,
      roleContract: contract,
      task: taskText,
      modelPreference: member.requestedModel || undefined,
      toolPolicy: contract.toolPolicy,
      // A swarm workspace transfers every path Git can carry: the swarm's apply,
      // not the workspace, decides each path through the policy enforcer. A
      // shared-readonly member has no workspace and works in the parent tree.
      workspacePathPolicy: contract.workspacePolicy === "isolated-worktree" ? "unrestricted" : "protected",
      mergePolicy: "none",
      metadata: {
        swarmRunId: runId,
        swarmMemberId: member.memberId,
        swarmAttemptId: attempt.attemptId,
        swarmTaskId: task?.taskId || null,
        swarmTaskRevision: task?.revision || null,
        swarmContinuityMode: attempt.continuityMode || null,
      },
      ...(verifier ? { seedPatches: [{ patchFile: candidate.patchFile, patchHash: candidate.patchHash }] } : {}),
    });
    this.attemptSubagents.set(attempt.attemptId, created.id);
    this.subagentAttempts.set(created.id, attempt.attemptId);
    onLaunched?.({ subagentId: created.id, receiptId: created.launchDigest || null });
    const launch = this.subagents.launchSubagent({
      subagentId: created.id,
      context: {
        ...context.launchContext,
        signal,
        swarmEnv: channel.swarmEnvForAttempt({
          runId,
          memberId: member.memberId,
          attemptId: attempt.attemptId,
          token,
          controlDir,
          maxPostChars: packet.limits.maxPostChars,
        }),
      },
    });
    if (!launch.launched && launch.alreadyActive !== true) throw new Error(`swarm subagent launch was refused: ${launch.reasonCode || "unknown"}`);
    const result = await this.subagents.awaitSubagent({ subagentId: created.id });
    let capture = null;
    if (contract.mutationPolicy === "proposed-patch" && this.workspaces && (task?.expectedArtifacts || []).includes("proposed_patch")) {
      try { capture = this.workspaces.readCapture(path.join(this.workspaces.rootDir, created.id)); }
      catch { capture = null; }
    }
    return SwarmSubagentExecutor.mapResult(result, { attempt, task, created, capture });
  }

  /** Interrupt the subagent that owns a swarm attempt, if it is still active. */
  async interrupt({ attemptId, reason = "swarm-interrupt" }) {
    const subagentId = this.attemptSubagents.get(attemptId);
    if (!subagentId) return { interrupted: false, reason: "attempt-not-launched" };
    const result = this.subagents.interruptSubagent({ subagentId, reasonCode: reason });
    return { interrupted: result?.acknowledged === true, subagentId, reason: result?.reasonCode || reason };
  }

  /**
   * Resolve an in-flight attempt from durable subagent state after a restart.
   * Only a terminal record with a stored result counts as settled; anything else
   * stays ambiguous so the runtime surfaces it instead of retrying blindly.
   */
  resolveAttempt({ runId, attempt }) {
    const context = this.contextFor(runId);
    const records = this.subagents.listSubagents({ parentSessionId: context.parentSessionId });
    const record = records.find((candidate) => candidate.metadata?.swarmRunId === runId && candidate.metadata?.swarmAttemptId === attempt.attemptId);
    if (!record) return { settled: false, reason: "subagent-record-missing" };
    const final = ["succeeded", "failed", "cancelled", "timed_out", "blocked"].includes(record.status);
    if (!final) return { settled: false, reason: `subagent-${record.status}` };
    const stored = this.subagents.getSubagent({ subagentId: record.id });
    if (!stored?.result) return { settled: false, reason: "subagent-result-missing" };
    const mapped = SwarmSubagentExecutor.mapResult(stored.result, { attempt, task: null, created: record });
    return { settled: true, resultStatus: mapped.resultStatus, receiptId: mapped.receiptId, subagentId: record.id, artifacts: mapped.artifacts, verification: mapped.verification };
  }
}

module.exports = { SwarmSubagentExecutor, composeAttemptTask, MAX_TASK_TEXT };
