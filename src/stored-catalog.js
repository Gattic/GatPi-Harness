"use strict";

const isChat = (model) => model.type === undefined || model.type === "chat";
const modelKey = (model) => `${model.type ?? "chat"}\0${model.id}`;

/** Models by type and id; a later model replaces an earlier one with the same key. */
function merge(baseline, overlay) {
  const merged = new Map();
  for (const model of [...baseline, ...overlay]) merged.set(modelKey(model), model);
  return [...merged.values()];
}

/** Pi's rule for the pi.dev catalog: it counts only when it is newer than the data shipped with pi. */
function isNewer(lastModified, bundledGeneratedAt) {
  return bundledGeneratedAt === undefined || (lastModified !== undefined && lastModified > bundledGeneratedAt);
}

/**
 * Overlay the pi.dev catalog that Pi persists in models-store.json (`pi update --models`) on a built-in
 * provider's bundled models. Pi does this for its own built-in providers only, so a provider an
 * extension registers natively in their place must do it itself or never offers a model newer than
 * the bundled data. Only the restore is repeated here: the catalog is fetched by Pi, not by this overlay.
 */
function withStoredCatalog(provider, bundledGeneratedAt) {
  let stored = [];
  const bundledAll = () => provider.getAllModels?.() ?? provider.getModels();
  return {
    ...provider,
    getModels: () => merge(provider.getModels(), stored.filter(isChat)),
    getAllModels: () => merge(bundledAll(), stored),
    // The catalog comes from pi.dev, so a stale login must not stop it from being restored.
    refreshModelsAuth: "configured",
    refreshModels: async (context) => {
      const entry = context.stored;
      const restored = entry && isNewer(entry.lastModified, bundledGeneratedAt) ? entry.models.filter((model) => model.provider === provider.id) : [];
      await context.publish({ update: () => { stored = restored; } });
    },
  };
}

module.exports = { withStoredCatalog };
