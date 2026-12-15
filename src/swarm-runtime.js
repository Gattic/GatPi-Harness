"use strict";

/**
 * Swarm runtime: the authoritative orchestration service.
 *
 * The service owns durable run state, scheduling and settlement. A model never
 * drives a transition: it proposes posts, tasks and plans through typed
 * operations, and this module validates them against the journal, the role
 * registry and the run's limits. Child attempts are delegated to an injected
 * executor (the SubagentService adapter in production, a deterministic fake in
 * tests), so the kernel can be exercised without a provider.
 */

const fs = require("node:fs");
const path = require("node:path");
const crypto = require("node:crypto");
const { SwarmJournal, processIdentity } = require("./swarm-journal");
const {
  SWARM_SCHEMA_VERSION,
  SWARM_PROJECTION_VERSION,
  DEFAULT_SWARM_LIMITS,
  providerBackoffDelay,
  IDLE_MEMBER_STATES,
  DISPOSITIONS,
  resolveSwarmConfig,
  resolveRunLimits,
  validateSwarmPlan,
  validateMemberSpec,
  validateTaskSpec,
  validatePostText,
  validatePostKind,
  validateActor,
  resolveRecipients,
  detectTaskCycles,
  sanitizePostText,
  normalizeTestCommands,
  newSwarmId,
  nowIso,
  sha256,
  clone,
  isTerminalRunState,
} = require("./swarm-contracts");
const { stateDigest, activeAttemptFor, consecutiveFailures } = require("./swarm-reducer");
const mutation = require("./swarm-mutation");
const scheduler = require("./swarm-scheduler");
const channel = require("./swarm-child-channel");
const { applyRoadmapPlan, reconcileRoadmapPlan } = require("./roadmap-plan-application");
const { projectSwarmRun, projectSwarmDetail } = require("./swarm-projection");
const { createRunWorktree } = require("./swarm-worktree");
const { FileApprovalStore, enforceToolCall, formatEnforcementDecision } = require("./policy-enforcement");
const { policyMode } = require("./policy-mode");
const { gatePolicy } = require("./acp-permission-gate");

class SwarmRuntimeError extends Error {
  constructor(code, message, details = null) {
    super(message);
    this.name = "SwarmRuntimeError";
    this.code = code;
    if (details) this.details = details;
  }
}

function runtimeError(code, message, details) {
  return new SwarmRuntimeError(code, message, details);
}

/**
 * Bounded receipts for the post-apply test commands that ran. Only a command
 * that did not pass keeps its output tail, and a tail that matches a credential
 * pattern is withheld.
 */
function testReceipts(testRun) {
  return (testRun?.tests || []).map((test) => {
    let outputTail = null;
    const tail = test.status === "passed" ? "" : sanitizePostText(test.outputTail).slice(-2000);
    if (tail) {
      try {
        outputTail = validatePostText(tail, { maxPostChars: 2000 });
      } catch (error) {
        if (error?.code !== "SWARM_POST_SECRET_SUSPECTED") throw error;
        outputTail = "(withheld: the output matched a credential pattern)";
      }
    }
    return { command: test.command, status: test.status, exitCode: test.exitCode, timedOut: test.timedOut, durationMs: test.durationMs, error: test.error || null, outputTail };
  });
}

/**
 * One runtime-authored post body from `lines`, bounded to the run's post limit.
 * A body that matches a credential pattern is replaced by `withheld`.
 */
/**
 * The worktree an editing run builds, applies and tests in. A run journaled
 * before runs owned a worktree has none and cannot apply.
 */
function runRoot(state) {
  const root = state.run.worktree?.root;
  if (!root) throw runtimeError("SWARM_RUN_WORKTREE_MISSING", `editing run ${state.runId} has no run worktree; it was created before editing runs owned one`);
  return root;
}

/** Correction rounds of one task that the runtime or a member requested, not an operator. */
function automaticCorrectionRounds(state, taskId) {
  return state.posts.filter((post) => post.kind === "correction_request" && post.taskId === taskId && post.authorKind !== "operator").length;
}

function boundedNote(limits, lines, withheld) {
  const note = sanitizePostText(lines.join("\n"));
  const bounded = note.length > limits.maxPostChars ? `${note.slice(0, limits.maxPostChars - 1)}…` : note;
  try {
    return validatePostText(bounded, { maxPostChars: limits.maxPostChars });
  } catch (error) {
    if (error?.code !== "SWARM_POST_SECRET_SUSPECTED") throw error;
    return withheld;
  }
}

/**
 * Refuse an operator control aimed at a run revision the client no longer holds.
 * Fleet sends the sequence and state it showed the person; a changed target must
 * be inspected again rather than acted on.
 */
function assertControlTarget(runId, state, { expectedSeq = null, expectedState = null, confirmation = null } = {}) {
  if (confirmation !== null && confirmation !== undefined && confirmation !== runId) {
    throw runtimeError("SWARM_CONFIRMATION_MISMATCH", `confirmation does not name run ${runId}`);
  }
  if (expectedSeq !== null && expectedSeq !== undefined) {
    if (!Number.isInteger(expectedSeq) || expectedSeq < 0) throw runtimeError("SWARM_STALE_TARGET", "expected sequence must be a non-negative integer", { currentSeq: state.seq });
    if (expectedSeq !== state.seq) throw runtimeError("SWARM_STALE_TARGET", `run ${runId} changed since it was reviewed (seq ${state.seq}, expected ${expectedSeq}); refresh before acting`, { currentSeq: state.seq, expectedSeq });
  }
  if (expectedState !== null && expectedState !== undefined && expectedState !== state.run.state) {
    throw runtimeError("SWARM_STALE_TARGET", `run ${runId} is ${state.run.state}, not ${expectedState}; refresh before acting`, { currentState: state.run.state, expectedState });
  }
}

class SwarmService {
  constructor({
    cwd = process.cwd(),
    config = null,
    roleRegistry = null,
    executor = null,
    clock = () => Date.now(),
    publish = () => {},
    roadmapApplier = applyRoadmapPlan,
    roadmapReconciler = reconcileRoadmapPlan,
    journalFactory = null,
    resolveAttempt = null,
    candidateBuilder = null,
    patchServiceFor = null,
    postApplyTests = null,
    providerProbe = null,
    createWorktree = createRunWorktree,
    workspaces = null,
    env = process.env,
  } = {}) {
    this.cwd = cwd;
    // Environment defaults stay authoritative for limits; an explicit config
    // overrides admission but its limits are validated and merged
    // over the full default set, so a partial config can never produce NaN
    // budget arithmetic in the scheduler.
    const defaults = resolveSwarmConfig(env);
    this.config = config
      ? Object.freeze({ ...defaults, ...config, limits: resolveRunLimits(config.limits || {}, defaults.limits) })
      : defaults;
    this.roleRegistry = roleRegistry;
    this.executor = executor;
    this.clock = clock;
    this.publish = typeof publish === "function" ? publish : () => {};
    this.roadmapApplier = roadmapApplier;
    this.roadmapReconciler = roadmapReconciler;
    this.journalFactory = journalFactory || ((runId) => new SwarmJournal({ cwd, runId }));
    this.resolveAttempt = resolveAttempt;
    this.candidateBuilder = candidateBuilder;
    // (root) => the verified patch service bound to one run's worktree.
    this.patchServiceFor = patchServiceFor;
    this.createWorktree = createWorktree;
    // The workspace manager whose member and candidate trees a settled run removes.
    this.workspaces = workspaces;
    this.postApplyTests = postApplyTests;
    // ({ runId, model }) => Promise<{ reachable, detail }>; without one, a run
    // blocked on its provider is re-admitted once its backoff has passed.
    this.providerProbe = providerProbe;
    this.runs = new Map();
    this.listeners = new Set();
    this.closed = false;
  }

  get enabled() {
    return this.config.enabled === true;
  }

  subscribe(listener) {
    if (typeof listener !== "function") throw runtimeError("SWARM_SUBSCRIBER_INVALID", "swarm subscriber must be a function");
    this.listeners.add(listener);
    return () => this.listeners.delete(listener);
  }

  emit(runId, event = null) {
    if (this.closed) return;
    let projection = null;
    try {
      projection = this.projection(runId);
    } catch {
      projection = null;
    }
    for (const listener of this.listeners) {
      try {
        listener({ runId, projection, event });
      } catch {
        // A subscriber cannot break a run.
      }
    }
    try {
      this.publish(projection);
    } catch {
      // Publication is observability; it must never fail a transition.
    }
  }

  entry(runId) {
    let entry = this.runs.get(runId);
    if (!entry) {
      entry = { runId, journal: this.journalFactory(runId), pumping: null, controllers: new Map(), watchdogTimer: null, lastWatchdog: null, wakeTimer: null, providerTimer: null, providerFailures: 0 };
      this.runs.set(runId, entry);
    }
    return entry;
  }

  journal(runId) {
    return this.entry(runId).journal;
  }

  controlDir(runId) {
    return path.join(this.cwd, ".pi", "swarm", "runs", runId, "control");
  }

  assertEnabled() {
    if (!this.enabled) throw runtimeError("SWARM_DISABLED", "swarm orchestration is disabled (set PI_SWARM_ENABLED=1 to admit new runs)");
  }

  /**
   * A closed service never pumps again, so admitting work into it would leave a
   * run `running` under a live owner with nothing driving it.
   */
  assertOpen() {
    if (this.closed) throw runtimeError("SWARM_SERVICE_CLOSED", "swarm orchestration was closed with its parent session and cannot drive runs");
  }

  assertExecutor() {
    if (!this.executor || typeof this.executor.executeAttempt !== "function") {
      throw runtimeError("SWARM_EXECUTOR_UNAVAILABLE", "swarm orchestration requires a subagent executor; no run was started");
    }
  }

  roleContractFor(roleId) {
    if (!this.roleRegistry) throw runtimeError("SWARM_ROLE_REGISTRY_UNAVAILABLE", "swarm orchestration requires the registered role runtime");
    try {
      return this.roleRegistry.resolve(roleId);
    } catch (error) {
      throw runtimeError("SWARM_ROLE_UNKNOWN", `swarm member role is not registered: ${roleId}`);
    }
  }

  /**
   * A read-only run never changes files, so it refuses any mutation-capable
   * role instead of silently dropping that member's edits.
   */
  assertReadOnlyMembership(members) {
    const mutating = [];
    for (const member of members) {
      const contract = this.roleContractFor(member.roleId);
      if (contract.mutationPolicy !== "forbidden") mutating.push({ handle: member.handle, roleId: contract.roleId, mutationPolicy: contract.mutationPolicy });
      if (contract.workspacePolicy === "handler-only") throw runtimeError("SWARM_ROLE_NOT_SIDE_CAR", `role ${contract.roleId} is handler-only and cannot join a swarm`);
    }
    if (mutating.length) {
      throw runtimeError("SWARM_READ_ONLY_MUTATING_MEMBER", `a read-only run cannot include members that change files (${mutating.map((member) => `@${member.handle}`).join(", ")}), so no run was started; create an editing run instead`, { mutating });
    }
  }

  /** Create a durable read-only or isolated editing swarm run and return its public projection. */
  create(input = {}, options = {}) {
    this.assertEnabled();
    this.assertOpen();
    const task = sanitizePostText(input.task);
    if (!task) throw runtimeError("SWARM_TASK_REQUIRED", "a swarm run requires a bounded task");
    if (task.length > 4000) throw runtimeError("SWARM_TASK_TOO_LARGE", "swarm task exceeds 4000 characters");
    const limits = resolveRunLimits(input.limits || {}, this.config.limits || DEFAULT_SWARM_LIMITS);
    const plan = validateSwarmPlan(input.plan || { title: task.slice(0, 120), milestones: [{ title: "Deliver the declared scope", goals: [task.slice(0, 400)] }] });
    const roleIds = this.roleRegistry ? this.roleRegistry.list().map((role) => role.roleId) : [];
    const memberSpecs = (input.members || []).map((member) => validateMemberSpec(member, { roleIds }));
    if (!memberSpecs.length) throw runtimeError("SWARM_MEMBERS_REQUIRED", "a swarm run requires at least one member");
    if (memberSpecs.length > limits.maxMembers) throw runtimeError("SWARM_MEMBER_LIMIT", `swarm run exceeds ${limits.maxMembers} members`);
    const handles = new Set();
    for (const spec of memberSpecs) {
      if (handles.has(spec.handle)) throw runtimeError("SWARM_HANDLE_DUPLICATE", `duplicate swarm member handle: ${spec.handle}`);
      handles.add(spec.handle);
    }
    const memberIds = memberSpecs.map(() => newSwarmId("member"));
    const memberIdByHandle = new Map(memberSpecs.map((spec, index) => [spec.handle, memberIds[index]]));
    const taskSpecs = (input.tasks || []).map((taskInput) => ({
      ...validateTaskSpec({ ...taskInput, ownerMemberId: memberIdByHandle.get(String(taskInput.ownerHandle || "").replace(/^@/, "")) || taskInput.ownerMemberId }, { memberIds }),
      ownerHandle: String(taskInput.ownerHandle || "").replace(/^@/, ""),
    }));
    const cycles = detectTaskCycles(taskSpecs);
    if (cycles.length) throw runtimeError("SWARM_TASK_CYCLE", `swarm task dependencies contain a cycle: ${cycles.map((cycle) => cycle.join(" -> ")).join("; ")}`);
    for (const spec of taskSpecs) {
      for (const dependency of spec.dependencies) if (!taskSpecs.some((task) => task.taskId === dependency)) throw runtimeError("SWARM_TASK_DEPENDENCY_UNKNOWN", `task ${spec.taskId} depends on an unknown task: ${dependency}`);
    }
    const mutationMode = input.mutation === "isolated" ? "isolated" : "read-only";
    if (mutationMode === "isolated") {
      for (const spec of memberSpecs) {
        if (this.roleContractFor(spec.roleId).workspacePolicy === "handler-only") throw runtimeError("SWARM_ROLE_NOT_SIDE_CAR", `role ${spec.roleId} is handler-only and cannot join a swarm`);
      }
      mutation.assertMutationAdmission({
        input,
        members: memberSpecs,
        tasks: taskSpecs,
        contractFor: (roleId) => this.roleContractFor(roleId),
        candidateBuilder: this.candidateBuilder,
        patchServiceFor: this.patchServiceFor,
        postApplyTests: this.postApplyTests,
      });
    } else {
      this.assertReadOnlyMembership(memberSpecs);
    }
    if (options.defer !== true) this.assertExecutor();

    const runId = newSwarmId("swarm");
    // An editing run works, applies and tests in its own worktree, never in the
    // session checkout.
    const worktree = mutationMode === "isolated" ? this.createWorktree({ cwd: this.cwd, runId, task }) : null;
    const journal = this.journal(runId);

    journal.createManifest({ task, title: String(input.title || task).slice(0, 240), parentSessionId: input.parentSessionId || null, parentBranchId: input.parentBranchId || null, mutation: mutationMode, limits });
    const ownership = journal.acquireOwner({ reason: "run-create" });
    if (!ownership.owned) throw runtimeError("SWARM_RUN_OWNED", `swarm run could not be created: ${ownership.reason}`);
    const actor = validateActor({ kind: "operator", id: String(input.operatorId || input.parentSessionId || "operator") });

    journal.append({ type: "owner.acquired", actor, payload: { epoch: ownership.epoch, pid: processIdentity().pid, reason: "run-create" }, idempotencyKey: `${runId}:owner:${ownership.epoch}` });
    journal.append({
      type: "run.created",
      actor,
      payload: { task, title: String(input.title || task).slice(0, 240), limits, mutation: mutationMode, parentSessionId: input.parentSessionId || null, parentBranchId: input.parentBranchId || null, ...(worktree ? { worktree } : {}) },
      idempotencyKey: `${runId}:created`,
    });
    memberSpecs.forEach((spec, index) => {
      const contract = this.roleContractFor(spec.roleId);
      journal.append({
        type: "member.registered",
        actor,
        payload: {
          memberId: memberIds[index],
          handle: spec.handle,
          roleId: contract.roleId,
          roleRevision: require("./role-contracts").roleRevisionHash(contract),
          brief: spec.brief,
          groupIds: spec.groupIds,
          requestedModel: spec.requestedModel,
          requestedThinkingLevel: spec.requestedThinkingLevel,
        },
        idempotencyKey: `${runId}:member:${memberIds[index]}`,
      });
    });
    journal.append({ type: "run.plan_proposed", actor, payload: { revision: 1, title: plan.title, milestones: plan.milestones }, idempotencyKey: `${runId}:plan:1` });
    const roadmapBinding = input.bindRoadmap === true ? this.applyRoadmapBinding({ runId, journal, plan, actor, parentRoadmapId: input.roadmapParentId || null }) : null;
    journal.append({ type: "run.plan_approved", actor, payload: { revision: 1, roadmapBinding }, idempotencyKey: `${runId}:plan-approved:1` });
    for (const spec of taskSpecs) {
      journal.append({
        type: "task.assigned",
        actor,
        payload: clone(spec),
        idempotencyKey: `${runId}:task:${spec.taskId}:${spec.revision}`,
      });
    }
    journal.writeSnapshot();
    this.emit(runId, { kind: "run.created" });
    if (options.defer !== true) this.schedulePump(runId);
    return this.projection(runId);
  }

  applyRoadmapBinding({ runId, journal, plan, actor, parentRoadmapId }) {
    if (typeof this.roadmapApplier !== "function") throw runtimeError("SWARM_ROADMAP_APPLIER_MISSING", "the parent roadmap plan applier is unavailable");
    const application = this.roadmapApplier({ cwd: this.cwd, roadmapPlan: plan, parentId: parentRoadmapId, runId });
    if (application?.applied !== true) throw runtimeError("SWARM_ROADMAP_APPLICATION_FAILED", "the parent roadmap plan application did not confirm success");
    return {
      applied: true,
      roadmapId: application.roadmapId,
      planFingerprint: application.planFingerprint,
      roadmapFingerprint: application.roadmapFingerprint,
      parentRoadmapId: application.parentRoadmapId || null,
      parentItemId: application.parentItemId || null,
      itemCount: application.itemCount || null,
      appliedAt: nowIso(),
      source: "swarm-planner-plan",
    };
  }

  /** Propose a plan revision. Any revision must be approved again before activation. */
  proposePlan({ runId, plan, actor = { kind: "operator", id: "operator" }, revision = null } = {}) {
    const journal = this.ownedJournal(runId);
    const state = journal.state();
    if (isTerminalRunState(state.run.state)) throw runtimeError("SWARM_RUN_TERMINAL", `run ${runId} is ${state.run.state}`);
    const validated = validateSwarmPlan(plan);
    const nextRevision = Number(revision || state.run.planRevision + 1);
    journal.append({
      type: "run.plan_proposed",
      actor: validateActor(actor),
      payload: { revision: nextRevision, title: validated.title, milestones: validated.milestones },
      idempotencyKey: `${runId}:plan:${nextRevision}`,
    });
    journal.writeSnapshot();
    this.emit(runId, { kind: "plan.proposed" });
    return this.projection(runId);
  }

  approvePlan({ runId, actor = { kind: "operator", id: "operator" }, bindRoadmap = false, parentRoadmapId = null } = {}) {
    const journal = this.ownedJournal(runId);
    const state = journal.state();
    if (isTerminalRunState(state.run.state)) throw runtimeError("SWARM_RUN_TERMINAL", `run ${runId} is ${state.run.state}`);
    if (!state.run.planRevision) throw runtimeError("SWARM_PLAN_REQUIRED", `run ${runId} has no plan to approve`);
    if (state.run.planApproved && !bindRoadmap) return this.projection(runId);
    const plan = { title: state.run.planTitle, milestones: state.run.planMilestones };
    const roadmapBinding = bindRoadmap ? this.applyRoadmapBinding({ runId, journal, plan, actor, parentRoadmapId }) : null;
    journal.append({ type: "run.plan_approved", actor: validateActor(actor), payload: { revision: state.run.planRevision, roadmapBinding }, idempotencyKey: `${runId}:plan-approved:${state.run.planRevision}:${roadmapBinding ? sha256(roadmapBinding).slice(0, 12) : "none"}` });
    journal.writeSnapshot();
    this.emit(runId, { kind: "plan.approved" });
    this.schedulePump(runId);
    return this.projection(runId);
  }

  /** Assign or revise one task. Cycles are refused before the graph revision lands. */
  assign({ runId, task, actor = { kind: "operator", id: "operator" } } = {}) {
    const journal = this.ownedJournal(runId);
    const state = journal.state();
    if (isTerminalRunState(state.run.state)) throw runtimeError("SWARM_RUN_TERMINAL", `run ${runId} is ${state.run.state}`);
    const memberIds = Object.keys(state.members);
    const ownerMemberId = task.ownerMemberId || state.handles[String(task.ownerHandle || "").replace(/^@/, "")];
    if (!ownerMemberId) throw runtimeError("SWARM_TASK_OWNER_UNKNOWN", "task owner is not a run member");
    const existing = state.tasks[String(task.taskId || "")];
    const spec = validateTaskSpec({ ...task, ownerMemberId, revision: existing ? existing.revision + 1 : 1, correctionOf: existing?.correctionOf || task.correctionOf || null }, { memberIds });
    const nextTasks = { ...state.tasks, [spec.taskId]: spec };
    const cycles = detectTaskCycles(Object.values(nextTasks));
    if (cycles.length) throw runtimeError("SWARM_TASK_CYCLE", `task revision introduces a dependency cycle: ${cycles.map((cycle) => cycle.join(" -> ")).join("; ")}`);
    for (const dependency of spec.dependencies) if (!nextTasks[dependency]) throw runtimeError("SWARM_TASK_DEPENDENCY_UNKNOWN", `task ${spec.taskId} depends on an unknown task: ${dependency}`);
    journal.append({ type: existing ? "task.revised" : "task.assigned", actor: validateActor(actor), payload: clone(spec), idempotencyKey: `${runId}:task:${spec.taskId}:${spec.revision}` });
    journal.writeSnapshot();
    this.emit(runId, { kind: existing ? "task.revised" : "task.assigned" });
    this.schedulePump(runId);
    return this.projection(runId);
  }

  ownedJournal(runId) {
    this.assertOpen();
    const journal = this.journal(runId);
    if (journal.ownerEpoch == null) {
      const ownership = journal.acquireOwner({ reason: "resume-ownership" });
      if (!ownership.owned) throw runtimeError("SWARM_RUN_NOT_OWNED", `swarm run ${runId} is owned elsewhere: ${ownership.reason}`, { ownership });
    }
    return journal;
  }

  /** Accept one board post. Content is stored privately; only metadata is public. */
  post({ runId, author = { kind: "operator", id: "operator" }, recipients, kind, text, taskId = null, correlationId = null, causationId = null, idempotencyKey = null, expectedSeq = null, expectedState = null, confirmation = null } = {}) {
    const journal = this.ownedJournal(runId);
    const state = journal.state();
    assertControlTarget(runId, state, { expectedSeq, expectedState, confirmation });
    if (!["planning", "running", "paused", "blocked"].includes(state.run.state)) throw runtimeError("SWARM_RUN_NOT_POSTABLE", `run ${runId} is ${state.run.state}; the board is closed`);
    const actor = validateActor(author);
    if (actor.kind === "member" && !state.members[actor.id]) throw runtimeError("SWARM_POST_AUTHOR_UNKNOWN", `post author is not a run member: ${actor.id}`);
    if (actor.kind === "member") {
      const attempt = activeAttemptFor(state, actor.id);
      if (!attempt) throw runtimeError("SWARM_POST_NOT_ACTIVE", `member ${actor.id} has no active activation`);
    }
    const limits = state.run.limits || DEFAULT_SWARM_LIMITS;
    const validatedKind = validatePostKind(kind);
    if (idempotencyKey) {
      const existing = state.posts.find((post) => post.idempotencyKey === idempotencyKey);
      if (existing) return { deduped: true, postId: existing.postId, seq: existing.seq, recipientIds: clone(existing.recipientIds) };
    }
    const body = validatePostText(text, { maxPostChars: limits.maxPostChars });
    const recipientIds = resolveRecipients({ recipients, members: Object.values(state.members), authorMemberId: actor.kind === "member" ? actor.id : null });
    if (taskId && !state.tasks[taskId]) throw runtimeError("SWARM_TASK_UNKNOWN", `post references an unknown task: ${taskId}`);
    const postId = newSwarmId("post");
    const contentId = newSwarmId("content");
    const stored = journal.writeContent({ contentId, body });
    const result = journal.append({
      type: "post.accepted",
      actor,
      payload: {
        postId,
        authorId: actor.id,
        authorKind: actor.kind,
        recipientIds,
        kind: validatedKind,
        taskId,
        taskRevision: taskId ? state.tasks[taskId].revision : null,
        correlationId,
        causationId,
        contentRef: contentId,
        contentSha256: stored.digest,
        bodyChars: stored.chars,
        idempotencyKey: idempotencyKey || `${runId}:post:${postId}`,
      },
      idempotencyKey: idempotencyKey || `${runId}:post:${postId}`,
    });
    journal.writeSnapshot();
    this.emit(runId, { kind: "post.accepted", postId });
    this.schedulePump(runId);
    return { deduped: result.deduped, postId, seq: result.event?.seq ?? null, recipientIds };
  }

  /**
   * Read and validate the child mailbox for one attempt. Records are accepted
   * only when their capability token hashes to the attempt the parent launched;
   * everything else is quarantined, never silently dropped.
   */
  ingestInbound(runId, attemptId, { journal = this.journal(runId) } = {}) {
    const state = journal.state();
    const attempt = state.attempts[attemptId];
    if (!attempt) return { accepted: 0, rejected: 0, quarantined: 0 };
    const controlDir = this.controlDir(runId);
    const limits = state.run.limits || DEFAULT_SWARM_LIMITS;
    let accepted = 0;
    let rejected = 0;
    let quarantined = 0;
    for (const file of channel.listInbound(controlDir)) {
      let record;
      try {
        record = channel.readInbound(file);
      } catch {
        channel.quarantineInbound(file, controlDir, "unreadable");
        quarantined += 1;
        continue;
      }
      if (record.runId !== runId) {
        channel.quarantineInbound(file, controlDir, "run-mismatch");
        quarantined += 1;
        continue;
      }
      if (record.attemptId !== attemptId) {
        const sibling = record.attemptId ? state.attempts[record.attemptId] : null;
        // A concurrent sibling's record belongs to that attempt's own ingest;
        // removing it here would silently drop a live member's post.
        if (sibling && ["reserved", "launched"].includes(sibling.status)) continue;
        channel.quarantineInbound(file, controlDir, "attempt-mismatch");
        quarantined += 1;
        continue;
      }
      if (record.memberId !== attempt.memberId || sha256(record.token) !== attempt.tokenSha256) {
        channel.quarantineInbound(file, controlDir, "attempt-mismatch");
        quarantined += 1;
        continue;
      }
      try {
        const body = validatePostText(record.post?.text, { maxPostChars: limits.maxPostChars });
        const kind = validatePostKind(record.post?.kind);
        const recipientIds = resolveRecipients({ recipients: record.post?.recipients, members: Object.values(state.members), authorMemberId: attempt.memberId });
        const taskId = record.post?.taskId && state.tasks[record.post.taskId] ? record.post.taskId : null;
        const contentId = newSwarmId("content");
        const stored = journal.writeContent({ contentId, body });
        const postId = newSwarmId("post");
        journal.append({
          type: "post.accepted",
          actor: { kind: "member", id: attempt.memberId },
          payload: {
            postId,
            authorId: attempt.memberId,
            authorKind: "member",
            recipientIds,
            kind,
            taskId,
            taskRevision: taskId ? state.tasks[taskId].revision : null,
            correlationId: record.post?.correlationId || null,
            causationId: attemptId,
            contentRef: contentId,
            contentSha256: stored.digest,
            bodyChars: stored.chars,
            idempotencyKey: `${runId}:post:${postId}`,
          },
          idempotencyKey: `${runId}:post:${postId}`,
        });
        accepted += 1;
        fs.rmSync(file, { force: true });
      } catch (error) {
        channel.quarantineInbound(file, controlDir, error?.code || "invalid-post");
        rejected += 1;
      }
    }
    return { accepted, rejected, quarantined };
  }

  /** Bounded delivery packet written for one attempt before launch. */
  buildDeliveryPacket(state, member, attemptId, activation, journal) {
    const task = activation.taskId ? state.tasks[activation.taskId] : null;
    const posts = (activation.deliveredPostIds || [])
      .map((postId) => state.posts.find((post) => post.postId === postId))
      .filter(Boolean)
      .map((post) => {
        let body = null;
        try {
          body = journal.readContent(post.contentRef)?.body ?? null;
        } catch {
          body = null;
        }
        return {
          postId: post.postId,
          seq: post.seq,
          kind: post.kind,
          authorId: post.authorId,
          authorHandle: state.members[post.authorId]?.handle || (post.authorKind === "operator" ? "operator" : post.authorId),
          taskId: post.taskId,
          taskRevision: post.taskRevision,
          correlationId: post.correlationId,
          body,
        };
      });
    const inputs = (activation.inputArtifactIds || [])
      .map((artifactId) => state.artifacts[artifactId])
      .filter(Boolean)
      .map((artifact) => ({
        taskId: artifact.taskId,
        artifactId: artifact.artifactId,
        digest: artifact.digest,
        producerHandle: state.members[state.attempts[artifact.producerAttemptId]?.memberId]?.handle || null,
        summary: artifact.payload.summary || "",
        roadmapPlan: clone(artifact.payload.roadmapPlan || null),
        findings: clone(artifact.payload.findings || []),
        evidence: clone(artifact.payload.evidence || []),
      }));
    const limits = state.run.limits || DEFAULT_SWARM_LIMITS;
    return {
      schemaVersion: channel.CHANNEL_SCHEMA_VERSION,
      runId: state.runId,
      memberId: member.memberId,
      attemptId,
      generatedAt: nowIso(),
      runState: state.run.state,
      runTask: state.run.task,
      brief: member.brief,
      roleId: member.roleId,
      roleRevision: member.roleRevision,
      task: task
        ? {
            taskId: task.taskId,
            revision: task.revision,
            scope: task.scope,
            acceptanceCriteria: clone(task.acceptanceCriteria),
            expectedArtifacts: clone(task.expectedArtifacts),
            dependencies: clone(task.dependencies),
          }
        : null,
      inputs,
      // The roster the parent resolves this attempt's posts against at ingest;
      // swarm_post resolves against it too, so a bad recipient fails the call.
      members: Object.values(state.members).map((peer) => ({ memberId: peer.memberId, handle: peer.handle, groupIds: clone(peer.groupIds || []) })),
      posts,
      postsTruncated: activation.deliveryTruncated === true,
      wakeReason: activation.wakeReason || null,
      limits: { maxPostChars: limits.maxPostChars, maxDeliveryPosts: limits.maxDeliveryPosts, maxDeliveryBytes: limits.maxDeliveryBytes },
    };
  }

  continuityFor(state, member) {
    const attempts = Object.values(state.attempts).filter((attempt) => attempt.memberId === member.memberId && attempt.status === "settled");
    const prior = attempts.sort((left, right) => (right.settledSeq || 0) - (left.settledSeq || 0))[0] || null;
    return prior ? { mode: "linked-continuation", predecessorAttemptId: prior.attemptId } : { mode: "context-packet", predecessorAttemptId: null };
  }

  /** Launch every scheduled activation and await their settlements. */
  async launchBatch(runId, activations) {
    const entry = this.entry(runId);
    const journal = entry.journal;
    const controlDir = channel.ensureSwarmControlDirs(this.controlDir(runId));
    const limits = journal.state().run.limits || DEFAULT_SWARM_LIMITS;
    const settled = await Promise.all(activations.map(async (activation) => {
      const state = journal.state();
      const member = state.members[activation.memberId];
      if (!member) return { attemptId: null, skipped: "member-unknown" };
      const continuity = this.continuityFor(state, member);
      const attemptId = newSwarmId("attempt");
      const token = crypto.randomBytes(32).toString("hex");
      const tokenSha256 = sha256(token);
      journal.append({
        type: "attempt.reserved",
        actor: { kind: "system", id: "swarm-runtime" },
        payload: {
          attemptId,
          memberId: member.memberId,
          taskId: activation.taskId,
          taskRevision: activation.taskId ? state.tasks[activation.taskId].revision : null,
          leaseEpoch: journal.ownerEpoch,
          continuityMode: continuity.mode,
          predecessorAttemptId: continuity.predecessorAttemptId,
          deliveredSeqs: activation.deliveredSeqs,
          deliveredPostIds: activation.deliveredPostIds,
          inputArtifactIds: activation.inputArtifactIds || [],
          tokenSha256,
          wakeReason: activation.wakeReason,
        },
        idempotencyKey: `${runId}:reserve:${attemptId}`,
      });
      const reservedState = journal.state();
      const packet = this.buildDeliveryPacket(reservedState, member, attemptId, activation, journal);
      channel.writeDelivered(controlDir, attemptId, packet);
      const controller = new AbortController();
      entry.controllers.set(attemptId, controller);
      let launched = false;
      const acknowledgeLaunch = (info = {}) => {
        if (launched) return;
        launched = true;
        journal.append({
          type: "attempt.launched",
          actor: { kind: "system", id: "swarm-runtime" },
          payload: {
            attemptId,
            subagentId: info.subagentId || null,
            receiptId: info.receiptId || null,
            continuityMode: info.continuityMode || continuity.mode,
          },
          idempotencyKey: `${runId}:launched:${attemptId}`,
        });
        const deliveredSeqs = activation.deliveredSeqs || [];
        if (deliveredSeqs.length) {
          journal.append({
            type: "post.delivered",
            actor: { kind: "system", id: "swarm-runtime" },
            payload: { memberId: member.memberId, attemptId, postIds: activation.deliveredPostIds || [], throughSeq: deliveredSeqs.reduce((max, seq) => Math.max(max, Number(seq)), 0) },
            idempotencyKey: `${runId}:delivered:${attemptId}`,
          });
        }
      };
      try {
        const raw = await this.executor.executeAttempt({
          runId,
          state: reservedState,
          member,
          attempt: reservedState.attempts[attemptId],
          task: packet.task,
          packet,
          limits,
          signal: controller.signal,
          token,
          controlDir,
          onLaunched: acknowledgeLaunch,
        });
        acknowledgeLaunch(raw);
        const ingested = this.ingestInbound(runId, attemptId, { journal });
        return { attemptId, memberId: member.memberId, raw, ingested };
      } catch (error) {
        acknowledgeLaunch({});
        const ingested = this.ingestInbound(runId, attemptId, { journal });
        return { attemptId, memberId: member.memberId, error, ingested };
      } finally {
        entry.controllers.delete(attemptId);
      }
    }));
    return settled;
  }

  /** Normalize an executor outcome into a settlement the reducer accepts. */
  normalizeSettlement(settlement) {
    const raw = settlement?.raw || {};
    const error = settlement?.error || null;
    let resultStatus = raw.resultStatus || raw.status;
    if (!["succeeded", "failed", "cancelled", "timed_out"].includes(resultStatus)) {
      if (error) {
        if (settlement?.cancelled === true || error.name === "AbortError") resultStatus = "cancelled";
        else if (/TIMEOUT|QUEUE_WAIT|WALL_CLOCK/.test(String(error.code || ""))) resultStatus = "timed_out";
        else resultStatus = "failed";
      } else resultStatus = "failed";
    }
    const yieldDisposition = settlement?.yieldRecord?.disposition || (DISPOSITIONS.includes(raw.disposition) ? raw.disposition : null);
    const disposition = yieldDisposition || (resultStatus === "succeeded" ? "completed" : null);
    const providerFailure = resultStatus === "failed" && raw.providerFailure?.failureClass ? { failureClass: raw.providerFailure.failureClass, model: raw.providerFailure.model || null } : null;
    return {
      attemptId: settlement?.attemptId || null,
      memberId: settlement?.memberId || null,
      resultStatus,
      disposition,
      reason: error?.code || raw.reason || (yieldDisposition ? `yield-${yieldDisposition}` : null),
      detail: error?.message || raw.detail || null,
      providerFailure,
      subagentId: raw.subagentId || null,
      receiptId: raw.receiptId || null,
      continuityMode: raw.continuityMode || null,
      usage: raw.usage || null,
      artifacts: Array.isArray(raw.artifacts) ? raw.artifacts : [],
      verification: raw.verification || null,
      cancelled: settlement?.cancelled === true,
    };
  }

  /** Apply one settled attempt: posts are already ingested, this records the outcome. */
  applySettlement(runId, settlement) {
    const journal = this.journal(runId);
    const state = journal.state();
    const attempt = state.attempts[settlement.attemptId];
    if (!attempt || !["reserved", "launched"].includes(attempt.status)) return null;
    const controlDir = this.controlDir(runId);
    const yieldRecord = channel.readSwarmYield(controlDir, attempt.attemptId);
    const normalized = this.normalizeSettlement({ ...settlement, yieldRecord });
    const providerBlocked = journal.appendAtomically(() => this.appendSettlement(runId, journal, attempt, normalized));
    const entry = this.entry(runId);
    if (normalized.resultStatus === "succeeded") entry.providerFailures = 0;
    else if (providerBlocked) entry.providerFailures += 1;
    if (yieldRecord) channel.removeSwarmYield(controlDir, attempt.attemptId);
    return normalized;
  }

  appendSettlement(runId, journal, attempt, normalized) {
    // An unreachable or limited provider blocks the run rather than failing the
    // member; any other failed model request is retried after a backoff.
    const state = journal.state();
    const failureClass = normalized.providerFailure?.failureClass || null;
    const providerUnavailable = failureClass === "provider-unreachable" || failureClass === "provider-limit" ? normalized.providerFailure : null;
    const retryAfter = failureClass === "provider-error"
      ? new Date(this.clock() + providerBackoffDelay(state.run.limits, consecutiveFailures(state, attempt.memberId) + 1)).toISOString()
      : null;
    journal.append({
      type: "attempt.settled",
      actor: { kind: "system", id: "swarm-runtime" },
      payload: {
        attemptId: attempt.attemptId,
        resultStatus: normalized.resultStatus,
        disposition: normalized.disposition,
        reason: normalized.reason,
        subagentId: normalized.subagentId,
        receiptId: normalized.receiptId,
        continuityMode: normalized.continuityMode,
        usage: normalized.usage,
        ...(providerUnavailable ? { providerUnavailable } : {}),
        ...(retryAfter ? { retryAfter } : {}),
      },
      idempotencyKey: `${runId}:settled:${attempt.attemptId}`,
    });
    const providerBlocked = providerUnavailable && !isTerminalRunState(state.run.state) && state.run.state !== "cancelling";
    if (providerBlocked) {
      // The `recovery` prefix lets the probe's resume, or an operator's,
      // re-admit the members this block holds.
      journal.append({
        type: "run.blocked",
        actor: { kind: "system", id: "swarm-runtime" },
        payload: { reason: `recovery-provider-unavailable:${providerUnavailable.failureClass}:${providerUnavailable.model || "unknown-model"}`, code: normalized.reason, detail: String(normalized.detail || "").slice(0, 600), provider: providerUnavailable },
        idempotencyKey: `${runId}:blocked:provider:${attempt.attemptId}`,
      });
    }
    for (const artifact of normalized.artifacts) this.registerArtifact(runId, { ...artifact, producerAttemptId: attempt.attemptId, taskId: artifact.taskId || attempt.taskId }, journal);
    // A member that asked a question has not reached a verdict yet.
    if (normalized.verification && normalized.disposition !== "needs_input") {
      const settledState = journal.state();
      const task = attempt.taskId ? settledState.tasks[attempt.taskId] : null;
      const owner = task ? settledState.members[task.ownerMemberId] : null;
      const verifier = Boolean(task && owner && (task.expectedArtifacts || []).includes("verification_receipt") && this.roleContractFor(owner.roleId).mutationPolicy === "isolated-only");
      if (verifier) {
        const verificationId = this.recordCandidateVerification(runId, attempt, task, normalized.verification, journal);
        const recorded = journal.state().verifications[verificationId];
        // Only the verifier's own failed verdict goes back to the producers; a
        // verdict the runtime refused (another digest, a producer reviewing
        // itself) says nothing the producers could fix.
        if (normalized.verification.outcome === "failed" && recorded?.outcome === "failed" && recorded.candidateDigest) this.returnFailedVerdict(runId, attempt, journal);
      } else this.recordVerification(runId, { ...normalized.verification, verifierAttemptId: attempt.attemptId }, journal);
    }
    this.noticeRetry(runId, attempt, normalized, journal);
    return providerBlocked;
  }

  /**
   * Tell a member that is about to be retried why its last attempt failed, so the
   * retry can avoid the same failure instead of repeating it blind.
   */
  noticeRetry(runId, attempt, normalized, journal) {
    if (normalized.resultStatus !== "failed") return null;
    // A blocked provider is not the member's failure; it resumes the same task.
    const failureClass = normalized.providerFailure?.failureClass;
    if (failureClass === "provider-unreachable" || failureClass === "provider-limit") return null;
    const state = journal.state();
    const member = state.members[attempt.memberId];
    if (member?.status !== "runnable") return null;
    const retry = consecutiveFailures(state, member.memberId);
    const limit = Number(state.run.limits?.maxAttemptRetries || 0);
    const cause = [normalized.reason, normalized.detail].filter(Boolean).join(": ") || "the attempt failed";
    return this.appendPost(runId, journal, {
      actor: { kind: "system", id: "swarm-runtime" },
      recipientIds: [member.memberId],
      kind: "system_notice",
      taskId: attempt.taskId || null,
      text: `Your previous attempt failed (${cause.slice(0, 1200)}). This is automatic retry ${retry} of ${limit}: do the task again and finish with one valid submit_role_result.`,
    });
  }

  /**
   * Return the verifier's failed verdict on the current candidate. A verdict
   * with a plan finding goes to the plan's author, whose revised plan the
   * producers then implement (`reviseStaleProducers`); any other failed verdict
   * goes to the producers.
   */
  returnFailedVerdict(runId, verifierAttempt, journal) {
    const state = journal.state();
    if (!state.candidate || state.candidate.invalidatedSeq) return [];
    const actor = { kind: "member", id: verifierAttempt.memberId };
    const planTaskIds = this.planTaskIds(state);
    const planFinding = (this.verdictPacket(state, verifierAttempt)?.payload?.findings || []).some((finding) => finding?.scope === "plan");
    if (planFinding && planTaskIds.length) {
      const note = this.verdictNote(state, verifierAttempt, state.candidate, "The plan cannot be implemented as written: revise it to resolve every plan finding below. The producers then implement your revised plan.");
      return this.returnCorrections(runId, journal, { actor, note, taskIds: planTaskIds, boundTaskIds: [...planTaskIds, ...this.candidateProducerTaskIds(state)] });
    }
    const note = this.verdictNote(state, verifierAttempt, state.candidate, "Fix every point below; your workspace starts from your previous patch.");
    return this.returnToProducers(runId, journal, { actor, note });
  }

  /**
   * Send a failure of the current candidate back to the producers whose patches
   * it integrates. Each producer task is revised with the note posted to its
   * owner as a correction request, and the owner's next attempt starts from its
   * own previous patch.
   */
  returnToProducers(runId, journal, { actor, note }) {
    const taskIds = this.candidateProducerTaskIds(journal.state());
    return this.returnCorrections(runId, journal, { actor, note, taskIds, boundTaskIds: taskIds });
  }

  /**
   * Revise each task with the note posted to its owner as a correction request.
   * The automatic rounds are bounded per task, counting every correction the
   * runtime or a member requested; once any bounded task reached the bound the
   * run settles on the failure instead.
   */
  returnCorrections(runId, journal, { actor, note, taskIds, boundTaskIds }) {
    const state = journal.state();
    if (!state.candidate || state.candidate.invalidatedSeq || !taskIds.length) return [];
    const limit = Number(state.run.limits?.maxAutoCorrections || 0);
    if (boundTaskIds.some((taskId) => automaticCorrectionRounds(state, taskId) >= limit)) return [];
    return taskIds.map((taskId) => this.appendCorrection(journal, { runId, taskId, note, actor }).taskId);
  }

  /** The producer tasks whose patches the current candidate integrates. */
  candidateProducerTaskIds(state) {
    return [...new Set((state.candidate?.artifactIds || []).map((artifactId) => state.artifacts[artifactId]?.taskId).filter(Boolean))];
  }

  /** The prerequisites of producer tasks that are not producer tasks: the plan the producers implement. */
  planTaskIds(state) {
    const producers = this.mutationTasks(state);
    const producerIds = new Set(producers.map((task) => task.taskId));
    return [...new Set(producers.flatMap((task) => task.dependencies || []))].filter((taskId) => state.tasks[taskId] && !producerIds.has(taskId));
  }

  /**
   * Revise every settled producer task that settled before one of its
   * prerequisites was revised: its patch implements a superseded plan. The note
   * carries the correction that revised the prerequisite. The producer's next
   * attempt starts from its previous patch and receives the revised plan as
   * input; no candidate is built from a stale patch meanwhile (`buildCandidate`).
   */
  reviseStaleProducers(runId, journal) {
    const state = journal.state();
    const revised = [];
    for (const task of this.mutationTasks(state)) {
      if (task.status !== "settled") continue;
      const prerequisite = (task.dependencies || []).map((taskId) => state.tasks[taskId]).find((dependency) => dependency?.status === "settled" && dependency.revisedSeq && dependency.revisedSeq > task.settledSeq);
      if (!prerequisite) continue;
      const limits = state.run.limits || DEFAULT_SWARM_LIMITS;
      const handle = state.members[prerequisite.ownerMemberId]?.handle || prerequisite.ownerMemberId;
      const correction = state.posts.filter((post) => post.kind === "correction_request" && post.taskId === prerequisite.taskId).at(-1);
      const reason = correction ? journal.readContent(correction.contentRef)?.body : null;
      const lines = [`@${handle} revised the plan (${prerequisite.taskId} revision ${prerequisite.revision}). Implement the revised plan, delivered as your input; your workspace starts from your previous patch.`];
      if (reason) lines.push(`The plan was revised for this correction:\n${reason}`);
      const note = boundedNote(limits, lines, lines[0]);
      revised.push(this.requestCorrection({ runId, taskId: task.taskId, note, actor: { kind: "system", id: "swarm-runtime" } }).taskId);
    }
    return revised;
  }

  /** The evidence packet the verifier submitted with its verdict. */
  verdictPacket(state, verifierAttempt) {
    return Object.values(state.artifacts).find((artifact) => artifact.producerAttemptId === verifierAttempt.attemptId && artifact.type === "evidence_packet") || null;
  }

  /** The verifier's own summary, findings and checks, bounded to one post. */
  verdictNote(state, verifierAttempt, candidate, instruction) {
    const limits = state.run.limits || DEFAULT_SWARM_LIMITS;
    const handle = state.members[verifierAttempt.memberId]?.handle || "verifier";
    const packet = this.verdictPacket(state, verifierAttempt);
    const receipt = state.artifacts[`artifact_${verifierAttempt.attemptId}_verification`];
    const lines = [`@${handle} failed candidate ${candidate.digest.slice(0, 16)}. ${instruction}`];
    if (packet?.payload?.summary) lines.push(`Summary: ${packet.payload.summary}`);
    for (const finding of packet?.payload?.findings || []) {
      const text = typeof finding === "string" ? finding : finding?.statement || finding?.observation || finding?.detail || JSON.stringify(finding);
      const labels = [finding?.scope, finding?.severity].filter(Boolean).join(", ");
      lines.push(`- Finding${labels ? ` (${labels})` : ""}: ${text}`);
    }
    for (const check of receipt?.payload?.checks || []) lines.push(`- Check: ${typeof check === "string" ? check : JSON.stringify(check)}`);
    return boundedNote(limits, lines, `@${handle} failed candidate ${candidate.digest.slice(0, 16)}; its findings matched a credential pattern and were withheld. Re-check the plan and the patch against the run task and the repository's checks.`);
  }

  /** The post-apply test that failed in the run worktree, bounded to one post. */
  testFailureNote(state, candidate, testRun) {
    const limits = state.run.limits || DEFAULT_SWARM_LIMITS;
    const failed = testRun.tests[testRun.tests.length - 1];
    const lines = [`Candidate ${candidate.digest.slice(0, 16)} passed review and was applied to the run worktree, but its tests failed there, so it was rolled back. Fix the failure; your workspace starts from your previous patch.`];
    if (testRun.tests.length > 1) lines.push(`- ${testRun.tests.length - 1} earlier test command(s) passed.`);
    lines.push(`- Failed: ${failed.command} (${failed.timedOut ? `timed out after ${limits.testCommandTimeoutMs} ms` : `exit code ${failed.exitCode}`})`);
    if (failed.outputTail) lines.push(`Output tail:\n${failed.outputTail}`);
    return boundedNote(limits, lines, `Candidate ${candidate.digest.slice(0, 16)} failed its tests in the run worktree (${failed.command}) and was rolled back; its output matched a credential pattern and was withheld. Run that command in your workspace and fix the failure.`);
  }

  /** Accept one runtime-authored post: content first, then the journaled post. */
  appendPost(runId, journal, { actor, recipientIds, kind, taskId = null, taskRevision = null, text }) {
    const state = journal.state();
    const limits = state.run.limits || DEFAULT_SWARM_LIMITS;
    const body = validatePostText(text, { maxPostChars: limits.maxPostChars });
    const contentId = newSwarmId("content");
    const stored = journal.writeContent({ contentId, body });
    const postId = newSwarmId("post");
    const author = validateActor(actor);
    journal.append({
      type: "post.accepted",
      actor: author,
      payload: {
        postId,
        authorId: author.id,
        authorKind: author.kind,
        recipientIds: clone(recipientIds),
        kind,
        taskId,
        taskRevision: taskRevision ?? (taskId ? state.tasks[taskId]?.revision ?? null : null),
        correlationId: taskId,
        contentRef: contentId,
        contentSha256: stored.digest,
        bodyChars: stored.chars,
      },
      idempotencyKey: `${runId}:post:${postId}`,
    });
    return postId;
  }

  /**
   * Register an immutable artifact. A proposed patch is admitted only in an
   * isolated mutation run and only with the exact baseline and candidate tree
   * captured by the existing workspace service.
   */
  registerArtifact(runId, artifact, journal = this.journal(runId)) {
    if (!artifact || !artifact.type) throw runtimeError("SWARM_ARTIFACT_INVALID", "swarm artifact requires a type");
    if (!["proposed_patch", "evidence_packet", "verification_receipt"].includes(artifact.type)) throw runtimeError("SWARM_ARTIFACT_TYPE_INVALID", `unsupported swarm artifact type: ${artifact.type}`);
    const state = journal.state();
    if (artifact.type === "proposed_patch") {
      if (state.run.mutation !== "isolated") throw runtimeError("SWARM_MUTATION_NOT_ADMITTED", "proposed patches are refused outside an admitted mutation run");
      const task = state.tasks[artifact.taskId];
      if (!task) throw runtimeError("SWARM_ARTIFACT_TASK_UNKNOWN", `proposed patch names an unknown task: ${artifact.taskId}`);
      const owner = state.members[task.ownerMemberId];
      if (!owner || this.roleContractFor(owner.roleId).mutationPolicy !== "proposed-patch") throw runtimeError("SWARM_PATCH_PRODUCER_INVALID", `task ${task.taskId} is not owned by a proposed-patch producer`);
      const attempt = state.attempts[artifact.producerAttemptId];
      if (!attempt || attempt.status !== "settled" || attempt.taskId !== task.taskId || attempt.memberId !== task.ownerMemberId) throw runtimeError("SWARM_PATCH_ATTEMPT_INVALID", "a proposed patch must come from the settled attempt that owned its task");
      const priorPatches = Object.values(state.artifacts).filter((entry) => entry.type === "proposed_patch" && entry.validation !== "superseded" && entry.taskId !== task.taskId);
      const normalized = mutation.validateProposedPatch({ artifact, task, priorPatches });
      if (state.candidate && !state.candidate.invalidatedSeq) this.invalidateCandidate(runId, journal, "artifact-registered", { kind: "system", id: "swarm-runtime" });
      journal.append({
        type: "artifact.registered",
        actor: { kind: "system", id: "swarm-runtime" },
        payload: normalized,
        idempotencyKey: `${runId}:artifact:${normalized.artifactId}`,
      });
      return normalized.artifactId;
    }
    const digest = artifact.digest || sha256(artifact.artifact || {});
    const artifactId = artifact.artifactId || newSwarmId("artifact");
    journal.append({
      type: "artifact.registered",
      actor: { kind: "system", id: "swarm-runtime" },
      payload: {
        artifactId,
        revision: Number(artifact.revision || 1),
        taskId: artifact.taskId || null,
        producerAttemptId: artifact.producerAttemptId || null,
        type: artifact.type,
        digest,
        baseFingerprint: artifact.baseFingerprint || null,
        changedPaths: clone(artifact.changedPaths || []),
        supersedes: artifact.supersedes || null,
        artifact: clone(artifact.artifact || {}),
      },
      idempotencyKey: `${runId}:artifact:${artifactId}`,
    });
    return artifactId;
  }

  /** Invalidate the current candidate and require a fresh verifier revision. */
  invalidateCandidate(runId, journal, reason, actor = { kind: "system", id: "swarm-runtime" }) {
    const state = journal.state();
    if (!state.candidate || state.candidate.invalidatedSeq) return null;
    journal.append({
      type: "candidate.invalidated",
      actor: validateActor(actor),
      payload: { candidateId: state.candidate.candidateId, digest: state.candidate.digest, reason },
      idempotencyKey: `${runId}:candidate-invalidated:${state.candidate.candidateId}:${reason}:${state.seq}`,
    });
    for (const task of Object.values(state.tasks)) {
      const owner = state.members[task.ownerMemberId];
      if (!owner || !(task.expectedArtifacts || []).includes("verification_receipt")) continue;
      if (this.roleContractFor(owner.roleId).mutationPolicy !== "isolated-only") continue;
      if (task.status !== "settled") continue;
      journal.append({
        type: "task.revised",
        actor: validateActor(actor),
        payload: {
          taskId: task.taskId,
          revision: task.revision + 1,
          ownerMemberId: task.ownerMemberId,
          scope: task.scope,
          acceptanceCriteria: clone(task.acceptanceCriteria),
          dependencies: clone(task.dependencies),
          expectedArtifacts: clone(task.expectedArtifacts),
          priority: task.priority,
          correctionOf: task.correctionOf || task.taskId,
        },
        idempotencyKey: `${runId}:task:${task.taskId}:${task.revision + 1}`,
      });
    }
    return state.candidate.candidateId;
  }

  /**
   * Bind one independent verifier receipt to the exact current candidate.
   * Missing candidate state, a digest mismatch, empty checks or a verifier that
   * is also a producer cannot produce a passing receipt.
   */
  recordCandidateVerification(runId, attempt, task, verification, journal) {
    const state = journal.state();
    const candidate = state.candidate;
    const rawOutcome = String(verification.outcome || verification.status || "not-run");
    const mapped = rawOutcome === "passed" ? "passed" : rawOutcome === "failed" ? "failed" : rawOutcome === "not-applicable" ? "not-applicable" : "not-run";
    const checks = Array.isArray(verification.checks) ? clone(verification.checks).slice(0, 32) : [];
    const producerMembers = new Set();
    for (const artifactId of candidate?.artifactIds || []) {
      const producerAttempt = state.attempts[state.artifacts[artifactId]?.producerAttemptId];
      if (producerAttempt) producerMembers.add(producerAttempt.memberId);
    }
    const testCommands = normalizeTestCommands(verification.testCommands);
    let outcome = mapped;
    if (!candidate || candidate.invalidatedSeq) outcome = "not-run";
    else if (verification.candidateDigest && verification.candidateDigest !== candidate.digest) outcome = "failed";
    else if (producerMembers.has(attempt.memberId)) outcome = "failed";
    else if (outcome === "passed" && !checks.length) outcome = "not-run";
    else if (outcome === "passed" && !testCommands.length) {
      // The runtime tests the applied candidate with these commands; a pass
      // without them leaves nothing to run in the run worktree.
      outcome = "not-run";
      checks.push("the verifier declared no valid test commands to run on the applied candidate");
    }
    const diverged = Array.isArray(verification.workspaceDivergence) ? verification.workspaceDivergence.slice(0, 32) : [];
    if (diverged.length && outcome === "passed") {
      // A pass observed on content other than the candidate says nothing about it.
      outcome = "not-run";
      checks.push(`verifier workspace no longer matched the candidate at: ${diverged.join(", ")}`);
    }
    const candidateDigest = candidate && !candidate.invalidatedSeq ? candidate.digest : null;
    const artifactId = `artifact_${attempt.attemptId}_verification`;
    this.registerArtifact(runId, {
      artifactId,
      type: "verification_receipt",
      taskId: task.taskId,
      digest: sha256({ candidateDigest, outcome, checks, testCommands }),
      artifact: { candidateDigest, outcome, checks, testCommands, verifierHandle: state.members[attempt.memberId]?.handle || null },
    }, journal);
    return this.recordVerification(runId, {
      verificationId: `verification_${attempt.attemptId}`,
      candidateDigest,
      policyRevision: this.roleContractFor(state.members[attempt.memberId].roleId).contractVersion || null,
      artifactId,
      taskId: task.taskId,
      checks,
      testCommands,
      outcome,
      verifierAttemptId: attempt.attemptId,
    }, journal);
  }

  /** Tasks owned by a proposed-patch producer in this run. */
  mutationTasks(state) {
    return Object.values(state.tasks).filter((task) => {
      const owner = state.members[task.ownerMemberId];
      return owner && this.roleContractFor(owner.roleId).mutationPolicy === "proposed-patch";
    });
  }

  verifierTasks(state) {
    return Object.values(state.tasks).filter((task) => {
      const owner = state.members[task.ownerMemberId];
      return owner && (task.expectedArtifacts || []).includes("verification_receipt") && this.roleContractFor(owner.roleId).mutationPolicy === "isolated-only";
    });
  }

  /** The one current proposed patch for a task, or null when it is missing. */
  currentPatchFor(state, task) {
    const current = (task.artifactIds || [])
      .map((artifactId) => state.artifacts[artifactId])
      .filter((artifact) => artifact && artifact.type === "proposed_patch" && artifact.validation !== "superseded");
    return current.sort((left, right) => right.registeredSeq - left.registeredSeq)[0] || null;
  }

  /**
   * Build the one integrated candidate from the selected immutable patches.
   * This is fail-closed: a missing patch, a stale baseline or a builder refusal
   * blocks the run instead of verifying an incomplete composite.
   */
  async buildCandidate(runId) {
    const journal = this.journal(runId);
    const state = journal.state();
    if (state.run.mutation !== "isolated") return null;
    if (state.candidate && !state.candidate.invalidatedSeq) return state.candidate;
    const tasks = this.mutationTasks(state);
    if (!tasks.length) throw runtimeError("SWARM_CANDIDATE_NO_PRODUCERS", "the mutation run declares no producer task");
    if (tasks.some((task) => task.status !== "settled")) return null;
    // While a plan is being revised, the settled patches implement the old one.
    if (tasks.some((task) => (task.dependencies || []).some((taskId) => state.tasks[taskId]?.status !== "settled"))) return null;
    const patches = tasks.map((task) => {
      const patch = this.currentPatchFor(state, task);
      if (!patch) throw runtimeError("SWARM_CANDIDATE_PATCH_MISSING", `mutation task ${task.taskId} settled without a current proposed patch`);
      return patch;
    });
    if (!this.candidateBuilder) throw runtimeError("SWARM_CANDIDATE_BUILDER_MISSING", "no integrated candidate builder is configured");
    const descriptors = patches.map((patch) => ({ artifactId: patch.artifactId, taskId: patch.taskId, revision: patch.revision, baseFingerprint: patch.baseFingerprint, changedPaths: patch.changedPaths, artifact: patch.payload }));
    const built = await this.candidateBuilder.build({
      runId,
      root: runRoot(state),
      parentSessionId: state.run.parentSessionId,
      task: state.run.task,
      artifacts: patches.map((patch) => patch.payload),
    });
    const candidate = mutation.validateCandidate({ candidate: built, patches: descriptors });
    journal.append({
      type: "candidate.built",
      actor: { kind: "system", id: "swarm-runtime" },
      payload: { ...candidate, capture: candidate.capture },
      idempotencyKey: `${runId}:candidate:${candidate.digest}`,
    });
    journal.writeSnapshot();
    this.emit(runId, { kind: "candidate.built", candidateId: candidate.candidateId, digest: candidate.digest });
    return journal.state().candidate;
  }

  /**
   * Apply the verified candidate to the run worktree and run the verifier's test
   * commands there. The operator authorized this by starting the editing run;
   * the policy enforcer still decides every changed path and every command
   * first. The verified patch service revalidates the exact candidate against
   * the parent fingerprint, applies it, runs the tests as its post-apply check
   * and rolls the parent back when they do not pass, so the parent keeps the
   * candidate only once its tests passed on it. A test failure goes back to the
   * producers like a failed verdict.
   */
  async applyAndTest(runId) {
    const journal = this.journal(runId);
    const state = journal.state();
    const candidate = state.candidate;
    const verification = scheduler.candidateVerification(state);
    const limits = state.run.limits || DEFAULT_SWARM_LIMITS;
    const testCommands = verification.testCommands || [];
    if (!testCommands.length) throw runtimeError("SWARM_TEST_COMMANDS_MISSING", `verification ${verification.verificationId} passed without test commands to run on the applied candidate`);
    const actor = { kind: "system", id: "swarm-runtime" };
    const refusal = this.applicationRefusal(candidate, testCommands);
    if (refusal) {
      const keys = [...new Set(refusal.decision.missingApprovals.map((item) => item.key))];
      // The `recovery` prefix lets the operator's resume re-admit blocked
      // members once the missing approvals were granted.
      journal.append({
        type: "run.blocked",
        actor,
        payload: { reason: `recovery-apply-policy-denied${keys.length ? `:${keys.slice(0, 8).join(",")}` : ""}`, code: "SWARM_APPLY_POLICY_DENIED", detail: refusal.message.slice(0, 4000) },
        idempotencyKey: `${runId}:blocked:apply-policy:${state.seq}`,
      });
      journal.writeSnapshot();
      this.emit(runId, { kind: "run.blocked", reason: "apply-policy-denied" });
      return { outcome: "blocked" };
    }
    const entry = this.entry(runId);
    const controller = new AbortController();
    let settled;
    entry.application = { controller, settled: new Promise((resolve) => { settled = resolve; }) };
    let preview = null;
    let testRun = null;
    let receipt;
    try {
      const patchService = this.patchServiceFor(runRoot(state));
      preview = patchService.preview(candidate.capture);
      const result = await patchService.apply(preview, {
        explicit: true,
        verify: async ({ cwd }) => {
          testRun = await this.postApplyTests({ cwd, commands: testCommands, timeoutMs: limits.testCommandTimeoutMs, signal: controller.signal });
          return { status: testRun.status === "passed" ? "passed" : "failed", evidence: [{ kind: "post-apply-tests", candidateDigest: candidate.digest, verificationId: verification.verificationId, status: testRun.status }] };
        },
      });
      receipt = { outcome: "applied", applied: true, previewId: preview.id, recoveryFile: result.recoveryFile || null, appliedAt: result.appliedAt || nowIso() };
    } catch (error) {
      const code = String(error?.code || "APPLICATION_FAILED");
      // A rollback conflict and a stale parent outrank the tests: the parent
      // needs reconciliation or never held the candidate. Only a cancel or a
      // closing session aborts the tests; that interruption is retried, while a
      // command that could not run fails the application.
      const outcome = code === "SUBAGENT_PATCH_ROLLBACK_CONFLICT" ? "reconciliation-required"
        : code === "SUBAGENT_PATCH_STALE_PARENT" ? "stale"
        : testRun?.status === "failed" ? "tests-failed"
        : controller.signal.aborted ? "interrupted"
        : "rolled-back";
      receipt = { outcome, applied: false, previewId: preview?.id || null, error: code, recoveryFile: error?.details?.recoveryFile || null };
    } finally {
      entry.application = null;
      settled();
    }
    journal.append({
      type: "application.recorded",
      actor,
      payload: {
        ...receipt,
        candidateDigest: candidate.digest,
        patchHash: candidate.patchHash,
        changedPaths: clone(candidate.changedPaths),
        verificationId: verification.verificationId,
        testCommands: clone(testCommands),
        tests: testReceipts(testRun),
      },
      idempotencyKey: `${runId}:application:${verification.verificationId}:${state.seq}`,
    });
    if (receipt.outcome === "tests-failed") this.returnToProducers(runId, journal, { actor, note: this.testFailureNote(journal.state(), candidate, testRun) });
    journal.writeSnapshot();
    this.emit(runId, { kind: "application.recorded", outcome: receipt.outcome });
    return { outcome: receipt.outcome };
  }

  /**
   * Applying a candidate writes each changed path to the run worktree and then
   * runs each test command there, so the policy enforcer decides every path and
   * command exactly as it decides a session's own write and bash tool calls: the
   * project policy file, the approval store and the shared policy mode. Nothing
   * is applied unless every path and command is allowed.
   */
  applicationRefusal(candidate, testCommands) {
    const options = { cwd: this.cwd, policy: gatePolicy(this.cwd), mode: policyMode(), approvalStore: new FileApprovalStore({ cwd: this.cwd }) };
    // Candidate paths are relative to Git's parent root, which has symlinks
    // resolved; naming each file from the real session directory asks the same
    // question a session tool call naming that file would.
    const sessionRoot = fs.realpathSync(this.cwd);
    const refused = [
      ...candidate.changedPaths.map((entry) => enforceToolCall("write", { path: path.relative(sessionRoot, path.join(candidate.capture.parentRoot, entry.path)) }, options)),
      // The commands run in the parent root, so their relative paths resolve there.
      ...testCommands.map((command) => enforceToolCall("bash", { command }, { ...options, cwd: candidate.capture.parentRoot })),
    ].filter((decision) => !decision.allow);
    if (!refused.length) return null;
    const decision = {
      toolName: [...new Set(refused.map((entry) => entry.toolName))].join("+"),
      action: refused[0].action,
      mode: options.mode,
      severity: "deny",
      reasons: [...new Set(refused.flatMap((entry) => entry.reasons))],
      missingApprovals: refused.flatMap((entry) => entry.missingApprovals || []),
    };
    return {
      decision,
      message: `the policy enforcer refuses ${refused.length} of the candidate's ${candidate.changedPaths.length} path write(s) and ${testCommands.length} test command(s); nothing was applied.\n${formatEnforcementDecision(decision)}\nApprove each key with /policy-approve <key>, then resume the run with /swarm resume.`,
    };
  }

  recordVerification(runId, verification, journal = this.journal(runId)) {
    if (!verification || !["passed", "failed", "not-applicable", "not-run"].includes(verification.outcome)) throw runtimeError("SWARM_VERIFICATION_INVALID", "swarm verification requires a typed outcome");
    const verificationId = verification.verificationId || newSwarmId("verification");
    journal.append({
      type: "verification.recorded",
      actor: { kind: "system", id: "swarm-runtime" },
      payload: {
        verificationId,
        candidateDigest: verification.candidateDigest || null,
        policyRevision: verification.policyRevision || null,
        verifierAttemptId: verification.verifierAttemptId || null,
        taskId: verification.taskId || null,
        artifactId: verification.artifactId || null,
        checks: clone(verification.checks || []),
        testCommands: clone(verification.testCommands || []),
        outcome: verification.outcome,
      },
      idempotencyKey: `${runId}:verification:${verificationId}`,
    });
    return verificationId;
  }

  /**
   * Drive one scheduling step. Returns after every launched attempt settled, so
   * a caller awaiting this observes a truthful state; when nothing is eligible
   * the run is quiescent and no inference was requested.
   */
  step(runId) {
    const entry = this.entry(runId);
    if (entry.pumping) return entry.pumping;
    const promise = this.pump(runId).finally(() => {
      entry.pumping = null;
    });
    entry.pumping = promise;
    return promise;
  }

  schedulePump(runId) {
    if (this.closed) return;
    const entry = this.entry(runId);
    if (entry.pumping) return;
    queueMicrotask(() => {
      if (this.closed || entry.pumping) return;
      this.step(runId).catch((error) => this.recordPumpFailure(runId, error));
    });
  }

  /**
   * Nobody awaits a background pump, so a failure would otherwise leave the run
   * `running` with nothing driving it. Block the run with the
   * cause instead; the `recovery` prefix lets an explicit resume re-admit its
   * members once the operator has addressed it.
   */
  recordPumpFailure(runId, error) {
    try {
      const journal = this.journal(runId);
      const state = journal.state();
      if (this.closed || state.run.state !== "running") return;
      const code = String(error?.code || error?.name || "Error");
      journal.append({
        type: "run.blocked",
        actor: { kind: "system", id: "swarm-runtime" },
        payload: { reason: `recovery-pump-failed:${code}`, code, detail: String(error?.message || error).slice(0, 400) },
        idempotencyKey: `${runId}:blocked:pump:${state.seq}`,
      });
      journal.writeSnapshot();
      this.emit(runId, { kind: "run.blocked", reason: "pump-failed" });
    } catch {
      // The journal itself is unwritable (for example, ownership was lost), so
      // the run cannot record its own block; reconcile reports that state.
    }
  }

  async pump(runId) {
    const journal = this.journal(runId);
    let launched = 0;
    for (;;) {
      if (this.closed) return { terminal: false, reason: "service-closed", state: journal.state() };
      const state = journal.state();
      if (isTerminalRunState(state.run.state)) {
        this.emit(runId);
        return { terminal: true, state, launched, reason: state.run.state };
      }
      if (state.run.state === "cancelling") {
        const settledState = await this.settleCancellation(runId, state);
        return { terminal: true, state: settledState, launched, reason: "cancelled" };
      }
      if (state.run.state === "blocked" && state.run.blockedProvider) {
        this.recordWatchdog(runId);
        this.scheduleProviderProbe(runId);
        return { terminal: false, blocked: true, reason: "run-blocked", code: "SWARM_PROVIDER_UNAVAILABLE", state: journal.state() };
      }
      // Settlement is decided before any further activation: once every task is
      // settled and every declared artifact verified, waking members to read
      // remaining posts would spend inference without changing the outcome.
      const outcome = scheduler.runOutcomeCandidate(state);
      if (outcome) {
        const settledState = await this.settleRun(runId, outcome);
        return { terminal: true, state: settledState, launched, reason: outcome.state };
      }
      if (scheduler.applicationDue(state)) {
        const application = await this.applyAndTest(runId);
        if (application.outcome === "blocked") return { terminal: false, blocked: true, reason: "run-blocked", code: "SWARM_APPLY_POLICY_DENIED", state: journal.state() };
        continue;
      }
      if (state.run.mutation === "isolated" && this.reviseStaleProducers(runId, journal).length) continue;
      if (state.run.mutation === "isolated" && (!state.candidate || state.candidate.invalidatedSeq)) {
        try {
          const candidate = await this.buildCandidate(runId);
          if (candidate) continue;
        } catch (error) {
          journal.append({
            type: "run.blocked",
            actor: { kind: "system", id: "swarm-runtime" },
            payload: { reason: error?.code || "candidate-build-failed", detail: String(error?.message || error).slice(0, 400) },
            idempotencyKey: `${runId}:blocked:candidate:${state.seq}`,
          });
          journal.writeSnapshot();
          this.emit(runId, { kind: "run.blocked", reason: error?.code || "candidate-build-failed" });
          return { terminal: false, blocked: true, reason: "run-blocked", code: error?.code || "candidate-build-failed", state: journal.state() };
        }
      }
      const plan = scheduler.nextActivations(state, { now: this.clock(), limits: state.run.limits || DEFAULT_SWARM_LIMITS });
      if (plan.activations.length) {
        // Members stay runnable until a launch context is bound; reserving an
        // attempt now would only fail them.
        if (this.executor.launchReady?.(runId) === false) return { terminal: false, quiescent: true, reason: "launch-context-unbound", state };
        launched += plan.activations.length;
        const settlements = await this.launchBatch(runId, plan.activations);
        for (const settlement of settlements) {
          if (!settlement?.attemptId) continue;
          try {
            this.applySettlement(runId, settlement);
          } catch (error) {
            if (error?.code === "SWARM_OWNER_STALE" || error?.code === "SWARM_OWNER_REQUIRED") return { terminal: false, reason: "ownership-lost", state: journal.state() };
            throw error;
          }
        }
        journal.writeSnapshot();
        this.emit(runId);
        continue;
      }
      if (plan.reason === "retry-backoff") {
        this.scheduleWake(runId, plan.wakeAt);
        return { terminal: false, quiescent: true, reason: plan.reason, wakeAt: plan.wakeAt, state: journal.state() };
      }
      if (plan.quiescent) {
        this.recordWatchdog(runId, plan);
        return { terminal: false, quiescent: true, reason: plan.reason, state: journal.state() };
      }
      return { terminal: false, reason: plan.reason, state: journal.state() };
    }
  }

  /** Pump again at `wakeAt` (epoch ms), when a member's retry backoff ends. */
  scheduleWake(runId, wakeAt) {
    if (this.closed) return;
    const entry = this.entry(runId);
    if (entry.wakeTimer) clearTimeout(entry.wakeTimer);
    entry.wakeTimer = setTimeout(() => {
      entry.wakeTimer = null;
      this.schedulePump(runId);
    }, Math.max(0, wakeAt - this.clock()));
    entry.wakeTimer.unref?.();
  }

  /**
   * While the run is blocked on its model provider, wait a backoff that doubles
   * with each consecutive provider failure, then probe it. A reachable provider
   * resumes the run; an unreachable one waits again. The run has no outage
   * deadline: it stays visibly blocked until the provider answers or an
   * operator resumes or cancels it.
   */
  scheduleProviderProbe(runId) {
    if (this.closed) return;
    const entry = this.entry(runId);
    if (entry.providerTimer) return;
    const state = entry.journal.state();
    const delay = providerBackoffDelay(state.run.limits, Math.max(1, entry.providerFailures));
    entry.providerTimer = setTimeout(() => {
      entry.providerTimer = null;
      this.probeProvider(runId).catch((error) => this.recordPumpFailure(runId, error));
    }, delay);
    entry.providerTimer.unref?.();
  }

  async probeProvider(runId) {
    if (this.closed) return null;
    const entry = this.entry(runId);
    const blocked = entry.journal.state();
    const provider = blocked.run.state === "blocked" ? blocked.run.blockedProvider : null;
    if (!provider) return null;
    // A limit is not visible to a probe; waiting out the backoff is the remedy.
    const probe = provider.failureClass === "provider-unreachable" && this.providerProbe
      ? await this.providerProbe({ runId, model: provider.model })
      : { reachable: true };
    const state = entry.journal.state();
    if (this.closed || state.run.state !== "blocked" || state.run.blockedProvider?.blockedSeq !== provider.blockedSeq) return null;
    if (!probe?.reachable) {
      entry.providerFailures += 1;
      this.scheduleProviderProbe(runId);
      return probe;
    }
    entry.journal.append({ type: "run.resumed", actor: { kind: "system", id: "swarm-provider-probe" }, payload: { reason: `provider-available:${provider.model || "unknown-model"}` }, idempotencyKey: `${runId}:resume:${state.seq}` });
    entry.journal.writeSnapshot();
    this.emit(runId, { kind: "run.resumed" });
    this.schedulePump(runId);
    return probe;
  }

  async settleCancellation(runId, state) {
    const entry = this.entry(runId);
    const journal = entry.journal;
    for (const [attemptId, controller] of entry.controllers) {
      try {
        await this.executor?.interrupt?.({ runId, attemptId, reason: "operator-cancel" });
      } catch {
        // Interruption is best-effort; the settlement path still records what
        // the executor reports.
      }
      controller.abort(runtimeError("SWARM_CANCELLED", "swarm run was cancelled by the operator"));
    }
    let roadmapReconciliation = null;
    if (state.run.roadmapBinding?.applied) {
      try {
        roadmapReconciliation = await this.roadmapReconciler({ cwd: this.cwd, application: state.run.roadmapBinding, runId, status: "failed", reason: "swarm-cancelled" });
        if (roadmapReconciliation?.reconciled !== true) throw new Error("roadmap reconciliation did not confirm settlement");
      } catch (error) {
        roadmapReconciliation = { reconciled: false, error: String(error?.message || error) };
      }
    }
    journal.append({
      type: "run.settled",
      actor: { kind: "operator", id: "operator" },
      payload: { state: "cancelled", reason: "operator-cancel", applied: false, roadmapReconciliation },
      idempotencyKey: `${runId}:settled`,
    });
    journal.writeSnapshot();
    this.removeWorkspaceTrees(runId, journal);
    this.emit(runId);
    return journal.state();
  }

  async settleRun(runId, outcome) {
    const journal = this.journal(runId);
    const state = journal.state();
    let roadmapReconciliation = null;
    if (state.run.roadmapBinding?.applied) {
      // The roadmap is the parent's bookkeeping, not the run's evidence: a parent
      // that edited the bound roadmap keeps its edits, and the run keeps its outcome.
      try {
        roadmapReconciliation = await this.roadmapReconciler({ cwd: this.cwd, application: state.run.roadmapBinding, runId, status: outcome.state === "succeeded" ? "succeeded" : "failed", reason: `swarm-${outcome.state}` });
        if (roadmapReconciliation?.reconciled !== true) throw new Error("roadmap reconciliation did not confirm settlement");
      } catch (error) {
        roadmapReconciliation = { reconciled: false, error: String(error?.message || error) };
      }
    }
    journal.append({
      type: "run.settled",
      actor: { kind: "system", id: "swarm-runtime" },
      payload: { state: outcome.state, reason: outcome.reason, applied: outcome.applied === true, unverified: clone(outcome.unverified || []), roadmapReconciliation },
      idempotencyKey: `${runId}:settled:${state.seq}`,
    });
    journal.writeSnapshot();
    this.removeWorkspaceTrees(runId, journal);
    this.emit(runId);
    return journal.state();
  }

  /**
   * A settled run needs none of its workspace checkouts: remove the tree of
   * every member and candidate workspace it leased, keeping each lease, capture
   * and patch for diagnosis. The run worktree holds the result and stays. A
   * removal that fails leaves that tree in place; it never changes the run.
   */
  removeWorkspaceTrees(runId, journal) {
    if (!this.workspaces) return { removed: 0, failed: [] };
    const subagentIds = new Set(Object.values(journal.state().attempts).map((attempt) => attempt.subagentId).filter(Boolean));
    for (const event of journal.readEvents().events) if (event.type === "candidate.built" && event.payload.subagentId) subagentIds.add(event.payload.subagentId);
    const result = { removed: 0, failed: [] };
    for (const subagentId of subagentIds) {
      try {
        if (this.workspaces.removeTree(subagentId).removed) result.removed += 1;
      } catch (error) {
        result.failed.push({ subagentId, error: String(error?.message || error).slice(0, 200) });
      }
    }
    this.emit(runId, { kind: "workspaces.removed", ...result });
    return result;
  }

  /** Record new watchdog findings, deduplicated by state and epoch. */
  recordWatchdog(runId, plan = null) {
    const journal = this.journal(runId);
    const state = journal.state();
    const findings = scheduler.watchdogFindings(state);
    const known = new Set((state.alerts || []).map((alert) => alert.dedupeKey).filter(Boolean));
    for (const finding of findings) {
      if (finding.dedupeKey && known.has(finding.dedupeKey)) continue;
      journal.append({
        type: "watchdog.finding",
        actor: { kind: "system", id: "swarm-watchdog" },
        payload: { code: finding.code, detail: clone(finding.detail), dedupeKey: finding.dedupeKey },
        idempotencyKey: `${runId}:watchdog:${finding.dedupeKey || finding.code}:${state.seq}`,
      });
    }
    if (findings.length) {
      journal.writeSnapshot();
      this.emit(runId);
    }
    return findings;
  }

  /** Await the run until it settles or becomes quiescent. Used by tests and `/swarm run`. */
  async drive(runId, { maxSteps = 256 } = {}) {
    for (let index = 0; index < maxSteps; index++) {
      const result = await this.step(runId);
      if (result.terminal || result.quiescent) return result;
      if (["run-paused", "run-blocked", "service-closed", "ownership-lost"].includes(result.reason)) return result;
    }
    throw runtimeError("SWARM_STEP_LIMIT", `swarm run ${runId} exceeded ${maxSteps} scheduling steps`);
  }

  pause({ runId, actor = { kind: "operator", id: "operator" }, reason = "operator-pause", expectedSeq = null, expectedState = null, confirmation = null } = {}) {
    const journal = this.ownedJournal(runId);
    const state = journal.state();
    assertControlTarget(runId, state, { expectedSeq, expectedState, confirmation });
    if (isTerminalRunState(state.run.state)) throw runtimeError("SWARM_RUN_TERMINAL", `run ${runId} is ${state.run.state}`);
    if (state.run.state === "paused") return this.projection(runId);
    journal.append({ type: "run.paused", actor: validateActor(actor), payload: { reason }, idempotencyKey: `${runId}:pause:${state.seq}` });
    journal.writeSnapshot();
    this.emit(runId, { kind: "run.paused" });
    return this.projection(runId);
  }

  resume({ runId, actor = { kind: "operator", id: "operator" }, reason = "operator-resume", expectedSeq = null, expectedState = null, confirmation = null } = {}) {
    const journal = this.ownedJournal(runId);
    const state = journal.state();
    assertControlTarget(runId, state, { expectedSeq, expectedState, confirmation });
    if (isTerminalRunState(state.run.state)) throw runtimeError("SWARM_RUN_TERMINAL", `run ${runId} is ${state.run.state}`);
    if (!state.run.planApproved) throw runtimeError("SWARM_PLAN_NOT_APPROVED", `run ${runId} has no approved plan; approve it before resuming`);
    journal.append({ type: "run.resumed", actor: validateActor(actor), payload: { reason }, idempotencyKey: `${runId}:resume:${state.seq}` });
    journal.writeSnapshot();
    this.emit(runId, { kind: "run.resumed" });
    this.schedulePump(runId);
    return this.projection(runId);
  }

  cancel({ runId, actor = { kind: "operator", id: "operator" }, reason = "operator-cancel", expectedSeq = null, expectedState = null, confirmation = null } = {}) {
    const journal = this.ownedJournal(runId);
    const state = journal.state();
    assertControlTarget(runId, state, { expectedSeq, expectedState, confirmation });
    if (isTerminalRunState(state.run.state)) throw runtimeError("SWARM_RUN_TERMINAL", `run ${runId} is ${state.run.state}`);
    if (state.run.state !== "cancelling") {
      journal.append({ type: "run.cancel_requested", actor: validateActor(actor), payload: { reason }, idempotencyKey: `${runId}:cancel:${state.seq}` });
      journal.writeSnapshot();
    }
    const entry = this.entry(runId);
    for (const [attemptId, controller] of entry.controllers) {
      try {
        this.executor?.interrupt?.({ runId, attemptId, reason });
      } catch {
        // Best-effort; settlement records whatever the executor reports.
      }
      controller.abort(runtimeError("SWARM_CANCELLED", "swarm run was cancelled by the operator"));
    }
    // Stopping the post-apply tests rolls the parent back before the run settles.
    entry.application?.controller.abort(runtimeError("SWARM_CANCELLED", "swarm run was cancelled by the operator"));
    this.emit(runId, { kind: "run.cancelling" });
    this.schedulePump(runId);
    return this.projection(runId);
  }

  retireMember({ runId, memberId, reason = "retired", actor = { kind: "operator", id: "operator" } } = {}) {
    const journal = this.ownedJournal(runId);
    const state = journal.state();
    if (isTerminalRunState(state.run.state)) throw runtimeError("SWARM_RUN_TERMINAL", `run ${runId} is ${state.run.state}`);
    if (!state.members[memberId]) throw runtimeError("SWARM_MEMBER_UNKNOWN", `run ${runId} has no member ${memberId}`);
    if (state.members[memberId].status === "retired") return this.projection(runId);
    journal.append({ type: "member.retired", actor: validateActor(actor), payload: { memberId, reason }, idempotencyKey: `${runId}:retire:${memberId}` });
    journal.writeSnapshot();
    this.emit(runId, { kind: "member.retired", memberId });
    return this.projection(runId);
  }

  /** Change a waiting member's requested profile; it applies to the next linked attempt only. */
  changeProfile({ runId, memberId, requestedModel = null, requestedThinkingLevel = null, reason = "", actor = { kind: "operator", id: "operator" } } = {}) {
    const journal = this.ownedJournal(runId);
    const state = journal.state();
    if (isTerminalRunState(state.run.state)) throw runtimeError("SWARM_RUN_TERMINAL", `run ${runId} is ${state.run.state}`);
    const member = state.members[memberId];
    if (!member) throw runtimeError("SWARM_MEMBER_UNKNOWN", `run ${runId} has no member ${memberId}`);
    if (!IDLE_MEMBER_STATES.includes(member.status)) throw runtimeError("SWARM_PROFILE_CHANGE_BLOCKED", `member ${member.handle} is ${member.status}; a running attempt keeps its pinned profile`);
    if (requestedModel && !/^[A-Za-z0-9._/-]+$/.test(requestedModel)) throw runtimeError("SWARM_PROFILE_INVALID", "requested model must be a provider/model pattern");
    journal.append({
      type: "member.profile_changed",
      actor: validateActor(actor),
      payload: {
        memberId,
        requestedModel: requestedModel ?? member.requestedModel,
        requestedThinkingLevel: requestedThinkingLevel ?? member.requestedThinkingLevel,
        effectiveModel: requestedModel ?? member.effectiveModel,
        effectiveThinkingLevel: requestedThinkingLevel ?? member.effectiveThinkingLevel,
        reason: sanitizePostText(reason).slice(0, 400),
      },
      idempotencyKey: `${runId}:profile:${memberId}:${state.seq}`,
    });
    journal.writeSnapshot();
    this.emit(runId, { kind: "member.profile_changed", memberId });
    return this.projection(runId);
  }

  /**
   * Request one correction of a task revision. The obsolete artifact and
   * its verification stay historical; a new revision is created and the prior
   * verification is invalidated rather than overwritten.
   */
  requestCorrection(input = {}) {
    const { runId, taskId } = input;
    const journal = this.ownedJournal(runId);
    const revision = this.appendCorrection(journal, input);
    journal.writeSnapshot();
    this.emit(runId, { kind: "task.revised", taskId });
    this.schedulePump(runId);
    return { ...revision, projection: this.projection(runId) };
  }

  appendCorrection(journal, { runId, taskId, artifactId = null, note, actor = { kind: "operator", id: "operator" } }) {
    const state = journal.state();
    if (isTerminalRunState(state.run.state)) throw runtimeError("SWARM_RUN_TERMINAL", `run ${runId} is ${state.run.state}; a settled run cannot be corrected`);
    const task = state.tasks[taskId];
    if (!task) throw runtimeError("SWARM_TASK_UNKNOWN", `run ${runId} has no task ${taskId}`);
    const limits = state.run.limits || DEFAULT_SWARM_LIMITS;
    const body = validatePostText(note || "Correction requested for the referenced artifact revision.", { maxPostChars: limits.maxPostChars });
    if (state.candidate && !state.candidate.invalidatedSeq) this.invalidateCandidate(runId, journal, "correction-requested", actor);
    const nextRevision = task.revision + 1;
    journal.append({
      type: "task.revised",
      actor: validateActor(actor),
      payload: {
        taskId,
        revision: nextRevision,
        ownerMemberId: task.ownerMemberId,
        scope: task.scope,
        acceptanceCriteria: task.acceptanceCriteria,
        dependencies: task.dependencies,
        expectedArtifacts: task.expectedArtifacts,
        priority: task.priority,
        correctionOf: task.correctionOf || taskId,
        artifactId,
      },
      idempotencyKey: `${runId}:task:${taskId}:${nextRevision}`,
    });
    const invalidated = [];
    for (const verification of Object.values(state.verifications)) {
      if (verification.invalidatedSeq) continue;
      if (state.candidate && verification.candidateDigest === state.candidate.digest) continue;
      if (artifactId && verification.artifactId !== artifactId) continue;
      journal.append({ type: "verification.invalidated", actor: validateActor(actor), payload: { verificationId: verification.verificationId, reason: "correction-requested" }, idempotencyKey: `${runId}:verification-invalidated:${verification.verificationId}` });
      invalidated.push(verification.verificationId);
    }
    this.appendPost(runId, journal, { actor, recipientIds: [task.ownerMemberId], kind: "correction_request", taskId, taskRevision: nextRevision, text: body });
    return { taskId, revision: nextRevision, invalidatedVerifications: invalidated };
  }

  /**
   * Reconcile a run after a restart. Without ownership this is read-only: it
   * reports ambiguous attempts and never re-executes anything. With an explicit
   * takeover it fences a provably dead owner; an uncertain owner requires the
   * operator-forced path, which is recorded as such.
   */
  async reconcile({ runId, takeover = false, force = false, resume = false } = {}) {
    this.assertOpen();
    const journal = this.journal(runId);
    let ownership = journal.ownerStatus();
    if (journal.ownerEpoch == null && !ownership.live) {
      const acquired = journal.acquireOwner({ takeover, force, reason: "reconcile" });
      ownership = { ...journal.ownerStatus(), owned: acquired.owned, acquisition: acquired.reason || null, replaced: acquired.replaced || null };
    }
    const state = journal.state();
    const snapshot = journal.snapshotCheck(state);
    const ambiguous = Object.values(state.attempts).filter((attempt) => ["reserved", "launched"].includes(attempt.status));
    const resolved = [];
    if (journal.ownerEpoch != null) {
      for (const attempt of ambiguous) {
        let resolution = null;
        if (typeof this.resolveAttempt === "function") {
          try {
            resolution = await this.resolveAttempt({ runId, attempt, state: journal.state() });
          } catch {
            resolution = null;
          }
        }
        if (resolution?.settled) {
          // A stored receipt is durable evidence of the real outcome, so the
          // attempt is settled from it rather than re-executed.
          this.ingestInbound(runId, attempt.attemptId, { journal });
          this.applySettlement(runId, {
            attemptId: attempt.attemptId,
            memberId: attempt.memberId,
            raw: resolution,
          });
          resolved.push({ attemptId: attempt.attemptId, outcome: "settled-receipt" });
        } else {
          journal.append({
            type: "attempt.reconciled",
            actor: { kind: "system", id: "swarm-recovery" },
            payload: { attemptId: attempt.attemptId, ambiguous: true, reason: "unknown-execution-outcome" },
            idempotencyKey: `${runId}:reconciled:${attempt.attemptId}`,
          });
          resolved.push({ attemptId: attempt.attemptId, outcome: "ambiguous" });
        }
      }
      const current = journal.state();
      journal.append({
        type: "run.recovered",
        actor: { kind: "operator", id: "operator" },
        payload: { ambiguousAttemptIds: ambiguous.map((attempt) => attempt.attemptId), outcome: ambiguous.length ? "blocked-ambiguous" : "reconciled" },
        idempotencyKey: `${runId}:recovered:${current.seq}`,
      });
      if (ambiguous.length) {
        journal.append({ type: "run.blocked", actor: { kind: "operator", id: "operator" }, payload: { reason: "recovery-requires-explicit-resume" }, idempotencyKey: `${runId}:blocked:recovery:${current.seq}` });
      } else if (resume && current.run.state === "blocked") {
        journal.append({ type: "run.resumed", actor: { kind: "operator", id: "operator" }, payload: { reason: "recovery-resume" }, idempotencyKey: `${runId}:resume:${current.seq}` });
      }
      journal.writeSnapshot();
      this.emit(runId, { kind: "run.recovered" });
      if (resume) this.schedulePump(runId);
    }
    return {
      runId,
      ownership,
      snapshot,
      ambiguous: ambiguous.map((attempt) => ({ attemptId: attempt.attemptId, memberId: attempt.memberId, status: attempt.status, subagentId: attempt.subagentId, startedAt: attempt.startedAt })),
      resolved,
      diagnostics: state.diagnostics,
      projection: this.projection(runId),
    };
  }

  /** Bounded public projection for status consumers. */
  projection(runId) {
    const journal = this.journal(runId);
    const state = journal.state();
    const ownership = journal.ownerStatus();
    return projectSwarmRun(state, { ownership, digest: stateDigest(state) });
  }

  /** Paginated detail for an operator view; bodies only when explicitly requested. */
  detail(runId, { includeBodies = false, afterSeq = 0, limit = 50 } = {}) {
    const journal = this.journal(runId);
    const state = journal.state();
    const bodies = new Map();
    if (includeBodies) {
      for (const post of state.posts) {
        if (post.seq <= afterSeq) continue;
        try {
          bodies.set(post.postId, journal.readContent(post.contentRef)?.body ?? null);
        } catch {
          bodies.set(post.postId, null);
        }
      }
    }
    return projectSwarmDetail(state, { afterSeq, limit, bodies });
  }

  status(runId) {
    return this.projection(runId);
  }

  /**
   * The `limit` most recently created runs, oldest first, so the last row is the
   * newest. Run ids are random, so recency comes from the manifest's `createdAt`,
   * which create() writes before any event; a run without one cannot be ordered
   * and is skipped like a run whose journal cannot be projected.
   */
  list({ limit = 20 } = {}) {
    const dir = path.join(this.cwd, ".pi", "swarm", "runs");
    let names = [];
    try {
      names = fs.readdirSync(dir, { withFileTypes: true })
        .filter((entry) => entry.isDirectory() && /^swarm_[a-z0-9]+$/.test(entry.name))
        .map((entry) => entry.name);
    } catch {
      return [];
    }
    const created = [];
    for (const runId of names) {
      let manifest = null;
      try {
        manifest = this.journalFactory(runId).readManifest();
      } catch {
        continue;
      }
      const createdAt = Date.parse(manifest?.createdAt);
      if (Number.isFinite(createdAt)) created.push({ runId, createdAt });
    }
    created.sort((left, right) => (left.createdAt - right.createdAt) || left.runId.localeCompare(right.runId));
    return created.slice(-Math.max(1, limit)).map(({ runId }) => {
      try {
        return this.projection(runId);
      } catch {
        return null;
      }
    }).filter(Boolean);
  }

  /** Registered artifacts; `includeBodies` adds each artifact's registered body (summary, plan, evidence or patch metadata). */
  artifacts({ runId, includeBodies = false }) {
    const state = this.journal(runId).state();
    return Object.values(state.artifacts).map((artifact) => ({
      artifactId: artifact.artifactId,
      revision: artifact.revision,
      taskId: artifact.taskId,
      producerAttemptId: artifact.producerAttemptId,
      type: artifact.type,
      digest: artifact.digest,
      baseFingerprint: artifact.baseFingerprint,
      changedPaths: artifact.changedPaths,
      validation: artifact.validation,
      supersedes: artifact.supersedes,
      registeredSeq: artifact.registeredSeq,
      ...(includeBodies ? { body: clone(artifact.payload) } : {}),
    }));
  }

  graph({ runId }) {
    const state = this.journal(runId).state();
    const edges = [];
    for (const post of state.posts) {
      for (const recipient of post.recipientIds) {
        edges.push({ from: post.authorId, to: recipient, seq: post.seq, kind: post.kind, postId: post.postId });
      }
    }
    const dependencies = Object.values(state.tasks).flatMap((task) => (task.dependencies || []).map((dependency) => ({ from: dependency, to: task.taskId })));
    return { runId, communication: edges, dependencies };
  }

  export({ runId, file = null } = {}) {
    const journal = this.journal(runId);
    const state = journal.state();
    const packet = {
      schemaVersion: SWARM_SCHEMA_VERSION,
      runId,
      manifest: journal.readManifest(),
      digest: stateDigest(state),
      state: clone(state),
      events: journal.readEvents().events,
    };
    if (file) {
      const target = path.resolve(file);
      fs.mkdirSync(path.dirname(target), { recursive: true, mode: 0o700 });
      fs.writeFileSync(target, `${JSON.stringify(packet, null, 2)}\n`, { mode: 0o600, flag: "wx" });
    }
    return packet;
  }

  /** Replay an exported packet without side effects; used by the read-only fixture. */
  replayExport(packet) {
    if (!packet || packet.schemaVersion !== SWARM_SCHEMA_VERSION || !Array.isArray(packet.events)) throw runtimeError("SWARM_EXPORT_INVALID", "swarm export packet is malformed");
    const state = require("./swarm-reducer").reduceSwarmEvents(packet.events, packet.runId);
    const digest = stateDigest(state);
    return { runId: packet.runId, digest, matches: digest === packet.digest, projection: projectSwarmRun(state, { ownership: { present: false, live: false, reason: "replay" }, digest }) };
  }

  /**
   * Release ownership and interrupt owned attempts. Closing the parent ends the
   * active orchestration loop; the durable run stays inspectable and must be
   * reconciled and explicitly resumed, never resumed automatically.
   */
  async close({ cancelActive = true, reason = "parent-shutdown" } = {}) {
    if (this.closed) return { closed: true, runs: 0 };
    this.closed = true;
    let runs = 0;
    for (const [runId, entry] of this.runs) {
      runs += 1;
      if (entry.watchdogTimer) clearTimeout(entry.watchdogTimer);
      if (entry.wakeTimer) clearTimeout(entry.wakeTimer);
      if (entry.providerTimer) clearTimeout(entry.providerTimer);
      if (cancelActive) {
        for (const [attemptId, controller] of entry.controllers) {
          try {
            await this.executor?.interrupt?.({ runId, attemptId, reason });
          } catch {
            // Best effort.
          }
          controller.abort(runtimeError("SWARM_CLOSED", "swarm orchestration closed with the parent session"));
        }
        // Wait for the rollback, so the run worktree never keeps an untested candidate.
        if (entry.application) {
          entry.application.controller.abort(runtimeError("SWARM_CLOSED", "swarm orchestration closed with the parent session"));
          await entry.application.settled;
        }
      }
      if (entry.journal.ownerEpoch != null) {
        try {
          entry.journal.append({ type: "owner.released", actor: { kind: "system", id: "swarm-runtime" }, payload: { epoch: entry.journal.ownerEpoch, reason }, idempotencyKey: `${runId}:owner-released:${entry.journal.ownerEpoch}` });
        } catch {
          // The release below still fences the owner record.
        }
        entry.journal.releaseOwner();
      }
    }
    this.runs.clear();
    this.listeners.clear();
    return { closed: true, runs };
  }
}

module.exports = { SwarmService, SwarmRuntimeError, runtimeError, SWARM_PROJECTION_VERSION };
