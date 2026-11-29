"use strict";

/**
 * The tools the harness extensions registered in this process, by name.
 *
 * Pi runs a registered tool for its own model's calls, or for another tool
 * through `ctx.executeTool()`. A provider whose model runs on another runtime
 * has neither path: the Antigravity ACP server calls back into Pi from outside
 * any tool call. The definitions are therefore kept here as they were handed to
 * Pi, so the surface that serves them to that runtime
 * (`src/acp-harness-tools.js`) runs the same instances Pi's own models use.
 */

const tools = new Map();

/** Remember a definition on its way to Pi; a reloaded extension replaces its previous one. */
function recordRegisteredTool(definition) {
  tools.set(definition.name, definition);
  return definition;
}

function registeredTool(name) {
  return tools.get(name);
}

module.exports = { recordRegisteredTool, registeredTool };
