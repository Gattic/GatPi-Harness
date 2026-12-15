"use strict";

/**
 * Durable swarm journal and run store.
 *
 * One authoritative writer per run, co-located with the parent session. The
 * journal is an append-only JSONL file written through the existing private
 * integration storage (0700 directories, 0600 files, symlink refusal, atomic
 * snapshot replacement). Sequence numbers are authoritative; timestamps are
 * display only. Snapshots are disposable projections and never authority.
 */

const fs = require("node:fs");
const path = require("node:path");
const os = require("node:os");
const { FileIntegrationStorage } = require("./file-integration-storage");
const { assertPrivateStateRoot } = require("./private-state");
const {
  SWARM_SCHEMA_VERSION,
  SWARM_EVENT_VERSION,
  SWARM_CONTRACT_VERSION,
  contractError,
  sha256,
  clone,
  validateEventEnvelope,
} = require("./swarm-contracts");
const { reduceSwarmEvents, stateDigest } = require("./swarm-reducer");

const OWNER_SCHEMA_VERSION = 1;
const MAX_CONTENT_BYTES = 128 * 1024;
const MAX_EVENT_LINE_BYTES = 64 * 1024;

function readProcSelfTicks(pid = process.pid) {
  try {
    const stat = fs.readFileSync(`/proc/${pid}/stat`, "utf8");
    // Field 22 is the process start time in clock ticks; the command name may
    // contain spaces and parentheses, so parse after the last ')'.
    const tail = stat.slice(stat.lastIndexOf(")") + 2).split(" ");
    const ticks = Number(tail[19]);
    return Number.isFinite(ticks) ? ticks : null;
  } catch {
    return null;
  }
}

function readBootId() {
  try {
    return fs.readFileSync("/proc/sys/kernel/random/boot_id", "utf8").trim() || null;
  } catch {
    return null;
  }
}

/** The identity a run's owner record is fenced against. */
function processIdentity(pid = process.pid) {
  return {
    pid,
    startTicks: readProcSelfTicks(pid),
    processStartedAt: pid === process.pid ? Math.round(Date.now() - process.uptime() * 1000) : null,
    bootId: readBootId(),
    host: os.hostname(),
  };
}

/**
 * Decide whether an owner record still describes a live process. Returns
 * `certainDead` only when that conclusion is provable (ESRCH, a different boot,
 * or a different start time for the same PID). Anything else stays uncertain:
 * an expired heartbeat or an unreadable process table is never proof of death.
 */
function describeOwnerLiveness(owner, identity = processIdentity()) {
  if (!owner || !Number.isInteger(owner.pid) || owner.pid <= 0) {
    return { live: false, certainDead: true, reason: "owner-record-invalid" };
  }
  if (owner.host && identity.host && owner.host !== identity.host) {
    return { live: null, certainDead: false, reason: "owner-on-another-host" };
  }
  if (owner.bootId && identity.bootId && owner.bootId !== identity.bootId) {
    return { live: false, certainDead: true, reason: "owner-from-previous-boot" };
  }
  if (owner.pid === process.pid) {
    const ticks = identity.startTicks;
    if (owner.startTicks != null && ticks != null && Number(owner.startTicks) !== Number(ticks)) {
      return { live: false, certainDead: true, reason: "pid-reused-in-this-process" };
    }
    return { live: true, certainDead: false, reason: "same-process" };
  }
  try {
    process.kill(owner.pid, 0);
  } catch (error) {
    if (error?.code === "ESRCH") return { live: false, certainDead: true, reason: "owner-process-gone" };
    if (error?.code !== "EPERM") return { live: null, certainDead: false, reason: `owner-probe-failed:${error?.code || "unknown"}` };
  }
  if (owner.startTicks != null) {
    const ticks = readProcSelfTicks(owner.pid);
    if (ticks != null && Number(ticks) !== Number(owner.startTicks)) {
      return { live: false, certainDead: true, reason: "pid-reused" };
    }
  }
  return { live: true, certainDead: false, reason: owner.startTicks == null ? "alive-unverified-identity" : "alive" };
}

class SwarmJournal {
  constructor({ cwd = process.cwd(), root = null, storage = null, runId } = {}) {
    if (!runId) throw contractError("SWARM_RUN_ID_REQUIRED", "SwarmJournal requires a runId");
    this.cwd = cwd;
    this.root = root || path.join(cwd, ".pi", "swarm");
    assertPrivateStateRoot(this.root, { projectRoot: cwd });
    this.storage = storage || new FileIntegrationStorage(this.root, { projectRoot: cwd });
    this.runId = runId;
    this.ownerEpoch = null;
    this.ownerRecord = null;
    this.idempotency = new Map();
    this.cachedState = null;
  }

  runDir() {
    return path.join(this.root, "runs", this.runId);
  }

  manifestKey() {
    return `runs/${this.runId}/manifest`;
  }

  eventsKey() {
    return `runs/${this.runId}/events`;
  }

  snapshotKey() {
    return `runs/${this.runId}/snapshot`;
  }

  ownerKey() {
    return `runs/${this.runId}/owner`;
  }

  contentKey(contentId) {
    return `runs/${this.runId}/content/${contentId}`;
  }

  /** Create the run directory and manifest. The manifest is metadata only. */
  createManifest({ task, title, parentSessionId, parentBranchId, mutation, limits } = {}) {
    const manifest = {
      schemaVersion: SWARM_SCHEMA_VERSION,
      contractVersion: SWARM_CONTRACT_VERSION,
      runId: this.runId,
      createdAt: new Date().toISOString(),
      task: String(task || "").slice(0, 4000),
      title: String(title || "").slice(0, 240),
      parentSessionId: parentSessionId || null,
      parentBranchId: parentBranchId || null,
      mutation: mutation || "read-only",
      limits: clone(limits || null),
    };
    this.storage.writeJson(this.manifestKey(), manifest);
    return manifest;
  }

  readManifest() {
    return this.storage.readJson(this.manifestKey(), null);
  }

  /**
   * Acquire exclusive ownership of this run. A live owner is never stolen; a
   * provably dead owner may be replaced by an explicit recovery takeover, and
   * an uncertain owner only by an operator-forced takeover that is recorded.
   */
  acquireOwner({ owner = processIdentity(), takeover = false, force = false, reason = "create" } = {}) {
    const result = this.storage.withLock(this.ownerKey(), () => {
      const existing = this.storage.readJson(this.ownerKey(), null);
      if (!existing) {
        const record = { schemaVersion: OWNER_SCHEMA_VERSION, runId: this.runId, epoch: 1, ...owner, acquiredAt: new Date().toISOString(), reason, takeover: false };
        this.storage.writeJson(this.ownerKey(), record);
        return { owned: true, epoch: 1, owner: record, replaced: null };
      }
      const liveness = describeOwnerLiveness(existing, owner);
      if (liveness.live === true && liveness.reason !== "same-process") return { owned: false, epoch: existing.epoch, owner: existing, liveness, reason: "run-owned-by-live-process" };
      if (liveness.reason === "same-process") {
        if (existing.startTicks != null && owner.startTicks != null && Number(existing.startTicks) !== Number(owner.startTicks)) {
          return { owned: false, epoch: existing.epoch, owner: existing, liveness, reason: "owner-identity-mismatch" };
        }
        return { owned: true, epoch: existing.epoch, owner: existing, reused: true };
      }
      if (liveness.certainDead && takeover) {
        const record = { schemaVersion: OWNER_SCHEMA_VERSION, runId: this.runId, epoch: Number(existing.epoch || 0) + 1, ...owner, acquiredAt: new Date().toISOString(), reason, takeover: true, replacedOwner: { epoch: existing.epoch, pid: existing.pid, liveness: liveness.reason } };
        this.storage.writeJson(this.ownerKey(), record);
        return { owned: true, epoch: record.epoch, owner: record, replaced: existing };
      }
      if (!liveness.certainDead && force) {
        const record = { schemaVersion: OWNER_SCHEMA_VERSION, runId: this.runId, epoch: Number(existing.epoch || 0) + 1, ...owner, acquiredAt: new Date().toISOString(), reason, takeover: true, uncertainTakeover: true, replacedOwner: { epoch: existing.epoch, pid: existing.pid, liveness: liveness.reason } };
        this.storage.writeJson(this.ownerKey(), record);
        return { owned: true, epoch: record.epoch, owner: record, replaced: existing, uncertain: true };
      }
      return { owned: false, epoch: existing.epoch, owner: existing, liveness, reason: liveness.certainDead ? "stale-owner-requires-explicit-takeover" : "owner-liveness-uncertain" };
    });
    if (result.owned) {
      this.ownerEpoch = result.epoch;
      this.ownerRecord = result.owner;
      this.reloadIdempotency();
    }
    return result;
  }

  readOwner() {
    return this.storage.readJson(this.ownerKey(), null);
  }

  ownerStatus() {
    const owner = this.readOwner();
    if (!owner) return { present: false, live: false, certainDead: true, reason: "no-owner", epoch: null };
    return { present: true, epoch: owner.epoch, ...describeOwnerLiveness(owner), owner };
  }

  releaseOwner({ epoch = this.ownerEpoch } = {}) {
    return this.storage.withLock(this.ownerKey(), () => {
      const existing = this.storage.readJson(this.ownerKey(), null);
      if (!existing) return { released: true, alreadyReleased: true };
      if (Number(existing.epoch) !== Number(epoch)) return { released: false, reason: "stale-owner-epoch" };
      this.storage.deleteJson(this.ownerKey());
      this.ownerEpoch = null;
      this.ownerRecord = null;
      return { released: true };
    });
  }

  assertOwned() {
    if (this.ownerEpoch == null) throw contractError("SWARM_OWNER_REQUIRED", "swarm journal mutation requires an owned run");
    const existing = this.readOwner();
    if (!existing || Number(existing.epoch) !== Number(this.ownerEpoch)) {
      throw contractError("SWARM_OWNER_STALE", `swarm run ownership changed (epoch ${existing?.epoch ?? "none"} != ${this.ownerEpoch})`);
    }
    const liveness = describeOwnerLiveness(existing, processIdentity());
    if (liveness.live !== true || liveness.reason === "owner-on-another-host") {
      throw contractError("SWARM_OWNER_STALE", `swarm run owner is no longer live: ${liveness.reason}`);
    }
    return existing;
  }

  reloadIdempotency() {
    this.idempotency.clear();
    for (const event of this.readEvents().events) {
      this.idempotency.set(event.idempotencyKey, { eventId: event.eventId, digest: sha256(event.payload) });
    }
  }

  /**
   * Stage a synchronous group of appends against its own fold. Publish the
   * unchanged journal prefix and the entire suffix with one private rename:
   * a restart sees either an active attempt or all its settlement evidence.
   */
  appendAtomically(build) {
    this.assertOwned();
    if (this.staged) throw contractError("SWARM_BATCH_NESTED", "nested swarm journal batch");
    const { events, diagnostics } = this.readEvents();
    if (diagnostics.truncatedTail || diagnostics.gaps.length || diagnostics.duplicates.length) {
      throw contractError("SWARM_JOURNAL_CORRUPT", "cannot extend an incomplete swarm journal");
    }
    const prefix = events.length;
    const previousKeys = this.idempotency;
    this.idempotency = new Map(previousKeys);
    this.staged = { events, diagnostics };
    this.cachedState = null;
    try {
      const result = build();
      if (result?.then) throw contractError("SWARM_BATCH_ASYNC", "swarm journal batches must be synchronous");
      if (events.length > prefix) {
        this.assertOwned();
        this.storage.writeJsonl(this.eventsKey(), events);
      }
      return result;
    } catch (error) {
      this.idempotency = previousKeys;
      throw error;
    } finally {
      this.staged = null;
      this.cachedState = null;
    }
  }

  /**
   * Append one event. Sequence and timestamp are assigned here; the caller
   * supplies type, actor, payload and idempotency key. A repeated idempotency
   * key with the same payload is deduplicated; the same key with different
   * content is refused.
   */
  append({ type, actor, payload, idempotencyKey, causationId = null, correlationId = null, ownerEpoch = this.ownerEpoch } = {}) {
    this.assertOwned();
    if (ownerEpoch !== this.ownerEpoch) throw contractError("SWARM_OWNER_STALE", `event epoch ${ownerEpoch} is not the owned epoch ${this.ownerEpoch}`);
    if (!idempotencyKey) throw contractError("SWARM_EVENT_IDEMPOTENCY", "swarm event requires an idempotencyKey");
    const payloadDigest = sha256(payload || {});
    const known = this.idempotency.get(idempotencyKey);
    if (known) {
      if (known.digest === payloadDigest) return { deduped: true, event: (this.staged || this.readEvents()).events.find((event) => event.eventId === known.eventId) || null };
      throw contractError("SWARM_IDEMPOTENCY_CONFLICT", `swarm idempotency key reused with different content: ${idempotencyKey}`);
    }
    const current = this.staged || this.readEvents();
    const seq = current.events.reduce((max, event) => Math.max(max, event.seq), 0) + 1;
    const event = validateEventEnvelope({
      schemaVersion: SWARM_EVENT_VERSION,
      runId: this.runId,
      seq,
      eventId: `evt_${sha256({ runId: this.runId, seq, type, idempotencyKey }).slice(0, 20)}`,
      type,
      recordedAt: new Date().toISOString(),
      ownerEpoch: this.ownerEpoch,
      actor,
      idempotencyKey,
      causationId,
      correlationId,
      payload: clone(payload || {}),
    }, { runId: this.runId, ownerEpoch: this.ownerEpoch });
    if (JSON.stringify(event).length > MAX_EVENT_LINE_BYTES) throw contractError("SWARM_EVENT_TOO_LARGE", "swarm event exceeds journal line limit");
    if (this.staged) this.staged.events.push(event);
    else this.storage.appendJsonl(this.eventsKey(), event);
    this.idempotency.set(idempotencyKey, { eventId: event.eventId, digest: payloadDigest });
    this.cachedState = null;
    return { deduped: false, event };
  }

  /**
   * Read the journal. A partial trailing line is quarantined rather than
   * silently dropped; a corrupt line before the tail, a duplicate sequence or a
   * sequence gap is reported so recovery can refuse to guess.
   */
  readEvents() {
    const key = this.eventsKey();
    const file = this.storage.jsonlPath(key);
    const diagnostics = { file, truncatedTail: null, corrupt: null, gaps: [], duplicates: [] };
    let text;
    try {
      text = fs.readFileSync(file, "utf8");
    } catch (error) {
      if (error?.code === "ENOENT") return { events: [], diagnostics };
      throw error;
    }
    const lines = text.split("\n");
    // A trailing newline produces a final empty element; only a non-empty last
    // element can be an interrupted write.
    const last = lines.pop();
    const events = [];
    const parse = (line, index) => {
      if (line.length > MAX_EVENT_LINE_BYTES) throw contractError("SWARM_JOURNAL_CORRUPT", `swarm event line ${index + 1} exceeds ${MAX_EVENT_LINE_BYTES} bytes`);
      const event = JSON.parse(line);
      validateEventEnvelope(event, { runId: this.runId });
      return event;
    };
    for (let index = 0; index < lines.length; index++) {
      const line = lines[index];
      if (!line.trim()) continue;
      try {
        events.push(parse(line, index));
      } catch (error) {
        diagnostics.corrupt = { line: index + 1, code: error?.code || "parse", message: String(error?.message || error) };
        throw Object.assign(contractError("SWARM_JOURNAL_CORRUPT", `swarm journal ${file} is corrupt at line ${index + 1}: ${diagnostics.corrupt.message}`), { diagnostics });
      }
    }
    if (last && last.trim()) {
      try {
        events.push(parse(last, lines.length));
      } catch {
        // An interrupted final append is preserved, never silently truncated.
        diagnostics.truncatedTail = last.slice(0, 512);
        const quarantine = path.join(path.dirname(file), `events.quarantine-${Date.now()}.jsonl`);
        try {
          fs.writeFileSync(quarantine, `${last}\n`, { mode: 0o600, flag: "wx" });
          diagnostics.quarantinedFile = quarantine;
        } catch {
          diagnostics.quarantinedFile = null;
        }
      }
    }
    let previous = 0;
    for (const event of events) {
      if (event.seq === previous) diagnostics.duplicates.push(event.seq);
      else if (event.seq > previous + 1) diagnostics.gaps.push({ after: previous, before: event.seq });
      previous = Math.max(previous, event.seq);
    }
    return { events, diagnostics };
  }

  state() {
    if (this.cachedState) return this.cachedState;
    const { events, diagnostics } = this.staged || this.readEvents();
    const state = reduceSwarmEvents(events, this.runId);
    state.diagnostics = diagnostics;
    this.cachedState = state;
    return state;
  }

  /** Write the disposable snapshot after a durable event batch. */
  writeSnapshot(state = this.state()) {
    const snapshot = { schemaVersion: SWARM_SCHEMA_VERSION, runId: this.runId, seq: state.seq, digest: stateDigest(state), writtenAt: new Date().toISOString(), state: clone(state) };
    this.storage.writeJson(this.snapshotKey(), snapshot);
    return snapshot;
  }

  readSnapshot() {
    const snapshot = this.storage.readJson(this.snapshotKey(), null);
    if (!snapshot || snapshot.schemaVersion !== SWARM_SCHEMA_VERSION || snapshot.runId !== this.runId) return null;
    return snapshot;
  }

  /**
   * Compare the stored snapshot with a replay. A mismatch means the snapshot is
   * stale or was written by an older reducer; replay wins and the snapshot is
   * reported as disposable, never used to overwrite history.
   */
  snapshotCheck(state = this.state()) {
    const snapshot = this.readSnapshot();
    if (!snapshot) return { present: false, consistent: null };
    return { present: true, seq: snapshot.seq, digest: snapshot.digest, consistent: snapshot.seq === state.seq && snapshot.digest === stateDigest(state) };
  }

  /** Store one post body privately, outside the public journal. */
  writeContent({ contentId, body }) {
    const text = String(body == null ? "" : body);
    if (Buffer.byteLength(text, "utf8") > MAX_CONTENT_BYTES) throw contractError("SWARM_CONTENT_TOO_LARGE", `swarm content exceeds ${MAX_CONTENT_BYTES} bytes`);
    const digest = sha256(text);
    this.storage.writeJson(this.contentKey(contentId), { schemaVersion: SWARM_SCHEMA_VERSION, contentId, runId: this.runId, sha256: digest, chars: text.length, body: text });
    return { contentId, digest, chars: text.length };
  }

  readContent(contentId) {
    const stored = this.storage.readJson(this.contentKey(contentId), null);
    if (!stored || stored.runId !== this.runId || stored.contentId !== contentId) return null;
    if (sha256(stored.body) !== stored.sha256) throw contractError("SWARM_CONTENT_CORRUPT", `swarm content digest mismatch: ${contentId}`);
    return stored;
  }

  /** All run ids present on disk. */
  listRunIds() {
    const dir = path.join(this.root, "runs");
    let names;
    try {
      names = fs.readdirSync(dir, { withFileTypes: true }).filter((entry) => entry.isDirectory() && /^swarm_[a-z0-9]+$/.test(entry.name)).map((entry) => entry.name);
    } catch {
      return [];
    }
    return names.sort();
  }
}

module.exports = {
  SwarmJournal,
  OWNER_SCHEMA_VERSION,
  MAX_CONTENT_BYTES,
  processIdentity,
  describeOwnerLiveness,
};
