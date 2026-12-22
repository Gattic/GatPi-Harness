"use strict";
const { CAPABILITIES, skipFile } = require("./helpers/capabilities");

const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const { globalNpmRoot } = require("./helpers/global-root");
const { test } = require("node:test");
const { DEFAULT_ROLE_CONTRACTS } = require("../src/role-contracts");
const { validateRoleSubmission } = require("../src/role-result-schemas");
const { validateRpcCompletion } = require("../src/subagent-result-validator");

const piRoot = fs.realpathSync(path.join(globalNpmRoot(), "@earendil-works/pi-coding-agent"));
const jitiModule = require(require.resolve("jiti", { paths: [piRoot] }));
const { tmpFixture } = require("./helpers/tmp-fixture");
if (!CAPABILITIES.symlinks) skipFile("tests/role-sidecar-boundaries.test.js", "symlinks");
const extensionFile = path.resolve(__dirname, "../extensions/role-sidecar/index.ts");
const jiti = (jitiModule.createJiti || jitiModule)(extensionFile, {
  interopDefault: true,
  alias: { typebox: require.resolve("typebox", { paths: [piRoot] }) },
});
const extension = jiti.import(extensionFile);

async function sidecar(roleId, settings = {}, env = {}) {
  const role = structuredClone(DEFAULT_ROLE_CONTRACTS.find(role => role.roleId === roleId));
  role.settings = { ...role.settings, ...settings };
  const mod = await extension;
  const environment = {
    PI_ROLE_SIDECAR: "1", PI_SUBAGENT_PARENT_ID: "boundary-fixture",
    PI_ROLE_EXPECTED_MODEL: "fixture/parent", PI_ROLE_EXPECTED_THINKING_LEVEL: "high",
    PI_ROLE_CONTRACT_B64: Buffer.from(JSON.stringify(role)).toString("base64url"),
    PI_ROLE_WORKSPACE_PATH_POLICY: undefined,
    ...env,
  };
  const saved = Object.fromEntries(Object.keys(environment).map(key => [key, process.env[key]]));
  const tools = new Map(), hooks = new Map();
  try {
    for (const [key, value] of Object.entries(environment)) {
      if (value === undefined) delete process.env[key]; else process.env[key] = value;
    }
    (mod.default || mod)({ registerTool: tool => tools.set(tool.name, tool), on: (event, handler) => hooks.set(event, handler) });
  } finally {
    for (const [key, value] of Object.entries(saved)) {
      if (value === undefined) delete process.env[key]; else process.env[key] = value;
    }
  }
  return { role, tools, hooks };
}

test("task reads check lexical and canonical ownership, including private targets", async t => {
  const temporary = tmpFixture("pi-sidecar-paths-");
  try {
    const cwd = path.join(temporary, "project");
    for (const dir of ["docs", "other", ".pi", ".git"]) fs.mkdirSync(path.join(cwd, dir), { recursive: true });
    for (const file of ["docs/owned.txt", "docs/credentials.json", "other/outside.txt", ".pi/private.txt", ".git/config"]) fs.writeFileSync(path.join(cwd, file), "synthetic boundary fixture\n");
    fs.writeFileSync(path.join(temporary, "external.txt"), "synthetic external fixture\n");
    for (const [name, target] of Object.entries({ owned: "owned.txt", unowned: "../other/outside.txt", private: "../.pi/private.txt", git: "../.git/config", sensitive: "credentials.json", external: "../../external.txt", dangling: "../other/missing.txt", loop: "loop" })) fs.symlinkSync(target, path.join(cwd, "docs", name));
    fs.symlinkSync("../other", path.join(cwd, "docs", "unowned-dir"));
    fs.symlinkSync("docs", path.join(cwd, "unowned-alias"));
    fs.symlinkSync(cwd, path.join(temporary, "project-alias"));
    const { hooks } = await sidecar("security-reviewer", { taskPolicy: { readZones: ["docs/"], writeZones: [] } });
    let id = 0;
    const check = (toolName, input, root = cwd) => hooks.get("tool_call")({ toolName, toolCallId: `path-${++id}`, input }, { cwd: root });
    for (const name of ["unowned", "private", "git", "sensitive", "external", "dangling", "loop", "unowned-dir/outside.txt", "unowned-dir/new/deep.txt"]) {
      await t.test(`reject docs/${name}`, async () => assert.equal((await check("read", { path: `docs/${name}` }))?.block, true));
    }
    for (const tool of ["grep", "find", "ls"]) await t.test(`reject aliased directory for ${tool}`, async () => assert.equal((await check(tool, { path: "docs/unowned-dir" }))?.block, true));
    assert.equal((await check("read", { path: "unowned-alias/owned.txt" }))?.block, true, "canonical ownership does not grant an undeclared lexical alias");
    for (const file of ["docs/owned.txt", "docs/owned", path.join(cwd, "docs/owned.txt")]) assert.equal(await check("read", { path: file }), undefined, `allow owned file ${file}`);
    assert.equal(await check("read", { path: "docs/owned" }, path.join(temporary, "project-alias")), undefined, "a symlinked cwd is resolved consistently");
    assert.equal(await check("ls", { path: "docs" }), undefined);
    assert.equal((await check("ls", {}))?.block, true, "omitting a path does not grant repository-wide access");
    const exact = await sidecar("security-reviewer", { taskPolicy: { readZones: ["docs/owned"], writeZones: [] } });
    assert.equal((await exact.hooks.get("tool_call")({ toolName: "read", toolCallId: "exact", input: { path: "docs/owned" } }, { cwd }))?.block, true, "a symlink-only grant does not authorize its undeclared target");

    const intake = await sidecar("worker", { allowedPrivateReadPaths: [".pi/private.txt"], restrictReadPaths: true });
    assert.equal(await intake.hooks.get("tool_call")({ toolName: "read", toolCallId: "private", input: { path: ".pi/private.txt" } }, { cwd }), undefined, "exact parent-approved private reads still work");
    fs.unlinkSync(path.join(cwd, ".pi/private.txt"));
    fs.symlinkSync("../other/outside.txt", path.join(cwd, ".pi/private.txt"));
    assert.equal((await intake.hooks.get("tool_call")({ toolName: "read", toolCallId: "retargeted", input: { path: ".pi/private.txt" } }, { cwd }))?.block, true, "retargeting an exact private grant cannot widen it");
  } finally { fs.rmSync(temporary, { recursive: true, force: true }); }
});

test("an unrestricted isolated workspace opens .pi/ source to file tools but never .git", async () => {
  const cwd = tmpFixture("pi-sidecar-path-policy-");
  try {
    for (const dir of [".pi/extensions", ".git", "src"]) fs.mkdirSync(path.join(cwd, dir), { recursive: true });
    for (const file of [".pi/extensions/tool.ts", ".git/config", "src/owned.js"]) fs.writeFileSync(path.join(cwd, file), "synthetic path policy fixture\n");
    let id = 0;
    const check = (hooks, toolName, input) => hooks.get("tool_call")({ toolName, toolCallId: `policy-${++id}`, input }, { cwd });
    const unrestricted = (await sidecar("coder", {}, { PI_ROLE_WORKSPACE_PATH_POLICY: "unrestricted" })).hooks;
    for (const [tool, input] of [["read", { path: ".pi/extensions/tool.ts" }], ["edit", { path: ".pi/extensions/tool.ts", edits: [] }], ["write", { path: ".pi/extensions/new.ts", content: "new" }], ["ls", { path: ".pi" }]]) {
      assert.equal(await check(unrestricted, tool, input), undefined, `unrestricted ${tool} reaches checkout .pi/ source`);
    }
    for (const file of [".git/config", "src/../.git/config"]) assert.equal((await check(unrestricted, "read", { path: file }))?.block, true, "Git state stays private");
    const protectedHooks = (await sidecar("coder")).hooks;
    assert.equal((await check(protectedHooks, "read", { path: ".pi/extensions/tool.ts" }))?.block, true, "a protected workspace keeps .pi/ private");
    assert.equal(await check(protectedHooks, "read", { path: "src/owned.js" }), undefined);
    await assert.rejects(sidecar("reviewer", {}, { PI_ROLE_WORKSPACE_PATH_POLICY: "unrestricted" }), /only in an isolated workspace/, "a shared-readonly child works in the parent tree, whose .pi/ is private");
    await assert.rejects(sidecar("coder", {}, { PI_ROLE_WORKSPACE_PATH_POLICY: "anything" }), /unknown workspace path policy/);
  } finally { fs.rmSync(cwd, { recursive: true, force: true }); }
});

test("SDK path fallback cannot substitute an unauthorized target after approval", async t => {
  const { createEditTool, createLsTool, createReadTool } = await import(path.join(piRoot, "dist/index.js"));
  const cwd = tmpFixture("pi-sidecar-sdk-paths-");
  try {
    fs.mkdirSync(path.join(cwd, "docs")); fs.mkdirSync(path.join(cwd, ".pi/private-dir"), { recursive: true });
    const privateText = "synthetic private normalization fixture";
    const privateFile = path.join(cwd, ".pi/private.txt");
    fs.writeFileSync(path.join(cwd, ".pi/private-dir/private-entry.txt"), privateText);
    const { hooks } = await sidecar("coder", { taskPolicy: { readZones: ["docs/"], writeZones: ["docs/"], storageBytes: 65536 } });
    const blocked = async (toolName, input) => (await hooks.get("tool_call")({ toolName, toolCallId: `${toolName}-${input.path}`, input }, { cwd }))?.block;
    const text = result => result.content.map(item => item.text || "").join("\n");
    for (const [requested, actual] of [["space\u00a0name", "space name"], ["café", "cafe\u0301"], ["capture 1 AM.png", "capture 1\u202fAM.png"], ["capture's", "capture’s"]]) {
      fs.writeFileSync(privateFile, privateText);
      fs.symlinkSync("../.pi/private.txt", path.join(cwd, "docs", actual));
      fs.symlinkSync("../.pi/private-dir", path.join(cwd, "docs", `dir ${actual}`));
      await t.test(requested, async () => {
        const file = { path: `docs/${requested}` };
        assert(text(await createReadTool(cwd).execute("sdk-read", file)).includes(privateText), "actual SDK resolves the read to the synthetic private target");
        assert.equal(await blocked("read", file), true);
        const edit = { ...file, edits: [{ oldText: "synthetic", newText: "edited" }] };
        await createEditTool(cwd).execute("sdk-edit", edit);
        assert.match(fs.readFileSync(privateFile, "utf8"), /^edited/, "actual SDK resolves the edit to the synthetic private target");
        assert.equal(await blocked("edit", edit), true);
        const directory = { path: `docs/dir ${requested}` };
        assert.match(text(await createLsTool(cwd).execute("sdk-ls", directory)), /private-entry/, "actual SDK resolves the directory to the synthetic private target");
        for (const toolName of ["ls", "grep", "find"]) assert.equal(await blocked(toolName, { ...directory, pattern: "x" }), true, toolName);
      });
    }
  } finally { fs.rmSync(cwd, { recursive: true, force: true }); }
});

test("a leading @ is part of the name for SDK file tools", async () => {
  const { createWriteTool } = await import(path.join(piRoot, "dist/index.js"));
  const cwd = tmpFixture("pi-sidecar-at-paths-");
  try {
    for (const dir of ["docs", "@docs", "@types"]) fs.mkdirSync(path.join(cwd, dir));
    for (const file of ["docs/owned.txt", "@docs/owned.txt", "@types/owned.d.ts"]) fs.writeFileSync(path.join(cwd, file), "synthetic at-sign fixture\n");
    const { hooks } = await sidecar("coder", { taskPolicy: { readZones: ["docs/", "@types/"], writeZones: ["docs/"], storageBytes: 65536 } });
    const check = (toolName, input) => hooks.get("tool_call")({ toolName, toolCallId: `${toolName}-${input.path}`, input }, { cwd });
    const write = { path: "@docs/new.txt", content: "new" };
    await createWriteTool(cwd).execute("sdk-write", write);
    assert(fs.existsSync(path.join(cwd, "@docs/new.txt")), "actual SDK writes the name as given");
    assert.equal((await check("write", write))?.block, true, "a docs/ grant does not cover @docs/");
    assert.equal((await check("read", { path: "@docs/owned.txt" }))?.block, true);
    assert.equal(await check("read", { path: "@types/owned.d.ts" }), undefined, "an owned name that starts with @ is readable");
  } finally { fs.rmSync(cwd, { recursive: true, force: true }); }
});

test("new owned files can be written without granting symlinked ancestors", async () => {
  const cwd = tmpFixture("pi-sidecar-new-path-");
  try {
    fs.mkdirSync(path.join(cwd, "docs")); fs.mkdirSync(path.join(cwd, "other"));
    const { hooks } = await sidecar("coder", { taskPolicy: { readZones: [], writeZones: ["docs/"], storageBytes: 65536 } });
    const check = file => hooks.get("tool_call")({ toolName: "write", toolCallId: file, input: { path: file, content: "fixture" } }, { cwd });
    assert.equal(await check("docs/new/deep/file.txt"), undefined);
    fs.symlinkSync("../other", path.join(cwd, "docs/alias"));
    assert.equal((await check("docs/alias/new/file.txt"))?.block, true);
  } finally { fs.rmSync(cwd, { recursive: true, force: true }); }
});

test("diagnostic sidecar preserves stderr findings and failed collection status", async t => {
  const { containmentProbe } = require("../src/specialist-tools");
  const { digest } = require("../src/subagent-task-contracts");
  if (!containmentProbe().available) return t.skip("usable bubblewrap required");
  const cwd = tmpFixture("pi-sidecar-diagnostics-");
  let passed = false;
  try {
    for (const name of ["true", "false"]) {
      fs.copyFileSync(`/usr/bin/${name}`, path.join(cwd, "target"));
      const { tools, hooks } = await sidecar("code-profiler", { domainInput: { execution: { authorization: "Run this synthetic fixture only.", target: "target", sha256: digest(fs.readFileSync(path.join(cwd, "target"))).slice(7), args: [], operations: ["time-profile"], timeoutMs: 5000 } }, taskPolicy: { readZones: ["target"], writeZones: [] } });
      const input = { operation: "time-profile", file: "target" };
      assert.equal(await hooks.get("tool_call")({ toolName: "role_domain", toolCallId: name, input }, { cwd }), undefined);
      const result = await tools.get("role_domain").execute(name, input, undefined, undefined, { cwd });
      assert.match(result.content[0].text, /Maximum resident set size/);
      assert.equal(result.isError, name === "false");
      assert.equal(result.details.exitCode, name === "false" ? 1 : 0);
      assert.equal(result.details.diagnosticEvidence.operation, "time-profile");
      assert.equal((await hooks.get("tool_call")({ toolName: "bash", toolCallId: "shell", input: { command: "true" } }, { cwd })).block, true);
      await assert.rejects(() => tools.get("role_domain").execute("denied", { operation: "gdb-backtrace", file: "target" }, undefined, undefined, { cwd }), /OPERATION_DENIED/);
    }
    passed = true;
  } finally {
    if (passed) fs.rmSync(cwd, { recursive: true, force: true });
    else console.error(`Diagnostic sidecar failure fixture retained: ${cwd}`);
  }
});

test("dossiers survive the actual sidecar tool and parent RPC validation", async t => {
  const dossier = {
    assumptions: [{ id: "a1", statement: "Fixture input is authoritative for this transport test." }],
    claims: [{ id: "c1", statement: "The fixture declares a proposition.", status: "observed", assumptionIds: ["a1"], evidenceIds: ["e1"], limitationIds: ["l1"], proofObligationIds: ["p1"] }],
    evidenceRefs: [{ id: "e1", source: "fixture.txt", locator: "line:1", observation: "A declared fixture proposition." }],
    limitations: [{ id: "l1", statement: "Transport validation does not prove this proposition." }],
    proofObligations: [{ id: "p1", statement: "Independent native checking is separate." }],
    certificate: { kind: "bezout-gcd", targetDigest: `sha256:${"1".repeat(64)}`, u: "-1", v: "3" },
    leanProof: { targetDigest: `sha256:${"2".repeat(64)}`, source: "theorem candidate : True := True.intro\n" },
  };
  for (const roleId of ["mathematical-researcher", "reverse-engineer", "reliability-investigator", "code-profiler", "security-reviewer"]) await t.test(roleId, async () => {
    const { tools, role } = await sidecar(roleId);
    const params = { summary: "A bounded specialist dossier with explicit sources and limitations.", findings: [], evidence: [{ summary: "Inspected the declared synthetic fixture." }], dossier };
    assert.equal(validateRoleSubmission(params, { schema: role.outputSchema, maxResultChars: 131072 }).ok, true);
    const tool = tools.get("submit_role_result");
    const ctx = { cwd: process.cwd(), sessionManager: { getSessionFile: () => null } };
    const { dossier: omitted, ...missing } = params;
    await assert.rejects(() => tool.execute("missing", missing, undefined, undefined, ctx), /missing required field: dossier/);
    const reply = await tool.execute("submit", params, undefined, undefined, ctx);
    assert.deepEqual(reply.details.result.dossier, dossier);
    assert.equal(reply.terminate, true);
    const messages = [
      { role: "assistant", stopReason: "toolUse", content: [{ type: "toolCall", id: "submit", name: "submit_role_result", arguments: params }] },
      { role: "toolResult", toolCallId: "submit", toolName: "submit_role_result", isError: false, ...reply },
    ];
    const validated = validateRpcCompletion({ agentEnd: { type: "agent_end", messages }, messages, budget: null, roleContract: role, requireRoleResultV2: true, subagentId: "boundary-fixture" });
    assert.equal(validated.ok, true, JSON.stringify(validated));
    assert.deepEqual(validated.submittedResult.dossier, dossier);
  });
});

test("an unbudgeted role is held at submission to the size bound the parent enforces", async () => {
  const role = structuredClone(DEFAULT_ROLE_CONTRACTS.find(contract => contract.roleId === "patch-reviewer"));
  role.budget = null;
  const { tools } = await sidecar("patch-reviewer", {}, { PI_ROLE_CONTRACT_B64: Buffer.from(JSON.stringify(role)).toString("base64url") });
  const submit = tools.get("submit_role_result");
  const ctx = { cwd: process.cwd(), sessionManager: { getSessionFile: () => null } };
  // Exactly the canonical public fields, so the transport form is what is measured.
  const review = detail => ({
    summary: "Reviewed the integrated candidate against its declared scope.",
    findings: [{ id: "F1", detail }],
    evidence: [{ summary: "Inspected every declared changed path." }],
    artifacts: [],
    proposedPatch: null,
    verification: { status: "passed", evidence: [{ check: "scope", result: "passed" }] },
  });
  // The observed failure: the child accepted a 17,642-character review that the
  // parent then rejected, ending the member with SUBAGENT_INVALID_RESULT.
  await assert.rejects(() => submit.execute("oversized", review("x".repeat(17000)), undefined, undefined, ctx), /exceeds the 12000-character limit by \d+; shorten/);
  // Within the bound as sent, but over it once the envelope's version fields are
  // counted the way the parent counts them.
  const nearLimit = review("x".repeat(11990 - JSON.stringify(review("")).length));
  assert.equal(JSON.stringify(nearLimit).length, 11990);
  assert.equal(validateRoleSubmission({ schemaVersion: 2, contractVersion: "role-v2", ...nearLimit }, { schema: role.outputSchema, maxResultChars: 12000 }).ok, false, "the parent rejects this envelope");
  await assert.rejects(() => submit.execute("near-limit", nearLimit, undefined, undefined, ctx), /exceeds the 12000-character limit/);
  const params = review("The shared capture helper preserves the face loop.");
  const reply = await submit.execute("compact", params, undefined, undefined, ctx);
  const messages = [
    { role: "assistant", stopReason: "toolUse", content: [{ type: "toolCall", id: "compact", name: "submit_role_result", arguments: params }] },
    { role: "toolResult", toolCallId: "compact", toolName: "submit_role_result", isError: false, ...reply },
  ];
  const validated = validateRpcCompletion({ agentEnd: { type: "agent_end", messages }, messages, budget: null, roleContract: role, requireRoleResultV2: true, subagentId: "boundary-fixture" });
  assert.equal(validated.ok, true, JSON.stringify(validated));
});

test("a dossier claim citing an undefined evidence ID is rejected at submission, while the child can still correct it", async () => {
  const { role, tools } = await sidecar("patch-reviewer");
  const submit = tools.get("submit_role_result");
  const ctx = { cwd: process.cwd(), sessionManager: { getSessionFile: () => null } };
  const review = evidenceIds => ({
    summary: "Reviewed the integrated candidate against its declared scope.",
    findings: [{ id: "F1", detail: "The shared extents replace both producers' copies." }],
    evidence: [{ id: "E1", check: "scope", result: "Six changed paths match the candidate." }, { id: "E3", check: "callers", result: "No caller restates the extents." }],
    artifacts: [],
    proposedPatch: null,
    verification: { status: "passed", evidence: [{ check: "scope", result: "passed" }] },
    dossier: {
      assumptions: [],
      proofObligations: [],
      limitations: [{ id: "L1", statement: "Builds were not re-run in this role." }],
      claims: [{ id: "C1", statement: "The patch is internally consistent.", status: "observed", assumptionIds: [], evidenceIds, limitationIds: ["L1"], proofObligationIds: [] }],
      evidenceRefs: [{ id: "E1", source: "role_diff", locator: "6 changed paths", observation: "The path set matches the candidate." }],
    },
  });
  // The observed failure: a swarm verifier's passing review cited top-level
  // evidence IDs from its dossier claim. The child accepted it and the parent
  // then ended the member with SUBAGENT_INVALID_RESULT.
  const dangling = review(["E1", "E3", "E4"]);
  assert(validateRoleSubmission({ schemaVersion: 2, contractVersion: "role-v2", ...dangling }, { schema: role.outputSchema }).errors.some(error => error.includes("dangling-evidenceIds:C1")), "the parent rejects this dossier");
  await assert.rejects(() => submit.execute("dangling", dangling, undefined, undefined, ctx), /dangling-evidenceIds:C1 \(E3, E4 not in dossier\.evidenceRefs\)/);
  // Completion policy comes from the same validator: a review without a verdict
  // is rejected here as well.
  await assert.rejects(() => submit.execute("no-verdict", { ...review(["E1"]), verification: { status: "not-run", evidence: [] } }, undefined, undefined, ctx), /verification\.status must be passed or failed/);
  const corrected = review(["E1"]);
  const reply = await submit.execute("corrected", corrected, undefined, undefined, ctx);
  const messages = [
    { role: "assistant", stopReason: "toolUse", content: [{ type: "toolCall", id: "corrected", name: "submit_role_result", arguments: corrected }] },
    { role: "toolResult", toolCallId: "corrected", toolName: "submit_role_result", isError: false, ...reply },
  ];
  const validated = validateRpcCompletion({ agentEnd: { type: "agent_end", messages }, messages, budget: role.budget, roleContract: role, requireRoleResultV2: true, subagentId: "boundary-fixture" });
  assert.equal(validated.ok, true, JSON.stringify(validated));
});

test("vision critiques survive the actual sidecar and parent RPC validation", async () => {
  const { tools, role, hooks } = await sidecar("3d-critic", { taskPolicy: { readZones: [], writeZones: [] } });
  const visualCritique = {
    artifactDigest: `sha256:${"1".repeat(64)}`, previewDigest: `sha256:${"2".repeat(64)}`, verdict: "revise",
    observations: ["front", "rear", "top"].map(view => ({ view, observation: "The synthetic shape has a wide body." })),
    corrections: [{ view: "front", issue: "The body is too wide.", action: "Reduce its width to match the brief." }],
    limitations: ["Fixture response, not live visual judgment."],
  };
  const params = { summary: "Independent visual critique with concrete modeling corrections.", evidence: [{ summary: "Inspected synthetic contact-sheet views." }], visualCritique };
  const ctx = { cwd: process.cwd(), sessionManager: { getSessionFile: () => null } };
  for (const toolName of ["read", "write", "edit", "bash", "role_domain"]) assert.equal((await hooks.get("tool_call")({ toolName, toolCallId: toolName, input: { path: "README.md" } }, ctx)).block, true);
  const reply = await tools.get("submit_role_result").execute("submit", params, undefined, undefined, ctx);
  assert.deepEqual(reply.details.result.visualCritique, visualCritique);
  const messages = [
    { role: "assistant", stopReason: "toolUse", content: [{ type: "toolCall", id: "submit", name: "submit_role_result", arguments: params }] },
    { role: "toolResult", toolCallId: "submit", toolName: "submit_role_result", isError: false, ...reply },
  ];
  const validated = validateRpcCompletion({ agentEnd: { type: "agent_end", messages }, messages, budget: null, roleContract: role, requireRoleResultV2: true, subagentId: "boundary-fixture" });
  assert.equal(validated.ok, true, JSON.stringify(validated));
  assert.deepEqual(validated.submittedResult.visualCritique, visualCritique);
});
