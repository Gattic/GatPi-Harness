"use strict";

// Passive-telemetry rollout evaluation: every predicate reads records that
// ordinary sessions already produce, so a stage is reachable without a signed
// artifact or a manual command. A predicate passes, fails, is `accruing` (valid
// evidence, not enough of it yet) or is `insufficient` (evidence missing or
// invalid). Only a pass promotes; only a failure or invalid evidence demotes.

const fs = require("node:fs");
const path = require("node:path");
const { STAGES, decideStage, emitRolloutEvaluation, rolloutEvent, stageIndex } = require("./project-memory-rollout");
const { scan } = require("./privacy-guard-scan");
const { currentMemorySourceEvidence } = require("./memory-effectiveness-source");
const { readSuiteRecord, suiteRecordDir } = require("./full-suite-record");
const { readGateEvents } = require("./project-memory-gate-events");
const { ENTRY_ID, readJsonl } = require("./project-memory-decisions");
const { auditRecordWrites } = require("./project-memory-write-audit");
const { PERMISSION_FINDING, baselineFile, buildPrivacyBaseline, writePrivacyBaseline } = require("./privacy-baseline");

const DAY = 86400000;
const WINDOW_DAYS = 14;
const EVALUATION_CACHE_MS = 5 * 60 * 1000;
const SCAN_DEADLINE_MS = 10000;
const SESSION_HASH = /^[a-f0-9]{16,64}$/;
const STALE_HORIZON_MS = 7 * DAY;
const CURATION_OUTCOMES = new Set(["success", "timeout", "error"]);
const SAVE_ACTIONS = new Set(["saved", "superseded"]);
const CAPTURE_ACCEPTED = new Set(["saved", "saved-labeled", "deduped", "superseded"]);
// Capture outcomes that say nothing about the proposal itself: capture was off,
// the vault was unavailable, the turn was ineligible, or the store was full or
// failed its integrity check.
const CAPTURE_NOT_A_PROPOSAL = new Set(["automatic-capture-disabled", "vault-unavailable", "canonical-vault-unconfirmed", "current-user-turn-required", "capture-capacity", "integrity"]);

/** Sample minimums inside the window: the single table every report shows. */
const MINIMUMS = Object.freeze({
  S1: Object.freeze({ count: 20, days: 7 }),
  R: Object.freeze({ count: 30, sessions: 10, days: 7, hits: 10 }),
  SD: Object.freeze({ count: 20, sessions: 5, days: 7 }),
  C: Object.freeze({ count: 14, days: 7 }),
  A: Object.freeze({ count: 30, sessions: 10, days: 7 }),
});
const BARS = Object.freeze({
  S1: Object.freeze({ precision: 0.95 }),
  R: Object.freeze({ latencyP95Ms: 50, staleRate: 0.05 }),
  SD: Object.freeze({ agreement: 0.90 }),
  C: Object.freeze({ accounting: 0.95 }),
  A: Object.freeze({ precision: 0.98, curationSuccess: 0.90, curationTimeout: 0.10 }),
});

function inWindow(at, nowMs, windowDays) { const t = Date.parse(at); return Number.isFinite(t) && t <= nowMs && t >= nowMs - windowDays * DAY; }
function dayOf(at) { const t = Date.parse(at); return Number.isFinite(t) ? new Date(t).toISOString().slice(0, 10) : null; }
function sortedJson(values) { return JSON.stringify([...(values || [])].map(String).sort()); }
function percentile(values, p) {
  if (!values.length) return null;
  const ordered = [...values].sort((a, b) => a - b);
  const rank = Math.max(0, Math.ceil(p * ordered.length) - 1);
  return ordered[Math.min(ordered.length - 1, rank)];
}
function verdict(status, reasons, metrics) { return { status, pass: status === "pass", reasons: reasons || [], metrics: metrics || {} }; }
const pass = (metrics) => verdict("pass", [], metrics);
const fail = (reason, metrics) => verdict("fail", [reason], metrics);
const insufficient = (reason, metrics) => verdict("insufficient", [reason], metrics);
const accruing = (reason, metrics) => verdict("accruing", [reason], metrics);

/** Observed sample size against a MINIMUMS row, plus whether any dimension is short. */
function sampleProgress(minimum, rows, { at, session, hit } = {}) {
  const observed = { count: rows.length, days: new Set(rows.map((row) => dayOf(at(row)))).size };
  if (minimum.sessions) observed.sessions = new Set(rows.map(session)).size;
  if (minimum.hits) observed.hits = rows.filter(hit).length;
  const progress = {};
  for (const [key, need] of Object.entries(minimum)) progress[key] = { observed: observed[key], need };
  return { progress, short: Object.values(progress).some((row) => row.observed < row.need) };
}
const validSession = (value) => SESSION_HASH.test(String(value || ""));

/**
 * Entry handles a decision wrote. New rows carry `entryId`; a save written
 * before that field existed is recovered from its candidate hash, which is
 * how the store names entries.
 */
function savedEntryId(row) {
  if (ENTRY_ID.test(String(row.entryId || ""))) return row.entryId;
  const match = /^sha256:([a-f0-9]{64})$/.exec(String(row.candidateHash || ""));
  return SAVE_ACTIONS.has(row.action) && match ? `mem_${match[1].slice(0, 16)}` : null;
}
/** Every time an entry was superseded or conflicted with, by entry handle. */
function contestTimes(decisions) {
  const times = new Map();
  for (const row of decisions) {
    const at = Date.parse(row.at);
    if (!Number.isFinite(at)) continue;
    for (const id of row.contestedEntryIds || []) times.set(id, [...(times.get(id) || []), at]);
  }
  return times;
}
function contestedWithin(times, id, fromMs, toMs = Infinity) { return (times.get(id) || []).some((at) => at > fromMs && at <= toMs); }
/** Precision of saves: the fraction no later decision superseded or contradicted. */
function savePrecision(saves, decisions) {
  const times = contestTimes(decisions);
  const contested = saves.filter((row) => { const id = savedEntryId(row); return id && contestedWithin(times, id, Date.parse(row.at)); }).length;
  return { contested, precision: saves.length ? 1 - contested / saves.length : null };
}

function deterministic({ sources, implementationRevision }) {
  const record = sources.fullSuite;
  if (!record) return insufficient("full-suite-record-missing", { revision: implementationRevision || null });
  if (record.revision !== implementationRevision) return insufficient("revision-mismatch", { record: record.revision || null, current: implementationRevision || null });
  if (record.ok !== true || Number(record.failed) !== 0) return fail("full-suite-not-passing", { failed: Number(record.failed) });
  return pass({ testFiles: Number(record.testFiles), generatedAt: record.generatedAt });
}

function permissions({ sources }) {
  const posture = sources.privacy?.permissionPosture;
  if (!posture) return insufficient("permission-posture-unavailable");
  if (posture.compliant !== true) return fail("permissions-not-compliant", { nonPrivateFiles: posture.nonPrivateFiles, nonPrivateDirectories: posture.nonPrivateDirectories });
  return pass({ compliant: true });
}

function privacyBaseline({ sources }) {
  const scanned = sources.privacy; const baseline = sources.baseline; const audit = sources.writeAudit;
  if (!scanned || !Array.isArray(scanned.findings)) return insufficient("privacy-scan-unavailable");
  if (scanned.complete !== true) return insufficient("privacy-scan-incomplete");
  if (!baseline || !Array.isArray(baseline.recordFileHashes)) return insufficient("privacy-baseline-missing");
  if (!Number.isFinite(Date.parse(baseline.baselineAt))) return insufficient("privacy-baseline-invalid");
  // The sanitizer audit runs at evaluation time over the current record files,
  // so it is always as fresh as the scan it accompanies.
  if (!audit || !Number.isFinite(audit.bypassedRecords)) return insufficient("write-audit-unavailable");
  if (audit.bypassedRecords > 0) return fail("sanitizer-bypass", { bypassedRecords: audit.bypassedRecords });
  const grandfathered = new Set(baseline.recordFileHashes);
  // The scan already restricts findings to runtime-state roots, so every
  // finding is a record-format finding and `file` is its content handle.
  const newRecordHighs = scanned.findings.filter((finding) => finding.severity === "high" && finding.pattern !== PERMISSION_FINDING && !grandfathered.has(String(finding.file || ""))).length;
  if (newRecordHighs > 0) return fail("new-record-highs", { newRecordHighs });
  return pass({ newRecordHighs: 0, inspected: audit.inspected });
}

function explicitSavePrecision({ sources, nowMs, windowDays }) {
  // Explicit saves and operator-consented captures fill the store recall will
  // inject at M2. Automatic verified upserts (M5) are measured by A.
  const decisions = sources.decisions || [];
  const saves = decisions.filter((row) => SAVE_ACTIONS.has(row.action) && row.reason !== "verified-durable" && inWindow(row.at, nowMs, windowDays));
  const { progress, short } = sampleProgress(MINIMUMS.S1, saves, { at: (row) => row.at });
  if (short) return accruing("saves-below-minimum", { progress });
  const { contested, precision } = savePrecision(saves, decisions);
  if (precision < BARS.S1.precision) return fail("save-precision-below-bar", { progress, contested, precision });
  return pass({ progress, contested, precision });
}

function recallQuality({ sources, nowMs, windowDays }) {
  const events = (sources.gateEvents || []).filter((event) => event.name === "recall.completed" && inWindow(event.at, nowMs, windowDays));
  // Rows without a session or a complete payload are not admissible evidence:
  // they are reported but never count toward the minimums.
  const completions = events.filter((event) => validSession(event.sessionIdHash) && Number.isFinite(event.durationMs) && Array.isArray(event.returnedIds) && Number.isInteger(event.outOfScopeCount) && typeof event.injected === "boolean");
  const invalid = events.length - completions.length;
  const { progress, short } = sampleProgress(MINIMUMS.R, completions, { at: (event) => event.at, session: (event) => event.sessionIdHash, hit: (event) => event.returnedIds.length > 0 });
  if (short) return accruing("recall-samples-below-minimum", { progress, invalid });
  const latencyP95 = percentile(completions.map((event) => event.durationMs), 0.95);
  if (!(latencyP95 <= BARS.R.latencyP95Ms)) return fail("recall-latency-above-bar", { progress, latencyP95 });
  const outOfScope = completions.filter((event) => event.outOfScopeCount !== 0).length;
  if (outOfScope > 0) return fail("recall-out-of-scope", { progress, outOfScope });
  // A returned entry that is superseded or contradicted within a week of the
  // recall was stale when it was recalled.
  const times = contestTimes(sources.decisions || []);
  let returned = 0; let stale = 0;
  for (const event of completions) {
    const at = Date.parse(event.at);
    for (const id of event.returnedIds) { returned += 1; if (contestedWithin(times, id, at, at + STALE_HORIZON_MS)) stale += 1; }
  }
  const staleRate = returned ? stale / returned : 0;
  if (staleRate > BARS.R.staleRate) return fail("recall-stale-above-bar", { progress, staleRate });
  return pass({ progress, latencyP95, staleRate, invalid });
}

function captureAgreement({ sources, nowMs, windowDays }) {
  // Automatic capture proposes facts; the governed capture path accepts or
  // rejects each one. Agreement is the fraction it accepts.
  const events = (sources.gateEvents || []).filter((event) => event.name === "capture.completed" && inWindow(event.at, nowMs, windowDays));
  const admissible = events.filter((event) => validSession(event.sessionIdHash) && typeof event.outcome === "string");
  const proposals = admissible.filter((event) => event.outcome !== "blocked" && !CAPTURE_NOT_A_PROPOSAL.has(event.reason));
  const { progress, short } = sampleProgress(MINIMUMS.SD, proposals, { at: (event) => event.at, session: (event) => event.sessionIdHash });
  if (short) return accruing("capture-samples-below-minimum", { progress, invalid: events.length - admissible.length });
  const agreement = proposals.filter((event) => CAPTURE_ACCEPTED.has(event.outcome)).length / proposals.length;
  if (agreement < BARS.SD.agreement) return fail("capture-agreement-below-bar", { progress, agreement });
  return pass({ progress, agreement });
}

function curation({ sources, nowMs, windowDays }) {
  // Previews written before input fingerprints existed cannot show
  // determinism, so only fingerprinted previews are evidence.
  const previews = (sources.diagnostics || []).filter((row) => row.kind === "settle" && inWindow(row.at, nowMs, windowDays) && typeof row.inputFingerprint === "string" && Array.isArray(row.eligibleHashes) && row.reasonCounts && typeof row.reasonCounts === "object" && Number.isFinite(row.scanned));
  const { progress, short } = sampleProgress(MINIMUMS.C, previews, { at: (row) => row.at });
  if (short) return accruing("curation-previews-below-minimum", { progress });
  // Stability: the same observed input always yields the same eligible set.
  const firstByInput = new Map(); let unstable = 0;
  for (const row of previews) {
    const key = sortedJson(row.eligibleHashes);
    if (!firstByInput.has(row.inputFingerprint)) firstByInput.set(row.inputFingerprint, key);
    else if (firstByInput.get(row.inputFingerprint) !== key) unstable += 1;
  }
  if (unstable > 0) return fail("curation-candidates-unstable", { progress, unstable });
  const accounting = previews.filter((row) => Object.values(row.reasonCounts).reduce((sum, value) => sum + Number(value || 0), 0) === Number(row.scanned)).length / previews.length;
  if (accounting < BARS.C.accounting) return fail("curation-accounting-below-bar", { progress, accounting });
  const vaultMissing = previews.filter((row) => row.vaultReady !== true).length;
  if (vaultMissing > 0) return fail("curation-vault-not-ready", { progress, vaultMissing });
  return pass({ progress, accounting });
}

function automaticSavePrecision({ sources, nowMs, windowDays }) {
  const decisions = sources.decisions || [];
  const autos = decisions.filter((row) => SAVE_ACTIONS.has(row.action) && row.automatic === true && validSession(row.sessionIdHash) && inWindow(row.at, nowMs, windowDays));
  const { progress, short } = sampleProgress(MINIMUMS.A, autos, { at: (row) => row.at, session: (row) => row.sessionIdHash });
  if (short) return accruing("automatic-saves-below-minimum", { progress });
  const { contested, precision } = savePrecision(autos, decisions);
  if (precision < BARS.A.precision) return fail("automatic-save-precision-below-bar", { progress, contested, precision });
  const outcomes = (sources.gateEvents || []).filter((event) => event.name === "curation.completed" && inWindow(event.at, nowMs, windowDays) && CURATION_OUTCOMES.has(event.outcome));
  if (!outcomes.length) return insufficient("curation-outcomes-missing", { progress });
  const successRate = outcomes.filter((event) => event.outcome === "success").length / outcomes.length;
  const timeoutRate = outcomes.filter((event) => event.outcome === "timeout").length / outcomes.length;
  if (successRate < BARS.A.curationSuccess) return fail("curation-success-below-bar", { progress, successRate });
  if (timeoutRate > BARS.A.curationTimeout) return fail("curation-timeout-above-bar", { progress, timeoutRate });
  return pass({ progress, contested, precision, successRate, timeoutRate });
}

const PREDICATES = Object.freeze({ D: deterministic, P: permissions, B: privacyBaseline, S1: explicitSavePrecision, R: recallQuality, SD: captureAgreement, C: curation, A: automaticSavePrecision });
const STAGE_PREDICATES = Object.freeze({ M0: ["D", "P", "B"], M1: [], M2: ["S1", "R"], M3: ["SD"], M4: ["C"], M5: ["A"] });

/**
 * Per stage: whether its predicates and every lower stage's pass (the
 * promotion candidate), and whether nothing argues against it (retainable:
 * every predicate passes or is still accruing samples).
 */
function stageChain(predicates) {
  const chain = [];
  let candidate = true; let retainable = true;
  for (const stage of STAGES) {
    const statuses = STAGE_PREDICATES[stage].map((name) => predicates[name]?.status);
    candidate = candidate && statuses.every((status) => status === "pass");
    retainable = retainable && statuses.every((status) => status === "pass" || status === "accruing");
    chain.push({ stage, pass: candidate, retainable });
  }
  return chain;
}

/**
 * Evaluate every predicate and report the highest passing and retainable
 * stages. The accepted stage is decided by `decideStage` in
 * project-memory-rollout, so hysteresis and HOLD have exactly one
 * implementation.
 */
function evaluateRollout({ sources = {}, evaluatedAt = new Date(), windowDays = WINDOW_DAYS, implementationRevision = null } = {}) {
  const nowMs = Date.parse(evaluatedAt instanceof Date ? evaluatedAt.toISOString() : evaluatedAt);
  if (!Number.isFinite(nowMs)) throw new Error("evaluatedAt must be a valid date");
  const ctx = { sources, nowMs, windowDays, implementationRevision };
  const predicates = {};
  for (const [name, fn] of Object.entries(PREDICATES)) {
    try { predicates[name] = fn(ctx); }
    catch (error) { predicates[name] = insufficient("predicate-error", { code: String(error?.code ?? error?.name ?? "error") }); }
  }
  const chain = stageChain(predicates);
  const highest = (key) => STAGES[chain.reduce((index, entry) => (entry[key] ? stageIndex(entry.stage) : index), 0)];
  const named = (status) => Object.entries(predicates).filter(([, value]) => value.status === status).map(([name]) => name);
  return {
    schemaVersion: 1,
    kind: "rollout.predicates",
    evaluatedAt: new Date(nowMs).toISOString(),
    windowDays,
    implementationRevision,
    predicates,
    chain,
    candidateStage: highest("pass"),
    retainableStage: highest("retainable"),
    insufficient: named("insufficient"),
    accruing: named("accruing"),
  };
}

function readJson(file) { try { return JSON.parse(fs.readFileSync(file, "utf8")); } catch { return null; } }

/** Read the records an evaluation needs. The privacy scan, baseline and write
 * audit are injected because they are computed or owned outside these files. */
function collectRolloutSources({ cwd = process.cwd(), stateDir = path.join(cwd, ".pi", "project-memory"), suiteDir = suiteRecordDir(), implementationRevision = null, privacy = null, baseline = null, writeAudit = null } = {}) {
  return {
    gateEvents: readGateEvents(stateDir),
    decisions: readJsonl(path.join(stateDir, "decisions.jsonl")),
    diagnostics: readJsonl(path.join(stateDir, "diagnostics.jsonl")),
    fullSuite: readSuiteRecord({ dir: suiteDir, revision: implementationRevision }),
    privacy,
    baseline,
    writeAudit,
  };
}

function scanPrivacy(cwd, env = process.env) {
  try {
    // Passing no roots keeps the scan on its default scope, which is what marks
    // absent roots as expected rather than as an incomplete explicit scope.
    const configured = Number(env.PI_PROJECT_MEMORY_SCAN_DEADLINE_MS);
    const deadlineMs = Number.isFinite(configured) && configured > 0 ? configured : SCAN_DEADLINE_MS;
    const result = scan(cwd, undefined, { rawSessionPermissions: true, deadlineMs });
    return { findings: result.findings || [], permissionPosture: result.permissionPosture || null, complete: result.coverage?.complete === true };
  } catch { return null; }
}
function loadPrivacyBaseline(cwd) { return readJson(baselineFile(cwd)); }
/** The last decided stage is read back from the gate log so hysteresis
 * survives process restarts without a second source of truth. The decided
 * stage is the one before HOLD: a hold caps a session, it does not erase
 * earned evidence. */
function previousFromGateEvents(events) {
  const last = (events || [])
    .filter((event) => event.name === "rollout.evaluated" && STAGES.includes(event.decidedStage) && Number.isFinite(Date.parse(event.at)))
    .sort((a, b) => Date.parse(a.at) - Date.parse(b.at))
    .at(-1);
  return last ? { effectiveStage: last.decidedStage, consecutiveFailures: Number(last.consecutiveFailures) || 0 } : null;
}

const evaluationCache = new Map();
/**
 * Evaluate the rollout from project records. `emit: false` is read-only. Any
 * other evaluation is a runtime one: it appends its `rollout.evaluated` row
 * and, on a project's first complete privacy scan, grandfathers that scan's
 * findings as the project's baseline.
 */
function evaluateProjectMemoryRollout({ cwd = process.cwd(), env = process.env, now = Date.now(), privacy, baseline, writeAudit, suiteDir, refresh = false, cacheMs = EVALUATION_CACHE_MS, implementationRevision, emit } = {}) {
  const nowMs = now instanceof Date ? now.getTime() : Number(now) || Date.now();
  const revision = implementationRevision || currentMemorySourceEvidence({ implementationRoot: path.resolve(__dirname, "..") }).revision;
  const key = `${path.resolve(cwd)}|${revision}|${env.PI_PROJECT_MEMORY_HOLD || ""}`;
  const cached = evaluationCache.get(key);
  if (cacheMs > 0 && !refresh && cached && nowMs - cached.at <= cacheMs) return { ...cached.evaluation, emission: { emitted: false, reason: "cached" } };
  const stateDir = path.join(cwd, ".pi", "project-memory");
  const privacyResult = privacy === undefined ? scanPrivacy(cwd, env) : privacy;
  let baselineValue = baseline === undefined ? loadPrivacyBaseline(cwd) : baseline;
  if (baseline === undefined && !baselineValue && emit !== false && privacyResult?.complete === true) {
    try { baselineValue = writePrivacyBaseline(cwd, buildPrivacyBaseline(privacyResult, { sourceRevision: revision, now: nowMs })); } catch {}
  }
  const audit = writeAudit === undefined ? auditRecordWrites({ stateDir }) : writeAudit;
  const sources = collectRolloutSources({ cwd, stateDir, suiteDir: suiteDir || suiteRecordDir(env), implementationRevision: revision, privacy: privacyResult, baseline: baselineValue, writeAudit: audit });
  const predicates = evaluateRollout({ sources, evaluatedAt: new Date(nowMs), implementationRevision: revision });
  const previous = previousFromGateEvents(sources.gateEvents);
  const decision = decideStage(predicates, { previous, hold: env.PI_PROJECT_MEMORY_HOLD });
  const record = { ...predicates, kind: "rollout.evaluated", ...decision, previous };
  // One row per accepted evaluation: a cached or repeated read of the same
  // evaluation must not append a duplicate line.
  const emission = emitRolloutEvaluation({ cwd, event: rolloutEvent({ evaluation: record, decision }), emit, now: nowMs });
  const evaluation = { ...record, emission };
  if (cacheMs > 0) evaluationCache.set(key, { at: nowMs, evaluation });
  return evaluation;
}

module.exports = { MINIMUMS, STAGE_PREDICATES, collectRolloutSources, evaluateProjectMemoryRollout, evaluateRollout, previousFromGateEvents, scanPrivacy };
