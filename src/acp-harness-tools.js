"use strict";

/**
 * Pi's harness tools, served to the Antigravity ACP server over MCP.
 *
 * An ACP model runs on the server's own harness and is never handed Pi's
 * tools, so the retrieval and verification tools Pi's own models are told to
 * use are out of its reach. This module serves a fixed set of them as an MCP
 * server, which the ACP server connects like any other `mcpServers` entry of
 * `session/new`.
 *
 * The tools stay in Pi's process and are the instances Pi's own models call:
 * one index freshness state, one code-context session, one record of failing
 * tests. The process the ACP server spawns (`src/acp-harness-tools-stdio.js`)
 * only relays its stdio to a private socket, and MCP is spoken here, on that
 * socket.
 *
 * Pi is the executor, as it is for the ACP file callbacks, so every call is
 * validated against the tool's schema and decided by Pi's policy gate before
 * the tool runs. That separates this server from the `mcp.json` servers Pi
 * forwards, whose tools run inside the ACP runtime, out of Pi's sight.
 */

const crypto = require("node:crypto");
const fs = require("node:fs");
const net = require("node:net");
const os = require("node:os");
const path = require("node:path");
const readline = require("node:readline");

const { formatAcpRefusal } = require("./acp-permission-policy");
const { registeredTool } = require("./registered-tools");
const { version } = require("../package.json");

/** The tools an ACP model is given, when Pi has them registered. */
const ACP_HARNESS_TOOLS = Object.freeze([
  "code_context",
  "codegraph_query",
  "semgrep_scan",
  "semgrep_codegraph",
  "test_runner",
  "docs_lookup",
  "repo_context",
]);

/** The MCP server name the ACP agent sees Pi's tools under. */
const SERVER_NAME = "pi";
const STDIO_SERVER = path.join(__dirname, "acp-harness-tools-stdio.js");

/** MCP revisions whose lifecycle and tool methods this server implements, newest first. */
const PROTOCOL_VERSIONS = ["2025-11-25", "2025-06-18", "2025-03-26", "2024-11-05"];

const PARSE_ERROR = -32700;
const METHOD_NOT_FOUND = -32601;
const INVALID_PARAMS = -32602;
const INTERNAL_ERROR = -32603;

/** A request this server cannot serve, as opposed to a tool call that ran and failed. */
class RpcError extends Error {
  constructor(code, message) {
    super(message);
    this.code = code;
  }
}

const WINDOWS = process.platform === "win32";

/**
 * The endpoint one listener serves. POSIX uses a socket in a directory only this
 * user can enter. Windows has no socket files, so it uses a named pipe, whose
 * default security descriptor grants the creating user, and no directory is left
 * to clean up.
 */
function createEndpoint() {
  if (WINDOWS) {
    const name = `pi-acp-tools-${process.pid}-${crypto.randomBytes(8).toString("hex")}`;
    return { endpoint: `\\\\.\\pipe\\${name}`, directory: null };
  }
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), "pi-acp-tools-"));
  return { endpoint: path.join(directory, "mcp.sock"), directory };
}

/** Socket directories of live listeners: an exit that skipped `close()` must not leave them behind. */
const socketDirectories = new Set();
let exitHookRegistered = false;

function removeSocketDirectory(directory) {
  if (!directory) return;
  socketDirectories.delete(directory);
  fs.rmSync(directory, { recursive: true, force: true });
}

function registerExitHook() {
  if (exitHookRegistered) return;
  exitHookRegistered = true;
  process.once("exit", () => {
    for (const directory of socketDirectories) removeSocketDirectory(directory);
  });
}

/**
 * Speak MCP with one client over a socket: newline-delimited JSON-RPC, as the
 * stdio transport frames it, since the relay passes the bytes through.
 */
function serveConnection(socket, tools) {
  /** Tool calls in flight, by request id, so the client can cancel one. */
  const calls = new Map();
  const send = (message) => socket.write(`${JSON.stringify(message)}\n`);

  function answer(method, params) {
    if (method === "initialize") {
      const requested = params?.protocolVersion;
      return {
        protocolVersion: PROTOCOL_VERSIONS.includes(requested) ? requested : PROTOCOL_VERSIONS[0],
        capabilities: { tools: {} },
        serverInfo: { name: SERVER_NAME, version },
      };
    }
    if (method === "ping") return {};
    if (method === "tools/list") return { tools: tools.list() };
    throw new RpcError(METHOD_NOT_FOUND, `Method not found: ${method}`);
  }

  async function call(id, params) {
    const controller = new AbortController();
    calls.set(id, controller);
    try {
      const result = await tools.call(`acp-mcp-${id}`, params, controller.signal);
      // A cancelled call gets no response: its sender stopped waiting for one.
      return controller.signal.aborted ? undefined : result;
    } finally {
      calls.delete(id);
    }
  }

  async function receive(line) {
    let message;
    try {
      message = JSON.parse(line);
    } catch {
      send({ jsonrpc: "2.0", id: null, error: { code: PARSE_ERROR, message: "Parse error" } });
      return;
    }
    const { id, method, params } = message ?? {};
    // A frame without a method is a response, and this server asks its client nothing.
    if (typeof method !== "string") return;
    if (id === undefined) {
      if (method === "notifications/cancelled") calls.get(params?.requestId)?.abort();
      return;
    }
    try {
      const result = method === "tools/call" ? await call(id, params) : answer(method, params);
      if (result !== undefined) send({ jsonrpc: "2.0", id, result });
    } catch (error) {
      const code = error instanceof RpcError ? error.code : INTERNAL_ERROR;
      send({ jsonrpc: "2.0", id, error: { code, message: error.message } });
    }
  }

  readline.createInterface({ input: socket }).on("line", (line) => {
    if (line.trim()) void receive(line);
  });
  // A relay that died mid-frame is an ended session, not a failure of Pi's: "close" follows.
  socket.on("error", () => {});
  socket.on("close", () => {
    for (const controller of calls.values()) controller.abort();
  });
}

/**
 * @param {object} options
 * @param {(cwd: string) => object} options.createGate builds the ACP authority gate for a workspace (`createAcpPermissionGate`)
 * @param {(tool: object, args: unknown) => object} options.validateArguments Pi's argument validation; returns the arguments to run with or throws
 * @param {() => object|undefined} [options.getContext] returns the live extension context
 */
function createAcpHarnessTools(options = {}) {
  const { createGate, validateArguments, getContext } = options;
  if (typeof createGate !== "function") throw new Error("ACP harness tools need Pi's policy gate");
  if (typeof validateArguments !== "function") {
    throw new Error("ACP harness tools need Pi's argument validation");
  }
  /** One listener per workspace, kept while Pi may open ACP sessions for it. */
  const listeners = new Map();

  function available() {
    return ACP_HARNESS_TOOLS.map(registeredTool).filter(Boolean);
  }

  /** The exposed tools as one workspace's ACP sessions reach them. */
  function workspaceTools(cwd) {
    const gate = createGate(cwd);

    /** The live session's context when it is this workspace's; a tool needs at least the cwd. */
    function toolContext() {
      const live = getContext?.();
      return live?.cwd === cwd ? live : { cwd };
    }

    return {
      list() {
        return available().map((tool) => ({
          name: tool.name,
          description: tool.description,
          inputSchema: tool.parameters,
        }));
      },

      async call(callId, params = {}, signal) {
        const tool = available().find((candidate) => candidate.name === params.name);
        if (!tool) throw new RpcError(INVALID_PARAMS, `Unknown tool: ${String(params.name)}`);
        try {
          const input = validateArguments(tool, params.arguments ?? {});
          const decision = gate.enforce(tool.name, input);
          if (!decision.allow) throw new Error(formatAcpRefusal(decision));
          const result = await tool.execute(callId, input, signal, undefined, toolContext());
          return { content: result.content, isError: result.isError === true };
        } catch (error) {
          // MCP reports a failed call in its result, where the model reads it and can correct the call.
          return { content: [{ type: "text", text: String(error?.message || error) }], isError: true };
        }
      },
    };
  }

  async function listen(cwd) {
    const { endpoint, directory } = createEndpoint();
    if (directory) socketDirectories.add(directory);
    registerExitHook();
    const tools = workspaceTools(cwd);
    const sockets = new Set();
    const server = net.createServer((socket) => {
      sockets.add(socket);
      socket.once("close", () => sockets.delete(socket));
      serveConnection(socket, tools);
    });
    // The listener outlives the ACP sessions it serves, so it must not hold Pi open on its own.
    server.unref();
    try {
      await new Promise((resolve, reject) => {
        server.once("error", reject);
        server.listen(endpoint, resolve);
      });
    } catch (error) {
      removeSocketDirectory(directory);
      throw error;
    }
    return { server, sockets, directory, socketPath: endpoint };
  }

  return {
    /** The names of the harness tools an ACP session is offered. */
    names() {
      return available().map((tool) => tool.name);
    },

    /**
     * The `mcpServers` entry of `session/new` that hands a workspace's ACP
     * session Pi's tools, or nothing when Pi has none of them registered.
     */
    async mcpServer(cwd) {
      if (available().length === 0) return undefined;
      if (!listeners.has(cwd)) {
        const opening = listen(cwd).catch((error) => {
          // A later session may succeed where this one could not listen.
          listeners.delete(cwd);
          throw error;
        });
        listeners.set(cwd, opening);
      }
      const { socketPath } = await listeners.get(cwd);
      return {
        name: SERVER_NAME,
        command: process.execPath,
        args: [STDIO_SERVER, socketPath],
        env: [],
      };
    },

    /** Stop serving: end every connection and remove the sockets. */
    async close() {
      const opened = [...listeners.values()];
      listeners.clear();
      for (const opening of opened) {
        // A listener that failed to start has nothing to close.
        const listener = await opening.catch(() => undefined);
        if (!listener) continue;
        for (const socket of listener.sockets) socket.destroy();
        await new Promise((resolve) => listener.server.close(resolve));
        removeSocketDirectory(listener.directory);
      }
    },
  };
}

module.exports = { createAcpHarnessTools };
