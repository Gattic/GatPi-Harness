"use strict";

// runSubagent (topology nodes, create_subagent run) waits for the run's own
// queue and wall-clock budgets; only a caller's waitSubagent window is capped.
const assert = require("node:assert/strict");
const { mock } = require("node:test");
const { SubagentRunner, SubagentService } = require("../src/subagents");
const { tmpFixture } = require("./helpers/tmp-fixture");

const MINUTE = 60_000;
const longRun = { parentSessionId: "session-fixture", role: "worker", budget: { wallClockMs: 30 * MINUTE } };

// The fake clock leaves no real timer pending, so a stalled await would let the
// process exit 0 without reaching the assertions.
let finished = false;
process.on("exit", () => { if (!finished) { console.error("subagent run wait test did not finish"); process.exitCode = 1; } });

(async () => {
  const tmp = tmpFixture("pi-subagent-run-wait-");
  const pending = new Map();
  const runner = new SubagentRunner({ execute: ({ record }) => new Promise((resolve) => pending.set(record.id, resolve)) });
  const service = new SubagentService({ cwd: tmp, runner, config: { maxConcurrentPerParent: 4 } });
  const settled = () => ({ summary: "Long fixture settled after the caller wait window", final_response: "done", model_calls: 1, tool_calls: 0, tool_results: 0 });
  const flush = async () => { for (let i = 0; i < 20; i += 1) await Promise.resolve(); };

  mock.timers.enable({ apis: ["setTimeout"] });
  try {
    const long = service.createSubagent({ ...longRun, task: "Run past the caller wait window" });
    assert.equal(long.budget.wallClockMs, 30 * MINUTE);
    let runResult = null;
    const run = service.runSubagent({ subagentId: long.id }).then((result) => { runResult = result; });
    await flush();
    assert(pending.has(long.id), "the long fixture started");
    mock.timers.tick(20 * MINUTE);
    await flush();
    assert.equal(runResult, null, "runSubagent still waits inside the run's 30-minute wall-clock budget");
    pending.get(long.id)(settled());
    await run;
    assert.equal(runResult.status, "succeeded", "runSubagent returns the authoritative settlement");

    const watched = service.createSubagent({ ...longRun, task: "Be watched by a caller" });
    assert.equal(service.launchSubagent({ subagentId: watched.id }).launched, true);
    await flush();
    let waitResult = null;
    const wait = service.waitSubagent({ subagentId: watched.id, timeoutMs: 60 * MINUTE }).then((result) => { waitResult = result; });
    await flush();
    mock.timers.tick(9 * MINUTE);
    await wait;
    assert.equal(waitResult.timedOut, true, "a caller's wait window stays capped at nine minutes");
    pending.get(watched.id)(settled());
    assert.equal((await service.waitSubagent({ subagentId: watched.id, timeoutMs: 1000 })).status, "succeeded");
  } finally {
    mock.timers.reset();
  }
  finished = true;
  console.log("subagent run wait tests passed");
})().catch((error) => { console.error(error); process.exit(1); });
