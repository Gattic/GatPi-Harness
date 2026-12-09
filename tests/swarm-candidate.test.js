"use strict";

/**
 * Production integrated-candidate path: a real isolated workspace builds one
 * composite patch from an immutable producer capture, the parent stays dirty and
 * untouched until explicit apply, and a failed post-apply check rolls back.
 *
 * Swarm workspaces are unrestricted, so .pi/ source and secret-named files a
 * producer changed travel through the candidate to the parent, while an
 * ordinary (protected) subagent transfer still refuses that candidate.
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
  fs.writeFileSync(path.join(cwd, ".gitignore"), ".pi/*\n!.pi/extensions/\n");
  fs.mkdirSync(path.join(cwd, ".pi", "extensions"), { recursive: true });
  fs.writeFileSync(path.join(cwd, ".pi", "extensions", "tool.ts"), "base\n");
  git(cwd, ["add", "."]);
  git(cwd, ["commit", "-qm", "base"]);
  return cwd;
}

(async () => {
  const cwd = repo();
  fs.writeFileSync(path.join(cwd, "tracked.txt"), "dirty parent\n");
  const before = repositoryFingerprint(cwd);
  const workspaces = new SubagentWorkspaceManager({ cwd });
  const producer = workspaces.acquire({ subagentId: "sub_producer", parentSessionId: "session", task: "owned change", pathPolicy: "unrestricted" });
  fs.writeFileSync(path.join(producer.cwd, "owned.txt"), "candidate content\n");
  fs.writeFileSync(path.join(producer.cwd, ".pi", "extensions", "tool.ts"), "candidate tool\n");
  fs.writeFileSync(path.join(producer.cwd, "api-token.json"), "{}\n");
  const producerCapture = workspaces.capture(producer, { status: "succeeded" });
  assert.deepEqual(repositoryFingerprint(cwd), before, "producer capture leaves the parent unchanged");

  const builder = new SwarmCandidateBuilder({ cwd, workspaces });
  const candidate = await builder.build({ runId: "swarm_candidate_test", parentSessionId: "session", task: "owned change", artifacts: [producerCapture] });
  const changed = [".pi/extensions/tool.ts", "api-token.json", "owned.txt"];
  assert.deepEqual(candidate.changedPaths.map((entry) => entry.path), changed, "the composite patch contains only the selected change, not the inherited dirty baseline");
  assert.equal(candidate.pathPolicy, "unrestricted");
  // One producer's composite is that producer's exact patch. It must still seed
  // the verifier's workspace the way the swarm executor does, not read as its own ancestor.
  assert.equal(candidate.patchHash, producerCapture.patchHash);
  assert.deepEqual(candidate.includedPatchHashes, [], "a composite identical to its only seed does not list itself");
  const verifierLease = workspaces.acquire({ subagentId: "sub_verifier", parentSessionId: "session", task: "verify candidate", seedPatches: [{ patchFile: candidate.patchFile, patchHash: candidate.patchHash }], pathPolicy: "unrestricted" });
  assert.equal(fs.readFileSync(path.join(verifierLease.cwd, ".pi", "extensions", "tool.ts"), "utf8"), "candidate tool\n", "the verifier inspects the candidate's content");
  workspaces.release(verifierLease, { remove: true });
  assert.deepEqual(repositoryFingerprint(cwd), before, "building the candidate leaves the parent unchanged");
  assert.equal(fs.readFileSync(path.join(cwd, "tracked.txt"), "utf8"), "dirty parent\n");

  assert.throws(() => new SubagentPatchService({ cwd }).preview(candidate), (error) => error.code === "SUBAGENT_PATCH_FORBIDDEN_PATH", "an ordinary subagent transfer keeps refusing .pi/ and secret-named paths");
  const patches = new SubagentPatchService({ cwd, pathPolicy: "unrestricted" });
  const preview = patches.preview(candidate);
  assert.equal(preview.explicitApplyRequired, true);
  await assert.rejects(patches.apply(preview, { explicit: false }), /explicit parent action/);
  await assert.rejects(patches.apply(preview, { explicit: true, verify: async () => ({ status: "failed", evidence: [{ kind: "post-apply", detail: "synthetic failure" }] }) }), /did not pass required verification/);
  assert.equal(fs.existsSync(path.join(cwd, "owned.txt")), false, "a failed post-apply check restores the touched parent bytes");
  assert.equal(fs.readFileSync(path.join(cwd, ".pi", "extensions", "tool.ts"), "utf8"), "base\n");
  assert.equal(fs.readFileSync(path.join(cwd, "tracked.txt"), "utf8"), "dirty parent\n", "rollback preserves the pre-existing dirty parent change");

  const applied = await patches.apply(preview, { explicit: true, verify: async () => ({ status: "passed", evidence: [{ kind: "candidate", candidateDigest: "synthetic" }] }) });
  assert.equal(applied.applied, true);
  assert.equal(fs.readFileSync(path.join(cwd, "owned.txt"), "utf8"), "candidate content\n");
  assert.equal(fs.readFileSync(path.join(cwd, ".pi", "extensions", "tool.ts"), "utf8"), "candidate tool\n");
  assert.equal(fs.readFileSync(path.join(cwd, "api-token.json"), "utf8"), "{}\n");
  assert.equal(fs.readFileSync(path.join(cwd, "tracked.txt"), "utf8"), "dirty parent\n", "the inherited dirty change is not overwritten by the candidate");
  console.log("production swarm candidate tests passed");
})().catch((error) => {
  console.error(error);
  process.exitCode = 1;
});
