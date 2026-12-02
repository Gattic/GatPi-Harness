"use strict";

// Environment objects copied from process.env. On Windows the variable names are case-insensitive but a copy keeps
// the spelling it was stored with ("Path"), so env.PATH is undefined and an added PATH key becomes a second variable.
const WINDOWS = process.platform === "win32";

/** The key an environment object uses for PATH. */
function pathKey(env) {
  return Object.keys(env).find((key) => key.toLowerCase() === "path") ?? "PATH";
}

/** The PATH of an environment object, whatever the case of its key. */
function getPath(env) {
  return env[pathKey(env)] ?? "";
}

/** `env` with `overrides` applied; on Windows an override replaces the variable even when the case differs. */
function mergeEnv(env, overrides) {
  const merged = { ...env };
  for (const [name, value] of Object.entries(overrides)) {
    if (WINDOWS) for (const existing of Object.keys(merged)) if (existing.toLowerCase() === name.toLowerCase()) delete merged[existing];
    merged[name] = value;
  }
  return merged;
}

/** `env` with `directories` put in front of its PATH. */
function prependPath(env, ...directories) {
  const key = pathKey(env);
  return { ...env, [key]: [...directories, getPath(env)].join(require("node:path").delimiter) };
}

module.exports = { getPath, mergeEnv, pathKey, prependPath };
