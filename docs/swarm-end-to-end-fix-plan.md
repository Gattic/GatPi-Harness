# Plan: make `/swarm` editing runs work end to end

Status: proposed (not started). Base: GatPi-Harness `main` @ `0e35fcc`.
Goal: an unattended `/swarm <task>` run goes lead plan → coder patch → verifier pass →
apply → post-apply tests → `succeeded / applied-and-tested`, and transient infrastructure
failures neither kill the run nor waste completed work.

## 1. Evidence: every swarm run so far

All runs share the goal "organize, clean up and refactor lighting/IBL" in Play2Train. Sources:
`swarm_orchestrate list/detail/board`, `Play2Train/.pi/subagents/{results,rpc-sessions}`.

| Run | Created (UTC) | Outcome | Root cause (observed) | State on `main` |
|---|---|---|---|---|
| `ed5b…` | 12-09 10:23 | failed | `SUBAGENT_WORKSPACE_SEED_LIMIT`: untracked seed exceeded 200 files / 8 MiB | **open (G4)** |
| `04b4…` | 12-09 11:03 | failed | `SUBAGENT_EMPTY_PATCH`: coder's own summary says its budget closed before any edit | fixed `44fb828` (unbudgeted) + retries `ab440d5` |
| `8edb…` | 12-09 13:52 | failed with verified candidate | verifier #1 result >12000 chars; #2 `SUBAGENT_EXECUTION_MODE_INVALID`; roadmap reconciliation failure overrode a verified outcome | fixed `26b3c17`, `ab440d5`; #2 most likely `bb1ee8c` (launch context bound before launch) |
| `2947…` | 12-09 21:07 | cancelled | verifier `$.dossier: dangling-evidenceIds:C1` refused only after finishing | fixed `3e363a5` |
| `40d9…`, `b7b0…` | 12-10 06:38 / 12:05 | succeeded, `verified-proposal-not-applied` | apply did not exist yet | apply added `435a098`, **never exercised live** |
| `2f64…` | 12-10 16:16 | failed | verifier ×2: sidecar dropped `verification.testCommands` (~2 h, ~24 M tokens); ×1: provider `RingFailed` after 36 min. Its verdict also said the plan itself was infeasible (M2/M3 blocked by digest-pinned shaders; "the lead must amend the plan") | testCommands fixed `60dead6`; **mid-run provider loss open (G2)**; **plan-level verdict open (G6)** |
| `9f8f…` | 12-10 21:47 | failed in 10 s | `ECONNREFUSED 192.168.50.160:8888` (sparky0); three lead attempts 3 s apart, 0 tokens. Server still refuses connections | **open (G1)** |

`9f8f` is the only run on code that includes `60dead6`, so the full path has never completed
on current code. The ADR says the same: "Real-provider execution is intentionally unrun".

## 2. Open gaps (current code)

- **G1. A provider outage counts as a member failure.** `SUBAGENT_PROVIDER_ERROR` is an ordinary
  failed attempt (`swarm-runtime.js` `normalizeSettlement`: only quota/queue codes block).
  It counts toward `maxAttemptRetries` (2) in `swarm-reducer.js` `deriveMemberStatus`.
  `noticeRetry` relaunches immediately. `subagent-result-validator.js:187` drops the
  provider's `errorMessage`, so the board shows only "Pi RPC terminal assistant reported an
  error". `/swarm` has no preflight, so a dead endpoint still creates a run and a roadmap.
- **G2. Member children have no transient retry.** `~/.pi/agent/settings.json` sets
  `retry.enabled: false`, and every `pi --mode rpc` child inherits it. `subagents.js:721`
  sends `set_auto_retry` only to task RPC children, and only to disable it. Pi's classifier
  (`GatPi/packages/ai/src/utils/retry.ts`) already retries "connection error/refused",
  "fetch failed" and 5xx. One blip therefore ends an hours-long attempt (2f64: 36 min lost).
- **G3. `blocked_quota` is a dead end.** `run.resumed` re-admits only `blocked_approval`
  members with a `recovery…` reason (`swarm-reducer.js:651-665`), and nothing else clears
  `blocked_quota`.
- **G4. Nested `.pi/` runtime state is seeded and fingerprinted.** `ensurePiIgnored`
  (`subagent-workspaces.js`) writes the root-anchored `.pi/*`. Play2Train today has 23
  untracked files (6.6 MB, 79% of the 8 MiB bound). All of them are nested
  `**/.pi/ast-refactor|test-runner` state. They are copied into every workspace and hashed
  into the parent fingerprint, so a tool writing one mid-run makes the apply fail with
  `SUBAGENT_PATCH_STALE_PARENT`.
- **G5. The apply target is the session's own checkout.** For Play2Train that is the
  primary checkout. The verifier's commands (`sh .configure.sh`, `cmake --build build`,
  `ctest`) then run in the primary `build/`. Any change in that checkout during a multi-hour
  run makes the apply `stale`. This also contradicts the worktree rule in
  `~/.pi/agent/AGENTS.md`.
- **G6. Plan-level verdicts reach only the coder.** `returnToProducers` revises producer
  tasks only; `task_plan` is never revised. An infeasible plan burns up to
  `maxAutoCorrections` (3) coder rounds (each ~1 h, 4–15 M tokens), then the run fails
  `verification-failed`.
- **G7. Workspace retention is unbounded.** Captures are retained (`release({remove:false})`)
  and nothing removes them at run settlement. Play2Train has 26 workspaces, 14 GB.
- **G8. No test runs the real child path.** The "offline real-RPC child"
  (`tests/swarm-subagent-executor.test.js:247+`) is a fake script. It bypasses the real
  `pi` binary, `extensions/role-sidecar` and provider error handling. That is how the
  `testCommands` bug escaped until `60dead6`.

Operational prerequisite (not a harness change): sparky0 (`192.168.50.160:8888`) is down,
and every role uses it (`PI_ROLE_MODEL_*=DeepSeek-V4.1-Flash-1017`). It must be up for the
live gate in M7.

## 3. Decisions to confirm before implementation

| ID | Question | Recommendation | Alternative |
|---|---|---|---|
| D1 | Where does an editing run apply and test its candidate? | Run-owned worktree `<root>/.worktrees/swarm-<id>` on branch `swarm/<slug>-<id>` from HEAD. The primary checkout is never touched, and the result stays uncommitted for review. | Keep applying to the session checkout. Add an admission guard and require the operator to start Pi inside a task worktree. |
| D2 | What happens when the role provider is unreachable? | Block the run (`recovery-provider-unavailable`), probe with backoff, auto-resume. No paid failover. | Fail over to the role's `fallbackModel` (`anthropic/claude-opus-5-5`); 2f64 alone consumed ~43 M tokens. |
| D3 | Include M5 (plan-level verdicts) and M6 (retention) in this fix? | Yes. Both were observed; they come after the core path. | Defer both; the minimum end-to-end path is M1–M4 + M7. |
| D4 | Remove the existing 14 GB of retained Play2Train workspaces? | Separate, explicitly approved cleanup after M6 lands. | Keep them. |

The milestones below assume the recommendations.

## 4. Milestones (dependency order)

```
M0 ─▶ M1 ─▶ M3 ─▶ M2 ─▶ M4 ─▶ M6 ─▶ M7
             └──────────▶ M5 ─────────▶ M7
```

Each milestone is one or more commits on `fix/swarm-end-to-end` in
`GatPi-Harness/.worktrees/swarm-end-to-end`. Each is reverted independently. Each updates
`docs/adr-swarm-orchestration.md` and `docs/changelog.md` for the behavior it changes, and
removes the code path it replaces (no dual paths).

### M0. Worktree and baseline (S)
- Create the worktree and branch from `main`, after confirming `.worktrees/` is ignored.
- Baseline: `npm run check:static` and `npm run check`. Record pre-existing failures separately.
- **Done when:** the baseline result is recorded and the tree is clean.

### M1. Real-RPC end-to-end test: the oracle for everything below (L) — G8
- `tests/fixtures/swarm-e2e/stub-model-server.js`: a local OpenAI-compatible streaming
  `/v1/chat/completions` server (the same pattern as `tests/typesafe-client.test.js`).
  - It replays scripted tool calls per role, keyed on the role id in the system prompt:
    - lead: `submit_role_result` with a one-milestone `roadmapPlan`;
    - coder: `write` one file, then submit;
    - verifier: `bash` the test command, then submit `passed` with `testCommands`.
  - Switches: `refuse` (closed port), `http503`, `dropMidStream`, and per-role verdict `failed`.
- `tests/swarm-e2e-real-rpc.test.js`:
  - Setup: a temporary Git repository, plus a temporary `PI_CODING_AGENT_DIR` whose
    `models.json` points a provider at the stub.
  - Drive the real `SwarmAdapter` → `SubagentService` → real `pi --mode rpc` children with
    the real role sidecar. Run the editing path to settlement.
  - Assert `terminalReason: applied-and-tested`, the application receipt, the changed file
    and a passing test command.
  - Prints `skipped (pi unavailable)` under the `check-all` skip convention when `pi`
    cannot run.
- **Done when:**
  - the test passes on `main`'s logic;
  - reverting `60dead6`'s sidecar hunk locally makes it fail (mutation check, not committed);
  - one run completes in under 2 minutes.

### M3. Workspace seeding ignores nested Pi state (S) — G4
- `src/subagent-workspaces.js` `ensurePiIgnored`: write `.pi/*` and `**/.pi/*` under the
  existing header, migrating an old block in place and preserving all other lines.
  `.gitignore` re-includes keep working because they take precedence over `info/exclude`.
- `tests/subagent-workspaces.test.js`:
  - a nested `pkg/.pi/x.json` is neither seeded nor fingerprinted;
  - a `.gitignore` re-include under `.pi/` is still seeded;
  - the migration is idempotent.
- **Done when:** the tests pass, and after one acquire in Play2Train,
  `git check-ignore src/.pi/ast-refactor/latest.json` reports it ignored and the untracked
  seed count is 0 (was 23).

### M2. Provider failures block and resume instead of failing (M–L) — G1, G2, G3
1. **Classify.** `src/subagent-result-validator.js` keeps the terminal `errorMessage`
   (bounded, redacted) and classifies it as `provider-unreachable` (ECONNREFUSED, ENOTFOUND,
   EHOSTUNREACH, ETIMEDOUT, "connection error", "fetch failed", HTTP 502/503/504),
   `provider-limit` (existing quota/rate codes) or `provider-error` (other, e.g. `RingFailed`).
   Board notices and `/swarm status` show the real message.
2. **Child retry.** `src/subagents.js` sends `set_auto_retry {enabled:true}` to role children
   (task RPC keeps `false`), so Pi's built-in backoff absorbs blips inside an attempt.
3. **Run-level block.**
   - In `src/swarm-runtime.js`, `provider-unreachable` and `provider-limit` append
     `run.blocked` with reason `recovery-provider-unavailable:<provider>/<code>` through the
     existing recovery path. The attempt does not count toward `maxAttemptRetries` (excluded
     in `consecutiveFailures`), and `noticeRetry` stays silent.
   - `provider-error` remains an ordinary counted failure, but retries wait with backoff
     instead of relaunching at once.
   - Stop emitting the `budget.blocked` quota block that nothing can clear (G3). The reducer
     keeps folding already-journaled `budget.blocked` events, so recorded runs replay
     unchanged.
4. **Probe and auto-resume.**
   - While blocked on a provider, the pump probes the provider with exponential backoff
     (30 s, doubling, capped at 10 min). Openai-compatible providers with a `baseUrl` get
     `GET <baseUrl>/models` with a 5 s timeout; other providers re-admit one member.
   - A successful probe appends `run.resumed` with a system actor. `/swarm resume` and
     `/swarm cancel` keep working.
   - The run has no outage deadline; it stays visibly `blocked` with its reason and a
     watchdog alert.
5. **Preflight.** `/swarm <task>` and `/swarm readonly` probe every role's resolved model
   provider before creating the run, and refuse with the provider, `baseUrl` and the
   `PI_ROLE_MODEL_*` variable to change. No run and no roadmap is created.
- Tests:
  - validator classification table;
  - reducer: unreachable attempts excluded from the retry count, replay unchanged;
  - `tests/swarm-runtime-controls.test.js`: block → failed probe → backoff → successful
    probe → resumed → settles;
  - M1 test variants: `refuse` at start, then up → completes; `dropMidStream` absorbed by
    child retry; `http503` blocks and then resumes; preflight refusal creates no run.
- **Done when:** all of the above pass, and a `9f8f`-style dead endpoint produces an
  immediate preflight refusal naming `192.168.50.160:8888`.

### M4. Editing runs apply in a run-owned worktree (L) — G5, D1
- `run.created` records `{ parentRoot, branch, baseRevision }` (journal schema bump; old
  runs replay with the session root).
  - Creation makes `<root>/.worktrees/swarm-<id>` on `swarm/<slug>-<id>` from HEAD, after
    ensuring `.worktrees/` is ignored via `info/exclude` and `git check-ignore`, per the
    workspace rule.
  - The `/swarm` reply names the worktree, the branch and the count of uncommitted
    primary-checkout paths that are *not* included.
- `src/subagent-workspaces.js` `acquire({ root })`, `src/swarm-candidate.js`,
  `src/subagent-patches.js` and `src/swarm-runtime.js` `applyAndTest` / `applicationRefusal`
  take the run's `parentRoot` instead of the service `cwd`. Roadmap binding stays on the
  session `cwd`.
  - `src/integration-boundary/swarm.js` binds the patch service per run.
  - The old apply-to-session-checkout path is deleted.
- After `applied-and-tested`, the candidate stays uncommitted in the run worktree.
  `/swarm candidate` shows its path and branch. Commit, merge, push and worktree removal
  remain operator actions.
- Tests:
  - `tests/swarm-mutation.test.js` and `tests/swarm-candidate.test.js`: the session checkout
    is byte-identical before and after a run; the worktree holds the applied candidate; a
    concurrent write to the session checkout no longer stales the apply.
  - M1 asserts the same.
- **Done when:** the tests pass and the ADR decisions 12 and 15 plus the `/swarm` usage text
  describe the worktree.

### M5. Plan-level verdicts go back to the lead (M) — G6, D3
- The patch-reviewer finding gains `scope: "plan" | "implementation"`
  (`src/role-contracts.js`, `src/role-result-schemas.js`, sidecar schema text). The
  `scope` must also flow through the parent validator (`normalizePublicSubmission`) and the
  sidecar, so the 2f64 class of field-dropping cannot recur.
- `src/swarm-runtime.js` `returnFailedVerdict`:
  - a blocking `plan` finding revises `task_plan` with a `correction_request` to the lead,
    and the candidate is invalidated;
  - the lead's new packet re-revises `task_code` with the new plan as input (the scheduler
    already selects the newest prerequisite packet), followed by the normal verify, apply
    and test;
  - plan rounds count toward `maxAutoCorrections`.
- Tests (`tests/swarm-mutation.test.js` and M1 with a scripted plan verdict):
  plan finding → lead → coder → pass → applied; the bound is exhausted at
  `verification-failed`.
- **Done when:** the tests pass.

### M6. Bounded workspace retention (S) — G7, D3
- On `run.settled`, remove every member and candidate workspace *tree* of that run.
  - Keep `capture.json` and the patch file (KB-sized) so failures stay diagnosable.
  - Keep the M4 run worktree (it is the result).
- Applies to new runs only. Existing workspaces are untouched until D4 is approved.
- Test: after a settled run the tree directories are gone and the capture and patch remain;
  `git worktree list` holds no stale entries.
- **Done when:** the test passes; an M1 run leaves 0 member trees behind.

### M7. Live acceptance gate (time-bound) — the "full end to end" proof
Preconditions:
- sparky0 is reachable;
- M1–M4 are complete (M5 and M6 too if D3 = yes);
- the full deterministic suite is green;
- the candidate harness is loaded in a *separate* agent directory (`PI_CODING_AGENT_DIR`
  whose `settings.json` points at the worktree's extensions), so the operator's `~/.pi/agent`
  and `main` are untouched until merge.

1. **Preflight refusal.** With sparky0 stopped, `/swarm <task>` is refused at once, naming
   the endpoint.
2. **Scratch canary.** In a small temporary Node repository, `/swarm Add a --version flag
   with a node --test test` reaches `succeeded / applied-and-tested`. The run worktree holds
   the change, and the primary checkout's `git status` is identical before and after.
3. **Outage recovery (needs operator control of sparky0).** Stop sparky0 during the coder
   attempt. The run shows `blocked: recovery-provider-unavailable` and resumes on restart
   without a counted retry.
4. **Play2Train canary.** A narrowed lighting task (the `b7b0…` scope: `IblBakePolicy.h`,
   `NormalizeIblPreset`, `LightingClamps.h`) reaches `applied-and-tested` in its run worktree.
   Post-apply tests are the verifier's (configure, `GameEngine` build, lighting ctest,
   `project-boundaries`). The primary checkout and its `build/` are unchanged.

- **Evidence:**
  - `swarm_orchestrate detail` and `candidate` exports for each run;
  - the application receipts;
  - `git status --porcelain` of the primary checkout before and after;
  - the `.pi/subagents/workspaces` size after M6.
- **Done when:** steps 1, 2 and 4 pass. Step 3 passes, or is recorded as unrun with the
  reason (it needs control of the server).

## 5. Verification commands

```sh
node tests/<file>.test.js                       # per changed test file
npm run check:static                            # lint + typecheck
npm run check                                   # full deterministic suite (scripts/check-all.mjs)
```

The live steps of M7 are a documented operator procedure. They are not part of
`npm run check` or `scripts/check-live.sh`, because they spend real model time.

## 6. Authorization and rollback checkpoints

- Implementation in the worktree is authorized by approving this plan.
  - Merging `fix/swarm-end-to-end` into `main` changes the harness every session loads
    (`~/.pi/agent/settings.json` → `/home/robert/GatPi-Harness`), so it needs explicit
    approval after M7.
  - So do pushing, deleting branches and removing worktrees.
- Rollback: revert the milestone commit.
  - M4 added an optional `worktree` field to `run.created` instead of bumping the journal
    schema, so old journals replay with unchanged digests; reverting M4 is safe once no
    M4-era run is open.
  - M2 stops emitting quota blocks but keeps folding recorded ones, so old journals replay
    unchanged. The M2 replay test pins this.
- D4 cleanup (14 GB) is a separate, explicitly approved action.

## 7. Residual risks

- The stub server proves the harness path, not model quality. Plans and patches from
  DeepSeek can still be wrong; M5 bounds the cost of a wrong plan, not its occurrence.
- `**/.pi/*` would also hide a deliberately created nested `.pi/` file in a task. No
  current repository does this.
- Long post-apply tests (Play2Train `project-boundaries` ≈ 11 min) stay under the 1 h
  per-command bound. A from-scratch worktree build adds configure and compile time to M7
  step 4.

## 8. Results (2026-12-11)

Branch `fix/swarm-end-to-end`, one commit per milestone:

| Milestone | Commit | Outcome |
|---|---|---|
| M0 plan | `e090a2b` | baseline green |
| M1 run templates, real-RPC e2e | `3a63f2a` | e2e oracle; racy-git capture fixed |
| M3 `**/.pi/*` exclude | `0efcea7` | Play2Train untracked 23 → 0 |
| M2 outage blocks and resumes | `0ceae06` | preflight, in-attempt retry, block, probe, resume |
| M4 per-run worktree | `6fa0646` | session checkout never written |
| M5 plan-level verdicts | `73880a7` | plan finding → lead → coder, bounded |
| M6 workspace retention | `d1339c1` | settled runs keep no checkouts |
| M7 live fixes | `7a7d798`, `74753b2`, `6beb91d` | see below |

Deterministic gates: `npm run check` passed 380 test files after M6 and again after the
live fixes. `npm run check:static` exits 0. The e2e oracle passed every repeated run.

### M7 live gate

All runs used sparky0 (`DeepSeek-V4.1-Flash-1017`) through a real `pi --mode rpc` parent. The
parent loaded this worktree's harness from a separate `PI_CODING_AGENT_DIR`, and `/swarm` was
sent as an extension command. The driver and evidence are Git-ignored scratch under
`.pi/m7-live/` in this worktree.

1. **Preflight refusal: passed.** The dead endpoint was a local port with nothing listening;
   sparky0 is shared and was not stopped. The run was refused at once, naming each member's
   endpoint, `ECONNREFUSED` and the `PI_ROLE_MODEL_*` override. No run or worktree was created.
2. **Scratch canary: passed.** Run `swarm_436398bb713dff79` reached `succeeded /
   applied-and-tested` in its run worktree, and four verifier test commands passed post-apply.
   The primary checkout's status was identical before and after, and 0 workspace checkouts
   remained.
3. **Outage recovery: passed.** The outage was client-side: the driver stopped a local TCP
   proxy to sparky0 during the coder attempt. In run `swarm_4184f4b91c284a91`, the coder
   attempt was classified `provider-unreachable` and not counted. The run blocked with
   `recovery-provider-unavailable` 80 s later and stayed blocked while the proxy was down.
   Once it was restored, `swarm-provider-probe` resumed the run, which reached
   `applied-and-tested`.
4. **Play2Train canary: passed.** This was the narrowed lighting task: `IblBakePolicy.h`,
   `NormalizeIblPreset` and `LightingClamps.h`. Run `swarm_0aa61a4f331b7bfb` reached
   `applied-and-tested` in `.worktrees/swarm-0aa61a4f331b7bfb`, with 10 paths left uncommitted
   on its `swarm/` branch. The verifier's five post-apply commands all passed: configure, build
   `GameEngine` and `Play2TrainLightingTests`, the lighting binary, CTest `Play2TrainLighting`
   and `project-boundaries`, and the Python suite. The primary checkout's status was identical,
   and 0 files in its `build/` were newer than the start marker.

### Live findings fixed during M7

Each fix has a deterministic regression test.

- `7a7d798`: the `/swarm` reply counted Pi's own untracked `.pi/` session state as
  uncommitted paths (330 in a clean repository).
- `74753b2`: a response that ended before its finish reason (`Stream ended without
  finish_reason`) was classified `provider-error`. The member then failed and was counted,
  instead of continuing in its attempt and blocking the run. The e2e test gained an `ended
  stream` scenario.
- `6beb91d`: a verifier woken by a post before its task was ready yielded
  `blocked_dependency` and was never scheduled again, so the run stalled with a ready task.
  That first Play2Train run, `swarm_26a3a8abda47ac3d`, was abandoned. Its worktree and branch
  remain; its workspace checkouts were removed with D4.

### D4

All 26 retained Play2Train workspace checkouts (19 from swarm runs, 7 ordinary subagent
workspaces from July to September) were removed through `SubagentWorkspaceManager.removeTree`,
together with the 3 from the abandoned M7 run. For the 7 older ones, the checkout's diff
against its baseline was first confirmed byte-identical to its retained patch. Every
workspace's lease, capture and patch stay: about 2 MB in total, including the `b7b0…` and
`40d9…` candidate patches. `.pi/subagents/workspaces` went from 14 GB to 2 MB, and Git's
worktree list from 66 to 37 entries, with no workspace entry left. The operator's own
worktrees (`.codex-worktrees/*` and others) were not touched.

### Observations outside this plan (not fixed)

- Any post wakes its recipient for a task-less attempt, for example the lead's
  `progress_summary` waking the coder and the verifier. This spends extra model calls, and
  a verifier in such an attempt must still give a verdict. That verdict is bound to no
  candidate and is ignored.
- A launch batch's settlements are journaled together, so a member that finishes early
  waits for the slowest member in its batch.
- An invalidation that revises no producer (for example, an operator correction of only the
  verifier task) rebuilds a candidate with the same digest. That reuses the
  `candidate.built` idempotency key with a different payload. This was found under mutation
  testing and not observed live.
