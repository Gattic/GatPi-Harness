"use strict";

/**
 * Governed mutation tests. These exercise the real runtime, journal, reducer,
 * scheduler and role contracts with a deterministic executor, a fake integrated
 * candidate builder, a fake verified patch service and a fake post-apply test
 * runner. No provider or parent write is involved; the production
 * builder/patch path is covered separately by the existing subagent workspace
 * and patch tests, and the real test runner by swarm-post-apply-tests.
 */

const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const { execFileSync } = require("node:child_process");
const { MUTATION_ROLES, makeService } = require("./helpers/swarm-fixture");
const { tmpFixture } = require("./helpers/tmp-fixture");
const { sha256 } = require("../src/swarm-contracts");
const { FileApprovalStore } = require("../src/policy-enforcement");
const { SubagentWorkspaceManager } = require("../src/subagent-workspaces");
const { SwarmSubagentExecutor } = require("../src/swarm-subagent-executor");
const { policyMode, setPolicyMode } = require("../src/policy-mode");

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
      { handle: "coder", roleId: "coder", brief: "Implement the change in the isolated workspace" },
      { handle: "reviewer", roleId: "patch-reviewer", brief: "Independently verify the integrated candidate" },
    ],
    tasks: [
      { taskId: "task_code", ownerHandle: "coder", scope: "Change src/owned.js", acceptanceCriteria: ["Patch captured"], expectedArtifacts: ["proposed_patch"] },
      { taskId: "task_verify", ownerHandle: "reviewer", scope: "Verify the integrated candidate", acceptanceCriteria: ["Candidate passes checks"], expectedArtifacts: ["verification_receipt"], dependencies: ["task_code"] },
    ],
    ...overrides,
  };
}

/** An editing run whose lead plans before the coder implements and the reviewer verifies. */
function plannedMutationInput() {
  return mutationInput({
    members: [
      { handle: "lead", roleId: "researcher", brief: "Plan the change" },
      { handle: "coder", roleId: "coder", brief: "Implement the plan" },
      { handle: "reviewer", roleId: "patch-reviewer", brief: "Verify against the plan" },
    ],
    tasks: [
      { taskId: "task_plan", ownerHandle: "lead", scope: "Plan the change", acceptanceCriteria: ["Plan registered"], expectedArtifacts: ["evidence_packet"] },
      { taskId: "task_code", ownerHandle: "coder", scope: "Implement the plan", acceptanceCriteria: ["Patch captured"], expectedArtifacts: ["proposed_patch"], dependencies: ["task_plan"] },
      { taskId: "task_verify", ownerHandle: "reviewer", scope: "Verify against the plan", acceptanceCriteria: ["Candidate passes checks"], expectedArtifacts: ["verification_receipt"], dependencies: ["task_plan", "task_code"] },
    ],
  });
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

function fakeCandidateBuilder({ fail = null, root = "/repo" } = {}) {
  const calls = [];
  return {
    calls,
    async build({ runId, root: runRoot, artifacts }) {
      calls.push({ runId, root: runRoot, artifacts });
      if (fail) throw fail;
      const changedPaths = artifacts.flatMap((artifact) => artifact.changedPaths).map((entry) => ({ path: entry.path, beforeHash: entry.beforeHash, afterHash: entry.afterHash }));
      const first = artifacts[0];
      return {
        schemaVersion: 2,
        candidateFileHash: CANDIDATE_TREE,
        subagentId: `candidate_${runId}`,
        parentRoot: root,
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

const TEST_COMMANDS = ["npm run build", "npm test"];

/**
 * The patch service's contract: apply, run the caller's post-apply check and
 * roll back (throwing SUBAGENT_PATCH_VERIFICATION_FAILED) when it does not pass.
 */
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
      if (verification.status !== "passed") throw Object.assign(new Error("applied subagent patch did not pass required verification"), { code: "SUBAGENT_PATCH_VERIFICATION_FAILED", details: { ...verification, recoveryFile: ".pi/subagents/patches/recovery.json" } });
      return { applied: true, appliedAt: new Date().toISOString(), previewId: preview.id, patchHash: preview.patchHash, changedPaths: preview.changedPaths, verification, recoveryFile: ".pi/subagents/patches/recovery.json" };
    },
  };
}

/** Post-apply tests that answer each run with the next scripted status (the last one repeats). */
function fakePostApplyTests(statuses = ["passed"]) {
  const calls = [];
  const run = async ({ cwd, commands, timeoutMs, signal }) => {
    calls.push({ cwd, commands, timeoutMs, signal });
    const status = statuses[Math.min(calls.length, statuses.length) - 1];
    const tests = status === "passed"
      ? commands.map((command) => ({ command, status: "passed", exitCode: 0, timedOut: false, durationMs: 5, outputTail: "ok", error: null }))
      : [{ command: commands[0], status: "passed", exitCode: 0, timedOut: false, durationMs: 5, outputTail: "ok", error: null }, { command: commands[1], status, exitCode: 1, timedOut: false, durationMs: 7, outputTail: "FAIL test/owned.test.js: expected 2, got 3", error: null }];
    return { status, tests };
  };
  run.calls = calls;
  return run;
}

function handlerFor({ verifyOutcome = "passed", verifyChecks = [{ kind: "git-diff-check", status: "passed" }], testCommands = TEST_COMMANDS, patch = null } = {}) {
  return ({ task }) => {
    if (task?.taskId === "task_code") {
      return { resultStatus: "succeeded", disposition: "completed", artifacts: [patch || patchFor(task)] };
    }
    if (task?.taskId === "task_verify") {
      return { resultStatus: "succeeded", disposition: "completed", verification: { outcome: verifyOutcome, checks: verifyChecks, testCommands } };
    }
    return { resultStatus: "succeeded", disposition: "completed" };
  };
}

function makeMutationService(cwd, options = {}) {
  return makeService(cwd, {
    roles: MUTATION_ROLES,
    handler: handlerFor(options.handler || {}),
    candidateBuilder: options.builder || fakeCandidateBuilder({ root: cwd }),
    patchService: options.patchService || fakePatchService(),
    postApplyTests: options.postApplyTests || fakePostApplyTests(),
    createWorktree: options.createWorktree || null,
    workspaces: options.workspaces || null,
  });
}

/** The workspace manager's tree removal, recording which workspaces a settled run removes. */
function fakeWorkspaces() {
  const removed = [];
  return { removed, removeTree: (subagentId) => { removed.push(subagentId); return { removed: true }; } };
}

function candidateOf(service, runId) {
  return service.projection(runId).run.candidate;
}

(async () => {
  // ---- Admission is fail-closed on every gate --------------------------------
  const gateCwd = tmpFixture("pi-swarm-m3-gates-");
  // Editing needs no environment opt-in; a run that does not select it is
  // read-only and refuses every member that could change files.
  const readOnly = makeService(gateCwd, { roles: MUTATION_ROLES, candidateBuilder: fakeCandidateBuilder(), patchService: fakePatchService(), postApplyTests: fakePostApplyTests() }).service;
  assert.throws(() => readOnly.create(mutationInput({ mutation: undefined }), { defer: true }), /a read-only run cannot include members that change files \(@coder, @reviewer\)/);

  const isolated = makeMutationService(gateCwd).service;
  assert.throws(() => isolated.create(mutationInput({ planApproved: false }), { defer: true }), /requires an explicitly approved plan/);
  assert.throws(() => isolated.create(mutationInput({ bindRoadmap: false }), { defer: true }), /requires an applied parent roadmap plan/);

  const noBuilder = makeService(gateCwd, { roles: MUTATION_ROLES, patchService: fakePatchService(), postApplyTests: fakePostApplyTests() }).service;
  assert.throws(() => noBuilder.create(mutationInput(), { defer: true }), /requires an integrated candidate builder/);

  const noApply = makeService(gateCwd, { roles: MUTATION_ROLES, candidateBuilder: fakeCandidateBuilder(), postApplyTests: fakePostApplyTests() }).service;
  assert.throws(() => noApply.create(mutationInput(), { defer: true }), /requires the existing verified patch service/);

  const noTests = makeService(gateCwd, { roles: MUTATION_ROLES, candidateBuilder: fakeCandidateBuilder(), patchService: fakePatchService() }).service;
  assert.throws(() => noTests.create(mutationInput(), { defer: true }), /requires the post-apply test runner/);

  const noArtifact = mutationInput();
  noArtifact.tasks[0].expectedArtifacts = ["evidence_packet"];
  assert.throws(() => isolated.create(noArtifact, { defer: true }), /must declare a proposed_patch artifact/);

  // A producer may wait for read-only evidence such as a plan...
  const planned = mutationInput();
  planned.members.push({ handle: "scout", roleId: "researcher", brief: "Prepare context without mutation" });
  planned.tasks.unshift({ taskId: "task_prep", ownerHandle: "scout", scope: "Prepare context", acceptanceCriteria: ["Context recorded"], expectedArtifacts: ["evidence_packet"] });
  planned.tasks.find((task) => task.taskId === "task_code").dependencies = ["task_prep"];
  assert.equal(isolated.create(planned, { defer: true }).run.mutation, "isolated");
  // ...but never on another producer's patch.
  const chained = mutationInput({
    members: [
      { handle: "coder", roleId: "coder", brief: "First change" },
      { handle: "coder2", roleId: "coder", brief: "Second change" },
      { handle: "reviewer", roleId: "patch-reviewer", brief: "Independent verification" },
    ],
    tasks: [
      { taskId: "task_code", ownerHandle: "coder", scope: "Change the module", acceptanceCriteria: ["Patch"], expectedArtifacts: ["proposed_patch"] },
      { taskId: "task_code2", ownerHandle: "coder2", scope: "Build on the first change", acceptanceCriteria: ["Patch"], expectedArtifacts: ["proposed_patch"], dependencies: ["task_code"] },
      { taskId: "task_verify", ownerHandle: "reviewer", scope: "Verify", acceptanceCriteria: ["Pass"], expectedArtifacts: ["verification_receipt"], dependencies: ["task_code", "task_code2"] },
    ],
  });
  assert.throws(() => isolated.create(chained, { defer: true }), /task_code2 depends on mutation task task_code/);

  const missingVerifierDep = mutationInput();
  missingVerifierDep.tasks[1].dependencies = [];
  assert.throws(() => isolated.create(missingVerifierDep, { defer: true }), /must depend on mutation task/);

  const noVerifierTask = mutationInput();
  noVerifierTask.tasks = noVerifierTask.tasks.slice(0, 1);
  assert.throws(() => isolated.create(noVerifierTask, { defer: true }), /independent verification task/);
  console.log("mutation admission gates passed");

  // ---- Happy path: the verified candidate is applied and tested --------------
  // Fault each logical append. An independent reader must never see a settled
  // producer without its patch or a verifier without its complete verdict.
  for (const [target, fault] of [
    ["task_code", "attempt.settled"], ["task_code", "artifact.registered"],
    ["task_verify", "attempt.settled"], ["task_verify", "artifact.registered"], ["task_verify", "verification.recorded"],
  ]) {
    const cwd = tmpFixture("pi-swarm-atomic-settlement-");
    const original = makeMutationService(cwd).service;
    const { runId } = original.create(mutationInput(), { defer: true });
    const journal = original.journal(runId);
    const activate = async taskId => {
      const task = journal.state().tasks[taskId];
      const [settlement] = await original.launchBatch(runId, [{ taskId, memberId: task.ownerMemberId }]);
      return settlement;
    };
    if (target === "task_verify") {
      original.applySettlement(runId, await activate("task_code"));
      await original.buildCandidate(runId);
    }
    const settlement = await activate(target);
    const prefix = journal.readEvents().events;
    const append = journal.append.bind(journal);
    journal.append = input => {
      const result = append(input);
      if (input.type === fault) throw new Error(`interrupted at ${fault}`);
      return result;
    };
    assert.throws(() => original.applySettlement(runId, settlement), /interrupted at/);
    assert.deepEqual(journal.readEvents().events, prefix);
    journal.append = append;
    await original.close();
    const restarted = makeMutationService(cwd).service;
    restarted.resolveAttempt = () => ({ settled: true, ...settlement.raw });
    const recovered = await restarted.reconcile({ runId });
    assert.equal(recovered.resolved[0].outcome, "settled-receipt");
    const replay = restarted.journal(runId);
    const events = replay.readEvents().events.slice(prefix.length);
    assert.equal(events.filter(e => e.type === "attempt.settled").length, 1);
    assert.equal(events.filter(e => e.type === "artifact.registered").length, 1);
    if (target === "task_verify") {
      assert.equal(events.filter(e => e.type === "verification.recorded").length, 1);
      assert.equal(recovered.projection.run.candidate.verified, true);
    } else assert.equal(restarted.currentPatchFor(replay.state(), replay.state().tasks.task_code).type, "proposed_patch");
    assert.deepEqual((await restarted.reconcile({ runId })).resolved, []);
    assert.equal(restarted.executor.calls.length, 0);
    await restarted.close();
  }

  const happyCwd = tmpFixture("pi-swarm-m3-happy-");
  const builder = fakeCandidateBuilder({ root: happyCwd });
  const patches = fakePatchService();
  const tests = fakePostApplyTests();
  const happyWorkspaces = fakeWorkspaces();
  const happy = makeMutationService(happyCwd, { builder, patchService: patches, postApplyTests: tests, workspaces: happyWorkspaces }).service;
  const created = happy.create(mutationInput(), { defer: true });
  const runId = created.runId;
  assert.equal(created.run.mutation, "isolated");
  assert.equal(created.run.planApproved, true);
  assert.deepEqual(created.run.worktree, { root: happyCwd, branch: "swarm/fixture", baseRevision: "0".repeat(40), uncommittedPaths: 0 }, "the run records the worktree it owns");
  const driven = await happy.drive(runId);
  assert.equal(driven.terminal, true);
  const projection = happy.projection(runId);
  assert.equal(projection.run.state, "succeeded");
  assert.equal(projection.run.terminalReason, "applied-and-tested");
  assert.equal(projection.run.applied, true, "the verified candidate is applied without an operator command");
  assert.equal(projection.run.candidate.invalidated, false);
  assert.equal(projection.run.candidate.verified, true);
  assert.equal(builder.calls.length, 1, "one composite candidate is built");
  assert.equal(builder.calls[0].artifacts.length, 1);
  assert.equal(builder.calls[0].root, happyCwd, "the candidate is built from the run worktree");
  assert.equal(patches.applies.length, 1, "the candidate is applied once");
  assert.equal(patches.applies[0].explicit, true);
  assert.equal(patches.applies[0].preview.patchHash, CANDIDATE_PATCH, "the exact verified candidate is applied");
  assert.equal(tests.calls.length, 1, "the tests run once on the applied candidate");
  assert.deepEqual(tests.calls[0].commands, TEST_COMMANDS, "the verifier's commands are the post-apply tests");
  assert.equal(tests.calls[0].cwd, "/tmp/parent", "the tests run where the patch service applied the candidate");
  assert.equal(tests.calls[0].timeoutMs, happy.journal(runId).state().run.limits.testCommandTimeoutMs, "each command is bounded by the run's test timeout");
  const verification = projection.verifications.find((entry) => entry.candidateDigest === projection.run.candidate.digest);
  assert.equal(verification.outcome, "passed");
  assert.deepEqual(verification.testCommands, TEST_COMMANDS);
  assert.equal(verification.invalidated, false);
  assert.ok(projection.artifacts.some((artifact) => artifact.type === "verification_receipt" && artifact.validation === "verified"));
  const receipt = projection.run.applyReceipt;
  assert.equal(receipt.outcome, "applied");
  assert.equal(receipt.candidateDigest, projection.run.candidate.digest);
  assert.equal(receipt.verificationId, verification.verificationId);
  assert.deepEqual(receipt.tests.map((test) => [test.command, test.status]), [["npm run build", "passed"], ["npm test", "passed"]]);
  assert.ok(receipt.tests.every((test) => test.outputTail === null), "a passing command keeps no output");
  const happyAttempts = happy.projection(runId).attempts.map((attempt) => attempt.subagentId);
  assert.deepEqual(happyWorkspaces.removed.sort(), [...happyAttempts, `candidate_${runId}`].sort(), "the settled run removes the tree of every member and candidate workspace");
  console.log("mutation happy path passed");

  // ---- A run without a worktree cannot build or apply a candidate -------------
  // Editing runs journaled before runs owned a worktree applied to the session
  // checkout; that path is gone, so such a run blocks instead.
  const legacyCwd = tmpFixture("pi-swarm-m3-legacy-");
  const legacy = makeMutationService(legacyCwd, { createWorktree: () => null }).service;
  const legacyRun = legacy.create(mutationInput(), { defer: true });
  assert.equal(legacyRun.run.worktree, null);
  const legacyResult = await legacy.drive(legacyRun.runId);
  assert.equal(legacyResult.code, "SWARM_RUN_WORKTREE_MISSING");
  assert.equal(legacy.projection(legacyRun.runId).run.state, "blocked");

  // ---- Planned run: the lead's plan is the coder's and verifier's input --------
  const plannedCwd = tmpFixture("pi-swarm-m3-planned-");
  const roadmapPlan = { title: "Refactor the module", milestones: [{ title: "M1 Extract helper", goals: ["Move the helper into src/owned.js"] }] };
  const seenInputs = {};
  const plannedService = makeMutationService(plannedCwd).service;
  const plannedHandler = handlerFor();
  plannedService.executor.executeAttempt = (context) => {
    const { task, packet, attempt } = context;
    context.onLaunched({ subagentId: `sub_${attempt.attemptId}` });
    seenInputs[task.taskId] = packet.inputs.map((input) => ({ taskId: input.taskId, plan: input.roadmapPlan?.title || null }));
    if (task.taskId === "task_plan") return { resultStatus: "succeeded", disposition: "completed", artifacts: [{ artifactId: `artifact_${attempt.attemptId}`, type: "evidence_packet", taskId: task.taskId, artifact: { summary: "Plan for the module refactor", roadmapPlan } }] };
    return plannedHandler(context);
  };
  const plannedRun = plannedService.create(plannedMutationInput(), { defer: true });
  await plannedService.drive(plannedRun.runId);
  assert.equal(plannedService.projection(plannedRun.runId).run.state, "succeeded");
  assert.deepEqual(seenInputs.task_plan, []);
  assert.deepEqual(seenInputs.task_code, [{ taskId: "task_plan", plan: roadmapPlan.title }], "the coder receives the lead's plan");
  assert.deepEqual(seenInputs.task_verify, [{ taskId: "task_plan", plan: roadmapPlan.title }], "the verifier checks against the same plan");
  console.log("mutation planned run passed");

  // ---- Verification failures and independence --------------------------------
  const failedCwd = tmpFixture("pi-swarm-m3-failed-");
  const failedPatches = fakePatchService();
  const failed = makeMutationService(failedCwd, { patchService: failedPatches, handler: { verifyOutcome: "failed", verifyChecks: ["cmake build fails: IblBakeLayout.h is missing"] } }).service;
  const failedRun = failed.create(mutationInput(), { defer: true });
  const failedDrive = await failed.drive(failedRun.runId);
  assert.equal(failedDrive.terminal, true);
  const failedProjection = failed.projection(failedRun.runId);
  assert.equal(failedProjection.run.state, "failed");
  assert.equal(failedProjection.run.candidate.verified, false);
  assert.equal(failedProjection.run.candidate.verifiedVerificationId, null);
  assert.equal(failedProjection.run.terminalReason, "verification-failed", "a verdict that stays failed after the automatic corrections names the verdict");
  const failedCode = failedProjection.tasks.find((task) => task.taskId === "task_code");
  assert.equal(failedCode.revision, 4, "the default three automatic corrections return the verdict to the coder");
  assert.equal(failedCode.correctionRounds, 3);
  assert.equal(failed.executor.calls.filter((call) => call.taskId === "task_verify").length, 4, "every corrected candidate is verified again");
  const returnedVerdicts = failed.detail(failedRun.runId, { includeBodies: true }).posts.filter((post) => post.kind === "correction_request");
  assert.equal(returnedVerdicts.length, 3);
  assert.ok(returnedVerdicts.every((post) => post.authorKind === "member" && post.authorHandle === "reviewer" && /cmake build fails: IblBakeLayout\.h is missing/.test(post.body)), "the verifier's checks reach the coder as its correction request");
  assert.equal(failedPatches.previews.length + failedPatches.applies.length, 0, "a failed candidate never reaches the parent");

  const emptyChecksCwd = tmpFixture("pi-swarm-m3-checks-");
  const emptyChecks = makeMutationService(emptyChecksCwd, { handler: { verifyChecks: [] } }).service;
  const emptyRun = emptyChecks.create(mutationInput(), { defer: true });
  await emptyChecks.drive(emptyRun.runId);
  assert.equal(emptyChecks.projection(emptyRun.runId).run.terminalReason, "candidate-unverified", "a passing verdict without checks is not-run");
  assert.equal(emptyChecks.projection(emptyRun.runId).run.candidate.verified, false);

  // The runtime tests the applied candidate with the verifier's commands, so a
  // pass that names none leaves nothing to run there.
  const noCommandsCwd = tmpFixture("pi-swarm-m3-no-commands-");
  const noCommandsPatches = fakePatchService();
  const noCommands = makeMutationService(noCommandsCwd, { patchService: noCommandsPatches, handler: { testCommands: [] } }).service;
  const noCommandsRun = noCommands.create(mutationInput(), { defer: true });
  await noCommands.drive(noCommandsRun.runId);
  const noCommandsProjection = noCommands.projection(noCommandsRun.runId);
  assert.equal(noCommandsProjection.run.terminalReason, "candidate-unverified");
  assert.equal(noCommandsProjection.verifications[0].outcome, "not-run", "a passing verdict without test commands is not-run");
  assert.equal(noCommandsPatches.applies.length, 0);

  const mismatchedCwd = tmpFixture("pi-swarm-m3-digest-");
  const mismatchService = makeMutationService(mismatchedCwd).service;
  const mismatchRun = mismatchService.create(mutationInput(), { defer: true });
  // The executor binds no candidate digest, so the runtime binds the exact current one.
  await mismatchService.drive(mismatchRun.runId);
  const mismatched = mismatchService.projection(mismatchRun.runId);
  assert.equal(mismatched.run.state, "succeeded");
  assert.equal(mismatched.verifications[0].candidateDigest, mismatched.run.candidate.digest);
  console.log("mutation verification controls passed");

  // ---- A failed verdict goes back to the coder, and the fix is verified -------
  const loopCwd = tmpFixture("pi-swarm-m3-loop-");
  const loop = makeMutationService(loopCwd).service;
  const coderInboxes = [];
  let verdicts = 0;
  loop.executor.executeAttempt = (context) => {
    const { task, packet, attempt } = context;
    context.onLaunched({ subagentId: `sub_${attempt.attemptId}` });
    if (task.taskId === "task_code") {
      coderInboxes.push(packet.posts.map((post) => ({ kind: post.kind, authorHandle: post.authorHandle, body: post.body })));
      return { resultStatus: "succeeded", disposition: "completed", artifacts: [patchFor(task)] };
    }
    verdicts += 1;
    if (verdicts === 1) {
      return {
        resultStatus: "succeeded",
        disposition: "completed",
        artifacts: [{ artifactId: `artifact_${attempt.attemptId}`, type: "evidence_packet", taskId: task.taskId, artifact: { summary: "The candidate does not build.", findings: [{ severity: "high", statement: "src/owned.js calls a helper that no longer exists" }] } }],
        verification: { outcome: "failed", checks: ["build failed"] },
      };
    }
    return { resultStatus: "succeeded", disposition: "completed", verification: { outcome: "passed", checks: ["build passed", "tests passed"], testCommands: TEST_COMMANDS } };
  };
  const loopRun = loop.create(mutationInput(), { defer: true });
  await loop.drive(loopRun.runId);
  const looped = loop.projection(loopRun.runId);
  assert.equal(looped.run.state, "succeeded", "the corrected candidate passes without an operator");
  assert.equal(looped.run.candidate.verified, true);
  assert.equal(coderInboxes.length, 2);
  assert.deepEqual(coderInboxes[0], []);
  assert.equal(coderInboxes[1].length, 1);
  assert.equal(coderInboxes[1][0].kind, "correction_request");
  assert.equal(coderInboxes[1][0].authorHandle, "reviewer", "the verifier itself tells the coder what to fix");
  assert.match(coderInboxes[1][0].body, /Summary: The candidate does not build\.[\s\S]*Finding \(high\): src\/owned\.js calls a helper that no longer exists[\s\S]*Check: build failed/);
  assert.equal(looped.tasks.find((task) => task.taskId === "task_code").correctionRounds, 1);
  console.log("mutation correction loop passed");

  // ---- A plan finding goes to the lead, whose revised plan the coder implements --
  const planVerdictRun = async (name, { failingVerdicts }) => {
    const cwd = tmpFixture(`pi-swarm-m5-${name}-`);
    const builder = fakeCandidateBuilder({ root: cwd });
    const service = makeMutationService(cwd, { builder }).service;
    const seen = { task_plan: [], task_code: [], task_verify: [] };
    service.executor.executeAttempt = (context) => {
      const { task, packet, attempt } = context;
      context.onLaunched({ subagentId: `sub_${attempt.attemptId}` });
      seen[task.taskId].push({ revision: task.revision, inputs: packet.inputs.map((input) => input.roadmapPlan?.title || null), posts: packet.posts.map((post) => ({ kind: post.kind, authorHandle: post.authorHandle, body: post.body })) });
      const round = seen[task.taskId].length;
      if (task.taskId === "task_plan") {
        return { resultStatus: "succeeded", disposition: "completed", artifacts: [{ artifactId: `artifact_${attempt.attemptId}`, type: "evidence_packet", taskId: task.taskId, artifact: { summary: `Plan revision ${round}`, roadmapPlan: { title: `Plan v${round}`, milestones: [{ title: "Change", goals: [`Implement plan v${round}`] }] } } }] };
      }
      if (task.taskId === "task_code") return { resultStatus: "succeeded", disposition: "completed", artifacts: [patchFor(task)] };
      if (round <= failingVerdicts) {
        return {
          resultStatus: "succeeded",
          disposition: "completed",
          artifacts: [{ artifactId: `artifact_${attempt.attemptId}`, type: "evidence_packet", taskId: task.taskId, artifact: { summary: "The plan cannot pass the release check.", findings: [{ scope: "plan", severity: "high", statement: "the plan omits the changelog entry the release check requires" }, { scope: "implementation", statement: "src/owned.js lacks a header comment" }] } }],
          verification: { outcome: "failed", checks: ["release check failed"], testCommands: TEST_COMMANDS },
        };
      }
      return { resultStatus: "succeeded", disposition: "completed", verification: { outcome: "passed", checks: ["release check passed"], testCommands: TEST_COMMANDS } };
    };
    const run = service.create(plannedMutationInput(), { defer: true });
    await service.drive(run.runId);
    return { projection: service.projection(run.runId), seen, builder };
  };

  const planRound = await planVerdictRun("plan-round", { failingVerdicts: 1 });
  assert.equal(planRound.projection.run.state, "succeeded");
  assert.equal(planRound.projection.run.terminalReason, "applied-and-tested");
  assert.deepEqual(planRound.seen.task_plan.map((entry) => entry.revision), [1, 2], "the plan verdict returns to the lead");
  const leadCorrection = planRound.seen.task_plan[1].posts;
  assert.equal(leadCorrection.length, 1);
  assert.equal(leadCorrection[0].kind, "correction_request");
  assert.equal(leadCorrection[0].authorHandle, "reviewer");
  assert.match(leadCorrection[0].body, /The plan cannot be implemented as written[\s\S]*Finding \(plan, high\): the plan omits the changelog entry[\s\S]*Finding \(implementation\): src\/owned\.js lacks a header comment/);
  assert.deepEqual(planRound.seen.task_code.map((entry) => [entry.revision, entry.inputs]), [[1, ["Plan v1"]], [2, ["Plan v2"]]], "the coder implements the revised plan only once the lead revised it");
  const coderCorrection = planRound.seen.task_code[1].posts;
  assert.equal(coderCorrection.length, 1);
  assert.equal(coderCorrection[0].kind, "correction_request");
  assert.match(coderCorrection[0].body, /@lead revised the plan \(task_plan revision 2\)[\s\S]*Finding \(implementation\): src\/owned\.js lacks a header comment/, "the coder sees why the plan changed, including the implementation findings");
  assert.deepEqual(planRound.seen.task_verify.map((entry) => entry.inputs), [["Plan v1"], ["Plan v2"]], "the verifier checks the new candidate against the revised plan");
  assert.equal(planRound.builder.calls.length, 2, "no candidate is built from the patch of the superseded plan");
  console.log("mutation plan verdict round passed");

  const planBound = await planVerdictRun("plan-bound", { failingVerdicts: Infinity });
  assert.equal(planBound.projection.run.state, "failed");
  assert.equal(planBound.projection.run.terminalReason, "verification-failed", "plan rounds are bounded by maxAutoCorrections");
  assert.equal(planBound.seen.task_plan.length, 4, "the default three automatic corrections return the plan verdict to the lead");
  assert.equal(planBound.seen.task_code.length, 4);
  assert.equal(planBound.seen.task_verify.length, 4);
  console.log("mutation plan verdict bound passed");

  // ---- A pass from a workspace that no longer holds the candidate is not a pass
  const divergedCwd = tmpFixture("pi-swarm-m3-diverged-");
  const diverged = makeMutationService(divergedCwd).service;
  diverged.executor.executeAttempt = (context) => {
    context.onLaunched({ subagentId: `sub_${context.attempt.attemptId}` });
    if (context.task.taskId === "task_code") return { resultStatus: "succeeded", disposition: "completed", artifacts: [patchFor(context.task)] };
    return { resultStatus: "succeeded", disposition: "completed", verification: { outcome: "passed", checks: ["tests passed"], testCommands: TEST_COMMANDS, workspaceDivergence: ["src/owned.js"] } };
  };
  const divergedRun = diverged.create(mutationInput(), { defer: true });
  await diverged.drive(divergedRun.runId);
  const divergedProjection = diverged.projection(divergedRun.runId);
  assert.equal(divergedProjection.run.terminalReason, "candidate-unverified");
  assert.equal(divergedProjection.run.candidate.verified, false);
  assert.equal(divergedProjection.run.candidate.verifiedVerificationId, null);
  assert.equal(divergedProjection.verifications.find((entry) => entry.taskId === "task_verify").outcome, "not-run");
  assert.equal(divergedProjection.attempts.filter((attempt) => attempt.taskId === "task_code").length, 1, "a diverged pass is not returned to the coder as a failure");
  assert.ok(divergedProjection.verifications.some((entry) => entry.taskId === "task_verify"));
  console.log("mutation verifier workspace integrity passed");

  // ---- The parent's roadmap bookkeeping never changes the run outcome --------
  const reconcileCwd = tmpFixture("pi-swarm-m3-reconcile-");
  const staleRoadmap = { applier: ({ runId, roadmapPlan }) => ({ applied: true, roadmapId: `roadmap_${runId}`, planFingerprint: "p", roadmapFingerprint: "r", itemCount: roadmapPlan.milestones.length }), reconciler: () => { throw new Error("applied topology roadmap changed before settlement: roadmap_x"); } };
  const reconciled = makeService(reconcileCwd, { roles: MUTATION_ROLES, handler: handlerFor(), roadmap: staleRoadmap, candidateBuilder: fakeCandidateBuilder({ root: reconcileCwd }), patchService: fakePatchService(), postApplyTests: fakePostApplyTests() }).service;
  const reconcileRun = reconciled.create(mutationInput(), { defer: true });
  await reconciled.drive(reconcileRun.runId);
  const reconcileProjection = reconciled.projection(reconcileRun.runId).run;
  assert.equal(reconcileProjection.state, "succeeded", "a tested candidate succeeds when the parent edited the bound roadmap");
  assert.equal(reconcileProjection.terminalReason, "applied-and-tested");
  assert.deepEqual(reconcileProjection.roadmapReconciliation, { reconciled: false, outcome: null, error: "applied topology roadmap changed before settlement: roadmap_x" });
  console.log("mutation roadmap reconciliation passed");

  // ---- Any repository path, escaping paths and same-path conflicts ---------
  const escapeCwd = tmpFixture("pi-swarm-m3-escape-");
  const escape = makeMutationService(escapeCwd, { handler: { patch: null } }).service;
  const escapeRun = escape.create(mutationInput(), { defer: true });
  escape.executor.executeAttempt = handlerFor({ patch: patchFor({ taskId: "task_code", revision: 1 }, { path: "../outside.js" }) });
  await assert.rejects(escape.drive(escapeRun.runId), /path outside the repository: \.\.\/outside\.js/);

  // A producer is not confined to paths named up front: the task scope names
  // src/owned.js, and a change to an unrelated file still becomes the candidate.
  const anyPathCwd = tmpFixture("pi-swarm-m3-any-path-");
  const anyPath = makeMutationService(anyPathCwd).service;
  const anyPathRun = anyPath.create(mutationInput(), { defer: true });
  anyPath.executor.executeAttempt = handlerFor({ patch: patchFor({ taskId: "task_code", revision: 1 }, { path: "docs/other.md" }) });
  await anyPath.drive(anyPathRun.runId);
  assert.equal(anyPath.projection(anyPathRun.runId).run.state, "succeeded");
  assert.deepEqual(candidateOf(anyPath, anyPathRun.runId).changedPaths.map((entry) => entry.path), ["docs/other.md"]);

  const samePathCwd = tmpFixture("pi-swarm-m3-same-path-");
  const samePath = makeMutationService(samePathCwd).service;
  const samePathRun = samePath.create(mutationInput({
    members: [
      { handle: "coder", roleId: "coder", brief: "First change" },
      { handle: "coder2", roleId: "coder", brief: "Second change" },
      { handle: "reviewer", roleId: "patch-reviewer", brief: "Independent verification" },
    ],
    tasks: [
      { taskId: "task_code", ownerHandle: "coder", scope: "Change the module", acceptanceCriteria: ["Patch"], expectedArtifacts: ["proposed_patch"] },
      { taskId: "task_code2", ownerHandle: "coder2", scope: "Change the module again", acceptanceCriteria: ["Patch"], expectedArtifacts: ["proposed_patch"] },
      { taskId: "task_verify", ownerHandle: "reviewer", scope: "Verify", acceptanceCriteria: ["Pass"], expectedArtifacts: ["verification_receipt"], dependencies: ["task_code", "task_code2"] },
    ],
  }), { defer: true });
  // The same file under a different case is the same path in Git's index.
  samePath.executor.executeAttempt = ({ task }) => ({ resultStatus: "succeeded", disposition: "completed", artifacts: [patchFor(task, { path: task.taskId === "task_code" ? "src/owned.js" : "SRC/Owned.js" })] });
  await assert.rejects(samePath.drive(samePathRun.runId), /also changes: (?:src\/owned\.js|SRC\/Owned\.js)/);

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

  // ---- Failed application: stale parent, failed tests, interrupted tests -----
  const staleCwd = tmpFixture("pi-swarm-m3-stale-");
  const stalePatch = fakePatchService({ previewError: Object.assign(new Error("parent changed"), { code: "SUBAGENT_PATCH_STALE_PARENT" }) });
  const staleTests = fakePostApplyTests();
  const stale = makeMutationService(staleCwd, { patchService: stalePatch, postApplyTests: staleTests }).service;
  const staleRun = stale.create(mutationInput(), { defer: true });
  await stale.drive(staleRun.runId);
  const staleProjection = stale.projection(staleRun.runId).run;
  assert.equal(staleProjection.state, "failed");
  assert.equal(staleProjection.terminalReason, "apply-failed", "a parent that changed since the candidate was built is not overwritten");
  assert.equal(staleProjection.applyReceipt.outcome, "stale");
  assert.equal(staleProjection.applyReceipt.applied, false);
  assert.equal(staleTests.calls.length, 0, "nothing is tested when nothing was applied");

  // Failing tests roll the parent back and go to the coder like a failed verdict;
  // the coder's fix is verified, applied and tested again.
  const testLoopCwd = tmpFixture("pi-swarm-m3-test-loop-");
  const testLoopPatches = fakePatchService();
  const testLoopTests = fakePostApplyTests(["failed", "passed"]);
  const testLoop = makeMutationService(testLoopCwd, { patchService: testLoopPatches, postApplyTests: testLoopTests }).service;
  const testLoopInboxes = [];
  const testLoopHandler = handlerFor();
  let testLoopVerdicts = 0;
  testLoop.executor.executeAttempt = (context) => {
    context.onLaunched({ subagentId: `sub_${context.attempt.attemptId}` });
    if (context.task.taskId === "task_verify") testLoopVerdicts += 1;
    if (context.task.taskId === "task_code") testLoopInboxes.push(context.packet.posts.map((post) => ({ kind: post.kind, authorHandle: post.authorHandle, body: post.body })));
    return testLoopHandler(context);
  };
  const testLoopRun = testLoop.create(mutationInput(), { defer: true });
  await testLoop.drive(testLoopRun.runId);
  const testLooped = testLoop.projection(testLoopRun.runId);
  assert.equal(testLooped.run.state, "succeeded", "the coder's fix for the failing tests is applied without an operator");
  assert.equal(testLooped.run.terminalReason, "applied-and-tested");
  assert.equal(testLoopTests.calls.length, 2);
  assert.equal(testLoopPatches.applies.length, 2, "the corrected candidate is applied again");
  assert.equal(testLoopVerdicts, 2, "the corrected candidate is verified again first");
  assert.equal(testLoopInboxes.length, 2);
  assert.equal(testLoopInboxes[1].length, 1);
  assert.equal(testLoopInboxes[1][0].kind, "correction_request");
  assert.match(testLoopInboxes[1][0].body, /applied to the run worktree, but its tests failed there, so it was rolled back[\s\S]*1 earlier test command\(s\) passed[\s\S]*Failed: npm test \(exit code 1\)[\s\S]*FAIL test\/owned\.test\.js: expected 2, got 3/);
  assert.equal(testLooped.tasks.find((task) => task.taskId === "task_code").correctionRounds, 1);
  const testLoopApplications = testLoop.journal(testLoopRun.runId).state().applications;
  assert.deepEqual(testLoopApplications.map((application) => application.outcome), ["tests-failed", "applied"]);
  assert.equal(testLoopApplications[0].recoveryFile, ".pi/subagents/patches/recovery.json");
  assert.deepEqual(testLoopApplications[0].tests.map((test) => [test.command, test.status, test.outputTail]), [["npm run build", "passed", null], ["npm test", "failed", "FAIL test/owned.test.js: expected 2, got 3"]]);

  // Tests that keep failing are returned within the automatic correction bound,
  // then the run settles on the failure with the parent rolled back.
  const testFailCwd = tmpFixture("pi-swarm-m3-test-fail-");
  const testFailTests = fakePostApplyTests(["failed"]);
  const testFail = makeMutationService(testFailCwd, { postApplyTests: testFailTests }).service;
  const testFailRun = testFail.create(mutationInput(), { defer: true });
  await testFail.drive(testFailRun.runId);
  const testFailed = testFail.projection(testFailRun.runId);
  assert.equal(testFailed.run.state, "failed");
  assert.equal(testFailed.run.terminalReason, "post-apply-tests-failed");
  assert.equal(testFailed.run.applied, false);
  assert.equal(testFailTests.calls.length, 4, "the default three automatic corrections each get a tested candidate");
  assert.equal(testFailed.tasks.find((task) => task.taskId === "task_code").correctionRounds, 3);
  assert.throws(() => testFail.requestCorrection({ runId: testFailRun.runId, taskId: "task_code", note: "Try once more." }), /a settled run cannot be corrected/);

  // A cancel stops the running tests; their interruption says nothing about the
  // candidate, the parent is rolled back and the run settles cancelled.
  const cancelCwd = tmpFixture("pi-swarm-m3-cancel-");
  let testsStarted;
  const started = new Promise((resolve) => { testsStarted = resolve; });
  const blockingTests = async ({ commands, signal }) => {
    testsStarted();
    await new Promise((resolve) => signal.addEventListener("abort", resolve, { once: true }));
    return { status: "interrupted", tests: [{ command: commands[0], status: "interrupted", exitCode: null, timedOut: false, durationMs: 1, outputTail: "", error: "stopped by the run" }] };
  };
  const cancelPatches = fakePatchService();
  const cancelWorkspaces = fakeWorkspaces();
  const cancelled = makeMutationService(cancelCwd, { patchService: cancelPatches, postApplyTests: blockingTests, workspaces: cancelWorkspaces }).service;
  const cancelRun = cancelled.create(mutationInput(), { defer: true });
  const cancelDrive = cancelled.drive(cancelRun.runId);
  await started;
  cancelled.cancel({ runId: cancelRun.runId });
  await cancelDrive;
  const cancelProjection = cancelled.projection(cancelRun.runId).run;
  assert.equal(cancelProjection.state, "cancelled");
  assert.equal(cancelProjection.applied, false);
  assert.equal(cancelProjection.applyReceipt.outcome, "interrupted");
  assert.equal(cancelProjection.applyReceipt.tests[0].status, "interrupted");
  assert.equal(cancelWorkspaces.removed.length, 3, "a cancelled run removes its workspace trees too");
  console.log("mutation apply controls passed");

  // ---- The policy enforcer decides every candidate write and test command ----
  // The same project policy file, approval store and shared mode that gate a
  // session's own write and bash tool calls decide each path the candidate
  // would write and each command its tests would run.
  const policyCwd = tmpFixture("pi-swarm-m3-policy-");
  fs.mkdirSync(path.join(policyCwd, ".pi", "policy-gate"), { recursive: true });
  fs.writeFileSync(path.join(policyCwd, ".pi", "policy-gate", "policy.json"), JSON.stringify({ denyPathPrefixes: [path.join(policyCwd, "protected")] }));
  const policyPatches = fakePatchService();
  const policyTests = fakePostApplyTests();
  const policed = makeMutationService(policyCwd, { patchService: policyPatches, postApplyTests: policyTests, handler: { testCommands: ["rm -rf build && npm test"] } }).service;
  const policyRun = policed.create(mutationInput(), { defer: true });
  const policyHandler = handlerFor({ testCommands: ["rm -rf build && npm test"], patch: patchFor({ taskId: "task_code", revision: 1 }, { path: "protected/settings.json" }) });
  policed.executor.executeAttempt = (context) => { context.onLaunched({ subagentId: `sub_${context.attempt.attemptId}` }); return policyHandler(context); };
  const sessionMode = policyMode();
  try {
    setPolicyMode("block");
    const blockedDrive = await policed.drive(policyRun.runId);
    assert.equal(blockedDrive.terminal, false);
    assert.equal(blockedDrive.code, "SWARM_APPLY_POLICY_DENIED");
    const blocked = policed.projection(policyRun.runId).run;
    assert.equal(blocked.state, "blocked", "a refused application blocks the run instead of failing it");
    assert.match(blocked.blockedReason, /^recovery-apply-policy-denied:approval_[0-9a-f]{16},approval_[0-9a-f]{16}/, "the block names the approval keys for the path and the command");
    assert.equal(policyPatches.previews.length + policyPatches.applies.length + policyTests.calls.length, 0, "a refused candidate is neither previewed, applied nor tested");
    assert.equal(blocked.applyReceipt, null);

    // Approving the refused path and command and resuming applies and tests the candidate.
    const approvals = new FileApprovalStore({ cwd: policyCwd });
    approvals.approve({ kind: "write", path: "protected/settings.json" });
    approvals.approve({ kind: "shell", command: "rm -rf build && npm test", shellTool: "bash" });
    policed.resume({ runId: policyRun.runId });
    await policed.drive(policyRun.runId);
    const approved = policed.projection(policyRun.runId).run;
    assert.equal(approved.state, "succeeded", "a granted approval admits the refused path and command");
    assert.equal(approved.applied, true);
    assert.equal(policyPatches.applies.length, 1);
    assert.deepEqual(policyTests.calls[0].commands, ["rm -rf build && npm test"]);
  } finally {
    setPolicyMode(sessionMode);
  }

  // Git records the parent root with symlinks resolved; a session started from a
  // linked spelling of the same checkout still writes inside its repository.
  const realCwd = tmpFixture("pi-swarm-m3-real-");
  const linkedCwd = path.join(tmpFixture("pi-swarm-m3-link-"), "checkout");
  fs.symlinkSync(realCwd, linkedCwd, "dir");
  const linked = makeMutationService(linkedCwd, { builder: fakeCandidateBuilder({ root: realCwd }) }).service;
  const linkedRun = linked.create(mutationInput(), { defer: true });
  await linked.drive(linkedRun.runId);
  assert.equal(linked.projection(linkedRun.runId).run.applied, true);
  console.log("mutation policy authority passed");

  // ---- Swarm workspaces transfer .pi/ and secret-named edits -----------------
  // A swarm producer's workspace is unrestricted: a real capture keeps .pi/ and
  // secret-named changes in the patch, and every one of them reaches the
  // application, where the policy enforcer decides it. Pi runtime state stays ignored.
  const piCwd = tmpFixture("pi-swarm-m3-unrestricted-");
  const gitIn = (args) => execFileSync("git", args, { cwd: piCwd, encoding: "utf8", env: { ...process.env, GIT_AUTHOR_NAME: "Pi Test", GIT_AUTHOR_EMAIL: "pi@example.invalid", GIT_COMMITTER_NAME: "Pi Test", GIT_COMMITTER_EMAIL: "pi@example.invalid" } });
  gitIn(["init", "-q"]);
  fs.writeFileSync(path.join(piCwd, ".gitignore"), ".pi/*\n!.pi/extensions/\n");
  for (const file of ["src/owned.js", "src/tokenizer.js", ".pi/extensions/tool.ts"]) {
    fs.mkdirSync(path.dirname(path.join(piCwd, file)), { recursive: true });
    fs.writeFileSync(path.join(piCwd, file), "base\n");
  }
  gitIn(["add", "."]);
  gitIn(["commit", "-qm", "base"]);
  const workspaces = new SubagentWorkspaceManager({ cwd: piCwd });
  const piPatches = fakePatchService();
  const unrestricted = makeMutationService(piCwd, { patchService: piPatches }).service;
  let producerCapture = null;
  unrestricted.executor.executeAttempt = (context) => {
    const { task, attempt } = context;
    if (task?.taskId !== "task_code") return handlerFor()(context);
    const lease = workspaces.acquire({ subagentId: `sub_${attempt.attemptId}`, parentSessionId: "session", task: task.scope, pathPolicy: "unrestricted" });
    fs.writeFileSync(path.join(lease.cwd, "src/owned.js"), "changed\n");
    fs.writeFileSync(path.join(lease.cwd, "src/tokenizer.js"), "changed\n");
    fs.writeFileSync(path.join(lease.cwd, ".pi/extensions/tool.ts"), "changed\n");
    fs.writeFileSync(path.join(lease.cwd, ".pi/extensions/new.ts"), "new extension\n");
    fs.writeFileSync(path.join(lease.cwd, ".env"), "SYNTHETIC_SECRET=redacted\n");
    fs.mkdirSync(path.join(lease.cwd, ".pi/codegraph"));
    fs.writeFileSync(path.join(lease.cwd, ".pi/codegraph/index.db"), "child runtime state\n");
    producerCapture = workspaces.capture(lease, { status: "succeeded" });
    return { ...SwarmSubagentExecutor.mapResult({ status: "succeeded" }, { attempt, task, created: { id: lease.subagentId }, capture: producerCapture }), disposition: "completed" };
  };
  const unrestrictedRun = unrestricted.create(mutationInput(), { defer: true });
  await unrestricted.drive(unrestrictedRun.runId);
  assert.equal(unrestricted.projection(unrestrictedRun.runId).run.state, "succeeded");
  const transferred = [".env", ".pi/extensions/new.ts", ".pi/extensions/tool.ts", "src/owned.js", "src/tokenizer.js"];
  assert.equal(producerCapture.pathPolicy, "unrestricted");
  assert.deepEqual(producerCapture.excludedPaths, [], "an unrestricted workspace excludes nothing");
  assert.deepEqual(candidateOf(unrestricted, unrestrictedRun.runId).changedPaths.map((entry) => entry.path), transferred);
  assert.match(fs.readFileSync(producerCapture.patchFile, "utf8"), /SYNTHETIC_SECRET/);
  assert.doesNotMatch(fs.readFileSync(producerCapture.patchFile, "utf8"), /child runtime state/, "ignored Pi runtime state never enters the patch");
  assert.equal(unrestricted.projection(unrestrictedRun.runId).run.applied, true);
  assert.deepEqual(piPatches.applies[0].preview.changedPaths.map((entry) => entry.path), transferred, "every changed path reaches the parent once the policy enforcer allows it");
  console.log("mutation unrestricted workspace transfer passed");

  // ---- An operator correction invalidates the candidate before it is applied --
  const correctionCwd = tmpFixture("pi-swarm-m3-correction-");
  let correctionCalls = 0;
  let correctionVerdicts = 0;
  let correction = null;
  let correctionRun = null;
  const correctionPatches = fakePatchService();
  correction = makeService(correctionCwd, {
    roles: MUTATION_ROLES,
    candidateBuilder: fakeCandidateBuilder({ root: correctionCwd }),
    patchService: correctionPatches,
    postApplyTests: fakePostApplyTests(),
    handler: ({ task }) => {
      if (task?.taskId === "task_code") {
        correctionCalls += 1;
        return { resultStatus: "succeeded", disposition: "completed", artifacts: [patchFor(task, { path: "src/owned.js", patchHash: String(correctionCalls).padStart(64, "0") })] };
      }
      // The operator pauses while the first candidate is being verified, so it
      // is verified but not yet applied when the correction arrives.
      correctionVerdicts += 1;
      if (correctionVerdicts === 1) correction.pause({ runId: correctionRun.runId });
      return { resultStatus: "succeeded", disposition: "completed", verification: { outcome: "passed", checks: [{ kind: "git-diff-check", status: "passed" }], testCommands: TEST_COMMANDS } };
    },
  }).service;
  correctionRun = correction.create(mutationInput(), { defer: true });
  const paused = await correction.drive(correctionRun.runId);
  assert.equal(paused.reason, "run-paused");
  assert.equal(correction.projection(correctionRun.runId).run.candidate.verified, true);
  assert.equal(correctionPatches.applies.length, 0, "a paused run applies nothing");
  const firstDigest = candidateOf(correction, correctionRun.runId).digest;
  const correctionResult = correction.requestCorrection({ runId: correctionRun.runId, taskId: "task_code", artifactId: correction.projection(correctionRun.runId).artifacts.find((artifact) => artifact.type === "proposed_patch").artifactId, note: "The candidate needs one bounded correction of the owned file." });
  assert.equal(correctionResult.revision, 2);
  assert.equal(correction.projection(correctionRun.runId).run.candidate.invalidated, true);
  correction.resume({ runId: correctionRun.runId });
  const corrected = await correction.drive(correctionRun.runId);
  assert.equal(corrected.terminal, true);
  const correctedProjection = correction.projection(correctionRun.runId);
  assert.equal(correctedProjection.run.state, "succeeded");
  assert.notEqual(correctedProjection.run.candidate.digest, firstDigest, "a correction produces a fresh candidate digest");
  assert.equal(correctedProjection.run.candidate.verified, true);
  assert.equal(correctionPatches.applies.length, 1, "only the corrected candidate is applied");
  assert.equal(correctionPatches.applies[0].preview.patchHash, correctedProjection.run.candidate.patchHash);
  console.log("mutation correction invalidation passed");

  console.log("swarm mutation tests passed");
})().catch((error) => {
  console.error(error);
  process.exitCode = 1;
});
