#!/usr/bin/env node
// Per-extension coverage is model-free and deterministic: each explicitly loaded
// extension must survive a real Pi RPC session lifecycle and answer get_state and
// get_commands without emitting extension_error. One bounded full-fleet model turn
// in the runner covers provider streaming, print-mode settlement and cross-extension
// agent lifecycle interactions. The runner bounds every probe with a deadline and
// stops a detached process tree on timeout, so a probe cannot become an orphan.
import { spawnSync } from "node:child_process";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { fail, repoRoot } from "./lib/harness.mjs";

console.log("== node scripts/extension-smoke-runner.js all");
const result = spawnSync(process.execPath, [join(repoRoot, "scripts", "extension-smoke-runner.js"), "all"], { stdio: "inherit", cwd: repoRoot });
if (result.status !== 0) fail(`extension smoke runner failed (exit ${result.status})`, result.status ?? 1);

const goal = readFileSync(join(repoRoot, ".pi", "extensions", "goal", "index.ts"), "utf8");
for (const command of ["goal", "goal-status", "goal-stop", "goal-resume", "goal-log", "goal-doctor", "goal-clear", "goal-archive", "goal-plan", "goal-export", "goal-prune", "goal-trace", "goal-metrics"]) {
	if (!goal.includes(`pi.registerCommand("${command}"`)) fail(`goal extension does not register /${command}`);
}
console.log("extension smoke checks passed");
