"use strict";

/**
 * Provider-free swarm fixtures.
 *
 * The runtime is exercised with the real role contracts, the real journal and a
 * deterministic executor that plays the child side of the mailbox channel. No
 * provider, subprocess or model call is involved, so every assertion is about
 * runtime behaviour rather than inference.
 */

const { DEFAULT_ROLE_CONTRACTS } = require("../../src/role-contracts");
const { SwarmJournal } = require("../../src/swarm-journal");
const channel = require("../../src/swarm-child-channel");
const { SwarmService } = require("../../src/swarm-runtime");
const { DEFAULT_SWARM_LIMITS } = require("../../src/swarm-contracts");

const READ_ONLY_ROLES = Object.freeze(["planner", "researcher", "reviewer", "evidence-auditor", "worker"]);
const MUTATION_ROLES = Object.freeze(["coder", "patch-reviewer", "researcher"]);

function roleRegistry(roleIds = READ_ONLY_ROLES) {
  const contracts = new Map(DEFAULT_ROLE_CONTRACTS.map((contract) => [contract.roleId, contract]));
  const allowed = new Set(roleIds);
  const list = roleIds.map((roleId) => {
    const contract = contracts.get(roleId);
    if (!contract) throw new Error(`fixture role is not a builtin contract: ${roleId}`);
    return { roleId, mutationPolicy: contract.mutationPolicy, workspacePolicy: contract.workspacePolicy };
  });
  return {
    list: () => list.map((entry) => ({ ...entry })),
    resolve: (roleId) => {
      const contract = contracts.get(roleId);
      if (!contract || !allowed.has(roleId)) {
        const error = new Error(`unknown role: ${roleId}`);
        error.code = "ROLE_UNKNOWN";
        throw error;
      }
      return contract;
    },
  };
}

/** Deterministic executor: records launches and plays the child mailbox side. */
function fakeExecutor(handler = null) {
  const calls = [];
  const interrupts = [];
  const executor = {
    calls,
    interrupts,
    async executeAttempt(context) {
      const { runId, member, attempt, task, packet, token, controlDir, signal } = context;
      calls.push({
        runId,
        attemptId: attempt.attemptId,
        memberHandle: member.handle,
        memberId: member.memberId,
        taskId: task?.taskId ?? null,
        taskRevision: task?.revision ?? null,
        deliveredPosts: packet.posts.length,
      });
      context.onLaunched({ subagentId: `sub_${attempt.attemptId}`, receiptId: `rcpt_${attempt.attemptId}` });
      const binding = channel.swarmBindingFromEnv(channel.swarmEnvForAttempt({
        runId,
        memberId: member.memberId,
        attemptId: attempt.attemptId,
        token,
        controlDir,
        maxPostChars: packet.limits.maxPostChars,
      }));
      if (typeof handler !== "function") {
        return { resultStatus: "succeeded", disposition: "completed", usage: { totalTokens: 100 }, binding, signal };
      }
      return handler({ ...context, binding, calls });
    },
    async interrupt({ runId, attemptId, reason }) {
      interrupts.push({ runId, attemptId, reason });
      return { interrupted: true };
    },
  };
  return executor;
}

/** In-memory stand-in for the parent roadmap plan applier/reconciler. */
function roadmapStub() {
  const applied = [];
  const reconciled = [];
  return {
    applied,
    reconciled,
    applier: ({ roadmapPlan, parentId = null, runId }) => {
      applied.push({ title: roadmapPlan.title, parentId, runId });
      return { applied: true, roadmapId: `roadmap_${runId}`, planFingerprint: `plan_${runId}`, roadmapFingerprint: `roadmap_${runId}`, parentItemId: parentId, itemCount: roadmapPlan.milestones.length };
    },
    reconciler: ({ application, status, reason, runId }) => {
      reconciled.push({ roadmapId: application.roadmapId, status, reason, runId });
      return { reconciled: true, outcome: status === "succeeded" ? "completed" : "shelved", roadmapId: application.roadmapId };
    },
  };
}

function swarmConfig(overrides = {}) {
  return { enabled: true, limits: { ...DEFAULT_SWARM_LIMITS, ...(overrides.limits || {}) }, ...overrides, limits: { ...DEFAULT_SWARM_LIMITS, ...(overrides.limits || {}) } };
}

function makeService(cwd, { handler = null, roles = READ_ONLY_ROLES, config = {}, roadmap = null, clock = () => Date.now(), executor = null, candidateBuilder = null, patchService = null, postApplyTests = null, providerProbe = null, createWorktree = null, workspaces = null } = {}) {
  const stub = roadmap || roadmapStub();
  const service = new SwarmService({
    cwd,
    config: swarmConfig(config),
    roleRegistry: roleRegistry(roles),
    executor: executor || fakeExecutor(handler),
    clock,
    publish: () => {},
    roadmapApplier: stub.applier,
    roadmapReconciler: stub.reconciler,
    candidateBuilder,
    // One patch service stands in for every run's worktree.
    patchServiceFor: patchService ? () => patchService : null,
    postApplyTests,
    providerProbe,
    // Unless a test creates real run worktrees, an editing run's worktree is
    // the fixture directory itself.
    createWorktree: createWorktree || (() => ({ root: cwd, branch: "swarm/fixture", baseRevision: "0".repeat(40), uncommittedPaths: 0 })),
    workspaces,
  });
  return { service, executor: service.executor, roadmap: stub };
}

function baseInput(overrides = {}) {
  return {
    task: "Audit the recovery path and report the evidence",
    title: "Recovery audit",
    members: [
      { handle: "scout", roleId: "researcher", brief: "Collect the recovery evidence", groupIds: ["field"] },
      { handle: "critic", roleId: "reviewer", brief: "Review the evidence against the contract", groupIds: ["review"] },
    ],
    tasks: [
      { taskId: "task_collect", ownerHandle: "scout", scope: "Collect recovery evidence", acceptanceCriteria: ["Evidence packet registered"], expectedArtifacts: ["evidence_packet"], priority: 5 },
      { taskId: "task_review", ownerHandle: "critic", scope: "Review collected evidence", acceptanceCriteria: ["Review recorded"], dependencies: ["task_collect"], expectedArtifacts: ["evidence_packet"], priority: 1 },
    ],
    ...overrides,
  };
}

module.exports = { READ_ONLY_ROLES, MUTATION_ROLES, roleRegistry, fakeExecutor, roadmapStub, makeService, baseInput, swarmConfig, SwarmJournal };
