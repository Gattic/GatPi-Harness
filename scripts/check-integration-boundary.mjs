#!/usr/bin/env node
// The storage, import and adapter boundaries, one test file at a time.
import { spawnSync } from "node:child_process";
import { join } from "node:path";
import { fail, repoRoot } from "./lib/harness.mjs";

const TESTS = [
	"tests/integration-boundary.test.js",
	"tests/integration-config-storage.test.js",
	"tests/storage-sink-conformance.test.js",
	"tests/extension-import-boundary.test.js",
	"tests/disabled-side-effects.test.js",
	"tests/adapter-lifecycle.test.js",
	"tests/cognitive-extension-persistence.test.js",
	"tests/cognitive-orchestration-config.test.js",
];

for (const test of TESTS) {
	const result = spawnSync(process.execPath, [join(repoRoot, test)], { stdio: "inherit", cwd: repoRoot });
	if (result.status !== 0) fail(`${test} failed`, result.status ?? 1);
}
console.log("integration boundary checks passed");
