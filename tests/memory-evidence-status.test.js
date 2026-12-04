"use strict";
const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const { execFileSync } = require("node:child_process");
const { buildStatus, renderStatus } = require("../scripts/memory-evidence-status");
const { tmpFixture } = require("./helpers/tmp-fixture");

const root = tmpFixture("memory-evidence-status-");
const cwd = path.join(root, "repo");
const agentDir = path.join(root, "agent");
fs.mkdirSync(path.join(cwd, ".pi", "project-memory"), { recursive: true });
fs.mkdirSync(agentDir);
const env = { PATH: process.env.PATH, HOME: root, PI_CODING_AGENT_DIR: agentDir, PI_PROJECT_MEMORY_POSTURE: "env", PI_PROJECT_MEMORY_STAGE: "M5", PI_PROJECT_MEMORY_WRITES: "1" };

const status = buildStatus({ cwd, env });
assert.equal(status.rollout.requestedStage, "M5");
assert.equal(status.rollout.effectiveStage, "M1", "consent under the ceiling");
assert.equal(status.complete, false);
assert.equal(status.evaluation.predicates.D.reasons[0], "full-suite-record-missing");
assert.equal(status.evaluation.predicates.S1.status, "accruing");
const text = renderStatus(status);
assert.match(text, /ceiling M5/);
assert.match(text, /S1 +accruing +saves-below-minimum · count 0\/20 · days 0\/7/);

// The report is read-only: no gate row and no baseline appear.
assert.deepEqual(fs.readdirSync(path.join(cwd, ".pi", "project-memory")), []);
assert.equal(fs.existsSync(path.join(cwd, ".pi", "privacy-guard")), false);

// --strict fails until the candidate reaches the ceiling; --json stays parseable.
const script = path.join(__dirname, "..", "scripts", "memory-evidence-status.js");
let strictStatus = 0;
try { execFileSync(process.execPath, [script, cwd, "--strict"], { env, stdio: "pipe" }); } catch (error) { strictStatus = error.status; }
assert.equal(strictStatus, 1);
const json = JSON.parse(execFileSync(process.execPath, [script, cwd, "--json"], { env, encoding: "utf8" }));
assert.equal(json.rollout.effectiveStage, "M1");
assert.equal(json.complete, false);
assert.throws(() => buildStatus({ cwd: root, env }), /No \.pi state/);

fs.rmSync(root, { recursive: true, force: true });
console.log("memory evidence status tests passed");
