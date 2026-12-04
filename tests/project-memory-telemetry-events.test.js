"use strict";
const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const { ProjectMemoryAdapter } = require("../src/integration-boundary");
const { tmpFixture } = require("./helpers/tmp-fixture");

const tmp = tmpFixture("project-memory-telemetry-");
const cwd = path.join(tmp, "repo"); const vault = path.join(tmp, "vault");
fs.mkdirSync(cwd); fs.mkdirSync(path.join(vault, ".obsidian"), { recursive: true });
const events = [];
const adapter = new ProjectMemoryAdapter({
  enabled: true,
  cwd,
  vault,
  writeEnabled: true,
  clock: () => new Date("2026-11-20T00:00:00Z"),
  sessionIdHash: () => "a".repeat(16),
  telemetry: { emit: (event) => events.push(event) },
});
const byName = (name) => events.filter((event) => event.name === name);

const { readGateEvents } = require("../src/project-memory-gate-events");
const gateRows = (name) => readGateEvents(path.join(cwd, ".pi", "project-memory")).filter((event) => event.name === name);

// A shadow save is not curation: nothing is recorded until a write applies.
const candidate = { kind: "decision", title: "Durable candidate", content: "Durable candidate content for curation telemetry.", verification: "verified" };
assert.equal(adapter.save(candidate, { apply: false }).outcome, "shadowed");
assert.equal(byName("curation.completed").length, 0);
assert.equal(gateRows("curation.completed").length, 0);

// Curation runs whenever a write is applied, and reports its outcome to the
// trace and, with the session attribution, to the gate log A reads.
const saved = adapter.save(candidate, { apply: true, explicit: true });
assert.equal(saved.outcome, "saved");
const curation = byName("curation.completed");
assert.equal(curation.length, 1);
assert.equal(curation[0].category, "memory_curation");
assert.equal(curation[0].outcome, "success");
assert.equal(curation[0].applied, true);
assert.equal(typeof curation[0].durationMs, "number");
const curationRows = gateRows("curation.completed");
assert.equal(curationRows.length, 1);
assert.equal(curationRows[0].outcome, "success");
assert.equal(curationRows[0].sessionIdHash, "a".repeat(16));
assert.equal(curationRows[0].at, "2026-11-20T00:00:00.000Z");

// A blocked curation run is an error, never a success.
fs.appendFileSync(adapter.store.notePath("decision"), `\nsk-${"Q".repeat(32)}\n`);
const blocked = adapter.compile({ apply: true });
assert.equal(blocked.outcome, "blocked");
const errors = byName("curation.completed").filter((event) => event.outcome === "error");
assert.equal(errors.length, 1);
assert.equal(errors[0].applied, false);
assert.equal(errors[0].reason, "canonical-integrity-failed");
assert.equal(gateRows("curation.completed").filter((event) => event.outcome === "error").length, 1);
assert(!JSON.stringify(events).includes("Q".repeat(32)), "telemetry never carries canonical content");
assert(!fs.readFileSync(path.join(cwd, ".pi", "project-memory", "gate-events.jsonl"), "utf8").includes("Q".repeat(32)), "gate evidence never carries canonical content");

console.log("project-memory telemetry event tests passed");
