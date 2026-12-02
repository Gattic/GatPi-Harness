"use strict";

// The powershell tool executes a command, so it is classified as shell
// execution everywhere bash is. Its syntax is not parsed by the POSIX parser,
// so every call asks for approval instead of passing as safe.
const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const { FileApprovalStore, enforceToolCall, evaluateToolCall, toolRequests } = require("../src/policy-enforcement.js");
const { evaluatePolicy } = require("../src/runtime-policy.js");
const { shouldMarkStaleFromTool } = require("../src/codegraph-adapter.js");
const { isShellTool, isUnstructuredShellTool, SHELL_TOOLS } = require("../src/shell-tools.js");
const { DEFAULT_ROLE_CONTRACTS } = require("../src/role-contracts.js");
const { tmpFixture } = require("./helpers/tmp-fixture");

assert.deepEqual([...SHELL_TOOLS].sort(), ["bash", "powershell", "user_bash"]);
assert.equal(isShellTool("powershell"), true);
assert.equal(isUnstructuredShellTool("powershell"), true);
assert.equal(isShellTool("read"), false);

const requests = toolRequests("powershell", { command: "Get-ChildItem -Recurse" });
assert(requests.some((request) => request.kind === "shell" && request.shellTool === "powershell"), "a powershell call is a shell request");

const evaluated = evaluateToolCall("powershell", { command: "Get-ChildItem -Recurse" });
assert.equal(evaluated.severity, "deny", "an unclassified shell command is not silently allowed");
assert(evaluated.evaluations.some((item) => (item.decision.denialCodes || []).includes("unclassified-shell")));

const bashEvaluated = evaluateToolCall("bash", { command: "ls -la" });
assert.equal(bashEvaluated.severity, "allow", "bash keeps its structural verdict");

const deniedBash = evaluateToolCall("bash", { command: "rm -rf ." });
assert.equal(deniedBash.severity, "deny", "bash denials still come from the parser");
assert.equal(evaluatePolicy({ tool: "bash", command: "rm -rf ." }, { cwd: process.cwd() }).severity, "deny");

const cwd = tmpFixture("pi-powershell-policy-");
try {
  const approvalMode = { cwd, mode: "approval", approvalStore: new FileApprovalStore({ cwd }) };
  const first = enforceToolCall("powershell", { command: "Get-ChildItem" }, approvalMode);
  assert.equal(first.action, "approval-required", "an unclassified shell call asks for approval");
  assert.equal(first.allow, false);
  const key = first.missingApprovals[0].key;
  approvalMode.approvalStore.saveApproval(first.missingApprovals[0].request, { reason: "powershell install", key });
  const second = enforceToolCall("powershell", { command: "Get-ChildItem" }, approvalMode);
  assert.equal(second.allow, true, "the approved call proceeds");
  assert.equal(second.action, "approved");

  const otherCwd = tmpFixture("pi-powershell-block-");
  const blocked = enforceToolCall("powershell", { command: "Get-ChildItem" }, { cwd: otherCwd, mode: "block", approvalStore: new FileApprovalStore({ cwd: otherCwd }) });
  fs.rmSync(otherCwd, { recursive: true, force: true });
  assert.equal(blocked.action, "block", "block mode refuses an unapproved powershell call");

  const advisory = enforceToolCall("powershell", { command: "Get-ChildItem" }, { cwd, mode: "advisory" });
  assert.equal(advisory.allow, true, "advisory mode reports without blocking");
  assert.equal(advisory.severity, "deny");
} finally {
  fs.rmSync(cwd, { recursive: true, force: true });
}

// A powershell call can modify the tree, so CodeGraph is stale after it.
assert.equal(shouldMarkStaleFromTool("powershell", { command: "Get-ChildItem" }).stale, true);

// Roles that deny bash deny powershell too: a denied shell tool cannot be
// replaced by another shell tool.
for (const role of DEFAULT_ROLE_CONTRACTS) {
  const allowed = role.allowedTools || [];
  const denied = role.deniedTools || [];
  if (denied.includes("bash")) assert(denied.includes("powershell"), `${role.roleId} denies bash but allows powershell`);
  if (allowed.includes("powershell")) assert(allowed.includes("bash"), `${role.roleId} allows powershell without bash`);
}

console.log("powershell policy tests passed");
