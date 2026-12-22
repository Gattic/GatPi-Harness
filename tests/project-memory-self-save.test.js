"use strict";

// Replays the hosts whose captures never landed: the only vault sits at the
// managed default path, so nothing but an explicit save ever confirms it.
const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const { readHarnessEnvironment } = require("../src/harness-environment");
const { globalNpmRoot } = require("./helpers/global-root");
const { tmpFixture } = require("./helpers/tmp-fixture");

async function main() {
  const piRoot = fs.realpathSync(path.join(globalNpmRoot(), "@earendil-works/pi-coding-agent"));
  const { createJiti } = require(require.resolve("jiti", { paths: [piRoot] }));
  const jiti = createJiti(__filename, { interopDefault: true, alias: { typebox: require.resolve("typebox", { paths: [piRoot] }) } });

  const home = tmpFixture("pi-memory-self-save-");
  const vault = path.join(home, "Obsidian", "Pi Research");
  const projects = path.join(vault, "Memory", "Projects");
  const first = path.join(home, "dev", "first");
  const second = path.join(home, "dev", "second");
  for (const directory of [path.join(vault, ".obsidian"), path.join(first, ".git"), path.join(second, ".git")]) fs.mkdirSync(directory, { recursive: true });
  for (const key of Object.keys(process.env)) if (key.startsWith("PI_OBSIDIAN")) delete process.env[key];
  Object.assign(process.env, readHarnessEnvironment().values, {
    HOME: home, PI_CODING_AGENT_DIR: path.join(home, "agent"), PI_PROJECT_MEMORY_POSTURE: "env", PI_MEMORY_CURATOR: "1", PI_EXTENSION_TELEMETRY: "0",
  });
  const extension = await jiti.import(path.resolve(__dirname, "../.pi/extensions/memory-explorer/index.ts"), { default: true });

  // One extension instance is one Pi session.
  function openSession(cwd) {
    const hooks = new Map(); let tool;
    extension({ registerTool(value) { if (value.name === "memory_curator") tool = value; }, registerCommand() {}, on(name, handler) { hooks.set(name, [...(hooks.get(name) || []), handler]); } });
    const ctx = { cwd, sessionManager: { getSessionId: () => `session-${path.basename(cwd)}` } };
    const emit = async (name, event) => { for (const handler of hooks.get(name) || []) await handler(event, ctx); };
    const call = async (operation, input) => (await tool.execute("fixture", { operation, input }, undefined, undefined, ctx)).details;
    return {
      user: text => emit("input", { text, source: "interactive" }),
      reply: text => emit("message_end", { message: { role: "assistant", stopReason: "toolUse", content: [{ type: "text", text }] } }),
      capture: (sourceQuote, extra = {}) => call("capture", { source: "assistant", sourceQuote, candidate: { kind: "decision", title: sourceQuote.slice(0, 60), content: sourceQuote }, ...extra }),
      save: content => call("save", { apply: true, candidate: { kind: "decision", title: content.slice(0, 60), content, verification: "verified" } }),
    };
  }
  const fact = number => `Quartz service ${number} writes its ledger to PostgreSQL.`;

  const session = openSession(first);
  await session.user("Review the ledger services.");
  await session.reply(fact(1));
  assert.equal((await session.capture(fact(1))).reason, "canonical-vault-unconfirmed", "a fallback vault nobody saved to stays refused");
  assert.equal(fs.existsSync(projects), false, "a refused capture provisions nothing");

  await session.user("I authorize the memory_curator save.");
  assert.equal((await session.save(fact(2))).outcome, "saved", "naming the tool is explicit memory-management intent");
  await session.reply(fact(3));
  assert.equal((await session.capture(fact(3))).outcome, "saved-labeled", "an explicit save confirms the vault for the session that made it");

  const other = openSession(second);
  await other.user("Review the ledger services.");
  await other.reply(fact(4));
  assert.equal((await other.capture(fact(4))).outcome, "saved-labeled", "a confirmed vault provisions the next project without another manual save");
  assert.equal(fs.readdirSync(projects).length, 2);

  // Quotes of text the provider returned as a thinking summary, or that the
  // model had only planned, used to get a bare reason code and spend the budget.
  await other.user("Review the ledger services again.");
  for (let i = 0; i < 3; i++) {
    const planned = await other.capture(fact(5));
    assert.equal(planned.reason, "source-quote-not-grounded");
    assert.match(planned.hint, /one plain sentence of at most 150 characters/);
  }
  const nested = await other.capture(fact(5), { sourceQuote: undefined, candidate: { kind: "decision", title: "Quartz", content: fact(5), sourceQuote: fact(5) } });
  assert.match(nested.hint, /beside candidate/);
  await other.reply([5, 6, 7, 8].map(fact).join("\n"));
  for (const number of [5, 6, 7]) assert.equal((await other.capture(fact(number))).outcome, "saved-labeled", "rejections leave the save budget intact");
  assert.equal((await other.capture(fact(8))).reason, "capture-turn-limit", "three saves per turn");

  await other.user("Review the ledger port.");
  const asked = "Should the Quartz ledger require PORT in env.sh?";
  const required = "The Quartz ledger requires its port with ${PORT:?} in env.sh.";
  await other.reply(`${asked}\n${required}`);
  assert.equal((await other.capture(asked)).reason, "speculative-or-transient");
  assert.equal((await other.capture(required)).outcome, "saved-labeled", "a question mark in code is not doubt");

  await other.user("Review the ledger services once more.");
  for (let i = 0; i < 6; i++) assert.equal((await other.capture(fact(9))).reason, "source-quote-not-grounded");
  await other.reply(fact(9));
  assert.equal((await other.capture(fact(9))).reason, "capture-turn-limit", "rejections stay bounded");
  console.log("project memory self-save tests passed");
}
main().catch(error => { console.error(error); process.exitCode = 1; });
