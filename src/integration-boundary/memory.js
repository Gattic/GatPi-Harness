"use strict";

const crypto = require("node:crypto");
const path = require("node:path");
const { CognitiveMemory, MemoryEntry, saysTheSame } = require("../cognitive-memory");
const { MemoryJsonStorage, NullSink, noopResult } = require("./common.js");
const { LayeredContextMemory } = require("../layered-context");
const managedStatePermissions = require("../managed-state-permissions");
const { sanitizeManagedState } = require("../managed-state-sanitizer");
const { assertMemoryContentSafe, redactMemoryText, scanMemoryContent } = require("../memory-content-scanner");
const memoryStateCatalog = require("../memory-state-catalog");
const privacyGuardScan = require("../privacy-guard-scan");
const { deriveCorrectionCandidate } = require("../project-memory-candidates");
const { ProjectMemoryDecisionStore } = require("../project-memory-decisions");
const { appendGateEvent } = require("../project-memory-gate-events");
const { ProjectMemoryRecall, formatProjectMemoryContext, recallTelemetryPayload } = require("../project-memory-recall");
const { ProjectMemoryStore } = require("../project-memory-store");
const { SemanticAnchor, SemanticEditEngine, semanticDiff } = require("../semantic-editor");
const sessionStorageAttribution = require("../session-storage-attribution");
const stateInventory = require("../state-inventory");
const stateRetention = require("../state-retention");

// A curation run that exceeds the store's lock timeout is reported as a timeout
// so the rollout gate can distinguish slow curation from hard failures.
const CURATION_TIMEOUT_MS = 2000;
// How long a session waits for another to finish saving the project's cognitive
// memory. A large one takes about a second to merge and rewrite, and several
// sessions may save at once.
const MEMORY_LOCK_TIMEOUT_MS = 10_000;
// Audit records the store keeps.
const AUDIT_RECORDS = 500;

class CognitiveMemoryAdapter {
  constructor({ enabled = true, storage = new MemoryJsonStorage(), storageKey = "cognitive-memory", sink = new NullSink(), clock, options = {} } = {}) {
    this.enabled = enabled; this.storage = storage; this.storageKey = storageKey; this.sink = sink;
    // Every session of a project holds a copy of its memory, and they all save
    // to one store. So that none writes over what another saved, a copy keeps
    // what the store held when the two last agreed: each entry's JSON by id
    // (`base`), the store's revision then (undefined when the copy cannot tell),
    // and where its own audit records begin. A save takes in what the store
    // gained since and then writes, as one step under the store's lock.
    this.base = new Map(); this.revision = undefined; this.auditFrom = 0;
    const before = this.storedRevision();
    const stored = storage.readJson(storageKey, null);
    // A store that changed while it was read, or that is there and cannot be read, is read again by the first save.
    if (before === this.storedRevision() && (stored || before === null)) this.revision = before;
    let hydrationChanged = false;
    const saved = stored ? sanitizeManagedState(stored) : null;
    if (saved?.changed) hydrationChanged = true;
    this.memory = new CognitiveMemory({ clock, ...(options || {}) });
    if (saved) {
      this.memory.lastConsolidatedAt = saved.value.lastConsolidatedAt || 0;
      this.memory.audit = saved.value.audit || [];
      this.auditFrom = this.memory.audit.length;
      // Hydrate trusted persisted entries directly. Re-validating each entry via
      // remember() is O(n^2) because duplicate/contradiction checks scan all
      // existing memories; this made /reload take seconds as local memory grew.
      for (const item of saved.value.entries || []) {
        const entry = item instanceof MemoryEntry ? item : new MemoryEntry(item, clock);
        if (entry.content !== item.content) hydrationChanged = true;
        this.memory.entries.set(entry.id, entry);
      }
      for (const item of stored.entries || []) if (item && typeof item.id === "string") this.base.set(item.id, JSON.stringify(item));
      if (this.enabled && hydrationChanged) this.persist();
    }
  }
  // The store's revision, or undefined for a storage that cannot say: this copy then reads the store before every write.
  storedRevision() { return typeof this.storage.revision === "function" ? this.storage.revision(this.storageKey) : undefined; }
  // Runs `fn` while no other process reads the store to change it.
  exclusive(fn) { return typeof this.storage.withLock === "function" ? this.storage.withLock(this.storageKey, fn, { timeoutMs: MEMORY_LOCK_TIMEOUT_MS }) : fn(); }
  // Takes in what other writers stored since this copy last agreed with the store. Call with the store locked.
  pull() {
    const revision = this.storedRevision();
    if (revision !== undefined && revision === this.revision) return;
    const stored = this.storage.readJson(this.storageKey, null);
    // A store that is missing or cannot be read says nothing of what others did: this copy stays whole and replaces it.
    if (!stored || !Array.isArray(stored.entries)) return;
    const result = this.memory.absorb({ ...stored, audit: sanitizeManagedState(stored.audit || []).value }, this.base, this.auditFrom);
    this.base = result.base; this.revision = revision; this.auditFrom = Array.isArray(stored.audit) ? stored.audit.length : 0;
    if (result.adopted || result.merged || result.removed || result.folded) this.sink.emit({ type: "memory.absorb", adopted: result.adopted, merged: result.merged, removed: result.removed, folded: result.folded });
  }
  // Writes this copy as the store. Call with the store locked, after pull().
  write() {
    const base = new Map(); const entries = [];
    for (const entry of this.memory.entries.values()) { const json = entry.toJSON(); entries.push(json); base.set(entry.id, JSON.stringify(json)); }
    // The revision comes first so that no two writes begin alike (see storage.revision).
    this.storage.writeJson(this.storageKey, { version: 1, revision: crypto.randomUUID(), lastConsolidatedAt: this.memory.lastConsolidatedAt, entries, audit: this.memory.audit.slice(-AUDIT_RECORDS) });
    this.base = base; this.revision = this.storedRevision(); this.auditFrom = this.memory.audit.length;
    return { enabled: true, key: this.storageKey, entries: entries.length };
  }
  remember(entry) { if (!this.enabled) return noopResult("memory.remember"); const r = this.memory.remember(entry); this.sink.emit({ type: "memory.remember", accepted: r.accepted, id: r.entry?.id }); return r; }
  retrieve(query, options) { if (!this.enabled) return { ...noopResult("memory.retrieve"), entries: [], observations: {} }; return this.memory.retrieve(query, options); }
  findWhere(predicate, limit = Infinity) { if (!this.enabled) return []; const out = []; for (const entry of this.memory.entries.values()) { if (predicate(entry)) out.push(entry); if (out.length >= limit) break; } return out; }
  // Entries are stored oldest-first, so a head-limited scan only ever sees the
  // oldest matches. Candidate detection cares about newly appended memory, so
  // this walks backwards and returns the newest matches in their original order.
  findRecent(predicate, limit = Infinity) {
    if (!this.enabled) return [];
    const values = Array.from(this.memory.entries.values());
    const max = Number.isFinite(limit) ? Math.max(0, Math.floor(limit)) : values.length;
    const out = [];
    for (let i = values.length - 1; i >= 0 && out.length < max; i--) if (predicate(values[i])) out.push(values[i]);
    return out.reverse();
  }
  removeWhere(predicate, reason = "removed") { if (!this.enabled) return noopResult("memory.removeWhere"); const removed = []; for (const entry of Array.from(this.memory.entries.values())) if (predicate(entry)) { this.memory.entries.delete(entry.id); removed.push({ id: entry.id, type: entry.type, title: entry.title, reason }); } if (removed.length) this.memory.audit.push({ at: Date.now(), action: "removeWhere", removed }); return { removed }; }
  consolidate(options) { if (!this.enabled) return noopResult("memory.consolidate"); const r = this.memory.consolidate(options); this.sink.emit({ type: "memory.consolidate", decisions: r.decisions?.length || 0, skipped: r.skipped }); return r; }
  metrics() { return this.enabled ? this.memory.metrics() : noopResult("memory.metrics"); }
  // Saves this copy: what other sessions stored since it last looked is taken in
  // first, so a save adds to the store and never undoes theirs.
  persist() {
    if (!this.enabled) return noopResult("memory.persist");
    try { return this.exclusive(() => { this.pull(); return this.write(); }); }
    catch (error) {
      if (error?.code !== "STORAGE_LOCK_TIMEOUT") throw error;
      // Another process holds the store for longer than a save should wait. Nothing is lost: this copy keeps its changes for the next save.
      this.sink.emit({ type: "memory.persist", persisted: false, reason: "locked" });
      return { enabled: true, key: this.storageKey, persisted: false, reason: "locked" };
    }
  }
  /**
   * Makes one change asked for from outside the session (a person editing the
   * project's memory), in the store and in this copy as one step:
   *
   *   { kind: "put", entry, replaces }   keeps `entry` under its id; `replaces` is the
   *                                      updatedAt of the entry it takes the place of,
   *                                      or null when there must be none
   *   { kind: "remove", id, updatedAt }  removes the entry that was last updated then
   *
   * The entry must still be what the change was made for: otherwise this throws
   * and changes nothing. A change that is already in the store (another session
   * of the project was asked first) only brings this copy up to date.
   */
  apply(change) {
    if (!this.enabled) throw new Error("cognitive memory is disabled");
    const put = change?.kind === "put" && change.entry && typeof change.entry === "object" && typeof change.entry.id === "string" && change.entry.id !== "" && (change.replaces === null || Number.isFinite(change.replaces));
    const remove = change?.kind === "remove" && typeof change.id === "string" && Number.isFinite(change.updatedAt);
    if (!put && !remove) throw new Error("unknown memory change");
    const wanted = put ? new MemoryEntry(change.entry, this.memory.clock) : null;
    const id = put ? wanted.id : change.id;
    let outcome;
    try {
      outcome = this.exclusive(() => {
        this.pull();
        const current = this.memory.entries.get(id);
        if (put ? current && saysTheSame(current.toJSON(), wanted.toJSON()) : !current) return { applied: false, id };
        const expected = put ? change.replaces : change.updatedAt;
        if (expected === null && current) throw new Error(`memory ${id} already exists`);
        if (expected !== null && !current) throw new Error(`memory ${id} is no longer there`);
        if (expected !== null && current.updatedAt !== expected) throw new Error(`memory ${id} changed since it was read`);
        if (put) {
          this.memory.entries.set(id, wanted);
          this.memory.audit.push({ at: this.memory.clock(), action: current ? "update" : "remember", id, type: wanted.type, provenance: wanted.provenance });
        } else {
          this.memory.entries.delete(id);
          this.memory.audit.push({ at: this.memory.clock(), action: "removeWhere", removed: [{ id, type: current.type, title: current.title, reason: "removed by the user" }] });
        }
        this.write();
        return { applied: true, id };
      });
    } catch (error) {
      if (error?.code === "STORAGE_LOCK_TIMEOUT") throw new Error("the project's memory is being saved by another session; try again");
      throw error;
    }
    this.sink.emit({ type: "memory.apply", kind: change.kind, id, applied: outcome.applied });
    return outcome;
  }
  // What an extension outside the boundary may do to the memory: null while the memory is off.
  service() { return this.enabled ? Object.freeze({ apply: (change) => this.apply(change) }) : null; }
}

class StateInventoryAdapter {
  constructor({ enabled = true } = {}) { this.enabled = enabled !== false; }
  inventory(roots, options) { return this.enabled ? stateInventory.inventoryState(roots, options) : { files: [], summary: { complete: false, disabled: true } }; }
  scan(inventory, visitor, options) { return this.enabled ? stateInventory.scanTextInventory(inventory, visitor, options) : { scanned: [], skipped: [], errors: [], summary: { complete: false, disabled: true } }; }
  scanFile(file, visitor, options) { return this.enabled ? stateInventory.scanTextFile(file, visitor, options) : { ok: false, bytesRead: 0, reason: "disabled" }; }
}

class PrivacyGuardScanAdapter {
  constructor({ enabled = true } = {}) { this.enabled = enabled !== false; }
  scan(cwd, roots, options) { return this.enabled ? privacyGuardScan.scan(cwd, roots, options) : { ok: false, scope: {}, roots: [], rootStatus: [], permissionPosture: null, coverage: { complete: false, disabled: true }, summary: { actionable: 0, complete: false }, findings: [], truncated: true, resultTruncated: true }; }
  review(handle) { return this.enabled ? privacyGuardScan.reviewCandidate(handle) : null; }
  patterns() { return this.enabled ? privacyGuardScan.SECRET_PATTERNS : []; }
}

class MemoryStateAdapter {
  constructor({ enabled = true, cwd = process.cwd() } = {}) { this.enabled = enabled !== false; this.cwd = cwd; }
  map(options) { return this.enabled ? memoryStateCatalog.publicMap(this.cwd, options) : noopResult("memoryState.map"); }
  search(query, options) { return this.enabled ? memoryStateCatalog.search(this.cwd, query, options) : { ...noopResult("memoryState.search"), matches: [] }; }
  lineage(id) { return this.enabled ? memoryStateCatalog.lineage(this.cwd, id) : noopResult("memoryState.lineage"); }
  conflicts() { return this.enabled ? memoryStateCatalog.conflicts(this.cwd) : []; }
  curationPlan(options) { return this.enabled ? memoryStateCatalog.curationPlan(this.cwd, options) : noopResult("memoryState.curationPlan"); }
  prunePreview(options) { return this.enabled ? memoryStateCatalog.prunePreview(this.cwd, options) : noopResult("memoryState.prunePreview"); }
  records() { return this.enabled ? memoryStateCatalog.cognitiveEntries(this.cwd) : []; }
}

class RetentionAdapter {
  constructor({ enabled = true, cwd = process.cwd() } = {}) { this.enabled = enabled !== false; this.cwd = cwd; }
  preview(options = {}) { return this.enabled ? stateRetention.previewRetention({ cwd: this.cwd, ...options }) : noopResult("retention.preview"); }
  apply(options = {}) { return this.enabled ? stateRetention.applyRetention({ cwd: this.cwd, ...options }) : noopResult("retention.apply"); }
  rollback(options = {}) { return this.enabled ? stateRetention.rollbackRetention({ cwd: this.cwd, ...options }) : noopResult("retention.rollback"); }
}

class StatePermissionsAdapter {
  constructor({ enabled = true, cwd = process.cwd(), vault, home } = {}) { this.enabled = enabled !== false; this.options = { cwd, vault, home }; }
  preview(options = {}) { return this.enabled ? managedStatePermissions.previewManagedPermissions({ ...this.options, ...options }) : noopResult("statePermissions.preview"); }
  apply(options = {}) { return this.enabled ? managedStatePermissions.applyManagedPermissions({ ...this.options, ...options }) : noopResult("statePermissions.apply"); }
}

class SessionStorageAttributionAdapter {
  constructor({ enabled = true } = {}) { this.enabled = enabled !== false; }
  inspect(options = {}) { return this.enabled ? sessionStorageAttribution.inspectSessionStorage(options) : noopResult("sessionStorage.inspect"); }
  attribute(options = {}) { return this.enabled ? sessionStorageAttribution.attributeSessionStorage(options) : Promise.resolve(noopResult("sessionStorage.attribute")); }
  pressure(snapshot, options = {}) { return this.enabled ? sessionStorageAttribution.sessionStoragePressure(snapshot, options) : noopResult("sessionStorage.pressure"); }
  characterize(report) { return this.enabled ? sessionStorageAttribution.characterizeExternalBlobs(report) : noopResult("sessionStorage.characterize"); }
  archivePreview(options = {}) { return this.enabled ? sessionStorageAttribution.previewSessionArchive(options) : noopResult("sessionStorage.archivePreview"); }
}

class MemoryContentSafetyAdapter {
  constructor({ enabled = true, options = {} } = {}) { this.enabled = enabled !== false; this.options = options; }
  scan(value, options = {}) { return this.enabled ? scanMemoryContent(value, { ...this.options, ...options }) : { schemaVersion: 1, safe: false, reasons: ["scanner-disabled"], blockingReasons: ["scanner-disabled"], findings: [] }; }
  assert(value, options = {}) { if (!this.enabled) { const error = new Error("memory content scanner is disabled"); error.code = "MEMORY_SCANNER_DISABLED"; throw error; } return assertMemoryContentSafe(value, { ...this.options, ...options }); }
  redact(value, options = {}) { return redactMemoryText(value, { ...this.options, ...options }); }
}

class ProjectMemoryAdapter {
  constructor({ enabled = false, cwd = process.cwd(), vault, writeEnabled = false, clock, stateDir, selection = null, readiness = null, sessionIdHash, telemetry = null } = {}) {
    this.enabled = Boolean(enabled && vault);
    this.cwd = cwd;
    this.vault = vault;
    this.selection = selection;
    this.readiness = readiness;
    this.telemetry = telemetry;
    this.stateDir = stateDir || path.join(cwd, ".pi", "project-memory");
    this.sessionIdHash = typeof sessionIdHash === "function" ? sessionIdHash : () => sessionIdHash ?? null;
    this.store = this.enabled ? new ProjectMemoryStore({ cwd, vault, writeEnabled, clock, stateDir, sessionIdHash }) : null;
    this.decisionStore = this.store?.decisions || new ProjectMemoryDecisionStore({ cwd, dir: stateDir || path.join(cwd, ".pi", "project-memory"), clock, sessionIdHash });
    this.now = () => { const value = clock ? clock() : Date.now(); return value instanceof Date ? value.getTime() : Number(value); };
    this.recaller = this.enabled ? new ProjectMemoryRecall({ cwd, store: this.store, stateDir, now: this.now }) : null;
  }
  metadata() { const selection = this.selection ? Object.fromEntries(Object.entries(this.selection).filter(([key]) => key !== "path")) : null; return { selection, readiness: this.readiness, selectionId: this.selection?.selectionId || null, projectKey: this.selection?.projectKey || null }; }
  status() { return this.enabled ? { ...this.metadata(), ...this.store.status() } : { ...noopResult("projectMemory.status"), ...this.metadata() }; }
  publicationCandidates() {
    if (!this.enabled || this.store.identity.root !== path.resolve(this.store.cwd)) return { outcome: "disabled", entries: [] };
    const notes = Object.values(this.store.status().kinds);
    if (notes.some(note => note.exists && !note.integrity?.ok)) return { outcome: "integrity", entries: [] };
    const entries = this.store.list({ includeExpired: true });
    const excluded = new Set(entries.flatMap(entry => [...entry.supersedes, ...entry.contradicts]));
    const eligible = entries.filter(entry => ["decision", "constraint", "procedure", "risk"].includes(entry.kind)
      && ["verified", "corroborated"].includes(entry.verification) && !entry.contradicts.length && !excluded.has(entry.id)
      && (!entry.expiresAt || Date.parse(entry.expiresAt) > this.now())
      && !scanMemoryContent(`${entry.title}\n${entry.content}`).findings.length);
    return { outcome: "ready", entries: eligible.map(({ id, kind, title, content, verification, expiresAt, updatedAt }) => ({ id, kind, title, content, verification, expiresAt, updatedAt })) };
  }
  save(input, options) { if (!this.enabled) return noopResult("projectMemory.save"); const result = this.store.upsert(input, options); if (result.applied) this.compile({ apply: true }); return result; }
  consider(input, options) { if (!this.enabled) return noopResult("projectMemory.consider"); const result = this.store.consider(input, options); if (result.applied) this.compile({ apply: true }); return result; }
  recall(query, options) { return this.enabled ? { ...this.metadata(), ...this.recaller.recall(query, options) } : { ...noopResult("projectMemory.recall"), items: [], candidates: 0, durationMs: 0, ...this.metadata() }; }
  compile(options) {
    if (!this.enabled) return noopResult("projectMemory.compile");
    const started = Date.now();
    const result = this.recaller.compile(options);
    const durationMs = Date.now() - started;
    const outcome = result?.outcome === "blocked" ? "error" : durationMs > CURATION_TIMEOUT_MS ? "timeout" : "success";
    this.recordGateEvent({ name: "curation.completed", outcome, durationMs });
    this.emitTelemetry({ category: "memory_curation", name: "curation.completed", outcome, durationMs, applied: Boolean(result?.applied), itemCount: Array.isArray(result?.items) ? result.items.length : 0, reason: result?.reason || null });
    return result;
  }
  /**
   * Record one recall for the rollout gate and return the payload so the caller
   * can also trace it. Shadow recall (not injected) is evidence too: both use
   * the same retrieval path.
   */
  recordRecall(result, { injected = false } = {}) {
    const payload = recallTelemetryPayload(result, { injected });
    if (payload.name === "recall.completed") this.recordGateEvent({ name: "recall.completed", durationMs: payload.durationMs, candidateCount: payload.candidateCount, returnedCount: payload.returnedCount, returnedIds: payload.returnedIds, outOfScopeCount: payload.outOfScopeCount, injected: payload.injected, sourceKind: payload.sourceKind });
    return payload;
  }
  /** Gate evidence is observability: a failed append never changes the governed outcome. */
  recordGateEvent(event) {
    let sessionIdHash = null; try { sessionIdHash = this.sessionIdHash(); } catch {}
    try { appendGateEvent(this.stateDir, { ...event, sessionIdHash: /^[a-f0-9]{16,64}$/.test(String(sessionIdHash || "")) ? sessionIdHash : null }, { now: this.now() }); } catch {}
  }
  emitTelemetry(event) { try { this.telemetry?.emit?.(event); } catch {} }
  format(result, options) { return this.enabled ? formatProjectMemoryContext(result, options) : ""; }
  standing(options) { return this.enabled ? this.store.standingProjection(options) : { ...noopResult("projectMemory.standing"), items: [], candidates: 0, characters: 0 }; }
  formatStanding(result, { maxChars = 1600 } = {}) { if (!this.enabled || !result?.items?.length) return ""; return ["[L1:standing-project-memory]", ...result.items.map((item) => `- [${item.kind}; ${item.verification}; ${item.id}] ${item.title}: ${item.content}`)].join("\n").slice(0, maxChars); }
  setStanding(input, options) { return this.enabled ? this.store.setStanding(input, options) : noopResult("projectMemory.setStanding"); }
  correction(input, options = {}) { if (!this.enabled) return noopResult("projectMemory.correction"); const derived = deriveCorrectionCandidate(input); if (!derived.ok) return derived; if (options.preview !== false) return { ...derived, outcome: "preview", applied: false }; return { ...derived, result: this.store.consider(derived.candidate, { queueReview: true, apply: options.apply === true, automatic: false }) }; }
  list(options) { return this.enabled ? this.store.list(options) : []; }
  decisions(options) { return this.decisionStore.list(options); }
  provenanceRecords({ limit = 200 } = {}) {
    const entries = this.enabled ? this.store.list({ includeExpired: true, limit }).map((entry) => ({ id: entry.id, candidateHash: entry.candidateHash ? `sha256:${entry.candidateHash.replace(/^sha256:/, "")}` : null, verification: entry.verification, sourceFingerprints: (entry.sourceFingerprints || []).slice(0, 64), evidenceIds: (entry.evidenceIds || []).slice(0, 64), supersedes: (entry.supersedes || []).slice(0, 64), contradicts: (entry.contradicts || []).slice(0, 64), updatedAt: entry.updatedAt })) : [];
    return { entries, decisions: this.decisionStore.list({ limit }) };
  }
}

class LayeredContextAdapter {
  constructor({ enabled = true, storage = new MemoryJsonStorage(), storageKey = "layered-context", sink = new NullSink(), clock, options = {} } = {}) {
    this.enabled = enabled; this.storage = storage; this.storageKey = storageKey; this.sink = sink;
    this.context = new LayeredContextMemory({ clock, ...(options || {}) });
    const saved = storage.readJson(storageKey, null);
    for (const block of saved?.blocks || []) this.context.upsert(block);
  }
  upsert(block) { if (!this.enabled) return noopResult("context.upsert"); const r = this.context.upsert(block); this.sink.emit({ type: "context.upsert", accepted: r.accepted, id: r.block?.id, layer: r.block?.layer }); return r; }
  pack(request) { if (!this.enabled) return { ...noopResult("context.pack"), blocks: [], text: "", observations: { included: [], removed: [] } }; return this.context.pack(request); }
  compactLayer(layer, options) { if (!this.enabled) return noopResult("context.compactLayer"); return this.context.compactLayer(layer, options); }
  remove(id, reason) { if (!this.enabled) return noopResult("context.remove"); return this.context.remove(id, reason); }
  metrics(query) { return this.enabled ? this.context.metrics(query) : noopResult("context.metrics"); }
  persist() { if (!this.enabled) return noopResult("context.persist"); const data = { version: 1, blocks: Array.from(this.context.blocks.values()) }; this.storage.writeJson(this.storageKey, data); return { enabled: true, key: this.storageKey, blocks: data.blocks.length }; }
}

class FileAnchoringAdapter {
  constructor({ enabled = true, sink = new NullSink(), options = {} } = {}) { this.enabled = enabled; this.sink = sink; this.editor = new SemanticEditEngine(options); }
  createAnchor(args) { if (!this.enabled) return noopResult("anchoring.createAnchor"); return SemanticAnchor.fromRegion(args); }
  createPatch(args) { if (!this.enabled) return noopResult("anchoring.createPatch"); return this.editor.createPatch(args); }
  validate(content, patches) { if (!this.enabled) return noopResult("anchoring.validate"); return this.editor.validate(content, patches); }
  diff(before, after, filePath) { if (!this.enabled) return { ...noopResult("anchoring.diff"), hunks: [] }; const r = semanticDiff(before, after, filePath); this.sink.emit({ type: "anchoring.diff", filePath, changed: r.changed }); return r; }
  apply(contentOrPatches, maybePatches, options = {}) { if (!this.enabled) return noopResult("anchoring.apply"); const content = Array.isArray(contentOrPatches) ? "" : contentOrPatches; const patches = Array.isArray(contentOrPatches) ? contentOrPatches : maybePatches; const r = this.editor.apply(content, patches, options); this.sink.emit({ type: "anchoring.apply", ok: r.ok, accepted: r.validation?.resolved?.filter?.((x) => x.resolution?.accepted)?.length || 0 }); return r; }
  rollback(content, checkpoint) { if (!this.enabled) return noopResult("anchoring.rollback"); return this.editor.rollback(content, checkpoint); }
  metrics() { return this.enabled ? this.editor.metrics() : noopResult("anchoring.metrics"); }
}

module.exports = {
  CognitiveMemoryAdapter,
  StateInventoryAdapter,
  PrivacyGuardScanAdapter,
  MemoryStateAdapter,
  RetentionAdapter,
  StatePermissionsAdapter,
  SessionStorageAttributionAdapter,
  MemoryContentSafetyAdapter,
  ProjectMemoryAdapter,
  LayeredContextAdapter,
  FileAnchoringAdapter,
};
