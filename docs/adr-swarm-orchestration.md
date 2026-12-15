# ADR: Native event-driven swarm orchestration

Status: accepted for the read-only release and the governed mutation extension.
Scope: GatPi-Harness `.worktrees/swarm-orchestration`, GatPi-Fleet `.worktrees/swarm-projection`.

## Context

The handoff asks for an explicit, governed, event-driven collaboration mode on top of the existing
topology, role, subagent, worktree, verification, roadmap, privacy and Fleet surfaces. The source
audit found that those surfaces already own the authority boundaries a swarm needs:

- `src/multi-agent-topologies.js` / `TopologyExecutionEngine` own fixed DAG execution and evidence
  projections.
- `src/role-contracts.js`, `src/role-result-schemas.js`, `src/subagents.js` and the role sidecar own
  role v2 contracts, detached RPC execution, receipts, interruption and recovery.
- `src/session-branches.js` and the existing private-state helpers own durable lineage and private
  file modes.
- `src/roadmap-plan-application.js` owns reviewed plan application and reconciliation.
- Fleet's bridge/relay/protocol/dashboard own host-local projection transport and operator views.

A swarm therefore must not create a parallel role registry, worktree manager, scheduler daemon or
provider launcher. The missing capability is a durable *collaboration run*: named logical members,
versioned tasks, a journaled board, deterministic activation and truthful settlement.

## Decisions

1. **The runtime, not a model, owns orchestration.** `SwarmService` validates every transition,
   owns leases/ownership/limits, and settles runs from journaled state. Models act only through
   typed operations (`swarm_orchestrate`, child `swarm_post`/`swarm_inbox`/`swarm_yield`).
2. **One append-only journal per run.** Events live under `.pi/swarm/runs/<runId>` with snapshots
   disposable and replay authoritative. The reducer is pure; projections are read-only.
   Settlement publishes the existing event prefix plus the attempt, artifacts, verdict and
   resulting corrections in a single atomic JSONL replacement. The parent removes the yield
   only after publication, so a restart can still read it for any in-flight attempt.
3. **One authoritative writer per run.** Owner epochs, liveness and fencing prevent a second parent
   from writing. Recovery surfaces ambiguity instead of retrying blindly.
4. **Attempts delegate to `SubagentService`.** `SwarmSubagentExecutor` maps one swarm attempt onto
   the existing create/launch/wait/interrupt lifecycle, forwards only `PI_SWARM_*` capability
   variables, and resolves in-flight attempts from durable subagent metadata.
5. **Child collaboration is a capability channel.** The parent creates a private run-scoped control
   directory; the child writes typed posts/yields into `inbound/` and reads its bounded activation
   packet from `delivered/`. The parent re-validates every inbound record against the attempt it
   launched. Because the parent ingests posts only when the attempt settles, `swarm_post` applies
   the same body checks and resolves recipients against the roster in the delivery packet first, so
   a post the parent would quarantine fails the call while the member can still correct it.
   Recipients are member handles with or without `@`, `@group` or `@all`; the board shows handles
   bare. Children never touch the journal or coordinator tools. The channel tools are granted to
   the member launch, not declared by a role: `SwarmSubagentExecutor` extends the launch contract with
   `swarm_inbox`/`swarm_post`/`swarm_yield` before `createSubagent`, so the stored tool policy, the
   child `--tools` allowlist and the sidecar's own policy gate stay one source of truth. A swarm-bound
   sidecar refuses to start when its contract does not allow the channel tools.
6. **Editing is the default; the policy enforcer is the write authority; mutation stays
   fail-closed.** An editing run is selected per run by the `mutation: "isolated"` run input, with
   no environment opt-in, and requires an approved plan, an applied parent roadmap plan, isolated
   proposed-patch roles and an independent isolated-only verifier. A run that does not select
   editing is read-only and refuses every mutation-capable member. Tasks declare no path
   whitelist: a producer may change any repository file, and two producers may not change the
   same path. Every swarm workspace (producer, candidate and verifier) uses the `unrestricted`
   path policy, so `.pi/` source and secret-named files are seeded, captured and applied like any
   other path, and the member's role sidecar lets its file tools reach `.pi/` inside that isolated
   checkout (never `.git`). A shared-readonly member has no workspace and works in the run's
   worktree (decision 12), so it stays `protected`. Ordinary subagent workspaces and transfers stay `protected`
   and still leave those paths out. The transfer's path policy belongs to its caller: the swarm adapter's patch service
   is unrestricted, the subagent service's is protected, and either refuses a capture taken under
   the other policy. Git's own path rules still apply: Git never stages or applies a `.git` path,
   and a workspace's `.git` is a file, so no workspace patch can change Git metadata. Pi runtime
   state stays out because the harness ignores the children of every `.pi/` directory
   (`**/.pi/*`) in the shared `info/exclude`. Pi tools write state under the `.pi/` of whichever
   directory they run in, so nested state is neither seeded nor part of the parent fingerprint, and
   a tool writing it mid-run cannot make the parent stale. Ignoring the children rather than `.pi/`
   itself still lets a repository's `.gitignore` re-include tracked `.pi/` source such as a new
   extension file. The run worktree stays
   unchanged until the candidate passed independent verification; the run then applies and tests
   it there itself (decision 15). The application first puts every changed path to the policy
   enforcer as a write to the run worktree and every test command as a `bash` call, with the same project
   policy, approval store and shared mode as a session's own tool calls; any refusal applies
   nothing, blocks the run and names the `/policy-approve` keys. The application then uses the
   existing verified patch service and its rollback. Auto-routing stays default `off`; creating
   a run is an explicit `/swarm` operator action, and that action authorizes the run to apply its
   verified candidate.
7. **Extensions reach swarm internals only through the boundary.** `SwarmAdapter` is the single
   allowlisted surface; it binds one durable service per boundary to the existing subagent service
   and role registry and stores the per-run parent session/launch context.
8. **Publication mirrors the roadmap pattern.** The owning Harness extension emits `swarm:service`
   and bounded `swarm:changed` snapshots on the Pi extension bus. Fleet consumes projections; it
   never schedules, settles or writes the journal. A missing publisher is `unsupported`, not empty
   success. The published run view forwards `terminalReason` and the settlement's bounded
   `unverified` rows (`{taskId, reason}`), so Fleet can name the tasks whose declared evidence never
   arrived instead of showing a failed run with no explanation; Fleet re-bounds that field at the
   bridge and renders each task's `expectedArtifacts`, registered artifact and verification outcome.
9. **Settlement must be evidence-backed.** A task that declares `expectedArtifacts` cannot count as
   settled until those artifacts are registered: a registered `evidence_packet` satisfies the
   declaration for a read-only run, while patches and verification receipts must still carry a
   `verified` receipt. The settlement reports the unmet declarations as `unverified` rows, so a run
   with an empty board fails as `declared-artifacts-unverified` rather than settling green.
   Validation records verdicts only: `passed` verifies an artifact, `failed` rejects it, and a
   verification that did not run (`not-run`, `not-applicable`) leaves it `unverified`, so a
   read-only evidence packet is never shown as rejected merely because nothing could check it.
10. **Orchestration ends with its parent session, and a run never idles silently.** The extension
    caches the integration boundary per working directory across `/new`, `/resume`, `/fork` and
    `/reload`, so `SwarmAdapter.close()` closes the session's service and binds a fresh one for the
    next session. A closed `SwarmService` refuses `create`, owned-journal operations and reconcile
    with `SWARM_SERVICE_CLOSED` instead of accepting a run it can never pump. A background pump that
    throws blocks the run as `recovery-pump-failed:<code>`; the published run view forwards
    `blockedReason`, and an explicit resume re-admits the members once the cause is addressed.
    A run carried over a restart has no launch context until the new session binds one; its pump
    reserves no attempt meanwhile (`launch-context-unbound`) instead of launching a child that can
    only be refused, and every session operation that can wake a member binds the context first.
    A failed attempt is retried automatically (decision 14); a task fails only once its owner
    exhausted those retries, and once nothing else can progress the run settles `failed`
    (`task-failed`) and names the task, so an unattended run never idles as `running`. While the
    run is still open, an operator assignment or revision of a failed task re-admits its failed
    owner. A retired member stays retired, and a system revision never re-admits a failed member.
    The bound roadmap is the parent's bookkeeping: a reconciliation that fails (for example
    because the parent edited the bound roadmap) is recorded as the run's
    `roadmapReconciliation` and never changes the run's outcome, so a verified candidate stays
    applicable.
11. **Dependencies hand off registered evidence, not posts.** When a task becomes ready, the
    scheduler selects the newest current `evidence_packet` of each prerequisite as the
    activation's `inputArtifactIds`; the reservation journals them, the delivery packet carries
    them as `inputs` (summary, `roadmapPlan`, findings, evidence) and the task text renders the
    plan and findings. A prerequisite member that submits without posting still hands its
    submitted plan to the dependent. Board posts remain the channel for
    collaboration beyond that handoff: every activation names the run's members (handle, role,
    brief), and a member that needs an answer posts a `question` to a peer and yields
    `needs_input`. Its task stays open and the scheduler holds it (`awaiting-reply`) until a post
    arrives; the question wakes the asked member, whose `answer` wakes the asker with its task.
    A question nobody answers cannot stall the run: once nothing else can run, the asker resumes
    with `wakeReason: "no-reply"`, and whatever it submits then settles its task. A member woken
    by a post before its task is ready may yield `blocked_dependency`; posts alone no longer wake
    it, and the scheduler resumes it with its task once the task's prerequisites have settled. A dependent with no registered prerequisite evidence is
    told so explicitly. The published run view forwards each attempt's `inputArtifactIds`, and
    Fleet flags a dependent attempt that received none (`⚠ no prerequisite evidence`).
12. **The default `/swarm <task>` run edits files; `/swarm readonly <task>` is the analysis run.**
    The default run plans, implements and verifies in one run: a read-only `lead` (researcher)
    registers a bounded `roadmapPlan` (`task_plan`), a `coder` implements every milestone of that
    plan, delivered as its task input, changing whichever repository files it needs in its
    isolated workspace (`task_code`, depends on `task_plan`), and a `patch-reviewer` builds,
    tests and inspects the one candidate against the same plan (`task_verify`, depends on both).
    The patch-reviewer may run the repository's build and checks with `bash` in its isolated
    candidate workspace but never edit: its verdict is bound to that workspace still holding
    exactly the candidate, and a pass from a workspace whose content diverged (changed, added or
    reverted paths, or an unreadable capture) is recorded as `not-run` with the diverged paths.
    An editing run owns a Git worktree, `<project>/.worktrees/swarm-<id>` on branch
    `swarm/<slug>-<id>`, created from the session checkout's HEAD when the run is created
    (`src/swarm-worktree.js`); `.worktrees/` is made ignored through Git's local exclude file when
    no rule covers it. `run.created` journals its root, branch and base revision. Every member
    works from it: workspaces are leased from it, shared-readonly members run in it, the
    candidate is built from it, and the run applies and tests the candidate in it (decision 15).
    The session checkout is never written, so edits made there during a long run cannot make the
    apply stale and the run's builds never touch its build directories. Uncommitted session
    changes are not in the run worktree; the `/swarm` reply counts them. Pi's runtime state is
    made ignored (`**/.pi/*`, decision 6) before the worktree is created, so the count names only
    the operator's changes. The applied result stays
    uncommitted on the run branch; committing, merging and removing the worktree are operator
    actions. Once a run settles (including a cancel), the runtime removes the checkout of every
    member and candidate workspace it leased and keeps each workspace's lease, `capture.json`
    and patch, so a settled run holds no trees but stays diagnosable; a workspace still leased
    is left alone, and the run worktree stays. A run journaled before runs owned a worktree cannot build or apply a candidate and
    blocks with `SWARM_RUN_WORKTREE_MISSING`. There is no `mutation` or `apply` subcommand. A readonly run's members cannot
    change files, so the lead submits a bounded `roadmapPlan` and the worker checks it against the
    repository and turns it into file-level change steps (`task_refine`). Neither readonly task
    asks for execution or a board post the runtime does not require; the operator is pointed at
    `/swarm <task>` to implement changes. Artifact bodies, including the plan, are readable
    through `/swarm artifacts` and `swarm_orchestrate artifacts` with `includeBodies`. The
    published run view carries the candidate digest and whether it was applied; `/swarm candidate`
    shows the run worktree, its branch and the application receipt with each test command's
    result.
13. **Swarm members and runs are unbudgeted.** A member attempt launches with a `budget: null`
    launch contract and requests no budget, so no model-call, tool-call, wall-clock or queue-wait
    limit, and no role-sidecar submission phase, ends it before it submits or fails. The executor
    awaits the member's settlement (`SubagentService.awaitSubagent`) instead of a bounded
    `waitSubagent`. A run has no deadline and no cap on activations, posts or operator correction
    rounds; it ends by settling, an operator cancel, or closing the parent session. The run
    limits shape work rather than end it: member count, concurrent attempts, post size, delivery
    packet size and the watchdog interval, plus the two bounds on what the runtime does on its
    own (decision 14). A member's typed result keeps the
    role result-size bound (`roleResultCharLimit`): the sidecar states it up front and validates
    `submit_role_result` with the parent's own validator (`validateRoleResultEnvelope`), so an
    oversized or otherwise invalid result is rejected while the member can still correct and
    resubmit it, instead of failing after it has finished. The projection reports usage
    through `counts` only.
14. **An editing run finishes on its own.** Two run limits, recorded at creation, bound the
    runtime's own recovery so an unattended run always ends:
    - `maxAttemptRetries` (default 2, `PI_SWARM_MAX_ATTEMPT_RETRIES`): a member whose attempt
      failed (an invalid submission, an empty patch, a crashed child) is re-admitted while its
      consecutive failures stay within the bound, and its task is released rather than failed.
      Each retry is preceded by a `system_notice` post naming the failure code and message, so the
      member can avoid repeating it. An unavailable model provider is not a member failure and is
      not counted (decision 16).
    - `maxAutoCorrections` (default 3, `PI_SWARM_MAX_AUTO_CORRECTIONS`): a `failed` verdict on the
      current candidate is returned to the producers whose patches it integrates. Each producer
      task is revised through the ordinary correction path with a `correction_request` post
      authored by the verifier member (its summary, findings and checks), the candidate is
      invalidated, and the producer's next attempt starts from its own newest patch for the task
      (seeded into its new workspace, so the next patch is cumulative). The rebuilt candidate is
      verified again. Past the bound the run settles `failed` with `verification-failed`.
    - A candidate verifier gives every finding a `scope`: `implementation` when the producers'
      patch must change, `plan` when the plan they implement cannot be implemented as written or
      would not achieve the run task. Its contract requires the scope (the child's validator and
      the parent's both enforce it), so a finding without one is refused while the child can
      still correct it. A failed verdict with a plan finding goes instead to the plan's author:
      the prerequisites of the producer tasks that are not themselves producer tasks
      (`task_plan`). That task is revised with the verdict as its `correction_request`, the
      candidate is invalidated, and the lead's next attempt is shown its previous plan to revise.
      While the plan is being revised no candidate is built. Once the revised plan settles, every
      producer task that settled before it is revised by the runtime with a `correction_request`
      that quotes the plan correction (so the producers also see the implementation findings);
      the producer continues from its previous patch with the revised plan as input, and the new
      candidate is verified, applied and tested as usual. A plan round counts once against the
      plan task and once against each producer task, and is not started once any of them reached
      `maxAutoCorrections`; the run then settles `failed` with `verification-failed`.
    A run journaled before a bound existed replays with that bound at zero, so its recorded
    outcomes never change. Operator corrections and re-admissions do not count against either
    bound; corrections the runtime returns for failed post-apply tests (decision 15) count
    against `maxAutoCorrections` with the verifier's. An operator correction of the plan task
    likewise revises the producers once the revised plan settles.
15. **An editing run applies and tests its verified candidate.** The patch-reviewer's verdict
    names, in `verification.testCommands`, 1-16 shell commands that build the candidate and run
    its tests from the repository root, as it ran them in its workspace. A candidate verifier's
    contract requires them, so the child's own validator refuses a verdict without them while it
    can still resubmit; the runtime records a pass without valid commands as `not-run`. Once
    every task settled and the current candidate passed, the pump applies it to the run worktree
    (decision 12): the policy enforcer decides the writes and commands (decision 6), then a
    `SubagentPatchService` bound to the run worktree revalidates the exact candidate against the
    worktree's fingerprint, applies it and runs the commands there as its post-apply check, in
    order, in the session's shell
    (`src/swarm-post-apply-tests.js`). Each command is bounded by `testCommandTimeoutMs`
    (default 1 hour, `PI_SWARM_TEST_TIMEOUT_MS`), and its whole process group is stopped on the
    deadline or a cancel. The run worktree keeps the candidate only if every command passed and
    the tree still matches the applied candidate afterwards, so the commands may write only
    Git-ignored paths such as build directories. Every outcome is journaled as
    `application.recorded` with bounded per-command receipts:
    - All commands pass: the run settles `succeeded` with `applied-and-tested`.
    - A command fails or times out: the patch service rolls the run worktree back, and the failing
      command and its output tail go to the producers as a `correction_request`, exactly like a
      failed verdict; the rebuilt candidate is verified, applied and tested again. Past
      `maxAutoCorrections` the run settles `failed` with `post-apply-tests-failed`.
    - The run worktree changed since the candidate was captured, a command could not start, or the
      rollback conflicts: the run settles `failed` with `apply-failed` and the receipt names the
      cause and any recovery record.
    - A policy refusal blocks the run; after `/policy-approve`, `/swarm resume` applies again.
    - A cancel or a closing session stops the tests and waits for the rollback; the application
      is `interrupted` and is retried when the run continues.
16. **A provider outage blocks the run; it does not fail it.** A failed model request keeps the
    provider's own message (one line, at most 400 characters, credential patterns removed) and a
    class (`src/provider-failures.js`): `provider-unreachable` (refused, DNS, timeout, a cut
    stream, including a response the connection ended before its finish reason, 502/503/504), `provider-limit` (429, rate, quota or usage limits) or `provider-error`
    (anything else). The board and `/swarm status` (`blockedDetail`) show that message.
    - Inside an attempt, a role child whose request is unreachable continues the same session
      after 2 s, doubling, up to five times (`SubagentRunner`), so a blip does not discard the
      attempt's work. Pi leaves the failed request out of the next request's context. Pi's own
      auto-retry cannot be switched on per child: its RPC command persists to the operator's
      global settings. Task RPC children keep stopping at their first failure.
    - An attempt that still ends `provider-unreachable` or `provider-limit` settles with a
      `providerUnavailable` mark, which `maxAttemptRetries` does not count, and the runtime
      appends `run.blocked` with reason `recovery-provider-unavailable:<class>:<model>`, the
      message and the provider. The member gets no retry notice. While blocked, the runtime waits
      `providerBackoffMs` (default 30 s, `PI_SWARM_PROVIDER_BACKOFF_MS`), doubling with each
      consecutive provider failure up to 10 minutes, then probes: an unreachable provider is
      asked `GET <baseUrl>/models` (any answer below 500 means up), and a limit is simply waited
      out. A reachable provider appends `run.resumed` with the `swarm-provider-probe` actor, which
      re-admits the held members. The run has no outage deadline; it stays blocked with a
      `provider-unavailable` watchdog alert until the provider answers or an operator resumes or
      cancels it.
    - A `provider-error` attempt is an ordinary counted failure, retried only after the same
      backoff (`retryAfter` on the settlement; the scheduler defers the member and the runtime
      wakes the pump when it ends).
    - `/swarm <task>` and `/swarm readonly <task>` probe every member's resolved model endpoint
      before creating the run and refuse with `SWARM_PROVIDER_UNREACHABLE`, naming the member,
      model, endpoint, probe error and the `PI_ROLE_MODEL_*` variable to change. No run, roadmap
      or workspace is created.
    The quota block (`budget.blocked`, member status `blocked_quota`) that nothing could clear is
    no longer recorded; the reducer still folds it so journals that contain it replay unchanged.

## Source mapping

| Handoff component | Implemented as |
| --- | --- |
| Versioned swarm schemas/limits | `src/swarm-contracts.js` |
| Durable journal, owner fencing, replay | `src/swarm-journal.js` |
| Pure state fold and anomalies | `src/swarm-reducer.js` |
| Deterministic activation/delivery/quiescence | `src/swarm-scheduler.js` |
| Child mailbox protocol | `src/swarm-child-channel.js` |
| Read-only projections and pagination | `src/swarm-projection.js` |
| Durable run service | `src/swarm-runtime.js` |
| Subagent-backed attempts and candidate seeding | `src/swarm-subagent-executor.js` |
| Mutation admission and patch validation | `src/swarm-mutation.js` |
| Post-apply test commands | `src/swarm-post-apply-tests.js` |
| Integrated composite candidate | `src/swarm-candidate.js` |
| Boundary surface | `src/integration-boundary/swarm.js`, `boundary.swarms` |
| Extension commands/tools/publisher | `.pi/extensions/reasoning-runtime/index.ts` |
| Child tools | `extensions/role-sidecar/index.ts` |

## Deviations from the handoff

- `boundary.swarms` uses the adapter's operation names rather than the illustrative `boundary.swarms`
  method list; behavior and validation are equivalent.
- Applying is part of an editing run (decision 15) rather than a separate operator command: the
  operator authorizes it by creating the run, and the policy enforcer still decides every write
  and test command. Run creation is operator-only (`/swarm <task>`, `/swarm readonly <task>`);
  models can inspect the candidate but cannot create a run or apply a candidate.
- A producer task may depend only on read-only evidence tasks (such as the lead's plan), which it
  receives as input; a producer depending on another producer's patch is refused because
  dependent candidate materialization is not released.
- `/swarm <task>` creates a lead+coder+verifier editing run and `/swarm readonly <task>` a
  researcher+worker analysis run (decision 12), because a coordinator role is `handler-only` and
  cannot launch as a sidecar. Operators can create custom runs through the service and typed
  plan/assign operations.
- A partial integration config no longer yields partial run limits: constructor limits are merged over
  the full default set, so scheduler limit arithmetic can never produce `NaN`.
- `SUBAGENT_BRANCH_METADATA_FIELDS` gained six `swarm*` lineage fields so recovery can find attempts
  by durable subagent metadata.

## Open blockers and unrun gates

- Harness lint passes via `npm run lint` (`scripts/check-lint.mjs`); no ESLint blocker remains.
- The deterministic suite stays provider-free. `tests/swarm-e2e-real-rpc.test.js` runs the
  editing template through real `pi --mode rpc` children against a scripted model server.
  The live gate (fix plan M7, 2026-12-11) ran real runs on sparky0 through a real `pi` parent
  loading this harness: a dead endpoint was refused at preflight; a scratch canary and the
  Play2Train lighting canary reached `applied-and-tested` in their run worktrees with the
  session checkout unchanged; and a client-side outage during the coder attempt blocked the
  run, which the probe resumed. It is a documented operator procedure, not part of
  `npm run check`.
- An operator cannot take over a run whose parent process ended: `/swarm recover` and
  `swarm_orchestrate reconcile` pass no takeover, so the run stays with its dead owner
  (decision 10).
- M6 opt-in remote placement remains deferred by design.

## Verification evidence

`tests/swarm-contracts.test.js`, `tests/swarm-reducer.test.js`, `tests/swarm-scheduler.test.js`,
`tests/swarm-journal.test.js`, `tests/swarm-child-channel.test.js`, `tests/swarm-runtime.test.js`,
`tests/swarm-runtime-controls.test.js`, `tests/swarm-subagent-executor.test.js` (fake adapter plus
offline real-RPC end-to-end through `SubagentService`), `tests/swarm-mutation.test.js` (admission,
unrestricted and same-path patches, candidate verification, policy-enforcer apply authority,
correction invalidation, stale/rollback apply, a real unrestricted producer whose `.pi/` and
secret-named edits reach apply and negative controls), `tests/swarm-candidate.test.js` (real isolated
workspace composite build over a dirty baseline with rollback, carrying `.pi/` and secret-named
paths that a protected transfer refuses) and `tests/swarm-adapter.test.js` pass.
`tests/subagent-workspaces.test.js` and `tests/subagent-patch-transfer.test.js` cover the path
policies: protected exclusion, unrestricted seeding and capture, nested `.pi/` state kept out of
seeding and the fingerprint, the in-place `**/.pi/*` exclude migration, a same-second same-size
edit still captured,
seed and transfer policy mismatches, and the subagent service leasing the requested policy.
Dependency handoff is covered by `tests/swarm-scheduler.test.js` (newest current prerequisite
packet selected), `tests/swarm-runtime.test.js` (a prerequisite that posts nothing still hands its
plan to the dependent through the packet and `swarm_inbox`; attempts record `inputArtifactIds`;
`not-run` leaves artifacts `unverified`; bodies only on request), `tests/swarm-reducer.test.js`
(verdict-only validation) and `tests/swarm-subagent-executor.test.js` (plan and findings kept in
the packet and rendered into the dependent's task text, bounded).
Autonomous completion is covered by `tests/swarm-mutation.test.js` (a planned lead+coder+verifier
run hands the plan to both dependents; a failed verdict returns the verifier's findings to the
coder, whose fix is verified without an operator; a verdict still failed after the default three
rounds settles `verification-failed`; a diverged verifier workspace records `not-run`; a failed
roadmap reconciliation keeps a verified run `succeeded`), `tests/swarm-runtime-controls.test.js`
(two retries, each told the failure, then `task-failed`; a zero bound fails at once),
`tests/swarm-reducer.test.js` (retry release, exhaustion and recorded no-retry replay),
`tests/swarm-runtime.test.js` (a question waits for its answer; an unanswered question resumes
on `no-reply` and settles) and `tests/swarm-subagent-executor.test.js` (member roster, own-patch
seeding, verifier bash and workspace divergence).
`tests/swarm-extension-source.test.js` pins the default `/swarm <task>` run to the isolated
lead+coder+verifier editing shape with its plan handoff, `proposed_patch` and
`verification_receipt` declarations,
pins `/swarm readonly <task>` to declare the `evidence_packet` its tasks must register, to ask the
lead for a `roadmapPlan` and the worker for checked change steps rather than execution, and pins
the published run view to forward the settlement's `unverified` detail and the candidate digest and
apply state, so a run cannot settle `succeeded` with an empty board, a failed run names its missing
evidence and an editing run names the candidate to apply.
`node scripts/check-types.mjs` passes, and the extension import policy accepts the two child-channel
surfaces.

## Fleet projection checkpoint

Fleet work lives in `/home/robert/GatPi-Fleet/.worktrees/swarm-projection` (`feat/swarm-projection`)
and is committed as `ff40eb4` (`feat(swarm): project read-only swarm runs in Fleet`).

- `src/protocol/index.ts`: `SWARM_SNAPSHOT_VERSION`, service/run/member/task/attempt/artifact/
  verification/alert/post DTOs, `SwarmSnapshot`, `SWARM_SERVICE_EVENT`, `SWARM_CHANGED_EVENT`, and an
  optional `SessionState.swarm`.
- `src/bridge/index.ts`: bounded validation and subscription for the service and changed events;
  malformed frames are ignored and `null` clears the projection.
- `src/dashboard/ui/views/swarm.ts`: read-only run list/detail with live, stale, disabled,
  unsupported and empty states; bodies are withheld.
- Offline fixtures and bridge/dashboard tests pass (`npm test`: 391 passed, 0 failed).

## Fleet-scope block, resolution and deferral decisions

The M4 Fleet projection was initially blocked by session scope, not by design. The target worktree
`/home/robert/GatPi-Fleet/.worktrees/swarm-projection` was outside the approved project roots, so the
write policy refused the dashboard view (`src/dashboard/ui/views/swarm.ts`) with
`write-like path outside repo`. At that checkpoint only the protocol DTOs and bridge subscription
were written, `tsc --noEmit` passed for those files, and no Fleet dashboard test result was claimed.
The blocker was resolved when the operator explicitly granted the GatPi-Fleet worktree scope; M4 then
completed and was committed as `ff40eb4` with `npm test` 391 passed / 0 failed and `tsc` passing.
The earlier refusal is recorded here so the ADR does not present the M4 checkpoint as a design
deferral or a successful projection.

M6 opt-in remote placement remains intentionally deferred rather than completed:

- **M6 opt-in remote placement** is explicitly outside the first release. It requires separately
  scoped partition, integrity and recovery controls; no remote placement path is implemented.

Roadmap item 7.1.1 remains shelved as deferred, not marked done. M5 goals 6.1.1–6.1.3 are
implemented and verified. The first release includes the read-only swarm, the governed isolated
mutation path and authenticated operator control; remote placement remains future work requiring
explicit scope and authorization.

## M5 authenticated operator control

M5 adds a narrow control path from Fleet to the owning Harness. It reuses the existing authenticated
device/session channel rather than creating a second command server:

- Fleet sends a typed `swarm` command with a stable `commandId`, an explicit `runId`, the run
  `expectedSeq` and optional `expectedState`, and an operator confirmation. Pause, resume and cancel
  must name the exact run id again; message names one member handle and bounded operator text.
- The Fleet server enforces device authentication, the selected session revision, the exact run
  target and the run's current sequence/state before it reaches the bridge. A missing publisher,
  disabled runtime or missing control capability is a refusal, never an empty success.
- The bridge forwards only that typed request on `swarm:control`. The owning Harness extension
  validates the command id, operation, confirmation, bounds and capability, then calls the existing
  `SwarmAdapter` service. The bridge has no generic shell, path or journal API.
- The runtime rechecks `expectedSeq`/`expectedState` and the confirmation before changing state, so a
  stale operator action cannot pause, resume, cancel or post to a replacement run revision. A refused
  stale target changes nothing.
- A successful command returns a bounded receipt bound to the command id and resulting run revision
  (`schemaVersion`, `operation`, `runId`, `state`, `seq`, `digest`, `ownerEpoch`, and post id/seq for
  a message). The Harness deduplicates repeated command ids with identical content; reuse with
  different content is refused. The gateway stores the typed result with its existing per-device
  receipt and returns `unknown` after transport uncertainty or restart, never replaying the action.
- The TUI swarm page offers pause, resume, cancel and message with confirmation and shows the
  operator-control capability. Android remains a read-only swarm consumer in this release: no
  Android swarm control surface is claimed until its own confirmation, receipt persistence,
  stale-target tests and physical-device acceptance are recorded.

Verification: Harness `tests/swarm-runtime-controls.test.js` covers stale sequence, state and
confirmation refusal plus pause/resume; Fleet `test/swarm-control.test.ts` covers typed validation,
revision and run stale guards, terminal/capability refusal and the returned receipt;
`test/bridge-events.test.ts` covers bridge forwarding and typed receipts; dashboard tests cover the
confirmed cancel and message path. Physical Android acceptance is explicitly unrun.
