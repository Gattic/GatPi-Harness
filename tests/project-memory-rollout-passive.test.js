"use strict";
const assert = require("node:assert/strict");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const { STAGES, decideStage, eligibleStage, emitRolloutEvaluation, resolveProjectMemoryRollout, rolloutEvent } = require("../src/project-memory-rollout");
const { readGateEvents } = require("../src/project-memory-gate-events");
const { previousFromGateEvents } = require("../src/memory-rollout-telemetry");

const evaluation = (stage, extra = {}) => ({ kind: "rollout.evaluated", effectiveStage: stage, insufficient: [], ...extra });

// Fail closed: only a well-formed passive evaluation can authorize a stage.
assert.equal(eligibleStage(), "M0");
assert.equal(eligibleStage(null), "M0");
assert.equal(eligibleStage({}), "M0");
assert.equal(eligibleStage({ kind: "scorecard", effectiveStage: "M5" }), "M0");
assert.equal(eligibleStage({ kind: "rollout.evaluated", effectiveStage: "bogus" }), "M0");
assert.equal(eligibleStage({ kind: "rollout.evaluated" }), "M0");
for (const stage of STAGES) assert.equal(eligibleStage(evaluation(stage)), stage);

// A missing evaluation keeps every requested stage at M0.
const bare = resolveProjectMemoryRollout({ PI_PROJECT_MEMORY_STAGE: "M5", PI_PROJECT_MEMORY_AUTO_SAVE: "1" });
assert.equal(bare.passiveEligibleStage, "M0");
assert.equal(bare.effectiveStage, "M0");
assert.equal(bare.stageAuthority, "fail-closed");
assert.equal(bare.promotionBlocked, true);
for (const control of ["explicitWrites", "taskRecall", "candidateCapture", "reviewQueueWrites", "hermesCuration", "automaticVerifiedUpserts"]) {
  assert.equal(bare.controls[control], false, `no telemetry cannot grant ${control}`);
}

// A passing passive evaluation authorizes exactly the stage it measured.
const m3 = resolveProjectMemoryRollout({ PI_PROJECT_MEMORY_STAGE: "M3" }, evaluation("M3", { insufficient: ["A"] }));
assert.equal(m3.effectiveStage, "M3");
assert.equal(m3.stageAuthority, "passive-telemetry");
assert.equal(m3.promotionBlocked, false);
assert.equal(m3.controls.candidateCapture, true);
assert.equal(m3.controls.reviewQueueWrites, false, "M3 does not grant M4 controls");
assert.deepEqual(m3.insufficient, ["A"], "insufficient predicates are reported with the rollout");

// Requested above measured: clamped, blocked, and reported.
const clamped = resolveProjectMemoryRollout({ PI_PROJECT_MEMORY_STAGE: "M5" }, evaluation("M2"));
assert.equal(clamped.effectiveStage, "M2");
assert.equal(clamped.promotionBlocked, true);
assert.equal(clamped.controls.automaticVerifiedUpserts, false);
assert.equal(clamped.decision, "no-go-deferred");

// M1 is operator-consented, never telemetry-earned.
const m1Measured = resolveProjectMemoryRollout({ PI_PROJECT_MEMORY_STAGE: "M1" }, evaluation("M1"));
assert.equal(m1Measured.passiveEligibleStage, "M1");
assert.equal(m1Measured.effectiveStage, "M0", "a passive M1 alone does not enable writes");
assert.equal(m1Measured.controls.explicitWrites, false);
const m1OptIn = resolveProjectMemoryRollout({ PI_PROJECT_MEMORY_STAGE: "M1", PI_PROJECT_MEMORY_WRITES: "1" }, evaluation("M1"));
assert.equal(m1OptIn.effectiveStage, "M1");
assert.equal(m1OptIn.stageAuthority, "explicit-m1-opt-in");
assert.equal(m1OptIn.controls.explicitWrites, true);
assert.equal(m1OptIn.controls.taskRecall, false, "the opt-in cannot authorize recall");
// The requested stage is a ceiling: consent under a higher ceiling still
// grants exactly M1, and the rest must be measured.
const m5Ceiling = resolveProjectMemoryRollout({ PI_PROJECT_MEMORY_STAGE: "M5", PI_PROJECT_MEMORY_WRITES: "1" }, evaluation("M0"));
assert.equal(m5Ceiling.effectiveStage, "M1", "consent grants M1 under any ceiling at or above it");
assert.equal(m5Ceiling.stageAuthority, "explicit-m1-opt-in");
assert.equal(m5Ceiling.controls.explicitWrites, true);
assert.equal(m5Ceiling.controls.taskRecall, false, "consent cannot authorize M2");
assert.equal(m5Ceiling.promotionBlocked, true);
const m5Climbed = resolveProjectMemoryRollout({ PI_PROJECT_MEMORY_STAGE: "M5", PI_PROJECT_MEMORY_WRITES: "1" }, evaluation("M3"));
assert.equal(m5Climbed.effectiveStage, "M3", "measured evidence climbs toward the ceiling");
assert.equal(m5Climbed.stageAuthority, "passive-telemetry");
assert.equal(m5Climbed.controls.candidateCapture, true);
const m2Ceiling = resolveProjectMemoryRollout({ PI_PROJECT_MEMORY_STAGE: "M2", PI_PROJECT_MEMORY_WRITES: "1" }, evaluation("M4"));
assert.equal(m2Ceiling.effectiveStage, "M2", "evidence never exceeds the ceiling");

// A measured M2+ is not capped by the absent M1 opt-in: reaching it required
// real explicit saves, so writes are already authorized by the telemetry.
const measuredM2 = resolveProjectMemoryRollout({ PI_PROJECT_MEMORY_STAGE: "M2" }, evaluation("M2"));
assert.equal(measuredM2.effectiveStage, "M2");
assert.equal(measuredM2.controls.explicitWrites, true);
assert.equal(measuredM2.controls.taskRecall, true);

// HOLD reaches the rollout through the evaluation; the environment cannot raise it.
const held = resolveProjectMemoryRollout({ PI_PROJECT_MEMORY_STAGE: "M4", PI_PROJECT_MEMORY_HOLD: "M5" }, evaluation("M2", { held: true, hold: "M2" }));
assert.equal(held.effectiveStage, "M2", "a hold inside the evaluation caps eligibility");
assert.equal(held.controls.reviewQueueWrites, false);

// Operator automatic authority is unchanged and still limited to M1 controls.
const automatic = resolveProjectMemoryRollout({ PI_PROJECT_MEMORY_STAGE: "M1", PI_PROJECT_MEMORY_WRITES: "1", PI_PROJECT_MEMORY_AUTOMATIC: "1", PI_PROJECT_MEMORY_AUTO_SAVE: "1" });
assert.equal(automatic.effectiveStage, "M1");
assert.equal(automatic.stageAuthority, "operator-opt-in");
assert.equal(automatic.controls.automaticCapture, true);
assert.equal(automatic.controls.taskRecall, true);
assert.equal(automatic.controls.candidateCapture, false);
assert.equal(resolveProjectMemoryRollout({ PI_PROJECT_MEMORY_STAGE: "M1", PI_PROJECT_MEMORY_WRITES: "1", PI_PROJECT_MEMORY_AUTOMATIC: "1", PI_PROJECT_MEMORY: "0" }).effectiveStage, "M0", "the kill switch still wins");

// HOLD may only lower, and an unrecognized HOLD is fail-closed to M0.
const holdM0 = resolveProjectMemoryRollout({ PI_PROJECT_MEMORY_STAGE: "M4", PI_PROJECT_MEMORY_HOLD: "M0" }, evaluation("M4"));
assert.equal(holdM0.effectiveStage, "M0");
assert.equal(holdM0.held, true);
assert.equal(holdM0.hold, "M0");
assert.equal(holdM0.controls.candidateCapture, false);
assert.equal(holdM0.passiveEligibleStage, "M4", "the hold does not hide the measured stage");
const holdM2 = resolveProjectMemoryRollout({ PI_PROJECT_MEMORY_STAGE: "M4", PI_PROJECT_MEMORY_HOLD: "M2" }, evaluation("M4"));
assert.equal(holdM2.effectiveStage, "M2");
assert.equal(holdM2.held, true);
assert.equal(holdM2.controls.candidateCapture, false);
const holdCannotRaise = resolveProjectMemoryRollout({ PI_PROJECT_MEMORY_STAGE: "M5", PI_PROJECT_MEMORY_HOLD: "M5" }, evaluation("M2"));
assert.equal(holdCannotRaise.effectiveStage, "M2", "HOLD never raises eligibility");
assert.equal(holdCannotRaise.held, false);
const holdBogus = resolveProjectMemoryRollout({ PI_PROJECT_MEMORY_STAGE: "M4", PI_PROJECT_MEMORY_HOLD: "bogus" }, evaluation("M4"));
assert.equal(holdBogus.effectiveStage, "M0");
assert.equal(holdBogus.held, true);
assert.equal(holdBogus.hold, "M0");
const holdCapsOptIn = resolveProjectMemoryRollout({ PI_PROJECT_MEMORY_STAGE: "M1", PI_PROJECT_MEMORY_WRITES: "1", PI_PROJECT_MEMORY_HOLD: "M0" }, evaluation("M1"));
assert.equal(holdCapsOptIn.effectiveStage, "M0", "HOLD also caps an operator opt-in");
assert.equal(holdCapsOptIn.controls.explicitWrites, false);

// Shadow recall: M1 computes and logs recall without injecting it, so M2's
// recall bar is measurable while injection is still inactive.
const m1Shadow = resolveProjectMemoryRollout({ PI_PROJECT_MEMORY_STAGE: "M1", PI_PROJECT_MEMORY_WRITES: "1" }, evaluation("M1"));
assert.equal(m1Shadow.effectiveStage, "M1");
assert.equal(m1Shadow.controls.shadowRecall, true);
assert.equal(m1Shadow.controls.taskRecall, false, "shadow recall never injects");
const m0NoShadow = resolveProjectMemoryRollout({ PI_PROJECT_MEMORY_STAGE: "M1" }, evaluation("M0"));
assert.equal(m0NoShadow.effectiveStage, "M0", "M1 without the operator opt-in stays M0");
assert.equal(m0NoShadow.controls.shadowRecall, false, "shadow recall starts at M1");
const m2Injects = resolveProjectMemoryRollout({ PI_PROJECT_MEMORY_STAGE: "M2" }, evaluation("M2"));
assert.equal(m2Injects.controls.taskRecall, true);
assert.equal(m2Injects.controls.shadowRecall, false, "an injected stage needs no shadow run");
assert.equal(resolveProjectMemoryRollout({ PI_PROJECT_MEMORY_STAGE: "M1", PI_PROJECT_MEMORY_WRITES: "1", PI_PROJECT_MEMORY_RECALL: "0" }, evaluation("M1")).controls.shadowRecall, false, "PI_PROJECT_MEMORY_RECALL=0 disables shadow recall");
assert.equal(resolveProjectMemoryRollout({ PI_PROJECT_MEMORY_STAGE: "M1", PI_PROJECT_MEMORY_WRITES: "1", PI_PROJECT_MEMORY: "0" }, evaluation("M1")).controls.shadowRecall, false, "the kill switch disables shadow recall");

// Hysteresis: promote immediately, demote only after two consecutive failures.
const promote = decideStage(evaluation("M3"), { previous: null });
assert.equal(promote.decidedStage, "M3");
assert.equal(promote.promoted, true);
assert.equal(promote.consecutiveFailures, 0);
const firstFailure = decideStage(evaluation("M1"), { previous: { effectiveStage: "M3", consecutiveFailures: 0 } });
assert.equal(firstFailure.decidedStage, "M3", "one failure does not demote");
assert.equal(firstFailure.demoted, false);
assert.equal(firstFailure.consecutiveFailures, 1);
const secondFailure = decideStage(evaluation("M1"), { previous: { effectiveStage: "M3", consecutiveFailures: 1 } });
assert.equal(secondFailure.decidedStage, "M1");
assert.equal(secondFailure.demoted, true);
assert.equal(secondFailure.consecutiveFailures, 0, "the streak resets after demotion");
const streakReset = decideStage(evaluation("M3"), { previous: { effectiveStage: "M3", consecutiveFailures: 1 } });
assert.equal(streakReset.consecutiveFailures, 0, "a matching evaluation clears the streak");
// A stage whose predicates only lack samples is retained indefinitely: a quiet
// project is not evidence of harm. Only a fail or invalid data demotes.
const accruing = decideStage(evaluation("M1", { candidateStage: "M1", retainableStage: "M3" }), { previous: { effectiveStage: "M3", consecutiveFailures: 0 } });
assert.equal(accruing.decidedStage, "M3");
assert.equal(accruing.consecutiveFailures, 0, "accruing samples never start a failure streak");
const failing = decideStage(evaluation("M1", { candidateStage: "M1", retainableStage: "M1" }), { previous: { effectiveStage: "M3", consecutiveFailures: 1 } });
assert.equal(failing.decidedStage, "M1", "a second failing evaluation demotes to the retainable stage");
assert.equal(failing.demoted, true);
const malformed = decideStage({ kind: "scorecard", effectiveStage: "M5" }, { previous: { effectiveStage: "M3", consecutiveFailures: 0 } });
assert.equal(malformed.candidateStage, "M0", "only an evaluation record yields a candidate");
assert.equal(malformed.consecutiveFailures, 1);
assert.equal(malformed.effectiveStage, "M3");

// Emission appends one sanitized row to the project's gate log, which is
// where the next evaluation reads its hysteresis state back from.
const emitCwd = fs.mkdtempSync(path.join(os.tmpdir(), "rollout-sink-"));
const event = rolloutEvent({ evaluation: evaluation("M2"), decision: decideStage(evaluation("M2")) });
assert.deepEqual(event.predicates, {}, "a bare evaluation reports no predicate detail");
assert.equal(emitRolloutEvaluation({ cwd: emitCwd, event, emit: false }).reason, "disabled");
const written = emitRolloutEvaluation({ cwd: emitCwd, event, now: Date.parse("2026-12-01T00:00:00Z") });
assert.deepEqual(written, { emitted: true, sink: "gate-log" });
const writtenEvents = readGateEvents(path.join(emitCwd, ".pi", "project-memory"));
assert.equal(writtenEvents.length, 1, "the read-only evaluation wrote nothing");
assert.equal(writtenEvents[0].name, "rollout.evaluated");
assert.equal(writtenEvents[0].stage, "M2");
assert.equal(writtenEvents[0].at, "2026-12-01T00:00:00.000Z");
assert(!JSON.stringify(writtenEvents[0]).includes(emitCwd), "the event carries no absolute path");
assert.deepEqual(previousFromGateEvents(writtenEvents), { effectiveStage: "M2", consecutiveFailures: 0 });
// A gate log that cannot be written is reported, never thrown.
const blockedCwd = fs.mkdtempSync(path.join(os.tmpdir(), "rollout-sink-blocked-"));
fs.mkdirSync(path.join(blockedCwd, ".pi"));
fs.writeFileSync(path.join(blockedCwd, ".pi", "project-memory"), "not a directory");
assert.deepEqual(emitRolloutEvaluation({ cwd: blockedCwd, event }), { emitted: false, reason: "emit-failed" });
for (const dir of [emitCwd, blockedCwd]) fs.rmSync(dir, { recursive: true, force: true });

console.log("passive rollout stage tests passed");
