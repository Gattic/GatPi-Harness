"use strict";

const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const { tmpFixture } = require("./helpers/tmp-fixture");
const { CAPABILITIES, assertPrivateMode } = require("./helpers/capabilities");
const channel = require("../src/swarm-child-channel");
const { ACTUAL_CHILD_TOOLS, grantSwarmChannelTools, DEFAULT_ROLE_CONTRACTS, toolAllowedByPolicy } = require("../src/role-contracts");

const RUN = "swarm_00000000000000aa";
const MEMBER = "member_00000000000000bb";
const ATTEMPT = "attempt_00000000000000cc";
const TOKEN = "a".repeat(64);

function bindingFor(controlDir, overrides = {}) {
  return {
    schemaVersion: channel.CHANNEL_SCHEMA_VERSION,
    runId: RUN,
    memberId: MEMBER,
    attemptId: ATTEMPT,
    token: TOKEN,
    controlDir,
    maxPostChars: 1024,
    ...overrides,
  };
}

// A non-member child has no binding at all, so its behaviour is unchanged.
assert.equal(channel.swarmBindingFromEnv({}), null);

const env = channel.swarmEnvForAttempt({ runId: RUN, memberId: MEMBER, attemptId: ATTEMPT, token: TOKEN, controlDir: "/tmp/swarm-control", maxPostChars: 512 });
const parsed = channel.swarmBindingFromEnv(env);
assert.equal(parsed.runId, RUN);
assert.equal(parsed.maxPostChars, 512);

// Every binding field is validated before a child can write anything.
assert.throws(() => channel.swarmBindingFromEnv({ ...env, PI_SWARM_RUN_ID: "run-1" }), /run id is invalid/);
assert.throws(() => channel.swarmBindingFromEnv({ ...env, PI_SWARM_MEMBER_ID: "nope" }), /member id is invalid/);
assert.throws(() => channel.swarmBindingFromEnv({ ...env, PI_SWARM_ATTEMPT_ID: "attempt_" }), /attempt id is invalid/);
assert.throws(() => channel.swarmBindingFromEnv({ ...env, PI_SWARM_TOKEN: "short" }), /capability token is invalid/);
assert.throws(() => channel.swarmBindingFromEnv({ ...env, PI_SWARM_CONTROL_DIR: "relative/path" }), /must be absolute/);
assert.throws(() => channel.swarmBindingFromEnv({ ...env, PI_SWARM_CONTROL_DIR: "/tmp/../escape" }), /escapes its run/);
assert.throws(() => channel.swarmBindingFromEnv({ ...env, PI_SWARM_MAX_POST_CHARS: "5" }), /post limit is invalid/);

const tmp = tmpFixture("pi-swarm-channel-");
const controlDir = path.join(tmp, "control");
channel.ensureSwarmControlDirs(controlDir);
for (const name of ["inbound", "delivered", "yield", "quarantine"]) assert.ok(fs.statSync(path.join(controlDir, name)).isDirectory());

const binding = bindingFor(controlDir);

// Child posts: typed, bounded, checked as the parent will check them, and written privately.
assert.throws(() => channel.writeSwarmPost({ binding: null, kind: "progress_summary", recipients: ["@a"], text: "x" }), /requires a swarm member binding/);
assert.throws(() => channel.writeSwarmPost({ binding, kind: "chat", recipients: ["@a"], text: "x" }), /invalid swarm post kind/);
assert.throws(() => channel.writeSwarmPost({ binding, kind: "progress_summary", recipients: [], text: "x" }), /requires at least one recipient/);
assert.throws(() => channel.writeSwarmPost({ binding, kind: "progress_summary", recipients: ["@a"], text: "" }), /body is empty/);
assert.throws(() => channel.writeSwarmPost({ binding, kind: "progress_summary", recipients: ["@a"], text: "x".repeat(2048) }), /exceeds 1024/);
assert.throws(() => channel.writeSwarmPost({ binding, kind: "progress_summary", recipients: ["@a"], text: "sk-Q7fL2mZ9xR4tY8nB3vC6kD1sH5jG0pWa" }), /credential pattern/, "a body the parent's secret scan refuses fails at the call");

// Recipients resolve against the roster in the parent-written delivery packet.
const absent = channel.readSwarmInbox({ binding });
assert.equal(absent.present, false);
assert.throws(() => channel.writeSwarmPost({ binding, kind: "progress_summary", recipients: ["@critic"], text: "x" }), /requires the delivery packet/, "an attempt the runtime never delivered to cannot resolve recipients");
const packet = {
  schemaVersion: channel.CHANNEL_SCHEMA_VERSION,
  runId: RUN,
  memberId: MEMBER,
  attemptId: ATTEMPT,
  runState: "running",
  runTask: "Audit",
  brief: "collect",
  roleId: "researcher",
  task: { taskId: "task_collect", revision: 1, scope: "collect", acceptanceCriteria: ["packet"], expectedArtifacts: ["evidence_packet"], dependencies: [] },
  members: [{ memberId: MEMBER, handle: "scout", groupIds: [] }, { memberId: "member_00000000000000dd", handle: "critic", groupIds: ["review"] }],
  posts: [{ postId: "post_1", seq: 1, kind: "progress_summary", authorHandle: "critic", body: "review this" }],
  postsTruncated: false,
  limits: { maxPostChars: 1024, maxDeliveryPosts: 8, maxDeliveryBytes: 4096 },
};
channel.writeDelivered(controlDir, ATTEMPT, packet);
assert.throws(() => channel.writeSwarmPost({ binding, kind: "blocker", recipients: ["swarm-runtime", "critic"], text: "x" }), /unknown swarm recipient: swarm-runtime/, "a recipient outside the roster fails at the call instead of being quarantined after the attempt");
assert.throws(() => channel.writeSwarmPost({ binding, kind: "progress_summary", recipients: ["scout"], text: "x" }), /resolved recipients are empty/, "a member cannot post only to itself");
assert.equal(channel.listInbound(controlDir).length, 0, "a refused post leaves no record");
const written = channel.writeSwarmPost({ binding, kind: "progress_summary", recipients: ["@critic"], text: "found \u001b[31mevidence\u001b[0m", taskId: "task_collect" });
assert.ok(fs.existsSync(written.file));
if (CAPABILITIES.posixModes) assertPrivateMode(written.file, 0o600);
const record = channel.readInbound(written.file);
assert.equal(record.kind, "post");
assert.equal(record.post.text, "found evidence", "control sequences are stripped before the record lands");
assert.equal(record.token, TOKEN);
assert.equal(record.post.taskId, "task_collect");

// Child yields: typed disposition, bounded note, one file per attempt.
assert.throws(() => channel.writeSwarmYield({ binding, disposition: "finished" }), /invalid swarm disposition/);
assert.throws(() => channel.writeSwarmYield({ binding: null, disposition: "completed" }), /requires a swarm member binding/);
channel.writeSwarmYield({ binding, disposition: "needs_input", note: "need the base fingerprint" });
const yieldFile = path.join(controlDir, "yield", `${ATTEMPT}.json`);
assert.ok(fs.existsSync(yieldFile));
const takenYield = channel.readSwarmYield(controlDir, ATTEMPT);
assert.equal(takenYield.disposition, "needs_input");
assert.deepEqual(channel.readSwarmYield(controlDir, ATTEMPT), takenYield, "reading a yield is replayable");
channel.removeSwarmYield(controlDir, ATTEMPT);
assert.equal(fs.existsSync(yieldFile), false, "a committed yield is removed");

// Delivery packets are parent-written and validated on read.
channel.writeDelivered(controlDir, ATTEMPT, packet);
const inbox = channel.readSwarmInbox({ binding });
assert.equal(inbox.present, true);
assert.equal(inbox.posts.length, 1);
assert.equal(inbox.task.taskId, "task_collect");
assert.deepEqual(fs.readdirSync(path.join(controlDir, "delivered")).sort(), [`${ATTEMPT}.json`], "no temporary file is left behind");

const otherBinding = bindingFor(controlDir, { attemptId: "attempt_00000000000000dd" });
assert.equal(channel.readSwarmInbox({ binding: otherBinding }).present, false, "another attempt has no packet until the parent writes one");

const wrongRun = bindingFor(controlDir, { runId: "swarm_00000000000000ee" });
assert.throws(() => channel.readSwarmInbox({ binding: wrongRun }), /does not belong to this attempt/);

// Oversized delivery packets are refused before they reach the child.
assert.throws(() => channel.writeDelivered(controlDir, "attempt_00000000000000ff", { ...packet, attemptId: "attempt_00000000000000ff", posts: [{ body: "x".repeat(600 * 1024) }] }), /exceeds the inbox limit/);

// The parent lists, reads and quarantines inbound records deterministically.
const second = channel.writeSwarmPost({ binding, kind: "question", recipients: ["critic"], text: "second record", now: Date.now() + 1 });
assert.deepEqual(channel.readInbound(second.file).post.recipients, ["critic"], "a bare handle from the roster is accepted");
const listed = channel.listInbound(controlDir);
assert.equal(listed.length, 2);
assert.deepEqual(listed, [...listed].sort());
assert.equal(channel.readInbound(listed[0]).kind, "post");

const malformed = path.join(controlDir, "inbound", "9999999999999999-bad.json");
fs.writeFileSync(malformed, JSON.stringify({ schemaVersion: 99, kind: "post" }), { mode: 0o600 });
assert.throws(() => channel.readInbound(malformed), /inbound record is malformed/);
const quarantined = channel.quarantineInbound(malformed, controlDir, "malformed");
assert.ok(fs.existsSync(quarantined.target));
assert.equal(fs.existsSync(malformed), false, "a rejected record is moved, never deleted");
assert.equal(channel.quarantineInbound(malformed, controlDir, "gone"), null, "quarantining a missing file is a no-op");

// Symlinked channel files are refused rather than followed.
if (CAPABILITIES.symlinks) {
  const target = path.join(tmp, "outside.json");
  fs.writeFileSync(target, JSON.stringify(packet), { mode: 0o600 });
  const link = path.join(controlDir, "delivered", `${ATTEMPT}.json`);
  fs.rmSync(link, { force: true });
  fs.symlinkSync(target, link);
  assert.throws(() => channel.readInbound(link), /not a regular file/);
  assert.throws(() => channel.readSwarmInbox({ binding }), /not a regular file/);
}

// A missing yield or inbox is absence, not failure.
assert.equal(channel.readSwarmYield(controlDir, "attempt_00000000000000dd"), null);

// The channel tools are part of the child tool vocabulary, and a swarm launch
// grants them to a role contract without editing the role itself.
assert.deepEqual([...channel.SWARM_CHANNEL_TOOLS], ["swarm_inbox", "swarm_post", "swarm_yield"]);
for (const tool of channel.SWARM_CHANNEL_TOOLS) assert.ok(ACTUAL_CHILD_TOOLS.includes(tool), `${tool} is a known child tool`);
const researcher = DEFAULT_ROLE_CONTRACTS.find((contract) => contract.roleId === "researcher");
assert.equal(toolAllowedByPolicy(researcher.toolPolicy, "swarm_post"), false, "the role contract alone never grants the channel");
const granted = grantSwarmChannelTools(researcher);
for (const tool of channel.SWARM_CHANNEL_TOOLS) assert.equal(toolAllowedByPolicy(granted.toolPolicy, tool), true, `a swarm launch grants ${tool}`);
assert.equal(toolAllowedByPolicy(granted.toolPolicy, "submit_role_result"), true, "the role's own tools survive the grant");
assert.equal(toolAllowedByPolicy(granted.toolPolicy, "bash"), false, "the grant adds no unrelated capability");
assert.deepEqual(grantSwarmChannelTools(granted).toolPolicy.allowedTools, granted.toolPolicy.allowedTools, "granting twice is idempotent");
const denied = { ...researcher, toolPolicy: { allowedTools: researcher.toolPolicy.allowedTools, deniedTools: ["swarm_post"] } };
assert.throws(() => grantSwarmChannelTools(denied), /denies the swarm channel tools: swarm_post/, "a role that denies its own channel cannot launch as a swarm member");

console.log("swarm-child-channel tests passed");
