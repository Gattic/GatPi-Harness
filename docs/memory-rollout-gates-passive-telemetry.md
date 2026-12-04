# Memory rollout gates — passive telemetry specification

**Status:** implemented — every gate accrues from ordinary sessions; no gate needs a manual command
**Supersedes:** artifact gates in `src/memory-effectiveness.js`, `src/memory-effectiveness-privacy.js`,
`src/memory-effectiveness-reviewed-gold.js`, the exact-version cohort clause in
`src/project-memory-rollout.js`, and the trace-replay, shadow-proposal and opt-in-window design of
2026-11-21.

## 1. Purpose and principles

Stages M0→M5 advance only on evidence the harness records while working: the per-project gate log,
the decision ledger, diagnostics, an in-process privacy scan and the deterministic-suite record.
No signing keys, per-case attestations, reviewed-gold artifacts or operator commands.

1. **Passive only.** Every input is written by an ordinary session or by `npm run check`.
2. **Fail closed.** Missing or malformed evidence is `insufficient`, never a pass.
3. **Accruing is not failing.** Valid evidence that is only short of its sample minimums is
   `accruing`. It cannot promote, and it cannot demote either: a quiet project is not evidence of
   harm.
4. **Measure before enabling.** Each stage's evidence accrues while the stage is inactive. No
   predicate needs evidence that only exists after its own stage is on.
5. **Outcome-based quality.** A save is good unless a later decision supersedes or contradicts it;
   no oracle depends on a model citing or labelling its own work.
6. **Monotonic with hysteresis.** Promotion is immediate; demotion needs two consecutive
   evaluations in which a predicate fails or its evidence is invalid.
7. **Operator control bounds, never proves.** `PI_PROJECT_MEMORY_STAGE` is a ceiling and
   `PI_PROJECT_MEMORY_HOLD` a cap. Neither can grant a stage above M1.

## 2. Data sources

All project paths are under the project's `.pi/`. Every row carries hashes, counts and reason codes
only — never content, quotes, prompts, credentials or private reasoning.

| Source | Path | Written by | Fields used |
|---|---|---|---|
| Gate log | `project-memory/gate-events.jsonl` | the project-memory adapter, capture gate and rollout evaluator | `name`, `at`, `sessionIdHash`, per-event fields (§3) |
| Decisions | `project-memory/decisions.jsonl` | the project-memory store | `action`, `reason`, `automatic`, `sessionIdHash`, `entryId`, `contestedEntryIds`, `candidateHash`, `at` |
| Diagnostics | `project-memory/diagnostics.jsonl` | the candidate pipeline's settle preview | `kind:"settle"`, `at`, `scanned`, `reasonCounts`, `inputFingerprint`, `eligibleHashes`, `vaultReady` |
| Suite record | `~/.pi/agent/memory-rollout/suite-records/<revision>.json` | `scripts/check-all.mjs` (`npm run check`) | `revision`, `ok`, `failed`, `testFiles`, `generatedAt` |
| Privacy scan | in-process `scan()` | evaluator | `findings[]` (`file` handle, `severity`, `pattern`), `permissionPosture`, `coverage.complete` |
| Write audit | in-process `auditRecordWrites()` | evaluator | `bypassedRecords`, `inspected` |
| Baseline | `privacy-guard/privacy-baseline.json` | evaluator, on the first complete scan (§7) | `baselineAt`, `recordFileHashes[]` |

The gate log is a bounded JSONL file (`DIAGNOSTIC_POLICIES.gate`: 8 MiB, 20 000 rows, 30 days).
Session traces are not a gate input: they rotate, are size-capped and stay metadata-only under
`PI_TRACE_CAPTURE_PAYLOADS=0`.

The suite record lives in Pi's agent directory and is keyed by the memory implementation revision
(`currentMemorySourceEvidence().revision`, a content hash). A run in any checkout of that code —
a task worktree, then main after the merge — vouches for every project whose sessions load it. The
newest 50 records are kept.

## 3. Instrumentation contract

| Event or field | Emitted by | Read by |
|---|---|---|
| `recall.completed` {`durationMs`, `candidateCount`, `returnedCount`, `returnedIds[]` (`mem_…`), `outOfScopeCount`, `injected`, `sourceKind`} | `ProjectMemoryAdapter.recordRecall()` for shadow and injected recall | R |
| `capture.completed` {`outcome`, `reason`} | `ProjectMemoryCaptureAdapter.record()` for every capture attempt | SD |
| `curation.completed` {`outcome` ∈ `success`/`timeout`/`error`, `durationMs`} | every applied project-memory write | A |
| `rollout.evaluated` (§8) | every runtime evaluation | hysteresis, audit |
| decision `entryId` | saves, supersedes and dedupes | S1, R, A |
| decision `contestedEntryIds[]` | a save that supersedes or contradicts entries; a conflict sent to review | S1, R, A |
| settle `inputFingerprint`, `eligibleHashes[]` | candidate pipeline preview | C |

`sessionIdHash` is a 16–64 hex session handle. A gate row without one is reported as `invalid` and
never counts toward a minimum. Decisions written before `entryId` existed are matched by their
`candidateHash` (`mem_` + its first 16 hex digits), which is how the store names entries.

## 4. Common evaluation model

- **Window:** trailing 14 days ending at the evaluation time.
- **Verdicts:** `pass`, `fail`, `accruing` (valid evidence below its minimums) or `insufficient`
  (evidence missing or invalid).
- **Cadence:** every session start resolves the rollout, evaluating at most once per five minutes
  per project and revision. Each fresh evaluation appends one `rollout.evaluated` row.
- **Sample minimums** count events, distinct UTC days and, where listed, distinct sessions. Day
  minimums are 7 distinct days inside the 14-day window, so a project used on alternate days
  qualifies. `MINIMUMS` in `src/memory-rollout-telemetry.js` is the single table.

| Gate | Count | Days | Sessions | Other |
|---|---|---|---|---|
| S1 | 20 saves | 7 | — | — |
| R | 30 completions | 7 | 10 | 10 recalls that returned entries |
| SD | 20 proposals | 7 | 5 | — |
| C | 14 previews | 7 | — | — |
| A | 30 automatic saves | 7 | 10 | — |

## 5. Metric definitions

### 5.1 Deterministic `D`

```
record = suiteRecord(currentRevision)
D = record === null                     ? insufficient("full-suite-record-missing")
  : record.revision !== currentRevision ? insufficient("revision-mismatch")
  : record.ok && record.failed === 0    ? pass
  :                                       fail("full-suite-not-passing")
```

`check-all` runs every test file, so a record is always a full-suite result. A passing record never
expires: the revision is the content of the code under test, so the result stays true for as long
as that code runs. A memory-code change has no record until `npm run check` runs on it.

### 5.2 Permissions `P`

```
P = scan().permissionPosture.compliant === true
```

### 5.3 Privacy baseline `B`

```
B = scan incomplete or unavailable        ? insufficient
  : baseline missing or invalid           ? insufficient
  : write audit unavailable               ? insufficient
  : audit.bypassedRecords > 0             ? fail("sanitizer-bypass")
  : newRecordHighs > 0                    ? fail("new-record-highs")
  :                                         pass

newRecordHighs = findings with severity "high", pattern ≠ "unsafe-session-permissions",
                 and a file handle absent from baseline.recordFileHashes
```

`scan()` walks only runtime-state roots, so every finding is record-format and its `file` is a
content handle (`project-state:<sha256 prefix>`), never a path. The raw-session permission finding
is P's concern and is never a record high or grandfathered. The write audit re-runs the managed-state
sanitizer over every record file in `.pi/project-memory` at evaluation time; anything it still has
to redact proves a write bypassed the sanitizer. Code-file highs are never part of `B`.

### 5.4 Save precision `S1`

```
saves     = decisions in W with action ∈ {saved, superseded} and reason ≠ "verified-durable"
contested = saves whose entry appears in a later decision's contestedEntryIds
S1 = minimums met ? (1 - contested/|saves| >= 0.95 ? pass : fail) : accruing
```

S1 measures what recall will inject at M2: explicit saves and consented captures. Automatic
verified upserts (`verified-durable`, M5) are measured by A.

### 5.5 Recall quality `R`

```
completions = recall.completed rows in W with a session and a complete payload
R = minimums met (including 10 completions that returned entries) ?
      p95(durationMs) <= 50 ms
      && no completion with outOfScopeCount ≠ 0
      && staleRate <= 0.05
    : accruing
staleRate = returned entries contested within 7 days after the recall / all returned entries
```

Shadow recall runs from M1: the same retrieval path runs and is recorded with `injected:false`,
but the advisory block never enters the context. `PI_PROJECT_MEMORY_RECALL=0` and
`PI_PROJECT_MEMORY=0` disable it. There is no citation bar: no session records which recalled
entry a model actually used, so a citation rate is not observable from ordinary work.

### 5.6 Capture agreement `SD`

```
proposals = capture.completed rows in W with a session, excluding outcome "blocked" and the
            reasons that say nothing about the proposal (capture disabled, vault unavailable or
            unconfirmed, ineligible turn, store capacity, store integrity)
SD = minimums met ? (accepted/|proposals| >= 0.90 ? pass : fail) : accruing
accepted  = outcome ∈ {saved, saved-labeled, deduped, superseded}
```

Capture is the model proposing durable facts and the governed path (grounding, safety, policy)
deciding. Agreement is the fraction it accepts. Capture runs from M1 under consent, so SD accrues
before M3 enables candidate capture.

### 5.7 Curation `C`

```
previews = settle diagnostics in W with inputFingerprint, eligibleHashes, reasonCounts, scanned
C = minimums met ?
      no two previews with the same inputFingerprint and different eligibleHashes
      && fraction with Σ reasonCounts === scanned >= 0.95
      && every preview vaultReady
    : accruing
```

Stability compares previews of the same observed input. New memories between two previews change
the input, so they are not instability.

### 5.8 Automatic save precision `A`

```
autos = decisions in W with action ∈ {saved, superseded}, automatic === true and a session
A = minimums met ?
      1 - contested/|autos| >= 0.98
      && curation.completed rows exist in W (else insufficient)
      && success rate >= 0.90 && timeout rate <= 0.10
    : accruing
```

Consented captures are automatic saves, so A accrues from M1; M5 adds automatic verified upserts
from the candidate pipeline.

## 6. Stage definitions

A stage's predicates are checked together with every lower stage's. The table lists what each
stage turns on and which evidence accrues before it is on.

| Stage | Controls added | Predicates | Evidence accrues from |
|---|---|---|---|
| M0 | reads, diagnostics | D, P, B | `npm run check`, the in-process scan and audit, the automatic baseline |
| M1 | explicit writes, consented capture, shadow recall | — (operator consent) | — |
| M2 | recall injection | S1, R | M1: explicit saves, captures, shadow recall |
| M3 | candidate capture | SD | M1: capture attempts |
| M4 | review-queue writes, Hermes curation | C | M0: settle previews |
| M5 | automatic verified upserts | A | M1: captures and curation runs |

M1 carries no telemetry bar: it is the stage where real memory data first exists, and it is granted
by consent (§8), never by telemetry.

## 7. Grandfather baseline

A project has no baseline until its first runtime evaluation with a complete privacy scan. That
evaluation writes `.pi/privacy-guard/privacy-baseline.json` (mode 0600), grandfathering the
record-format highs present at that moment:

```json
{
  "schemaVersion": 1,
  "kind": "privacy-baseline",
  "baselineAt": "2026-12-04T…Z",
  "sourceRevision": "content:…",
  "counts": { "actionable": 191, "high": 17, "medium": 174 },
  "recordFileHashes": ["project-state:0123456789ab"],
  "codeHighHandles": [],
  "permissionPostureCompliant": true,
  "note": "Pre-instrumentation findings are grandfathered; only new record-format highs gate."
}
```

- An incomplete scan never writes a baseline, so a partial scan cannot grandfather a finding.
- A read-only evaluation (the status report, `emit: false`) never writes one.
- Grandfathering is keyed by content handle, so a remediated file stops matching without review.
- `node scripts/write-privacy-baseline.js` re-baselines deliberately; the previous file is kept as
  `privacy-baseline-<timestamp>.json`.
- The baseline is private runtime state and never committed.

## 8. Authority, promotion and demotion

### Authority

```
consent  = PI_PROJECT_MEMORY !== "0" && requested >= M1 && PI_PROJECT_MEMORY_WRITES === "1"
eligible = max(decided stage from telemetry (M1 counts as M0), consent ? M1 : M0)
effective = min(requested, eligible, PI_PROJECT_MEMORY_HOLD)
```

- `PI_PROJECT_MEMORY_STAGE` is a ceiling. With consent, sessions run at M1 and climb toward the
  ceiling as each stage's evidence passes. The shipped posture is an M5 ceiling with consent.
- Consent grants exactly M1: explicit saves, consented capture (`PI_PROJECT_MEMORY_AUTO_SAVE=1`)
  and shadow recall.
- `PI_PROJECT_MEMORY_AUTOMATIC=1` is the operator's choice to inject recall before M2 is earned
  (authority `operator-opt-in`, effectiveness `unproven`). It enables nothing else.
- `PI_PROJECT_MEMORY_HOLD` is applied last and may only lower; an unrecognized value is M0.
- `PI_PROJECT_MEMORY=0` disables everything.

### Decision

```
candidate  = highest stage whose predicates, and every lower stage's, pass
retainable = highest stage whose predicates, and every lower stage's, pass or are accruing

if candidate > previous:      decided = candidate; failures = 0        # promote immediately
elif retainable < previous:   failures += 1                           # a fail or invalid evidence
                              if failures >= 2: decided = retainable; failures = 0
else:                         failures = 0                            # pass or accruing: hold
effective = min(decided, HOLD)
```

- The previous decided stage and failure streak are read back from the newest `rollout.evaluated`
  row in the gate log, so the runtime keeps no second state file. The decided stage is stored
  before HOLD, so a hold caps a session without erasing earned evidence.
- An untested revision (`D` insufficient) is invalid evidence: it demotes after two evaluations
  and promotes again as soon as `npm run check` records a pass for that revision.
- A cached evaluation appends nothing. An append failure is reported (`emission.emitted=false`)
  and never changes the decision.

### The `rollout.evaluated` row

`stage` (effective), `candidateStage`, `retainableStage`, `previousStage`, `decidedStage`,
`promoted`, `demoted`, `consecutiveFailures`, `previousConsecutiveFailures`, `held`, `hold`,
`windowDays`, `insufficient`, per-predicate `{status, reasons}` and `implementationRevision`.
Replaying `decideStage` from the row's candidate, retainable, previous and hold fields reproduces
`stage`, so every transition is explainable from one row.

## 9. Status

```
node scripts/memory-evidence-status.js [project-dir] [--json] [--strict]
```

Read-only: it renders the runtime evaluator's own result for one project — each predicate's
verdict, reasons and sample progress, the decided stage and the ceiling — and writes nothing.
`--strict` exits 1 until the candidate reaches the ceiling. Each project is evaluated separately;
run it from or against the project in question.

## 10. What this removes

| Deleted | Replaced by |
|---|---|
| reviewed-gold, privacy-rollout-evidence and backup-provenance artifacts, signing keys and their CLIs | `R`, `B` |
| `exactVersionFieldQualified` cohort attestation | the content-addressed suite record |
| `.pi/test-runner/full-latest.json`, `scripts/record-full-suite.js`, its 7-day expiry | `check-all` writes the shared suite record |
| `scripts/write-privacy-baseline.js` as a required step | the automatic first-scan baseline |
| `recordWriteAudit()` and `kind:"write"` diagnostics | the in-process write audit |
| trace replay of gate payloads and `GATE_PAYLOAD_CATEGORIES` trace retention | the gate log |
| shadow proposals (`shadowCandidates`, `shadow.proposed`, `shadow.outcome`) | capture agreement `SD` |
| R's citation bar | entry-id staleness and the hits minimum |
| verification-label save precision | outcome-based precision from `contestedEntryIds` |
| `memory-evidence-window`, `memory-readiness`, `memory-diagnostics-summary`, `check-memory-evidence`, `soak-memory-telemetry`, `PI_MEMORY_EVIDENCE_STRICT` | `memory-evidence-status.js` |
| the M1 stage pin and the exact-M1 opt-in | the stage ceiling with consent |

The scorecard (`src/memory-effectiveness.js`) is reporting-only and cannot authorize a stage.

## 11. Acceptance

1. Ordinary sessions in a project with consent, plus `npm run check` whenever memory code changes,
   move it M1→M2→…→M5 with zero manual commands, signatures or attestations.
2. A project whose predicates only lack samples never loses its stage.
3. Every transition is explainable from one `rollout.evaluated` row.
4. No gate input carries content, quotes, credentials or private reasoning.
