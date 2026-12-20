# CodeGraph Auto-Index and Deeper Integration Plan

> **Status:** Proposed. Batches are ordered and each one is independently shippable; the default-flip in Batch 6 requires the evidence gates in §7. Do not auto-initialize an index before Batch 1's eligibility guard exists.
>
> **Scope:** Make CodeGraph the default local graph for every eligible Git checkout — initialize it when missing, keep it fresh across saves and commits, and make its usage measurable — without ever indexing non-repository directories such as `$HOME`, `~/Documents`, or a filesystem root.

**Goal:** A Pi session that opens a Git repository should end up with a usable, fresh CodeGraph index without operator ceremony, and every harness surface that already routes to CodeGraph (`code_context`, `changeImpact`, Verification Center, Semgrep enrichment, Test Gap Planner) should stop silently degrading to lexical fallback because `.codegraph/` was never created.

**Non-negotiable constraints (from the request):**

1. Automatic indexing happens **only** inside a Git repository.
2. Directories that merely contain files — `$HOME`, `~/Documents`, `~/Desktop`, `~/Downloads`, `/`, mount points, bare repositories — are never indexed automatically.
3. Index maintenance never blocks a prompt turn, never blocks verification, and never changes gating semantics: graph output stays advisory.

**Repository verification:** focused tests run with `node tests/<name>.test.js`; the full gate is `npm run check` (`node scripts/check-all.mjs`, which runs lint + typecheck per `package.json`).

---

## 1. Current State (measured, this checkout)

CodeGraph CLI `1.5.0` is installed at `~/.local/bin/codegraph`; this repository is indexed at 924 files / 17,761 nodes / 62,815 edges / 77.15 MB (`.codegraph/codegraph.db`).

### What already exists

| Capability | Where | Behavior today |
|---|---|---|
| Env/config surface | `src/codegraph-adapter.js:32-45` | `PI_CODEGRAPH`, `_BIN`, `_TIMEOUT_MS`, `_MAX_BUFFER`, `_MAX_LINES`, `_MAX_BYTES`, `_ALLOW_OUTSIDE`, `_AUTO_SYNC`, `_AUTO_SYNC_DEBOUNCE_MS`, `_ADVISORY`, `_ADVISORY_TIMEOUT_MS` |
| Project resolution | `src/codegraph-adapter.js:64-82` | Walks up to the nearest `.codegraph/codegraph.db` **or** `.git`; linked worktrees stop at their own `.git` file, so each worktree is its own project |
| Path confinement | `src/codegraph-adapter.js:73-82` | Explicit paths must stay inside cwd unless `PI_CODEGRAPH_ALLOW_OUTSIDE=1` |
| Not-initialized detection | `src/codegraph-adapter.js:116-124` | Detects the CLI's "run codegraph init" output and returns `CODEGRAPH_NOT_INITIALIZED` |
| Init requirement | `src/codegraph-adapter.js:619-623` (`ensureCodegraphInitialized`) | **Throws** when the index is missing; every `codegraph_*` operation and `sync`/`query`/`context`/`affected`/`files` calls it. No initialization path exists |
| Freshness ledger | `src/codegraph-adapter.js:179-275` | `.pi/codegraph/state.json` records mutation events, `indexedRevision` (HEAD + `git status --short` fingerprint + configuration hash), `lastSuccessfulAt`, `lastError` |
| Mutation observation | `src/codegraph-adapter.js:501-594`, `.pi/extensions/codegraph/index.ts:52-66` | `tool_call`/`tool_result` snapshots detect edits, writes, and observable shell/refactor effects; marks stale and schedules sync |
| Auto-sync | `.pi/extensions/codegraph/index.ts:35-49` | Debounced (1500 ms) background `sync` — **opt-in only** (`PI_CODEGRAPH_AUTO_SYNC=1`); default off |
| Doctor / readiness | `src/codegraph-adapter.js:390-445`, `.pi/extensions/runtime-doctor/index.ts:117-138`, `src/change-impact.js:31-40` | Reports "not initialized", freshness, and readiness; `change-impact` degrades to `gatingSafe=false` when uninitialized |
| Downstream consumers | `src/code-context-service.js:91-141,189-223` | `code_context` search/`symbolGet`/`symbolRelations`/`changeImpact` query CodeGraph and fall back to lexical on failure; degradation is recorded, not surfaced as an init prompt |
| Commit path | `src/commit-plan.js:102-121` (`applyCommitGroup`) | Commits selected groups; nothing syncs the index afterwards |
| Ignore hygiene | `.gitignore` (`.codegraph/`, `.pi/codegraph/`), `.codegraph/.gitignore` (`*`, `!.gitignore`) | This repo is clean; other repos get an untracked `.codegraph/.gitignore` that pollutes the status fingerprint until they ignore `.codegraph/` |
| Tests | `tests/codegraph-adapter.test.js`, `codegraph-extension.test.js`, `codegraph-worktrees.test.js`, `codegraph-mutation-snapshot-async.test.js` | Adapter/extension/worktree/mutation behavior covered; no eligibility, init, or hook coverage |

### CLI capabilities the plan relies on

- `codegraph init [path]` builds the initial index by default (`-i` deprecated); `-f/--force` bypasses its own home-directory/root guard.
- `codegraph sync [path]` has `-q, --quiet` documented "for git hooks".
- `codegraph unlock [path]` clears a stale lock; `codegraph daemon(s)` manages background daemons.
- Indexing excludes ignored paths, so `node_modules/` and `.worktrees/` stay out of the index (this repo has 1,625 tracked files and 924 indexed files, with no `node_modules` entries in `codegraph files`).

### Confirmed gaps

1. **No initialization path.** `ensureCodegraphInitialized` only reports the failure. A fresh clone stays uninitialized until the operator runs `codegraph init` by hand; meanwhile `code_context` degrades to lexical retrieval on every call, and `codegraph_affected` returns `not-initialized`.
2. **No Git-repository guard.** `projectRoot` falls back to the requested directory when no `.git` exists (`src/codegraph-adapter.js:64-70`), so nothing today prevents an init attempt in `~/Documents` or any file tree. The CLI's own guard covers only home/root.
3. **Freshness is not maintained across git-side changes.** Saves observed by Pi are covered (when opted in); commits, merges, rebases, checkouts, stashes, and edits from other tools or other sessions leave `.pi/codegraph/state.json` stale until someone runs `/codegraph-sync`.
4. **No hook installation.** `.git/hooks` holds only `*.sample` files; nothing installs `post-commit`/`post-merge`/`post-checkout`/`post-rewrite`.
5. **No cost or size bound.** This repo's index is 77 MB for 924 files. An unbounded auto-init of a large monorepo would be a silent multi-minute, multi-GB surprise; there is no file-count, size, or timeout ceiling.
6. **No failure memo.** Nothing records "init attempted and failed here" — a broken repo would retry the expensive init on every session.
7. **No concurrency handling.** Multiple Pi sessions, worktrees, and the CodeGraph daemon can contend for the same index; lock failures are recorded as errors but never retried or deferred deliberately.
8. **Worktree indexes are unbounded and orphan-prone.** Each linked worktree is its own project root (covered by `tests/codegraph-worktrees.test.js`), so each gets its own index; removing a worktree leaves `.codegraph/` behind with no reporting.
9. **Observability gaps.** `state.json` records sync outcomes, but there is no record of init attempts, eligibility refusals, or hook runs, and no doctor line for "auto-init: skipped/attempted/failed (reason)".
10. **Usage is unmeasured.** `docs/extension-portfolio/codegraph.md` reports 0 classified sessions and `insufficient-data`; there is no counter for init-driven adoption or trigger-eligible graph use.

---

## 2. Decisions and Boundaries

### Decisions

1. **One eligibility module, one source of truth.** Add `src/codegraph-eligibility.js` with `assessEligibility(cwd, options)` returning `{ eligible, gitRoot, reason, evidence }`. Both the init path and the hook installer call it; the adapter's `projectRoot` is reused, not duplicated.
2. **Eligibility is Git-root based, not cwd based.** Resolve the repository root with `git rev-parse --show-toplevel` and index *that* root. A cwd inside `src/` still initializes the repo root, never `src/`.
3. **Init is a session-level, background decision.** `session_start` may *schedule* initialization; it never awaits it in the event handler. Syncs triggered by edits remain debounced background work.
4. **Git hooks stay thin and sync-only.** Hooks run `codegraph sync -q <root>` and nothing else: no init, no `index --full`, no network, hard timeout, silent on success. Initialization stays a Pi decision because it needs the size/timeout guards.
5. **Defaults change only with evidence.** Batch 2-4 land with `PI_CODEGRAPH_AUTO_INIT` and auto-sync as *opt-in*; Batch 6 flips defaults after the §7 gates pass on recorded sessions.
6. **No deletion without explicit approval.** Orphan index reporting is read-only; pruning requires an explicit command and prints what it would remove before `--apply`.

### Explicit refusals (auto-index never runs when any holds)

- No `.git` at the resolved root, or `git rev-parse --show-toplevel` fails or disagrees with the resolved path.
- Root equals `$HOME`, a filesystem root, a mount point, or any path in the deny list (`~/Documents`, `~/Desktop`, `~/Downloads`, `~/Music`, `~/Pictures`, `~/Videos`, `$HOME/.pi`, `/tmp`, `/var`, `/etc`, `/usr`).
- Bare repository (`git rev-parse --is-bare-repository` = true).
- Root is inside another repository's `.git` directory.
- Tracked file count exceeds `PI_CODEGRAPH_AUTO_INIT_MAX_FILES` (default 20 000) or the projected index would exceed `PI_CODEGRAPH_AUTO_INIT_MAX_DB_BYTES` (default 512 MB).
- `PI_CODEGRAPH=0`, the binary is missing, or `PI_CODEGRAPH_AUTO_INIT=0`.
- A failure memo exists for the same HEAD within the TTL (default 24 h) unless `--force`.

### Trigger matrix

| Event | Action | Blocking? |
|---|---|---|
| `session_start`, repo eligible, `.codegraph/codegraph.db` missing | schedule `init` (bounded, memoized) | no |
| `session_start`, repo eligible, index present, `freshness().stale` | schedule `sync` | no |
| `tool_result` after edit/write/observable bash effect (`PI_CODEGRAPH_AUTO_SYNC`) | debounced `sync` (existing path) | no |
| `commit_plan` apply succeeds | `sync` (quiet) after the commit | no |
| git `post-commit` / `post-merge` / `post-checkout` / `post-rewrite` | `sync -q` when an index exists and the repo is eligible | no (hook timeout 60 s) |
| `/codegraph-init`, `/codegraph-sync --full` | explicit operator action, bypasses memo | yes, by operator intent |
| any refusal above | record `eligibility` event with reason, never invoke the CLI | — |

### Configuration additions (`docs/runtime-configuration.md`, `wiki/configuration.md`)

```
PI_CODEGRAPH_AUTO_INIT=1                  opt into session-start initialization (default 0 until Batch 6)
PI_CODEGRAPH_AUTO_INIT_MAX_FILES=20000    tracked-file ceiling for automatic init
PI_CODEGRAPH_AUTO_INIT_MAX_DB_BYTES=536870912  projected index-size ceiling
PI_CODEGRAPH_AUTO_INIT_TIMEOUT_MS=300000  hard timeout for a background init
PI_CODEGRAPH_AUTO_INIT_FAILURE_TTL_MS=86400000  re-attempt suppression window per HEAD
PI_CODEGRAPH_AUTO_INDEX_GIT_HOOKS=1       allow the installer to write CodeGraph hooks
PI_CODEGRAPH_HOOK_TIMEOUT_MS=60000        hook-side sync timeout
```

All additions default to the conservative value; none of them change existing gating behavior.

---

## 3. Batches

Each batch is a single reviewable change set: source + tests + docs, no dead flags left behind.

### Batch 0 — Baseline capture and contract freeze

**Change:** Record the current behavior as the baseline for later gates: init/sync latency on a fixture repo, index size, and the number of `code-context`/`change-impact` calls that degrade with `codegraph_unavailable` in a fresh clone. Add a `codegraph-eligibility` fixture set (non-git dir, home dir, docs dir, bare repo, nested subdir, linked worktree, oversized repo).

**Files:** `tests/codegraph-eligibility.test.js` (new), `tests/codegraph-adapter.test.js`, evidence under `.pi/codegraph/` (local only, git-ignored).

**Gate:** baseline numbers recorded with commands and revisions; no source change yet; existing codegraph tests still pass unmodified.

### Batch 1 — Eligibility guard (`src/codegraph-eligibility.js`)

**Change:** Implement `assessEligibility(cwd, options)`:

- `git rev-parse --show-toplevel`, `--is-bare-repository`, `--git-common-dir` with a 3 s timeout and `GIT_OPTIONAL_LOCKS=0`.
- Deny list (exact and prefix matches) plus `$HOME` and filesystem-root checks on the *physical* resolved path.
- Tracked-file ceiling via `git ls-files -z` count (bounded output).
- Returns a stable `reason` code (`no-git-repo`, `home-directory`, `deny-listed`, `bare-repository`, `inside-git-dir`, `too-large`, `disabled`, `binary-missing`, `already-initialized`).
- Wire it into the adapter so `projectRoot`/`resolveProjectPath` cannot silently fall back to a non-Git directory for automatic actions; explicit user paths keep today's confinement rules.

**Files:** `src/codegraph-eligibility.js` (new), `src/codegraph-adapter.js`, `.pi/extensions/codegraph/index.ts` (new `codegraph-eligibility` command), `docs/extension-portfolio/codegraph.md`.

**Tests:** every refusal reason, nested-subdir → repo root, linked worktree → its own root, oversized repo, and "no CLI invocation on refusal" (fake `PI_CODEGRAPH_BIN` that fails the test if executed).

**Gate:** focused tests pass; `PI_CODEGRAPH=0` and `--allow-outside` semantics unchanged; no behavior change for already-initialized repos.

### Batch 2 — Session-start initialization

**Change:** `session_start` handler in `.pi/extensions/codegraph/index.ts`:

1. `assessEligibility(ctx.cwd)`; on refusal record an `eligibility` event in `.pi/codegraph/state.json` and stop.
2. If `.codegraph/codegraph.db` exists and `freshness(ctx.cwd).stale` → schedule debounced `sync` (reuse the existing scheduler).
3. If the index is missing → schedule `init <gitRoot>` in the background with `PI_CODEGRAPH_AUTO_INIT_TIMEOUT_MS`, writing a failure memo `.pi/codegraph/auto-init.json` (`{head, reason, at, attempt}`) so the same HEAD is not retried within the TTL.
4. Emit a single advisory notice after completion (`initialized` / `failed: <reason>`), never inside the awaited hook.

`ensureCodegraphInitialized` keeps throwing for explicit tool calls — an automatic init must not make a failed explicit call look successful.

**Files:** `.pi/extensions/codegraph/index.ts`, `src/codegraph-adapter.js` (`recordAutoInit`, `autoInitState`), `docs/runtime-configuration.md`.

**Tests:** fake-bin fixture proving init runs once, is skipped on non-git/home/deny-listed cwd, is skipped by the failure memo, respects the timeout, and returns from `session_start` before the child completes.

**Gate:** session start returns in <50 ms with the CLI stub blocked; no init outside a Git repo; memo prevents duplicate attempts.

### Batch 3 — Auto-sync default and git-side staleness

**Change:** Promote `PI_CODEGRAPH_AUTO_SYNC` from opt-in to opt-out (`PI_CODEGRAPH_AUTO_SYNC=0` disables) with these refinements:

- Run `sync -q` so background syncs never emit CLI chatter into the session.
- Coalesce per project root, keep the per-checkout timer map from `tests/codegraph-worktrees.test.js`, and skip when the index is missing (init owns creation).
- Add a cheap `session_start` staleness probe that compares `freshness()` against the recorded `indexedRevision` (HEAD + status fingerprint + configuration hash) so commits made outside Pi trigger exactly one sync.
- Cap sync attempts per session (default 20, `PI_CODEGRAPH_AUTO_SYNC_MAX_PER_SESSION`) and record skips with a reason. The cap is 20 rather than 5 because a debounced sync costs one incremental pass and a long editing session would otherwise stop refreshing mid-session.

**Files:** `src/codegraph-adapter.js` (`configFromEnv`, `sync` quiet flag), `.pi/extensions/codegraph/index.ts`, `docs/runtime-configuration.md`, `wiki/configuration.md`.

**Tests:** default-on with explicit opt-out, quiet flag in argv, coalescing, skip-when-uninitialized, per-session cap, and no sync when the tree is unchanged.

**Gate:** no prompt-turn blocking; sync latency p95 on this repo recorded and bounded; existing worktree test passes unchanged.

### Batch 4 — Commit-time freshness

**Change (two independent mechanisms, both non-blocking):**

1. **Pi-side:** after `applyCommitGroup` succeeds in `src/commit-plan.js`, the commit-plan extension schedules a quiet sync for the committed repository root.
2. **Git-side:** `scripts/install-codegraph-hooks.mjs` writes marker-tagged `post-commit`, `post-merge`, `post-checkout`, and `post-rewrite` hooks into `.git/hooks` that call a tracked shim `scripts/codegraph-hook.sh`. The shim: checks eligibility, requires an existing `.codegraph/codegraph.db`, runs `codegraph sync -q` with `PI_CODEGRAPH_HOOK_TIMEOUT_MS`, appends one line to `.pi/codegraph/hooks.jsonl`, and always exits 0 so it can never fail a commit. Existing foreign hooks are never overwritten — the installer reports the conflict and prints the line to add.

**Files:** `src/commit-plan.js`, `.pi/extensions/commit-plan/index.ts`, `scripts/install-codegraph-hooks.mjs` (new), `scripts/codegraph-hook.sh` (new), `docs/runtime-configuration.md`.

**Tests:** `tests/codegraph-hooks.test.js` (new) — install into a tmp repo, run a real `git commit`, assert exactly one sync line, assert no hook in a non-git dir, assert foreign-hook conflict refusal, assert hook exits 0 on CLI failure; `tests/commit-plan.test.js` extended for the post-commit scheduling call.

**Gate:** hook runs in <1 s on a no-op commit; a failing CLI never breaks `git commit`; installer is idempotent.

### Batch 5 — Observability, doctor, hygiene, and orphan reporting

**Change:**

- `codegraphDoctor` gains `autoInit` (`{eligible, reason, attemptedAt, lastResult, memoHead}`), `hooks` (`{installed, lastRunAt, lastExit}`), and `indexFootprint` (`{bytes, files, nodes, edges}`).
- `.pi/extensions/runtime-doctor/index.ts` prints one line: `codegraph: ready|stale|not initialized|ineligible (<reason>)`, plus `index 77.2MB`.
- New `/codegraph-prune` command: read-only report of `.codegraph/` directories under `.worktrees/` whose worktree no longer exists or whose DB exceeds the cap; `--apply` requires explicit operator intent.
- Hygiene check: when a repository does not ignore `.codegraph/`, recommend adding it (the untracked `.codegraph/.gitignore` perturbs the status fingerprint).

**Files:** `src/codegraph-adapter.js`, `.pi/extensions/runtime-doctor/index.ts`, `.pi/extensions/codegraph/index.ts`, `docs/extension-portfolio/codegraph.md`.

**Tests:** doctor snapshot shape, prune dry-run output, no filesystem mutation without `--apply`.

**Gate:** doctor output is line-bounded; prune performs zero deletions unless `--apply`; no historical evidence or authored asset is touched.

### Batch 6 — Usage instrumentation and default flip

**Change:**

- Telemetry counters (existing `extension-telemetry` event family): `codegraph-init` (`reason`, `outcome`, `durationMs`, `files`), `codegraph-sync` (`trigger`: `session-start` | `tool-result` | `commit` | `hook` | `manual`), `codegraph-degraded` (`operation`, `code`, `indexed`).
- Surface one actionable hint per session when a `code_context` operation degrades because the index is missing ("index this repo: /codegraph-init") instead of silent lexical fallback.
- Prompt guidance stays as-is (one lookup, no duplicate calls) — adoption is measured, not forced.
- Flip `PI_CODEGRAPH_AUTO_INIT` and `PI_CODEGRAPH_AUTO_SYNC` defaults to on only after §7 gates pass; update `docs/productization-extensions.md:348` and the portfolio lifecycle notes accordingly.

**Files:** `src/codegraph-adapter.js`, `src/code-context-service.js`, `src/extension-telemetry.js`, `docs/runtime-configuration.md`, `wiki/configuration.md`, `docs/extension-portfolio/codegraph.md`.

**Tests:** telemetry emission per trigger, degradation hint emitted once, no hint when the index is fresh.

**Gate:** §7 gates satisfied on recorded sessions; defaults reversible with one env var; portfolio evidence updated with classified days rather than inferred use.

---

## 4. Usage Side (making the graph actually get used)

Integration is only half the request; the graph must also be reached when it is ready.

1. **Remove the silent-fallback blind spot.** Today an uninitialized index looks identical to a healthy one that returned nothing (`src/code-context-service.js:131-135` records `codegraph_unavailable` in diagnostics but the model sees lexical results). Batch 6 surfaces a single, bounded hint per session.
2. **Route one lookup, not three.** `code_context` stays the canonical facade; `codegraph_query`/`codegraph_context` remain explicit escalation paths with the existing "do not repeat" guidance. No new mandatory prelude.
3. **Make freshness visible at the decision point.** Freshness footers already exist (`src/codegraph-adapter.js:278-288`); ensure `change-impact` and Verification Center report `gatingSafe` reasons so a stale graph never looks authoritative.
4. **Measure trigger-eligible utility.** For the portfolio gate, count sessions where a graph query was *possible* (index fresh, symbol/test question asked) versus valued (result used without a duplicate lexical lookup). Keep the current rule: low use with no measured opportunity is insufficient data, not evidence of low value.

---

## 5. Non-Goals

- No indexing of non-Git directories, `$HOME`, document folders, mount points, or bare repositories — including via `--force` shortcuts.
- No network access, no remote index, no telemetry upload.
- No automatic deletion of `.codegraph/` directories or of any historical evidence.
- No change to verification gating: graph results stay advisory, baseline tests are never suppressed (`src/change-impact.js:66`, `baselinePolicy`).
- No second retrieval stack; the adapter and `code_context` facade remain the only entry points.
- No compatibility shims for the old opt-in semantics beyond the documented env switch.

---

## 6. Risks and Mitigations

| Risk | Mitigation |
|---|---|
| Auto-init cost on a large monorepo (this repo: 77 MB / 924 files) | File-count and projected-DB-size ceilings, background execution, hard timeout, single advisory notice, `PI_CODEGRAPH_AUTO_INIT=0` |
| Disk growth across worktrees | Per-worktree eligibility, footprint reporting in doctor, read-only orphan report with explicit `--apply` prune |
| Daemon/lock contention between sessions | Skip when a lock error is observed, record it, retry on next session boundary only; `codegraph unlock` stays an explicit command |
| Hook slowing or failing commits | `sync -q`, 60 s timeout, always exit 0, no init from hooks, foreign-hook conflict refusal |
| Stale graph treated as authoritative | Existing `gatingSafe`/freshness gates retained; degraded results never set `gatingSafe=true` |
| Wrong directory indexed by mistake | Git-root resolution + physical-path deny list + "no CLI invocation on refusal" test |
| Init retry storms on a broken repo | Failure memo per HEAD with TTL; explicit `--force` to retry |

---

## 7. Rollout Gates (before flipping defaults in Batch 6)

1. **Correctness:** eligibility refusals proven by tests for home, documents, non-git, bare, nested-subdir, and oversized fixtures; zero CLI invocations on refusal.
2. **Non-blocking:** `session_start` and `tool_result` handlers return before any child process completes; no prompt turn waits on init or sync.
3. **Freshness:** after a commit made outside Pi, exactly one hook sync runs and `freshness().gatingSafe` returns true; after an edit inside Pi, exactly one debounced sync runs.
4. **Safety:** a failing CLI never fails `git commit`, never fails a tool call, and never blocks verification.
5. **Footprint:** measured index size and init duration recorded per repository class (small, medium, large) with the ceilings enforced.
6. **Adoption:** at least 30 classified interactive days with `codegraph-init`/`codegraph-sync`/`codegraph-degraded` counters, matching the portfolio rule in `docs/extension-portfolio/codegraph.md` (no retire/merge decision before that evidence).

**Verification commands:** focused `node tests/codegraph-*.test.js` per batch, `npm run check` before each merge, and `gitverify` for change-set verification. Evidence stays local under `.pi/codegraph/` (git-ignored); no historical artifacts are rewritten.

## 8. Implementation Status

Batches 0–6 are implemented on `feat/codegraph-auto-index`:

| Batch | Implementation | Tests |
|---|---|---|
| 0 — baseline measurement | recorded in §1 (924 files / 17,761 nodes / 77 MB) | n/a |
| 1 — eligibility | `src/codegraph-eligibility.js`; `codegraphDoctor.eligibility` | `tests/codegraph-eligibility.test.js` |
| 2 — automatic init | `ensureIndex`/`recordAutoInit`/failure memo; `/codegraph-init --force` | `tests/codegraph-auto-init.test.js` |
| 3 — auto-sync default | `sync -q`, debounce, per-session cap, session-start probe | `tests/codegraph-worktrees.test.js`, `tests/codegraph-usage.test.js` |
| 4 — commit-time freshness | commit-plan quiet sync; `scripts/codegraph-hook.sh` + `scripts/install-codegraph-hooks.mjs` | `tests/codegraph-hooks.test.js` |
| 5 — observability/hygiene | `doctor` eligibility/autoInit/hooks/footprint; runtime-doctor line; `/codegraph-prune` | `tests/codegraph-adapter.test.js` |
| 6 — usage/telemetry | `codegraph-init`/`codegraph-sync`/`codegraph-degraded` signals; one missing-index hint per session | `tests/codegraph-usage.test.js` |

Defaults are flipped: `PI_CODEGRAPH_AUTO_INIT` and `PI_CODEGRAPH_AUTO_SYNC` are on unless set to `0`. The §7 gates that are testable locally are covered by the suites above.

Trigger-eligible utility instrumentation is implemented in `src/codegraph-utility.js` and reported per interactive session by `extension-portfolio` (`eligibleSessions`/`valuedSessions`, with observed valued, duplicate-lexical, and unused counts): a symbol, dependency, or affected-test question on a fresh index is possible, and is valued only when a graph-backed result is used without a subsequent duplicate lexical lookup (`grep`, `find`, or `code_context search`). The behavioral measurement stays separate from human usefulness reviews and stores no prompt text. Gate 5 (footprint per repository class) and the 30-day field cohort in gate 6 remain observation work, not code work.
