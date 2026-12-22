"use strict";

// Multi-login: alias logins per provider and prioritized account failover. Loads the real
// extension through Pi's jiti loader with the real built-in providers and a stub Pi API.

const assert = require("node:assert/strict");
const { createHash } = require("node:crypto");
const fs = require("node:fs");
const path = require("node:path");
const { requirePiPackageRoot } = require("./helpers/pi-install");

const { expandPriority, nextCandidate, isAccountFailure, validateConfig, loadConfig, CooldownStore, DirectoryModelStore } = require("../src/multi-login.js");
const { tmpFixture } = require("./helpers/tmp-fixture");

const model = (provider, id) => ({ provider, id, api: "test-api" });

// The product default configures nothing. A deployment's file replaces it, and the user's replaces both.
{
  const dir = tmpFixture("pi-multi-login-config-");
  const agentDir = path.join(dir, "agent");
  fs.mkdirSync(agentDir);
  const defaultFile = path.join(__dirname, "..", "config", "multi-login.json");
  const siteFile = path.join(dir, "site.json");
  const product = loadConfig({ agentDir, siteFile, defaultFile });
  assert.deepEqual([product.file, product.accounts, product.priority], [defaultFile, {}, []]);
  assert.deepEqual(expandPriority(product.priority, product.accounts), [], "no failover order");
  fs.writeFileSync(siteFile, JSON.stringify({ accounts: { anthropic: 2 }, priority: ["anthropic/opus"] }));
  assert.equal(loadConfig({ agentDir, siteFile, defaultFile }).file, siteFile);
  fs.writeFileSync(path.join(agentDir, "multi-login.json"), JSON.stringify({ priority: ["openai/astra"] }));
  const user = loadConfig({ agentDir, siteFile, defaultFile });
  assert.deepEqual([user.file, user.accounts], [path.join(agentDir, "multi-login.json"), {}], "the user's file replaces the deployment's as a whole");
  assert.throws(() => validateConfig({ accounts: {} }, "fixture"), /priority must be a list/);
}

function registry(models, signedIn) {
  return {
    find: (provider, id) => models.find((m) => m.provider === provider && m.id === id),
    hasConfiguredAuth: (m) => signedIn.has(m.provider),
  };
}

const config = validateConfig(
  { accounts: { anthropic: 2, openai: 2 }, priority: ["anthropic/opus", "openai/astra", "openai/sol"] },
  "fixture",
);
const entries = expandPriority(config.priority, config.accounts);
assert.deepEqual(
  entries.map((e) => `${e.provider}/${e.modelId}`),
  ["anthropic/opus", "anthropic-account-2/opus", "openai/astra", "openai-account-2/astra", "openai/sol", "openai-account-2/sol"],
  "each model is tried on every login before the next model",
);
const models = entries.map((e) => model(e.provider, e.modelId));
const all = new Set(["anthropic", "anthropic-account-2", "openai", "openai-account-2"]);

// The next usable entry below the failed model; unsigned and cooled accounts are skipped.
{
  const next = (failed, signedIn, cooldowns = {}) => nextCandidate(failed, entries, registry(models, signedIn), cooldowns)?.ref;
  assert.equal(next(model("anthropic", "opus"), all), "anthropic-account-2/opus");
  assert.equal(next(model("anthropic", "opus"), new Set(["anthropic", "openai"])), "openai/astra");
  assert.equal(next(model("anthropic-account-2", "opus"), all, { openai: Date.now() + 1000 }), "openai-account-2/astra");
  assert.equal(next(model("openai", "astra"), new Set(["openai"]), { openai: Date.now() + 1000 }), undefined, "a cooled provider is skipped for every model");
  assert.equal(next(model("openai-account-2", "sol"), all), undefined, "the list does not wrap back to higher priorities");
  assert.equal(next(model("google", "gemini"), all), "anthropic/opus", "a model outside the list falls back to the top");
}

// Only explicit exhaustion or auth failures trigger failover, not a generic 429.
for (const text of [
  "You're out of extra usage. Add more at claude.ai/settings/usage and keep going.",
  "You have hit your usage limit",
  '429 {"type":"error","error":{"type":"rate_limit_error","message":"You\'re out of extra usage. Add more at claude.ai/settings/usage and keep going."}}',
  '429 {"error":{"message":"No more usage available until reset"}}',
  "insufficient_quota",
  "You exceeded your current quota, please check your plan and billing details",
  "Your credit balance is too low to access the Anthropic API.",
  '401 {"type":"error","error":{"type":"authentication_error","message":"invalid x-api-key"}}',
  "OpenAI Codex token refresh failed (401)",
  // Google AI Ultra plan: Google's allowance text, and Pi's hint when Google sends none.
  "429 You've reached your monthly Google AI Ultra allowance in third-party apps. Switch to a Gemini API key (https://aistudio.google.com/apikey) or wait for it to reset. Resets in 12d 3h. Learn more: https://ai.dev/connect",
  "429 Too many requests. Monthly Google AI Ultra allowance reached (resets in 5h 19m). Use a Gemini API key until then. Learn more: https://ai.dev/connect",
]) {
  assert.equal(isAccountFailure({ stopReason: "error", errorMessage: text }), true, text);
}
for (const text of [
  '429 {"type":"rate_limit_error"}',
  '429 {"type":"error","error":{"type":"rate_limit_error","message":"This request would exceed your account\'s rate limit. Please try again later."}}',
  "429 Too many requests",
  "Rate limit reached for requests per minute",
  "429 quota for tokens per minute exceeded; retry later",
  // Google AI Ultra plan burst limit and a model outside the plan: the account itself is still usable.
  "429 Resource exhausted.",
  "429 Resource exhausted. gemini-4-hydrogen is not available on the Google AI Ultra plan. Choose another model.",
  "529 overloaded_error", "503 service unavailable", "fetch failed",
]) {
  assert.equal(isAccountFailure({ stopReason: "error", errorMessage: text }), false, text);
}

// Cooldowns persist across store instances and expire.
{
  const dir = tmpFixture("multi-login-state-");
  let now = 1_000;
  const store = new CooldownStore(path.join(dir, "state.json"), () => now);
  store.coolDown("anthropic", 1);
  assert.deepEqual(Object.keys(new CooldownStore(store.file, () => now).read()), ["anthropic"]);
  now += 60_001;
  assert.deepEqual(store.read(), {});
  fs.rmSync(dir, { recursive: true });
}

// Exact provider/account + model choices are independent per normalized absolute directory.
{
  const dir = tmpFixture("multi-login-models-");
  const store = new DirectoryModelStore(path.join(dir, "models"));
  const first = path.join(dir, "project-a");
  const second = path.join(dir, "project-b");
  assert.equal(store.read(first), undefined);
  store.write(first, { ...model("anthropic-account-2", "opus"), apiKey: "not-persisted" });
  const restarted = new DirectoryModelStore(store.dir);
  restarted.write(second, model("openai", "astra"));
  assert.deepEqual(restarted.read(`${first}/nested/..`), { provider: "anthropic-account-2", modelId: "opus" });
  store.write(first, model("openai", "sol"));
  assert.deepEqual(restarted.read(first), { provider: "openai", modelId: "sol" });
  assert.deepEqual(store.read(second), { provider: "openai", modelId: "astra" });
  const files = fs.readdirSync(store.dir);
  assert.equal(files.length, 2, "overwrites do not retain extra state or temporary files");
  for (const file of files) {
    assert.match(file, /^[a-f0-9]{64}\.json$/);
    const record = fs.readFileSync(path.join(store.dir, file), "utf8");
    assert.deepEqual(Object.keys(JSON.parse(record)), ["provider", "modelId"]);
    assert.ok(!record.includes(dir));
  }
  const invalid = new DirectoryModelStore(path.join(dir, "invalid"));
  invalid.write(first, model("anthropic", "opus"));
  const invalidFile = path.join(invalid.dir, fs.readdirSync(invalid.dir)[0]);
  fs.writeFileSync(invalidFile, "{");
  assert.throws(() => invalid.read(first), SyntaxError, "corrupt state is not silently discarded");
  fs.writeFileSync(invalidFile, '{"provider":"anthropic"}');
  assert.throws(() => invalid.read(first), /invalid directory model selection/);
  fs.rmSync(dir, { recursive: true });
}

const piPackageRoot = requirePiPackageRoot("multi-login extension tests");
if (!piPackageRoot) process.exit(0);

// Exercise the actual registered provider and native Pi transport; never contact a live endpoint.
async function assertAnthropicHandshake(provider) {
  const signal = new AbortController().signal;
  let authUrl;
  let exchanges = 0;
  const networkGuard = globalThis.fetch;
  const interaction = {
    signal,
    notify: (event) => { if (event.type === "auth_url") authUrl = new URL(event.url); },
    prompt: async (request) => request.type === "select" ? "copy_code" : `fixture-code#${authUrl.searchParams.get("state")}`,
  };
  globalThis.fetch = async (url, init) => {
    assert.equal(url, "https://platform.claude.com/v1/oauth/token");
    assert.equal(init.method, "POST");
    const body = JSON.parse(init.body);
    assert.ok(body.client_id);
    assert.equal(init.signal.aborted, false);
    if (exchanges++ === 0) {
      assert.equal(body.grant_type, "authorization_code");
      assert.equal(body.code, "fixture-code");
      assert.equal(body.state, authUrl.searchParams.get("state"));
      assert.equal(body.code_verifier, body.state);
      assert.equal(body.redirect_uri, authUrl.searchParams.get("redirect_uri"));
      assert.equal(authUrl.origin, "https://claude.ai");
      assert.equal(authUrl.searchParams.get("code_challenge_method"), "S256");
      assert.equal(authUrl.searchParams.get("code_challenge"), createHash("sha256").update(body.code_verifier).digest("base64url"));
      assert.ok(authUrl.searchParams.get("scope").split(" ").includes("user:inference"));
      assert.ok(authUrl.searchParams.get("scope").split(" ").includes("user:sessions:claude_code"));
    } else {
      assert.equal(body.grant_type, "refresh_token");
      assert.equal(body.refresh_token, "fixture-refresh");
      assert.equal(body.scope, undefined, "refresh preserves the native scope contract");
    }
    return new Response(JSON.stringify({
      access_token: `sk-ant-oat01-fixture-${exchanges}`,
      refresh_token: exchanges === 1 ? "fixture-refresh" : "fixture-refresh-rotated",
      expires_in: 3600,
    }), { status: 200, headers: { "content-type": "application/json" } });
  };
  try {
    assert.equal(provider.auth.oauth.isSubscription, true);
    const credential = await provider.auth.oauth.login(interaction);
    assert.equal(credential.type, "oauth");
    assert.deepEqual(await provider.auth.oauth.toAuth(credential), { apiKey: "sk-ant-oat01-fixture-1" });
    const refreshed = await provider.auth.oauth.refresh(credential, signal);
    assert.equal(refreshed.refresh, "fixture-refresh-rotated");
    assert.ok(refreshed.expires > Date.now());
    assert.deepEqual(await provider.auth.oauth.toAuth(refreshed), { apiKey: "sk-ant-oat01-fixture-2" });
    await assert.rejects(provider.auth.oauth.login({
      ...interaction,
      prompt: async (request) => request.type === "select" ? "copy_code" : "fixture-code#wrong-state",
    }), /OAuth state mismatch/);
    assert.equal(exchanges, 2, "bad OAuth state is rejected before token exchange");
  } finally {
    globalThis.fetch = networkGuard;
  }

  const nativeModel = provider.getModels().find((m) => m.id === "claude-opus-5-5");
  const requestModel = { ...nativeModel, baseUrl: "https://fixture.invalid" };
  const prompt = "You are an expert coding assistant operating inside pi, a coding agent harness.\n\nDo not edit credentials.\n\nPi documentation (read only when the user asks about pi itself):\n- Always read pi .md files completely and follow links to related docs (e.g., tui.md for TUI API details)\n\n<project_context>Keep this.</project_context>";
  const context = { messages: [
    { role: "system", content: prompt, timestamp: 0, toolsAdded: [{ name: "read", description: "Read a file", parameters: { type: "object", properties: {} } }] },
    { role: "user", content: "hello world this is a test message", timestamp: 1 },
  ] };
  const before = structuredClone(context);
  const events = [
    { type: "message_start", message: { id: "msg_fixture", type: "message", role: "assistant", model: nativeModel.id, content: [], stop_reason: null, stop_sequence: null, usage: { input_tokens: 5, output_tokens: 0 } } },
    { type: "content_block_start", index: 0, content_block: { type: "text", text: "" } },
    { type: "content_block_delta", index: 0, delta: { type: "text_delta", text: "ok" } },
    { type: "content_block_stop", index: 0 },
    { type: "message_delta", delta: { stop_reason: "end_turn", stop_sequence: null }, usage: { output_tokens: 1 } },
    { type: "message_stop" },
  ];
  for (const method of ["stream", "streamSimple"]) {
    for (const oauth of [true, false]) {
      let captured;
      let requests = 0;
      let payloadCalls = 0;
      let responseCalls = 0;
      const rawEvents = [];
      const apiKey = oauth ? "sk-ant-oat01-fixture-2" : "sk-ant-api03-fixture";
      const stream = provider[method](requestModel, context, {
        apiKey, maxRetries: 0, maxTokens: 32, signal,
        headers: { "x-fixture-header": "kept" },
        onPayload: async (body, actualModel) => {
          payloadCalls++;
          assert.equal(actualModel.provider, provider.id);
          return { ...body, metadata: { user_id: "fixture-user" } };
        },
        onResponse: async (response) => { responseCalls++; assert.equal(response.status, 200); },
        onProviderStreamEvent: async (event) => { rawEvents.push(event.type); },
        fetch: async (url, init) => {
          assert.equal(new URL(url).hostname, "fixture.invalid");
          requests++;
          const headers = new Headers(init.headers);
          assert.equal(headers.get("x-fixture-header"), "kept");
          assert.equal(headers.get("anthropic-version"), "2023-06-01");
          assert.equal(headers.get("authorization"), oauth ? `Bearer ${apiKey}` : null);
          assert.equal(headers.get("x-api-key"), oauth ? null : apiKey);
          if (oauth) {
            assert.equal(headers.get("x-app"), "cli");
            assert.match(headers.get("user-agent"), /^claude-cli\//);
            assert.ok(headers.get("anthropic-beta").includes("oauth-2025-04-20"));
            assert.ok(headers.get("anthropic-beta").includes("claude-code-20250219"));
          }
          captured = JSON.parse(init.body);
          return new Response(events.map((event) => `event: ${event.type}\ndata: ${JSON.stringify(event)}\n\n`).join(""), {
            status: 200, headers: { "content-type": "text/event-stream" },
          });
        },
      });
      assert.equal(typeof stream.result, "function", "native stream API remains synchronous");
      const result = await stream.result();
      assert.equal(result.stopReason, "stop", result.errorMessage);
      assert.equal(result.content[0].text, "ok");
      assert.equal(result.provider, provider.id);
      assert.equal(result.model, nativeModel.id);
      assert.equal(result.usage.input, 5);
      assert.equal(result.usage.output, 1);
      assert.equal(requests, 1);
      assert.equal(payloadCalls, 1);
      assert.equal(responseCalls, 1);
      assert.deepEqual(rawEvents, events.map((event) => event.type));
      assert.equal(captured.model, nativeModel.id);
      assert.equal(captured.max_tokens, 32);
      assert.deepEqual(captured.metadata, { user_id: "fixture-user" });
      assert.equal(captured.tools[0].name, oauth ? "Read" : "read");
      if (oauth) {
        assert.equal(captured.system[0].text, "x-anthropic-billing-header: cc_version=2.1.327.0f5; cc_entrypoint=sdk-cli; cch=a1c5f;");
        assert.equal(captured.system.filter((block) => block.text.startsWith("x-anthropic-billing-header:")).length, 1);
        assert.equal(captured.system[1].text, "You are Claude Code, Anthropic's official CLI for Claude.");
        assert.ok(captured.system[1].cache_control);
        assert.ok(captured.system[2].cache_control);
        assert.ok(!captured.system[2].text.includes("operating inside pi"));
        assert.ok(captured.system[2].text.includes("Do not edit credentials."));
        assert.ok(captured.system[2].text.endsWith("<project_context>Keep this.</project_context>"));
      } else {
        assert.equal(captured.system.length, 1);
        assert.equal(captured.system[0].text, prompt, "API-key request prompt remains byte-for-byte unchanged");
      }
      assert.deepEqual(context, before, "serialization never edits the stored transcript");
    }
  }
}

// An ACP server that asks the person a question with the options in
// ACP_MOCK_OPTIONS. Like server 1.5.2 it continues its turn with an answer, and
// takes a declined question for a cancelled turn: it ends the turn only when
// the client sends session/cancel. With ACP_MOCK_QUESTION=trust it asks its
// workspace-trust prompt instead, which a decline does not cancel: the server
// skips the workspace's hooks and goes on.
const MOCK_ACP_QUESTION_SERVER = String.raw`#!/usr/bin/env node
const fs = require("node:fs");
const readline = require("node:readline");
const trustPrompt = process.env.ACP_MOCK_QUESTION === "trust";
const send = (value) => process.stdout.write(JSON.stringify(value) + "\n");
const log = (entry) => fs.appendFileSync(process.env.ACP_MOCK_LOG, JSON.stringify(entry) + "\n");
const usage = { inputTokens: 1, outputTokens: 1, totalTokens: 2 };
let promptId;
const endTurn = (stopReason) => {
  if (promptId === undefined) return;
  send({ jsonrpc: "2.0", id: promptId, result: { stopReason, usage } });
  promptId = undefined;
};
readline.createInterface({ input: process.stdin }).on("line", (line) => {
  const message = JSON.parse(line);
  if (message.id !== undefined && message.method === undefined) {
    log({ response: message.result });
    if (message.result.outcome.outcome === "selected" || trustPrompt) endTurn("end_turn");
    return;
  }
  const reply = (result) => send({ jsonrpc: "2.0", id: message.id, result });
  if (message.method === "session/cancel") {
    log({ cancel: message.params });
    endTurn("cancelled");
  } else if (message.method === "initialize") reply({ protocolVersion: 1, agentCapabilities: {} });
  else if (message.method === "session/new") reply({ sessionId: "session-1", configOptions: [] });
  else if (message.method === "session/set_model") reply({});
  else if (message.method === "session/prompt") {
    promptId = message.id;
    send({
      jsonrpc: "2.0",
      id: 9001,
      method: "session/request_permission",
      params: {
        sessionId: "session-1",
        toolCall: {
          toolCallId: "interaction_0f1e2d3c",
          title: trustPrompt
            ? "Do you trust the authors of this workspace to execute automated agent hooks?"
            : "Which package manager should I use?",
          rawInput: {},
        },
        options: JSON.parse(process.env.ACP_MOCK_OPTIONS),
      },
    });
  } else if (message.id !== undefined) {
    send({ jsonrpc: "2.0", id: message.id, error: { code: -32601, message: "Method not found" } });
  }
});
`;

// The extension asks the person an ACP question through the live session's UI
// and answers the server with the option they chose; without a UI the question
// is declined. Either way the transcript keeps it.
async function acpQuestionTests(extension, acpProvider, questionRenderer) {
  const root = tmpFixture("multi-login-acp-question-");
  const server = path.join(root, "acp-server");
  fs.writeFileSync(server, MOCK_ACP_QUESTION_SERVER, { mode: 0o755 });
  fs.mkdirSync(path.join(root, "gemini", "antigravity-acp"), { recursive: true });
  fs.writeFileSync(path.join(root, "gemini", "antigravity-acp", "acp_token.json"), JSON.stringify({ refresh_token: "fixture" }));
  const log = path.join(root, "server.log");
  const saved = Object.fromEntries(
    ["AGY_ACP_BIN", "GEMINI_HOME", "ACP_MOCK_LOG", "ACP_MOCK_OPTIONS", "ACP_MOCK_QUESTION"].map((key) => [key, process.env[key]]),
  );
  Object.assign(process.env, { AGY_ACP_BIN: server, GEMINI_HOME: path.join(root, "gemini"), ACP_MOCK_LOG: log });
  const neon = acpProvider.getModels().find((candidate) => candidate.id === "gemini-4-neon");
  const packageManagers = [
    { optionId: "npm", name: "npm", kind: "allow_once" },
    { optionId: "pnpm", name: "pnpm", kind: "allow_once" },
  ];
  const trustOptions = [
    { optionId: "trust", name: "Trust Workspace", kind: "allow_once" },
    { optionId: "deny", name: "Don't Trust", kind: "reject_once" },
  ];
  async function turn(ctx, options = packageManagers, { question = "package", trusted = false } = {}) {
    // Each turn opens a fresh workspace, so the server it starts reads these settings.
    process.env.ACP_MOCK_OPTIONS = JSON.stringify(options);
    process.env.ACP_MOCK_QUESTION = question;
    const cwd = tmpFixture("multi-login-acp-cwd-");
    fs.rmSync(log, { force: true });
    const entriesBefore = extension.entries.length;
    await extension.handlers.get("session_start")({ reason: "reload" }, { ...ctx, cwd, isProjectTrusted: () => trusted });
    const context = { systemPrompt: "Be helpful", messages: [{ role: "user", content: "Set up the repo" }] };
    const events = [];
    // A turn the server never ends is aborted, so it fails the test instead of hanging it.
    const signal = AbortSignal.timeout(10_000);
    for await (const event of acpProvider.streamSimple(neon, context, { cwd, signal })) events.push(event);
    const entries = fs.readFileSync(log, "utf8").trim().split("\n").map((line) => JSON.parse(line));
    return {
      events,
      response: entries.find((item) => item.response)?.response,
      cancelled: entries.some((item) => item.cancel),
      // The transcript entries the turn added.
      entries: extension.entries.slice(entriesBefore),
    };
  }
  try {
    const selects = [];
    const answered = await turn({
      hasUI: true,
      ui: {
        notify: () => assert.fail("a question is not a refusal"),
        select: async (title, labels, options) => {
          selects.push({ title, labels, options });
          return "2. pnpm";
        },
      },
    });
    assert.equal(selects.length, 1, "the question is put to the person");
    assert.match(selects[0].title, /^Which package manager should I use\?/u);
    assert.deepEqual(selects[0].labels, ["1. npm", "2. pnpm"], "the person sees the server's options");
    assert.deepEqual(answered.response.outcome, { outcome: "selected", optionId: "pnpm" }, "the chosen option is the answer");
    assert.equal(answered.events.at(-1).type, "done", "the turn continues to its end");
    assert.equal(answered.cancelled, false, "an answered question does not cancel the turn");
    // The dialog showed the question and the row below records the answer, so no
    // entry repeats them in the transcript.
    assert.deepEqual(answered.entries, [], "an answered question adds no entry");

    // The question's row carries the answer in its arguments, which a rebuilt
    // server session and compaction read however the turn ends. This server asks
    // without reporting the call, so the row comes from the request.
    const answerRow = (result) =>
      result.events.at(-1).message.content.find((block) => block.type === "toolCall" && block.id === "interaction_0f1e2d3c");
    assert.equal(answerRow(answered)?.providerExecuted, true, "the reply has a row for the question");
    assert.deepEqual(
      answerRow(answered).arguments,
      { answer: "2. pnpm", question: "Which package manager should I use?", options: ["1. npm", "2. pnpm"] },
      "the question's row records the person's answer",
    );

    // pi-dash's dashboard and phone are offered the question beside the dialog; the
    // first answer wins and closes the dialog.
    const offered = [];
    extension.onEvent = (channel, data) => {
      offered.push({ channel, data });
      if (channel !== "question:request") return;
      data.handled = true;
      setTimeout(() => data.respond(0), 0);
    };
    const dialogs = [];
    const remotely = await turn({
      hasUI: true,
      ui: {
        notify: () => assert.fail("a question is not a refusal"),
        select: (_title, _labels, options) =>
          new Promise((resolve) => {
            dialogs.push(options.signal);
            options.signal.addEventListener("abort", () => resolve(undefined), { once: true });
          }),
      },
    });
    extension.onEvent = undefined;
    const request = offered.find((row) => row.channel === "question:request").data.request;
    assert.deepEqual(
      { text: request.text, options: request.options },
      { text: "Which package manager should I use?", options: ["1. npm", "2. pnpm"] },
      "pi-dash shows the question and the options the dialog shows",
    );
    assert.deepEqual(remotely.response.outcome, { outcome: "selected", optionId: "npm" }, "the remote choice is the answer");
    assert.equal(dialogs.length, 1, "the desktop dialog is offered at the same time");
    assert.equal(dialogs[0].aborted, true, "and closed once the question is answered remotely");
    assert.deepEqual(
      offered.filter((row) => row.channel === "question:settle").map((row) => row.data.id),
      [request.id],
      "the answered question is withdrawn from pi-dash",
    );
    assert.equal(answerRow(remotely).arguments.answer, "1. npm", "a remote answer is recorded like a desktop one");

    // Two options can share their text; the one the person picked is the answer.
    const duplicateLabels = [];
    const duplicate = await turn(
      {
        hasUI: true,
        ui: {
          notify: () => assert.fail("a question is not a refusal"),
          select: async (_title, labels) => {
            duplicateLabels.push(labels);
            return labels[1];
          },
        },
      },
      [
        { optionId: "cached", name: "Use the build", kind: "allow_once" },
        { optionId: "fresh", name: "Use the build", kind: "allow_once" },
      ],
    );
    assert.deepEqual(duplicateLabels[0], ["1. Use the build", "2. Use the build"], "repeated text stays distinguishable");
    assert.deepEqual(
      duplicate.response.outcome,
      { outcome: "selected", optionId: "fresh" },
      "the option picked is answered, not the first with the same text",
    );
    assert.deepEqual(duplicate.entries, []);
    assert.equal(
      answerRow(duplicate).arguments.answer,
      "2. Use the build",
      "the recorded answer names the option picked, not the first with the same text",
    );

    const headless = await turn({ hasUI: false, ui: { select: () => assert.fail("no UI to ask in") } });
    assert.deepEqual(headless.response.outcome, { outcome: "cancelled" }, "without a UI the question is declined");
    assert.equal(headless.events.at(-1).type, "done", "the turn ends by itself, not by the test's abort");
    assert.equal(headless.cancelled, true, "because Pi cancels the server's turn, which the server waits for");
    assert.equal(headless.events.at(-1).message.stopReason, "stop", "and it ends instead of failing");
    // Print mode prints the reply and a parent agent gets it back from a subagent,
    // so the reply says what was asked and what can be answered.
    const reply = headless.events.at(-1).message.content.filter((block) => block.type === "text").map((block) => block.text);
    assert.equal(
      reply.at(-1),
      "Unanswered question: Which package manager should I use?\n1. npm\n2. pnpm\nReply with your answer to continue.",
      "a session without a UI reports the unanswered question in its reply",
    );
    assert(
      !answered.events.at(-1).message.content.some((block) => block.type === "text" && /Unanswered question/u.test(block.text)),
      "an answered question adds nothing to the reply",
    );
    assert.deepEqual(headless.entries, [], "the reply, not an entry, records an unanswered question");
    assert.equal(answerRow(headless), undefined, "an unanswered question records no answer");

    // Pi answers the workspace-trust prompt from its own trust, without a dialog
    // and without a row note, so the decision is the one question with an entry.
    const noDialog = { select: () => assert.fail("a trust prompt is not put to the person") };
    // Text pads every line to the width it renders at.
    const draw = (entry) =>
      questionRenderer(entry, {}, { fg: (_color, text) => text })
        ?.render(120)
        .map((line) => line.trimEnd())
        .join("\n");
    const trusting = await turn({ hasUI: true, ui: { ...noDialog, notify: () => assert.fail("trust is no refusal") } }, trustOptions, {
      question: "trust",
      trusted: true,
    });
    assert.deepEqual(trusting.response.outcome, { outcome: "selected", optionId: "trust" });
    assert.deepEqual(trusting.entries.map((entry) => entry.type), ["acp-question"], "a trust decision adds an entry");
    assert.equal(trusting.entries[0].data.trust, true);
    assert.equal(trusting.entries[0].data.answer, "trust");
    assert.equal(
      draw(trusting.entries[0]),
      [
        "ACP workspace trust: Do you trust the authors of this workspace to execute automated agent hooks?",
        "  → Trust Workspace",
        "  Don't Trust",
        "Answered from Pi's trust in this project: the server runs the workspace's hooks.",
      ].join("\n"),
    );
    const notices = [];
    const distrusting = await turn({ hasUI: true, ui: { ...noDialog, notify: (notice) => notices.push(notice) } }, trustOptions, {
      question: "trust",
    });
    assert.deepEqual(distrusting.response.outcome, { outcome: "cancelled" });
    assert.equal(distrusting.cancelled, false, "a declined trust prompt does not cancel the turn");
    assert.equal(notices.length, 1, "the person is told the workspace was not trusted");
    assert.equal(distrusting.entries.length, 1);
    assert.equal(distrusting.entries[0].data.answer, undefined);
    assert.match(draw(distrusting.entries[0]), /\nDeclined: the server skips the workspace's hooks for this session\.$/u);
    // The entry type now records a trust decision only; a question for the person
    // stored by an earlier version is not drawn as one.
    assert.equal(
      draw({ data: { text: "Which package manager should I use?", trust: false, options: [{ id: "npm", name: "npm" }] } }),
      undefined,
    );
  } finally {
    for (const [key, value] of Object.entries(saved)) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
    await extension.handlers.get("session_shutdown")();
  }
}

const originalFetch = globalThis.fetch;
const originalAgentDir = process.env.PI_CODING_AGENT_DIR;
globalThis.fetch = async () => { throw new Error("multi-login test attempted an unmocked network request"); };

(async () => {
  const aiRoot = fs.existsSync(path.join(piPackageRoot, "node_modules", "@earendil-works", "pi-ai"))
    ? fs.realpathSync(path.join(piPackageRoot, "node_modules", "@earendil-works", "pi-ai"))
    : fs.realpathSync(path.resolve(piPackageRoot, "..", "ai"));
  const piTuiRoot = fs.existsSync(path.join(piPackageRoot, "node_modules", "@earendil-works", "pi-tui"))
    ? fs.realpathSync(path.join(piPackageRoot, "node_modules", "@earendil-works", "pi-tui"))
    : fs.realpathSync(path.resolve(piPackageRoot, "..", "tui"));
  const agentDir = tmpFixture("multi-login-agent-");
  process.env.PI_CODING_AGENT_DIR = agentDir;
  fs.writeFileSync(
    path.join(agentDir, "multi-login.json"),
    JSON.stringify({ accounts: { anthropic: 2 }, priority: ["anthropic/claude-opus-5-5", "anthropic-account-2/claude-opus-5-5"] }),
  );

  const jitiModule = require(require.resolve("jiti", { paths: [piPackageRoot] }));
  const createJiti = jitiModule.createJiti || jitiModule;
  const extensionFile = path.resolve("extensions/multi-login/index.ts");
  const jiti = createJiti(extensionFile, {
    interopDefault: true,
    alias: {
      "@earendil-works/pi-coding-agent": piPackageRoot,
      "@earendil-works/pi-ai/providers/all": path.join(aiRoot, "dist", "providers", "all.js"),
      "@earendil-works/pi-ai": aiRoot,
      "@earendil-works/pi-tui": piTuiRoot,
    },
  });
  const mod = await jiti.import(extensionFile);

  function loadExtension(ctx, setModelOverride) {
    const instance = {
      ctx,
      providers: [],
      virtualModels: [],
      handlers: new Map(),
      commands: [],
      selected: [],
      entryRenderers: new Map(),
      entries: [],
      // What pi-dash's bridge does with an event the extension emits; nothing by default.
      onEvent: undefined,
    };
    (mod.default || mod)({
      events: { emit: (channel, data) => instance.onEvent?.(channel, data), on: () => {} },
      registerProvider: (provider) => instance.providers.push(provider),
      registerEntryRenderer: (type, renderer) => instance.entryRenderers.set(type, renderer),
      appendEntry: (type, data) => instance.entries.push({ type, data }),
      registerVirtualModel: (definition) => instance.virtualModels.push(definition),
      registerCommand: (name) => instance.commands.push(name),
      setModel: async (m) => {
        if (setModelOverride) return setModelOverride(m);
        // Real Pi rejects the switch by throwing when the target has no usable credential.
        if (!instance.ctx.modelRegistry.hasConfiguredAuth(m)) throw new Error(`No API key for ${m.provider}/${m.id}`);
        const previousModel = instance.ctx.model;
        instance.selected.push(m);
        instance.ctx.model = m;
        if (previousModel?.provider !== m.provider || previousModel?.id !== m.id) {
          await instance.handlers.get("model_select")({ model: m, previousModel, source: "set" }, instance.ctx);
        }
        return true;
      },
      on: (event, handler) => instance.handlers.set(event, handler),
    });
    return instance;
  }
  const initial = loadExtension();
  const { providers, virtualModels, handlers, selected } = initial;

  // The ACP provider is registered by default; Anthropic's base and alias retain
  // the shaped transport and built-in OAuth flow.
  assert.deepEqual(providers.map((p) => p.id), ["anthropic", "google-antigravity-acp", "anthropic-account-2"]);
  assert.equal(virtualModels.length, 0, "failover switches real models; no virtual model is registered");
  const acpProvider = providers.find((provider) => provider.id === "google-antigravity-acp");
  assert(acpProvider);
  assert.equal(typeof acpProvider.auth.oauth.login, "function");
  // Pi's answer to the ACP workspace-trust prompt is a transcript entry, not a
  // transient toast (acpQuestionTests draws it).
  assert(initial.entryRenderers.has("acp-question"), "the ACP trust-decision renderer is registered");
  const questionRenderer = initial.entryRenderers.get("acp-question");
  assert.equal(questionRenderer({ data: {} }, {}, { fg: (_color, text) => text }), undefined, "an empty entry draws nothing");
  await acpQuestionTests(initial, acpProvider, questionRenderer);
  const anthropicProviders = providers.filter((provider) => provider.id === "anthropic" || provider.id.startsWith("anthropic-account-"));
  for (const provider of anthropicProviders) await assertAnthropicHandshake(provider);

  // The exact extension also loads in isolated children: registration and login
  // survive, but no hook may replace the selected provider/model or write state.
  const parentId = process.env.PI_SUBAGENT_PARENT_ID;
  const beforeChild = fs.readdirSync(agentDir);
  try {
    process.env.PI_SUBAGENT_PARENT_ID = "child-auth-regression";
    const child = loadExtension();
    assert.deepEqual(child.providers.map(p => p.id), providers.map(p => p.id));
    assert.equal(child.handlers.size, 0, "no child failover, cooldown or directory-model hooks");
    assert.deepEqual(child.commands, [], "no child cooldown reset command");
    assert.deepEqual(child.selected, [], "registration does not change the inherited model");
    const childAnthropicProviders = child.providers.filter((provider) => provider.id === "anthropic" || provider.id.startsWith("anthropic-account-"));
    for (const provider of childAnthropicProviders) {
      // builtinProviders() creates fresh instances per load; aliases within
      // this load must retain their own base provider's native OAuth callbacks.
      if (provider.id !== "anthropic") for (const operation of ["login", "refresh", "toAuth"]) assert.equal(provider.auth.oauth[operation], childAnthropicProviders[0].auth.oauth[operation]);
      await assertAnthropicHandshake(provider);
    }
    assert.equal(typeof child.providers.find((provider) => provider.id === "google-antigravity-acp")?.auth.oauth.login, "function");
    assert.deepEqual(fs.readdirSync(agentDir), beforeChild, "child registration writes no credential, cooldown or model files");
  } finally {
    if (parentId === undefined) delete process.env.PI_SUBAGENT_PARENT_ID;
    else process.env.PI_SUBAGENT_PARENT_ID = parentId;
  }
  const alias = providers.find((provider) => provider.id === "anthropic-account-2");
  const aliasModels = alias.getModels();
  assert.ok(aliasModels.some((m) => m.id === "claude-opus-5-5"));
  assert.ok(aliasModels.every((m) => m.provider === "anthropic-account-2"));
  assert.equal(typeof alias.auth.oauth.login, "function");
  assert.equal(await alias.auth.apiKey.resolve({ credential: undefined }), undefined, "aliases ignore ambient env keys");

  // Pi overlays the persisted pi.dev catalog (`pi update --models`) on its own built-in providers but not
  // on one an extension registers natively. A model newer than the bundled data must reach the base
  // provider and its aliases when Pi restores that catalog at refresh, and an older catalog must not.
  {
    const { getBuiltinModelDataGeneratedAt } = await jiti.import(path.join(aiRoot, "dist", "providers", "all.js"));
    const bundledAt = getBuiltinModelDataGeneratedAt() ?? 0;
    const futureModel = { ...providers.find((p) => p.id === "anthropic").getModels()[0], id: "claude-opus-9-9", provider: "anthropic" };
    const restoreCatalog = async (lastModified) => {
      const extension = loadExtension();
      const base = extension.providers.find((p) => p.id === "anthropic");
      await base.refreshModels({
        stored: { checkedAt: Date.now(), lastModified, models: [futureModel] },
        allowNetwork: false,
        signal: new AbortController().signal,
        publish: async ({ update }) => (update?.(), true),
      });
      return { base, alias: extension.providers.find((p) => p.id === "anthropic-account-2") };
    };
    const refreshed = await restoreCatalog(bundledAt + 1);
    assert.ok(refreshed.base.getModels().some((m) => m.id === futureModel.id), "the base provider offers the refreshed model");
    assert.ok(refreshed.alias.getModels().some((m) => m.id === futureModel.id && m.provider === "anthropic-account-2"), "each alias offers it under its own provider id");
    const outdated = await restoreCatalog(bundledAt);
    assert.ok(!outdated.base.getModels().some((m) => m.id === futureModel.id), "a catalog no newer than the bundled data is ignored");
  }

  const primary = model("anthropic", "claude-opus-5-5");
  const secondary = aliasModels.find((m) => m.id === "claude-opus-5-5");
  const firstCwd = path.join(agentDir, "project-a");
  const secondCwd = path.join(agentDir, "project-b");
  const savedModels = new DirectoryModelStore(path.join(agentDir, "multi-login-models"));
  function context(cwd = firstCwd, current = primary) {
    const notices = [];
    return {
      cwd,
      model: current,
      modelRegistry: registry([primary, secondary], new Set(["anthropic", "anthropic-account-2"])),
      sessionManager: { getBranch: () => [{ type: "model_change", provider: current.provider, modelId: current.id }] },
      notices,
      ui: { notify: (...args) => notices.push(args) },
    };
  }
  const ctx = context();
  initial.ctx = ctx;
  await handlers.get("session_start")({ reason: "startup" }, ctx);
  assert.deepEqual(savedModels.read(firstCwd), { provider: primary.provider, modelId: primary.id }, "first visit remembers the current model");
  const failure = (provider, errorMessage, modelId = "claude-opus-5-5") => ({ message: { role: "assistant", provider, model: modelId, stopReason: "error", errorMessage } });

  // Generic 429s preserve the error and model, do not notify/switch, and do not create cooldowns.
  const throttled = failure("anthropic", '429 {"error":{"type":"rate_limit_error","message":"This request would exceed your account\'s rate limit. Please try again later."}}');
  const unchanged = structuredClone(throttled);
  assert.equal(await handlers.get("message_end")(throttled, ctx), undefined);
  assert.deepEqual(throttled, unchanged);
  assert.deepEqual(selected, []);
  assert.deepEqual(ctx.notices, []);
  assert.equal(fs.existsSync(path.join(agentDir, "multi-login-state.json")), false);

  // Explicit exhausted usage, even in a 429, switches accounts immediately and is retryable.
  const result = await handlers.get("message_end")(failure("anthropic", '429 {"error":{"type":"rate_limit_error","message":"You\'re out of extra usage."}}'), ctx);
  assert.deepEqual(selected, [secondary], "the session moves to the next login of the same model");
  assert.deepEqual(savedModels.read(firstCwd), { provider: secondary.provider, modelId: secondary.id }, "failover persists the selected account");
  assert.match(result.message.errorMessage, /retrying on anthropic-account-2\/claude-opus-5-5/);
  assert.match(result.message.errorMessage, /rate limit retry/);
  assert.match(result.message.errorMessage, /You're out of extra usage/, "retain the original reason");

  // The last usable account keeps the original error and the session model.
  assert.equal(await handlers.get("message_end")(failure("anthropic-account-2", "usage limit"), ctx), undefined);
  assert.equal(selected.length, 1);
  // Transient errors are left to Pi's own retry.
  assert.equal(await handlers.get("message_end")(failure("anthropic", "529 overloaded_error"), ctx), undefined);

  // A rejected switch (missing credential or provider error) must not abort the turn or move the session.
  new CooldownStore(path.join(agentDir, "multi-login-state.json")).clear();
  const brokenCtx = context(path.join(agentDir, "broken-project"));
  const broken = loadExtension(brokenCtx, () => { throw new Error("No API key for anthropic-account-2/claude-opus-5-5"); });
  const brokenResult = await broken.handlers.get("message_end")(failure("anthropic", "429 You're out of extra usage."), brokenCtx);
  assert.equal(brokenResult, undefined, "a failed switch returns no retry directive");
  assert.deepEqual(broken.selected, []);
  assert.equal(brokenCtx.model, primary, "the session model is unchanged when the switch fails");
  assert.match(brokenCtx.notices[0][0], /Could not switch to anthropic-account-2\/claude-opus-5-5/);
  assert.ok(new CooldownStore(path.join(agentDir, "multi-login-state.json")).read().anthropic > Date.now(), "the failed account is still cooled down");

  async function start(ctx, reason = "startup") {
    const instance = loadExtension(ctx);
    await instance.handlers.get("session_start")({ reason }, ctx);
    return instance;
  }
  async function choose(instance, next, source) {
    const previousModel = instance.ctx.model;
    instance.ctx.model = next;
    await instance.handlers.get("model_select")({ model: next, previousModel, source }, instance.ctx);
  }

  // Fresh sessions restore the account, while another directory starts independently.
  for (const reason of ["startup", "new"]) {
    const restored = await start(context(), reason);
    assert.deepEqual(restored.selected, [secondary]);
    assert.match(
      restored.ctx.notices[0][0],
      /restored saved directory model anthropic-account-2\/claude-opus-5-5 \(was anthropic\/claude-opus-5-5\)/,
      "a restore is announced, never silent",
    );
  }
  const other = await start(context(secondCwd));
  assert.deepEqual(other.selected, []);
  assert.deepEqual(savedModels.read(secondCwd), { provider: primary.provider, modelId: primary.id });
  for (const source of ["set", "cycle"]) {
    await choose(other, secondary, source);
    assert.deepEqual((await start(context(secondCwd))).selected, [secondary], `${source} survives a new extension instance`);
    await choose(other, primary, source);
    assert.deepEqual((await start(context(secondCwd, secondary))).selected, [primary]);
    assert.deepEqual((await start(context())).selected, [secondary], "another directory's choice is untouched");
  }
  const outsidePriority = model("custom-provider", "models/custom");
  await choose(other, outsidePriority, "set");
  const customCtx = context(secondCwd);
  customCtx.modelRegistry = registry([primary, outsidePriority], new Set([primary.provider, outsidePriority.provider]));
  assert.deepEqual((await start(customCtx)).selected, [outsidePriority], "model choice is not restricted to failover priority");

  // Reloading, resuming, forking and restored history do not replace the directory preference.
  for (const reason of ["reload", "resume", "fork"]) {
    const resumed = await start(context(), reason);
    assert.deepEqual(resumed.selected, []);
    await choose(resumed, primary, "restore");
    assert.deepEqual(savedModels.read(firstCwd), { provider: secondary.provider, modelId: secondary.id });
  }
  const history = context();
  history.sessionManager.getBranch = () => [{ type: "message" }];
  assert.deepEqual((await start(history)).selected, [], "startup with an existing conversation keeps its model");
  assert.deepEqual((await start(context(firstCwd, secondary))).selected, [], "matching defaults do not trigger another model change");

  // One-shot CLI model/scope choices are authoritative and do not overwrite the saved default.
  const originalArgv = process.argv;
  try {
    for (const args of [["--model", "anthropic/opus"], ["--provider", "anthropic"], ["--models", "anthropic/*"]]) {
      process.argv = [...originalArgv.slice(0, 2), ...args];
      assert.deepEqual((await start(context())).selected, []);
      assert.deepEqual(savedModels.read(firstCwd), { provider: secondary.provider, modelId: secondary.id });
    }
  } finally {
    process.argv = originalArgv;
  }

  // Unregistered or signed-out saved models leave the current model and stored choice intact.
  for (const unavailable of ["unknown", "signed-out"]) {
    const unavailableCtx = context();
    unavailableCtx.modelRegistry = registry(unavailable === "unknown" ? [primary] : [primary, secondary], new Set([primary.provider]));
    const instance = await start(unavailableCtx);
    assert.deepEqual(instance.selected, []);
    assert.equal(instance.ctx.model, primary);
    assert.match(instance.ctx.notices[0][0], /saved directory model .* is unavailable/);
    assert.deepEqual(savedModels.read(firstCwd), { provider: secondary.provider, modelId: secondary.id });
    await choose(instance, primary, "set");
    assert.deepEqual(savedModels.read(firstCwd), { provider: primary.provider, modelId: primary.id }, "a later choice is still remembered after a failed restore");
    savedModels.write(firstCwd, secondary);
  }

  // Pi may decline a switch without throwing; the current model and the saved choice both survive.
  const decliningCtx = context();
  const declining = loadExtension(decliningCtx, () => false);
  await declining.handlers.get("session_start")({ reason: "startup" }, decliningCtx);
  assert.deepEqual(declining.selected, []);
  assert.equal(decliningCtx.model, primary);
  assert.match(decliningCtx.notices[0][0], /saved directory model .* is unavailable; keeping the current model/);
  assert.deepEqual(savedModels.read(firstCwd), { provider: secondary.provider, modelId: secondary.id }, "a declined restore leaves the saved choice intact");

  // With no second Anthropic login, exhausted usage advances to the next priority model.
  fs.writeFileSync(path.join(agentDir, "multi-login.json"), JSON.stringify({
    accounts: { anthropic: 2 }, priority: ["anthropic/claude-opus-5-5", "openai/astra", "openai/sol"],
  }));
  const nextModel = model("openai", "astra");
  const fallbackCtx = context(path.join(agentDir, "fallback-project"));
  fallbackCtx.modelRegistry = registry([primary, secondary, nextModel, model("openai", "sol")], new Set(["anthropic", "openai"]));
  const fallback = loadExtension(fallbackCtx);
  const switched = await fallback.handlers.get("message_end")(failure("anthropic", "429 No more usage available"), fallbackCtx);
  assert.deepEqual(fallback.selected, [nextModel]);
  assert.match(switched.message.errorMessage, /retrying on openai\/astra/);
  assert.ok(new CooldownStore(path.join(agentDir, "multi-login-state.json")).read().anthropic > Date.now());
  const stateBeforeThrottle = fs.readFileSync(path.join(agentDir, "multi-login-state.json"), "utf8");
  assert.equal(await fallback.handlers.get("message_end")(throttled, fallbackCtx), undefined);
  assert.equal(fs.readFileSync(path.join(agentDir, "multi-login-state.json"), "utf8"), stateBeforeThrottle, "throttling does not extend an existing cooldown");
  assert.deepEqual(fallback.selected, [nextModel]);

  // Without a priority list an account failure moves nowhere and cools nothing down.
  fs.writeFileSync(path.join(agentDir, "multi-login.json"), JSON.stringify({ accounts: {}, priority: [] }));
  const unorderedCtx = context(path.join(agentDir, "unordered-project"));
  const unordered = loadExtension(unorderedCtx);
  const cooledBefore = fs.readFileSync(path.join(agentDir, "multi-login-state.json"), "utf8");
  assert.equal(await unordered.handlers.get("message_end")(failure("anthropic", "429 No more usage available"), unorderedCtx), undefined);
  assert.deepEqual([unordered.selected, unorderedCtx.notices], [[], []]);
  assert.equal(fs.readFileSync(path.join(agentDir, "multi-login-state.json"), "utf8"), cooledBefore);

  // The deployment's priority must resolve against the actual built-in catalog and Codex login. Its top
  // Anthropic model is newer than the bundled catalog (Pi serves it from the pi.dev overlay), so the
  // registry offers it the way a refreshed install does.
  fs.unlinkSync(path.join(agentDir, "multi-login.json"));
  const { builtinProviders } = await jiti.import(path.join(aiRoot, "dist", "providers", "all.js"));
  const nativeModels = builtinProviders().flatMap((provider) => provider.getModels());
  const deploymentTop = { ...nativeModels.find((m) => m.provider === "anthropic" && m.id === "claude-opus-5-5"), id: "claude-opus-5-6" };
  const defaultCtx = context(path.join(agentDir, "default-priority-project"));
  defaultCtx.modelRegistry = registry([...nativeModels, deploymentTop], new Set(["anthropic", "openai-codex"]));
  const defaults = loadExtension(defaultCtx);
  assert.ok(defaults.providers.some((provider) => provider.id === "openai-codex-account-2"));
  await defaults.handlers.get("message_end")(failure("anthropic", "429 You're out of extra usage.", deploymentTop.id), defaultCtx);
  assert.equal(defaultCtx.model.provider, "openai-codex");
  assert.equal(defaultCtx.model.id, "gpt-6-astra");
  assert.equal(defaults.selected.length, 1);

  fs.rmSync(agentDir, { recursive: true });
  console.log("multi-login tests passed (directory model persistence + announced restore, restore/failover switch failures, failover, base + alias, both stream APIs, offline OAuth login/refresh + HTTP/SSE handshake)");
})().catch((error) => {
  console.error(error);
  process.exitCode = 1;
}).finally(() => {
  globalThis.fetch = originalFetch;
  if (originalAgentDir === undefined) delete process.env.PI_CODING_AGENT_DIR;
  else process.env.PI_CODING_AGENT_DIR = originalAgentDir;
});
