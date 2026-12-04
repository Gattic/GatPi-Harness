"use strict";
const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const { ProjectMemoryStore } = require("../src/project-memory-store");
const { ProjectMemoryRecall, recallTelemetryPayload } = require("../src/project-memory-recall");
const { ProjectMemoryIndex } = require("../src/project-memory-index");
const { tmpFixture } = require("./helpers/tmp-fixture");

const tmp = tmpFixture("project-memory-recall-telemetry-");
const cwd = path.join(tmp, "repo"); const vault = path.join(tmp, "vault");
fs.mkdirSync(cwd); fs.mkdirSync(path.join(vault, ".obsidian"), { recursive: true });
const now = Date.parse("2026-11-20T00:00:00Z");
const clock = () => new Date(now);
const store = new ProjectMemoryStore({ cwd, vault, writeEnabled: true, clock });
store.upsert({ kind: "constraint", title: "Recall scope rule", content: "Recall stays inside the project vault.", verification: "verified" }, { apply: true, explicit: true });

const recaller = new ProjectMemoryRecall({ cwd, store, now: () => now });
const result = recaller.recall("recall scope", { limit: 5 });
assert.equal(result.items.length, 1, "the stored constraint is recalled");
assert.equal(result.outOfScopeCount, 0, "an unscoped recall cannot report foreign matches");

const payload = recallTelemetryPayload(result, { injected: true });
assert.equal(payload.name, "recall.completed");
assert.equal(typeof payload.durationMs, "number");
assert.equal(payload.candidateCount, result.candidates);
assert.equal(payload.returnedCount, result.items.length);
assert.deepEqual(payload.returnedIds, result.items.map((item) => item.id));
assert.match(payload.returnedIds[0], /^mem_[a-f0-9]{16}$/, "recall reports entry ids, which staleness is measured against");
assert.equal(payload.outOfScopeCount, 0);
assert.equal(payload.injected, true);
assert.equal(payload.sourceKind, result.sourceKind);

// Shadow measurement: recall that never reached the context is still recorded,
// but must not be counted as injected.
assert.equal(recallTelemetryPayload(result).injected, false);

// A refused recall keeps its counts so the gate can tell "ran and returned
// nothing" apart from "no telemetry at all".
const failed = recallTelemetryPayload({ items: [], candidates: 0, durationMs: 0, reason: "canonical-integrity-failed" });
assert.equal(failed.name, "recall.failed");
assert.equal(failed.errorSummary, "canonical-integrity-failed");
assert.equal(failed.returnedCount, 0);
assert.equal(failed.injected, false);

// An explicit scope is passed through to the index. Store entries carry no root
// attribution, and an unattributed entry never satisfies a requested scope.
const scopedRecall = recaller.recall("recall scope", { limit: 5, root: "root-a" });
assert.equal(scopedRecall.items.length, 0);
assert.equal(scopedRecall.outOfScopeCount, 1, "the unattributed matching entry is reported out of scope");

// Index-level contract: only entries matching the query terms count as
// out-of-scope, and a scoped result never contains another root's entries.
const entries = [
  { root: "root-a", id: "a", kind: "constraint", title: "Recall scope rule", content: "Recall stays inside root A.", verification: "verified", updatedAt: new Date(now).toISOString() },
  { root: "root-b", id: "b", kind: "constraint", title: "Recall scope rule", content: "Recall stays inside root B.", verification: "verified", updatedAt: new Date(now).toISOString() },
  { root: "root-b", id: "unrelated", kind: "constraint", title: "Unrelated", content: "Nothing to do with the query.", verification: "verified", updatedAt: new Date(now).toISOString() },
];
const scoped = new ProjectMemoryIndex({ entries, now: () => now }).search("recall scope", { limit: 5, root: "root-a" });
assert.deepEqual(scoped.items.map((row) => row.id), ["a"]);
assert.equal(scoped.outOfScope, 1, "only the foreign entry that matched the query is counted");
assert.equal(new ProjectMemoryIndex({ entries, now: () => now }).search("recall scope", { limit: 5 }).outOfScope, 0);

// The extension must run shadow recall without injecting it, and must only
// format the advisory block when injection is authorized.
const extensionSource = fs.readFileSync(path.join(__dirname, "..", ".pi", "extensions", "reasoning-runtime", "index.ts"), "utf8");
assert.match(extensionSource, /controls\?\.shadowRecall/);
assert.match(extensionSource, /const projectMemoryRecallRuns = projectMemoryRecallEnabled \|\| projectMemoryShadowRecall;/);
assert.match(extensionSource, /const projectMemoryAdvisory = projectMemoryRecallEnabled \?/);
assert.match(extensionSource, /if \(projectMemoryRecallRuns\) \{/);

// End-to-end gate contract: the adapter records each recall, shadow or
// injected, in the project's gate log with the completeness R requires. The
// evaluator then reports only the volume shortfall, never an incomplete row.
const { ProjectMemoryAdapter } = require("../src/integration-boundary");
const { readGateEvents } = require("../src/project-memory-gate-events");
const { evaluateRollout } = require("../src/memory-rollout-telemetry");
const stateDir = path.join(cwd, ".pi", "project-memory");
const adapter = new ProjectMemoryAdapter({ enabled: true, cwd, vault, stateDir, clock, sessionIdHash: "a".repeat(16) });
const traced = adapter.recordRecall(adapter.recall("recall scope", { limit: 5 }), { injected: false });
assert.equal(traced.name, "recall.completed", "the caller traces the same payload");
const recorded = readGateEvents(stateDir).filter((event) => event.name === "recall.completed");
assert.equal(recorded.length, 1);
assert.equal(recorded[0].injected, false, "shadow recall is gate evidence");
assert.equal(recorded[0].sessionIdHash, "a".repeat(16));
assert.deepEqual(recorded[0].returnedIds, traced.returnedIds);
assert.equal(typeof recorded[0].durationMs, "number");
assert.equal(Number.isInteger(recorded[0].outOfScopeCount), true);
const evaluated = evaluateRollout({ sources: { gateEvents: recorded }, evaluatedAt: new Date(now) });
assert.equal(recorded[0].at, new Date(now).toISOString(), "gate rows use the adapter clock, like the decision ledger");
assert.equal(evaluated.predicates.R.status, "accruing");
assert.equal(evaluated.predicates.R.reasons[0], "recall-samples-below-minimum", "completeness is satisfied; only sample volume is short");
assert.equal(evaluated.predicates.R.metrics.invalid, 0);
assert.equal(evaluated.predicates.R.metrics.progress.hits.observed, 1);
// A failed recall is traced but is not a completion.
adapter.recordRecall({ items: [], candidates: 0, durationMs: 0, reason: "canonical-integrity-failed" });
assert.equal(readGateEvents(stateDir).filter((event) => event.name === "recall.completed").length, 1);
fs.rmSync(tmp, { recursive: true, force: true });

console.log("project-memory recall telemetry tests passed");
