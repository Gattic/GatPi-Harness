#!/usr/bin/env node
// Install the version-controlled skills from this repository into local agent skill directories.
//
// Defaults:
//   source:        <repo>/skills/skills
//   manifest:      <repo>/skills/skills/managed-skills.txt
//   destinations: ~/.claude/skills and ~/.agents/skills
//
// Overrides: PI_SKILLS_SOURCE_DIR, PI_SKILLS_MANIFEST_FILE, CLAUDE_SKILLS_DIR, AGENT_SKILLS_DIR,
// PI_USER_SKILLS_DIR, PI_SKILLS_SHADOW_BACKUP_DIR.
//
// Pi loads its user skill root (default ~/.pi/agent/skills) ahead of the shared catalog and keys
// skills by their declared name, so a same-named skill there shadows the managed copy. Managed names
// are authoritative: such copies are moved into a timestamped backup instead of silently winning.
import { createHash } from "node:crypto";
import { existsSync, mkdirSync, readdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { dirname, isAbsolute, join, parse, relative, resolve, sep } from "node:path";
import { canonical, copyTree, fail, home, isDirectory, isFile, removeTree, repoRoot } from "./lib/harness.mjs";

const USAGE = `Usage: scripts/install-agent-skills.mjs [--dry-run] [--list] [--agents-only]

Installs the exact managed catalog from skills/skills/managed-skills.txt to:
  - ~/.claude/skills
  - ~/.agents/skills

Each destination stores .pi-harness-managed-skills. On later installs, names in that destination
manifest but no longer in the source manifest are pruned. Unmanaged destination entries are never
removed.

A skill in Pi's user skill root (~/.pi/agent/skills) that declares a managed name is moved to a
timestamped backup so the managed copy is the one Pi loads.

Options:
  --dry-run      Print install/prune/shadow actions without writing files.
  --list         List the validated managed catalog and exit.
  --agents-only  Skip the Claude destination; used when only Pi is in scope.
  -h, --help     Show this help.`;

let dryRun = false;
let listOnly = false;
let agentsOnly = false;
for (const arg of process.argv.slice(2)) {
	if (arg === "--dry-run") dryRun = true;
	else if (arg === "--list") listOnly = true;
	else if (arg === "--agents-only") agentsOnly = true;
	else if (arg === "-h" || arg === "--help") {
		console.log(USAGE);
		process.exit(0);
	} else fail(`Unknown argument: ${arg}\n${USAGE}`, 2);
}

const sourceDir = process.env.PI_SKILLS_SOURCE_DIR || join(repoRoot, "skills", "skills");
const sourceManifest = process.env.PI_SKILLS_MANIFEST_FILE || join(sourceDir, "managed-skills.txt");
const claudeDest = process.env.CLAUDE_SKILLS_DIR || join(home(), ".claude", "skills");
const agentDest = process.env.AGENT_SKILLS_DIR || join(home(), ".agents", "skills");
const piUserSkillsDir = process.env.PI_USER_SKILLS_DIR || join(process.env.PI_CODING_AGENT_DIR || join(home(), ".pi", "agent"), "skills");
const shadowBackupRoot = process.env.PI_SKILLS_SHADOW_BACKUP_DIR || join(process.env.PI_CODING_AGENT_DIR || join(home(), ".pi", "agent"), "backups", "skills-shadowed");
const DEST_MANIFEST_NAME = ".pi-harness-managed-skills";

if (!isDirectory(sourceDir)) fail(`Skill source directory does not exist: ${sourceDir}`);
if (!isFile(sourceManifest)) fail(`Managed skill manifest does not exist: ${sourceManifest}`);

/** Names listed in a manifest: one per line, comments and blank lines ignored. */
function readManifest(file) {
	return readFileSync(file, "utf8")
		.split(/\r?\n/)
		.map((line) => line.trim())
		.filter((line) => line && !line.startsWith("#"))
		.map((line) => line.split(/\s+/)[0]);
}

function validName(name) {
	return /^[a-z0-9]+(-[a-z0-9]+)*$/.test(name);
}

/** Match Pi's resolution: YAML frontmatter name, otherwise the directory name. */
function declaredSkillName(dir) {
	const skill = readFileSync(join(dir, "SKILL.md"), "utf8");
	const match = /^name:[ \t]*(.*)$/m.exec(skill);
	if (!match) return dir.split(/[\\/]/).pop();
	let value = match[1].replace(/\s+#.*$/, "").replace(/\s+$/, "");
	if (/^".*"$/.test(value) || /^'.*'$/.test(value)) value = value.slice(1, -1);
	return value || dir.split(/[\\/]/).pop();
}

/** Every file under `dir`, relative, in byte order: what a directory digest covers. */
function filesUnder(dir, prefix = "", found = []) {
	for (const entry of readdirSync(dir, { withFileTypes: true })) {
		const name = prefix ? `${prefix}/${entry.name}` : entry.name;
		if (entry.isDirectory()) filesUnder(join(dir, entry.name), name, found);
		else found.push(name);
	}
	return found.sort();
}

/** The bash version hashed sorted `sha256sum` lines; the same digest is compared here. */
function directoryDigest(dir) {
	const digest = createHash("sha256");
	for (const name of filesUnder(dir)) {
		digest.update(`${createHash("sha256").update(readFileSync(join(dir, name))).digest("hex")}  ./${name}\n`);
	}
	return digest.digest("hex");
}

const managedNames = [...new Set(readManifest(sourceManifest))].sort();
if (!managedNames.length) fail(`Managed skill manifest is empty: ${sourceManifest}`);
for (const name of managedNames) {
	if (!validName(name)) fail(`Invalid managed skill name: ${name}`);
	if (!isFile(join(sourceDir, name, "SKILL.md"))) fail(`Managed skill is missing SKILL.md: ${name}`);
	const declared = declaredSkillName(join(sourceDir, name));
	if (declared !== name) fail(`Skill frontmatter name does not match its directory: ${name} (${declared})`);
}

const discoveredNames = readdirSync(sourceDir, { withFileTypes: true })
	.filter((entry) => entry.isDirectory() && isFile(join(sourceDir, entry.name, "SKILL.md")))
	.map((entry) => entry.name)
	.sort();
if (managedNames.join("\n") !== discoveredNames.join("\n")) {
	console.error("Managed skill manifest does not match discovered skills");
	console.error("Manifest:");
	for (const name of managedNames) console.error(`  ${name}`);
	console.error("Discovered:");
	for (const name of discoveredNames) console.error(`  ${name}`);
	process.exit(1);
}

if (listOnly) {
	for (const name of managedNames) console.log(name);
	process.exit(0);
}

/** A destination must be a real directory path, not the filesystem root. */
function assertSafeDestination(dest) {
	if (!dest || resolve(dest) === parse(resolve(dest)).root) fail(`Refusing unsafe destination: ${dest || "<empty>"}`);
}

function installTo(dest) {
	assertSafeDestination(dest);
	const destManifest = join(dest, DEST_MANIFEST_NAME);
	const current = new Set(managedNames);
	const previous = isFile(destManifest) ? [...new Set(readManifest(destManifest))].sort() : [];
	for (const name of previous) if (!validName(name)) fail(`Invalid name in destination manifest ${destManifest}: ${name}`);

	console.log(dryRun ? `Would reconcile ${managedNames.length} managed skills in ${dest}` : `Reconciling ${managedNames.length} managed skills in ${dest}`);
	if (!dryRun) mkdirSync(dest, { recursive: true });

	for (const name of previous) {
		if (current.has(name)) continue;
		const target = join(dest, name);
		if (!existsSync(target)) continue;
		if (dryRun) console.log(`  would prune managed skill: ${name}`);
		else {
			removeTree(target);
			console.log(`  pruned managed skill: ${name}`);
		}
	}

	for (const name of managedNames) {
		const target = join(dest, name);
		if (dryRun) {
			console.log(`  would install: ${name} -> ${target}`);
			continue;
		}
		removeTree(target);
		mkdirSync(target, { recursive: true });
		copyTree(join(sourceDir, name), target);
		if (directoryDigest(join(sourceDir, name)) !== directoryDigest(target)) fail(`Installed skill hash mismatch: ${name} in ${dest}`);
		console.log(`  installed: ${name}`);
	}

	if (dryRun) console.log(`  would write managed manifest: ${destManifest}`);
	else {
		const temp = join(dest, `${DEST_MANIFEST_NAME}.tmp.${process.pid}`);
		writeFileSync(temp, `${managedNames.join("\n")}\n`, { mode: 0o600 });
		renameSync(temp, destManifest);
	}
}

/** Every SKILL.md under `root`, skipping node_modules and dot directories as Pi's discovery does. */
function skillFiles(root, found = []) {
	for (const entry of readdirSync(root, { withFileTypes: true })) {
		const path = join(root, entry.name);
		if (entry.isDirectory()) {
			if (entry.name === "node_modules" || entry.name.startsWith(".")) continue;
			if (isFile(join(path, "SKILL.md"))) found.push(join(path, "SKILL.md"));
			else skillFiles(path, found);
		} else if (entry.isFile() && entry.name === "SKILL.md") found.push(path);
	}
	return found;
}

function reconcileShadowedManagedSkills() {
	if (!isDirectory(piUserSkillsDir)) return;
	assertSafeDestination(agentDest);
	if (canonical(piUserSkillsDir) === canonical(agentDest)) fail(`Pi user skill directory and managed destination are the same path: ${agentDest}`);
	// A backup inside a skill root would still be discovered by Pi, so the displaced skill would keep shadowing the managed copy.
	for (const existing of [piUserSkillsDir, agentDest]) {
		const root = canonical(existing);
		const backup = canonical(shadowBackupRoot);
		const rel = relative(root, backup);
		if (rel === "" || (!rel.startsWith("..") && !isAbsolute(rel))) fail(`Shadow backup directory must be outside skill roots: ${shadowBackupRoot}`);
	}
	// Pi treats a directory holding SKILL.md as one skill and does not descend into it.
	if (isFile(join(piUserSkillsDir, "SKILL.md"))) fail(`Pi user skill root is itself a skill directory: ${piUserSkillsDir}`);

	const managed = new Set(managedNames);
	const displaced = [];
	for (const file of skillFiles(piUserSkillsDir)) {
		const dir = dirname(file);
		if (!managed.has(declaredSkillName(dir))) continue;
		// An enclosing displaced directory takes its children with it.
		if (displaced.some((existing) => dir === existing || dir.startsWith(`${existing}/`) || dir.startsWith(`${existing}\\`))) continue;
		displaced.push(dir);
	}
	if (!displaced.length) return;

	const stamp = new Date().toISOString().replace(/[-:]/g, "").replace(/\.\d{3}Z$/, "Z");
	const backupDir = join(shadowBackupRoot, stamp);
	for (const dir of displaced) {
		const rel = relative(piUserSkillsDir, dir);
		const target = join(backupDir, rel);
		// A skill's name is group/skill on every OS; only the paths are native.
		const shown = rel.split(sep).join("/");
		if (dryRun) {
			console.log(`  would shadow: ${shown} -> ${target}`);
			continue;
		}
		if (existsSync(target)) fail(`Backup target already exists: ${target}`);
		mkdirSync(dirname(target), { recursive: true });
		renameSync(dir, target);
		console.log(`  shadowed: ${shown} -> ${target}`);
	}
}

if (agentsOnly) {
	reconcileShadowedManagedSkills();
	installTo(agentDest);
} else {
	installTo(claudeDest);
	reconcileShadowedManagedSkills();
	installTo(agentDest);
}
console.log("Done.");
