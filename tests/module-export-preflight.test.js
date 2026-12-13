#!/usr/bin/env node
"use strict";

// check-all verifies an export of the linked runtime before the suite runs,
// because that runtime's dist can predate the source it is imported from. When
// it does, every module importing the stale export fails at load time, which
// surfaced as nine unrelated test files failing on one missing pi-mcp export.
// The preflight turns that into one named failure; these tests cover the probe
// and the environment it guards.

const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const { test } = require("node:test");
const { tmpFixture } = require("./helpers/tmp-fixture");
const { globalNpmRoot } = require("./helpers/global-root");

const preflight = import("../scripts/lib/module-export-preflight.mjs");

test("a present export passes", async () => {
  const { verifyModuleExport } = await preflight;
  const result = verifyModuleExport({ specifier: "node:path", exportName: "join", fromDir: process.cwd() });
  assert.equal(result.ok, true);
  assert.equal(result.detail, undefined);
});

test("a missing export fails and names the export", async () => {
  const { verifyModuleExport } = await preflight;
  const result = verifyModuleExport({ specifier: "node:path", exportName: "definitelyNotAnExport", fromDir: process.cwd() });
  assert.equal(result.ok, false);
  assert.match(result.detail, /MISSING_EXPORT/);
  assert.match(result.detail, /definitelyNotAnExport/);
});

test("an unresolvable specifier fails and reports the import error", async () => {
  const { verifyModuleExport } = await preflight;
  const result = verifyModuleExport({
    specifier: "@earendil-works/pi-absent-for-preflight-test",
    exportName: "anything",
    fromDir: tmpFixture("pi-preflight-absent-"),
  });
  assert.equal(result.ok, false);
  assert.match(result.detail, /IMPORT_FAILED/);
});

test("resolution starts at fromDir, so the runtime under test decides", async () => {
  const { verifyModuleExport } = await preflight;
  const root = tmpFixture("pi-preflight-fixture-");
  const packageRoot = path.join(root, "node_modules", "probe-pkg");
  fs.mkdirSync(packageRoot, { recursive: true });
  fs.writeFileSync(
    path.join(packageRoot, "package.json"),
    JSON.stringify({ name: "probe-pkg", version: "0.0.0", type: "module", exports: "./index.js" }),
  );
  fs.writeFileSync(path.join(packageRoot, "index.js"), "export const probeFlag = true;\n");

  const present = verifyModuleExport({ specifier: "probe-pkg", exportName: "probeFlag", fromDir: root });
  assert.equal(present.ok, true);

  const absent = verifyModuleExport({ specifier: "probe-pkg", exportName: "missingFlag", fromDir: root });
  assert.equal(absent.ok, false);
  assert.match(absent.detail, /MISSING_EXPORT/);
});

test("the linked runtime exports what the suite imports", async () => {
  const { verifyModuleExport } = await preflight;
  const piRoot = fs.realpathSync(path.join(globalNpmRoot(), "@earendil-works", "pi-coding-agent"));
  const result = verifyModuleExport({
    specifier: "@earendil-works/pi-mcp",
    exportName: "isMcpInputSchemaDeclarable",
    fromDir: piRoot,
  });
  assert.equal(result.ok, true, result.detail);
});
