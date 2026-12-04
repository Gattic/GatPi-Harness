#!/usr/bin/env node
"use strict";

// Ordinary M1 sessions, driven through the real adapter, store and capture
// path, produce the evidence S1, R and SD read: no operator command, artifact or
// trace replay is involved.

const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const { tmpFixture } = require("./helpers/tmp-fixture");
const { projectMemoryRuntimeConfig } = require("../src/project-memory-runtime");
const { ProjectMemoryAdapter } = require("../src/integration-boundary/memory");
const { ProjectMemoryCaptureAdapter } = require("../src/project-memory-capture");
const { evaluateProjectMemoryRollout } = require("../src/memory-rollout-telemetry");
const { sha256 } = require("../src/project-memory-schema");

const DAY = 864e5;
const BASE = Date.parse("2026-11-10T09:00:00Z");
const REVISION = `content:${"d".repeat(64)}`;

const tmp = tmpFixture("pi-memory-gate-evidence-");
const cwd = path.join(tmp, "repo");
const vault = path.join(tmp, "vault");
fs.mkdirSync(cwd, { recursive: true });
fs.mkdirSync(path.join(vault, ".obsidian"), { recursive: true });
try {
  // The shipped posture: an M5 ceiling with consent, so the session runs at M1.
  const env = { ...process.env, PI_PROJECT_MEMORY_POSTURE: "env", PI_OBSIDIAN_VAULT: vault, PI_OBSIDIAN_ALLOW_OUTSIDE: "1", PI_PROJECT_MEMORY: "1", PI_PROJECT_MEMORY_STAGE: "M5", PI_PROJECT_MEMORY_WRITES: "1", PI_PROJECT_MEMORY_READS: "1", PI_PROJECT_MEMORY_RECALL: "1", PI_PROJECT_MEMORY_AUTOMATIC: "0", PI_PROJECT_MEMORY_AUTO_SAVE: "1" };
  const runtime = projectMemoryRuntimeConfig(cwd, env, { emit: false });
  assert.equal(runtime.rollout.effectiveStage, "M1");
  assert.equal(runtime.rollout.controls.automaticCapture, true);
  assert.equal(runtime.rollout.controls.shadowRecall, true);

  let now = BASE;
  let session = 0;
  const clock = () => new Date(now);
  const adapter = new ProjectMemoryAdapter({ ...runtime.adapter, clock, sessionIdHash: () => sha256(`session-${session}`).slice(0, 16) });
  const capture = new ProjectMemoryCaptureAdapter({ projectMemory: adapter, rollout: runtime.rollout, canonicalVault: { confirmed: true } });

  let firstEntry = null;
  for (let day = 0; day < 7; day += 1) {
    for (let sample = 0; sample < 3; sample += 1) {
      session = day * 3 + sample;
      now = BASE + day * DAY + (sample + 1) * 60000;
      const saved = adapter.save({ kind: "decision", title: `Ledger rule ${day}-${sample}`, content: `The ledger keeps rule ${day}-${sample} for durable storage.`, verification: "verified" }, { apply: true, explicit: true });
      assert.equal(saved.decision.action, "saved");
      assert.match(saved.decision.entryId, /^mem_[a-f0-9]{16}$/);
      firstEntry ||= saved.decision.entryId;

      const quote = `We decided the archive format ${day}-${sample} stays JSON lines.`;
      capture.beginTurn(quote);
      const captured = capture.capture({ source: "user", sourceQuote: quote, candidate: { kind: "decision", title: `Archive format ${day}-${sample}`, content: quote } });
      assert.equal(captured.applied, true, JSON.stringify(captured));

      const recalled = adapter.recall("ledger rule durable storage", { limit: 3 });
      adapter.recordRecall(recalled, { injected: false });
    }
  }
  // A later correction supersedes the first save, which is now a contested save.
  now = BASE + 7 * DAY;
  const correction = adapter.save({ kind: "decision", title: "Ledger rule corrected", content: "The ledger keeps the corrected rule for durable storage.", verification: "verified", supersedes: [firstEntry] }, { apply: true, explicit: true });
  assert.deepEqual(correction.decision.contestedEntryIds, [firstEntry]);

  const scan = { findings: [], permissionPosture: { compliant: true }, complete: true };
  const evaluation = evaluateProjectMemoryRollout({ cwd, env, now: now + 1000, implementationRevision: REVISION, suiteDir: path.join(tmp, "suite"), privacy: scan, baseline: { baselineAt: new Date(BASE).toISOString(), recordFileHashes: [] }, cacheMs: 0, emit: false });
  const { S1, R, SD } = evaluation.predicates;
  // 21 explicit saves, 21 consented captures and the correction.
  assert.equal(S1.status, "pass", JSON.stringify(S1));
  assert.equal(S1.metrics.progress.count.observed, 43);
  assert.equal(S1.metrics.contested, 1, "the superseded save is the one contested save");
  assert.equal(SD.status, "pass", JSON.stringify(SD));
  assert.equal(SD.metrics.agreement, 1);
  assert.equal(SD.metrics.progress.sessions.observed, 21);
  // 21 recalls are real evidence but below R's minimum of 30.
  assert.equal(R.status, "accruing", JSON.stringify(R));
  assert.equal(R.metrics.progress.count.observed, 21);
  assert.equal(R.metrics.progress.hits.observed, 21);
  assert.equal(R.metrics.invalid, 0);
  console.log("project memory gate evidence tests passed (real save, capture and recall paths)");
} finally {
  fs.rmSync(tmp, { recursive: true, force: true });
}
