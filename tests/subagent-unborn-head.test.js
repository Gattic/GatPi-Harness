"use strict";
const assert = require("node:assert/strict");
const { execFileSync } = require("node:child_process");
const { tmpFixture } = require("./helpers/tmp-fixture");
const { MemoryJsonStorage, MemoryEvidenceStore, MultiAgentTopologyAdapter } = require("../src/integration-boundary");
const { SubagentTaskService, baseline } = require("../src/subagent-tasks");
const { roleRevisionHash } = require("../src/role-contracts");

const cwd = tmpFixture("pi-unborn-head-");
const git = (...args) => execFileSync("git", args, { cwd, encoding: "utf8" }).trim();
git("init", "-q");
const storage = new MemoryJsonStorage();
const topologies = new MultiAgentTopologyAdapter({ storage, options: { cwd } });
const service = new SubagentTaskService({ cwd, storage, topologies, subagents: {}, evidenceStore: new MemoryEvidenceStore(storage) });
const context = service.planningContext();
assert.equal(context.baseline, null);
assert.equal(context.blockedReason, "repository-has-no-commits");
assert.match(context.guidance, /initial commit/);
assert(context.roles.length > 0);
assert.throws(() => baseline(cwd), { code: "SUBAGENT_WORKSPACE_UNBORN_HEAD" });
const baselineFingerprint = `sha256:${"b".repeat(64)}`;
const response = service.preflight({
  schemaVersion: 2, graphId: "example", concurrency: 1,
  context: { id: "scope", baselineFingerprint, requirementIds: ["R"], sources: ["example.txt"], assumptions: [], conventions: [], testEntryPoints: ["check"], exclusions: [] },
  tasks: [{ taskId: "produce", requirementIds: ["R"], roleId: "coder", contractRevision: roleRevisionHash(topologies.roles.get("coder")),
    objective: "Write the example file.", exclusions: [], taskKind: "implementation", dependsOn: [], readZones: ["example.txt"], writeZones: ["example.txt"], resources: [],
    baseRevision: "a".repeat(40), baselineFingerprint, contextPacketId: "scope", acceptanceCriteria: [{ id: "check", kind: "executable", verifierId: "check", expected: "passed", required: true }] }],
});
assert.equal(response.allowed, false);
assert(response.reasons.includes(context.blockedReason));
git("-c", "user.name=Fixture", "-c", "user.email=fixture@example.invalid", "commit", "--allow-empty", "-qm", "initial");
assert.equal(service.planningContext().baseline.baseRevision, git("rev-parse", "HEAD"));
