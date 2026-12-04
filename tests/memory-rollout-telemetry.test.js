"use strict";
const assert = require("node:assert/strict");
const crypto = require("node:crypto");
const fs = require("node:fs");
const path = require("node:path");
const { MINIMUMS, collectRolloutSources, evaluateProjectMemoryRollout, evaluateRollout } = require("../src/memory-rollout-telemetry");
const { decideStage } = require("../src/project-memory-rollout");
const { appendGateEvent, readGateEvents } = require("../src/project-memory-gate-events");
const { writeSuiteRecord } = require("../src/full-suite-record");
const { PERMISSION_FINDING, baselineFile } = require("../src/privacy-baseline");
const { tmpFixture } = require("./helpers/tmp-fixture");

const NOW = "2026-11-21T00:00:00.000Z";
const NOW_MS = Date.parse(NOW);
const REVISION = `content:${"a".repeat(64)}`;
const DAY = 86400000;
const hex = (value) => crypto.createHash("sha256").update(String(value)).digest("hex");
function daysAgo(n) { return new Date(NOW_MS - n * DAY).toISOString(); }
const sessions = Array.from({ length: 10 }, (_, index) => hex(`session-${index}`).slice(0, 16));
const entryId = (index) => `mem_${hex(`entry-${index}`).slice(0, 16)}`;

function baseSources(overrides = {}) {
  const gateEvents = [];
  for (let i = 0; i < 30; i += 1) gateEvents.push({ name: "recall.completed", at: daysAgo(i % 14), sessionIdHash: sessions[i % 10], durationMs: 20, candidateCount: 3, returnedCount: 1, returnedIds: [entryId(i % 20)], outOfScopeCount: 0, injected: false });
  for (let i = 0; i < 20; i += 1) gateEvents.push({ name: "capture.completed", at: daysAgo(i % 7), sessionIdHash: sessions[i % 5], outcome: "saved-labeled", reason: "operator-capture" });
  gateEvents.push({ name: "curation.completed", at: daysAgo(1), sessionIdHash: sessions[0], outcome: "success", durationMs: 120 });
  const decisions = [];
  for (let i = 0; i < 20; i += 1) decisions.push({ action: "saved", reason: "explicit-save", automatic: false, verification: "verified", sessionIdHash: sessions[i % 10], entryId: entryId(i), contestedEntryIds: [], at: daysAgo(i % 7) });
  for (let i = 0; i < 30; i += 1) decisions.push({ action: "saved", reason: "verified-durable", automatic: true, verification: "verified", sessionIdHash: sessions[i % 10], entryId: entryId(100 + i), contestedEntryIds: [], at: daysAgo(i % 14) });
  const diagnostics = [];
  for (let i = 0; i < 14; i += 1) diagnostics.push({ kind: "settle", at: daysAgo(i), scanned: 3, inputFingerprint: `sha256:${hex(`input-${i}`)}`, eligibleHashes: ["c1"], candidateHashes: ["c1", "c2", "c3"], reasonCounts: { new: 3 }, diagnosticOnly: true, vaultReady: true });
  return {
    gateEvents,
    decisions,
    diagnostics,
    fullSuite: { schemaVersion: 1, kind: "full-suite-record", revision: REVISION, ok: true, failed: 0, testFiles: 328, generatedAt: daysAgo(30) },
    privacy: { findings: [], permissionPosture: { compliant: true }, complete: true },
    baseline: { baselineAt: daysAgo(40), recordFileHashes: [] },
    writeAudit: { inspected: 3, records: 10, bypassedRecords: 0, bypassedFiles: 0, files: [] },
    ...overrides,
  };
}
function evaluate(sources, extra = {}) {
  const predicates = evaluateRollout({ sources, evaluatedAt: NOW, implementationRevision: REVISION });
  return { ...predicates, ...decideStage(predicates, { previous: extra.previous ?? null, hold: extra.hold ?? null }) };
}
const predicate = (sources, name) => evaluate(sources).predicates[name];
const withEvents = (map) => baseSources({ gateEvents: baseSources().gateEvents.map(map) });
const without = (name, keep) => baseSources().gateEvents.filter((event) => event.name !== name).concat(baseSources().gateEvents.filter((event) => event.name === name).slice(0, keep));

// A project with complete evidence reaches M5 in one evaluation.
const full = evaluate(baseSources());
assert.deepEqual(full.insufficient, [], `no predicate is insufficient: ${JSON.stringify(full.predicates)}`);
assert.deepEqual(full.accruing, []);
for (const name of ["D", "P", "B", "S1", "R", "SD", "C", "A"]) assert.equal(full.predicates[name].status, "pass", `${name} passes`);
assert.equal(full.candidateStage, "M5");
assert.equal(full.retainableStage, "M5");
assert.equal(full.effectiveStage, "M5");
assert.equal(full.promoted, true);

// D: the suite record for the current revision, with no age limit.
assert.equal(predicate(baseSources(), "D").status, "pass", "a passing record for this revision never expires");
assert.equal(predicate(baseSources({ fullSuite: null }), "D").reasons[0], "full-suite-record-missing");
assert.equal(predicate(baseSources({ fullSuite: { ...baseSources().fullSuite, ok: false, failed: 1 } }), "D").reasons[0], "full-suite-not-passing");
const mismatched = evaluateRollout({ sources: baseSources(), evaluatedAt: NOW, implementationRevision: `content:${"b".repeat(64)}` });
assert.equal(mismatched.predicates.D.status, "insufficient");
assert.equal(mismatched.predicates.D.reasons[0], "revision-mismatch");

// P and B: permissions, grandfathered record highs and the sanitizer audit.
const scanWith = (findings, extra = {}) => ({ findings, permissionPosture: { compliant: true }, complete: true, ...extra });
assert.equal(predicate(baseSources({ privacy: scanWith([], { permissionPosture: { compliant: false, nonPrivateFiles: 2 } }) }), "P").reasons[0], "permissions-not-compliant");
assert.equal(predicate(baseSources({ privacy: null }), "P").reasons[0], "permission-posture-unavailable");
assert.equal(predicate(baseSources({ baseline: null }), "B").reasons[0], "privacy-baseline-missing");
const handle = "project-state:0123456789ab";
assert.equal(predicate(baseSources({ privacy: scanWith([{ severity: "high", file: handle }]) }), "B").reasons[0], "new-record-highs");
assert.equal(predicate(baseSources({ privacy: scanWith([{ severity: "high", file: handle }]), baseline: { baselineAt: daysAgo(40), recordFileHashes: [handle] } }), "B").status, "pass", "a grandfathered record high does not gate");
assert.equal(predicate(baseSources({ privacy: scanWith([{ severity: "high", pattern: PERMISSION_FINDING, file: "raw-session" }]) }), "B").status, "pass", "the permission finding is P's concern, never a record high");
assert.equal(predicate(baseSources({ privacy: scanWith([], { complete: false }) }), "B").reasons[0], "privacy-scan-incomplete", "an incomplete scan is not evidence");
assert.equal(predicate(baseSources({ writeAudit: null }), "B").reasons[0], "write-audit-unavailable");
assert.equal(predicate(baseSources({ writeAudit: { inspected: 3, records: 10, bypassedRecords: 1, bypassedFiles: 1, files: [] } }), "B").reasons[0], "sanitizer-bypass");

// S1: explicit and consented saves are good unless later superseded or contradicted.
const explicitSaves = baseSources().decisions.filter((row) => row.reason === "explicit-save");
const s1Short = predicate(baseSources({ decisions: explicitSaves.slice(0, 19) }), "S1");
assert.equal(s1Short.status, "accruing");
assert.deepEqual(s1Short.metrics.progress.count, { observed: 19, need: MINIMUMS.S1.count });
assert.equal(predicate(baseSources({ decisions: explicitSaves.map((row) => ({ ...row, at: daysAgo(0) })) }), "S1").metrics.progress.days.observed, 1, "volume on one day is still accruing");
const contest = (ids, at) => ({ action: "superseded", reason: "explicit-save", automatic: false, entryId: entryId(999), contestedEntryIds: ids, at });
const contested = predicate(baseSources({ decisions: [...baseSources().decisions, contest([entryId(2), entryId(3)], daysAgo(0))] }), "S1");
assert.equal(contested.reasons[0], "save-precision-below-bar");
assert.equal(contested.metrics.contested, 2);
const earlierContest = predicate(baseSources({ decisions: [...baseSources().decisions, contest([entryId(2), entryId(3)], daysAgo(13))] }), "S1");
assert.equal(earlierContest.metrics.contested, 0, "a contest before the save says nothing about it");
// Saves written before decisions named their entry are matched by candidate hash.
const legacy = explicitSaves.map(({ entryId: id, ...row }, index) => ({ ...row, candidateHash: `sha256:${hex(`legacy-${index}`)}` }));
const legacyContest = contest([`mem_${hex("legacy-2").slice(0, 16)}`, `mem_${hex("legacy-3").slice(0, 16)}`], daysAgo(0));
assert.equal(predicate(baseSources({ decisions: [...legacy, legacyContest] }), "S1").metrics.contested, 2);
assert.equal(predicate(baseSources({ decisions: baseSources().decisions.filter((row) => row.reason === "verified-durable") }), "S1").status, "accruing", "automatic verified upserts are measured by A, not S1");

// R: completions with a session and full payload; latency, scope, staleness and hits.
assert.equal(predicate(baseSources({ gateEvents: without("recall.completed", 29) }), "R").status, "accruing");
const empty = predicate(withEvents((event) => (event.name === "recall.completed" ? { ...event, returnedIds: [] } : event)), "R");
assert.equal(empty.status, "accruing", "recalls that return nothing do not show recall quality");
assert.deepEqual(empty.metrics.progress.hits, { observed: 0, need: MINIMUMS.R.hits });
assert.equal(predicate(withEvents((event) => (event.name === "recall.completed" ? { ...event, durationMs: 60 } : event)), "R").reasons[0], "recall-latency-above-bar");
assert.equal(predicate(withEvents((event, index) => (index === 0 ? { ...event, outOfScopeCount: 1 } : event)), "R").reasons[0], "recall-out-of-scope");
const staleWithin = predicate(baseSources({ decisions: [...baseSources().decisions, contest([entryId(2)], daysAgo(0)), contest([entryId(3)], daysAgo(0))] }), "R");
assert.equal(staleWithin.reasons[0], "recall-stale-above-bar", "entries superseded within a week of their recall were stale");
const invalid = predicate(baseSources({ gateEvents: [...baseSources().gateEvents, { name: "recall.completed", at: daysAgo(1), durationMs: 5, returnedIds: [], outOfScopeCount: 0, injected: true }] }), "R");
assert.equal(invalid.status, "pass", "rows without a session are reported, never counted");
assert.equal(invalid.metrics.invalid, 1);

// SD: the fraction of capture proposals the governed path accepts.
assert.equal(predicate(baseSources({ gateEvents: without("capture.completed", 19) }), "SD").status, "accruing");
const notProposals = [...without("capture.completed", 19), ...Array.from({ length: 5 }, (_, index) => ({ name: "capture.completed", at: daysAgo(index), sessionIdHash: sessions[index], outcome: "rejected", reason: "current-user-turn-required" }))];
assert.equal(predicate(baseSources({ gateEvents: notProposals }), "SD").status, "accruing", "an ineligible turn is not a proposal");
let rejected = 0;
const disagreeing = predicate(withEvents((event) => (event.name === "capture.completed" && rejected++ < 3 ? { ...event, outcome: "rejected", reason: "policy" } : event)), "SD");
assert.equal(disagreeing.reasons[0], "capture-agreement-below-bar");
assert.equal(disagreeing.metrics.agreement, 0.85);

// C: stability means the same input always yields the same eligible set; new
// memories between previews are not instability.
const settles = baseSources().diagnostics;
assert.equal(predicate(baseSources({ diagnostics: settles.slice(0, 13) }), "C").status, "accruing");
assert.equal(predicate(baseSources({ diagnostics: settles.map((row, index) => ({ ...row, eligibleHashes: [`c${index}`] })) }), "C").status, "pass");
assert.equal(predicate(baseSources({ diagnostics: [...settles, { ...settles[0], at: daysAgo(0), eligibleHashes: ["c9"] }] }), "C").reasons[0], "curation-candidates-unstable");
assert.equal(predicate(baseSources({ diagnostics: settles.map((row, index) => (index < 3 ? { ...row, scanned: 4 } : row)) }), "C").reasons[0], "curation-accounting-below-bar");
assert.equal(predicate(baseSources({ diagnostics: settles.map((row, index) => (index === 2 ? { ...row, vaultReady: false } : row)) }), "C").reasons[0], "curation-vault-not-ready");
assert.equal(predicate(baseSources({ diagnostics: settles.map(({ inputFingerprint, ...row }) => row) }), "C").status, "accruing", "previews without an input fingerprint are not evidence");

// A: automatic save precision plus curation health.
const autos = baseSources().decisions.filter((row) => row.automatic === true);
assert.equal(predicate(baseSources({ decisions: [...explicitSaves, ...autos.slice(0, 29)] }), "A").status, "accruing");
assert.equal(predicate(baseSources({ decisions: [...baseSources().decisions, contest([entryId(101)], daysAgo(0))] }), "A").reasons[0], "automatic-save-precision-below-bar");
assert.equal(predicate(baseSources({ gateEvents: baseSources().gateEvents.filter((event) => event.name !== "curation.completed") }), "A").reasons[0], "curation-outcomes-missing");
assert.equal(predicate(withEvents((event) => (event.name === "curation.completed" ? { ...event, outcome: "error" } : event)), "A").reasons[0], "curation-success-below-bar");

// Accruing holds a stage; a fail or invalid evidence demotes after two evaluations.
const quiet = evaluate(baseSources({ gateEvents: without("recall.completed", 3) }), { previous: { effectiveStage: "M4", consecutiveFailures: 0 } });
assert.equal(quiet.candidateStage, "M1");
assert.equal(quiet.retainableStage, "M5");
assert.equal(quiet.effectiveStage, "M4", "a quiet project keeps its stage");
assert.equal(quiet.consecutiveFailures, 0);
const failing = baseSources({ gateEvents: baseSources().gateEvents.map((event) => (event.name === "recall.completed" ? { ...event, durationMs: 90 } : event)) });
const firstFailure = evaluate(failing, { previous: { effectiveStage: "M4", consecutiveFailures: 0 } });
assert.equal(firstFailure.retainableStage, "M1");
assert.equal(firstFailure.effectiveStage, "M4", "one failing evaluation changes nothing");
assert.equal(firstFailure.consecutiveFailures, 1);
const secondFailure = evaluate(failing, { previous: { effectiveStage: "M4", consecutiveFailures: 1 } });
assert.equal(secondFailure.effectiveStage, "M1", "the second failure demotes to the retainable stage");
assert.equal(secondFailure.demoted, true);
const untested = evaluate(baseSources({ fullSuite: null }), { previous: { effectiveStage: "M4", consecutiveFailures: 1 } });
assert.equal(untested.effectiveStage, "M0", "an untested revision is invalid evidence, not a quiet project");

// HOLD may only lower the effective stage.
assert.equal(evaluate(baseSources(), { hold: "M1" }).effectiveStage, "M1");
assert.equal(evaluate(baseSources(), { hold: "M1" }).candidateStage, "M5", "the measured candidate is still reported");
assert.equal(evaluate(baseSources(), { hold: "bogus" }).effectiveStage, "M0", "an unrecognized hold is fail-closed to M0");


// Collector: reads the project's gate log, decision ledger and diagnostics, and
// the suite record for exactly the current revision.
const cwd = tmpFixture("rollout-telemetry-");
const stateDir = path.join(cwd, ".pi", "project-memory");
const suiteDir = path.join(cwd, "suite-records");
fs.mkdirSync(stateDir, { recursive: true });
appendGateEvent(stateDir, { name: "recall.completed", sessionIdHash: sessions[0], durationMs: 4, returnedIds: [], outOfScopeCount: 0, injected: false }, { now: NOW_MS - DAY });
fs.writeFileSync(path.join(stateDir, "decisions.jsonl"), `${JSON.stringify({ action: "saved", at: daysAgo(1) })}\n`);
fs.writeFileSync(path.join(stateDir, "diagnostics.jsonl"), `${JSON.stringify({ kind: "settle", at: daysAgo(1) })}\n`);
writeSuiteRecord({ dir: suiteDir, revision: REVISION, failed: 0, testFiles: 5, now: NOW_MS - 30 * DAY });
const collected = collectRolloutSources({ cwd, suiteDir, implementationRevision: REVISION });
assert.equal(collected.gateEvents.length, 1);
assert.equal(collected.decisions.length, 1);
assert.equal(collected.diagnostics.length, 1);
assert.equal(collected.fullSuite.ok, true);
assert.equal(collectRolloutSources({ cwd, suiteDir, implementationRevision: `content:${"c".repeat(64)}` }).fullSuite, null, "another revision's record is not read");

// Runtime evaluation. Every evaluation passes its scan explicitly so the test
// never walks real state.
const cleanScan = { findings: [], permissionPosture: { compliant: true }, complete: true };
const run = (extra = {}) => evaluateProjectMemoryRollout({ cwd, env: {}, now: NOW_MS, implementationRevision: REVISION, suiteDir, privacy: cleanScan, cacheMs: 0, ...extra });
const gateRows = (name = "rollout.evaluated") => readGateEvents(stateDir).filter((event) => event.name === name);

// A read-only evaluation writes nothing, not even the baseline it lacks.
const readOnly = run({ emit: false });
assert.equal(readOnly.predicates.B.reasons[0], "privacy-baseline-missing");
assert.equal(readOnly.emission.reason, "disabled");
assert.equal(fs.existsSync(baselineFile(cwd)), false);
assert.equal(gateRows().length, 0);

// A runtime evaluation grandfathers the first complete scan as the baseline
// and appends one row, so M0 is reachable without an operator command.
const first = run({ privacy: { ...cleanScan, findings: [{ severity: "high", file: "project-state:aaaaaaaaaaaa" }] } });
assert.equal(fs.existsSync(baselineFile(cwd)), true);
assert.equal((fs.statSync(baselineFile(cwd)).mode & 0o777), 0o600);
assert.deepEqual(JSON.parse(fs.readFileSync(baselineFile(cwd), "utf8")).recordFileHashes, ["project-state:aaaaaaaaaaaa"]);
for (const name of ["D", "P", "B"]) assert.equal(first.predicates[name].status, "pass", `${name} passes from ordinary records`);
assert.equal(first.candidateStage, "M1", "M0 passes; M2 waits for samples");
assert.equal(first.emission.sink, "gate-log");
assert.equal(gateRows().length, 1);
const row = gateRows()[0];
assert.equal(row.stage, first.effectiveStage);
assert.equal(row.implementationRevision, REVISION);
assert.equal(row.predicates.S1.status, "accruing");
assert(!JSON.stringify(row).includes(cwd), "the row carries no absolute path");
// The row alone explains the decision.
const replay = decideStage({ kind: "rollout.evaluated", candidateStage: row.candidateStage, retainableStage: row.retainableStage }, { previous: { effectiveStage: row.previousStage, consecutiveFailures: row.previousConsecutiveFailures }, hold: row.hold });
assert.equal(replay.effectiveStage, row.stage);
assert.equal(replay.consecutiveFailures, row.consecutiveFailures);

// A cached read reuses the evaluation and appends nothing.
const cachedFirst = run({ cacheMs: 60000 });
const cachedAgain = run({ cacheMs: 60000, now: NOW_MS + 1000, privacy: null });
assert.equal(cachedAgain.emission.reason, "cached");
assert.equal(cachedAgain.effectiveStage, cachedFirst.effectiveStage);
assert.equal(gateRows().length, 2);

// Hysteresis state is read back from the gate log.
appendGateEvent(stateDir, { name: "rollout.evaluated", stage: "M3", decidedStage: "M3", consecutiveFailures: 0 }, { now: NOW_MS + 2000 });
const held = run({ now: NOW_MS + 3000 });
assert.equal(held.previousStage, "M3");
assert.equal(held.effectiveStage, "M3", "accruing predicates keep the stage");
assert.equal(held.consecutiveFailures, 0);
const exposed = { ...cleanScan, permissionPosture: { compliant: false, nonPrivateFiles: 1 } };
const once = run({ now: NOW_MS + 4000, privacy: exposed });
assert.equal(once.effectiveStage, "M3", "one failing evaluation does not demote");
assert.equal(once.consecutiveFailures, 1);
const twice = run({ now: NOW_MS + 5000, privacy: exposed });
assert.equal(twice.effectiveStage, "M0", "the second consecutive failure demotes");
assert.equal(twice.demoted, true);
const capped = run({ now: NOW_MS + 6000, env: { PI_PROJECT_MEMORY_HOLD: "M0" } });
assert.equal(capped.effectiveStage, "M0");
assert.equal(capped.held, true);
assert.equal(capped.decidedStage, "M1", "HOLD caps the session without erasing the earned stage");
assert.equal(run({ now: NOW_MS + 7000 }).previousStage, "M1", "hysteresis continues from the decided stage");

fs.rmSync(cwd, { recursive: true, force: true });
console.log("memory rollout telemetry predicate, collector and runtime tests passed");
