"use strict";

// A natively registered provider replaces Pi's built-in one, so it must apply the persisted pi.dev
// catalog itself. Drives the overlay through the refresh context Pi's runtime gives a provider.

const assert = require("node:assert/strict");
const { withStoredCatalog } = require("../src/stored-catalog.js");

const BUNDLED_AT = 1_000;
const chat = (id, extra = {}) => ({ provider: "acme", id, name: id, contextWindow: 100, ...extra });
const image = (id) => ({ provider: "acme", id, type: "image", api: "acme-images" });

function bundledProvider() {
  const models = [chat("old"), chat("changed")];
  const all = [...models, image("bundled-image")];
  return { id: "acme", name: "Acme", getModels: () => models, getAllModels: () => all, stream: () => "stream" };
}

/** Run the restore Pi performs at refresh: the stored entry in, the published update applied. */
async function refreshWith(provider, stored) {
  await provider.refreshModels({ stored, allowNetwork: false, signal: new AbortController().signal, publish: async ({ update }) => (update?.(), true) });
}

(async () => {
  const bundled = bundledProvider();
  const provider = withStoredCatalog(bundled, BUNDLED_AT);
  assert.deepEqual(provider.getModels(), bundled.getModels(), "before a refresh the catalog is the bundled one");
  assert.equal(provider.stream(), "stream", "the wrapped provider keeps its own behavior");
  assert.equal(provider.refreshModelsAuth, "configured", "restoring a catalog never needs a fresh login");

  // A catalog newer than the bundled data adds models and replaces the bundled entry of the same id.
  await refreshWith(provider, {
    lastModified: BUNDLED_AT + 1,
    checkedAt: 5_000,
    models: [chat("new"), chat("changed", { contextWindow: 999 }), image("stored-image"), { ...chat("foreign"), provider: "other" }],
  });
  assert.deepEqual(provider.getModels().map((m) => m.id), ["old", "changed", "new"], "chat models only, never another provider's");
  assert.equal(provider.getModels().find((m) => m.id === "changed").contextWindow, 999);
  assert.deepEqual(provider.getAllModels().map((m) => m.id), ["old", "changed", "bundled-image", "new", "stored-image"]);

  // The bundled list is untouched; an overlay that is not newer than the bundled data is ignored.
  assert.deepEqual(bundled.getModels().map((m) => m.id), ["old", "changed"]);
  await refreshWith(provider, { lastModified: BUNDLED_AT, checkedAt: 5_000, models: [chat("stale")] });
  assert.deepEqual(provider.getModels().map((m) => m.id), ["old", "changed"], "a catalog no newer than the bundled data is dropped");
  await refreshWith(provider, { checkedAt: 5_000, models: [chat("unvalidated")] });
  assert.deepEqual(provider.getModels().map((m) => m.id), ["old", "changed"], "a stored entry without a Last-Modified is ignored");
  await refreshWith(provider, undefined);
  assert.deepEqual(provider.getModels().map((m) => m.id), ["old", "changed"], "no stored catalog leaves the bundled one");

  // Bundled data of unknown age is older than any stored catalog, as in Pi's own overlay.
  const undated = withStoredCatalog(bundledProvider(), undefined);
  await refreshWith(undated, { checkedAt: 5_000, models: [chat("new")] });
  assert.deepEqual(undated.getModels().map((m) => m.id), ["old", "changed", "new"]);

  console.log("stored catalog tests passed (newer overlay adds and replaces, stale or foreign entries ignored)");
})().catch((error) => {
  console.error(error);
  process.exitCode = 1;
});
