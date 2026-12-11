"use strict";

/**
 * Boundary adapter for the swarm runtime.
 *
 * Extensions may only import allowlisted boundary surfaces, so this adapter is
 * the single public entry point for swarm operations. It binds a durable
 * SwarmService for the current parent session to the existing SubagentService
 * and role registry, and keeps the parent session/launch context for each run
 * so an executor callback can launch member attempts through the same subagent
 * lifecycle the session already uses.
 */

const { noopResult } = require("./common.js");
const { SwarmService } = require("../swarm-runtime");
const { SwarmSubagentExecutor } = require("../swarm-subagent-executor");
const { SwarmCandidateBuilder } = require("../swarm-candidate");
const { SubagentPatchService } = require("../subagent-patches");
const { runPostApplyTests } = require("../swarm-post-apply-tests");
const { editingRunInput, readOnlyRunInput } = require("../swarm-run-templates");
const { modelEndpoint, probeEndpoint, unreachableMembers } = require("../swarm-provider-probe");

const MUTATING_CONTROL_OPERATIONS = Object.freeze(["pause", "resume", "cancel"]);

class SwarmAdapter {
  constructor({
    enabled = false,
    cwd = process.cwd(),
    config = null,
    subagents = null,
    roleRegistry = null,
    publish = () => {},
    journalFactory = null,
    shell = null,
  } = {}) {
    this.enabled = enabled === true;
    this.cwd = cwd;
    this.contexts = new Map();
    this.service = null;
    this.executor = null;
    if (!this.enabled) return;
    if (!subagents || typeof subagents.createSubagent !== "function") throw new Error("SwarmAdapter requires the subagent service");
    if (!roleRegistry || typeof roleRegistry.resolve !== "function") throw new Error("SwarmAdapter requires the role registry");
    this.candidateBuilder = subagents.workspaceManager ? new SwarmCandidateBuilder({ rootDir: subagents.workspaceManager.rootDir }) : null;
    // Each editing run applies in its own worktree. Swarm workspaces are
    // unrestricted; a run puts every changed path to the policy enforcer before
    // applying it.
    this.patchServiceFor = (root) => new SubagentPatchService({ cwd: root, pathPolicy: "unrestricted" });
    // The applied candidate's tests run in Pi's shell; without one no editing run is admitted.
    this.postApplyTests = shell ? (options) => runPostApplyTests({ ...options, shell }) : null;
    this.dependencies = { cwd, config, subagents, roleRegistry, publish, journalFactory };
    this.open();
  }

  /** Bind a fresh executor and service; the previous ones belong to a closed parent session. */
  open() {
    const { cwd, config, subagents, roleRegistry, publish, journalFactory } = this.dependencies;
    this.contexts.clear();
    this.executor = new SwarmSubagentExecutor({
      subagents,
      roleRegistry,
      parentSessionId: "unbound-parent",
      resolveContext: ({ runId }) => this.contexts.get(runId) || null,
      workspaces: subagents.workspaceManager || null,
    });
    this.service = new SwarmService({
      cwd,
      config,
      roleRegistry,
      executor: this.executor,
      publish: (projection) => publish(projection?.runId ?? null, projection),
      journalFactory,
      resolveAttempt: (args) => this.executor.resolveAttempt(args),
      candidateBuilder: this.candidateBuilder,
      patchServiceFor: this.patchServiceFor,
      workspaces: subagents.workspaceManager || null,
      postApplyTests: this.postApplyTests,
      providerProbe: ({ runId, model }) => {
        const baseUrl = modelEndpoint(this.contexts.get(runId)?.launchContext, model);
        return baseUrl ? probeEndpoint(baseUrl) : Promise.resolve({ reachable: true, detail: "no configured endpoint to probe" });
      },
    });
  }

  /** Remember the parent session and launch context for one run. */
  bindContext(runId, { parentSessionId = null, parentBranchId = null, launchContext = {} } = {}) {
    if (!this.enabled) return null;
    let run = null;
    try { run = this.service.projection(runId)?.run || null; } catch { run = null; }
    const context = {
      parentSessionId: parentSessionId || run?.parentSessionId || null,
      parentBranchId: parentBranchId ?? run?.parentBranchId ?? null,
      launchContext,
    };
    this.contexts.set(runId, context);
    return context;
  }

  create(input = {}, context = {}, options = {}) {
    if (!this.enabled) return noopResult("swarms.create");
    const projection = this.service.create({
      ...input,
      parentSessionId: input.parentSessionId || context.parentSessionId || null,
      parentBranchId: input.parentBranchId ?? context.parentBranchId ?? null,
    }, options);
    this.bindContext(projection.runId, {
      parentSessionId: input.parentSessionId || context.parentSessionId,
      parentBranchId: input.parentBranchId ?? context.parentBranchId,
      launchContext: context.launchContext,
    });
    return projection;
  }

  /** The default `/swarm <task>` run: a lead plans, a coder implements, a patch reviewer verifies. */
  async createEditingRun(task, context = {}) {
    if (!this.enabled) return noopResult("swarms.createEditingRun");
    return this.createAfterProviderPreflight(editingRunInput(task), context);
  }

  /** The `/swarm readonly <task>` analysis run: a lead plans, a worker checks the plan. */
  async createReadOnlyRun(task, context = {}) {
    if (!this.enabled) return noopResult("swarms.createReadOnlyRun");
    return this.createAfterProviderPreflight(readOnlyRunInput(task), context);
  }

  /**
   * Create the run only when every member's model provider answers. A dead
   * endpoint is refused before any run, roadmap or workspace exists, naming the
   * endpoint and the variable that moves the role elsewhere.
   */
  async createAfterProviderPreflight(input, context) {
    const unreachable = await unreachableMembers(input.members, { roleRegistry: this.dependencies.roleRegistry, launchContext: context.launchContext || {} });
    if (unreachable.length) {
      const lines = unreachable.map((entry) => `@${entry.handle} (${entry.roleId}) runs on ${entry.model} at ${entry.baseUrl}: ${entry.detail}; start that provider or set ${entry.envName}.`);
      const error = new Error(`Swarm run not created: a member's model provider is unreachable.\n${lines.join("\n")}`);
      error.code = "SWARM_PROVIDER_UNREACHABLE";
      error.unreachable = unreachable;
      throw error;
    }
    return this.create({ ...input, parentSessionId: context.parentSessionId, parentBranchId: context.parentBranchId }, context);
  }

  drive(runId, options = {}, context = {}) {
    if (!this.enabled) return Promise.resolve(noopResult("swarms.drive"));
    this.bindContext(runId, context);
    return this.service.drive(runId, options);
  }

  step(runId, context = {}) {
    if (!this.enabled) return Promise.resolve(noopResult("swarms.step"));
    this.bindContext(runId, context);
    return this.service.step(runId);
  }

  reconcile(input = {}, context = {}) {
    if (!this.enabled) return Promise.resolve(noopResult("swarms.reconcile"));
    if (input.runId) this.bindContext(input.runId, context);
    return this.service.reconcile(input);
  }

  projection(runId) { return this.enabled ? this.service.projection(runId) : null; }
  detail(runId, options) { return this.enabled ? this.service.detail(runId, options) : null; }
  status(runId) { return this.enabled ? this.service.status(runId) : null; }
  list(options) { return this.enabled ? this.service.list(options) : []; }
  artifacts(runId, options = {}) { return this.enabled ? this.service.artifacts({ runId, includeBodies: options.includeBodies === true }) : []; }
  graph(runId) { return this.enabled ? this.service.graph({ runId }) : null; }
  post(input) { return this.enabled ? this.service.post(input) : noopResult("swarms.post"); }
  assign(input) { return this.enabled ? this.service.assign(input) : noopResult("swarms.assign"); }
  proposePlan(input) { return this.enabled ? this.service.proposePlan(input) : noopResult("swarms.proposePlan"); }
  approvePlan(input) { return this.enabled ? this.service.approvePlan(input) : noopResult("swarms.approvePlan"); }

  control(operation, input = {}) {
    if (!this.enabled) return noopResult(`swarms.${operation}`);
    if (!MUTATING_CONTROL_OPERATIONS.includes(operation)) throw new Error(`unknown swarm control operation: ${operation}`);
    return this.service[operation](input);
  }

  export(input) { return this.enabled ? this.service.export(input) : noopResult("swarms.export"); }
  /**
   * End the parent session's orchestration. The extension caches the boundary
   * per working directory across sessions, so the adapter then binds a fresh
   * service for the next session instead of leaving a closed one reachable.
   */
  async close(options) {
    if (!this.enabled) return noopResult("swarms.close");
    try {
      return await this.service.close(options);
    } finally {
      this.open();
    }
  }
  subscribe(listener) { return this.enabled ? this.service.subscribe(listener) : () => {}; }
}

module.exports = { SwarmAdapter, MUTATING_CONTROL_OPERATIONS };
