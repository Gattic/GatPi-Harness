"use strict";

// The memory service: a change to a project's cognitive memory asked for from
// outside its sessions (a dashboard), made through a session so that it lands
// in the store and in the session's copy as one step.

const assert = require("node:assert/strict");
const { CognitiveMemoryAdapter, RecordingSink, createPiIntegrationBoundary } = require("../src/integration-boundary");
const { FileIntegrationStorage } = require("../src/file-integration-storage");
const { tmpFixture } = require("./helpers/tmp-fixture");

let tick = 2_000_000;
const clock = () => (tick += 1000);
function session(root) {
  const sink = new RecordingSink();
  const adapter = new CognitiveMemoryAdapter({ storage: new FileIntegrationStorage(root), sink, clock });
  return { adapter, sink, service: adapter.service(), entries: adapter.memory.entries };
}
const stored = (root) => new FileIntegrationStorage(root).readJson("cognitive-memory");
// An entry as a dashboard writes one: every field the memory keeps, under an id of its choosing.
const entry = (id, title, content, updatedAt, extra = {}) => ({
  id, type: "semantic", title, content, kind: "memory", tags: ["workflow"], symbols: [], paths: [], createdAt: 1000, updatedAt, lastAccessedAt: updatedAt, expiresAt: null,
  confidence: 0.9, verification: "verified", provenance: { source: "user" }, usageFrequency: 0, architectureWeight: 0.58,
  links: { episodic: [], semantic: [], procedural: [], strategic: [] }, supersedes: [], contradicts: [], speculative: false, metadata: {}, ...extra,
});

const root = tmpFixture("pi-memory-service-");
const a = session(root); const b = session(root);
assert.deepEqual(Object.keys(a.service), ["apply"]);
assert.ok(Object.isFrozen(a.service));

// A new memory: there must be none under its id.
const rule = entry("mem_semantic_0000aaaa", "Release rule", "Tag only from main.", 5000);
assert.deepEqual(a.service.apply({ kind: "put", entry: rule, replaces: null }), { applied: true, id: rule.id });
assert.deepEqual(stored(root).entries, [rule], "stored as it was given");
assert.deepEqual(stored(root).audit.at(-1), { at: stored(root).audit.at(-1).at, action: "remember", id: rule.id, type: "semantic", provenance: { source: "user" } });
assert.deepEqual(a.sink.events.at(-1).type, "memory.apply");
assert.throws(() => a.service.apply({ kind: "put", entry: { ...rule, content: "Another text." }, replaces: null }), /^Error: memory mem_semantic_0000aaaa already exists$/);

// The project's other session is asked too: the change is there already, and its copy catches up.
assert.equal(b.entries.size, 0);
assert.deepEqual(b.service.apply({ kind: "put", entry: rule, replaces: null }), { applied: false, id: rule.id });
assert.deepEqual([...b.entries.values()].map((memory) => memory.content), ["Tag only from main."]);
// A recall in that session meanwhile does not make the change look like another one.
b.entries.get(rule.id).touch(clock());
assert.equal(b.service.apply({ kind: "put", entry: rule, replaces: null }).applied, false);

// Rewriting: only the entry the change was made for.
const rewritten = { ...rule, content: "Tag only from main, after the checks pass.", updatedAt: 6000 };
assert.throws(() => a.service.apply({ kind: "put", entry: rewritten, replaces: 4999 }), /^Error: memory mem_semantic_0000aaaa changed since it was read$/);
assert.equal(stored(root).entries[0].content, "Tag only from main.", "a refused change changes nothing");
assert.equal(a.service.apply({ kind: "put", entry: rewritten, replaces: 5000 }).applied, true);
assert.equal(stored(root).entries[0].content, "Tag only from main, after the checks pass.");
assert.equal(stored(root).entries[0].usageFrequency, 0, "the entry is the one given, in the session that was asked");
assert.equal(stored(root).audit.at(-1).action, "update");
// Two people rewrite the same memory from the same list: the second is told, through whichever session it reaches.
assert.throws(() => b.service.apply({ kind: "put", entry: { ...rule, content: "Tag from any branch.", updatedAt: 6001 }, replaces: 5000 }), /changed since it was read/);
assert.equal(b.entries.get(rule.id).content, "Tag only from main, after the checks pass.", "the session that refused has what was stored");
assert.equal(b.entries.get(rule.id).usageFrequency, 1, "with its own recall of it");

// What a session changed and has not saved yet is merged before the change is checked.
const other = entry("mem_semantic_0000bbbb", "Relay rule", "Bump the relay version with its messages.", 7000);
a.service.apply({ kind: "put", entry: other, replaces: null });
a.adapter.remember({ type: "semantic", title: "Kept by a session", content: "Remembered by the first session, not saved yet.", verification: "verified" });
b.adapter.remember({ type: "semantic", title: "Kept by another", content: "Remembered by the second session, not saved yet.", verification: "verified" });
b.service.apply({ kind: "remove", id: other.id, updatedAt: 7000 });
assert.deepEqual(stored(root).entries.map((memory) => memory.title), ["Release rule", "Kept by another"], "the change is saved with what that session had");
a.adapter.persist();
assert.deepEqual(stored(root).entries.map((memory) => memory.title), ["Release rule", "Kept by another", "Kept by a session"], "and the other session's save keeps both");
assert.equal(a.entries.has(other.id), false);

// Removing: the entry as it was read; one that is gone already is not an error.
assert.throws(() => a.service.apply({ kind: "remove", id: rule.id, updatedAt: 5000 }), /^Error: memory mem_semantic_0000aaaa changed since it was read$/);
assert.deepEqual(a.service.apply({ kind: "remove", id: rule.id, updatedAt: 6000 }), { applied: true, id: rule.id });
assert.deepEqual(stored(root).audit.at(-1).removed, [{ id: rule.id, type: "semantic", title: "Release rule", reason: "removed by the user" }]);
assert.deepEqual(b.service.apply({ kind: "remove", id: rule.id, updatedAt: 6000 }), { applied: false, id: rule.id });
assert.equal(b.entries.has(rule.id), false);
assert.throws(() => a.service.apply({ kind: "put", entry: rewritten, replaces: 6000 }), /^Error: memory mem_semantic_0000aaaa is no longer there$/);

// Anything else is refused before the store is touched.
const before = JSON.stringify(stored(root));
for (const change of [
  undefined, {}, { kind: "forget" }, { kind: "put" }, { kind: "put", entry: rule }, { kind: "put", entry: { ...rule, id: "" }, replaces: null }, { kind: "put", entry: "text", replaces: null },
  { kind: "remove", id: rule.id }, { kind: "remove", updatedAt: 1 }, { kind: "remove", id: 7, updatedAt: 1 },
]) assert.throws(() => a.service.apply(change), /^Error: unknown memory change$/, JSON.stringify(change));
assert.throws(() => a.service.apply({ kind: "put", entry: { ...rule, type: "note" }, replaces: null }), /Unknown memory type: note/);
assert.equal(JSON.stringify(stored(root)), before);

// Text a session would not keep is not kept from outside either.
a.service.apply({ kind: "put", entry: entry("mem_semantic_0000cccc", "Token", `The deploy token is ghp_${"A".repeat(36)}.`, 8000), replaces: null });
assert.equal(stored(root).entries.at(-1).content, "The deploy token is [REDACTED:github-token].");

// A memory that is switched off offers no service.
const off = new CognitiveMemoryAdapter({ enabled: false, storage: new FileIntegrationStorage(root) });
assert.equal(off.service(), null);
assert.throws(() => off.apply({ kind: "remove", id: rule.id, updatedAt: 1 }), /cognitive memory is disabled/);
assert.equal(typeof createPiIntegrationBoundary({ storage: new FileIntegrationStorage(tmpFixture("pi-memory-service-boundary-")) }).memory.service().apply, "function", "the boundary's memory offers it");

console.log("cognitive-memory-service tests passed");
