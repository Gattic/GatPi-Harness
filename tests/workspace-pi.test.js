"use strict";

const test = require("node:test");
const assert = require("node:assert/strict");
const { execFileSync } = require("node:child_process");
const fs = require("node:fs");
const path = require("node:path");
const { projects, put, git } = require("./fixtures/workspace");
const { packagedTree } = require("./helpers/packaged-harness");
const { requirePiPackageRoot } = require("./helpers/pi-install");
const { createRuntime } = require("./helpers/codemode-runtime");

// Check before node:test can capture the prerequisite error in TAP on stdout.
const piRoot = requirePiPackageRoot("workspace tool workflow");

// Only the model is scripted: Pi loads the packaged tools, activates optional
// providers, checks their input schemas and returns the actual tool messages.
async function sessionAt(harnessRoot, cwd, exercise) {
  const extensions = ["project-scope", "code-context", "codegraph", "semgrep"].map(name => `.pi/extensions/${name}/index.ts`);
  extensions.push("extensions/tool-surface-router/index.ts");
  const runtime = await createRuntime({ cwd, harnessRoot, extensions });
  const { session, ai, faux } = runtime;
  async function invoke(name, params) {
    const start = session.messages.length;
    faux.setResponses([
      ai.fauxAssistantMessage([ai.fauxToolCall(name, params)], { stopReason: "toolUse" }),
      ai.fauxAssistantMessage("done"),
    ]);
    await session.prompt("Check the approved workspace for roundTax.");
    const result = session.messages.slice(start).find(message => message.role === "toolResult" && message.toolName === name);
    assert(result && !result.isError, `${name}: ${JSON.stringify(result?.content)}`);
    if (name !== "activate_tools") return JSON.parse(result.content[0].text);
  }
  try {
    const tools = ["project_scope", "codegraph_query", "semgrep_codegraph"];
    await invoke("activate_tools", { tools });
    for (const name of [...tools, "code_context"]) assert(session.getActiveToolNames().includes(name), name);
    await exercise(invoke);
  } finally { await runtime.close(); }
}

test("packaged Pi resolves shop's installed API and reports impact and coverage from money", async t => {
  if (!piRoot) return t.skip("Pi unavailable");
  for (const bin of ["rg", "codegraph", "semgrep"]) {
    try { execFileSync(bin, ["--version"], { timeout: 10000 }); }
    catch (error) { if (error.code === "ENOENT") return t.skip(`${bin} unavailable`); throw error; }
  }
  const { tmp, shop, billing, money } = projects(t);
  const tree = packagedTree(path.join(tmp, "install"));
  Object.assign(process.env, {
    PI_HARNESS_PROJECT_DIRS: [shop, billing, money].join(path.delimiter),
    PI_OFFLINE: "1", PI_CODEGRAPH_AUTO_INIT: "0", PI_CODEGRAPH_AUTO_SYNC: "0",
    PI_CODE_CONTEXT_MODE: "advisory", PI_HARNESS_STATE_DIR: path.join(tmp, "state"),
  });
  const guide = fs.readFileSync(path.resolve(__dirname, "../docs/cross-project-workspaces.md"), "utf8");
  const plan = JSON.parse(guide.match(/```json\n([\s\S]*?)\n```/)[1]);
  for (const binding of plan.local) binding.root = path.join(tmp, binding.project);
  assert.deepEqual(plan.peers, []);
  const cli = (...args) => JSON.parse(execFileSync(process.execPath, [path.join(tree, "src/workspace/cli.js"), ...args], { cwd: shop, input: JSON.stringify(plan), encoding: "utf8" }));
  cli("init");
  const preview = cli("configure");
  assert.equal(preview.applied, false);
  assert.equal(cli("configure", preview.digest).applied, true);

  put(shop, "src/main.js", "import { roundTax as cents } from 'money';\nexport function cartTotal() { return cents(123); }\n");
  put(shop, "tests/cart.test.js", "import { cartTotal } from '../src/main.js';\nimport test from 'node:test';\ntest('cart', () => cartTotal());\n");
  git(shop, "add", "."); git(shop, "commit", "-m", "cart caller and test");
  const graph = require(path.join(tree, "src/codegraph-adapter.js")).createCodegraphAdapter();
  for (const cwd of [money, shop]) {
    execFileSync("codegraph", ["init", cwd], { cwd, timeout: 30000 });
    await graph.sync({ cwd }, { fullIndex: true, quiet: true });
  }
  await sessionAt(tree, shop, async invoke => {
    const preview = await invoke("project_scope", { operation: "resolve", targets: "dependencies" });
    const lib = preview.results[0];
    assert.equal(lib.project, "money");
    assert.equal(lib.dependency.kind, "installed-link");
    assert.equal(lib.dependency.resolved, "2.0.0");
    const text = await invoke("code_context", { operation: "search", query: "roundTax", mode: "identifier", targets: ["self", "dependencies"] });
    assert.match(text.results.find(r => r.key === preview.source).items[0].snippet, /import.*roundTax as cents/);
    const definition = await invoke("codegraph_query", { search: "roundTax", targets: [lib.key] });
    assert.equal(definition.results[0].items[0].path, "src/main.js");
    assert.equal(definition.results[0].items[0].evidence, "export");
  });
  put(billing, "rules.yml", "rules: []\n");
  await sessionAt(tree, money, async invoke => {
    const preview = await invoke("project_scope", { operation: "resolve", workspace: "commerce", targets: "consumers" });
    assert.deepEqual(preview.results.map(row => [row.project, row.dependency.resolved]), [["shop", "2.0.0"], ["billing", "1.0.0"]]);
    const snapshots = Object.fromEntries(preview.results.map(row => [row.key, row.snapshot.digest]));
    const impact = await invoke("codegraph_query", { search: "roundTax", targets: "consumers", snapshots });
    const [cart, invoice] = impact.results;
    assert.equal(impact.complete, false);
    assert.equal(cart.assessment, "matched-export-and-import");
    assert(cart.tests.includes("tests/cart.test.js"));
    assert.equal(invoice.assessment, "upgrade-risk-not-current-break");
    assert.equal(invoice.reason, "missing-local-index");
    assert.deepEqual(invoice.tests, []);
    const filesByTarget = {};
    for (const row of impact.results) {
      const binding = row.items.find(item => item.evidence === "named-import");
      assert.deepEqual(binding.possibleCalls, [2]);
      filesByTarget[row.key] = [binding.path];
    }
    const scan = await invoke("semgrep_codegraph", { targets: "consumers", filesByTarget, snapshots });
    assert.equal(scan.complete, false);
    assert.equal(scan.results[0].key, cart.key);
    assert.deepEqual(scan.results[0].scanned, ["src/main.js"]);
    assert.equal(scan.results[0].items[0].evidence, "finding");
    assert.equal(scan.results[1].key, invoice.key);
    assert.equal(scan.results[1].reason, "unapproved-rules");
    assert.equal(scan.results[1].status, "unavailable");
    assert(!fs.existsSync(path.join(billing, ".codegraph")));
  });
});
