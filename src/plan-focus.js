"use strict";

// Plan focus: which plan outcomes are still open, and two mechanical signals
// that a session has left them. Counters and keyword matches only; nothing
// here calls a model, blocks a prompt or starts a turn.

// Measured on 704 recorded sessions. With a live plan, a planned item was
// completed within 3 prompts at P90 and 10 at P95, while 16 of the 22 "are we
// still on plan?" questions were asked at 8 prompts or more.
const DRIFT_PROMPT_THRESHOLD = 8;
// The same sessions never held more than one tool-less paperwork prompt in a
// row, except the three approval loops, which reached 5, 7 and 28.
const PAPERWORK_RUN_THRESHOLD = 3;
const FOCUS_BLOCK_CHARS = 600;
const OPEN_OUTCOMES_SHOWN = 6;

// A prompt that asks for a process document rather than for work. It counts
// toward the paperwork signal only when its turn then runs no tool.
const GAP = String.raw`(?:[^.?!\n]|\.(?=\S)){0,160}?`;
const DOCUMENT = String.raw`(?:packet|checklist|template|matri(?:x|ces)|decision (?:record|memo|procedure|options)|memo|sign-?offs?|(?:approval|owner|evidence)[- ]request|request to the (?:source )?owner|approval record|intake|runbook|readiness review|go\/no-go|agenda|meeting record|tracker|worksheet|preregistration|attestation|qualification protocol|fillable)`;
const VERB = String.raw`(?:draft|prepare|revise|rewrite|re-?audit|audit|review|turn|prefill|provide|apply|fill|write|create|update|produce)`;
const PAPERWORK_RE = new RegExp(String.raw`\b${VERB}\b${GAP}\b${DOCUMENT}\b`, "i");
const REVISION_RE = new RegExp(String.raw`\bre-?audit\b|\b(?:draft|prepare|rewrite|revise|audit|review)\b${GAP}\b(?:revision|candidate)\b|\b(?:rewrite|revise|audit|review)\b${GAP}\bdraft\b`, "i");

const DOCUMENT_RE = new RegExp(String.raw`\b${DOCUMENT}\b`, "gi");

function isPaperworkPrompt(text) {
  const value = String(text ?? "");
  return PAPERWORK_RE.test(value) || REVISION_RE.test(value);
}

/** The process documents a text names, lowercased. */
function documentTerms(text) {
  return [...new Set((String(text ?? "").match(DOCUMENT_RE) || []).map((term) => term.toLowerCase().replace(/[-\s]+/g, " ")))];
}

/**
 * A suggested prompt may ask for a process document only when the plan lists
 * that document, or when the operator's latest prompt, typed rather than
 * accepted from a suggestion, asked for one.
 */
function isOffPlanDocument(suggestion, { planText = "", typedDocumentRequest = false } = {}) {
  if (typedDocumentRequest || !isPaperworkPrompt(suggestion)) return false;
  const listed = new Set(documentTerms(planText));
  return !documentTerms(suggestion).some((term) => listed.has(term));
}

function clip(text, max) {
  const value = String(text ?? "").replace(/\s+/g, " ").trim();
  return value.length > max ? `${value.slice(0, Math.max(1, max - 1))}…` : value;
}

function plural(count, noun) { return `${count} ${noun}${count === 1 ? "" : "s"}`; }

/** One line when either signal is true, otherwise null. `open` holds the open outcomes' titles. */
function driftNotice({ promptsSincePlannedMove = 0, paperworkRun = 0, open = [] } = {}) {
  const parts = [];
  if (open.length && promptsSincePlannedMove >= DRIFT_PROMPT_THRESHOLD) parts.push(`${promptsSincePlannedMove} prompts since a planned item was completed`);
  if (paperworkRun >= PAPERWORK_RUN_THRESHOLD) parts.push(`${paperworkRun} document prompts in a row answered without a tool call`);
  if (!parts.length) return null;
  if (open.length) parts.push(`open: ${clip(open[0], 60)}${open.length > 1 ? ` +${open.length - 1}` : ""}`);
  return parts.join(" · ");
}

function outcomeLabel(outcome) {
  const detail = outcome.blocker ? `blocked: ${outcome.blocker}` : outcome.status === "blocked" ? "blocked" : "";
  return `${clip(outcome.title, 70)}${detail ? ` (${detail})` : ""}`;
}

/** The focus object as the short text shown to the agent and to the suggestion model. */
function focusBlock(focus) {
  if (!focus) return "";
  const plan = `Plan: ${clip(focus.title, 90)}${focus.planPath ? ` (${clip(focus.planPath, 80)})` : ""} · outcomes ${focus.outcomes.complete}/${focus.outcomes.total}${focus.lifecycle && focus.lifecycle !== "active" ? ` · lifecycle: ${focus.lifecycle}` : ""}`;
  const lines = [plan];
  if (focus.open.length) {
    const hidden = focus.openTotal - focus.open.length;
    lines.push(`Open: ${focus.open.map(outcomeLabel).join("; ")}${hidden > 0 ? `; +${hidden} more` : ""}`);
  } else lines.push("Open: none; every planned outcome is settled");
  if (focus.active.length) lines.push(`Now:  ${focus.active.map((title) => clip(title, 60)).join(" › ")}`);
  else if (focus.open.length) lines.push("Now:  nothing active; every open item is blocked, paused or shelved");
  const tail = [];
  if (focus.parked) tail.push(`Parked: ${focus.parked}`);
  if (focus.open.length && focus.promptsSincePlannedMove) tail.push(`last planned item completed ${plural(focus.promptsSincePlannedMove, "prompt")} ago`);
  if (tail.length) lines.push(tail.join(" · "));
  if (focus.drift) lines.push(`⚠ ${focus.drift}`);
  const text = lines.join("\n");
  if (text.length <= FOCUS_BLOCK_CHARS) return text;
  // The open list is the only unbounded line; the plan, the active path and the drift notice are kept whole.
  const rest = lines.filter((_, index) => index !== 1).join("\n").length + 1;
  lines[1] = clip(lines[1], Math.max(40, FOCUS_BLOCK_CHARS - rest));
  return lines.join("\n");
}

/** "<plan> (<path>)" and the next open outcome, for prompts that send the session back to its plan. */
function planTarget(focus) {
  if (!focus?.next) return null;
  return {
    plan: `${clip(focus.title, 120)}${focus.planPath ? ` (${clip(focus.planPath, 120)})` : ""}`,
    outcome: clip(focus.next.title, 160),
  };
}

module.exports = {
  DRIFT_PROMPT_THRESHOLD,
  PAPERWORK_RUN_THRESHOLD,
  FOCUS_BLOCK_CHARS,
  OPEN_OUTCOMES_SHOWN,
  driftNotice,
  focusBlock,
  isOffPlanDocument,
  isPaperworkPrompt,
  planTarget,
};
