"use strict";

/**
 * The Git worktree an editing swarm run owns.
 *
 * An editing run works, applies its verified candidate and runs its tests in
 * `<project>/.worktrees/swarm-<id>` on its own branch `swarm/<slug>-<id>`,
 * created from the session checkout's HEAD. The session checkout is never
 * written, so edits made there during a long run cannot make the apply stale,
 * and the run's builds do not touch the checkout's build directories. The
 * applied result stays uncommitted in the run worktree for review; committing,
 * merging and removing the worktree are the operator's actions.
 */

const fs = require("node:fs");
const path = require("node:path");
const { execFileSync } = require("node:child_process");
const { repositoryRoot, ensurePiIgnored } = require("./subagent-workspaces");

const WORKTREE_CONTAINER = ".worktrees";

function worktreeError(code, message) {
  return Object.assign(new Error(message), { code });
}

function git(cwd, args) {
  try {
    return execFileSync("git", args, { cwd, encoding: "utf8", stdio: ["ignore", "pipe", "pipe"], maxBuffer: 64 * 1024 * 1024 });
  } catch (error) {
    throw worktreeError("SWARM_WORKTREE_GIT_FAILED", `git ${args.join(" ")} failed: ${String(error?.stderr || error?.message || error).trim()}`);
  }
}

function ignored(projectDir, relative) {
  try {
    execFileSync("git", ["check-ignore", "-q", "--", relative], { cwd: projectDir, stdio: "ignore" });
    return true;
  } catch {
    return false;
  }
}

/** A branch-safe slug of the task: lower case, dashes, at most 40 characters. */
function taskSlug(task) {
  return String(task || "").toLowerCase().replace(/[^a-z0-9]+/g, "-").slice(0, 40).replace(/^-+|-+$/g, "") || "run";
}

/**
 * Make sure `.worktrees/` is ignored by the checkout, so run worktrees never
 * appear in its status. When no ignore rule covers it, the rule goes into Git's
 * local exclude file, whose existing lines are kept.
 */
function ensureContainerIgnored(projectDir, name) {
  const relative = `${WORKTREE_CONTAINER}/${name}`;
  if (ignored(projectDir, relative)) return;
  const exclude = git(projectDir, ["rev-parse", "--path-format=absolute", "--git-path", "info/exclude"]).trim();
  fs.mkdirSync(path.dirname(exclude), { recursive: true });
  const current = fs.existsSync(exclude) ? fs.readFileSync(exclude, "utf8") : "";
  fs.appendFileSync(exclude, `${current && !current.endsWith("\n") ? "\n" : ""}${WORKTREE_CONTAINER}/\n`);
  if (!ignored(projectDir, relative)) throw worktreeError("SWARM_WORKTREE_NOT_IGNORED", `${relative} is still not ignored after adding ${WORKTREE_CONTAINER}/ to ${exclude}`);
}

/**
 * Create the run's worktree from the session checkout's HEAD. Returns its root,
 * branch and base revision, and how many uncommitted paths of the session
 * checkout it does not include. Pi's own runtime state is ignored first, so the
 * count names only the operator's changes.
 */
function createRunWorktree({ cwd, runId, task }) {
  const projectDir = fs.realpathSync(cwd);
  const repository = repositoryRoot(projectDir);
  if (!repository) throw worktreeError("SWARM_WORKTREE_GIT_REQUIRED", `an editing swarm run requires a Git repository: ${projectDir}`);
  ensurePiIgnored(repository);
  const id = String(runId).replace(/^swarm_/, "");
  const name = `swarm-${id}`;
  ensureContainerIgnored(projectDir, name);
  const root = path.join(projectDir, WORKTREE_CONTAINER, name);
  const branch = `swarm/${taskSlug(task)}-${id}`;
  const baseRevision = git(projectDir, ["rev-parse", "HEAD"]).trim();
  git(projectDir, ["worktree", "add", "-q", "-b", branch, root, baseRevision]);
  const uncommittedPaths = git(projectDir, ["status", "--porcelain=v1", "-z", "--no-renames", "--untracked-files=all"]).split("\0").filter(Boolean).length;
  return { root: fs.realpathSync(root), branch, baseRevision, uncommittedPaths };
}

module.exports = { WORKTREE_CONTAINER, createRunWorktree, taskSlug };
