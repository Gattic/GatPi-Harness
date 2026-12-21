import { readFileSync } from "node:fs";
import { createRequire } from "node:module";
import { join } from "node:path";
import { CustomEditor, type ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { matchesKey, truncateToWidth, visibleWidth, wrapTextWithAnsi, type EditorOptions, type EditorTheme, type KeyId, type TUI } from "@earendil-works/pi-tui";
import { availableSuggestionModels, PromptSuggestionModelSelector, suggestionModelCompletions, suggestionModelRef } from "./model-selector";

type SessionManagerLike = {
  getBranch?: () => unknown[];
  getEntries?: () => unknown[];
  getLeafId?: () => string | null | undefined;
};

type ModelIdleChecker = () => boolean;
type SuggestionListener = (suggestion: string | null) => void;
/** The roadmap's plan focus as published on roadmap:changed. */
type PlanFocus = { lifecycle?: string; open?: unknown[]; next?: { title?: string } | null; drift?: string | null };
/** What a suggestion is held to: the plan focus, and whether the operator just typed a request for a document. */
type SuggestionPlan = { focus: PlanFocus | null; typedDocumentRequest: boolean };

const require = createRequire(import.meta.url);
const { refinementPolicy, DEFAULT_POLICY: REFINEMENT_POLICY_DEFAULTS } = require("../../src/prompt-suggestion-policy.js");
const { DEFAULT_CONTEXT_CHARS, LATEST_REPLY_CHARS, MAX_CONTEXT_CHARS, MAX_DIRECTION_CHARS, MAX_PLAN_FOCUS_CHARS, PUBLIC_MESSAGE_CHARS, configPath, formatModelRef, inspectModelConfig, parseModelRef, promptTextIsSafe, readModelConfig, redactPromptText, requestModelSuggestion, writeModelConfig } = require("../../src/prompt-suggestion-model.js");
const { createExtensionTelemetry, instrumentExtensionCommands } = require("../../src/pi-extension-kit.js");
const { readPromptSuggestionTelemetryEvents } = require("../../src/extension-telemetry.js");
const { focusBlock, isOffPlanDocument, isPaperworkPrompt } = require("../../src/plan-focus.js");
const { createOperatorPromptTracker } = require("../../src/operator-prompt.js");

// These operator overrides use the same KeyId syntax as Pi's keyboard bindings.
const DEFAULT_ACCEPT_KEY = (process.env.PI_PROMPT_SUGGESTION_ACCEPT_KEY as KeyId | undefined) || "tab";
const DEFAULT_RETRY_KEY = (process.env.PI_PROMPT_SUGGESTION_RETRY_KEY as KeyId | undefined) || "ctrl+r";
function envInteger(name: string, fallback: number, minimum: number): number {
  const parsed = Number(process.env[name]);
  return Number.isFinite(parsed) && parsed >= minimum ? Math.floor(parsed) : fallback;
}
function envRate(name: string, fallback: number): number {
  const parsed = Number(process.env[name]);
  return Number.isFinite(parsed) ? Math.max(0, Math.min(1, parsed)) : fallback;
}
const REFINE_MODE = process.env.PI_PROMPT_SUGGESTIONS_REFINE ?? "auto";
const REFINE_ENABLED = !["0", "false", "off", "disabled"].includes(String(REFINE_MODE).toLowerCase());
const REFINE_MIN_ATTEMPTS = envInteger("PI_PROMPT_SUGGESTIONS_REFINE_MIN_ATTEMPTS", REFINEMENT_POLICY_DEFAULTS.minAttempts, 0);
const REFINE_MIN_ACCEPTANCE_RATE = envRate("PI_PROMPT_SUGGESTIONS_REFINE_MIN_ACCEPTANCE_RATE", REFINEMENT_POLICY_DEFAULTS.minAcceptanceRate);
const REFINE_MAX_FAILURE_RATE = envRate("PI_PROMPT_SUGGESTIONS_REFINE_MAX_FAILURE_RATE", REFINEMENT_POLICY_DEFAULTS.maxFailureRate);
const REFINE_WINDOW_DAYS = envInteger("PI_PROMPT_SUGGESTIONS_REFINE_WINDOW_DAYS", REFINEMENT_POLICY_DEFAULTS.windowDays, 1);
const DISABLED = process.env.PI_PROMPT_SUGGESTIONS === "0" || process.env.PI_PROMPT_SUGGESTIONS === "false";
const MAX_RENDERED_SUGGESTION_LINES = 6;
const MAX_SUGGESTION_CHARS = 1200;
const REFINE_MAX_CONTEXT_CHARS = Math.max(1000, Math.min(MAX_CONTEXT_CHARS, envInteger("PI_PROMPT_SUGGESTIONS_CONTEXT_CHARS", DEFAULT_CONTEXT_CHARS, 1000)));
// Bounds redaction work on very large messages; the public bounds apply after redaction.
const SOURCE_MESSAGE_CHARS = 32_000;
// Room for a role label and the omitted-messages note, so the newest message always fits the context budget.
const CONTEXT_LINE_RESERVE = 64;
const TRUNCATED = "[truncated]";
const EXTENSION_VERSION = "prompt-suggestions-2026-12-21.1";
// Extension-bus event carrying the next-prompt suggestion (string) or null, for
// status consumers such as the pi-dash session dashboard.
const SUGGESTION_CHANGED_EVENT = "prompt-suggestion:changed";
const SUGGESTION_REQUEST_EVENT = "prompt-suggestion:request";
// Status clients read the machine-wide suggestion model, or save another, through this event.
const SUGGESTION_MODEL_EVENT = "prompt-suggestion:model";
// The roadmap extension publishes its snapshot, including the plan focus, on this event.
const ROADMAP_CHANGED_EVENT = "roadmap:changed";
const NO_PLAN: SuggestionPlan = { focus: null, typedDocumentRequest: false };
const CONTINUE_WORK_PROMPT = "Continue the remaining work without waiting for further direction, verify each outcome, and keep going until the objective is complete.";

type PromptTelemetry = (source: "local" | "model" | "none", action: "generated" | "refined" | "skipped" | "shown" | "accepted" | "dismissed" | "retried" | "timed-out" | "failed", outcome: string, latencyMs?: number, reasonCode?: string) => void;
type PromptSuggestionOutcome = "succeeded" | "blocked" | "not-applicable" | "cancelled" | "timed-out" | "infrastructure-failed";
type PromptSuggestionResult = { ok: true; suggestion: string; outcome: "succeeded"; reasonCode: "ready" } | { ok: false; suggestion: null; outcome: Exclude<PromptSuggestionOutcome, "succeeded">; reasonCode: string };
type ModelRegistryLike = { find(provider: string, modelId: string): unknown; complete(model: unknown, context: unknown, options?: unknown): Promise<{ stopReason?: string; errorMessage?: string; content?: unknown }>; hasConfiguredAuth?(model: unknown): boolean; getAvailable?(): unknown[] };
type PromptSuggestionRequestOptions = { signal?: AbortSignal; registry?: ModelRegistryLike; config?: { provider: string; modelId: string }; direction?: string | null; plan?: SuggestionPlan };
type SuggestionModelReply = { ok: true; model: string | null } | { ok: false; error: string };

/** Saves `ref` (provider/modelId) as the machine-wide prompt suggestion model: where it was saved, or why it was refused. */
function saveSuggestionModel(registry: ModelRegistryLike, ref: string): { ok: true; model: string; file: string } | { ok: false; error: string } {
  const parsed = parseModelRef(ref);
  if (!parsed) return { ok: false, error: "A prompt suggestion model is named provider/modelId" };
  if (!registry.find(parsed.provider, parsed.modelId)) return { ok: false, error: `Model not found: ${ref}` };
  try {
    const saved = writeModelConfig(parsed);
    return { ok: true, model: formatModelRef(saved.config), file: saved.file };
  } catch (error) {
    return { ok: false, error: `Could not save prompt suggestion model: ${(error as Error).message}` };
  }
}

/** The model this process suggests with: the saved one, or PI_PROMPT_SUGGESTIONS_MODEL's; null when none is configured. */
function currentSuggestionModel(): SuggestionModelReply {
  const loaded = readModelConfig();
  if (loaded.ok) return { ok: true, model: formatModelRef(loaded.config) };
  return loaded.reasonCode === "model-not-configured" ? { ok: true, model: null } : { ok: false, error: loaded.error };
}

const ADVISORY_FAILURE_REASONS = new Set(["disabled", "privacy", "authentication", "authentication-proof-missing", "provider-model", "transport", "timeout", "cancelled", "missing-binary", "unavailable", "unexpected-response", "backoff-active", "invalid-suggestion", "invalid-config", "invalid-packet", "model-not-configured", "model-unavailable", "unknown"]);
function advisoryFailureReason(error: unknown): string {
  const row = error && typeof error === "object" ? error as { code?: unknown; category?: unknown; reasonCode?: unknown } : {};
  const reason = String(row.reasonCode || row.category || "").trim().toLowerCase();
  if (ADVISORY_FAILURE_REASONS.has(reason)) return reason;
  const code = String(row.code || "").toUpperCase();
  if (code.includes("DISABLED")) return "disabled";
  if (code.includes("UNSAFE")) return "privacy";
  if (code.includes("AUTH")) return "authentication";
  if (code.includes("NOT_READY")) return "backoff-active";
  return "unknown";
}
function advisoryFailureOutcome(reasonCode: string): Exclude<PromptSuggestionOutcome, "succeeded"> {
  if (reasonCode === "timeout") return "timed-out";
  if (reasonCode === "cancelled") return "cancelled";
  if (["backoff-active", "privacy"].includes(reasonCode)) return "blocked";
  if (["disabled", "missing-binary", "unavailable", "model-not-configured", "model-unavailable"].includes(reasonCode)) return "not-applicable";
  return "infrastructure-failed";
}
export function suggestionFailure(error: unknown): PromptSuggestionResult {
  const reasonCode = advisoryFailureReason(error);
  return { ok: false, suggestion: null, outcome: advisoryFailureOutcome(reasonCode), reasonCode };
}

function textFromContent(content: unknown, maxChars: number): string {
  const cap = Math.floor(maxChars);
  if (typeof content === "string") return content.slice(0, cap);
  if (content && typeof content === "object" && !Array.isArray(content)) {
    const block = content as { type?: unknown; text?: unknown; content?: unknown };
    const type = String(block.type || "").toLowerCase();
    if (type.includes("thinking") || type.includes("reasoning")) return "";
    return String(block.text ?? block.content ?? "").slice(0, cap);
  }
  if (!Array.isArray(content)) return "";
  const parts: string[] = [];
  let remaining = cap;
  for (const block of content) {
    if (!remaining) break;
    if (block && typeof block === "object" && (block as { type?: unknown }).type === "text") {
      const text = String((block as { text?: unknown }).text ?? "").slice(0, remaining);
      if (text) {
        parts.push(text);
        remaining -= text.length;
      }
    }
  }
  return parts.join("\n");
}

function cleanPromptSuggestionLine(line: string, stripLeadingListMarker = true): string {
  const cleaned = line.replace(/[^\S\n]+/g, " ").trim();
  if (!stripLeadingListMarker) {
    return cleaned
      .replace(/^["'“”‘’]+|["'“”‘’]+$/g, "")
      .replace(/[`_]/g, "")
      .trim();
  }
  return cleaned
    .replace(/^[-*\d.)\s"'“”‘’]+/, "")
    .replace(/[`*_]/g, "")
    .trim();
}

export function cleanPromptSuggestion(text: string, maxLength = MAX_SUGGESTION_CHARS, stripFirstLineListMarker = true): string | null {
  const rawLines = text
    .replace(/\r\n?/g, "\n")
    .split("\n")
    .map((line) => line.trim())
    .filter(Boolean);
  if (rawLines.length > MAX_RENDERED_SUGGESTION_LINES) return null;

  const lines = rawLines.map((line, index) => cleanPromptSuggestionLine(line, stripFirstLineListMarker && index === 0));
  const cleaned = lines.join("\n").trim();
  const compact = cleaned.replace(/\s+/g, " ").trim();
  if (compact.length < 3) return null;
  const firstLineForCommandCheck = cleanPromptSuggestionLine(rawLines[0] || "", true);
  if (firstLineForCommandCheck.startsWith("/") || /^!\s*/.test(firstLineForCommandCheck)) return null;

  // Never turn a usable generated prompt into an incomplete one. The model's
  // 240-character target is advisory; modest overruns are safe, while truly
  // excessive or already-truncated suggestions fall back to the local prompt.
  const limit = Number.isFinite(maxLength) && maxLength > 0 ? Math.floor(maxLength) : MAX_SUGGESTION_CHARS;
  if (cleaned.length > limit || /(?:…|\.{3})\s*$/.test(cleaned)) return null;
  return cleaned;
}

function splitPromptSuggestionLines(text: string): string[] {
  return text.replace(/\r\n?/g, "\n").split("\n").slice(0, MAX_RENDERED_SUGGESTION_LINES);
}

export function extractExplicitNextStep(text: string): string | null {
  // Only treat labelled recommendations as explicit next-step suggestions.
  // A loose search for "next step" also matches ordinary prose such as
  // "best next step” suggestion when...", producing sentence fragments.
  const nextStepLabel = text.match(/(?:^|[\n.!?])[^\S\n]*(?:the[^\S\n]+)?(?:(?:recommended|suggested)[^\S\n]+)?next(?:[^\S\n]+best)?[^\S\n]+steps?[^\S\n]*(?:is|are|:|-)[^\S\n]*(?:[:：][^\S\n]*)?/i);
  if (!nextStepLabel || nextStepLabel.index === undefined) return null;

  const remainder = text.slice(nextStepLabel.index + nextStepLabel[0].length).replace(/\r\n?/g, "\n");
  const [firstLine = "", ...followingLines] = remainder.split("\n");
  if (firstLine.trim()) return cleanPromptSuggestion(firstLine);

  const blockLines: string[] = [];
  for (const line of followingLines) {
    if (!line.trim()) break;
    blockLines.push(line);
    if (blockLines.length > MAX_RENDERED_SUGGESTION_LINES) return null;
  }
  return blockLines.length ? cleanPromptSuggestion(blockLines.join("\n"), MAX_SUGGESTION_CHARS, false) : null;
}

/** The focus block of a live plan with something open or flagged; null leaves suggestions as they are without a plan. */
function planFocusText(plan: SuggestionPlan): string | null {
  const focus = plan.focus;
  if (!focus || focus.lifecycle !== "active" || (!focus.open?.length && !focus.drift)) return null;
  // Redaction flattens whitespace, so each line is redacted on its own to keep the block's shape.
  const text = focusBlock(focus).split("\n").map((line: string) => redactPromptText(line, MAX_PLAN_FOCUS_CHARS).trim()).filter(Boolean).join("\n");
  return text && promptTextIsSafe(text, MAX_PLAN_FOCUS_CHARS) ? text : null;
}

/** The local way back to the plan: continue the whole plan from its next open outcome. */
function planFallback(plan: SuggestionPlan): string | null {
  const title = planFocusText(plan) ? String(plan.focus?.next?.title || "").trim() : "";
  return title ? cleanPromptSuggestion(`Continue the plan through all remaining required outcomes without waiting for further direction, starting with ${title}; verify each as you go.`) : null;
}

/** Keep an explicit next step but make it the start of sustained, self-directed continuation. */
function continueAfter(step: string, continuation: string): string | null {
  const lead = /[.!?]$/.test(step) ? step : `${step}.`;
  return cleanPromptSuggestion(`${lead} Then ${continuation.charAt(0).toLowerCase()}${continuation.slice(1)}`);
}

function staysOnPlan(suggestion: string, plan: SuggestionPlan): boolean {
  return !isOffPlanDocument(suggestion, { planText: planFocusText(plan) || "", typedDocumentRequest: plan.typedDocumentRequest });
}

export function bestNextStepPromptSuggestion(sessionManager: SessionManagerLike, plan: SuggestionPlan = NO_PLAN): string | null {
  const entries = (sessionManager.getBranch?.() ?? sessionManager.getEntries?.() ?? []) as Array<Record<string, unknown>>;
  const messages = entries
    .map((entry) => (entry && typeof entry === "object" ? (entry as { message?: unknown }).message : undefined))
    .filter((message): message is Record<string, unknown> => !!message && typeof message === "object");

  if (!messages.some((message) => message.role === "user")) return null;
  if (!messages.some((message) => message.role === "assistant" || message.role === "toolResult")) return null;

  const fallback = planFallback(plan);
  const last = [...messages].reverse().find((message) => ["assistant", "toolResult", "bashExecution"].includes(String(message.role)));
  if (!last) return fallback ?? CONTINUE_WORK_PROMPT;

  const content = textFromContent(last.content ?? (last as { output?: unknown }).output ?? "", 2400);
  // After drift the suggestion is the way back to the plan, not the reply's own proposal.
  const explicit = plan.focus?.drift && fallback ? null : extractExplicitNextStep(content);
  if (explicit && staysOnPlan(explicit, plan)) return continueAfter(explicit, fallback ?? CONTINUE_WORK_PROMPT) ?? explicit;

  const lower = content.toLowerCase();
  const looksVerified = /\b(all checks passed|tests? passed|validation passed|smoke checks passed|verified|fixed)\b/.test(lower);
  if (last.role === "toolResult" && ((last as { isError?: unknown }).isError || (!looksVerified && /\b(error|failed|exception|traceback)\b/.test(lower)))) {
    return "Investigate the failed command, fix the root cause, verify the fix, and continue the remaining work until it is complete.";
  }
  if (!looksVerified && /\b(failing|failed|failure|test failure|tests failed)\b/.test(lower)) {
    return "Fix the failing behavior, verify it with tests, and continue the remaining work until it is complete.";
  }
  if (/\b(todo|follow[- ]?up|remaining|not yet|still need|next)\b/.test(lower)) {
    return fallback ?? "Continue the remaining tasks without waiting for further direction, verify each, and keep going until the work is complete.";
  }
  if (/\?\s*$/.test(content.trim())) {
    return "Answer the open question, then continue the remaining work without waiting until the objective is complete and verified.";
  }

  return fallback ?? CONTINUE_WORK_PROMPT;
}

function sessionMessages(sessionManager: SessionManagerLike): Array<Record<string, unknown>> {
  const entries = (sessionManager.getBranch?.() ?? sessionManager.getEntries?.() ?? []) as Array<Record<string, unknown>>;
  return entries
    .map((entry) => (entry && typeof entry === "object" ? (entry as { message?: unknown }).message : undefined))
    .filter((message): message is Record<string, unknown> => !!message && typeof message === "object");
}

/** Keeps the start and the end of text within maxChars, marking the removed middle with [truncated]. */
function keepStartAndEnd(text: string, maxChars: number): string {
  if (text.length <= maxChars) return text;
  const marker = ` ${TRUNCATED} `;
  const room = Math.max(0, maxChars - marker.length);
  let start = text.slice(0, Math.ceil(room / 2));
  let end = text.slice(text.length - Math.floor(room / 2));
  // Cutting at whitespace keeps words, paths and redaction placeholders whole.
  const startCut = start.search(/\s\S*$/);
  if (startCut > 0) start = start.slice(0, startCut);
  const endCut = end.search(/\s/);
  if (endCut >= 0) end = end.slice(endCut + 1);
  return `${start.trimEnd()}${marker}${end.trimStart()}`;
}

/** The message's scanner-redacted public text; empty when it has none. */
function redactedMessageText(message: Record<string, unknown>): string {
  const raw = textFromContent(message.content ?? (message as { output?: unknown }).output ?? "", Number.POSITIVE_INFINITY);
  // Redacting before the public cut keeps secrets, paths and code blocks whole in the redactor's view.
  return redactPromptText(keepStartAndEnd(raw, SOURCE_MESSAGE_CHARS), Number.POSITIVE_INFINITY);
}

export function publicSessionExcerpt(sessionManager: SessionManagerLike): string | null {
  const recent = sessionMessages(sessionManager).slice(-8)
    .map((message) => ({
      role: ["user", "assistant", "toolResult", "bashExecution"].includes(String(message.role)) ? String(message.role) : "other",
      text: redactedMessageText(message),
    }))
    .filter((entry) => entry.text);
  const latestReply = recent.map((entry) => entry.role).lastIndexOf("assistant");
  const lines = recent.flatMap((entry, index) => {
    const cap = Math.min(index === latestReply ? LATEST_REPLY_CHARS : PUBLIC_MESSAGE_CHARS, REFINE_MAX_CONTEXT_CHARS - CONTEXT_LINE_RESERVE);
    const text = keepStartAndEnd(entry.text, cap);
    return promptTextIsSafe(text, cap) ? [`[${entry.role}] ${text}`] : [];
  });
  // Over budget, drop whole older messages rather than cutting any message mid-text.
  let kept = lines;
  let excerpt = kept.join("\n");
  while (excerpt.length > REFINE_MAX_CONTEXT_CHARS && kept.length > 1) {
    kept = kept.slice(1);
    const omitted = lines.length - kept.length;
    excerpt = `${TRUNCATED} ${omitted} earlier ${omitted === 1 ? "message" : "messages"} omitted\n${kept.join("\n")}`;
  }
  return excerpt && promptTextIsSafe(excerpt, REFINE_MAX_CONTEXT_CHARS) ? excerpt : null;
}

function recentSubagentToolResults(sessionManager: SessionManagerLike): boolean {
  return sessionMessages(sessionManager).slice(-8).some((message) => {
    if (String(message.role) !== "toolResult") return false;
    const toolName = String((message as { toolName?: unknown }).toolName || "").toLowerCase();
    if (toolName.includes("subagent")) return true;
    const text = textFromContent(message.content ?? "", 800).toLowerCase();
    return text.includes("subagent_id") || text.includes("subagent ");
  });
}

export async function requestPromptModelSuggestion(sessionManager: SessionManagerLike, cwd: string, options: PromptSuggestionRequestOptions = {}): Promise<PromptSuggestionResult> {
  try {
    const plan = options.plan ?? NO_PLAN;
    const packet = promptSuggestionPacket(sessionManager, cwd, options.direction, plan);
    const loaded = options.config ? { ok: true as const, config: options.config } : readModelConfig();
    if (!loaded.ok) throw Object.assign(new Error(loaded.error), { code: `PROMPT_SUGGESTION_${loaded.reasonCode.replace(/-/g, "_").toUpperCase()}`, reasonCode: loaded.reasonCode });
    const result = await requestModelSuggestion({ registry: options.registry, config: loaded.config, packet, signal: options.signal, maxContextChars: REFINE_MAX_CONTEXT_CHARS });
    const suggestion = cleanPromptSuggestion(result.value);
    // The operator's own direction may ask for a document; an unprompted model suggestion may not.
    if (suggestion && !packet.direction && !staysOnPlan(suggestion, plan)) return { ok: false, suggestion: null, outcome: "blocked", reasonCode: "off-plan-document" };
    return suggestion
      ? { ok: true, suggestion, outcome: "succeeded", reasonCode: "ready" }
      : { ok: false, suggestion: null, outcome: "infrastructure-failed", reasonCode: "invalid-suggestion" };
  } catch (error) {
    return suggestionFailure(error);
  }
}

export function skillSuggestionContext(cwd: string): string {
  try {
    const rows = readFileSync(join(cwd, ".pi", "cognitive-automation", "skills", "metrics.jsonl"), "utf8")
      .trim()
      .split(/\n+/)
      .filter(Boolean)
      .slice(-8)
      .map((line) => JSON.parse(line));
    // Advisory retrieval is not skill use. Only explicit invocations/manual
    // evaluations carry invoked:true and may affect next-step guidance.
    const evaluated = rows.filter((r) => r.type === "skill.evaluated" && r.evidence?.invoked === true);
    const failed = evaluated.filter((r) => r.ok === false).slice(-3);
    const used = evaluated.slice(-3);
    if (!failed.length && !used.length) return "";
    return `\n\nLocal skill telemetry (public, advisory): ${failed.length ? `${failed.length} recent skill failure(s); ask to inspect failure evidence before reuse.` : ""} ${used.length ? `recent skill ids: ${used.map((r) => r.skillId).filter(Boolean).join(", ")}` : ""}`.slice(0, 800);
  } catch { return ""; }
}

function currentRefinementPolicy(cwd: string) {
  const sinceAt = new Date(Date.now() - Math.max(1, REFINE_WINDOW_DAYS) * 24 * 60 * 60 * 1000).toISOString();
  const events = readPromptSuggestionTelemetryEvents({ cwd, sinceAt });
  return refinementPolicy(events, { mode: REFINE_MODE, minAttempts: REFINE_MIN_ATTEMPTS, minAcceptanceRate: REFINE_MIN_ACCEPTANCE_RATE, maxFailureRate: REFINE_MAX_FAILURE_RATE });
}

function promptSuggestionPacket(sessionManager: SessionManagerLike, cwd: string, direction: string | null | undefined, plan: SuggestionPlan): Record<string, unknown> {
  // The direction is the operator's own intent; it is scanner-redacted and bounded
  // before it leaves the process, like the session excerpt.
  const shaped = typeof direction === "string" ? redactPromptText(direction, MAX_DIRECTION_CHARS).trim() : "";
  return {
    publicRecentContext: publicSessionExcerpt(sessionManager),
    skillContext: skillSuggestionContext(cwd).trim() || null,
    direction: shaped || null,
    planFocus: planFocusText(plan),
  };
}

class PromptSuggestionEditor extends CustomEditor {
  private dismissedForText: string | null = null;
  private readonly acceptKey: KeyId;
  private readonly retryKey: KeyId;
  private readonly ghost: (text: string) => string;
  private readonly sessionManager: SessionManagerLike;
  private readonly cwd: string;
  private readonly tuiRef: TUI;
  private pendingEmptyPromptState: string | null = null;
  private emptyPromptSuggestionState: string | null = null;
  private emptyPromptSuggestion: string | null = null;
  private emptyPromptSuggestionSource: "local" | "model" | null = null;
  /** The direction that shaped the cached suggestion, if any. */
  private direction: string | null = null;
  private emptyPromptAbort: AbortController | null = null;
  private readonly keybindingsRef: any;
  private readonly isIdleRef: ModelIdleChecker;
  private modelWorking = false;
  private suggestionsConsumed = false;
  private readonly telemetry: PromptTelemetry;
  private lastShownSuggestionKey: string | null = null;
  private lastRefinementFailureReason: string | null = null;
  private readonly onSuggestionChange: SuggestionListener;
  private readonly registry: ModelRegistryLike | undefined;
  private readonly getPlan: () => SuggestionPlan;
  private publishedSuggestion: string | null = null;

  constructor(tui: TUI, theme: EditorTheme, keybindings: any, sessionManager: SessionManagerLike, cwd: string, registry: ModelRegistryLike | undefined, private readonly getCommands: ExtensionAPI["getCommands"], isIdle: ModelIdleChecker = () => true, telemetry: PromptTelemetry = () => {}, onSuggestionChange: SuggestionListener = () => {}, getPlan: () => SuggestionPlan = () => NO_PLAN, options?: EditorOptions) {
    super(tui, theme, keybindings, options);
    // If running on a locally patched Pi that already has core prompt suggestions,
    // disable the core implementation so the extension remains the single source
    // of prompt suggestions. On stock Pi this method is absent and this is a no-op.
    (this as unknown as { setPromptSuggestionsEnabled?: (enabled: boolean) => void }).setPromptSuggestionsEnabled?.(false);
    this.acceptKey = DEFAULT_ACCEPT_KEY;
    this.retryKey = DEFAULT_RETRY_KEY;
    this.ghost = theme.borderColor;
    this.sessionManager = sessionManager;
    this.cwd = cwd;
    this.registry = registry;
    this.tuiRef = tui;
    this.keybindingsRef = keybindings;
    this.isIdleRef = isIdle;
    this.telemetry = telemetry;
    this.onSuggestionChange = onSuggestionChange;
    this.getPlan = getPlan;
  }

  /** True when the submitted prompt is the offered suggestion, unchanged. */
  isOfferedSuggestion(text: string): boolean {
    return this.publishedSuggestion !== null && text === this.publishedSuggestion;
  }

  /** A status client such as pi-dash submitted the offered suggestion; the terminal records its own accept key. */
  recordRemoteAcceptance(): void {
    this.telemetry(this.emptyPromptSuggestionSource || "none", "accepted", "succeeded");
  }

  // The session's suggested next prompt, independent of this editor's typed
  // text or dismissal: other clients (e.g. pi-dash) offer it in their own input.
  private currentSuggestion(): string | null {
    if (DISABLED || this.modelWorking || this.suggestionsConsumed) return null;
    return this.emptyPromptSuggestionState === this.emptyPromptState() ? this.emptyPromptSuggestion : null;
  }

  private publishSuggestion(): void {
    const suggestion = this.currentSuggestion();
    if (suggestion === this.publishedSuggestion) return;
    this.publishedSuggestion = suggestion;
    this.onSuggestionChange(suggestion);
  }

  private emptyPromptState(): string {
    return String(this.sessionManager.getLeafId?.() ?? sessionMessages(this.sessionManager).length);
  }

  private cancelEmptyPromptSuggestion(): void {
    this.pendingEmptyPromptState = null;
    this.emptyPromptAbort?.abort();
    this.emptyPromptAbort = null;
  }

  setModelWorking(working: boolean): void {
    this.modelWorking = working;
    if (!working) this.suggestionsConsumed = false;
    if (working) this.cancelEmptyPromptSuggestion();
    this.publishSuggestion();
    this.tuiRef.requestRender();
  }

  private isModelIdle(): boolean {
    if (this.modelWorking) return false;
    try {
      return this.isIdleRef();
    } catch {
      return true;
    }
  }

  precomputeEmptyPromptSuggestion(): void {
    this.scheduleEmptyPromptSuggestion();
  }

  status(): Record<string, unknown> {
    return {
      state: this.emptyPromptState(),
      cachedState: this.emptyPromptSuggestionState,
      pendingState: this.pendingEmptyPromptState,
      source: this.emptyPromptSuggestionSource,
      direction: this.direction,
      hasSuggestion: Boolean(this.emptyPromptSuggestion),
      inFlight: this.isSuggestionInFlight(),
      idle: this.isModelIdle(),
      modelWorking: this.modelWorking,
      retryKey: this.retryKey,
      refinementEnabled: REFINE_ENABLED,
      refinementPolicy: currentRefinementPolicy(this.cwd),
      modelConfig: inspectModelConfig(this.registry),
      lastRefinementFailureReason: this.lastRefinementFailureReason,
    };
  }

  dispose(): void {
    this.cancelEmptyPromptSuggestion();
    this.direction = null;
    if (this.publishedSuggestion !== null) {
      this.publishedSuggestion = null;
      this.onSuggestionChange(null);
    }
  }

  private scheduleEmptyPromptSuggestion(options: { force?: boolean; bypassSubagentRefinementSkip?: boolean; direction?: string } = {}): void {
    if (!this.isModelIdle()) return;
    if (this.suggestionsConsumed) return;
    if (DISABLED || this.getText().length > 0 || this.dismissedForText === "") return;
    const state = this.emptyPromptState();
    if (!options.force && (this.pendingEmptyPromptState === state || this.emptyPromptSuggestionState === state)) return;
    if (sessionMessages(this.sessionManager).length === 0) return;

    const direction = options.direction?.trim() || null;
    this.direction = direction;

    // Integration contract: keep the editor responsive even when the configured
    // model is slow or unavailable. A deterministic local next-step suggestion
    // is shown first; the model may refine it later for the same empty-prompt state.
    // A direction request cannot use that local prompt: it would ignore the
    // operator's intent, so only the configured model can produce it.
    const localStartedAt = Date.now();
    const plan = this.getPlan();
    const localSuggestion = direction ? null : bestNextStepPromptSuggestion(this.sessionManager, plan);
    const localLatencyMs = Date.now() - localStartedAt;
    this.telemetry("local", "generated", localSuggestion ? "succeeded" : "not-applicable", localLatencyMs);
    if (localSuggestion) {
      this.emptyPromptSuggestionState = state;
      this.emptyPromptSuggestion = localSuggestion;
      this.emptyPromptSuggestionSource = "local";
      this.publishSuggestion();
      this.tuiRef.requestRender();
    }

    const loaded = readModelConfig();
    if (!loaded.ok) {
      this.lastRefinementFailureReason = loaded.reasonCode;
      this.telemetry("model", "skipped", "not-applicable", 0, loaded.reasonCode);
      return;
    }
    const policy = currentRefinementPolicy(this.cwd);
    const automaticAttemptAllowed = policy.automatic || policy.bootstrap;
    if (options.force ? !policy.manual : !automaticAttemptAllowed) {
      this.telemetry("model", "skipped", "not-applicable");
      return;
    }
    if (!options.bypassSubagentRefinementSkip && recentSubagentToolResults(this.sessionManager)) {
      this.telemetry("model", "skipped", "not-applicable");
      return;
    }
    this.emptyPromptAbort?.abort();
    const controller = new AbortController();
    this.emptyPromptAbort = controller;
    this.pendingEmptyPromptState = state;
    this.tuiRef.requestRender();
    const refinementStartedAt = Date.now();
    void requestPromptModelSuggestion(this.sessionManager, this.cwd, { signal: controller.signal, registry: this.registry, config: loaded.config, direction, plan }).then((result) => {
      const refinementLatencyMs = Date.now() - refinementStartedAt;
      if (this.emptyPromptAbort !== controller) {
        this.telemetry("model", "skipped", "cancelled", refinementLatencyMs);
        return;
      }
      this.emptyPromptAbort = null;
      this.pendingEmptyPromptState = null;
      if (controller.signal.aborted) {
        this.telemetry("model", "skipped", "cancelled", refinementLatencyMs);
        return;
      }
      if (!this.isModelIdle() || this.getText().length > 0 || this.emptyPromptState() !== state) {
        this.telemetry("model", "skipped", "cancelled", refinementLatencyMs);
        return;
      }
      if (!result.ok) {
        this.lastRefinementFailureReason = result.reasonCode;
        const action = result.outcome === "timed-out" ? "timed-out" : ["blocked", "not-applicable", "cancelled"].includes(result.outcome) ? "skipped" : "failed";
        this.telemetry("model", action, result.outcome, refinementLatencyMs, result.reasonCode);
        if (this.emptyPromptSuggestionState !== state) {
          this.emptyPromptSuggestionState = state;
          this.emptyPromptSuggestion = null;
          this.emptyPromptSuggestionSource = null;
          this.publishSuggestion();
        }
        this.tuiRef.requestRender();
        return;
      }
      this.lastRefinementFailureReason = null;
      this.telemetry("model", "refined", "succeeded", refinementLatencyMs, result.reasonCode);
      this.emptyPromptSuggestionState = state;
      this.emptyPromptSuggestion = result.suggestion;
      this.emptyPromptSuggestionSource = "model";
      this.publishSuggestion();
      this.tuiRef.requestRender();
    });
  }

  private suggestion(): string | null {
    if (DISABLED || this.suggestionsConsumed) return null;
    if (!this.isModelIdle()) {
      this.cancelEmptyPromptSuggestion();
      return null;
    }
    if (this.isShowingAutocomplete?.()) return null;
    const text = this.getText();
    if (this.dismissedForText === text) return null;

    if (text.length === 0) {
      const state = this.emptyPromptState();
      if (this.emptyPromptSuggestionState === state) return this.emptyPromptSuggestion;
      this.scheduleEmptyPromptSuggestion();
      return null;
    }

    this.cancelEmptyPromptSuggestion();
    return null;
  }

  private isSuggestionInFlight(): boolean {
    if (DISABLED || !this.isModelIdle() || this.isShowingAutocomplete?.()) return false;
    const text = this.getText();
    if (text.length > 0 || this.dismissedForText === text) return false;
    return this.pendingEmptyPromptState === this.emptyPromptState();
  }

  private dismissSuggestion(): boolean {
    if (!this.suggestion() && !this.isSuggestionInFlight()) return false;
    this.telemetry(this.emptyPromptSuggestionSource || "none", "dismissed", "succeeded");
    this.dismissedForText = this.getText();
    this.cancelEmptyPromptSuggestion();
    this.direction = null;
    return true;
  }

  /**
   * Request a suggestion, optionally shaped by the operator's direction.
   * Returns null when generation was accepted, or the user-facing reason it was refused;
   * the suggestion itself arrives later through publishSuggestion().
   */
  requestSuggestion(direction?: unknown): string | null {
    if (DISABLED || !this.isModelIdle() || this.getText().length > 0 || sessionMessages(this.sessionManager).length === 0) {
      return "Prompt suggestions require an enabled extension, idle pi, an existing conversation, and an empty desktop editor";
    }
    if (direction !== undefined && direction !== null && typeof direction !== "string") return "A direction must be text";
    const shaped = typeof direction === "string" ? direction.trim() : undefined;
    if (shaped !== undefined) {
      if (!shaped) return "A direction-based suggestion needs a non-empty direction";
      if (shaped.length > MAX_DIRECTION_CHARS) return `A direction-based suggestion accepts at most ${MAX_DIRECTION_CHARS} characters`;
      if (!promptTextIsSafe(shaped, MAX_DIRECTION_CHARS)) return "The direction was rejected by the privacy scanner";
      if (!readModelConfig().ok) return "A direction-based suggestion needs a configured prompt-suggestion model";
    }
    this.telemetry(this.emptyPromptSuggestionSource || "none", "retried", "succeeded");
    this.suggestionsConsumed = false;
    this.dismissedForText = null;
    this.cancelEmptyPromptSuggestion();
    this.emptyPromptSuggestionState = null;
    this.emptyPromptSuggestion = null;
    this.emptyPromptSuggestionSource = null;
    // Manual retry is user-initiated, so it may ask the configured model even
    // when automatic refinement was skipped after subagent-heavy results.
    this.scheduleEmptyPromptSuggestion({ force: true, bypassSubagentRefinementSkip: true, direction: shaped });
    this.publishSuggestion();
    this.tuiRef.requestRender();
    return null;
  }

  retrySuggestion(): boolean {
    return this.requestSuggestion() === null;
  }

  private acceptSuggestion(): boolean {
    const suggestion = this.suggestion();
    if (!suggestion) return false;
    this.telemetry(this.emptyPromptSuggestionSource || "none", "accepted", "succeeded");
    this.insertTextAtCursor(suggestion);
    this.cancelEmptyPromptSuggestion();
    this.dismissedForText = null;
    this.direction = null;
    return true;
  }

  private isSubmitKey(data: string): boolean {
    return Boolean(this.keybindingsRef?.matches?.(data, "tui.input.submit")) || matchesKey(data, "enter");
  }

  private cancelSuggestionOnSubmit(data: string): void {
    const text = this.getText().trim();
    if (text.length === 0) return;
    if (this.isShowingAutocomplete?.()) return;
    if (!this.isSubmitKey(data)) return;
    // Pi handles registered extension commands before model input. Approvals
    // and other no-turn commands must not consume the cached next prompt.
    // Templates, skills, and unknown slash commands still enter preflight.
    if (text.startsWith("/") && this.getCommands().some(command => command.source === "extension" && command.name === text.slice(1).split(" ", 1)[0])) {
      this.cancelEmptyPromptSuggestion();
      return;
    }
    this.consumeSuggestions();
  }

  consumeSuggestions(): void {
    // Consume until settlement (or explicit retry), not merely a leaf change:
    // pre-prompt compaction can restore isIdle() before our start hook runs.
    this.suggestionsConsumed = true;
    this.cancelEmptyPromptSuggestion();
    this.emptyPromptSuggestionState = null;
    this.emptyPromptSuggestion = null;
    this.emptyPromptSuggestionSource = null;
    this.direction = null;
    this.publishSuggestion();
    this.tuiRef.requestRender();
  }

  handleInput(data: string): void {
    if (matchesKey(data, this.acceptKey) && this.acceptSuggestion()) return;
    if (matchesKey(data, this.retryKey) && this.retrySuggestion()) return;
    if (matchesKey(data, "escape") && this.dismissSuggestion()) return;
    this.cancelSuggestionOnSubmit(data);
    super.handleInput(data);
    if (this.getText().length > 0) this.cancelEmptyPromptSuggestion();
  }

  render(width: number): string[] {
    const lines = super.render(width);
    const suggestion = this.suggestion();
    const inFlight = this.isSuggestionInFlight();
    if ((!suggestion && !inFlight) || width <= 0) return lines;
    if (suggestion) {
      const shownKey = `${this.emptyPromptState()}:${this.emptyPromptSuggestionSource || "none"}`;
      if (this.lastShownSuggestionKey !== shownKey) {
        this.lastShownSuggestionKey = shownKey;
        this.telemetry(this.emptyPromptSuggestionSource || "none", "shown", "succeeded");
      }
    }

    const acceptHint = this.acceptKey === "tab" ? "Tab" : this.acceptKey;
    const retryHint = this.retryKey === "ctrl+r" ? "Ctrl+R" : this.retryKey;
    const pendingHint = inFlight ? " · suggesting…" : "";
    const hint = suggestion ? `${acceptHint} accept · ${retryHint} retry · Esc dismiss${pendingHint}` : "suggesting…";
    const suggestionLineValues = suggestion ? splitPromptSuggestionLines(suggestion) : ["suggesting…"];
    const prefixWidth = visibleWidth("↳ ");
    const contentWidth = Math.max(0, width - prefixWidth);
    if (contentWidth <= 0) return lines;

    let firstVisualLine = true;
    for (const line of suggestionLineValues) {
      const wrapped = wrapTextWithAnsi(this.ghost(line || " "), contentWidth);
      for (const display of wrapped) {
        const prefix = firstVisualLine ? "↳ " : "  ";
        lines.push(truncateToWidth(prefix + display, width, ""));
        firstVisualLine = false;
      }
    }

    if (suggestion && !firstVisualLine) {
      const suffix = this.ghost(`  ${hint}`);
      const lastIndex = lines.length - 1;
      if (visibleWidth(lines[lastIndex]) + visibleWidth(suffix) <= width) {
        lines[lastIndex] += suffix;
      } else {
        lines.push(truncateToWidth(`  ${this.ghost(hint)}`, width, ""));
      }
    }
    return lines;
  }
}

export default function promptSuggestionsExtension(pi: ExtensionAPI) {
  let editor: PromptSuggestionEditor | null = null;
  // The running session's models, against which a remotely chosen suggestion model is checked.
  let modelRegistry: ModelRegistryLike | undefined;
  pi = instrumentExtensionCommands(pi, { extension: "prompt-suggestions", version: EXTENSION_VERSION }) as ExtensionAPI;
  const operatorPrompts = createOperatorPromptTracker(pi.events);
  const plan: SuggestionPlan = { focus: null, typedDocumentRequest: false };
  pi.events.on(ROADMAP_CHANGED_EVENT, (data) => {
    plan.focus = (data as { focus?: PlanFocus } | null)?.focus ?? null;
  });

  pi.on("session_start", (_event, ctx) => {
    modelRegistry = ctx.modelRegistry as ModelRegistryLike | undefined;
    ctx.ui.setEditorComponent((tui, theme, keybindings) => {
      editor?.dispose();
      const telemetry = createExtensionTelemetry({ cwd: ctx.cwd, extension: "prompt-suggestions", version: EXTENSION_VERSION });
      editor = new PromptSuggestionEditor(tui, theme, keybindings, ctx.sessionManager, ctx.cwd, ctx.modelRegistry as ModelRegistryLike | undefined, () => pi.getCommands(), () => ctx.isIdle(), (source, action, outcome, latencyMs, reasonCode) => { telemetry.promptSuggestion(source, action, outcome, latencyMs, reasonCode); }, (suggestion) => { pi.events.emit(SUGGESTION_CHANGED_EVENT, suggestion); }, () => plan);
      editor.setModelWorking(!ctx.isIdle());
      return editor;
    });
  });

  // A command may explicitly send a model prompt. Input runs after command
  // dispatch but before compaction, closing that path's preflight gap too.
  pi.on("input", (event) => {
    const text = String(event?.text ?? "").trim();
    if (text && !text.startsWith("/") && operatorPrompts.isOperatorInput(event)) {
      const accepted = editor?.isOfferedSuggestion(text) === true;
      if (accepted && event.source === "extension") editor?.recordRemoteAcceptance();
      // Only a prompt the operator typed can ask for a document; an accepted suggestion cannot license the next one.
      plan.typedDocumentRequest = !accepted && isPaperworkPrompt(text);
    }
    editor?.consumeSuggestions();
  });

  pi.on("before_agent_start", () => {
    editor?.setModelWorking(true);
  });

  pi.on("agent_start", () => {
    editor?.setModelWorking(true);
  });

  pi.on("agent_settled", () => {
    editor?.setModelWorking(false);
    editor?.precomputeEmptyPromptSuggestion();
  });

  pi.on("session_shutdown", () => {
    editor?.dispose();
    editor = null;
    modelRegistry = undefined;
    plan.typedDocumentRequest = false;
  });

  // Remote clients request the same retry as Ctrl+R, optionally shaped by a direction;
  // never touch or submit editor text.
  pi.events.on(SUGGESTION_REQUEST_EVENT, (data) => {
    const request = data as { direction?: unknown; respond?: (error: string | null) => void } | null;
    if (typeof request?.respond !== "function") return;
    if (!editor) {
      request.respond("Prompt suggestions are unavailable; the session editor is not active");
      return;
    }
    request.respond(editor.requestSuggestion(request.direction));
  });

  // Remote clients read the model this session suggests with, or `set` another (provider/modelId) machine-wide,
  // like /prompt-suggestions-model. The reply names the model in effect afterwards.
  pi.events.on(SUGGESTION_MODEL_EVENT, (data) => {
    const request = data as { set?: unknown; respond?: (reply: SuggestionModelReply) => void } | null;
    if (typeof request?.respond !== "function") return;
    if (request.set !== undefined) {
      if (!modelRegistry?.find) { request.respond({ ok: false, error: "Pi's model registry is unavailable" }); return; }
      if (typeof request.set !== "string") { request.respond({ ok: false, error: "A prompt suggestion model is named provider/modelId" }); return; }
      // A saved model would not apply to this session, so saving it would only look like it did.
      if (readModelConfig().source === "environment") { request.respond({ ok: false, error: "PI_PROMPT_SUGGESTIONS_MODEL sets this session's prompt suggestion model; change it there" }); return; }
      const saved = saveSuggestionModel(modelRegistry, request.set);
      if ("error" in saved) { request.respond(saved); return; }
    }
    request.respond(currentSuggestionModel());
  });

  pi.registerCommand("prompt-suggestions", {
    description: "Show prompt suggestion extension status",
    handler: async (_args, ctx) => {
      const model = inspectModelConfig(ctx.modelRegistry as ModelRegistryLike | undefined);
      ctx.ui.notify(
        DISABLED
          ? "Prompt suggestions extension is disabled by PI_PROMPT_SUGGESTIONS=0"
          : `Prompt suggestions extension is active; accept key: ${DEFAULT_ACCEPT_KEY}; retry key: ${DEFAULT_RETRY_KEY}; refinement policy: ${JSON.stringify(currentRefinementPolicy(ctx.cwd))}; model: ${model.ok ? `${model.modelRef} (${model.available ? "available" : "unavailable"})` : model.reasonCode}; config: ${model.file || (model.source === "environment" ? "environment override" : configPath())}; state: ${JSON.stringify(editor?.status?.() || { editor: "not initialized" })}`,
        "info",
      );
    },
  });

  pi.registerCommand("prompt-suggestions-model", {
    description: "Choose the machine-wide model used for prompt suggestions: /prompt-suggestions-model [provider/modelId or search]",
    getArgumentCompletions: (prefix) => suggestionModelCompletions(modelRegistry, prefix),
    handler: async (args, ctx) => {
      const registry = ctx.modelRegistry as ModelRegistryLike | undefined;
      if (!registry?.find) { ctx.ui.notify("Pi's model registry is unavailable", "error"); return; }
      const input = String(args || "").trim();
      const reportSaved = (ref: string) => {
        const saved = saveSuggestionModel(registry, ref);
        if ("error" in saved) ctx.ui.notify(saved.error, "error");
        else ctx.ui.notify(`Prompt suggestion model saved machine-wide: ${saved.model} (${saved.file})`, "info");
      };
      const parsed = parseModelRef(input);
      if (parsed && registry.find(parsed.provider, parsed.modelId)) { reportSaved(input); return; }

      const models = availableSuggestionModels(registry);
      const searchUI = ctx.mode === "tui" && typeof ctx.ui.custom === "function";
      if (searchUI) {
        if (!models.length) { ctx.ui.notify("No models with working authentication are available", "error"); return; }
        const loaded = readModelConfig();
        const currentRef = loaded.ok ? formatModelRef(loaded.config) ?? undefined : undefined;
        const selected = (await ctx.ui.custom((tui, theme, keybindings, done) =>
          new PromptSuggestionModelSelector({ tui, theme, keybindings, models, currentRef, initialQuery: input, done }),
        )) as string | null;
        if (!selected) return;
        reportSaved(selected);
        return;
      }

      let ref = input;
      if (!ref) {
        const options = models.map(suggestionModelRef);
        if (!options.length) { ctx.ui.notify("No models with working authentication are available", "error"); return; }
        ref = (await ctx.ui.select("Prompt suggestion model", options)) || "";
        if (!ref) return;
      }
      if (!parseModelRef(ref)) { ctx.ui.notify("Usage: /prompt-suggestions-model <provider/modelId>", "error"); return; }
      reportSaved(ref);
    },
  });

  pi.registerCommand("prompt-suggestion-direction", {
    description: "Suggest the next prompt in your direction: /prompt-suggestion-direction [direction]",
    handler: async (args, ctx) => {
      if (!editor) { ctx.ui.notify("Prompt suggestions are unavailable; the session editor is not active", "error"); return; }
      let direction = String(args || "").trim();
      if (!direction) direction = String((await ctx.ui.input("Direction for the next prompt suggestion", "for example: focus on the failing tests, keep it short")) || "").trim();
      if (!direction) { ctx.ui.notify("No direction entered", "info"); return; }
      const failure = editor.requestSuggestion(direction);
      ctx.ui.notify(failure ?? "Requested a suggestion shaped by your direction", failure ? "error" : "info");
    },
  });
}
