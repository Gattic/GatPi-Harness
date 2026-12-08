"use strict";

// Launch policy regressions from field data: per-launch effort with Pi's
// thinking-level clamp, effort-consistent wall clocks, queue admission
// warnings, worktree-based isolated workspaces and patch transfer, coder
// aliases, task-free preflight, and failure telemetry.

const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const { execFileSync } = require("node:child_process");
const { AgentRoleRegistry } = require("../src/multi-agent-topologies");
const { selectRoleInferenceProfile, scaleBudgetForThinking } = require("../src/role-contracts");
const { SubagentRunner, SubagentService } = require("../src/subagents");
const { createRpcBudgetTracker } = require("../src/subagent-result-validator");
const { tmpFixture } = require("./helpers/tmp-fixture");

const roles = new AgentRoleRegistry();
const coder = roles.get("coder");
const researcher = roles.get("researcher");
const reviewer = roles.get("reviewer");

function project(prefix) {
  const cwd = tmpFixture(prefix);
  const git = (args) => execFileSync("git", args, { cwd, stdio: "pipe" }).toString();
  fs.writeFileSync(path.join(cwd, "README.md"), "Launch policy fixture.\n");
  fs.writeFileSync(path.join(cwd, ".gitignore"), ".pi/\n.worktrees/\n");
  git(["init", "-q"]); git(["add", "."]);
  git(["-c", "user.name=Fixture", "-c", "user.email=fixture@invalid", "-c", "commit.gpgsign=false", "-c", "core.hooksPath=/dev/null", "commit", "-qm", "fixture"]);
  return { cwd, git };
}

// Aliases resolve the role the field asked for by other names.
assert.equal(roles.resolve("code").roleId, "coder");
assert.equal(roles.resolve("implementer").roleId, "coder");

// A per-launch effort beats both the role default from the environment and the contract.
const launchProfile = selectRoleInferenceProfile(reviewer.modelPolicy, { roleId: "reviewer", inheritedModel: "p/parent", inheritedThinkingLevel: "low", launchEffort: "medium", env: { PI_ROLE_THINKING_REVIEWER: "xhigh" } });
assert.equal(launchProfile.selectedThinkingLevel, "medium");
assert.equal(launchProfile.thinkingPolicySource, "launch");
assert.throws(() => selectRoleInferenceProfile(reviewer.modelPolicy, { roleId: "reviewer", launchEffort: "max", inheritedModel: "p/parent", env: {} }), /invalid subagent effort: max/, "only the four documented effort levels are accepted per launch");

// Wall clock covers the model calls at the effective level; a larger contract value is a floor.
assert.equal(scaleBudgetForThinking(coder.budget, "medium").wallClockMs, 480000);
assert.equal(scaleBudgetForThinking(coder.budget, "high").wallClockMs, 720000);
assert.equal(scaleBudgetForThinking(roles.get("verifier").budget, "low").wallClockMs, 540000, "command-dominated verifier runs keep their contract wall clock");
assert.equal(scaleBudgetForThinking(null, "high"), null, "unbudgeted roles stay unbudgeted");

// Pi clamps xhigh to high on a model without an xhigh mapping; the launch must expect the clamped level.
const clamped = { off: "off", minimal: "minimal", low: "low", medium: "medium", high: "high", xhigh: "high", max: "high" };
const availableModels = [{ provider: "sparky0", id: "DeepSeek-V4.1-Flash-1017", clampedThinkingLevels: clamped }];
const savedEnv = { model: process.env.PI_ROLE_MODEL_RESEARCHER, thinking: process.env.PI_ROLE_THINKING_RESEARCHER };
try {
  delete process.env.PI_ROLE_MODEL_RESEARCHER;
  delete process.env.PI_ROLE_THINKING_RESEARCHER;
  const launch = new SubagentRunner().rpcArgs({ id: "clamp", effort: "xhigh", roleContract: researcher, toolPolicy: researcher.toolPolicy }, { cwd: process.cwd(), model: { provider: "sparky0", id: "DeepSeek-V4.1-Flash-1017" }, thinkingLevel: "low", availableModels });
  assert.equal(launch.args[launch.args.indexOf("--thinking") + 1], "high");
  assert.equal(launch.env.PI_ROLE_EXPECTED_THINKING_LEVEL, "high", "the sidecar expects the level the child will actually run");
  assert.equal(launch.provenance.requestedThinkingLevel, "xhigh");
  assert.equal(launch.provenance.selectedThinkingLevel, "high");
  assert.equal(launch.provenance.thinkingPolicySource, "launch");
} finally {
  for (const [name, value] of [["PI_ROLE_MODEL_RESEARCHER", savedEnv.model], ["PI_ROLE_THINKING_RESEARCHER", savedEnv.thinking]]) {
    if (value === undefined) delete process.env[name]; else process.env[name] = value;
  }
}

const oldFixtureResult = process.env.PI_SUBAGENT_EXECUTION_FIXTURE_RESULT;
(async () => {
  const { cwd, git } = project("pi-launch-policy-");
  const service = new SubagentService({ cwd });
  const inference = { inheritedModel: "sparky0/DeepSeek-V4.1-Flash-1017", inheritedThinkingLevel: "low", availableModels };

  // Task-free preflight is a role question, not an error.
  const roleOnly = service.preflightSubagent({ parentSessionId: "sess_policy", role: "researcher", roleContract: researcher, effort: "xhigh", ...inference });
  assert.equal(roleOnly.allowed, true, JSON.stringify(roleOnly.reasons));
  assert.equal(roleOnly.taskHash, null);
  assert.equal(roleOnly.effective.requestedThinkingLevel, "xhigh");
  assert.equal(roleOnly.effective.thinkingLevel, "high", "preflight reports the clamped effective level");
  assert.equal(roleOnly.effective.budget.wallClockMs, researcher.budget.maxModelCalls * 90000, "the wall clock follows the effective level");
  assert.equal(service.preflightSubagent({ parentSessionId: "sess_policy", roleContract: researcher, effort: "extreme", ...inference }).reasons.includes("effort-invalid"), true);

  const created = service.createSubagent({ parentSessionId: "sess_policy", role: "researcher", task: "Map the launch fixture.", roleContract: researcher, effort: "xhigh", ...inference });
  assert.equal(created.effort, "xhigh");
  assert.equal(created.budget.wallClockMs, researcher.budget.maxModelCalls * 90000, "the record budget is scaled before launch");
  assert.throws(() => service.createSubagent({ parentSessionId: "sess_policy", task: "bad effort", roleContract: researcher, effort: "extreme" }), (error) => error.code === "SUBAGENT_EFFORT_INVALID");

  // Queue admission: one slot busy for longer than the queue budget is reported before launch.
  const running = service.store.get(created.id);
  Object.assign(running, { status: "running", startedAt: new Date().toISOString(), owner: { pid: process.pid, startTime: null } });
  service.store.save(running);
  const queued = service.preflightSubagent({ parentSessionId: "sess_policy_2", task: "Wait behind the researcher.", roleContract: reviewer, ...inference }, { concurrency: 1 });
  assert.equal(queued.allowed, true, "a queue risk warns but does not block");
  assert.equal(queued.decision, "degraded");
  assert(queued.degradations.includes("queue-wait-may-exceed-budget"));
  assert.equal(queued.queue.running, 1);
  assert(queued.queue.worstCaseWaitMs > reviewer.budget.maxQueueWaitMs && queued.queue.worstCaseWaitMs <= created.budget.wallClockMs, "the worst-case wait is bounded by the running child's budget");
  const free = service.preflightSubagent({ parentSessionId: "sess_policy_2", task: "Run beside the researcher.", roleContract: reviewer, ...inference }, { concurrency: 2 });
  assert.equal(free.queue.worstCaseWaitMs, 0, "a free slot means no queue wait");
  assert.equal(free.degradations.includes("queue-wait-may-exceed-budget"), false);
  Object.assign(running, { status: "cancelled" });
  service.store.save(running);

  // Worktree placement: the coder forks from the named project worktree and its patch applies there.
  const worktree = path.join(cwd, ".worktrees", "feature");
  git(["worktree", "add", "-q", "-b", "feature", worktree]);
  fs.writeFileSync(path.join(worktree, "feature.txt"), "feature work in progress\n");
  assert.throws(() => service.createSubagent({ parentSessionId: "sess_policy", task: "outside", roleContract: coder, worktree: path.dirname(cwd) }), (error) => error.code === "SUBAGENT_WORKTREE_INVALID");
  assert.equal(service.preflightSubagent({ parentSessionId: "sess_policy", task: "not a checkout", roleContract: coder, worktree: path.join(cwd, ".git") }).reasons.includes("worktree-invalid"), true);
  process.env.PI_SUBAGENT_EXECUTION_FIXTURE_RESULT = "worktree fixture";
  const coderRecord = service.createSubagent({ parentSessionId: "sess_worktree", role: "coder", task: "Propose a patch on the feature worktree.", roleContract: coder, worktree: ".worktrees/feature" });
  assert.equal(coderRecord.worktreeRoot, fs.realpathSync(worktree));
  const result = await service.runSubagent({ subagentId: coderRecord.id, context: { model: { provider: "test", id: "fixture" }, thinkingLevel: "high" } });
  assert.equal(result.status, "succeeded", JSON.stringify(result.termination));
  const preview = service.previewSubagentPatch({ subagentId: coderRecord.id });
  assert.equal(preview.parentRoot, fs.realpathSync(worktree), "the preview targets the worktree, not the session checkout");
  assert.deepEqual(preview.changedPaths, ["subagent-fixture.txt"], "worktree changes are the baseline, not part of the proposal");
  const applied = await service.applySubagentPatch({ subagentId: coderRecord.id, preview, explicit: true, verify: async () => ({ status: "passed", evidence: ["fixture"] }) });
  assert.equal(applied.applied, true);
  assert.equal(fs.readFileSync(path.join(worktree, "subagent-fixture.txt"), "utf8"), "worktree fixture\n");
  assert.equal(fs.existsSync(path.join(cwd, "subagent-fixture.txt")), false, "the session checkout is untouched");
  assert.equal(git(["status", "--porcelain"]), "", "the session checkout stays clean");

  // A failed stream still reports what it consumed and which model answered.
  const tracker = createRpcBudgetTracker({ maxModelCalls: 8, maxToolCalls: 8 });
  assert.deepEqual(tracker.snapshot().tokenUsage, { input: null, output: null, cacheRead: null, cacheWrite: null, totalTokens: null, cost: { total: null } }, "no completed call means unknown usage");
  tracker.observe({ type: "message_start", message: { role: "assistant" } });
  tracker.observe({ type: "message_end", message: { role: "assistant", provider: "sparky0", model: "DeepSeek-V4.1-Flash-1017", usage: { input: 100, output: 20, cacheRead: 0, cacheWrite: 0, totalTokens: 120, cost: { total: 0.5 } } } });
  tracker.observe({ type: "message_start", message: { role: "assistant" } });
  tracker.observe({ type: "message_end", message: { role: "assistant", provider: "sparky0", model: "DeepSeek-V4.1-Flash-1017", thinkingLevel: "high", usage: { input: 50, output: 10, cacheRead: 5, cacheWrite: 0, totalTokens: 65, cost: { total: 0.25 } } } });
  const streamed = tracker.snapshot();
  assert.equal(streamed.effectiveModel, "sparky0/DeepSeek-V4.1-Flash-1017");
  assert.equal(streamed.effectiveThinkingLevel, "high", "the thinking level Pi recorded on the response is reported");
  assert.deepEqual(streamed.tokenUsage, { input: 150, output: 30, cacheRead: 5, cacheWrite: 0, totalTokens: 185, cost: { total: 0.75 } });
  assert.deepEqual(streamed.token_usage, streamed.tokenUsage);

  console.log("subagent launch policy tests passed");
})().catch((error) => { console.error(error); process.exitCode = 1; }).finally(() => {
  if (oldFixtureResult === undefined) delete process.env.PI_SUBAGENT_EXECUTION_FIXTURE_RESULT;
  else process.env.PI_SUBAGENT_EXECUTION_FIXTURE_RESULT = oldFixtureResult;
});
