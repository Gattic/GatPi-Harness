#!/usr/bin/env node
// Verify that the active global `pi` command is linked to the configured source fork, that the
// checkout contains the migrated runtime patches, and that the linked build and checkout are not
// drifting from origin/main.
// Exit codes: 0 = linked fork is current and clean, 1 = activation/source drift.
import { existsSync, lstatSync, readFileSync, realpathSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { canonicalRepoRoot, fail, gitOutput, isFile, piBinEntry, readConfig, run, WINDOWS, which } from "./lib/harness.mjs";

const config = readConfig();
let sourceRoot = resolve(process.env.PI_SOURCE_ROOT || join(canonicalRepoRoot(), config.PI_SOURCE_ROOT_DEFAULT));
if (!existsSync(join(sourceRoot, ".git")) || !isFile(join(sourceRoot, "packages", "coding-agent", "package.json"))) {
	fail(`configured Pi source checkout was not found at ${sourceRoot}\nClone ${config.PI_FORK_URL} there, or set PI_SOURCE_ROOT to the checkout path.`);
}
sourceRoot = realpathSync(sourceRoot);
const packageRoot = join(sourceRoot, "packages", "coding-agent");
const binEntry = piBinEntry(packageRoot);
if (!binEntry) fail(`${packageRoot}/package.json does not declare a pi bin entry`);
const expectedBin = join(packageRoot, binEntry);

let drifted = false;
function drift(message) {
	console.error(`DRIFT: ${message}`);
	drifted = true;
}

const originUrl = gitOutput(["remote", "get-url", "origin"], sourceRoot);
const branch = gitOutput(["symbolic-ref", "--quiet", "--short", "HEAD"], sourceRoot);
const headSha = gitOutput(["rev-parse", "HEAD"], sourceRoot);
const originSha = gitOutput(["rev-parse", `refs/remotes/origin/${config.PI_FORK_BRANCH}`], sourceRoot);
let sourceVersion;
try {
	sourceVersion = JSON.parse(readFileSync(join(packageRoot, "package.json"), "utf8")).version;
} catch {}
const sourceDirty = gitOutput(["status", "--porcelain", "--untracked-files=normal"], sourceRoot);

console.log(`source fork:       ${config.PI_FORK_URL}`);
console.log(`source checkout:   ${sourceRoot}`);
console.log(`source branch:     ${branch || "detached"}`);
console.log(`source HEAD:       ${headSha || "unknown"}`);
console.log(`cached origin/${config.PI_FORK_BRANCH}: ${originSha || "unknown"}`);
console.log(`source version:    ${sourceVersion || "unknown"}`);

if (originUrl !== config.PI_FORK_URL) drift(`origin URL is ${originUrl || "missing"}; expected ${config.PI_FORK_URL}`);
if (branch !== config.PI_FORK_BRANCH) drift(`source branch is ${branch || "detached"}; expected ${config.PI_FORK_BRANCH}`);
if (!originSha || headSha !== originSha) drift(`source HEAD does not match cached origin/${config.PI_FORK_BRANCH}; fetch/update the fork`);
if (run("git", ["-C", sourceRoot, "merge-base", "--is-ancestor", config.PI_FORK_PATCH_COMMIT, "HEAD"]).status !== 0) {
	drift(`source HEAD does not contain migrated patch commit ${config.PI_FORK_PATCH_COMMIT}`);
}
if (sourceDirty) drift("source checkout has uncommitted files");
if (!isFile(expectedBin)) drift(`fork build is missing: ${expectedBin}`);

/** The build the active launcher runs, and which kind of launcher it is. */
function activeTarget(launcher) {
	if (!WINDOWS) {
		if (lstatSync(launcher).isSymbolicLink()) return { kind: "link", target: realpathSync(launcher) };
		// A wrapper script execs the npm-linked pi beside its Node installation.
		if (isFile(launcher) && readFileSync(launcher, "utf8").startsWith("#!")) {
			const nodeBin = which("node");
			if (!nodeBin) return undefined;
			const piLink = join(dirname(realpathSync(nodeBin)), "pi");
			return existsSync(piLink) ? { kind: "script", target: realpathSync(piLink) } : undefined;
		}
		return { kind: "file", target: realpathSync(launcher) };
	}
	// npm installs `pi.cmd`, `pi.ps1` and `pi` into its global prefix and links the package there;
	// the link, not the shim, is what identifies the active build.
	const prefix = run("npm", ["prefix", "-g"]).stdout?.trim();
	if (!prefix) return undefined;
	const linked = join(prefix, "node_modules", "@earendil-works", "pi-coding-agent", binEntry);
	if (!existsSync(linked)) return undefined;
	if (dirname(launcher) !== prefix && dirname(launcher) !== join(prefix, "bin")) return undefined;
	return { kind: "shim", target: realpathSync(linked) };
}

const pi = which("pi");
if (!pi) drift("pi is not on PATH");
else {
	const active = activeTarget(pi);
	const target = active?.target;
	const expected = existsSync(expectedBin) ? realpathSync(expectedBin) : undefined;
	const version = (run("pi", ["--version"]).stdout ?? "").trim().split(/\r?\n/).pop();
	console.log(`active pi:         ${pi}`);
	console.log(`active launcher:   ${active?.kind ?? "unknown"}`);
	console.log(`active target:     ${target || "unknown"}`);
	console.log(`active version:    ${version || "unknown"}`);
	if (!target || target !== expected) drift(`active pi does not resolve to ${expectedBin}`);
	if (!sourceVersion || version !== sourceVersion) drift(`active Pi version (${version || "unknown"}) does not match source package (${sourceVersion || "unknown"})`);
}

if (drifted) {
	console.error(`Rebuild ${sourceRoot} and run 'npm link' from packages/coding-agent after reconciling the source checkout.`);
	process.exit(1);
}
console.log("no drift: active Pi is the clean, current configured fork source build.");
