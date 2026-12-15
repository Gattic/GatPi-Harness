"use strict";

/**
 * Child-side swarm mailbox protocol.
 *
 * A swarm member runs as a detached RPC sidecar, so it cannot touch the parent
 * journal. Instead the parent creates a private, run-scoped control directory
 * and hands the child a capability token through the launch environment. The
 * child writes typed proposals into `inbound/`; the parent re-validates every
 * one against the attempt it launched before accepting it. Delivery packets are
 * written by the parent into `delivered/` before the attempt starts.
 *
 * This module is shared by the role sidecar (child) and the runtime (parent).
 * It never accepts a path, run id, member id or attempt id from model arguments:
 * the binding comes from the launch environment the parent set.
 */

const fs = require("node:fs");
const path = require("node:path");
const crypto = require("node:crypto");
const {
  DISPOSITIONS,
  POST_KINDS,
  sanitizePostText,
  validatePostKind,
  validatePostText,
  resolveRecipients,
  contractError,
} = require("./swarm-contracts");

const CHANNEL_SCHEMA_VERSION = 1;
const MAX_INBOUND_BYTES = 64 * 1024;
const MAX_YIELD_CHARS = 2000;
const MAX_DELIVERY_FILE_BYTES = 512 * 1024;

// The child-side collaboration tools the role sidecar registers for a swarm
// member. They are not part of any role contract: a launch grants them to the
// member attempt, and both the child tool allowlist and the sidecar policy must
// name them or the child can read neither its inbox nor the board.
const SWARM_CHANNEL_TOOLS = Object.freeze(["swarm_inbox", "swarm_post", "swarm_yield"]);

const ENV_KEYS = Object.freeze({
  runId: "PI_SWARM_RUN_ID",
  memberId: "PI_SWARM_MEMBER_ID",
  attemptId: "PI_SWARM_ATTEMPT_ID",
  token: "PI_SWARM_TOKEN",
  controlDir: "PI_SWARM_CONTROL_DIR",
  maxPostChars: "PI_SWARM_MAX_POST_CHARS",
});

function safeToken(value) {
  return /^[a-f0-9]{32,128}$/i.test(String(value || ""));
}

function safeId(value, prefix) {
  return new RegExp(`^${prefix}_[a-z0-9]{1,40}$`).test(String(value || ""));
}

/**
 * Read and validate the swarm binding from a child environment. Returns null
 * when the child is not a swarm member, so a normal role sidecar is unchanged.
 */
function swarmBindingFromEnv(env = process.env) {
  const runId = env[ENV_KEYS.runId];
  if (!runId) return null;
  const memberId = String(env[ENV_KEYS.memberId] || "");
  const attemptId = String(env[ENV_KEYS.attemptId] || "");
  const token = String(env[ENV_KEYS.token] || "");
  const controlDir = String(env[ENV_KEYS.controlDir] || "");
  const maxPostChars = Number(env[ENV_KEYS.maxPostChars] || 8192);
  if (!safeId(runId, "swarm")) throw contractError("SWARM_CHILD_BINDING_INVALID", "swarm child run id is invalid");
  if (!safeId(memberId, "member")) throw contractError("SWARM_CHILD_BINDING_INVALID", "swarm child member id is invalid");
  if (!safeId(attemptId, "attempt")) throw contractError("SWARM_CHILD_BINDING_INVALID", "swarm child attempt id is invalid");
  if (!safeToken(token)) throw contractError("SWARM_CHILD_BINDING_INVALID", "swarm child capability token is invalid");
  if (!path.isAbsolute(controlDir)) throw contractError("SWARM_CHILD_BINDING_INVALID", "swarm child control directory must be absolute");
  if (controlDir.split(path.sep).includes("..")) throw contractError("SWARM_CHILD_BINDING_INVALID", "swarm child control directory escapes its run");
  if (!Number.isInteger(maxPostChars) || maxPostChars < 256 || maxPostChars > 65536) throw contractError("SWARM_CHILD_BINDING_INVALID", "swarm child post limit is invalid");
  return { schemaVersion: CHANNEL_SCHEMA_VERSION, runId, memberId, attemptId, token, controlDir, maxPostChars };
}

/** Environment a parent adds to a member child launch. */
function swarmEnvForAttempt({ runId, memberId, attemptId, token, controlDir, maxPostChars }) {
  return {
    [ENV_KEYS.runId]: runId,
    [ENV_KEYS.memberId]: memberId,
    [ENV_KEYS.attemptId]: attemptId,
    [ENV_KEYS.token]: token,
    [ENV_KEYS.controlDir]: controlDir,
    [ENV_KEYS.maxPostChars]: String(maxPostChars),
  };
}

function writePrivateExclusive(file, content) {
  const fd = fs.openSync(file, fs.constants.O_WRONLY | fs.constants.O_CREAT | fs.constants.O_EXCL | (fs.constants.O_NOFOLLOW || 0), 0o600);
  try {
    fs.writeFileSync(fd, content);
    const stat = fs.fstatSync(fd);
    if (!stat.isFile()) throw contractError("SWARM_CHILD_CHANNEL_INVALID", `swarm channel target is not a regular file: ${file}`);
  } finally {
    fs.closeSync(fd);
  }
}

function readBoundedPrivate(file, maxBytes) {
  const stat = fs.lstatSync(file);
  if (stat.isSymbolicLink() || !stat.isFile()) throw contractError("SWARM_CHILD_CHANNEL_INVALID", `swarm channel file is not a regular file: ${file}`);
  if (stat.size > maxBytes) throw contractError("SWARM_CHILD_CHANNEL_TOO_LARGE", `swarm channel file exceeds ${maxBytes} bytes: ${file}`);
  return fs.readFileSync(file, "utf8");
}

function channelDir(binding, name) {
  return path.join(binding.controlDir, name);
}

/**
 * Child: propose one board post. The parent ingests the record only after the
 * attempt settles, so the child applies the parent's checks first, resolving
 * recipients against the delivered roster: a post the parent would refuse
 * fails here, where the member can still correct it.
 */
function writeSwarmPost({ binding, kind, recipients, text, taskId = null, correlationId = null, now = Date.now() }) {
  if (!binding) throw contractError("SWARM_CHILD_BINDING_MISSING", "swarm_post requires a swarm member binding");
  validatePostKind(kind);
  const body = validatePostText(text, { maxPostChars: binding.maxPostChars });
  const targets = (Array.isArray(recipients) ? recipients : [recipients]).map((value) => String(value || "").trim()).filter(Boolean);
  if (!targets.length) throw contractError("SWARM_RECIPIENTS_REQUIRED", "swarm post requires at least one recipient");
  const inbox = readSwarmInbox({ binding });
  if (!inbox.present) throw contractError("SWARM_INBOX_MISSING", "swarm_post requires the delivery packet the runtime writes before launch");
  resolveRecipients({ recipients: targets, members: inbox.members, authorMemberId: binding.memberId });
  const record = {
    schemaVersion: CHANNEL_SCHEMA_VERSION,
    kind: "post",
    runId: binding.runId,
    memberId: binding.memberId,
    attemptId: binding.attemptId,
    token: binding.token,
    recordedAt: new Date(now).toISOString(),
    post: { kind, recipients: targets.slice(0, 32), text: body, taskId: taskId || null, correlationId: correlationId || null },
  };
  const serialized = `${JSON.stringify(record)}\n`;
  if (Buffer.byteLength(serialized, "utf8") > MAX_INBOUND_BYTES) throw contractError("SWARM_POST_TOO_LARGE", "swarm post exceeds the inbound record limit");
  const dir = channelDir(binding, "inbound");
  const file = path.join(dir, `${binding.attemptId}-${String(now).padStart(16, "0")}-${crypto.randomBytes(4).toString("hex")}.json`);
  writePrivateExclusive(file, serialized);
  return { file, bytes: Buffer.byteLength(serialized, "utf8"), postId: null };
}

/** Child: declare how this activation ended. Advisory to the reducer only. */
function writeSwarmYield({ binding, disposition, note = "", now = Date.now() }) {
  if (!binding) throw contractError("SWARM_CHILD_BINDING_MISSING", "swarm_yield requires a swarm member binding");
  if (!DISPOSITIONS.includes(disposition)) throw contractError("SWARM_DISPOSITION_INVALID", `invalid swarm disposition: ${disposition}`);
  const body = sanitizePostText(note).slice(0, MAX_YIELD_CHARS);
  const record = {
    schemaVersion: CHANNEL_SCHEMA_VERSION,
    kind: "yield",
    runId: binding.runId,
    memberId: binding.memberId,
    attemptId: binding.attemptId,
    token: binding.token,
    recordedAt: new Date(now).toISOString(),
    disposition,
    note: body,
  };
  const serialized = `${JSON.stringify(record)}\n`;
  const file = path.join(channelDir(binding, "yield"), `${binding.attemptId}.json`);
  writePrivateExclusive(file, serialized);
  return { file, disposition };
}

/** Child: read the bounded delivery packet the parent wrote before launch. */
function readSwarmInbox({ binding, maxBytes = MAX_DELIVERY_FILE_BYTES } = {}) {
  if (!binding) throw contractError("SWARM_CHILD_BINDING_MISSING", "swarm_inbox requires a swarm member binding");
  const file = path.join(channelDir(binding, "delivered"), `${binding.attemptId}.json`);
  let text;
  try {
    text = readBoundedPrivate(file, maxBytes);
  } catch (error) {
    if (error?.code === "ENOENT") return { schemaVersion: CHANNEL_SCHEMA_VERSION, present: false, runId: binding.runId, memberId: binding.memberId, attemptId: binding.attemptId, posts: [], task: null, brief: null };
    throw error;
  }
  const packet = JSON.parse(text);
  if (packet.schemaVersion !== CHANNEL_SCHEMA_VERSION || packet.runId !== binding.runId || packet.memberId !== binding.memberId || packet.attemptId !== binding.attemptId) {
    throw contractError("SWARM_INBOX_INVALID", "swarm inbox packet does not belong to this attempt");
  }
  return { ...packet, present: true };
}

/**
 * Parent: create the control directories a member attempt may use. Private
 * modes are applied by the caller's storage layer; the directories are created
 * here so a child launch cannot create them itself.
 */
function ensureSwarmControlDirs(controlDir) {
  for (const name of ["inbound", "delivered", "yield", "quarantine"]) {
    fs.mkdirSync(path.join(controlDir, name), { recursive: true, mode: 0o700 });
  }
  return controlDir;
}

/** Parent: write the bounded delivery packet for one attempt, atomically. */
function writeDelivered(controlDir, attemptId, packet) {
  const file = path.join(controlDir, "delivered", `${attemptId}.json`);
  const serialized = JSON.stringify(packet);
  if (Buffer.byteLength(serialized, "utf8") > MAX_DELIVERY_FILE_BYTES) throw contractError("SWARM_DELIVERY_TOO_LARGE", "swarm delivery packet exceeds the inbox limit");
  const temp = `${file}.${process.pid}.${Date.now()}.tmp`;
  writePrivateExclusive(temp, serialized);
  fs.renameSync(temp, file);
  return file;
}

/** Parent: list pending inbound records in deterministic order. */
function listInbound(controlDir) {
  const dir = path.join(controlDir, "inbound");
  try {
    return fs.readdirSync(dir).filter((name) => name.endsWith(".json")).sort().map((name) => path.join(dir, name));
  } catch {
    return [];
  }
}

/** Parent: read one inbound record, bounded and shape-checked. */
function readInbound(file) {
  const text = readBoundedPrivate(file, MAX_INBOUND_BYTES);
  const record = JSON.parse(text);
  if (!record || record.schemaVersion !== CHANNEL_SCHEMA_VERSION || record.kind !== "post") throw contractError("SWARM_INBOUND_INVALID", "swarm inbound record is malformed");
  return record;
}

/** Keep the disposition available until the parent commits its settlement. */
function readSwarmYield(controlDir, attemptId) {
  const file = path.join(controlDir, "yield", `${attemptId}.json`);
  try {
    const record = JSON.parse(readBoundedPrivate(file, MAX_INBOUND_BYTES));
    if (record.kind !== "yield" || record.attemptId !== attemptId) throw contractError("SWARM_YIELD_INVALID", "swarm yield record is malformed");
    if (!DISPOSITIONS.includes(record.disposition)) throw contractError("SWARM_DISPOSITION_INVALID", `invalid swarm disposition: ${record.disposition}`);
    return record;
  } catch (error) {
    if (error?.code === "ENOENT") return null;
    throw error;
  }
}

function removeSwarmYield(controlDir, attemptId) {
  fs.rmSync(path.join(controlDir, "yield", `${attemptId}.json`), { force: true });
}

/** Parent: quarantine a record that failed validation instead of deleting it. */
function quarantineInbound(file, controlDir, reason) {
  const name = `${path.basename(file)}.${Date.now()}.rejected.json`;
  const target = path.join(controlDir, "quarantine", name);
  try {
    fs.renameSync(file, target);
  } catch {
    return null;
  }
  return { target, reason };
}

module.exports = {
  CHANNEL_SCHEMA_VERSION,
  MAX_INBOUND_BYTES,
  MAX_YIELD_CHARS,
  MAX_DELIVERY_FILE_BYTES,
  POST_KINDS,
  SWARM_CHANNEL_TOOLS,
  ENV_KEYS,
  swarmBindingFromEnv,
  swarmEnvForAttempt,
  writeSwarmPost,
  writeSwarmYield,
  readSwarmInbox,
  writeDelivered,
  ensureSwarmControlDirs,
  listInbound,
  readInbound,
  readSwarmYield,
  removeSwarmYield,
  quarantineInbound,
};
