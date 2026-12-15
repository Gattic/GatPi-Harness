"use strict";

const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const { tmpFixture } = require("./helpers/tmp-fixture");
const { CAPABILITIES, skipFile } = require("./helpers/capabilities");
const { SwarmSubagentExecutor, composeAttemptTask, workspaceDivergence } = require("../src/swarm-subagent-executor");
const channel = require("../src/swarm-child-channel");
const { makeService, baseInput, roleRegistry } = require("./helpers/swarm-fixture");
const { SwarmService } = require("../src/swarm-runtime");

function fakeSubagentService() {
  const calls = { created: [], launched: [], awaited: [], interrupted: [] };
  let record = null;
  let result = null;
  return {
    calls,
    setRecord(next) { record = next; },
    setResult(next) { result = next; },
    createSubagent(args) { calls.created.push(args); record = { id: "sub_fixture", status: "created", metadata: args.metadata, launchDigest: "sha256:digest", role: args.role }; return record; },
    launchSubagent(args) { calls.launched.push(args); return { launched: true, subagentId: args.subagentId }; },
    async awaitSubagent(args) { calls.awaited.push(args); return result || { schemaVersion: 1, subagentId: args.subagentId, status: "succeeded", final_response: "fixture final" }; },
    interruptSubagent(args) { calls.interrupted.push(args); return { acknowledged: true, subagentId: args.subagentId, reasonCode: args.reasonCode }; },
    listSubagents() { return record ? [record] : []; },
    getSubagent() { return record ? { ...record, result } : null; },
  };
}

function attemptContext(overrides = {}) {
  const packet = {
    runId: "swarm_00000000000000aa",
    memberId: "member_00000000000000bb",
    attemptId: "attempt_00000000000000cc",
    runState: "running",
    runTask: "Audit the recovery path",
    brief: "Collect recovery evidence",
    roleId: "researcher",
    task: { taskId: "task_collect", revision: 1, scope: "collect evidence", acceptanceCriteria: ["packet registered"], expectedArtifacts: ["evidence_packet"], dependencies: [] },
    posts: [{ postId: "post_1", seq: 4, kind: "review_finding", authorHandle: "critic", taskId: "task_collect", body: "check the second branch" }],
    postsTruncated: false,
    limits: { maxPostChars: 4096, maxDeliveryPosts: 8, maxDeliveryBytes: 8192 },
    ...overrides,
  };
  return {
    runId: packet.runId,
    state: {
      run: { task: "Audit the recovery path" },
      members: {
        [packet.memberId]: { memberId: packet.memberId, handle: "scout", roleId: "researcher", brief: "Collect recovery evidence", status: "active" },
        member_00000000000000dd: { memberId: "member_00000000000000dd", handle: "critic", roleId: "reviewer", brief: "Review the evidence", status: "waiting" },
      },
      attempts: {},
      artifacts: {},
    },
    member: { memberId: packet.memberId, handle: "scout", roleId: "researcher", brief: "Collect recovery evidence", requestedModel: "openai/gpt-5" },
    attempt: { attemptId: packet.attemptId, continuityMode: "context-packet" },
    task: packet.task,
    packet,
    limits: { maxPostChars: 4096 },
    signal: new AbortController().signal,
    token: "d".repeat(64),
    controlDir: "/tmp/swarm-control",
    onLaunched: () => {},
  };
}

(async () => {
  // ---- Interface mapping with a fake SubagentService -------------------------
  const fake = fakeSubagentService();
  const executor = new SwarmSubagentExecutor({ subagents: fake, roleRegistry: roleRegistry(), parentSessionId: "sess_swarm", parentBranchId: "branch_parent" });
  let launchedReceipt = null;
  const context = attemptContext();
  context.onLaunched = (info) => { launchedReceipt = info; };
  fake.setResult({
    status: "succeeded",
    final_response: "collected evidence",
    submitted_result: { summary: "recovery evidence", disposition: "completed", evidence: [{ kind: "trace", ref: "line 42" }], verification: { outcome: "passed", checks: [{ name: "packet", outcome: "passed" }] } },
    diagnostics: { token_usage: { totalTokens: 120, cost: { total: 0.01 } } },
  });
  const settlement = await executor.executeAttempt(context);
  assert.equal(settlement.resultStatus, "succeeded");
  assert.equal(settlement.disposition, "completed");
  assert.equal(settlement.subagentId, "sub_fixture");
  assert.equal(settlement.usage.totalTokens, 120);
  assert.equal(settlement.artifacts.length, 1);
  assert.equal(settlement.artifacts[0].type, "evidence_packet");
  assert.equal(settlement.artifacts[0].taskId, "task_collect");
  assert.equal(settlement.verification.outcome, "passed");
  assert.deepEqual(launchedReceipt, { subagentId: "sub_fixture", receiptId: "sha256:digest" });

  const created = fake.calls.created[0];
  assert.equal(created.parentSessionId, "sess_swarm");
  assert.equal(created.parentBranchId, "branch_parent");
  assert.equal(created.role, "researcher");
  assert.equal(created.roleContract.roleId, "researcher");
  // A swarm member must be able to read its inbox and post to the board; the
  // role contract never names the channel tools, so the launch grants them.
  assert.deepEqual(created.roleContract.toolPolicy.allowedTools, ["read", "grep", "find", "ls", "submit_role_result", "swarm_inbox", "swarm_post", "swarm_yield"], "the launch contract carries the swarm channel tools");
  assert.deepEqual(created.toolPolicy.allowedTools, created.roleContract.toolPolicy.allowedTools, "the stored record and the child contract share one tool policy");
  assert.equal(created.modelPreference, "openai/gpt-5");
  assert.equal(created.mergePolicy, "none");
  assert.equal(created.workspacePathPolicy, "protected", "a shared-readonly member works in the parent tree, so its .pi/ stays private");
  {
    // A swarm workspace transfers .pi/ and secret-named edits; the policy enforcer decides them at apply.
    const isolated = fakeSubagentService();
    const coderContext = attemptContext({ roleId: "coder" });
    coderContext.member = { ...coderContext.member, roleId: "coder" };
    await new SwarmSubagentExecutor({ subagents: isolated, roleRegistry: roleRegistry(["coder"]), parentSessionId: "sess_swarm" }).executeAttempt(coderContext);
    assert.equal(isolated.calls.created[0].workspacePathPolicy, "unrestricted", "an isolated swarm member's workspace is unrestricted");
    assert.equal(isolated.calls.created[0].seedPatches, undefined, "a first producer attempt starts from the parent tree");

    // A producer that already registered a patch for its task (a correction
    // request or an answered question) continues from it, so its next patch is
    // cumulative rather than starting over.
    const continued = fakeSubagentService();
    const continuedContext = attemptContext({ roleId: "coder", task: { taskId: "task_collect", revision: 2, scope: "fix the verifier's findings", acceptanceCriteria: ["patch"], expectedArtifacts: ["proposed_patch"], dependencies: [] } });
    continuedContext.member = { ...continuedContext.member, roleId: "coder" };
    continuedContext.task = continuedContext.packet.task;
    continuedContext.state.attempts = {
      attempt_prev: { attemptId: "attempt_prev", memberId: continuedContext.member.memberId },
      attempt_other: { attemptId: "attempt_other", memberId: "member_00000000000000dd" },
    };
    continuedContext.state.artifacts = {
      older: { artifactId: "older", type: "proposed_patch", taskId: "task_collect", producerAttemptId: "attempt_prev", registeredSeq: 5, validation: "superseded", payload: { patchFile: "/tmp/old.patch", patchHash: "1".repeat(64) } },
      newest: { artifactId: "newest", type: "proposed_patch", taskId: "task_collect", producerAttemptId: "attempt_prev", registeredSeq: 9, validation: "superseded", payload: { patchFile: "/tmp/new.patch", patchHash: "2".repeat(64) } },
      foreign: { artifactId: "foreign", type: "proposed_patch", taskId: "task_collect", producerAttemptId: "attempt_other", registeredSeq: 12, validation: "unverified", payload: { patchFile: "/tmp/foreign.patch", patchHash: "3".repeat(64) } },
    };
    const workspaces = { rootDir: "/tmp/workspaces", readCapture: () => ({ subagentId: "sub_fixture", patchBytes: 20, changedPaths: [] }) };
    await new SwarmSubagentExecutor({ subagents: continued, roleRegistry: roleRegistry(["coder"]), parentSessionId: "sess_swarm", workspaces }).executeAttempt(continuedContext);
    assert.deepEqual(continued.calls.created[0].seedPatches, [{ patchFile: "/tmp/new.patch", patchHash: "2".repeat(64) }], "the member's own newest patch seeds its workspace");
    assert.match(continued.calls.created[0].task, /already contains your previous patch for this task \(2222222222222222\)/);
  }
  // Every activation names the run's members, so a member knows whom to ask.
  assert.match(fake.calls.created[0].task, /Members: @scout \(researcher, you\): Collect recovery evidence; @critic \(reviewer\): Review the evidence/);
  assert.match(fake.calls.created[0].task, /swarm_post kind "question"[\s\S]*swarm_yield needs_input/);
  assert.equal(created.metadata.swarmAttemptId, "attempt_00000000000000cc");
  assert.equal(created.metadata.swarmTaskId, "task_collect");
  assert.match(created.task, /you are @scout/);
  assert.match(created.task, /Task task_collect revision 1/);
  assert.match(created.task, /check the second branch/, "the inbox body reaches the child task");
  assert.match(created.task, /read-only swarm/);
  assert.ok(created.task.length <= 12000);

  const launched = fake.calls.launched[0];
  assert.equal(launched.subagentId, "sub_fixture");
  assert.equal(launched.context.swarmEnv.PI_SWARM_RUN_ID, context.runId);
  assert.equal(launched.context.swarmEnv.PI_SWARM_ATTEMPT_ID, "attempt_00000000000000cc");
  assert.equal(launched.context.swarmEnv.PI_SWARM_TOKEN, "d".repeat(64));
  assert.equal(launched.context.swarmEnv.PI_SWARM_CONTROL_DIR, "/tmp/swarm-control");
  // Swarm members are unbudgeted: the launch requests no budget, the child
  // contract carries none, and the attempt awaits settlement without a bound.
  assert.equal(created.roleContract.budget, null, "a swarm member's launch contract has no budget");
  assert.equal(created.budget, undefined, "a swarm launch requests no budget");
  assert.deepEqual(fake.calls.awaited, [{ subagentId: "sub_fixture" }], "the attempt awaits the member's settlement with no timeout");

  const interrupted = await executor.interrupt({ attemptId: "attempt_00000000000000cc", reason: "operator-cancel" });
  assert.equal(interrupted.interrupted, true);
  assert.equal(fake.calls.interrupted[0].subagentId, "sub_fixture");
  assert.equal((await executor.interrupt({ attemptId: "attempt_ghost" })).interrupted, false);

  // Result mapping: non-succeeded statuses never claim completion.
  const failed = SwarmSubagentExecutor.mapResult({ status: "failed", reasonCode: "tool-budget" }, { attempt: { attemptId: "a" }, task: null, created: null });
  assert.equal(failed.resultStatus, "failed");
  assert.equal(failed.disposition, null);
  assert.equal(failed.reason, "tool-budget");
  // A budget abort carries only serialized Error diagnostics; the settlement
  // reason is its code string, never the object.
  const budgetAbort = SwarmSubagentExecutor.mapResult({ status: "failed", diagnostics: { errors: [{ message: "subagent budget_model_calls limit exceeded (9 > 8)", name: "Error", code: "SUBAGENT_BUDGET_MODEL_CALLS" }] } }, { attempt: { attemptId: "a" }, task: null, created: null });
  assert.equal(budgetAbort.reason, "SUBAGENT_BUDGET_MODEL_CALLS");
  assert.equal(SwarmSubagentExecutor.mapResult({ status: "failed", diagnostics: { errors: [{ message: "uncoded failure" }] } }, { attempt: { attemptId: "a" }, task: null, created: null }).reason, "uncoded failure");
  assert.equal(SwarmSubagentExecutor.mapResult({ status: "timed_out" }, { attempt: { attemptId: "a" }, task: null, created: null }).resultStatus, "timed_out");
  assert.equal(SwarmSubagentExecutor.mapResult({ status: "cancelled" }, { attempt: { attemptId: "a" }, task: null, created: null }).resultStatus, "cancelled");
  // A coder whose first model request failed captured an empty workspace: it
  // proposes no patch, so the runtime has no zero-byte patch to refuse.
  const unchanged = SwarmSubagentExecutor.mapResult({ status: "failed" }, { attempt: { attemptId: "a" }, task: { taskId: "task_code", expectedArtifacts: ["proposed_patch"] }, created: null, capture: { patchBytes: 0, patchHash: "0".repeat(64), changedPaths: [], parentStatusFingerprint: {} } });
  assert.deepEqual(unchanged.artifacts, []);

  // Recovery: only a terminal record with a stored result is settled.
  const recoveryExecutor = new SwarmSubagentExecutor({ subagents: fake, roleRegistry: roleRegistry(), parentSessionId: "sess_swarm" });
  assert.equal(recoveryExecutor.resolveAttempt({ runId: "swarm_other", attempt: { attemptId: "attempt_00000000000000cc" } }).settled, false);
  const recovery = { runId: "swarm_00000000000000aa", attempt: { attemptId: "attempt_00000000000000cc", memberId: "scout" }, state: { members: { scout: { roleId: "researcher" } } } };
  const child = { id: "sub_fixture", role: "researcher", metadata: { swarmRunId: recovery.runId, swarmAttemptId: recovery.attempt.attemptId, swarmMemberId: "scout" } };
  fake.setRecord({ ...child, status: "running", launchDigest: "sha256:digest" });
  assert.equal(recoveryExecutor.resolveAttempt(recovery).settled, false, "a running subagent stays ambiguous");
  fake.setRecord({ ...child, status: "succeeded", receiptId: "receipt" });
  fake.setResult({ status: "succeeded", subagentId: "sub_fixture", receiptId: "receipt", final_response: "done", submitted_result: { summary: "evidence" } });
  const resolved = recoveryExecutor.resolveAttempt(recovery);
  assert.equal(resolved.settled, true);
  assert.equal(resolved.resultStatus, "succeeded");
  assert.equal(resolved.artifacts.length, 1);

  // Task text is bounded even with an oversized inbox.
  const huge = attemptContext({ posts: [{ postId: "p", seq: 1, kind: "progress_summary", authorHandle: "critic", body: "x".repeat(4000) }] });
  const bounded = composeAttemptTask({ runId: huge.runId, state: huge.state, member: huge.member, task: huge.task, packet: huge.packet, limits: huge.limits });
  assert.ok(bounded.length <= 12000);

  // The evidence packet keeps the submitted plan and findings: the plan is the
  // handoff a dependent member needs, so dropping it leaves the dependent blind.
  const plan = { title: "Consolidate the IBL owners", milestones: [{ title: "Map owners", goals: ["List IBLSystem callers", "List IblEnvironment callers"] }, { title: "Merge presets", goals: ["One preset table"] }] };
  const planned = SwarmSubagentExecutor.mapResult({ status: "succeeded", submitted_result: { summary: "plan ready", findings: [{ id: "F1", statement: "two IBL bakes coexist" }], evidence: [{ id: "E1", source: "IBLSystem.h" }], roadmapPlan: plan } }, { attempt: { attemptId: "attempt_plan" }, task: { taskId: "task_plan", expectedArtifacts: ["evidence_packet"] }, created: null });
  assert.deepEqual(planned.artifacts[0].artifact.roadmapPlan, plan, "the submitted plan is registered with the evidence packet");
  assert.deepEqual(planned.artifacts[0].artifact.findings, [{ id: "F1", statement: "two IBL bakes coexist" }], "the submitted findings are registered with the evidence packet");

  // A dependent's task text carries its prerequisites' plan and findings.
  const dependentTask = { taskId: "task_refine", revision: 1, scope: "refine the plan", acceptanceCriteria: ["steps registered"], expectedArtifacts: ["evidence_packet"], dependencies: ["task_plan"] };
  const dependent = attemptContext({ task: dependentTask, posts: [], inputs: [{ taskId: "task_plan", artifactId: "artifact_attempt_plan", digest: "sha256:plan", producerHandle: "lead", summary: "plan ready", roadmapPlan: plan, findings: [{ id: "F1", statement: "two IBL bakes coexist" }], evidence: [] }] });
  const dependentText = composeAttemptTask({ runId: dependent.runId, state: dependent.state, member: dependent.member, task: dependentTask, packet: dependent.packet, limits: dependent.limits });
  assert.match(dependentText, /Inputs from settled prerequisite tasks/);
  assert.match(dependentText, /task_plan by @lead \(artifact_attempt_plan\): plan ready/);
  assert.match(dependentText, /Plan: Consolidate the IBL owners/);
  assert.match(dependentText, /1\. Map owners: List IBLSystem callers; List IblEnvironment callers/);
  assert.match(dependentText, /2\. Merge presets: One preset table/);
  assert.match(dependentText, /Finding: two IBL bakes coexist/);
  // A dependent whose prerequisites registered nothing is told so rather than
  // being left to assume an empty inbox means there was nothing to hand off.
  const orphan = attemptContext({ task: dependentTask, posts: [], inputs: [] });
  assert.match(composeAttemptTask({ runId: orphan.runId, state: orphan.state, member: orphan.member, task: dependentTask, packet: orphan.packet, limits: orphan.limits }), /Inputs: no prerequisite registered an evidence packet\./);
  // Oversized prerequisite evidence stays bounded.
  const flood = attemptContext({ task: dependentTask, posts: [], inputs: Array.from({ length: 20 }, (_, index) => ({ taskId: `task_${index}`, artifactId: `artifact_${index}`, digest: "d", producerHandle: "lead", summary: "s".repeat(1500), roadmapPlan: plan, findings: [], evidence: [] })) });
  assert.ok(composeAttemptTask({ runId: flood.runId, state: flood.state, member: flood.member, task: dependentTask, packet: flood.packet, limits: flood.limits }).length <= 12000);

  // ---- A verifier's workspace must still hold exactly the candidate ----------
  const candidatePaths = { changedPaths: [{ path: "src/a.js", afterHash: "a1" }, { path: "src/gone.js", afterHash: null }] };
  assert.deepEqual(workspaceDivergence(candidatePaths, { changedPaths: [{ path: "src/a.js", afterHash: "a1" }, { path: "src/gone.js", afterHash: null }] }), [], "a workspace that only built and tested matches");
  assert.deepEqual(workspaceDivergence(candidatePaths, { changedPaths: [{ path: "src/a.js", afterHash: "a2" }, { path: "src/gone.js", afterHash: null }, { path: "src/new.js", afterHash: "n1" }] }), ["src/a.js", "src/new.js"], "an edited or added file diverges");
  assert.deepEqual(workspaceDivergence(candidatePaths, { changedPaths: [{ path: "src/gone.js", afterHash: null }] }), ["src/a.js"], "a reverted candidate change diverges");
  assert.deepEqual(workspaceDivergence(candidatePaths, { changedPaths: null }), ["(verifier workspace capture unavailable)"], "an unreadable capture cannot show a match");
  {
    const verifierService = fakeSubagentService();
    const candidate = { digest: "c".repeat(64), patchHash: "p".repeat(64), patchFile: "/tmp/candidate.patch", changedPaths: [{ path: "src/a.js", afterHash: "a1" }] };
    const verifierContext = attemptContext({ roleId: "patch-reviewer", task: { taskId: "task_verify", revision: 1, scope: "verify", acceptanceCriteria: ["verdict"], expectedArtifacts: ["verification_receipt"], dependencies: [] } });
    verifierContext.member = { ...verifierContext.member, roleId: "patch-reviewer" };
    verifierContext.task = verifierContext.packet.task;
    verifierContext.state.run = { ...verifierContext.state.run, mutation: "isolated" };
    verifierContext.state.candidate = candidate;
    const workspaces = { rootDir: "/tmp/workspaces", readCapture: () => ({ subagentId: "sub_fixture", changedPaths: [{ path: "src/a.js", afterHash: "edited" }] }) };
    verifierService.setResult({ status: "succeeded", submitted_result: { summary: "built and tested", verification: { status: "passed", checks: ["build passed"], testCommands: ["cmake --build build", "ctest --test-dir build"] } } });
    const verdict = await new SwarmSubagentExecutor({ subagents: verifierService, roleRegistry: roleRegistry(["patch-reviewer"]), parentSessionId: "sess_swarm", workspaces }).executeAttempt(verifierContext);
    assert.deepEqual(verdict.verification.workspaceDivergence, ["src/a.js"], "the verifier's edited workspace is reported with its verdict");
    assert.deepEqual(verifierService.calls.created[0].seedPatches, [{ patchFile: "/tmp/candidate.patch", patchHash: "p".repeat(64) }]);
    assert.ok(verifierService.calls.created[0].roleContract.toolPolicy.allowedTools.includes("bash"), "the verifier can build and test the candidate");
    assert.match(verifierService.calls.created[0].task, /Build it and run the repository's checks there with bash, but never edit/);
    // The runtime re-runs the verifier's commands on the applied candidate, so the
    // verdict must name them and they reach the runtime unchanged.
    assert.deepEqual(verdict.verification.testCommands, ["cmake --build build", "ctest --test-dir build"]);
    const verdictSchema = verifierService.calls.created[0].roleContract.outputSchema.properties.verification;
    assert.ok(verdictSchema.required.includes("testCommands"), "a candidate verdict without test commands is refused");
    assert.equal(verdictSchema.properties.testCommands.minItems, 1);
    assert.match(verifierService.calls.created[0].task, /verification\.testCommands[\s\S]*applies it to the run worktree and runs these commands there/);
    assert.equal(roleRegistry(["patch-reviewer"]).resolve("patch-reviewer").outputSchema.properties.verification.required?.includes("testCommands") || false, false, "other uses of the role keep testCommands optional");
  }

  // ---- Real SubagentService + offline RPC subprocess -------------------------
  if (!CAPABILITIES.symlinks) {
    console.log("swarm-subagent-executor tests passed");
    return;
  }
  const { SessionBranchManager, SnapshotStore } = require("../src/session-branches");
  const { SubagentService, SubagentRunner } = require("../src/subagents");
  const cwd = tmpFixture("pi-swarm-adapter-");
  fs.writeFileSync(path.join(cwd, "README.md"), "base\n");
  const branchManager = new SessionBranchManager({ cwd, store: new SnapshotStore(path.join(cwd, ".pi/session-branches")) });
  const parent = branchManager.createBranch({ type: "verification", name: "swarm-parent", states: { contextState: { sessionId: "sess_swarm_e2e" } } });
  const fakeRpc = path.join(cwd, "fake-swarm-rpc.js");
  const envDump = path.join(cwd, "fake-swarm-env.json");
  const argsDump = path.join(cwd, "fake-swarm-args.json");
  fs.writeFileSync(fakeRpc, `
const fs = require("node:fs");
const path = require("node:path");
const env = process.env;
fs.writeFileSync(${JSON.stringify(argsDump)}, JSON.stringify(process.argv.slice(2)));
fs.writeFileSync(${JSON.stringify(envDump)}, JSON.stringify(Object.fromEntries(Object.keys(env).filter((key) => key.startsWith("PI_SWARM_") || key === "PI_ROLE_SIDECAR" || key === "PI_ROLE_CONTRACT_B64").map((key) => [key, env[key]]))));
const contract = env.PI_ROLE_CONTRACT_B64 ? JSON.parse(Buffer.from(env.PI_ROLE_CONTRACT_B64, "base64url").toString("utf8")) : null;
if (env.PI_SWARM_CONTROL_DIR) {
  const controlDir = env.PI_SWARM_CONTROL_DIR;
  const now = Date.now();
  const post = {
    schemaVersion: 1,
    kind: "post",
    runId: env.PI_SWARM_RUN_ID,
    memberId: env.PI_SWARM_MEMBER_ID,
    attemptId: env.PI_SWARM_ATTEMPT_ID,
    token: env.PI_SWARM_TOKEN,
    recordedAt: new Date(now).toISOString(),
    post: { kind: "progress_summary", recipients: ["@critic"], text: "rpc child evidence collected", taskId: "task_collect" },
  };
  fs.mkdirSync(path.join(controlDir, "inbound"), { recursive: true, mode: 0o700 });
  fs.mkdirSync(path.join(controlDir, "yield"), { recursive: true, mode: 0o700 });
  fs.writeFileSync(path.join(controlDir, "inbound", env.PI_SWARM_ATTEMPT_ID + "-" + now + "-fixture.json"), JSON.stringify(post), { mode: 0o600 });
  fs.writeFileSync(path.join(controlDir, "yield", env.PI_SWARM_ATTEMPT_ID + ".json"), JSON.stringify({ schemaVersion: 1, kind: "yield", runId: env.PI_SWARM_RUN_ID, memberId: env.PI_SWARM_MEMBER_ID, attemptId: env.PI_SWARM_ATTEMPT_ID, token: env.PI_SWARM_TOKEN, recordedAt: new Date(now).toISOString(), disposition: "completed", note: "rpc fixture" }), { mode: 0o600 });
}
let buffer = "";
const messages = [];
function emit(x) { process.stdout.write(JSON.stringify(x) + "\\n"); }
const envelope = contract ? {
  schemaVersion: 2,
  contractVersion: "role-v2",
  status: "succeeded",
  subagentId: env.PI_SUBAGENT_PARENT_ID,
  roleId: contract.roleId,
  termination: { code: "submitted", message: "submitted" },
  summary: "Offline RPC child collected recovery evidence",
  findings: [{ id: "finding_1", summary: "the recovery path is bounded", status: "observed" }],
  evidence: [{ kind: "trace", ref: "fixture", observation: "offline rpc child" }],
  verification: { status: "passed", evidence: [{ kind: "check", ref: "fixture" }] },
  diagnostics: { modelCalls: 1, toolCalls: 0, toolResults: 0, toolFailures: 0, queueWaitMs: 0, executionDurationMs: 1, totalDurationMs: 1, unmatchedToolCallIds: [], unmatchedToolResultIds: [], tokenUsage: { input: 3, output: 4, totalTokens: 7, cost: { total: 0 } } },
} : null;
process.stdin.on("data", (chunk) => {
  buffer += chunk.toString("utf8");
  for (;;) {
    const idx = buffer.indexOf("\\n");
    if (idx < 0) break;
    const raw = buffer.slice(0, idx).trim();
    buffer = buffer.slice(idx + 1);
    if (!raw) continue;
    const msg = JSON.parse(raw);
    if (msg.type === "prompt") {
      emit({ type: "response", id: msg.id, command: "prompt", success: true });
      messages.push({ role: "user", content: [{ type: "text", text: msg.message }], timestamp: Date.now() });
      if (envelope) messages.push({ role: "toolResult", toolName: "submit_role_result", toolCallId: "call_submit", content: [{ type: "text", text: JSON.stringify(envelope) }], timestamp: Date.now() });
      messages.push({ role: "assistant", content: [{ type: "text", text: envelope ? envelope.summary : "rpc swarm child final" }], usage: { input: 3, output: 4, totalTokens: 7, cost: { total: 0 } }, timestamp: Date.now() });
      emit({ type: "agent_end", messages });
      emit({ type: "agent_settled", aborted: false });
    } else if (msg.type === "get_state") {
      emit({ type: "response", id: msg.id, command: "get_state", success: true, data: { sessionFile: null, isStreaming: false, model: env.PI_ROLE_EXPECTED_MODEL || null, thinkingLevel: env.PI_ROLE_EXPECTED_THINKING_LEVEL || null } });
    } else if (msg.type === "get_messages") {
      emit({ type: "response", id: msg.id, command: "get_messages", success: true, data: { messages } });
    }
  }
});
`);
  const subagents = new SubagentService({ cwd, branchManager, config: { maxConcurrentPerParent: 4, defaultWallClockMs: 20000 }, runner: new SubagentRunner() });
  const adapter = new SwarmSubagentExecutor({
    subagents,
    roleRegistry: roleRegistry(),
    parentSessionId: "sess_swarm_e2e",
    parentBranchId: parent.id,
    launchContext: { executionMode: "tool-rpc", cwd, model: { provider: "anthropic", id: "claude-test" }, thinkingLevel: "high", rpc: { command: process.execPath, argsPrefix: [fakeRpc] } },
  });
  const roadmap = { applied: [], reconciled: [], applier: ({ roadmapPlan, runId }) => ({ applied: true, roadmapId: `roadmap_${runId}`, planFingerprint: "p", roadmapFingerprint: "r", itemCount: roadmapPlan.milestones.length }), reconciler: ({ status }) => ({ reconciled: true, outcome: status === "succeeded" ? "completed" : "shelved" }) };
  const service = new SwarmService({
    cwd,
    config: { enabled: true, limits: { maxConcurrentAttempts: 1 } },
    roleRegistry: roleRegistry(),
    executor: adapter,
    roadmapApplier: roadmap.applier,
    roadmapReconciler: roadmap.reconciler,
    resolveAttempt: (args) => adapter.resolveAttempt(args),
  });
  const run = service.create({
    task: "Collect offline swarm evidence through a real RPC child",
    members: [
      { handle: "scout", roleId: "researcher", brief: "Collect evidence through the RPC sidecar" },
      { handle: "critic", roleId: "reviewer", brief: "Review the collected evidence" },
    ],
    tasks: [
      { taskId: "task_collect", ownerHandle: "scout", scope: "Collect evidence", acceptanceCriteria: ["Evidence collected"], priority: 5 },
      { taskId: "task_review", ownerHandle: "critic", scope: "Review evidence", acceptanceCriteria: ["Review recorded"], dependencies: ["task_collect"] },
    ],
    bindRoadmap: true,
  });
  // Regression: ambient swarm config in the parent must not cross into the
  // child. The child receives only its own capability binding, never the
  // parent's ambient PI_SWARM_* settings or a parent binding.
  const ambientSwarm = { PI_SWARM_ENABLED: "1", PI_SWARM_MAX_MEMBERS: "3", PI_SWARM_RUN_ID: "swarm_ambient000000000", PI_SWARM_TOKEN: "a".repeat(64) };
  Object.assign(process.env, ambientSwarm);
  const driven = await service.drive(run.runId, { maxSteps: 8 });
  assert.equal(driven.terminal, true);
  assert.equal(driven.reason, "succeeded");
  const projection = service.projection(run.runId);
  assert.equal(projection.run.state, "succeeded");
  assert.equal(projection.counts.attempts, 2);
  assert.ok(projection.attempts.every((attempt) => attempt.status === "settled"));
  assert.ok(projection.attempts.every((attempt) => typeof attempt.subagentId === "string" && attempt.subagentId.startsWith("sub_")));
  assert.ok(projection.attempts.every((attempt) => typeof attempt.receiptId === "string" && attempt.receiptId.length > 0), "every attempt carries a launch receipt");
  assert.equal(projection.attempts.every((attempt) => attempt.disposition === "completed"), true);
  const detail = service.detail(run.runId, { includeBodies: true });
  assert.equal(detail.posts.length, 1, "the RPC child's post was ingested through the real channel");
  assert.equal(detail.posts[0].body, "rpc child evidence collected");
  assert.equal(detail.posts[0].authorHandle, "scout");

  const envDumpContent = JSON.parse(fs.readFileSync(envDump, "utf8"));
  const childArgs = JSON.parse(fs.readFileSync(argsDump, "utf8"));
  const toolsFlag = childArgs.indexOf("--tools");
  assert.ok(toolsFlag > -1, "the child launch names an explicit tool allowlist");
  const childTools = String(childArgs[toolsFlag + 1]).split(",");
  assert.deepEqual(childTools.filter((name) => name.startsWith("swarm_")).sort(), ["swarm_inbox", "swarm_post", "swarm_yield"], "the child tool allowlist exposes the swarm channel, not just registers it");
  const childContract = JSON.parse(Buffer.from(envDumpContent.PI_ROLE_CONTRACT_B64, "base64url").toString("utf8"));
  assert.deepEqual(childContract.toolPolicy.allowedTools.filter((name) => name.startsWith("swarm_")).sort(), ["swarm_inbox", "swarm_post", "swarm_yield"], "the sidecar policy allows the channel tools it registers");
  assert.equal(envDumpContent.PI_ROLE_SIDECAR, "1", "the child is launched as a role sidecar");
  assert.equal(childContract.budget, null, "the sidecar enforces no model-call, tool-call or submission-phase budget");
  assert.deepEqual(Object.keys(envDumpContent).filter((key) => key.startsWith("PI_SWARM_")).sort(), ["PI_SWARM_ATTEMPT_ID", "PI_SWARM_CONTROL_DIR", "PI_SWARM_MAX_POST_CHARS", "PI_SWARM_MEMBER_ID", "PI_SWARM_RUN_ID", "PI_SWARM_TOKEN"].sort(), "only the swarm capability binding is forwarded");
  assert.equal(envDumpContent.PI_SWARM_ENABLED, undefined, "ambient swarm admission config is not forwarded");
  assert.equal(envDumpContent.PI_SWARM_MAX_MEMBERS, undefined, "ambient swarm limit config is not forwarded");
  for (const key of Object.keys(ambientSwarm)) delete process.env[key];

  // The subagent records carry swarm lineage metadata and no provider call leaked.
  const records = subagents.listSubagents({ parentSessionId: "sess_swarm_e2e" });
  assert.equal(records.length, 2);
  assert.ok(records.every((record) => record.metadata.swarmRunId === run.runId));
  assert.ok(records.every((record) => record.status === "succeeded"));
  assert.ok(records.every((record) => record.budget === null), "the real subagent records carry no budget, so no wall clock or queue limit applies");

  await service.close();
  console.log("swarm-subagent-executor tests passed");
})().catch((error) => {
  console.error(error);
  process.exitCode = 1;
});
