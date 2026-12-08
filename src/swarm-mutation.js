"use strict";

/**
 * Governed mutation rules for swarm runs.
 *
 * A mutation run is admitted only when every gate is available: the operator
 * selected isolated mutation twice (environment and run input), the plan and
 * roadmap were explicitly approved, the executor can build an integrated
 * candidate, and an explicit apply service exists. A producer may change any
 * repository path its task needs; the policy enforcer decides at apply time
 * which changed paths may be written to the parent. Two producers may not change
 * the same path, and an independent member verifies the one composite candidate.
 *
 * This module is pure. Filesystem work stays in the existing isolated workspace
 * and patch services; these functions only validate and fingerprint metadata.
 */

const path = require("node:path");
const { sha256, clone } = require("./swarm-contracts");
const { safeRelative, pathForbidden, forbiddenPathReason } = require("./subagent-workspaces");

const HEX64 = /^[a-f0-9]{64}$/;
const MAX_CHANGED_PATHS = 64;
// Excluded paths are reported, never applied; a bounded sample keeps the
// journal event small while the count stays exact.
const MAX_EXCLUDED_PATHS = 16;

class SwarmMutationError extends Error {
  constructor(code, message, details = null) {
    super(message);
    this.name = "SwarmMutationError";
    this.code = code;
    if (details) this.details = details;
  }
}

function mutationError(code, message, details) {
  return new SwarmMutationError(code, message, details);
}

function assertSafeChangedPaths(changedPaths, { label = "patch" } = {}) {
  if (!Array.isArray(changedPaths) || !changedPaths.length) throw mutationError("SWARM_PATCH_PATHS_REQUIRED", `${label} requires at least one changed path`);
  if (changedPaths.length > MAX_CHANGED_PATHS) throw mutationError("SWARM_PATCH_PATH_LIMIT", `${label} exceeds ${MAX_CHANGED_PATHS} changed paths`);
  const seen = new Set();
  const normalized = changedPaths.map((entry) => {
    const relative = safeRelative(typeof entry === "string" ? entry : entry?.path);
    if (!relative || pathForbidden(relative)) throw mutationError("SWARM_PATCH_FORBIDDEN_PATH", `${label} contains a forbidden path: ${entry?.path ?? entry}`);
    const key = relative.toLowerCase();
    if (seen.has(key)) throw mutationError("SWARM_PATCH_PATH_DUPLICATE", `${label} names the same path twice: ${relative}`);
    seen.add(key);
    const beforeHash = entry?.beforeHash == null ? null : String(entry.beforeHash);
    const afterHash = entry?.afterHash == null ? null : String(entry.afterHash);
    if (beforeHash != null && !HEX64.test(beforeHash)) throw mutationError("SWARM_PATCH_HASH_INVALID", `${label} beforeHash is not a sha256 digest: ${relative}`);
    if (afterHash != null && !HEX64.test(afterHash)) throw mutationError("SWARM_PATCH_HASH_INVALID", `${label} afterHash is not a sha256 digest: ${relative}`);
    return {
      path: relative,
      beforeHash,
      afterHash,
      bytes: Number.isSafeInteger(Number(entry?.bytes)) ? Math.max(0, Number(entry.bytes)) : 0,
      type: ["file", "symlink", "missing", "directory", "special"].includes(entry?.type) ? entry.type : null,
    };
  });
  return normalized.sort((left, right) => left.path.localeCompare(right.path));
}

/**
 * Paths a producer changed that its workspace never transfers. They are not in
 * the patch; the record lets apply warn the operator that they were left out.
 * The reason is derived here, not taken from the capture.
 */
function normalizeExcludedPaths(entries, count, { label = "patch" } = {}) {
  const total = Number(count);
  if (!Array.isArray(entries) || !Number.isSafeInteger(total) || total < entries.length) throw mutationError("SWARM_PATCH_EXCLUSIONS_INVALID", `${label} requires a valid excluded-path record`);
  const normalized = entries.map((entry) => {
    const relative = safeRelative(entry?.path);
    const reason = relative ? forbiddenPathReason(relative) : null;
    if (!reason) throw mutationError("SWARM_PATCH_EXCLUSIONS_INVALID", `${label} records a path the workspace does not exclude: ${entry?.path}`);
    return { path: relative, reason };
  });
  return {
    excludedPaths: normalized.sort((left, right) => left.path.localeCompare(right.path)).slice(0, MAX_EXCLUDED_PATHS),
    excludedPathCount: total,
  };
}

function proposedPatchDigest(artifact) {
  return sha256({
    type: "proposed_patch",
    taskId: artifact.taskId,
    revision: artifact.revision,
    baseFingerprint: artifact.baseFingerprint,
    parentRevision: artifact.parentRevision,
    patchHash: artifact.patchHash,
    candidateFileHash: artifact.candidateFileHash,
    changedPaths: artifact.changedPaths,
  });
}

/**
 * Validate one producer patch. The capture metadata is authoritative: the
 * runtime refuses a patch that is not bound to a baseline, a parent revision and
 * an exact transferable candidate tree.
 */
function validateProposedPatch({ artifact, task, priorPatches = [] }) {
  if (!artifact || artifact.type !== "proposed_patch") throw mutationError("SWARM_PATCH_INVALID", "a proposed patch artifact is required");
  if (!task) throw mutationError("SWARM_PATCH_TASK_UNKNOWN", "a proposed patch requires a known task");
  const payload = artifact.artifact && typeof artifact.artifact === "object" ? artifact.artifact : artifact;
  const patchHash = String(payload.patchHash || "");
  if (!HEX64.test(patchHash)) throw mutationError("SWARM_PATCH_HASH_INVALID", "proposed patch hash is not a sha256 digest");
  const patchBytes = Number(payload.patchBytes);
  if (!Number.isSafeInteger(patchBytes) || patchBytes < 1) throw mutationError("SWARM_PATCH_SIZE_INVALID", "proposed patch size must be a positive integer");
  if (typeof payload.patchFile !== "string" || !path.isAbsolute(payload.patchFile)) throw mutationError("SWARM_PATCH_FILE_INVALID", "proposed patch requires an absolute private patch file");
  const candidateFileHash = String(payload.candidateFileHash || "");
  if (!HEX64.test(candidateFileHash)) throw mutationError("SWARM_PATCH_CANDIDATE_UNBOUND", "proposed patch lacks an exact candidate tree fingerprint");
  const parentRevision = String(payload.parentRevision || "");
  if (!/^[a-f0-9]{40,64}$/.test(parentRevision)) throw mutationError("SWARM_PATCH_BASELINE_INVALID", "proposed patch requires a recorded parent revision");
  const baseFingerprint = String(payload.baseFingerprint || payload.parentStatusFingerprint?.statusHash || "");
  if (!HEX64.test(baseFingerprint)) throw mutationError("SWARM_PATCH_BASELINE_INVALID", "proposed patch requires a recorded parent status fingerprint");
  if (!payload.parentStatusFingerprint || typeof payload.parentStatusFingerprint !== "object") throw mutationError("SWARM_PATCH_BASELINE_INVALID", "proposed patch requires the full parent fingerprint");
  if (payload.parentStatusFingerprint.statusHash !== baseFingerprint) throw mutationError("SWARM_PATCH_BASELINE_INVALID", "proposed patch baseline does not match its parent fingerprint");
  const changedPaths = assertSafeChangedPaths(payload.changedPaths, { label: `task ${task.taskId} patch` });
  const exclusions = normalizeExcludedPaths(payload.excludedPaths, payload.excludedPathCount, { label: `task ${task.taskId} patch` });
  const revision = Math.max(1, Math.floor(Number(artifact.revision || task.revision || 1)));
  const normalized = {
    artifactId: String(artifact.artifactId || ""),
    revision,
    taskId: task.taskId,
    producerAttemptId: artifact.producerAttemptId || null,
    type: "proposed_patch",
    digest: "",
    baseFingerprint,
    changedPaths: changedPaths.map((entry) => ({ path: entry.path, beforeHash: entry.beforeHash, afterHash: entry.afterHash })),
    supersedes: artifact.supersedes || null,
    artifact: {
      patchHash,
      patchBytes,
      patchFile: payload.patchFile,
      candidateFileHash,
      parentRevision,
      parentStatusFingerprint: clone(payload.parentStatusFingerprint),
      workspacePath: payload.workspacePath || null,
      workspaceCwd: payload.workspaceCwd || null,
      subagentId: payload.subagentId || null,
      changedPaths,
      ...exclusions,
    },
  };
  normalized.digest = proposedPatchDigest(normalized);
  if (artifact.digest && artifact.digest !== normalized.digest) throw mutationError("SWARM_PATCH_DIGEST_MISMATCH", "proposed patch digest does not match its immutable metadata");
  // Paths compare case-folded, as Git's index does on case-insensitive filesystems.
  for (const prior of priorPatches) {
    if (prior.taskId === normalized.taskId) continue;
    const priorPaths = new Set(prior.changedPaths.map((entry) => entry.path.toLowerCase()));
    for (const changed of normalized.changedPaths) {
      if (priorPaths.has(changed.path.toLowerCase())) {
        throw mutationError("SWARM_PATCH_PATH_CONFLICT", `patch ${normalized.artifactId} changes a path that task ${prior.taskId} also changes: ${changed.path}`, { path: changed.path, otherTaskId: prior.taskId });
      }
    }
  }
  for (const prior of priorPatches) {
    if (prior.baseFingerprint !== normalized.baseFingerprint || prior.artifact?.parentRevision !== parentRevision) {
      throw mutationError("SWARM_PATCH_BASELINE_CONFLICT", "proposed patches were captured from different parent baselines");
    }
  }
  return normalized;
}

function candidateDigest({ baseFingerprint, parentRevision, patches, candidateFileHash }) {
  return sha256({
    type: "integrated_candidate",
    baseFingerprint,
    parentRevision,
    candidateFileHash,
    patches: [...patches].map((patch) => ({ taskId: patch.taskId, revision: patch.revision, patchHash: patch.patchHash })).sort((left, right) => `${left.taskId}:${left.revision}`.localeCompare(`${right.taskId}:${right.revision}`)),
  });
}

/** Validate the composite capture returned by the candidate builder. */
function validateCandidate({ candidate, patches }) {
  if (!candidate || typeof candidate !== "object") throw mutationError("SWARM_CANDIDATE_INVALID", "the candidate builder returned no capture");
  const payload = candidate.capture || candidate;
  const patchHash = String(payload.patchHash || "");
  const patchBytes = Number(payload.patchBytes);
  const candidateFileHash = String(payload.candidateFileHash || "");
  const parentRevision = String(payload.parentRevision || "");
  const baseFingerprint = String(payload.parentStatusFingerprint?.statusHash || payload.baseFingerprint || "");
  if (!HEX64.test(patchHash) || !Number.isSafeInteger(patchBytes) || patchBytes < 1) throw mutationError("SWARM_CANDIDATE_INVALID", "candidate patch hash or size is invalid");
  if (!HEX64.test(candidateFileHash)) throw mutationError("SWARM_CANDIDATE_UNBOUND", "candidate lacks an exact transferable tree fingerprint");
  if (!/^[a-f0-9]{40,64}$/.test(parentRevision) || !HEX64.test(baseFingerprint)) throw mutationError("SWARM_CANDIDATE_BASELINE_INVALID", "candidate baseline is invalid");
  if (typeof payload.patchFile !== "string" || !path.isAbsolute(payload.patchFile)) throw mutationError("SWARM_CANDIDATE_INVALID", "candidate requires an absolute private patch file");
  if (typeof payload.parentRoot !== "string" || !path.isAbsolute(payload.parentRoot)) throw mutationError("SWARM_CANDIDATE_BASELINE_INVALID", "candidate requires the absolute parent repository root");
  const changedPaths = assertSafeChangedPaths(payload.changedPaths, { label: "integrated candidate" });
  const union = new Set(patches.flatMap((patch) => patch.changedPaths.map((entry) => entry.path.toLowerCase())));
  const selected = new Set(changedPaths.map((entry) => entry.path.toLowerCase()));
  for (const entry of changedPaths) if (!union.has(entry.path.toLowerCase())) throw mutationError("SWARM_CANDIDATE_SCOPE_MISMATCH", `candidate changes an unselected path: ${entry.path}`);
  for (const path of union) if (!selected.has(path)) throw mutationError("SWARM_CANDIDATE_INCOMPLETE", `candidate omitted a selected path: ${path}`);
  for (const patch of patches) {
    if (patch.baseFingerprint !== baseFingerprint || patch.artifact?.parentRevision !== parentRevision) throw mutationError("SWARM_CANDIDATE_BASELINE_MISMATCH", "candidate does not share the selected patches' baseline");
  }
  const digest = candidateDigest({ baseFingerprint, parentRevision, patches: patches.map((patch) => ({ taskId: patch.taskId, revision: patch.revision, patchHash: patch.artifact.patchHash })), candidateFileHash });
  return {
    candidateId: `candidate_${digest.slice(0, 16)}`,
    digest,
    patchHash,
    patchBytes,
    patchFile: payload.patchFile,
    changedPaths,
    baseFingerprint,
    parentRevision,
    parentStatusFingerprint: clone(payload.parentStatusFingerprint),
    candidateFileHash,
    workspacePath: payload.workspacePath || null,
    workspaceCwd: payload.workspaceCwd || null,
    subagentId: payload.subagentId || null,
    capture: clone(payload),
    artifactIds: patches.map((patch) => patch.artifactId),
  };
}

function producerTasks(tasks, contractsByHandle) {
  return tasks.filter((task) => contractsByHandle.get(String(task.ownerHandle || "").replace(/^@/, ""))?.mutationPolicy === "proposed-patch");
}

/** One apply warning per excluded path a candidate's producers changed. */
function excludedPathWarnings(patches) {
  return patches.flatMap((patch) => {
    const { excludedPaths, excludedPathCount } = patch.payload;
    const warnings = excludedPaths.map((entry) => `${entry.path} was changed by ${patch.taskId} but is not applied: ${entry.reason}`);
    if (excludedPathCount > excludedPaths.length) warnings.push(`${patch.taskId} changed ${excludedPathCount - excludedPaths.length} more excluded path(s) that are not listed and not applied`);
    return warnings;
  });
}

/**
 * Admission gate. Any missing gate is a refusal, never a degraded mutation run.
 */
function assertMutationAdmission({ config, input, members, tasks, contractFor, candidateBuilder, patchService }) {
  if (config?.mutation !== "isolated") throw mutationError("SWARM_MUTATION_DISABLED", "isolated mutation is disabled; set PI_SWARM_MUTATION=isolated to admit mutating runs");
  if (input?.mutation !== "isolated") throw mutationError("SWARM_MUTATION_OPT_IN_REQUIRED", "a mutation run requires an explicit mutation=isolated opt-in");
  if (input?.planApproved !== true) throw mutationError("SWARM_PLAN_NOT_APPROVED", "a mutation run requires an explicitly approved plan");
  if (input?.bindRoadmap !== true) throw mutationError("SWARM_ROADMAP_GATE_REQUIRED", "a mutation run requires an applied parent roadmap plan");
  if (!candidateBuilder || typeof candidateBuilder.build !== "function") throw mutationError("SWARM_CANDIDATE_BUILDER_MISSING", "a mutation run requires an integrated candidate builder");
  if (!patchService || typeof patchService.preview !== "function" || typeof patchService.apply !== "function") throw mutationError("SWARM_APPLY_SERVICE_MISSING", "a mutation run requires the existing verified patch service");
  const contractsByHandle = new Map();
  for (const member of members) {
    const contract = contractFor(member.roleId);
    if (!["forbidden", "isolated-only", "proposed-patch"].includes(contract.mutationPolicy)) throw mutationError("SWARM_ROLE_POLICY_INVALID", `role ${contract.roleId} has an invalid mutation policy`);
    if (contract.mutationPolicy !== "forbidden" && contract.workspacePolicy !== "isolated-worktree") throw mutationError("SWARM_ROLE_WORKSPACE_INVALID", `mutating role ${contract.roleId} requires an isolated worktree`);
    contractsByHandle.set(member.handle, contract);
  }
  const producers = members.filter((member) => contractsByHandle.get(member.handle).mutationPolicy === "proposed-patch");
  const verifiers = members.filter((member) => contractsByHandle.get(member.handle).mutationPolicy === "isolated-only");
  if (!producers.length) throw mutationError("SWARM_PRODUCER_REQUIRED", "a mutation run requires at least one proposed-patch producer");
  if (!verifiers.length) throw mutationError("SWARM_VERIFIER_REQUIRED", "a mutation run requires an independent isolated-only verifier");
  const mutations = producerTasks(tasks, contractsByHandle);
  if (!mutations.length) throw mutationError("SWARM_MUTATION_TASK_REQUIRED", "a mutation run requires at least one producer task");
  for (const task of mutations) {
    if (!(task.expectedArtifacts || []).includes("proposed_patch")) throw mutationError("SWARM_PATCH_ARTIFACT_REQUIRED", `mutation task ${task.taskId} must declare a proposed_patch artifact`);
    if ((task.dependencies || []).length) throw mutationError("SWARM_MUTATION_DEPENDENCY_UNSUPPORTED", `mutation task ${task.taskId} depends on another task; dependent mutation materialization is not released`);
  }
  const verifierTasks = tasks.filter((task) => contractsByHandle.get(String(task.ownerHandle || "").replace(/^@/, ""))?.mutationPolicy === "isolated-only" && (task.expectedArtifacts || []).includes("verification_receipt"));
  if (!verifierTasks.length) throw mutationError("SWARM_VERIFIER_TASK_REQUIRED", "a mutation run requires an independent verification task");
  const producerHandles = new Set(producers.map((member) => member.handle));
  for (const task of verifierTasks) {
    const owner = String(task.ownerHandle || "").replace(/^@/, "");
    if (producerHandles.has(owner)) throw mutationError("SWARM_VERIFIER_NOT_INDEPENDENT", `verification task ${task.taskId} is owned by a producer`);
    for (const mutation of mutations) if (!(task.dependencies || []).includes(mutation.taskId)) throw mutationError("SWARM_VERIFIER_DEPENDENCY_REQUIRED", `verification task ${task.taskId} must depend on mutation task ${mutation.taskId}`);
  }
  return { producers, verifiers, mutations, verifierTasks };
}

module.exports = {
  SwarmMutationError,
  mutationError,
  assertSafeChangedPaths,
  normalizeExcludedPaths,
  excludedPathWarnings,
  proposedPatchDigest,
  validateProposedPatch,
  candidateDigest,
  validateCandidate,
  producerTasks,
  assertMutationAdmission,
};
