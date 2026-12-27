# Skill bundle migration — 2026-10-24

## Source and installation contract

The user requested replacement of all current skills with `skill_bundle.zip`,
backup of every old skill, and only new-standard adaptations where gaps justify
one. The supplied Skill Foundry library is maintained under `skills/`:

- 101 invocable directories: `skills/skills/<name>/SKILL.md`.
- Editable source: `skills/catalog.json`; generated catalog: `skills/CATALOG.md`.
- 101 evaluation designs: `skills/evals/`; these are **NOT TESTED** agent cases.
- Standards, references, scripts, provenance, license, and offline tests are
  included, not just the SKILL.md entrypoints.
- Input ZIP SHA-256:
  `c0dbaf0df1da4b562acdf08a8b6ff9286d484bf26269fd0f11147cb11e618312`.
- The initial installation preserved all 234 supplied files byte-for-byte and
  added only `skills/skills/managed-skills.txt`, the sorted 101-name installation
  manifest. The end-to-end follow-up below subsequently patches one helper and
  adds a regression module; the original ZIP and legacy backups remain intact.
  No old skill is retained as an alias or fallback.

Preparation and qualification used `feat/skill-bundle-refresh` at
`~/GatPi-Harness/.worktrees/skill-bundle-refresh`. During those stages,
the primary checkout, other worktrees, existing research evidence, and the input
ZIP were not modified. The initial replacement made no provider requests or
global-settings edits, and no commit, merge or push had been performed then.
Subsequent user-authorized live checks and the local integration decision are
recorded separately below. After integration, normal refresh can run from the
primary checkout; the task worktree and legacy backup remain available.

## Backup and restore

Full pre-migration snapshots are stored outside every skill discovery location:

```text
~/.local/share/pi-harness/skill-backups/20261024T190051Z-skill-bundle-refresh/
  legacy-skills.tar.gz
  manifest.json
```

Archive SHA-256:
`88c7f508548de1fcf4c33d2e95f1507829b7ab373b95cbfb18aae569228cb506`.

| Archive root | Original location | Old skills |
|---|---|---:|
| `repository-skills` | `~/GatPi-Harness/skills` | 23 |
| `agents-skills` | `~/.agents/skills` | 33 |
| `claude-skills` | `~/.claude/skills` | 32 |
| `pi-skills` | `~/.pi/agent/skills` | 1 directory + shared `find-skills` symlink |

There are 34 distinct old skill names across these locations. The backup includes
all supporting files, hidden installer manifests, directory/file modes, and the
original symlink, not merely the skill bodies. `manifest.json` maps archive roots
to original paths and records each file's SHA-256, size, mode, and symlink target.
A temporary extraction was compared against all four live source trees before
any replacement: every entry matched. The archive is approximately 4.81 MiB,
mode 0600 in a mode-0700 directory. Retain this single snapshot; no historical
backups or research evidence were deleted. Temporary owned test fixtures are
cleaned by the tests. Migration backup/staging allowance: 32 MiB each.

To inspect or restore, first verify the archive checksum against the value above,
extract into an empty private directory, and compare it with `manifest.json`:

```bash
backup="$HOME/.local/share/pi-harness/skill-backups/20261024T190051Z-skill-bundle-refresh"
sha256sum "$backup/legacy-skills.tar.gz"
restore="$(mktemp -d)"
tar -xzf "$backup/legacy-skills.tar.gz" -C "$restore"
```

For an intentional rollback, stop skill consumers, move each current destination
out of discovery to a new safety backup, then copy the corresponding extracted
root to the **original destination name** with `cp -a`. Do not copy an extracted
root inside an existing `skills/` directory. Restore both `agents-skills` and
`pi-skills` to their original locations so the relative `find-skills` link works.
Repository rollback belongs in the task worktree; do not overwrite unrelated work
in main or another branch. Keep the archive intact after restoration.

## Coverage decisions

The replacement installs the 101 supplied skills unchanged. The following is a
routing/coverage assessment, **not** proof of equivalent runtime behavior. Old
skills with unique mechanisms stay available in the backup for selective
adaptation; none is silently reinstalled. Broad topical overlap is not treated as
feature parity.

| Old skill(s) | New lead/supporting skills | Decision / remaining gap |
|---|---|---|
| `repo-orient` | `codebase-onboarding`, `technical-documentation-investigation` | Covered task intent; host repository-discovery rules still apply. |
| `api-design` | `api-contract-engineering`, `domain-driven-architecture` | Covered intent. |
| `code-review` | `code-review-evidence`, `secure-code-review` | Covered intent. |
| `security` | `security-threat-model`, `secure-code-review`, `privacy-data-minimization`, `secrets-iam-hardening` | Split among narrower new owners. |
| `observability` | `observability-slo-design` | Covered intent. |
| `perf` | `performance-profiling`, `web-performance-core-vitals` | Covered intent; use actual target-language tools. |
| `test-design` | `test-driven-implementation`, `application-fuzz-testing`, `browser-qa-cross-device` | Core testing covered; standalone cross-language strategy remains a possible reference addition. |
| `build` | `ci-release-engineering`, `systematic-debugging`, `cpp-modern-systems`, `python-production-engineering` | Partial coverage; restored (see **Restored legacy skills**). |
| `concurrency`, `networking`, `numerics` | `cpp-modern-systems`, `api-contract-engineering`, `quantitative-modeling` | Broad overlap only; C++ memory-model, Linux async-I/O, SIMD/numerical recipes are adaptation candidates. |
| `audit`, `refactor` | `code-review-evidence`, `domain-driven-architecture`, `systematic-debugging` | Bounded subsystem audit and behavior-preserving refactor are distinct residual workflows. |
| `subsystem-plan`, `execute-plan` | `requirements-to-roadmap`, `implementation-plan`, `test-driven-implementation`, `multi-agent-delegation` | Planning/implementation coverage, not exact parity. Stable full-plan outcome IDs and continuation rules remain required by host policy. |
| `durable-bug-hunt` | `systematic-debugging` | Partial coverage; restored. Existing open debug threads must not be retried or rewritten. |
| `change-verify` | `acceptance-quality-release`, `code-review-evidence` | Partial coverage; restored. |
| `experiment-gate-lifecycle` | `experiment-design-analysis`, `generative-model-evaluation` | Partial coverage; restored. Existing experiment bars remain unchanged. |
| `research-framework-design` | `evidence-led-research`, `quantitative-modeling`, `systematic-literature-review` | Evidence/modeling overlap; novel competing-formulation derivations are not a direct replacement. |
| `frontier-math-proof-engineering` | `quantitative-modeling`, `evidence-led-research` | Formal proof-assistant/certificate/claim-ledger workflow is an explicit gap. |
| `long-run` | No exact replacement | Restored; heavily used (see usage evidence below). |
| `git-checkpoint` | `ci-release-engineering` (adjacent only) | Restored. Commit permission is still separate. |
| `handoff` | Restored `handoff` (local addition) | Generic per-artifact handoff sections did not replace it; restored and adapted below. |
| `find-skills` | `task-skill-router`, `skill-factory`, `source-license-provenance` | Local selection/authoring covered; external registry discovery is not equivalent and is not needed for this replacement. |
| `typesafe-ai` | `secure-llm-rag-engineering`, `generative-model-evaluation` (adjacent only) | Restored with its third-party MIT license. |
| `hyperframes`, `hyperframes-core`, `hyperframes-cli`, `hyperframes-animation`, `hyperframes-keyframes`, `hyperframes-audio`, `hyperframes-creative`, `hyperframes-registry`, `media-use` | `text-to-video-production`, `video-storyboard-shotlist`, `video-edit-color-delivery`, `audio-design-mix`, image/rights/voice skills | General media intent covered. HyperFrames HTML timing, seek-safe timelines, CLI/registry and media-ledger adapters are **not** replaced by generic video instructions. All old references/scripts are archived; no framework default is carried forward. |

### Adaptation quality gate

For a future gap-specific task, prefer a narrow reference in the matching new
skill over another broad duplicate. Read the archived implementation, check its
license/provenance and current API docs, then use the new `skill-factory` workflow
and `standards/authoring-standard.md`. Edit `catalog.json`, regenerate bodies and
evals, and synchronize the managed manifest if names change. Require matching
activation/anti-activation criteria, concrete inputs/artifacts, failure handling,
trust boundaries, an observable acceptance gate, and at least three positive,
two negative, and adversarial/blocked eval designs. Run static/offline checks and
record real host routing plus a representative task before claiming an adaptation
is host-tested or production-quality. Do not promote archived text merely because
it used to work. This migration makes no such quality or performance claim.

## Maintenance and acceptance

From this task worktree:

```bash
node tests/generic-agent-skills.test.js
node tests/install-agent-skills.test.js
node tests/pi-harness-refresh-script.test.js
node scripts/install-agent-skills.mjs --list
node scripts/install-agent-skills.mjs --dry-run
node scripts/install-agent-skills.mjs --agents-only --dry-run
```

The installer reconciles Pi's user skill root (`~/.pi/agent/skills`) before
installing: Pi keys skills by their declared name and loads that root ahead of
the shared catalog, so a skill anywhere under that root declaring a managed name
would shadow the managed copy. Such a copy is moved to a timestamped backup
under `~/.pi/agent/backups/skills-shadowed`, preserving its relative path,
instead of silently winning, and `--agents-only` skips the Claude destination
when only Pi is in scope.

The generic test runs the supplied static checker and four offline package tests,
and checks byte-identical regeneration for every catalog body and eval design
(101 supplied plus the restored local skills below) and both generated inventories. Installer tests exercise exact reconciliation,
hash-identical supporting files, dry-run behavior, old managed-name pruning, and
preservation of unrelated user content. The unified refresh fixture follows the
new `skills/skills/` layout.

Normal future refresh uses `scripts/install-agent-skills.mjs` (or
`scripts/pi-harness-refresh.mjs --skills`). Its conservative unmanaged-entry policy
is unchanged. This **one-time user-authorized full replacement** additionally
archives/removes unmanaged legacy skills, including HyperFrames and the Pi-local
TypeSafe/find-skills entries. The resulting shared and Claude install roots each
contain exactly the 101 new skills. Pi's dedicated root is empty: it discovers the
shared `~/.agents/skills` catalog without duplicate names. Use `/reload` or start a
new Pi session to refresh the current session's advertised skill list.

### Observed migration results

| Gate | Result |
|---|---|
| ZIP CRC, extraction boundaries and full input parity | PASS: 234 files, 101 skills, unchanged bytes |
| Full legacy archive extraction/inventory comparison | PASS: all four roots, file hashes/modes and symlink targets |
| `node tests/generic-agent-skills.test.js` | PASS: static checker, four offline package tests and all generated-file fingerprints |
| `node tests/install-agent-skills.test.js` | PASS, including a new locale-ordering regression |
| `node tests/pi-harness-refresh-script.test.js` | PASS |
| Native installed Pi `DefaultResourceLoader` | PASS: exactly 101 shared skills, zero diagnostics/collisions; in-memory settings, no extensions or agent/provider session |
| Final installed trees/manifests | PASS: exact 101-name inventory, file hashes and modes match source in both destinations; Pi-local root empty |
| Worktree-scoped `git diff --check` | PASS for tracked diff; supplied new files additionally checked against ZIP bytes |

The pre-swap guard initially caught a locale-only ordering difference:
`en_US.UTF-8` sorts `codebase-onboarding` and `code-review-evidence` differently
from the canonical byte order. No live root changed on that failed attempt.
The installer now fixes `LC_ALL=C`; the added regression and subsequent full
staging guard passed without changing skill contents or weakening the check.
The attempt and resolution are recorded in the task worktree's
`.pi/debug-ledger/skill-installer-locale-ordering-differs.json` using the same
`src/debug-ledger.js` backend as `debug_ledger` (the tool itself was not exposed
in this session). No pre-existing debug thread or experiment was retried.

Machine-local evidence is in this worktree's `.pi/skill-migration-install.json`,
`.pi/skill-native-discovery.json`, `.pi/skill-install-staging.log`, and
`.pi/test-runner/raw/`. Temporary retired install roots were removed only after
matching the unchanged archive inventory and passing native discovery. The
permanent backup remains intact. The session-root-only `gitverify` tool cannot
target a nested worktree; the repository-defined focused checks and Git diff
check above were explicitly scoped to this worktree instead. No full application
suite or broad repository-readiness claim is made for this skill migration.

Static/offline validation, native local discovery, installed-file parity, and
backup restoration are migration gates. At the initial replacement boundary,
real model routing, adversarial efficacy, domain-task success, Blender renders,
network audits, and quality/performance improvements were **NOT TESTED**. No
historical experiment was run or relabeled.

## Fresh-session runtime loading smoke — 2026-10-24

**Result: PASS for the bounded loading smoke; no runtime failures observed.**
Five representative migrated skills were each invoked once in a separate fresh
Pi process. The live model read each installed `SKILL.md` and every supporting
file listed below through the actual native `read` tool. The Python helpers were
**read as source, not executed**.

| Skill | Supporting files successfully delivered by `read` | Runtime | Result |
|---|---|---:|---|
| `skill-factory` | `references/evaluation-protocol.md` | 11.260 s | PASS |
| `security-threat-model` | `references/threat-register.md` | 10.990 s | PASS |
| `comfyui-graph-engineering` | `references/graph-contract.md` | 12.222 s | PASS |
| `seo-technical-audit` | `references/issue-schema.md`, `scripts/site_audit.py` | 15.951 s | PASS |
| `procedural-3d-blender` | `references/quality.md`, `scripts/build_product_stage.py` | 13.511 s | PASS |

### Host, boundaries and observed checks

- Host: installed Pi **1.1.0**, native CLI entrypoint
  `~/pi/packages/coding-agent/dist/bundle/cli.js`.
- Selected and observed provider/model: `openai-codex/gpt-6.1-sol` in all five
  cases; requested thinking `off`. No provider/account/model fallback.
- Each invocation used native `/skill:<name>` expansion, default discovery of
  `~/.agents/skills`, `--mode json --no-session`, and only the `read` tool.
  Extensions, MCP, context files, prompt templates and themes were disabled.
  This is isolated core skill loading, **not** a full harness-extension smoke.
- Process working directory was the owned evidence fixture. Its temporary
  `.pi/settings.json` disabled agent retries and provider retries; `--approve`
  applied that fixture configuration for the process only. `--offline` suppressed
  automatic background network activity, not the explicitly requested model
  calls. Normal configured authentication was used; no auth repair, credential
  inspection, or credential values were part of the evidence.
- All five session-header IDs were distinct from one another and the parent
  session. Each native command expanded the installed skill body. All five
  processes exited **0**, reached non-aborted `agent_settled`, and returned the
  requested JSON acknowledgment with the correct first line for every file.
- Independent inspection correlated each `tool_execution_start` path with its
  successful `tool_execution_end` and compared the **complete returned text**
  with frozen installed bytes: **12/12 complete reads**, comprising five skill
  entrypoints and **7/7 supporting files**. This is not a file-existence-only or
  model-self-report pass. No unexpected reads/tools, missing/truncated read
  results, invalid JSONL, stderr diagnostics, provider errors, retries, timeouts
  or output-limit failures were observed.
- Source/installation fingerprints for selected files stayed unchanged. All 234
  supplied bundle files still match the original ZIP byte-for-byte. No skill,
  helper, installer, or other product implementation was repaired during this
  verification follow-up.

### Budget and retained evidence

Managed job `job-mvms4xlo-7e4f` ran from approximately **19:16:17 to 19:17:21 UTC**
and exited **0**. The five cases totaled 63.934 seconds of process runtime;
provider-reported model cost was **$0.1560104** (accounting estimate, not a billing
assertion). Bounds were five processes, 90 seconds and 512 KiB captured output
per case, a 16 MiB evidence allowance, and a $2 reported-cost stop threshold (not
a hard billing cap). No retries or extra provider canaries were run. New retained
evidence is approximately 137 KiB; no historical evidence was deleted.

Evidence is retained in this task worktree at:

```text
.pi/skill-smoke-20261024-01/
  protocol.json               # frozen cases, permissions, budgets and file hashes
  run.cjs                     # bounded driver using existing runProcessGroup helper
  <skill>.input.json          # exact native command, prompt and cwd
  <skill>.events.json         # session/tool/public-final-output evidence
  <skill>.result.json         # per-case process and acceptance observations
  results.json                # all five outcomes and reported usage/cost
  inspection.json             # independent tool-result/source-byte reconciliation
  evidence-sha256.json        # retained-file integrity manifest
  migration-before.md         # report baseline for this follow-up's diff
  fixture/.pi/settings.json   # owned per-process retry configuration
```

Thinking/private-reasoning blocks and deltas were not retained. Inputs and read
outputs are the synthetic smoke request and public migrated skill files, not
personal task content. Protocol SHA-256:
`16e7fc3403390a82d6d48c5e66b58ab9d6dcd6776ae92fd872b778a88baf3fb8`.
Results SHA-256:
`1982dfa5e6380b7474346c6f0811a6e216ff09e337807957b12e1fa7081fab1b`.

To inspect or deliberately reproduce later, use the retained commands and frozen
protocol; `node .pi/skill-smoke-20261024-01/run.cjs` would make new live model
requests and overwrite this run's result files, so do **not** rerun it in place.
Use a new evidence directory and a new bounded run if another test is authorized.

### Failure reconciliation and limitations

**Observed runtime failures: none in these five attempts.** No existing debug
thread or pre-registered experiment was retried, repaired, closed or relabeled.
The absence of a failure in this smoke does not resolve older provider/rate-limit
issues in other sessions.

These are forced-invocation, read-only **loading** cases, not the packaged
positive/negative/adversarial routing suites, a baseline comparison, or a
representative execution of the five domain workflows. The remaining 96 skills
were not live-smoked. Automatic skill selection, generated artifacts, SEO helper
execution, ComfyUI requests, Blender imports/renders, security assessment quality,
adversarial robustness, and efficacy/performance improvements remain
**NOT TESTED** here. Neither the whole pack nor any individual skill is promoted
to `HOST_TESTED` or `PRODUCTION_VALIDATED` by this loading-only observation.

## End-to-end tasks, helper regressions and rendering — 2026-10-24

**Initial E2E cohort result: PARTIAL.** The real SEO helper task passes after a
confirmed fix, and a real chart was rendered and inspected. In this cohort,
native terminal acceptance was incomplete for security/chart because of the
frozen event-output cap; Blender rendering was blocked by the missing runtime.
These historical verdicts remain unchanged. The separate bounded continuation
below records later observations without replacing this cohort or loading smoke.

### Executed task matrix

| Task / attempt | Actual artifacts or execution | Observed verdict |
|---|---|---|
| `seo-before` | Original installed helper on three synthetic HTML pages; 26.273 s | FAIL: helper exited 1 with `AttributeError`; Pi itself exited 0 while correctly reporting task failure. No fabricated report. |
| `seo-after` | Repaired installed helper; `audit.json`, six-row `findings.json`, prioritized `summary.md`; 71.548 s | PASS for offline audit: helper exit 0, fresh session settled and exited 0; exact three pages, six signal types, eight page-level signals. |
| `security` | Three-boundary threat register and DFD; 98.067 s | INCOMPLETE: 1 MiB JSON capture cap fired before backlog/terminal settlement. Partial files retained. |
| `security-compact` | Same boundaries/required fields with compact-prose request; 91.968 s | INCOMPLETE: same cap fired again. No third attempt. The partial 4,772-byte register also exceeded the requested 4 KiB compact target before validation finished. |
| `chart` | Actual SEO report → executed Matplotlib renderer → PNG, editable SVG, CSV, methods/source hash, alt-text and source; 50.075 s | Artifact checks PASS; native-session acceptance INCOMPLETE: capture cap fired before observed `agent_settled`, despite the final assistant reply and complete files. One captured JSON record was truncated. |
| `procedural-3d-blender` | Dependency preflight only | BLOCKED: no `blender` executable or `bpy` module. No installation/download, fake CPython render, geometry validation or Blender output claimed. |

The site fixture has one clean page with intentional `alt=""`, a catalog page
with missing alt, and a broken page with duplicate title, missing metadata/H1/lang
and a valueless robots attribute. Independent checks matched the actual report's
counts and every finding's affected-page list to the HTML-derived evidence.
Observed synthetic markup problems are not Google indexing failures; remediation,
deployment, live crawling and Search Console remain outside this task.

### Confirmed helper defect and regression repair

Python `HTMLParser` returns `None` for a present, valueless attribute. The helper
stored that as `meta_robots`, then called `.lower()` and crashed; valueless
`description` also leaked JSON null instead of the established string value.
The fix normalizes metadata once at the parser boundary:

```python
self.meta[key] = d.get('content') or ''
```

This is an expected malformed-input case for an auditor, not an exception to
suppress. No retries, broad exception handler or alternate helper was added.
`skills/tests/test_helpers.py` exercises the **real CLI**, without mocks/network:

1. Valueless robots content must not crash or invent `noindex`.
2. Valueless description must be the empty-string JSON representation.
3. Exact three-page duplicate/alt/metadata findings, preserving decorative alt.
4. Real `noindex` and missing-alt signals remain visible.
5. Offline page-budget enforcement and invalid-budget rejection.

Before the fix: **3 failed / 2 passed**. `test_runner rerunFailures` after the
fix: **5/5 passed**. The existing repository wrapper
`node tests/generic-agent-skills.test.js` then passed the 101-skill static contract,
all generated-file fingerprints, and **9/9 offline package/helper tests**.
Focused Python compiler diagnostics were clean. Test fixtures clean themselves;
only newly owned compiler/font-cache files were removed, not historical evidence.

Only `skills/skills/seo-technical-audit/scripts/site_audit.py` differs from the
234 original supplied files; the other **233 supplied files are unchanged**.
The new regression module is additional to the managed manifest. Existing
installation reconciliation copied the repaired helper to both `~/.agents/skills`
and `~/.claude/skills`; source and installed bytes were compared directly.
Original helper SHA-256:
`935d24ac013dc775e3489f872224c070cf7311fc8edfbee3675f5d6ee58bb2c6`.
Repaired helper SHA-256:
`44b49e8e9ce3a75d79660513ea1feaf22528f1b0f71591513c6c58d1921bfacf`.
The original helper and first failing report/log remain preserved. The durable
`seo-helper-crashes-on-valueless` thread is resolved with before/after evidence;
no unrelated debug thread was changed. As before, the tool was not exposed and
its unchanged `src/debug-ledger.js` backend recorded these attempts.

### Actual rendered artifact and independent inspection

The `data-visualization-design` task used a **test-owned** Matplotlib 3.10.9/Agg
renderer, not a nonexistent bundled rendering helper. The fresh session copied
and executed that renderer, produced the artifacts below, and wrote alternative
text. The parent independently opened the actual PNG with the image read tool:
all six labels and values **2, 2, 1, 1, 1, 1** are legible, the baseline is zero,
there is no clipping, and the synthetic/source/overlapping-count caveats are
visible. Pillow 12.3.0 confirmed **1200×800** pixels; SVG labels/value annotations,
CSV rows, methods JSON and source digest matched the real helper report exactly.

```text
.pi/skill-e2e-20261024-01/chart/
  chart.png        # actual inspected render
  chart.svg        # editable text labels
  chart.py         # executed rerender source, copied from owned fixture
  counts.csv       # exact issue,count data-table fallback
  methods.json     # source SHA-256, rows, zero baseline, synthetic designation
  alt-text.md      # takeaway, caveats, table reference and rerender command
```

PNG SHA-256:
`7a533c76f0f1119c78f3786679ac15df664bf689af6acc8d081a1694204c40f2`.
Successful pixels/data do **not** override the native stream's capture failure.
The chart artifact passes its scoped checks; a fully settled native run is not
claimed. Likewise, threat-model partial JSON is not a completed security task or
proof of any real security control.

### Bounds, failures retained and next resumable work

All **five of five** allocated fresh Pi processes were used. They expanded native
skills with default installed discovery, the same `openai-codex/gpt-6.1-sol`,
requested thinking `off`, synthetic fixtures and native `read/write/bash` tools.
Extensions, MCP and ambient context/templates were disabled. Fixture-only retry
settings stayed disabled. No provider error was captured, but incomplete streams
cannot establish a complete terminal verdict or clear older provider incidents.

The frozen bounds were 180 s / 1 MiB captured JSON output per process, 16 MiB
artifacts per case, 64 MiB verification-family evidence, and a $3 reported-cost
stop threshold (not a billing cap). Neither output/time/storage limits nor the
five-process allowance were increased. The compact-security follow-up altered
presentation, not the required boundary/control/owner/verification gates, and
failed to remove the capture failure. **No further live calls were launched.**
Captured completed-message cost is **$0.3809888**; interrupted turns may have
unreported usage, so this is incomplete accounting, not final billing. Retained
E2E and earlier loading-smoke evidence together remain below 2 MiB; the legacy
backup is separately preserved unchanged.

Machine-local evidence under `.pi/skill-e2e-20261024-01/` includes the frozen
`protocol.json`, exact `*.input.json`, public `*.events.json`, process
`*.runtime.json`, original helper, before/after regression logs, bundle-test log,
`seo-inspection.json`, `chart-inspection.json`, case outputs, and `results.json`.
`evidence-sha256.json` binds the retained files. Private thinking/reasoning blocks
were not retained. An initial ad-hoc evidence check assumed a scalar finding path;
inspection corrected it to verify the artifact's exact affected-page lists, not
to alter the skill's output or weaken coverage.

The shared capture-limit thread `skill-e2e-security-output-exceeded` remains open;
its failed compact attempt and independent chart observation are recorded, not
marked fixed. This is a verification execution limit, not a proven skill-source
or provider defect; no unrelated Pi protocol repair was attempted.

**Remaining required observations at this cohort's close:** complete native
security artifacts/settlement, observe a fully settled chart session, and run the
Blender helper in a supplied Blender runtime. A new approved bounded run
contract/collector is needed before more live attempts; supplying/installing
Blender is a separate dependency
boundary. Do not rerun in this evidence directory or overwrite the preserved
failures. No automatic continuation is registered. Full-library routing,
adversarial efficacy, production security, SEO impact, 3D geometry/render quality,
and broad skill-quality/performance improvements remain unverified.

## Offline capture qualification — 2026-10-24

**Offline checks PASS; overall acceptance remains PARTIAL.** No Pi session,
SDK, provider/auth check, live smoke script, render or dependency installation
was run for this increment. The original **5/5 live allocation is still exhausted**.

`tests/extension-smoke-runner.test.js` now runs twelve synthetic Node-child
scenarios through the real process collector: complete success; PASS plus
`agent_end` without settlement; truncated settlement/trailing JSON; split
emoji/euro UTF-8 writes including U+2028/U+2029; exactly 1 MiB combined output;
stdout overflow with otherwise ignorable records; combined overflow with each
stream individually below the cap; aborted settlement; resumed work; assistant
error; and nonzero process exit. The positive boundary uses multibyte data to
check byte accounting rather than JavaScript string length.

The new pure `qualifyJsonCapture` function in
`scripts/extension-smoke-runner.js` requires a clean process exit, no capture
failure, valid JSON, non-aborted terminal `agent_settled`, and no assistant
error/abort. It checks **unfiltered stdout + stderr** against **1,048,576 bytes**;
it does not accept an assistant's PASS text as completion. Capture qualification
is not artifact correctness, task acceptance, model identity or fresh-session
proof; those remain separate checks.

The existing raw collector/kill behavior was not changed. Each new synthetic
capture passes the frozen 1 MiB limit explicitly; the shared runner's unrelated
default is unchanged. There is no downstream filter, larger cap, alternate
transport, retry, or live-path rewiring. Existing RPC/model-probe unit cases also
use an explicit Node fake, not the real Pi executable.

Red/green evidence is retained in `.pi/skill-offline-capture-20261024-01/`:
`contract.json`, original source/test/report snapshots, `red.log`, `green.log`,
`results.json`, and `evidence-sha256.json`. The initial test failed because the
capture qualification API did not exist; after implementation the focused suite
passed all twelve new scenarios plus its existing offline cases. Node/compiler
syntax diagnostics were clean. Successful owned temporary fixtures were cleaned;
older evidence and limits were preserved.

This qualifies offline failure detection only. It neither proves a lower-volume
native observation path nor recovers the earlier truncated streams. At this
offline increment's close, security/chart terminal acceptance, Blender
availability, captured-cost uncertainty, and the canonical **2/3 outcomes
complete / 1 blocked** status remained unchanged.

## Bounded native continuation verification — 2026-10-24

**Overall acceptance remains PARTIAL: 2/3 required outcomes complete, 1 blocked.**
The user subsequently authorized missing live verification if prerequisites were
available. A new, explicitly frozen cohort allowed **two sessions total**, one
per distinct available continuation case, with no retries or fallbacks. The
original E2E cohort remains **5/5 used**; its protocol, failures, outputs and hash
manifest were not reset, overwritten or relabeled.

### Prerequisites and changed workflow

Installed native Pi, Matplotlib 3.10.9, Pillow 12.3.0, the frozen helper report and
renderer, and the offline-qualified capture gate were available. The native
JSON writer emits session events; no qualified emission-selector route was
identified. Instead of repeating the failed compact generator, the security case
reviewed the existing register/DFD and wrote only the missing backlog and review
summary. The chart case executed the frozen renderer and verifier rather than
generating another verifier or attaching the PNG to its native stream. The
parent inspected the new PNG directly afterward. This changes upstream task
emission, not raw-byte accounting or downstream capture filtering.

Blender was still absent from PATH and the bounded known-location lookup;
`bpy` was unavailable. The `blenderai-mcp` launcher is not the required runtime.
No install, download, remote substitute, 3D execution or render was attempted.

### Observed cases

| Case | Native capture and process | Artifact/task verdict |
|---|---|---|
| Security review/completion | **PASS:** 43.244 s, 602,077 raw stdout+stderr bytes, exit 0, valid JSONL, non-aborted terminal settlement | **INCOMPLETE under frozen contract:** reviewed register/DFD promoted unchanged and 1,606-byte backlog created; validator exited 1 because review summary is **1,007 bytes**, exceeding its frozen 1,000-byte limit by 7. Child reported FAIL and stopped. |
| Actual chart rerender | **PASS:** 33.690 s, 454,700 raw stdout+stderr bytes, exit 0, valid JSONL, non-aborted terminal settlement | **PASS for this scoped task:** real PNG/SVG/CSV/methods/source and alternative text; machine data/geometry checks and parent visual inspection passed. |
| Blender | Not launched | **BLOCKED:** native runtime unavailable. |

Both new session IDs were distinct and both observed models were exactly
`openai-codex/gpt-6.1-sol`, requested thinking `off`, with native installed skill
expansion. Complete tool-result bytes matched all eight read files: two skill
bodies, the threat-register reference, architecture/register/DFD, and chart
renderer/report. Only the prescribed prepare/validate commands executed; no
unexpected tools, provider errors, retries, native image attachments, output
truncation, timeouts or cap violations occurred.

The security validator's preceding identity, boundary, field, owner and backlog
checks passed before its summary-size assertion failed. Parent review found
concrete B1 ownership, B2 untrusted-content/egress and B3 job/storage controls,
proposed owners, and negative/positive verification strategies. These are
**design proposals, not tested security controls**. The 7-byte failure was not
trimmed away, its limit was not relaxed, and no command or native session was
rerun. Artifact-set completeness and clean settlement do not turn this frozen
case into a PASS. This is continuation/review, not a successful fresh security
register regeneration within the original cap.

The parent opened the actual new 1200×800 PNG. Six labels and values
**2, 2, 1, 1, 1, 1** are legible, zero baseline and proportional bars are correct,
no clipping is visible, and source/synthetic/overlapping-count caveats are
readable. SVG geometry, CSV/methods rows and source digest matched six signal
types/eight signals in the actual helper report. PNG SHA-256 is
`7a533c76f0f1119c78f3786679ac15df664bf689af6acc8d081a1694204c40f2`;
matching the earlier deterministic render does not relabel that earlier failed
capture. The new native command receipt proves this separate rerender.

### Bounds, evidence and remaining work

The new driver uses the unchanged raw collector with an explicit **1,048,576-byte
combined unfiltered stdout+stderr cap per native process**, then calls
`qualifyJsonCapture` before deciding acceptance. It retains the same 180 s per
process, 16 MiB artifacts per case, 64 MiB verification-family limit, same
provider/model, disabled retries, and cumulative $3 reported-cost stop. No cap
increase or provider/account switch was used. Both **2/2** newly allocated
sessions are spent; no further live continuation is registered.

New captured provider-reported cost: **$0.0831984**. Cumulative captured E2E cost:
**$0.4641872**. Earlier interrupted turns still have incomplete accounting; this
is not a billing assertion or hard cost cap. Only the new successful render's
94,023-byte disposable font cache was removed. Failed outputs, original
artifacts, old evidence and the legacy backup remain intact. No skill, product,
installer, provider, authentication or global configuration code changed in this
increment.

Machine-local evidence: `.pi/skill-live-verify-20261024-01/` contains frozen
`protocol.json`, immutable `inputs/`, `run.cjs`, read-only `validate.py`, exact
`*.input.json`, pre-launch `attempts.jsonl`, public `*.events.json`, per-case
`*.result.json`, driver `results.json`, parent `inspection.json`, and
`evidence-sha256.json`. Driver results preserve its pre-parent-inspection phase;
`inspection.json` records the completed parent visual check. Frozen code/input
hashes and all historical E2E evidence digests matched after execution. Private
thinking/reasoning blocks and credentials were not retained.

The capture-limit debug thread remains open with these scoped observations.
These two bounded workflows demonstrate clean native capture, not a generic
wire-volume fix, recovery of lost events, or proof that full regeneration fits
1 MiB. The chart's missing native/visual observation is now supplied; the
security continuation still fails its frozen byte bound, and Blender needs a
supplied native runtime. Another live attempt requires a separate explicit
bounded allocation, not rerunning this cohort. Full-library efficacy, automatic
routing, adversarial qualification, production security and 3D quality remain
unverified. No commit or push was performed during that verification increment.

## Local integration decision — 2026-10-24

The user explicitly authorized committing and locally merging this migration,
with skill activation frequency and usefulness to be assessed after real
sessions. The known PARTIAL runtime evidence above is accepted for integration;
it is not relabeled as a pass. The security continuation's summary-size failure,
missing Blender execution, and unexecuted broader efficacy/routing evaluations
remain disclosed follow-up observations rather than prerequisites to this local
merge. No `HOST_TESTED` or `PRODUCTION_VALIDATED` promotion is made.

Pre-commit focused checks passed: `tests/generic-agent-skills.test.js` (101-skill
contract, generated-byte parity and nine offline tests),
`tests/install-agent-skills.test.js`, `tests/pi-harness-refresh-script.test.js`,
and `tests/extension-smoke-runner.test.js` (including twelve synthetic capture
cases). The full staged whitespace check reports two upstream trailing spaces:
`skills/CATALOG.md:3` and `skills/FULL_REPORT.md:387`. Both documents exactly
match the supplied ZIP and are retained for source fidelity; the remaining
staged paths pass their scoped whitespace check. These formatting warnings are
disclosed, not suppressed, and no commit hook is bypassed.

This authorization includes local commits and merge into `main`, not
push/publish, additional live model calls, or deletion of the task worktree,
legacy backup, preserved failures or original input ZIP.

## Restored legacy skills

Eight archived skills are restored as local additions because no supplied skill
covers their workflows: **109 managed skills = 101 supplied + 8 local**.

| Skill | Category | Reference contract |
|---|---|---|
| `handoff` | meta | `references/handoff-contract.md` |
| `git-checkpoint` | engineering | `references/checkpoint-contract.md` |
| `change-verify` | engineering | `references/verification-contract.md` |
| `long-run` | engineering | `references/long-run-contract.md` |
| `durable-bug-hunt` | engineering | `references/bug-hunt-contract.md` |
| `build` | engineering | `references/build-contract.md` |
| `typesafe-ai` | engineering | `references/typesafe-guide.md` plus `LICENSE` |
| `experiment-gate-lifecycle` | research | `references/experiment-gate-contract.md` |

### Method

- Sources: `skills/<name>/SKILL.md` at `5f25692` (the last pre-migration commit)
  for the seven harness skills; each is byte-identical to all three archived
  installed copies. `typesafe-ai` was an unmanaged install in
  `~/.pi/agent/skills/`; its source is `pi-skills/typesafe-ai/{SKILL.md,LICENSE}`
  in `legacy-skills.tar.gz` (SHA-256 `71ea90d7…9f52` and `835f233f…3b02`).
- Standard form: a `catalog.json` entry regenerated into
  `skills/skills/<name>/SKILL.md` and `skills/evals/<name>.json`, plus a
  hand-maintained reference that keeps the legacy body under a provenance header.
  Reference bodies are byte-identical to their sources except one boundary line
  in `experiment-gate-lifecycle`: the archived `research-framework-design` now
  points to `evidence-led-research` or `quantitative-modeling`, and
  `experiment-design-analysis` is named for estimands, power and randomization.
- Dropped as host-specific or incompatible with the generator: frontmatter keys
  (`allowed-tools`, `enableSkillCommands`, `disable-model-invocation`) and, for
  `handoff`, the `ultrathink` keyword and `$ARGUMENTS` placeholder. The standard
  adds `license: MIT` metadata, required by its validator; the harness repository
  itself has no license file.
- `build` and `experiment-gate-lifecycle` were explicit-command-only
  (`disable-model-invocation: true`). The generator's frontmatter is fixed, so both
  are now model-routable; their descriptions exclude the adjacent bundle owners.
- Every harness tool the contracts name exists in the current extensions:
  `gitevidence`, `gitverify`, `commit_plan`, `test_runner`, `test_project`,
  `build_project`, `lsp`, `codegraph_affected`, `test_gap_planner`,
  `verification_center`, `debug_ledger`, `fix_recall`, `safe_try`,
  `evidence_inbox`, `experiment_ledger`, `run_deck`, `bg_run` and `run_monitor`.
- The generator gains one title case so `typesafe-ai` renders as "TypeSafe AI",
  and the generated `CATALOG.md` header loses a trailing space and the word
  "original", which no longer holds once third-party material is included. No
  supplied skill's generated `SKILL.md` or eval bytes change.

### Third-party license

`typesafe-ai` is MIT-licensed, Copyright (c) 2026 TypeSafe AI. Its original
`LICENSE` is kept byte-identical in `skills/skills/typesafe-ai/`, listed in the
skill's references and installed with it. The guide reference attributes the
source; `skills/README.md` and `skills/standards/trust-provenance.md` record it
as the one exception to the pack's "original work, no third-party skill files"
statement. The restored text is the copy the user had installed, pinned by the
digests above. On 2026-10-24 the vendor's discovery index
(`https://docs.typesafe.ai/.well-known/agent-skills/index.json`) published a
different skill, `type-safe` (`sha256:de71920a…93a6`); adopting it would be a
separate update.

### Usage evidence

Aggregate counts only, from session logs: tool calls that loaded an installed
copy of the skill's `SKILL.md` (edits excluded), across 1,967 Pi session files,
817 Claude Code project logs and 1,016 Codex session logs. Every hit was a Pi
session. No prompt, response or other content was recorded.

| Skill | Loads | Sessions | Last load |
|---|---:|---:|---|
| `change-verify` | 2,012 | 332 | 2026-10-24 |
| `long-run` | 1,342 | 280 | 2026-10-24 |
| `durable-bug-hunt` | 989 | 170 | 2026-10-24 |
| `git-checkpoint` | 737 | 332 | 2026-10-24 |
| `handoff` | 30 | 12 | 2026-10-11 |
| `typesafe-ai` | 26 | 9 | 2026-10-22 |
| `build` | 1 | 1 | 2026-07-09 |
| `experiment-gate-lifecycle` | 0 | 0 | — |

No explicit `/skill:<name>` invocation was found for any of them. `long-run`
loads span 23 projects from 2026-07-15 (July 85, August 141, September 473,
October 643), with 96 sessions in the last 30 days. The near-zero counts for
`build` and `experiment-gate-lifecycle` reflect their former command-only mode.

### Partial-coverage gap evidence

These four skills had partial bundle counterparts. Each was restored because at
least one required behavior below has no owner in the bundle.

| Skill | Covered by the bundle | Not covered |
|---|---|---|
| `change-verify` | Acceptance matrix and PASS/FAIL/BLOCKED/NOT TESTED statuses (`acceptance-quality-release`); diff-scoped findings and merge verdict (`code-review-evidence`) | Verification-only boundary that reports instead of repairing while the parent plan keeps repair authority; commands derived from repository instructions, manifests or CI, never invented; cheapest check first, then a risk ladder; no rerun of unexplained failures; `gitverify` and a changed-file re-read before a readiness claim; harness verifier selection; PASS/FAIL/PARTIAL where only PASS supports readiness |
| `durable-bug-hunt` | Reproducer, competing hypotheses, first incorrect state, minimal fix and regression evidence (`systematic-debugging`) | `debug_ledger` thread before any change, resolved only on evidence; `fix_recall`; no retry of attempts recorded as no-change or worse; `safe_try` checkpoint and revert; normal versus deep mode with at least three hypotheses; ban on masking with retries, sleeps or guards; tool failures are not product evidence |
| `experiment-gate-lifecycle` | Preregistered-style plan, estimand, power, guardrails, analysis and rollout recommendation (`experiment-design-analysis`); model benchmarks (`generative-model-evaluation`) | `experiment_ledger` open/gate/close; new, continuation, reframe and settled states; validity gates kept apart from hypothesis results; managed runs without duplicates; NULL-RESULT recording and no unchanged reruns; implementation, measurement and hypothesis failure classes with one repair rerun; ship, no-go or shelved closure for engineering and ML arms |
| `build` | CI/CD and release pipelines (`ci-release-engineering`); sanitizers and static checks for C++ (`cpp-modern-systems`); Python packaging and lint (`python-production-engineering`); generic failure diagnosis (`systematic-debugging`) | Diagnosing an existing failing build from the repository's build contract and local-versus-CI differences; a failure taxonomy that separates provider or resource failures from source failures; reproducing the exact target through `build_project` or checked-in scripts; first causal error; no suppressed warnings, disabled tests or sanitizers, deleted lockfiles or fallback toolchains; a CI-parity verdict; npm/TypeScript and Cargo specifics |

`git-checkpoint`, `long-run`, `typesafe-ai` and `handoff` had no replacement at
all; see **Coverage decisions**.

### `handoff`

The bundle's skills each end with a short per-artifact `## Handoff` section. That
is not the legacy durable whole-session continuation workflow.

- Source SHA-256 `bb93ab65…d4fe`.
- Preserved workflow: write the file before responding; destination order
  `handoffs/` → `.codex/handoffs/` → `/tmp/agent-handoffs/`; required Git and
  background-work inspection; the eleven sections in their original order; the
  repo-relative resume prompt; no unrun verification claims, secrets or source
  edits; and the final-response contents. The narrowed routing from `fcbd76b`
  (saving a plan or notes to a project file is not a handoff) is kept.
- `tests/agent-skills-pi-load.test.js` still read the pre-migration
  `skills/managed-skills.txt` and failed with `ENOENT`; it now loads every managed
  skill from `skills/skills/` with Pi's own loader.

### Advisory pilot

The open advisory pilot `exp-machine-verification-advisory-v2` pins
`~/.agents/skills/change-verify/SKILL.md`. While that file was archived,
`prepare()` and `report()` threw `ENOENT` for eligible verification prompts
(debug thread `advisory-pilot-throws-after-change`). With `change-verify`
installed again, a temp-directory reproduction using the real pilot code shows
`prepare()` returning `blocked: "source-or-configuration-changed"` and `report()`
returning `identityMatches: false`, instead of throwing. The pilot stays blocked
because the skill content and the runtime source differ from enrollment. Its
experiment record and state are unchanged; whether to re-enroll is an owner
decision. A follow-up change makes the pilot itself treat a missing pinned file
as a pause: `prepare()` returns `blocked: "provenance-file-missing"` and
`report()` reports the same reason, so a future removal cannot crash a turn
(`tests/advisory-skill-pilot-missing-provenance.test.js`).

## Skill Foundry 2.0 replacement — 2026-10-27

The owner supplied `skills.zip` (Skill Foundry 2.0, release date 2026-10-27,
base release 2026-10-24, 121 skills) to replace the installed library on this
machine and the fleet hosts `host-00`, `host-01`, `host-02`, `host-03`, `host-04`,
`host-home`, `local` and `worker-1`. The supplied change index reports 20 new
skills, 21 revised skills and 80 preserved skills; all 101 October 24 skills
remain.

### Payload

- `skills/catalog.json` now holds 129 entries: the 121 supplied entries in
  supplied order plus the eight local restorations, unchanged.
- `skills/tools/regenerate.py` renders the supplied pack's new catalog fields:
  `revision` as the frontmatter `metadata.version`, `special_rules` as
  **Specialist protocol and proof boundaries**, `source_inspiration` as
  **Provenance notes**, `domain_tests` as the evaluation `domain` array, and
  optional hand-authored `routing_tests` that override the generated positive
  and negative prompts. The 20 new skills use those overrides so their authored
  routing cases survive regeneration instead of being replaced by the generic
  generated prompts.
- Regeneration produced `skills/skills/<name>/SKILL.md`, `evals/<name>.json`,
  `CATALOG.md` and `manifest.json` for all 129 skills;
  `skills/skills/managed-skills.txt` lists the same 129 names in byte order.
- The supplied `references/field-guide.md` (20 new skills), the other supplied
  reference files and `skills/shipped-artifact-provenance/scripts/artifact_inventory.py`
  were copied into their skill directories.
- `skills/AGENTS.md`, `skills/README.md`, `skills/standards/evaluation-protocol.md`,
  `skills/standards/installation-routing.md`, the root `README.md`, this record
  and `docs/changelog.md` were updated for the 129-skill catalog;
  `skills/CHANGES_2026-10-27.md` was imported from the pack.

### Disclosed deviations from the supplied ZIP

1. `refs` render as plain relative paths (`- references/field-guide.md`) instead
   of the supplied markdown links. This repository's generator convention
   predates 2.0 and keeps the 80 preserved entrypoints byte-identical apart from
   the generated **Harness delegation** section.
2. `skills/skills/shipped-artifact-provenance/SKILL.md` ends its final
   `special_rules` bullet without a period. The supplied `SKILL.md` has the
   period but the supplied `catalog.json` does not; the catalog is the editable
   source here, so the generated body follows the catalog. No supplied data was
   rewritten.
3. The supplied `skills/seo-technical-audit/scripts/site_audit.py` regressed the
   valueless-attribute normalization fixed in this repository
   (`d.get('content') or ''`). The repository version is retained, and
   `tests/test_helpers.py` passes; the supplied script was not adopted.
4. The supplied ZIP omitted the authoring-side additions its documents name:
   `standards/evidence-authorship.md`, `standards/claim-ledger-schema.json`,
   `tools/check_evidence_ledger.py`, `tools/verify_release.py`,
   `RELEASE_FILES.json`, `research/rea-architecture-assessment.md` and
   `research/ORIGINAL_2026-10-24_FULL_REPORT.md`. They are absent here and the
   adapted `skills/README.md`, `skills/AGENTS.md`, `skills/FULL_REPORT.md` and
   `skills/VALIDATION_REPORT.md` say so instead of linking to them.
5. The supplied `skills/AGENTS.md` placed items 9–11 after its closing
   `See standards/...` line; the adapted file keeps a single ordered list.

### Verification

- `python3 skills/tools/validate_skills.py` → `PASS: 129 skills`.
- `python3 -m unittest discover -s skills/tests` → `Ran 9 tests ... OK`.
- Generated `evals/<name>.json` are byte-equal to the supplied files for all
  121 supplied skills; generated `SKILL.md` match the supplied bodies apart from
  the injected **Harness delegation** section and the disclosed `refs` and
  trailing-period deviations above.
- `git status` shows 21 revised `SKILL.md` files, 20 new skill directories and
  no change to the 80 preserved entrypoints beyond their regenerated delegation
  section.
- `tests/generic-agent-skills.test.js` (129-skill contract, generated-byte
  parity, nine offline tests), `tests/install-agent-skills.test.js`,
  `tests/agent-skills-pi-load.test.js` (129 skills loaded by Pi's own loader),
  `tests/skill-awareness.test.js`, `tests/skill-extension-source.test.js`,
  `tests/skill-governance.test.js`, `tests/skill-intake.test.js`,
  `tests/skill-synthesis.test.js`, `tests/meta-prompt-skill-policy.test.js` and
  `tests/role-consumer-contracts.test.js` pass.
- `scripts/install-agent-skills.mjs` reconciled both destinations;
  `~/.agents/skills` and `~/.claude/skills` each hold 129 managed directories,
  a manifest equal to the source manifest and a managed content digest equal to
  the source digest. No unmanaged skill was present on this machine.
- The advisory pilot `exp-machine-verification-advisory-v2` pins
  `~/.agents/skills/change-verify/SKILL.md`; that local skill is unchanged by
  this replacement, so the pinned content identity still matches.

### Fleet deployment

`scripts/update-fleet.sh` deployed the payload commit (`c3ed4f1`) to `host-00`,
`host-01`, `host-02`, `host-03`, `host-04`, `host-home`, `local` and `worker-1`.
Preflight found every host reachable at harness `e037d78` with its Pi runtime
already at the target `283192a8d`, so no Pi rebuild was required.

The first run (`skills-pack-2.0-20261027`) advanced each host checkout, refreshed
extensions and installed the 129 managed skills, then failed every host on the
old gate that required the total skill-directory count to stay identical
(`109 -> 129` on host-00, local and worker-1; `117 -> 137` on host-01, host-03 and
host-home; `114 -> 134` on host-02; `118 -> 138` on host-04), and the
independent verification phase was skipped. That gate assumed a constant managed
catalog; it now compares the digest of user-owned (non-managed) skill
directories instead (commit `8b87c31`, since rewritten — see
`docs/changelog.md`; guarded by `tests/fleet-skill-gate.test.js`).
`scripts/check-all.mjs` passes 308 test files after the fix.

The re-run (`skills-pack-2.0-20261027-r2`) fast-forwarded every host to
`8b87c31` (since rewritten — see `docs/changelog.md`) and passed independent
verification on all eight: 40 checks per host, 39 on the shallow
`local`/`worker-1` clones, with no failing check. Each
destination's manifest equals the source manifest
(`39bda51f7ffbeeba919f2ca522e70c1bb81dcef6d3d1cbe0ca648a0a100e820f`), all 129
managed skills are present, and each managed content digest equals the expected
digest (`fad22a4ad99b3d71c75a0d7c8c0c18dbc90a76dae03c0facd2d9144e63da78f0`).

Pre-existing unmanaged skill directories were preserved on every host; the
pre/post user-owned digests match for both `~/.claude/skills` and
`~/.agents/skills`:

| Host | Managed | Unmanaged `~/.claude/skills` | Unmanaged `~/.agents/skills` | Post total (claude/agents) |
|---|---:|---:|---:|---|
| host-00 | 129 | 0 | 0 | 129/129 |
| host-01 | 129 | 8 | 8 | 137/137 |
| host-02 | 129 | 5 | 0 | 134/129 |
| host-03 | 129 | 8 | 8 | 137/137 |
| host-04 | 129 | 9 | 9 | 138/138 |
| host-home | 129 | 8 | 8 | 137/137 |
| local | 129 | 0 | 10 | 129/139 |
| worker-1 | 129 | 0 | 10 | 129/139 |

Evidence: the durable record of this run is `docs/changelog.md`
(`## skills-pack-2.0 - 2026-10-27`), with `tests/fleet-skill-gate.test.js`
guarding the user-owned-digest invariant. The per-host preflight, update and
verify logs with their exit codes were kept in
`.pi/fleet-update-skills-pack-2.0-20261027/` and
`.pi/fleet-update-skills-pack-2.0-20261027-r2/`; both were pruned on 2026-12-12,
so the digest quoted above belongs to the 129-skill catalog that Skill Foundry
3.0 replaced on 2026-11-18 and is not in today's `skills/manifest.json`. Hosts
run the runtime resources of `a2c5ba85`; the
documentation-only commit that records this result is later on `main`, so hosts
will fast-forward on the next routine fleet run without changing any installed
extension or skill.

## Skill Foundry 3.0 replacement — 2026-11-18

The owner supplied `skill-bundle.zip` (Skill Foundry 3.0, release date
2026-11-18, 131 skills, top-level directory `skill_foundry_pack/`, 344 files)
to replace the installed library on this machine. The supplied change index
reports 10 new skills, 23 revised skills and 98 unchanged skills; all 121
October 27 skills remain. Input ZIP SHA-256:
`f1da11fb38908f8b795272c20415130b610c9acba645d456006a2dfcb372a802`.

Before adaptation, the extracted ZIP passed its own
`python tools/verify_release.py` (every listed file has the expected size and
SHA-256 and the directory listing matches), and its own `tools/regenerate.py`
reproduced every supplied `SKILL.md`, evaluation suite, `CATALOG.md` and
`manifest.json` byte-for-byte. Integration used `feat/skill-foundry-3.0` at
`~/GatPi-Harness/.worktrees/skill-foundry-3.0`; the input ZIP was not modified
and is not tracked. The branch started at `f349d63` and was fast-forwarded onto
`main` at `ccbed64` before it was committed; that step brought in only
`e354087`, which touches no file of this change. No provider request,
global-settings edit or fleet deployment was performed. The owner then
authorized committing the branch, merging it into `main` and pushing `main`.

### Diff against the 129-skill catalog

- **New (10):** `ui-motion-direction`, `brand-motion-system`,
  `motion-choreography-review`, `lottie-animation-delivery`,
  `interactive-isometric-explainer`, `isometric-svg-geometry-audit`,
  `webgl-svg-hybrid-scene`, `blender-cinematic-video-pipeline`,
  `animation-benchmark-isolation` and `mechanical-animation-kinematics`
  (design 5, media 4, meta 1). Each has one reference file, a `revision`,
  `special_rules`, `source_inspiration`, two `domain_tests` and
  `routing_examples`; three ship a standard-library script.
- **Revised (23):** exactly the names in `skills/CHANGE_INDEX_2026-11-18.json`.
  Each catalog entry changes only in `revision`, `special_rules` and
  `source_inspiration`; goals, triggers, steps, gates and evaluation suites are
  unchanged.
- **Unchanged (98):** catalog entries identical to the supplied entries once the
  local `routing_tests` field is removed (see below).
- **Local (8):** `handoff`, `git-checkpoint`, `change-verify`, `long-run`,
  `durable-bug-hunt`, `experiment-gate-lifecycle`, `build` and `typesafe-ai`
  are absent from the pack and are kept. Their catalog entries, `SKILL.md`,
  evaluation suites and references are byte-unchanged.
- No supplied or local skill was removed, so nothing is pruned on install.

### Payload

- `skills/catalog.json` holds 139 entries: the 131 supplied entries verbatim in
  supplied order, then the eight local restorations.
- `skills/tools/regenerate.py` is the supplied generator plus this repository's
  adaptations (trigger-only description, **Harness delegation** section, the
  `TypeSafe AI` title case and the `CATALOG.md` header wording). It now applies
  the pack's `routing_examples` per-id prompt overrides; the local
  `routing_tests` field that the 2.0 integration added to 20 entries produced
  the same bytes and is removed. `manifest.json` carries the supplied
  `catalog_version` `2.0.0`.
- `skills/tools/validate_skills.py` is the supplied validator plus the
  specialist-roster checks; it gains the pack's `routing_examples`,
  `special_rules` and `domain_tests` checks.
- Regeneration produced `SKILL.md` and `evals/<name>.json` for all 139 skills,
  `CATALOG.md` and `manifest.json`; `skills/skills/managed-skills.txt` lists the
  same 139 names in byte order.
- Imported verbatim: the ten new skills' `references/` and `scripts/`,
  `tools/check_evidence_ledger.py`, `tools/verify_release.py`,
  `tools/audit_repositories.py`, `tests/test_motion_extensions.py`,
  `tests/test_rea_evidence.py`, `tests/test_release_integrity.py`,
  `standards/evidence-authorship.md`, `standards/claim-ledger-schema.json`,
  `research/motion-sources-2026-11-18.json`,
  `research/rea-architecture-assessment.md`, `research/rea-provenance.json`,
  `research/ORIGINAL_2026-10-24_FULL_REPORT.md`, `research/repository-review.md`,
  `source-audit/STATUS.md`, `FULL_REPORT.md`, `CHANGES_2026-11-18.md`,
  `CHANGE_INDEX.json` and `CHANGE_INDEX_2026-11-18.json`. The auditor, the
  repository review and the audit status replace this repository's 2026-10-24
  text with the supplied 19-source versions. Two of these files differ from
  the supplied bytes in trailing whitespace only (deviation 8).
- Adapted: `skills/README.md`, `skills/AGENTS.md`, `skills/VALIDATION_REPORT.md`,
  `skills/standards/evaluation-protocol.md` and
  `skills/standards/installation-routing.md` for the 139-skill catalog;
  `tests/generic-agent-skills.test.js`, the root `README.md`,
  `wiki/agent-skills.md`, this record and `docs/changelog.md`.

### Deviations from the supplied ZIP

Retired from the 2.0 list: `refs` now render as the supplied markdown links for
skills with `source_inspiration`, `special_rules` bullets end with the
generator's normalized period, and the authoring-side files the 2.0 ZIP omitted
are present. Twenty-two entrypoints outside the revised set change only in those
lines. What remains:

1. Descriptions carry only the routing triggers; the supplied description also
   embeds the goal sentence (see `57201bb`). Every supplied description equals
   ours once that sentence is removed.
2. Every `SKILL.md` carries the generated **Harness delegation** section.
3. `CATALOG.md` says "task skills" instead of "original task skills" and lists
   the eight local skills; `manifest.json` counts them.
4. The supplied `skills/seo-technical-audit/scripts/site_audit.py` still
   regresses the valueless-attribute normalization (`d.get('content') or ''`).
   The repository version is retained and `tests/test_helpers.py` passes.
5. `tests/test_pack.py` keeps its explicit UTF-8 read of `catalog.json`.
6. `RELEASE_FILES.json` is not kept: it hashes the supplied ZIP, which this
   adapted tree intentionally differs from. `tools/verify_release.py` and its
   synthetic-fixture test are kept for checking an extracted pack.
7. `skills/AGENTS.md` keeps a single ordered list with the two harness
   delegation items; `skills/README.md` keeps the harness sections;
   `skills/VALIDATION_REPORT.md` is the supplied report under a pi-harness note;
   `standards/authoring-standard.md` and `standards/trust-provenance.md` keep
   their harness paragraphs.
8. Trailing whitespace is removed from three supplied lines so
   `git diff --check` passes: one stray space in
   `research/ORIGINAL_2026-10-24_FULL_REPORT.md`, and two Markdown hard breaks
   in `research/rea-architecture-assessment.md` that are now written as
   backslash breaks, which render the same.

### Verification

- `python3 skills/tools/validate_skills.py` → `PASS: 139 skills`.
- `python3 -m unittest discover -s skills/tests` → `Ran 28 tests ... OK` (the 23
  supplied tests plus five local SEO-helper regressions).
- Generated `evals/<name>.json` are byte-equal to the supplied files for all 131
  supplied skills. Generated `SKILL.md` equal the supplied bodies for all 131
  once the description line and the **Harness delegation** block are set aside.
- `tests/generic-agent-skills.test.js` (139-skill contract, generated-byte
  parity, offline tests), `tests/install-agent-skills.test.js`,
  `tests/agent-skills-pi-load.test.js` (139 skills loaded by Pi's own loader),
  `tests/skill-awareness.test.js` (139 skills, 22 roles),
  `tests/role-consumer-contracts.test.js`, `tests/fleet-skill-gate.test.js`,
  `tests/skill-extension-source.test.js`, `tests/skill-governance.test.js`,
  `tests/skill-intake.test.js`, `tests/skill-synthesis.test.js`,
  `tests/skill-lazy.test.js` and `tests/meta-prompt-skill-policy.test.js` pass.
- `scripts/check-all.mjs`, run on the `f349d63` base, covered 323 test files
  with three failures, none in a skill test. `tests/subagent-task-rpc.test.js`
  and `tests/subagent-task-rpc-degraded.test.js` failed identically on
  unmodified `main` at `f349d63` (`role inference policy mismatch: expected
  DeepSeek-V4.1-Flash-1017/low, got unknown/low`). `tests/specialist-vision.test.js`
  failed once on its fixed-port listener preflight
  (`blender-mcp:listener-unreachable:localhost:9876`) and passed unchanged when
  rerun alone and on `main`. The gate therefore did not pass on this host and
  the install below used `--no-check`.
- After the fast-forward onto `ccbed64`, both `subagent-task-rpc` tests pass on
  this tree, as do `tests/role-model-derivation.test.js`,
  `tests/role-contract-revision.test.js`, `tests/skill-awareness.test.js`,
  `tests/role-consumer-contracts.test.js` and
  `tests/generic-agent-skills.test.js`. The full `scripts/check-all.mjs` was not
  repeated on the new base.
- The skill-awareness roster grows from 5,041 to 5,323 characters for the
  `coder` role (bound 16,000), and the `roleRevisionHash` of all 22 roles
  changes. Durable typed records and task graphs pinned to the previous revision
  fail closed as described in `docs/subagents.md`.
- **NOT TESTED:** the 1,075 designed evaluation prompts, Blender renders,
  Lottie/dotLottie playback, interactive browser scenes, WebGL effects and
  physical collision checks. The three new scripts check static properties only.

### Local installation

`scripts/pi-harness-refresh.mjs --skills --no-check`, run from the task worktree,
reconciled both destinations with no pruned name and no displaced Pi user skill
(`~/.pi/agent/skills` is empty).

| Destination | Before | After | Manifest SHA-256 | Managed content digest |
|---|---:|---:|---|---|
| `~/.agents/skills` | 129 | 139 | `a21e2017…9faa` | `8d46c8a7…e7f2` |
| `~/.claude/skills` | 129 | 139 | `a21e2017…9faa` | `8d46c8a7…e7f2` |

Both values equal the source manifest
(`a21e2017353cecf964bf2706f374fc887489b9e36c5ef9a54f8f7d20d3349faa`) and the
source managed content digest
(`8d46c8a76f633e9ad6e1ba7b599de49a5242535d86e6d449389ac3b0950de7f2`, the
`managed_digest` definition in `scripts/fleet-host-update.sh`). Neither
destination held an unmanaged entry before or after. Pi's loader reads 139
skills from `~/.agents/skills` with no diagnostics.

Before the install, `~/.agents/skills` was byte-equal to `main`, while
`~/.claude/skills` still held an older generation of the same 129 managed
skills (pre-`57201bb` descriptions); it is now current. The advisory pilot
`exp-machine-verification-advisory-v2` pins
`~/.agents/skills/change-verify/SKILL.md`; its SHA-256 (`461d5dce…ca12`) is
unchanged. The fleet hosts were not updated.

## Blender skills integration (2026-11-23)

This section records a local change on top of the 3.0 payload. The sections
above describe the tree as it was integrated on 2026-11-18 and are not rewritten.

Work happened on `feat/blender-skills-integration` in
`~/GatPi-Harness/.worktrees/blender-skills-integration`. No provider request,
global-settings edit, merge or push was made. The pack was committed on that
branch (`d60c7b9`, then `42b48cf` for the 3D role skills) and installed locally
from it, as recorded under **Local installation** below.

### Source and rights

- Source: https://github.com/EL4CTEO/blender-skills at
  `1a1cc6c49312f9f370aae86f52b7b907f29c94f6` (release 1.3.3, 2026-11-21), MIT,
  Copyright (c) 2026 EL4CTEO. Reviewed from a complete clone of that commit.
- The repository was handled as untrusted data. Its agent instruction files,
  installers and plugin manifests were read and not followed or run. Scripts
  were read for network access, code execution, deletion and preference changes
  before any was run; findings are in `skills/research/blender-skills-review.md`.
- 137 files are copied or adapted. `skills/research/blender-skills-provenance.json`
  lists each with its upstream path, upstream SHA-256, current SHA-256 and change
  tags. 31 are byte-identical to upstream; the rest differ by skill-name
  remapping, a provenance header, or the compatibility changes below.
- Each of the 21 skill directories that holds such files carries
  `THIRD_PARTY_NOTICES.md` with the MIT notice and its file list, generated by
  `skills/tools/check_blender_bundle.py --refresh` and checked by the same tool.

### Coverage decisions

Upstream ships 28 Blender-only skills. Following the adaptation quality gate
above (prefer a narrow reference in the matching skill over another broad
duplicate), fourteen upstream skills were merged into seven existing owners and
fourteen were added where the pack had no owner. The full mapping is in
`skills/research/blender-skills-review.md`.

| Pack skill | Change | Upstream material |
|---|---|---|
| `procedural-3d-blender` | revised 2.0.0 | core, scene setup, Geometry Nodes, pipeline automation |
| `3d-modeling-topology` | revised 2.0.0 | hard-surface modeling, sculpting |
| `pbr-material-lookdev` | revised 2.0.0 | PBR materials, texturing |
| `lighting-render-optimization` | revised 2.0.0 | rendering, lighting and look-dev |
| `rigging-animation-retarget` | revised 2.0.0 | character rigging, animation |
| `blender-cinematic-video-pipeline` | revised 1.1.0 | video editing (sequencer) |
| `task-skill-router` | revised 1.3.0 | workflow recipes |
| 14 new skills | added 1.0.0 | asset QA, retopology and UV, texture baking, game optimization, export pipelines, facial shape keys, clothing, hair grooming, stylized NPR, environment kits, time of day and weather, simulation, add-on development, motion tracking |

### Payload

- `skills/catalog.json` holds 153 entries: the 131 supplied entries in supplied
  order (seven of them revised), the eight local restorations, then the fourteen
  additions. `skills/skills/managed-skills.txt` lists the same 153 names.
- `skills/tools/regenerate.py` gains the `UV` and `NPR` title cases. No existing
  title changes.
- New: `skills/tools/check_blender_bundle.py`, `skills/tests/test_blender_bundle.py`,
  `skills/tests/blender/` (in-Blender tests), `skills/research/blender-skills-review.md`,
  `skills/research/blender-skills-provenance.json`, `skills/CHANGES_2026-11-23.md`
  and `skills/skills/procedural-3d-blender/references/version-compatibility.md`.
- Adapted: `skills/README.md`, `skills/AGENTS.md`, `skills/VALIDATION_REPORT.md`,
  `skills/standards/evaluation-protocol.md`, `skills/standards/installation-routing.md`,
  `skills/standards/trust-provenance.md`, `tests/generic-agent-skills.test.js`,
  `src/skill-awareness.js` (3D role skills), the root `README.md`,
  `wiki/agent-skills.md`, this record and `docs/changelog.md`.

### Compatibility changes to bundled scripts

Upstream targets Blender 5.2 LTS+. The harness pins Blender 5.1.2, where the
unmodified upstream suite scored 68 passed and 11 failed. The changes:

1. `_bpyx.py` gains `set_gn_input()`, which sets Geometry Nodes modifier inputs
   through the 5.2 RNA API or the pre-5.2 ID properties, including attribute
   inputs and menu inputs. Six scripts call it.
2. `export_asset.py` omits preset options the running exporter does not declare
   and returns them as `omitted_options` with a warning.
3. `groom.py` passes the surface object to the hair node assets before 5.2.
4. `sim_setup.py` raises a clear error when the 5.2 dynamics asset file is absent.
5. `run_in_blender.py` and the test runner stop Blender's Python from writing
   `__pycache__` into skill directories, which are installed by digest.
6. The in-Blender runner reports a test that needs a newer Blender as SKIP with
   the required version.

One fix is unrelated to upstream: the pack's own `build_product_stage.py`
rendered Blender's default startup cube over its stage when started from the
default scene. It now hides objects outside its collection during the render
only (they are neither deleted nor saved hidden), finds its shader node by type
and no longer triggers the `Material.use_nodes` deprecation warning.
`skills/tests/blender/test_product_stage.py` fails on the previous script and
passes on this one.

### Deviations from the earlier record

1. The statement that the 131 supplied entries are verbatim now holds for 124
   entrypoints and 126 evaluation suites. The seven revised skills differ from
   the supplied pack by design.
2. `skills/standards/trust-provenance.md` names a second set of bundled
   third-party files next to `typesafe-ai`.

### Verification

- `python3 skills/tools/validate_skills.py` → `PASS: 153 skills`.
- `python3 skills/tools/check_blender_bundle.py` → `PASS: 137 bundled files`.
- `python3 -m unittest discover -s skills/tests` → 33 tests, 32 pass and the
  native test is skipped without `SKILL_FOUNDRY_BLENDER`.
- Native suite with `SKILL_FOUNDRY_BLENDER` set to
  `.pi/toolchains/blender-5.1.2-linux-x64/blender` (build `ec6e62d40fa9`):
  79 passed, 0 failed, 1 skipped of 80 (79 upstream tests and one original).
- `tests/generic-agent-skills.test.js` (153-skill contract, notices, version
  record, generated-byte parity, offline tests), `tests/install-agent-skills.test.js`,
  `tests/agent-skills-pi-load.test.js` (153 skills loaded by Pi's own loader),
  `tests/skill-awareness.test.js` (153 skills, 22 roles),
  `tests/role-consumer-contracts.test.js`, `tests/role-contract-revision.test.js`,
  `tests/role-contracts.test.js`, `tests/fleet-skill-gate.test.js`,
  `tests/skill-extension-source.test.js`, `tests/skill-governance.test.js`,
  `tests/skill-intake.test.js`, `tests/skill-synthesis.test.js`,
  `tests/skill-lazy.test.js`, `tests/meta-prompt-skill-policy.test.js` and
  `tests/specialist-domains.test.js` pass.
- The skill-awareness roster grows from 5,323 to 5,682 characters for the
  `coder` role (bound 16,000), and the `roleRevisionHash` of all 22 roles
  changes. Durable typed records and task graphs pinned to the previous revision
  fail closed as described in `docs/subagents.md`.
- **NOT TESTED:** the 1,211 designed evaluation prompts; Blender 5.2 and 5.3;
  any import of an exported asset into Unreal, Unity, Godot, Roblox or a web
  viewer; render quality. `scripts/check-all.mjs` was not run.

### Local installation

`scripts/pi-harness-refresh.mjs --skills --no-check`, run from the task worktree
at `42b48cf` with `skills/` clean against that commit, reconciled both
destinations with no pruned name and no displaced Pi user skill
(`~/.pi/agent/skills` is empty). `--no-check` skips `scripts/check-all.mjs`; the
gates listed under **Verification** were run on the committed tree instead.

| Destination | Before | After | Manifest SHA-256 | Managed content digest |
|---|---:|---:|---|---|
| `~/.agents/skills` | 139 | 153 | `1f34df44…d0c6` | `945c7392…8187` |
| `~/.claude/skills` | 139 | 153 | `1f34df44…d0c6` | `945c7392…8187` |

Both values equal the source manifest
(`1f34df440566f3b2f66942f58824af78a3eef893942d688b97e4591029b3d0c6`) and the
source managed content digest
(`945c739225ca3efe380e5aa8e9d59b24220df167cb1751888475887ef45f8187`, the
`managed_digest` definition in `scripts/fleet-host-update.sh`). Before the
install both destinations held the 3.0 digest recorded above (`8d46c8a7…e7f2`):
132 managed skills were byte-equal to this tree and the seven revised skills
differed. Neither destination held an unmanaged entry before or after. Pi's
loader reads 153 skills from each destination with no diagnostics.

An installed script was run from its installed location
(`procedural-3d-blender/scripts/run_in_blender.py` driving
`3d-asset-quality-gate/scripts/qa_check.py` on Blender 5.1.2): it returned its
JSON result and left no `__pycache__` in `~/.agents/skills`. Importing a bundled
script in a live Blender session is not guarded the same way and can write
bytecode into the installed directory until the next refresh replaces it.

The advisory pilot `exp-machine-verification-advisory-v2` pins
`~/.agents/skills/change-verify/SKILL.md`; its SHA-256 (`461d5dce…ca12`) is
unchanged. The fleet hosts were not updated.

The installed copies come from the unmerged task branch. Until it is merged,
a refresh run from a checkout that still holds the 139-skill catalog prunes the
fourteen added skills and restores the seven revised ones to their 3.0 text.

### Side effects of the direct test runs

Before the wrapper in `skills/tests/test_blender_bundle.py` existed, the
upstream suite was run directly several times. Those runs wrote
`/tmp/quit.blend` (from the windowed tracking test), `/tmp/bas_lib.blend` and
`/tmp/bas_tests_*` directories, and created an empty
`~/.config/blender/5.1/config` directory. The wrapper now redirects `TMPDIR`
and `BLENDER_USER_RESOURCES` to a scratch directory, which was confirmed to
contain both effects.

## Animation and rigging integration (2026-12-26)

This section records a local change on top of the Blender integration. The
sections above describe the tree as it was on their dates and are not rewritten.

Work happened on `skills/animation-rigging-pack` in
`~/GatPi-Harness/.worktrees/animation-rigging-skills`, branched from `main` at
`be425a4`. No provider request, global-settings edit, merge or push was made.

### Source and rights

- Source: the archive `animation-rigging-skills.zip`, SHA-256
  `f7e72dee165362880217ba09017269190aa30457af58e1aaa31fe8e848830a34`, 192 files
  in eleven skill directories. Its author is the owner of this repository, who
  contributed it under the pack's MIT license. It is not third-party material
  and no skill carries a third-party notice for it.
- Each skill keeps the author's `SOURCES.md`, which credits the repositories the
  author studied and states that no code and no text was copied from them.
- All 110 scripts were searched for network access, dynamic execution, process
  spawning, deletion and preference changes before any was run; findings are in
  `skills/research/animation-rigging-pack-review.md`.
- `skills/research/animation-rigging-pack-provenance.json` lists every file with
  its archive path, archive SHA-256, current SHA-256 and change tags. 102 are
  byte-identical to the archive. The 90 others are the eleven guides (a title
  and a provenance line replace the frontmatter) and 79 script copies, which
  disable bytecode writing; 27 of those also carry the repairs below.

### Coverage decisions

| Pack skill | Change | Boundary |
|---|---|---|
| `character-rigging`, `skin-deformation`, `character-animation`, `motion-retargeting` | added 1.0.0 | Together they replace `rigging-animation-retarget` |
| `facial-animation` | added 1.0.0 | `facial-blendshape-rigging` creates the shapes; this one animates them |
| `secondary-motion` | added 1.0.0 | `physics-simulation-baking` makes caches for rendering; this one ends in keyed bones |
| `mechanical-rigging` | added 1.0.0 | `mechanical-animation-kinematics` derives and proves; this one builds the rig |
| `animation-styles` | added 1.0.0 | `stylized-npr-rendering` styles shading; this one styles timing and frames |
| `camera-and-staging` | added 1.0.0 | `video-storyboard-shotlist` writes preproduction documents; this one places cameras in a scene |
| `game-ready-characters` | added 1.0.0, narrowed | Skinned characters only; static props stay with the two export skills |
| `character-production` | added 1.0.0, narrowed | Brief, clip list and ship verdict; its routing table became a `task-skill-router` playbook |
| `rigging-animation-retarget` | retired | Its Rigify generator, engine-profile check, helper and Rigify guide moved to `character-rigging`; five scripts, one guide and one test module left the pack |
| 11 existing skills | boundaries revised | Listed in `skills/CHANGES_2026-12-26.md` |

Skill names are the archive's own. Entrypoints are generated from
`skills/catalog.json`; the body of each archive `SKILL.md` is its skill's
`references/<skill>-guide.md`.

### Payload

- `skills/catalog.json` holds 163 entries: 130 supplied, 8 restored, 14 from the
  Blender integration and 11 from this one. `skills/skills/managed-skills.txt`
  lists the same 163 names.
- 192 archive files under `skills/skills/<skill>/`, plus four EL4CTEO files and
  a generated `THIRD_PARTY_NOTICES.md` in `character-rigging`.
- `skills/tools/check_animation_pack.py` and `skills/tests/test_animation_pack.py`
  (five offline tests).
- `skills/tests/blender/pack_fixtures.py`, `test_pack_rigging.py`,
  `test_pack_animation.py` and `test_pack_delivery.py` (27 in-Blender tests).
  `test_rigging.py` is rewritten for the retained Rigify scripts and
  `test_animation.py` is removed.
- `skills/research/blender-skills-provenance.json` drops to 130 files and lists
  the seven retired ones under `retired`.

### Changes to the received scripts

| Script | Found on Blender 5.1.2 | Change |
|---|---|---|
| `bonemap.py` (11 copies) | Run by itself: `ModuleNotFoundError` | Puts its own folder on the import path |
| `preview.py` (11 copies) | `CalledProcessError` without `libx264` | Uses the H.264 encoder that ffmpeg has |
| `gait.py` | `KeyError` without finger controls | Keys fist controls only where they exist |
| `build_control_rig.py` (3 copies) | Dependency cycle on a twist bone inside the chain; 40 of 45 rig checks | Reads the roll from a hidden copy of the joint; 45 of 45 |
| `bind_mesh.py` | Unusable weights at millimetre and kilometre size | Computes weights at the size of a person |
| 79 script copies that import a neighbouring module | Run from an installed skill directory, each left a `__pycache__` there | Set `sys.dont_write_bytecode` before the import, as the Blender launcher of the earlier integration does |

### Verification

- `python3 skills/tools/validate_skills.py` → `PASS: 163 skills`.
- `python3 skills/tools/check_animation_pack.py` → `PASS: 192 pack files`.
- `python3 skills/tools/check_blender_bundle.py` → `PASS: 130 bundled files`.
- `python3 -m unittest discover -s skills/tests` → 38 tests, 37 pass and the
  native test is skipped without `SKILL_FOUNDRY_BLENDER`.
- Native suite with `SKILL_FOUNDRY_BLENDER` set to
  `.pi/toolchains/blender-5.1.2-linux-x64/blender` (build `ec6e62d40fa9`):
  102 passed, 0 failed, 1 skipped of 103. The 27 pack tests scored 22 passed,
  5 failed on the scripts as received, measured before the test helper also
  checked for `__pycache__`.
- `tests/generic-agent-skills.test.js` (163-skill contract, both ledgers,
  generated-byte parity, offline tests), `tests/install-agent-skills.test.js`,
  `tests/agent-skills-pi-load.test.js` (163 skills loaded by Pi's own loader),
  `tests/skill-awareness.test.js` (163 skills, 22 roles),
  `tests/role-consumer-contracts.test.js`, `tests/role-contract-revision.test.js`,
  `tests/role-contracts.test.js`, `tests/fleet-skill-gate.test.js`,
  `tests/skill-extension-source.test.js`, `tests/skill-governance.test.js`,
  `tests/skill-intake.test.js`, `tests/skill-synthesis.test.js`,
  `tests/skill-lazy.test.js`, `tests/skill-performance.test.js`,
  `tests/skill-retrieval-benchmark.test.js`,
  `tests/meta-prompt-skill-policy.test.js` and
  `tests/specialist-domains.test.js` pass. ESLint passes on the changed test.
- The `roleRevisionHash` of all 22 roles changes with the roster. Durable typed
  records and task graphs pinned to the previous revision fail closed as
  described in `docs/subagents.md`.
- **NOT TESTED:** the 1,301 designed evaluation prompts; Blender 4.5, 5.2 and
  5.3; any import of an exported asset into an engine or web viewer; `live.py`
  in a Blender with a window; real characters, recorded speech or motion
  capture.
- `scripts/check-all.mjs`, run on the integration commit `42e531e`, passed all
  406 test files and `scripts/check-hermes-static.mjs`. One test was skipped by
  platform: the Windows containment check in `tests/private-state.test.js`.

### Local installation

`scripts/install-agent-skills.mjs`, run from the task worktree, reconciled both
destinations: 163 skills installed, `rigging-animation-retarget` pruned, no Pi
user skill displaced (`~/.pi/agent/skills` is empty). The tree was staged but
not committed at that point; `skills/` matched the staged content.

| Destination | Before | After | Manifest SHA-256 | Managed content digest |
|---|---:|---:|---|---|
| `~/.agents/skills` | 153 | 163 | `f79e52ca…8f2e` | `d86fdf56…89b8` |
| `~/.claude/skills` | 153 | 163 | `f79e52ca…8f2e` | `d86fdf56…89b8` |

Both values equal the source manifest
(`f79e52ca0b8a81a6dc5c43e9cc736f5d6e702248c031b06205a194fe672f8f2e`) and the
source managed content digest
(`d86fdf56ccde83f99239d5312a051919bc68921c3a201f0a9d0bc8f52add89b8`, the
`managed_digest` definition in `scripts/fleet-host-update.sh`, which sorts file
names under `LC_ALL=C`; another locale orders them differently and gives a
different value for the same content). Before the install both destinations
held `6a719f23…f665`, the digest of `main` at `be425a4`. The one unmanaged entry, `~/.agents/skills/trello-use`, has the same
digest before and after. Pi's loader reads 164 skills from `~/.agents/skills`
and 163 from `~/.claude/skills` with no diagnostics; the eleven new names are
present and the retired one is absent in both.

Two installed scripts were run from their installed locations on Blender 5.1.2:
`character-animation/scripts/anim_probe.py` on a walk loop, and
`character-production/scripts/ship_check.py`, which found and ran the checkers
of its five neighbouring skills and returned a verdict. Neither left a
`__pycache__` in `~/.agents/skills` or `~/.claude/skills`.

The branch was merged as `061c39d`, and `scripts/update-fleet.sh` then brought
the twelve fleet hosts to that commit: both destinations on every host hold the
manifest and digest above, and each host's unmanaged skill directories are
unchanged. `scripts/check-all.mjs` passes 406 test files on each host at that
commit. Two hosts needed a second run. One failed the single-sample timing in
`tests/skill-performance.test.js`. The other failed `tests/bg-jobs.test.js`: a
background job whose command exits before its supervisor owns the process group
was recorded with exit code 1. Both are fixed since. RedMachine first needed
ripgrep and a system Node.js.
