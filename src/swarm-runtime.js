"use strict";

/**
 * Swarm runtime: the authoritative orchestration service.
 *
 * The service owns durable run state, scheduling and settlement. A model never
 * drives a transition: it proposes posts, tasks and plans through typed
 * operations, and this module validates them against the journal, the role
 * registry and the run's budgets. Child attempts are delegated to an injected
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
  newSwarmId,
  nowIso,
  sha256,
  clone,
  isTerminalRunState,
} = require("./swarm-contracts");
const { stateDigest, activeAttemptFor } = require("./swarm-reducer");
const scheduler = require("./swarm-scheduler");
const channel = require("./swarm-child-channel");
const { applyRoadmapPlan, reconcileRoadmapPlan } = require("./roadmap-plan-application");
const { projectSwarmRun, projectSwarmDetail } = require("./swarm-projection");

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
    env = process.env,
  } = {}) {
    this.cwd = cwd;
    // Environment defaults stay authoritative for limits; an explicit config
    // overrides admission and mutation but its limits are validated and merged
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
      entry = { runId, journal: this.journalFactory(runId), pumping: null, controllers: new Map(), watchdogTimer: null, lastWatchdog: null };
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
   * Mutating swarm members are not released in this version. The gate is
   * fail-closed: a run that declares any mutation-capable role is refused
   * instead of pretending a candidate verification and explicit apply exist.
   */
  assertReadOnlyMembership(members) {
    const mutating = [];
    for (const member of members) {
      const contract = this.roleContractFor(member.roleId);
      if (contract.mutationPolicy !== "forbidden") mutating.push({ handle: member.handle, roleId: contract.roleId, mutationPolicy: contract.mutationPolicy });
      if (contract.workspacePolicy === "handler-only") throw runtimeError("SWARM_ROLE_NOT_SIDE_CAR", `role ${contract.roleId} is handler-only and cannot join a swarm`);
    }
    if (mutating.length) {
      throw runtimeError("SWARM_MUTATION_NOT_RELEASED", "mutating swarm members are not released: the isolated candidate verification and explicit apply path is not implemented, so no run was started", { mutating, mutationConfig: this.config.mutation });
    }
  }

  /** Create a durable read-only swarm run and return its public projection. */
  create(input = {}, options = {}) {
    this.assertEnabled();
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
    this.assertReadOnlyMembership(memberSpecs);
    if (options.defer !== true) this.assertExecutor();

    const runId = newSwarmId("swarm");
    const journal = this.journal(runId);
    const memberIds = memberSpecs.map((spec) => newSwarmId("member"));
    const memberIdByHandle = new Map(memberSpecs.map((spec, index) => [spec.handle, memberIds[index]]));
    const taskSpecs = (input.tasks || []).map((taskInput) => validateTaskSpec({ ...taskInput, ownerMemberId: memberIdByHandle.get(String(taskInput.ownerHandle || "").replace(/^@/, "")) || taskInput.ownerMemberId }, { memberIds }));
    const cycles = detectTaskCycles(taskSpecs);
    if (cycles.length) throw runtimeError("SWARM_TASK_CYCLE", `swarm task dependencies contain a cycle: ${cycles.map((cycle) => cycle.join(" -> ")).join("; ")}`);
    for (const spec of taskSpecs) {
      for (const dependency of spec.dependencies) if (!taskSpecs.some((task) => task.taskId === dependency)) throw runtimeError("SWARM_TASK_DEPENDENCY_UNKNOWN", `task ${spec.taskId} depends on an unknown task: ${dependency}`);
    }

    journal.createManifest({ task, title: String(input.title || task).slice(0, 240), parentSessionId: input.parentSessionId || null, parentBranchId: input.parentBranchId || null, mutation: "read-only", limits });
    const ownership = journal.acquireOwner({ reason: "run-create" });
    if (!ownership.owned) throw runtimeError("SWARM_RUN_OWNED", `swarm run could not be created: ${ownership.reason}`);
    const actor = validateActor({ kind: "operator", id: String(input.operatorId || input.parentSessionId || "operator") });
    const deadlineAt = new Date(this.clock() + limits.wallClockMs).toISOString();

    journal.append({ type: "owner.acquired", actor, payload: { epoch: ownership.epoch, pid: processIdentity().pid, reason: "run-create" }, idempotencyKey: `${runId}:owner:${ownership.epoch}` });
    journal.append({
      type: "run.created",
      actor,
      payload: { task, title: String(input.title || task).slice(0, 240), limits, mutation: "read-only", parentSessionId: input.parentSessionId || null, parentBranchId: input.parentBranchId || null, deadlineAt },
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
    if (options.defer !== true) {
      this.armDeadline(runId);
      this.schedulePump(runId);
    }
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
    const journal = this.journal(runId);
    if (journal.ownerEpoch == null) {
      const ownership = journal.acquireOwner({ reason: "resume-ownership" });
      if (!ownership.owned) throw runtimeError("SWARM_RUN_NOT_OWNED", `swarm run ${runId} is owned elsewhere: ${ownership.reason}`, { ownership });
    }
    return journal;
  }

  /** Accept one board post. Content is stored privately; only metadata is public. */
  post({ runId, author = { kind: "operator", id: "operator" }, recipients, kind, text, taskId = null, correlationId = null, causationId = null, idempotencyKey = null } = {}) {
    const journal = this.ownedJournal(runId);
    const state = journal.state();
    if (!["planning", "running", "paused", "blocked"].includes(state.run.state)) throw runtimeError("SWARM_RUN_NOT_POSTABLE", `run ${runId} is ${state.run.state}; the board is closed`);
    const actor = validateActor(author);
    if (actor.kind === "member" && !state.members[actor.id]) throw runtimeError("SWARM_POST_AUTHOR_UNKNOWN", `post author is not a run member: ${actor.id}`);
    if (actor.kind === "member") {
      const attempt = activeAttemptFor(state, actor.id);
      if (!attempt) throw runtimeError("SWARM_POST_NOT_ACTIVE", `member ${actor.id} has no active activation`);
    }
    const limits = state.run.limits || DEFAULT_SWARM_LIMITS;
    if (state.run.postsUsed >= limits.maxPosts) throw runtimeError("SWARM_POST_BUDGET", `run ${runId} reached its ${limits.maxPosts}-post budget`);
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
    const limits = state.run.limits || DEFAULT_SWARM_LIMITS;
    const corrections = task ? (state.run.corrections?.[task.taskId] || 0) : 0;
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
      posts,
      postsTruncated: activation.deliveryTruncated === true,
      correctionsRemaining: Math.max(0, limits.maxCorrections - corrections),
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
          taskRevision: activation.taskRevision,
          leaseEpoch: journal.ownerEpoch,
          continuityMode: continuity.mode,
          predecessorAttemptId: continuity.predecessorAttemptId,
          deliveredSeqs: activation.deliveredSeqs,
          deliveredPostIds: activation.deliveredPostIds,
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
        const yieldRecord = channel.takeSwarmYield(controlDir, attemptId);
        return { attemptId, memberId: member.memberId, raw, ingested, yieldRecord };
      } catch (error) {
        acknowledgeLaunch({});
        const ingested = this.ingestInbound(runId, attemptId, { journal });
        return { attemptId, memberId: member.memberId, error, ingested, yieldRecord: channel.takeSwarmYield(controlDir, attemptId) };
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
    const quotaCodes = new Set(["SUBAGENT_QUEUE_TIMEOUT", "SUBAGENT_QUEUE_SATURATED", "SUBAGENT_PREFLIGHT_BLOCKED", "PROVIDER_QUOTA_EXCEEDED", "PROVIDER_RATE_LIMITED", "ROLE_ROLLOUT_DENIED"]);
    const blockedKind = error && quotaCodes.has(String(error.code || "")) ? "quota" : null;
    return {
      attemptId: settlement?.attemptId || null,
      memberId: settlement?.memberId || null,
      resultStatus,
      disposition,
      reason: error?.code || raw.reason || (yieldDisposition ? `yield-${yieldDisposition}` : null),
      blockedKind,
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
    const normalized = this.normalizeSettlement(settlement);
    const attempt = normalized.attemptId ? state.attempts[normalized.attemptId] : null;
    if (!attempt) return null;
    if (!["reserved", "launched"].includes(attempt.status)) return null;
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
      },
      idempotencyKey: `${runId}:settled:${attempt.attemptId}`,
    });
    if (normalized.blockedKind) {
      journal.append({
        type: "budget.blocked",
        actor: { kind: "system", id: "swarm-runtime" },
        payload: { memberId: attempt.memberId, kind: normalized.blockedKind, reason: normalized.reason || "quota", dedupeKey: `quota:${attempt.memberId}:${normalized.reason || "quota"}` },
        idempotencyKey: `${runId}:quota:${attempt.attemptId}`,
      });
    }
    for (const artifact of normalized.artifacts) this.registerArtifact(runId, { ...artifact, producerAttemptId: attempt.attemptId, taskId: artifact.taskId || attempt.taskId }, journal);
    if (normalized.verification) this.recordVerification(runId, { ...normalized.verification, verifierAttemptId: attempt.attemptId }, journal);
    return normalized;
  }

  /**
   * Register an immutable artifact. This release accepts evidence packets and
   * verification receipts only: a proposed patch requires the isolated
   * candidate pipeline, which is not released, so it is refused rather than
   * stored as if it could be applied.
   */
  registerArtifact(runId, artifact, journal = this.journal(runId)) {
    if (!artifact || !artifact.type) throw runtimeError("SWARM_ARTIFACT_INVALID", "swarm artifact requires a type");
    if (artifact.type === "proposed_patch") throw runtimeError("SWARM_MUTATION_NOT_RELEASED", "proposed patches cannot be registered: the isolated candidate pipeline is not released");
    if (!["evidence_packet", "verification_receipt"].includes(artifact.type)) throw runtimeError("SWARM_ARTIFACT_TYPE_INVALID", `unsupported swarm artifact type: ${artifact.type}`);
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
      this.step(runId).catch(() => {
        // A failed step leaves durable state intact; the caller sees the error
        // through status/reconcile instead of an unhandled rejection.
      });
    });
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
      // Settlement is decided before any further activation: once every task is
      // settled and every declared artifact verified, waking members to read
      // remaining posts would spend inference without changing the outcome.
      const outcome = scheduler.runOutcomeCandidate(state);
      if (outcome) {
        const settledState = await this.settleRun(runId, outcome);
        return { terminal: true, state: settledState, launched, reason: outcome.state };
      }
      const plan = scheduler.nextActivations(state, { now: this.clock(), limits: state.run.limits || DEFAULT_SWARM_LIMITS });
      if (plan.reason === "run-deadline-exceeded") {
        await this.handleDeadline(runId);
        return { terminal: true, state: journal.state(), launched, reason: "run-deadline-exceeded" };
      }
      if (plan.activations.length) {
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
      if (plan.quiescent) {
        this.recordWatchdog(runId, plan);
        return { terminal: false, quiescent: true, reason: plan.reason, state: journal.state() };
      }
      return { terminal: false, reason: plan.reason, state: journal.state() };
    }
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
    this.emit(runId);
    return journal.state();
  }

  async settleRun(runId, outcome) {
    const journal = this.journal(runId);
    const state = journal.state();
    let roadmapReconciliation = null;
    if (state.run.roadmapBinding?.applied) {
      try {
        roadmapReconciliation = await this.roadmapReconciler({ cwd: this.cwd, application: state.run.roadmapBinding, runId, status: outcome.state === "succeeded" ? "succeeded" : "failed", reason: `swarm-${outcome.state}` });
        if (roadmapReconciliation?.reconciled !== true) throw new Error("roadmap reconciliation did not confirm settlement");
      } catch (error) {
        journal.append({
          type: "run.settled",
          actor: { kind: "system", id: "swarm-runtime" },
          payload: { state: "failed", reason: "roadmap-reconciliation-failed", applied: false, error: String(error?.message || error) },
          idempotencyKey: `${runId}:settled`,
        });
        journal.writeSnapshot();
        this.emit(runId);
        return journal.state();
      }
    }
    journal.append({
      type: "run.settled",
      actor: { kind: "system", id: "swarm-runtime" },
      payload: { state: outcome.state, reason: outcome.reason, applied: outcome.applied === true, unverified: clone(outcome.unverified || []), roadmapReconciliation },
      idempotencyKey: `${runId}:settled`,
    });
    journal.writeSnapshot();
    this.emit(runId);
    return journal.state();
  }

  /** Record new watchdog findings, deduplicated by state and epoch. */
  recordWatchdog(runId, plan = null) {
    const journal = this.journal(runId);
    const state = journal.state();
    const limits = state.run.limits || DEFAULT_SWARM_LIMITS;
    const findings = scheduler.watchdogFindings(state, { now: this.clock(), limits });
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

  pause({ runId, actor = { kind: "operator", id: "operator" }, reason = "operator-pause" } = {}) {
    const journal = this.ownedJournal(runId);
    const state = journal.state();
    if (isTerminalRunState(state.run.state)) throw runtimeError("SWARM_RUN_TERMINAL", `run ${runId} is ${state.run.state}`);
    if (state.run.state === "paused") return this.projection(runId);
    journal.append({ type: "run.paused", actor: validateActor(actor), payload: { reason }, idempotencyKey: `${runId}:pause:${state.seq}` });
    journal.writeSnapshot();
    this.emit(runId, { kind: "run.paused" });
    return this.projection(runId);
  }

  resume({ runId, actor = { kind: "operator", id: "operator" }, reason = "operator-resume" } = {}) {
    const journal = this.ownedJournal(runId);
    const state = journal.state();
    if (isTerminalRunState(state.run.state)) throw runtimeError("SWARM_RUN_TERMINAL", `run ${runId} is ${state.run.state}`);
    if (!state.run.planApproved) throw runtimeError("SWARM_PLAN_NOT_APPROVED", `run ${runId} has no approved plan; approve it before resuming`);
    journal.append({ type: "run.resumed", actor: validateActor(actor), payload: { reason }, idempotencyKey: `${runId}:resume:${state.seq}` });
    journal.writeSnapshot();
    this.emit(runId, { kind: "run.resumed" });
    this.schedulePump(runId);
    return this.projection(runId);
  }

  cancel({ runId, actor = { kind: "operator", id: "operator" }, reason = "operator-cancel" } = {}) {
    const journal = this.ownedJournal(runId);
    const state = journal.state();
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
   * Request one bounded correction of a task revision. The obsolete artifact and
   * its verification stay historical; a new revision is created and the prior
   * verification is invalidated rather than overwritten.
   */
  requestCorrection({ runId, taskId, artifactId = null, note, actor = { kind: "operator", id: "operator" } } = {}) {
    const journal = this.ownedJournal(runId);
    const state = journal.state();
    if (isTerminalRunState(state.run.state)) throw runtimeError("SWARM_RUN_TERMINAL", `run ${runId} is ${state.run.state}; a settled run cannot be corrected`);
    const task = state.tasks[taskId];
    if (!task) throw runtimeError("SWARM_TASK_UNKNOWN", `run ${runId} has no task ${taskId}`);
    const limits = state.run.limits || DEFAULT_SWARM_LIMITS;
    const rounds = (state.run.corrections?.[taskId] || 0) + 1;
    if (rounds > limits.maxCorrections) {
      journal.append({ type: "task.blocked", actor: validateActor(actor), payload: { taskId, reason: "correction-cap-exceeded" }, idempotencyKey: `${runId}:task-blocked:${taskId}:${rounds}` });
      journal.append({ type: "run.blocked", actor: validateActor(actor), payload: { reason: "correction-cap-exceeded" }, idempotencyKey: `${runId}:blocked:${taskId}:${rounds}` });
      journal.writeSnapshot();
      this.emit(runId, { kind: "run.blocked", reason: "correction-cap-exceeded" });
      return { blocked: true, reason: "correction-cap-exceeded", projection: this.projection(runId) };
    }
    const body = validatePostText(note || "Correction requested for the referenced artifact revision.", { maxPostChars: limits.maxPostChars });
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
        ownedPaths: task.ownedPaths,
        correctionOf: task.correctionOf || taskId,
        artifactId,
      },
      idempotencyKey: `${runId}:task:${taskId}:${nextRevision}`,
    });
    const invalidated = [];
    for (const verification of Object.values(state.verifications)) {
      if (verification.invalidatedSeq) continue;
      if (artifactId && verification.artifactId !== artifactId) continue;
      journal.append({ type: "verification.invalidated", actor: validateActor(actor), payload: { verificationId: verification.verificationId, reason: "correction-requested" }, idempotencyKey: `${runId}:verification-invalidated:${verification.verificationId}` });
      invalidated.push(verification.verificationId);
    }
    const contentId = newSwarmId("content");
    const stored = journal.writeContent({ contentId, body });
    const postId = newSwarmId("post");
    journal.append({
      type: "post.accepted",
      actor: validateActor(actor),
      payload: {
        postId,
        authorId: actor.id,
        authorKind: actor.kind,
        recipientIds: [task.ownerMemberId],
        kind: "correction_request",
        taskId,
        taskRevision: nextRevision,
        correlationId: taskId,
        contentRef: contentId,
        contentSha256: stored.digest,
        bodyChars: stored.chars,
      },
      idempotencyKey: `${runId}:post:${postId}`,
    });
    journal.writeSnapshot();
    this.emit(runId, { kind: "task.revised", taskId });
    this.schedulePump(runId);
    return { blocked: false, taskId, revision: nextRevision, invalidatedVerifications: invalidated, projection: this.projection(runId) };
  }

  /**
   * Reconcile a run after a restart. Without ownership this is read-only: it
   * reports ambiguous attempts and never re-executes anything. With an explicit
   * takeover it fences a provably dead owner; an uncertain owner requires the
   * operator-forced path, which is recorded as such.
   */
  async reconcile({ runId, takeover = false, force = false, resume = false } = {}) {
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
            resolution = await this.resolveAttempt({ runId, attempt });
          } catch {
            resolution = null;
          }
        }
        if (resolution?.settled) {
          // A stored receipt is durable evidence of the real outcome, so the
          // attempt is settled from it rather than re-executed.
          this.applySettlement(runId, {
            attemptId: attempt.attemptId,
            memberId: attempt.memberId,
            raw: {
              resultStatus: resolution.resultStatus,
              subagentId: resolution.subagentId || attempt.subagentId || null,
              receiptId: resolution.receiptId || null,
              artifacts: resolution.artifacts || [],
              verification: resolution.verification || null,
            },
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
    return projectSwarmRun(state, { now: this.clock(), ownership, digest: stateDigest(state) });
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
    return projectSwarmDetail(state, { now: this.clock(), afterSeq, limit, bodies });
  }

  status(runId) {
    return this.projection(runId);
  }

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
    return names.sort().slice(-Math.max(1, limit)).map((runId) => {
      try {
        return this.projection(runId);
      } catch {
        return null;
      }
    }).filter(Boolean);
  }

  artifacts({ runId }) {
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
    return { runId: packet.runId, digest, matches: digest === packet.digest, projection: projectSwarmRun(state, { now: this.clock(), ownership: { present: false, live: false, reason: "replay" }, digest }) };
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
      if (entry.deadlineTimer) clearTimeout(entry.deadlineTimer);
      if (entry.watchdogTimer) clearTimeout(entry.watchdogTimer);
      if (cancelActive) {
        for (const [attemptId, controller] of entry.controllers) {
          try {
            await this.executor?.interrupt?.({ runId, attemptId, reason });
          } catch {
            // Best effort.
          }
          controller.abort(runtimeError("SWARM_CLOSED", "swarm orchestration closed with the parent session"));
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

  /** Arm the single run-deadline timer; timers are for deadlines, not polling. */
  armDeadline(runId) {
    const entry = this.entry(runId);
    if (entry.deadlineTimer) return entry.deadlineTimer;
    const state = entry.journal.state();
    const deadline = Date.parse(state.run.deadlineAt || "");
    if (!Number.isFinite(deadline)) return null;
    const delay = Math.max(0, deadline - this.clock());
    entry.deadlineTimer = setTimeout(() => {
      this.handleDeadline(runId).catch(() => {});
    }, delay);
    entry.deadlineTimer.unref?.();
    return entry.deadlineTimer;
  }

  async handleDeadline(runId) {
    const journal = this.journal(runId);
    const state = journal.state();
    if (isTerminalRunState(state.run.state)) return this.projection(runId);
    const entry = this.entry(runId);
    for (const [attemptId, controller] of entry.controllers) {
      try {
        await this.executor?.interrupt?.({ runId, attemptId, reason: "run-deadline" });
      } catch {
        // Best effort.
      }
      controller.abort(runtimeError("SWARM_DEADLINE", "swarm run deadline exceeded"));
    }
    journal.append({
      type: "run.settled",
      actor: { kind: "system", id: "swarm-runtime" },
      payload: { state: "timed_out", reason: "run-deadline-exceeded", applied: false },
      idempotencyKey: `${runId}:settled`,
    });
    journal.writeSnapshot();
    this.emit(runId, { kind: "run.timed_out" });
    return this.projection(runId);
  }
}

module.exports = { SwarmService, SwarmRuntimeError, runtimeError, SWARM_PROJECTION_VERSION };
