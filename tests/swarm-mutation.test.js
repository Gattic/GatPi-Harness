"use strict";

/**
 * Governed mutation tests. These exercise the real runtime, journal, reducer,
 * scheduler and role contracts with a deterministic executor, a fake integrated
 * candidate builder and a fake verified patch service. No provider or parent
 * write is involved; the production builder/patch path is covered separately by
 * the existing subagent workspace and patch tests.
 */

const assert = require("node:assert/strict");
const { MUTATION_ROLES, makeService } = require("./helpers/swarm-fixture");
const { tmpFixture } = require("./helpers/tmp-fixture");
const { sha256 } = require("../src/swarm-contracts");

const BASE = "b".repeat(64);
const REV = "a".repeat(40);
const CANDIDATE_TREE = "e".repeat(64);
const CANDIDATE_PATCH = "c".repeat(64);

function mutationInput(overrides = {}) {
  return {
    task: "Implement one governed change",
    title: "Governed change",
    mutation: "isolated",
    planApproved: true,
    bindRoadmap: true,
    members: [
      { handle: "coder", roleId: "coder", brief: "Implement only the owned paths in the isolated workspace" },
      { handle: "reviewer", roleId: "patch-reviewer", brief: "Independently verify the integrated candidate" },
    ],
    tasks: [
      { taskId: "task_code", ownerHandle: "coder", scope: "Change src/owned.js", acceptanceCriteria: ["Patch captured"], expectedArtifacts: ["proposed_patch"], ownedPaths: ["src/owned.js"] },
      { taskId: "task_verify", ownerHandle: "reviewer", scope: "Verify the integrated candidate", acceptanceCriteria: ["Candidate passes checks"], expectedArtifacts: ["verification_receipt"], dependencies: ["task_code"] },
    ],
    ...overrides,
  };
}

function patchFor(task, { path = "src/owned.js", patchHash = CANDIDATE_PATCH, base = BASE, parentRevision = REV, afterHash = "d".repeat(64) } = {}) {
  return {
    artifactId: `artifact_${task.taskId}_r${task.revision}_patch`,
    type: "proposed_patch",
    taskId: task.taskId,
    revision: task.revision,
    baseFingerprint: base,
    changedPaths: [{ path, beforeHash: null, afterHash }],
    artifact: {
      patchHash,
      patchBytes: 123,
      patchFile: `/tmp/${task.taskId}.patch`,
      candidateFileHash: CANDIDATE_TREE,
      parentRevision,
      parentStatusFingerprint: { root: "/repo", head: parentRevision, statusHash: base, fileHash: "f".repeat(64), treeHash: CANDIDATE_TREE, files: 1, truncated: false },
      workspacePath: `/tmp/workspaces/${task.taskId}`,
      workspaceCwd: `/tmp/workspaces/${task.taskId}/tree`,
      subagentId: `sub_${task.taskId}`,
      changedPaths: [{ path, beforeHash: null, afterHash, bytes: 10, type: "file" }],
    },
  };
}

function fakeCandidateBuilder({ fail = null } = {}) {
  const calls = [];
  return {
    calls,
    async build({ runId, artifacts }) {
      calls.push({ runId, artifacts });
      if (fail) throw fail;
      const changedPaths = artifacts.flatMap((artifact) => artifact.changedPaths).map((entry) => ({ path: entry.path, beforeHash: entry.beforeHash, afterHash: entry.afterHash }));
      const first = artifacts[0];
      return {
        schemaVersion: 2,
        candidateFileHash: CANDIDATE_TREE,
        subagentId: `candidate_${runId}`,
        parentRoot: first.parentStatusFingerprint.root,
        parentRevision: first.parentRevision,
        parentStatusFingerprint: first.parentStatusFingerprint,
        workspacePath: `/tmp/candidates/${runId}`,
        workspaceCwd: `/tmp/candidates/${runId}/tree`,
        patchFile: `/tmp/candidates/${runId}/changes.patch`,
        patchHash: CANDIDATE_PATCH,
        patchBytes: 456,
        changedPaths,
        status: "succeeded",
        retained: true,
      };
    },
  };
}

function fakePatchService({ previewError = null, applyError = null } = {}) {
  const previews = [];
  const applies = [];
  return {
    previews,
    applies,
    preview(capture) {
      previews.push(capture);
      if (previewError) throw previewError;
      return { id: "preview_m3", status: "ready", explicitApplyRequired: true, candidateFileHash: capture.candidateFileHash, patchHash: capture.patchHash, patchBytes: capture.patchBytes, changedPaths: capture.changedPaths };
    },
    async apply(preview, { explicit, verify } = {}) {
      applies.push({ preview, explicit });
      if (!explicit) throw Object.assign(new Error("explicit apply required"), { code: "SUBAGENT_PATCH_EXPLICIT_APPLY_REQUIRED" });
      if (applyError) throw applyError;
      const verification = await verify({ cwd: "/tmp/parent", changedPaths: preview.changedPaths, preview });
      return { applied: true, appliedAt: new Date().toISOString(), previewId: preview.id, patchHash: preview.patchHash, changedPaths: preview.changedPaths, verification, recoveryFile: ".pi/subagents/patches/recovery.json" };
    },
  };
}

function handlerFor({ verifyOutcome = "passed", verifyChecks = [{ kind: "git-diff-check", status: "passed" }], patch = null } = {}) {
  return ({ task }) => {
    if (task?.taskId === "task_code") {
      return { resultStatus: "succeeded", disposition: "completed", artifacts: [patch || patchFor(task)] };
    }
    if (task?.taskId === "task_verify") {
      return { resultStatus: "succeeded", disposition: "completed", verification: { outcome: verifyOutcome, checks: verifyChecks } };
    }
    return { resultStatus: "succeeded", disposition: "completed" };
  };
}

function makeMutationService(cwd, options = {}) {
  return makeService(cwd, {
    roles: MUTATION_ROLES,
    config: { mutation: "isolated" },
    handler: handlerFor(options.handler || {}),
    candidateBuilder: options.builder || fakeCandidateBuilder(),
    patchService: options.patchService || fakePatchService(),
  });
}

function candidateOf(service, runId) {
  return service.projection(runId).run.candidate;
}

(async () => {
  // ---- Admission is fail-closed on every gate --------------------------------
  const gateCwd = tmpFixture("pi-swarm-m3-gates-");
  const readOnly = makeService(gateCwd, { roles: MUTATION_ROLES, config: { mutation: "read-only" }, candidateBuilder: fakeCandidateBuilder(), patchService: fakePatchService() }).service;
  assert.throws(() => readOnly.create(mutationInput(), { defer: true }), /isolated mutation is disabled/);

  const noOptIn = makeService(gateCwd, { roles: MUTATION_ROLES, config: { mutation: "isolated" }, candidateBuilder: fakeCandidateBuilder(), patchService: fakePatchService() }).service;
  assert.throws(() => noOptIn.create(mutationInput({ mutation: undefined }), { defer: true }), /mutating swarm members are not released/);

  const isolated = makeMutationService(gateCwd).service;
  assert.throws(() => isolated.create(mutationInput({ planApproved: false }), { defer: true }), /requires an explicitly approved plan/);
  assert.throws(() => isolated.create(mutationInput({ bindRoadmap: false }), { defer: true }), /requires an applied parent roadmap plan/);

  const noBuilder = makeService(gateCwd, { roles: MUTATION_ROLES, config: { mutation: "isolated" }, patchService: fakePatchService() }).service;
  assert.throws(() => noBuilder.create(mutationInput(), { defer: true }), /requires an integrated candidate builder/);

  const noApply = makeService(gateCwd, { roles: MUTATION_ROLES, config: { mutation: "isolated" }, candidateBuilder: fakeCandidateBuilder() }).service;
  assert.throws(() => noApply.create(mutationInput(), { defer: true }), /requires the existing verified patch service/);

  const noPaths = mutationInput();
  noPaths.tasks[0].ownedPaths = [];
  assert.throws(() => isolated.create(noPaths, { defer: true }), /requires explicit owned paths/);

  const noArtifact = mutationInput();
  noArtifact.tasks[0].expectedArtifacts = ["evidence_packet"];
  assert.throws(() => isolated.create(noArtifact, { defer: true }), /must declare a proposed_patch artifact/);

  const dependent = mutationInput();
  dependent.members.push({ handle: "scout", roleId: "researcher", brief: "Prepare context without mutation" });
  dependent.tasks.unshift({ taskId: "task_prep", ownerHandle: "scout", scope: "Prepare context", acceptanceCriteria: ["Context recorded"], expectedArtifacts: ["evidence_packet"] });
  dependent.tasks.find((task) => task.taskId === "task_code").dependencies = ["task_prep"];
  assert.throws(() => isolated.create(dependent, { defer: true }), /depends on another task/);

  const overlap = mutationInput({
    members: [
      { handle: "coder", roleId: "coder", brief: "First owned change" },
      { handle: "coder2", roleId: "coder", brief: "Second owned change" },
      { handle: "reviewer", roleId: "patch-reviewer", brief: "Independent verification" },
    ],
    tasks: [
      { taskId: "task_code", ownerHandle: "coder", scope: "Change src/", acceptanceCriteria: ["Patch"], expectedArtifacts: ["proposed_patch"], ownedPaths: ["src/"] },
      { taskId: "task_code2", ownerHandle: "coder2", scope: "Change src/owned.js", acceptanceCriteria: ["Patch"], expectedArtifacts: ["proposed_patch"], ownedPaths: ["src/owned.js"] },
      { taskId: "task_verify", ownerHandle: "reviewer", scope: "Verify", acceptanceCriteria: ["Pass"], expectedArtifacts: ["verification_receipt"], dependencies: ["task_code", "task_code2"] },
    ],
  });
  assert.throws(() => isolated.create(overlap, { defer: true }), /overlapping paths/);

  const missingVerifierDep = mutationInput();
  missingVerifierDep.tasks[1].dependencies = [];
  assert.throws(() => isolated.create(missingVerifierDep, { defer: true }), /must depend on mutation task/);

  const noVerifierTask = mutationInput();
  noVerifierTask.tasks = noVerifierTask.tasks.slice(0, 1);
  assert.throws(() => isolated.create(noVerifierTask, { defer: true }), /independent verification task/);
  console.log("mutation admission gates passed");

  // ---- Happy path: verified proposal, parent untouched, explicit apply -------
  const happyCwd = tmpFixture("pi-swarm-m3-happy-");
  const builder = fakeCandidateBuilder();
  const patches = fakePatchService();
  const happy = makeMutationService(happyCwd, { builder, patchService: patches }).service;
  const created = happy.create(mutationInput(), { defer: true });
  const runId = created.runId;
  assert.equal(created.run.mutation, "isolated");
  assert.equal(created.run.planApproved, true);
  const driven = await happy.drive(runId);
  assert.equal(driven.terminal, true);
  const projection = happy.projection(runId);
  assert.equal(projection.run.state, "succeeded");
  assert.equal(projection.run.applied, false, "a verified proposal is not applied");
  assert.equal(projection.run.terminalReason, "verified-proposal-not-applied");
  assert.equal(projection.run.candidate.invalidated, false);
  assert.equal(projection.run.candidate.verified, true);
  assert.equal(builder.calls.length, 1, "one composite candidate is built");
  assert.equal(builder.calls[0].artifacts.length, 1);
  assert.equal(patches.applies.length, 0, "building and verifying never applies to the parent");
  const verification = projection.verifications.find((entry) => entry.candidateDigest === projection.run.candidate.digest);
  assert.equal(verification.outcome, "passed");
  assert.equal(verification.invalidated, false);
  assert.ok(projection.artifacts.some((artifact) => artifact.type === "verification_receipt" && artifact.validation === "verified"));

  await assert.rejects(happy.applyCandidate({ runId, candidateDigest: projection.run.candidate.digest }), /explicit operator action/);
  await assert.rejects(happy.applyCandidate({ runId, candidateDigest: projection.run.candidate.digest, explicit: true }), /confirmation must name the exact run id/);
  await assert.rejects(happy.applyCandidate({ runId, candidateDigest: "0".repeat(64), explicit: true, confirmation: runId }), /digest does not match/);
  const receipt = await happy.applyCandidate({ runId, candidateDigest: projection.run.candidate.digest, explicit: true, confirmation: runId });
  assert.equal(receipt.applied, true);
  assert.equal(receipt.candidateDigest, projection.run.candidate.digest);
  assert.equal(patches.applies.length, 1);
  assert.equal(patches.applies[0].explicit, true);
  assert.equal(happy.projection(runId).run.applied, true);
  assert.equal(happy.projection(runId).run.applyReceipt.outcome, "applied");
  console.log("mutation happy path passed");

  // ---- Verification failures and independence --------------------------------
  const failedCwd = tmpFixture("pi-swarm-m3-failed-");
  const failed = makeMutationService(failedCwd, { handler: { verifyOutcome: "failed" } }).service;
  const failedRun = failed.create(mutationInput(), { defer: true });
  const failedDrive = await failed.drive(failedRun.runId);
  assert.equal(failedDrive.terminal, true);
  assert.equal(failed.projection(failedRun.runId).run.state, "failed");
  assert.equal(failed.projection(failedRun.runId).run.terminalReason, "candidate-unverified");
  await assert.rejects(failed.applyCandidate({ runId: failedRun.runId, candidateDigest: candidateOf(failed, failedRun.runId).digest, explicit: true, confirmation: failedRun.runId }), /only a verified proposal can be applied/);

  const emptyChecksCwd = tmpFixture("pi-swarm-m3-checks-");
  const emptyChecks = makeMutationService(emptyChecksCwd, { handler: { verifyChecks: [] } }).service;
  const emptyRun = emptyChecks.create(mutationInput(), { defer: true });
  await emptyChecks.drive(emptyRun.runId);
  assert.equal(emptyChecks.projection(emptyRun.runId).run.terminalReason, "candidate-unverified", "a passing verdict without checks is not-run");

  const mismatchedCwd = tmpFixture("pi-swarm-m3-digest-");
  const mismatchService = makeMutationService(mismatchedCwd).service;
  const mismatchRun = mismatchService.create(mutationInput(), { defer: true });
  // The executor binds no candidate digest, so the runtime binds the exact current one.
  await mismatchService.drive(mismatchRun.runId);
  const mismatched = mismatchService.projection(mismatchRun.runId);
  assert.equal(mismatched.run.state, "succeeded");
  assert.equal(mismatched.verifications[0].candidateDigest, mismatched.run.candidate.digest);
  console.log("mutation verification controls passed");

  // ---- Forbidden paths, ownership conflicts and stale baseline ---------------
  const forbiddenCwd = tmpFixture("pi-swarm-m3-forbidden-");
  const forbidden = makeMutationService(forbiddenCwd, { handler: { patch: null } }).service;
  const forbiddenRun = forbidden.create(mutationInput(), { defer: true });
  const forbiddenHandler = handlerFor({ patch: patchFor({ taskId: "task_code", revision: 1 }, { path: ".git/config" }) });
  forbidden.executor.executeAttempt = forbiddenHandler;
  await assert.rejects(forbidden.drive(forbiddenRun.runId), /forbidden path/);

  const outsideCwd = tmpFixture("pi-swarm-m3-outside-");
  const outside = makeMutationService(outsideCwd).service;
  const outsideRun = outside.create(mutationInput(), { defer: true });
  outside.executor.executeAttempt = handlerFor({ patch: patchFor({ taskId: "task_code", revision: 1 }, { path: "docs/other.md" }) });
  await assert.rejects(outside.drive(outsideRun.runId), /outside the task's owned paths/);

  const conflictCwd = tmpFixture("pi-swarm-m3-conflict-");
  const conflictBuilder = fakeCandidateBuilder({ fail: Object.assign(new Error("seed patch conflicts"), { code: "SUBAGENT_WORKSPACE_SEED_PATCH_STALE" }) });
  const conflict = makeMutationService(conflictCwd, { builder: conflictBuilder }).service;
  const conflictRun = conflict.create(mutationInput(), { defer: true });
  const conflictDrive = await conflict.drive(conflictRun.runId);
  assert.equal(conflictDrive.terminal, false);
  assert.equal(conflictDrive.reason, "run-blocked");
  assert.equal(conflict.projection(conflictRun.runId).run.state, "blocked");
  assert.match(conflict.projection(conflictRun.runId).run.blockedReason, /SUBAGENT_WORKSPACE_SEED_PATCH_STALE/);
  console.log("mutation path and candidate controls passed");

  // ---- Stale parent and rollback at explicit apply ---------------------------
  const staleCwd = tmpFixture("pi-swarm-m3-stale-");
  const stalePatch = fakePatchService({ previewError: Object.assign(new Error("parent changed"), { code: "SUBAGENT_PATCH_STALE_PARENT" }) });
  const stale = makeMutationService(staleCwd, { patchService: stalePatch }).service;
  const staleRun = stale.create(mutationInput(), { defer: true });
  await stale.drive(staleRun.runId);
  const staleDigest = candidateOf(stale, staleRun.runId).digest;
  await assert.rejects(stale.applyCandidate({ runId: staleRun.runId, candidateDigest: staleDigest, explicit: true, confirmation: staleRun.runId }), /parent changed/);
  const staleReceipt = stale.projection(staleRun.runId).run.applyReceipt;
  assert.equal(staleReceipt.outcome, "stale");
  assert.equal(staleReceipt.applied, false);

  const rollbackCwd = tmpFixture("pi-swarm-m3-rollback-");
  const rollbackPatch = fakePatchService({ applyError: Object.assign(new Error("post-apply check failed"), { code: "SUBAGENT_PATCH_VERIFICATION_FAILED", details: { recoveryFile: ".pi/subagents/patches/recovery.json" } }) });
  const rollback = makeMutationService(rollbackCwd, { patchService: rollbackPatch }).service;
  const rollbackRun = rollback.create(mutationInput(), { defer: true });
  await rollback.drive(rollbackRun.runId);
  const rollbackDigest = candidateOf(rollback, rollbackRun.runId).digest;
  await assert.rejects(rollback.applyCandidate({ runId: rollbackRun.runId, candidateDigest: rollbackDigest, explicit: true, confirmation: rollbackRun.runId }), /post-apply check failed/);
  const rollbackReceipt = rollback.projection(rollbackRun.runId).run.applyReceipt;
  assert.equal(rollbackReceipt.outcome, "rolled-back");
  assert.equal(rollbackReceipt.applied, false);
  assert.equal(rollbackReceipt.recoveryFile, ".pi/subagents/patches/recovery.json");
  console.log("mutation apply controls passed");

  // ---- Candidate invalidation after a correction -----------------------------
  const correctionCwd = tmpFixture("pi-swarm-m3-correction-");
  let correctionCalls = 0;
  const correction = makeService(correctionCwd, {
    roles: MUTATION_ROLES,
    config: { mutation: "isolated" },
    candidateBuilder: fakeCandidateBuilder(),
    patchService: fakePatchService(),
    handler: ({ task }) => {
      if (task?.taskId === "task_code") {
        correctionCalls += 1;
        return { resultStatus: "succeeded", disposition: "completed", artifacts: [patchFor(task, { path: "src/owned.js", patchHash: String(correctionCalls).padStart(64, "0") })] };
      }
      return { resultStatus: "succeeded", disposition: "completed", verification: { outcome: "passed", checks: [{ kind: "git-diff-check", status: "passed" }] } };
    },
  }).service;
  const correctionRun = correction.create(mutationInput(), { defer: true });
  await correction.drive(correctionRun.runId);
  const firstDigest = candidateOf(correction, correctionRun.runId).digest;
  assert.equal(correction.projection(correctionRun.runId).run.state, "succeeded");
  const correctionResult = correction.requestCorrection({ runId: correctionRun.runId, taskId: "task_code", artifactId: correction.projection(correctionRun.runId).artifacts.find((artifact) => artifact.type === "proposed_patch").artifactId, note: "The candidate needs one bounded correction of the owned file." });
  assert.equal(correctionResult.blocked, false);
  assert.equal(correction.projection(correctionRun.runId).run.candidate.invalidated, true);
  assert.ok(correction.projection(correctionRun.runId).verifications.every((entry) => entry.invalidated), "the old candidate receipt is invalidated");
  const corrected = await correction.drive(correctionRun.runId);
  assert.equal(corrected.terminal, true);
  const correctedProjection = correction.projection(correctionRun.runId);
  assert.equal(correctedProjection.run.state, "succeeded");
  assert.notEqual(correctedProjection.run.candidate.digest, firstDigest, "a correction produces a fresh candidate digest");
  assert.equal(correctedProjection.run.candidate.verified, true);
  console.log("mutation correction invalidation passed");

  console.log("swarm mutation tests passed");
})().catch((error) => {
  console.error(error);
  process.exitCode = 1;
});
