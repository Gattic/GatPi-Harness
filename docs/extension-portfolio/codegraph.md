# codegraph

- **Schema:** 4
- **Owner:** retrieval maintainer
- **User problem:** Dependency-aware symbol and affected-test queries
- **Unique trigger:** Explicit graph query when index is ready; automatic first index in an eligible Git checkout
- **Canonical surface:** codegraph_* tools; /codegraph-files for explicit file-tree inspection
- **Overlap decision:** code_context is the canonical provider-neutral facade
- **Mutation class:** read-only/index update
- **Privacy class:** local index metadata
- **Success metric:** Fresh queries return useful symbols/tests or explicit degradation
- **Dependency readiness:** CodeGraph binary; index built automatically for eligible Git checkouts
- **Lifecycle:** enabled
- **Default model exposure:** default
- **Rollback/control:** PI_CODEGRAPH
- **Migration path:** no destructive migration; restore prior exposure through the documented control

## Tool decisions

- `codegraph_affected`: **keep**; canonical=codegraph_* tools; /codegraph-files for explicit file-tree inspection; trigger=Explicit graph query when index is ready; automatic first index in an eligible Git checkout; evidence=unique trigger documented and regression coverage retained
- `codegraph_context`: **keep**; canonical=codegraph_* tools; /codegraph-files for explicit file-tree inspection; trigger=Explicit graph query when index is ready; automatic first index in an eligible Git checkout; evidence=unique trigger documented and regression coverage retained
- `codegraph_doctor`: **keep**; canonical=codegraph_* tools; /codegraph-files for explicit file-tree inspection; trigger=Explicit graph query when index is ready; automatic first index in an eligible Git checkout; evidence=unique trigger documented and regression coverage retained
- `codegraph_query`: **keep**; canonical=codegraph_* tools; /codegraph-files for explicit file-tree inspection; trigger=Explicit graph query when index is ready; automatic first index in an eligible Git checkout; evidence=unique trigger documented and regression coverage retained
- `codegraph_status`: **keep**; canonical=codegraph_* tools; /codegraph-files for explicit file-tree inspection; trigger=Explicit graph query when index is ready; automatic first index in an eligible Git checkout; evidence=unique trigger documented and regression coverage retained
- `codegraph_sync`: **keep**; canonical=codegraph_* tools; /codegraph-files for explicit file-tree inspection; trigger=Explicit graph query when index is ready; automatic first index in an eligible Git checkout; evidence=unique trigger documented and regression coverage retained

## Automatic indexing and sync

Eligibility is resolved at the Git checkout root. The filesystem root, `$HOME`, document folders under it, mount points, paths inside `.git`, bare repositories, and `PI_CODEGRAPH_DENY_PATHS` are refused without invoking the CLI; `/codegraph-eligibility` explains the reason. When a session starts in an eligible checkout without `.codegraph/`, one background build runs under tracked-file and projected-size ceilings with a hard timeout and reports the result once. Failures are memoized per `HEAD` for `PI_CODEGRAPH_AUTO_INIT_FAILURE_TTL_MS`; `/codegraph-init --force` retries. Explicit tool calls still fail loudly on a missing index.

Sync is debounced quiet `sync -q` after observed mutations, on commit-plan applies, and through optional marker-tagged Git hooks (`scripts/install-codegraph-hooks.mjs`). Hooks only sync an already-initialized index, append one line to `.pi/codegraph/hooks.jsonl`, and always exit 0. Untracked `.pi/`, `.codegraph/`, and `.worktrees/` state never makes the graph stale. `/codegraph-prune` reports orphaned worktree indexes and oversized indexes; `--apply` is required to delete. `codegraph-init`, `codegraph-sync`, and `codegraph-degraded` feature signals stay local, and `code_context` emits one bounded missing-index hint per session instead of a silent lexical fallback. `PI_CODEGRAPH_AUTO_INIT=0` and `PI_CODEGRAPH_AUTO_SYNC=0` revert the automatic behavior.

Trigger-eligible utility is measured per interactive session: a symbol, dependency, or affected-test question counts when the index is fresh, and is valued when a graph result is used without a subsequent duplicate lexical lookup (`grep`, `find`, or `code_context search`). The behavioral measurement stays separate from human usefulness reviews and never stores prompt text.

## Evidence boundary

- Classified interactive sample: 0 sessions
- Classified observation: 0.48/30 days
- Usage: insufficient-data; adoption=n/a
- Trigger-eligible utility: insufficient-data; eligible=0; valued=0
- Lifecycle authority: no-go-deferred

Usage and value are reported separately. Low use with no measured trigger-eligible opportunities is insufficient data, not evidence of low value. No retire/merge decision is authorized before 30 classified interactive days.
