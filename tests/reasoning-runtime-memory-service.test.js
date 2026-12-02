"use strict";

// reasoning-runtime publishes the memory service of the session's project on
// pi's event bus when a session starts, so that a dashboard's bridge extension
// can change the project's cognitive memory through the session that holds it.

const assert = require("node:assert/strict");
const { execFileSync } = require("node:child_process");
const fs = require("node:fs");
const path = require("node:path");
const { FileIntegrationStorage } = require("../src/file-integration-storage");
const { tmpFixture } = require("./helpers/tmp-fixture");
const { globalNpmRoot } = require("./helpers/global-root");

process.env.PI_COGNITIVE_AUTO_VERIFY = "0";
process.env.PI_COGNITIVE_ORCHESTRATION_ENABLED = "0";
process.env.PI_MULTI_AGENT_TOPOLOGIES_ENABLED = "0";
process.env.PI_SPECIALIST_TASKS_ENABLED = "0";
delete process.env.PI_SUBAGENT_PARENT_ID;
delete process.env.PI_COGNITIVE_STORAGE_ROOT;

async function loadExtension(pi) {
  const piRoot = fs.realpathSync(path.join(globalNpmRoot(), "@earendil-works", "pi-coding-agent"));
  const runtimePackage = (name, workspace) => {
    const installed = path.join(piRoot, "node_modules", "@earendil-works", name);
    return fs.realpathSync(fs.existsSync(path.join(installed, "package.json")) ? installed : path.resolve(piRoot, "..", workspace));
  };
  const jitiModule = require(require.resolve("jiti", { paths: [piRoot] }));
  const extensionFile = path.resolve(__dirname, "..", ".pi/extensions/reasoning-runtime/index.ts");
  const aiRoot = runtimePackage("pi-ai", "ai");
  const jiti = (jitiModule.createJiti || jitiModule)(extensionFile, {
    interopDefault: true,
    alias: {
      typebox: require.resolve("typebox", { paths: [piRoot] }),
      "@earendil-works/pi-coding-agent": piRoot,
      "@earendil-works/pi-ai/compat": path.join(aiRoot, "dist", "compat.js"),
      "@earendil-works/pi-ai": aiRoot,
      "@earendil-works/pi-tui": runtimePackage("pi-tui", "tui"),
      "@earendil-works/pi-agent-core": runtimePackage("pi-agent-core", "agent"),
    },
  });
  const mod = await jiti.import(extensionFile);
  (mod.default || mod)(pi);
}

(async () => {
  // A session that is running when the harness is updated has the memory code of before in its module cache.
  const loaded = ["../src/integration-boundary/memory.js", "../src/cognitive-memory.js"].map((module) => [module, require(module)]);
  const cwd = tmpFixture("pi-memory-service-runtime-");
  execFileSync("git", ["init", "-q"], { cwd });
  const hooks = []; const published = [];
  const noop = () => {};
  const ctx = {
    cwd, mode: "rpc", hasUI: true, isIdle: () => true,
    ui: { setStatus: noop, setWidget: noop, notify: noop, confirm: async () => false },
    sessionManager: { getBranch: () => [], getLeafId: () => "leaf", getSessionId: () => "fixture-session" },
  };
  const emit = async (event, payload = {}) => { for (const hook of hooks.filter((row) => row.event === event)) await hook.handler(payload, ctx); };
  await loadExtension({
    on: (event, handler) => hooks.push({ event, handler }),
    registerCommand: noop, registerTool: noop, registerShortcut: noop, registerMessageRenderer: noop,
    getCommands: () => [], getAllTools: () => [], getActiveTools: () => [], setActiveTools: noop,
    events: { on: noop, off: noop, emit: (name, data) => { published.push({ name, data }); } },
    appendEntry: noop, sendMessage: noop, sendUserMessage: noop, setSessionName: noop,
  });
  try {
    await emit("session_start");
    for (const [module, before] of loaded) assert.notStrictEqual(require(module), before, `the boundary a session builds on /reload runs ${module} as it is now`);
    const services = published.filter((event) => event.name === "cognitive-memory:service");
    assert.equal(services.length, 1, "published once when the session starts");
    const service = services[0].data;
    assert.deepEqual(Object.keys(service), ["apply"]);

    // A change made through it is in the project's store, beside what the session itself remembers there.
    const stored = () => new FileIntegrationStorage(path.join(cwd, ".pi", "cognitive-automation")).readJson("cognitive-memory");
    const entry = {
      id: "mem_semantic_feedc0de", type: "semantic", title: "Release rule", content: "Tag only from main.", kind: "memory", tags: ["workflow"], symbols: [], paths: [], createdAt: 1000, updatedAt: 1000, lastAccessedAt: 1000, expiresAt: null,
      confidence: 0.9, verification: "verified", provenance: { source: "user" }, usageFrequency: 0, architectureWeight: 0.58, links: { episodic: [], semantic: [], procedural: [], strategic: [] }, supersedes: [], contradicts: [], speculative: false, metadata: {},
    };
    assert.deepEqual(service.apply({ kind: "put", entry, replaces: null }), { applied: true, id: entry.id });
    assert.deepEqual(stored().entries.find((memory) => memory.id === entry.id), entry);
    const others = stored().entries.length - 1;
    assert.throws(() => service.apply({ kind: "put", entry: { ...entry, content: "Tag from anywhere.", updatedAt: 2000 }, replaces: 999 }), /changed since it was read/);
    assert.deepEqual(service.apply({ kind: "remove", id: entry.id, updatedAt: 1000 }), { applied: true, id: entry.id });
    assert.equal(stored().entries.length, others, "only that memory went");

    // A new conversation in the same process is told again: a bridge drops the service of the session that ended.
    await emit("session_shutdown", { reason: "new" });
    await emit("session_start");
    assert.equal(published.filter((event) => event.name === "cognitive-memory:service").length, 2);
  } finally {
    await emit("session_shutdown", { reason: "quit" });
  }
  console.log("reasoning-runtime-memory-service tests passed");
})().catch((error) => { console.error(error); process.exit(1); });
