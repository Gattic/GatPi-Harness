// Shared plumbing for the harness scripts. Bash gave these scripts a shell for
// free; here the few things they needed from it live in one place: where the
// repository is, how to run a command on both platforms, and the filesystem
// operations that differ (links are junctions on Windows).
import { spawnSync } from "node:child_process";
import { copyFileSync, existsSync, lstatSync, mkdirSync, readdirSync, readFileSync, readlinkSync, realpathSync, rmSync, statSync, symlinkSync } from "node:fs";
import { homedir } from "node:os";
import { delimiter, dirname, isAbsolute, join, relative, resolve } from "node:path";
import { fileURLToPath } from "node:url";

export const WINDOWS = process.platform === "win32";

/**
 * The harness these scripts act on, by the path they write into Pi's settings. That is this file's
 * own tree unless PI_HARNESS_ROOT gives the tree another name: a packaged install passes the link
 * that follows its current version, so the settings stay valid across updates.
 */
function harnessRoot() {
	const own = resolve(dirname(fileURLToPath(import.meta.url)), "..", "..");
	const named = process.env.PI_HARNESS_ROOT;
	if (!named) return own;
	if (!existsSync(named) || realpathSync(named) !== realpathSync(own)) {
		console.error(`ERROR: PI_HARNESS_ROOT (${named}) does not name this harness (${own})`);
		process.exit(1);
	}
	return resolve(named);
}

export const repoRoot = harnessRoot();

/** The user's home directory. `os.homedir()` reads USERPROFILE on Windows, where HOME is unset. */
export function home() {
	return homedir();
}

export function note(text) {
	console.log(`== ${text}`);
}

export function state(text) {
	console.log(`state - ${text}`);
}

/** A failure that ends the script with the same message the bash versions printed. */
export function fail(message, code = 1) {
	console.error(`ERROR: ${message}`);
	process.exit(code);
}

/** A bare command's extensions on this platform. */
function extensions(name) {
	if (!WINDOWS) return [""];
	const fromEnv = (process.env.PATHEXT ?? ".COM;.EXE;.BAT;.CMD").split(";").filter(Boolean).map((value) => value.toLowerCase());
	return ["", ...fromEnv];
}

/** The executable a bare command names on PATH, or undefined. */
export function which(name) {
	if (isAbsolute(name) || name.includes("/") || name.includes("\\")) return existsSync(name) ? name : undefined;
	for (const dir of (process.env.PATH ?? "").split(delimiter).filter(Boolean)) {
		for (const extension of extensions(name)) {
			const candidate = join(dir, name + extension);
			if (existsSync(candidate) && statSync(candidate).isFile()) return candidate;
		}
	}
	return undefined;
}

export function requireCommand(name) {
	const found = which(name);
	if (!found) fail(`required command not found on PATH: ${name}`);
	return found;
}

/** cmd.exe splits a .cmd shim's command line itself, so arguments are quoted here. */
function windowsQuote(word) {
	return /[\s"&|<>^]/.test(word) ? `"${word.replace(/"/g, '""')}"` : word;
}

/** Run a command from PATH (a .cmd/.bat shim through cmd.exe on Windows) and return its result. */
export function run(name, args = [], options = {}) {
	const program = which(name) ?? name;
	const result = WINDOWS && /\.(cmd|bat)$/i.test(program)
		? spawnSync(process.env.ComSpec ?? "cmd.exe", ["/d", "/s", "/c", [program, ...args].map(windowsQuote).join(" ")], { encoding: "utf8", ...options })
		: spawnSync(program, args, { encoding: "utf8", ...options });
	return result;
}

/** Run and throw on a non-zero exit, as `set -e` did. */
export function runOrThrow(name, args = [], options = {}) {
	const result = run(name, args, options);
	if (result.status !== 0) {
		const detail = `${result.stdout ?? ""}${result.stderr ?? ""}`.trim();
		fail(`${name} ${args.join(" ")} failed (exit ${result.status})${detail ? `\n${detail}` : ""}`, result.status ?? 1);
	}
	return result;
}

export function node(script, args = [], options = {}) {
	return spawnSync(process.execPath, [script, ...args], { encoding: "utf8", ...options });
}

export function nodeOrThrow(script, args = [], options = {}) {
	return runOrThrow(process.execPath, [script, ...args], options);
}

export function git(args, cwd, options = {}) {
	return run("git", ["-C", cwd, ...args], options);
}

export function gitOutput(args, cwd) {
	const result = git(args, cwd);
	return result.status === 0 ? result.stdout.trim() : undefined;
}

export function isFile(path) {
	return statSync(path, { throwIfNoEntry: false })?.isFile() ?? false;
}

export function isDirectory(path) {
	return statSync(path, { throwIfNoEntry: false })?.isDirectory() ?? false;
}

export function isLink(path) {
	return lstatSync(path, { throwIfNoEntry: false })?.isSymbolicLink() ?? false;
}

export function readJson(path) {
	return JSON.parse(readFileSync(path, "utf8"));
}

/** `realpath -m`: resolve what exists, keep a missing path as its normalized absolute form. */
export function canonical(path) {
	return existsSync(path) ? realpathSync(path) : resolve(path);
}

/** Point `linkPath` at directory `target`: a junction on Windows, a relative symlink elsewhere. */
export function linkDirectory(target, linkPath) {
	const existing = lstatSync(linkPath, { throwIfNoEntry: false });
	if (existing) {
		if (!existing.isSymbolicLink()) fail(`refusing to replace a non-link: ${linkPath}`);
		rmSync(linkPath, { force: true });
	}
	mkdirSync(dirname(linkPath), { recursive: true });
	symlinkSync(WINDOWS ? target : relative(dirname(linkPath), target), linkPath, WINDOWS ? "junction" : "dir");
}

export function removeTree(path) {
	rmSync(path, { recursive: true, force: true });
}

/** Immediate subdirectory names, sorted; symlinks to directories count. */
export function immediateDirectories(dir) {
	if (!isDirectory(dir)) return [];
	return readdirSync(dir, { withFileTypes: true })
		.filter((entry) => entry.isDirectory() || (entry.isSymbolicLink() && isDirectory(join(dir, entry.name))))
		.map((entry) => entry.name)
		.sort();
}

/** Recursively copy a directory's contents into `target`. */
export function copyTree(source, target) {
	mkdirSync(target, { recursive: true });
	for (const entry of readdirSync(source, { withFileTypes: true })) {
		const from = join(source, entry.name);
		const to = join(target, entry.name);
		if (entry.isDirectory()) copyTree(from, to);
		// A skill tree may link a file; keep the link rather than copy what it names.
		else if (entry.isSymbolicLink()) symlinkSync(readlinkSync(from), to, "file");
		else copyFileSync(from, to);
	}
}

/** `KEY=value` lines of a shell env file, comments and surrounding quotes removed. */
export function readEnvFile(file) {
	const values = {};
	for (const line of readFileSync(file, "utf8").split(/\r?\n/)) {
		const match = /^\s*([A-Za-z_][A-Za-z0-9_]*)=(.*)$/.exec(line);
		if (!match) continue;
		let value = match[2].trim();
		if ((value.startsWith('"') && value.endsWith('"')) || (value.startsWith("'") && value.endsWith("'"))) value = value.slice(1, -1);
		values[match[1]] = value;
	}
	return values;
}

/** `config/pi-fork.env` merged over the environment; the file wins, as sourcing it did. */
export function readConfig(file = join(repoRoot, "config", "pi-fork.env")) {
	if (!isFile(file)) fail(`missing Pi fork config: ${file}`);
	return { ...process.env, ...readEnvFile(file) };
}

/** The configured Pi fork, with the keys every setup workflow needs. */
export function piForkConfig(file = join(repoRoot, "config", "pi-fork.env")) {
	const config = readConfig(file);
	for (const key of ["PI_HARNESS_URL", "PI_HARNESS_BRANCH", "PI_FORK_URL", "PI_FORK_BRANCH", "PI_FORK_PATCH_COMMIT", "PI_SOURCE_ROOT_DEFAULT"]) {
		if (!config[key]) fail(`${key} must be set in ${file}`);
	}
	return config;
}

/** The harness repository root: the Git common directory when this is a worktree. */
export function canonicalRepoRoot(root = repoRoot) {
	const common = gitOutput(["rev-parse", "--path-format=absolute", "--git-common-dir"], root);
	// Git prints forward slashes on Windows (C:/x/.git); resolve() gives the native form callers compare against.
	return common ? resolve(dirname(common)) : root;
}

/** The `pi` bin entry a package declares. */
export function piBinEntry(packageRoot) {
	const manifest = readJson(join(packageRoot, "package.json"));
	const bin = manifest.bin;
	return (typeof bin === "string" ? bin : bin?.pi) ?? "";
}

/** The Pi fork checkout, resolved the way every script resolves it. */
export function piSourceRoot(config = piForkConfig()) {
	return resolve(process.env.PI_SOURCE_ROOT || join(canonicalRepoRoot(), config.PI_SOURCE_ROOT_DEFAULT));
}
