import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { Text } from "@earendil-works/pi-tui";
import { validateToolArguments } from "@earendil-works/pi-ai";
import { builtinProviders, getBuiltinModelDataGeneratedAt } from "@earendil-works/pi-ai/providers/all";
import { ANTIGRAVITY_PROVIDER_ID, antigravityProvider } from "./antigravity/index";
import { ANTIGRAVITY_ACP_PROVIDER_ID, antigravityAcpProvider } from "./antigravity-acp/index";
import { closeAcpConversations, questionOptionLabels } from "./antigravity-acp/stream";
import { loadAcpMcpServers } from "./antigravity-acp/mcp-servers";
import { createRequire } from "node:module";
import { homedir } from "node:os";
import { fileURLToPath } from "node:url";
import { dirname, join, resolve } from "node:path";

const require = createRequire(import.meta.url);
const LIB_ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "..", "..");
const {
  aliasProviderId,
  loadConfig,
  CooldownStore,
  DirectoryModelStore,
  isAccountFailure,
  expandPriority,
  describeCandidates,
  nextCandidate,
  createAliasProvider,
} = require(join(LIB_ROOT, "src", "multi-login.js"));
const { withAnthropicOAuth } = require(join(LIB_ROOT, "src", "anthropic-oauth.js"));
const { withStoredCatalog } = require(join(LIB_ROOT, "src", "stored-catalog.js"));
const { instrumentExtensionCommands } = require(join(LIB_ROOT, "src", "pi-extension-kit.js"));
const { createAcpPermissionGate } = require(join(LIB_ROOT, "src", "acp-permission-gate.js"));
const { createAcpClientFileHandlers } = require(join(LIB_ROOT, "src", "acp-client-tools.js"));
const { createAcpHarnessTools } = require(join(LIB_ROOT, "src", "acp-harness-tools.js"));
const { projectScope } = require(join(LIB_ROOT, "src", "project-scope.js"));
const { askPerson } = require(join(LIB_ROOT, "src", "person-question.js"));

const EXTENSION_VERSION = "multi-login-2026-10-12.1";
const AGENT_DIR = process.env.PI_CODING_AGENT_DIR || join(homedir(), ".pi", "agent");
/** Transcript entry for a question the ACP server asked, with its answer when it has one. */
const ACP_QUESTION_ENTRY = "acp-question";

export default function multiLogin(pi: ExtensionAPI) {
  pi = instrumentExtensionCommands(pi, { extension: "multi-login", version: EXTENSION_VERSION }) as ExtensionAPI;
  const config = loadConfig({ agentDir: AGENT_DIR, siteFile: join(LIB_ROOT, "config", "site", "multi-login.json"), defaultFile: join(LIB_ROOT, "config", "multi-login.json") });
  const bases = new Map(builtinProviders().map((provider: any) => [provider.id, provider]));
  // The live extension context, captured from the session events below. The ACP
  // authority gate needs it outside a tool call, where Pi does not pass one.
  let activeContext: any;
  const getContext = () => activeContext;
  // Register the shaped base as well as using it for aliases; native auth remains unchanged. Registering it
  // replaces Pi's own Anthropic provider, which carries the refreshed pi.dev catalog, so it restores that too.
  const anthropic = withAnthropicOAuth(withStoredCatalog(bases.get("anthropic"), getBuiltinModelDataGeneratedAt()));
  bases.set("anthropic", anthropic);
  pi.registerProvider(anthropic);
  // Antigravity is opt-in: registering it adds models and a login method to every
  // session, so only a config that names accounts for it installs the provider.
  if (Object.prototype.hasOwnProperty.call(config.accounts, ANTIGRAVITY_PROVIDER_ID)) {
    const antigravity = antigravityProvider();
    bases.set(ANTIGRAVITY_PROVIDER_ID, antigravity);
    pi.registerProvider(antigravity);
  }
  // The ACP server has its own OAuth token and is independent of the Cloud
  // Code Assist provider above. It is registered by default so its models and
  // login method are available without a config opt-in; `accounts` only adds
  // aliases and priority entries for it.
  // MCP servers Pi cannot hand to the ACP server are reported once, not on every
  // turn: the configuration does not change between turns in normal use.
  const reportedMcpServers = new Set();
  const reportAcpMcpServers = (result: { skipped: Array<{ name: string; reason: string }>; errors: string[] }) => {
    const ctx = getContext();
    if (!ctx?.ui?.notify) return;
    for (const { name, reason } of result.skipped) {
      const key = `skipped:${name}:${reason}`;
      if (reportedMcpServers.has(key)) continue;
      reportedMcpServers.add(key);
      ctx.ui.notify(`ACP: MCP server "${name}" is not forwarded: ${reason}`, "warning");
    }
    for (const error of result.errors) {
      const key = `error:${error}`;
      if (reportedMcpServers.has(key)) continue;
      reportedMcpServers.add(key);
      ctx.ui.notify(`ACP: MCP config: ${error}`, "warning");
    }
  };

  // Every ACP tool call the server asks about is decided by Pi's own policy:
  // same policy file, approval store and mode as Pi's tool calls. The same
  // gate decides the calls Pi executes itself: the file callbacks and its own
  // harness tools.
  const createGate = (cwd: string) => createAcpPermissionGate({ cwd, getContext });
  // An ACP model is not handed Pi's tools, so Pi serves its harness tools to the
  // server over MCP and runs them itself, validated like its own model's calls.
  const harnessTools = createAcpHarnessTools({
    createGate,
    getContext,
    validateArguments: (tool: any, args: any) =>
      validateToolArguments(tool, { type: "toolCall", id: "", name: tool.name, arguments: args }),
  });

  const acp = antigravityAcpProvider({
    createGate,
    createFileHandlers: (cwd: string, gate: any) => createAcpClientFileHandlers({ gate, cwd }),
    // The server connects Pi's MCP servers itself, so their configuration is
    // forwarded to `session/new`. Their tools then belong to the ACP agent and
    // are not gated by Pi. The server of Pi's own harness tools is the
    // exception: it relays to this process, where Pi's policy decides.
    mcpServers: async (cwd: string) => {
      const tools = await harnessTools.mcpServer(cwd);
      const result = loadAcpMcpServers({
        agentDir: AGENT_DIR,
        cwd,
        projectTrusted: Boolean(getContext()?.isProjectTrusted?.()),
        reservedNames: tools ? [tools.name] : [],
      });
      reportAcpMcpServers(result);
      return tools ? [...result.servers, tools] : result.servers;
    },
    // The ACP server confines itself to the session cwd; Pi hands it exactly
    // the extra directories Pi's own project scope already authorizes.
    additionalDirectories: (cwd: string) =>
      projectScope(cwd)
        .roots.map((root: any) => root.path)
        .filter((directory: string) => directory !== cwd),
    // The ACP model is handed the harness's own tools, so Pi's instructions
    // name the tools this session really has.
    harnessTools: () => harnessTools.names(),
    onToolActivity: (activity: any) => {
      const ui = activeContext?.ui;
      if (!ui?.setStatus) return;
      if (activity.status === "completed" || activity.status === "failed") {
        ui.setStatus("acp-tools", undefined);
        return;
      }
      const label = [activity.kind, activity.title].filter(Boolean).join(" ");
      ui.setStatus("acp-tools", label ? `ACP ${label}` : "ACP tool running");
    },
    // A question is the person's to answer, so Pi asks it while the server waits
    // inside the turn: in the desktop dialog and, through pi-dash, on the
    // dashboard and phone, where the first answer wins. Declining it, an aborted
    // turn or no surface to answer leave it unanswered: Pi cancels the server's
    // turn, its reply ends with the question, and the person answers in their
    // next message.
    askQuestion: async (question: any, signal?: AbortSignal) => {
      if (question.options.length === 0) return undefined;
      const labels = questionOptionLabels(question);
      const ui = activeContext?.hasUI ? activeContext.ui : undefined;
      const desktop = ui?.select
        ? async (dialogSignal: AbortSignal) => {
            const choice = await ui.select(`${question.text}\n(Esc: answer in your next message instead)`, labels, { signal: dialogSignal });
            const index = choice === undefined ? -1 : labels.indexOf(choice);
            return index < 0 ? undefined : index;
          }
        : undefined;
      const index = await askPerson(pi, { text: question.text, options: labels }, desktop, signal);
      return index === undefined ? undefined : question.options[index].id;
    },
    // Pi answers the workspace-trust prompt from its own trust, without a dialog,
    // so the transcript shows the decision. Questions for the person need no
    // entry: the dialog, the question's row and the reply already show them.
    onTrustPrompt: (question: any) => {
      pi.appendEntry?.(ACP_QUESTION_ENTRY, question);
    },
  });
  bases.set(ANTIGRAVITY_ACP_PROVIDER_ID, acp);
  pi.registerProvider(acp);
  pi.registerEntryRenderer?.(ACP_QUESTION_ENTRY, (entry: any, _options: any, theme: any) => {
    const data = entry.data as
      | { text?: string; trust?: boolean; options?: Array<{ id?: string; name?: string }>; answer?: string }
      | undefined;
    // The entry records a trust decision; anything else is not one.
    if (!data?.trust || !data.text) return undefined;
    const trusted = data.answer !== undefined;
    const lines = [`${theme.fg(trusted ? "accent" : "warning", "ACP workspace trust")}: ${data.text}`];
    for (const option of data.options ?? []) {
      const label = option.name || option.id || "";
      lines.push(trusted && option.id === data.answer ? `  ${theme.fg("accent", `→ ${label}`)}` : `  ${theme.fg("dim", label)}`);
    }
    lines.push(
      theme.fg(
        "dim",
        trusted
          ? "Answered from Pi's trust in this project: the server runs the workspace's hooks."
          : "Declined: the server skips the workspace's hooks for this session.",
      ),
    );
    return new Text(lines.join("\n"), 0, 0);
  });
  for (const [baseId, count] of Object.entries(config.accounts) as [string, number][]) {
    const base = bases.get(baseId);
    if (!base) throw new Error(`multi-login: ${config.file}: accounts.${baseId} is not a supported provider`);
    // Login 1 is the built-in provider itself; logins 2..count are aliases.
    for (let index = 2; index <= count; index++) {
      pi.registerProvider(createAliasProvider(base, aliasProviderId(baseId, index), index));
    }
  }

  // Isolated children need the same OAuth providers and login aliases, but
  // their inherited model is fixed: no failover, cooldowns or directory writes.
  if (process.env.PI_SUBAGENT_PARENT_ID) return;

  const cooldowns = new CooldownStore(join(AGENT_DIR, "multi-login-state.json"));
  const directoryModels = new DirectoryModelStore(join(AGENT_DIR, "multi-login-models"));
  const entries = expandPriority(config.priority, config.accounts);
  let restoringModel = false;

  pi.on("model_select", (event, ctx) => {
    activeContext = ctx;
    // Restoring history or a directory default is not a new choice. Failover's setModel is.
    if (!restoringModel && event.source !== "restore") directoryModels.write(ctx.cwd, event.model);
  });

  pi.on("turn_end", () => {
    activeContext?.ui?.setStatus?.("acp-tools", undefined);
  });

  // The ACP provider keeps its server and session alive between turns, so a
  // shutting-down session is what ends them, and the tool server Pi keeps for them.
  pi.on("session_shutdown", async () => {
    await closeAcpConversations();
    await harnessTools.close();
  });

  pi.on("session_start", async (event, ctx) => {
    activeContext = ctx;
    if (event.reason !== "startup" && event.reason !== "new") return;
    // Explicit CLI selection and existing conversation history take precedence over defaults.
    if (process.argv.slice(2).some((arg) => /^(--model|--provider|--models)(=|$)/.test(arg))) return;
    if (ctx.sessionManager.getBranch().some((entry) => entry.type === "message")) return;
    const saved = directoryModels.read(ctx.cwd);
    if (!saved) {
      if (ctx.model) directoryModels.write(ctx.cwd, ctx.model);
      return;
    }
    if (ctx.model && ctx.model.provider === saved.provider && ctx.model.id === saved.modelId) return;
    const model = ctx.modelRegistry.find(saved.provider, saved.modelId);
    const previous = ctx.model ? `${ctx.model.provider}/${ctx.model.id}` : "no model";
    // Pi throws when the saved provider has no usable credential, so a failed
    // restore must not abort session_start or replace the current model.
    restoringModel = true;
    let switched = false;
    try {
      switched = model !== undefined && (await pi.setModel(model));
    } catch {
      switched = false;
    } finally {
      restoringModel = false;
    }
    // A restore is never silent: the session was started on another provider/model than the one saved for this directory.
    if (switched) {
      ctx.ui.notify(`multi-login: restored saved directory model ${saved.provider}/${saved.modelId} (was ${previous}).`, "info");
    } else {
      ctx.ui.notify(`multi-login: saved directory model ${saved.provider}/${saved.modelId} is unavailable; keeping the current model.`, "warning");
    }
  });

  pi.on("message_end", async (event: any, ctx: any) => {
    activeContext = ctx;
    const message = event.message;
    // Without a priority list there is no account to move to, so nothing is cooled down either.
    if (message?.role !== "assistant" || !entries.length || !isAccountFailure(message)) return;
    const until = cooldowns.coolDown(message.provider, config.cooldownMinutes);
    const next = nextCandidate({ provider: message.provider, id: message.model }, entries, ctx.modelRegistry, cooldowns.read());
    const unavailable = `multi-login: ${message.provider} is unavailable until ${new Date(until).toLocaleTimeString()} (${message.errorMessage}).`;
    if (!next) {
      ctx.ui?.notify?.(`${unavailable} No lower account in the priority list is usable.`, "error");
      return;
    }
    let switched = false;
    try {
      switched = await pi.setModel(next.model);
    } catch {
      switched = false;
    }
    if (!switched) {
      ctx.ui?.notify?.(`${unavailable} Could not switch to ${next.ref}; no lower account is usable.`, "error");
      return;
    }
    ctx.ui?.notify?.(`${unavailable} Switched to ${next.ref}.`, "warning");
    // Pi retries only errors it classifies as transient, and retries on the session model.
    // Restate the failure as a rate limit so the turn is retried on the model just selected.
    return {
      message: {
        ...message,
        errorMessage: `multi-login: account unavailable; retrying on ${next.ref} (rate limit retry): ${message.errorMessage}`,
      },
    };
  });

  pi.registerCommand("multi-login", {
    description: "Show multi-login accounts and failover order; '/multi-login reset' clears cooldowns",
    handler: async (args: string, ctx: any) => {
      if (args.trim() === "reset") {
        cooldowns.clear();
        ctx.ui.notify("multi-login: cooldowns cleared", "info");
        return;
      }
      if (!entries.length) {
        ctx.ui.notify(`config: ${config.file}\nno failover order is configured. List models under "priority", and logins per provider under "accounts", in ${join(AGENT_DIR, "multi-login.json")}.`, "info");
        return;
      }
      const lines = [
        `config: ${config.file}`,
        `logins: /login <provider> for ${[...new Set(entries.map((e: any) => e.provider))].join(", ")}`,
        "on a usage limit or auth failure the session moves to the next usable entry below its model:",
        ...describeCandidates(entries, ctx.modelRegistry, cooldowns.read()).map(
          (c: any, i: number) => `  ${i + 1}. ${c.ref} — ${c.unavailable ?? "ready"}`,
        ),
      ];
      ctx.ui.notify(lines.join("\n"), "info");
    },
  });
}
