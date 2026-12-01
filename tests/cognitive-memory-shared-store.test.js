"use strict";

// Several sessions of a project each hold a copy of its cognitive memory and
// save to one store. These tests cover what a save does about the others: it
// takes in what they stored and adds its own, so nothing a session saved is
// written over by another.

const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const { CognitiveMemoryAdapter, RecordingSink } = require("../src/integration-boundary");
const { mergeEntry } = require("../src/cognitive-memory");
const { FileIntegrationStorage, withStorageLock } = require("../src/file-integration-storage");
const { tmpFixture } = require("./helpers/tmp-fixture");

let tick = 1_000_000;
const clock = () => (tick += 1000);

/** A session's copy of the memory kept in `root`, read from the store as it is now. */
function session(root, options = {}) {
  const storage = new FileIntegrationStorage(root, options.storage);
  const sink = new RecordingSink();
  const adapter = new CognitiveMemoryAdapter({ storage, sink, clock, ...options.adapter });
  return { adapter, storage, sink, entries: adapter.memory.entries };
}
const stored = (root) => new FileIntegrationStorage(root).readJson("cognitive-memory");
const titles = (root) => stored(root).entries.map((entry) => entry.title);
const note = (title, extra = {}) => ({ type: "semantic", title, content: `${title}: a fact about the project that no other entry states.`, verification: "verified", confidence: 0.9, ...extra });
const idOf = (copy, title) => [...copy.entries.values()].find((entry) => entry.title === title).id;

// Two sessions that both add: each save keeps what the other stored.
{
  const root = tmpFixture("pi-shared-memory-add-");
  const a = session(root); const b = session(root);
  a.adapter.remember(note("Alpha"));
  assert.deepEqual(a.adapter.persist(), { enabled: true, key: "cognitive-memory", entries: 1 });
  b.adapter.remember(note("Beta"));
  b.adapter.persist();
  assert.deepEqual(titles(root), ["Alpha", "Beta"], "the second save adds to the first instead of replacing it");
  assert.deepEqual([...b.entries.values()].map((entry) => entry.title), ["Alpha", "Beta"], "and the session that saved now has both");
  assert.deepEqual(b.sink.events.filter((event) => event.type === "memory.absorb").map(({ adopted, merged, removed, folded }) => ({ adopted, merged, removed, folded })), [{ adopted: 1, merged: 0, removed: 0, folded: 0 }]);
  a.adapter.remember(note("Gamma"));
  a.adapter.persist();
  assert.deepEqual(titles(root), ["Alpha", "Beta", "Gamma"], "stored order, with what only this session has last");
  assert.deepEqual([...session(root).entries.values()].map((entry) => entry.title), ["Alpha", "Beta", "Gamma"]);
  assert.match(stored(root).revision, /^[0-9a-f-]{36}$/, "each write says which it is");
  assert.deepEqual(fs.readdirSync(root).filter((name) => name.includes(".lock") || name.endsWith(".tmp")), [], "no lock or temporary file is left behind");
}

// A session that saw no change by anyone does not read the store again to save.
{
  const root = tmpFixture("pi-shared-memory-fast-");
  const a = session(root);
  a.adapter.remember(note("Alpha"));
  a.adapter.persist();
  let reads = 0;
  const readJson = a.storage.readJson.bind(a.storage);
  a.storage.readJson = (...args) => { reads++; return readJson(...args); };
  a.adapter.remember(note("Beta"));
  a.adapter.persist();
  assert.equal(reads, 0, "its copy is still what the store holds");
  const b = session(root);
  b.adapter.remember(note("Gamma"));
  b.adapter.persist();
  a.adapter.persist();
  assert.equal(reads, 1, "another session's save is read once");
  a.adapter.persist();
  assert.equal(reads, 1);
  assert.deepEqual(titles(root), ["Alpha", "Beta", "Gamma"]);
}

// An entry one session changed and the other did not is the changed one; recalls counted by both add up.
{
  const root = tmpFixture("pi-shared-memory-edit-");
  const seed = session(root);
  seed.adapter.remember(note("Alpha", { usageFrequency: 3 }));
  seed.adapter.remember(note("Beta"));
  seed.adapter.persist();
  const a = session(root); const b = session(root);
  const alpha = idOf(a, "Alpha"); const beta = idOf(a, "Beta");
  Object.assign(a.entries.get(beta), { content: "Beta: rewritten by the first session.", updatedAt: clock() });
  for (let i = 0; i < 2; i++) a.entries.get(alpha).touch(clock());
  a.adapter.persist();
  for (let i = 0; i < 5; i++) b.entries.get(alpha).touch(clock());
  const lastTouch = b.entries.get(alpha).lastAccessedAt;
  b.adapter.persist();
  const saved = Object.fromEntries(stored(root).entries.map((entry) => [entry.id, entry]));
  assert.equal(saved[beta].content, "Beta: rewritten by the first session.", "a session that did not touch an entry does not put its old text back");
  assert.equal(b.entries.get(beta).content, "Beta: rewritten by the first session.");
  assert.equal(saved[alpha].usageFrequency, 3 + 2 + 5, "each session's recalls count");
  assert.equal(saved[alpha].lastAccessedAt, lastTouch);
}

// Both rewrote the same entry: field by field, and the later rewrite where they disagree.
{
  const base = { id: "m", type: "semantic", title: "T", content: "old", tags: ["a"], updatedAt: 10, lastAccessedAt: 10, usageFrequency: 4, confidence: 0.5, verification: "inferred", links: { episodic: [], semantic: ["s1"], procedural: [], strategic: [] }, metadata: {} };
  const ours = { ...base, content: "ours", tags: ["a", "mine"], updatedAt: 30, usageFrequency: 6, confidence: 0.7, links: { ...base.links, semantic: ["s1", "s2"] } };
  const theirs = { ...base, content: "theirs", tags: ["a", "yours"], updatedAt: 20, lastAccessedAt: 25, usageFrequency: 5, verification: "verified", links: { ...base.links, episodic: ["e1"] } };
  assert.deepEqual(mergeEntry(base, ours, theirs), {
    ...base, content: "ours", tags: ["a", "yours", "mine"], updatedAt: 30, lastAccessedAt: 25, usageFrequency: 7, confidence: 0.7, verification: "verified",
    links: { episodic: ["e1"], semantic: ["s1", "s2"], procedural: [], strategic: [] },
  }, "what one side changed is kept; what both changed is the later text, joined lists and summed recalls");
  assert.equal(mergeEntry(base, { ...ours, updatedAt: 20 }, theirs).content, "theirs", "neither is later: the stored one stands");
  assert.equal(mergeEntry(null, ours, theirs).usageFrequency, 6, "copies that never agreed do not add their counts");
  assert.equal(mergeEntry(base, { ...base, usageFrequency: 5, lastAccessedAt: 40 }, { ...base, usageFrequency: 5, lastAccessedAt: 40 }).usageFrequency, 6, "two copies that each counted one recall at the same moment counted two");
  assert.equal(mergeEntry(null, ours, theirs).content, "ours");

  const root = tmpFixture("pi-shared-memory-both-");
  const seed = session(root);
  seed.adapter.remember(note("Alpha", { tags: ["a"] }));
  seed.adapter.persist();
  const a = session(root); const b = session(root);
  const id = idOf(a, "Alpha");
  Object.assign(a.entries.get(id), { tags: ["a", "first"], verification: "corroborated" });
  a.adapter.persist();
  Object.assign(b.entries.get(id), { content: "Alpha: rewritten by the second session.", tags: ["a", "second"], updatedAt: clock() });
  b.adapter.persist();
  const merged = stored(root).entries[0];
  assert.deepEqual([merged.content, merged.tags, merged.verification], ["Alpha: rewritten by the second session.", ["a", "first", "second"], "corroborated"]);
  assert.equal(b.sink.events.find((event) => event.type === "memory.absorb").merged, 1);
}

// Removals: one stands against a session that only recalled the entry, and gives way to one that rewrote it.
{
  const root = tmpFixture("pi-shared-memory-remove-");
  const seed = session(root);
  for (const title of ["Alpha", "Beta", "Gamma", "Delta"]) seed.adapter.remember(note(title));
  seed.adapter.persist();
  const a = session(root); const b = session(root);
  a.adapter.removeWhere((entry) => ["Alpha", "Beta", "Gamma"].includes(entry.title), "test");
  a.adapter.persist();
  assert.deepEqual(titles(root), ["Delta"]);
  b.entries.get(idOf(b, "Alpha")).touch(clock());
  Object.assign(b.entries.get(idOf(b, "Beta")), { content: "Beta: rewritten before the removal was seen.", updatedAt: clock() });
  b.adapter.remember(note("Epsilon"));
  b.adapter.persist();
  assert.deepEqual(titles(root), ["Delta", "Beta", "Epsilon"], "removed entries are not put back by a session that still had them, unless it rewrote one");
  assert.deepEqual([...b.entries.values()].map((entry) => entry.title), ["Delta", "Beta", "Epsilon"]);
  assert.equal(b.sink.events.find((event) => event.type === "memory.absorb").removed, 2);

  // The other way round: this session removed, another only recalled or rewrote meanwhile.
  const c = session(root); const d = session(root);
  d.entries.get(idOf(d, "Delta")).touch(clock());
  Object.assign(d.entries.get(idOf(d, "Epsilon")), { content: "Epsilon: rewritten elsewhere.", updatedAt: clock() });
  d.adapter.persist();
  c.adapter.removeWhere((entry) => ["Delta", "Epsilon"].includes(entry.title), "test");
  c.adapter.persist();
  assert.deepEqual(stored(root).entries.map((entry) => [entry.title, entry.content]), [["Beta", "Beta: rewritten before the removal was seen."], ["Epsilon", "Epsilon: rewritten elsewhere."]]);
}

// The same text added by two sessions is one entry: the one stored first, with what the other knew.
{
  const root = tmpFixture("pi-shared-memory-duplicate-");
  const a = session(root); const b = session(root);
  a.adapter.remember(note("Alpha", { tags: ["first"], confidence: 0.6 }));
  a.adapter.persist();
  b.adapter.remember(note("Alpha", { tags: ["second"], confidence: 0.8, verification: "inferred" }));
  b.adapter.remember({ ...note("Alpha"), type: "procedural" });
  b.adapter.persist();
  const saved = stored(root).entries;
  assert.deepEqual(saved.map((entry) => [entry.type, entry.id === idOf(a, "Alpha"), entry.tags, entry.confidence]), [["semantic", true, ["first", "second"], 0.8], ["procedural", false, [], 0.9]], "another type with the same text is another memory");
  assert.equal(b.sink.events.find((event) => event.type === "memory.absorb").folded, 1);
}

// The audit trail and the consolidation time are every session's.
{
  const root = tmpFixture("pi-shared-memory-audit-");
  const a = session(root); const b = session(root);
  a.adapter.remember(note("Alpha"));
  a.adapter.consolidate({ force: true });
  a.adapter.persist();
  b.adapter.remember(note("Beta"));
  b.adapter.persist();
  const saved = stored(root);
  assert.deepEqual(saved.audit.map((record) => record.action), ["remember", "consolidate", "remember"]);
  assert.equal(saved.lastConsolidatedAt, a.adapter.memory.lastConsolidatedAt);
  assert.equal(b.adapter.memory.lastConsolidatedAt, a.adapter.memory.lastConsolidatedAt, "a session does not consolidate again what another just did");
  a.adapter.persist();
  assert.deepEqual(stored(root).audit.map((record) => record.action), ["remember", "consolidate", "remember"], "records already stored are not stored twice");
}

// A store that cannot be read, or is gone, says nothing about other sessions: the copy is kept whole.
{
  const root = tmpFixture("pi-shared-memory-unreadable-");
  const a = session(root);
  a.adapter.remember(note("Alpha"));
  a.adapter.persist();
  const file = path.join(root, "cognitive-memory.json");
  fs.writeFileSync(file, "{ not json");
  a.adapter.remember(note("Beta"));
  a.adapter.persist();
  assert.deepEqual(titles(root), ["Alpha", "Beta"]);
  fs.rmSync(file);
  a.adapter.persist();
  assert.deepEqual(titles(root), ["Alpha", "Beta"]);
  // One that was unreadable when the session started is read by its first save, not replaced.
  const good = fs.readFileSync(file);
  fs.writeFileSync(file, "{ not json");
  const late = session(root);
  assert.equal(late.entries.size, 0);
  fs.writeFileSync(file, good);
  late.adapter.remember(note("Gamma"));
  late.adapter.persist();
  assert.deepEqual(titles(root), ["Alpha", "Beta", "Gamma"]);
  // A valid store with fewer entries is what its writer meant: a maintenance run that pruned it is not undone.
  fs.writeFileSync(file, JSON.stringify({ version: 1, entries: stored(root).entries.filter((entry) => entry.title !== "Alpha") }));
  late.adapter.remember(note("Delta"));
  late.adapter.persist();
  assert.deepEqual(titles(root), ["Beta", "Gamma", "Delta"]);
}

// A store kept in parts is merged like one in a single file.
{
  const root = tmpFixture("pi-shared-memory-chunks-");
  const parts = { storage: { chunkBytes: 1024 } };
  const a = session(root, parts); const b = session(root, parts);
  for (let i = 0; i < 6; i++) a.adapter.remember(note(`First ${i}`));
  a.adapter.persist();
  assert.ok(fs.existsSync(path.join(root, "!chunks", "cognitive-memory.json")), "the store is in parts");
  for (let i = 0; i < 6; i++) b.adapter.remember(note(`Second ${i}`));
  b.adapter.persist();
  a.adapter.persist();
  assert.equal(new FileIntegrationStorage(root, parts.storage).readJson("cognitive-memory").entries.length, 12);
  assert.equal(a.entries.size, 12);
}

// A storage that cannot say whether it changed, or lock, is read before every write.
{
  const { MemoryJsonStorage } = require("../src/integration-boundary");
  const storage = new MemoryJsonStorage();
  const a = new CognitiveMemoryAdapter({ storage, clock }); const b = new CognitiveMemoryAdapter({ storage, clock });
  a.remember(note("Alpha")); a.persist();
  b.remember(note("Beta")); b.persist();
  assert.deepEqual(storage.readJson("cognitive-memory").entries.map((entry) => entry.title), ["Alpha", "Beta"]);
}

// A store another process holds for too long: the save is put off, and nothing is lost.
{
  const root = tmpFixture("pi-shared-memory-locked-");
  const a = session(root);
  a.adapter.remember(note("Alpha"));
  a.adapter.persist();
  const withLock = a.storage.withLock.bind(a.storage);
  a.storage.withLock = () => { throw Object.assign(new Error("diagnostic storage lock timeout"), { code: "STORAGE_LOCK_TIMEOUT" }); };
  a.adapter.remember(note("Beta"));
  assert.deepEqual(a.adapter.persist(), { enabled: true, key: "cognitive-memory", persisted: false, reason: "locked" });
  assert.deepEqual(titles(root), ["Alpha"]);
  assert.throws(() => a.adapter.apply({ kind: "remove", id: idOf(a, "Alpha"), updatedAt: a.entries.get(idOf(a, "Alpha")).updatedAt }), /^Error: the project's memory is being saved by another session; try again$/);
  a.storage.withLock = withLock;
  a.adapter.persist();
  assert.deepEqual(titles(root), ["Alpha", "Beta"]);

  // The lock itself: a live owner is waited for as long as asked, a dead one is replaced.
  const file = path.join(root, "cognitive-memory.json");
  fs.writeFileSync(`${file}.lock`, JSON.stringify({ pid: process.pid }));
  const started = Date.now();
  assert.throws(() => withStorageLock(file, () => assert.fail("the lock is held"), { timeoutMs: 60 }), (error) => error.code === "STORAGE_LOCK_TIMEOUT");
  assert.ok(Date.now() - started >= 60 && Date.now() - started < 1500);
  fs.writeFileSync(`${file}.lock`, JSON.stringify({ pid: 2 ** 22 + 1 }));
  assert.equal(withStorageLock(file, () => "held", { timeoutMs: 60 }), "held");
  assert.equal(fs.existsSync(`${file}.lock`), false);
}

console.log("cognitive-memory-shared-store tests passed");
