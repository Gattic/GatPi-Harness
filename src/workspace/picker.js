"use strict";

const path = require("node:path");
const fs = require("node:fs");
const { randomUUID } = require("node:crypto");
const { assertProjectScope } = require("../project-scope");
const { manifest } = require("./npm");
const { check, read, editable, configure, suggestions, contains, init } = require("./registry");

// Add one local binding without silently expanding remote permissions.
async function pick({ cwd, ui, hasUI }) {
  check(hasUI, "Use the workspace CLI without a terminal");
  if (!read("identity.json", null)) {
    if (!await ui.confirm("Initialize this workstation?", "Create a private local identity. No peers or project permissions are added.")) return;
    init();
  }
  const current = read("workspace.json", { catalog: { projects: [], workspaces: [] }, local: [], peers: [] });
  const plan = editable(current);
  const choices = suggestions(cwd);
  const root = await ui.select("Approved directory", choices.map(c => c.root));
  if (!root) return;
  const sub = await ui.input("Package subdirectory (empty for the whole checkout)", "packages/library");
  if (sub === undefined) return;
  const dir = fs.realpathSync(path.resolve(root, sub));
  check(contains(root, dir), "Package must be under the selected directory");
  assertProjectScope(cwd, dir);
  const pkg = manifest(dir).name;
  const origin = choices.find(c => c.root === root);
  const { projects, workspaces } = plan.catalog;
  const workspaceId = await ui.select("Workspace", ["New workspace…", ...workspaces.map(w => w.id)]);
  if (!workspaceId) return;
  let group = workspaces.find(w => w.id === workspaceId);
  if (!group) {
    const name = await ui.input("Workspace ID", "commerce");
    if (!name) return;
    group = { id: name, name, projects: [], edges: [] };
    workspaces.push(group);
  }
  const labels = projects.map(p => {
    const related = choices.some(c => plan.local.some(b => b.project === p.id && b.root === c.root) && ((origin.worktreeGroup && c.worktreeGroup === origin.worktreeGroup) || (origin.originHint && c.originHint === origin.originHint)));
    return `${p.name} (${p.id})${related || pkg && pkg === p.package ? " · possible match" : ""}`;
  });
  const selection = await ui.select("New project or another copy? Hints are not identity.", ["New project…", ...labels]);
  if (!selection) return;
  let project = projects[labels.indexOf(selection)];
  if (!project) {
    const name = await ui.input("Project label", "Library");
    if (!name) return;
    project = { id: randomUUID(), name, package: pkg };
    projects.push(project);
  }
  if (!group.projects.includes(project.id)) group.projects.push(project.id);
  const label = await ui.input("Checkout label", "Laptop");
  if (!label) return;
  const binding = { id: randomUUID(), root: dir, project: project.id, label, ops: ["inventory", "search", "graph"] };
  plan.local.push(binding);
  const preview = configure(cwd, plan);
  check(preview.next.local.slice(0, -1).every((row, i) => row.identity === current.local[i].identity && row.ruleHash === current.local[i].ruleHash && row.authority === current.local[i].authority), "Existing approval would change. Review the full configuration in the CLI.");
  if (await ui.confirm(`Add ${label} to ${group.name}?`, `${dir}\n${project.name} (${project.id}) · ${project.package || "manual"}\nLocal only: ${binding.ops.join(", ")}. Use the CLI for edges and other permissions.`)) {
    configure(cwd, plan, preview.digest);
    ui.notify(`Bound ${binding.id}`, "info");
  }
}
module.exports = { pick };
