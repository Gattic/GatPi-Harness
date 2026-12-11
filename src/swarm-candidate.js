"use strict";

/**
 * Integrated candidate builder.
 *
 * The builder reuses the existing isolated workspace service: it leases a fresh
 * workspace from the run's worktree, applies the selected immutable producer
 * patches as seeds, and captures one composite patch. Like every swarm
 * workspace it is unrestricted, so the composite carries every path a producer
 * changed and the policy enforcer decides each one at apply. It never touches
 * the run worktree itself. The runtime fingerprints and verifies the capture and
 * applies it to the run worktree through the patch service.
 */

const crypto = require("node:crypto");
const { SubagentWorkspaceManager } = require("./subagent-workspaces");

class SwarmCandidateBuilder {
  /** `rootDir` is where workspaces live; each build leases one from its run's worktree. */
  constructor({ rootDir } = {}) {
    if (!rootDir) throw new Error("SwarmCandidateBuilder requires the workspace directory");
    this.rootDir = rootDir;
  }

  async build({ runId, root, parentSessionId = null, task = "swarm candidate", artifacts = [] } = {}) {
    if (!Array.isArray(artifacts) || !artifacts.length) throw new Error("integrated candidate requires at least one selected patch");
    const workspaces = new SubagentWorkspaceManager({ cwd: root, rootDir: this.rootDir });
    const subagentId = `candidate_${String(runId).replace(/[^A-Za-z0-9_.-]/g, "_")}_${crypto.randomBytes(4).toString("hex")}`;
    const lease = workspaces.acquire({
      subagentId,
      parentSessionId,
      task: `Integrated candidate for ${runId}: ${String(task).slice(0, 400)}`,
      seedPatches: artifacts.map((artifact) => ({ patchFile: artifact.patchFile, patchHash: artifact.patchHash })),
      pathPolicy: "unrestricted",
    });
    const capture = workspaces.capture(lease, { status: "succeeded" });
    if (!capture.changedPaths.length) throw Object.assign(new Error("integrated candidate contains no changed paths"), { code: "SWARM_CANDIDATE_EMPTY" });
    return capture;
  }
}

module.exports = { SwarmCandidateBuilder };
