"use strict";

/**
 * End-to-end editing run through real Pi RPC children.
 *
 * The `/swarm <task>` editing template runs through the real SwarmAdapter, the
 * real SubagentService and real `pi --mode rpc` children with the real role
 * sidecar. Only the model is scripted: an OpenAI-compatible stub server answers
 * each role (tests/fixtures/swarm-e2e/stub-model-server.js), so the whole path
 * - plan handoff, isolated workspaces, typed submissions, candidate build,
 * verification, application and post-apply tests - is exercised as an operator
 * runs it, without a network provider.
 *
 * The child reads its provider configuration from a temporary agent directory
 * (PI_CODING_AGENT_DIR), so the operator's own agent directory is never read or
 * written.
 */

const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const { execFileSync, spawnSync } = require("node:child_process");

// Every role runs on the stub model. The delegate default is read when the role
// contracts load, so the environment is set before any harness module loads.
for (const key of Object.keys(process.env)) {
  if (/^PI_ROLE_(MODEL|THINKING)_/.test(key) || key.startsWith("PI_SWARM_") || key === "PI_SUBAGENT_RPC_DEPTH" || key === "PI_SUBAGENT_PARENT_ID") delete process.env[key];
}
process.env.PI_ROLE_DELEGATE_MODEL = "stub/stub-model";

const { tmpFixture } = require("./helpers/tmp-fixture");
const { configureTestShell } = require("./helpers/shell-config");
const { StubModelServer, stubModelsConfig } = require("./fixtures/swarm-e2e/stub-model-server");

const PI_COMMAND = process.env.PI_SUBAGENT_RPC_COMMAND || "pi";
const piProbe = spawnSync(PI_COMMAND, ["--version"], { encoding: "utf8", stdio: ["ignore", "pipe", "pipe"], timeout: 30_000 });
if (piProbe.status !== 0 || process.platform === "win32" || !configureTestShell()) {
  console.log("swarm-e2e-real-rpc skipped (pi unavailable or no POSIX shell)");
  process.exit(0);
}

const { currentShell } = require("../src/shell-runtime");
const { SessionBranchManager, SnapshotStore } = require("../src/session-branches");
const { SubagentService, SubagentRunner } = require("../src/subagents");
const { AgentRoleRegistry } = require("../src/multi-agent-topologies");
const { SwarmAdapter } = require("../src/integration-boundary/swarm");
const { THINKING_LEVELS } = require("../src/role-contracts");

const TEST_COMMAND = "node --test test/version.test.js";
const GIT_ENV = { ...process.env, GIT_AUTHOR_NAME: "Pi Test", GIT_AUTHOR_EMAIL: "pi@example.invalid", GIT_COMMITTER_NAME: "Pi Test", GIT_COMMITTER_EMAIL: "pi@example.invalid" };

function git(cwd, args) {
  return execFileSync("git", args, { cwd, encoding: "utf8", env: GIT_ENV }).trim();
}

/** A small Node repository whose test pins the version the run must change. */
function scratchRepository() {
  const repo = fs.realpathSync(tmpFixture("pi-swarm-e2e-repo-"));
  git(repo, ["init", "-q", "-b", "main"]);
  fs.mkdirSync(path.join(repo, "lib"));
  fs.mkdirSync(path.join(repo, "test"));
  fs.writeFileSync(path.join(repo, "lib", "version.js"), "module.exports = { VERSION: \"0.1.0\" };\n");
  fs.writeFileSync(path.join(repo, "test", "version.test.js"), versionTest("0.1.0"));
  git(repo, ["add", "-A"]);
  git(repo, ["commit", "-q", "-m", "initial"]);
  return repo;
}

function versionTest(version) {
  return `const test = require("node:test");\nconst assert = require("node:assert/strict");\nconst { VERSION } = require("../lib/version");\ntest("version", () => assert.equal(VERSION, ${JSON.stringify(version)}));\n`;
}

function submit(args) {
  return { tool: "submit_role_result", args };
}

/** Per-role scripts: the lead plans, the coder edits two files and runs the test, the verifier runs the test. */
function editingScripts() {
  return {
    researcher: ({ turn }) => turn === 0
      ? submit({
          summary: "The version is pinned in lib/version.js and asserted by test/version.test.js; both change together.",
          findings: [{ id: "F1", statement: "lib/version.js exports VERSION 0.1.0" }],
          evidence: [{ kind: "inspection", source: "lib/version.js", observation: "VERSION is 0.1.0" }],
          roadmapPlan: { title: "Release 1.0.0", milestones: [{ title: "Bump the version", goals: ["lib/version.js exports VERSION 1.0.0", "test/version.test.js asserts 1.0.0"] }] },
        })
      : { text: "Submitted." },
    coder: ({ turn }) => {
      if (turn === 0) return { tool: "write", args: { path: "lib/version.js", content: "module.exports = { VERSION: \"1.0.0\" };\n" } };
      if (turn === 1) return { tool: "write", args: { path: "test/version.test.js", content: versionTest("1.0.0") } };
      if (turn === 2) return { tool: "bash", args: { command: TEST_COMMAND } };
      if (turn === 3) {
        return submit({
          summary: "Bumped lib/version.js to 1.0.0 and updated its test to assert the new version.",
          evidence: [{ kind: "edit", source: "lib/version.js", observation: "VERSION is 1.0.0" }],
          artifacts: [],
          proposedPatch: null,
          verification: { status: "passed", evidence: [{ kind: "command", command: TEST_COMMAND, observation: "passed" }] },
        });
      }
      return { text: "Submitted." };
    },
    "patch-reviewer": ({ turn }) => {
      if (turn === 0) return { tool: "bash", args: { command: TEST_COMMAND } };
      if (turn === 1) {
        return submit({
          summary: "The candidate sets VERSION to 1.0.0 and its test passes; the plan milestone is implemented.",
          findings: [],
          evidence: [{ kind: "command", command: TEST_COMMAND, observation: "1 test passed" }],
          verification: { status: "passed", evidence: [{ kind: "command", command: TEST_COMMAND, observation: "passed" }], testCommands: [TEST_COMMAND] },
        });
      }
      return { text: "Submitted." };
    },
  };
}

function launchContext(repo) {
  const clamped = Object.fromEntries(THINKING_LEVELS.map((level) => [level, "off"]));
  return {
    executionMode: "tool-rpc",
    cwd: repo,
    model: { provider: "stub", id: "stub-model" },
    thinkingLevel: "off",
    availableModels: [{ provider: "stub", id: "stub-model", clampedThinkingLevels: clamped }],
    rpc: { command: PI_COMMAND },
  };
}

function harness(repo) {
  const branchManager = new SessionBranchManager({ cwd: repo, store: new SnapshotStore(path.join(repo, ".pi", "session-branches")) });
  const parent = branchManager.createBranch({ type: "verification", name: "swarm-e2e-parent", states: { contextState: { sessionId: "sess_swarm_e2e" } } });
  const subagents = new SubagentService({ cwd: repo, branchManager, config: { maxConcurrentPerParent: 4 }, runner: new SubagentRunner() });
  const swarms = new SwarmAdapter({ enabled: true, cwd: repo, config: { enabled: true }, subagents, roleRegistry: new AgentRoleRegistry(), shell: currentShell() });
  const context = { parentSessionId: "sess_swarm_e2e", parentBranchId: parent.id, launchContext: launchContext(repo) };
  return { swarms, subagents, context };
}

/** Why each failed child failed, so an assertion names the cause instead of only the run state. */
function failedChildren(subagents) {
  return subagents.listSubagents({ parentSessionId: "sess_swarm_e2e" })
    .filter((record) => record.status !== "succeeded")
    .map((record) => {
      const stored = subagents.getSubagent({ subagentId: record.id });
      return { role: record.role, status: record.status, termination: stored?.result?.termination || record.termination || null, errors: stored?.result?.diagnostics?.errors || null };
    });
}

async function driveToSettlement(swarms, runId, context, timeoutMs = 240_000) {
  const deadline = Date.now() + timeoutMs;
  for (;;) {
    const result = await swarms.drive(runId, { maxSteps: 64 }, context);
    const state = swarms.projection(runId).run.state;
    if (["succeeded", "failed", "cancelled", "partial"].includes(state)) return swarms.projection(runId);
    if (Date.now() > deadline) throw new Error(`run ${runId} did not settle: ${JSON.stringify({ state, reason: result.reason })}`);
    await new Promise((resolve) => setTimeout(resolve, 200));
  }
}

(async () => {
  const agentDir = tmpFixture("pi-swarm-e2e-agent-");
  process.env.PI_CODING_AGENT_DIR = agentDir;
  const stub = await new StubModelServer({ scripts: editingScripts() }).start();
  fs.writeFileSync(path.join(agentDir, "models.json"), JSON.stringify(stubModelsConfig(stub.baseUrl)));
  try {
    // ---- Happy path: plan -> patch -> verified candidate -> applied and tested --
    const repo = scratchRepository();
    const { swarms, subagents, context } = harness(repo);
    const startedAt = Date.now();
    const created = swarms.createEditingRun("Release version 1.0.0", context);
    const projection = await driveToSettlement(swarms, created.runId, context);
    const run = projection.run;
    assert.equal(run.state, "succeeded", `the editing run settles succeeded: ${JSON.stringify({ terminalReason: run.terminalReason, failed: failedChildren(subagents), toolResults: stub.requests.filter((request) => request.lastToolResult).map((request) => [request.role, request.turn, request.lastToolResult]) })}`);
    assert.equal(run.terminalReason, "applied-and-tested");
    assert.equal(run.applied, true);
    assert.deepEqual(run.applyReceipt.tests.map((test) => [test.command, test.status]), [[TEST_COMMAND, "passed"]], "the verifier's command ran on the applied candidate and passed");
    assert.match(fs.readFileSync(path.join(repo, "lib", "version.js"), "utf8"), /1\.0\.0/, "the applied candidate holds the coder's change");
    const roles = new Set(stub.requests.map((request) => request.role));
    assert.deepEqual([...roles].sort(), ["coder", "patch-reviewer", "researcher"], "each member ran through a real child against the model");
    assert.deepEqual(projection.attempts.map((attempt) => attempt.resultStatus), ["succeeded", "succeeded", "succeeded"], `no attempt failed or retried: ${JSON.stringify(failedChildren(subagents))}`);
    console.log(`happy path settled in ${Date.now() - startedAt} ms`);
    await swarms.close();
  } finally {
    await stub.stop();
  }
  console.log("swarm-e2e-real-rpc tests passed");
})().catch((error) => {
  console.error(error);
  process.exitCode = 1;
});
