"use strict";

const fs = require("node:fs");
const path = require("node:path");
const { agentDir } = require("./platform-paths");

const DEFAULTS_FILE = path.join("config", "harness-defaults.env");
// What one deployment adds to the product defaults or changes in them: its model
// names, its services. The directory is absent from a packaged harness.
const SITE_DEFAULTS_FILE = path.join("config", "site", "defaults.env");
const KEY_PATTERN = /^PI_[A-Z0-9_]+$/;
const VALUE_PATTERN = /^[A-Za-z0-9_./:+,-]+$/;
// Conflict records are persisted in .pi/harness-defaults/posture.json, so an
// inherited override is only shown when it is a simple, non-secret token.
const SECRET_KEY_PATTERN = /(?:KEY|TOKEN|SECRET|PASSWORD|CREDENTIAL|AUTH)/;
const DISPLAY_SAFE_VALUE = /^[A-Za-z0-9_.:/+-]{1,120}$/;
const REDACTED = "<redacted>";

function conflictOverride(key, value) {
  if (SECRET_KEY_PATTERN.test(key) || !DISPLAY_SAFE_VALUE.test(value) || value.startsWith("/")) return REDACTED;
  return value;
}

function parseHarnessEnvironment(text) {
  const values = {};
  for (const [index, rawLine] of String(text || "").split(/\r?\n/).entries()) {
    const line = rawLine.trim();
    if (!line || line.startsWith("#")) continue;
    const match = line.match(/^(?:export\s+)?([A-Z][A-Z0-9_]*)=(.*)$/);
    if (!match || !KEY_PATTERN.test(match[1]) || !VALUE_PATTERN.test(match[2])) {
      const error = new Error(`invalid harness environment entry at line ${index + 1}`);
      error.code = "HARNESS_ENV_INVALID";
      throw error;
    }
    if (Object.prototype.hasOwnProperty.call(values, match[1])) {
      const error = new Error(`duplicate harness environment key: ${match[1]}`);
      error.code = "HARNESS_ENV_DUPLICATE";
      throw error;
    }
    values[match[1]] = match[2];
  }
  return values;
}

// Resolve the machine's delegate from the same catalog as Pi's picker, before
// role-contracts can capture its default. Never execute or report provider auth.
function applyLocalDelegate(values, dir) {
  const selector = path.join(dir, "delegate-model.json");
  if (!fs.existsSync(selector)) return;
  const { provider, idPrefix } = JSON.parse(fs.readFileSync(selector, "utf8"));
  if (typeof provider !== "string" || !provider.trim() || typeof idPrefix !== "string" || !idPrefix.trim()) {
    throw new Error("delegate-model.json requires a provider and an idPrefix");
  }
  let catalog;
  try {
    catalog = JSON.parse(fs.readFileSync(path.join(dir, "models.json"), "utf8"));
  } catch {
    // JSON syntax errors can quote part of a credential-bearing file.
    throw new Error("Cannot read models.json for the configured delegate");
  }
  const models = catalog?.providers?.[provider]?.models;
  const matches = Array.isArray(models) ? models.filter((model) => typeof model?.id === "string" && model.id.startsWith(idPrefix)) : [];
  if (matches.length !== 1) throw new Error("delegate-model.json must match exactly one model in models.json");
  const id = matches[0].id;
  // Role references split at the first slash. Keep a slash inside the catalog
  // ID by qualifying it; plain IDs still use provider-neutral resolution.
  const model = id.includes("/") ? `${provider}/${id}` : id;
  // A deployment can pin roles to the same model as the delegate. Move those
  // together, but leave independent pins and roles that inherit alone.
  for (const key of Object.keys(values)) {
    if (key.startsWith("PI_ROLE_MODEL_") && values[key] === values.PI_ROLE_DELEGATE_MODEL) values[key] = model;
  }
  values.PI_ROLE_DELEGATE_MODEL = model;
}

function readHarnessEnvironment(options = {}) {
  const root = path.resolve(options.root || path.join(__dirname, ".."));
  const file = path.resolve(options.file || path.join(root, DEFAULTS_FILE));
  const values = parseHarnessEnvironment(fs.readFileSync(file, "utf8"));
  const siteFile = path.join(root, SITE_DEFAULTS_FILE);
  // An explicit file is read alone; the site file belongs to the product defaults of its root.
  const result = { root, file, values };
  if (options.file) return result;
  if (fs.existsSync(siteFile)) {
    result.siteFile = siteFile;
    Object.assign(values, parseHarnessEnvironment(fs.readFileSync(siteFile, "utf8")));
  }
  applyLocalDelegate(values, agentDir(options.env));
  return result;
}

// One default for code that runs before, or without, the extension that applies
// them all to the environment: a module's load-time constant, a script, a test.
function harnessDefault(key, options = {}) {
  const env = options.env || process.env;
  return env[key] !== undefined ? env[key] : readHarnessEnvironment(options).values[key];
}

function applyHarnessEnvironmentDefaults(options = {}) {
  const env = options.env || process.env;
  const loaded = readHarnessEnvironment(options);
  const applied = [];
  const preserved = [];
  const conflicts = [];
  for (const [key, value] of Object.entries(loaded.values)) {
    if (env[key] === undefined) {
      env[key] = value;
      applied.push(key);
    } else {
      preserved.push(key);
      // A preserved value that disagrees with the canonical default is an
      // inherited override, not a recorded operator decision. Reporting it is
      // what makes the resulting rollout posture explicit instead of implicit.
      if (env[key] !== value) conflicts.push({ key, canonical: value, override: conflictOverride(key, env[key]) });
    }
  }
  return {
    source: path.relative(loaded.root, loaded.file).replace(/\\/g, "/"),
    defaults: loaded.values,
    applied,
    preserved,
    conflicts,
  };
}

module.exports = {
  DEFAULTS_FILE,
  SITE_DEFAULTS_FILE,
  harnessDefault,
  REDACTED,
  conflictOverride,
  parseHarnessEnvironment,
  readHarnessEnvironment,
  applyHarnessEnvironmentDefaults,
};
