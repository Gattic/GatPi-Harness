"use strict";

const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const { CAPTURE_GUIDANCE } = require("../src/project-memory-capture");
const { createRuntime } = require("./helpers/codemode-runtime");
const { requirePiPackageRoot } = require("./helpers/pi-install");
const { tmpFixture } = require("./helpers/tmp-fixture");

if (!requirePiPackageRoot("memory capture prompt integration")) process.exit(0);

(async () => {
  const cwd = tmpFixture("pi-capture-prompt-");
  const vault = path.join(cwd, "vault");
  fs.mkdirSync(path.join(vault, ".obsidian"), { recursive: true });
  Object.assign(process.env, {
    PI_HARNESS_AWARE: "1", PI_ROADMAP: "1", PI_REPO_CONTEXT: "1", PI_REPO_CONTEXT_INJECT: "0",
    PI_OBSIDIAN: "1", PI_OBSIDIAN_VAULT: vault, PI_OBSIDIAN_AUTO_AWARE: "1", PI_OBSIDIAN_AUTO_STATUS: "1",
    PI_JEV_TURN_INTENT: "off", PI_EXTENSION_TELEMETRY: "0", PI_MEMORY_CURATOR: "1",
    PI_PROJECT_MEMORY: "1", PI_PROJECT_MEMORY_POSTURE: "env", PI_PROJECT_MEMORY_STAGE: "M1",
    PI_PROJECT_MEMORY_HOLD: "M1", PI_PROJECT_MEMORY_READS: "1", PI_PROJECT_MEMORY_WRITES: "1", PI_PROJECT_MEMORY_AUTO_SAVE: "1",
  });

  // Register a rule after all three awareness hooks: even a late full-prompt
  // replacement could hide it while leaving the earlier capture rule intact.
  const lateRule = "Synthetic trailing prompt rule.";
  const runtime = await createRuntime({
    cwd,
    extensions: ["harness-awareness", "memory-explorer", "obsidian", "repo-context", "roadmap"]
      .map(name => `.pi/extensions/${name}/index.ts`),
    extensionFactories: [pi => {
      pi.on("before_agent_start", event => { event.systemPromptOptions.promptGuidelines.push(lateRule); });
    }],
  });
  const { session, faux, ai } = runtime;
  try {
    // Pi records structured sections even when it projects a different prompt
    // onto the request. Read the provider's context, not session.messages.
    async function providerPrompt(start) {
      let prompt;
      faux.setResponses([context => {
        prompt = ai.getCurrentSystemPrompt(context.messages);
        return ai.fauxAssistantMessage("done");
      }]);
      await start();
      assert.ok(prompt, "the synthetic provider received a system prompt");
      return prompt;
    }

    const userPrompt = () => session.prompt("Review the manifest format in the Obsidian research notes.");
    const eligible = await providerPrompt(userPrompt);
    assert.equal(eligible.split(CAPTURE_GUIDANCE).length - 1, 1, "M1 capture instructions reach the provider exactly once");
    assert.ok(eligible.includes("Harness workflow tools active in this session"));
    assert.ok(eligible.includes("## Roadmap workflow"));
    assert.ok(eligible.includes("Obsidian research-memory tools are available"));
    assert.ok(eligible.includes(lateRule), "later extensions can still contribute rules");
    assert.equal(session.messages.filter(message => message.customType === "obsidian-awareness").length, 1, "the status probe remains a separate message");

    const extension = await providerPrompt(() => session.sendUserMessage("Continue the review."));
    assert.ok(!extension.includes(CAPTURE_GUIDANCE), "extension work cannot inherit the settled user's capture rule");
    assert.ok((await providerPrompt(userPrompt)).includes(CAPTURE_GUIDANCE));
    const optedOut = await providerPrompt(() => session.prompt("Do not remember this. Explain the parser."));
    assert.ok(!optedOut.includes(CAPTURE_GUIDANCE), "an opt-out removes the previous turn's capture rule");
    assert.ok(!optedOut.includes("Obsidian research-memory tools are available"), "awareness stays intent-scoped");
    assert.ok(optedOut.includes(lateRule));

    // Input runs at enqueue time. Steering overtakes a follow-up, and neither
    // should change what the current assistant can capture before delivery.
    const first = "The Quartz importer uses immutable batch identifiers.";
    const second = "The Quartz exporter writes a single manifest per archive.";
    const capture = quote => ai.fauxAssistantMessage([ai.fauxToolCall("memory_curator", {
      operation: "capture", input: { source: "user", sourceQuote: quote, candidate: { kind: "decision", title: quote, content: quote } },
    })], { stopReason: "toolUse" });
    faux.setResponses([
      async () => {
        await session.sendUserMessage("Continue with the export.", { deliverAs: "followUp" });
        await session.steer(second, undefined, { source: "rpc" });
        return capture(first);
      },
      capture(second), ai.fauxAssistantMessage("done"),
      capture(second), ai.fauxAssistantMessage("done"),
    ]);
    await session.prompt(first);
    const receipts = session.messages.filter(m => m.role === "toolResult" && m.toolName === "memory_curator").map(m => m.details);
    assert.deepEqual(receipts.map(r => r.reason || r.outcome), ["saved-labeled", "saved-labeled", "current-user-turn-required"]);
  } finally {
    await runtime.close();
  }
  console.log("memory capture provider prompt integration passed");
})().catch(error => { console.error(error); process.exitCode = 1; });
