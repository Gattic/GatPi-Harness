#!/usr/bin/env node
"use strict";
/**
 * Read-only memory rollout status for one project: each gate predicate's
 * verdict and sample progress, the decided stage and the declared ceiling. It
 * renders the runtime evaluator's own result, so it cannot disagree with what a
 * session would decide. It writes nothing. `--json` prints the same result;
 * `--strict` exits 1 until the promotion candidate reaches the ceiling.
 *
 *   node scripts/memory-evidence-status.js [project-dir] [--json] [--strict]
 */
const fs = require("node:fs");
const path = require("node:path");
const { STAGE_PREDICATES, evaluateProjectMemoryRollout } = require("../src/memory-rollout-telemetry");
const { applyProjectMemoryPosture } = require("../src/project-memory-posture");
const { resolveProjectMemoryRollout, stageIndex } = require("../src/project-memory-rollout");

function buildStatus({ cwd = process.cwd(), env = process.env, now = Date.now() } = {}) {
  const root = path.resolve(cwd);
  if (!fs.existsSync(path.join(root, ".pi"))) throw new Error(`No .pi state under ${root}; run this from a project Pi has worked in.`);
  const postureEnv = applyProjectMemoryPosture(env).env;
  const evaluation = evaluateProjectMemoryRollout({ cwd: root, env: postureEnv, now, refresh: true, cacheMs: 0, emit: false });
  const rollout = resolveProjectMemoryRollout(postureEnv, evaluation);
  const complete = stageIndex(evaluation.candidateStage) >= stageIndex(rollout.requestedStage);
  return { cwd: root, evaluation, rollout, complete };
}

function describeProgress(progress = {}) {
  return Object.entries(progress).map(([key, row]) => `${key} ${row.observed}/${row.need}`).join(" · ");
}
function describeMetrics(metrics = {}) {
  const shown = ["precision", "contested", "agreement", "latencyP95", "staleRate", "accounting", "successRate", "timeoutRate", "invalid", "newRecordHighs", "bypassedRecords", "nonPrivateFiles", "failed"];
  return shown.filter((key) => metrics[key] !== undefined && metrics[key] !== null && !(key === "invalid" && metrics[key] === 0)).map((key) => `${key} ${typeof metrics[key] === "number" && !Number.isInteger(metrics[key]) ? metrics[key].toFixed(3) : metrics[key]}`).join(" · ");
}

function renderStatus(status) {
  const { evaluation, rollout } = status;
  const lines = [
    `Memory rollout status (read-only) · ${path.basename(status.cwd)}`,
    `evaluated ${evaluation.evaluatedAt} · window ${evaluation.windowDays}d · revision ${String(evaluation.implementationRevision).slice(0, 20)}`,
    `stage: effective ${rollout.effectiveStage} · candidate ${evaluation.candidateStage} · ceiling ${rollout.requestedStage} · authority ${rollout.stageAuthority}`,
    "",
  ];
  for (const [stage, names] of Object.entries(STAGE_PREDICATES)) {
    names.forEach((name, index) => {
      const predicate = evaluation.predicates[name];
      const detail = [predicate.reasons.join(", "), describeProgress(predicate.metrics.progress), describeMetrics(predicate.metrics)].filter(Boolean).join(" · ");
      lines.push(`${index === 0 ? stage.padEnd(3) : "   "} ${name.padEnd(3)} ${predicate.status.padEnd(12)} ${detail}`);
    });
  }
  lines.push("", status.complete ? `complete: the candidate has reached the ${rollout.requestedStage} ceiling` : `accruing: candidate ${evaluation.candidateStage} of ceiling ${rollout.requestedStage}`);
  return lines.join("\n");
}

function main(argv) {
  const json = argv.includes("--json");
  const strict = argv.includes("--strict");
  const cwd = path.resolve(argv.find((arg) => !arg.startsWith("--")) || process.cwd());
  let status;
  try { status = buildStatus({ cwd }); }
  catch (error) { console.error(error.message); return 1; }
  if (json) console.log(JSON.stringify({ evaluation: status.evaluation, rollout: status.rollout, complete: status.complete }, null, 2));
  else console.log(renderStatus(status));
  if (strict && !status.complete) { console.error(`strict: candidate ${status.evaluation.candidateStage} is below the ${status.rollout.requestedStage} ceiling`); return 1; }
  return 0;
}

if (require.main === module) process.exitCode = main(process.argv.slice(2));
module.exports = { buildStatus, renderStatus };
