"use strict";

/**
 * Scripted OpenAI-compatible model server for end-to-end swarm tests.
 *
 * Real `pi --mode rpc` children talk to this server through an ordinary
 * `openai-completions` provider, so the test exercises the real child binary,
 * the real role sidecar and Pi's own provider error handling without a network
 * provider. Each request is answered from a per-role script: the role is read
 * from the sidecar's contract reminder in the system prompt, and the turn is the
 * number of assistant messages already in the request.
 *
 * Faults are switched by the test: `fault("http503")` answers requests with
 * 503, `fault("dropMidStream")` cuts the stream after the first chunk,
 * `fault("endMidStream")` ends the response cleanly after it, without a finish
 * reason, as a connection closed in the middle of a response looks, either
 * optionally only for one role, and `stop()` closes the port so connections are
 * refused. `start()` reopens the same port.
 */

const http = require("node:http");

const ROLE_PATTERN = /Active role-v2 contract ([a-z0-9-]+)\./;

function systemText(messages) {
  return messages
    .filter((message) => message.role === "system" || message.role === "developer")
    .map((message) => (typeof message.content === "string" ? message.content : (message.content || []).map((part) => part.text || "").join("")))
    .join("\n");
}

function chunk(id, delta, finishReason = null) {
  return { id, object: "chat.completion.chunk", created: Math.floor(Date.now() / 1000), model: "stub-model", choices: [{ index: 0, delta, finish_reason: finishReason }] };
}

class StubModelServer {
  /**
   * @param {object} scripts role id -> (context) => step, where a step is
   *   `{ text }` or `{ tool: name, args }`, and context is
   *   `{ turn, messages, attempt, requestIndex }`.
   */
  constructor({ scripts = {} } = {}) {
    this.scripts = scripts;
    this.faultMode = null;
    this.faultRemaining = Infinity;
    this.faultRole = null;
    this.requests = [];
    this.port = null;
    this.server = null;
    this.sockets = new Set();
  }

  /** Answer the next `count` requests (of `role`, when given) with `mode`. */
  fault(mode, count = Infinity, { role = null } = {}) {
    this.faultMode = mode;
    this.faultRemaining = count;
    this.faultRole = role;
  }

  clearFault() {
    this.faultMode = null;
    this.faultRemaining = Infinity;
    this.faultRole = null;
  }

  get baseUrl() {
    return `http://127.0.0.1:${this.port}/v1`;
  }

  start() {
    return new Promise((resolve, reject) => {
      this.server = http.createServer((request, response) => this.handle(request, response));
      this.server.on("connection", (socket) => {
        this.sockets.add(socket);
        socket.on("close", () => this.sockets.delete(socket));
      });
      this.server.once("error", reject);
      this.server.listen(this.port || 0, "127.0.0.1", () => {
        this.port = this.server.address().port;
        resolve(this);
      });
    });
  }

  /** Close the port: later connections are refused until start() reopens it. */
  stop() {
    return new Promise((resolve) => {
      if (!this.server) return resolve();
      for (const socket of this.sockets) socket.destroy();
      this.server.close(() => resolve());
      this.server = null;
    });
  }

  handle(request, response) {
    let body = "";
    request.setEncoding("utf8");
    request.on("data", (part) => { body += part; });
    request.on("end", () => {
      if (request.method === "GET") {
        response.writeHead(200, { "content-type": "application/json" });
        response.end(JSON.stringify({ object: "list", data: [{ id: "stub-model", object: "model" }] }));
        return;
      }
      let payload = {};
      try { payload = JSON.parse(body || "{}"); } catch { payload = {}; }
      const messages = Array.isArray(payload.messages) ? payload.messages : [];
      const role = (systemText(messages).match(ROLE_PATTERN) || [])[1] || null;
      const turn = messages.filter((message) => message.role === "assistant").length;
      const last = messages[messages.length - 1];
      const lastToolResult = last?.role === "tool" ? String(typeof last.content === "string" ? last.content : JSON.stringify(last.content)).slice(0, 2000) : null;
      const record = { role, turn, fault: null, lastToolResult, at: Date.now() };
      this.requests.push(record);
      if (this.faultMode && this.faultRemaining > 0 && (!this.faultRole || this.faultRole === role)) {
        this.faultRemaining -= 1;
        record.fault = this.faultMode;
        if (this.faultMode === "http503") {
          response.writeHead(503, { "content-type": "application/json" });
          response.end(JSON.stringify({ error: { message: "stub service unavailable", type: "server_error" } }));
          return;
        }
        if (this.faultMode === "endMidStream") {
          response.writeHead(200, { "content-type": "text/event-stream" });
          response.write(`data: ${JSON.stringify(chunk("stub-end", { role: "assistant", content: "" }))}\n\n`);
          setTimeout(() => response.end(), 20);
          return;
        }
        if (this.faultMode === "dropMidStream") {
          response.writeHead(200, { "content-type": "text/event-stream" });
          response.write(`data: ${JSON.stringify(chunk("stub-drop", { role: "assistant", content: "" }))}\n\n`);
          setTimeout(() => response.socket?.destroy(), 20);
          return;
        }
      }
      const script = this.scripts[role] || this.scripts.default;
      const attempt = this.requests.filter((entry) => entry.role === role && entry.turn === 0 && !entry.fault).length;
      const step = script ? script({ turn, messages, attempt, requestIndex: this.requests.length - 1 }) : { text: "No script for this role." };
      this.respond(response, step);
    });
  }

  respond(response, step) {
    const id = `stub-${this.requests.length}`;
    response.writeHead(200, { "content-type": "text/event-stream", "cache-control": "no-cache" });
    const send = (value) => response.write(`data: ${JSON.stringify(value)}\n\n`);
    send(chunk(id, { role: "assistant", content: "" }));
    if (step.tool) {
      send(chunk(id, { tool_calls: [{ index: 0, id: `call_${id}`, type: "function", function: { name: step.tool, arguments: "" } }] }));
      send(chunk(id, { tool_calls: [{ index: 0, function: { arguments: JSON.stringify(step.args || {}) } }] }));
      send(chunk(id, {}, "tool_calls"));
    } else {
      send(chunk(id, { content: String(step.text || "") }));
      send(chunk(id, {}, "stop"));
    }
    send({ id, object: "chat.completion.chunk", created: Math.floor(Date.now() / 1000), model: "stub-model", choices: [], usage: { prompt_tokens: 10, completion_tokens: 5, total_tokens: 15 } });
    response.end("data: [DONE]\n\n");
  }
}

/** A temporary Pi agent directory whose only provider is the stub server. */
function stubModelsConfig(baseUrl) {
  return {
    providers: {
      stub: {
        baseUrl,
        api: "openai-completions",
        apiKey: "stub-key",
        models: [{ id: "stub-model", name: "Stub Model", reasoning: false, input: ["text"], contextWindow: 128000, maxTokens: 4096, cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 } }],
      },
    },
  };
}

module.exports = { StubModelServer, stubModelsConfig, ROLE_PATTERN };
