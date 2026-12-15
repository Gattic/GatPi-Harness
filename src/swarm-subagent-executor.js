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
const { CANDIDATE_FINDING_SCHEMA } = require("./role-result-schemas");

const MAX_TASK_TEXT = 12000;
const MAX_INPUT_TEXT = 6000;

function clip(value, max) {
  const text = String(value ?? "");
  return text.length > max ? `${text.slice(0, max - 1)}…` : text;
}

/**
 * The contract a member's child launches with. A member child must be able to
 * read its inbox and post to the board, so it carries the swarm channel tools
 * in addition to the role's own tool policy. Swarm members are unbudgeted: no
 * model-call, tool-call or wall-clock limit closes an attempt before the member
 * submits or fails; only an operator cancel or closing the parent session
 * interrupts it.
 */
function memberLaunchContract(roleRegistry, roleId) {
  return validateRoleContract({ ...grantSwarmChannelTools(roleRegistry.resolve(roleId)), budget: null });
}

/**
 * Prerequisite evidence rendered into the task text. The plan is the handoff a
 * dependent most needs, so it comes before findings; the full packets stay
 * readable through swarm_inbox when this section is clipped.
 */
function planLines(plan) {
  return [
    `  Plan: ${clip(plan.title, 200)}`,
    ...(plan.milestones || []).map((milestone, index) => `  ${index + 1}. ${clip(milestone.title, 200)}: ${(milestone.goals || []).map((goal) => clip(goal, 300)).join("; ")}`),
  ];
}

function inputLines(inputs) {
  const lines = ["Inputs from settled prerequisite tasks (full packets via swarm_inbox):"];
  for (const input of inputs) {
    lines.push(`- ${input.taskId} by @${input.producerHandle} (${input.artifactId}): ${clip(input.summary, 1500)}`);
    if (input.roadmapPlan) lines.push(...planLines(input.roadmapPlan));
    for (const finding of input.findings || []) {
      lines.push(`  Finding: ${clip(finding?.statement || finding?.summary || finding?.claim || JSON.stringify(finding), 300)}`);
    }
  }
  return clip(lines.join("\n"), MAX_INPUT_TEXT);
}

/**
 * Paths whose content in the verifier's workspace differs from the candidate:
 * changed, reverted or added. A workspace whose capture is unreadable cannot
 * show it still matches, so it diverges as a whole.
 */
function workspaceDivergence(candidate, verifierCapture) {
  if (!Array.isArray(verifierCapture?.changedPaths)) return ["(verifier workspace capture unavailable)"];
  const expected = new Map(candidate.changedPaths.map((entry) => [entry.path, entry.afterHash ?? null]));
  const actual = new Map(verifierCapture.changedPaths.map((entry) => [entry.path, entry.afterHash ?? null]));
  const diverged = new Set();
  for (const [file, hash] of actual) if (!expected.has(file) || expected.get(file) !== hash) diverged.add(file);
  for (const file of expected.keys()) if (!actual.has(file)) diverged.add(file);
  return [...diverged].sort().slice(0, 32);
}

/** The newest patch this member registered for this task, superseded or not. */
function latestOwnPatch(state, task, member) {
  const own = Object.values(state.artifacts)
    .filter((artifact) => artifact.type === "proposed_patch" && artifact.taskId === task.taskId && state.attempts[artifact.producerAttemptId]?.memberId === member.memberId)
    .sort((left, right) => right.registeredSeq - left.registeredSeq)[0];
  return own?.payload?.patchFile && own.payload.patchHash ? { patchFile: own.payload.patchFile, patchHash: own.payload.patchHash } : null;
}

/**
 * The plan this member registered for an earlier revision of this task, which a
 * correction asks it to revise rather than replan from nothing.
 */
function previousOwnPlan(state, task, member) {
  if (task.revision <= 1) return null;
  const own = Object.values(state.artifacts)
    .filter((artifact) => artifact.type === "evidence_packet" && artifact.taskId === task.taskId && artifact.payload?.roadmapPlan && state.attempts[artifact.producerAttemptId]?.memberId === member.memberId)
    .sort((left, right) => right.registeredSeq - left.registeredSeq)[0];
  return own ? own.payload.roadmapPlan : null;
}

/**
 * The candidate verifier's contract. `verification.testCommands` is required:
 * the runtime re-runs those commands in the run worktree after applying the
 * candidate. Every finding names its `scope`, because a plan finding goes back
 * to the plan's author and an implementation finding to the producers. The
 * child and the parent validator both enforce this contract, so a verdict
 * missing either is refused while the child can still correct it.
 */
function candidateVerifierContract(contract) {
  const schema = clone(contract.outputSchema);
  const verification = schema.properties?.verification;
  if (!verification?.properties?.testCommands) throw new Error(`role ${contract.roleId} has no verification.testCommands result field`);
  verification.required = [...new Set([...(verification.required || []), "testCommands"])];
  verification.properties.testCommands = { ...verification.properties.testCommands, minItems: 1 };
  schema.properties.findings = { type: "array", maxItems: 32, items: clone(CANDIDATE_FINDING_SCHEMA) };
  return validateRoleContract({ ...contract, outputSchema: schema });
}

/** Every member of the run, so a member knows whom it can ask or answer. */
function rosterLine(state, member) {
  const entries = Object.values(state.members)
    .filter((peer) => peer.status !== "retired")
    .map((peer) => `@${peer.handle} (${peer.roleId}${peer.memberId === member.memberId ? ", you" : ""}): ${clip(peer.brief, 200)}`);
  return `Members: ${entries.join("; ")}`;
}

/** Deterministic task text: run scope, member brief, one task revision, bounded inbox. */
function composeAttemptTask({ runId, state, member, task, packet, limits, candidate = null, previousPatch = null, previousPlan = null }) {
  const lines = [
    `Swarm run ${runId} — you are @${member.handle} (role ${member.roleId}).`,
    `Run task: ${clip(state.run.task, 1200)}`,
    `Member brief: ${clip(member.brief, 1200)}`,
    rosterLine(state, member),
  ];
  if (task) {
    lines.push(`Task ${task.taskId} revision ${task.revision}: ${clip(task.scope, 1600)}`);
    lines.push(`Acceptance criteria: ${task.acceptanceCriteria.map((item) => clip(item, 200)).join("; ")}`);
    lines.push(`Expected artifacts: ${task.expectedArtifacts.length ? task.expectedArtifacts.join(", ") : "none declared"}`);
    lines.push(`Dependencies: ${task.dependencies.length ? task.dependencies.join(", ") : "none"}`);
    if (packet.inputs?.length) lines.push(inputLines(packet.inputs));
    else if (task.dependencies.length) lines.push("Inputs: no prerequisite registered an evidence packet.");
    if (previousPatch) lines.push(`Your workspace already contains your previous patch for this task (${previousPatch.patchHash.slice(0, 16)}); continue from it and fix it in place rather than starting over.`);
    if (previousPlan) lines.push("Your previous plan for this task, which the correction in your inbox asks you to revise; submit the complete revised plan:", ...planLines(previousPlan));
  } else {
    lines.push("No open task is assigned to you for this activation; respond to your inbox only.");
  }
  if (packet.wakeReason === "no-reply") lines.push("No member answered your question; proceed with your best judgment and state the assumptions you made.");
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
    "Collaboration: use swarm_inbox to read this activation's bounded delivery packet and swarm_post to message another member by @handle. To ask a question you cannot settle from the repository, swarm_post kind \"question\" to that member, swarm_yield needs_input and submit your partial result; your task stays open and you are re-activated with the answer. Answer a question addressed to you with swarm_post kind \"answer\". Use swarm_yield to declare how the activation ended.",
    `Limits: at most ${limits.maxPostChars} characters per post.`,
  );
  if (state.run.mutation === "isolated" && member.roleId !== "patch-reviewer") {
    lines.push("Mutation: work only inside your leased isolated Git workspace and leave the run worktree untouched. Your changed files become one immutable proposed patch; never claim the parent was changed or apply it yourself.");
  } else if (state.run.mutation === "isolated") {
    lines.push("Mutation: the run worktree is unchanged. You are the independent verifier for one integrated candidate, and your isolated workspace holds exactly that candidate. Build it and run the repository's checks there with bash, but never edit, create or delete repository files: a pass from a workspace that no longer matches the candidate is not accepted. Report an exact passed/failed verdict with the checks you ran; a failed verdict is sent back to the producer, so name exactly what must be fixed.");
    lines.push("Findings: give every finding a scope. Use \"implementation\" when the producers' patch must change to meet the plan. Use \"plan\" when the plan itself cannot be implemented as written or would not achieve the run task, for example because it requires a change the repository forbids; a failed verdict with a plan finding goes back to the plan's author to revise the plan, and the producers then implement the revised plan.");
    lines.push("Test commands: list in verification.testCommands the exact shell commands, run from the repository root in order, that build the candidate and run its tests, as you ran them here. Once you pass the candidate, the runtime applies it to the run worktree and runs these commands there; if one fails, the candidate is rolled back and the failure is sent to the producer. The commands may write only Git-ignored paths such as build directories: a command that changes or creates any other file also rolls the candidate back.");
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
  static mapResult(result, { attempt, task, created, capture = null, candidate = null, verifierCapture = null }) {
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
    // A child that changed nothing, such as one whose first model request
    // failed, proposes no patch.
    if (capture && capture.patchBytes > 0 && (task?.expectedArtifacts || []).includes("proposed_patch")) {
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
          testCommands: Array.isArray(rawVerification.testCommands) ? clone(rawVerification.testCommands) : [],
          outcome,
          candidateDigest: rawVerification.candidateDigest || candidate?.digest || null,
          workspaceDivergence: candidate ? workspaceDivergence(candidate, verifierCapture) : [],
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
      detail: firstError?.message ? clip(firstError.message, 600) : null,
      providerFailure: clone(result?.termination?.providerFailure || firstError?.termination?.providerFailure || null),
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
    const memberContract = memberLaunchContract(this.roleRegistry, member.roleId);
    const context = this.contextFor(runId, state);
    const candidate = state.run.mutation === "isolated" && state.candidate && !state.candidate.invalidatedSeq ? state.candidate : null;
    const verifier = Boolean(task && (task.expectedArtifacts || []).includes("verification_receipt") && memberContract.mutationPolicy === "isolated-only");
    if (verifier && !candidate) throw new Error("a candidate verification attempt requires a built integrated candidate");
    const contract = verifier ? candidateVerifierContract(memberContract) : memberContract;
    // A producer continues from its own newest patch for this task (after a
    // correction request or a question), so its next patch is cumulative.
    const previousPatch = contract.mutationPolicy === "proposed-patch" && task ? latestOwnPatch(state, task, member) : null;
    const previousPlan = task ? previousOwnPlan(state, task, member) : null;
    const taskText = composeAttemptTask({ runId, state, member, task, packet, limits, candidate: verifier ? candidate : null, previousPatch, previousPlan });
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
      // shared-readonly member has no workspace and works in the parent tree:
      // in an editing run, that is the run worktree, which every workspace is
      // also leased from.
      workspacePathPolicy: contract.workspacePolicy === "isolated-worktree" ? "unrestricted" : "protected",
      ...(state.run.worktree?.root ? { worktree: state.run.worktree.root } : {}),
      mergePolicy: "none",
      metadata: {
        swarmRunId: runId,
        swarmMemberId: member.memberId,
        swarmAttemptId: attempt.attemptId,
        swarmTaskId: task?.taskId || null,
        swarmTaskRevision: task?.revision || null,
        swarmCandidateDigest: verifier ? candidate.digest : null,
        swarmContinuityMode: attempt.continuityMode || null,
      },
      ...(verifier ? { seedPatches: [{ patchFile: candidate.patchFile, patchHash: candidate.patchHash }] } : {}),
      ...(previousPatch ? { seedPatches: [{ patchFile: previousPatch.patchFile, patchHash: previousPatch.patchHash }] } : {}),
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
    return this.settlement(result, { attempt, task, created, candidate: verifier ? candidate : null });
  }

  // Live and replayed receipts must carry identical workspace evidence. A
  // missing verifier capture is a mismatch, never an empty list of changes.
  settlement(result, { attempt, task, created, candidate }) {
    const producer = task?.expectedArtifacts?.includes("proposed_patch");
    let capture = null;
    if (this.workspaces && (producer || candidate)) {
      try {
        const saved = this.workspaces.readCapture(path.join(this.workspaces.rootDir, created.id));
        if (saved.subagentId === created.id && (!created.workspace?.patchHash || saved.patchHash === created.workspace.patchHash)) capture = saved;
      } catch (error) {
        if (producer && result.status === "succeeded") throw error;
      }
    }
    if (producer && result.status === "succeeded" && !capture) throw new Error("producer workspace capture unavailable or mismatched");
    return SwarmSubagentExecutor.mapResult(result, { attempt, task, created, capture: producer ? capture : null, candidate, verifierCapture: candidate ? capture : null });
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
  resolveAttempt({ runId, attempt, state }) {
    const matches = (record) => record?.metadata?.swarmRunId === runId && record.metadata.swarmAttemptId === attempt.attemptId;
    let subagentId = attempt.subagentId;
    // A crash between creation and the launch acknowledgement leaves only the
    // reservation. Do not guess among multiple children or use the new parent.
    if (!subagentId) {
      const records = this.subagents.listSubagents().filter(matches);
      if (records.length !== 1) return { settled: false, reason: "subagent-record-unresolved" };
      subagentId = records[0].id;
    }
    const record = this.subagents.getSubagent({ subagentId });
    const member = state?.members[attempt.memberId];
    if (!member || !matches(record) || record.id !== subagentId || record.metadata.swarmMemberId !== attempt.memberId || record.role !== member.roleId) {
      return { settled: false, reason: "subagent-identity-mismatch" };
    }
    if (!["succeeded", "failed", "cancelled", "timed_out"].includes(record.status)) return { settled: false, reason: `subagent-${record.status}` };
    const { result, metadata } = record;
    if (!result || result.status !== record.status || result.subagentId !== subagentId || !record.receiptId || result.receiptId !== record.receiptId) return { settled: false, reason: "subagent-result-unbound" };
    const task = attempt.taskId ? state.tasks[attempt.taskId] : null;
    if ((metadata.swarmTaskId || null) !== (attempt.taskId || null) || (attempt.taskId && (
      !task || task.ownerMemberId !== attempt.memberId || task.revision !== metadata.swarmTaskRevision ||
      (attempt.taskRevision != null && attempt.taskRevision !== task.revision)
    ))) return { settled: false, reason: "subagent-task-mismatch" };
    const verifier = task?.expectedArtifacts.includes("verification_receipt") && this.roleRegistry.resolve(member.roleId).mutationPolicy === "isolated-only";
    const candidate = verifier ? state.candidate : null;
    if (verifier && (!candidate || candidate.invalidatedSeq || candidate.digest !== metadata.swarmCandidateDigest || !record.seedPatchHashes?.includes(candidate.patchHash))) return { settled: false, reason: "subagent-candidate-mismatch" };
    try {
      return { settled: true, ...this.settlement(result, { attempt, task, created: record, candidate }) };
    } catch (error) {
      return { settled: false, reason: "subagent-evidence-unavailable", detail: error.message };
    }
  }
}

module.exports = { SwarmSubagentExecutor, memberLaunchContract, composeAttemptTask, latestOwnPatch, workspaceDivergence, candidateVerifierContract, MAX_TASK_TEXT };
