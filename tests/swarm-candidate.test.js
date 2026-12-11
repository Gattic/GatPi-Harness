"use strict";

/**
 * Production integrated-candidate path in a run worktree: an editing run owns a
 * Git worktree created from the session checkout's HEAD. A real isolated
 * workspace leased from that worktree builds one composite patch from an
 * immutable producer capture, and the verified patch service applies it to the
 * run worktree, rolling back on a failed post-apply check. The session
 * checkout is never written, so a concurrent edit there does not make the
 * apply stale.
 *
 * Swarm workspaces are unrestricted, so .pi/ source and secret-named files a
 * producer changed travel through the candidate, while an ordinary (protected)
 * subagent transfer still refuses that candidate.
 */

const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const { execFileSync } = require("node:child_process");
const { SubagentWorkspaceManager, repositoryFingerprint } = require("../src/subagent-workspaces");
const { SubagentPatchService } = require("../src/subagent-patches");
const { SwarmCandidateBuilder } = require("../src/swarm-candidate");
const { createRunWorktree } = require("../src/swarm-worktree");
const { tmpFixture } = require("./helpers/tmp-fixture");

function git(cwd, args, input) {
  return execFileSync("git", args, { cwd, input, encoding: "utf8", env: { ...process.env, GIT_AUTHOR_NAME: "Pi Test", GIT_AUTHOR_EMAIL: "pi@example.invalid", GIT_COMMITTER_NAME: "Pi Test", GIT_COMMITTER_EMAIL: "pi@example.invalid" } }).trim();
}

function repo() {
  const cwd = fs.realpathSync(tmpFixture("pi-swarm-candidate-"));
  git(cwd, ["init", "-q", "-b", "main"]);
  fs.writeFileSync(path.join(cwd, "tracked.txt"), "base\n");
  fs.writeFileSync(path.join(cwd, ".gitignore"), ".pi/*\n!.pi/extensions/\n");
  fs.mkdirSync(path.join(cwd, ".pi", "extensions"), { recursive: true });
  fs.writeFileSync(path.join(cwd, ".pi", "extensions", "tool.ts"), "base\n");
  git(cwd, ["add", "."]);
  git(cwd, ["commit", "-qm", "base"]);
  return cwd;
}

(async () => {
  const cwd = repo();
  fs.writeFileSync(path.join(cwd, "tracked.txt"), "dirty session\n");
  // Pi's own session state, written under the .pi/ of the directory a tool ran
  // in before any workspace made it ignored.
  fs.mkdirSync(path.join(cwd, "tools", ".pi", "traces"), { recursive: true });
  fs.writeFileSync(path.join(cwd, "tools", ".pi", "traces", "session.jsonl"), "{}\n");
  const statusBefore = git(cwd, ["status", "--porcelain", "--untracked-files=all"]);
  assert.match(statusBefore, /\?\? tools\/\.pi\/traces\/session\.jsonl/);

  // ---- The run worktree --------------------------------------------------------
  const worktree = createRunWorktree({ cwd, runId: "swarm_0123456789abcdef", task: "Owned change: add owned.txt!" });
  assert.equal(worktree.root, path.join(cwd, ".worktrees", "swarm-0123456789abcdef"));
  assert.equal(worktree.branch, "swarm/owned-change-add-owned-txt-0123456789abcdef");
  assert.equal(worktree.baseRevision, git(cwd, ["rev-parse", "HEAD"]));
  assert.equal(worktree.uncommittedPaths, 1, "the reply names the session's own uncommitted change, not Pi's runtime state");
  assert.equal(git(cwd, ["check-ignore", ".worktrees/swarm-0123456789abcdef"]), ".worktrees/swarm-0123456789abcdef", "the worktree container is ignored");
  assert.match(fs.readFileSync(git(cwd, ["rev-parse", "--path-format=absolute", "--git-path", "info/exclude"]), "utf8"), /^\.worktrees\/$/m);
  assert.equal(git(cwd, ["status", "--porcelain", "--untracked-files=all"]), statusBefore.split("\n").filter((line) => !line.includes(".pi/")).join("\n"), "creating the run worktree changes nothing in the session checkout but ignoring Pi's runtime state");
  assert.equal(fs.readFileSync(path.join(worktree.root, "tracked.txt"), "utf8"), "base\n", "the run worktree starts from HEAD, not the session's uncommitted change");
  assert.equal(git(worktree.root, ["rev-parse", "--abbrev-ref", "HEAD"]), worktree.branch);

  // ---- A producer and the composite candidate, leased from the run worktree ----
  const rootDir = path.join(cwd, ".pi", "subagents", "workspaces");
  const workspaces = new SubagentWorkspaceManager({ cwd: worktree.root, rootDir });
  const producer = workspaces.acquire({ subagentId: "sub_producer", parentSessionId: "session", task: "owned change", pathPolicy: "unrestricted" });
  fs.writeFileSync(path.join(producer.cwd, "owned.txt"), "candidate content\n");
  fs.writeFileSync(path.join(producer.cwd, ".pi", "extensions", "tool.ts"), "candidate tool\n");
  fs.writeFileSync(path.join(producer.cwd, "api-token.json"), "{}\n");
  const producerCapture = workspaces.capture(producer, { status: "succeeded" });
  assert.equal(producerCapture.parentRoot, worktree.root);

  const builder = new SwarmCandidateBuilder({ rootDir });
  const candidate = await builder.build({ runId: "swarm_candidate_test", root: worktree.root, parentSessionId: "session", task: "owned change", artifacts: [producerCapture] });
  const changed = [".pi/extensions/tool.ts", "api-token.json", "owned.txt"];
  assert.deepEqual(candidate.changedPaths.map((entry) => entry.path), changed, "the composite patch contains only the selected change");
  assert.equal(candidate.pathPolicy, "unrestricted");
  assert.equal(candidate.parentRoot, worktree.root);
  // One producer's composite is that producer's exact patch. It must still seed
  // the verifier's workspace the way the swarm executor does, not read as its own ancestor.
  assert.equal(candidate.patchHash, producerCapture.patchHash);
  assert.deepEqual(candidate.includedPatchHashes, [], "a composite identical to its only seed does not list itself");
  const verifierLease = workspaces.acquire({ subagentId: "sub_verifier", parentSessionId: "session", task: "verify candidate", seedPatches: [{ patchFile: candidate.patchFile, patchHash: candidate.patchHash }], pathPolicy: "unrestricted" });
  assert.equal(fs.readFileSync(path.join(verifierLease.cwd, ".pi", "extensions", "tool.ts"), "utf8"), "candidate tool\n", "the verifier inspects the candidate's content");
  workspaces.release(verifierLease, { remove: true });

  // ---- The operator keeps working in the session checkout during the run -------
  fs.writeFileSync(path.join(cwd, "tracked.txt"), "edited during the run\n");
  fs.writeFileSync(path.join(cwd, "notes.md"), "new session file\n");
  const sessionDuring = repositoryFingerprint(cwd);

  // ---- Apply to the run worktree -----------------------------------------------
  assert.throws(() => new SubagentPatchService({ cwd: worktree.root }).preview(candidate), (error) => error.code === "SUBAGENT_PATCH_FORBIDDEN_PATH", "an ordinary subagent transfer keeps refusing .pi/ and secret-named paths");
  assert.throws(() => new SubagentPatchService({ cwd, pathPolicy: "unrestricted" }).preview(candidate), (error) => error.code === "SUBAGENT_PATCH_WRONG_PARENT", "the candidate cannot be applied to the session checkout");
  const patches = new SubagentPatchService({ cwd: worktree.root, pathPolicy: "unrestricted" });
  const preview = patches.preview(candidate);
  assert.equal(preview.explicitApplyRequired, true);
  await assert.rejects(patches.apply(preview, { explicit: false }), /explicit parent action/);
  await assert.rejects(patches.apply(preview, { explicit: true, verify: async () => ({ status: "failed", evidence: [{ kind: "post-apply", detail: "synthetic failure" }] }) }), /did not pass required verification/);
  assert.equal(fs.existsSync(path.join(worktree.root, "owned.txt")), false, "a failed post-apply check restores the run worktree");
  assert.equal(fs.readFileSync(path.join(worktree.root, ".pi", "extensions", "tool.ts"), "utf8"), "base\n");

  let testedIn = null;
  const applied = await patches.apply(preview, { explicit: true, verify: async ({ cwd: testCwd }) => { testedIn = testCwd; return { status: "passed", evidence: [{ kind: "candidate", candidateDigest: "synthetic" }] }; } });
  assert.equal(applied.applied, true, "a concurrent edit to the session checkout does not make the apply stale");
  assert.equal(testedIn, worktree.root, "the post-apply tests run in the run worktree");
  assert.equal(fs.readFileSync(path.join(worktree.root, "owned.txt"), "utf8"), "candidate content\n");
  assert.equal(fs.readFileSync(path.join(worktree.root, ".pi", "extensions", "tool.ts"), "utf8"), "candidate tool\n");
  assert.equal(fs.readFileSync(path.join(worktree.root, "api-token.json"), "utf8"), "{}\n");
  assert.match(git(worktree.root, ["status", "--porcelain"]), /owned\.txt/, "the applied candidate stays uncommitted in the run worktree");
  assert.deepEqual(repositoryFingerprint(cwd), sessionDuring, "the session checkout is untouched by the build, the apply and the tests");
  assert.equal(fs.existsSync(path.join(cwd, "owned.txt")), false);
  assert.equal(fs.readFileSync(path.join(cwd, "tracked.txt"), "utf8"), "edited during the run\n");
  console.log("production swarm candidate tests passed");
})().catch((error) => {
  console.error(error);
  process.exitCode = 1;
});
