#!/usr/bin/env node
// Deterministic verification only: no provider, network, TUI or extension-load probes. Live checks
// live in check-live.sh so a provider quota or rate limit cannot be reported as a code regression,
// and a code regression cannot hide behind provider unavailability.
import { spawnSync } from "node:child_process";
import { readdirSync } from "node:fs";
import { join } from "node:path";
import { fail, repoRoot } from "./lib/harness.mjs";

const TIMEOUT_MS = Number(process.env.PI_TEST_FILE_TIMEOUT ?? 600) * 1000;

// A test that lacks a capability or dependency prints "skipped (…)". The count is
// reported per environment so a platform cannot quietly lose coverage.
const SKIP_PATTERN = /\bskipped \(/;

/** One test file, bounded: a file that hangs fails the run instead of stopping it. */
function runTest(file) {
	const result = spawnSync(process.execPath, [file], { cwd: repoRoot, stdio: ["ignore", "pipe", "pipe"], encoding: "utf8", timeout: TIMEOUT_MS, killSignal: "SIGTERM", maxBuffer: 64 * 1024 * 1024 });
	if (result.stdout) process.stdout.write(result.stdout);
	if (result.stderr) process.stderr.write(result.stderr);
	if (result.error?.code === "ETIMEDOUT") {
		console.error(`TIMEOUT ${file} after ${TIMEOUT_MS / 1000} s`);
		return false;
	}
	for (const line of `${result.stdout || ""}${result.stderr || ""}`.split(/\r?\n/)) {
		if (SKIP_PATTERN.test(line)) skips.push(`${file}: ${line.trim()}`);
	}
	return result.status === 0;
}

const tests = readdirSync(join(repoRoot, "tests")).filter((name) => name.endsWith(".test.js")).sort();
let failures = 0;
const skips = [];
for (const name of tests) {
	const file = join("tests", name);
	console.log(`== ${file}`);
	if (!runTest(join(repoRoot, file))) {
		console.log(`FAIL ${file}`);
		failures++;
	}
}

if (skips.length) {
	console.log(`== skipped: ${skips.length} (${process.platform})`);
	for (const entry of skips) console.log(`  ${entry}`);
}

console.log("== scripts/check-hermes-static.mjs");
if (spawnSync(process.execPath, [join(repoRoot, "scripts", "check-hermes-static.mjs")], { cwd: repoRoot, stdio: "inherit" }).status !== 0) failures++;

if (process.env.PI_CHECK_QUEUE === "1") {
	console.log("== scripts/check-pi-queue.mjs");
	if (spawnSync(process.execPath, [join(repoRoot, "scripts", "check-pi-queue.mjs")], { cwd: repoRoot, stdio: "inherit" }).status !== 0) failures++;
}

// Opt-in rollout-evidence gate: an incomplete S1/R/SD/C/A window fails the run. Off by default so
// the deterministic suite (and the D predicate that reads its record) stays green while the window accrues.
if (process.env.PI_MEMORY_EVIDENCE_STRICT === "1") {
	console.log("== scripts/check-memory-evidence.mjs");
	if (spawnSync(process.execPath, [join(repoRoot, "scripts", "check-memory-evidence.mjs")], { cwd: repoRoot, stdio: "inherit" }).status !== 0) failures++;
}

if (failures !== 0) fail(`deterministic checks failed (${failures} failure(s), ${tests.length} test file(s))`);
console.log(`all deterministic checks passed (${tests.length} test files)`);
