#!/usr/bin/env node
// Project setup checks: what this checkout needs from Pi, Hermes, the global settings and its own
// extensions. Each probe runs Pi offline with a throwaway agent directory, bounded by a deadline.
import { spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { createRequire } from "node:module";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { canonicalRepoRoot, fail, home, isFile, repoRoot, which } from "./lib/harness.mjs";

const require = createRequire(import.meta.url);
const { queueReadiness } = require(join(repoRoot, "src", "pi-queue-adapter.js"));

let failures = 0;
const ok = (text) => console.log(`ok - ${text}`);
const notOk = (text) => {
	console.error(`not ok - ${text}`);
	failures++;
};
const check = (name, predicate) => {
	if (predicate()) ok(name);
	else notOk(name);
};

const agentDir = process.env.PI_CODING_AGENT_DIR || join(home(), ".pi", "agent");
const traceDir = process.env.PI_TRACE_DIR || join(repoRoot, ".pi", "traces");
const harnessRoot = canonicalRepoRoot();

check("pi CLI is available", () => Boolean(which("pi")));
check("hermes CLI is available", () => Boolean(which("hermes")));
check("version-controlled Hermes advisory extension exists", () => isFile(join(repoRoot, "extensions", "hermes-advisory", "index.ts")));
check("project trace extension exists", () => isFile(join(repoRoot, ".pi", "extensions", "trace-observability", "index.ts")));
check("project cognitive extension exists", () => isFile(join(repoRoot, ".pi", "extensions", "reasoning-runtime", "index.ts")));
check("project goal extension exists", () => isFile(join(repoRoot, ".pi", "extensions", "goal", "index.ts")));
check("global Pi settings file exists", () => isFile(join(agentDir, "settings.json")));

/** Whether the global settings list `target` among its extensions, compared by absolute path. */
function settingsLoads(target) {
	try {
		const settings = JSON.parse(readFileSync(join(agentDir, "settings.json"), "utf8"));
		const wanted = resolve(target);
		return (settings.extensions || []).map((entry) => resolve(entry)).includes(wanted);
	} catch {
		return false;
	}
}
check("global settings loads harness .pi/extensions", () => settingsLoads(join(harnessRoot, ".pi", "extensions")));
check("global settings loads harness repo extensions", () => settingsLoads(join(harnessRoot, "extensions")));
check("multi-login extension exists", () => isFile(join(repoRoot, "extensions", "multi-login", "index.ts")));
check("queue extension exists", () => isFile(join(repoRoot, "extensions", "pi-queue", "index.ts")));
check("queue client runtime is installed", () => spawnSync(process.execPath, [join(repoRoot, "scripts", "setup-pi-queue.mjs"), "--check"], { stdio: "ignore" }).status === 0);
check("queue client local readiness", () => {
	const readiness = queueReadiness();
	console.log(JSON.stringify(readiness));
	return !["invalid-config", "not-installed"].includes(readiness.outcome);
});
check("trace directory is writable", () => {
	mkdirSync(traceDir, { recursive: true });
	return true;
});

const smokeAgentDir = mkdtempSync(join(tmpdir(), "pi-project-setup-agent-"));
const smokeTraceDir = mkdtempSync(join(tmpdir(), "pi-project-setup-trace-"));
const cleanup = () => {
	rmSync(smokeAgentDir, { recursive: true, force: true });
	rmSync(smokeTraceDir, { recursive: true, force: true });
};
process.on("exit", cleanup);

const smokeTimeoutSeconds = /^[1-9][0-9]*$/.test(process.env.PI_PROJECT_SETUP_SMOKE_TIMEOUT_SECONDS ?? "")
	? Number(process.env.PI_PROJECT_SETUP_SMOKE_TIMEOUT_SECONDS)
	: 90;

/** One Pi command with a deadline; its output is shown when it fails, so the reason is visible. */
function smoke(name, args, env = {}) {
	const log = join(tmpdir(), `pi-project-setup-smoke-${process.pid}-${Math.random().toString(36).slice(2)}.log`);
	const started = Date.now();
	const result = spawnSync(which("pi") ?? "pi", args, {
		cwd: repoRoot,
		encoding: "utf8",
		timeout: smokeTimeoutSeconds * 1000,
		killSignal: "SIGTERM",
		env: { ...process.env, PI_OFFLINE: "1", PI_CODING_AGENT_DIR: smokeAgentDir, ...env },
		shell: process.platform === "win32" && /\.(cmd|bat)$/i.test(which("pi") ?? ""),
	});
	writeFileSync(log, `${result.stdout ?? ""}${result.stderr ?? ""}`);
	const elapsed = Math.round((Date.now() - started) / 1000);
	if (result.error?.code === "ETIMEDOUT") {
		notOk(`${name} (timed out after ${elapsed}s; limit=${smokeTimeoutSeconds}s)`);
	} else if (result.status !== 0) {
		notOk(`${name} (exit=${result.status} after ${elapsed}s)`);
	} else {
		ok(`${name} (${elapsed}s)`);
		return;
	}
	const output = readFileSync(log, "utf8").trim().split(/\r?\n/).slice(-40);
	if (output.length) {
		console.error(`--- ${name} output (last 40 lines) ---`);
		console.error(output.join("\n"));
	}
}

smoke("cognitive extension command smoke", ["-p", "--no-session", "--no-extensions", "-e", ".pi/extensions/reasoning-runtime/index.ts", "/cognitive-status"], {
	PI_COGNITIVE_AUTO_VERIFY: "0",
	PI_COGNITIVE_AUTO_CHECKPOINT: "0",
	PI_COGNITIVE_ORCHESTRATION_ENABLED: "0",
});
smoke("trace extension command smoke", ["-p", "--no-session", "--no-extensions", "-e", ".pi/extensions/trace-observability/index.ts", "/trace-status"], { PI_TRACE_DIR: smokeTraceDir });
smoke("goal extension command smoke", ["-p", "--no-session", "--no-extensions", "-e", ".pi/extensions/goal/index.ts", "/goal-status"]);
smoke("Hermes advisory extension command smoke", ["-p", "--no-session", "--no-extensions", "-e", "extensions/hermes-advisory/index.ts", "/hermes-status"]);
smoke("multi-login extension command smoke", ["-p", "--no-session", "--no-extensions", "-e", "extensions/multi-login/index.ts", "/multi-login"]);
smoke("queue extension offline readiness smoke", ["-p", "--no-session", "--no-extensions", "-e", "extensions/pi-queue/index.ts", "/queue-status"], {
	PI_QUEUE_ENV: join(smokeAgentDir, "queue-unconfigured.env"),
	PI_QUEUE: "1",
});

if (failures > 0) fail(`${failures} setup check(s) failed.`);
console.log("\nproject setup checks passed");
