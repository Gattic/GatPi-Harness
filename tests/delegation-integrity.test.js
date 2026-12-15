"use strict";
const assert = require("node:assert/strict");
const { test } = require("node:test");
const { AgentRoleRegistry, TopologyExecutionEngine, TopologyRegistry } = require("../src/multi-agent-topologies");
const { SwarmSubagentExecutor } = require("../src/swarm-subagent-executor");

function recoveryFixture(role, artifact) {
  const runId = "swarm_example";
  const attempt = { subagentId: "sub_example", attemptId: "attempt_one", memberId: "member_one", taskId: "task_one", taskRevision: 2 };
  const task = { taskId: attempt.taskId, revision: 2, ownerMemberId: attempt.memberId, expectedArtifacts: [artifact] };
  const candidate = { digest: "a".repeat(64), patchHash: "b".repeat(64), changedPaths: [{ path: "src/a", afterHash: "target" }] };
  const state = { tasks: { task_one: task }, members: { member_one: { roleId: role } }, candidate };
  const record = {
    id: attempt.subagentId, role, parentSessionId: "original", status: "succeeded", receiptId: "receipt",
    metadata: { swarmRunId: runId, swarmAttemptId: attempt.attemptId, swarmMemberId: attempt.memberId, swarmTaskId: task.taskId, swarmTaskRevision: 2, swarmCandidateDigest: candidate.digest },
    seedPatchHashes: [candidate.patchHash], workspace: { patchHash: "captured" },
    result: { status: "succeeded", subagentId: attempt.subagentId, receiptId: "receipt", submitted_result: { summary: "done", verification: { status: "passed", evidence: ["checked"], testCommands: ["npm test"] } } },
  };
  const capture = { subagentId: record.id, patchBytes: 10, patchHash: "captured", patchFile: "proposal.patch", changedPaths: [{ path: "src/a", afterHash: "edited" }] };
  const executor = new SwarmSubagentExecutor({
    parentSessionId: "new-session", roleRegistry: new AgentRoleRegistry(),
    subagents: {
      createSubagent: assert.fail, launchSubagent: assert.fail, awaitSubagent: assert.fail,
      listSubagents: ({ parentSessionId } = {}) => !parentSessionId || parentSessionId === record.parentSessionId ? [record] : [],
      getSubagent: ({ subagentId }) => subagentId === record.id ? record : null,
    },
    workspaces: { rootDir: "/workspaces", readCapture: () => capture },
  });
  return { attempt, record, capture, state, executor, resolve: () => executor.resolveAttempt({ runId, attempt, state }) };
}

test("restart resolves by identity and does not lose candidate divergence or trust stale evidence", () => {
  const f = recoveryFixture("patch-reviewer", "verification_receipt");
  const resolved = f.resolve();
  assert.equal(resolved.settled, true);
  assert.deepEqual(resolved.verification.workspaceDivergence, ["src/a"]);
  assert.equal(resolved.verification.candidateDigest, f.state.candidate.digest);
  f.capture.changedPaths = f.state.candidate.changedPaths;
  assert.deepEqual(f.resolve().verification.workspaceDivergence, []);
  f.executor.workspaces.readCapture = () => { throw new Error("gone"); };
  assert.deepEqual(f.resolve().verification.workspaceDivergence, ["(verifier workspace capture unavailable)"]);
  f.state.candidate.digest = "d".repeat(64);
  assert.equal(f.resolve().settled, false);
});

test("recovery requires one child matching the reservation, member role, receipt and seed", () => {
  const f = recoveryFixture("patch-reviewer", "verification_receipt");
  delete f.attempt.subagentId;
  assert.equal(f.resolve().settled, true);
  f.executor.subagents.listSubagents = () => [f.record, { ...f.record, id: "second" }];
  assert.equal(f.resolve().settled, false);
  f.attempt.subagentId = f.record.id;
  f.record.result.receiptId = "different";
  assert.equal(f.resolve().settled, false);
  f.record.result.receiptId = f.record.receiptId;
  f.record.seedPatchHashes = [];
  assert.equal(f.resolve().settled, false);
  f.record.seedPatchHashes = [f.state.candidate.patchHash];
  delete f.record.metadata.swarmCandidateDigest;
  assert.equal(f.resolve().settled, false, "a legacy record with no digest cannot attest a candidate");
  f.record.metadata.swarmCandidateDigest = f.state.candidate.digest;
  f.record.role = "researcher";
  assert.equal(f.resolve().settled, false, "a different role cannot bypass workspace verification");
});

test("recovery restores producer patches and refuses unrelated records, stale tasks and missing captures", () => {
  const f = recoveryFixture("coder", "proposed_patch");
  const patch = f.resolve().artifacts.find(item => item.type === "proposed_patch");
  assert.equal(patch.revision, 2);
  assert.equal(patch.artifact.patchHash, f.capture.patchHash);
  f.record.metadata.swarmRunId = "another";
  assert.equal(f.resolve().settled, false);
  f.record.metadata.swarmRunId = "swarm_example";
  f.state.tasks.task_one.revision++;
  assert.equal(f.resolve().settled, false);
  f.state.tasks.task_one.revision--;
  f.capture.subagentId = "sub_other";
  assert.equal(f.resolve().settled, false);
});

const node = (id, roleId = "probe") => ({ id, roleId });
const edge = (source, target) => ({ source, target, condition: "always" });
function engine(agentExecutor, topologyRegistry) {
  const roleRegistry = new AgentRoleRegistry({ roles: [
    { roleId: "probe", retryPolicy: { maxRetries: 0 } },
    { roleId: "strict", outputSchema: { type: "object", required: ["answer"], properties: { answer: { type: "string" } } } },
  ] });
  return new TopologyExecutionEngine({ roleRegistry, topologyRegistry, agentExecutor });
}

test("an invalid envelope cannot supply a successful dependency even on an unconditional edge", async () => {
  const called = [];
  const result = await engine(async ({ node }) => { called.push(node.id); return { payload: {} }; }).execute({
    topologyId: "schema", failurePolicy: "continue-on-error", nodes: [node("bad", "strict"), node("consumer")], edges: [edge("bad", "consumer")],
  });
  assert(!called.includes("consumer"));
  assert.equal(result.results[0].status, "failed");
  assert.equal(result.results[0].validation.status, "invalid");
  assert.equal(result.errors[0].code, "AGENT_RESULT_SCHEMA_INVALID");
  assert.equal(result.joinDecisions[0].successfulInputs, 0);
});

test("a worker cannot vote twice for a quorum", async () => {
  await assert.rejects(engine(assert.fail).execute({
    topologyId: "quorum", nodes: [node("a"), node("b"), { ...node("reduce"), joinPolicy: { mode: "quorum" } }],
    edges: [edge("a", "reduce"), edge("a", "reduce"), edge("b", "reduce")],
  }), /duplicate edge/);
});

test("fail-fast aborts and drains active siblings before fallback", async () => {
  const order = [];
  const registry = new TopologyRegistry({ topologies: [{ topologyId: "fallback", nodes: [node("fallback")] }] });
  const result = await engine(async ({ node, run }) => {
    if (node.id === "failed") throw new Error("primary failed");
    if (node.id === "sibling") {
      await new Promise(setImmediate);
      order.push(run.signal?.aborted ? "aborted" : "not-aborted");
      await new Promise(setImmediate);
    }
    order.push(node.id);
    return { summary: "done" };
  }, registry).execute({ topologyId: "fast", fallbackTopology: "fallback", nodes: [node("failed"), node("sibling")] });
  assert.equal(result.status, "succeeded");
  assert.deepEqual(order, ["aborted", "sibling", "fallback"]);
});

test("a timed-out handler is aborted and drained before its fallback starts", async () => {
  const order = [];
  const registry = new TopologyRegistry({ topologies: [{ topologyId: "fallback", nodes: [node("fallback")] }] });
  const result = await engine(async ({ node, context }) => {
    if (node.id === "slow") {
      await new Promise(resolve => setTimeout(resolve, 30));
      order.push(context.signal.aborted ? "aborted" : "not-aborted");
    }
    order.push(node.id);
    return { summary: "done" };
  }, registry).execute({ topologyId: "timeouts", fallbackTopology: "fallback", nodes: [{ ...node("slow"), timeoutMs: 5 }] });
  assert.equal(result.status, "succeeded");
  assert.deepEqual(order, ["aborted", "slow", "fallback"]);
});

test("tool abort stops downstream work and cannot be converted to a success by fallback or final node", async () => {
  for (const final of [false, true]) {
    const controller = new AbortController();
    const calls = [];
    const registry = new TopologyRegistry({ topologies: [{ topologyId: "fallback", nodes: [node("fallback")] }] });
    const result = await engine(async ({ node }) => {
      calls.push(node.id);
      controller.abort();
      return { summary: "done" };
    }, registry).execute({ topologyId: "cancel", fallbackTopology: "fallback", nodes: final ? [node("first")] : [node("first"), node("later")], edges: final ? [] : [edge("first", "later")] }, {}, { piContext: { signal: controller.signal } });
    assert.deepEqual(calls, ["first"]);
    assert.equal(result.status, "cancelled");
  }
});

test("a non-cooperative handler cannot hang the run or overlap a retry, dependent or fallback", { timeout: 3000 }, async () => {
  const calls = [];
  const registry = new TopologyRegistry({ topologies: [{ topologyId: "fallback", nodes: [node("fallback")] }] });
  const pending = Promise.withResolvers();
  let context;
  const subject = engine(async args => {
    calls.push(args.node.id);
    context = args.context;
    return pending.promise;
  }, registry);
  try {
    const result = await subject.execute({
      topologyId: "stuck", failurePolicy: "continue-on-error", fallbackTopology: "fallback",
      nodes: [{ ...node("stuck"), timeoutMs: 5, retryPolicy: { maxRetries: 1 } }, node("later")],
      edges: [edge("stuck", "later")],
    });
    assert.equal(context.signal.aborted, true);
    assert.equal(result.status, "failed");
    assert.equal(result.nodeStates.find(item => item.nodeId === "stuck").status, "timed-out");
    assert.ok(result.errors.some(error => error.code === "AGENT_TIMEOUT" && /did not drain/.test(error.message)));
    assert.deepEqual(calls, ["stuck"]);
  } finally { pending.resolve({ summary: "late" }); }
});

test("direct tools receive the attempt signal and a stalled tool cannot hold the topology", { timeout: 3000 }, async () => {
  const roleRegistry = new AgentRoleRegistry({ roles: [{ roleId: "reader", allowedTools: ["read"], retryPolicy: { maxRetries: 0 } }] });
  let toolSignal;
  const subject = new TopologyExecutionEngine({ roleRegistry, tools: {
    read: (file, { signal }) => {
      assert.equal(file, "README.md");
      toolSignal = signal;
      return new Promise(() => {});
    },
  } });
  const result = await subject.execute({ topologyId: "stalled-tool", nodes: [{ ...node("tool", "reader"), tool: "read", args: ["README.md"], timeoutMs: 5 }] });
  assert.equal(toolSignal.aborted, true);
  assert.equal(result.status, "failed");
  assert.equal(result.errors[0].code, "AGENT_TIMEOUT");
});

test("a stuck sibling cannot turn a fail-fast abort into an overlapping fallback", { timeout: 3000 }, async () => {
  const calls = [];
  const registry = new TopologyRegistry({ topologies: [{ topologyId: "fallback", nodes: [node("fallback")] }] });
  const result = await engine(async ({ node }) => {
    calls.push(node.id);
    if (node.id === "sibling") return new Promise(() => {});
    throw new Error("primary failed");
  }, registry).execute({ topologyId: "abort-stuck", fallbackTopology: "fallback", nodes: [node("failed"), node("sibling")] });
  assert.equal(result.status, "failed");
  assert.deepEqual(calls.sort(), ["failed", "sibling"]);
  assert.ok(result.errors.some(error => /did not drain/.test(error.message)));
});
