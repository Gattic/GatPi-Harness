"use strict";

const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const { useDeploymentRoleDefaults } = require("./helpers/env");
const { applyHarnessEnvironmentDefaults } = require("../src/harness-environment");

// Role contracts capture the delegate on first import, before extensions may run.
useDeploymentRoleDefaults();
const dir = process.env.PI_CODING_AGENT_DIR;
const local = { provider: "sparky0", id: "org/flash-1214" };
fs.writeFileSync(path.join(dir, "delegate-model.json"), JSON.stringify({ provider: local.provider, idPrefix: "org/flash-" }));
fs.writeFileSync(path.join(dir, "models.json"), JSON.stringify({ providers: { [local.provider]: { models: [{ id: local.id }] } } }));

const { DEFAULT_ROLE_CONTRACTS } = require("../src/role-contracts");
const { SubagentRunner } = require("../src/subagents");
const runner = new SubagentRunner();
const coder = DEFAULT_ROLE_CONTRACTS.find((role) => role.roleId === "coder");
const parent = { provider: "anthropic", id: "claude-opus-5-5" };
function checkLaunch(phase) {
  const launch = runner.rpcArgs(
    { id: `catalog-${phase}`, roleContract: coder, toolPolicy: coder.toolPolicy },
    { cwd: path.resolve(__dirname, ".."), model: parent, thinkingLevel: "high", availableModels: [parent, local] },
  );
  const expected = "sparky0/org/flash-1214";
  assert.equal(launch.args[launch.args.indexOf("--model") + 1], expected, `${phase} defaults: launch the full catalog ID`);
  assert.equal(launch.env.PI_ROLE_EXPECTED_MODEL, expected);
  assert.equal(launch.provenance.selectedModel, expected);
}
checkLaunch("before");
applyHarnessEnvironmentDefaults();
checkLaunch("after");

console.log("local delegate launch tests passed");
