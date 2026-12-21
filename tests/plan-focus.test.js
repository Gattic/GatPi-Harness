"use strict";

// Plan focus end to end: the two drift signals, the focus block, operator
// prompt provenance, the real roadmap and prompt-suggestions extensions
// talking over the extension bus, and the session audit's counters. No
// provider calls; the suggestion model is stubbed at the model-registry boundary.
const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const { execFileSync } = require("node:child_process");
const { CAPABILITIES } = require("./helpers/capabilities");
const { requirePiPackageRoot } = require("./helpers/pi-install");
const { tmpFixture } = require("./helpers/tmp-fixture");
const { DRIFT_PROMPT_THRESHOLD, PAPERWORK_RUN_THRESHOLD, driftNotice, focusBlock, isOffPlanDocument, isPaperworkPrompt, planTarget } = require("../src/plan-focus.js");
const { OPERATOR_PROMPT_EVENT, createOperatorPromptTracker } = require("../src/operator-prompt.js");

// --- Paperwork vocabulary ----------------------------------------------------
// Shapes of the prompts recorded in the December approval loops, reworded.
for (const prompt of [
  "Draft a Phase 2 approval packet with provenance evidence and the required sign-offs.",
  "Turn the remaining gaps into a pre-authorization checklist with owner roles and closure criteria.",
  "Prepare the operational readiness review for the storage limits and live mechanisms.",
  "Draft a review agenda for the three decisions: list each owner's decision, evidence and blockers.",
  "Draft a meeting record template capturing each owner's proposed decision.",
  "Provide a compact, fillable intake template for the 23-observation manifest.",
  "Turn the nine owner requests into a fillable evidence intake matrix with provenance.",
  "Turn the intake matrix into a deterministic decision procedure covering all nine requests.",
  "Draft a concise request to the source owner for the missing manifest and metadata only.",
  "Independently re-audit candidate 3.2-04 against all nine defects and 54 regression cases.",
  "Draft the complete corrected 3.2-05 candidate inline, addressing all ten findings.",
  "Review CQ-01 for ambiguities and missing controls. Revise the draft without changing thresholds.",
  "Draft RD-01 revision 1.1 resolving all twelve audit findings.",
]) assert.equal(isPaperworkPrompt(prompt), true, `paperwork: ${prompt}`);
for (const prompt of [
  "Implement the relay reconnect and run the transport tests.",
  "Fix the failing parser test and rerun the suite.",
  "Run the offline two-host simulation and report the results.",
  "Review the diff and commit it.",
  "Update the README with the new flag.",
  "Continue.",
  "Why is the build slow?",
  "We drifted away from our original overarching plan. Circle back to our overarching plan.",
]) assert.equal(isPaperworkPrompt(prompt), false, `work, not paperwork: ${prompt}`);

// --- The two signals ---------------------------------------------------------
assert.equal(DRIFT_PROMPT_THRESHOLD, 8);
assert.equal(PAPERWORK_RUN_THRESHOLD, 3);
assert.equal(driftNotice({ promptsSincePlannedMove: 7, paperworkRun: 2, open: ["M6"] }), null);
assert.equal(driftNotice({ promptsSincePlannedMove: 9, open: ["M6 Integration"] }), "9 prompts since a planned item was completed · open: M6 Integration");
assert.equal(driftNotice({ promptsSincePlannedMove: 40, open: [] }), null, "the prompt clock means nothing once every outcome is settled");
assert.equal(driftNotice({ paperworkRun: 3 }), "3 document prompts in a row answered without a tool call", "the paperwork run is flagged with or without a plan");
assert.equal(driftNotice({ promptsSincePlannedMove: 12, paperworkRun: 5, open: ["M5", "M6"] }), "12 prompts since a planned item was completed · 5 document prompts in a row answered without a tool call · open: M5 +1");

// --- Focus block and plan target ---------------------------------------------
const focus = {
  title: "PLAN-10 cross-project workspaces", planPath: "PLAN-10-cross-project-workspaces.md", lifecycle: "active",
  outcomes: { complete: 5, total: 6, blocked: 1 },
  open: [{ path: "6", title: "M6 Integration and acceptance", status: "blocked", blocker: "second machine" }], openTotal: 1,
  next: { path: "6", title: "M6 Integration and acceptance" },
  active: ["M6 Integration and acceptance", "offline two-host simulation"],
  parked: 3, promptsSincePlannedMove: 14, paperworkRun: 0,
  drift: "14 prompts since a planned item was completed · open: M6 Integration and acceptance",
};
assert.equal(focusBlock(focus), [
  "Plan: PLAN-10 cross-project workspaces (PLAN-10-cross-project-workspaces.md) · outcomes 5/6",
  "Open: M6 Integration and acceptance (blocked: second machine)",
  "Now:  M6 Integration and acceptance › offline two-host simulation",
  "Parked: 3 · last planned item completed 14 prompts ago",
  "⚠ 14 prompts since a planned item was completed · open: M6 Integration and acceptance",
].join("\n"));
assert.equal(focusBlock({ ...focus, lifecycle: "shelved", active: [], parked: 0, promptsSincePlannedMove: 0, drift: null }), [
  "Plan: PLAN-10 cross-project workspaces (PLAN-10-cross-project-workspaces.md) · outcomes 5/6 · lifecycle: shelved",
  "Open: M6 Integration and acceptance (blocked: second machine)",
  "Now:  nothing active; every open item is blocked, paused or shelved",
].join("\n"));
assert.equal(focusBlock(null), "");
assert.deepEqual(planTarget(focus), { plan: "PLAN-10 cross-project workspaces (PLAN-10-cross-project-workspaces.md)", outcome: "M6 Integration and acceptance" });
assert.equal(planTarget({ ...focus, next: null }), null);
assert.equal(planTarget(null), null);

// --- A document is suggested only when the plan lists it or the operator typed for one ---
const planText = focusBlock(focus);
assert.equal(isOffPlanDocument("Draft a sign-off checklist for the pilot.", { planText }), true);
assert.equal(isOffPlanDocument("Independently re-audit the corrected candidate.", { planText }), true);
assert.equal(isOffPlanDocument("Draft a sign-off checklist for the pilot.", { planText, typedDocumentRequest: true }), false, "the operator's typed request allows it");
assert.equal(isOffPlanDocument("Draft the operations runbook for the relay.", { planText: "Open: M7 Write the operations runbook" }), false, "the plan lists that document");
assert.equal(isOffPlanDocument("Draft a sign-off checklist for the pilot.", { planText: "Open: M7 Write the operations runbook" }), true, "another document is still off-plan");
assert.equal(isOffPlanDocument("Run the offline two-host simulation.", { planText }), false, "work is never a document");

// --- Operator prompt provenance ----------------------------------------------
function bus() {
  const listeners = new Map();
  return {
    on: (event, listener) => listeners.set(event, [...(listeners.get(event) || []), listener]),
    off() {},
    emit: (event, data) => { for (const listener of listeners.get(event) || []) listener(data); },
  };
}
const provenance = bus();
const tracker = createOperatorPromptTracker(provenance);
assert.equal(tracker.isOperatorInput({ source: "interactive", text: "typed" }), true);
assert.equal(tracker.isOperatorInput({ source: "rpc", text: "typed" }), true);
assert.equal(tracker.isOperatorInput({ source: "extension", text: "Continue implementing the authorized task" }), false, "a harness continuation is not the operator's prompt");
provenance.emit(OPERATOR_PROMPT_EVENT, { text: "  sent from pi-dash " });
assert.equal(tracker.isOperatorInput({ source: "extension", text: "something else" }), false);
assert.equal(tracker.isOperatorInput({ source: "extension", text: "sent from pi-dash" }), true, "the bridge's announcement marks the prompt as the operator's");
assert.equal(tracker.isOperatorInput({ source: "extension", text: "sent from pi-dash" }), false, "an announcement covers exactly one prompt");
provenance.emit(OPERATOR_PROMPT_EVENT, { text: "" });
provenance.emit(OPERATOR_PROMPT_EVENT, null);
assert.equal(tracker.isOperatorInput({ source: "extension", text: "" }), false);

// --- The real extensions (needs the linked Pi) --------------------------------
const piRoot = requirePiPackageRoot("plan focus extension tests");
if (!piRoot) process.exit(0);
process.env.PI_PROMPT_SUGGESTIONS = "1";
process.env.PI_PROMPT_SUGGESTIONS_REFINE = "1";
const runtimePackage = (name, workspace) => {
  const installed = path.join(piRoot, "node_modules/@earendil-works", name);
  return fs.existsSync(path.join(installed, "package.json")) ? fs.realpathSync(installed) : path.resolve(piRoot, "..", workspace);
};
const { createJiti } = require(require.resolve("jiti", { paths: [piRoot] }));
const aiRoot = runtimePackage("pi-ai", "ai");
const alias = {
  typebox: require.resolve("typebox", { paths: [piRoot] }),
  "@earendil-works/pi-coding-agent": piRoot,
  "@earendil-works/pi-ai/compat": path.join(aiRoot, "dist/compat.js"),
  "@earendil-works/pi-ai": aiRoot,
  "@earendil-works/pi-tui": runtimePackage("pi-tui", "tui"),
  "@earendil-works/pi-agent-core": runtimePackage("pi-agent-core", "agent"),
};
async function load(relative) {
  const filename = path.resolve(relative);
  const mod = await createJiti(filename, { interopDefault: true, alias }).import(filename);
  return mod.default || mod;
}

/** One session: the extensions share a bus and a context, as they do inside Pi. */
function session(cwd, extensions) {
  const events = bus();
  const hooks = [];
  const tools = new Map();
  const snapshots = [];
  const suggestions = [];
  events.on("roadmap:changed", (snapshot) => snapshots.push(snapshot));
  events.on("prompt-suggestion:changed", (suggestion) => suggestions.push(suggestion));
  const noop = () => {};
  const api = {
    on: (event, handler) => hooks.push({ event, handler }),
    registerCommand: noop, registerShortcut: noop, registerMessageRenderer: noop,
    registerTool: (definition) => tools.set(definition.name, definition),
    getCommands: () => [], getActiveTools: () => ["roadmap_update"],
    events,
  };
  for (const extension of extensions) extension(api);
  const branch = [];
  const pending = [];
  const widget = { lines: [] };
  let editor;
  const ctx = {
    cwd, hasUI: true, isIdle: () => true, hasPendingMessages: () => false,
    sessionManager: { getSessionId: () => "plan-focus-session", getLeafId: () => String(branch.length), getBranch: () => branch },
    modelRegistry: {
      find: (provider, modelId) => (provider === "fixture" && modelId === "suggestion" ? { provider, id: modelId } : undefined),
      hasConfiguredAuth: () => true,
      complete: (_model, context) => new Promise((resolve) => pending.push({ text: context.messages[0].content[0].text, resolve })),
    },
    ui: {
      notify: noop,
      setStatus: noop,
      setWidget: (_name, factory) => { widget.lines = factory ? factory(null, { fg: (_color, text) => text }).render(200) : []; },
      setEditorComponent: (factory) => { editor = factory({ requestRender() {}, terminal: { rows: 45, columns: 120 } }, { borderColor: (text) => text }, { matches: () => false }); },
    },
  };
  const emit = async (event, data = {}) => { for (const hook of hooks.filter((entry) => entry.event === event)) await hook.handler(data, ctx); };
  return {
    ctx, branch, pending, widget, snapshots, suggestions, events, emit,
    editor: () => editor,
    focus: () => snapshots.at(-1)?.focus ?? null,
    roadmap: (params) => tools.get("roadmap_update").execute("call", params, undefined, undefined, ctx),
    prompt: (text, source = "interactive") => emit("input", { text, source }),
    dashPrompt(text) { events.emit(OPERATOR_PROMPT_EVENT, { text }); return emit("input", { text, source: "extension" }); },
    async turn({ tools: toolCalls = 0, aborted = false } = {}) {
      for (let call = 0; call < toolCalls; call++) await emit("tool_result", {});
      await emit("agent_settled", { aborted });
    },
    async context() {
      const event = { prompt: "", systemPromptOptions: { sections: {} } };
      await emit("before_agent_start", event);
      return event.systemPromptOptions.sections.roadmap_workflow;
    },
  };
}
const milestones = [{ title: "M5 Governed sharing", goals: ["Publication", "Shared recall"] }, { title: "M6 Integration and acceptance", goals: ["Simulated hosts", "Pilot"] }];
const flush = () => new Promise(setImmediate);

(async () => {
  const roadmapExtension = await load(".pi/extensions/roadmap/index.ts");
  const suggestionsExtension = await load("extensions/prompt-suggestions/index.ts");
  const { readPromptSuggestionTelemetryEvents } = require("../src/extension-telemetry.js");

  // --- Signal 1: prompts without a planned item being completed --------------
  const drift = session(tmpFixture("pi-plan-focus-drift-"), [roadmapExtension]);
  await drift.emit("session_start");
  await drift.roadmap({ action: "start", title: "Implement PLAN-10", planPath: "PLAN-10.md", milestones });
  for (let prompt = 1; prompt < DRIFT_PROMPT_THRESHOLD; prompt++) {
    await drift.prompt(`Work on step ${prompt}`);
    await drift.turn({ tools: 2 });
  }
  assert.equal(drift.focus().promptsSincePlannedMove, DRIFT_PROMPT_THRESHOLD - 1);
  assert.equal(drift.focus().drift, null, "one prompt short of the threshold nothing is flagged");
  await drift.prompt("Continue implementing the authorized task until every required outcome is complete.", "extension");
  await drift.prompt("/roadmap");
  assert.equal(drift.focus().promptsSincePlannedMove, DRIFT_PROMPT_THRESHOLD - 1, "harness continuations and slash commands are not counted");
  await drift.dashPrompt("Sent from pi-dash");
  assert.equal(drift.focus().drift, `${DRIFT_PROMPT_THRESHOLD} prompts since a planned item was completed · open: M5 Governed sharing +1`, "a prompt sent from pi-dash counts like a typed one");
  assert.equal(drift.widget.lines[1], `⚠ ${drift.focus().drift}`, "the roadmap widget shows the drift line");
  assert.match(await drift.context(), /\nPlan: Implement PLAN-10 \(PLAN-10\.md\) · outcomes 0\/2\nOpen: M5 Governed sharing; M6 Integration and acceptance\nNow:  M5 Governed sharing › Publication\nlast planned item completed 8 prompts ago\n⚠ 8 prompts since a planned item was completed · open: M5 Governed sharing \+1\n/, "the agent is told in its turn context");
  await drift.roadmap({ action: "add", title: "A helper step" });
  await drift.roadmap({ action: "set_status", itemId: "1.1.3", status: "done" });
  assert.notEqual(drift.focus().drift, null, "completing added work does not clear the notice");
  await drift.roadmap({ action: "set_status", itemId: "1.1.1", status: "done" });
  assert.equal(drift.focus().drift, null, "completing a planned item clears it");
  assert.equal(drift.focus().promptsSincePlannedMove, 0);
  assert.doesNotMatch(drift.widget.lines.join("\n"), /⚠ \d+ prompts/);

  // --- Signal 2: consecutive document prompts answered without a tool ---------
  await drift.prompt("Draft an approval packet for the pilot with the required sign-offs.");
  await drift.turn();
  await drift.prompt("Review the approval packet against the staging record.");
  await drift.turn();
  assert.equal(drift.focus().drift, null, "two in a row is ordinary");
  await drift.prompt("Why did the relay test fail?");
  await drift.turn();
  assert.equal(drift.focus().paperworkRun, 2, "a tool-less question neither extends nor ends the run");
  await drift.prompt("Turn the gaps into a pre-authorization checklist with owner roles.");
  await drift.turn({ aborted: true });
  assert.equal(drift.focus().paperworkRun, 2, "an aborted turn is not counted");
  await drift.prompt("Turn the gaps into a pre-authorization checklist with owner roles.");
  await drift.turn();
  assert.equal(drift.focus().drift, "3 document prompts in a row answered without a tool call · open: M5 Governed sharing +1");
  assert.equal(drift.widget.lines[1], `⚠ ${drift.focus().drift}`);
  await drift.prompt("Draft the evidence intake tracker for the pilot.");
  await drift.turn({ tools: 1 });
  assert.equal(drift.focus().paperworkRun, 0, "a turn that runs a tool ends the run");
  assert.equal(drift.focus().drift, null);

  // --- The three recorded loops: a signal shows before the operator had to ask ---
  const recorded = JSON.parse(fs.readFileSync(path.join(__dirname, "fixtures/plan-focus/recorded-loops.json"), "utf8"));
  const firstShown = {};
  for (const loop of recorded.sessions) {
    const replay = session(tmpFixture("pi-plan-focus-recorded-"), [roadmapExtension]);
    await replay.emit("session_start");
    if (loop.plan) await replay.roadmap({ action: "start", title: loop.plan.title, milestones: loop.plan.open.map((title) => ({ title, goals: ["Remaining work"] })) });
    const first = { prompts: null, documents: null };
    for (const [index, prompt] of loop.prompts.entries()) {
      await replay.prompt(prompt.text, prompt.continuation ? "extension" : "interactive");
      await replay.turn({ tools: prompt.tools });
      const shown = `${replay.focus()?.drift ?? ""}\n${await replay.context()}`;
      if (!first.prompts && /prompts since a planned item was completed/.test(shown)) first.prompts = index + 1;
      if (!first.documents && /document prompts in a row/.test(shown)) first.documents = index + 1;
    }
    // The last recorded prompt is the operator asking whether the session is still on its plan.
    firstShown[loop.name] = { ...first, asked: loop.prompts.length };
  }
  assert.deepEqual(firstShown, {
    "PLAN-10": { prompts: 8, documents: 10, asked: 41 },
    // The session had closed its roadmap, so only the document signal has anything to count.
    HavenModels: { prompts: null, documents: 3, asked: 16 },
    "LOAD-01": { prompts: 9, documents: 17, asked: 22 },
  });

  // Without a roadmap the paperwork signal still reaches the agent.
  const unanchored = session(tmpFixture("pi-plan-focus-unanchored-"), [roadmapExtension]);
  await unanchored.emit("session_start");
  for (let prompt = 0; prompt < PAPERWORK_RUN_THRESHOLD; prompt++) {
    await unanchored.prompt("Draft a decision packet for the three open decisions.");
    await unanchored.turn();
  }
  assert.match(await unanchored.context(), /No roadmap active[^\n]*no plan anchor[\s\S]*\n⚠ 3 document prompts in a row answered without a tool call\n/);

  // --- Suggestions follow the plan focus --------------------------------------
  const cwd = tmpFixture("pi-plan-focus-suggestions-");
  process.env.PI_PROMPT_SUGGESTIONS_CONFIG = path.join(cwd, "prompt-suggestions.json");
  delete process.env.PI_PROMPT_SUGGESTIONS_MODEL;
  fs.writeFileSync(process.env.PI_PROMPT_SUGGESTIONS_CONFIG, JSON.stringify({ schemaVersion: 1, provider: "fixture", modelId: "suggestion" }));
  const startedAt = new Date(Date.now() - 1000).toISOString();
  const telemetry = () => readPromptSuggestionTelemetryEvents({ cwd, sinceAt: startedAt });
  const live = session(cwd, [roadmapExtension, suggestionsExtension]);
  live.branch.push({ message: { role: "user", content: "Implement PLAN-10 in full." } }, { message: { role: "assistant", content: "Simulated hosts pass.\n\nNext step: Draft a staged two-owner approval checklist for the pilot." } });
  await live.emit("session_start");
  await live.emit("agent_settled");
  assert.equal(live.suggestions.at(-1), "Continue the remaining tasks without waiting for further direction, verify each, and keep going until the work is complete.", "the reply's own proposal for a process document is not offered, with or without a plan");
  assert.doesNotMatch(live.pending[0].text, /Plan focus:/, "without a plan the model request carries no plan focus");
  live.pending[0].resolve({ stopReason: "stop", content: [{ type: "text", text: "Draft the approval checklist and the sign-off packet." }] });
  await flush();
  assert.equal(live.suggestions.at(-1), "Continue the remaining tasks without waiting for further direction, verify each, and keep going until the work is complete.", "nor is the model's");

  await live.prompt("Implement PLAN-10 in full.");
  await live.roadmap({ action: "start", title: "Implement PLAN-10", planPath: "PLAN-10.md", milestones });
  await live.roadmap({ action: "set_status", itemId: "1", status: "done", cascade: true });
  await live.turn({ tools: 2 });
  assert.equal(live.suggestions.at(-1), "Continue the plan through all remaining required outcomes without waiting for further direction, starting with M6 Integration and acceptance; verify each as you go.", "with a plan the off-plan document is replaced by the next open outcome");
  assert.match(live.pending[1].text, /\n\nPlan focus:\nPlan: Implement PLAN-10 \(PLAN-10\.md\) · outcomes 1\/2\nOpen: M6 Integration and acceptance\nNow: +M6 Integration and acceptance › Simulated hosts$/, "the model is given the plan focus");
  live.pending[1].resolve({ stopReason: "stop", content: [{ type: "text", text: "Draft an approval packet for the pilot with the required sign-offs." }] });
  await flush();
  assert.equal(live.suggestions.at(-1), "Continue the plan through all remaining required outcomes without waiting for further direction, starting with M6 Integration and acceptance; verify each as you go.", "a model suggestion for an unlisted document is not offered");
  assert.ok(telemetry().some((event) => event.source === "model" && event.action === "skipped" && event.outcome === "blocked" && event.reasonCode === "off-plan-document"), "the refusal is recorded by reason");

  // The operator accepts the suggestion in pi-dash: it is logged, and it does not license a document.
  const acceptedBefore = telemetry().filter((event) => event.action === "accepted").length;
  await live.dashPrompt("Continue the plan through all remaining required outcomes without waiting for further direction, starting with M6 Integration and acceptance; verify each as you go.");
  assert.equal(telemetry().filter((event) => event.action === "accepted").length, acceptedBefore + 1, "acceptance from pi-dash is logged like Tab in the terminal");
  live.branch.push({ message: { role: "assistant", content: "The simulation is green." } });
  await live.turn({ tools: 1 });
  assert.equal(live.suggestions.at(-1), "Continue the plan through all remaining required outcomes without waiting for further direction, starting with M6 Integration and acceptance; verify each as you go.");
  live.pending[2].resolve({ stopReason: "stop", content: [{ type: "text", text: "Run the two-host pilot against the simulated hosts and record the results." }] });
  await flush();
  assert.equal(live.suggestions.at(-1), "Run the two-host pilot against the simulated hosts and record the results.", "work on the open outcome is offered");

  // A document the operator typed for is allowed for the next suggestion only.
  await live.prompt("Draft the pilot checklist.");
  live.branch.push({ message: { role: "assistant", content: "Here is the checklist." } });
  await live.turn();
  live.pending[3].resolve({ stopReason: "stop", content: [{ type: "text", text: "Revise the checklist to cover reconnect failures." }] });
  await flush();
  assert.equal(live.suggestions.at(-1), "Revise the checklist to cover reconnect failures.", "the operator asked for a document, so its follow-up may be suggested");
  await live.prompt("Revise the checklist to cover reconnect failures.");
  live.branch.push({ message: { role: "assistant", content: "Revised." } });
  await live.turn();
  live.pending[4].resolve({ stopReason: "stop", content: [{ type: "text", text: "Re-audit the revised checklist against the reconnect cases." }] });
  await flush();
  assert.equal(live.suggestions.at(-1), "Continue the plan through all remaining required outcomes without waiting for further direction, starting with M6 Integration and acceptance; verify each as you go.", "an accepted suggestion does not license another document");

  // After drift the local suggestion is the way back, even over a workable next step.
  live.branch.push({ message: { role: "assistant", content: "Next step: Profile the dashboard renderer." } });
  for (let prompt = 0; prompt < DRIFT_PROMPT_THRESHOLD; prompt++) await live.prompt(`Look at the renderer ${prompt}`);
  await live.turn({ tools: 1 });
  assert.match(live.focus().drift, /prompts since a planned item was completed/);
  assert.equal(live.suggestions.at(-1), "Continue the plan through all remaining required outcomes without waiting for further direction, starting with M6 Integration and acceptance; verify each as you go.", "after drift the suggestion returns to the open outcome");
  assert.match(live.pending.at(-1).text, /\n⚠ \d+ prompts since a planned item was completed · open: M6 Integration and acceptance$/, "the model is told about the drift");

  // --- The session audit counts the same things after the fact ----------------
  if (CAPABILITIES.python) {
    const audit = tmpFixture("pi-plan-focus-audit-");
    const user = (timestamp, content) => ({ type: "message", timestamp, message: { role: "user", content } });
    const calls = (timestamp, ...parts) => ({ type: "message", timestamp, message: { role: "assistant", content: parts.map(([name, args]) => ({ type: "toolCall", id: `${timestamp}-${name}`, name, arguments: args })) } });
    const rows = [
      { type: "session", id: "long", cwd: "/workspace", timestamp: "2026-12-16T10:00:00Z" },
      user("2026-12-16T10:00:00Z", "Implement the plan in full."),
      calls("2026-12-16T10:00:05Z", ["roadmap_update", { action: "set_status", itemId: "6.1.3" }], ["roadmap_update", { action: "add_subtask", parentId: "6.1.3.1.2.1" }]),
      user("2026-12-16T11:00:00Z", "Draft an approval packet with the required sign-offs."),
      user("2026-12-16T11:05:00Z", "Review the approval packet against the staging record.\n\n## Cognitive integration boundary context\nAre we still focused on our plan?"),
      user("2026-12-16T11:10:00Z", "Turn the gaps into a pre-authorization checklist."),
      calls("2026-12-16T11:10:05Z", ["read", { path: "notes.md" }]),
      user("2026-12-16T11:15:00Z", "What are we doing? Are we still focused on our overarching plan?"),
      user("2027-01-04T09:00:00Z", "Draft the evidence intake tracker."),
    ];
    fs.mkdirSync(path.join(audit, "sessions"));
    fs.writeFileSync(path.join(audit, "sessions", "2026-12-16T10-00-00-000Z_long.jsonl"), `${rows.map((row) => JSON.stringify(row)).join("\n")}\n`);
    fs.writeFileSync(path.join(audit, "registry.json"), JSON.stringify({ roots: [], extensions: [] }));
    const run = (...extra) => {
      const output = path.join(audit, "out.json");
      execFileSync("python3", [path.resolve("scripts/audit-pi-sessions.py"), "--sessions", path.join(audit, "sessions"), "--repo", audit, "--registry", path.join(audit, "registry.json"), "--output", output, ...extra], { stdio: "pipe" });
      return JSON.parse(fs.readFileSync(output, "utf8")).planAdherence;
    };
    assert.deepEqual(run("--plan-min-bytes", "0"), {
      countersVersion: "plan-adherence-v1",
      minSessionBytes: 0,
      sessions: 1,
      byMonth: {
        // Injected context is not the operator asking; a tool call ends neither the count nor the run.
        "2026-12": { prompts: 5, driftQuestions: 1, driftQuestionSessions: 1, paperworkPrompts: 3, paperworkPromptsWithoutTools: 2, longestPaperworkRun: 3, roadmapSessions: 1, roadmapSessionsNestedFourOrMore: 1, deepestRoadmapNesting: 4 },
        "2027-01": { prompts: 1, driftQuestions: 0, driftQuestionSessions: 0, paperworkPrompts: 1, paperworkPromptsWithoutTools: 1, longestPaperworkRun: 1, roadmapSessions: 0, roadmapSessionsNestedFourOrMore: 0, deepestRoadmapNesting: 0 },
      },
    });
    assert.deepEqual(run(), { countersVersion: "plan-adherence-v1", minSessionBytes: 3_000_000, sessions: 0, byMonth: {} }, "short sessions are outside the sample by default");
  } else console.log("plan focus session audit check skipped (python3 unavailable)");

  console.log("plan focus tests passed");
})().catch((error) => { console.error(error); process.exitCode = 1; });
