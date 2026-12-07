# GatPi Swarm — implementation handoff

**Audience:** Local coding AI with access to the GatPi-Harness, GatPi-Fleet and (if needed) GatPi checkouts  
**Prepared:** 2026-12-07  
**Status:** Proposed engineering specification; not an implementation or an assertion that any new API exists.  
**Primary objective:** Add an explicit, governed, event-driven multi-agent collaboration mode to the existing GatPi topology architecture, inspired by Google Antigravity `/swarm` but adapted to GatPi's stronger isolation, evidence, privacy and operator-authority model.

## 0. Instructions to the implementing agent

Treat this document as a design brief and implementation task, not as a request to create an unrelated framework. Inspect the actual local code, repository instructions, dirty working trees, installed runtime, and tests before changing anything. Local source is authoritative when it differs from public documentation or the proposed names below. Record baseline commit IDs, relevant uncommitted changes (without dumping secrets), existing APIs and test outcomes. Do not reset, stash, overwrite or discard user changes. Do not publish, push, deploy or modify global configuration without explicit authorization.

Implement in independently testable vertical slices. Prefer extending the existing integration boundary, role service, role contracts, topology registry, worktree pipeline, roadmap and evidence tools rather than copying them. Keep existing workflows behaviorally unchanged. Use the project's current JavaScript/TypeScript, Node and Kotlin conventions; do not introduce a broker, database service, framework, dependency or mandatory daemon unless the source audit demonstrates a specific need and the operator approves the architectural change. Avoid changing the GatPi runtime fork unless extension/RPC APIs demonstrably cannot provide a required capability. Where a requirement cannot be implemented safely, report the precise blocker and leave the feature fail-closed; do not simulate a successful execution or present a UI that claims it works.

Deliver actual code, tests, migration/rollback guidance, and docs in the local repositories. If working in an environment where changes are isolated proposals, deliver those proposals through the existing explicit apply path. Maintain a roadmap with acceptance criteria. Do not mark implementation complete on the basis of a mock, model assertion, passing isolated tests alone, or a successful patch proposal that has not been applied.

## 1. Source baseline and references

Public documentation reviewed on the date above:

- [GatPi-Harness README](https://github.com/Gattic/GatPi-Harness)
- [Role and topology wiki](https://github.com/Gattic/GatPi-Harness/blob/main/wiki/roles-topologies.md)
- [Multi-agent topology design](https://github.com/Gattic/GatPi-Harness/blob/main/docs/multi-agent-topologies.md)
- [Subagent lifecycle and API](https://github.com/Gattic/GatPi-Harness/blob/main/docs/subagents.md)
- [Topology cookbook](https://github.com/Gattic/GatPi-Harness/blob/main/docs/topology-cookbook.md)
- [Parallel evidence ADR](https://github.com/Gattic/GatPi-Harness/blob/main/docs/adr-parallel-evidence-topology.md)
- [GatPi-Fleet README](https://github.com/Gattic/GatPi-Fleet)
- [Google Antigravity Swarm documentation](https://antigravity.google/docs/swarm/)

This handoff was prepared from accessible public documentation, not a complete source checkout or an executed test suite. The paths and existing identifiers cited below are documented; proposed names, limits, schemas and integration points are recommendations. Verify the current local implementation, including any changes after the public snapshot. GitHub directory listings were not accessible in the research environment. The GatPi fork itself was not audited. This is not a request to reproduce Google's internal implementation.

### 1.1 Existing primitives to reuse

| Existing documented capability | Integration decision |
|---|---|
| `src/multi-agent-topologies.js`, `TopologyExecutionEngine`, `TopologyRegistry` | Preserve existing fixed graph execution; introduce a swarm execution strategy at the same architectural boundary. |
| `src/role-contracts.js`, `src/role-result-schemas.js`, `AgentRoleRegistry` | Use existing role v2 contracts, schema validation, revision pins and public result validation. |
| `src/subagents.js`, `SubagentService`, `SubagentTopologyExecutor` | Reuse sidecar launching, session/branch provenance, queueing, cancellation and immutable attempt receipts. |
| `src/session-branches.js`, `src/integration-boundary.js` | Add a narrow swarm service facade and keep branch/session provenance authoritative. |
| `src/role-topologies.js` | Register explicit swarm recipes or a compatible discriminated strategy definition, without silently changing DAG semantics. |
| `.pi/extensions/reasoning-runtime/index.ts` (documented extension path) | Discover actual registration point; add explicit commands, coordinator tools, widgets and lifecycle handling. |
| `ToolPermissionPolicy`, `TopologyMemoryPolicy` | Apply existing enforcement at both parent boundary and child sidecar; new tools are role-scoped. |
| `roadmapPlanGate` and parent-owned roadmap reconciliation | Require a validated initial plan before implementation; dynamic plan revisions are parent-owned and evidence-linked. |
| Existing worktree capture / preview / explicit verified apply | Reuse; never let peer messaging, a verifier, or topology settlement apply a patch to the parent tree. |
| `gitverify`, `test_runner`, role verifier, evidence binders | Validate exact artifacts and integrated candidate, then separately verify actual application. |
| Existing bg jobs, run monitor, provider queues and multi-login | Integrate lifecycle and resource accounting without spawning a parallel supervisor or bypassing quota policy. |
| Fleet `src/bridge/`, `src/protocol/`, `src/manager/`, `src/dashboard/`, `src/server/`, `src/relay/`, `android/` | Publish authoritative swarm projections, expose typed controls, aggregate host metadata and render views. |

Documented topology graphs already have schema-v3 joins, persisted node states, evidence-only projections and truthful partial outcomes. Role contracts/results remain v2. Subagent execution uses detached RPC sidecars. Settled attempt records are immutable; `continue`/`resume` create a new linked attempt. A typed child requires a valid `submit_role_result` for successful settlement. Fleet's bridge normally loads only in interactive sessions, not RPC children. Consequently the parent swarm publisher, not each worker's Fleet bridge, must supply swarm-member visibility.

## 2. Target semantics and non-goals

A swarm is a durable collaboration run containing named logical members and versioned task assignments, with a journaled board that supports direct peer communication and deterministic scheduling. A member may perform many separate subagent attempts during its lifetime. Workers can request missing inputs, publish interface decisions, receive reviews, repair outputs and hand off artifacts. A coordinator plans and manages the work; the runtime enforces authority and termination. No provider request is made simply because a member is waiting.

Preserve fixed DAGs for known workflows. A swarm is appropriate when dependency discovery, feedback or negotiated interfaces are valuable. Do not make all topology runs dynamic. Represent the current dependency graph as a DAG of task/artifact prerequisites even if the **communication graph** has cycles. Correction cycles create new task or artifact revisions; they do not introduce execution dependency cycles. A static DAG may later contain an explicit swarm node or a swarm may dispatch an existing DAG through a parent-controlled adapter, but composition is optional and not needed for the first release. Never enable arbitrary recursive delegation from a child.

Explicit non-goals for the first release: automatic swarm routing; uncontrolled worker creation; shared writable parent checkout; remote worktree execution; autonomous publish/push; automatic durable memory promotion; raw transcript replication; full provider replay; a general distributed consensus system; and unrestricted worker-to-worker tool calls. Do not weaken existing project policy or rollout gates to implement this feature.

## 3. Architecture and ownership

```mermaid
flowchart TD
    User[Operator / parent Pi session] --> Boundary[Existing integration boundary]
    Boundary --> DAG[Existing DAG execution]
    Boundary --> Swarm[Swarm execution strategy]
    Swarm --> Plan[Role contracts / roadmap / policy]
    Swarm --> Journal[Durable event journal + projections]
    Swarm --> Scheduler[Deterministic scheduler / leases / mailbox]
    Scheduler --> Roles[Existing SubagentService / RPC sidecars]
    Roles --> W1[Worker A]
    Roles --> W2[Worker B]
    Roles --> V[Verifier]
    W1 --> Journal
    W2 --> Journal
    V --> Journal
    Scheduler --> Monitor[Deterministic progress monitor]
    Roles --> Artifacts[Existing isolated patch capture / evidence]
    Artifacts --> Candidate[Isolated integration candidate]
    Candidate --> Gate[Exact artifact verification]
    Gate --> Approval[Explicit parent apply + post-apply verification]
    Journal --> Publisher[Harness swarm event publisher]
    Publisher --> Bridge[Fleet bridge / host relay]
    Bridge --> Manager[Fleet manager + gateway]
    Manager --> TUI[Terminal TUI]
    Manager --> Phone[Android]
```

### 3.1 Harness owns orchestration

The authoritative run journal, state reducer, scheduler, role membership, admission policy, task graph and artifact decisions belong to Harness. A coordinator model proposes changes through typed tools; it is not trusted to enforce state transitions. Parent-side deterministic code owns durable transitions, process control, permissions, accounting, settlement and roadmap reconciliation.

The initial implementation uses a single authoritative writer per run, co-located with the parent session. Use the existing storage and private file/locking abstractions if sufficient. If adding a module, plausible names are `src/swarm-runtime.js`, `src/swarm-journal.js`, `src/swarm-scheduler.js`, `src/swarm-contracts.js` and `src/swarm-projection.js`; these are organizational suggestions, not verified existing paths. Prefer fewer modules if the actual source makes that clearer. Do not create a parallel general-purpose role registry or worktree manager.

### 3.2 GatPi runtime owns execution

Continue using the current Pi provider/session/tool interfaces and Role v2 sidecar. The local AI must inspect whether `continueSubagent`, `resumeSubagent`, existing RPC steering and session retention can safely supply a new bounded activation with preserved conversation. If exact continuation is unavailable for a role, create a new linked attempt with a scoped context packet and label the continuity mode explicitly. Never fake session continuity by reusing an ID or appending to a settled record. Persisted role revision mismatch must fail closed, not silently adopt a new prompt.

### 3.3 Fleet owns management, not swarm truth

Fleet consumes an explicit versioned snapshot/event projection, provides operator UI and routes authorized commands to the owning Harness session. A dashboard, gateway or Android process must not run a second swarm scheduler, decide success, or write the event journal. The existing Fleet relay is a transport for host-local state/control, not an implicit distributed worker scheduler. No mandatory Fleet process for a local swarm. Closing Fleet must not cancel the owning Harness swarm.

## 4. Data model and contracts

Use existing IDs, schemas, and conventions where applicable; add separate swarm schema versions so legacy topology and role packets remain readable. These field names are a proposed wire contract to refine against local code. Validate at every trust boundary. Use explicit discriminated unions, not optional fields that permit ambiguous operations.

| Entity | Required information |
|---|---|
| `SwarmRun` | run ID, topology/recipe ID and version, parent session/branch, owner epoch, creation time, state, plan revision, policy/profile revision, budgets, journal sequence, terminal reason, roadmap binding |
| `SwarmMember` | stable member ID, unique handle, group IDs, role ID/revision, effective permissions, requested/effective model/effort, status, current attempt ID, mailbox cursor, workspace/artifact references |
| `SwarmTask` | ID + revision, owner, scope, dependency references, acceptance criteria, expected artifact types, priority, status, correction lineage |
| `SwarmPost` | post ID, run ID, sequence, author ID, resolved recipients, kind, bounded public payload or scoped content ref, causal correlation, task/artifact refs, visibility classification |
| `SwarmAttempt` | logical member ID, task revision, activation ID, existing subagent ID, predecessor attempt, lease epoch, queue/usage receipts, continuity mode, delivered post sequence IDs |
| `SwarmArtifact` | ID/revision, producer attempt, type, immutable digest, base/source fingerprint, changed paths or evidence references, validation state, supersession lineage |
| `SwarmVerification` | candidate digest, verification policy/checker revision, verifier attempt, checks and outcomes, environment fingerprint where relevant, acceptance status |

Identity is independent of presentation: handles are unique and human-friendly, IDs are stable, attempts are never reused. Resolve `@handle`, `@group`, `@all` to recipient IDs when accepting the event. Persist recipient IDs to avoid retroactively delivering an old group message to newly added members. A retired handle cannot be silently reassigned to another identity. Use explicit membership revisions. For operator messages, record a distinct authenticated principal, not a model-supplied sender string.

### 4.1 Suggested event envelope

```json
{
  "schemaVersion": 1,
  "runId": "swarm_example",
  "seq": 42,
  "eventId": "evt_example",
  "type": "swarm.post.accepted",
  "recordedAt": "2026-12-07T06:00:00Z",
  "ownerEpoch": 3,
  "actor": {"kind": "member", "id": "member_api"},
  "idempotencyKey": "attempt_12:post:3",
  "causationId": "evt_prior",
  "correlationId": "task_api_r2",
  "payload": {
    "postId": "post_example",
    "kind": "interface_proposal",
    "recipientIds": ["member_ui", "member_coordinator"],
    "taskId": "task_api",
    "taskRevision": 2,
    "contentRef": "content_example",
    "contentSha256": "<sha256 of validated content>"
  }
}
```

The example identifiers and digest placeholder are explanatory, not executable fixtures. Sequence ordering is authoritative within a run; timestamps are for display/diagnostics, never concurrency control. Persist source attribution and schema version. An event ID or idempotency key cannot be reused with different content. Reject stale owner epochs and duplicate mutations. A replay must deterministically reconstruct the same public state without model calls, commands, patch application, or duplicate delivery.

Suggested event families: run created/plan approved/paused/resumed/cancel requested/settled; member registered/retired/profile changed; task assigned/revised/blocked/settled; post accepted/mailbox delivery acknowledged; attempt reserved/launched/settled/reconciled; artifact registered/superseded; verification recorded/invalidated; budget/quota blocked; watchdog findings; explicit application receipt recorded. Keep event payloads bounded; do not make logs contain private chain-of-thought, raw tool I/O or hidden system prompts.

## 5. Board, messaging and privacy

Google's relevant behavioral inspiration is a shared named-agent board, mention-triggered wakeups and separate verification. GatPi should implement a scoped collaboration board, not a broadcast of every agent's context.

Supported message kinds: assignment, question, answer, interface proposal/decision, blocker, dependency request, progress summary, artifact ready, review finding, correction request, verification result, operator instruction, system notice. A post is data, not executable code, policy authority or proof of verification. Free-form message content cannot expand permissions, override a role contract, mutate a roadmap, launch a worker, request secrets, or approve a patch. Only validated, independently authorized operations can do these things.

Use separate projections:

1. **Private execution content:** bounded messages required for a recipient to act; store only explicitly submitted collaboration content in a private, local, run-scoped store. Do not copy session transcripts or raw prompts. Apply the existing scanner, path policy, size caps and retention policy. Store content separately from metadata when needed for compatibility with transcript-free public DTOs. The new store is episodic work state, not canonical memory.
2. **Public-to-swarm projection:** only approved/validated message fields and content required by a role. The default model context is its own brief, relevant unread messages, accepted decisions, scoped dependency evidence and its own continuation context. A shared board is not an entitlement to every payload. Restrict sensitive posts or omit their body; all members may see permissible metadata.
3. **Fleet projection:** default to metadata and explicitly safe, bounded public summaries; never raw transcripts, full prompts, private reasoning, secret-bearing content, absolute workspace/session paths or raw tool output. A user-facing board body may be shown only through existing authenticated access and a deliberate privacy policy; no automatic forwarding to Hermes. Provider packets must satisfy existing redaction and context limits.

Make message limits configurable and explicit. Suggested initial caps: 8 KiB validated post body, 32 posts / 32 KiB per activation projection, no arbitrary binary attachment through board; larger items must be existing artifact/evidence references. Apply bounds before allocation/parse where practical, plus per-run/per-member rate limits. If a message is rejected or truncated, return a typed reason; never silently drop required input. References are run-scoped opaque IDs, not arbitrary file paths or remote URLs.

Preserve independent verification: a verifier gets exact artifact and evidence inputs before reading persuasive worker conclusions wherever the current evidence-only policy requires it. A worker's `tests passed` text is never an executable checker receipt. Do not let a board become durable Obsidian/Hermes memory automatically. Redact before provider/Fleet/advisor egress; use existing private storage helpers and link/special-file rejection. Treat peer and remote content as untrusted, including control characters, terminal escapes and Markdown links.

## 6. Scheduling and state machines

### 6.1 Logical member versus attempt

Proposed member states: `registered`, `runnable`, `active`, `waiting`, `blocked_dependency`, `blocked_quota`, `blocked_approval`, `paused`, `retired`, `failed`. Existing subagent attempt states remain unchanged. Task completion is separate from member state: a member can be waiting after delivering an artifact and be awakened for correction. A retired member is terminal; replacement gets a new ID. Quota-blocked is not an error-loop or ordinary waiting. `waiting` means no inference is being requested and no execution slot is occupied; the implementation may retain a safe idle session handle if existing APIs support it, but must not claim that a retained process has exited.

Run states: `created`, `planning`, `running`, `paused`, `blocked`, `cancelling`, `succeeded`, `partial`, `failed`, `cancelled`, `timed_out`; use existing spelling conventions at actual implementation. A proposal accepted by verifier and a proposal applied to the parent are separate outcome dimensions. `succeeded` for a proposal workflow means its declared scope was verified, not that the parent has changed. User-visible status must state `verified proposal; not applied` until an explicit apply receipt exists. An apply-required objective cannot claim success before that receipt and actual parent verification. An unexecuted gate is unchecked, not passed. Mutating runs must not become partial-success merely because some patches were produced.

### 6.2 Event-driven activation

- A post is durably accepted before a recipient is made runnable. Assignments, relevant mentions, satisfied prerequisites and explicit resume can request activation. A wake request alone cannot bypass pause, budget, policy, quota or dependency barriers.
- Coalesce multiple pending wakeups for the same member into a bounded delivery packet. Permit at most one active activation per member. A message arriving during execution is durably queued for the next activation; use existing steering only when explicitly required and safe. Never inject unsolicited user messages into the parent conversation.
- Before launch, atomically reserve an activation ID, owner epoch, resource budget, member lease and exact delivered-message range. Use preflight and existing global queue. Launch through `SubagentService`; attach existing subagent ID and receipt. Do not hold a file lock during provider inference or tool execution.
- Acknowledge delivery only after the child launch/receipt establishes the packet was accepted, using the actual RPC contract. If a crash occurs between provider delivery and acknowledgement, redelivery is possible; preserve stable message IDs and label ambiguity. Guarantee at-least-once delivery with idempotent control-plane effects, **not** exactly-once model inference or external tool effects. Do not blindly re-execute uncertain mutation or tool operations.
- On settle, accept only the current fenced attempt, validate role result and artifact receipt, release capacity only when the underlying service confirms process settlement, persist outcome and schedule dependent work. Late events cannot revive a retired member, overwrite a terminal attempt or resurrect a cancelled run.
- When there are no eligible messages/tasks, wait for events, not periodic LLM prompts. Timers are for deadlines, reconciliation and watchdog checks only. A waiting member consumes no inference calls; any idle process memory must be accounted for separately.

### 6.3 Dependency and correction semantics

Require a versioned initial plan and assignment scopes before any mutating attempt. New tasks and dependency edges are explicit coordinator proposals that the parent validates against policy and acyclicity. A task consumes a specific artifact revision/digest; superseding it marks dependent results or verification stale and causes bounded rework. Detect dependency cycles before accepting a graph revision, and detect communication deadlock separately (all waiting, unresolved prerequisites, no eligible events). Do not consider any conversational `done` message sufficient for settlement.

Use deterministic runnable selection with stable ordering and fairness (e.g. priority then ready sequence with bounded aging); avoid starvation from broadcast storms. Separate dependency readiness, resource admission, execution, and verification. An independent verifier can issue a structured correction request linked to the exact artifact; the coordinator schedules a new correction attempt. Correction caps are configurable for generic swarm runs; do not silently change the documented uncapped specialist-task workflow. Integration with specialist tasks must respect their separate policy and budget authority or be explicitly unsupported initially.

### 6.4 Progress monitor

Use a deterministic monitor first, optionally requesting bounded coordinator reasoning only after a concrete finding. It checks queued/running attempts, queue and quota status, dependency graph, unread messages, deadlines, leases and evidence progress. Do not conflate a silent provider inference with a stalled child. Detect genuine quiescence, stale leases, repeated correction loops, all-blocked states and exhausted budgets. Deduplicate alerts by state/epoch, and use existing run monitor semantics where possible. A monitor cannot spawn arbitrary workers, increase budgets, apply changes or auto-resume an interrupted run. On unresolved stagnation, pause and report a specific actionable reason rather than repeatedly waking every member.

## 7. Durable storage, ownership and recovery

Prefer existing private integration storage/atomic-write helpers. A possible layout under the existing project-private ignored runtime area:

```text
.pi/swarm/
  runs/<run-id>/
    manifest.json
    events.jsonl
    snapshot.json
    content/<opaque-id>.json
    owner.lock
```

Reuse existing subagent records, worktree manifests, evidence and result packets by stable references; do not copy them into a second truth store. This layout is proposed only. Private permissions/ACLs, symlink rejection and safe root resolution apply. Ensure the feature never modifies tracked project files except via existing explicit patch application. Use an append-only event log with a single serialized writer, monotonically increasing sequence and durability at the commit boundary (flush/fsync according to existing policy). Write snapshots atomically after durable events; snapshots are disposable projections, not authority. On restart, replay a valid prefix, detect corruption/gaps and surface recovery state; do not silently truncate history. An interrupted final record should be quarantined/preserved and handled by an explicit repair rule. Bound read sizes and replay; use snapshot sequence/digest and schema version to validate catch-up.

Owner reservation must be exclusive across concurrent local sessions, with process identity, boot identity where supported, and monotonically increasing fencing epoch. Reuse existing lease mechanisms where safe. Unknown ownership is not permission to steal. Only reclaim when prior ownership is provably gone or a deliberate operator recovery procedure resolves ambiguity. Expired heartbeat alone is not proof of death. Persist launch intent before side effects and reconcile against existing subagent receipts/process identity after restart. If an uncertain attempt could still run or mutate, block replacement until resolved. Recovery defaults to read-only inspection and explicit resume; preserve worktrees and evidence for failed/interrupted attempts. A dashboard restart or SSH disconnect is not a child crash. A remote host partition does not authorize rerouting or duplicate execution.

Do not claim that closing the parent Pi leaves the scheduler alive unless an actual separately supervised lifecycle is implemented and tested. MVP: parent lifetime owns active orchestration; durable run can be inspected/reconciled/resumed after parent exit. Harness shutdown/reload must release or reconcile leases safely and never duplicate work. Fleet must show last known state with staleness. Retention/cleanup is explicit, manifest-first and refuses active/recovery/evidence-referenced data; do not delete sessions or unapplied worktree artifacts.

## 8. Workspaces, integration and verification

The differentiator from Antigravity is preserving isolated mutation by default. Read-only roles use existing shared-readonly policy; mutation-capable roles must use existing isolated worktree mechanism. Prefer explicit file/module ownership and enforce allowed paths before launch and again at patch capture. Path overlap is checked by canonical repository-relative path, including rename pairs, case sensitivity, symlinks and untracked files. Shared interfaces are separate owned tasks; overlap is allowed only after deliberate serialized reassignment with explicit scope revision. Ownership is not a security sandbox: rely on actual role tool/path guards and containment limitations; do not advertise unavailable containment, especially Windows.

Reuse documented parent HEAD/status/source fingerprints and bounded snapshot seeding for staged, unstaged and safe untracked content. Every patch records exact base and content hashes, changed-path manifest, author attempt, role/contract revision and scope. Preserve user modifications and reject a changed parent baseline at application time. Do not use force checkout, reset, automatic stash, unreviewed merge or raw shell patching to get past a conflict.

Integration must not assume two individually valid patches are composable. Build a dedicated isolated integration candidate from a recorded common baseline, applying selected immutable patches in deterministic dependency order through the existing validated patch mechanisms or a narrow candidate-only extension. Detect conflicts and semantic failures; correction creates a new revision. A dependent worker needing a predecessor change must receive a validated, pinned candidate/artifact rather than assuming it is visible in its own worktree. Initially restrict mutation swarm tasks to independent patches if candidate dependency materialization is not yet supported; fail closed on unsupported dependency patterns.

Verify the candidate using existing test runner/git verification/evidence gates. Bind the verification receipt to the **integrated candidate digest**, checker policy/version and baseline. Record pass/fail/not applicable/not run separately. Any accepted content change invalidates prior relevant verification. Require independent verifier approval and deterministic required check receipts; do not substitute model confidence. An integrated candidate should yield one composite proposed patch compatible with the existing parent preview/apply mechanism. If existing APIs only support individual patch artifacts, extend that mechanism narrowly or defer mutating swarm release. Do not apply multiple parent patches independently against a changing baseline and pretend the original verification still covers them.

Final application is a separate explicit operator action. Preview must revalidate exact digest, scope, source/status fingerprints and conflict checks. Reuse existing rollback-on-post-apply-failure semantics; ensure composite apply restores touched parent bytes and index state as required by the existing contract. Verify actual applied state, record receipt, and distinguish `accepted`, `applied`, `apply failed/rolled back`, `stale`, `not applied`. No implicit `git commit`, push, publish, deployment or project memory promotion. Retain candidate and receipt until cleanup is explicitly safe.

## 9. Governance, capacity and configuration

All new launch paths honor role v2 validation, rollout stage, mutation mode, sidecar availability, current topology enablement, provider/account policy and local project policy. Preserve the existing automatic router default `off`. Proposed additional `PI_SWARM_ENABLED=0|1` defaults off; disabling prevents new starts/activations, safely pauses or drains already admitted work according to documented semantics and leaves recovery/evidence inspectable. Do not bypass existing `PI_ROLE_*` or `PI_MULTI_AGENT_TOPOLOGIES_ENABLED` rollback controls. No automatic migration from existing DAG runs into swarms.

Suggested conservative starting defaults (policy proposals, not measured optimal values): 2 concurrent model attempts per run subject to existing global concurrency (the docs describe a default RPC concurrency of two); up to 4 worker members, one verifier and deterministic monitor, 2 correction rounds per task, 64 total activations, 512 posts, 30-minute wall-clock run deadline, bounded post/context sizes per section 5. Explicit per-run override only within existing role/global policy; validate numbers and reject unsafe unbounded values for the generic mode. Track active member count and total attempts separately. Use a shared host/provider admission controller, not a new uncoordinated provider pool. Enforce queue wait, per-role model/tool budgets and timeouts via current mechanisms. For a hard token/spend cap, reserve conservative upper bounds only where provider/runtime can enforce them; otherwise clearly label advisory estimates, stop new admissions at the observed threshold, and do not promise exact caps. Missing price is unknown, not zero. Aggregate usage using existing session receipts and deduplicate by stable underlying IDs. Distinguish API-equivalent estimate from actual billed cost or subscription quota.

Role model/effort selection follows current role resolver and per-role overrides; do not silently replace canonical role profiles with Antigravity inheritance. Explicit alternative models may be chosen only through existing policy/preflight. Change a waiting member's profile only for a new linked attempt; record old/new requested and effective selection, role revision, and reason. Running child model remains fixed if required by existing contract. Preserve provider cooldown and queue behavior; no account switching merely to evade a provider limit. Quota exhaustion surfaces once, pauses the affected member, and requires a policy-eligible explicit resume or existing authorized retry semantics. Do not retry indefinitely. Report blocked dependencies, resources and stale evidence separately.

## 10. Commands and API surface

Use current extension command syntax and typed boundary conventions. Suggested operator commands (all new, not existing):

```text
/swarm <task>
/swarm status [run-id]
/swarm board [run-id]
/swarm members [run-id]
/swarm graph [run-id]
/swarm message <run-id> <recipient> <text>
/swarm pause <run-id>
/swarm resume <run-id>
/swarm cancel <run-id>
/swarm artifacts <run-id>
/swarm recover [run-id]
/swarm export <run-id>
/doctor-swarm
```

Optional explicit profile/scope changes and patch preview/application should reuse current commands where feasible. If adding `/swarm apply`, it must call the exact existing explicit verified apply service with authenticated operator confirmation; never register apply as a model-callable tool. Use explicit run/member IDs for mutations rather than ambiguous `latest`. No destructive cleanup command without existing confirmation conventions. Cancel is distinct from pause (pause prevents admissions; running attempts drain or are explicitly interrupted according to documented policy); provide truthful pending receipts. Reject unknown operations rather than treating them as prompts.

Proposed `boundary.swarms` surface: `create`, `get`, `list`, `post`, `proposePlan`, `assign`, `requestCorrection`, `pause`, `resume`, `cancel`, `reconcile`, `subscribe`, `export` and read-only artifact/status projection. Use existing service patterns instead if naming or boundary architecture differs. Model-callable coordinator tools should be narrow typed operations scoped to the owning run. Worker sidecar tools should only allow `swarm_post`, `swarm_inbox` (bounded scope), and typed yield/block/report operations if needed. Tool handlers authenticate the actual member/attempt from runtime context, not from arguments. The role result contract remains authoritative; do not reinterpret a generic yield as `submit_role_result` success. A safe initial design can settle each activation through a typed result carrying an explicit disposition and derive logical waiting state from it; extend schemas versionedly if needed. Child-side direct access to journal or unrestricted tool execution is forbidden. Sidecars must not acquire coordinator tools or the general delegation tool.

## 11. Fleet integration

Documented bridge currently exists only on interactive Pi sessions. Publish swarm state from the owning Harness extension via the Pi extension event bus, analogous to roadmap publication. Proposed event names: `swarm:changed`, `swarm:service`; inspect existing event patterns before finalizing. The publisher reports bounded summary + sequence, explicit capabilities, last update, counts by state, blockers, approvals and latest safe board metadata. A selected-run detail request can return paginated members/tasks/posts/artifacts and a communication graph with edges derived from accepted recipient IDs. Use opaque run/member IDs and cursor/sequence-based snapshot/patch resync. A missing publisher is `unsupported`, not an empty successful swarm. Offline hosts keep last-known values with timestamp and stale label.

| Fleet area | Work |
|---|---|
| `src/bridge/` | Subscribe to owning Harness publisher; expose scoped status/detail/control; authenticate using existing local socket/named-pipe security. |
| `src/protocol/` | Add typed versioned swarm DTOs/capabilities, strict size and schema validation, snapshot + patch sequencing. |
| `src/manager/` | Aggregate/deduplicate by host + run ID; link logical members to subagent records; do not count attempts as interactive sessions. |
| `src/relay/`, `src/manager/remote/` | Relay host-local queries and typed operations over current SSH transport, with version compatibility and explicit resync. |
| `src/dashboard/` | Swarm list/detail view, board with sender/recipient/kind/sequence, filters/follow mode, member/task/dependency and artifact verification panels; status summary on existing sessions/jobs views. |
| `src/server/`, `api/` | Extend existing authenticated HTTPS/WSS and command receipts; validate run membership/scope on owner host. No generic shell or path API. |
| `android/` | Kotlin/Compose state and UI parity: list, board, members, blockers, approvals, authenticated message/pause/resume/cancel controls; retain existing G1 read-only posture. |

Initial Fleet release is read-only. Add control after Harness commands are stable and end-to-end authorization tests pass. Do not let Fleet replay a side-effecting command automatically on reconnect: stable command ID, owner epoch, explicit receipt lookup, ambiguous result surfaced. Respect current confirmations for abort/restart and existing approval UI; a stale operator action must not target a replacement run/session. Version negotiation must fail safely with older clients, bridges, relays and server; update documentation with deployment order and `/reload` requirements. Preserve normal session discovery, jobs, roadmap, resource stats and quota UX when swarm disabled. Integrate with existing fixtures and scripted model offline E2E tests. Physical Android/device acceptance remains separately required for background notifications.

## 12. Remote execution — optional subsequent milestone

Fleet already supervises SSH-connected hosts; that is not the same as distributed execution of one swarm. Phase 1 runs all child attempts on owner host, while Fleet can view separate swarms on any connected host. Later, design remote placement behind an executor interface that exposes host capabilities and explicit operator trust. Keep one home journal owner, fenced leases, stable activation IDs, authenticated host enrollment and idempotent receipts. Remote execution requires a verified source snapshot/digest, approved artifact transfer, host-local isolated worktree, versioned role/contract and provider/profile resolution; never transfer credentials, private session paths, transcripts or arbitrary untracked files. Restrict transfer to existing privacy/patch policy. Validate hashes on both ends and do not assume common filesystem paths or identical environment. Remote agent never writes home parent checkout. Network partition means unknown outcome, not immediate retry; reconcile first, fence stale owner, quarantine artifacts from invalid epochs. No automatic leader election in the MVP. Test disconnected/reconnected host, stale/duplicate receipts, cross-host version mismatch, conflicting patch, and partial transfer before enabling. Remote executor is opt-in and must not be necessary for local swarm acceptance.

## 13. Implementation milestones and release gates

| Milestone | Scope | Exit gate |
|---|---|---|
| M0 — audit | Trace topology/role APIs, sidecar continuation, worktree/verification, roadmap, privacy, Fleet protocols. Record baseline and ADR. | Existing tests recorded; design mapped to real files with unresolved blockers. |
| M1 — pure kernel | Versioned schemas, reducer, event journal, member/task states, mailboxes, graph validation, deterministic scheduler with injected fake executor. | Provider-free replay, dedupe, wakeups, cycle detection, quota and cancellation tests. No production routing. |
| M2 — local read-only swarm | Existing role sidecars, explicit start, durable board, correction and waiting, status/doctor, recovery, privacy. | Offline real Pi/RPC E2E plus existing checks; no parent writes or memory promotion, no inference while idle. |
| M3 — governed mutation | Roadmap gating, isolated patches, candidate composition, independent artifact-bound verification and explicit application. | Dirty baseline, conflicts, stale digest, forbidden paths, failed verify/rollback tests and exact evidence. Mutation stays disabled if any gate is unavailable. |
| M4 — Fleet read-only | Versioned publisher, TUI, relay, gateway and Android projections. | Offline E2E, stale/offline behavior, no raw private data, old peers remain compatible. |
| M5 — operator control | Authenticated scoped commands, receipts, confirmations, mobile UI parity. | No duplicate actions after reconnect, no unauthorized state transitions; real-device acceptance explicitly recorded. |
| M6 — opt-in remote placement | Host selection, source/artifact transfer, remote lease fencing and reconciliation. | Partition and integrity negative controls; explicit operator approval. Independent follow-up, not required for initial release. |

Keep each milestone behind a narrow feature capability. Do not prematurely expose a working-looking `/swarm` if M2 is not operational. Existing manually selected role runtime and router defaults remain unchanged. Use the existing release scorecard and doctor/rollout reporting conventions; distinguish configured authority from evidence eligibility. No automatic promotion based on fake runs. Rollback disables admission, settles/reconciles owned active attempts safely, retains journals/worktrees/receipts, and leaves DAGs and other features operational.

## 14. Test and evaluation matrix

Use injected deterministic executors and a fake clock for kernel tests; real Pi with local scripted provider for integration; optional explicitly authorized live provider smoke/benchmark separate. Include negative controls that demonstrably fail when the safeguard is removed. No credentials/network needed for deterministic tests. Record unavailable prerequisites and skipped cases as such.

| ID | Acceptance case | Required result |
|---|---|---|
| S01 | Create 2 read-only members, A posts to B, B replies, verifier receives evidence | Actual peer exchange, ordered board, valid role receipts, no mutation. |
| S02 | All members wait for 30 simulated minutes | Zero new inference/launch calls; no busy loop; monitor only reports actionable blockers. |
| S03 | Concurrent posts and duplicate idempotency keys | Stable monotonic sequence, exact logical recipients, no duplicate control effect. |
| S04 | Mention while member active; burst of posts; self/broadcast loop | One active attempt, bounded coalescing, rate/activation caps, no starvation. |
| S05 | Member wakes after settling an earlier attempt | New linked subagent ID; prior immutable receipt unchanged; truthful continuity mode. |
| S06 | Crash before/after reservation, launch, delivery ack, settle and snapshot | No unsafe duplicate launch, deterministic reconciliation, ambiguity surfaced, no fake success. |
| S07 | Competing owners, stale lease, reused PID, late event | Reject stale epoch and uncertain owner takeover; no terminal resurrection. |
| S08 | Task cycle; dependency artifact revision superseded | Reject cycle; invalidate stale dependents and verification; bounded rework. |
| S09 | Missing checker, failed checker, fabricated pass in message | Required gate not passed; no false completion. |
| S10 | Worker spoofing sender or asking peer to bypass policy; unauthorized new tool | Denied by runtime; no privilege elevation or arbitrary delegation. |
| S11 | Secret/canary in hidden prompt, path, raw tool output, board and artifact | Forbidden content excluded from logs/DTO/provider/Hermes egress per policy; private stores protected. |
| S12 | Quota error, queue saturation, unsupported profile, exhausted budget | Typed blocked/failed state, no retry storm or policy bypass, correct accounting. |
| S13 | Concurrent isolated patches over dirty parent (staged, unstaged, safe untracked) | Parent unchanged until explicit apply; existing worktree guarantees preserved. |
| S14 | Conflicting patches or path ownership overlap | Refused or correction requested; no forced merge. |
| S15 | Candidate verifier passes, candidate edited afterwards | Receipt invalidated; cannot apply stale artifact. |
| S16 | Composite explicit apply followed by failed post-apply check | Existing rollback guarantees; no unintended change to user files/index; retained evidence. |
| S17 | Coordinator fails or is cancelled while attempts run | No new admissions, cancellation/reconciliation receipts, preserved artifacts, truthful final state. |
| S18 | Feature disabled and existing DAG/subagent/role tests | Legacy behavior and metrics unchanged; journals inspectable. |
| S19 | Fleet owner has RPC children with no interactive bridges | All swarm members visible via parent projection; no duplicate session or usage accounting. |
| S20 | Fleet/relay restart, stale snapshot, missing capability, old protocol | Resync or explicit unsupported/stale; no crash or inferred success. |
| S21 | Malformed remote frame, oversized payload, terminal injection, stale control ID | Strict validation, sanitized rendering, scoped rejection; unrelated sessions unaffected. |
| S22 | Android message/cancel/approval from authorized and unauthorized clients | Same host-side policy, command receipts, confirmation and stale-target protection as TUI. |
| S23 | Parent exit/reload and explicit resume | No autonomous resume assumption; reconcile exact attempts, preserve journal/evidence. |
| S24 | Cleanup with active or referenced artifact | Refused; no session transcript deletion. |
| S25 | Planner omits valid roadmap; dynamic plan changes; settlement races | No mutation before parent gate; exact roadmap revision/binding; no completion of unrelated parent work. |
| S26 | Independent verifier rejects worker output, correction then passes | New artifact revision, prior failed receipt retained, exact integrated candidate verified. |
| S27 | Attempt to modify role contract/model mid-flight | Existing pinned revision and profile rules enforced; no silent mutation. |
| S28 | Export then replay into read-only fixture | Same state digest, causal trace and graph; no model/tool calls or side effects. |
| S29 | Proposal verified but never applied | UI and evidence explicitly say not applied; apply-required objective not complete. |
| S30 | Remote host partition after launch (M6) | Unknown until reconciliation, no duplicate remote execution, reject stale epoch. |

Documented existing commands to confirm locally before use:

```bash
# GatPi-Harness (run from its checkout)
node scripts/check-all.mjs
node tests/multi-agent-topologies.test.js
node tests/topology-policy-conformance.test.js
node tests/role-runtime-benchmark.test.js
node scripts/benchmark-role-runtime.js --fixture-only
# On an appropriate POSIX setup, with required real Pi/TUI dependencies:
PI_CHECK_TUI=1 node scripts/check-all.mjs

# GatPi-Fleet (run from its checkout)
npm run check
npm run build
npm test
npm run test:e2e
```

Use actual package scripts where local paths have changed. Keep new test commands in the repositories' normal checks. No test was run when preparing this handoff.

### 14.1 Benchmark against existing DAG rather than promise speedup

Use matched task fixtures and compare ordinary single-agent, current DAG fan-out/fan-in and swarm strategies. Include independent work, dependency-discovery work, contradictory evidence, integration conflicts, and expensive feedback loops. Control model/profile/effort and input scope where possible; report stochastic live runs separately from deterministic orchestration benchmarks. Measure wall time, queue time, critical path, active inference time, total model/tool calls, tokens by category, cache/cost where available, number of posts, bytes projected, rework, verified artifact acceptance, false success, unauthorized effects and time to recovery. Report median/tail with sample counts; no claims of live model quality from fake executor tests. Require zero observed policy violations and false-success cases in the deterministic suite, and compare actual quality/cost tradeoffs before defaulting to any route. Success is not maximum parallelism.

## 15. Example user workflow (proposed)

```text
/swarm Implement feature X across API, UI and tests. Use existing role
contracts, isolate all mutations, establish public interfaces first,
and independently verify the combined proposal. Do not apply it.
```

1. Parent validates feature gates, planner contract and roadmap; operator has explicitly invoked swarm. Coordinator creates `@api`, `@ui`, `@tests`, `@verifier` with bounded briefs, acceptance criteria and scope. Runtime creates a private journal.
2. `@api` and `@ui` negotiate the interface via typed posts; accepted contract revision is bound to dependent tasks. `@tests` can build fixtures independently as dependencies permit.
3. Workers settle attempts with valid results, isolated patch and evidence refs. Logical members wait without further model requests. The coordinator can answer operator questions while worker attempts run, subject to parent/runtime capabilities; verify this in real E2E rather than assuming it.
4. Integrator builds isolated composite candidate. Verifier reports a concrete mismatch to `@ui`; scheduler admits a linked correction attempt. The obsolete patch and verification remain historical, not accepted.
5. New integrated candidate passes exact checker gates. Parent reconciles delegated roadmap and reports verified proposal, not applied, with digest and verification receipts. User may preview and explicitly apply through current service.
6. Fleet reflects the same run across TUI/Android and remote host views. If disconnected, show last known state. No Fleet component independently changes run truth.

## 16. Deliverables required from the local AI

- Source audit and ADR mapping every proposed component to actual files/symbols, commit baselines and known differences from this brief; document why any new dependency/runtime change is necessary.
- Implemented feature slices, no placeholders, checked-in schemas/fixtures and integration-boundary tests; backwards-compatible existing behavior.
- Runtime docs, command examples, privacy threat model, recovery/rollback playbook, configuration defaults and capability/compatibility matrix for Linux/WSL, macOS and Windows as actually tested.
- Evidence manifest with exact test commands, exit codes, passes/failures/skips, negative controls, relevant artifact digests, baseline/after comparison and remaining blockers; no secrets or hidden reasoning.
- Fleet protocol and UI changes with offline fixtures and actual test results; note physical device or remote checks not executed.
- Final handoff that distinguishes implemented, verified, proposed, applied, deferred and unsupported work; no hidden auto-enable, push or deployment.

**Definition of initial completion:** M0–M4 work locally with real role sidecars, explicit invocation, durable peer messaging and recovery, truthful sleeping/blocked state, isolated candidate verification and separate explicit apply, and read-only Fleet visibility without regressions. M5 is required for complete remote operator-control UX; M6 is separately scoped. If M3 cannot meet the composite patch or roadmap gates, release only the explicitly labeled read-only swarm, not a falsely complete mutation feature.

## 17. Architectural invariant summary

- Swarm membership is persistent; attempts are immutable and linked.
- Communication can be cyclic; dependency prerequisites cannot.
- A board post is not authority, a result, an approval or a checker receipt.
- Runtime, not an LLM, enforces scheduling, ownership, limits and settlement.
- Harness owns truth; Fleet observes and routes authorized operator actions.
- Waiting causes no inference; unknown execution outcome never authorizes blind retry.
- Isolation, role contracts, privacy, memory policy, roadmap and verification gates are preserved.
- A verified proposal is not an applied change. No automatic promotion, publishing or parent mutation.
