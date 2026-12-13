#!/usr/bin/env node
// Deterministic verification only: no provider, network, TUI or extension-load probes. Live checks
// live in check-live.sh so a provider quota or rate limit cannot be reported as a code regression,
// and a code regression cannot hide behind provider unavailability.
import { spawnSync } from "node:child_process";
import { readdirSync } from "node:fs";
import { createRequire } from "node:module";
import { join, resolve } from "node:path";
import { fail, repoRoot } from "./lib/harness.mjs";
import { verifyModuleExport } from "./lib/module-export-preflight.mjs";

const require = createRequire(import.meta.url);
const { currentMemorySourceEvidence } = require("../src/memory-effectiveness-source.js");
const { writeSuiteRecord } = require("../src/full-suite-record.js");
// The revision of the code under test, taken before any test runs.
const revision = currentMemorySourceEvidence({ implementationRoot: repoRoot }).revision;

const TIMEOUT_MS = Number(process.env.PI_TEST_FILE_TIMEOUT ?? 600) * 1000;

// The suite imports the linked runtime's dist rather than its sources, so a dist
// built before the source it is imported from fails those imports inside
// unrelated test files. Stop before any test runs, naming the stale artifact.
// The runtime is located the way the tests locate it, so a machine whose npm
// does not resolve the link reports why instead of failing on a raw path error.
const { ALLOW_MISSING_PI, locatePi } = require("../tests/helpers/pi-install.js");
const preflightOnly = process.argv.includes("--preflight-only");
const located = locatePi();
if (!located.root) {
	if (process.env[ALLOW_MISSING_PI] === "1") console.log(`== preflight skipped (${located.missing})`);
	else fail(`preflight failed: the linked runtime cannot be found — ${located.missing}\nLink @earendil-works/pi-coding-agent into the global npm root, or set ${ALLOW_MISSING_PI}=1 on a machine without Pi.`);
} else {
	console.log("== preflight @earendil-works/pi-mcp exports isMcpInputSchemaDeclarable");
	const preflight = verifyModuleExport({ specifier: "@earendil-works/pi-mcp", exportName: "isMcpInputSchemaDeclarable", fromDir: located.root });
	if (!preflight.ok) fail(`preflight failed: ${preflight.detail}\nRebuild the linked runtime with \`npm run build\` in ${resolve(located.root, "..", "..")} and re-run.`);
}
if (preflightOnly) {
	console.log("== preflight only");
	process.exit(0);
}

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

// The memory rollout gate D reads this record: the deterministic suite result for
// this implementation revision, passing or not.
const record = writeSuiteRecord({ revision, failed: failures, testFiles: tests.length });
console.log(`== suite record ${record.ok ? "passed" : "failed"} for ${revision}`);

if (process.env.PI_CHECK_QUEUE === "1") {
	console.log("== scripts/check-pi-queue.mjs");
	if (spawnSync(process.execPath, [join(repoRoot, "scripts", "check-pi-queue.mjs")], { cwd: repoRoot, stdio: "inherit" }).status !== 0) failures++;
}

if (failures !== 0) fail(`deterministic checks failed (${failures} failure(s), ${tests.length} test file(s))`);
console.log(`all deterministic checks passed (${tests.length} test files)`);
