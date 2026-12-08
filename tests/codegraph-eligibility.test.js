#!/usr/bin/env node
"use strict";

const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const { spawnSync } = require("node:child_process");
const { CAPABILITIES, skipFile } = require("./helpers/capabilities");
const { writeFakeExecutable } = require("./helpers/fake-executable");
const { tmpFixture } = require("./helpers/tmp-fixture");

if (!CAPABILITIES.fakeExecutables) skipFile("codegraph eligibility tests", "single-executable build");

const {
  assessEligibility,
  denyReason,
  gitRepository,
  isMountPoint,
  pruneCandidates,
  trackedFileCount,
} = require("../src/codegraph-eligibility.js");

const sandbox = tmpFixture("pi-codegraph-eligibility-");
const invoked = path.join(sandbox, "codegraph-invoked.log");
const fake = writeFakeExecutable(path.join(sandbox, "bin", "codegraph"), `
require("node:fs").appendFileSync(${JSON.stringify(invoked)}, process.argv.slice(2).join(" ") + "\\n");
console.log("initialized");
`);
const home = path.join(sandbox, "home");
const options = { bin: fake, home, denyPaths: [] };

function git(cwd, ...args) {
  const result = spawnSync("git", args, { cwd, encoding: "utf8", env: { ...process.env, GIT_OPTIONAL_LOCKS: "0" } });
  assert.equal(result.status, 0, `git ${args.join(" ")} failed: ${result.stderr}`);
  return result.stdout.trim();
}
function makeRepo(directory, files = { "src/foo.js": "module.exports = 1;\n" }) {
  fs.mkdirSync(directory, { recursive: true });
  for (const [file, content] of Object.entries(files)) {
    fs.mkdirSync(path.dirname(path.join(directory, file)), { recursive: true });
    fs.writeFileSync(path.join(directory, file), content);
  }
  git(directory, "init", "-q");
  git(directory, "config", "user.email", "fixture@example.invalid");
  git(directory, "config", "user.name", "Fixture");
  git(directory, "add", ".");
  git(directory, "commit", "-qm", "fixture");
  return directory;
}

const repo = makeRepo(path.join(sandbox, "repo"));
const nested = path.join(repo, "src");
const plain = path.join(sandbox, "plain");
fs.mkdirSync(plain, { recursive: true });
fs.writeFileSync(path.join(plain, "notes.md"), "# notes\n");
const homeRepo = makeRepo(path.join(home));
const documentsRepo = makeRepo(path.join(home, "Documents", "project"));
const bare = path.join(sandbox, "bare.git");
git(sandbox, "init", "--bare", "-q", bare);

// A directory that is not a Git working tree is never eligible.
const notARepo = assessEligibility(plain, options);
assert.equal(notARepo.eligible, false);
assert.equal(notARepo.reason, "no-git-repo");

// A session opened in a subdirectory indexes the repository root, never the subdirectory.
const fromNested = assessEligibility(nested, options);
assert.equal(fromNested.eligible, true);
assert.equal(fromNested.reason, "ok");
assert.equal(fromNested.root, fs.realpathSync(repo));
assert.equal(fromNested.initialized, false);
assert.equal(fromNested.trackedFiles, 1);

// Home and document folders are refused even when they are Git repositories.
assert.equal(assessEligibility(homeRepo, options).reason, "home-directory");
assert.equal(assessEligibility(documentsRepo, options).reason, "deny-listed");
assert.equal(assessEligibility(path.join(home, ".pi", "state"), options).reason, "no-git-repo");
assert.equal(denyReason("/", home), "filesystem-root");
assert.equal(denyReason(path.join(repo, ".git", "modules", "x"), home), "inside-git-dir");
assert.equal(denyReason(path.join(sandbox, "repo"), home, ["/tmp"]), "deny-listed");

// The default deny list covers the temporary directory, so fixtures must opt out explicitly.
assert.equal(assessEligibility(repo, { bin: fake, home }).reason, "deny-listed");

// Bare repositories have no working tree to index.
const bareAssessment = assessEligibility(bare, options);
assert.equal(bareAssessment.eligible, false);
assert.equal(bareAssessment.reason, "bare-repository");
assert.equal(gitRepository(bare, options).reason, "bare-repository");

// Missing binary, disabled extension, and size ceilings all refuse before any CLI call.
assert.equal(assessEligibility(repo, { ...options, bin: path.join(sandbox, "missing-codegraph") }).reason, "binary-missing");
assert.equal(assessEligibility(repo, { ...options, enabled: false }).reason, "disabled");
assert.equal(assessEligibility(repo, { ...options, maxFiles: 0 }).reason, "too-large");
assert.equal(assessEligibility(repo, { ...options, maxDbBytes: 1024 }).reason, "too-large");

// An existing index is reported, and is not rebuilt.
fs.mkdirSync(path.join(repo, ".codegraph"), { recursive: true });
fs.writeFileSync(path.join(repo, ".codegraph", "codegraph.db"), "fixture index\n");
const initialized = assessEligibility(nested, options);
assert.equal(initialized.eligible, true);
assert.equal(initialized.reason, "already-initialized");
assert.equal(initialized.initialized, true);
assert.equal(initialized.indexBytes, fs.statSync(path.join(repo, ".codegraph", "codegraph.db")).size);
assert.equal(assessEligibility(repo, { ...options, maxDbBytes: 1 }).reason, "too-large");

// Linked worktrees are their own working tree, matching the adapter's project root.
const worktree = path.join(repo, ".worktrees", "linked");
git(repo, "worktree", "add", "--detach", worktree, "HEAD");
const worktreeAssessment = assessEligibility(worktree, options);
assert.equal(worktreeAssessment.eligible, true);
assert.equal(worktreeAssessment.root, fs.realpathSync(worktree));
assert.equal(worktreeAssessment.initialized, false);

assert.equal(trackedFileCount(repo, options).count, 1);
if (process.platform === "linux") assert.equal(isMountPoint("/"), true);

// Orphan reporting: a removed worktree keeps its index; a live one does not report.
const gone = path.join(repo, ".worktrees", "gone");
fs.mkdirSync(path.join(gone, ".codegraph"), { recursive: true });
fs.writeFileSync(path.join(gone, ".codegraph", "codegraph.db"), "orphan index\n");
fs.mkdirSync(path.join(worktree, ".codegraph"), { recursive: true });
fs.writeFileSync(path.join(worktree, ".codegraph", "codegraph.db"), "live index\n");
const candidates = pruneCandidates(repo, options);
assert.deepEqual(candidates.map((entry) => entry.worktree), [gone]);
assert.equal(candidates[0].reason, "missing-worktree");
assert.equal(candidates[0].databaseBytes, fs.statSync(path.join(gone, ".codegraph", "codegraph.db")).size);
assert(fs.existsSync(path.join(gone, ".codegraph", "codegraph.db")), "reporting must not delete anything");

// Eligibility is a pure decision: it never invokes the CodeGraph CLI.
assert.equal(fs.existsSync(invoked), false, "eligibility must not run codegraph");

console.log("codegraph eligibility checks passed");
