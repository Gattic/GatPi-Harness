"use strict";

// Replays the live turn that lost an explicit save request: the operator types
// in pi-dash, whose bridge announces the prompt and submits it as an extension
// message, and the reasoning runtime attaches its context message before the
// model calls memory_curator.
const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const { OPERATOR_PROMPT_EVENT } = require("../src/operator-prompt");
const { createRuntime } = require("./helpers/codemode-runtime");
const { requirePiPackageRoot } = require("./helpers/pi-install");
const { tmpFixture } = require("./helpers/tmp-fixture");

if (!requirePiPackageRoot("memory curator operator prompt integration")) process.exit(0);

(async () => {
  const cwd = tmpFixture("pi-curator-operator-");
  const vault = path.join(cwd, "vault");
  fs.mkdirSync(path.join(vault, ".obsidian"), { recursive: true });
  Object.assign(process.env, {
    PI_EXTENSION_TELEMETRY: "0", PI_JEV_TURN_INTENT: "off", PI_MEMORY_CURATOR: "1", PI_OBSIDIAN: "1", PI_OBSIDIAN_VAULT: vault,
    PI_PROJECT_MEMORY: "1", PI_PROJECT_MEMORY_POSTURE: "env", PI_PROJECT_MEMORY_STAGE: "M1", PI_PROJECT_MEMORY_HOLD: "M1",
    PI_PROJECT_MEMORY_READS: "1", PI_PROJECT_MEMORY_WRITES: "1",
  });

  let bus;
  const runtime = await createRuntime({
    cwd,
    extensions: [".pi/extensions/memory-explorer/index.ts"],
    extensionFactories: [pi => {
      bus = pi.events;
      // The reasoning runtime's context message, returned from before_agent_start.
      pi.on("before_agent_start", () => ({ message: { customType: "cognitive-automation", content: "## Cognitive context update", display: false } }));
    }],
  });
  const { session, faux, ai } = runtime;
  try {
    async function save(title, submit) {
      const candidate = { kind: "procedure", title, content: `${title} is a verified procedure.`, verification: "verified" };
      faux.setResponses([
        ai.fauxAssistantMessage([ai.fauxToolCall("memory_curator", { operation: "save", input: { apply: true, candidate } })], { stopReason: "toolUse" }),
        ai.fauxAssistantMessage("done"),
      ]);
      await submit(`Save the ${title} memory note now, in one call.`);
      const receipt = session.messages.findLast(message => message.role === "toolResult" && message.toolName === "memory_curator");
      assert.ok(session.messages.some(message => message.customType === "cognitive-automation"), "the injected context message reached the turn");
      return `${receipt.details.outcome}: ${receipt.content.map(part => part.text).join("")}`;
    }

    assert.match(await save("terminal", text => session.prompt(text)), /^saved: /, "a prompt typed in the terminal authorizes its explicit save");
    assert.match(await save("dashboard", async text => {
      bus.emit(OPERATOR_PROMPT_EVENT, { text });
      await session.sendUserMessage(text);
    }), /^saved: /, "a prompt the operator sends from pi-dash authorizes its explicit save");
    assert.match(await save("continuation", text => session.sendUserMessage(text)), /^blocked: memory_curator save requires explicit current-user/,
      "an extension prompt without the operator announcement stays unauthorized");
  } finally {
    await runtime.close();
  }
  console.log("memory curator operator prompt integration passed");
})().catch(error => { console.error(error); process.exitCode = 1; });
