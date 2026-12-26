"use strict";

const assert = require("node:assert/strict");
const { performance } = require("node:perf_hooks");
const { createPiIntegrationBoundary, MemoryJsonStorage } = require("../src/integration-boundary");

const skills = [];
for (let i = 0; i < 500; i++) {
  skills.push({
    skillId: `skill_perf_${i}`,
    name: `Perf skill ${i}`,
    description: i % 5 === 0 ? "Debug failing tests and verify" : "General workflow",
    category: i % 5 === 0 ? "debugging" : "general",
    status: i % 3 === 0 ? "approved" : "candidate",
    triggerConditions: [`task ${i}`, i % 5 === 0 ? "failing tests" : "general"],
    workflowSteps: [{ description: "Inspect" }, { description: "Execute" }, { description: "Verify evidence" }],
    validationStrategy: { kind: "evidence", requiredEvidence: ["verification"] },
    confidenceScore: 0.5 + (i % 50) / 100,
  });
}

/** Time one retrieval on a new boundary, so no run reuses what an earlier one built. */
function timeRetrieval() {
  const boundary = createPiIntegrationBoundary({ storage: new MemoryJsonStorage(), skills: { options: { loadCurated: false, loadNative: false } } });
  boundary.skills.registerProvider({ providerId: "perf", skills });
  const started = performance.now();
  const result = boundary.skills.suggest("debug failing tests with verification", { tools: ["read", "bash"], limit: 10 });
  const elapsed = performance.now() - started;
  assert(result.suggestions.length > 0);
  return elapsed;
}

// One timing measures the host as much as the code: eight single runs on an idle
// Xeon E5-2640 ranged from 120 to 282 ms, and a loaded Xeon E5530 took 297 ms
// inside the suite. The fastest of several runs is the cost of the retrieval.
const runs = Array.from({ length: 5 }, timeRetrieval);
const fastest = Math.min(...runs);
assert(fastest < 250, `skill retrieval should stay fast on 500 skills, fastest of ${runs.length} runs was ${fastest.toFixed(1)}ms (${runs.map((ms) => ms.toFixed(0)).join(", ")})`);

console.log("skill performance tests passed");
