#!/usr/bin/env node
// Safely update, build, globally link, and verify the configured Pi source fork.
// The script refuses dirty/diverged repositories and never stashes, resets, force-pushes, or uses sudo.
import { accessSync, constants, copyFileSync, cpSync, existsSync, mkdirSync, readdirSync, rmSync, statSync, statfsSync, utimesSync } from "node:fs";
import { spawnSync } from "node:child_process";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { canonicalRepoRoot, fail, gitOutput, isDirectory, isFile, note, piBinEntry, piForkConfig, repoRoot, requireCommand, run, runOrThrow, which } from "./lib/harness.mjs";

const SCRIPT = fileURLToPath(import.meta.url);
const NODE_VERSION_CHECK = `const current = process.versions.node.split(".").map(Number);
const minimum = process.argv[1].split(".").map(Number);
for (let i = 0; i < 3; i++) {
  if ((current[i] || 0) > (minimum[i] || 0)) process.exit(0);
  if ((current[i] || 0) < (minimum[i] || 0)) process.exit(1);
}`;
const CONFIG_FILE = join(repoRoot, "config", "pi-fork.env");
const ORIGINAL_ARGS = process.argv.slice(2);
// How long a replaced build's chunks stay importable; longer than sessions are known to run.
const SUPERSEDED_CHUNK_DAYS = 14;

const USAGE = `Usage: scripts/setup-pi-fork.mjs [--check] [--skip-deps]

Without options, safely fast-forward the harness and Pi fork, install the fork's dependencies,
build committed sources, link the coding-agent package into the active npm prefix, and run the
drift verifier.

Options:
  --check       Read-only local validation; do not fetch, build, or link.
  --skip-deps   Reuse the existing Pi node_modules instead of running npm ci.
  -h, --help    Show this help.

Environment:
  PI_SOURCE_ROOT       Override the configured sibling Pi checkout.
  PI_SETUP_CONFIG_FILE Override config/pi-fork.env (primarily for tests).`;

let checkOnly = false;
let skipDeps = false;
let afterSelfUpdate = false;
for (const arg of ORIGINAL_ARGS) {
	if (arg === "--check") checkOnly = true;
	else if (arg === "--skip-deps") skipDeps = true;
	else if (arg === "--after-self-update") afterSelfUpdate = true;
	else if (arg === "-h" || arg === "--help") {
		console.log(USAGE);
		process.exit(0);
	} else fail(`unknown option: ${arg}`, 2);
}
if (skipDeps && checkOnly) fail("--skip-deps cannot be combined with --check", 2);

const config = piForkConfig(process.env.PI_SETUP_CONFIG_FILE || CONFIG_FILE);

function requireClean(repo, label) {
	if (!isDirectory(join(repo, ".git"))) fail(`${label} is not a Git checkout: ${repo}`);
	const dirty = gitOutput(["status", "--porcelain", "--untracked-files=normal"], repo);
	if (dirty) fail(`${label} has uncommitted files; commit or remove them before continuing: ${repo}\n${dirty}`);
}
function requireRemote(repo, name, expected, label) {
	const actual = gitOutput(["remote", "get-url", name], repo);
	if (actual !== expected) fail(`${label} remote '${name}' is ${actual || "missing"}; expected ${expected}`);
}
function requireBranch(repo, expected, label) {
	const actual = gitOutput(["symbolic-ref", "--quiet", "--short", "HEAD"], repo);
	if (actual !== expected) fail(`${label} branch is ${actual || "detached"}; expected ${expected}`);
}
function requireSyncedRef(repo, remote, branch, label) {
	const head = gitOutput(["rev-parse", "HEAD"], repo);
	const remoteHead = gitOutput(["rev-parse", `refs/remotes/${remote}/${branch}`], repo);
	if (!remoteHead) fail(`${label} has no cached ${remote}/${branch}; run without --check to fetch it`);
	if (head !== remoteHead) fail(`${label} HEAD does not match cached ${remote}/${branch}; run without --check to update it`);
}
/** Fetch and fast-forward only: local commits refuse the update, remote-only commits fast-forward. */
function updateRepo(repo, remote, branch, label) {
	note(`Fetching ${label}`);
	runOrThrow("git", ["-C", repo, "fetch", "--prune", remote, branch], { stdio: "inherit" });
	const counts = gitOutput(["rev-list", "--left-right", "--count", `HEAD...refs/remotes/${remote}/${branch}`], repo) ?? "0\t0";
	const [localOnly, remoteOnly] = counts.split(/\s+/).map(Number);
	if (localOnly > 0) fail(`${label} has ${localOnly} local commit(s) not on ${remote}/${branch}; refusing to merge or overwrite them`);
	if (remoteOnly > 0) {
		note(`Fast-forwarding ${label} by ${remoteOnly} commit(s)`);
		runOrThrow("git", ["-C", repo, "merge", "--ff-only", `refs/remotes/${remote}/${branch}`], { stdio: "inherit" });
		return true;
	}
	return false;
}

/**
 * A running session imports its build's content-hashed chunks on demand, but the bundler empties their directory.
 * Copy them to `superseded`, where the modification time records when a build was first replaced.
 */
function preserveChunks(chunks, superseded) {
	if (!isDirectory(chunks)) return;
	const now = new Date();
	mkdirSync(superseded, { recursive: true });
	for (const name of readdirSync(chunks)) {
		const kept = join(superseded, name);
		if (existsSync(kept)) continue;
		copyFileSync(join(chunks, name), kept);
		utimesSync(kept, now, now);
	}
}
/** Put superseded chunks back beside the new build's, never over them, and forget emitted or expired ones. */
function restoreChunks(chunks, superseded) {
	if (!isDirectory(superseded)) return;
	const expired = Date.now() - SUPERSEDED_CHUNK_DAYS * 24 * 60 * 60 * 1000;
	for (const name of readdirSync(superseded)) {
		const kept = join(superseded, name);
		if (existsSync(join(chunks, name)) || statSync(kept).mtimeMs < expired) rmSync(kept);
	}
	cpSync(superseded, chunks, { recursive: true, force: false, preserveTimestamps: true });
}

for (const command of ["git", "node", "npm"]) requireCommand(command);
// The Pi runtime is the `node` on PATH, which is not necessarily this script's own interpreter.
const nodeVersion = (run("node", ["--version"]).stdout ?? "").trim();
const versionCheck = run("node", ["-e", NODE_VERSION_CHECK, config.PI_MIN_NODE_VERSION]);
if (versionCheck.status !== 0) fail(`Node ${nodeVersion} is too old; Pi requires >=${config.PI_MIN_NODE_VERSION}`);
if (run("node", ["-e", "const zlib = require(\"node:zlib\"); process.exit(typeof zlib.createZstdDecompress === \"function\" ? 0 : 1)"]).status !== 0) {
	fail(`Node ${nodeVersion} lacks zlib.createZstdDecompress required by Pi; switch to Node 22 LTS with 'nvm install 22.22.2 && nvm use 22.22.2'`);
}

let sourceRoot = resolve(process.env.PI_SOURCE_ROOT || join(canonicalRepoRoot(), config.PI_SOURCE_ROOT_DEFAULT));
let sourceParent = dirname(sourceRoot);
if (!existsSync(sourceParent)) {
	if (checkOnly) fail(`Pi checkout parent does not exist: ${sourceParent}`);
	mkdirSync(sourceParent, { recursive: true });
}
sourceParent = resolve(sourceParent);
sourceRoot = join(sourceParent, sourceRoot.split(/[\\/]/).pop());

const npmPrefix = run("npm", ["prefix", "-g"]).stdout?.trim();
note("Machine preflight");
console.log(`node:              ${which("node") ?? "unknown"} (${nodeVersion})`);
console.log(`npm:               ${which("npm") ?? "unknown"} (${(run("npm", ["--version"]).stdout ?? "").trim()})`);
console.log(`npm prefix:        ${npmPrefix || "unknown"}`);
console.log(`harness checkout:  ${repoRoot}`);
console.log(`Pi checkout:       ${sourceRoot}`);
try {
	const stats = statfsSync(sourceParent);
	console.log(`free disk:         ${Math.floor((stats.bavail * stats.bsize) / 1024)} KiB`);
	if (stats.bavail * stats.bsize < 2 * 1024 ** 3) fail(`less than 2 GiB is free under ${sourceParent}`);
} catch {
	console.log("free disk:         unknown");
}
if (!npmPrefix || !existsSync(npmPrefix)) fail(`active npm prefix was not found: ${npmPrefix || "unknown"}`);
try {
	accessSync(npmPrefix, constants.W_OK);
} catch {
	fail(`active npm prefix is not user-writable: ${npmPrefix} (use a user-managed Node installation; do not run this script with sudo)`);
}

requireClean(repoRoot, "pi-harness");
requireRemote(repoRoot, "origin", config.PI_HARNESS_URL, "pi-harness");
requireBranch(repoRoot, config.PI_HARNESS_BRANCH, "pi-harness");

if (checkOnly) {
	requireSyncedRef(repoRoot, "origin", config.PI_HARNESS_BRANCH, "pi-harness");
} else {
	const harnessUpdated = updateRepo(repoRoot, "origin", config.PI_HARNESS_BRANCH, "pi-harness");
	if (harnessUpdated && !afterSelfUpdate) {
		note("Restarting the updated setup script");
		const restarted = spawnSync(process.execPath, [SCRIPT, "--after-self-update", ...ORIGINAL_ARGS], { stdio: "inherit", cwd: repoRoot });
		process.exit(restarted.status ?? 1);
	}
}

if (!existsSync(sourceRoot)) {
	if (checkOnly) fail(`Pi fork checkout is missing: ${sourceRoot}`);
	note("Cloning Pi fork");
	runOrThrow("git", ["clone", "--branch", config.PI_FORK_BRANCH, "--single-branch", config.PI_FORK_URL, sourceRoot], { stdio: "inherit" });
} else if (!existsSync(join(sourceRoot, ".git"))) {
	fail(`Pi checkout path exists but is not a Git repository: ${sourceRoot}`);
}

requireClean(sourceRoot, "Pi fork");
requireRemote(sourceRoot, "origin", config.PI_FORK_URL, "Pi fork");
requireBranch(sourceRoot, config.PI_FORK_BRANCH, "Pi fork");

const upstreamUrl = gitOutput(["remote", "get-url", "upstream"], sourceRoot);
if (!upstreamUrl) {
	if (checkOnly) fail("Pi fork is missing the upstream remote; run without --check to add it");
	note("Adding canonical Pi upstream remote");
	runOrThrow("git", ["-C", sourceRoot, "remote", "add", "upstream", config.PI_UPSTREAM_URL], { stdio: "inherit" });
} else if (upstreamUrl !== config.PI_UPSTREAM_URL) {
	fail(`Pi fork remote 'upstream' is ${upstreamUrl}; expected ${config.PI_UPSTREAM_URL}`);
}

if (checkOnly) requireSyncedRef(sourceRoot, "origin", config.PI_FORK_BRANCH, "Pi fork");
else updateRepo(sourceRoot, "origin", config.PI_FORK_BRANCH, "Pi fork");

if (run("git", ["-C", sourceRoot, "merge-base", "--is-ancestor", config.PI_FORK_PATCH_COMMIT, "HEAD"]).status !== 0) {
	fail(`Pi fork HEAD does not contain required patch commit ${config.PI_FORK_PATCH_COMMIT}`);
}

if (checkOnly) {
	const drift = spawnSync(process.execPath, [join(repoRoot, "scripts", "check-pi-drift.mjs")], { stdio: "inherit", cwd: repoRoot, env: { ...process.env, PI_SOURCE_ROOT: sourceRoot } });
	if (drift.status !== 0) process.exit(drift.status ?? 1);
	console.log("Pi fork setup check passed.");
	process.exit(0);
}

if (!skipDeps) {
	note("Installing pinned Pi workspace dependencies");
	runOrThrow("npm", ["ci", "--ignore-scripts"], { cwd: sourceRoot, stdio: "inherit" });
} else {
	for (const tool of ["tsc", "shx"]) {
		const bin = join("node_modules", ".bin", tool);
		if (!existsSync(join(sourceRoot, bin)) && !existsSync(join(sourceRoot, `${bin}.cmd`))) {
			fail(`--skip-deps requested but Pi dependencies are missing: ${bin} is not installed; run without --skip-deps`);
		}
	}
}

note("Hydrating generated Pi model data");
runOrThrow("npm", ["--prefix", sourceRoot, "run", "hydrate:model-data"], { stdio: "inherit" });

note("Building Pi from committed sources");
const dist = join(sourceRoot, "packages", "coding-agent", "dist");
const chunks = join(dist, "bundle", "chunks");
const supersededChunks = join(dist, "superseded-chunks");
preserveChunks(chunks, supersededChunks);
const build = run("npm", ["--prefix", sourceRoot, "run", "build:offline"], { stdio: "inherit" });
// Restore before reporting a failed build: sessions keep running either way.
restoreChunks(chunks, supersededChunks);
if (build.status !== 0) fail(`Pi build failed (exit ${build.status})`, build.status ?? 1);

requireClean(sourceRoot, "Pi fork after build");
const binEntry = piBinEntry(join(sourceRoot, "packages", "coding-agent"));
if (!binEntry) fail("coding-agent package.json does not declare a pi bin entry");
if (!isFile(join(sourceRoot, "packages", "coding-agent", binEntry))) fail(`Pi build did not produce a coding-agent ${binEntry}`);

note("Linking Pi into the active npm prefix");
runOrThrow("npm", ["link"], { cwd: join(sourceRoot, "packages", "coding-agent"), stdio: "inherit" });

note("Verifying linked fork");
const drift = spawnSync(process.execPath, [join(repoRoot, "scripts", "check-pi-drift.mjs")], { stdio: "inherit", cwd: repoRoot, env: { ...process.env, PI_SOURCE_ROOT: sourceRoot } });
if (drift.status !== 0) process.exit(drift.status ?? 1);
console.log("Pi fork setup complete.");
