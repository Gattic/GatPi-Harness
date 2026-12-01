"use strict";

// Sessions of one project are separate processes that save the same cognitive
// memory. Run at once, none may lose what another saved: every entry each one
// remembered is in the store at the end, and the recalls they all counted on
// one entry add up.

const assert = require("node:assert/strict");
const path = require("node:path");
const { spawn } = require("node:child_process");
const { CognitiveMemoryAdapter } = require("../src/integration-boundary");
const { FileIntegrationStorage } = require("../src/file-integration-storage");
const { tmpFixture } = require("./helpers/tmp-fixture");

const worker = path.join(__dirname, "fixtures", "cognitive-memory-concurrent-writer.fixture");
const SESSIONS = ["A", "B", "C", "D"]; const TURNS = 25;

function run(root, label, startAt, env) {
  return new Promise((resolve, reject) => {
    const child = spawn(process.execPath, [worker, root, label, String(TURNS), String(startAt)], { stdio: ["ignore", "pipe", "pipe"], env: { ...process.env, ...env } });
    let stdout = ""; let stderr = "";
    child.stdout.on("data", (chunk) => stdout += chunk); child.stderr.on("data", (chunk) => stderr += chunk);
    child.on("error", reject);
    child.on("close", (code) => code === 0 ? resolve(stdout) : reject(new Error(`session ${label} exited ${code}: ${stderr}`)));
  });
}

async function check(name, env) {
  const root = tmpFixture(`pi-memory-concurrency-${name}-`);
  const options = env.PI_INTEGRATION_STORAGE_CHUNK_BYTES ? { chunkBytes: Number(env.PI_INTEGRATION_STORAGE_CHUNK_BYTES) } : {};
  const seed = new CognitiveMemoryAdapter({ storage: new FileIntegrationStorage(root, options) });
  seed.remember({ type: "semantic", title: "Shared", content: "Every session of the project recalls this entry.", verification: "verified", confidence: 0.9 });
  seed.persist();
  const startAt = Date.now() + 400;
  assert.deepEqual(await Promise.all(SESSIONS.map((label) => run(root, label, startAt, env))), SESSIONS.map(() => "saved"));
  const stored = new FileIntegrationStorage(root, options).readJson("cognitive-memory");
  const titles = new Set(stored.entries.map((entry) => entry.title));
  const missing = SESSIONS.flatMap((label) => Array.from({ length: TURNS }, (_, turn) => `${label} ${turn}`)).filter((title) => !titles.has(title));
  assert.deepEqual(missing, [], `${name}: every entry every session remembered is stored`);
  assert.equal(stored.entries.length, SESSIONS.length * TURNS + 1, `${name}: and nothing is stored twice`);
  assert.equal(stored.entries.find((entry) => entry.title === "Shared").usageFrequency, SESSIONS.length * TURNS, `${name}: the recalls of every session are counted`);
  assert.equal(stored.audit.filter((record) => record.action === "remember").length, SESSIONS.length * TURNS + 1, `${name}: with the record of each`);
  // A session that starts now reads the store as the others left it.
  assert.equal(new CognitiveMemoryAdapter({ storage: new FileIntegrationStorage(root, options) }).metrics().totalEntries, SESSIONS.length * TURNS + 1);
}

(async () => {
  await check("file", {});
  // Small parts: every save replaces the directory of parts and its manifest.
  await check("parts", { PI_INTEGRATION_STORAGE_CHUNK_BYTES: "2048" });
  console.log("cognitive-memory-concurrency tests passed");
})().catch((error) => { console.error(error); process.exit(1); });
