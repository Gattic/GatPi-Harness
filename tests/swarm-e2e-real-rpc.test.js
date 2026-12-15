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
const { editingRunInput } = require("../src/swarm-run-templates");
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

/**
 * The verifier fails the first candidate with a plan finding: the plan omits
 * the changelog entry. The lead revises its plan, the coder adds the entry on
 * top of its previous patch, and the verifier passes the second candidate.
 * `seen` records what each revised attempt was told.
 */
function planVerdictScripts(seen) {
  const scripts = editingScripts();
  const text = (messages) => JSON.stringify(messages);
  return {
    researcher: ({ turn, attempt, messages }) => {
      if (attempt === 1) return scripts.researcher({ turn });
      if (turn > 0) return { text: "Submitted." };
      seen.leadRevision = text(messages);
      return submit({
        summary: "Revised plan: the release also needs a CHANGELOG.md entry for 1.0.0, as the verifier found.",
        findings: [{ id: "F2", statement: "the release check requires a changelog entry" }],
        evidence: [{ kind: "inspection", source: "verifier finding", observation: "CHANGELOG.md has no 1.0.0 entry" }],
        roadmapPlan: { title: "Release 1.0.0 with changelog", milestones: [{ title: "Bump the version", goals: ["lib/version.js exports VERSION 1.0.0", "test/version.test.js asserts 1.0.0", "CHANGELOG.md records 1.0.0"] }] },
      });
    },
    coder: ({ turn, attempt, messages }) => {
      if (attempt === 1) return scripts.coder({ turn });
      if (turn === 0) {
        seen.coderRevision = text(messages);
        return { tool: "write", args: { path: "CHANGELOG.md", content: "## 1.0.0\n\n- Release 1.0.0.\n" } };
      }
      if (turn === 1) {
        return submit({
          summary: "Added the CHANGELOG.md entry for 1.0.0 that the revised plan requires, on top of the version bump.",
          evidence: [{ kind: "edit", source: "CHANGELOG.md", observation: "records 1.0.0" }],
          artifacts: [],
          proposedPatch: null,
          verification: { status: "passed", evidence: [{ kind: "edit", observation: "changelog entry added" }] },
        });
      }
      return { text: "Submitted." };
    },
    "patch-reviewer": ({ turn, attempt }) => {
      if (turn === 0) return { tool: "bash", args: { command: `test -f CHANGELOG.md && ${TEST_COMMAND}` } };
      if (turn > 1) return { text: "Submitted." };
      if (attempt === 1) {
        return submit({
          summary: "The candidate bumps the version, but the plan omits the changelog entry the release requires.",
          findings: [{ scope: "plan", severity: "high", statement: "the plan has no goal for the CHANGELOG.md entry that a release requires" }],
          evidence: [{ kind: "command", command: "test -f CHANGELOG.md", observation: "no CHANGELOG.md" }],
          verification: { status: "failed", evidence: [{ kind: "command", command: "test -f CHANGELOG.md", observation: "failed" }], testCommands: [TEST_COMMAND] },
        });
      }
      return submit({
        summary: "The candidate bumps the version, records it in CHANGELOG.md and its test passes.",
        findings: [],
        evidence: [{ kind: "command", command: TEST_COMMAND, observation: "1 test passed" }],
        verification: { status: "passed", evidence: [{ kind: "command", command: TEST_COMMAND, observation: "passed" }], testCommands: [TEST_COMMAND] },
      });
    },
  };
}

// A child retries an unreachable endpoint once, 50 ms later, so an outage that
// outlasts it reaches the run quickly.
const PROVIDER_RETRY = { maxRetries: 1, baseDelayMs: 50, maxDelayMs: 50 };

function launchContext(repo, baseUrl) {
  const clamped = Object.fromEntries(THINKING_LEVELS.map((level) => [level, "off"]));
  return {
    executionMode: "tool-rpc",
    cwd: repo,
    model: { provider: "stub", id: "stub-model" },
    thinkingLevel: "off",
    availableModels: [{ provider: "stub", id: "stub-model", baseUrl, clampedThinkingLevels: clamped }],
    rpc: { command: PI_COMMAND, providerRetry: PROVIDER_RETRY },
  };
}

function harness(repo, baseUrl) {
  const branchManager = new SessionBranchManager({ cwd: repo, store: new SnapshotStore(path.join(repo, ".pi", "session-branches")) });
  const parent = branchManager.createBranch({ type: "verification", name: "swarm-e2e-parent", states: { contextState: { sessionId: "sess_swarm_e2e" } } });
  const subagents = new SubagentService({ cwd: repo, branchManager, config: { maxConcurrentPerParent: 4 }, runner: new SubagentRunner() });
  const swarms = new SwarmAdapter({ enabled: true, cwd: repo, config: { enabled: true, limits: { providerBackoffMs: 200 } }, subagents, roleRegistry: new AgentRoleRegistry(), shell: currentShell() });
  const context = { parentSessionId: "sess_swarm_e2e", parentBranchId: parent.id, launchContext: launchContext(repo, baseUrl) };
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

async function waitFor(predicate, what, timeoutMs = 60_000) {
  const deadline = Date.now() + timeoutMs;
  while (!predicate()) {
    if (Date.now() > deadline) throw new Error(`timed out waiting for ${what}`);
    await new Promise((resolve) => setTimeout(resolve, 50));
  }
}

/** Assert the run applied and tested the coder's change. */
function assertApplied(projection, repo, subagents, stub) {
  const run = projection.run;
  assert.equal(run.state, "succeeded", `the editing run settles succeeded: ${JSON.stringify({ terminalReason: run.terminalReason, blockedReason: run.blockedReason, failed: failedChildren(subagents), toolResults: stub.requests.filter((request) => request.lastToolResult).map((request) => [request.role, request.turn, request.lastToolResult]) })}`);
  assert.equal(run.terminalReason, "applied-and-tested");
  assert.equal(run.applied, true);
  assert.deepEqual(run.applyReceipt.tests.map((test) => [test.command, test.status]), [[TEST_COMMAND, "passed"]], "the verifier's command ran on the applied candidate and passed");
  assert.ok(run.worktree.root.startsWith(path.join(repo, ".worktrees", "swarm-")), "the run owns a worktree in the session project");
  assert.match(run.worktree.branch, /^swarm\/release-version-1-0-0-[0-9a-f]{16}$/);
  assert.match(fs.readFileSync(path.join(run.worktree.root, "lib", "version.js"), "utf8"), /1\.0\.0/, "the run worktree holds the coder's applied change");
  assert.match(git(run.worktree.root, ["status", "--porcelain"]), /lib\/version\.js/, "the applied change stays uncommitted for review");
  assert.equal(git(repo, ["status", "--porcelain"]), "", "the session checkout is unchanged");
  assert.match(fs.readFileSync(path.join(repo, "lib", "version.js"), "utf8"), /0\.1\.0/);
  assertWorkspaceTreesRemoved(repo, run);
}

/** A settled run leaves no workspace checkout, only each workspace's records. */
function assertWorkspaceTreesRemoved(repo, run) {
  const root = path.join(repo, ".pi", "subagents", "workspaces");
  const workspaces = fs.readdirSync(root);
  assert.ok(workspaces.length >= 3, "the run leased member and candidate workspaces");
  for (const name of workspaces) {
    assert.equal(fs.existsSync(path.join(root, name, "tree")), false, `workspace ${name} keeps no checkout`);
    assert.equal(JSON.parse(fs.readFileSync(path.join(root, name, "lease.json"), "utf8")).state, "tree-removed");
    assert.ok(fs.existsSync(path.join(root, name, "capture.json")) && fs.existsSync(path.join(root, name, "changes.patch")), `workspace ${name} keeps its capture and patch`);
  }
  const worktrees = git(repo, ["worktree", "list", "--porcelain"]).split("\n").filter((line) => line.startsWith("worktree ")).map((line) => line.slice("worktree ".length));
  assert.deepEqual(worktrees, [repo, run.worktree.root], "git lists only the session checkout and the run worktree");
}

(async () => {
  const agentDir = tmpFixture("pi-swarm-e2e-agent-");
  process.env.PI_CODING_AGENT_DIR = agentDir;
  const stub = await new StubModelServer({ scripts: editingScripts() }).start();
  fs.writeFileSync(path.join(agentDir, "models.json"), JSON.stringify(stubModelsConfig(stub.baseUrl)));
  // As in the operator's settings, Pi's own retry is off: what absorbs a fault
  // below is the harness's own handling.
  fs.writeFileSync(path.join(agentDir, "settings.json"), JSON.stringify({ retry: { enabled: false } }));
  const scenario = async (name, body) => {
    stub.requests.length = 0;
    stub.clearFault();
    const repo = scratchRepository();
    const parts = harness(repo, stub.baseUrl);
    const startedAt = Date.now();
    try {
      await body({ repo, ...parts });
    } finally {
      await parts.swarms.close();
    }
    console.log(`${name}: ${Date.now() - startedAt} ms`);
  };
  try {
    await scenario("recover an interrupted verifier in a new session", async ({ repo, swarms, context }) => {
      const { runId } = swarms.create(editingRunInput("Release version 1.0.0"), context, { defer: true });
      // Simulate loss of ownership after Pi durably wrote the result, before
      // the parent could append the verifier's settlement to the journal.
      const apply = swarms.service.applySettlement.bind(swarms.service);
      let live;
      swarms.service.applySettlement = (id, settlement) => {
        if (!settlement.raw?.verification?.candidateDigest) return apply(id, settlement);
        live = settlement.raw;
        throw Object.assign(new Error("interrupted"), { code: "SWARM_OWNER_STALE" });
      };
      const interrupted = await swarms.drive(runId, {}, context);
      assert.equal(interrupted.reason, "ownership-lost");
      assert.equal(live.verification.outcome, "passed");
      await swarms.close();
      const before = stub.requests.length;
      const restarted = harness(repo, stub.baseUrl);
      try {
        const result = await restarted.swarms.reconcile({ runId }, { ...restarted.context, parentSessionId: "new-session" });
        assert.deepEqual(result.resolved.map(item => item.outcome), ["settled-receipt"]);
        assert.equal(result.projection.run.candidate.verified, true);
        assert.equal(result.projection.run.candidate.digest, live.verification.candidateDigest);
        const verdicts = result.projection.verifications.filter(entry => entry.candidateDigest === live.verification.candidateDigest);
        assert.deepEqual(verdicts.map(entry => entry.outcome), [live.verification.outcome]);
        assert.equal(stub.requests.length, before, "receipt reconciliation never re-executes the child");
      } finally { await restarted.swarms.close(); }
    });

    // ---- Happy path: plan -> patch -> verified candidate -> applied and tested --
    await scenario("happy path", async ({ repo, swarms, subagents, context }) => {
      const created = await swarms.createEditingRun("Release version 1.0.0", context);
      const projection = await driveToSettlement(swarms, created.runId, context);
      assertApplied(projection, repo, subagents, stub);
      const roles = new Set(stub.requests.map((request) => request.role));
      assert.deepEqual([...roles].sort(), ["coder", "patch-reviewer", "researcher"], "each member ran through a real child against the model");
      assert.deepEqual(projection.attempts.map((attempt) => attempt.resultStatus), ["succeeded", "succeeded", "succeeded"], `no attempt failed or retried: ${JSON.stringify(failedChildren(subagents))}`);
    });

    // ---- A plan verdict goes to the lead; the coder implements the revised plan --
    await scenario("plan verdict", async ({ repo, swarms, subagents, context }) => {
      const seen = {};
      stub.scripts = planVerdictScripts(seen);
      try {
        const created = await swarms.createEditingRun("Release version 1.0.0", context);
        const projection = await driveToSettlement(swarms, created.runId, context);
        assertApplied(projection, repo, subagents, stub);
        assert.equal(fs.readFileSync(path.join(projection.run.worktree.root, "CHANGELOG.md"), "utf8"), "## 1.0.0\n\n- Release 1.0.0.\n", "the revised plan's change was applied");
        assert.deepEqual(projection.tasks.map((task) => [task.taskId, task.revision]), [["task_plan", 2], ["task_code", 2], ["task_verify", 2]]);
        assert.match(seen.leadRevision, /The plan cannot be implemented as written[\s\S]*Finding \(plan, high\): the plan has no goal for the CHANGELOG\.md entry/, "the lead receives the verifier's plan finding");
        assert.match(seen.leadRevision, /Your previous plan for this task[\s\S]*Plan: Release 1\.0\.0/, "the lead revises its previous plan");
        assert.match(seen.coderRevision, /@lead revised the plan \(task_plan revision 2\)/, "the coder is told the plan changed");
        assert.match(seen.coderRevision, /CHANGELOG\.md records 1\.0\.0/, "the coder receives the revised plan");
      } finally {
        stub.scripts = editingScripts();
      }
    });

    // ---- A dropped stream is absorbed inside the attempt ------------------------
    await scenario("dropped stream", async ({ repo, swarms, subagents, context }) => {
      stub.fault("dropMidStream", 1, { role: "coder" });
      const created = await swarms.createEditingRun("Release version 1.0.0", context);
      const projection = await driveToSettlement(swarms, created.runId, context);
      assertApplied(projection, repo, subagents, stub);
      assert.ok(stub.requests.some((request) => request.role === "coder" && request.fault === "dropMidStream"), "the coder's stream was cut");
      assert.deepEqual(projection.attempts.map((attempt) => attempt.resultStatus), ["succeeded", "succeeded", "succeeded"], "the child continued its session: no attempt failed");
    });

    // ---- A response the connection ended early is absorbed the same way --------
    await scenario("ended stream", async ({ repo, swarms, subagents, context }) => {
      stub.fault("endMidStream", 1, { role: "coder" });
      const created = await swarms.createEditingRun("Release version 1.0.0", context);
      const projection = await driveToSettlement(swarms, created.runId, context);
      assertApplied(projection, repo, subagents, stub);
      assert.ok(stub.requests.some((request) => request.role === "coder" && request.fault === "endMidStream"), "the coder's response ended early");
      assert.deepEqual(projection.attempts.map((attempt) => attempt.resultStatus), ["succeeded", "succeeded", "succeeded"], "the child continued its session: no attempt failed");
    });

    // ---- An outage that outlasts the child's retry blocks the run, which resumes --
    await scenario("provider outage", async ({ repo, swarms, subagents, context }) => {
      const created = await swarms.createEditingRun("Release version 1.0.0", context);
      await stub.stop();
      await waitFor(() => swarms.projection(created.runId).run.state === "blocked", "the run to block on the provider");
      const blocked = swarms.projection(created.runId);
      assert.equal(blocked.run.blockedReason, "recovery-provider-unavailable:provider-unreachable:stub/stub-model");
      assert.match(blocked.run.blockedDetail, /ECONNREFUSED/, "the status names the provider's own error");
      assert.ok(blocked.alerts.some((alert) => alert.code === "provider-unavailable"));
      // Let at least one probe fail before the provider returns.
      await new Promise((resolve) => setTimeout(resolve, 500));
      assert.equal(swarms.projection(created.runId).run.state, "blocked", "the run stays blocked while the provider is down");
      await stub.start();
      const projection = await driveToSettlement(swarms, created.runId, context);
      assertApplied(projection, repo, subagents, stub);
      assert.equal(projection.attempts.filter((attempt) => attempt.resultStatus === "failed").length, 1, "only the attempt that met the outage failed");
    });

    // ---- A 503 from one member's requests blocks and resumes the same way -------
    await scenario("http 503", async ({ repo, swarms, subagents, context }) => {
      // The child's first request and its one retry both get 503.
      stub.fault("http503", 2, { role: "coder" });
      const created = await swarms.createEditingRun("Release version 1.0.0", context);
      const projection = await driveToSettlement(swarms, created.runId, context);
      assertApplied(projection, repo, subagents, stub);
      const failed = projection.attempts.filter((attempt) => attempt.resultStatus === "failed");
      assert.equal(failed.length, 1, "the coder's attempt that met the 503s failed and was not counted as a member failure");
      const events = swarms.service.journal(created.runId).readEvents().events;
      assert.ok(events.some((event) => event.type === "run.blocked" && /provider-unreachable:stub\/stub-model/.test(event.payload.reason)), "a 503 is an unreachable provider");
      assert.ok(events.some((event) => event.type === "run.resumed" && event.actor.id === "swarm-provider-probe"), "the probe resumed the run");
    });

    // ---- Preflight: a dead endpoint creates no run ------------------------------
    await scenario("preflight refusal", async ({ swarms, context }) => {
      await stub.stop();
      try {
        await assert.rejects(() => swarms.createEditingRun("Release version 1.0.0", context), (error) => {
          assert.equal(error.code, "SWARM_PROVIDER_UNREACHABLE");
          assert.ok(error.message.includes(`@coder (coder) runs on stub/stub-model at ${stub.baseUrl}: `), "the refusal names the member, its model and endpoint");
          assert.deepEqual(error.unreachable.map((entry) => entry.handle), ["lead", "coder", "verifier"]);
          assert.ok(error.unreachable.every((entry) => entry.detail), "each refusal carries the probe's error");
          assert.match(error.message, /PI_ROLE_MODEL_CODER/, "the refusal names the variable that moves the role");
          return true;
        });
        assert.deepEqual(swarms.list(), [], "no run was created");
      } finally {
        await stub.start();
      }
    });
  } finally {
    await stub.stop();
  }
  console.log("swarm-e2e-real-rpc tests passed");
})().catch((error) => {
  console.error(error);
  process.exitCode = 1;
});
