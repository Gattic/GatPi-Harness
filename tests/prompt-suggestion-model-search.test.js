"use strict";

// Search behavior for /prompt-suggestions-model: the same fuzzy model picker and
// argument search/completions that /model exposes, without special-casing private UI.
const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const { requirePiPackageRoot } = require("./helpers/pi-install");
const { tmpFixture } = require("./helpers/tmp-fixture");

const piRoot = requirePiPackageRoot("prompt suggestion model search tests");
if (!piRoot) process.exit(0);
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

const theme = { fg: (_color, text) => text, bold: (text) => text };
const keybindings = {
  matches: (data, key) => {
    if (key === "tui.select.up") return data === "\x1b[A";
    if (key === "tui.select.down") return data === "\x1b[B";
    if (key === "tui.select.pageUp") return data === "\x1b[5~";
    if (key === "tui.select.pageDown") return data === "\x1b[6~";
    if (key === "tui.select.confirm") return data === "\r";
    if (key === "tui.select.cancel") return data === "\x1b";
    return false;
  },
};
const tui = { requestRender() {} };

(async () => {
  const jiti = createJiti(path.resolve("extensions/prompt-suggestions/index.ts"), { interopDefault: true, alias });
  const selector = await jiti.import(path.resolve("extensions/prompt-suggestions/model-selector.ts"));
  const {
    availableSuggestionModels,
    filterSuggestionModels,
    PromptSuggestionModelSelector,
    suggestionModelCompletions,
  } = selector;

  const models = availableSuggestionModels({
    getAvailable: () => [
      { provider: "openai", id: "gpt-5-mini", name: "GPT-5 mini", label: "fast" },
      { provider: "openai", id: "gpt-5-mini", name: "GPT-5 mini", label: "fast" },
      { provider: "anthropic", id: "claude-sonnet-4", name: "Claude Sonnet 4" },
      { provider: "openai", id: "gpt-5", name: "GPT-5" },
      { provider: "openrouter", id: "openai/gpt-5", name: "OpenAI GPT-5" },
      { provider: "llama", id: "llama-3.2-3b", rank: 0 },
      { provider: "gemma", id: "gemma-3-12b", rank: 5 },
      { provider: "", id: "missing-provider" },
      null,
    ],
  });
  assert.deepEqual(
    models.map((model) => `${model.provider}/${model.id}`),
    [
      "anthropic/claude-sonnet-4",
      "gemma/gemma-3-12b",
      "llama/llama-3.2-3b",
      "openai/gpt-5",
      "openai/gpt-5-mini",
      "openrouter/openai/gpt-5",
    ],
    "available models are deduplicated and sorted like the previous picker",
  );

  const refs = (query) => filterSuggestionModels(models, query).map((model) => `${model.provider}/${model.id}`);
  assert.deepEqual(refs("anthropic/claude"), ["anthropic/claude-sonnet-4"], "provider-prefixed search matches one model");
  assert.deepEqual(refs("mini"), ["openai/gpt-5-mini"], "model IDs are searchable");
  assert.deepEqual(refs("fast"), ["openai/gpt-5-mini"], "model labels are searchable");
  assert.deepEqual(refs("claude sonnet"), ["anthropic/claude-sonnet-4"], "names are searchable with spaces");
  const direct = refs("openai/gpt-5");
  assert.ok(direct.includes("openai/gpt-5"), "exact provider/model search includes the direct model");
  assert.ok(direct.indexOf("openai/gpt-5") < direct.indexOf("openrouter/openai/gpt-5"), "direct provider matches rank before proxy IDs");
  assert.equal(refs("3b")[0], "llama/llama-3.2-3b", "rank penalty keeps better boundary matches first");

  const completions = suggestionModelCompletions(
    { getAvailable: () => models },
    "claude",
  );
  assert.deepEqual(completions, [
    { value: "anthropic/claude-sonnet-4", label: "claude-sonnet-4", description: "anthropic" },
  ], "argument completions expose provider/model values like /model");
  assert.equal(suggestionModelCompletions({ getAvailable: () => models }, "zzzz"), null, "no matches completes nothing");

  let selected;
  const component = new PromptSuggestionModelSelector({
    tui, theme, keybindings, models,
    currentRef: "openai/gpt-5-mini",
    initialQuery: "",
    done: (value) => { selected = value; },
  });
  assert.match(component.render(80).join("\n"), /gpt-5-mini · fast \[openai\]/, "the picker renders searchable model labels");
  component.handleInput("c");
  component.handleInput("l");
  component.handleInput("a");
  component.handleInput("u");
  component.handleInput("d");
  component.handleInput("e");
  const filteredText = component.render(80).join("\n");
  assert.match(filteredText, /claude-sonnet-4/, "typing filters the list to matching models");
  assert.doesNotMatch(filteredText, /gpt-5-mini · fast/, "typing hides non-matching models");
  component.handleInput("\r");
  assert.equal(selected, "anthropic/claude-sonnet-4", "Enter selects the top filtered model");

  let cancelled = "unset";
  const cancellable = new PromptSuggestionModelSelector({
    tui, theme, keybindings, models,
    initialQuery: "claude",
    done: (value) => { cancelled = value; },
  });
  cancellable.handleInput("\x1b");
  assert.equal(cancelled, null, "Escape cancels the picker");

  let noMatchSelected = "unset";
  const noMatch = new PromptSuggestionModelSelector({
    tui, theme, keybindings, models,
    initialQuery: "zzzz",
    done: (value) => { noMatchSelected = value; },
  });
  assert.match(noMatch.render(80).join("\n"), /No matching models/, "an empty search is explicit");
  noMatch.handleInput("\r");
  assert.equal(noMatchSelected, "unset", "Enter with no matches does not select a model");

  const extension = await jiti.import(path.resolve("extensions/prompt-suggestions/index.ts"));
  const hooks = new Map();
  const commands = new Map();
  const listeners = new Map();
  const api = {
    on: (event, handler) => hooks.set(event, handler),
    registerCommand: (name, definition) => commands.set(name, definition),
    getCommands: () => [...commands.keys()].map((name) => ({ name, source: "extension" })),
    registerTool() {},
    events: { on: (event, listener) => listeners.set(event, listener), emit: (event, value) => listeners.get(event)?.(value) },
  };
  (extension.default || extension)(api);
  const command = commands.get("prompt-suggestions-model");

  const cwd = tmpFixture("pi-prompt-model-search-");
  process.env.PI_PROMPT_SUGGESTIONS_CONFIG = path.join(cwd, "prompt-suggestions.json");
  delete process.env.PI_PROMPT_SUGGESTIONS_MODEL;
  fs.writeFileSync(process.env.PI_PROMPT_SUGGESTIONS_CONFIG, JSON.stringify({ schemaVersion: 1, provider: "openai", modelId: "gpt-5-mini" }));
  const savedModel = () => JSON.parse(fs.readFileSync(process.env.PI_PROMPT_SUGGESTIONS_CONFIG, "utf8"));

  const notifications = [];
  const registry = {
    getAvailable: () => models,
    find: (provider, modelId) => models.find((model) => model.provider === provider && model.id === modelId),
    hasConfiguredAuth: () => true,
    complete: async () => ({ stopReason: "stop", content: [] }),
  };
  let customComponent;
  const ctx = {
    cwd,
    mode: "tui",
    modelRegistry: registry,
    isIdle: () => true,
    sessionManager: { getLeafId: () => "leaf", getBranch: () => [] },
    ui: {
      notify: (message, level) => notifications.push({ message, level }),
      setEditorComponent() {},
      custom: (factory) => new Promise((resolve) => {
        customComponent = factory(tui, theme, keybindings, resolve);
      }),
      select: async () => undefined,
    },
  };
  hooks.get("session_start")(null, ctx);

  assert.equal(command.getArgumentCompletions("claude")?.[0]?.value, "anthropic/claude-sonnet-4", "the registered command offers argument completions");

  // An exact provider/modelId still saves immediately, as /model switches immediately on an exact match.
  let customUsed = false;
  ctx.ui.custom = (factory) => {
    customUsed = true;
    return new Promise((resolve) => { customComponent = factory(tui, theme, keybindings, resolve); });
  };
  await command.handler("openai/gpt-5", ctx);
  assert.equal(customUsed, false, "an exact match saves without opening the picker");
  assert.deepEqual([savedModel().provider, savedModel().modelId], ["openai", "gpt-5"]);

  // Argument search opens the same picker prefiltered by the query.
  customComponent = undefined;
  const searchPending = command.handler("claude", ctx);
  assert.ok(customComponent, "a non-exact query opens the searchable picker");
  const searchText = customComponent.render(80).join("\n");
  assert.match(searchText, /claude-sonnet-4/, "the argument prefilters the picker");
  assert.doesNotMatch(searchText, /gpt-5-mini/, "the argument prefilters unrelated models out");
  customComponent.handleInput("\r");
  await searchPending;
  assert.deepEqual([savedModel().provider, savedModel().modelId], ["anthropic", "claude-sonnet-4"]);
  assert.match(notifications.at(-1).message, /saved machine-wide: anthropic\/claude-sonnet-4/, "selection saves the machine-wide model");

  // With no argument the picker starts on the current model and Escape changes nothing.
  const beforeCancel = fs.readFileSync(process.env.PI_PROMPT_SUGGESTIONS_CONFIG, "utf8");
  const cancelPending = command.handler("", ctx);
  assert.ok(customComponent, "an empty command opens the searchable picker");
  customComponent.handleInput("\x1b");
  await cancelPending;
  assert.equal(fs.readFileSync(process.env.PI_PROMPT_SUGGESTIONS_CONFIG, "utf8"), beforeCancel, "cancelling saves nothing");

  // Non-TUI modes keep the existing select fallback and usage validation.
  ctx.mode = "rpc";
  ctx.ui.select = async () => "openai/gpt-5-mini";
  await command.handler("", ctx);
  assert.deepEqual([savedModel().provider, savedModel().modelId], ["openai", "gpt-5-mini"], "the RPC fallback still selects a model");
  notifications.length = 0;
  await command.handler("not-a-model-ref", ctx);
  assert.match(notifications.at(-1).message, /Usage: \/prompt-suggestions-model/, "invalid fallback arguments keep the usage error");

  console.log("prompt suggestion model search tests passed");
})().catch((error) => { console.error(error); process.exitCode = 1; });
