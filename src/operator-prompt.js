"use strict";

// Pi tags every prompt an extension submits as source "extension". That covers
// harness-authored continuations and also the prompts the operator types in
// pi-dash, which reach the session through the dashboard bridge. The bridge
// announces an operator's prompt on the extension bus immediately before it
// submits it; that announcement is the only provenance separating the two.
const OPERATOR_PROMPT_EVENT = "operator-prompt:submitted";
const MAX_PENDING = 8;

function createOperatorPromptTracker(events) {
  const pending = [];
  events?.on?.(OPERATOR_PROMPT_EVENT, (data) => {
    const text = typeof data?.text === "string" ? data.text.trim() : "";
    if (!text) return;
    pending.push(text);
    if (pending.length > MAX_PENDING) pending.shift();
  });
  return {
    /**
     * True for a prompt the operator typed: in the terminal, over RPC, or in
     * pi-dash. A pi-dash announcement is consumed by the input it matches, so
     * call this once per input event.
     */
    isOperatorInput(event) {
      if (event?.source === "interactive" || event?.source === "rpc") return true;
      if (event?.source !== "extension") return false;
      const index = pending.indexOf(String(event.text ?? "").trim());
      if (index < 0) return false;
      pending.splice(index, 1);
      return true;
    },
  };
}

module.exports = { OPERATOR_PROMPT_EVENT, createOperatorPromptTracker };
