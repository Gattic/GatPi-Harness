"use strict";
const { assertNoGroupAccess } = require("./helpers/capabilities");

// Pi's harness tools as an ACP model reaches them: an MCP server whose stdio
// process only relays to a socket in Pi's process. The tests start the real
// relay from the `mcpServers` entry and speak MCP to it, so a call makes the
// trip a model's call makes: relay, argument validation, policy gate, the tool.

const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const readline = require("node:readline");
const { execSync, spawn } = require("node:child_process");

const { createAcpPermissionGate } = require("../src/acp-permission-gate");
const { createAcpHarnessTools } = require("../src/acp-harness-tools");
const { instrumentExtensionCommands } = require("../src/pi-extension-kit");
const { tmpFixture } = require("./helpers/tmp-fixture");

/** Start the server the way the ACP runtime does, from the `session/new` entry alone. */
function connect(entry) {
  const child = spawn(entry.command, entry.args, {
    env: { ...process.env, ...Object.fromEntries(entry.env.map(({ name, value }) => [name, value])) },
    stdio: ["pipe", "pipe", "pipe"],
  });
  const waiting = new Map();
  const received = [];
  let stderr = "";
  let nextId = 1;
  child.stderr.on("data", (chunk) => {
    stderr += chunk;
  });
  readline.createInterface({ input: child.stdout }).on("line", (line) => {
    const message = JSON.parse(line);
    received.push(message);
    waiting.get(message.id)?.(message);
    waiting.delete(message.id);
  });
  const write = (message) => child.stdin.write(`${JSON.stringify({ jsonrpc: "2.0", ...message })}\n`);
  /** Send a request; `response` settles with the whole JSON-RPC response. */
  const call = (method, params) => {
    const id = nextId++;
    const response = new Promise((resolve) => waiting.set(id, resolve));
    write({ id, method, params });
    return { id, response };
  };
  return {
    received,
    call,
    request: (method, params) => call(method, params).response,
    notify: (method, params) => write({ method, params }),
    end: () => child.stdin.end(),
    exited: new Promise((resolve) => child.once("exit", (code) => resolve({ code, stderr }))),
  };
}

/** Stands in for Pi's schema validation: it rejects a missing required field and returns the arguments to run with. */
function validateArguments(tool, args) {
  for (const field of tool.parameters.required ?? []) {
    if (args[field] === undefined) {
      throw new Error(`Validation failed for tool "${tool.name}": ${field} is required`);
    }
  }
  return { ...args, validated: true };
}

/** Calls that reached a tool. */
const ran = [];
/** The long-running fixture tool: hooks a test awaits, and how often it was aborted. */
const runner = { aborted: 0, onStart: undefined, onAbort: undefined };
const next = (hook) =>
  new Promise((resolve) => {
    runner[hook] = resolve;
  });

/** Register fixtures the way the harness extensions register the real tools: through the kit. */
function registerFixtureTools() {
  const pi = instrumentExtensionCommands({ registerTool() {} }, { extension: "acp-harness-tools-fixture" });
  pi.registerTool({
    name: "code_context",
    description: "Fixture code context",
    parameters: { type: "object", properties: { query: { type: "string" } }, required: ["query"] },
    async execute(id, params, _signal, _update, ctx) {
      ran.push({ tool: "code_context", id, params, ctx });
      return { content: [{ type: "text", text: `cards for ${params.query}` }], details: { ok: true } };
    },
  });
  pi.registerTool({
    name: "docs_lookup",
    description: "Fixture docs lookup",
    parameters: { type: "object", properties: { path: { type: "string" } } },
    async execute(_id, params) {
      ran.push({ tool: "docs_lookup", params });
      throw new Error("docs index unavailable");
    },
  });
  pi.registerTool({
    name: "test_runner",
    description: "Fixture test runner",
    parameters: { type: "object", properties: {} },
    execute(_id, _params, signal) {
      return new Promise((resolve) => {
        signal.addEventListener("abort", () => {
          runner.aborted++;
          resolve({ content: [{ type: "text", text: "stopped" }] });
          runner.onAbort?.();
        });
        runner.onStart?.();
      });
    },
  });
  // Registered in Pi, but not one of the tools an ACP model is given.
  pi.registerTool({
    name: "roadmap_update",
    description: "Fixture roadmap",
    parameters: { type: "object", properties: {} },
    async execute() {
      ran.push({ tool: "roadmap_update" });
      return { content: [] };
    },
  });
}

async function toolServerTests() {
  const workspace = tmpFixture("pi-acp-harness-tools-");
  const secrets = path.join(workspace, "secrets");
  fs.mkdirSync(secrets);
  const decisions = [];
  let liveContext;
  const harnessTools = createAcpHarnessTools({
    createGate: (cwd) =>
      createAcpPermissionGate({
        cwd,
        mode: "block",
        policy: { denyPathPrefixes: [secrets] },
        onDecision: (decision) => decisions.push(decision),
      }),
    validateArguments,
    getContext: () => liveContext,
  });

  // --- nothing is served until Pi has one of the tools registered ----------
  assert.equal(await harnessTools.mcpServer(workspace), undefined);
  assert.deepEqual(harnessTools.names(), [], "no harness tool is named before Pi registers one");
  registerFixtureTools();
  assert.deepEqual(
    harnessTools.names(),
    ["code_context", "test_runner", "docs_lookup"],
    "Pi's instructions name exactly the harness tools a session is offered",
  );

  // --- the session/new entry ------------------------------------------------
  const entry = await harnessTools.mcpServer(workspace);
  assert.equal(entry.name, "pi");
  assert.equal(entry.command, process.execPath, "the relay runs on Pi's own Node, whatever the ACP runtime's PATH is");
  assert.deepEqual(entry.env, []);
  assert.deepEqual(await harnessTools.mcpServer(workspace), entry, "one server per workspace, reused by later sessions");
  const socketPath = entry.args.at(-1);
  const socketDirectory = process.platform === "win32" ? null : path.dirname(socketPath);
  if (process.platform === "win32") assert.match(socketPath, /^\\\\\.\\pipe\\pi-acp-tools-/, "Windows serves a named pipe");
  else assertNoGroupAccess(socketDirectory, "the socket is reachable by this user only");

  const client = connect(entry);

  // --- lifecycle ------------------------------------------------------------
  {
    const initialized = await client.request("initialize", {
      protocolVersion: "2025-06-18",
      capabilities: {},
      clientInfo: { name: "fixture", version: "0" },
    });
    assert.equal(initialized.result.protocolVersion, "2025-06-18", "a revision the server implements is confirmed");
    assert.deepEqual(initialized.result.capabilities, { tools: {} });
    assert.equal(initialized.result.serverInfo.name, "pi");
    client.notify("notifications/initialized");
    assert.deepEqual((await client.request("ping")).result, {});

    // A second session connects to the same server; a revision from the future is answered with a known one.
    const later = connect(entry);
    const answered = await later.request("initialize", { protocolVersion: "2099-01-01", capabilities: {} });
    assert.equal(answered.result.protocolVersion, "2025-11-25");
    later.end();
    assert.equal((await later.exited).code, 0, "the relay ends when its client closes stdin");
  }

  // --- tools/list: the served tools Pi has registered, with their schemas ---
  {
    const listed = await client.request("tools/list");
    assert.deepEqual(
      listed.result.tools.map((tool) => tool.name),
      ["code_context", "test_runner", "docs_lookup"],
    );
    assert.deepEqual(listed.result.tools[0], {
      name: "code_context",
      description: "Fixture code context",
      inputSchema: { type: "object", properties: { query: { type: "string" } }, required: ["query"] },
    });
  }

  // --- a call runs Pi's tool in Pi's process --------------------------------
  {
    const call = { name: "code_context", arguments: { query: "createAcpStream" } };
    const called = await client.request("tools/call", call);
    assert.deepEqual(called.result, {
      content: [{ type: "text", text: "cards for createAcpStream" }],
      isError: false,
    });
    assert.deepEqual(ran.at(-1).params, { query: "createAcpStream", validated: true }, "the tool runs with the validated arguments");
    assert.deepEqual(ran.at(-1).ctx, { cwd: workspace }, "without a live session the tool still gets the workspace");
    assert.equal(decisions.at(-1).toolName, "code_context", "the call is decided as Pi's own tool");
    assert.equal(decisions.at(-1).allow, true);

    liveContext = { cwd: workspace, hasUI: true };
    await client.request("tools/call", call);
    assert.equal(ran.at(-1).ctx, liveContext, "the live session's context is the tool's context");

    liveContext = { cwd: path.join(workspace, "elsewhere"), hasUI: true };
    await client.request("tools/call", call);
    assert.deepEqual(ran.at(-1).ctx, { cwd: workspace }, "a session in another workspace does not lend its context");
  }

  // --- a call Pi's validation rejects never reaches the tool ---------------
  {
    const before = ran.length;
    const invalid = await client.request("tools/call", { name: "code_context", arguments: {} });
    assert.equal(invalid.result.isError, true, "the model reads the failure in the result and can correct the call");
    assert.match(invalid.result.content[0].text, /Validation failed for tool "code_context"/u);
    assert.equal(ran.length, before);
  }

  // --- a call Pi's policy refuses never reaches the tool -------------------
  {
    const before = ran.length;
    const refused = await client.request("tools/call", { name: "docs_lookup", arguments: { path: secrets } });
    assert.equal(refused.result.isError, true);
    assert.match(refused.result.content[0].text, /acp-permission block docs_lookup/u);
    assert.match(refused.result.content[0].text, /denied path prefix/u);
    assert.match(refused.result.content[0].text, /Approve once with: \/policy-approve /u);
    assert.equal(ran.length, before);
    assert.equal(decisions.at(-1).allow, false);
  }

  // --- a tool that fails says so in its result ------------------------------
  {
    const failed = await client.request("tools/call", { name: "docs_lookup", arguments: { path: "docs" } });
    assert.deepEqual(failed.result, { content: [{ type: "text", text: "docs index unavailable" }], isError: true });
  }

  // --- only the served tools and methods exist ------------------------------
  {
    const before = ran.length;
    const hidden = await client.request("tools/call", { name: "roadmap_update", arguments: {} });
    assert.equal(hidden.error.code, -32602);
    assert.match(hidden.error.message, /Unknown tool: roadmap_update/u);
    assert.equal(ran.length, before, "a tool Pi has registered but does not serve cannot be called");
    assert.equal((await client.request("resources/list")).error.code, -32601);
  }

  // --- cancelling a call aborts the tool and leaves it unanswered ----------
  {
    const started = next("onStart");
    const aborted = next("onAbort");
    const running = client.call("tools/call", { name: "test_runner", arguments: {} });
    await started;
    client.notify("notifications/cancelled", { requestId: running.id });
    await aborted;
    assert.deepEqual((await client.request("ping")).result, {}, "the session goes on after a cancelled call");
    assert.equal(client.received.some((message) => message.id === running.id), false);
  }

  // --- closing aborts calls in flight, ends the relay and removes the socket
  {
    const started = next("onStart");
    client.call("tools/call", { name: "test_runner", arguments: {} });
    await started;
    await harnessTools.close();
    assert.equal((await client.exited).code, 0);
    assert.equal(runner.aborted, 2);
    if (socketDirectory) assert.equal(fs.existsSync(socketDirectory), false);

    // A relay left without Pi's socket says so instead of hanging its client.
    const orphan = await connect(entry).exited;
    assert.equal(orphan.code, 1);
    assert.match(orphan.stderr, /Pi's tool socket is unavailable/u);
  }

  // --- the tools are not served without Pi's gate and validation -----------
  assert.throws(() => createAcpHarnessTools({ validateArguments }), /need Pi's policy gate/u);
  assert.throws(() => createAcpHarnessTools({ createGate: () => ({}) }), /need Pi's argument validation/u);
}

// The ACP server of the session test: it keeps the `mcpServers` of
// `session/new` and, when prompted, starts the "pi" entry and calls a tool on
// it, as the agent's harness does for a model's call.
const MOCK_ACP_SERVER = String.raw`
const fs = require("node:fs");
const readline = require("node:readline");
const { spawn } = require("node:child_process");
const send = (value) => process.stdout.write(JSON.stringify(value) + "\n");
let mcpServers = [];

function callPiTool(name, args) {
  const entry = mcpServers.find((server) => server.name === "pi");
  const child = spawn(entry.command, entry.args, { stdio: ["pipe", "pipe", "inherit"] });
  const write = (message) => child.stdin.write(JSON.stringify({ jsonrpc: "2.0", ...message }) + "\n");
  return new Promise((resolve) => {
    readline.createInterface({ input: child.stdout }).on("line", (line) => {
      const message = JSON.parse(line);
      if (message.id === 1) {
        write({ method: "notifications/initialized" });
        write({ id: 2, method: "tools/call", params: { name, arguments: args } });
      } else if (message.id === 2) {
        child.stdin.end();
        resolve(message.result);
      }
    });
    write({ id: 1, method: "initialize", params: { protocolVersion: "2025-06-18", capabilities: {} } });
  });
}

readline.createInterface({ input: process.stdin }).on("line", async (line) => {
  const message = JSON.parse(line);
  switch (message.method) {
    case "initialize":
      send({ jsonrpc: "2.0", id: message.id, result: { protocolVersion: 1, agentCapabilities: {} } });
      break;
    case "session/new":
      mcpServers = message.params.mcpServers;
      fs.writeFileSync(process.env.ACP_MOCK_LOG, JSON.stringify(mcpServers));
      send({ jsonrpc: "2.0", id: message.id, result: { sessionId: "session-1" } });
      break;
    case "session/set_model":
      send({ jsonrpc: "2.0", id: message.id, result: {} });
      break;
    case "session/prompt": {
      const result = await callPiTool("code_context", { query: "createAcpStream" });
      send({
        jsonrpc: "2.0",
        method: "session/update",
        params: {
          sessionId: "session-1",
          update: { sessionUpdate: "agent_message_chunk", content: { type: "text", text: result.content[0].text } },
        },
      });
      send({ jsonrpc: "2.0", id: message.id, result: { stopReason: "end_turn" } });
      break;
    }
    default:
      if (message.id !== undefined) {
        send({ jsonrpc: "2.0", id: message.id, error: { code: -32601, message: "Method not found" } });
      }
  }
});
`;

/** An ACP session is handed the server in `session/new` and reaches Pi's tool through it. */
async function sessionTests(piPackageRoot) {
  const jitiModule = require(require.resolve("jiti", { paths: [piPackageRoot] }));
  const createJiti = jitiModule.createJiti || jitiModule;
  const aiRoot = fs.existsSync(path.join(piPackageRoot, "node_modules", "@earendil-works", "pi-ai"))
    ? fs.realpathSync(path.join(piPackageRoot, "node_modules", "@earendil-works", "pi-ai"))
    : fs.realpathSync(path.resolve(piPackageRoot, "..", "ai"));
  const EXT = path.resolve(__dirname, "..", "extensions", "multi-login", "antigravity-acp");
  const jiti = createJiti(path.join(EXT, "stream.ts"), {
    interopDefault: true,
    alias: {
      "@earendil-works/pi-coding-agent": piPackageRoot,
      "@earendil-works/pi-ai": aiRoot,
    },
  });
  const streamModule = await jiti.import(path.join(EXT, "stream.ts"));
  const modelsModule = await jiti.import(path.join(EXT, "models.ts"));
  const acpModule = await jiti.import(path.join(EXT, "acp.ts"));
  const neon = modelsModule.FALLBACK_MODELS.find((model) => model.id === "gemini-4-neon");

  const workspace = tmpFixture("pi-acp-harness-session-");
  const mockPath = path.join(workspace, "mock-acp.cjs");
  const logPath = path.join(workspace, "session-new.json");
  fs.writeFileSync(mockPath, MOCK_ACP_SERVER);
  const harnessTools = createAcpHarnessTools({
    createGate: (cwd) => createAcpPermissionGate({ cwd, mode: "block", policy: {} }),
    validateArguments,
  });
  let resolved = 0;
  const deps = {
    resolveRuntime: async () => ({ command: process.execPath, args: [mockPath], source: "env" }),
    createClient: (clientOptions) =>
      new acpModule.AcpClient({
        ...clientOptions,
        env: { ...process.env, ACP_MOCK_LOG: logPath },
        initializeTimeoutMs: 5_000,
        operationTimeoutMs: 5_000,
        promptTimeoutMs: 15_000,
      }),
    cwd: workspace,
    mcpServers: async () => {
      resolved++;
      return [await harnessTools.mcpServer(workspace)];
    },
  };
  try {
    const messages = [{ role: "user", content: "Find createAcpStream" }];
    const first = await streamModule.createAcpStream(neon, { messages }, { cwd: workspace }, deps).result();
    assert.equal(first.stopReason, "stop", first.errorMessage);
    assert.equal(first.content.at(-1).text, "cards for createAcpStream", "the server's call ran Pi's tool");
    assert.deepEqual(
      JSON.parse(fs.readFileSync(logPath, "utf8")),
      [await harnessTools.mcpServer(workspace)],
      "session/new carries the server of Pi's tools",
    );

    // The session stays open between turns, so its servers are resolved once.
    messages.push(first, { role: "user", content: "Again" });
    const second = await streamModule.createAcpStream(neon, { messages }, { cwd: workspace }, deps).result();
    assert.equal(second.stopReason, "stop", second.errorMessage);
    assert.equal(resolved, 1);
  } finally {
    await streamModule.closeAcpConversations();
    await harnessTools.close();
  }
}

// Requests are answered through child processes: when one dies its request never
// settles, and Node would exit cleanly with the tests unfinished.
let finished = false;
process.on("exit", (code) => {
  if (code === 0 && !finished) {
    console.error("acp-harness-tools tests ended before they finished");
    process.exitCode = 1;
  }
});

async function main() {
  await toolServerTests();

  let piPackageRoot;
  try {
    const candidate = path.join(execSync("npm root -g", { encoding: "utf8" }).trim(), "@earendil-works", "pi-coding-agent");
    if (fs.existsSync(candidate)) piPackageRoot = fs.realpathSync(candidate);
  } catch {}
  if (piPackageRoot) await sessionTests(piPackageRoot);
  finished = true;
  console.log(
    piPackageRoot
      ? "acp-harness-tools tests passed"
      : "acp-harness-tools tests passed; session behavior skipped (global pi install not found)",
  );
}

main().catch((error) => {
  console.error(error);
  process.exit(1);
});
