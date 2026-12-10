# Google Antigravity provider (multi-login)

The preferred way to use Gemini 4 models in Pi is GatPi's own `google-ai-ultra`
provider: Pi calls the Gemini API directly on a personal Google AI Ultra plan,
through Pi's own agent loop and tools (see
[Google AI Ultra plan](#google-ai-ultra-plan-preferred) below). `multi-login`
keeps two independent Google Antigravity providers beside it:

- `google-antigravity-acp` is **registered by default**. It drives Google's
official Antigravity ACP server, an allowed Antigravity integration, for the
models the Antigravity client exposes, including Gemini 4 Neon and Carbon. It
draws on the plan's Antigravity limits, not on the Ultra plan's third-party
allowance, so it is the fallback when that allowance is used up.
- `google-antigravity` is the subscription-backed Cloud Code Assist surface and
remains **opt-in** through `accounts`. It uses a Google OAuth client plus the
`v1internal:streamGenerateContent` endpoint, not the Gemini API. Pi's own
`google` provider stays API-key only.

An `accounts` entry for either provider creates `-account-N` aliases and
priority slots; it is not required to register the ACP provider.

## Google AI Ultra plan (preferred)

Google lists Pi among the coding agents that may use a personal Google AI Ultra
plan directly ([Google's guide](https://aistudio.google.com/docs/google-ai-plan-in-other-apps)).
The `google-ai-ultra` provider is part of GatPi itself, not of this extension:
it signs in with Google OAuth (PKCE and DPoP) and sends requests to the Gemini
Interactions API on the plan's monthly third-party allowance. Its models are
Gemini 4 Hydrogen, Neon and Carbon and Gemini 3.5 Flash-Lite. It is
independent of both Antigravity providers: no Antigravity token, runtime or
quota is involved, and Google keeps the two connections apart.

GatPi ships no Google OAuth client for it. Supply a client that Google approved
for the plan once per machine in `~/.pi/agent/google-ai-ultra-oauth.json` (mode
`600`, `{"clientId": "…", "clientSecret": "…"}`), restart Pi, then:

```
/login google-ai-ultra
```

Google ends the sign-in after 7 days, and Pi then asks for `/login` again. The
plan excludes Google Search grounding, image generation and text-to-speech.
GatPi's [subscriptions guide](https://github.com/Gattic/GatPi/blob/main/packages/coding-agent/docs/subscriptions.md#google-ai-ultra-plan)
has the details.

To prefer the direct models and fall back to ACP for the same model once the
allowance is used up, list both in the multi-login priority:

```json
{
  "priority": [
    "google-ai-ultra/gemini-4-neon",
    "google-antigravity-acp/gemini-4-neon",
    "anthropic/claude-opus-5-5"
  ]
}
```

A used-up monthly allowance (Google's "reached your monthly … allowance", or
Pi's "Monthly Google AI Ultra allowance reached") and an ineligible account
(403) are account failures, so the session moves down the list. Google's
one-minute burst limit and a model outside the plan are not: Pi retries the
first and reports the second. `google-ai-ultra` has no `accounts` aliases.

## OAuth client credentials

Antigravity's Google client identifiers are not stored in this repository. They
are public constants of the Antigravity IDE, but committing them trips GitHub
push protection, so each machine supplies them once, either way:

- Environment: `PI_ANTIGRAVITY_CLIENT_ID` and `PI_ANTIGRAVITY_CLIENT_SECRET`.
- A machine-local file outside the checkout, `antigravity-oauth.json`, mode `600`:

```json
{"clientId": "…apps.googleusercontent.com", "clientSecret": "…"}
```

The file is read from `$PI_CODING_AGENT_DIR` (default `~/.pi/agent`), beside
`settings.json` and `multi-login.json`; set `PI_ANTIGRAVITY_OAUTH_CONFIG` to
point at another path. Both values must be present. Without them,
`/login google-antigravity` fails before opening a browser or the callback
port, naming the environment variables and the file path it looked for.

## Enable it

Add the provider to the multi-login config (`~/.pi/agent/multi-login.json`):

```json
{
  "accounts": { "google-antigravity": 1 },
  "priority": ["google-antigravity/gemini-3-flash", "anthropic/claude-opus-5-5"]
}
```

Cloud Code registration is opt-in: without an `accounts` entry no
`google-antigravity` provider, models or login method appear in the session.
`accounts` counts create `google-antigravity-account-N` aliases for
multi-account failover.

Then sign in once per account:

```
/login google-antigravity
```

The flow opens `http://localhost:51121/oauth-callback`, and also accepts a
pasted redirect URL or bare authorization code when that port is unavailable.
The stored credential holds the access/refresh token, the discovered Cloud Code
Assist project id, and the account email; it lives in Pi's own auth storage.
Project discovery announces Antigravity's client identity (`ideType:
ANTIGRAVITY`, `pluginType: CLOUD_CODE`), which is what makes the endpoint
report the account's own companion project instead of the shared default. A
credential that only holds the default project re-discovers on the next token
refresh.

## Antigravity ACP

The ACP provider needs no `accounts` entry and is available in every session.
Its login installs the pinned official runtime (1.5.2) on first use and opens
Google sign-in:

```
/login google-antigravity-acp
```

The server owns its OAuth token at
`~/.gemini/antigravity-acp/acp_token.json` (or under `GEMINI_HOME`); Pi stores
only a non-secret managed-auth marker. The ACP token is independent of the
Cloud Code credential above. No Gemini API key is used. The runtime archive is
downloaded from Google's release URL and verified against the pinned SHA-256,
size and expected archive entries before installation.

ACP models appear in `/model` without a config entry. Adding
`"google-antigravity-acp": 1` to `accounts` is only needed for multi-account
aliases or priority/failover entries.

A model refresh reads the account's catalog by starting the server and opening
one session. That lookup runs in the private directory
`antigravity-acp/model-discovery` beside the server's own state (under
`GEMINI_HOME`, default `~/.gemini`), never in the directory Pi was started in:
the server provisions files into every session's cwd, and in a project they
would appear as untracked changes that an isolated subagent workspace captures.

### Credential requirements

Three things must exist on the host:

1. **Runtime.** The managed install at `~/.local/opt/agy-acp/current`
   (override the root with `PI_ANTIGRAVITY_ACP_ROOT`), an executable named by
   `AGY_ACP_BIN`, or `agy_acp_server.par` on `PATH`. When none is present the
   pinned 1.5.2 archive is downloaded on first use; see the rollout steps for
   the CPU requirement.
2. **The server's Google token.**
   `~/.gemini/antigravity-acp/acp_token.json` (or under `GEMINI_HOME`) with a
   non-empty `refresh_token`. Pi reads only that field and never copies the
   token. The states it distinguishes are `oauth-refreshable` (usable),
   `missing` (no token and no auth type in `settings.json`),
   `configured-not-authenticated` (an auth type but no token) and `corrupt`
   (unparsable JSON or an empty refresh token). A prompt fails with
   "Google Antigravity ACP is not authenticated. Run /login for
   google-antigravity-acp."; a token refresh fails with "Antigravity ACP token
   is missing".
3. **Pi's marker.** An entry named `google-antigravity-acp` in
   `~/.pi/agent/auth.json` whose `access` and `refresh` are the string
   `antigravity-acp-managed` and which carries no secret. `/login
   google-antigravity-acp` writes it once the server reports a token; without
   it Pi reports the provider as unauthenticated before spawning the server.

No Gemini API key or Cloud Code credential is involved; the ACP token is
independent of the `google-antigravity` provider above. `pi auth check
--provider google-antigravity-acp` answers `provider_not_found` because that
command does not load extension-registered providers; verify instead with
`pi --list-models antigravity` (the `google-antigravity-acp` models appear) and
a one-line prompt.

### Tool authority and approvals

An ACP model runs on Antigravity's own harness, not Pi's agent loop. Pi sends
the transcript as text; the server owns its file and shell tools and executes
them inside its runtime. Pi's own tools reach the model only through the MCP
server Pi serves for them, described below. Pi keeps the *authority* over all of
them:

- **Pi serves the server's file callbacks.** Pi advertises the ACP client
  capabilities `fs.readTextFile` and `fs.writeTextFile`, so the server stops
  using its own create/edit built-ins and adds `client_view_file`,
  `client_create_file` and `client_edit_file` instead: every file read and write
  comes back to Pi as `fs/read_text_file` or `fs/write_text_file`
  (`src/acp-client-tools.js`). Each callback is decided by the same gate before
  the file is touched, because a call the server's own harness policy
  auto-approves never reaches `session/request_permission`; a refusal throws
  with the policy reasons and the approval key, which the server reports as the
  tool's failure. `terminal` stays unadvertised: the server runs commands in its
  own sandbox and never asks the client to run one.
- **Pi forwards its MCP servers.** `session/new` carries Pi's `mcp.json` servers
  (`extensions/multi-login/antigravity-acp/mcp-servers.ts`), global first and
  then `<project>/.pi/mcp.json` when the project is trusted, with Pi's own
  replacement and override-only rules. `env` and header values are resolved the
  way Pi resolves them (`${NAME}`), and an entry Pi cannot hand over faithfully
  is skipped and reported once instead of silently dropped: stdio servers with
  their own `cwd` (ACP has no such field), values that are shell commands
  (`!cmd`), entries that rely on Pi's OAuth login, and values naming an unset
  variable. The forwarded servers connect inside the ACP runtime, so their
  tools belong to the ACP agent and are **not** gated by Pi.
- **Pi serves its harness tools.** `session/new` also carries a stdio MCP
  server named `pi` (`src/acp-harness-tools.js`). It gives the model
  `code_context`, `codegraph_query`, `semgrep_scan`, `semgrep_codegraph`,
  `test_runner`, `docs_lookup` and `repo_context`, each one when Pi has it
  registered; with none registered the server is not offered. The process the
  ACP server spawns (`src/acp-harness-tools-stdio.js`) only relays its stdio to
  a socket in Pi's process, in a directory under the temp dir that only the
  user can enter. The tools therefore run in Pi and are the instances Pi's own
  models call: one index freshness state, one code-context session, one record
  of failing tests, the same telemetry. Pi is the executor, so each call is
  validated against the tool's schema and decided by the same gate, under the
  tool's own name and arguments, before it runs; a refused or failed call comes
  back to the model as the tool's error, with the policy reasons and the
  approval key. A server in `mcp.json` that is also named `pi` is skipped and
  reported.
- **Every permission request is a Pi policy decision.** When the server asks
  `session/request_permission`, `src/acp-permission-gate.js` maps the tool call
  onto Pi's policy: `execute` becomes a Pi `bash` command, `edit`/`write`/
  `delete` become Pi writes with their target path, `read` stays a read. The
  request then runs through the same shell parsing, path rules and approval
  store as Pi's own tool calls (`src/policy-enforcement.js`), using the
  project's `.pi/policy-gate/policy.json`.
- **A conforming call is approved from policy.** No dialog and no approval
  prompt: a command Pi's shell rules accept, a write inside the project, or a
  read is answered with the server's `allow` option straight away.
- **One mode for both surfaces.** `/policy-mode advisory|warn|block|approval`
  changes Pi tool calls and ACP tool calls together (`src/policy-mode.js`).
  `advisory` and `warn` never refuse; `block` refuses a violation; `approval`
  reports the approval key for a violation instead of opening a dialog.
- **Approvals are Pi's, not the server's.** A granted request is stored in
  `.pi/policy-enforcer/approvals.json`; `/policy-approve`, `/policy-approve-
  directory` and `/policy-approvals` work unchanged. Pi answers with the
  server's one-shot `allow` option, never its `allow_always` option, unless Pi
  already holds the grant — a persistent server-side approval would bypass
  Pi's policy on later calls.
- **A refusal says why and how to accept it.** The notification carries the
  policy reasons and `Approve once with: /policy-approve <key>`. Granting the
  key makes that call conform, and it is approved without further prompting.
- **ACP tools Pi has no rule for are not blocked.** A tool kind such as
  `fetch` follows Pi's convention for unknown tools: policy decides, and a
  missing tool-allowlist entry is only an advisory warning. The server asks
  about every MCP tool call this way, as kind `other`, before it makes the
  call; the call's arguments are never read as a question for the person.
- **A write or command Pi cannot see is refused.** If an `execute` or
  `edit`/`write`/`delete` request arrives without a command or path, there is
  no request shape to judge or to grant, so the call is refused outright.
- **Calls are never put to a person mid-turn.** Policy alone decides a call;
  approvals are granted ahead of time with `/policy-approve`, not asked in the
  middle of a turn.
- **Questions go to the person.** The server's `ask_question` interaction (a
  multiple-choice question it raises as a permission request on a synthetic
  `interaction_*` tool call, with no kind and no input), a plan approval or any
  other question is not a call, so policy picks none of its options. An
  interaction is a question even when the server sends it without any text;
  Pi then says so in place of the wording and still shows its options. Pi shows
  the question and the server's options, numbered so two options with the same
  text stay distinct, in a dialog while the server waits, and the chosen option
  goes back to the server, so the turn continues. Only that server session
  holds the answer: the server's own row for the question reports no more than
  `Response received`. Pi rebuilds the session from its own transcript after
  compaction, an idle close, a cancelled or failed turn or a restart, and
  compaction summarizes that transcript, so Pi records the answer in the
  arguments of the question's row, answer first:
  `{"answer":"2. …","question":"…","options":["1. …","2. …"]}`. A row's
  arguments are kept however its turn ends, while a tool result exists only
  for a turn that finished; a rebuilt session and compaction's summarizer
  are given the arguments in full, while compaction cuts a long tool result.
  A question asked before the server reported its call gets its row from the
  request. The same question, with the same numbered options, is offered to
  pi-dash at once through its `question:request` bridge event, so its
  dashboard shows the session as needing you and its paired phone can answer
  it; several questions the server asks together are offered together. The
  first answer from either surface wins: a phone answer closes the dialog, and
  a desktop answer withdraws the phone's copy (`question:settle`). The dialog
  belongs to its turn: it closes, and the phone's copy is withdrawn, when the
  turn is aborted or ends any other way, such as the server exiting. Esc,
  declining it on the phone, an aborted turn, or a session without a UI (print
  mode, subagents) leaves it unanswered. The
  server cannot be told "no answer": it takes a declined question for a
  cancelled turn, stops, and waits for the client's `session/cancel` without
  ending the turn (server 1.5.2), which would leave Pi's turn running
  indefinitely. So Pi sends `session/cancel` for the turn, then declines the
  request; the server ends the turn as `cancelled`, Pi ends it normally, and the
  person answers in their next message, which starts a fresh server session.
  The turn's reply then ends with the question and its numbered options
  (`Unanswered question: …`, `1. …`, `Reply with your answer to continue.`),
  because the reply is what reaches everyone who was not at the dialog: print
  mode prints it, a parent agent gets it back as the subagent's result, and the
  model reads it in the transcript the fresh session is given, so it knows what
  the person's next message answers. A question for the person therefore adds
  no entry of its own to the transcript: the dialog shows it, its row records
  the answer, and the reply ends with it when it went unanswered, so each
  appears once.
- **The workspace-trust prompt is Pi's decision.** Before it runs a
  workspace's agent hooks, the server asks whether to trust the workspace: an
  `interaction_*` question about the workspace that offers exactly the options
  `trust` and `deny`. Pi answers that prompt from its own trust decision,
  never with a standing grant, and does not put it to the person. Declining it
  does not cancel the turn: the server skips the workspace's hooks for the
  session and continues. Pi makes this decision without a dialog, and no row or
  reply records it, so it is the one question the transcript keeps as an
  `acp-question` entry: the TUI shows the prompt, its options with Pi's answer
  marked, and whether the server runs or skips the workspace's hooks. Only that
  shape counts: a question that merely mentions trust, or uses those labels for
  something else, goes to the person like any other question, because a
  question mistaken for the trust prompt would be answered on their behalf.
- **A turn lasts as long as the server needs.** There is no client-side prompt
  deadline: while a background command runs (`WaitMsBeforeAsync`), the server
  sends nothing at all, so a timer cannot tell a long command from a hang and
  would fail turns that are still working. Esc aborts the turn and sends
  `session/cancel`, which stops the server's work. `promptTimeoutMs` remains
  available for programmatic callers that need a bound; when set, a timeout
  also cancels the server turn and names the last activity.
- **Failures name the real cause.** Error messages report the last server
  activity (tool, status and command or path) and filter the bundle's own
  Python `SyntaxWarning` output instead of appending it verbatim.
- **Pi decides the workspace.** The ACP server confines itself to the session
  cwd. Pi passes its own project scope (`PI_HARNESS_PROJECT_DIRS` plus
  `/policy-approve-directory` grants) to `session/new` as
  `additionalDirectories`, so the server sees exactly the directories Pi is
  allowed to work in, and Pi's write rules still gate every change.
- **Tool activity is visible.** Each tool the server runs is recorded in the
  transcript as a provider-executed `acp_<kind>` call (`acp_execute`,
  `acp_edit`, …) with the server's arguments, status and output, so the TUI,
  Fleet and the HTML export show the work instead of only the model's text.
  Pi records those calls without running them: the server owns its tools, and
  the file callbacks above are the one surface where Pi executes. The
  footer also shows the tool currently running, and a denial names the policy
  reasons instead of leaving only the server's "denied by pre-tool hook"
  wording.
- **Context is the request's, not the turn's.** The prompt result's usage sums
  every internal model call of the turn (billing), so it can dwarf the context
  window even when the turn was small. The server's `usage_update`
  notifications carry the tokens currently in context; Pi records that
  occupancy as the message's context size, so the footer percentage and
  compaction thresholds use the last request rather than the aggregate. When
  no occupancy is reported, Pi estimates from its own messages instead of
  reading the aggregate.

- **A replay fits the server's one-message cap.** The server joins Pi's prompt
  blocks into a single user input step, and its harness cuts a step over
  roughly 192 KB from the end, replacing the cut with `<truncated N bytes>`.
  A replay that long loses the request at the end of the transcript, and the
  model answers a transcript with no task instead of continuing the work. Pi
  keeps the whole user message — the session's appended system prompt plus the
  transcript — under 160 KB (`REPLAY_MAX_BYTES` in
  `extensions/multi-login/antigravity-acp/stream.ts`): the oldest messages are
  dropped and announced as omitted, and the newest message is always sent. The
  same cap applies to the replay of a resumed turn, which carries only the
  messages the session does not have yet plus the instructions the server
  re-adds to every step.
- **A turn's end is reported as the server said it.** The harness owns the loop
  and ends a turn with `end_turn` (finished), `max_tokens` or
  `max_turn_requests` (its own budget, which Pi records as `length` so the
  overflow recovery still applies), or `refusal`, which is how the server
  reports a refused turn such as an exhausted quota. A refusal and any stop
  reason Pi cannot read now fail the turn with that reason in the transcript,
  instead of being recorded as a finished turn.
- **Pi's instructions describe this session's tools.** An ACP model is handed
  the harness's own file, shell and editing tools; Pi's tool list names calls
  this session cannot make. Pi sends its prompt with the `<tools>` section
  replaced by the surface the session really has: the harness's tools by their
  declared names, plus the harness tools Pi serves over MCP when it has any
  registered (`src/acp-harness-tools.js`). The rest of Pi's prompt — rules,
  project instructions, documentation — is unchanged.
- **A concurrent turn gets its own server.** Pi reuses a workspace's server and
  session only while that conversation is idle. A second turn for the same
  workspace opens its own process and session rather than sharing the one that
  is streaming, so neither turn's stream is left without its server.

Boundaries worth knowing:

- The server's own policy can auto-approve calls (for example reads) without
  asking Pi; those never reach Pi's gate.
- Pi cannot run the server's shell tools, so the transcript records each call
  as a provider-executed block whose result is the server's own reported output.
  Pi's `before`/`after` tool hooks do not apply to those calls; the ACP
  permission gate is their authority, and the file callbacks are decided by that
  same gate.
- Forwarded MCP servers run in the ACP runtime. Their tools are declared to the
  ACP agent, not to Pi, so Pi's policy, tool hooks and tool search never see
  them; only the server's own policy applies.
- A call to one of Pi's harness tools runs in Pi under the ACP gate, but outside
  Pi's agent loop: Pi's `before`/`after` tool hooks do not apply to it. The
  transcript records it as an `acp_other` call with the tool's arguments, and
  the server reports only a label as its output, so the tool's result reaches
  the model but is not in Pi's transcript.
- ACP sessions provision `skills/system/run-workflow/SKILL.md` inside the
  session cwd; that directory is not a Pi skill and is untracked in Git. A
  prompt session uses the project as its cwd; the model lookup uses the
  private discovery directory described above.

## Runtime host requirements

The ACP runtime is a Go launcher with an embedded CPython 3.14 and the
Antigravity application. The launcher is compiled with AES and AVX enabled and
fails fast, before it prints anything else, when the CPU lacks them:

```
FATAL ERROR: This binary was compiled with aes enabled, but this feature is not available on this processor (go/sigill-fail-fast).
```

- The requirement is **AES + AVX** (Sandy Bridge class and later). AVX2 is not
  required: a Westmere CPU (AES, no AVX) fails on `avx`, and a Nehalem (neither)
  fails on `aes`.
- Every published `linux-x86_64` release (1.2.0, 1.5.0 and 1.5.2) carries the
  same requirement; Google ships no baseline build. The sibling
  `localharness_external` binary does run on those CPUs, so only the server is
  affected.
- Check a host before rollout. Both flags must be present:
  `grep -qw aes /proc/cpuinfo && grep -qw avx /proc/cpuinfo && echo supported`

Fleet status (checked 2026-11):

| host | CPU | aes | avx | ACP |
| --- | --- | --- | --- | --- |
| gbig00 | Xeon E5530 | no | no | not supported |
| gbig01 | Xeon X5670 | yes | no | not supported |
| gbig02 | Xeon E5530 | no | no | not supported |
| gbig03 | Xeon X5570 | no | no | not supported |
| gbig04 | Xeon E5-2640 | yes | yes | configured, verified |
| ghome | Ryzen 9 3900X | yes | yes | supported, not yet configured |
| sparky0–2 | aarch64 | yes | n/a | arm64 archive; not yet verified |

Emulation is not a practical fallback: QEMU 7.2 with `-cpu max` does run the
1.5.2 server, but startup costs about 38 s and the provider spawns a fresh
server for every Pi turn, against roughly 4 s natively.

## Rollout steps

1. **Confirm the CPU** as above. Do not install the runtime on a host that fails
   the check; the install succeeds and every spawn then dies with SIGILL.
2. **Install the managed runtime.** Either run `/login google-antigravity-acp`
   on the host (it downloads the 274 MB archive, verifies its SHA-256 and size,
   and extracts 815 MB under `~/.local/opt/agy-acp`), or copy an installation
   already verified on another host, using the `archiveSha256` of the
   `runtime-manifest.json` entry for the platform as the version directory:

   ```
   ssh source-host 'cd ~/.local/opt/agy-acp/versions && tar -cf - <sha256>' \
     | ssh target-host 'mkdir -p ~/.local/opt/agy-acp/versions && cd ~/.local/opt/agy-acp/versions && tar -xf -'
   ssh target-host 'cd ~/.local/opt/agy-acp && ln -sfn versions/<sha256> current'
   ```

   `installedRuntime` re-checks the version, archive SHA-256, byte counts and
   executable bits against the pinned manifest, so a copy is accepted only if it
   matches. Set `AGY_ACP_BIN` to bypass the managed runtime with a user-managed
   binary.
3. **Provide the Google credential.** The server owns its token at
   `~/.gemini/antigravity-acp/acp_token.json` (or under `GEMINI_HOME`); Pi keeps
   only a non-secret marker. Either sign in on the host (see the headless note
   below), or copy the token from a machine already signed in to the same
   Google account:

   ```
   ssh signed-in-host 'tar -cf - -C ~/.gemini antigravity-acp/acp_token.json antigravity-acp/settings.json' \
     | ssh target-host 'mkdir -p ~/.gemini && tar -xf - -C ~/.gemini && chmod 600 ~/.gemini/antigravity-acp/*.json'
   ```

   The file holds only the OAuth client id/secret, project id, refresh token,
   scopes and token URI — no access token or expiry. The server mints an access
   token from the refresh token on each start and rewrites the file, so a copy
   is self-sustaining. Copying does not rotate the refresh token: both hosts
   keep working until Google revokes it (password change, security event,
   unused for about six months, or the per-client token cap).
4. **Add Pi's auth marker**, merged into the existing store rather than
   replacing it:

   ```
   python3 - <<'EOF'
   import json, os, time
   p = os.path.expanduser("~/.pi/agent/auth.json")
   d = json.load(open(p)) if os.path.exists(p) else {}
   d["google-antigravity-acp"] = {"type": "oauth", "access": "antigravity-acp-managed",
                                 "refresh": "antigravity-acp-managed",
                                 "expires": int(time.time() * 1000) + 3600_000}
   tmp = p + ".tmp"
   open(tmp, "w").write(json.dumps(d, indent=2) + "\n")
   os.chmod(tmp, 0o600)
   os.replace(tmp, p)
   EOF
   ```

   The marker carries no secret; without it Pi reports the provider as
   unauthenticated before it ever spawns the server.
5. **Verify** on the host:

   ```
   pi --list-models                                   # the ACP models appear
   pi -p --no-session --model google-antigravity-acp/gemini-4-neon:high \
     "Reply with exactly: OK"
   ```

   Then check a turn that runs many server-side calls. The prompt result's
   usage is the turn's billing aggregate, while `usage_update` reports the
   request's context, so the footer must stay small: a verified turn of sixteen
   reads reported an aggregate of 2,273,186 tokens (216.8% of the 1,048,576
   window) and a context of 53,378 (5.1%). Pi showed 5% and did not compact;
   the next prompt continued in the same session instead of hitting the
   proactive threshold.

   On gbig04 the raw ACP handshake answered `initialize` in 3.5 s, and a
   `gemini-4-neon` prompt with thought level `high` returned `end_turn` in 9.4 s
   including server startup.

## Logging in on a headless host

The login forwards the server's stderr to the dialog. When the server prints its
Google sign-in URL, the dialog shows that URL with an `ssh -L` hint naming the
callback port it opened, and offers a paste field. Three ways to finish:

- **Same machine with a browser** — the dialog opens the URL; nothing else is
  needed.
- **Forward the callback port** — run
  `ssh -L <port>:127.0.0.1:<port> <this host>` from your workstation before
  opening the URL.
- **Paste the redirect URL or code** — sign in anywhere, then paste either the
  URL you were redirected to (`http://127.0.0.1:<port>/?code=…&state=…`) or just
  the `code` value. Pi forwards it to the server's own loopback listener, so the
  server still validates the state and performs the token exchange; Pi writes
  no credential of its own. Submitting an empty line keeps waiting for the
  browser, and the request timeout is extended to the five-minute login window
  so a headless sign-in is not cut short.

The dialog does not open the URL for you; use `ctrl+click` or `ctrl+x` to copy
it. Expect it roughly a minute after the dialog appears, because the server
first tries to launch a browser of its own and only then prints the URL. If the
sign-in cannot complete, the dialog shows the server's error (an expired or
reused code reports `Onboarding failed: The authentication flow did not complete
successfully.`) and you can run `/login google-antigravity-acp` again.

Copying the token (step 3) remains the fastest option when another machine is
already signed in to the same account.

`pi auth login google-antigravity-acp` and `pi auth check --provider` cover only
built-in providers and answer `Unknown provider` / `provider_not_found` for this
extension provider; use `/login` in the TUI, or `pi -p --model` for a check.

## Models

The catalog is discovered per account. At login and on every model refresh the
provider asks `v1internal:retrieveUserQuota`, which reports each model the
signed-in plan may bill, and maps those ids to Pi models (new releases appear
without a code change). The account's catalog (`fetchAvailableModels`) then
supplies the display name, modality flags and context limits, and identifies
the tab-completion buckets (`tab_*`, `chat_*`) that are not chat models. If that
endpoint is unavailable, the quota ids still become models with inferred
metadata. The result is cached for ten minutes and persisted, so a restart
restores it offline. Any failure — no credential, an HTTP error, an empty
response — keeps the previous catalog, and the static snapshot below is the
last resort:

Claude Opus 4.5/4.6 Thinking, Claude Sonnet 4.5/4.6, Gemini 3 Flash, Gemini
3.1 Pro High/Low, and GPT-OSS 120B Medium. The snapshot mirrors the upstream Pi
provider removed in 0.71.0; it exists only so the picker is never empty.

Which models a plan actually allows is decided by Google, and the consumer
Gemini plan and the Cloud Code Assist API do not expose the same set. A Google
AI Ultra account reports `paidTier: g1-ultra-tier`, and the Gemini app offers
it Neon, Carbon and Hydrogen, but Code Assist only serves the models its quota
lists. On such an account that set includes `gemini-4-hydrogen-sonar` while
`gemini-4-neon`, `gemini-4-carbon` and the other Gemini 4 variants answer 404
(sandbox) or 429 (production quota), so they never reach the picker.

Production and sandbox quotas differ: `cloudcode-pa.googleapis.com` can return
429 for every model while `daily-cloudcode-pa.sandbox.googleapis.com` still
serves them. The provider tries the sandbox endpoint first for that reason.

Requests carry Antigravity's envelope (`requestType: "agent"`, an
`antigravity/<version>` User-Agent, the IDE's leading system instruction) and
fall back across the sandbox, autopush and production endpoints on 403/404.
Set `PI_AI_ANTIGRAVITY_VERSION` to announce a different IDE build.

## Quota failures

Cloud Code Assist reports exhausted plans as "You have exhausted your
capacity…" and rejects keys as "API key not valid". Both now classify as
account failures, so multi-login fails over to the next account instead of
retrying the exhausted one. The Google AI Ultra plan's used-up allowance
classifies the same way (see above).

## Risks

- Google's terms scope the Antigravity OAuth client to its own IDE. Driving it
  from Pi (the opt-in `google-antigravity` provider) is outside that grant, and
  Google's Ultra plan guide states it outright: reusing an Antigravity login or
  OAuth token outside the official Antigravity runtime violates the Antigravity
  terms, even inside an eligible app, and may suspend Antigravity access. Use it
  only on accounts you accept that risk for; `google-ai-ultra` and the ACP
  provider cover the same models without it. The ACP provider runs the official
  runtime and is not affected.
- The handshake is undocumented and may change without notice. The providers
  are isolated in `extensions/multi-login/antigravity/` and
  `extensions/multi-login/antigravity-acp/` for that reason.
- Credentials are never logged; tests mock every network call and supply
  synthetic client identifiers from the environment. The ACP runtime is
  installed only after `/login`, and its archive is verified before use.

## Verification

```
node tests/google-antigravity.test.js
node tests/multi-login.test.js
node tests/antigravity-acp.test.js
```

The tests cover the authorization URL and PKCE, callback and manual login,
refresh, project discovery, the request envelope, message/tool conversion, SSE
parsing, endpoint fallback, default ACP registration, runtime installation and
verification, ACP login/model/stream behavior, multi-login registration and
quota classification.

See [antigravity-jetski-probe.md](antigravity-jetski-probe.md) for the unreached
`JetskiRemoteAgentProxyService/ListAvailableModels` alternative, the headless
probe that showed its token requires an interactive sign-in, and the case for
dropping that probe.
