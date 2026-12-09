"use strict";

/**
 * Integrated candidate builder.
 *
 * The builder reuses the existing isolated workspace service: it leases a fresh
 * workspace from the recorded parent baseline, applies the selected immutable
 * producer patches as seeds, and captures one composite patch. Like every swarm
 * workspace it is unrestricted, so the composite carries every path a producer
 * changed and the policy enforcer decides each one at apply. It never touches
 * the parent tree. The runtime fingerprints and verifies the capture; applying
 * it remains a separate explicit operator action through the patch service.
 */

const crypto = require("node:crypto");
const { SubagentWorkspaceManager } = require("./subagent-workspaces");

class SwarmCandidateBuilder {
  constructor({ cwd = process.cwd(), workspaces = null } = {}) {
    this.cwd = cwd;
    this.workspaces = workspaces || new SubagentWorkspaceManager({ cwd });
  }

  async build({ runId, parentSessionId = null, task = "swarm candidate", artifacts = [] } = {}) {
    if (!Array.isArray(artifacts) || !artifacts.length) throw new Error("integrated candidate requires at least one selected patch");
    const subagentId = `candidate_${String(runId).replace(/[^A-Za-z0-9_.-]/g, "_")}_${crypto.randomBytes(4).toString("hex")}`;
    const lease = this.workspaces.acquire({
      subagentId,
      parentSessionId,
      task: `Integrated candidate for ${runId}: ${String(task).slice(0, 400)}`,
      seedPatches: artifacts.map((artifact) => ({ patchFile: artifact.patchFile, patchHash: artifact.patchHash })),
      pathPolicy: "unrestricted",
    });
    const capture = this.workspaces.capture(lease, { status: "succeeded" });
    if (!capture.changedPaths.length) throw Object.assign(new Error("integrated candidate contains no changed paths"), { code: "SWARM_CANDIDATE_EMPTY" });
    return capture;
  }
}

module.exports = { SwarmCandidateBuilder };
