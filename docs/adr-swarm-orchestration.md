# ADR: Native event-driven swarm orchestration

Status: accepted for the first read-only release.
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
   owns leases/ownership/budgets, and settles runs from journaled state. Models act only through
   typed operations (`swarm_orchestrate`, child `swarm_post`/`swarm_inbox`/`swarm_yield`).
2. **One append-only journal per run.** Events live under `.pi/swarm/runs/<runId>` with snapshots
   disposable and replay authoritative. The reducer is pure; projections are read-only.
3. **One authoritative writer per run.** Owner epochs, liveness and fencing prevent a second parent
   from writing. Recovery surfaces ambiguity instead of retrying blindly.
4. **Attempts delegate to `SubagentService`.** `SwarmSubagentExecutor` maps one swarm attempt onto
   the existing create/launch/wait/interrupt lifecycle, forwards only `PI_SWARM_*` capability
   variables, and resolves in-flight attempts from durable subagent metadata.
5. **Child collaboration is a capability channel.** The parent creates a private run-scoped control
   directory; the child writes typed posts/yields into `inbound/` and reads its bounded activation
   packet from `delivered/`. The parent re-validates every inbound record against the attempt it
   launched. Children never touch the journal or coordinator tools.
6. **First release is read-only.** Mutating members, proposed patches and apply receipts are refused
   until isolated candidate verification and explicit operator apply exist. Auto-routing stays
   default `off`; creating a run is an explicit `/swarm` operator action.
7. **Extensions reach swarm internals only through the boundary.** `SwarmAdapter` is the single
   allowlisted surface; it binds one durable service per boundary to the existing subagent service
   and role registry and stores the per-run parent session/launch context.
8. **Publication mirrors the roadmap pattern.** The owning Harness extension emits `swarm:service`
   and bounded `swarm:changed` snapshots on the Pi extension bus. Fleet consumes projections; it
   never schedules, settles or writes the journal. A missing publisher is `unsupported`, not empty
   success.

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
| Subagent-backed attempts | `src/swarm-subagent-executor.js` |
| Boundary surface | `src/integration-boundary/swarm.js`, `boundary.swarms` |
| Extension commands/tools/publisher | `.pi/extensions/reasoning-runtime/index.ts` |
| Child tools | `extensions/role-sidecar/index.ts` |

## Deviations from the handoff

- `boundary.swarms` uses the adapter's operation names rather than the illustrative `boundary.swarms`
  method list; behavior and validation are equivalent.
- The first release has no `/swarm apply` and no model-callable apply. The handoff allows deferring it
  until isolated candidate verification exists; refusing is the fail-closed behavior.
- `/swarm <task>` creates a bounded default researcher+worker run because a coordinator role is
  `handler-only` and cannot launch as a sidecar. Operators can create custom runs through the service
  and typed plan/assign operations.
- A partial integration config no longer yields partial run limits: constructor limits are merged over
  the full default set, so scheduler budget arithmetic can never produce `NaN`.
- `SUBAGENT_BRANCH_METADATA_FIELDS` gained six `swarm*` lineage fields so recovery can find attempts
  by durable subagent metadata.

## Open blockers and unrun gates

- ESLint is unavailable offline (`npm install --offline` not run), so lint is unverified.
- Fleet projection work is not started in this ADR's checkpoint; it is tracked separately.
- Real-provider execution is intentionally unrun: provider-free fixtures plus an offline real-RPC
  child exercise the executor without quota or network dependence.
- M3 mutation gates, M5 authenticated Fleet control and M6 remote placement remain deferred by design.

## Verification evidence

`tests/swarm-contracts.test.js`, `tests/swarm-reducer.test.js`, `tests/swarm-scheduler.test.js`,
`tests/swarm-journal.test.js`, `tests/swarm-child-channel.test.js`, `tests/swarm-runtime.test.js`,
`tests/swarm-runtime-controls.test.js`, `tests/swarm-subagent-executor.test.js` (fake adapter plus
offline real-RPC end-to-end through `SubagentService`) and `tests/swarm-adapter.test.js` pass.
`node scripts/check-types.mjs` passes, and the extension import policy accepts the two child-channel
surfaces.

## Fleet projection checkpoint (blocked)

Fleet work lives in `/home/robert/GatPi-Fleet/.worktrees/swarm-projection` (`feat/swarm-projection`),
which is outside this session's approved project scope. Two additive, typechecking changes were made
before the write policy refused the dashboard page:

- `src/protocol/index.ts`: `SWARM_SNAPSHOT_VERSION`, service/run/member/task/attempt/artifact/
  verification/alert/post DTOs, `SwarmSnapshot`, `SWARM_SERVICE_EVENT`, `SWARM_CHANGED_EVENT`, and an
  optional `SessionState.swarm`.
- `src/bridge/index.ts`: bounded validation and subscription for the service and changed events.

`tsc -p tsconfig.json --noEmit` passes for those files. Still missing and unrun: the dashboard swarm
page, offline Fleet fixtures, Fleet bridge/dashboard tests, and stale/unsupported UI assertions. The
write tool refused `src/dashboard/ui/views/swarm.ts` with reason `write-like path outside repo`, so
Fleet completion requires a GatPi-Fleet-scoped session or an explicit project-scope grant. This is the
exact blocker for roadmap M4; no Fleet test result is claimed.
