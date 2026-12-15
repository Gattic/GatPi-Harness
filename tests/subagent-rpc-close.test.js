"use strict";
const assert = require("node:assert/strict");
const { test } = require("node:test");
const { PassThrough } = require("node:stream");
const { EventEmitter } = require("node:events");
const guard = require("../src/resource-guard");

test("a termination request that did not close the group cannot settle the run", async (t) => {
  const child = Object.assign(new EventEmitter(), { stdin: new PassThrough(), stdout: new PassThrough(), stderr: new PassThrough() });
  const emit = event => child.stdout.write(`${JSON.stringify(event)}\n`);
  const messages = [{ role: "assistant", stopReason: "stop", content: [{ type: "text", text: "done" }] }];
  child.stdin.on("data", chunk => {
    const { id, type } = JSON.parse(chunk);
    queueMicrotask(() => {
      emit({ type: "response", id, command: type, success: true, data: type === "get_messages" ? { messages } : {} });
      if (type === "prompt") {
        emit({ type: "agent_end", messages });
        emit({ type: "agent_settled", aborted: false });
      }
    });
  });
  let alive = true;
  const termination = Promise.withResolvers();
  t.mock.method(require("node:child_process"), "spawn", () => child);
  t.mock.method(guard, "ownProcessGroup", () => ({ processGroupId: 123, startTime: "1" }));
  t.mock.method(guard, "watchOwnedProcessGroupRss", () => ({ stop() {} }));
  t.mock.method(guard, "terminateOwnedProcessGroup", async () => { termination.resolve(); return { exited: false }; });
  t.mock.method(guard, "processGroupAlive", () => alive);
  const { SubagentRunner } = require("../src/subagents");
  const runner = new SubagentRunner();
  const observed = [];
  const pending = runner.runInRpcSubprocess({ id: "sub_close", budget: { wallClockMs: 10000 } }, "run", {
    rpc: { noSession: true }, onProcessClose: () => observed.push("closed"),
  }).then(() => observed.push("settled"));
  await termination.promise;
  await new Promise(setImmediate);
  try { assert.deepEqual(observed, []); } finally { alive = false; }
  await pending;
  assert.deepEqual(observed, ["closed", "settled"]);
});
