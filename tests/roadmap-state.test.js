"use strict";
const { assertPrivateMode } = require("./helpers/capabilities");

const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const {
  addItem,
  addItems,
  addSubtaskRoadmap,
  countPlanPrompt,
  createPlanRoadmap,
  createRoadmap,
  findItem,
  formatRoadmapText,
  formatWidgetLines,
  getActivePath,
  getProgress,
  importFromReasoning,
  isRoadmapComplete,
  isRoadmapSettled,
  linkItem,
  loadRoadmap,
  parkNote,
  parseStartArgs,
  promoteItems,
  roadmapFocus,
  roadmapInputDisposition,
  roadmapMutationEnvelope,
  setStatusMany,
  revalidateEvidenceBindings,
  roadmapMutationMetadata,
  roadmapSnapshot,
  ROADMAP_ERROR_CODES,
  saveRoadmap,
  setActive,
  setStatus,
  setRoadmapLifecycle,
  finalReportSummary,
  startRoadmap,
  shouldClearCompletedRoadmapOnInput,
  stateFile,
} = require("../.pi/extensions/roadmap/roadmap-state.js");
const { tmpFixture } = require("./helpers/tmp-fixture");

const tmp = tmpFixture("pi-roadmap-state-");
const validateEvidenceId = () => ({ ok: true });

let roadmap = createRoadmap("Hybrid roadmap", ["Inspect state", "Implement widget", "Verify tests"]);
assert.equal(roadmap.title, "Hybrid roadmap");
assert.equal(roadmap.items.length, 3);
assert.equal(roadmap.items[0].status, "active", "first item should become active");
assert.equal(getProgress(roadmap).complete, 0);

roadmap = setStatus(roadmap, "1", "done", { evidenceId: "proof_1", validateEvidenceId });
assert.equal(roadmap.items[0].status, "done");
assert.deepEqual(roadmap.items[0].evidenceIds, ["proof_1"]);
assert.equal(roadmap.items[1].status, "active", "done should advance to next pending item");
assert.equal(getProgress(roadmap).complete, 1);

roadmap = setActive(roadmap, "3");
assert.equal(roadmap.items[2].status, "active");
assert.equal(roadmap.items[1].status, "pending");

roadmap = addItem(roadmap, "Document commands", { artifactId: "plan_abc", evidenceId: "proof_2", validateEvidenceId });
assert.equal(roadmap.items[3].id, "item-4");
assert.equal(roadmap.items[3].sourceArtifactId, "plan_abc");
assert.deepEqual(roadmap.items[3].artifactIds, ["plan_abc"]);
assert.deepEqual(roadmap.items[3].evidenceIds, ["proof_2"]);

roadmap = linkItem(roadmap, "4", { artifactId: "decision_1", evidenceId: "proof_3", validateEvidenceId, note: "linked manually" });
assert.ok(roadmap.items[3].artifactIds.includes("decision_1"));
assert.ok(roadmap.items[3].evidenceIds.includes("proof_3"));
assert.ok(roadmap.items[3].notes.includes("linked manually"));

const saved = saveRoadmap(tmp, roadmap);
assert.equal(fs.existsSync(stateFile(tmp)), true, "state should be durable JSON");
assert.equal(loadRoadmap(tmp).id, saved.id);
assertPrivateMode(path.dirname(stateFile(tmp)), 0o700);
assertPrivateMode(stateFile(tmp), 0o600);
assert.match(formatRoadmapText(saved), /Hybrid roadmap/);
assert.ok(formatWidgetLines(saved).some((line) => line.includes("Document commands")));

const parsed = parseStartArgs("New roadmap :: a | b | c");
assert.equal(parsed.title, "New roadmap");
assert.deepEqual(parsed.items, ["a", "b", "c"]);
const compactParsed = parseStartArgs("Compact roadmap::one | two");
assert.equal(compactParsed.title, "Compact roadmap");
assert.deepEqual(compactParsed.items, ["one", "two"]);
assert.equal(parseStartArgs("").title, "Roadmap", "empty start should fall back to a usable title");

const executablePlan = createPlanRoadmap("Roadmap remediation", [
  { title: "Phase 0 — Baseline", goals: ["Freeze evidence", "Set bars"] },
  { title: "Phase 1 — Implement", goals: ["Build hierarchy", "Verify behavior"] },
], { source: "planner-plan" });
assert.equal(executablePlan.items.length, 2, "each milestone becomes one root task");
assert.equal(executablePlan.items[0].subtasks.length, 1, "each milestone owns one goals roadmap");
assert.equal(executablePlan.items[0].subtasks[0].title, "Phase 0 — Baseline goals");
assert.equal(findItem(executablePlan, "1.1.1").title, "Freeze evidence", "milestone goals become nested roadmap items");
assert.deepEqual(getActivePath(executablePlan).map(({ item }) => item.title), ["Phase 0 — Baseline", "Freeze evidence"]);
const displayPlan = setStatus(executablePlan, "1.1.1", "done");
const { viewer, focus: displayFocus, ...displaySummary } = roadmapSnapshot(displayPlan);
assert.deepEqual(displayFocus, {
  title: "Roadmap remediation",
  lifecycle: "active",
  outcomes: { complete: 0, total: 2, blocked: 0 },
  open: [{ path: "1", title: "Phase 0 — Baseline", status: "active" }, { path: "2", title: "Phase 1 — Implement", status: "pending" }],
  openTotal: 2,
  next: { path: "1", title: "Phase 0 — Baseline" },
  active: ["Phase 0 — Baseline", "Set bars"],
  parked: 0,
  promptsSincePlannedMove: 0,
  paperworkRun: 0,
  drift: null,
}, "snapshot publishes the open outcomes and drift state for the agent, the suggestion model and status consumers");
assert.deepEqual(displaySummary, {
  title: "Roadmap remediation",
  lifecycle: "active",
  complete: 1,
  total: 6,
  blocked: 0,
  milestones: [{ title: "Phase 0 — Baseline", status: "active" }, { title: "Phase 1 — Implement", status: "pending" }],
  activePath: [{ title: "Phase 0 — Baseline", status: "active", path: "1" }, { title: "Set bars", status: "active", path: "1.1.2" }],
}, "snapshot publishes progress, milestones, and the active path for status consumers");
assert.equal(viewer.id, displayPlan.id);
assert.deepEqual(viewer.outcomes, { complete: 0, total: 2, blocked: 0 });
assert.equal(viewer.totalEntries, 8, "viewer includes subroadmap headings and every nested goal");
assert.deepEqual(viewer.entries.map(({ kind, path, title, status, notes }) => [kind, path, title, status, notes]), [
  ["item", "1", "Phase 0 — Baseline", "active", []],
  ["roadmap", "1.1", "Phase 0 — Baseline goals", "active", []],
  ["item", "1.1.1", "Freeze evidence", "done", []],
  ["item", "1.1.2", "Set bars", "active", []],
  ["item", "2", "Phase 1 — Implement", "pending", []],
  ["roadmap", "2.1", "Phase 1 — Implement goals", "active", []],
  ["item", "2.1.1", "Build hierarchy", "active", []], // Each subroadmap owns its local active pointer.
  ["item", "2.1.2", "Verify behavior", "pending", []],
]);
const notedPlan = linkItem(displayPlan, "1.1.2", { note: "Inspect the gate" });
assert.deepEqual(roadmapSnapshot(notedPlan).viewer.entries[3].notes, ["Inspect the gate"]);
assert.deepEqual(roadmapSnapshot(createRoadmap("Empty", [])).viewer.entries, []);
const largeDisplayPlan = createRoadmap("Large viewer", Array.from({ length: 600 }, (_, i) => ({ title: `${i} ${"界".repeat(500)}`, notes: ["x".repeat(1000)] })));
const largeViewer = roadmapSnapshot(largeDisplayPlan).viewer;
assert.equal(largeViewer.totalEntries, 600);
assert(largeViewer.entries.length > 0 && largeViewer.entries.length < 500);
assert(Buffer.byteLength(JSON.stringify(largeViewer.entries), "utf8") <= 64 * 1024);
assert.equal(largeViewer.entries[0].notes[0].length, 200);
assert.equal(roadmapSnapshot(null), null, "no roadmap publishes null");
assert.throws(() => createPlanRoadmap("Invalid plan", [{ title: "No goals", goals: [] }]), (error) => error.code === ROADMAP_ERROR_CODES.INVALID_OPERATION);
assert.throws(() => createPlanRoadmap("Blank milestone", [{ title: "   ", goals: ["Goal"] }]), (error) => error.code === ROADMAP_ERROR_CODES.INVALID_OPERATION);
assert.throws(() => createPlanRoadmap("Blank goal", [{ title: "Milestone", goals: ["   "] }]), (error) => error.code === ROADMAP_ERROR_CODES.INVALID_OPERATION);
let planParent = createRoadmap("Existing roadmap", ["Current objective"]);
const planParentId = planParent.id;
planParent = startRoadmap(planParent, "Nested executable plan", [], { milestones: [{ title: "Milestone", goals: ["Goal"] }], source: "planner-plan" });
assert.equal(planParent.id, planParentId, "an executable plan preserves an unfinished parent unless replacement is explicit");
assert.equal(findItem(planParent, "1.1.1.1.1").title, "Goal", "nested executable plans preserve the milestone/goal hierarchy");

const legacy = require("../.pi/extensions/roadmap/roadmap-state.js").normalizeRoadmap({
  version: 1,
  id: "legacy-roadmap",
  title: "Legacy flat roadmap",
  items: [{ id: "item-1", title: "Keep working", status: "active" }],
});
assert.equal(legacy.version, 3, "flat v1 state should normalize into the recursive schema");
assert.deepEqual(legacy.items[0].subtasks, [], "flat items migrate without inventing nested work");

let recursive = createRoadmap("Product roadmap", ["Implement feature", "Ship release"]);
const rootRoadmapId = recursive.id;
const beforeNested = recursive;
recursive = startRoadmap(recursive, "Commit current changes", ["Inspect diff", "Run checks", "Create commit"]);
const nestedMetadata = roadmapMutationMetadata(beforeNested, recursive);
assert.equal(nestedMetadata.nested, true);
assert.equal(nestedMetadata.parentRoadmapId, rootRoadmapId);
assert.equal(nestedMetadata.parentRoadmapTitle, "Product roadmap");
assert.equal(nestedMetadata.parentItemTitle, "Implement feature");
assert.equal(recursive.id, rootRoadmapId, "starting work during an active roadmap must preserve the root");
assert.equal(recursive.items[0].subtasks.length, 1, "new work should become a subtask roadmap on the active leaf");
assert.equal(recursive.items[0].subtasks[0].title, "Commit current changes");
assert.equal(findItem(recursive, "1.1.1").id, "item-1-1-1", "numeric paths should resolve nested items");
assert.equal(findItem(recursive, "item-1-1-2").title, "Run checks", "globally generated ids should resolve nested items");
assert.deepEqual(getActivePath(recursive).map(({ item }) => item.title), ["Implement feature", "Inspect diff"]);
assert.equal(getProgress(recursive).total, 5, "progress should include root and nested roadmap items");
assert.match(formatRoadmapText(recursive), /@1\.1 Commit current changes/);
assert.match(formatRoadmapText(recursive), /#1\.1\.1 Inspect diff/);
assert.ok(formatWidgetLines(recursive, { maxItems: 20 }).some((line) => line.includes("Run checks")));
assert.throws(() => setStatus(recursive, "1", "done"), /nested subtask roadmaps remain incomplete/, "parents cannot hide unfinished nested work");
assert.throws(() => addSubtaskRoadmap(recursive, "Misplaced work", ["No-op"], { parentId: "missing" }), (error) => error.code === ROADMAP_ERROR_CODES.MISSING_PARENT, "explicit invalid parents return a typed missing-parent error");

recursive = setStatus(recursive, "1.1.1", "done");
assert.equal(getProgress(recursive).active.title, "Run checks");
recursive = startRoadmap(recursive, "Fix verifier failure", ["Diagnose failure", "Repair failure"]);
assert.equal(recursive.items[0].subtasks[0].items[1].subtasks.length, 1, "subtask roadmaps should nest recursively under the active leaf");
assert.equal(findItem(recursive, "1.1.2.1.1").title, "Diagnose failure");
recursive = addItem(recursive, "Re-run verifier", { activeRoadmap: true });
assert.equal(findItem(recursive, "1.1.2.1.3").title, "Re-run verifier", "add can target the deepest active roadmap");
for (const ref of ["1.1.2.1.1", "1.1.2.1.2", "1.1.2.1.3"]) recursive = setStatus(recursive, ref, "done");
assert.equal(getProgress(recursive).active.title, "Run checks", "finishing an interruption should resume its parent item");
recursive = setStatus(recursive, "1.1.2", "done");
recursive = setStatus(recursive, "1.1.3", "done");
assert.equal(getProgress(recursive).active.title, "Implement feature", "finishing a subtask roadmap should resume the original root item");
recursive = addSubtaskRoadmap(recursive, "Post-commit handoff", ["Record commit"]);
assert.equal(recursive.items[0].subtasks.length, 2, "completed subtask roadmaps should remain as history when another is added");
assert.equal(findItem(recursive, "1.2.1").title, "Record commit");
recursive = setStatus(recursive, "1.2.1", "done");
recursive = setStatus(recursive, "1", "done");
recursive = setStatus(recursive, "2", "verified", { evidenceId: "proof_ship_release", validateEvidenceId });
assert.equal(isRoadmapSettled(recursive), true);
assert.equal(isRoadmapComplete(recursive), true);
const replacement = startRoadmap(recursive, "Next product roadmap", ["Plan next release"]);
assert.notEqual(replacement.id, rootRoadmapId, "starting after the recursive roadmap settles should create a new root");
assert.equal(replacement.title, "Next product roadmap");

const nestedSaved = saveRoadmap(tmp, recursive);
const nestedLoaded = loadRoadmap(tmp);
assert.deepEqual(nestedLoaded.items[0].subtasks, nestedSaved.items[0].subtasks, "recursive state should survive durable save/load");

let complete = createRoadmap("Finished roadmap", ["Ship", "Verify"]);
complete = setStatus(complete, "1", "done", { autoAdvance: true });
complete = setStatus(complete, "2", "verified", { evidenceId: "proof_verify", validateEvidenceId, autoAdvance: true });
assert.equal(isRoadmapComplete(complete), true, "all done/verified items should be complete");
assert.equal(shouldClearCompletedRoadmapOnInput(complete, { text: "next task", source: "interactive" }), true, "completed roadmaps clear on the next interactive user message");
assert.equal(shouldClearCompletedRoadmapOnInput(complete, { text: "next task", source: "rpc" }), true, "completed roadmaps clear on the next API user message");
assert.equal(shouldClearCompletedRoadmapOnInput(complete, { text: "/roadmap", source: "interactive" }), false, "commands should not auto-clear completed roadmaps");
assert.equal(shouldClearCompletedRoadmapOnInput(complete, { text: "follow-up", source: "extension" }), false, "extension-injected prompts should not auto-clear completed roadmaps");
assert.equal(shouldClearCompletedRoadmapOnInput(complete, { text: "ambiguous" }), false, "non-user/ambiguous input sources should not auto-clear completed roadmaps");
assert.equal(shouldClearCompletedRoadmapOnInput(roadmap, { text: "next task", source: "interactive" }), false, "incomplete roadmaps should stay visible");

fs.mkdirSync(path.join(tmp, ".pi", "cognitive-automation"), { recursive: true });
fs.writeFileSync(path.join(tmp, ".pi", "cognitive-automation", "reasoning-runtime.json"), JSON.stringify({
  version: 1,
  artifacts: [
    {
      id: "plan_scaffold",
      type: "plan",
      createdAt: "2026-01-01T00:00:00.000Z",
      source: "model-scaffold",
      objective: "Generic scaffold",
      steps: [{ id: "understand", description: "Understand", status: "pending" }],
    },
    {
      id: "plan_real",
      type: "plan",
      createdAt: "2026-01-02T00:00:00.000Z",
      source: "command",
      objective: "Real plan",
      steps: [
        { id: "inspect", description: "Inspect code", status: "done" },
        { id: "build", description: "Build roadmap", status: "pending" },
      ],
    },
  ],
}, null, 2));

const imported = importFromReasoning(tmp);
assert.equal(imported.imported, true);
assert.equal(imported.artifactId, "plan_real", "should prefer non-scaffold reasoning artifacts");
assert.equal(imported.roadmap.title, "Real plan");
assert.equal(imported.roadmap.sourceArtifactId, "plan_real");
assert.equal(imported.roadmap.items[0].sourceArtifactId, "plan_real");
assert.equal(imported.roadmap.items[0].sourceStepId, "inspect");
assert.equal(imported.roadmap.items[0].status, "done");
assert.equal(imported.roadmap.items[1].status, "active", "import should ensure an active pending item");

fs.writeFileSync(path.join(tmp, ".pi", "cognitive-automation", "reasoning-runtime.json"), JSON.stringify({ artifacts: [], padding: "x".repeat(4096) }));
const oversizedImport = importFromReasoning(tmp, { maxBytes: 1024 });
assert.equal(oversizedImport.imported, false);
assert.equal(oversizedImport.oversized, true, "roadmap import refuses to parse oversized reasoning state");
assert.match(oversizedImport.reason, /oversized/);

assert.throws(() => setStatus(imported.roadmap, "missing", "done"), (error) => error.code === ROADMAP_ERROR_CODES.STALE_ITEM);
assert.throws(() => setStatus(imported.roadmap, "1", "nonsense"), (error) => error.code === ROADMAP_ERROR_CODES.INVALID_OPERATION);
const malformedRoot = tmpFixture("pi-roadmap-malformed-");
fs.mkdirSync(path.dirname(stateFile(malformedRoot)), { recursive: true });
fs.writeFileSync(stateFile(malformedRoot), "{not-json");
assert.throws(() => loadRoadmap(malformedRoot), (error) => error.code === ROADMAP_ERROR_CODES.PERSISTENCE_FAILED);

let outcomes = createPlanRoadmap("Canonical implementation", [{ title: "Feature A", goals: ["Deliver A"] }, { title: "Feature B", goals: ["Deliver B"] }]);
const rootId = outcomes.id;
assert.equal(startRoadmap(outcomes, outcomes.title).id, rootId);
assert.equal(getProgress(startRoadmap(outcomes, outcomes.title)).total, 4, "continuation does not nest a duplicate root");
assert.throws(() => startRoadmap(outcomes, outcomes.title, ["Smaller scope"]), /cannot redefine existing scope/);
assert.deepEqual(getProgress(outcomes).outcomes, { total: 2, complete: 0, verified: 0, substantiated: 0, blocked: 0 });
outcomes = addSubtaskRoadmap(outcomes, "Bounded verification", ["Run affected checks"], { parentId: "1.1.1" });
assert.equal(getProgress(outcomes).total, 5);
assert.equal(getProgress(outcomes).outcomes.total, 2, "helpers never inflate the required-outcome denominator");
outcomes = setStatus(outcomes, "1.1.1.1.1", "blocked", { note: "Missing observation for A" });
assert.equal(getProgress(outcomes).outcomes.blocked, 1, "blockers map to one root outcome, not their nesting count");
outcomes = setStatus(outcomes, "1.1.1.1.1", "done");
outcomes = setRoadmapLifecycle(outcomes, "closed", { roadmapId: "1.1.1.1" });
assert.equal(getActivePath(outcomes).at(-1).item.id, "item-1-1-1", "helper closure returns to the same unfinished delivery goal");
assert.equal(finalReportSummary(outcomes).completionClaimAllowed, false);
outcomes = setStatus(outcomes, "1.1.1", "done");
outcomes = setStatus(outcomes, "1", "done");
assert.deepEqual(getProgress(outcomes).outcomes, { total: 2, complete: 1, verified: 0, substantiated: 0, blocked: 0 });
assert.match(formatRoadmapText(outcomes), /outcomes 1\/2.*workflow/);
outcomes = setStatus(outcomes, "2.1.1", "skipped");
outcomes = setStatus(outcomes, "2", "skipped");
assert.equal(finalReportSummary(outcomes).completionClaimAllowed, false, "skipping required outcomes is not full-plan completion");
assert.equal(finalReportSummary(outcomes).verificationClaimAllowed, false, "done is implementation progress, not verifier evidence");
// Verification gate regression: a done root outcome backed by current evidence
// substantiates its outcome without a redundant verified label, while a done
// outcome without evidence or with revoked evidence still blocks the claim.
const mixedValidator = (id) => ({ ok: true, evidence: { fingerprint: `fp_${id}` } });
let mixed = createRoadmap("Mixed substantiation", ["Reproduce failure", "Fix root cause", "Verify fix"]);
mixed = setStatus(mixed, "1", "done", { evidenceId: "proof_repro", validateEvidenceId: mixedValidator });
mixed = setStatus(mixed, "3", "verified", { evidenceId: "proof_verify", validateEvidenceId: mixedValidator });
mixed = setStatus(mixed, "2", "done");
const partial = finalReportSummary(mixed);
assert.equal(partial.outcomes.complete, 3, "mixed done/verified case is complete");
assert.equal(partial.outcomes.substantiated, 2, "only evidence-backed root outcomes substantiate");
assert.equal(partial.verificationClaimAllowed, false, "a done outcome without evidence still blocks the verification claim");
mixed = setStatus(mixed, "2", "done", { evidenceId: "proof_fix", validateEvidenceId: mixedValidator });
const mixedReport = finalReportSummary(mixed);
assert.equal(mixedReport.outcomes.substantiated, 3);
assert.equal(mixedReport.counts.substantiatedOutcomes, 3);
assert.equal(mixedReport.completionClaimAllowed, true);
assert.equal(mixedReport.verificationClaimAllowed, true, "done-with-evidence plus verified-with-evidence substantiates every root outcome");
const revoked = finalReportSummary(revalidateEvidenceBindings(mixed, () => ({ ok: false, reason: "evidence-revoked" })));
assert.equal(revoked.outcomes.substantiated, 0, "revoked evidence stops substantiating outcomes");
assert.equal(revoked.verificationClaimAllowed, false, "revoked evidence cannot support a verification claim");

// --- Plan anchor: the root is bound to its plan, and only the plan's own items are outcomes and progress.
const { DRIFT_PROMPT_THRESHOLD, PAPERWORK_RUN_THRESHOLD, focusBlock } = require("../src/plan-focus.js");
const planMilestones = [{ title: "M1 Transport", goals: ["Relay", "Receiver"] }, { title: "M2 Acceptance", goals: ["Simulated hosts", "Pilot"] }];
let anchored = startRoadmap(null, "Implement PLAN-10", [], { milestones: planMilestones, planPath: "PLAN-10-cross-project-workspaces.md" });
assert.equal(anchored.planPath, "PLAN-10-cross-project-workspaces.md", "start binds the root to its plan file");
assert.equal(loadRoadmap(tmp, { sessionId: "anchor" }), null);
assert.equal(saveRoadmap(tmp, anchored, { sessionId: "anchor" }).planPath, "PLAN-10-cross-project-workspaces.md");
assert.equal(loadRoadmap(tmp, { sessionId: "anchor" }).planPath, "PLAN-10-cross-project-workspaces.md", "the plan path survives persistence");
const legacyRoot = createPlanRoadmap("Legacy root", planMilestones);
assert.equal(startRoadmap(legacyRoot, "Legacy root", [], { planPath: "PLAN-09.md" }).planPath, "PLAN-09.md", "continuing a root can name its plan file once");
assert.equal(startRoadmap(anchored, "Implement PLAN-10", [], { planPath: "OTHER.md" }).planPath, "PLAN-10-cross-project-workspaces.md", "a continuation does not rebind the plan");
assert.equal(roadmapInputDisposition(anchored, { source: "interactive", text: "a new prompt" }), "retain-actionable", "a root with open outcomes is never cleared by a prompt");
assert.equal(roadmapInputDisposition(setStatusMany(anchored, ["1", "2"], "done", { cascade: true }), { source: "extension", operator: true, text: "next" }), "clear-complete", "an operator prompt sent from pi-dash is user input");
assert.equal(roadmapInputDisposition(setStatusMany(anchored, ["1", "2"], "done", { cascade: true }), { source: "extension", text: "harness continuation" }), "ignore");

// A later start nests under the open plan as added work instead of replacing it.
const nestedStart = startRoadmap(anchored, "Phase prompt", ["Investigate"], {});
assert.equal(nestedStart.id, anchored.id, "a later start does not replace a root with open outcomes");
assert.equal(findItem(nestedStart, "1.1.1.1.1").origin, "added", "work a later start brings is added, not planned");
assert.equal(getProgress(nestedStart).outcomes.total, 2);

// Planned and added.
anchored = addItems(anchored, ["Seventh root item"], { roadmapId: anchored.id });
anchored = addItems(anchored, ["Extra goal A", "Extra goal B"], { roadmapId: "2.1" });
assert.equal(findItem(anchored, "3").origin, "added");
assert.equal(findItem(anchored, "2.1.3").origin, "added");
assert.equal(findItem(anchored, "2.1.1").origin, "planned");
let anchoredProgress = getProgress(anchored);
assert.deepEqual(anchoredProgress.outcomes, { total: 2, complete: 0, verified: 0, substantiated: 0, blocked: 0 }, "added root items are not outcomes");
assert.deepEqual(anchoredProgress.planned, { total: 6, complete: 0 });
assert.equal(anchoredProgress.added, 3);
assert.equal(anchoredProgress.total, 9, "workflow counts still include added work");
assert.match(formatRoadmapText(anchored), /outcomes 0\/2 · workflow 0\/9 done · 3 added/);
assert.match(formatRoadmapText(anchored), /#3 Seventh root item \(added\)/, "added work is marked where it is shown");
assert.match(roadmapMutationEnvelope(createPlanRoadmap("Implement PLAN-10", planMilestones), anchored, "add").text, /\[added\].*\n(?:.*\n)*progress: .*added 3 \(outside outcomes\)/, "the agent is told its additions are outside the outcomes");
assert.throws(() => addItems(anchored, ["Scope without a quote"], { roadmapId: anchored.id, scopeChange: true }), (error) => error.code === ROADMAP_ERROR_CODES.INVALID_OPERATION && /quotes the user's instruction/.test(error.message));
const scoped = addItems(anchored, ["M3 Operations guide"], { roadmapId: anchored.id, scopeChange: true, note: "also write the operations guide" });
assert.equal(findItem(scoped, "4").origin, "planned");
assert.deepEqual(findItem(scoped, "4").notes, ["Scope change: also write the operations guide"]);
assert.equal(getProgress(scoped).outcomes.total, 3, "an explicit scope change adds an outcome");
assert.throws(() => promoteItems(anchored, ["3"], { note: "no flag" }), /scopeChange=true/);
const promoted = promoteItems(anchored, ["3"], { scopeChange: true, note: "make the seventh item part of the plan" });
assert.equal(findItem(promoted, "3").origin, "planned");
assert.equal(getProgress(promoted).outcomes.total, 3, "promotion is an explicit scope change");
assert.equal(findItem(anchored, "3").origin, "added", "promotion does not mutate the caller's state");
assert.deepEqual(addItems(createRoadmap("Plan written in two calls"), ["A", "B"]).items.map((item) => item.origin), ["planned", "planned"], "the first items of an empty root are its plan");
assert.equal(createPlanRoadmap("Stored before origins existed", planMilestones).items[0].origin, "planned", "existing roadmaps keep every item as planned");

// The prompt clock runs only while an outcome is open and stops at a planned completion.
let clocked = anchored;
for (let prompt = 0; prompt < DRIFT_PROMPT_THRESHOLD - 1; prompt++) clocked = countPlanPrompt(clocked);
assert.equal(roadmapFocus(clocked).drift, null, "below the threshold nothing is flagged");
clocked = setStatus(clocked, "2.1.3", "done");
assert.equal(clocked.promptsSincePlannedMove, DRIFT_PROMPT_THRESHOLD - 1, "completing added work is not plan progress");
clocked = setStatus(clocked, "2", "blocked", { note: "second machine" });
assert.equal(clocked.promptsSincePlannedMove, DRIFT_PROMPT_THRESHOLD - 1, "blocking an outcome is not plan progress");
clocked = countPlanPrompt(clocked);
let clockedFocus = roadmapFocus(clocked);
assert.equal(clockedFocus.drift, `${DRIFT_PROMPT_THRESHOLD} prompts since a planned item was completed · open: M1 Transport +1`);
assert.deepEqual(clockedFocus.open[1], { path: "2", title: "M2 Acceptance", status: "blocked", blocker: "second machine" });
assert.deepEqual(clockedFocus.next, { path: "1", title: "M1 Transport" }, "the way back skips the blocked outcome");
assert.equal(formatWidgetLines(clocked)[1], `⚠ ${clockedFocus.drift}`, "the widget shows the drift line under the summary");
assert.equal(saveRoadmap(tmp, clocked, { sessionId: "clock" }).promptsSincePlannedMove, DRIFT_PROMPT_THRESHOLD, "the clock survives a restart");
clocked = setStatus(clocked, "1.1.1", "done");
assert.equal(clocked.promptsSincePlannedMove, 0, "a planned goal reaching a final status resets the clock");
assert.equal(roadmapFocus(clocked).drift, null);
assert.equal(roadmapFocus(clocked, { paperworkRun: PAPERWORK_RUN_THRESHOLD }).drift, `${PAPERWORK_RUN_THRESHOLD} document prompts in a row answered without a tool call · open: M1 Transport +1`, "the paperwork run is the second signal");
const settledPlan = setStatusMany(createPlanRoadmap("Done plan", planMilestones), ["1", "2"], "done", { cascade: true });
assert.equal(countPlanPrompt(settledPlan), settledPlan, "the clock does not run once every outcome is settled");
const shelvedPlan = setRoadmapLifecycle(anchored, "shelved");
assert.equal(countPlanPrompt(shelvedPlan), shelvedPlan, "the clock does not run on a shelved plan");

// Depth: added work is flattened into the deepest roadmap that keeps every item at level 3 or below.
let nestedPlan = createPlanRoadmap("Nested plan", planMilestones);
nestedPlan = addSubtaskRoadmap(nestedPlan, "Nested phase", [], { parentId: "1.1.1", milestones: [{ title: "Phase two", goals: ["Goal two"] }] });
assert.equal(findItem(nestedPlan, "1.1.3").title, "Phase two");
assert.equal(findItem(nestedPlan, "1.1.3").origin, "added");
assert.equal(findItem(nestedPlan, "1.1.3.1.1").origin, "added");
assert.equal(getProgress(nestedPlan).maxDepth, 3, "nested milestones under a planned goal flatten into the goal roadmap");
let deep = createPlanRoadmap("Depth plan", planMilestones);
deep = addSubtaskRoadmap(deep, "Supporting", ["Support step"], { parentId: "1.1.1" });
deep = addSubtaskRoadmap(deep, "Helper", ["Helper step"], { parentId: "1.1.1.1.1" });
assert.equal(findItem(deep, "1.1.1.1.2").title, "Helper step", "helper work flattens into the supporting roadmap");
assert.equal(findItem(deep, "1.1.1.1.2").origin, "added");
assert.equal(getProgress(deep).maxDepth, 3);
deep = addSubtaskRoadmap(deep, "Two levels at once", [], { parentId: "1.1.1.1.1", milestones: [{ title: "Phase", goals: ["Goal"] }] });
assert.equal(findItem(deep, "1.1.3.1.1").title, "Goal");
assert.equal(findItem(deep, "1.1.3.1.1").origin, "added");
assert.equal(getProgress(deep).maxDepth, 3, "a nested milestone plan flattens into the nearest permitted roadmap");
const forced = addSubtaskRoadmap(deep, "User override", ["Third level"], { parentId: "1.1.1.1.2", force: true });
assert.equal(findItem(forced, "1.1.1.1.3").title, "Third level", "force does not bypass the three-level tree");
assert.equal(getProgress(forced).maxDepth, 3);
const replanned = addSubtaskRoadmap(forced, "User-directed phase", ["New planned step"], { parentId: "1.1.1.1.2", scopeChange: true, note: "do the extra phase under the helper" });
assert.equal(findItem(replanned, "1.1.1.1.4").origin, "planned", "a quoted scope change stays planned while flattening");
assert.equal(getProgress(replanned).maxDepth, 3);
const started = startRoadmap(setActive(replanned, "1.1.1.1.2"), "Phase prompt", ["Investigate"], {});
assert.equal(findItem(started, "1.1.1.1.5").title, "Investigate", "a later start flattens beside the deepest parent");
assert.equal(getProgress(started).maxDepth, 3);
const startedPlan = startRoadmap(setActive(started, "1.1.1.1.2"), "Nested start", [], { milestones: [{ title: "Started phase", goals: ["Started goal"] }] });
assert.equal(findItem(startedPlan, "1.1.4").title, "Started phase", "a start with milestones flattens into the nearest permitted roadmap");
assert.equal(findItem(startedPlan, "1.1.4.1.1").origin, "added");
assert.equal(getProgress(startedPlan).maxDepth, 3);

// Park: one line beside the plan, outside its items and totals.
let parked = parkNote(anchored, "  Bridge logs truncate long tool names;\n  src/bridge, may hide failures  ", { itemId: "2.1.1" });
parked = parkNote(parked, "Relay retries are unbounded");
assert.deepEqual(parked.parked.map(({ text, outcome }) => [text, outcome]), [["Bridge logs truncate long tool names; src/bridge, may hide failures", "2"], ["Relay retries are unbounded", "1"]]);
assert.equal(getProgress(parked).total, getProgress(anchored).total, "parked notes are not roadmap items");
assert.equal(roadmapFocus(parked).parked, 2);
assert.match(formatRoadmapText(parked), /Parked \(2, outside the plan's totals\):\n- \[2\] Bridge logs truncate long tool names; src\/bridge, may hide failures\n- \[1\] Relay retries are unbounded/);
assert.deepEqual(finalReportSummary(parked).parked, [{ text: "Bridge logs truncate long tool names; src/bridge, may hide failures", outcome: "2" }, { text: "Relay retries are unbounded", outcome: "1" }], "the closeout report lists parked notes");
assert.match(roadmapMutationEnvelope(parked, setRoadmapLifecycle(parked, "shelved"), "shelve").text, /parked: 2\n- \[2\] Bridge logs/, "putting the plan away reports what was parked");
assert.equal(loadRoadmap(tmp, { sessionId: "parked" }), null);
assert.equal(saveRoadmap(tmp, parked, { sessionId: "parked" }).parked.length, 2, "parked notes survive persistence");
assert.throws(() => parkNote(anchored, "   "), /one-line note/);
assert.throws(() => parkNote(anchored, "x".repeat(301)), /at most 300 characters/);
assert.throws(() => parkNote(null, "note"), (error) => error.code === ROADMAP_ERROR_CODES.MISSING_PARENT);

// The focus block: what the agent and the suggestion model are shown.
let focused = setStatusMany(anchored, ["1"], "done", { cascade: true });
focused = setStatus(focused, "2.1.2", "blocked", { note: "second machine" });
focused = parkNote(focused, "Relay retries are unbounded");
for (let prompt = 0; prompt < 14; prompt++) focused = countPlanPrompt(focused);
assert.equal(focusBlock(roadmapFocus(focused)), [
  "Plan: Implement PLAN-10 (PLAN-10-cross-project-workspaces.md) · outcomes 1/2",
  "Open: M2 Acceptance (blocked: second machine)",
  "Now:  M2 Acceptance › Simulated hosts",
  "Parked: 1 · last planned item completed 14 prompts ago",
  "⚠ 14 prompts since a planned item was completed · open: M2 Acceptance",
].join("\n"));
const wide = createRoadmap("Wide plan", Array.from({ length: 30 }, (_, index) => `Outcome ${index + 1} ${"with a long descriptive title ".repeat(4)}`));
assert.ok(focusBlock(roadmapFocus(wide)).length <= 600, "the focus block stays within its budget");
assert.equal(roadmapFocus(wide).open.length, 6);
assert.equal(roadmapFocus(wide).openTotal, 30);
assert.equal(roadmapFocus(null), null);

// Replay of the roadmap_update calls recorded in the PLAN-10 session: the plan's outcomes stay at 6.
const recorded = JSON.parse(fs.readFileSync(path.join(__dirname, "fixtures", "roadmap", "plan-10-call-sequence.json"), "utf8")).calls;
const evidenceValidator = (id) => ({ ok: true, evidence: { fingerprint: `fp_${id}` } });
function replayCall(state, call) {
  const roadmapId = call.roadmapId === "root" ? state.id : call.roadmapId;
  if (call.action === "start") return startRoadmap(state, call.title, call.items || [], { milestones: call.milestones, parentId: call.parentId });
  if (call.action === "add_subtask") return addSubtaskRoadmap(state, call.title, call.items || [], { parentId: call.parentId });
  if (call.action === "add") return addItems(state, [call.title], { activeRoadmap: true, roadmapId });
  if (call.action === "active") return setActive(state, call.itemId);
  if (call.action === "set_status") return setStatusMany(state, [call.itemId, ...(call.itemIds || [])].filter(Boolean), call.status, { cascade: call.cascade === true, autoAdvance: true, evidenceId: call.evidence ? "evidence_recorded" : undefined, validateEvidenceId: evidenceValidator });
  throw new Error(`unreplayed roadmap action: ${call.action}`);
}
let plan10 = null;
let plan10PlannedCompletions = 0;
for (const call of recorded) {
  if (call.refused) {
    assert.throws(() => replayCall(plan10, call), (error) => Object.values(ROADMAP_ERROR_CODES).includes(error.code), `the call refused in the session is still refused: ${call.action}`);
    continue;
  }
  const before = getProgress(plan10).planned.complete;
  plan10 = replayCall(plan10, call);
  if (getProgress(plan10).planned.complete > before) plan10PlannedCompletions += 1;
  assert.equal(getProgress(plan10).outcomes.total, 6, `outcomes stay at 6 after ${call.action} ${call.itemId || call.title || ""}`);
}
const plan10Progress = getProgress(plan10);
assert.deepEqual([plan10Progress.outcomes.total, plan10Progress.outcomes.complete, plan10Progress.outcomes.blocked], [6, 5, 1], "PLAN-10 ends with five of six outcomes complete and M6 blocked");
assert.equal(plan10.items.length, 7, "the seventh root item is kept");
assert.equal(plan10.items[6].origin, "added", "the seventh root item is recorded as added");
const m6Goals = plan10.items[5].subtasks[0].items;
assert.deepEqual(m6Goals.map((goal) => goal.origin), ["planned", "planned", "planned", ...Array(11).fill("added")], "every goal added to M6 after the plan's start is recorded as added");
assert.deepEqual(plan10Progress.planned, { total: 19, complete: 17 }, "the plan's own 6 milestones and 13 goals are the only progress");
assert.equal(plan10Progress.added, 18, "eleven M6 goals, six goals under M2 and M3, and the seventh root item were added along the way");
assert.equal(plan10PlannedCompletions, 10, "ten of the 80 applied calls completed a planned item; the rest moved added work or status only");
assert.deepEqual(roadmapFocus(plan10).open.map(({ title, status }) => [title, status]), [["M6 · Integration and acceptance", "blocked"]], "the focus still names the one open outcome");
console.log("roadmap-state tests passed");
