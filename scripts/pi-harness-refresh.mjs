#!/usr/bin/env node
// Unified, state-aware refresh entry point for the version-controlled Pi harness extensions,
// Agent Skills copies, and the linked Pi fork source runtime.
import { spawnSync } from "node:child_process";
import { existsSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { createRequire } from "node:module";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { canonicalRepoRoot, fail, gitOutput, home, isDirectory, isFile, piForkConfig, repoRoot, requireCommand, state, which } from "./lib/harness.mjs";

const SCRIPT = fileURLToPath(import.meta.url);
const ORIGINAL_ARGS = process.argv.slice(2);
const require = createRequire(import.meta.url);

const USAGE = `Usage: scripts/pi-harness-refresh.mjs [workflow flags] [options]

Refresh and verify this repository's Pi extensions, Agent Skills copies, and optionally the linked
Pi fork source runtime. With no workflow flags, the safe routine default is --extensions --skills
--check. Updating Pi is opt-in.

Workflow flags (may be combined):
  --extensions     Reconcile global Pi settings with harness extensions and packages.
  --skills         Refresh ~/.claude/skills and ~/.agents/skills from skills/skills/.
  --pi             Fast-forward, build, link, and verify the configured Pi fork.
  --all            Select --extensions, --skills, and --pi.
  --check-only     Run the full repository gate without refreshing resources.

Options:
  --check          Run scripts/check-all.mjs after refresh (default).
  --no-check       Skip scripts/check-all.mjs.
  --skip-pi-deps   Pass --skip-deps to setup-pi-fork.mjs; requires --pi.
  --dry-run        Validate current state and print mutating/full-check commands.
  -h, --help       Show this help.

Examples:
  npm run refresh
  npm run refresh -- --extensions
  npm run refresh -- --skills --no-check
  npm run refresh -- --pi
  npm run refresh -- --all --skip-pi-deps
  npm run refresh -- --check-only

The --pi workflow requires clean pi-harness and Pi-fork worktrees because the lower-level setup
script only performs safe fast-forward updates. After a successful refresh, restart Pi or run
/reload to activate resource changes.`;

let doExtensions = false;
let doSkills = false;
let doPi = false;
let doCheck = true;
let dryRun = false;
let skipPiDeps = false;
let selectionExplicit = false;
let checkOnly = false;
let noCheckRequested = false;

function usageError(message) {
	console.error(`ERROR: ${message}\n`);
	console.log(USAGE);
	process.exit(2);
}

for (const arg of ORIGINAL_ARGS) {
	if (arg === "--extensions") { doExtensions = true; selectionExplicit = true; }
	else if (arg === "--skills") { doSkills = true; selectionExplicit = true; }
	else if (arg === "--pi") { doPi = true; selectionExplicit = true; }
	else if (arg === "--all") { doExtensions = true; doSkills = true; doPi = true; selectionExplicit = true; }
	else if (arg === "--check") doCheck = true;
	else if (arg === "--no-check") { doCheck = false; noCheckRequested = true; }
	else if (arg === "--check-only") { checkOnly = true; selectionExplicit = true; doCheck = true; }
	else if (arg === "--skip-pi-deps") skipPiDeps = true;
	else if (arg === "--dry-run") dryRun = true;
	else if (arg === "-h" || arg === "--help") { console.log(USAGE); process.exit(0); }
	else usageError(`unknown option: ${arg}`);
}

if (!selectionExplicit) {
	doExtensions = true;
	doSkills = true;
}
if (checkOnly && (doExtensions || doSkills || doPi)) usageError("--check-only cannot be combined with refresh workflow flags");
if (checkOnly && noCheckRequested) usageError("--check-only cannot be combined with --no-check");
if (skipPiDeps && !doPi) usageError("--skip-pi-deps requires --pi or --all");
if (!doExtensions && !doSkills && !doPi && !doCheck) usageError("no refresh workflow or check was selected");

const helpers = {
	extensions: process.env.PI_HARNESS_REFRESH_EXTENSIONS_HELPER || join(repoRoot, "scripts", "install-project-extensions.mjs"),
	skills: process.env.PI_HARNESS_REFRESH_SKILLS_HELPER || join(repoRoot, "scripts", "install-agent-skills.mjs"),
	pi: process.env.PI_HARNESS_REFRESH_PI_HELPER || join(repoRoot, "scripts", "setup-pi-fork.mjs"),
	check: process.env.PI_HARNESS_REFRESH_CHECK_HELPER || join(repoRoot, "scripts", "check-all.mjs"),
	drift: process.env.PI_HARNESS_REFRESH_DRIFT_HELPER || join(repoRoot, "scripts", "check-pi-drift.mjs"),
};

function requireHelper(label, helper) {
	if (!isFile(helper)) fail(`${label} helper is missing: ${helper}`);
}

/** A helper is a Node script here, so it is run by this Node rather than by a shell. */
function runHelper(helper, args = [], options = {}) {
	return spawnSync(process.execPath, [helper, ...args], { cwd: repoRoot, stdio: "inherit", ...options });
}

function runStep(label, helper, args = []) {
	if (dryRun) {
		console.log(`dry-run - ${label}: ${[process.execPath, helper, ...args].map((word) => (/\s/.test(word) ? JSON.stringify(word) : word)).join(" ")}`);
		return 0;
	}
	console.log(`== ${label}`);
	const result = runHelper(helper, args);
	if (result.status !== 0) fail(`${label} failed (exit ${result.status})`, result.status ?? 1);
	return 0;
}

/**
 * The Pi runtime is the `node` on PATH, which is not necessarily this script's interpreter. It must
 * execute a .ts file directly and provide zstd.
 */
function requireNodePiSupport() {
	const nodeBin = which("node");
	const nodeVersion = (spawnSync(nodeBin, ["--version"], { encoding: "utf8" }).stdout ?? "").trim();
	const probeDir = mkdtempSync(join(tmpdir(), "pi-node-ts-probe-"));
	const probe = join(probeDir, "probe.ts");
	writeFileSync(probe, "const supported: boolean = true;\nif (!supported) process.exit(1);\n");
	const tsProbe = spawnSync(nodeBin, [probe], { stdio: "ignore" });
	rmSync(probeDir, { recursive: true, force: true });
	if (tsProbe.status !== 0) fail(`Node ${nodeVersion} cannot execute .ts scripts directly; switch to Node 22 LTS with 'nvm install 22.22.2 && nvm use 22.22.2', then rerun this refresh without --skip-pi-deps`);
	if (spawnSync(nodeBin, ["-e", "const zlib = require(\"node:zlib\"); process.exit(typeof zlib.createZstdDecompress === \"function\" ? 0 : 1)"], { stdio: "ignore" }).status !== 0) {
		fail(`Node ${nodeVersion} lacks zlib.createZstdDecompress required by Pi; switch to Node 22 LTS with 'nvm install 22.22.2 && nvm use 22.22.2', then rerun this refresh without --skip-pi-deps`);
	}
}

/** Skill directories holding a SKILL.md, at one level below `dir`. */
function skillsIn(dir) {
	if (!isDirectory(dir)) return 0;
	return readdirSync(dir, { withFileTypes: true }).filter((entry) => entry.isDirectory() && isFile(join(dir, entry.name, "SKILL.md"))).length;
}

console.log(`state - repository root: ${repoRoot}`);

const resumeHead = process.env.PI_HARNESS_REFRESH_RESUME_HEAD ?? "";
delete process.env.PI_HARNESS_REFRESH_RESUME_HEAD;
let resumedAfterPiUpdate = false;
if (resumeHead) {
	requireCommand("git");
	const current = gitOutput(["rev-parse", "HEAD"], repoRoot);
	if (!current || current !== resumeHead) fail(`invalid Pi-refresh resume state: expected harness HEAD ${resumeHead}, found ${current || "unknown"}`);
	resumedAfterPiUpdate = true;
	state(`resumed from updated harness HEAD ${current}`);
}

if (doExtensions) {
	requireHelper("extension refresh", helpers.extensions);
	requireCommand("node");
	if (!isDirectory(join(repoRoot, ".pi", "extensions"))) fail(`missing harness extension directory: ${join(repoRoot, ".pi", "extensions")}`);
	if (!isDirectory(join(repoRoot, "extensions"))) fail(`missing repository extension directory: ${join(repoRoot, "extensions")}`);
	if (!isFile(join(repoRoot, "extensions", "hermes-advisory", "index.ts"))) fail(`missing required Hermes advisory extension: ${join(repoRoot, "extensions", "hermes-advisory", "index.ts")}`);

	const agentDir = process.env.PI_CODING_AGENT_DIR || join(home(), ".pi", "agent");
	const settingsFile = join(agentDir, "settings.json");
	if (existsSync(settingsFile)) {
		if (!isFile(settingsFile)) fail(`Pi settings path is not a regular file: ${settingsFile}`);
		try {
			JSON.parse(readFileSync(settingsFile, "utf8"));
		} catch {
			fail(`Pi settings file is not valid JSON; refusing to let the installer replace it: ${settingsFile}`);
		}
	}
	const { extensionSettingsState } = require(join(repoRoot, "src", "extension-settings.js"));
	let settings = {};
	if (existsSync(settingsFile)) settings = JSON.parse(readFileSync(settingsFile, "utf8"));
	const { missing, stale } = extensionSettingsState(settings, repoRoot);
	const pending = missing.length + stale.length;
	state(`extensions: ${pending === 0 ? "configured" : `needs reconciliation (${pending} resource(s) to reconcile)`}`);
}

if (doSkills) {
	requireHelper("skill refresh", helpers.skills);
	const skillSource = process.env.PI_SKILLS_SOURCE_DIR || join(repoRoot, "skills", "skills");
	const claudeSkillsDir = process.env.CLAUDE_SKILLS_DIR || join(home(), ".claude", "skills");
	const agentSkillsDir = process.env.AGENT_SKILLS_DIR || join(home(), ".agents", "skills");
	if (!isDirectory(skillSource)) fail(`skill source directory does not exist: ${skillSource}`);
	for (const destination of [claudeSkillsDir, agentSkillsDir]) {
		if (!destination || destination === "/") fail(`refusing unsafe skill destination: ${destination || "<empty>"}`);
	}
	const sourceSkills = readdirSync(skillSource, { withFileTypes: true }).filter((entry) => entry.isDirectory() && isFile(join(skillSource, entry.name, "SKILL.md"))).length;
	if (sourceSkills === 0) fail(`no immediate skill directories containing SKILL.md were found in ${skillSource}`);
	state(`skills: ${sourceSkills} source; ${skillsIn(claudeSkillsDir)} Claude and ${skillsIn(agentSkillsDir)} agent copies currently present`);
}

if (doPi) {
	requireHelper("Pi refresh", helpers.pi);
	for (const command of ["git", "node", "npm"]) requireCommand(command);
	requireNodePiSupport();
	const config = piForkConfig(process.env.PI_SETUP_CONFIG_FILE || join(repoRoot, "config", "pi-fork.env"));

	const harnessRoot = canonicalRepoRoot();
	if (harnessRoot !== repoRoot) fail(`script root ${repoRoot} is not the pi-harness Git root (${harnessRoot})`);
	const harnessBranch = gitOutput(["symbolic-ref", "--quiet", "--short", "HEAD"], repoRoot);
	if (harnessBranch !== config.PI_HARNESS_BRANCH) fail(`pi-harness branch is ${harnessBranch || "detached"}; expected ${config.PI_HARNESS_BRANCH}`);
	const harnessOrigin = gitOutput(["remote", "get-url", "origin"], repoRoot);
	if (harnessOrigin !== config.PI_HARNESS_URL) fail(`pi-harness origin is ${harnessOrigin || "missing"}; expected ${config.PI_HARNESS_URL}`);
	if (gitOutput(["status", "--porcelain", "--untracked-files=normal"], repoRoot)) fail("--pi requires a clean pi-harness worktree; commit or remove local changes first");

	const resolvedPiSource = process.env.PI_SOURCE_ROOT || join(repoRoot, config.PI_SOURCE_ROOT_DEFAULT);
	if (existsSync(resolvedPiSource)) {
		if (!isDirectory(join(resolvedPiSource, ".git"))) fail(`configured Pi source path exists but is not a Git checkout: ${resolvedPiSource}`);
		const piBranch = gitOutput(["symbolic-ref", "--quiet", "--short", "HEAD"], resolvedPiSource);
		if (piBranch !== config.PI_FORK_BRANCH) fail(`Pi fork branch is ${piBranch || "detached"}; expected ${config.PI_FORK_BRANCH}`);
		const piOrigin = gitOutput(["remote", "get-url", "origin"], resolvedPiSource);
		if (piOrigin !== config.PI_FORK_URL) fail(`Pi fork origin is ${piOrigin || "missing"}; expected ${config.PI_FORK_URL}`);
		if (gitOutput(["status", "--porcelain", "--untracked-files=normal"], resolvedPiSource)) fail(`--pi requires a clean Pi-fork worktree: ${resolvedPiSource}`);
		state(`Pi fork: clean ${piBranch} checkout at ${resolvedPiSource}`);
	} else {
		state(`Pi fork: checkout missing at ${resolvedPiSource}; setup helper will clone it`);
	}
	state(`pi-harness: clean ${harnessBranch} checkout with expected origin`);
}

if (doCheck) {
	requireHelper("full check", helpers.check);
	requireHelper("Pi drift check", helpers.drift);
	if (!doPi || resumedAfterPiUpdate) {
		const drift = runHelper(helpers.drift, [], { stdio: "pipe" });
		if (drift.status === 0) state("active Pi runtime: linked source fork has no detected drift");
		else {
			process.stderr.write(`${drift.stdout ?? ""}${drift.stderr ?? ""}`);
			if (!doPi) fail("active Pi runtime is not ready for check-all; rerun with --pi to reconcile it, or use --no-check intentionally");
			fail("Pi setup completed but the resumed harness still detects runtime drift");
		}
	} else {
		state("active Pi runtime: will be reconciled before check-all");
	}
}

if (doPi && !resumedAfterPiUpdate) {
	const oldHead = gitOutput(["rev-parse", "HEAD"], repoRoot);
	runStep("Refresh linked Pi source fork", helpers.pi, skipPiDeps ? ["--skip-deps"] : []);
	if (!dryRun) {
		const newHead = gitOutput(["rev-parse", "HEAD"], repoRoot);
		if (newHead && newHead !== oldHead) {
			console.log(`== Harness advanced from ${oldHead} to ${newHead}; restarting the updated refresh script`);
			const restarted = spawnSync(process.execPath, [SCRIPT, ...ORIGINAL_ARGS], { stdio: "inherit", cwd: repoRoot, env: { ...process.env, PI_HARNESS_REFRESH_RESUME_HEAD: newHead } });
			process.exit(restarted.status ?? 1);
		}
	}
}

if (doExtensions) runStep("Refresh harness extension settings", helpers.extensions);
if (doCheck) runStep("Run full pi-harness verification", helpers.check);

// Copy skills only after the selected verification gate passes. --no-check is an explicit request
// to bypass that deployment ordering.
if (doSkills) runStep("Refresh installed Agent Skills copies", helpers.skills);

if (dryRun) console.log("\nDry run complete; no mutating refresh or full-check command was executed.");
else {
	console.log("\nPi harness refresh complete.");
	if (doPi) console.log("Restart Pi to use the newly linked runtime.");
	else if (doExtensions || doSkills) console.log("Run /reload in Pi, or restart Pi, to activate resource changes.");
}
