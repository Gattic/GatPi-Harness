"use strict";

/**
 * The stdio MCP server the Antigravity ACP server spawns to reach Pi's harness
 * tools (`src/acp-harness-tools.js`), started with the path of Pi's socket.
 *
 * It holds no tool and speaks no protocol of its own: MCP frames arriving on
 * stdin are relayed to the socket Pi listens on, and Pi's answers are relayed to
 * stdout. The tools run in Pi's process, under Pi's policy.
 */

const net = require("node:net");

const socketPath = process.argv[2];
if (!socketPath) {
  process.stderr.write("usage: acp-harness-tools-stdio.js <socket> (Pi's Antigravity ACP provider starts this server)\n");
  process.exit(1);
}

const socket = net.connect(socketPath);
socket.on("error", (error) => {
  process.stderr.write(`Pi's tool socket is unavailable: ${error.message}\n`);
  process.exitCode = 1;
});
// Pi ending the connection ends this server; releasing stdin lets the process exit once stdout is flushed.
socket.on("close", () => process.stdin.destroy());
process.stdin.pipe(socket);
socket.pipe(process.stdout);
