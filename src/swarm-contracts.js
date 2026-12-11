"use strict";

/**
 * Swarm wire contract: versioned schemas, bounded limits and validators for the
 * event-driven collaboration layer.
 *
 * Everything in this module is pure. It never reads the filesystem, a provider
 * or a model. The runtime, journal and scheduler all validate through these
 * functions so a single rule decides what a run, member, task, post or event
 * may contain.
 */

const crypto = require("node:crypto");
const { scanText } = require("./privacy-guard-scan");

const SWARM_SCHEMA_VERSION = 1;
const SWARM_EVENT_VERSION = 1;
const SWARM_PROJECTION_VERSION = 1;
const SWARM_CONTRACT_VERSION = "swarm-v1";

const RUN_STATES = Object.freeze([
  "created",
  "planning",
  "running",
  "paused",
  "blocked",
  "cancelling",
  "succeeded",
  "partial",
  "failed",
  "cancelled",
  "timed_out",
]);
const TERMINAL_RUN_STATES = Object.freeze(["succeeded", "partial", "failed", "cancelled", "timed_out"]);

const MEMBER_STATES = Object.freeze([
  "registered",
  "runnable",
  "active",
  "waiting",
  "blocked_dependency",
  "blocked_quota",
  "blocked_approval",
  "paused",
  "retired",
  "failed",
]);
const TERMINAL_MEMBER_STATES = Object.freeze(["retired", "failed"]);
/** States in which the member occupies no inference slot. */
const IDLE_MEMBER_STATES = Object.freeze(["registered", "runnable", "waiting", "blocked_dependency", "blocked_quota", "blocked_approval", "paused"]);

const TASK_STATES = Object.freeze(["pending", "assigned", "in_progress", "blocked", "settled", "superseded", "failed"]);
/** Task states in which the task can no longer change and holds no dependency open. */
const TERMINAL_TASK_STATES = Object.freeze(["settled", "superseded", "failed"]);

const POST_KINDS = Object.freeze([
  "assignment",
  "question",
  "answer",
  "interface_proposal",
  "interface_decision",
  "blocker",
  "dependency_request",
  "progress_summary",
  "artifact_ready",
  "review_finding",
  "correction_request",
  "verification_result",
  "operator_instruction",
  "system_notice",
]);

/**
 * What an activation declares about its own end. This is advisory input to the
 * reducer: the role result stays authoritative for success, and the runtime
 * derives the member's next state from both.
 */
const DISPOSITIONS = Object.freeze([
  "completed",
  "needs_input",
  "blocked_dependency",
  "blocked_approval",
  "interface_proposal",
  "correction_requested",
]);

const ATTEMPT_STATUSES = Object.freeze(["reserved", "launched", "settled", "reconciled", "abandoned"]);
const CONTINUITY_MODES = Object.freeze(["linked-continuation", "context-packet"]);

const ARTIFACT_TYPES = Object.freeze(["proposed_patch", "evidence_packet", "verification_receipt"]);
const ARTIFACT_VALIDATION_STATES = Object.freeze(["unverified", "verified", "rejected", "superseded"]);

/** Mutation is opt-in twice: the environment admits it and the run asks for it. */
const MUTATION_MODES = Object.freeze(["read-only", "isolated"]);

const EVENT_TYPES = Object.freeze([
  "run.created",
  "run.plan_proposed",
  "run.plan_approved",
  "run.paused",
  "run.resumed",
  "run.blocked",
  "run.cancel_requested",
  "run.settled",
  "run.recovered",
  "run.reopened",
  "member.registered",
  "member.retired",
  "member.profile_changed",
  "task.assigned",
  "task.revised",
  "task.blocked",
  "task.settled",
  "post.accepted",
  "post.delivered",
  "attempt.reserved",
  "attempt.launched",
  "attempt.settled",
  "attempt.reconciled",
  "artifact.registered",
  "artifact.superseded",
  "candidate.built",
  "candidate.invalidated",
  "verification.recorded",
  "verification.invalidated",
  "budget.blocked",
  "watchdog.finding",
  "application.recorded",
  "owner.acquired",
  "owner.released",
]);

const ACTOR_KINDS = Object.freeze(["operator", "member", "system"]);

/** Upper bounds for every configurable limit. A request above these is rejected. */
const SWARM_LIMIT_BOUNDS = Object.freeze({
  maxMembers: { min: 1, max: 8 },
  maxConcurrentAttempts: { min: 1, max: 8 },
  maxPostChars: { min: 256, max: 65536 },
  maxDeliveryPosts: { min: 1, max: 64 },
  maxDeliveryBytes: { min: 1024, max: 262144 },
  watchdogIntervalMs: { min: 5_000, max: 10 * 60_000 },
  maxAttemptRetries: { min: 0, max: 10 },
  maxAutoCorrections: { min: 0, max: 10 },
  testCommandTimeoutMs: { min: 60_000, max: 6 * 60 * 60_000 },
  providerBackoffMs: { min: 100, max: 10 * 60_000 },
});

/**
 * `maxAttemptRetries` bounds how often a member is re-activated automatically
 * after consecutive failed attempts, and `maxAutoCorrections` how often a failed
 * verdict or a failed post-apply test is returned to a producer per task. Both
 * only bound what the runtime does on its own, so an unattended run always ends;
 * operator corrections and re-admissions are not counted against them.
 * `testCommandTimeoutMs` bounds each test command the runtime runs in the
 * run worktree after applying a verified candidate, so a hung command cannot keep
 * a run from settling. `providerBackoffMs` is the first wait, doubling up to
 * `PROVIDER_BACKOFF_MAX_MS`, before a run blocked on an unavailable model
 * provider probes it again, and before a member whose model request failed is
 * retried.
 */
const DEFAULT_SWARM_LIMITS = Object.freeze({
  maxMembers: 4,
  maxConcurrentAttempts: 2,
  maxPostChars: 8192,
  maxDeliveryPosts: 32,
  maxDeliveryBytes: 32768,
  watchdogIntervalMs: 30_000,
  maxAttemptRetries: 2,
  maxAutoCorrections: 3,
  testCommandTimeoutMs: 60 * 60_000,
  providerBackoffMs: 30_000,
});
const PROVIDER_BACKOFF_MAX_MS = 10 * 60_000;

/** The wait before the `count`-th consecutive provider retry or probe. */
function providerBackoffDelay(limits, count) {
  const initial = Number(limits?.providerBackoffMs || DEFAULT_SWARM_LIMITS.providerBackoffMs);
  return Math.min(initial * 2 ** Math.max(0, count - 1), PROVIDER_BACKOFF_MAX_MS);
}

const HANDLE_PATTERN = /^[a-z][a-z0-9_-]{0,31}$/;
const ID_PATTERN = /^[a-z][a-z0-9_]{0,79}$/;

class SwarmContractError extends Error {
  constructor(code, message) {
    super(message);
    this.name = "SwarmContractError";
    this.code = code;
  }
}

function contractError(code, message) {
  return new SwarmContractError(code, message);
}

function nowIso() {
  return new Date().toISOString();
}

function sha256(value) {
  const buffer = Buffer.isBuffer(value) ? value : Buffer.from(typeof value === "string" ? value : JSON.stringify(value));
  return crypto.createHash("sha256").update(buffer).digest("hex");
}

function shortHash(value) {
  return sha256(value).slice(0, 12);
}

function newSwarmId(prefix) {
  return `${prefix}_${crypto.randomBytes(8).toString("hex")}`;
}

function clone(value) {
  return value == null ? value : JSON.parse(JSON.stringify(value));
}

function boundedInt(value, name, bounds) {
  const number = Number(value);
  if (!Number.isInteger(number) || number < bounds.min || number > bounds.max) {
    throw contractError("SWARM_LIMIT_INVALID", `${name} must be an integer in [${bounds.min}, ${bounds.max}]`);
  }
  return number;
}

/**
 * Resolve the swarm configuration from the environment. Swarm admission is off
 * unless PI_SWARM_ENABLED=1. Whether a run edits files is chosen per run, not
 * here: the policy enforcer authorizes what an editing run may apply.
 */
function resolveSwarmConfig(env = process.env) {
  const read = (name, fallback, bounds) => {
    const raw = env[name];
    if (raw === undefined || raw === "") return fallback;
    const parsed = Number(raw);
    if (!Number.isFinite(parsed)) throw contractError("SWARM_LIMIT_INVALID", `${name} must be a number`);
    return boundedInt(parsed, name, bounds);
  };
  const limits = {
    maxMembers: read("PI_SWARM_MAX_MEMBERS", DEFAULT_SWARM_LIMITS.maxMembers, SWARM_LIMIT_BOUNDS.maxMembers),
    maxConcurrentAttempts: read("PI_SWARM_CONCURRENCY", DEFAULT_SWARM_LIMITS.maxConcurrentAttempts, SWARM_LIMIT_BOUNDS.maxConcurrentAttempts),
    maxPostChars: read("PI_SWARM_MAX_POST_CHARS", DEFAULT_SWARM_LIMITS.maxPostChars, SWARM_LIMIT_BOUNDS.maxPostChars),
    maxDeliveryPosts: read("PI_SWARM_MAX_DELIVERY_POSTS", DEFAULT_SWARM_LIMITS.maxDeliveryPosts, SWARM_LIMIT_BOUNDS.maxDeliveryPosts),
    maxDeliveryBytes: read("PI_SWARM_MAX_DELIVERY_BYTES", DEFAULT_SWARM_LIMITS.maxDeliveryBytes, SWARM_LIMIT_BOUNDS.maxDeliveryBytes),
    watchdogIntervalMs: read("PI_SWARM_WATCHDOG_MS", DEFAULT_SWARM_LIMITS.watchdogIntervalMs, SWARM_LIMIT_BOUNDS.watchdogIntervalMs),
    maxAttemptRetries: read("PI_SWARM_MAX_ATTEMPT_RETRIES", DEFAULT_SWARM_LIMITS.maxAttemptRetries, SWARM_LIMIT_BOUNDS.maxAttemptRetries),
    maxAutoCorrections: read("PI_SWARM_MAX_AUTO_CORRECTIONS", DEFAULT_SWARM_LIMITS.maxAutoCorrections, SWARM_LIMIT_BOUNDS.maxAutoCorrections),
    testCommandTimeoutMs: read("PI_SWARM_TEST_TIMEOUT_MS", DEFAULT_SWARM_LIMITS.testCommandTimeoutMs, SWARM_LIMIT_BOUNDS.testCommandTimeoutMs),
    providerBackoffMs: read("PI_SWARM_PROVIDER_BACKOFF_MS", DEFAULT_SWARM_LIMITS.providerBackoffMs, SWARM_LIMIT_BOUNDS.providerBackoffMs),
  };
  return Object.freeze({
    schemaVersion: SWARM_SCHEMA_VERSION,
    contractVersion: SWARM_CONTRACT_VERSION,
    enabled: env.PI_SWARM_ENABLED === "1",
    limits,
    source: "environment",
  });
}

/** Merge per-run overrides into the resolved limits, refusing anything outside the bounds. */
function resolveRunLimits(overrides = {}, base = DEFAULT_SWARM_LIMITS) {
  const limits = { ...base };
  for (const [name, value] of Object.entries(overrides || {})) {
    if (value === undefined || value === null) continue;
    const bounds = SWARM_LIMIT_BOUNDS[name];
    if (!bounds) throw contractError("SWARM_LIMIT_UNKNOWN", `unknown swarm limit: ${name}`);
    limits[name] = boundedInt(value, name, bounds);
  }
  return Object.freeze(limits);
}

/**
 * Strip terminal escapes and control characters from peer-supplied text. The
 * board is data, never rendered as executable markup; a body that carries
 * escape sequences is neutralized rather than echoed.
 */
function sanitizePostText(value) {
  const text = String(value == null ? "" : value)
    .replace(/\r\n?/g, "\n")
    // OSC sequences, then CSI sequences, then single-character escapes.
    .replace(/\u001b\][^\u0007\u001b]*(?:\u0007|\u001b\\)/g, "")
    .replace(/\u001b\[[0-9;?]*[ -/]*[@-~]/g, "")
    .replace(/\u001b[@-Z\\-_]/g, "")
    // C0 controls except tab and newline, plus DEL and C1 controls.
    .replace(/[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f-\u009f]/g, "")
    // Bidirectional overrides that could reorder a rendered board line.
    .replace(/[\u202a-\u202e\u2066-\u2069]/g, "");
  return text.trim();
}

function normalizeHandle(value) {
  return String(value || "").trim().replace(/^@/, "").toLowerCase();
}

function assertHandle(value) {
  const handle = normalizeHandle(value);
  if (!HANDLE_PATTERN.test(handle)) throw contractError("SWARM_HANDLE_INVALID", `invalid member handle: ${value}`);
  return handle;
}

function assertId(value, kind) {
  const id = String(value || "").trim();
  if (!ID_PATTERN.test(id)) throw contractError("SWARM_ID_INVALID", `invalid ${kind} id: ${value}`);
  return id;
}

/** Validate a post body against size and the existing secret scanner. */
function validatePostText(text, { maxPostChars = DEFAULT_SWARM_LIMITS.maxPostChars, file = "swarm-post" } = {}) {
  const sanitized = sanitizePostText(text);
  if (!sanitized) throw contractError("SWARM_POST_EMPTY", "swarm post body is empty");
  if (sanitized.length > maxPostChars) throw contractError("SWARM_POST_TOO_LARGE", `swarm post body exceeds ${maxPostChars} characters`);
  const scan = scanText(file, sanitized);
  const findings = (scan.findings || []).filter((finding) => finding.severity === "high");
  if (findings.length) throw contractError("SWARM_POST_SECRET_SUSPECTED", "swarm post body matched a credential pattern and was refused");
  return sanitized;
}

function validatePostKind(kind) {
  const value = String(kind || "");
  if (!POST_KINDS.includes(value)) throw contractError("SWARM_POST_KIND_INVALID", `invalid swarm post kind: ${kind}`);
  return value;
}

/**
 * Resolve member ids, handles, groups and @all against the run's membership.
 * The leading @ is optional: the board and delivery packets show bare handles,
 * so a member replying to an author by that name must resolve. Resolution
 * happens when the post is accepted, so a later membership revision never
 * retroactively delivers an old post to a new member. The author is removed
 * from the resolved set: a member cannot wake itself through the board.
 */
function resolveRecipients({ recipients, members, authorMemberId }) {
  const byHandle = new Map();
  const byGroup = new Map();
  for (const member of members || []) {
    byHandle.set(normalizeHandle(member.handle), member.memberId);
    for (const group of member.groupIds || []) {
      if (!byGroup.has(group)) byGroup.set(group, []);
      byGroup.get(group).push(member.memberId);
    }
  }
  const requested = Array.isArray(recipients) ? recipients : [recipients];
  if (!requested.length) throw contractError("SWARM_RECIPIENTS_REQUIRED", "a swarm post requires at least one recipient");
  const resolved = new Set();
  const unknown = [];
  const memberIds = new Set([...byHandle.values()]);
  for (const entry of requested) {
    const token = String(entry || "").trim();
    if (!token) continue;
    if (memberIds.has(token)) {
      resolved.add(token);
      continue;
    }
    const name = normalizeHandle(token);
    if (name === "all") for (const member of members || []) resolved.add(member.memberId);
    else if (byHandle.has(name)) resolved.add(byHandle.get(name));
    else if (byGroup.has(name)) for (const id of byGroup.get(name)) resolved.add(id);
    else unknown.push(token);
  }
  if (unknown.length) throw contractError("SWARM_RECIPIENT_UNKNOWN", `unknown swarm recipient: ${unknown.join(", ")}`);
  if (authorMemberId) resolved.delete(authorMemberId);
  if (!resolved.size) throw contractError("SWARM_RECIPIENTS_EMPTY", "resolved recipients are empty after removing the author");
  return [...resolved].sort();
}

/** Deterministic cycle detection over task dependency edges. */
function detectTaskCycles(tasks) {
  const graph = new Map();
  for (const task of tasks || []) graph.set(task.taskId, [...new Set(task.dependencies || [])]);
  const cycles = [];
  const state = new Map();
  const stack = [];
  const visit = (taskId) => {
    if (state.get(taskId) === "done") return;
    if (state.get(taskId) === "visiting") {
      const start = stack.indexOf(taskId);
      cycles.push([...stack.slice(start), taskId]);
      return;
    }
    state.set(taskId, "visiting");
    stack.push(taskId);
    for (const dependency of graph.get(taskId) || []) {
      if (!graph.has(dependency)) continue;
      visit(dependency);
    }
    stack.pop();
    state.set(taskId, "done");
  };
  for (const taskId of graph.keys()) visit(taskId);
  return cycles;
}

function validateTaskSpec(input = {}, { memberIds = [] } = {}) {
  const taskId = assertId(input.taskId, "task");
  const owner = String(input.ownerMemberId || "");
  if (!memberIds.includes(owner)) throw contractError("SWARM_TASK_OWNER_UNKNOWN", `task ${taskId} owner is not a run member: ${owner}`);
  const scope = sanitizePostText(input.scope);
  if (!scope) throw contractError("SWARM_TASK_SCOPE_REQUIRED", `task ${taskId} requires a scope`);
  const acceptance = (input.acceptanceCriteria || []).map((item) => sanitizePostText(item)).filter(Boolean);
  if (!acceptance.length) throw contractError("SWARM_TASK_ACCEPTANCE_REQUIRED", `task ${taskId} requires at least one acceptance criterion`);
  const dependencies = [...new Set((input.dependencies || []).map((value) => String(value)))];
  const expectedArtifacts = [...new Set((input.expectedArtifacts || []).map((value) => String(value)))];
  for (const type of expectedArtifacts) {
    if (!ARTIFACT_TYPES.includes(type)) throw contractError("SWARM_ARTIFACT_TYPE_INVALID", `task ${taskId} declares an invalid artifact type: ${type}`);
  }
  const priority = Number.isFinite(Number(input.priority)) ? Math.max(0, Math.floor(Number(input.priority))) : 0;
  return {
    taskId,
    revision: Math.max(1, Math.floor(Number(input.revision || 1))),
    ownerMemberId: owner,
    scope,
    acceptanceCriteria: acceptance.slice(0, 16),
    dependencies,
    expectedArtifacts,
    priority,
    status: TASK_STATES.includes(input.status) ? input.status : "pending",
    correctionOf: input.correctionOf ? assertId(input.correctionOf, "task") : null,
  };
}

function validateMemberSpec(input = {}, { roleIds = [] } = {}) {
  const handle = assertHandle(input.handle);
  const roleId = String(input.roleId || "");
  if (!roleIds.includes(roleId)) throw contractError("SWARM_ROLE_UNKNOWN", `member ${handle} names an unregistered role: ${roleId}`);
  const brief = sanitizePostText(input.brief);
  if (!brief) throw contractError("SWARM_MEMBER_BRIEF_REQUIRED", `member ${handle} requires a bounded brief`);
  const groupIds = [...new Set((input.groupIds || []).map((group) => assertHandle(group)))];
  const requestedModel = input.requestedModel == null ? null : String(input.requestedModel);
  const requestedThinkingLevel = input.requestedThinkingLevel == null ? null : String(input.requestedThinkingLevel);
  return { handle, roleId, brief, groupIds, requestedModel, requestedThinkingLevel };
}

/**
 * Validate the initial plan. A plan is required before any activation: the
 * runtime never starts members from an implicit task list.
 */
function validateSwarmPlan(input) {
  if (!input || typeof input !== "object" || Array.isArray(input)) throw contractError("SWARM_PLAN_REQUIRED", "a swarm run requires a versioned plan");
  const title = sanitizePostText(input.title);
  if (!title) throw contractError("SWARM_PLAN_TITLE_REQUIRED", "swarm plan requires a title");
  const milestones = (input.milestones || []).map((milestone) => {
    const milestoneTitle = sanitizePostText(milestone?.title);
    const goals = (milestone?.goals || []).map((goal) => sanitizePostText(goal)).filter(Boolean);
    if (!milestoneTitle || !goals.length) throw contractError("SWARM_PLAN_INVALID", "each swarm plan milestone requires a title and at least one goal");
    return { title: milestoneTitle, goals: goals.slice(0, 20) };
  });
  if (!milestones.length) throw contractError("SWARM_PLAN_INVALID", "swarm plan requires at least one milestone");
  return { title, milestones: milestones.slice(0, 20) };
}

/**
 * The test commands a verifier declared for its verdict: one to sixteen
 * non-empty commands of at most 2000 characters each. Anything else is refused
 * as a whole and yields no commands, because running a trimmed or partial list
 * in the run worktree would not be the check the verifier passed.
 */
function normalizeTestCommands(value) {
  if (!Array.isArray(value) || !value.length || value.length > 16) return [];
  const commands = value.map((command) => (typeof command === "string" ? command.trim() : ""));
  return commands.every((command) => command && command.length <= 2000) ? commands : [];
}

function validateActor(actor) {
  const kind = String(actor?.kind || "");
  if (!ACTOR_KINDS.includes(kind)) throw contractError("SWARM_ACTOR_INVALID", `invalid swarm actor kind: ${actor?.kind}`);
  const id = String(actor?.id || "");
  if (!id) throw contractError("SWARM_ACTOR_INVALID", "swarm actor requires an id");
  return { kind, id };
}

/** Validate one journal event envelope. Payload shape is checked by the reducer. */
function validateEventEnvelope(event, { runId, ownerEpoch } = {}) {
  if (!event || typeof event !== "object" || Array.isArray(event)) throw contractError("SWARM_EVENT_INVALID", "swarm event must be an object");
  if (Number(event.schemaVersion) !== SWARM_EVENT_VERSION) throw contractError("SWARM_EVENT_VERSION", `unsupported swarm event schema version: ${event.schemaVersion}`);
  if (runId && event.runId !== runId) throw contractError("SWARM_EVENT_RUN_MISMATCH", `swarm event belongs to another run: ${event.runId}`);
  if (!Number.isInteger(event.seq) || event.seq < 1) throw contractError("SWARM_EVENT_SEQUENCE", "swarm event requires a positive integer seq");
  if (!EVENT_TYPES.includes(event.type)) throw contractError("SWARM_EVENT_TYPE", `unknown swarm event type: ${event.type}`);
  if (!event.eventId || typeof event.eventId !== "string") throw contractError("SWARM_EVENT_ID", "swarm event requires an eventId");
  if (!Number.isInteger(event.ownerEpoch) || event.ownerEpoch < 1) throw contractError("SWARM_EVENT_EPOCH", "swarm event requires a positive owner epoch");
  if (ownerEpoch !== undefined && event.ownerEpoch !== ownerEpoch) throw contractError("SWARM_EVENT_STALE_EPOCH", `swarm event epoch ${event.ownerEpoch} is not the current owner epoch ${ownerEpoch}`);
  if (typeof event.idempotencyKey !== "string" || !event.idempotencyKey) throw contractError("SWARM_EVENT_IDEMPOTENCY", "swarm event requires an idempotencyKey");
  validateActor(event.actor);
  if (!event.payload || typeof event.payload !== "object" || Array.isArray(event.payload)) throw contractError("SWARM_EVENT_PAYLOAD", "swarm event requires an object payload");
  return event;
}

/** Whether a run state accepts a mutation. */
function isRunMutable(runState) {
  return ["created", "planning", "running", "paused", "blocked", "cancelling"].includes(runState);
}

function isTerminalRunState(runState) {
  return TERMINAL_RUN_STATES.includes(runState);
}

module.exports = {
  SWARM_SCHEMA_VERSION,
  SWARM_EVENT_VERSION,
  SWARM_PROJECTION_VERSION,
  SWARM_CONTRACT_VERSION,
  SWARM_LIMIT_BOUNDS,
  DEFAULT_SWARM_LIMITS,
  providerBackoffDelay,
  RUN_STATES,
  TERMINAL_RUN_STATES,
  MEMBER_STATES,
  TERMINAL_MEMBER_STATES,
  IDLE_MEMBER_STATES,
  TASK_STATES,
  TERMINAL_TASK_STATES,
  POST_KINDS,
  DISPOSITIONS,
  ATTEMPT_STATUSES,
  CONTINUITY_MODES,
  ARTIFACT_TYPES,
  ARTIFACT_VALIDATION_STATES,
  MUTATION_MODES,
  EVENT_TYPES,
  ACTOR_KINDS,
  SwarmContractError,
  contractError,
  nowIso,
  sha256,
  shortHash,
  newSwarmId,
  clone,
  resolveSwarmConfig,
  resolveRunLimits,
  sanitizePostText,
  normalizeHandle,
  assertHandle,
  assertId,
  validatePostText,
  validatePostKind,
  resolveRecipients,
  detectTaskCycles,
  validateTaskSpec,
  validateMemberSpec,
  validateSwarmPlan,
  normalizeTestCommands,
  validateActor,
  validateEventEnvelope,
  isRunMutable,
  isTerminalRunState,
};
