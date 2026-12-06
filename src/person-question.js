"use strict";

/**
 * A multiple-choice question for the person, put to every surface that can
 * answer it: the desktop dialog and pi-dash (its dashboard and paired phone)
 * are offered it at the same time. The first answer wins, and the copy still
 * open on the other surface is withdrawn. Declining on either surface leaves
 * the question unanswered.
 */

const { randomUUID } = require("node:crypto");

const QUESTION_REQUEST_EVENT = "question:request";
const QUESTION_SETTLE_EVENT = "question:settle";

/**
 * Ask the person one question and resolve to the index of the option they
 * chose, or undefined when they declined it, `signal` withdrew it, or no
 * surface can answer it.
 *
 * @param {object} pi the extension API; its event bus reaches pi-dash's bridge
 * @param {{ text: string, options: string[] }} question the wording and option labels pi-dash shows
 * @param {((signal: AbortSignal) => Promise<number | undefined>) | undefined} desktop
 *   opens the desktop dialog, which closes when its signal aborts; absent without one
 * @param {AbortSignal} [signal] withdraws the question from every surface
 * @returns {Promise<number | undefined>}
 */
async function askPerson(pi, question, desktop, signal) {
  if (signal?.aborted) return undefined;
  const id = `question-${randomUUID()}`;
  let answerRemotely = () => {};
  const remote = new Promise((resolve) => {
    answerRemotely = resolve;
  });
  const payload = {
    request: { id, text: question.text, options: question.options },
    // undefined declines; anything else must name one of the options.
    respond: (answer) => {
      if (answer !== undefined && !(Number.isInteger(answer) && answer >= 0 && answer < question.options.length)) {
        throw new Error(`answer ${String(answer)} is not one of the question's ${question.options.length} options`);
      }
      answerRemotely(answer);
    },
    handled: false,
  };
  pi.events.emit(QUESTION_REQUEST_EVENT, payload);
  const offered = payload.handled === true;
  // Closes the desktop dialog once the question is settled another way.
  const settled = new AbortController();
  const local = desktop?.(signal ? AbortSignal.any([signal, settled.signal]) : settled.signal);
  if (!offered && !local) return undefined;
  let onAbort = () => {};
  const withdrawn = new Promise((resolve) => {
    onAbort = () => resolve(undefined);
    signal?.addEventListener("abort", onAbort, { once: true });
  });
  try {
    return await Promise.race([...(offered ? [remote] : []), ...(local ? [local] : []), withdrawn]);
  } finally {
    signal?.removeEventListener("abort", onAbort);
    settled.abort();
    if (offered) pi.events.emit(QUESTION_SETTLE_EVENT, { id });
  }
}

module.exports = {
  QUESTION_REQUEST_EVENT,
  QUESTION_SETTLE_EVENT,
  askPerson,
};
