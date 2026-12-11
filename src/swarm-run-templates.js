"use strict";

/**
 * The run shapes `/swarm` creates.
 *
 * The default editing run plans, implements and verifies in one run: a
 * read-only lead registers a bounded roadmapPlan, a coder implements it in an
 * isolated workspace, and a patch reviewer builds and checks the one integrated
 * candidate against the same plan. The read-only run is the analysis variant: a
 * lead plans and a worker turns the plan into checked change steps.
 *
 * The extension command and the end-to-end tests create runs from these
 * templates, so a test drives exactly the run an operator starts.
 */

function editingRunInput(task) {
  return {
    task,
    title: task.slice(0, 120),
    mutation: "isolated",
    planApproved: true,
    bindRoadmap: true,
    // The lead's registered plan is the coder's and the verifier's task input;
    // a failed verdict returns the verifier's findings to the coder.
    members: [
      { handle: "lead", roleId: "researcher", brief: "Plan the change: inspect the repository and submit a bounded roadmapPlan whose milestones the coder implements and the verifier checks; answer the coder's questions." },
      { handle: "coder", roleId: "coder", brief: "Implement every milestone of the lead's plan inside the leased isolated Git workspace, changing whichever repository files it needs; never touch the run worktree." },
      { handle: "verifier", roleId: "patch-reviewer", brief: "Independently build, test and inspect the one integrated candidate against the lead's plan and its exact digest; a failed verdict names what the coder must fix." },
    ],
    tasks: [
      { taskId: "task_plan", ownerHandle: "lead", scope: `Inspect the repository and submit a bounded execution plan as roadmapPlan, with milestones of concrete, checkable goals and supporting evidence, for: ${task}`, acceptanceCriteria: ["A bounded roadmapPlan is registered in the role submission", "Plan goals cite repository evidence"], expectedArtifacts: ["evidence_packet"] },
      { taskId: "task_code", ownerHandle: "coder", dependencies: ["task_plan"], scope: `Implement every milestone of the plan delivered from task_plan and run the repository's checks: ${task}`, acceptanceCriteria: ["Every plan milestone is implemented, or reported as not done with the reason", "An immutable proposed patch is captured", "Checks actually run are reported"], expectedArtifacts: ["proposed_patch"] },
      { taskId: "task_verify", ownerHandle: "verifier", dependencies: ["task_plan", "task_code"], scope: `Independently verify the integrated candidate against the plan delivered from task_plan: build it, run the repository's checks in the isolated workspace and confirm each milestone is implemented, for: ${task}`, acceptanceCriteria: ["The exact candidate digest is inspected", "Repository checks are run and reported", "Each plan milestone is checked against the candidate", "A passed or failed verdict with checks is reported, and a failed verdict names what the coder must fix"], expectedArtifacts: ["verification_receipt"] },
    ],
  };
}

function readOnlyRunInput(task) {
  return {
    task,
    title: task.slice(0, 120),
    // Members of a read-only run cannot change files, so the worker checks and
    // details the lead's plan rather than claiming to execute it. The runtime
    // hands the lead's registered plan to the worker as input.
    members: [
      { handle: "lead", roleId: "researcher", brief: "Analyze the run scope and submit a bounded execution plan as roadmapPlan with supporting evidence; the runtime hands it to @worker." },
      { handle: "worker", roleId: "worker", brief: "Check the lead's plan, delivered as your task input, against the repository and register concrete, evidence-backed change steps." },
    ],
    tasks: [
      { taskId: "task_plan", ownerHandle: "lead", scope: `Analyze this scope and submit a bounded execution plan as roadmapPlan with supporting evidence: ${task}`, acceptanceCriteria: ["A bounded roadmapPlan is registered in the role submission", "Plan steps cite repository evidence"], expectedArtifacts: ["evidence_packet"] },
      { taskId: "task_refine", ownerHandle: "worker", dependencies: ["task_plan"], scope: `Check the plan delivered from task_plan against the repository and turn each milestone into concrete, file-level change steps (read-only: no files change in this run): ${task}`, acceptanceCriteria: ["Each plan milestone is checked against cited repository evidence", "Concrete change steps are registered in the role submission"], expectedArtifacts: ["evidence_packet"] },
    ],
  };
}

module.exports = { editingRunInput, readOnlyRunInput };
