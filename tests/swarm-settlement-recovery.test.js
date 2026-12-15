"use strict";
const assert = require("node:assert/strict");
const { test } = require("node:test");
const { tmpFixture } = require("./helpers/tmp-fixture");
const { makeService, baseInput } = require("./helpers/swarm-fixture");
const channel = require("../src/swarm-child-channel");

function receipt(task) {
  return { resultStatus: "succeeded", artifacts: [{ artifactId: `artifact_${task.taskId}`, taskId: task.taskId, type: "evidence_packet", artifact: { summary: "findings" } }] };
}

test("a partial member's yield survives a parallel batch and an interruption before journal publication", async () => {
  const cwd = tmpFixture("pi-swarm-yield-restart-");
  const sibling = Promise.withResolvers();
  const { service } = makeService(cwd, { handler: async ({ task, binding }) => {
    if (task.taskId === "task_collect") channel.writeSwarmYield({ binding, disposition: "needs_input" });
    else await sibling.promise;
    return receipt(task);
  } });
  const input = baseInput();
  input.tasks[1].dependencies = [];
  const { runId } = service.create(input, { defer: true });
  const journal = service.journal(runId);
  const batch = service.launchBatch(runId, Object.values(journal.state().tasks).map(task => ({ memberId: task.ownerMemberId, taskId: task.taskId })));
  await new Promise(setImmediate);
  const partial = Object.values(journal.state().attempts).find(attempt => attempt.taskId === "task_collect");
  const dir = service.controlDir(runId);
  try { assert.equal(channel.readSwarmYield(dir, partial.attemptId)?.disposition, "needs_input"); }
  finally { sibling.resolve(); }
  const settled = await batch;
  const write = journal.storage.writeJsonl;
  journal.storage.writeJsonl = () => { throw new Error("interrupted before rename"); };
  assert.throws(() => service.applySettlement(runId, settled.find(item => item.attemptId === partial.attemptId)), /interrupted before rename/);
  journal.storage.writeJsonl = write;
  assert.equal(channel.readSwarmYield(dir, partial.attemptId).disposition, "needs_input");
  await service.close();

  const restarted = makeService(cwd).service;
  restarted.resolveAttempt = ({ attempt, state }) => ({ settled: true, ...receipt(state.tasks[attempt.taskId]) });
  try {
    const recovered = await restarted.reconcile({ runId });
    assert.equal(recovered.resolved.length, 2);
    const state = restarted.journal(runId).state();
    assert.equal(state.attempts[partial.attemptId].disposition, "needs_input");
    assert.equal(state.tasks.task_collect.status, "assigned");
    assert.equal(state.tasks.task_review.status, "settled");
    assert.equal(channel.readSwarmYield(dir, partial.attemptId), null);
    assert.equal(restarted.executor.calls.length, 0);
  } finally { await restarted.close(); }
});
