"use strict";

/**
 * Boundary adapter tests: extensions only reach swarm internals through this
 * surface, so the adapter must keep one durable service per boundary, bind the
 * parent session/launch context per run, and refuse disabled operation cleanly.
 */

const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const { tmpFixture } = require("./helpers/tmp-fixture");
const { roleRegistry } = require("./helpers/swarm-fixture");
const { SwarmAdapter, MUTATING_CONTROL_OPERATIONS } = require("../src/integration-boundary/swarm");

function fakeSubagents() {
  let counter = 0;
  const records = new Map();
  const created = [];
  const launches = [];
  return {
    created,
    launches,
    createSubagent(args) {
      counter += 1;
      const id = `sub_adapter_${counter}`;
      created.push({ id, parentSessionId: args.parentSessionId, role: args.role });
      records.set(id, { id, status: "created", metadata: args.metadata || {}, launchDigest: `digest_${counter}` });
      return { id, launchDigest: `digest_${counter}` };
    },
    launchSubagent({ subagentId, context }) { launches.push({ subagentId, context }); return { launched: true }; },
    async awaitSubagent({ subagentId }) {
      const record = records.get(subagentId);
      record.status = "succeeded";
      return {
        status: "succeeded",
        subagent_id: subagentId,
        receiptId: `receipt_${subagentId}`,
        submitted_result: { summary: "adapter evidence packet", evidence: [{ kind: "trace", ref: "adapter-fixture" }] },
        diagnostics: { token_usage: { totalTokens: 11, cost: { total: 0 } } },
      };
    },
    interruptSubagent() { return { acknowledged: true }; },
    listSubagents() { return [...records.values()]; },
    getSubagent({ subagentId }) { return records.get(subagentId) || null; },
  };
}

(async () => {
  // Disabled adapters stay inert and never construct a service.
  const disabledCwd = tmpFixture("pi-swarm-adapter-disabled-");
  const disabled = new SwarmAdapter({ enabled: false, cwd: disabledCwd });
  assert.equal(disabled.enabled, false);
  assert.equal(disabled.service, null);
  assert.equal(disabled.create({ task: "x" }).enabled, false);
  assert.equal(disabled.list().length, 0);
  assert.equal(fs.existsSync(path.join(disabledCwd, ".pi", "swarm")), false);

  assert.throws(() => new SwarmAdapter({ enabled: true, cwd: disabledCwd, roleRegistry: roleRegistry() }), /requires the subagent service/);
  assert.throws(() => new SwarmAdapter({ enabled: true, cwd: disabledCwd, subagents: fakeSubagents() }), /requires the role registry/);

  const cwd = tmpFixture("pi-swarm-adapter-");
  const published = [];
  const subagents = fakeSubagents();
  const adapter = new SwarmAdapter({
    enabled: true,
    cwd,
    config: { enabled: true, limits: { maxConcurrentAttempts: 1 } },
    subagents,
    roleRegistry: roleRegistry(),
    publish: (runId) => published.push(runId),
  });
  assert.ok(adapter.service);
  assert.ok(adapter.executor);

  const context = {
    parentSessionId: "sess_adapter",
    parentBranchId: "branch_adapter",
    launchContext: { cwd, model: { provider: "anthropic", id: "claude-test" }, thinkingLevel: "high", executionMode: "tool-rpc" },
  };
  const projection = adapter.create({
    task: "Produce a bounded evidence packet for the adapter fixture.",
    members: [
      { handle: "scout", roleId: "researcher", brief: "collect evidence" },
      { handle: "critic", roleId: "reviewer", brief: "review evidence" },
    ],
    tasks: [{ taskId: "task_collect", ownerHandle: "scout", scope: "collect bounded evidence", acceptanceCriteria: ["evidence registered"] }],
  }, context);
  const runId = projection.runId;
  assert.equal(projection.run.parentSessionId, "sess_adapter");
  // Create schedules the first pump itself, so the run's context must already be
  // bound under its run id; an unbound launch reaches the subagent runner without
  // executionMode and is rejected as SUBAGENT_EXECUTION_MODE_INVALID.
  assert.equal(adapter.contexts.has(runId), true, "create binds the per-run context under the run id");

  // A partial limits config must still produce complete scheduler arithmetic:
  // before the merge fix, a missing limit yielded NaN and no activation.
  const driven = await adapter.drive(runId, { maxSteps: 8 }, context);
  assert.equal(driven.terminal, true, `expected a terminal run, got ${driven.reason}`);
  assert.equal(driven.reason, "succeeded");

  const final = adapter.projection(runId);
  assert.equal(final.run.state, "succeeded");
  assert.equal(final.attempts.length, 1);
  assert.equal(final.attempts[0].subagentId, "sub_adapter_1");
  assert.equal(final.counts.artifacts, 1);
  assert.ok(published.includes(runId), "create and settlement publish the run");
  assert.ok(published.length >= 2);

  // The launched child carries the parent session and the canonical tool-rpc
  // execution mode the runner requires, not the executor's unbound fallback.
  assert.equal(subagents.created.length, 1);
  assert.equal(subagents.created[0].parentSessionId, "sess_adapter");
  assert.equal(subagents.launches.length, 1);
  assert.equal(subagents.launches[0].context.executionMode, "tool-rpc");
  assert.equal(subagents.launches[0].context.cwd, cwd);

  // The per-run context is what the executor used; binding fills in the parent
  // session from durable state when a caller only supplies launch context.
  assert.equal(adapter.contexts.get(runId).parentSessionId, "sess_adapter");
  assert.equal(adapter.bindContext(runId, { launchContext: {} }).parentSessionId, "sess_adapter");
  assert.equal(adapter.bindContext(runId, { launchContext: {} }).parentBranchId, "branch_adapter");

  assert.deepEqual(MUTATING_CONTROL_OPERATIONS, ["pause", "resume", "cancel"]);
  assert.throws(() => adapter.control("apply", { runId }), /unknown swarm control operation/);

  // Operator pause/resume/cancel are the only mutating controls on the surface.
  const controlled = adapter.create({
    task: "Deferred control fixture.",
    members: [{ handle: "scout", roleId: "researcher", brief: "collect evidence" }],
    tasks: [{ taskId: "task_control", ownerHandle: "scout", scope: "collect evidence", acceptanceCriteria: ["evidence registered"] }],
  }, context, { defer: true });
  const controlledId = controlled.runId;
  assert.equal(controlled.run.state, "running");
  const paused = adapter.control("pause", { runId: controlledId, actor: { kind: "operator", id: "operator" } });
  assert.equal(paused.run.state, "paused");
  const resumed = adapter.control("resume", { runId: controlledId, actor: { kind: "operator", id: "operator" } });
  assert.equal(resumed.run.state, "running");
  const cancelled = adapter.control("cancel", { runId: controlledId, actor: { kind: "operator", id: "operator" } });
  assert.equal(cancelled.run.state, "cancelling");
  const drained = await adapter.drive(controlledId, { maxSteps: 4 }, context);
  assert.equal(drained.terminal, true);
  assert.equal(adapter.projection(controlledId).run.state, "cancelled");

  const exported = adapter.export({ runId });
  assert.equal(exported.runId, runId);
  assert.ok(exported.events.length > 0);
  assert.equal(adapter.graph(runId).runId, runId);
  assert.equal(adapter.artifacts(runId).length, 1);
  assert.equal(adapter.list({ limit: 5 }).length, 2);
  const unsubscribe = adapter.subscribe(() => {});
  assert.equal(typeof unsubscribe, "function");
  unsubscribe();

  // The extension caches the boundary per working directory, so this adapter
  // outlives one parent session: /new closes that session's orchestration and
  // the next session reuses the adapter. The run it creates there must be
  // driven by its own scheduled pump, not sit `running` under a live owner with
  // no activation.
  const closedService = adapter.service;
  await adapter.close({ cancelActive: true, reason: "session_shutdown:new" });
  assert.equal(closedService.closed, true);
  assert.notEqual(adapter.service, closedService, "close binds a fresh service for the next session");
  assert.equal(adapter.contexts.size, 0, "the closed session's launch contexts are dropped");
  const nextSession = { ...context, parentSessionId: "sess_adapter_next" };
  const reused = adapter.create({
    task: "Produce evidence after the parent session was replaced.",
    members: [{ handle: "scout", roleId: "researcher", brief: "collect evidence" }],
    tasks: [{ taskId: "task_next", ownerHandle: "scout", scope: "collect bounded evidence", acceptanceCriteria: ["evidence registered"], expectedArtifacts: ["evidence_packet"] }],
  }, nextSession);
  const waitUntil = Date.now() + 5000;
  while (!adapter.projection(reused.runId).run.terminal && Date.now() < waitUntil) await new Promise((resolve) => setTimeout(resolve, 5));
  const reusedFinal = adapter.projection(reused.runId);
  assert.equal(reusedFinal.run.state, "succeeded", `the next session's run settles from its own pump, got ${reusedFinal.run.state}`);
  assert.equal(reusedFinal.counts.attempts, 1);
  assert.equal(subagents.created.at(-1).parentSessionId, "sess_adapter_next");

  // A run carried over a restart has no launch context in the new session. An
  // operator assignment wakes its member from a background pump; launching
  // then reached the subagent runner without an execution mode and failed the
  // member (SUBAGENT_EXECUTION_MODE_INVALID). The pump now leaves the member
  // runnable until a drive binds the session's context.
  const carried = adapter.create({
    task: "Carry a run over a parent restart.",
    members: [{ handle: "scout", roleId: "researcher", brief: "collect evidence" }],
    tasks: [{ taskId: "task_carried", ownerHandle: "scout", scope: "collect bounded evidence", acceptanceCriteria: ["evidence registered"], expectedArtifacts: ["evidence_packet"] }],
  }, nextSession, { defer: true });
  await adapter.close({ cancelActive: true, reason: "session_shutdown:restart" });
  const launchesBeforeAssign = subagents.created.length;
  adapter.assign({ runId: carried.runId, task: { taskId: "task_carried_extra", ownerHandle: "scout", scope: "collect more bounded evidence", acceptanceCriteria: ["evidence registered"], expectedArtifacts: ["evidence_packet"] }, actor: { kind: "operator", id: "operator" } });
  const unbound = await adapter.service.step(carried.runId);
  assert.equal(unbound.reason, "launch-context-unbound");
  assert.equal(unbound.quiescent, true);
  assert.equal(subagents.created.length, launchesBeforeAssign, "no child launches without a bound launch context");
  const waiting = adapter.projection(carried.runId);
  assert.equal(waiting.counts.attempts, 0, "no attempt is reserved and failed");
  assert.equal(waiting.members[0].status, "runnable", "the member stays runnable instead of failing");
  const restarted = { ...context, parentSessionId: "sess_adapter_restarted" };
  const carriedDriven = await adapter.drive(carried.runId, { maxSteps: 8 }, restarted);
  assert.equal(carriedDriven.reason, "succeeded", `the bound drive launches the waiting member, got ${carriedDriven.reason}`);
  assert.equal(subagents.launches.at(-1).context.executionMode, "tool-rpc");
  assert.equal(subagents.created.at(-1).parentSessionId, "sess_adapter_restarted", "the child launches under the session that bound it");
  await adapter.close();

  console.log("swarm-adapter tests passed");
})();
