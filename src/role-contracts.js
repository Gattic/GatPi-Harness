"use strict";

const crypto = require("node:crypto");
const { ROLE_OUTPUT_SCHEMAS, ROLE_CONTRACT_VERSION } = require("./role-result-schemas");
const { specialistRoleInputs } = require("./specialist-roles");
const { skillAwarenessPrompt } = require("./skill-awareness");
const { SWARM_CHANNEL_TOOLS } = require("./swarm-child-channel");
const { harnessDefault } = require("./harness-environment");

const ROLE_CONTRACT_SCHEMA_VERSION = 2;
// The model of a delegated role or subagent that names none, or null when the
// deployment sets no PI_ROLE_DELEGATE_MODEL: delegates then run on the model
// they inherit. A model reference can be bare or provider-qualified. Launch
// resolves a configured provider and falls back to the parent's resolved model
// when the id is unavailable.
const DEFAULT_DELEGATE_MODEL = harnessDefault("PI_ROLE_DELEGATE_MODEL") || null;
// Legacy placeholder provider: role pins used to say local/<model>; the launch
// path must remap that to a provider the session actually configured.
const PLACEHOLDER_MODEL_PROVIDERS = Object.freeze(["local"]);
const WORKSPACE_POLICIES = Object.freeze(["handler-only", "shared-readonly", "isolated-worktree"]);
const MUTATION_POLICIES = Object.freeze(["forbidden", "proposed-patch", "isolated-only"]);
const MODEL_POLICY_MODES = Object.freeze(["inherit", "preferred", "fixed"]);
const THINKING_LEVELS = Object.freeze(["off", "minimal", "low", "medium", "high", "xhigh", "max"]);
const THINKING_POLICY_LEVELS = Object.freeze(["inherit", ...THINKING_LEVELS]);
const THINKING_SUFFIX = new RegExp(`:(${THINKING_LEVELS.join("|")})$`, "i");
// Per-launch subagent effort. low: simple chat, formatting, file summaries;
// medium: ordinary coding, straightforward explanations; high: complex
// refactoring, algorithms, mathematical proofs; xhigh: difficult research and
// verification. Role defaults live in config/harness-defaults.env.
const SUBAGENT_EFFORT_LEVELS = Object.freeze(["low", "medium", "high", "xhigh"]);
// Wall-clock allowance per model call at each thinking level. The slowest
// delegate runs observed in the field, on a fast local model, took 257 s for 6
// medium calls and 469 s for 8 high calls, so medium and high keep at least
// 1.4x headroom; the other levels are unmeasured estimates.
const THINKING_CALL_WALL_CLOCK_MS = Object.freeze({ off: 30000, minimal: 30000, low: 30000, medium: 60000, high: 90000, xhigh: 150000, max: 150000 });
const AUTO_ROUTE_POLICIES = Object.freeze(["never", "suggest", "shadow", "delegate"]);
const BUILTIN_CHILD_TOOLS = Object.freeze(["read", "grep", "find", "ls", "edit", "write", "bash"]);
const SIDECAR_TOOLS = Object.freeze(["role_diff", "role_verify", "role_domain", "submit_role_result"]);
const ACTUAL_CHILD_TOOLS = Object.freeze([...BUILTIN_CHILD_TOOLS, ...SIDECAR_TOOLS, ...SWARM_CHANNEL_TOOLS]);
const DEFAULT_REJECTED_SUMMARIES = Object.freeze(["placeholder", "todo", "tbd", "n/a", "none", "unknown", "noop", "no-op", "fixme"]);

// Short public purposes rendered into the skills-side specialist roster. Role
// contracts stay authoritative: scripts/regenerate-specialist-roster.js writes
// skills/specialists.json from these values and tests/skill-awareness.test.js
// fails on any drift, so the roster can never claim a purpose a role does not
// declare.
const ROLE_SUMMARIES = Object.freeze({
  coordinator: "Aggregate validated upstream role results into one public coordination decision.",
  planner: "Produce a scoped plan with risks, acceptance checks and an executable roadmap hierarchy.",
  researcher: "Gather bounded repository evidence and separate fact, inference and missing evidence.",
  reviewer: "Review a change for correctness, security, policy and regression risk.",
  "patch-reviewer": "Review an upstream isolated proposed patch without applying it.",
  coder: "Implement the change only inside a leased isolated worktree and return a proposed patch.",
  verifier: "Run only approved verification commands and report exact outcomes without repairing failures.",
  refactorer: "Produce an invariant-preserving refactor in an isolated workspace.",
  benchmark: "Run approved benchmark arms and compare preregistered metrics in isolation.",
  "evidence-auditor": "Accept, reject or mark uncertain each claim against cited repository evidence.",
  "memory-curator": "Curate a compact durable summary from verified upstream evidence.",
  "skill-intake-handler": "Execute one allowlisted deterministic governed-skill-intake stage.",
  "tool-specialist": "Execute one node-supplied narrow handler tool.",
  worker: "Complete one easy bounded read-only lookup under an explicit caller scope.",
  integrator: "Compose only declared accepted proposals into one combined patch.",
  "mathematical-researcher": "Investigate a precise mathematical question with explicit definitions and proof obligations.",
  "reverse-engineer": "Map an authorized pinned binary through static analysis only.",
  "3d-modeler": "Create an editable Blender asset and GLB export within declared unit, axis and asset limits.",
  "3d-critic": "Independently critique checker-rendered asset views against the brief.",
  "reliability-investigator": "Diagnose a bounded failure with measured evidence and no repair.",
  "code-profiler": "Measure an authorized workload and identify evidence-backed bottlenecks.",
  "security-reviewer": "Independently review a candidate for actionable security and privacy defects.",
});
const ROSTER_NOTE = "Generated by scripts/regenerate-specialist-roster.js from src/role-contracts.js; do not edit by hand. Rendered into every SKILL.md as the delegation boundary; tests/skill-awareness.test.js fails when this file drifts from the role contracts.";

function summarizeObjective(value) {
  const text = String(value || "").trim();
  const end = text.indexOf(". ");
  return (end > 0 ? text.slice(0, end) : text).replace(/\.$/, "");
}

function clone(value) { return value == null ? value : JSON.parse(JSON.stringify(value)); }
function normalizeRoleId(value) { return String(value || "").trim().toLowerCase().replace(/[^a-z0-9]+/g, "-").replace(/^-+|-+$/g, "").slice(0, 80); }
function unique(values = []) { return [...new Set(values.map(String).filter(Boolean))]; }
function finiteBudget(value, name) { const number = Number(value); if (!Number.isFinite(number) || number < 0) throw new Error(`role budget ${name} must be a finite non-negative number`); return Math.floor(number); }
function title(roleId) { return roleId.split("-").map((part) => part.charAt(0).toUpperCase() + part.slice(1)).join(" "); }
function validateModelPattern(value, name) {
  const pattern = String(value || "").trim();
  if (!pattern) throw new Error(`${name} requires a model`);
  if (THINKING_SUFFIX.test(pattern)) throw new Error(`${name} must declare thinkingLevel separately from the model`);
  if (!splitModelPattern(pattern).id) throw new Error(`${name} requires a model id`);
  return pattern;
}

// Split a role model reference (string "provider/id" or { provider, id }) into
// its raw parts without interpreting the provider.
function splitModelPattern(value) {
  if (value && typeof value === "object") return { provider: value.provider ?? null, id: value.id ?? "" };
  const pattern = String(value ?? "").trim();
  const slash = pattern.indexOf("/");
  if (slash <= 0) return { provider: null, id: pattern };
  return { provider: pattern.slice(0, slash), id: pattern.slice(slash + 1) };
}
function modelPatternOf(provider, id) { return id ? (provider ? `${provider}/${id}` : id) : ""; }

// Normalize a role model reference for lookup. The legacy "local" placeholder
// carries no provider information, so it becomes a provider-neutral id; an empty
// id is unresolved rather than a bare id.
function normalizeModelPattern(value) {
  const { provider, id } = splitModelPattern(value);
  const resolvedProvider = provider && !PLACEHOLDER_MODEL_PROVIDERS.includes(provider) ? provider : null;
  return { provider: resolvedProvider, id, model: modelPatternOf(resolvedProvider, id) };
}

// RPC sidecars split the expected model on "/", so a provider-neutral id arrives
// back as { provider: <bare id>, id: "" }. Recover that bare id before comparing
// the launch policy with the model the child actually reports.
function observedModelPattern(value) {
  const normalized = normalizeModelPattern(value);
  if (normalized.id || !value || typeof value !== "object") return normalized;
  const provider = typeof value.provider === "string" ? value.provider.trim() : "";
  if (!provider || PLACEHOLDER_MODEL_PROVIDERS.includes(provider)) return normalized;
  return { provider: null, id: provider, model: provider };
}

// A provider-neutral expectation accepts any configured provider that offers the
// same model id; a provider-qualified expectation must match both parts.
function roleModelsMatch(expected, observed) {
  const want = normalizeModelPattern(expected);
  const got = observedModelPattern(observed);
  if (!want.id || !got.id) return false;
  return want.id === got.id && (!want.provider || want.provider === got.provider);
}
function ownEnvironmentValue(env, name) { return Object.prototype.hasOwnProperty.call(env || {}, name); }

function rolePrompt({ roleId, displayName, intent, workspacePolicy, mutationPolicy, allowedTools, objective, evidenceRules, completion, completionPolicy }) {
  return [
    `Role contract: ${displayName} (${roleId}), intent=${intent}.`,
    `Objective: ${objective}`,
    `Allowed actions: ${allowedTools.length ? allowedTools.join(", ") : "no child tools; execute only through the local handler"}.`,
    `Forbidden actions: do not exceed the declared tool/workspace policy, do not expose private reasoning or transcripts, and do not spawn nested agents or invoke skills.`,
    `Workspace policy: ${workspacePolicy}. Mutation policy: ${mutationPolicy}. A proposed patch never means the parent tree was changed.`,
    `Evidence rules: ${evidenceRules}`,
    ...(intent === "plan" ? ["Executable-plan contract: include roadmapPlan with an ordered title and milestones; each milestone has bounded goals. The parent applies it so milestones become roadmap tasks and goals become nested subtask items. This read-only role never mutates roadmap state."] : []),
    ...(mutationPolicy === "proposed-patch" ? ["Inherited-baseline contract: if task-relevant dirty parent changes already satisfy the assignment, do not fabricate an edit. Inspect and verify them, then submit proposedPatch with disposition=baseline-satisfied, the exact inherited changedPaths, and a meaningful reason. The runtime authoritatively matches those paths; absent, invented, or accidental no-op claims still fail."] : []),
    `Completion gate: summary must contain at least ${completionPolicy.minimumSummaryChars} meaningful characters and must not be a placeholder${completionPolicy.requireEvidence ? "; include supporting evidence" : ""}${completionPolicy.requireVerificationVerdict ? "; verification.status must be passed or failed" : ""}.`,
    "Output contract: finish by calling submit_role_result exactly once with only bounded public summary, findings, evidence, optional structured analysis/claims/audit/synthesis fields, optional roadmapPlan, artifacts, proposed patch metadata, and verification status. If submission is rejected, correct it on the next reserved model call; never issue duplicate submissions in one response. Do not return hidden reasoning.",
    `Completion criteria: ${completion}`,
    skillAwarenessPrompt({ roleId }),
  ].join("\n");
}

function defineRole(input) {
  const roleId = normalizeRoleId(input.roleId);
  const displayName = input.displayName || title(roleId);
  const allowedTools = unique(input.allowedTools || []);
  const workspacePolicy = input.workspacePolicy;
  const mutationPolicy = input.mutationPolicy;
  const completionPolicy = { requireSubmittedResult: true, allowEmptySummary: false, minimumSummaryChars: 1, rejectedSummaries: [...DEFAULT_REJECTED_SUMMARIES], requireEvidence: false, requireVerificationVerdict: false, ...(input.completionPolicy || {}) };
  return {
    schemaVersion: ROLE_CONTRACT_SCHEMA_VERSION,
    contractVersion: ROLE_CONTRACT_VERSION,
    roleId,
    displayName,
    summary: String(input.summary || summarizeObjective(input.objective) || displayName).trim(),
    description: input.description || input.objective,
    intent: input.intent,
    systemPrompt: input.systemPrompt || rolePrompt({ ...input, roleId, displayName, workspacePolicy, mutationPolicy, allowedTools, completionPolicy }),
    workspacePolicy,
    mutationPolicy,
    toolPolicy: { allowedTools, deniedTools: unique(input.deniedTools || []) },
    modelPolicy: { mode: workspacePolicy === "handler-only" || !DEFAULT_DELEGATE_MODEL ? "inherit" : "preferred", preference: workspacePolicy === "handler-only" ? null : DEFAULT_DELEGATE_MODEL, fallback: "inherit", thinkingLevel: "inherit", ...(input.modelPolicy || {}) },
    budget: input.budget === null ? null : {
      maxModelCalls: input.budget?.maxModelCalls ?? 6,
      maxToolCalls: input.budget?.maxToolCalls ?? 48,
      wallClockMs: input.budget?.wallClockMs ?? 180000,
      maxResultChars: input.budget?.maxResultChars ?? 12000,
      maxQueueWaitMs: input.budget?.maxQueueWaitMs ?? 180000,
      maxLengthContinuations: input.budget?.maxLengthContinuations ?? 0,
    },
    inputSchema: input.inputSchema || null,
    outputSchema: clone(input.outputSchema || ROLE_OUTPUT_SCHEMAS[roleId] || ROLE_OUTPUT_SCHEMAS.generic),
    completionPolicy,
    autoRoutePolicy: input.autoRoutePolicy || "never",
    maxContextPolicy: input.maxContextPolicy || { kind: "summarized", maxTokens: 8000 },
    memoryPolicy: input.memoryPolicy || "none",
    retryPolicy: { maxRetries: 0, backoffMs: 0, ...(input.retryPolicy || {}) },
    handler: input.handler || null,
    validate: input.validate || null,
    postProcess: input.postProcess || null,
    settings: clone(input.settings || {}),
  };
}

const DEFAULT_ROLE_CONTRACTS = Object.freeze([
  defineRole({ roleId: "coordinator", intent: "coordinate", workspacePolicy: "handler-only", mutationPolicy: "forbidden", allowedTools: [], budget: { maxModelCalls: 0, maxToolCalls: 0, wallClockMs: 0, maxQueueWaitMs: 0 }, memoryPolicy: "read-write", autoRoutePolicy: "never", objective: "Aggregate validated upstream role results and make an explicit public coordination decision.", evidenceRules: "Use only typed upstream results and preserve failed/incomplete status.", completion: "Return an aggregation decision through the handler result schema." }),
  defineRole({ roleId: "planner", intent: "plan", workspacePolicy: "shared-readonly", mutationPolicy: "forbidden", allowedTools: ["read", "grep", "find", "ls", "submit_role_result"], deniedTools: ["edit", "write", "bash", "powershell"], budget: { maxModelCalls: 4, maxToolCalls: 24, wallClockMs: 240000, maxQueueWaitMs: 120000, maxResultChars: 18000 }, memoryPolicy: "read-only", autoRoutePolicy: "suggest", completionPolicy: { minimumSummaryChars: 32, requireEvidence: true }, objective: "Produce a scoped implementation plan with assumptions, risks, dependencies, acceptance checks, and an executable roadmapPlan hierarchy when implementation will follow.", evidenceRules: "Cite repository paths for material assumptions, label uncertainty, and keep roadmap milestones and goals bounded and public.", completion: "Reserve the final model call for correcting or completing one typed submission. Return a meaningful evidence-backed plan; executable plans include a non-placeholder roadmapPlan so the parent can map milestones to tasks and goals to nested subtask roadmaps before implementation." }),
  defineRole({ roleId: "researcher", intent: "research", workspacePolicy: "shared-readonly", mutationPolicy: "forbidden", allowedTools: ["read", "grep", "find", "ls", "submit_role_result"], deniedTools: ["edit", "write", "bash", "powershell"], budget: { maxModelCalls: 8, maxToolCalls: 48, wallClockMs: 300000, maxQueueWaitMs: 180000 }, memoryPolicy: "read-only", autoRoutePolicy: "shadow", objective: "Gather and synthesize nontrivial bounded repository evidence relevant to the delegated question; use worker for simple lookups.", evidenceRules: "Provide paths, observations, and uncertainty; never copy full files or transcripts.", completion: "Findings distinguish fact, inference, and missing evidence." }),
  defineRole({ roleId: "reviewer", intent: "review", workspacePolicy: "shared-readonly", mutationPolicy: "forbidden", allowedTools: ["read", "grep", "find", "ls", "role_diff", "submit_role_result"], deniedTools: ["edit", "write", "bash", "powershell"], budget: { maxModelCalls: 8, maxToolCalls: 48, wallClockMs: 180000, maxQueueWaitMs: 180000 }, memoryPolicy: "read-only", autoRoutePolicy: "shadow", completionPolicy: { minimumSummaryChars: 32, requireEvidence: true, requireVerificationVerdict: true }, objective: "Review the requested change for correctness, security, policy, and regression risk.", evidenceRules: "Rank findings by severity and cite exact paths; do not invent defects. Start with one broad role_diff and use path-scoped follow-ups instead of repeating the same broad diff.", completion: "Reserve the final model call for submit_role_result; return a meaningful summary, supporting evidence, severity-ranked findings, and verification.status=passed or failed as the explicit verdict." }),
  defineRole({ roleId: "patch-reviewer", displayName: "Patch Reviewer", intent: "review", workspacePolicy: "isolated-worktree", mutationPolicy: "isolated-only", allowedTools: ["read", "grep", "find", "ls", "bash", "role_diff", "submit_role_result"], deniedTools: ["edit", "write", "powershell"], budget: { maxModelCalls: 8, maxToolCalls: 48, wallClockMs: 180000, maxQueueWaitMs: 180000 }, memoryPolicy: "read-only", autoRoutePolicy: "never", completionPolicy: { minimumSummaryChars: 32, requireEvidence: true, requireVerificationVerdict: true }, objective: "Review an upstream isolated proposed patch without applying it to the parent tree.", evidenceRules: "Inspect the isolated patch; when the task asks for it, build it and run the repository's checks with bash inside the isolated workspace and report each command and its outcome. Rank findings by severity and cite relative paths. Never edit, create or delete repository files: a verdict from a workspace that no longer matches the patch is not accepted.", completion: "Reserve the final model call for submit_role_result; return a meaningful summary, supporting evidence, severity-ranked findings, and verification.status=passed or failed as the explicit verdict.", outputSchema: ROLE_OUTPUT_SCHEMAS.reviewer }),
  defineRole({ roleId: "coder", intent: "implement", workspacePolicy: "isolated-worktree", mutationPolicy: "proposed-patch", allowedTools: ["read", "grep", "find", "ls", "edit", "write", "bash", "submit_role_result"], budget: { maxModelCalls: 8, maxToolCalls: 64, wallClockMs: 480000, maxQueueWaitMs: 180000 }, memoryPolicy: "read-only", autoRoutePolicy: "delegate", completionPolicy: { minimumSummaryChars: 32, requireEvidence: true, requireVerificationVerdict: true }, settings: { aliases: ["code", "implementer"] }, objective: "Implement the delegated change only inside the leased isolated Git workspace.", evidenceRules: "Report changed paths, checks actually run, and residual risks; never claim parent application.", completion: "Reserve the final model call for one corrected typed submission. Return either a meaningful evidence-backed proposed patch or an authoritatively matched baseline-satisfied disposition, plus a passed/failed verification report; accidental or unchecked no-op submissions are invalid." }),
  defineRole({ roleId: "verifier", intent: "verify", workspacePolicy: "isolated-worktree", mutationPolicy: "isolated-only", allowedTools: ["read", "grep", "find", "ls", "role_diff", "role_verify", "submit_role_result"], deniedTools: ["edit", "write", "bash", "powershell"], budget: { maxModelCalls: 8, maxToolCalls: 64, wallClockMs: 540000, maxQueueWaitMs: 180000 }, memoryPolicy: "read-only", autoRoutePolicy: "delegate", completionPolicy: { requireEvidence: true, requireVerificationVerdict: true }, objective: "Run only approved verification commands against the isolated proposal or an explicitly authorized inherited baseline and report exact outcomes.", evidenceRules: "Record command IDs, exit outcomes, and bounded evidence without repairing failures. When upstream workspaceDisposition is baseline-satisfied, verify the listed inherited paths and requested checks even when role_diff has no child-local patch.", completion: "Every claimed check has evidence and verification.status is passed or failed; unchecked verification is never a passing gate." }),
  defineRole({ roleId: "refactorer", intent: "refactor", workspacePolicy: "isolated-worktree", mutationPolicy: "proposed-patch", allowedTools: ["read", "grep", "find", "ls", "edit", "write", "bash", "submit_role_result"], budget: { maxModelCalls: 8, maxToolCalls: 64, wallClockMs: 300000, maxQueueWaitMs: 180000 }, memoryPolicy: "read-only", autoRoutePolicy: "delegate", completionPolicy: { minimumSummaryChars: 32, requireEvidence: true, requireVerificationVerdict: true }, objective: "Produce an invariant-preserving refactor in the isolated workspace.", evidenceRules: "State preserved invariants, changed paths, and checks actually run.", completion: "The evidence-backed proposed patch or authoritatively matched baseline-satisfied disposition preserves declared behavior and verification.status is passed or failed; accidental or unchecked no-op submissions are invalid." }),
  defineRole({ roleId: "benchmark", intent: "benchmark", workspacePolicy: "isolated-worktree", mutationPolicy: "isolated-only", allowedTools: ["read", "find", "ls", "role_diff", "role_verify", "submit_role_result"], deniedTools: ["edit", "write", "bash", "powershell"], budget: { maxModelCalls: 8, maxToolCalls: 64, wallClockMs: 300000, maxQueueWaitMs: 180000 }, memoryPolicy: "read-only", autoRoutePolicy: "never", objective: "Run approved benchmark arms and compare preregistered metrics in isolation.", evidenceRules: "Report units, repetitions, environment, before/after values, and validity limitations.", completion: "Metrics are comparable and the validity verdict is explicit." }),
  defineRole({ roleId: "evidence-auditor", intent: "evidence-audit", workspacePolicy: "shared-readonly", mutationPolicy: "forbidden", allowedTools: ["read", "grep", "find", "ls", "submit_role_result"], deniedTools: ["edit", "write", "bash", "powershell", "role_diff", "role_verify"], budget: { maxModelCalls: 6, maxToolCalls: 40, wallClockMs: 180000, maxQueueWaitMs: 180000 }, memoryPolicy: "read-only", autoRoutePolicy: "never", objective: "Independently accept, reject, or mark uncertain each public claim against cited repository evidence without inheriting worker conclusions as truth.", evidenceRules: "Inspect evidence references directly, preserve disagreement and failed-worker provenance, reject unsupported claims, and report coverage gaps without using private reasoning or transcripts.", completion: "Every proposed claim has a typed audit decision and the result reports rejected claims, unresolved gaps, evidence references, and bounded coverage." }),
  defineRole({ roleId: "memory-curator", intent: "memory", workspacePolicy: "handler-only", mutationPolicy: "forbidden", allowedTools: [], budget: { maxModelCalls: 0, maxToolCalls: 0, wallClockMs: 0, maxQueueWaitMs: 0 }, memoryPolicy: "read-write", autoRoutePolicy: "never", objective: "Curate a compact durable summary from verified upstream evidence.", evidenceRules: "Retain provenance and exclude secrets, transcripts, and unverified claims.", completion: "The handler emits a bounded provenance-backed summary." }),
  defineRole({ roleId: "skill-intake-handler", intent: "skill-intake-stage", workspacePolicy: "handler-only", mutationPolicy: "forbidden", allowedTools: [], budget: { maxModelCalls: 0, maxToolCalls: 0, wallClockMs: 0, maxQueueWaitMs: 0, maxResultChars: 12000 }, memoryPolicy: "none", autoRoutePolicy: "never", objective: "Execute one allowlisted deterministic governed-skill-intake stage without model or child-tool calls.", evidenceRules: "Use only bounded topology input and typed dependency projections; never return source bodies, prompts, secrets, or unrestricted paths.", completion: "Return the stage-specific typed result. Only candidate-finalize may write one private candidate packet outside the staged source tree." }),
  defineRole({ roleId: "tool-specialist", intent: "tool", workspacePolicy: "handler-only", mutationPolicy: "forbidden", allowedTools: [], budget: { maxModelCalls: 0, maxToolCalls: 0, wallClockMs: 0, maxQueueWaitMs: 0 }, autoRoutePolicy: "never", objective: "Execute one node-supplied narrow handler tool.", evidenceRules: "Return only the tool-specific public schema and outcome evidence.", completion: "The narrow handler result validates." }),
  defineRole({ roleId: "worker", intent: "work", workspacePolicy: "shared-readonly", mutationPolicy: "forbidden", allowedTools: ["read", "grep", "find", "ls", "submit_role_result"], deniedTools: ["edit", "write", "bash", "powershell"], budget: { maxModelCalls: 6, maxToolCalls: 48, wallClockMs: 180000, maxQueueWaitMs: 180000 }, memoryPolicy: "none", autoRoutePolicy: "suggest", objective: "Complete an easy, bounded generic read-only task under an explicit caller scope.", evidenceRules: "Cite inspected paths and distinguish evidence from assumptions.", completion: "A generic typed result with summary, findings, and evidence is submitted." }),
  ...specialistRoleInputs(ROLE_OUTPUT_SCHEMAS).map(defineRole),
].map((contract) => validateRoleContract({ ...contract, summary: ROLE_SUMMARIES[contract.roleId] || contract.summary })));

function validateRoleContract(input = {}) {
  const contract = clone(input);
  contract.handler = input.handler || null;
  contract.validate = input.validate || null;
  contract.postProcess = input.postProcess || null;
  if (Number(contract.schemaVersion) !== ROLE_CONTRACT_SCHEMA_VERSION) throw new Error(`role contract schemaVersion must be ${ROLE_CONTRACT_SCHEMA_VERSION}`);
  if (contract.contractVersion !== ROLE_CONTRACT_VERSION) throw new Error(`role contract contractVersion must be ${ROLE_CONTRACT_VERSION}`);
  if (!contract.roleId || normalizeRoleId(contract.roleId) !== contract.roleId) throw new Error("role contract requires a normalized roleId");
  // Records persisted before summaries existed are backfilled rather than
  // rejected so a resumed legacy contract stays continuable. A custom role only
  // ever inherits its own objective, never a builtin role's curated summary.
  contract.summary = String(contract.summary || summarizeObjective(contract.objective) || contract.displayName || contract.roleId).trim().slice(0, 200);
  if (!contract.summary) throw new Error(`role ${contract.roleId} requires a summary`);
  if (!contract.systemPrompt || String(contract.systemPrompt).length < 80) throw new Error(`role ${contract.roleId} requires a full system prompt`);
  if (!WORKSPACE_POLICIES.includes(contract.workspacePolicy)) throw new Error(`invalid role workspace policy: ${contract.workspacePolicy}`);
  if (!MUTATION_POLICIES.includes(contract.mutationPolicy)) throw new Error(`invalid role mutation policy: ${contract.mutationPolicy}`);
  if (!AUTO_ROUTE_POLICIES.includes(contract.autoRoutePolicy)) throw new Error(`invalid role auto route policy: ${contract.autoRoutePolicy}`);
  if (!contract.toolPolicy || !Array.isArray(contract.toolPolicy.allowedTools) || !Array.isArray(contract.toolPolicy.deniedTools)) throw new Error(`role ${contract.roleId} requires an explicit tool policy`);
  contract.toolPolicy.allowedTools = unique(contract.toolPolicy.allowedTools);
  contract.toolPolicy.deniedTools = unique(contract.toolPolicy.deniedTools);
  const conflicts = contract.toolPolicy.allowedTools.filter((tool) => contract.toolPolicy.deniedTools.includes(tool));
  if (conflicts.length) throw new Error(`role ${contract.roleId} both allows and denies: ${conflicts.join(", ")}`);
  if (contract.workspacePolicy !== "handler-only" && contract.completionPolicy?.requireSubmittedResult !== false && !contract.toolPolicy.allowedTools.includes("submit_role_result") && !contract.toolPolicy.allowedTools.includes("*")) throw new Error(`role ${contract.roleId} requires submit_role_result in its allowed tools`);
  if (contract.workspacePolicy !== "isolated-worktree" && contract.mutationPolicy !== "forbidden") throw new Error(`mutating role ${contract.roleId} requires isolated-worktree`);
  if (!contract.outputSchema || contract.outputSchema.type !== "object") throw new Error(`role ${contract.roleId} requires an output schema`);
  if (!Number.isInteger(Number(contract.completionPolicy?.minimumSummaryChars)) || Number(contract.completionPolicy.minimumSummaryChars) < 0) throw new Error(`role ${contract.roleId} requires a non-negative minimumSummaryChars`);
  contract.completionPolicy.minimumSummaryChars = Number(contract.completionPolicy.minimumSummaryChars);
  if (!Array.isArray(contract.completionPolicy?.rejectedSummaries)) throw new Error(`role ${contract.roleId} requires rejectedSummaries`);
  contract.completionPolicy.rejectedSummaries = unique(contract.completionPolicy.rejectedSummaries.map((value) => String(value).trim().toLowerCase()));
  for (const field of ["requireEvidence", "requireVerificationVerdict"]) if (typeof contract.completionPolicy[field] !== "boolean") throw new Error(`role ${contract.roleId} completion policy ${field} must be boolean`);
  if (!MODEL_POLICY_MODES.includes(contract.modelPolicy?.mode)) throw new Error(`invalid model policy for ${contract.roleId}`);
  if (!THINKING_POLICY_LEVELS.includes(contract.modelPolicy?.thinkingLevel)) throw new Error(`invalid thinking policy for ${contract.roleId}`);
  if (contract.modelPolicy.mode === "fixed" && !contract.modelPolicy.preference) throw new Error(`fixed model policy for ${contract.roleId} requires preference`);
  if (contract.modelPolicy.preference) contract.modelPolicy.preference = validateModelPattern(contract.modelPolicy.preference, `model policy for ${contract.roleId}`);
  if (contract.modelPolicy.fallback && contract.modelPolicy.fallback !== "inherit") contract.modelPolicy.fallback = validateModelPattern(contract.modelPolicy.fallback, `model fallback for ${contract.roleId}`);
  if (contract.budget !== null) for (const name of ["maxModelCalls", "maxToolCalls", "wallClockMs", "maxResultChars", "maxQueueWaitMs", "maxLengthContinuations"]) contract.budget[name] = finiteBudget(contract.budget?.[name] ?? 0, name);
  if (contract.budget !== null && contract.workspacePolicy !== "handler-only" && contract.budget.maxModelCalls < 3) throw new Error(`role ${contract.roleId} requires at least three model calls so initial submission and final correction calls remain reserved`);
  contract.allowedTools = [...contract.toolPolicy.allowedTools];
  contract.deniedTools = [...contract.toolPolicy.deniedTools];
  contract.modelPreference = contract.modelPolicy.preference || null;
  contract.timeoutMs = contract.budget?.wallClockMs ?? null;
  return contract;
}

/**
 * Grant the swarm collaboration channel to one member launch.
 *
 * A swarm member runs as an ordinary role sidecar, so its tool surface is
 * derived from the role contract: `--tools` and the sidecar's own policy gate
 * both read `toolPolicy`. A role contract never names the channel tools, so a
 * swarm attempt must extend its launch contract instead of editing the role.
 * The returned contract is what createSubagent stores, so the launch digest,
 * the child tool allowlist and the sidecar policy stay one source of truth.
 */
function grantSwarmChannelTools(contractInput) {
  const contract = validateRoleContract(contractInput);
  const deniedChannel = contract.toolPolicy.deniedTools.filter((tool) => SWARM_CHANNEL_TOOLS.includes(tool));
  if (deniedChannel.length) throw new Error(`role ${contract.roleId} denies the swarm channel tools: ${deniedChannel.join(", ")}`);
  const allowedTools = unique([...contract.toolPolicy.allowedTools, ...SWARM_CHANNEL_TOOLS]);
  return validateRoleContract({ ...contract, toolPolicy: { allowedTools, deniedTools: contract.toolPolicy.deniedTools } });
}

function createCustomReadOnlyContract({ roleId, systemPrompt, budget = {}, modelPolicy } = {}) {
  const normalized = normalizeRoleId(roleId);
  if (!normalized) throw new Error("Custom subagent role must contain letters or numbers");
  if (!String(systemPrompt || "").trim()) throw new Error("Custom read-only role requires systemPrompt");
  const boundedBudget = {
    maxModelCalls: Math.min(6, Number(budget.maxModelCalls ?? budget.maxSteps ?? 6)),
    maxToolCalls: Math.min(48, Number(budget.maxToolCalls ?? 48)),
    wallClockMs: Math.min(180000, Number(budget.wallClockMs ?? 180000)),
    maxQueueWaitMs: Math.min(180000, Number(budget.maxQueueWaitMs ?? 180000)),
    maxResultChars: Math.min(12000, Number(budget.maxResultChars ?? 12000)),
    maxLengthContinuations: Math.min(1, Number(budget.maxLengthContinuations ?? 0)),
  };
  return validateRoleContract(defineRole({
    roleId: normalized,
    displayName: title(normalized),
    intent: "custom-readonly",
    workspacePolicy: "shared-readonly",
    mutationPolicy: "forbidden",
    allowedTools: ["read", "grep", "find", "ls", "submit_role_result"],
    deniedTools: ["edit", "write", "bash", "powershell"],
    budget: boundedBudget,
    modelPolicy,
    autoRoutePolicy: "never",
    objective: "Perform the caller-provided bounded read-only specialization.",
    evidenceRules: "Cite inspected paths, report uncertainty, and expose no private reasoning.",
    completion: "Submit a bounded generic typed result.",
    systemPrompt: `Custom read-only role ${normalized}. Allowed actions are repository inspection only. Forbidden actions include file mutation, shell execution, nested delegation, and private reasoning disclosure. Evidence must cite paths and uncertainty. Output must validate against the generic role-v2 schema and finish through submit_role_result. Stay within all declared budgets.\n\nCaller specialization:\n${String(systemPrompt).trim()}\n\n${skillAwarenessPrompt({ roleId: normalized })}`,
    outputSchema: ROLE_OUTPUT_SCHEMAS.generic,
  }));
}

function broadeningError(field) { const error = new Error(`role refinement broadens or replaces ${field}; refinements may only narrow tools, budgets, and task scope`); error.code = "ROLE_POLICY_BROADENING"; return error; }
function narrowRoleContract(baseInput, override = {}) {
  const base = validateRoleContract(baseInput);
  const next = clone(base);
  next.handler = base.handler || null; next.validate = base.validate || null; next.postProcess = base.postProcess || null;
  if (override.policyElevation) throw broadeningError("policy elevation");
  if (override.workspacePolicy && override.workspacePolicy !== base.workspacePolicy) throw broadeningError("workspace policy");
  if (override.mutationPolicy && override.mutationPolicy !== base.mutationPolicy) throw broadeningError("mutation policy");
  if (override.toolPolicy || override.allowedTools || override.deniedTools) {
    const allowed = unique(override.toolPolicy?.allowedTools ?? override.allowedTools ?? base.toolPolicy.allowedTools);
    const denied = unique([...(base.toolPolicy.deniedTools || []), ...(override.toolPolicy?.deniedTools || override.deniedTools || [])]);
    const baseAllowed = new Set(base.toolPolicy.allowedTools);
    if (allowed.some((tool) => !baseAllowed.has(tool) && !baseAllowed.has("*"))) throw broadeningError("tool policy");
    next.toolPolicy = { allowedTools: allowed, deniedTools: denied };
  }
  if (override.budget === null && base.budget !== null) throw broadeningError("budget");
  if (override.budget) for (const name of ["maxModelCalls", "maxToolCalls", "wallClockMs", "maxResultChars", "maxQueueWaitMs", "maxLengthContinuations"]) {
    if (override.budget[name] == null) continue;
    if (Number(override.budget[name]) > Number(base.budget?.[name] ?? Infinity)) throw broadeningError(`budget.${name}`);
    next.budget ||= {};
    next.budget[name] = Number(override.budget[name]);
  }
  if (override.modelPolicy && JSON.stringify(override.modelPolicy) !== JSON.stringify(base.modelPolicy)) throw broadeningError("model policy");
  if (override.outputSchema) next.outputSchema = clone(override.outputSchema);
  if (override.memoryPolicy && override.memoryPolicy !== base.memoryPolicy) throw broadeningError("memory policy");
  if (override.autoRoutePolicy && override.autoRoutePolicy !== base.autoRoutePolicy) throw broadeningError("auto-route policy");
  if (override.systemPrompt) next.systemPrompt = `${base.systemPrompt}\n\nRefined task scope (cannot broaden the contract):\n${String(override.systemPrompt).slice(0, 4000)}`;
  return validateRoleContract(next);
}
function roleRevisionHash(contractInput) {
  const contract = validateRoleContract(contractInput);
  const systemPromptHash = `sha256:${crypto.createHash("sha256").update(String(contract.systemPrompt || "")).digest("hex")}`;
  const value = { ...contract, systemPrompt: undefined, systemPromptHash };
  // Hash every policy field, including schemas, completion, retry, guidance and
  // capability settings. Sorting makes registration/property order irrelevant.
  const canonical = (input) => {
    if (typeof input === "function") return { functionHash: crypto.createHash("sha256").update(String(input)).digest("hex") };
    if (Array.isArray(input)) return input.map(canonical);
    if (input && typeof input === "object") return Object.fromEntries(Object.keys(input).sort().filter(key => input[key] !== undefined).map(key => [key, canonical(input[key])]));
    return input;
  };
  return `sha256:${crypto.createHash("sha256").update(JSON.stringify(canonical(value))).digest("hex")}`;
}
function roleDescriptor(contractInput) {
  const contract = validateRoleContract(contractInput);
  const capabilities = require("./specialist-capabilities").capabilityStatus(contract);
  return { schemaVersion: 1, roleId: contract.roleId, aliases: unique(contract.settings?.aliases || []), displayName: contract.displayName, description: contract.description, intent: contract.intent, workspacePolicy: contract.workspacePolicy, mutationPolicy: contract.mutationPolicy, toolPolicy: clone(contract.toolPolicy), modelPolicy: clone(contract.modelPolicy), budget: clone(contract.budget), contextProjection: clone(contract.maxContextPolicy), memoryPolicy: contract.memoryPolicy, autoRoutePolicy: contract.autoRoutePolicy, availability: !capabilities.available ? "unavailable" : contract.workspacePolicy === "handler-only" ? "topology-only" : contract.inputSchema ? "requires-task-contract" : "available", unavailabilityReasons: capabilities.reasons, inputSchema: clone(contract.inputSchema), revision: roleRevisionHash(contract) };
}

function toolPatternRegex(pattern) {
  return new RegExp(`^${String(pattern).split("*").map((part) => part.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")).join(".*")}$`);
}

function toolAllowedByPolicy(toolPolicy, name) {
  const allowed = unique(toolPolicy?.allowedTools || []);
  const denied = unique(toolPolicy?.deniedTools || []);
  const matches = (entry) => entry === name || (entry.includes("*") && toolPatternRegex(entry).test(name));
  return allowed.some(matches) && !denied.some(matches);
}

function resolveRequiredTools(contractInput, actualTools = ACTUAL_CHILD_TOOLS, { throwOnMissing = false } = {}) {
  const contract = contractInput.schemaVersion === ROLE_CONTRACT_SCHEMA_VERSION ? contractInput : validateRoleContract(contractInput);
  const actual = unique(actualTools);
  const requested = unique(contract.toolPolicy?.allowedTools || []);
  if (requested.includes("*")) return { requested, available: actual, missing: [] };
  // A `*` entry is a pattern over the child's live tool set (for example
  // mcp__blender__*), so it cannot be proven missing at contract time: the
  // static list has no MCP tools, and MCP readiness is checked separately by
  // capabilityStatus. Patterns expand to their current matches and never make
  // a role unavailable on their own.
  const available = [];
  const missing = [];
  for (const tool of requested) {
    if (tool.includes("*")) {
      const pattern = toolPatternRegex(tool);
      available.push(...actual.filter((name) => pattern.test(name)));
    } else if (actual.includes(tool)) available.push(tool);
    else missing.push(tool);
  }
  if (throwOnMissing && missing.length) { const error = new Error(`missing required role tools for ${contract.roleId}: ${missing.join(", ")}`); error.code = "ROLE_TOOLS_UNAVAILABLE"; error.missingTools = missing; throw error; }
  return { requested, available: unique(available), missing };
}

// A budget's wall clock must cover its model calls at the effective thinking
// level; a contract value only raises that floor (verifier and benchmark runs
// are dominated by command time rather than model turns).
function scaleBudgetForThinking(budget, thinkingLevel) {
  const perCallMs = THINKING_CALL_WALL_CLOCK_MS[thinkingLevel];
  if (!budget || !perCallMs || !Number.isFinite(Number(budget.maxModelCalls))) return budget;
  return { ...budget, wallClockMs: Math.max(Number(budget.wallClockMs) || 0, Number(budget.maxModelCalls) * perCallMs) };
}
function roleModelEnvName(roleId) { return `PI_ROLE_MODEL_${normalizeRoleId(roleId).replace(/-/g, "_").toUpperCase()}`; }
function roleThinkingEnvName(roleId) { return `PI_ROLE_THINKING_${normalizeRoleId(roleId).replace(/-/g, "_").toUpperCase()}`; }
function selectRoleInferenceProfile(policy = {}, { inheritedModel = null, inheritedThinkingLevel = null, launchEffort = null, env = process.env, roleId } = {}) {
  if (launchEffort != null && !SUBAGENT_EFFORT_LEVELS.includes(launchEffort)) throw new Error(`invalid subagent effort: ${launchEffort}; use ${SUBAGENT_EFFORT_LEVELS.join(", ")}`);
  const modelEnvName = roleId ? roleModelEnvName(roleId) : null;
  const thinkingEnvName = roleId ? roleThinkingEnvName(roleId) : null;
  const hasConfiguredModel = !!modelEnvName && ownEnvironmentValue(env, modelEnvName);
  const hasConfiguredThinking = !!thinkingEnvName && ownEnvironmentValue(env, thinkingEnvName);
  const configuredModel = hasConfiguredModel ? validateModelPattern(env[modelEnvName], modelEnvName) : null;
  const configuredThinking = hasConfiguredThinking ? String(env[thinkingEnvName] || "").trim().toLowerCase() : null;
  if (hasConfiguredThinking && !THINKING_LEVELS.includes(configuredThinking)) throw new Error(`${thinkingEnvName} has invalid thinking level: ${configuredThinking || "empty"}`);

  const mode = hasConfiguredModel ? "preferred" : (policy.mode || "inherit");
  if (!MODEL_POLICY_MODES.includes(mode)) throw new Error(`invalid model policy mode: ${mode}`);
  const preference = configuredModel || (policy.preference ? validateModelPattern(policy.preference, "role model policy") : null);
  const fallbackModel = policy.fallback && policy.fallback !== "inherit" ? validateModelPattern(policy.fallback, "role model fallback") : inheritedModel;
  let selectedModel;
  let modelPolicySource;
  if (mode === "fixed") {
    if (!preference) throw new Error("fixed role model policy requires preference");
    selectedModel = preference;
    modelPolicySource = hasConfiguredModel ? "environment-fixed" : "fixed";
  } else if (mode === "preferred" && preference) {
    selectedModel = preference;
    modelPolicySource = hasConfiguredModel ? "environment" : "preferred";
  } else {
    selectedModel = inheritedModel;
    modelPolicySource = "inherit";
  }
  if (!selectedModel) throw new Error("role inference policy requires a resolved model");
  selectedModel = validateModelPattern(selectedModel, "resolved role model");

  const policyThinking = policy.thinkingLevel || "inherit";
  if (!THINKING_POLICY_LEVELS.includes(policyThinking)) throw new Error(`invalid role thinking policy: ${policyThinking}`);
  // A per-launch effort is the caller's statement about this task, so it is
  // more specific than the role default from the environment or contract.
  const selectedThinkingLevel = launchEffort || (hasConfiguredThinking ? configuredThinking : policyThinking === "inherit" ? inheritedThinkingLevel : policyThinking);
  const thinkingPolicySource = launchEffort ? "launch" : hasConfiguredThinking ? "environment" : policyThinking === "inherit" ? "inherit" : "contract";
  if (!THINKING_LEVELS.includes(selectedThinkingLevel)) throw new Error("role inference policy requires a resolved thinking level");

  return {
    selectedModel,
    fallbackModel: mode === "fixed" ? null : fallbackModel,
    selectedThinkingLevel,
    modelPolicySource,
    thinkingPolicySource,
  };
}

function roleRoster(roles = DEFAULT_ROLE_CONTRACTS) {
  const ordered = [...roles.filter((role) => role.workspacePolicy !== "handler-only"), ...roles.filter((role) => role.workspacePolicy === "handler-only")];
  return ordered.map((role) => ({ roleId: role.roleId, displayName: role.displayName, model: role.workspacePolicy !== "handler-only", summary: role.summary }));
}

function renderSpecialistRoster(roles = DEFAULT_ROLE_CONTRACTS) {
  const rows = roleRoster(roles).map((role) => `    { ${["roleId", "displayName", "model", "summary"].map((key) => `${JSON.stringify(key)}: ${JSON.stringify(role[key])}`).join(", ")} }`);
  return ["{", '  "schema_version": 1,', `  "note": ${JSON.stringify(ROSTER_NOTE)},`, '  "roles": [', rows.join(",\n"), "  ]", "}", ""].join("\n");
}

module.exports = {
  ROLE_CONTRACT_SCHEMA_VERSION,
  DEFAULT_DELEGATE_MODEL,
  ROLE_CONTRACT_VERSION,
  WORKSPACE_POLICIES,
  MUTATION_POLICIES,
  MODEL_POLICY_MODES,
  THINKING_LEVELS,
  THINKING_POLICY_LEVELS,
  SUBAGENT_EFFORT_LEVELS,
  THINKING_CALL_WALL_CLOCK_MS,
  scaleBudgetForThinking,
  AUTO_ROUTE_POLICIES,
  BUILTIN_CHILD_TOOLS,
  SIDECAR_TOOLS,
  SWARM_CHANNEL_TOOLS,
  ACTUAL_CHILD_TOOLS,
  DEFAULT_ROLE_CONTRACTS,
  normalizeRoleId,
  validateRoleContract,
  grantSwarmChannelTools,
  createCustomReadOnlyContract,
  narrowRoleContract,
  roleRevisionHash,
  roleDescriptor,
  roleRoster,
  renderSpecialistRoster,
  ROLE_SUMMARIES,
  resolveRequiredTools,
  toolAllowedByPolicy,
  selectRoleInferenceProfile,
  roleModelEnvName,
  roleThinkingEnvName,
  splitModelPattern,
  normalizeModelPattern,
  observedModelPattern,
  roleModelsMatch,
};
