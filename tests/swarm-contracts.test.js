"use strict";

const assert = require("node:assert/strict");
const {
  resolveSwarmConfig,
  providerBackoffDelay,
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
  validateEventEnvelope,
  newSwarmId,
  normalizeTestCommands,
  SWARM_EVENT_VERSION,
  SWARM_LIMIT_BOUNDS,
  DEFAULT_SWARM_LIMITS,
} = require("../src/swarm-contracts");

// Admission is off unless explicitly enabled.
const defaults = resolveSwarmConfig({});
assert.equal(defaults.enabled, false, "swarm admission defaults to off");
assert.equal(defaults.limits.maxMembers, DEFAULT_SWARM_LIMITS.maxMembers);
assert.equal(resolveSwarmConfig({ PI_SWARM_ENABLED: "1" }).enabled, true);
assert.equal(resolveSwarmConfig({ PI_SWARM_ENABLED: "true" }).enabled, false, "only an explicit 1 enables admission");
assert.throws(() => resolveSwarmConfig({ PI_SWARM_MAX_MEMBERS: "99" }), /PI_SWARM_MAX_MEMBERS must be an integer/);
assert.throws(() => resolveSwarmConfig({ PI_SWARM_CONCURRENCY: "abc" }), /must be a number/);
assert.equal(defaults.limits.testCommandTimeoutMs, 60 * 60_000, "each post-apply test command gets an hour by default");
assert.equal(resolveSwarmConfig({ PI_SWARM_TEST_TIMEOUT_MS: "120000" }).limits.testCommandTimeoutMs, 120_000);
assert.equal(defaults.limits.providerBackoffMs, 30_000, "a provider outage is probed after 30 s by default");
assert.equal(resolveSwarmConfig({ PI_SWARM_PROVIDER_BACKOFF_MS: "5000" }).limits.providerBackoffMs, 5000);
assert.deepEqual([1, 2, 3, 6, 7].map((count) => providerBackoffDelay(defaults.limits, count)), [30_000, 60_000, 120_000, 600_000, 600_000], "the backoff doubles up to 10 minutes");
assert.throws(() => resolveSwarmConfig({ PI_SWARM_TEST_TIMEOUT_MS: "1000" }), /PI_SWARM_TEST_TIMEOUT_MS must be an integer/);

// The verifier's test commands are taken exactly or not at all.
assert.deepEqual(normalizeTestCommands([" npm run build ", "npm test"]), ["npm run build", "npm test"]);
assert.deepEqual(normalizeTestCommands([]), []);
assert.deepEqual(normalizeTestCommands("npm test"), []);
assert.deepEqual(normalizeTestCommands(["npm test", "  "]), [], "one unusable command rejects the list");
assert.deepEqual(normalizeTestCommands(Array.from({ length: 17 }, () => "true")), []);
assert.deepEqual(normalizeTestCommands(["x".repeat(2001)]), []);

// Run limits merge over defaults and reject unknown or out-of-bounds values.
assert.deepEqual(resolveRunLimits({ maxConcurrentAttempts: 1 }), { ...DEFAULT_SWARM_LIMITS, maxConcurrentAttempts: 1 });
assert.throws(() => resolveRunLimits({ maxMembers: SWARM_LIMIT_BOUNDS.maxMembers.max + 1 }), /maxMembers must be an integer/);
assert.throws(() => resolveRunLimits({ bogusLimit: 1 }), /unknown swarm limit/);
assert.throws(() => resolveRunLimits({ maxDeliveryPosts: 0.5 }), /maxDeliveryPosts must be an integer/);
// A run has no deadline and no activation, attempt, post or correction cap.
for (const removed of ["wallClockMs", "maxActivations", "maxAttemptsPerMember", "maxPosts", "maxCorrections"]) {
  assert.equal(Object.hasOwn(DEFAULT_SWARM_LIMITS, removed), false, `${removed} is not a swarm limit`);
  assert.throws(() => resolveRunLimits({ [removed]: 1 }), new RegExp(`unknown swarm limit: ${removed}`), `a run cannot request ${removed}`);
}

// Text sanitization removes terminal control and bidi override sequences.
assert.equal(sanitizePostText("\u001b[31mred\u001b[0m"), "red");
assert.equal(sanitizePostText("safe\u202eevil"), "safeevil");
assert.equal(sanitizePostText("  padded\n"), "padded");
assert.equal(sanitizePostText("a\u0000b"), "ab");

// Post validation: empty, oversized, credential-shaped content refused.
assert.throws(() => validatePostText(""), /post body is empty/);
assert.throws(() => validatePostText("x".repeat(300), { maxPostChars: 256 }), /exceeds 256/);
assert.throws(() => validatePostText("use sk-Q7fL2mZ9xR4tY8nB3vC6kD1sH5jG0pWa now"), /credential pattern/);
assert.equal(validatePostText("credential: <redacted>"), "credential: <redacted>", "an explicit redaction is not mistaken for a credential");
assert.throws(() => validatePostKind("chat"), /invalid swarm post kind/);

// Recipients resolve handles, groups, @all; the author is excluded and results sorted.
const members = [
  { memberId: "member_a", handle: "alpha", groupIds: ["field"] },
  { memberId: "member_b", handle: "beta", groupIds: ["field", "review"] },
  { memberId: "member_c", handle: "gamma", groupIds: ["review"] },
];
assert.deepEqual(resolveRecipients({ recipients: ["@field"], members }), ["member_a", "member_b"]);
assert.deepEqual(resolveRecipients({ recipients: ["@all"], members, authorMemberId: "member_b" }), ["member_a", "member_c"]);
assert.deepEqual(resolveRecipients({ recipients: ["@gamma", "@alpha"], members }), ["member_a", "member_c"]);
assert.deepEqual(resolveRecipients({ recipients: ["gamma", "Alpha"], members }), ["member_a", "member_c"], "a bare handle, as the board and delivery packets show it, resolves like @handle");
assert.deepEqual(resolveRecipients({ recipients: ["review", "all"], members, authorMemberId: "member_c" }), ["member_a", "member_b"], "bare groups and all resolve like their @ forms");
assert.deepEqual(resolveRecipients({ recipients: ["member_b"], members }), ["member_b"], "a member id still resolves directly");
assert.throws(() => resolveRecipients({ recipients: ["@nobody"], members }), /unknown swarm recipient/);
assert.throws(() => resolveRecipients({ recipients: ["alpha", "swarm-runtime"], members }), /unknown swarm recipient: swarm-runtime/, "a name outside the roster is still refused");
assert.throws(() => resolveRecipients({ recipients: ["@alpha"], members, authorMemberId: "member_a" }), /resolved recipients are empty/);
assert.throws(() => resolveRecipients({ recipients: [], members }), /requires at least one recipient/);

// Task graphs: cycles, self-cycles and unknown owners are refused.
assert.deepEqual(detectTaskCycles([{ taskId: "task_a", dependencies: [] }, { taskId: "task_b", dependencies: ["task_a"] }]), []);
assert.deepEqual(detectTaskCycles([{ taskId: "task_a", dependencies: ["task_b"] }, { taskId: "task_b", dependencies: ["task_a"] }]), [["task_a", "task_b", "task_a"]]);
assert.deepEqual(detectTaskCycles([{ taskId: "task_a", dependencies: ["task_a"] }]), [["task_a", "task_a"]]);
assert.equal(detectTaskCycles([]).length, 0);

const task = validateTaskSpec({
  taskId: "task_collect",
  ownerMemberId: "member_a",
  scope: "Collect evidence",
  acceptanceCriteria: ["Packet registered"],
  expectedArtifacts: ["evidence_packet"],
}, { memberIds: ["member_a"] });
assert.equal(task.revision, 1);
assert.throws(() => validateTaskSpec({ taskId: "task_x", ownerMemberId: "member_z", scope: "s", acceptanceCriteria: ["a"] }, { memberIds: ["member_a"] }), /owner is not a run member/);
assert.throws(() => validateTaskSpec({ taskId: "task_x", ownerMemberId: "member_a", scope: "s", acceptanceCriteria: [] }, { memberIds: ["member_a"] }), /acceptance criterion/);

// Member specs require a registered role and a bounded brief.
assert.deepEqual(validateMemberSpec({ handle: "alpha", roleId: "researcher", brief: "collect", groupIds: ["Field"] }, { roleIds: ["researcher"] }).groupIds, ["field"]);
assert.equal(validateMemberSpec({ handle: "@Alpha", roleId: "researcher", brief: "b" }, { roleIds: ["researcher"] }).handle, "alpha", "handles normalize case and a leading @");
assert.throws(() => validateMemberSpec({ handle: "1bad", roleId: "researcher", brief: "b" }, { roleIds: ["researcher"] }), /invalid member handle/);
assert.throws(() => validateMemberSpec({ handle: "alpha", roleId: "unknown", brief: "b" }, { roleIds: ["researcher"] }), /unregistered role/);
assert.throws(() => validateMemberSpec({ handle: "alpha", roleId: "researcher", brief: "" }, { roleIds: ["researcher"] }), /bounded brief/);

// Plans are versioned and require at least one milestone with goals.
assert.deepEqual(validateSwarmPlan({ title: "Plan", milestones: [{ title: "M1", goals: ["g1"] }] }).milestones.length, 1);
assert.throws(() => validateSwarmPlan(null), /versioned plan/);
assert.throws(() => validateSwarmPlan({}), /plan requires a title/);
assert.throws(() => validateSwarmPlan({ title: "Plan", milestones: [] }), /at least one milestone/);
assert.throws(() => validateSwarmPlan({ title: "Plan", milestones: [{ title: "M1", goals: [] }] }), /title and at least one goal/);
assert.throws(() => validateSwarmPlan({ title: "", milestones: [{ title: "M1", goals: ["g"] }] }), /plan requires a title/);

// Actors are typed; system actors cannot be invented by a model-supplied id.
assert.deepEqual(validateActor({ kind: "member", id: "member_a" }), { kind: "member", id: "member_a" });
assert.throws(() => validateActor({ kind: "root", id: "x" }), /invalid swarm actor kind/);
assert.throws(() => validateActor({ kind: "member", id: "" }), /requires an id/);

// Event envelopes: version, run binding, epoch, type and idempotency key are enforced.
const envelope = {
  schemaVersion: SWARM_EVENT_VERSION,
  runId: "swarm_abc",
  seq: 1,
  eventId: "evt_1",
  type: "run.created",
  recordedAt: new Date().toISOString(),
  ownerEpoch: 1,
  actor: { kind: "operator", id: "operator" },
  idempotencyKey: "k1",
  payload: {},
};
assert.equal(validateEventEnvelope(envelope, { runId: "swarm_abc", ownerEpoch: 1 }).seq, 1);
assert.throws(() => validateEventEnvelope({ ...envelope, schemaVersion: 99 }), /schema version/);
assert.throws(() => validateEventEnvelope({ ...envelope, runId: "swarm_other" }, { runId: "swarm_abc" }), /another run/);
assert.throws(() => validateEventEnvelope({ ...envelope, type: "run.exploded" }), /unknown swarm event type/);
assert.throws(() => validateEventEnvelope({ ...envelope, idempotencyKey: "" }), /idempotencyKey/);
assert.throws(() => validateEventEnvelope({ ...envelope, ownerEpoch: 2 }, { runId: "swarm_abc", ownerEpoch: 1 }), /not the current owner epoch/);
assert.throws(() => validateEventEnvelope({ ...envelope, seq: 0 }), /positive integer seq/);
assert.throws(() => validateEventEnvelope({ ...envelope, payload: [] }), /object payload/);

const id = newSwarmId("member");
assert.match(id, /^member_[a-f0-9]{16}$/);

console.log("swarm-contracts tests passed");
