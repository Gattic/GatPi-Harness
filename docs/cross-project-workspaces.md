# Cross-project workspaces (opt-in pilot)

Use one logical ID for a project and a different checkout ID for each clone, package or linked worktree. Two machines may use identical paths; two worktrees may have the same HEAD. Neither makes them interchangeable. A workspace groups project IDs and directed consumer → library edges. It grants **no** directory access.

There is no background host sweep, code replication, memory sync or change to ordinary single-project queries. These instructions are for an operator with trusted local installations. For a live trial, first agree on the two hosts, synthetic projects, snippet permissions and publishable facts. Do not deploy or pair from a model tool.

## Local setup

Use Node 22.19+ and these Harness sources/extensions. From the intended session directory, use `/workspace-add` in Pi to pick an approved directory or package, label it, and confirm a new project or another copy. Matching npm names, Git origins and common worktree roots are suggestions only. Repeat from the same directory. The picker adds only local inventory, text and graph reads. Use the CLI for permissions and edges.

Alternatively, here is a complete CLI setup. Substitute real paths to **approved synthetic directories** and the trusted Harness installation. Start Pi with the same scope. No write grant is required. Do not turn on an `ALLOW_OUTSIDE` flag.

```sh
WS=/absolute/path/to/GatPi-Harness/src/workspace/cli.js
cd /sandbox/shop
export PI_HARNESS_PROJECT_DIRS=/sandbox/shop:/sandbox/billing:/sandbox/money
node "$WS" init            # creates only this machine's private identity; prints host ID + PUBLIC key
node "$WS" suggest         # roots, package names, hashed origin/worktree hints
```

Save a local JSON file outside your source trees, for example `~/commerce-local.json`. This local example assumes each consumer has an approved `rules.yml`. Remove `rules` and `scan` where unavailable. Only `shop` grants `snippets`, so its matching import line is visible. Other results still include paths and line numbers. No peer, presence or memory permissions are needed for this walkthrough; add those operations separately only if intended. Use `node "$WS" show` as your starting document after picker setup. IDs are immutable operator-selected opaque tokens; UUIDs are recommended for new shared identities. Labels can change.

```json
{
  "catalog": {
    "projects": [
      {"id":"shop", "name":"Shop", "package":"shop"},
      {"id":"billing", "name":"Billing", "package":"billing"},
      {"id":"money", "name":"Money", "package":"money"}
    ],
    "workspaces": [{
      "id":"commerce", "name":"Commerce", "projects":["shop","billing","money"],
      "edges":[{"from":"shop","to":"money"},{"from":"billing","to":"money"}]
    }]
  },
  "local": [
    {"id":"cart", "project":"shop", "label":"Shop laptop", "root":"/sandbox/shop", "rules":"rules.yml", "ops":["inventory","search","snippets","graph","scan"]},
    {"id":"invoices", "project":"billing", "label":"Billing", "root":"/sandbox/billing", "rules":"rules.yml", "ops":["inventory","search","graph","scan"]},
    {"id":"lib", "project":"money", "label":"Library", "root":"/sandbox/money", "ops":["inventory","search","graph"]}
  ],
  "peers": []
}
```

```sh
node "$WS" configure < ~/commerce-local.json
# Compare previous and next, including the physical roots, authority directory,
# rule hashes, operation lists and routes. Reuse the exact approved input:
node "$WS" configure REVIEWED_DIGEST < ~/commerce-local.json
node "$WS" export > ~/commerce-catalog.json
```

`configure` replaces the **whole** local plan. `export` contains only the catalog, not paths, routes or credentials. On another machine run `init`, then `import < ~/commerce-catalog.json` and `import REVIEWED_DIGEST < ~/commerce-catalog.json` to preview and adopt the catalog alone. Import rejects unrelated fields and never installs a binding or permission. A changed plan, root or rule file invalidates a pending confirmation. Recreate the preview after edits. Keep the user configuration directory `~/.config/gatpi-workspace` private. Never copy `identity.json` or `runtime.json` between hosts.

Register a package subdirectory as its own `root`. A deeper binding wins. For npm, the target project's `package` and optional edge `subpath` identify the import. To use a monorepo lockfile, include its directory explicitly in the approved scope in **both** sessions. The resolver stops at the Git or scope boundary, even for hoisted dependencies. A package-only grant cannot read the parent lock, index or memory. Other ecosystems use manual edges. Reconfirm moved/replaced roots.

Read `dependency.kind` and `match` together:

- `declared-link` (`file:` or `workspace:`) and `proposed` are requests, not installations. `locked-link`, `registry` and `git` describe lock evidence only. A lock can identify a checkout without proving it is installed.
- `installed-link` with `match:linked` means the actual package link points at that approved checkout. It does not authorize a new root. `installed-copy` uses the installed package version, not a version inferred from the declaration. An equal version alone is a candidate, not source equality. An inaccessible or unrelated install gives no source proof.
- For conflicting linked versions, `resolved` records the lock, `checkoutVersion` the checkout. Do not infer applicability from `versionMismatch:true` / `linked-version-conflict`. A copied package can report a separate `lockedVersion`.

## Local O1 and O2 walkthrough

Use ripgrep, CodeGraph and Semgrep on the local PATH. Initialize or refresh the library's CodeGraph index as its owner; index `shop` as well for affected-test suggestions. The library should expose the definition directly, for example `"exports": "./src/main.js"`. If the optional tools are inactive, request `activate_tools` with `{"tools":["project_scope","codegraph_query","semgrep_codegraph"]}`. An unavailable provider is a coverage gap, not a clean result.

1. From `shop`, resolve `dependencies` with `project_scope`. Check the dependency evidence above. Search `self` and `dependencies` for `roundTax` using `code_context`, then run `codegraph_query` with `search: "roundTax"` and `targets: ["HOST:lib"]` using the returned key. Report the import, definition and whether this is the installed source.
2. From `money`, resolve `consumers`. Pass their keys and snapshot digests to `codegraph_query` as `snapshots: {"HOST:cart":"DIGEST", "HOST:invoices":"DIGEST"}`. Keep candidate calls, mismatched versions and unchecked consumers separate. Send each consumer's relative caller files to `semgrep_codegraph` via `filesByTarget` with the same pins, even for clean consumers. Report actual findings and that consumer's suggested tests separately. Re-resolve stale results; missing rules or an index must not be described as no impact.

## Using the tools

With the selected checkout as Pi's cwd, use these tool inputs. Choose `workspace` explicitly if this project belongs to multiple sets. Never combine `targets` and `path`. Use `self`, `copies`, `consumers`, `dependencies` or an array of these selectors and exact `host:checkout` keys from resolution. Only direct edges count. Ambiguous dependency copies need explicit keys unless a local link identifies one.

| Tool | Input example |
|---|---|
| `project_scope` | `{"operation":"resolve","workspace":"commerce","targets":"consumers"}` |
| `project_scope` | `{"operation":"presence","targets":"copies"}` |
| `code_context` | `{"operation":"search","query":"roundTax","targets":["self","dependencies"],"mode":"identifier"}` |
| `codegraph_query` | `{"search":"roundTax","targets":"consumers"}` |
| `semgrep_codegraph` | `{"targets":"consumers","filesByTarget":{"HOST:cart":["src/cart.ts"],"HOST:invoices":["src/bill.ts"]}}` |
| `memory_explorer` | `{"operation":"search","query":"rounding","targets":["copies","dependencies"],"shared":true}` |

For headless use, pipe the JSON to `node "$WS" inventory`, `presence`, `search`, `graph`, `scan` or `recall` respectively. Start at the library for `consumers` and at an application for `dependencies`. Select `self` too if the text search should include the requester.

Results include per-target status, exact origin key, relative hit locations, version and snapshot. Repeat the same selection with `after` set to `next` to page (eight targets, two workers per host). `remainingCount` is the total pending; `remaining` previews the next page. `snapshots` maps explicitly pinned keys to expected digests. Unlisted keys (including the implicit library lookup) are still checked for changes during the request. A mismatch is stale. To pin the consumer from a dependency result, use its `source` key and `dependency.consumerSnapshot`. Digests cover Git HEAD, index, working changes, relevant untracked content and npm evidence including the governing workspace lock and observed installation. Non-Git/incomplete snapshots cannot prove freshness. `complete:false`, truncation, missing indexes, `not-run` and offline hosts are not evidence of absence. Local progress can arrive before slower peers.

- Search modes: `fixed`, `identifier`, `regex`. Add `snippets` separately to see bounded matching lines. No shell options. A lexical hit is a lead.
- Owner initializes/refreshes each CodeGraph index locally. Cross-project reads never initialize it. Review named ES imports, aliases, candidate calls, export evidence, advisory references and affected tests. Dynamic imports, re-exports, shadowing and unsupported languages need manual review. `matched-export-and-import` requires a current named import, observed link and unique fresh export at the direct public entry (`exports` string or exact unconditional subpath, otherwise root `main` or `index.js`). Conditional exports, re-exports and unresolved bindings stay advisory. This is not proof of a runtime call or compatibility.
- Without `filesByTarget`, Semgrep uses each target's own changed files. For a library change, select caller files even on clean consumers. An omitted key in an explicit map is not scanned. Only one owner-approved, content-pinned local YAML file is allowed. The read-only scan runs with `--strict --disable-version-check --metrics=off`; invalid rules fail the scan. Do not run `--validate` as an offline preflight: it can download a registry lint pack even for local YAML. No arbitrary configs, full scans or implicit test runs. Review rule digest, actual scanned files and graph status separately. Run each project's real tests.

## Reviewed facts

Only canonical, integrity-valid, unexpired, non-superseded, verified/corroborated decisions, procedures, constraints or risks passing the scanner are candidates. Use [governed memory operations](project-memory-operations.md) for review and local adoption. From the **owner** checkout, inspect the entry ID with local recall. Preview the precise text, audience and applicability before publication:

```sh
node "$WS" publish < ~/publication.json
node "$WS" publish REVIEWED_DIGEST < ~/publication.json
```

Example `publication.json` for `money`:

```json
{"workspace":"commerce","entry":"mem_REPLACE","topic":"rounding","audience":["shop","billing"],"version":"2"}
```

For copies only, put just the owning project ID in `audience`. Optional `version` is an exact npm version or major, `branch` an exact requesting branch. Unknown versions do not qualify. Explicit publication stores owner-side metadata, never another copy of the body. A changed entry needs approval again. To withdraw, run `withdraw` with `{"workspace":"commerce","entry":"mem_REPLACE"}`, then repeat with its digest. Withdrawal prevents future reads, not prior observations or independent adoption.

Shared recall asks the local store first and fetches approved facts on demand. Source posture, receiving posture, hash, verification, expiration and audience are checked. A match includes eligible competing claims on the same project and topic, even if they use different wording. For selected copies, owners can advertise bounded query-scoped hashes of other applicable topics. A second restricted recall can echo those owners' own matching hashes; it never forwards another owner's fact text. Look at `local`, `results` and `shared`: competing claims and incomplete conflict coverage (including pagination, truncation or a missing owner) are marked `reviewRequired`, never timestamp-resolved. Coverage refers only to the selected owners. Resolve at the owners. No automatic injection, forwarding of received facts, session search, credential export or persistent peer-body cache. An unavailable owner has no current facts. A disabled memory service does not disable code search.

## Pairing with Fleet

Requires matching workspace protocol v2 Fleet and Harness installations on both trusted hosts. See Fleet's `docs/CROSS-PROJECT-WORKSPACES.md` for installation and acceptance. After separate approval, `node "$WS" link /trusted/GatPi-Fleet/src/manager/remote/workspace.ts` records the two local runtime module locations (for a compiled Fleet installation use `dist/manager/remote/workspace.js`). Rerun after an installation moves. Fleet connects over strict SSH to the existing remote install location; there is no new listening service.

Exchange the public values from `init` through a trusted channel. In the example above add this **one element** to `peers`, substituting the real public key of the approved peer. Preview and confirm `configure` again. A peer checkout is an opaque handle; there is no remote path option.

```json
{
  "publicKey":"REPLACE_WITH_DESK_PUBLIC_KEY",
  "alias":"desk",
  "checkouts":[{"id":"copy","project":"shop","label":"Shop desk"}],
  "routes":[
    {"here":"cart","there":"copy","send":["inventory","presence","search","recall"],"receive":["inventory","presence","search","recall"]},
    {"here":"lib","there":"copy","send":["inventory","search","graph"],"receive":["inventory","search","graph","recall"]}
  ]
}
```

On the desk, register its own local `copy`, point `alias` at the laptop, pin the laptop key, list `cart` and `lib` in `checkouts`, swap `here`/`there` and `send`/`receive`. Use `[]` for a disabled direction. `inventory` is mandatory. An operation must be sent, received and enabled by the owner's binding. `presence` permits sharing changed filenames, live session leases and branch; `snippets` additionally permits bounded source lines; `recall` transmits requested terms, branch/version applicability and approved projections. Do not add a route merely because a host or project is visible in Fleet.

The receiving SSH environment must have access to the operator-approved roots from the authority directory recorded at configure time (that directory itself, existing grants or `PI_HARNESS_PROJECT_DIRS`). The client does not forward its environment, credentials or local paths. Without that independent scope, requests fail closed. Checks apply to this tool surface and cannot constrain a trusted user who already has a shell.

### Troubleshooting and rollback

- `denied` or `unavailable`: confirm local scope and unchanged physical binding, both route directions and allowed operations, key and SSH host verification, matching software and readable owner runtime. Inspect metadata-only `requests.jsonl` (one rotation) on the corresponding host. Each exchange records bounded returned counts for items, paths, scanned files, sessions and test suggestions, never their contents. Do not substitute another checkout or weaken scope.
- `partial` or `stale`: inspect the individual tool status and target snapshot, refresh the index from the owning machine if needed, or repeat the query when the peer returns. Changed Semgrep rules need fresh owner approval. Unknown activity does not mean idle.
- Remove a route, peer or local binding using `show` → edit outside the workspace → `configure` preview and confirmation. Remove dependent routes before detaching checkouts. Withdraw publications before retiring owners. Removal does not delete a project, note, session, SSH configuration or index. Normal single-project tools and Fleet sessions remain separate.
