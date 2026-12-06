"use strict";

// A question for the person is offered to the desktop dialog and to pi-dash
// (dashboard and phone) at once: the first answer wins and the other surface's
// copy is withdrawn, whichever surface answers, declines or is withdrawn.

const assert = require("node:assert/strict");
const { askPerson, QUESTION_REQUEST_EVENT, QUESTION_SETTLE_EVENT } = require("../src/person-question");

const QUESTION = { text: "Which package manager should I use?", options: ["1. npm", "2. pnpm"] };

/** An event bus with pi-dash's bridge on it, or without one when `bridge` is false. */
function bus({ bridge = true } = {}) {
  const emitted = [];
  const pi = {
    events: {
      emit: (channel, data) => {
        emitted.push({ channel, data });
        if (bridge && channel === QUESTION_REQUEST_EVENT) data.handled = true;
      },
    },
  };
  const request = () => emitted.find((row) => row.channel === QUESTION_REQUEST_EVENT)?.data;
  const settles = () => emitted.filter((row) => row.channel === QUESTION_SETTLE_EVENT).map((row) => row.data.id);
  return { pi, emitted, request, settles };
}

/** A desktop dialog that stays open until it is answered or its signal closes it. */
function dialog() {
  const state = { opened: 0, closed: false, answer: undefined };
  state.open = (signal) => {
    state.opened++;
    return new Promise((resolve) => {
      state.answer = resolve;
      signal.addEventListener("abort", () => {
        state.closed = true;
        resolve(undefined);
      }, { once: true });
    });
  };
  return state;
}

const tick = () => new Promise((resolve) => setImmediate(resolve));

async function main() {
  {
    // pi-dash answers first: the desktop dialog closes and nothing is left to withdraw.
    const { pi, request, settles } = bus();
    const desktop = dialog();
    const asked = askPerson(pi, QUESTION, desktop.open);
    await tick();
    assert.deepEqual(request().request.options, QUESTION.options, "pi-dash shows the same options");
    assert.equal(request().request.text, QUESTION.text);
    assert.match(request().request.id, /^question-[0-9a-f-]{36}$/u);
    assert.equal(desktop.opened, 1, "the desktop dialog is open at the same time");
    request().respond(1);
    assert.equal(await asked, 1);
    assert.equal(desktop.closed, true, "a remote answer closes the desktop dialog");
    assert.deepEqual(settles(), [request().request.id]);
  }

  {
    // The desktop answers first: pi-dash's copy is withdrawn, and a late remote answer changes nothing.
    const { pi, request, settles } = bus();
    const desktop = dialog();
    const asked = askPerson(pi, QUESTION, desktop.open);
    await tick();
    desktop.answer(0);
    assert.equal(await asked, 0);
    assert.deepEqual(settles(), [request().request.id], "the phone's card is withdrawn");
    request().respond(1);
  }

  {
    // Declining on either surface leaves the question unanswered.
    const desktopDecline = bus();
    const esc = dialog();
    const declinedAtDesk = askPerson(desktopDecline.pi, QUESTION, esc.open);
    await tick();
    esc.answer(undefined);
    assert.equal(await declinedAtDesk, undefined, "Esc at the desktop declines");
    assert.equal(desktopDecline.settles().length, 1);

    const phoneDecline = bus();
    const open = dialog();
    const declinedRemotely = askPerson(phoneDecline.pi, QUESTION, open.open);
    await tick();
    phoneDecline.request().respond(undefined);
    assert.equal(await declinedRemotely, undefined, "declining on the phone declines");
    assert.equal(open.closed, true);
  }

  {
    // An answer that names no option is refused, and the question stays open for a valid one.
    const { pi, request } = bus();
    const asked = askPerson(pi, QUESTION, undefined);
    await tick();
    for (const answer of [2, -1, 0.5, "1", null]) {
      assert.throws(() => request().respond(answer), /not one of the question's 2 options/u);
    }
    request().respond(0);
    assert.equal(await asked, 0, "pi-dash alone can answer a session without a desktop dialog");
  }

  {
    // Withdrawing the question closes every surface.
    const { pi, request, settles } = bus();
    const desktop = dialog();
    const controller = new AbortController();
    const asked = askPerson(pi, QUESTION, desktop.open, controller.signal);
    await tick();
    controller.abort();
    assert.equal(await asked, undefined);
    assert.equal(desktop.closed, true);
    assert.deepEqual(settles(), [request().request.id]);

    const early = bus();
    assert.equal(await askPerson(early.pi, QUESTION, dialog().open, AbortSignal.abort()), undefined);
    assert.deepEqual(early.emitted, [], "a question withdrawn before it is asked is offered nowhere");
  }

  {
    // Without pi-dash the desktop dialog decides alone; with neither surface nobody can answer.
    const { pi, settles } = bus({ bridge: false });
    const desktop = dialog();
    const asked = askPerson(pi, QUESTION, desktop.open);
    await tick();
    desktop.answer(1);
    assert.equal(await asked, 1);
    assert.deepEqual(settles(), [], "nothing was offered to pi-dash, so nothing is withdrawn");
    assert.equal(await askPerson(bus({ bridge: false }).pi, QUESTION, undefined), undefined);
  }

  console.log("person-question tests passed");
}

main().catch((error) => {
  console.error(error);
  process.exit(1);
});
