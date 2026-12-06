#!/usr/bin/env node
// ESLint over the files the harness owns, with the same file list `npm run lint` had inline.
import { existsSync } from "node:fs";
import { spawnSync } from "node:child_process";
import { join } from "node:path";
import { fail, repoRoot, which } from "./lib/harness.mjs";

const FILES = [
	".pi/extensions",
	"extensions",
	"src/file-integration-storage.js",
	"src/state-retention.js",
	"src/shell-policy.js",
	"src/test-selection.js",
	"src/extension-import-policy.js",
	"src/extension-settings.js",
	"src/extension-args.js",
	"src/extension-opportunity-reviews-store.js",
	"src/experiment-ledger.js",
	"src/debug-ledger.js",
	"src/provider-result-rendering.js",
	"src/tool-output-bounds.js",
	"src/project-scope.js",
	"src/policy-mode.js",
	"src/policy-approval.js",
	"src/person-question.js",
	"src/acp-permission-policy.js",
	"src/acp-permission-gate.js",
	"src/acp-client-tools.js",
	"src/acp-harness-tools.js",
	"src/acp-harness-tools-stdio.js",
	"src/registered-tools.js",
];

const local = join(repoRoot, "node_modules", "eslint", "bin", "eslint.js");
const eslint = existsSync(local) ? local : which("eslint");
if (!eslint) fail("ESLint is not installed. Run: npm install --offline");

const result = spawnSync(process.execPath, [eslint, ...FILES, "--max-warnings", "0"], { stdio: "inherit", cwd: repoRoot });
process.exit(result.status ?? 1);
