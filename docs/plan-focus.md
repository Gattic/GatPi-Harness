# Plan focus

Long sessions drifted off the plan they started from: into side investigations several layers deep, and into loops of drafting, auditing and revising process documents. Plan focus keeps the plan's open outcomes in front of the agent, the suggestion model and the operator, and shows drift before the operator has to ask about it.

Everything here is a counter or a keyword match. Nothing calls a model, blocks a prompt or starts a turn.

## The plan anchor

The root roadmap is the plan. Its root items are the plan's outcomes.

| Rule | Behaviour |
|---|---|
| Planned and added | Items created by `start` or `replace` are `planned`. Items added afterwards are `added`, unless the call carries `scopeChange` with a note quoting the user's request. Roadmaps saved before this field existed are read as all planned. |
| Progress | Progress and outcome counts cover planned items only. Added work is shown, marked `(added)`, and never raises the count. |
| Depth | Every item stays at level 3 or below. An `add_subtask`, or a `start` under a parent, whose new work would land deeper is flattened into the nearest roadmap that fits, keeping its added or scope-changed status instead of creating another nested roadmap. |
| Park | `park` records a one-line note about something off the plan. It is kept beside the plan, outside its items and totals, and is listed when the plan is shown and in the final report. |
| Promote | `promote` turns added items into planned ones. It requires `scopeChange` and a quoting note. |
| Plan file | `planPath` on `start` names the plan document the roadmap was made from. |

## What the agent sees

Before each turn the roadmap extension adds a focus block of at most 600 characters:

```
Plan: Implement PLAN-10 (PLAN-10.md) · outcomes 5/6
Open: M6 Integration and acceptance (blocked: waiting for the second host)
Now:  M6 Integration and acceptance › Simulated hosts
last planned item completed 3 prompts ago
```

Without a roadmap it says that there is no plan anchor, and to start the root from the whole plan when the prompt names a plan file or a phase of one.

The same fields are published as `focus` in the `roadmap:changed` snapshot (`roadmapFocus` in `.pi/extensions/roadmap/roadmap-state.js`).

## Drift signals

| Signal | True when | Threshold |
|---|---|---|
| Prompts without progress | An active roadmap has an open outcome and the operator has sent this many prompts since a planned item was last completed. Harness continuations and slash commands are not counted. | `DRIFT_PROMPT_THRESHOLD = 8` |
| Document prompts | This many consecutive prompts asked for a process document (packet, checklist, template, matrix, sign-off, re-audit, …) and their turns ran no tool. A prompt that is neither does not extend or end the run; any tool call ends it. | `PAPERWORK_RUN_THRESHOLD = 3` |

When either is true the roadmap widget shows one line, the focus block repeats it, and the snapshot's `focus.drift` carries it to the suggestion model and to pi-dash:

```
⚠ 9 prompts since a planned item was completed · open: M6 Integration and acceptance
```

The thresholds come from 704 recorded sessions. With a live plan, a planned item was completed within 3 prompts at P90 and 10 at P95, and 16 of 22 drift questions were asked at 8 prompts or more. No session outside the three December loops held more than one tool-less document prompt in a row; the loops reached 5, 7 and 28. Both live in `src/plan-focus.js`.

## Prompt suggestions and continuations

- The suggestion model receives the focus block as `Plan focus:`. Its instructions are to follow the operator's direction, advance an open outcome through the larger plan or return to one after drift by continuing the remaining required outcomes with verification, prefer a durable self-sustaining instruction over a one-step errand, propose no process document the plan does not list, treat the user as the only owner and approver, and add no restrictions, holds or conditions.
- A model suggestion for a process document the plan does not list is not shown (`off-plan-document`). It is allowed when the operator's last typed prompt asked for a document, or when the operator gave a direction.
- The local suggestion continues the whole plan from its next open outcome: `Continue the plan through all remaining required outcomes without waiting for further direction, starting with <next open outcome>; verify each as you go.` After drift it also replaces the next step the reply proposed. An explicit reply next step is kept as the start of that continuation, and the generic local fallback likewise asks for the remaining work to continue to a verified result.
- A continuation prompt names the plan and its next open outcome: "Continue the plan <plan> with its next open outcome: <outcome>."
- Taking a suggestion from pi-dash is recorded as `accepted`, as Tab is in the terminal.

## Operator prompts from pi-dash

Pi tags every prompt an extension submits as `source: "extension"`. That covers harness-authored continuations and also what the operator types in pi-dash. The pi-dash bridge emits `operator-prompt:submitted` with `{ text }` on the extension bus immediately before it submits an operator's prompt. `createOperatorPromptTracker` in `src/operator-prompt.js` matches that announcement to the input that follows, so an operator prompt from pi-dash counts toward the signals and replaces the continuation objective, and a harness continuation does neither.

## Measuring

`scripts/audit-pi-sessions.py` reports `planAdherence.byMonth`, counted over session files of 3 MB or more (`--plan-min-bytes`). It writes counts only.

| Counter | Meaning |
|---|---|
| `prompts` | User prompts. |
| `driftQuestions`, `driftQuestionSessions` | Prompts under 400 characters asking whether the session is still on its plan, and the sessions they came from. |
| `paperworkPrompts`, `paperworkPromptsWithoutTools` | Prompts asking to draft, audit or revise a process document, and those answered without a tool call. |
| `longestPaperworkRun` | Longest run of consecutive paperwork prompts in one session. |
| `roadmapSessions`, `roadmapSessionsNestedFourOrMore`, `deepestRoadmapNesting` | Sessions that changed a roadmap, those that reached four or more roadmap levels, and the deepest level reached. |

The counters keep their own fixed patterns rather than the runtime's, so that months stay comparable. Run the script on each machine and add the counts; take the larger value for the two maxima.

Baseline before plan focus, all three machines, measured 18 December 2026 over 431 sessions:

| | December 2026 (to the 18th) | All months |
|---|---|---|
| Prompts | 2,118 | 9,793 |
| Drift questions | 18 in 5 sessions | 38 in 14 sessions |
| Paperwork prompts | 110 | 198 |
| Paperwork prompts without a tool call | 66 | 67 |
| Longest paperwork run | 8 | 8 |
| Deepest roadmap nesting | 7 | 13 (October) |

Compare the first full two weeks after rollout against the December column.

## Tests

- `tests/plan-focus.test.js`: both signals through the real roadmap and prompt-suggestions extensions, the three recorded loops in `tests/fixtures/plan-focus/recorded-loops.json` (a signal shows 33, 13 and 13 prompts before the operator asked), and the audit counters.
- `tests/roadmap-state.test.js`: the anchor rules, and a replay of the recorded PLAN-10 roadmap calls in `tests/fixtures/roadmap/plan-10-call-sequence.json`.
- `tests/prompt-suggestion-model.test.js`, `tests/prompt-suggestions.test.js`, `tests/completion-enforcement.test.js`: suggestions and continuations.
