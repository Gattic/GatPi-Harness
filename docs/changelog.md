# Changelog

## token-usage-levers - 2026-12-27

- `bash` results are cut to their last 4,000 characters instead of 8,000
  (`src/tool-output-bounds.js`). Across 14 days of sessions on three hosts,
  results over 4,000 characters were 24% of `bash` results and the cap removes
  22.8% of `bash` output characters. The `read` cap stays at 8,000: 60% of
  capped reads were followed by a continuation read, and each of those is a
  request that re-reads the whole context.
- `swarm_orchestrate` and `media_runtime` are no longer sent to every session.
  The tool-surface router activates them when a prompt is about a swarm or
  about generating media, and `activate_tools` activates them by name.
  `/swarm` activates `swarm_orchestrate` for the session it is used in.

## antigravity-acp-question-log-race - 2026-12-26

- `tests/antigravity-acp.test.js` no longer fails on a busy host. Its mock
  server ended a cancelled turn before it had read the decline Pi sends right
  after the cancel, and Pi stops the server when the turn ends, so the decline
  was sometimes never logged. The mock now ends such a turn once its open
  question is answered. The extension is unchanged.

## bg-job-exit-code-race - 2026-12-26

- A background job reports its command's own exit code when the command
  finishes before the job's supervisor has taken ownership of the process
  group. It was recorded as exit code 1 with `supervisor failed: owned process
  group requires a detached group-leader child`; on a busy host that happened
  to 9 of 40 `exit 7` jobs. What such a command leaves running in its group is
  still stopped.
- The fix is in `ownProcessGroup`, which now accepts a child that has exited and
  is not reaped yet. Specialist commands and Pi RPC subagents call it too and
  reported the same early exit as a failed launch; that was not reproduced
  separately.

## skill-performance-timing - 2026-12-26

- `tests/skill-performance.test.js` no longer fails on a slow or busy host. It
  timed one retrieval, which on the oldest fleet machines ranged from 120 to
  297 ms against the 250 ms budget. It now takes the fastest of five, each on a
  new boundary; the budget is unchanged.
- `docs/skill-bundle-migration.md` quotes the managed content digest as the
  fleet tooling computes it, under `LC_ALL=C`.

## animation-rigging-skills - 2026-12-26

- The managed skill catalog grows from 153 to 163 skills. Eleven skills from the
  owner's animation and rigging pack are added: `character-rigging`,
  `skin-deformation`, `character-animation`, `motion-retargeting`,
  `facial-animation`, `secondary-motion`, `mechanical-rigging`,
  `animation-styles`, `camera-and-staging`, `game-ready-characters` and
  `character-production`. They are pack material under the pack's MIT license,
  so they carry no third-party notice.
- `rigging-animation-retarget` is retired into `character-rigging`,
  `skin-deformation`, `character-animation` and `motion-retargeting`. The next
  skill install removes the installed copy. `character-rigging` keeps its Rigify
  generator and engine-profile check; its other bundled scripts are replaced by
  the new skills' own.
- Eleven existing skills name the new owners in their triggers, so prompts about
  lip sync, hair that should swing, machines, cameras for an animated scene,
  stepped animation and skinned-character export route to one skill each.
  `task-skill-router` gains an animated-character playbook.
- The pack's scripts were written on Blender 5.3 and 4.5. On the harness-pinned
  Blender 5.1.2, 22 of 27 new in-Blender tests passed on the scripts as
  received and 27 of 27 pass after five repairs:
  - A twist bone inside a limb chain (DAZ-style skeletons, Rigify deform
    chains) depended on its own child. The control rig had a dependency cycle
    and FK/IK snaps missed by 7 to 10 degrees.
  - Automatic weights gave one bone per vertex on a millimetre-sized figure and
    left 8.6 % of the vertices empty on a kilometre-sized one.
  - `bonemap.py` could not run by itself, `preview.py` needed `libx264`, and
    `gait.py` needed finger controls.
- The pack's scripts leave no `__pycache__` when run from an installed skill
  directory.
- The whole in-Blender suite scores 102 passed, 0 failed, 1 skipped of 103.
  Nothing was run on Blender 4.5, 5.2 or 5.3 and no engine import was exercised.
- All 192 pack files are recorded with digests and changes in
  `skills/research/animation-rigging-pack-provenance.json`;
  `skills/tools/check_animation_pack.py` fails on drift, on copies of a shared
  script that differ, and on files no ledger accounts for.
- The role skill-awareness roster lists 163 skills, so every role's
  `roleRevisionHash` changes; durable typed records and task graphs pinned to
  the previous revision fail closed as documented in `docs/subagents.md`.

## skip-deps-shx - 2026-12-22

- `scripts/setup-pi-fork.mjs --skip-deps` works again. It required `shx`, which
  the Pi fork no longer installs, so it always refused to run.
- Keeping replaced chunks moved from `setup-pi-fork.mjs` to the Pi fork's
  bundler, so a manual `npm run build` in the fork keeps them too. They stay in
  place during the build instead of being copied aside and restored.

## preserve-previous-chunks - 2026-12-22

- `scripts/setup-pi-fork.mjs` no longer breaks Pi sessions that are running
  during an update. The rebuild deleted the content-hashed chunks a session
  imports on demand, so its first use of a provider afterwards failed with
  `Cannot find module`. Replaced chunks now stay beside the new build's for
  14 days, also when the build fails.
  - Chunks with fixed names, such as `codemode-worker.js`, always come from the
    newest build. Running sessions use that version, as before.

## memory-capture-self-save - 2026-12-22

- Automatic project-memory captures save themselves on hosts whose only vault is
  the managed default. Session logs on three machines held 123 capture attempts:
  63 were refused as `canonical-vault-unconfirmed` and 25 as
  `source-quote-not-grounded`.
  - One explicit save now confirms a default-managed vault for every project on
    the host. Previously each project needed its own manual save first.
  - Confirmation is read when a capture runs. It was fixed at session start, so
    a session kept refusing captures after the save that should have enabled them.
  - The capture instruction asks for the fact as one short sentence in the
    message that captures it, and correctable rejections return a `hint`. Claude
    models return reply text of roughly 200 characters or more ahead of a tool
    call as a summarized thinking block, so quotes of it never matched.
  - The per-turn limit is three saves and six rejected attempts. Rejections used
    to spend the save budget.
  - A question mark reads as doubt only where it ends a sentence, so facts that
    contain code such as `${PORT:?}` are accepted.
  - Naming `memory_curator` in a request to save counts as memory-management
    intent.
- `tests/project-memory-self-save.test.js` replays the affected hosts.

## prompt-suggestions-sustaining - 2026-12-21

- Prompt suggestions aim for long-running, self-sustaining sessions instead of
  only the immediate next action.
  - The configured model and the Hermes advisory prompt ask for one complete
    prompt that authorizes continued work without waiting for further
    direction, names the objective and completion condition, and carries the
    remaining outcomes through verification. They prefer durable mechanisms
    already available to the session: a roadmap covering the whole plan,
    bounded autonomous iteration for repeated work-until-complete tasks, and
    registered background runs with monitoring for long-running jobs.
  - Deterministic local suggestions continue the whole plan from its next open
    outcome, fold an explicit reply next step into sustained continuation, and
    use categorical fallbacks that ask for the remaining work to continue to a
    verified result.
  - The prompt-suggestion README, plan-focus guidance, runtime configuration
    notes, global-patch notes and extension portfolio describe the new
    behavior.
- `tests/prompt-suggestions.test.js`, `tests/prompt-suggestion-model.test.js`,
  `tests/hermes-advisory.test.js`, `tests/plan-focus.test.js` and the
  extension-load prompt-suggestion smoke cover the new instructions and local
  prompts.

## tree-fingerprint-capture-cost - 2026-12-13

- A tree fingerprint of a directory that is not a git checkout walks up to
  10,000 files in process, about 6 s at `$HOME`. Run Deck and the managed-process
  metrics paid for it once per run or record.
  - `881c9dc`: the walk no longer aborts on a file it cannot read (EACCES, EPERM,
    ENOENT). The file is counted in `revision.unhashable` and the fingerprint is
    not gating-safe, because it did not cover that file's content. `run_deck
    status` and `finish` had failed with EACCES on the root-owned spill blocks of
    a container bind-mounted under `$HOME`.
  - `83258c4`: `run_deck status` prints a run's newest three notes after the
    terminal-evidence line, with a count of any older ones. The compact listing
    still omits notes.
  - `b222369`: `listRunSummaries` captures the tree once per listing. A 20-run
    listing at `$HOME` made 20 captures and took 137.5 s; it now makes 1 and
    takes 6.0 s.
  - `d24a822`: `managedProcessMetrics` shares one capture across its jobs, runs
    and total summaries, and makes none when no record has a fingerprint.
    `compareTreeFingerprint` is unchanged: the evidence binder renders `.current`
    from its missing-fingerprint result.
- Live check, in a session started at 20:44:23 on `d24a822` (after both module
  changes). Four `runtime_doctor harnessMetrics` calls at `/home/robert` took
  6467, 6095, 6021 and 6064 ms (the harness's `durationMs` telemetry), each close
  to the 6.0-6.1 s of one capture. Before the change the call made about 120
  captures (42 job and 18 run records with evidence, each summarized under its
  kind and again in the total), roughly 12 minutes; that figure is estimated from
  the cost of one capture, not run.
- Capture count, taken on the last call: an inotify `IN_OPEN` watch on
  `src/tree-fingerprint-worker.js`, which every capture launches. One known
  capture in a fresh process gave 1 event. The watch logged 4 events in all, and 1
  fell inside the call's window (its `generatedAt` to its telemetry end), 0.11 s
  after the call began, so the call made 1 capture. The other 3 events were the
  calibration capture and two opens 4.7 s before and 8.6 s after the call, from a
  process that was not identified.
- Limit of that count: it is attributed by time window, not by process ID. The
  watch sees launches from any process on the host that uses this checkout's
  worker, so another process capturing inside the window would be counted as the
  call's. The one-capture result also rests on the 6.06 s duration matching the
  cost of a single capture. Polling the process table for the worker is not a
  valid method: at a non-git directory the worker exits almost at once and the
  walk runs in the parent, so a 0.2 s poll caught a known capture in one sample
  and reported 0 for the live calls.
- `tests/run-deck-list-fingerprint.test.js` and
  `tests/managed-process-metrics-fingerprint.test.js` count the worker launches by
  wrapping `child_process.spawnSync`, with no timing assertions.

## fleet-retention-sweep - 2026-12-13

- `scripts/fleet-retention-sweep.sh` bounds what the fleet accumulates.
  A run is kept whole: its staging directory (`~/.pi-fleet-update-<run>`), the
  AGENTS.md backup it wrote (`~/.pi/agent/backups/fleet-update-<run>-<stamp>`),
  and the evidence directory the roll left in the checkout it ran from
  (`<repo>/.pi/fleet-update-<run>`). The newest three runs are kept and the rest
  go, so a roll is never left with a backup whose staging directory was
  removed. `--keep N` changes the bound; nothing is deleted without `--apply`.
- Every candidate is checked before the first deletion, so a refusal leaves the
  host exactly as it was: the path must be literal (no glob, no `..`), a
  directory, resolve to itself, be referenced by no live process, and inside a
  git work tree be git-ignored. Deletion uses `find -depth -delete` and is
  verified absent.
- At the default bound of three runs a host settles at six directories once the
  retained runs each hold both members: three staging directories and three
  AGENTS.md backups. Five was only reachable while one retained run was
  backup-only. The count is reported (`BEFORE dirs=` / `AFTER dirs=`), never
  asserted, so a fresh host and a settled one are both handled correctly.
- First application, after the `b709e9e` roll: 20 directories removed across
  the ten hosts — the oldest run on each, `20261210-fleet` (and
  `20261210-doofusrick` on the production host) — 16,744 KB freed. A dry re-run
  on every host reported `KEPT=5 REMOVED=0`, and no AGENTS.md, script, cron,
  systemd or pi-dash configuration referenced the removed runs.
- The `.pi/fleet-update-<run>` evidence directory is the fleet log. Each roll
  writes `targets.json`, `summary.json`, `summary.tsv`, `RESULT.md`, the staged
  AGENTS.md and bundles, and per-host preflight, update and verify logs there;
  the retention sweep treats that directory as a member of its run, so the
  newest three roll records survive on the machine that drives the fleet. The
  sweep's own summary is recorded beside them in `retention-sweep.md`.
- `tests/fleet-retention-sweep.test.js` drives the script against a fixture home
  and a fixture checkout holding its own copy of the script: a dry run deletes
  nothing, `--apply` keeps the newest runs whole across both locations,
  `--keep` bounds the number, evidence directories git does not ignore stop the
  sweep, and a symlinked or live-referenced candidate stops it with nothing
  deleted.

## swarm-end-to-end - 2026-12-11

- `tests/swarm-e2e-real-rpc.test.js` drives the `/swarm <task>` editing run
  through the real adapter, subagent service, `pi --mode rpc` children and
  role sidecar against a scripted OpenAI-compatible stub model
  (`tests/fixtures/swarm-e2e/stub-model-server.js`), and asserts the
  candidate is applied and tested. The run shapes live in
  `src/swarm-run-templates.js`; `/swarm` creates runs only from them.
- A workspace capture no longer misses an edit. It copied the workspace index
  to a file with a fresh time, which defeats Git's racy-clean check, so a
  same-size rewrite in the second the baseline was checked out was staged as
  unchanged and the member failed with `SUBAGENT_EMPTY_PATCH`. The copy keeps
  the index's time.
- Nested Pi runtime state (`src/.pi/ast-refactor/...`, for example) is no
  longer seeded into workspaces or hashed into the parent fingerprint. The
  harness's `info/exclude` block is now `**/.pi/*`, migrated in place from the
  earlier `.pi/` or `.pi/*` line; a tool writing nested state mid-run no longer
  makes the apply fail with `SUBAGENT_PATCH_STALE_PARENT`.
- A model provider outage no longer fails a swarm run. A failed model request
  now keeps the provider's message instead of "Pi RPC terminal assistant
  reported an error", classified as unreachable, limit or error. A role child
  rides out an unreachable endpoint for about a minute inside its attempt. An
  attempt that still fails on an unreachable or limited provider blocks the
  run (`recovery-provider-unavailable:<class>:<model>`) without counting
  against `maxAttemptRetries`; the run probes the provider with backoff
  (`PI_SWARM_PROVIDER_BACKOFF_MS`, default 30 s, up to 10 minutes) and resumes
  itself once it answers. Other model errors are retried after the same
  backoff. The quota block that nothing could clear is gone.
- `/swarm <task>` and `/swarm readonly <task>` probe each member's model
  endpoint first and refuse to create a run when one is unreachable, naming the
  endpoint and the `PI_ROLE_MODEL_*` variable to change.
- A swarm member that yielded `blocked_dependency` (typically the verifier,
  woken by a teammate's post before there was a candidate to verify) now
  resumes with its task once that task's prerequisites settle. Before, it
  stayed blocked and the run stalled with a ready task and a built candidate;
  found by the live Play2Train canary.
- A model response that ends before its finish reason ("Stream ended without
  finish_reason", as when the connection to the provider closes mid-response)
  is now an unreachable provider: the member continues within its attempt and,
  if the provider stays down, the run blocks and resumes instead of counting a
  member failure. Found by the live outage canary.
- A settled or cancelled swarm run now removes the checkouts of the member and
  candidate workspaces it leased, keeping each workspace's lease, capture and
  patch for diagnosis. Workspaces of earlier runs are not touched.
- A swarm verifier's failed verdict that finds the plan itself wrong now goes
  back to the lead instead of the coder. Every verifier finding names a
  `scope`, `plan` or `implementation`, which the child and the parent both
  require. A plan finding revises `task_plan` with the verdict; the lead sees
  its previous plan and submits a revised one, and the coder then implements
  the revised plan from its previous patch, told why the plan changed. Plan
  rounds count toward `maxAutoCorrections`, so an infeasible plan ends at
  `verification-failed` instead of spending every round on coder fixes that
  cannot pass.
- An editing `/swarm <task>` run now owns a Git worktree,
  `.worktrees/swarm-<id>` on branch `swarm/<slug>-<id>` from the session
  checkout's HEAD. Its members work from it, and the run applies and tests its
  verified candidate there; the session checkout is never written, so editing
  it during a run no longer makes the apply stale, and the run's builds no
  longer use its `build/`. The result stays uncommitted on the run branch for
  review. The `/swarm` reply names the worktree, the branch and how many
  uncommitted session paths it does not include. Applying to the session
  checkout is gone: an editing run created before this change blocks with
  `SWARM_RUN_WORKTREE_MISSING`.
- A coder whose attempt failed before it changed anything no longer crashes the
  run's pump with `SWARM_PATCH_SIZE_INVALID`: an empty workspace proposes no
  patch.

## swarm-verifier-submission-and-posts - 2026-12-11

- A swarm candidate verifier can submit its verdict again. The role sidecar
  built its submission from its own copy of the public field list, which
  dropped `verification.testCommands`, so every verdict failed with
  `$.verification.testCommands missing required property`. The sidecar now
  uses the parent's `normalizePublicSubmission`, which also owns the
  `not-run`/`not-checked`/`unverified` to `unchecked` status aliasing.
- Member posts addressed by bare handle (`lead`, as the board shows it) reach
  the board. Recipient resolution accepted only `@lead` or a member id, so the
  parent quarantined such posts after the attempt while the child had been
  told they were queued. Handles now resolve with or without `@`, and
  `swarm_post` checks the body and resolves recipients against the roster now
  carried in the delivery packet, so an unknown recipient fails the call.

## swarm-apply-and-test - 2026-12-11

- An editing `/swarm <task>` run now applies its verified candidate to the
  parent tree itself and runs the verifier's test commands there. The
  patch-reviewer must name them in `verification.testCommands` (1-16 shell
  commands from the repository root); a pass without them is `not-run`.
- The policy enforcer decides every changed path as a write and every test
  command as a `bash` call before anything is applied; a refusal blocks the
  run, and `/swarm resume` applies again after `/policy-approve`.
- The verified patch service runs the commands as its post-apply check, each
  bounded by `testCommandTimeoutMs` (default 1 hour,
  `PI_SWARM_TEST_TIMEOUT_MS`), and rolls the parent back when one fails. The
  failing command and its output tail go back to the coder like a failed
  verdict, within `maxAutoCorrections`. Test commands may write only
  Git-ignored paths: any other change to the tree also rolls the candidate
  back.
- Runs settle `applied-and-tested`, `post-apply-tests-failed` or
  `apply-failed` (stale parent, a command that could not start, a rollback
  conflict) instead of `verified-proposal-not-applied`. Each application is
  journaled with per-command receipts, shown by `/swarm candidate`. A cancel
  or a closing session stops the tests, waits for the rollback and the
  application is retried when the run continues.
- `/swarm apply` and the adapter's `previewCandidate`/`applyCandidate` are
  removed, and a settled run can no longer be reopened by a correction. The
  service descriptor reports `mutationApply: "after-verification"`.

## swarm-autonomous-collaboration - 2026-12-10

- `/swarm <task>` plans, implements and verifies in one run: a read-only
  `lead` registers a `roadmapPlan`, the `coder` receives it as its task input
  and implements every milestone, and the `verifier` checks the candidate
  against the same plan. A producer task may now depend on read-only evidence
  tasks; producer-on-producer dependencies stay refused.
- A failed verdict goes back to the coder: the verifier's summary, findings
  and checks arrive as a `correction_request` from the verifier, the coder's
  next workspace starts from its own previous patch, and the rebuilt candidate
  is verified again, up to `maxAutoCorrections` (default 3) rounds; past that
  the run settles `verification-failed`.
- A failed attempt is retried up to `maxAttemptRetries` (default 2), each
  retry told the failure code and message; once exhausted, the run settles
  `failed` (`task-failed`) instead of staying `running` with nothing to drive
  it. Runs journaled before these limits replay with them at zero.
- The patch-reviewer may build and test with `bash` in its isolated candidate
  workspace; a pass from a workspace that no longer holds exactly the
  candidate is recorded as `not-run`.
- Members are told who their peers are and how to ask: a `needs_input`
  question keeps the task open until an answer arrives, and an unanswered
  question resumes the asker once nothing else can run.
- A failed roadmap reconciliation (for example after the parent edited the
  bound roadmap) is recorded as `roadmapReconciliation` and no longer turns a
  verified run into `failed`.

## google-ai-ultra - 2026-12-10

- multi-login treats a used-up Google AI Ultra plan allowance as an account
  failure (Google's "reached your monthly … allowance" and Pi's "Monthly Google
  AI Ultra allowance reached"), so a session on GatPi's `google-ai-ultra`
  provider moves down the priority list, for example to the same model on
  `google-antigravity-acp`. The plan's one-minute burst limit and a model
  outside the plan stay on the selected model.
- `docs/google-antigravity.md` names `google-ai-ultra` as the preferred path
  for Gemini 4 models, keeps the ACP provider as the allowed Antigravity
  integration and fallback, and records Google's statement that reusing an
  Antigravity OAuth token outside the official runtime (the opt-in
  `google-antigravity` provider) violates the Antigravity terms.

## role-submit-validation-parity - 2026-12-10

- A role child's `submit_role_result` validates its result envelope with the
  parent's validator (`validateRoleResultEnvelope`), so anything the parent
  would reject is rejected while the child can still correct and resubmit
  it. The sidecar checked only a copied subset, and a swarm patch-reviewer's
  passing review whose dossier claim cited evidence IDs absent from
  `dossier.evidenceRefs` was accepted by the child and then rejected by
  `verifyDossier` in the parent, ending the member with
  `SUBAGENT_INVALID_RESULT`. The sidecar's copied completion-policy, roadmap
  and size checks are removed; the size error with its overrun now comes from
  `validateRoleSubmission`, and `roleResultChars` is removed.
- `verifyDossier` names each missing ID and the dossier list it must come
  from, for example `dangling-evidenceIds:C1 (E3, E4 not in
  dossier.evidenceRefs)`, so one correction can fix every link.

## swarm-unbound-launch-context - 2026-12-09

- A swarm run carried over a Pi restart no longer fails a member when an
  operation wakes it before the new session has bound a launch context. The
  restarted adapter starts with no per-run contexts, and only `create`,
  `drive`, `step` and `reconcile` bound one, so an `assign`, `post`,
  `approve_plan`, `/swarm message`, `/swarm resume` or pi-dash control woke
  the member from a background pump that launched it without the tool-rpc
  execution mode; the child was refused as `SUBAGENT_EXECUTION_MODE_INVALID`
  before any model call and the member failed. The pump now reserves no
  attempt while the executor has no launch context for the run
  (`launchReady`) and settles quiescent as `launch-context-unbound`, leaving
  the member runnable for the next bound drive. `swarm_orchestrate`
  `post`/`assign`/`propose_plan`/`approve_plan` and `/swarm message`/`resume`
  bind the current session's context first, so they launch at once.

## swarm-result-cap-readmit - 2026-12-09

- An unbudgeted role child is held at submission to the result-size bound the
  parent enforces. With `budget: null` the sidecar accepted a
  `submit_role_result` of up to 131,072 characters and never stated a bound,
  while the parent validated the same result against 12,000 characters, so a
  swarm verifier's finished 17,642-character review ended the member with
  `SUBAGENT_INVALID_RESULT`. `roleResultCharLimit` in
  `src/role-result-schemas.js` is now the one bound for both sides, every
  sidecar prompt states it, and the sidecar measures the result envelope as
  the parent does (`roleResultChars`), so an oversized result is rejected
  while the child can still shorten and resubmit it.
- An operator assignment or revision of a task re-admits its owner when that
  member's last attempt failed. A failed task with no dependents stayed open
  for operator correction, but its failed owner was never scheduled again, so
  the correction sat pending. A retired member stays retired, and a system
  revision does not re-admit a failed member.

## swarm-list-recency - 2026-12-09

- `SwarmService.list` (and so `swarm_orchestrate list`, `/swarm doctor`, the
  Fleet publisher's startup seed and every `/swarm` command that picks the
  latest run) keeps the most recently created runs. It bounded the list by
  sorting the random run ids, so it kept an arbitrary subset and could hide
  the newest run or name an older one as the latest. Runs are now ordered by
  their manifest `createdAt`, oldest first, so the last row is the newest; a
  directory without a manifest is not listed.

## swarm-unbudgeted-members - 2026-12-09

- Swarm members are unbudgeted. A member attempt launches with a
  `budget: null` contract, so no model-call, tool-call, step, wall-clock or
  queue-wait limit, and no role-sidecar submission phase, closes it before it
  submits or fails. The executor awaits the member's settlement through the
  new `SubagentService.awaitSubagent` instead of a wait capped at nine minutes.
- Swarm runs have no deadline and no cap on activations, attempts per member,
  posts or correction rounds. `PI_SWARM_WALL_CLOCK_MS`,
  `PI_SWARM_MAX_ACTIVATIONS`, `PI_SWARM_MAX_ATTEMPTS_PER_MEMBER`,
  `PI_SWARM_MAX_POSTS` and `PI_SWARM_MAX_CORRECTIONS` are removed, and a
  per-run override naming one is refused as `SWARM_LIMIT_UNKNOWN`. The
  `deadline-exceeded` and `stale-lease` watchdog findings, `SWARM_POST_BUDGET`
  and the `correction-cap-exceeded` block are gone.
- The swarm projection and published run view drop `budgets` and
  `deadlineAt`; usage is reported through `counts`.

## acp-discovery-cwd - 2026-12-09

- Antigravity ACP model discovery no longer writes into the project. The
  lookup started the ACP server and opened its catalog session in
  `process.cwd()`, where the server provisions
  `skills/system/run-workflow/SKILL.md`. Every Pi process that loads
  multi-login, including every subagent child, could leave that file in its
  cwd, and an editing swarm captured it into its candidate and applied it. The
  lookup now runs in `antigravity-acp/model-discovery` beside the server's own
  state (`GEMINI_HOME`, default `~/.gemini`), created `0700`.

## swarm-default-edit - 2026-12-09

- `/swarm <task>` creates an editing run: a `coder` changes whichever
  repository files the task needs in an isolated Git workspace and a
  `patch-reviewer` verifies the one candidate. The parent tree changes only
  through `/swarm apply`, where the policy enforcer authorizes every changed
  path as it does a session's own write. The `mutation` subcommand is gone.
- `/swarm readonly <task>` creates the researcher+worker analysis run whose
  members cannot change files.
- `PI_SWARM_MUTATION` is removed: editing needs no environment opt-in. A run
  that does not select editing is read-only and refuses a mutation-capable
  member with `SWARM_READ_ONLY_MUTATING_MEMBER`, naming the members.
- The published swarm run view carries the candidate digest (`candidate`) and
  whether it was applied (`applied`), so Fleet can name what `/swarm apply`
  needs.
- Swarm workspaces use the new `unrestricted` path policy: `.pi/` source and
  secret-named files are seeded, captured, built into the candidate and
  applied like any other path, with the policy enforcer deciding each one at
  `/swarm apply`. Ordinary subagent workspaces stay `protected`. Leases and
  captures record `pathPolicy`; a patch service takes its policy from its
  caller and refuses a capture taken under another one
  (`SUBAGENT_PATCH_PATH_POLICY`), and a seed must share its workspace's policy
  (`SUBAGENT_WORKSPACE_SEED_PATH_POLICY`). Git itself never stages or applies
  `.git` paths, so no workspace patch changes Git metadata.
- A swarm member's role sidecar now receives its workspace path policy
  (`PI_ROLE_WORKSPACE_PATH_POLICY`): in an unrestricted isolated workspace its
  read, edit, write and listing tools reach `.pi/` source, which the sidecar
  previously refused even though the workspace transferred it. `.git` stays
  refused. `unrestricted` requires an isolated workspace
  (`SUBAGENT_PATH_POLICY_REQUIRES_ISOLATION`), so shared-readonly swarm members
  stay `protected` in the parent tree.
- Fix: a single-producer editing run's verifier could not start ("cyclic
  patch ancestry"). The composite candidate is then byte-identical to the
  producer's patch, and its capture listed its own hash as an ancestor. A
  capture no longer lists its own patch hash in `includedPatchHashes`.
- The swarm's excluded-path warnings are removed: an unrestricted workspace
  excludes nothing, so `/swarm apply` prints the receipt only.
- The harness ignores Pi runtime state as `.pi/*` instead of `.pi/` in the
  shared `info/exclude`, and rewrites its own earlier `.pi/` line. Excluding
  the directory hid tracked `.pi/` source that a repository's `.gitignore`
  re-includes, such as a new extension file, from Git and from workspace
  captures.

## swarm-dependency-handoff - 2026-12-08

- A dependent swarm task receives the newest evidence packet of each settled
  prerequisite as activation input: in its task text (summary, plan
  milestones, findings) and in full through `swarm_inbox` (`inputs`). The
  handoff no longer depends on the prerequisite member posting before its
  budget closes. Each attempt records the `inputArtifactIds` it received.
- Evidence packets keep the submitted `roadmapPlan` and `findings`;
  `/swarm artifacts` and `swarm_orchestrate artifacts` with `includeBodies`
  return each artifact's registered body.
- A verification that did not run leaves its artifact `unverified`; only a
  `failed` verdict marks it `rejected`.
- `/swarm <task>` is described and composed as a read-only analysis run: the
  lead submits a plan as `roadmapPlan`, and the worker checks it and turns it
  into file-level change steps (`task_refine`) instead of being asked to
  execute changes it cannot make. `/swarm mutation <task>` implements changes.
- A role child is told its result-size bound (`maxResultChars`) in its budget
  instruction and in both submission-phase notices. A live swarm lead wrote a
  ~25k-character plan against a 12k bound and learned the limit only on its
  last reserved call, after a schema error had used the first. An oversized
  result also reports its serialized size and the overrun.
- A failed swarm attempt records its reason as the error code string instead
  of a serialized Error object, so the member status and Fleet show a code.

## swarm-policy-authority - 2026-12-08

- `/swarm mutation <task>` no longer takes `--paths`: swarm tasks have no
  owned-path whitelist, so a coder may change any repository file. Two
  producers in one run still may not change the same path.
- `/swarm apply` puts every changed path to the policy enforcer as a write to
  the parent, with the project policy file, approval store and shared
  `/policy-mode`. Any refusal applies nothing and names the `/policy-approve`
  keys.
- Workspace capture leaves a change to a `.git/`, `.pi/` or secret-named path
  out of the patch instead of failing the whole capture, and records it with
  its reason in `excludedPaths`. Subagent workspace diagnostics name those
  paths, a producer that changed only excluded paths says so, and `/swarm
  apply` prints one warning per excluded path.

## run-monitor-persistent-alerts - 2026-12-04

- Matched and settled `run_monitor` edges are now posted with `pi.sendMessage`
  as a displayed `run-monitor-alert` custom message with `triggerTurn: false`,
  after the script check. The alert stays in the transcript instead of an info
  status line that the next status replaced, and it is in the model's context
  from its next LLM call. It still sends no user message and starts no turn.
- Background timers, session restore and slash commands post the alert; a
  command that posts it does not also notify it. `run_monitor` tool results
  post none because the result already reaches the model. Timeout and error
  edges stay warning notifications. Print mode also prints the alert line.
- Edge telemetry, managed-process settlement records and script checks are
  unchanged. `tests/run-monitor-extension.test.js` covers alert delivery,
  options, observers, telemetry, timeouts, script failures and stale sessions.

## memory-gates-accrue - 2026-12-04

- Every memory rollout gate (M0–M5) now accrues from ordinary sessions with no
  manual command. Gate evidence moves from session-trace replay (rotated
  segments were skipped and files capped at 20k rows) to a bounded per-project
  gate log, `.pi/project-memory/gate-events.jsonl`, carrying hashes, counts and
  reason codes only.
- `D` reads a suite record `npm run check` writes to
  `~/.pi/agent/memory-rollout/suite-records/`, keyed by the memory
  implementation revision and never expiring; `B` writes each project's privacy
  baseline on its first complete scan and audits record writes in-process.
- The requested stage is a ceiling: consent grants M1 and each project climbs
  as its own predicates pass. The shipped posture is an M5 ceiling with
  consent and no pre-M2 recall injection. Capture no longer requires
  `PI_PROJECT_MEMORY_AUTOMATIC`, so saves, capture agreement and automatic-save
  precision accrue at M1.
- Quality is outcome-based: a save is good unless later superseded or
  contradicted (`entryId`/`contestedEntryIds` on decisions). R drops its
  unobservable citation bar for a hits minimum and entry-id staleness; SD is
  capture acceptance; C compares previews of the same input. Day minimums are
  7 distinct days in the 14-day window.
- A predicate short of samples is `accruing` and holds the stage; only a fail
  or invalid evidence demotes, after two consecutive evaluations.
- Removed: shadow proposals, trace gate-payload retention, `recordWriteAudit`,
  `record-full-suite.js`, `memory-evidence-window.js`, `memory-readiness.js`,
  `memory-diagnostics-summary.js`, `check-memory-evidence.mjs`,
  `soak-memory-telemetry.js` and `PI_MEMORY_EVIDENCE_STRICT`.
  `memory-evidence-status.js` renders the runtime evaluation read-only.
- `programName()` splits a command with the target platform's separators, so
  `tests/windows-paths.test.js` passes on Linux again.

## subagent-field-reliability - 2026-12-04

Driven by 1,107 subagent records collected from 10 hosts. After the
role-model provider fix, coder runs succeeded 6 of 9 times, against 23 of 98
before it.

- The role sidecar no longer withdraws inspection tools when the submission
  phase starts. Pi rejected each call to a withdrawn tool as "Tool X not found"
  before the sidecar's gate ran, so all 7 post-fix budget aborts (2 coder, 5
  researcher) spent their reserved calls on inspection and never submitted.
  Tools now stay active and are blocked with the explicit "inspection budget is
  closed" reason. A hidden `role-submission-phase` message tells the child to
  submit and continues once after a text-only response, bounded by the
  model-call budget. The child's system prompt also states its exact model and
  tool budget and the submission turn. `tests/extension-load.test.js` drives the
  real hooks.
- Effort follows the operator's task classes: low for simple chat, formatting
  and file summaries; medium for ordinary coding and straightforward
  explanations; high for complex refactoring, algorithms and proofs; xhigh for
  difficult research and verification.
  - Role defaults: researcher, reviewer, patch-reviewer (newly pinned) and
    evidence-auditor use `xhigh`; planner and refactorer `high`; coder (was
    `high`) and benchmark `medium`; worker and verifier `low`.
  - `create_subagent effort=` overrides the role default per launch and wins
    over the role environment pins.
  - A level the resolved model does not support is clamped as Pi clamps it and
    recorded as `requestedThinkingLevel`. Previously the launch failed closed.
    On the current `DeepSeek-V4.1-Flash-1017` entry, which has no
    `thinkingLevelMap`, `xhigh` runs as `high`.
- Wall-clock budgets scale with effective effort: at least `maxModelCalls` ×
  30/60/90/150 s for low/medium/high/xhigh, with the contract value as a floor.
  Medium and high keep at least 1.4× headroom over the slowest measured runs.
- Preflight and launch report a worst-case `queue` estimate and degrade with
  `queue-wait-may-exceed-budget` when queued children could time out.
  Researchers were timing out in a 180 s queue behind children with 300 s
  budgets. The queue-timeout error now names the busy slots.
- `create_subagent worktree=` bases a child on a project worktree. Isolated
  workspaces fork from it, and patch preview and apply target it. The patch path
  had never been usable from a worktree session because workspaces always forked
  from the session checkout.
- Failed and timed-out children keep the answering model, its thinking level
  and their streamed token usage.
- `role-run` `runtimeSourceHash` hashes the harness checkout, not the session
  project. It was the empty-input hash in every non-harness project.
- `create_subagent operation=preflight` without a task returns role-level
  guidance instead of an error.
- `code` and `implementer` resolve to `coder`.
- Verified with `tests/subagent-launch-policy.test.js` (new), the role, subagent,
  topology and extension-load suites, `npm run lint`, `npm run typecheck` and
  `npm run check`. `npm run check` ran 361 test files with one failure,
  `tests/windows-paths.test.js`, which fails the same way on main `7c3ad07`.

## blender-skills-integration - 2026-11-23

- Integrated [EL4CTEO/blender-skills](https://github.com/EL4CTEO/blender-skills)
  (commit `1a1cc6c`, release 1.3.3, MIT) into the Skill Foundry pack. The catalog
  grows from 139 to 153 skills: 14 new 3D asset-pipeline skills
  (`3d-asset-quality-gate`, `retopology-uv-unwrap`, `texture-map-baking`,
  `realtime-asset-optimization`, `game-engine-asset-export`,
  `facial-blendshape-rigging`, `character-garment-fitting`, `hair-groom-cards`,
  `stylized-npr-rendering`, `environment-terrain-scatter`,
  `atmosphere-weather-lighting`, `physics-simulation-baking`,
  `blender-extension-development`, `camera-tracking-matchmove`) and 7 revised
  supplied skills (`procedural-3d-blender`, `3d-modeling-topology`,
  `pbr-material-lookdev`, `lighting-render-optimization`,
  `rigging-animation-retarget`, `blender-cinematic-video-pipeline`,
  `task-skill-router`). The other 132 entrypoints are byte-unchanged.
- Entrypoints stay generated from `skills/catalog.json` and are original.
  Upstream skill bodies are kept as reference guides, and 42 Blender scripts, a
  shared helper, an extension template and the in-Blender tests are bundled:
  137 files, each recorded with upstream path, digests and changes in
  `skills/research/blender-skills-provenance.json`. Every affected skill
  directory carries `THIRD_PARTY_NOTICES.md`. `skills/tools/check_blender_bundle.py`
  fails on drift between files, ledger and notices.
- Upstream targets Blender 5.2+. On the harness-pinned Blender 5.1.2 its
  unmodified suite scored 68 passed, 11 failed; with the compatibility changes
  in this tree it scores 79 passed, 0 failed, 1 skipped of 80 (one original test
  added; the skipped test needs a 5.2 asset file). The measured boundary is
  `skills/skills/procedural-3d-blender/references/version-compatibility.md`.
  Nothing was run on Blender 5.2 or 5.3 and no engine import was exercised.
- `skills/skills/procedural-3d-blender/scripts/build_product_stage.py`, the pack's
  own demo, rendered Blender's default startup cube over its stage. It now hides
  unrelated objects during the render only, and finds its shader node by type.
- The supplied-pack parity recorded for 3.0 now holds for 124 of the 131
  supplied entrypoints and 126 of their evaluation suites; the seven revised
  skills differ from the supplied pack by design.
- `src/skill-awareness.js` lists `3d-asset-quality-gate` and
  `game-engine-asset-export` for the `3d-modeler` role and
  `3d-asset-quality-gate` for `3d-critic`. The role skill-awareness roster now
  lists 153 skills, so every role's `roleRevisionHash` changes; durable typed
  records and task graphs pinned to the previous revision fail closed as
  documented in `docs/subagents.md`.
- Verified with `skills/tools/validate_skills.py` (153 skills), the 32 offline
  pack tests, the opt-in native Blender suite, and `generic-agent-skills`,
  `install-agent-skills`, `agent-skills-pi-load`, `skill-awareness`,
  `role-consumer-contracts`, `role-contract-revision` and `fleet-skill-gate`.
  Installed on this machine to `~/.agents/skills` and `~/.claude/skills` (153
  managed skills each, digest-equal to the source) from the task branch with
  `--no-check`; `scripts/check-all.sh` was not run.

## skills-pack-3.0 - 2026-11-18

- Replaced the Skill Foundry payload in `skills/` with the supplied 2026-11-18
  pack (Skill Foundry 3.0): 10 new motion, isometric, shader, Blender and
  kinematics skills, 23 revised skills and 98 unchanged supplied entrypoints,
  for 139 managed skills (131 supplied + the 8 local restorations, which are
  byte-unchanged).
- `skills/catalog.json` now holds the 131 supplied entries verbatim followed by
  the eight local entries. The local `routing_tests` catalog field is gone:
  `skills/tools/regenerate.py` applies the pack's own `routing_examples`
  per-id prompt overrides, which yield the same evaluation bytes. The generator
  also adopts the pack's markdown-link `refs` rendering and trailing-period
  normalization for `special_rules`, which retires two deviations disclosed for
  2.0; 22 otherwise unchanged entrypoints change only in those lines.
- `skills/tools/validate_skills.py` gains the pack's `routing_examples`,
  `special_rules` and `domain_tests` checks. Authoring-side files the 2.0 ZIP
  omitted are now present (`tools/check_evidence_ledger.py`,
  `tools/verify_release.py`, `standards/evidence-authorship.md`,
  `standards/claim-ledger-schema.json`, the REA research notes) with their
  offline tests; `tools/audit_repositories.py`, `research/repository-review.md`
  and `source-audit/STATUS.md` move from their 2026-10-24 text to the supplied
  19-source versions.
- Every generated `SKILL.md` for a supplied skill equals the supplied body apart
  from the trigger-only description and the **Harness delegation** section; all
  131 supplied evaluation suites are byte-equal. Remaining deviations (the SEO
  helper fix, the omitted `RELEASE_FILES.json`, adapted pack documents) are
  recorded in `docs/skill-bundle-migration.md`.
- The role skill-awareness roster now lists 139 skills, so every role's
  `roleRevisionHash` changes; durable typed records and task graphs pinned to the
  previous revision fail closed as documented in `docs/subagents.md`.
- Verified with `skills/tools/validate_skills.py` (139 skills), the 28 offline
  pack tests, and `generic-agent-skills`, `install-agent-skills`,
  `agent-skills-pi-load`, `skill-awareness`, `role-consumer-contracts` and
  `fleet-skill-gate`; installed on this machine to `~/.agents/skills` and
  `~/.claude/skills` (139 managed skills each, digest-equal to the source).

## provider-derived-role-models - 2026-11-18

- Role model pins in `config/harness-defaults.env` are now provider-neutral model
  ids (`DeepSeek-V4.1-Flash-1017`) instead of `local/DeepSeek-V4.1-Flash-1017`.
  `local` was only a placeholder that an operator had to define in
  `~/.pi/agent/models.json`; hosts without it failed every delegation at launch
  with `Model "local/DeepSeek-V4.1-Flash-1017" not found` and zero model calls,
  before any provider request.
- `src/subagents.js` `rpcArgs()` now resolves the pinned model against the
  session's configured providers. A provider-qualified pin keeps its provider
  only when that provider is configured and offers the model; otherwise the same
  model id is taken from a configured provider, preferring the parent's
  provider; an unavailable id falls back to the parent's resolved model. The
  resolved model is what `--model`, `PI_ROLE_EXPECTED_MODEL` and provenance
  report, so the child's effective-profile check still matches. The reasoning
  runtime supplies the configured set from `ctx.modelRegistry` through the
  subagent/topology inference context.
- `DEFAULT_DELEGATE_MODEL` in `src/role-contracts.js` and the worker shadow
  canary pin now use the same provider-neutral id. Provenance records
  `derived` when the provider was resolved from the configured set and
  `inherit` when the parent model was used. Changing the model matrix
  invalidates prior runtime-fingerprinted benchmark and field evidence.
- Verified with the new `role-model-derivation` test, `role-reasoning-policy`,
  `role-router`, `harness-environment`, `worker-recommendation-dry-run`, the
  subagent/topology TUI checks, `npm run lint` and `npm run typecheck`.

## lazy-global-skills - 2026-11-17

- `skill-lazy` stops advertising user-scope skill descriptions in the startup
prompt. Project-scope skills keep their full entries; the global catalog becomes
a `<global_skills>` index of 129 names grouped by skill directory with the
`<dir>/<name>/SKILL.md` read path. `disable-model-invocation` skills stay
unadvertised, `/skill-catalog` prints the index (including before the first
turn), and `PI_SKILL_LAZY=0` restores the full catalog.
- **Outcome:** System prompt sections dropped from 85,035 to 25,050 chars; the
skills section is 0 chars and the lazy index is 3,576 chars for 129 names; the
15 tool schemas are unchanged at 19,511 chars. Fixed prefix fell from 28,554 to
11,140 estimated tokens. A fresh session's model located `change-verify` from
the index and read its SKILL.md body, and `/skill-catalog` printed the index in
a fresh session.
- Verified with `skill-lazy`, `extension-load`, `extension-portfolio`,
`harness-awareness`, `tool-surface-router`, `codemode`, `npm run lint`, and
`npm run typecheck`.

## delegation-model-and-tool-aliases - 2026-11-05

- Delegation resolves to `local/DeepSeek-V4.1-Flash-1017` instead of
`openai-codex/gpt-6-astra`: `DEFAULT_DELEGATE_MODEL`, the canonical
`PI_ROLE_MODEL_*` pins, and the worker shadow canary profile. Role children
launch with a fixed model and deliberately do not fail over, so an exhausted
Codex quota blocked every delegation while the parent session kept working on a
different provider. Planner, reviewer, coder, refactorer and evidence-auditor
move from `xhigh` to `high`: the delegate model does not declare `xhigh`, and a
pin above the supported range fails closed before the provider call.
Researcher/benchmark stay at `medium`, worker/verifier at `low`. Changing the
model matrix invalidates runtime-fingerprinted benchmark and field evidence.
Role children still load only the approved provider registration and the role
sidecar, so child requests to a queued provider bypass the shared `pi-queue`
Redis slot.
- `create_subagent` accepts case, snake_case, and kebab-case operation variants
plus `queue` (launch), `inspect`/`trace` (get), and `mergePolicy: "manual"`
(none) through the shared `normalizeOperation` helper instead of a literal-only
enum. Invalid values still fail with the supported list. Recent session audits
showed about 15 calls rejected by the enum before any subagent work happened.
- `tests/subagent-tool-source.test.js` asserts the alias normalization, and the
role-inference tests derive the canonical delegate model from
`DEFAULT_DELEGATE_MODEL` instead of duplicating the provider string.
- `docs/subagents.md` now records the inference precedence chain (environment
override, then the role contract, then the parent session for explicit
`inherit`) and the canonical role profile table, including specialist roles
that inherit the parent profile and the 3d-modeler effort pin.
`docs/multi-agent-topologies.md` links to that section instead of duplicating
the table.

## run-monitor-script-checks - 2026-11-01

- `run_monitor` terminal edges now run `scripts/run-monitor-check.js` instead of queuing a `pi.sendUserMessage` wake-up. The script samples active monitors, probes terminal `bg_run`/`run_deck` targets, and persists bounded target evidence as `scriptCheck`; it never reads full logs, sends messages, or starts model turns. The checker is also runnable directly (including `--watch`) for cron or shell use.
- Removed the persisted `wake` claim, first-claim-wins duplicate settlement logic, headless/automation-loop wake skips, and `formatMonitorWake`. Background timers, session restore, slash commands, tool results, and headless sessions now show the script probe inline. `tests/run-monitor.test.js`, `tests/run-monitor-extension.test.js`, and the new `tests/run-monitor-check-script.test.js` cover the script path and assert that no user message is sent.

## apply-large-asset-patch - 2026-10-30

- Applying an accepted asset patch no longer aborts with
`SUBAGENT_PATCH_RECOVERY_BUDGET` when the patch is larger than the parent's
recovery budget. The budget bounds durable recovery data — backups of paths that
already exist plus the journal — but the post-apply snapshot reused it as a read
limit for the files the patch had just written. An add-only patch backs nothing
up, so in a small repository the budget stayed far below a multi-megabyte GLB:
the files were written and then flagged `reconciliation-required` instead of
completing, with the run task blocked and no application receipts. The snapshot
is now bounded by the captured path bytes, so the application completes, re-runs
the required criteria on the parent tree and records application receipts.
Overwriting an existing file still requires a budget that can hold its backup,
and a parent that changed underneath the patch still rolls back or is preserved
for reconciliation.
- `tests/subagent-patch-transfer.test.js` covers both sides: an add-only 512 KiB
patch applies under a 64 KiB recovery budget and journals `status: "applied"`
with no backup for the new path, while overwriting an existing 512 KiB file under
the same budget still fails with `SUBAGENT_PATCH_RECOVERY_BUDGET` and leaves the
parent byte-for-byte unchanged.

## measured-asset-acceptance - 2026-10-30

- `3d-modeler` tasks may declare `acceptanceMode: "measured"`. Measured acceptance
replaces the `3d-critic` contact-sheet verdict with the pinned executable checkers
that read the exported artifact; the native asset checker stays bound for the
runtime, unit/axis round-trip and budgets, and the independent `patch-reviewer`
still runs. Preflight rejects the mode unless a required criterion is bound to a
non-`blender-asset` verifier (`measured-acceptance-needs-measured-checker`), and any
mode value other than `"measured"` is `TASK_ACCEPTANCE_MODE_INVALID`. Receipts from
measured tasks carry no `visualReview`, so the two acceptance paths stay
distinguishable in retained evidence. Refinement, attempt, resume and correction
semantics are unchanged.
- The critic packet now carries `previewCoverage` from the native checker receipt.
`0c5ccf4` made the fixture assert that the rendered views frame the subject but
never sent the measurement to the critic, so `tests/specialist-blender.test.js`
failed with `visual-critic-execution-failed` before this change.
- `acceptanceMode` is restricted to the `3d-modeler` role
(`TASK_ACCEPTANCE_MODE_UNSUPPORTED` elsewhere) and the mode's preflight requirement
counts only registered non-`blender-asset` verifiers, so an unregistered verifier id
cannot satisfy it. `specialist_tasks context` reports the mode vocabulary under
`execution.assetAcceptance`.
- `tests/specialist-blender.test.js` gains four measured negatives, including the
unavailable-checker paths: an unregistered verifier id is refused by preflight and
`run` throws before any producer attempt, and a checker edited after its pin fails
preflight with `TASK_ORACLE_SOURCE_DRIFT` until the file matches its digest again.
The fixture also records which reviewer roles ran, so the critic path must invoke
exactly `3d-critic` and no measured run may invoke it. A pinned checker
that measures a property the cube lacks keeps the native receipt passing while the
measured criterion fails with exit 1 on all three attempts, and a reviewer reporting
a failed verification turns both zero-exit checks into failed receipts. Both runs
end failed and unapplied, so measured acceptance cannot pass on checkers alone or
bypass the independent review. The fixture now creates `assets/` idempotently so a
correction attempt seeded with the prior patch can rerun the producer.
- Measured acceptance receipts carry `acceptanceMode: "measured"` in place of
`visualReview`, so retained evidence names the acceptance path instead of inferring
it from an absent field. Measured acceptance certifies only the properties its pinned
checkers measure on that artifact digest; it is not visual approval, a critique or a
human sign-off, and the critic path remains the visual-judgment path.
- The `3d-modeler` completion contract states the default critic path and the
measured alternative, so the revision changes and task graphs pinning the previous
revision must be re-issued.

## 3d-modeler-blender-mcp - 2026-10-29

- The `3d-modeler` contract allowlists `mcp__blender__*` alongside `role_domain`, so
the producer can drive a live Blender scene through pi's MCP client: execute Python,
inspect objects, render a check view, then save the `.blend` and export the GLB from
the same session instead of writing blind stage scripts.
- The role declares `settings.blenderMcp` (`server: blender`, `localhost:9876`) and
preflight now reports `blender-mcp:server-not-configured:<name>` when no matching MCP
server is registered, or `blender-mcp:listener-unreachable:<host>:<port>` when nothing
listens on that port. The listener check reads `/proc/net/tcp`, is skipped where that
socket table is unavailable, and never starts Blender or contacts a provider.
- `resolveRequiredTools` treats a `*` entry as a pattern over the child's live tool set:
it expands to its matches and never marks a role unavailable on its own, so the launch
guard does not reject the allowlist while MCP readiness is checked by capabilityStatus.
- Containment note: MCP tool calls run in a host Blender process outside `bwrap`, so
the contract restricts writes to the task workspace and forbids using MCP tools to
reach the network or the parent checkout. Acceptance is unchanged.
- The contract revision changes, so task graphs pinning the previous revision must be
re-issued; graph `dog-photoreal-7` no longer matches.

## specialist-3d-producer-profile - 2026-10-29

- The canonical defaults pin the specialist 3D producer's effort to `medium`
  (`PI_ROLE_THINKING_3D_MODELER=medium`) and leave its model unset, so the
  producer inherits the parent session model. Pinning a concrete model was tried
  and reverted: the configured `anthropic` account answered every request with
  `429 rate_limit_error` and `openai-codex` has no credentials, so a hard model
  pin made the 3D task fail at launch with `SUBAGENT_PROVIDER_ERROR` after 1.6 s.
  An explicit launch override (`PI_ROLE_MODEL_3D_MODELER=<provider/model>`) still
  wins over this default.
- Procedural Blender asset work previously inherited the parent's effort along
  with its model, and repeated task lineages spent their output budget on
  reasoning before producing geometry the independent 3d-critic rejected.
- `tests/role-reasoning-policy.test.js` now derives each model role's expected
  RPC model and effort from the configured role environment, so a newly
  configured specialist profile is asserted instead of silently assumed to
  inherit the parent.
- `config/harness-defaults.env` participates in the runtime source fingerprint,
  so role benchmark evidence collected before this change does not describe this
  build.

## retrieval-token-budget - 2026-10-28

- Retrieval tools now return bounded model-facing views instead of raw provider
  payloads. `codegraph_query`, `codegraph_context`, `codegraph_affected`,
  `semgrep_scan`, `semgrep_codegraph` and `ast_search` validate their results
  into the shared retrieval envelope from `src/provider-result-rendering.js` and
  render it within a token budget (`budgetTokens`), dropping the lowest-ranked
  cards and stating how many were omitted plus how to widen the view. The
  complete provider record stays in tool-result `details`; `verbose=true`
  returns the raw text. CodeGraph status/sync/file reports are line-bounded.
- Native retrieval always requests structured provider data; the obsolete
  `json`/`quiet` tool switches and `--json`/`--quiet`/`--text` command options
  are removed. Format switches can no longer bypass the retrieval envelope or
  turn unparsed Semgrep findings into a clean scan. Use `verbose=true` (CLI
  `--verbose`) to expand the raw JSON, or CLI `--budget-tokens` for the compact
  view.
- `codegraph_context` omits the verbatim `**Source Code**` section unless
  `includeSource=true`, so an explore costs signatures and relationship counts
  rather than whole files. Semgrep findings are ordered by severity so the
  budget keeps the actionable ones, with severity and per-rule counts still
  describing the whole scan. `ast_search` collects 50 matches by default and
  reports the match limit with a refinement hint.
- `compactToolPayload` dispatches retrieval envelopes to the same provider
  renderers, so the output compactor is a backstop that agrees with the tool's
  own view instead of a second rendering path.
- Task routing activates only the tool an intent names. Each capability group
  now has a primary tool plus narrow selectors, so "show codegraph status"
  activates `codegraph_status` rather than all six CodeGraph tools; siblings
  stay reachable through `activate_tools`. This matters because an activated
  tool schema is resent on every later turn for the rest of the session.
- A central observer measures top-level final results after all result
  transformers run: raw-provider, pre-backstop and final model-visible
  character counts plus the native token budget, attributed to the producing
  `tool`. Nested results are excluded, and `/harness-metrics` counts native
  and backstop savings once. Bypass signals retain tool attribution even in
  compactor `off` mode; fully disabling the extension disables observation too.
  Explicit verbose requests and already-budgeted native views are not
  compacted again. Counts are metadata-only; no bodies or arguments are stored.
- Budgets include footers and omission notices, including single-card, empty,
  unstructured and Unicode results. Token counts are UTF-8-bytes/4 estimates,
  not measured provider token usage.
## specialist-role-inference-overrides - 2026-10-28

- Specialist (`budget: null`) task roles no longer suppress per-role inference
  configuration. `budget: null` now means only "no task/run budget"; it no longer
  forces an inherit-only profile that discarded `PI_ROLE_MODEL_<ROLE_ID>` and
  `PI_ROLE_THINKING_<ROLE_ID>`. Specialists still inherit the parent model/effort
  when no override is configured, and RPC profile overrides remain ignored.
- Removed the `inheritOnly` parameter from `selectRoleInferenceProfile` and its
  two call sites (`resolveSubagentPreflight`, `SubagentRunner.rpcArgs`) instead
  of keeping a parallel suppression path.
- Regression coverage asserts both directions: a specialist task role inherits
  `provider/parent`/`high` with no configuration, and resolves
  `provider/specialist-override`/`low` through both the RPC launch and preflight
  paths when the role environment is set.
- `src/role-contracts.js`, `src/subagent-lifecycle.js` and `src/subagents.js`
  participate in the runtime source fingerprint, so role benchmark evidence
  collected before this fix does not describe this build.

## skills-pack-2.0 - 2026-10-27

- Replaced the Skill Foundry payload in `skills/` with the supplied 2026-10-27
  pack: 20 new skills, 21 revised skills and 80 preserved skill entrypoints,
  for 129 managed skills (121 supplied + the 8 local restorations).
- `skills/tools/regenerate.py` now renders the pack's new catalog fields:
  `revision` (frontmatter version), `special_rules` (**Specialist protocol and
  proof boundaries**), `source_inspiration` (**Provenance notes**),
  `domain_tests` (`evals[].domain`) and hand-authored `routing_tests` overrides,
  so the catalog remains the single editable source for every generated byte.
- `skills/catalog.json`, `skills/skills/managed-skills.txt`, `CATALOG.md`,
  `manifest.json`, `evals/` and every `SKILL.md` were regenerated; the eight
  local skills keep their hand-maintained `references/` contracts.
- Disclosed deviations are recorded in `docs/skill-bundle-migration.md`: plain
  relative `refs` rendering instead of markdown links, one missing trailing
  period carried from the supplied `catalog.json`, retention of this
  repository's valueless-attribute fix in the SEO helper, and authoring-side
  files the supplied ZIP omitted.
- The fleet update gate compared the total skill-directory count before and
  after the refresh, so a grown managed catalog failed every host after the
  skills were already installed. It now compares the digest of user-owned
  (non-managed) skill directories, and `tests/fleet-skill-gate.test.js` guards
  that invariant.

## memory-health-fixes - 2026-10-26

- Trace retention now prunes to a headroom target below the byte cap instead of
  stopping exactly at it. Retention that only fires once the store is already at
  the ceiling left no room for the next session, so `.pi/traces` sat pinned at
  133.96 MB of a 134.2 MB budget. `PI_TRACE_HEADROOM_RATIO` (default `0.25`)
  sets the fraction of the cap kept free, and both `FileTraceStorage` and
  `TraceRuntime` validate the ratio as `[0, 1)` rather than silently accepting a
  value that would prune everything.
- Pre-prune reasoning snapshots are bounded. Every automated retention pass wrote
  a full pre-prune backup and nothing removed them, which is how 127 MB of
  snapshots accumulated against artifacts that were themselves already bounded.
  The runtime now rotates the backups it writes in the current process, keeping
  only the newest `PI_REASONING_SNAPSHOT_KEEP` (default `3`). Rotation only ever
  drops a backup this process created: the 18 snapshots already on disk, and
  legacy non-prefixed trace files, are left in place, because reclamation of
  already-written evidence is an explicit operator decision rather than a side
  effect of a growth bound.
- The advisory skill pilot now resolves the same configuration the runtime does.
  It was constructed with the raw process environment, so a declared
  `config/memory-posture.json` stage was ignored and the pilot resolved `M0`
  while the rollout resolved `M1`. The integration boundary applies
  `applyProjectMemoryPosture()` once and passes that resolved environment to the
  pilot, so the stage that gates it is the stage the operator authorized.
  `PI_PROJECT_MEMORY_POSTURE=env` still restores environment precedence.
- Context-injection and opportunity telemetry now carry a derived `outcome`.
  These two kinds previously recorded no terminal state at all, so a reader
  could not distinguish a delivered injection from one with nothing to deliver,
  or an opportunity the operator declined from an unmeasured one. Both use the
  canonical outcome vocabulary and fall back to `not-applicable` rather than
  claiming success.
- Diagnostic review requests gained resolution accounting. Review rows are
  append-only and were only ever counted, so the backlog could only grow: 17
  requests dating back to 2026-10-09 were reported with `actionable=false` and no
  way to settle them. `diagnosticReviewSummary()` now reports `rows`, `resolved`,
  `unresolved`, per-kind unresolved counts and the oldest/newest unresolved
  request, keyed by producer rather than line number so a key survives log
  rotation. `memory_curator operation=reviewResolution` appends a metadata-only
  resolution row under review intent; it writes no vault, canonical note or
  decision-ledger row.
- `memory_curator operation=consolidate` makes consolidation an explicit,
  preview-first action. The declared posture does not authorize automatic
  consolidation, and no `consolidate` entry had ever appeared in the cognitive
  audit, so 5,748 entries sat with a single semantic memory and
  `lastConsolidatedAt=0`. Preview runs dedupe, contradiction resolution,
  invariant extraction, cross-linking and compaction against a throwaway copy of
  the hydrated store and writes nothing; persisting requires lifecycle intent
  plus `apply:true`, and "consolidate" now grants that lifecycle scope. Both
  paths report per-action decision counts and a 20-decision sample instead of
  returning thousands of rows to the tool surface.
- The 10k-note recall latency test samples five runs and asserts on the median.
  The 50 ms bar is unchanged; a single sample measured the scheduler as much as
  the index and failed roughly one run in five on otherwise idle code.

## managed-tool-activation - 2026-10-26

- The task-aware tool router now registers `activate_tools`, one baseline model
  tool that lists every optional harness tool with its state and activates
  named tools for the session. It reuses the router's eligibility, `PI_*=0`
  configuration gates and provider readiness, so activation cannot widen a
  restricted child-role surface or bypass a disabled capability. This closes
  the gap where an optional tool became necessary mid-session (a discovered
  bug, a run just launched) but only a later user prompt could declare it.
- Advisory context no longer claims tools the surface does not have. The
  harness-awareness block is built from the active tool set, advertises a
  workflow family only when every tool it names is declared, and points at
  `activate_tools` for the rest. The debug, experiment and run-deck summaries
  keep their durable state but name the activation path instead of asserting a
  tool that may be absent.
- CodeMode guidance now states that `ALL_TOOLS`, `searchTools()` and
  `describeTool()` cover only the policy-allowed CodeMode subset, never the
  session's declared tool surface, so a failed discovery search is not read as
  proof that a tool does not exist.
- The default parent fleet grows by exactly one tool (`activate_tools`, 63 to
  64); extension portfolio records and runtime documentation were regenerated
  from the same sources.

## skill-specialist-awareness - 2026-10-26

- Delegated role children now receive a bounded skill-awareness block built by
  `src/skill-awareness.js` from `skills/catalog.json`: the full 109-skill roster
  by category plus the skills whose declared discipline governs that role. It
  reaches the child exactly once (through the contract's appended system prompt,
  inline for prompt-only children, and at launch for records resumed with a
  persisted contract that predates awareness), and it names the rule that a
  child asks the parent for a skill body instead of claiming a procedure it
  cannot load.
- The block is bounded at 16000 characters and degrades deterministically
  instead of failing extension load: role detail is dropped first, then trailing
  categories are omitted with an explicit `Roster truncated` note pointing at
  `skills/CATALOG.md`. Missing, empty, duplicate or malformed catalog entries
  still fail closed.
- Every `SKILL.md` now carries a **Harness delegation** section that
  lists the 22 registered roles and the tools that run them, states that role
  children have skill discovery disabled, and tells a harness without those
  roles or tools to do the work inline under the same acceptance gate.
  `skills/specialists.json` is generated from `src/role-contracts.js` by
  `scripts/regenerate-specialist-roster.js`, and `tests/skill-awareness.test.js`
  fails when the checked-in roster drifts from the role contracts.
- Skill awareness is part of each role's system prompt, so every
  `roleRevisionHash` changes. A typed record created against an older revision
  still fails closed with `SUBAGENT_ROLE_CONTRACT_UNAVAILABLE` on continuation,
  and persisted specialist task graphs fail with `TASK_CONTRACT_STALE`; recreate
  the attempt or rebuild the graph against the current contracts.
- Active documentation and generated skill bodies no longer cite retired skills:
  `/skill:audit` becomes `/skill:code-review-evidence`, `change-verify`,
  `long-run` and `git-checkpoint` are restored as current session-derived
  skills, `repo-orient` is marked superseded, and the topology role list names
  `3d-critic` and `code-profiler`. The migration record, dated session records
  and historical superpowers specs keep their original wording deliberately.

## roadmap-session-scoped-store - 2026-10-26

- Roadmap state is bound to the session that owns it and stored beneath the Git
  worktree (or project) root at `.pi/roadmap/sessions/<session-id>/`, so
  concurrent sessions in one directory keep independent roadmaps instead of
  overwriting each other. Unscoped callers such as scripts and topology
  appliers outside a session keep the directory-level `.pi/roadmap/active.json`,
  and nested working directories share their project's store.
- A session without a roadmap discovers the directory's roadmaps through
  `show` and continues one explicitly with `action=adopt` or `/roadmap-adopt`,
  which copies the packet into the current session's store without touching the
  owning session's state. Adoption is refused while the session already holds a
  roadmap, and a session id that cannot name a directory gets a stable hashed
  store instead of silently sharing the directory-level one.
- `set_status` and `link` accept `itemIds`, and `cascade=true` settles pending or
  active nested descendants deepest-first in the same call, so a finished
  milestone and its goals complete in one mutation. `add` accepts several
  titles, `/roadmap-done` accepts several items, and mutation envelopes report
  applied ids. The tool result now shows root outcomes separately from workflow
  counts.

## memory-m1-posture - 2026-10-26

- Project-memory posture is now explicit and observable. `config/memory-posture.json`
  records the operator decision (M1, writes, automatic capture, auto-save) and
  outranks inherited `PI_PROJECT_MEMORY_STAGE`, `PI_PROJECT_MEMORY_WRITES`,
  `PI_PROJECT_MEMORY_AUTOMATIC`, and `PI_PROJECT_MEMORY_AUTO_SAVE` exports, so a
  stale export in a launching shell can no longer silently pin the harness below
  its recorded posture. `PI_PROJECT_MEMORY=0` remains the unconditional kill
  switch, and `PI_PROJECT_MEMORY_POSTURE=env` restores environment precedence for
  a session that deliberately overrides one stage key. An absent posture file
  leaves the environment untouched; an invalid one is reported and never applied.
- `applyHarnessEnvironmentDefaults()` reports preserved overrides that disagree
  with canonical defaults, and the harness-defaults extension records the
  declared and resolved posture in `.pi/harness-defaults/posture.json` (keys and
  redacted conflict values only, written atomically with mode `0600`) and
  surfaces it in `harness-defaults-status`.
- Project-memory status reports recorded curator-review diagnostic requests
  (`diagnosticReview`, counted by kind with oldest/newest timestamps). The rows
  are append-only, so the count is a request history rather than a resolved
  backlog. Candidate settlement persists seen fingerprints even when candidate
  capture is off, so repeat observations are reported instead of silently
  re-queued; repeats no longer consume the per-settle new-candidate budget.
- Manual `memory_curator` recall is task-conditioned by default with an explicit
  opt-out, and `memoryMap` reports whether diagnostic review rows are actionable
  at the effective stage.
- Cognitive memory now enforces retention on save: exact-duplicate collapse
  (case/punctuation-insensitive per type) plus per-type caps (episodic 5000,
  procedural 3000, semantic 1000, strategic 300) that always preserve verified
  entries. `ReasoningRuntime.pruneAutomatedVerification()` also bounds automated
  executor actions (default 2000) in addition to verifier evidence (120), and the
  reasoning extension auto-prunes when either bound is exceeded. A new
  `scripts/maintain-memory-stores.js` previews and applies both bounds with
  private `0600` backups and a metadata-only receipt. Malformed or negative
  retention bounds fall back to the documented defaults instead of pruning every
  artifact, feedback that targets a pruned action is removed with it, and
  cognitive-memory persistence now writes atomically through a `0600` temporary
  file. Conflict values recorded in `.pi/harness-defaults/posture.json` are
  redacted when they are paths, secret-shaped keys, or free-form text.
- Seeded the pi-harness project-memory vault with real architecture, decision,
  constraint, procedure, and risk entries saved through the governed store as
  `unverified`; no stage promotion or field-effectiveness claim is implied.
- The pi-queue Redis integration tests skip with an explicit reason when the
  queue client or docker is unavailable instead of failing the unit profile.

## legacy-project-memory-migration - 2026-10-23

- Added an explicit operator migration from legacy `Memory/<project>/` notes
  into managed `Memory/Projects/<name>-<rootHash>/` notes. It is dry-run by
  default, leaves legacy notes byte-identical, drops transient git state and
  retains commit references as evidence IDs.
- Re-running dedupes identical entries; corrected migration-owned entries are
  superseded in place, while other title collisions go to the review queue.
- Retention now covers reasoning snapshots, diagnostics report the effective
  automatic-save control, and the affected tests are umask-independent.

## source-bound-project-memory-capture - 2026-10-18

- Added `memory_curator operation=capture` for operator-authorized,
  source-bound capture: one fact per call, grounded in an exact current-turn
  quote, bounded attempts, privacy scanning, transient/speculative rejection,
  and dedupe under the project write lock. Capture stores unverified,
  non-standing entries and grants no recall or promotion authority by itself.
- Recall now reads validated canonical `Memory/Projects/<name>-<rootHash>/`
  notes directly and resolves supersession/contradiction exclusions before
  expiry and cache limits; legacy compiled caches fail closed.
- Harness defaults now request manual M1 with `PI_PROJECT_MEMORY_WRITES=1`,
  `PI_PROJECT_MEMORY_AUTOMATIC=1` and `PI_PROJECT_MEMORY_AUTO_SAVE=1`.
  Explicit process environment still wins; an inherited
  `PI_PROJECT_MEMORY_STAGE=M0` keeps capture, recall and manual saves disabled.
- No evidence-based stage promotion, Hermes curation, automatic verified upsert
  or retention apply is authorized. Field effectiveness remains unproven.

## specialist-task-v2 - 2026-10-18

- Removed specialist task/run budgets, accounting approval and correction caps;
  producers/reviewers inherit parent model and thinking effort. Generic roles
  retain their existing budget behavior. Startup health, cancellation, containment,
  output and host-retention limits remain enforced.
- Replaced blocking human acceptance with artifact-linked `feedback`. Removed
  extra UI confirmations and headless restrictions; application remains a
  separate explicit parent action with executable rechecks. Optional schema-v2
  policy defines checkers only; legacy graph/policy fields are rejected.
- Added hash-pinned, networkless BlenderAI canonical dispatch, editable native/GLB
  export and independent named-object animation round-trip acceptance. Native
  positive/negative BlenderAI, Lean and REA fixtures pass without providers.
- Automatic routing remains off. Live comparative effectiveness is not established.
  The older enablement requirements below are historical and superseded.

## manual-subagent-session-enablement - 2026-10-18

- Enabled explicit manual topology/task tools in canonical defaults for normal
  sessions; automatic routing, field-pilot mode and worker canary remain off.
  Explicit `0` overrides still win. Start a new Pi process for changed defaults.
- Specialist task launches still fail closed without a reviewed per-project model,
  reservation and checker policy, and require interactive confirmation. No policy,
  provider spend, human acceptance or parent application is approved by startup.
- Added read-only `specialist_tasks context` for current baseline/role identities,
  approved accounting and checker metadata. Ordinary manual use is distinct from
  the separately approved matched evaluation and does not establish live benefit.

## run-monitor-auto-resume - 2026-10-01

- `run_monitor` now wakes the agent when monitored work reaches a milestone match or settles: the extension queues one `pi.sendUserMessage` follow-up (`deliverAs: "followUp"`) naming the monitor, target, outcome, and exit reason without log text. Edge notifications are unchanged; timeouts, errors, and stops only notify.
- Duplicate wake-ups are prevented by a persisted per-monitor `wake` claim written before sending and by first-claim-wins target settlement within a session. `run_monitor` tool results, print/JSON sessions, and sessions with an active `automation_loop` record a skipped claim instead of waking the agent.

## topology-disabled-by-default - 2026-09-09

- Disabled topology execution and auto-routing by default through the guarded harness environment, the integration adapter default, and the reasoning-runtime adapter gate. Reviewed sessions must explicitly set `PI_MULTI_AGENT_TOPOLOGIES_ENABLED=1` for topology execution, and choose a non-off router mode only when they also want auto-routing.
- Changed missing or invalid auto-route configuration to fail closed to `off`.

## r5-planner-runtime-repair - 2026-08-31

- Planner completion now requires a meaningful evidence-backed summary, rejects placeholder/no-op roadmap labels, and reserves a final correction call. Coder/refactorer completion requires evidence and an explicit verification verdict; authoritative workspace capture rejects successful proposed-patch roles that changed no files.
- Role sidecars accept at most one submission attempt per model response and one successful result overall. Parent RPC validation rejects duplicate successful submissions, while topology packets deduplicate causal errors, retain child termination details, and record canonical terminal auto-router outcomes.
- Auto-router intent and topology hints ignore pasted auto-role warning reports, so diagnostic node labels such as `optimize` and `performance-regression` cannot turn an investigation request into delegated mutation.
- Canonical-shaped but completion-invalid submissions now reach the sidecar's per-response admission gate before semantic rejection, preventing parallel placeholder probes from bypassing duplicate protection. Planner correction retains a bounded 240-second wall clock, and subagent nodes own their timeout lifecycle instead of racing a duplicate topology timer.
- Proposed-patch roles can report an explicit `baseline-satisfied` disposition when task-relevant dirty parent paths are already present in the isolated baseline. The runtime authoritatively matches every claimed path and forwards the disposition to the verifier; absent, fabricated, and accidental empty patches still fail closed. Researcher, coder, and verifier wall-clock budgets allow five, eight, and nine bounded minutes, respectively, and `role_verify` publishes stable IDs for the parallel-evidence regression and repository-wide check, and launches them without leaking sidecar-only environment state, so verification can finish before disposition handoff. The reasoning TUI smoke explicitly loads only its target extension, preventing nested isolated worktrees from double-discovering ancestor project extensions during `check-all`; project-setup checks likewise resolve the canonical harness root through Git's common directory instead of expecting global settings to point at an ephemeral worktree.

## r5-delegation-follow-through-and-gates - 2026-08-30

- Changed `delegate` mode from model guidance to runtime-owned follow-through: matched top-level prompts execute the selected topology, wait for settlement, and inject a bounded typed result into the parent turn. Child routing remains off, cooldown/cancellation remain active, and isolated patches still require explicit parent application.
- Reviewer and verifier completion now reject placeholder summaries, missing evidence, and unchecked successful verdicts at both sidecar submission and parent envelope validation.
- Verifier nodes satisfy topology gates only with `verification.status=passed`; failed or unchecked verdicts produce a failed topology result. Role-specific public fields such as coverage and unresolved gaps are promoted for aggregation.

## fully-enabled-role-delegation - 2026-08-28

- Enabled canonical role v2 execution at explicitly configured R5 with isolated mutation, typed sidecars, delegate routing, and role-specific model/thinking profiles. The R0 field pilot and worker shadow canary are disabled in this mode.
- Made an explicitly configured rollout stage and router mode authoritative while retaining separate evidence eligibility/status. Omitting the stage still uses fail-closed evidence selection capped at R4; configured overrides never relabel benchmark or field evidence.
- Initially added delegate-mode model guidance requiring `auto_role_router operation=run` for matched tasks. This guidance-only behavior was superseded by the 2026-08-30 runtime-owned follow-through above.

## worker-shadow-canary - 2026-08-25

- Added the enabled-by-default `PI_ROLE_WORKER_SHADOW_CANARY` R0 field-pilot path. Only strict bounded read-only worker matches with the exact Luna/low profile may start one provider-backed sidecar; mutation, child/headless execution, generic topology routing, unsafe profiles, and excluded intents remain blocked.
- Kept the normal parent turn independent and displayed worker outcomes separately. Compact canary lifecycle telemetry contains hashes, profile/policy metadata, run links, and outcomes rather than task or result text; `PI_ROLE_WORKER_SHADOW_CANARY=0` restores recommendation-only routing immediately.
- Added explicit classified/matched/execution booleans to compact router decisions and a deterministic interactive TUI smoke for the input-hook → worker-canary topology path, preventing automatic routing from being mistaken for absent model tool calls.
- Wired topology workers through the integration boundary's injected subagent service, so isolated state roots apply consistently to direct and topology-launched workers.

## guarded-defaults-and-uncertainty-telemetry - 2026-08-08

- Added `config/harness-defaults.env` plus a first-loaded defaults extension. Explicit process environment values still win; guarded defaults keep policy enforcement in block mode, trace/telemetry metadata-only, role runtime at read-only R0/suggest, automatic mutation/sync/scans off, and execution capture advisory-only.
- Updated the global settings installer to order the defaults loader first and pin bounded Pi compaction/agent-retry settings while preserving provider, model, theme, provider timeout, and unrelated extensions.
- Enabled a selected-tool output-compactor canary without exposing its compatibility model tool. Schema-v5 feature signals measure only input/output/saved characters, duration, fixed tool/action categories, and privacy-tokenized sessions.
- Added run-monitor intent, acted-opportunity, lifecycle, terminal, and settlement-notification signals without storing prompts, raw session/target IDs, patterns, paths, logs, commands, or output.
- Replaced the stale zero-session portfolio fallback with a current-session-excluded HMAC-tokenized interactive cohort. RPC/JSON/print calls no longer count as interactive, and lifecycle authority still requires 30 observed days with at least 95% token coverage.
- Expanded the reconciled portfolio to 48 extensions while retaining 59 active parent model tools and five command-only compatibility tools.

## extension-reliability-phase7 - 2026-07-26 (no-go-deferred)

- Added source/config freeze manifests, a tracked aggregate-only Pi session auditor, exact-version telemetry cohorting, and machine-readable/Markdown Phase 7 scorecards.
- Hardened final-review boundaries: branch snapshots now reject traversal/private aliases and symlink components; Obsidian writes reject vault symlinks; explicit empty test profiles stay not-applicable; audit exclusions require exact matches; generated scorecards end with one newline.
- Reconciled the live fleet at 47 extensions, 382 registered commands, and 59 active parent model tools with zero degraded/conflicting/unexplained surfaces.
- Re-ran exact active-session exclusion for the newly frozen source cohort; one matched active session was excluded, one post-freeze `other` session was analyzed, and the cohort remains below 14 observed interactive days.
- Promoted role runtime to the valid benchmark-authorized advisory ceiling R4 only when a private report passes its bars, matches the current fixture-manifest/runtime-source hashes, and is fresh (seven days by default). Missing, stale, future-dated, mismatched, or unverifiable evidence stays at R0; explicit R0/version-1 rollback preserves v2 state; R5 and hidden mutation remain unauthorized.
- Recorded 9 PASS, 0 FAIL, and 2 INSUFFICIENT DATA ship bars. Semgrep's post-fix rate and live context-reduction rate remain unqualified, so no irreversible portfolio retirement or release shipment is authorized.
- Passed the final combined-tree `scripts/check-all.sh` gate: repository tests, 47 isolated RPC probes, full-fleet model smoke, required TUI checks, project setup, Pi drift, and Pi/Hermes regressions.

## goal-runner-v1 - 2026-05-20

- Added Hermes-backed autonomous `/goal` commands as a project-local Pi extension.
- Added persistent goal state and archive storage under `.pi/goal-state/`.
- Added strict JSON Hermes controller parsing, repair retry, objective completion guardrails, max-iteration blocking, cancellation, final Hermes summary sync, trace emission, export/prune/archive/metrics/doctor commands, and conservative safety policy.
- Added optional deterministic TUI regression script: `scripts/check-goal-tui.sh`.
- Added fixture controller/execution environment knobs for deterministic validation and persisted goal trace querying via `/goal-trace`.
- Validated with unit tests, extension smoke checks, full `scripts/check-all.sh`, print-mode checks, and script-driven TUI validation in `~/test-repo/`.

Tag: `goal-runner-v1`.
