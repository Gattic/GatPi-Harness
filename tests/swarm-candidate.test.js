"use strict";

/**
 * Production integrated-candidate path: a real isolated workspace builds one
 * composite patch from an immutable producer capture, the parent stays dirty and
 * untouched until explicit apply, and a failed post-apply check rolls back.
 */

const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const { execFileSync } = require("node:child_process");
const { SubagentWorkspaceManager, repositoryFingerprint } = require("../src/subagent-workspaces");
const { SubagentPatchService } = require("../src/subagent-patches");
const { SwarmCandidateBuilder } = require("../src/swarm-candidate");
const { tmpFixture } = require("./helpers/tmp-fixture");

function git(cwd, args, input) {
  return execFileSync("git", args, { cwd, input, encoding: "utf8", env: { ...process.env, GIT_AUTHOR_NAME: "Pi Test", GIT_AUTHOR_EMAIL: "pi@example.invalid", GIT_COMMITTER_NAME: "Pi Test", GIT_COMMITTER_EMAIL: "pi@example.invalid" } }).trim();
}

function repo() {
  const cwd = tmpFixture("pi-swarm-candidate-");
  git(cwd, ["init", "-q"]);
  fs.writeFileSync(path.join(cwd, "tracked.txt"), "base\n");
  git(cwd, ["add", "."]);
  git(cwd, ["commit", "-qm", "base"]);
  return cwd;
}

(async () => {
  const cwd = repo();
  fs.writeFileSync(path.join(cwd, "tracked.txt"), "dirty parent\n");
  const before = repositoryFingerprint(cwd);
  const workspaces = new SubagentWorkspaceManager({ cwd });
  const producer = workspaces.acquire({ subagentId: "sub_producer", parentSessionId: "session", task: "owned change" });
  fs.writeFileSync(path.join(producer.cwd, "owned.txt"), "candidate content\n");
  const producerCapture = workspaces.capture(producer, { status: "succeeded" });
  assert.deepEqual(repositoryFingerprint(cwd), before, "producer capture leaves the parent unchanged");

  const builder = new SwarmCandidateBuilder({ cwd, workspaces });
  const candidate = await builder.build({ runId: "swarm_candidate_test", parentSessionId: "session", task: "owned change", artifacts: [producerCapture] });
  assert.deepEqual(candidate.changedPaths.map((entry) => entry.path), ["owned.txt"], "the composite patch contains only the selected change, not the inherited dirty baseline");
  assert.deepEqual(repositoryFingerprint(cwd), before, "building the candidate leaves the parent unchanged");
  assert.equal(fs.readFileSync(path.join(cwd, "tracked.txt"), "utf8"), "dirty parent\n");

  const patches = new SubagentPatchService({ cwd });
  const preview = patches.preview(candidate);
  assert.equal(preview.explicitApplyRequired, true);
  await assert.rejects(patches.apply(preview, { explicit: false }), /explicit parent action/);
  await assert.rejects(patches.apply(preview, { explicit: true, verify: async () => ({ status: "failed", evidence: [{ kind: "post-apply", detail: "synthetic failure" }] }) }), /did not pass required verification/);
  assert.equal(fs.existsSync(path.join(cwd, "owned.txt")), false, "a failed post-apply check restores the touched parent bytes");
  assert.equal(fs.readFileSync(path.join(cwd, "tracked.txt"), "utf8"), "dirty parent\n", "rollback preserves the pre-existing dirty parent change");

  const applied = await patches.apply(preview, { explicit: true, verify: async () => ({ status: "passed", evidence: [{ kind: "candidate", candidateDigest: "synthetic" }] }) });
  assert.equal(applied.applied, true);
  assert.equal(fs.readFileSync(path.join(cwd, "owned.txt"), "utf8"), "candidate content\n");
  assert.equal(fs.readFileSync(path.join(cwd, "tracked.txt"), "utf8"), "dirty parent\n", "the inherited dirty change is not overwritten by the candidate");
  console.log("production swarm candidate tests passed");
})().catch((error) => {
  console.error(error);
  process.exitCode = 1;
});
