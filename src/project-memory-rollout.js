"use strict";

const path = require("node:path");
const { appendGateEvent } = require("./project-memory-gate-events");

const STAGES = Object.freeze(["M0", "M1", "M2", "M3", "M4", "M5"]);
const DEMOTION_THRESHOLD = 2;
function stageIndex(stage) { const index = STAGES.indexOf(stage); return index < 0 ? 0 : index; }
/**
 * The eligible stage comes only from a passive-telemetry evaluation. A missing
 * or malformed evaluation stays at M0: no claimed stage, artifact or metric
 * object can authorize a higher one.
 */
function acceptedEvaluation(evaluation) {
  return Boolean(evaluation && evaluation.kind === "rollout.evaluated" && STAGES.includes(evaluation.effectiveStage));
}
/** A predicate record or a decided record both carry a measured candidate. */
function candidateOf(evaluation) {
  if (!evaluation || (evaluation.kind !== "rollout.evaluated" && evaluation.kind !== "rollout.predicates")) return "M0";
  if (STAGES.includes(evaluation.candidateStage)) return evaluation.candidateStage;
  return STAGES.includes(evaluation.effectiveStage) ? evaluation.effectiveStage : "M0";
}
/** The highest stage nothing argues against: predicates still accruing samples do not demote. */
function retainableOf(evaluation, candidateStage) {
  const retainable = evaluation?.retainableStage;
  return STAGES.includes(retainable) && stageIndex(retainable) >= stageIndex(candidateStage) ? retainable : candidateStage;
}
function eligibleStage(evaluation = null) {
  if (!acceptedEvaluation(evaluation)) return "M0";
  return STAGES.includes(evaluation.effectiveStage) ? evaluation.effectiveStage : "M0";
}
/** HOLD may only lower. An unset value is no cap; an unknown value is M0. */
function holdIndex(hold) {
  if (hold == null || hold === "") return STAGES.length - 1;
  const index = STAGES.indexOf(String(hold).trim());
  return index < 0 ? 0 : index;
}
/**
 * Promote immediately to the candidate. Keep a stage while its predicates only
 * lack samples (a quiet project is not evidence of harm); demote to the
 * retainable stage only after two consecutive evaluations in which a
 * predicate failed or its data was invalid. HOLD caps the result last.
 * Hysteresis state is the previous accepted stage and its failure streak, both
 * read back from the last emitted evaluation.
 */
function decideStage(evaluation, { previous = null, hold = null } = {}) {
  const candidateStage = candidateOf(evaluation);
  const candidateIndex = stageIndex(candidateStage);
  const retainableStage = retainableOf(evaluation, candidateStage);
  const retainableIndex = stageIndex(retainableStage);
  const previousStage = STAGES.includes(previous?.effectiveStage) ? previous.effectiveStage : "M0";
  let decidedIndex = stageIndex(previousStage);
  const previousConsecutiveFailures = Math.max(0, Number(previous?.consecutiveFailures) || 0);
  let consecutiveFailures = previousConsecutiveFailures;
  let promoted = false; let demoted = false;
  if (candidateIndex > decidedIndex) { decidedIndex = candidateIndex; consecutiveFailures = 0; promoted = true; }
  else if (retainableIndex < decidedIndex) {
    consecutiveFailures += 1;
    if (consecutiveFailures >= DEMOTION_THRESHOLD) { decidedIndex = retainableIndex; consecutiveFailures = 0; demoted = true; }
  } else { consecutiveFailures = 0; }
  const capIndex = holdIndex(hold);
  const held = decidedIndex > capIndex;
  return {
    candidateStage,
    retainableStage,
    previousStage,
    decidedStage: STAGES[decidedIndex],
    effectiveStage: STAGES[Math.min(decidedIndex, capIndex)],
    promoted,
    demoted,
    consecutiveFailures,
    previousConsecutiveFailures,
    held,
    hold: hold == null || hold === "" ? null : STAGES[capIndex],
  };
}

/**
 * The gate-log row for one evaluation. Replaying `decideStage` from its
 * candidate, retainable, previous and hold fields reproduces `stage`, so a
 * transition is explainable from this row alone.
 */
function rolloutEvent({ evaluation, decision }) {
  return {
    name: "rollout.evaluated",
    implementationRevision: evaluation?.implementationRevision || null,
    stage: decision.effectiveStage,
    candidateStage: decision.candidateStage,
    retainableStage: decision.retainableStage,
    previousStage: decision.previousStage,
    decidedStage: decision.decidedStage,
    promoted: decision.promoted,
    demoted: decision.demoted,
    consecutiveFailures: decision.consecutiveFailures,
    previousConsecutiveFailures: decision.previousConsecutiveFailures,
    held: decision.held,
    hold: decision.hold,
    windowDays: evaluation?.windowDays ?? null,
    insufficient: evaluation?.insufficient || [],
    predicates: Object.fromEntries(Object.entries(evaluation?.predicates || {}).map(([name, value]) => [name, { status: value.status, reasons: value.reasons }])),
  };
}

/**
 * Append one `rollout.evaluated` row to the project's gate log; `emit: false`
 * is a read-only evaluation. Emission failure never changes the stage
 * decision, so it is reported rather than thrown.
 */
function emitRolloutEvaluation({ cwd = process.cwd(), event, emit, now = Date.now() } = {}) {
  if (!event) return { emitted: false, reason: "no-event" };
  if (emit === false) return { emitted: false, reason: "disabled" };
  try {
    appendGateEvent(path.join(cwd, ".pi", "project-memory"), event, { now });
    return { emitted: true, sink: "gate-log" };
  } catch { return { emitted: false, reason: "emit-failed" }; }
}

function resolveProjectMemoryRollout(env = process.env, evaluation = null, options = {}) {
  const requested = STAGES.includes(env.PI_PROJECT_MEMORY_STAGE) ? env.PI_PROJECT_MEMORY_STAGE : "M0";
  const previous = options.previous !== undefined ? options.previous : evaluation?.previous ?? null;
  const decision = decideStage(evaluation, { previous, hold: env.PI_PROJECT_MEMORY_HOLD });
  const passiveEligibleStage = decision.decidedStage;
  // M1 is operator-consented, not telemetry-earned: a passive evaluation that
  // passes M0 authorizes M0, and only operator consent raises it to M1.
  const passiveIndex = stageIndex(passiveEligibleStage) === 1 ? 0 : stageIndex(passiveEligibleStage);
  const enabled = env.PI_PROJECT_MEMORY !== "0";
  // The requested stage is a ceiling. Consent to writes at or above M1 grants
  // M1 only; M2–M5 come from passive telemetry, so sessions climb to the
  // ceiling as evidence accrues and never fall below the consented M1.
  const operatorConsent = enabled && stageIndex(requested) >= 1 && env.PI_PROJECT_MEMORY_WRITES === "1";
  const eligible = STAGES[Math.max(passiveIndex, operatorConsent ? 1 : 0)];
  // HOLD is applied last so it can also cap operator consent.
  const effective = STAGES[Math.min(stageIndex(requested), stageIndex(eligible), holdIndex(env.PI_PROJECT_MEMORY_HOLD))];
  // The automatic override injects recall before M2 is earned. It enables no
  // evidence-based promotion, verified claims, Hermes curation, or maintenance.
  const operatorAutomatic = operatorConsent && env.PI_PROJECT_MEMORY_AUTOMATIC === "1";
  const stageAuthority = operatorAutomatic ? "operator-opt-in" : operatorConsent && passiveIndex === 0 ? "explicit-m1-opt-in" : acceptedEvaluation(evaluation) ? "passive-telemetry" : "fail-closed";
  const recallAuthorized = enabled && (stageIndex(effective) >= 2 || operatorAutomatic) && env.PI_PROJECT_MEMORY_READS !== "0" && env.PI_PROJECT_MEMORY_RECALL !== "0";
  // Shadow recall computes and logs candidates at M1 without injecting them, so
  // M2's recall bar is measurable before injection is enabled.
  const shadowRecallAuthorized = enabled && !recallAuthorized && stageIndex(effective) >= 1 && env.PI_PROJECT_MEMORY_READS !== "0" && env.PI_PROJECT_MEMORY_RECALL !== "0";
  const controls = {
    reads: enabled && stageIndex(effective) >= 0 && env.PI_PROJECT_MEMORY_READS !== "0",
    explicitWrites: enabled && stageIndex(effective) >= 1 && env.PI_PROJECT_MEMORY_WRITES !== "0",
    taskRecall: recallAuthorized,
    shadowRecall: shadowRecallAuthorized,
    // Capture saves model-selected, source-grounded facts under operator
    // consent. It is independent of recall injection, so saves accrue at M1.
    automaticCapture: operatorConsent && stageIndex(effective) >= 1 && env.PI_PROJECT_MEMORY_READS !== "0" && env.PI_PROJECT_MEMORY_AUTO_SAVE === "1",
    // Diagnostics do not grant M1 writes, M2 injection, or M3 candidate authority.
    diagnosticCapture: enabled && env.PI_PROJECT_MEMORY_DIAGNOSTICS === "1",
    candidateCapture: enabled && stageIndex(effective) >= 3 && env.PI_PROJECT_MEMORY_CANDIDATES !== "0",
    reviewQueueWrites: enabled && stageIndex(effective) >= 4 && env.PI_PROJECT_MEMORY_REVIEW_QUEUE !== "0",
    hermesCuration: enabled && stageIndex(effective) >= 4 && env.PI_PROJECT_MEMORY_HERMES !== "0",
    automaticVerifiedUpserts: enabled && stageIndex(effective) >= 5 && env.PI_PROJECT_MEMORY_AUTO_SAVE === "1",
    cognitiveConsolidation: enabled && env.PI_PROJECT_MEMORY_COGNITIVE_CONSOLIDATION === "1",
    retentionApply: enabled && env.PI_PROJECT_MEMORY_RETENTION_APPLY === "1",
  };
  return {
    schemaVersion: 1,
    requestedStage: requested,
    passiveEligibleStage,
    candidateStage: decision.candidateStage,
    previousStage: decision.previousStage,
    eligibleStage: eligible,
    effectiveStage: effective,
    promoted: decision.promoted,
    demoted: decision.demoted,
    consecutiveFailures: decision.consecutiveFailures,
    held: decision.held || stageIndex(eligible) > holdIndex(env.PI_PROJECT_MEMORY_HOLD),
    hold: decision.hold,
    stageAuthority,
    operatorAutomatic,
    fieldEffectiveness: operatorAutomatic ? "unproven" : "not-assessed",
    enabled,
    controls,
    promotionBlocked: stageIndex(requested) > stageIndex(eligible),
    insufficient: evaluation?.insufficient || [],
    decision: effective === "M5" ? "ship" : "no-go-deferred",
  };
}

module.exports = { STAGES, stageIndex, acceptedEvaluation, candidateOf, eligibleStage, holdIndex, decideStage, rolloutEvent, emitRolloutEvaluation, resolveProjectMemoryRollout };
