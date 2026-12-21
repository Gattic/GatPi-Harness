#!/usr/bin/env node
"use strict";
const { assertPrivateMode } = require("./helpers/capabilities");

const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const { tmpFixture } = require("./helpers/tmp-fixture");
const {
  MAX_DIRECTION_CHARS,
  MAX_PLAN_FOCUS_CHARS,
  configPath,
  formatModelRef,
  inspectModelConfig,
  parseModelRef,
  readModelConfig,
  requestModelSuggestion,
  writeModelConfig,
} = require("../src/prompt-suggestion-model.js");

const fixture = tmpFixture("pi-prompt-suggestion-model-");
const env = { ...process.env, PI_PROMPT_SUGGESTIONS_CONFIG: path.join(fixture, "agent", "prompt-suggestions.json") };
delete env.PI_PROMPT_SUGGESTIONS_MODEL;

assert.deepEqual(parseModelRef("openai-codex/gpt-6-astra"), { provider: "openai-codex", modelId: "gpt-6-astra" });
assert.deepEqual(parseModelRef("openrouter/anthropic/claude-sonnet-4.5"), { provider: "openrouter", modelId: "anthropic/claude-sonnet-4.5" });
assert.equal(parseModelRef("missing-separator"), null);
assert.equal(parseModelRef("/missing-provider"), null);
assert.equal(parseModelRef("provider/"), null);
assert.equal(parseModelRef("provider/model with space"), null);

(async () => {
  const agentEnv = { ...env, PI_CODING_AGENT_DIR: path.join(fixture, "agent-dir") };
  delete agentEnv.PI_PROMPT_SUGGESTIONS_CONFIG;
  assert.equal(configPath(agentEnv), path.join(fixture, "agent-dir", "prompt-suggestions.json"), "the default config lives in the machine-wide agent directory");
  assert.equal(readModelConfig({ env: { ...agentEnv, PI_PROMPT_SUGGESTIONS_MODEL: "missing-separator" } }).reasonCode, "invalid-config", "an invalid model override fails explicitly");

  const missing = readModelConfig({ env });
  assert.equal(missing.ok, false);
  assert.equal(missing.reasonCode, "model-not-configured", "an unset machine-wide model is explicit, not a Hermes fallback");
  assert.equal(missing.file, env.PI_PROMPT_SUGGESTIONS_CONFIG);

  const saved = writeModelConfig({ provider: "openai-codex", modelId: "gpt-6-astra" }, { env });
  assert.equal(saved.ok, true);
  assert.equal(formatModelRef(saved.config), "openai-codex/gpt-6-astra");
  assertPrivateMode(saved.file, 0o600, "the machine-wide model config stays private");
  const loaded = readModelConfig({ env });
  assert.equal(loaded.ok, true);
  assert.deepEqual(loaded.config, { provider: "openai-codex", modelId: "gpt-6-astra" });
  assert.equal(loaded.source, "file");

  const envOverride = readModelConfig({ env: { ...env, PI_PROMPT_SUGGESTIONS_MODEL: "anthropic/claude-sonnet-5-5" } });
  assert.equal(envOverride.ok, true);
  assert.deepEqual(envOverride.config, { provider: "anthropic", modelId: "claude-sonnet-5-5" });
  assert.equal(envOverride.source, "environment");

  fs.writeFileSync(env.PI_PROMPT_SUGGESTIONS_CONFIG, "{not json");
  const invalid = readModelConfig({ env });
  assert.equal(invalid.ok, false);
  assert.equal(invalid.reasonCode, "invalid-config");
  writeModelConfig({ provider: "openai-codex", modelId: "gpt-6-astra" }, { env });

  const model = { provider: "openai-codex", id: "gpt-6-astra" };
  const registry = {
    find: (provider, modelId) => provider === model.provider && modelId === model.id ? model : undefined,
    hasConfiguredAuth: (candidate) => candidate === model,
    complete: async () => ({ stopReason: "stop", content: [{ type: "text", text: "Run the focused tests and verify the result." }] }),
  };
  const inspection = inspectModelConfig(registry, { env });
  assert.equal(inspection.ok, true);
  assert.equal(inspection.modelRef, "openai-codex/gpt-6-astra");
  assert.equal(inspection.available, true);
  assert.equal(inspection.authConfigured, true);

  const packet = { publicRecentContext: "[user] Inspect the project", skillContext: null };
  const calls = [];
  const recordingRegistry = {
    ...registry,
    complete: async (selected, context, options) => {
      calls.push({ selected, context, options });
      return { stopReason: "stop", content: [{ type: "text", text: "Run the focused tests and verify the result." }] };
    },
  };
  const result = await requestModelSuggestion({ registry: recordingRegistry, config: loaded.config, packet, signal: new AbortController().signal });
  assert.equal(result.value, "Run the focused tests and verify the result.");
  assert.equal(calls.length, 1);
  assert.equal(calls[0].selected, model, "the configured model must be resolved through the registry");
  assert.match(calls[0].context.systemPrompt, /Return ONLY one complete prompt that creates durable, self-sustaining progress rather than only addressing the immediate next action/, "the model receives the self-sustaining suggestion instruction");
  assert.match(calls[0].context.messages[0].content[0].text, /Recent chat context:\n\[user\] Inspect the project/, "the model receives the bounded public context");
  assert.equal(calls[0].options.signal instanceof AbortSignal, true, "cancellation propagates to the provider call");

  const shaped = await requestModelSuggestion({ registry: recordingRegistry, config: loaded.config, packet: { ...packet, direction: "focus on the failing tests, keep it short" } });
  assert.equal(shaped.value, "Run the focused tests and verify the result.");
  assert.equal(calls.length, 2);
  assert.match(calls[1].context.systemPrompt, /When a direction for the next prompt is supplied/, "the model is told to follow the supplied direction");
  assert.match(calls[1].context.messages[0].content[0].text, /Direction for the next prompt:\nfocus on the failing tests, keep it short/, "the direction reaches the model with the bounded context");
  await assert.rejects(
    () => requestModelSuggestion({ registry, config: loaded.config, packet: { ...packet, direction: "api_key=abcdefghijklmnopqrst" } }),
    (error) => error.reasonCode === "privacy",
    "secret-bearing directions are rejected before a provider call",
  );
  await assert.rejects(
    () => requestModelSuggestion({ registry, config: loaded.config, packet: { ...packet, direction: "x".repeat(MAX_DIRECTION_CHARS + 1) } }),
    (error) => error.reasonCode === "invalid-packet",
    "overlong directions are rejected",
  );

  // Suggestions stay on the plan: no unlisted process documents, no added or tightened restrictions.
  const systemPrompt = calls[0].context.systemPrompt;
  assert.match(systemPrompt, /Do not suggest drafting, preparing, auditing, reviewing or revising an approval, sign-off, readiness, intake, decision or evidence-request document/, "process documents are not suggested");
  assert.match(systemPrompt, /unless the plan focus lists that document or the user's latest message asked for it/, "a document the plan lists or the user asked for stays allowed");
  assert.match(systemPrompt, /Do not suggest re-auditing or another revision of something already reviewed or revised once/, "a revised document is not sent around again");
  assert.match(systemPrompt, /The user is the only owner, approver and reviewer\. Do not suggest contacting, assigning, routing to or waiting for other owners, approvers or sign-off roles/, "no committee is suggested");
  assert.match(systemPrompt, /Never include restrictions, limits, holds, gate statuses or conditions, whether new or copied from earlier messages/, "restrictions are not carried from one suggestion into the next");
  assert.match(systemPrompt, /Never add a restriction the user did not state and never make one stricter/, "restrictions are neither added nor tightened");
  assert.match(systemPrompt, /advances an open outcome it lists through the larger plan/, "the plan focus continues through the whole plan");
  assert.match(systemPrompt, /When it reports drift[^.]*suggest returning to the open outcome it names and continuing the plan/, "drift is answered by the way back and continued progress");
  assert.match(systemPrompt, /Prefer a durable instruction over a one-step errand/, "suggestions should prefer durable continuation over a one-step errand");
  assert.match(systemPrompt, /bounded autonomous iteration for repeated work-until-complete tasks, and registered background runs with monitoring for long-running jobs/, "suggestions know the durable continuation mechanisms");
  assert.match(systemPrompt, /Do not suggest a status check, single retry or one-step follow-up when one prompt can authorize the remaining work to a verified outcome/, "one prompt should carry the remaining work when possible");
  assert.doesNotMatch(calls[0].context.messages[0].content[0].text, /Plan focus:/, "without a plan anchor the request is unchanged");

  const planFocus = "Plan: PLAN-10 cross-project workspaces (PLAN-10-cross-project-workspaces.md) · outcomes 5/6\nOpen: M6 Integration and acceptance";
  await requestModelSuggestion({ registry: recordingRegistry, config: loaded.config, packet: { ...packet, planFocus, direction: "keep it short" } });
  assert.match(calls[2].context.messages[0].content[0].text, /Plan focus:\nPlan: PLAN-10 cross-project workspaces[^\n]*\nOpen: M6 Integration and acceptance\n\nDirection for the next prompt:\nkeep it short$/, "the plan focus reaches the model between the context and the direction");
  await assert.rejects(
    () => requestModelSuggestion({ registry, config: loaded.config, packet: { ...packet, planFocus: "x".repeat(MAX_PLAN_FOCUS_CHARS + 1) } }),
    (error) => error.reasonCode === "invalid-packet",
    "an overlong plan focus is rejected",
  );

  await assert.rejects(
    () => requestModelSuggestion({ registry, config: { provider: "anthropic", modelId: "missing" }, packet }),
    (error) => error.reasonCode === "model-unavailable",
    "a configured model absent from the registry fails explicitly",
  );
  await assert.rejects(
    () => requestModelSuggestion({ registry: undefined, config: loaded.config, packet }),
    (error) => error.reasonCode === "model-unavailable",
    "a missing model registry fails explicitly",
  );
  await assert.rejects(
    () => requestModelSuggestion({ registry, config: loaded.config, packet: { publicRecentContext: "context", rawTranscript: "private" } }),
    (error) => error.reasonCode === "invalid-packet",
    "unsupported packet fields are rejected",
  );
  await assert.rejects(
    () => requestModelSuggestion({ registry, packet }),
    (error) => error.reasonCode === "model-not-configured",
    "a missing model configuration is explicit",
  );
  await assert.rejects(
    () => requestModelSuggestion({ registry: { ...registry, complete: async () => ({ stopReason: "aborted", content: [] }) }, config: loaded.config, packet }),
    (error) => error.reasonCode === "cancelled",
    "provider cancellation is classified",
  );
  await assert.rejects(
    () => requestModelSuggestion({ registry: { ...registry, complete: async () => ({ stopReason: "stop", content: [] }) }, config: loaded.config, packet }),
    (error) => error.reasonCode === "invalid-suggestion",
    "an empty response is not accepted as a suggestion",
  );
  await assert.rejects(
    () => requestModelSuggestion({ registry, config: loaded.config, packet: { publicRecentContext: "api_key=abcdefghijklmnopqrst" } }),
    (error) => error.reasonCode === "privacy",
    "secret-bearing context is rejected before a provider call",
  );
  await assert.rejects(
    () => requestModelSuggestion({ registry: { ...registry, complete: async () => ({ stopReason: "stop", content: [{ type: "text", text: "api_key=abcdefghijklmnopqrst" }] }) }, config: loaded.config, packet }),
    (error) => error.reasonCode === "privacy",
    "secret-bearing model output is rejected",
  );

  console.log("prompt suggestion model checks passed");
})().catch((error) => { console.error(error); process.exitCode = 1; });
