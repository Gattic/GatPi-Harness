"use strict";

// Plan-adherence baseline comparison: rerun the fixture audit locally through the
// comparison script and verify the combined and per-host diffs it reports.
const assert = require("node:assert/strict");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const { execFileSync } = require("node:child_process");
const { tmpFixture } = require("./helpers/tmp-fixture");
const { CAPABILITIES } = require("./helpers/capabilities");

if (!CAPABILITIES.python) {
  console.log("plan adherence comparison skipped (python3 unavailable)");
  process.exit(0);
}

const root = path.resolve(__dirname, "..");
const compareScript = path.join(root, "scripts", "compare-plan-adherence.py");
const tmp = tmpFixture("pi-plan-adherence-compare-");
const sessions = path.join(tmp, "sessions");
const registry = path.join(tmp, "registry.json");
fs.mkdirSync(sessions, { recursive: true });
fs.writeFileSync(registry, JSON.stringify({ roots: [], extensions: [] }));

const user = (timestamp, content) => ({ type: "message", timestamp, message: { role: "user", content } });
const calls = (timestamp, ...parts) => ({
  type: "message",
  timestamp,
  message: {
    role: "assistant",
    content: parts.map(([name, args]) => ({ type: "toolCall", id: `${timestamp}-${name}`, name, arguments: args })),
  },
});
const rows = [
  { type: "session", id: "long", cwd: "/workspace", timestamp: "2026-12-16T10:00:00Z" },
  user("2026-12-16T10:00:00Z", "Implement the plan in full."),
  calls("2026-12-16T10:00:05Z", ["roadmap_update", { action: "set_status", itemId: "6.1.3" }], ["roadmap_update", { action: "add_subtask", parentId: "6.1.3.1.2.1" }]),
  user("2026-12-16T11:00:00Z", "Draft an approval packet with the required sign-offs."),
  user("2026-12-16T11:05:00Z", "Review the approval packet against the staging record.\n\n## Cognitive integration boundary context\nAre we still focused on our plan?"),
  user("2026-12-16T11:10:00Z", "Turn the gaps into a pre-authorization checklist."),
  calls("2026-12-16T11:10:05Z", ["read", { path: "notes.md" }]),
  user("2026-12-16T11:15:00Z", "What are we doing? Are we still focused on our overarching plan?"),
];
fs.writeFileSync(path.join(sessions, "2026-12-16T10-00-00-000Z_long.jsonl"), `${rows.map((row) => JSON.stringify(row)).join("\n")}\n`);

const baselineRow = {
  prompts: 4,
  driftQuestions: 1,
  driftQuestionSessions: 1,
  paperworkPrompts: 2,
  paperworkPromptsWithoutTools: 1,
  longestPaperworkRun: 2,
  roadmapSessions: 1,
  roadmapSessionsNestedFourOrMore: 0,
  deepestRoadmapNesting: 3,
};
const baselineFile = path.join(tmp, "baseline.json");
fs.writeFileSync(
  baselineFile,
  JSON.stringify({
    schemaVersion: 1,
    kind: "plan-adherence-baseline",
    capturedAt: "2026-12-19T20:50:13Z",
    source: { countersVersion: "plan-adherence-v1", minSessionBytes: 0, sinceAt: null },
    hosts: { [os.hostname()]: { byMonth: { "2026-12": baselineRow } } },
    combined: { byMonth: { "2026-12": baselineRow } },
  }),
);

const env = { ...process.env, PI_SESSION_FILE: "" };
const common = [compareScript, "--baseline", baselineFile, "--month", "2026-12", "--sessions", sessions, "--registry", registry];
const report = JSON.parse(execFileSync("python3", [...common, "--json"], { cwd: root, encoding: "utf8", env }));
const current = {
  prompts: 5,
  driftQuestions: 1,
  driftQuestionSessions: 1,
  paperworkPrompts: 3,
  paperworkPromptsWithoutTools: 2,
  longestPaperworkRun: 3,
  roadmapSessions: 1,
  roadmapSessionsNestedFourOrMore: 1,
  deepestRoadmapNesting: 4,
};
assert.deepEqual(report.current, current, "comparison reruns the fixture audit and combines its counts");
assert.deepEqual(report.delta, {
  prompts: 1,
  driftQuestions: 0,
  driftQuestionSessions: 0,
  paperworkPrompts: 1,
  paperworkPromptsWithoutTools: 1,
  longestPaperworkRun: 1,
  roadmapSessions: 0,
  roadmapSessionsNestedFourOrMore: 1,
  deepestRoadmapNesting: 1,
});
assert.equal(report.different, true);
assert.deepEqual(report.perHost[os.hostname()], {
  prompts: 1,
  driftQuestions: 0,
  driftQuestionSessions: 0,
  paperworkPrompts: 1,
  paperworkPromptsWithoutTools: 1,
  longestPaperworkRun: 1,
  roadmapSessions: 0,
  roadmapSessionsNestedFourOrMore: 1,
  deepestRoadmapNesting: 1,
});

const human = execFileSync("python3", common, { cwd: root, encoding: "utf8", env });
assert.match(human, /Baseline: .*baseline\.json/);
assert.match(human, /Month: 2026-12/);
assert.match(human, /prompts\s+4\s+5\s+\+1/);
assert.match(human, /driftQuestions\s+1\s+1\s+\+0/);
assert.match(human, /paperworkPrompts\s+2\s+3\s+\+1/);
assert.match(human, /deepestRoadmapNesting\s+3\s+4\s+\+1/);
assert.match(human, new RegExp(`Per-host changes:\\n  ${os.hostname()}: prompts \\+1, paperworkPrompts \\+1`));

console.log("plan adherence compare tests passed");
