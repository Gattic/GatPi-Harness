import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import fs from "node:fs";
import { fileURLToPath } from "node:url";

const scriptUrl = new URL("../scripts/check-project-setup.mjs", import.meta.url);
const scriptPath = fileURLToPath(scriptUrl);
const script = fs.readFileSync(scriptUrl, "utf8");

const syntax = spawnSync(process.execPath, ["--check", scriptPath], { encoding: "utf8" });
assert.equal(syntax.status, 0, syntax.stderr || syntax.stdout);

assert(
  script.includes("canonicalRepoRoot()") &&
    script.includes('join(harnessRoot, ".pi", "extensions")') &&
    script.includes('join(harnessRoot, "extensions")'),
  "global settings checks should resolve the canonical harness root when run from a nested isolated Git worktree",
);
assert(
  script.includes("multi-login extension exists"),
  "setup checks should require the harness multi-login extension",
);
assert(
  script.includes("PI_CODING_AGENT_DIR: smokeAgentDir"),
  "setup smoke checks should run with an isolated Pi agent dir so missing user auth cannot affect command registration checks",
);
assert(
  script.includes('PI_OFFLINE: "1"'),
  "model-free setup smoke checks should disable Pi startup network activity",
);
assert(
  script.includes("timeout: smokeTimeoutSeconds * 1000") && script.includes('killSignal: "SIGTERM"'),
  "each setup smoke probe should have a configurable hard timeout",
);
assert(
  script.includes('"/cognitive-status"') &&
    script.includes('"/trace-status"') &&
    script.includes('"/goal-status"') &&
    script.includes('"/hermes-status"') &&
    script.includes('"/multi-login"'),
  "setup smoke checks should invoke extension and package commands that do not require a model/API key",
);
assert(
  !script.includes("say only ok") && !script.includes("grep -qx"),
  "setup smoke checks should not require a model response",
);
assert(
  (script.match(/--no-session/g) || []).length >= 5,
  "setup smoke probes must not create disposable Pi sessions",
);
assert(
  script.includes("PI_PROJECT_SETUP_SMOKE_TIMEOUT_SECONDS") && script.includes("timed out after"),
  "each setup smoke probe should have a configurable hard timeout",
);
assert(
  script.includes("output (last 40 lines)") && script.includes("slice(-40)"),
  "failed or timed-out setup probes should identify the step and retain bounded diagnostics",
);
assert(
  !script.includes('stdio: "inherit"'),
  "setup probes capture output rather than inheriting the verifier's terminal",
);
