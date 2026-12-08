"use strict";

/**
 * CodeGraph eligibility: may this directory receive automatic CodeGraph work?
 *
 * Automatic indexing is only safe inside a Git working tree. A directory that
 * merely contains files (a home directory, a documents folder, a mount point)
 * must never be indexed because the operator happened to open a session there.
 * This module is the single source of truth for that decision; the adapter and
 * the session-start hook both call it, and it never invokes the CodeGraph CLI
 * itself, so a refusal costs one or two `git` calls and nothing else.
 */

const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const { spawnSync } = require("node:child_process");
const { pathValue, withProgramExtensions } = require("./executable-lookup.js");

const GIT_TIMEOUT_MS = 3000;
const GIT_MAX_BUFFER = 32 * 1024 * 1024;
// `git ls-files` output larger than this is already well past any sane index
// ceiling, so overflow is treated as "too large" rather than truncated.
const TRACKED_LIST_MAX_BUFFER = 16 * 1024 * 1024;
const DEFAULT_MAX_FILES = 20000;
const DEFAULT_MAX_DB_BYTES = 512 * 1024 * 1024;
// Measured on this repository: 924 indexed files produce a 77 MB database,
// about 85 KB per file. The projection only has to be the right order of
// magnitude; an existing database is measured exactly instead.
const PROJECTED_BYTES_PER_FILE = 90 * 1024;
const HOME_DENY_DIRS = Object.freeze(["Documents", "Desktop", "Downloads", "Music", "Pictures", "Videos", "Public", "Templates"]);
const ABSOLUTE_DENY_PATHS = Object.freeze(["/tmp", "/var", "/etc", "/usr", "/opt", "/proc", "/sys", "/dev", "/run", "/boot", "/mnt", "/media"]);

function gitEnv() {
  return { ...process.env, GIT_OPTIONAL_LOCKS: "0", GIT_TERMINAL_PROMPT: "0" };
}

function runGit(cwd, args, options = {}) {
  const result = spawnSync("git", args, {
    cwd,
    encoding: "utf8",
    timeout: options.timeoutMs || GIT_TIMEOUT_MS,
    maxBuffer: options.maxBuffer || GIT_MAX_BUFFER,
    env: gitEnv(),
    stdio: ["ignore", "pipe", "pipe"],
  });
  return {
    ok: result.status === 0,
    status: result.status,
    stdout: String(result.stdout || ""),
    stderr: String(result.stderr || ""),
    error: result.error || null,
  };
}

function physicalPath(value) {
  let existing = path.resolve(value);
  const suffix = [];
  while (!fs.existsSync(existing) && path.dirname(existing) !== existing) {
    suffix.unshift(path.basename(existing));
    existing = path.dirname(existing);
  }
  let base;
  try { base = fs.realpathSync(existing); } catch { base = existing; }
  return path.join(base, ...suffix);
}

function isInside(parent, child) {
  const rel = path.relative(parent, child);
  return rel === "" || (!rel.startsWith("..") && !path.isAbsolute(rel));
}

/** Locate an executable on PATH (or at an explicit path) without running it. */
function executableInfo(bin = "codegraph", env = process.env) {
  const hasSep = bin.includes("/") || bin.includes("\\") || path.isAbsolute(bin);
  const candidates = withProgramExtensions(hasSep ? [path.resolve(bin)] : pathValue(env).split(path.delimiter).filter(Boolean).map((dir) => path.join(dir, bin)));
  for (const candidate of candidates) {
    try {
      fs.accessSync(candidate, fs.constants.X_OK);
      if (fs.statSync(candidate).isFile()) return { bin, found: true, path: candidate };
    } catch {}
  }
  return { bin, found: false, path: hasSep ? path.resolve(bin) : null };
}

/**
 * Resolve the Git working-tree root for a directory.
 *
 * Returns `{ ok: true, root }` for a working tree, or a refusal reason for a
 * bare repository and a directory that is not in any repository.
 */
function gitRepository(cwd, options = {}) {
  const start = physicalPath(cwd);
  const bare = runGit(start, ["rev-parse", "--is-bare-repository"], options);
  if (bare.ok && bare.stdout.trim() === "true") return { ok: false, reason: "bare-repository", start };
  const top = runGit(start, ["rev-parse", "--show-toplevel"], options);
  if (!top.ok || !top.stdout.trim()) return { ok: false, reason: "no-git-repo", start };
  const reported = physicalPath(top.stdout.trim());
  let root;
  try { root = fs.realpathSync(reported); } catch { return { ok: false, reason: "no-git-repo", start }; }
  return { ok: true, root, start };
}

function isMountPoint(target) {
  if (process.platform !== "linux") return false;
  try {
    const mounts = fs.readFileSync("/proc/self/mounts", "utf8").split("\n");
    for (const line of mounts) {
      const [device, mountPoint] = line.split(" ");
      if (!mountPoint) continue;
      if (mountPoint.replace(/\\040/g, " ") === target) return true;
    }
  } catch {}
  return false;
}

/** Why this root must never receive automatic indexing, or null when allowed. */
function denyReason(root, home, denyPaths = ABSOLUTE_DENY_PATHS) {
  if (root === home) return "home-directory";
  if (root === path.parse(root).root) return "filesystem-root";
  const segments = path.relative(path.parse(root).root, root).split(path.sep).filter(Boolean);
  if (segments.includes(".git")) return "inside-git-dir";
  if (isMountPoint(root)) return "mount-point";
  if (home && isInside(home, root)) {
    const relative = path.relative(home, root);
    const first = relative.split(path.sep)[0];
    if (HOME_DENY_DIRS.includes(first)) return "deny-listed";
    if (relative === ".pi" || relative.startsWith(`.pi${path.sep}`)) return "deny-listed";
  }
  if (path.sep === "/") {
    for (const deny of denyPaths) {
      if (root === deny || root.startsWith(`${deny}/`)) return "deny-listed";
    }
  }
  return null;
}

function trackedFileCount(root, options = {}) {
  const result = runGit(root, ["ls-files", "-z"], { ...options, maxBuffer: TRACKED_LIST_MAX_BUFFER });
  if (result.error?.code === "ENOBUFS") return { count: Number.MAX_SAFE_INTEGER, overflow: true };
  if (!result.ok) return { count: 0, overflow: false, error: result.stderr.trim() || `git ls-files exited ${result.status}` };
  return { count: result.stdout.split("\0").filter(Boolean).length, overflow: false };
}

function indexState(root) {
  const directory = path.join(root, ".codegraph");
  const database = path.join(directory, "codegraph.db");
  if (!fs.existsSync(database)) return { initialized: false, path: directory, database, bytes: 0 };
  let bytes = 0;
  try { bytes = fs.statSync(database).size; } catch {}
  return { initialized: true, path: directory, database, bytes };
}

/**
 * Decide whether automatic CodeGraph work may target this directory.
 *
 * `eligible` is true only for an ordinary Git working tree that is not a home
 * directory, document folder, mount point, filesystem root, bare repository, or
 * `.git` directory, and whose index would stay within the configured ceilings.
 */
function assessEligibility(cwd = process.cwd(), options = {}) {
  const home = (() => {
    const value = options.home || os.homedir();
    try { return fs.realpathSync(value); } catch { return path.resolve(value); }
  })();
  const limits = {
    maxFiles: Number.isFinite(Number(options.maxFiles)) ? Number(options.maxFiles) : DEFAULT_MAX_FILES,
    maxDbBytes: Number.isFinite(Number(options.maxDbBytes)) ? Number(options.maxDbBytes) : DEFAULT_MAX_DB_BYTES,
  };
  const binary = executableInfo(options.bin || process.env.PI_CODEGRAPH_BIN || "codegraph", options.env || process.env);
  const result = {
    cwd: path.resolve(cwd),
    home,
    root: null,
    eligible: false,
    reason: "no-git-repo",
    initialized: false,
    trackedFiles: 0,
    indexBytes: 0,
    projectedBytes: 0,
    limits,
    binary,
  };
  if (options.enabled === false) return { ...result, reason: "disabled" };
  const repository = gitRepository(result.cwd, options);
  if (!repository.ok) return { ...result, reason: repository.reason };
  const root = repository.root;
  result.root = root;
  const denied = denyReason(root, home, options.denyPaths || ABSOLUTE_DENY_PATHS);
  if (denied) return { ...result, reason: denied };
  if (!binary.found) return { ...result, reason: "binary-missing" };
  const tracked = trackedFileCount(root, options);
  result.trackedFiles = tracked.count;
  const index = indexState(root);
  result.initialized = index.initialized;
  result.indexBytes = index.bytes;
  result.projectedBytes = index.initialized ? index.bytes : tracked.count * PROJECTED_BYTES_PER_FILE;
  if (tracked.count > limits.maxFiles) return { ...result, reason: "too-large" };
  if (result.projectedBytes > limits.maxDbBytes) return { ...result, reason: "too-large" };
  return { ...result, eligible: true, reason: index.initialized ? "already-initialized" : "ok" };
}

/** Registered worktrees of a repository, with existence, for orphan reporting. */
function worktreeEntries(root, options = {}) {
  const result = runGit(root, ["worktree", "list", "--porcelain", "-z"], options);
  if (!result.ok) return [];
  const entries = [];
  for (const record of result.stdout.split("\0")) {
    if (!record.startsWith("worktree ")) continue;
    const worktree = record.slice("worktree ".length);
    entries.push({ path: worktree, exists: fs.existsSync(worktree) });
  }
  return entries;
}

/**
 * `.codegraph/` directories under `.worktrees/` that no longer back a live
 * worktree. Reporting only: nothing is removed here.
 */
function pruneCandidates(root, options = {}) {
  const worktreeRoot = path.join(root, ".worktrees");
  if (!fs.existsSync(worktreeRoot)) return [];
  const registered = new Set(worktreeEntries(root, options).map((entry) => entry.path));
  const candidates = [];
  let entries;
  try { entries = fs.readdirSync(worktreeRoot, { withFileTypes: true }); } catch { return []; }
  for (const entry of entries) {
    if (!entry.isDirectory() && !entry.isSymbolicLink()) continue;
    const directory = path.join(worktreeRoot, entry.name);
    const index = indexState(directory);
    if (!index.initialized) continue;
    const registeredHere = registered.has(directory) || registered.has(physicalPath(directory));
    const live = fs.existsSync(path.join(directory, ".git"));
    if (registeredHere && live) continue;
    candidates.push({ path: index.path, worktree: directory, databaseBytes: index.bytes, reason: live ? "unregistered-worktree" : "missing-worktree" });
  }
  return candidates.sort((a, b) => a.path.localeCompare(b.path));
}

module.exports = {
  ABSOLUTE_DENY_PATHS,
  DEFAULT_MAX_DB_BYTES,
  DEFAULT_MAX_FILES,
  HOME_DENY_DIRS,
  PROJECTED_BYTES_PER_FILE,
  assessEligibility,
  denyReason,
  executableInfo,
  gitRepository,
  indexState,
  isMountPoint,
  pruneCandidates,
  trackedFileCount,
  worktreeEntries,
};
