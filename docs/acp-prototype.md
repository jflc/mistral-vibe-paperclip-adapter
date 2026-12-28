# Experimental ACP execution: prototype report

Status: **experimental, opt-in, not a migration.** Tracks GitHub #22 (Paperclip task OVE-225). The CLI adapter stays the default and its behavior is unchanged. This report records what was built, what was proven and how, what was not, and a recommendation. The decision to adopt is separate and belongs to the maintainers.

Versions this was built and verified against: `@paperclipai/adapter-utils` 2026.1214.0 (bundles `acpx` 0.22.0), Mistral Vibe 3.2.8 (`vibe-acp`).

## What it is

Set `executionEngine: "acp-experimental"` on an agent (default `"cli"`). Runs then go through the shared Paperclip ACP engine (`createAcpxEngineExecutor`) talking to `vibe-acp` (`acpCommand`, default `vibe-acp`). The adapter adds only what the engine cannot do for Vibe:

| Piece | File | Job |
| --- | --- | --- |
| Executor | `src/server/acp/execute.ts` | One end-to-end deadline, home and skill setup, per-run credentials, retry on proof, cleanup |
| Wire guard | `src/server/acp/guard.ts` | Sits on the stdio between the engine and `vibe-acp`. Refuses prompts until mode, model, thinking and max turns are applied (mode, model and thinking are read back; max turns is only accepted or rejected) |
| Launcher | `src/server/acp/launch.ts`, `launch-env.ts` | Starts the agent detached with run-scoped env through the engine's `spawnAgent` seam |
| Result mapper | `src/server/acp/result.ts` | Maps ACP outcomes to Paperclip errors, session state and usage completeness |
| Reaper | `src/server/acp/reap.ts` | SIGTERM, then SIGKILL, of the agent's process group (the engine does not reap tool grandchildren). A group that holds only zombies nobody waits for (an init that does not reap) counts as empty on Linux |
| Probe | `src/server/acp/probe.ts` | `initialize` only: no session, no model call |
| UI parser | `src/ui-parser.ts` | Browser-safe copy (inlined: the file is served on its own) of the engine's transcript parser (see "Upstream needs") |
| Dispatch | `src/server/dispatch.ts` | `execute` picks the engine from config |

## Acceptance criteria and proof

"Fake" means `test/fixtures/fake-vibe-acp.mjs`, a fake `vibe-acp` that mimics the 3.2.8 wire behavior observed on the real program. "Real" means `test/real/acp-real-vibe.ts`: the real `vibe-acp` 3.2.8 driven through `executeAcp`, against a local fake model server and a local fake MCP server (no network, no Mistral account). Real scenarios are opt-in and not part of `npm test` (below).

### 1. Shared engine and compatibility

- Engine used as shipped: `test/acp-contract.test.ts` pins the SDK and `acpx` versions, checks the engine entry points and the order in which the engine applies its launch env versus the adapter's `spawnAgent`.
- Browser parser contract: `src/ui-parser.ts` has no runtime imports of any kind (tested on source; the engine's parser is inlined because the browser loads this file alone), and is tested line-for-line against the engine's parser. `dist/ui-parser.js` has no bare runtime imports.
- SDK/Vibe versions: `isSupportedVibeAcpVersion` accepts 3.2.x with patch >= 8; the guard refuses anything else at `initialize`, as well as missing `loadSession`/`resume`/MCP capabilities (fake tests, probe in `testEnvironment`).
- Net maintenance cost and upstream needs: see below.

### 2. Credential and skill isolation

- Per-run credentials: MCP bearer tokens travel only as `PAPERCLIP_MCP_TOKEN_<i>` in the agent's environment, referenced by `VIBE_MCP_SERVERS` (`api_key_env`). They are outside the session fingerprint, never written to the home or the engine state, and not in `process.env` (fake: `credential isolation`; real: `mcp: no token is on disk`, `Vibe's config was not written`).
- Real tool calls with refresh, revocation and expiry (real, `mcp` scenario): a new session lists and calls the MCP tool with run 1's token; a cold resume of the same session calls it with run 2's token; the rotated-out token is not used again; a revoked or expired token is denied by the (local) MCP server and the run does not receive a tool result; a removed server receives no traffic.
- No raw-secret persistence: tokens, `ctx.authToken`, the agent's identity key (the engine puts it into the agent's environment) and secret-looking `config.env` values go through a per-run redactor. The agent's stderr is redacted line by line before the engine sees it (an unterminated line is held back until it ends or exceeds 64 KiB, and then at least the longest known credential's length stays unwritten, so a credential completed by a later chunk is still caught), so neither the engine's saved `run-stderr` log nor this process's stderr ever holds a credential; `onLog` output, the invocation metadata the engine reports through `onMeta` (the engine itself masks env values by key name only) and every string in the returned result (nested diagnostics included) are redacted too, except the session identity (`sessionParams`, `sessionId`, `sessionDisplayId`), which the host stores and needs back unchanged: a secret that is also part of a path would otherwise corrupt it. The shared patterns run between two groups of known values: every known value except a pattern keyword is replaced first (a pattern's value ends at whitespace, a quote, a backslash, `.` or `-` and could cut a credential short), then the patterns run, then the known values that act as a pattern keyword (the patterns mask a probe value placed after them, or they are part of a word such as `password`) are replaced, so a known value that is also a pattern keyword (`password`, `Bearer`) cannot hide the value after it. A secret matches as it is, JSON-escaped (log lines are JSON), and line by line for a multi-line value such as a key, longest first; text held back for a split credential (at least 1 KiB of each output channel, also when the run knows no credential) is cut at a word boundary, so that a token that only the shared patterns recognize (a GitHub token, a `Bearer` header, `--password <value>`) is never cut into parts that none of them recognizes, and is held whole while no such boundary exists inside the window; a JSON log line that a pattern would leave unparseable is redacted value by value; a URL password matches both as the URL writes it (percent-encoded) and decoded, also the password of a proxy URL the agent inherits from the server's environment (`HTTP_PROXY`, `HTTPS_PROXY`, `ALL_PROXY`, in any case); a stderr line that never ends is redacted before it is cut. A setup error message is redacted as well. The saved log is scrubbed again after the run as a second layer, and removed if it cannot be rewritten (fake test: host stderr, logs, result, disk).
- No process-global env mutation: tested with `process.env` before/after (fake).
- Host credential leak: `assertNoHostAcpxAuthEnvironment` plus an allowlisted engine config (`runtimeMcp` is omitted so MCP has a single delivery channel). Fake test `no host credential leak` checks the agent's env hash.
- Runtime skill declaration: the server adapter sets `requiresMaterializedRuntimeSkills: true` (contract test), so the host writes the skill sources the reconciler links. It is an adapter-level flag and also applies to the CLI engine, whose reconciler reads the same sources. Skill and filter rotation across resumes was shown with the real Vibe by QA, with the host-side materialization itself still unverified.
- Explicit home, atomic/private materialization and cleanup: reuses the CLI path's `ensureDedicatedVibeHome` and `syncSkillsForRun` (shared code, so shared tests). Real `home` scenario: an explicit home's config is byte-identical after a run; a dedicated home is created `0700`. `env.VIBE_HOME` set by the user is refused.
- Explicit-home MCP config (real, `mcp-config`): `VIBE_MCP_SERVERS` is merged with servers already in the home's `config.toml`, not substituted for them. A server the user configured keeps working (and keeps its own credentials); the adapter neither controls nor revokes it. Only the run-scoped Paperclip server is time-limited.
- **Not verified:** the real Paperclip gateway. No gateway test path was provisioned for this task, and the author's own run token was deliberately not used. One has been requested from Patchbay on the task. The local MCP server stands in for the gateway; token semantics (rotation, revocation) are proven against that, not against Paperclip's issuer.
- Fail closed where a seam is missing: see "Known gaps".

### 3. Session and policy safety

- Full fresh prompt versus resumed delta: fake `delta vs fresh prompt` (resume prompt starts with the "Paperclip Resume Delta" section and carries no full prompt).
- Positive missing-session evidence: from Vibe's own answers the guard sets `missingSessionId` only for `-32602` on load/resume whose `data.session_id` equals the requested id **and** whose message is exactly `Session not found: <id>` (what Vibe's `SessionNotFoundError` sends). It also records the id of an engine record that it refused itself (see "Legacy-session transition and reset"); the executor and the result mapper count that as proof only for the stored session's own id. Any other `-32602`, such as an invalid-parameters error that merely names the session, is not proof and keeps the session. The executor retries once as a fresh session only then, and only if no prompt was forwarded and the deadline has not fired (fake + real `recovery`: one model request for the recovered run). Any other resume failure keeps the stored session (fake `unproven resume failure`), and so does a resume that was never answered (the guard marks the session unproven when the resume is forwarded and clears it only on an answer that settles it). That also holds when the engine retries a failed resume itself with a new agent process: the guard of each process shares the run's evidence, so the retry's `session/new` is refused too (fake, with the engine's own record removed).
- No replay after uncertain side effects: `executionRecovery` is dropped whenever a prompt was forwarded; real `cancel` and `errors` scenarios assert no replay marker.
- Overlap guard: Vibe returns `-31011` for a session open elsewhere; mapped to `vibe_session_busy`, session and params kept (fake + real `overlap`).
- Legacy-session transition and reset: CLI-shaped session params are ignored by ACP (recorded as `legacySessionIgnored`). Whenever Paperclip supplies no ACP-shaped params (an engine switch, a session reset or cleared, a first run), the attempt answers any `session/resume` or `session/load` as "not found" itself, so a record the engine still holds from an earlier ACP run is not reopened: a fresh session starts with the full prompt and handoff, and later runs resume it (fake tests). The one retry after a proven-missing session refuses resumes the same way, and with stored ACP params the attempt reopens only the stored session id: the engine's own record of a run under another configuration (A, then B, then A again) is answered as "not found" rather than brought back. ACP-shaped params are never resumed by the CLI (`test/execute.test.ts`, `test/session.test.ts`, fake).
- Mode, model, thinking, max turns applied before dispatch: the guard holds the `session/new|load|resume` response while it sends `session/set_config_option`. Mode, model and thinking are read back and must match. Vibe takes any thinking value and adds it to the levels it lists, so a typo would read back as applied: a thinking level that is not among the levels Vibe offered before the step (the list the session response or the previous answer carried; none listed means no check) is refused as `vibe_acp_setup_refused` without being sent (fake + real: `thinking: bogus` is refused and the model never sees it). `max_turns` is not advertised by Vibe and has no readback, so it is checked only as accepted (a rejection fails setup); that it is enforced is shown by the real `max_turns=1` scenario, not by the guard. the engine's own `set_mode` and `set_config_option` calls for mode, max turns, model and thinking are blocked; `session/prompt` is refused for any session not verified in this process. Real `basic`/`policy`: Vibe reports the applied mode and thinking; changing the policy on an existing session takes effect both ways (`ask` and `auto-approve`) and is observed through tool execution.
- Capabilities: version and capabilities are checked at `initialize`.
- Working directory: the agent runs in the configured `cwd`, as the CLI engine does. The engine would otherwise run in the directory that the host's `context.paperclipWorkspace` names, so the adapter does not hand it `paperclipWorkspace` or `paperclipWorkspaces` (fake test: the agent's `cwd` with a host workspace in the context).
- Single end-to-end deadline, cancellation, descendant cleanup: one `AbortController` combines the host signal and one timer. Fake and real tests cover deadline during a slow turn (real: 8.9 s run), cancel during setup, a run that waits in the skill-sync queue behind another holder (the wait ends at the deadline, nothing is changed and no agent starts; a sync already running always completes), cancel mid-stream (`cancelled`, incomplete usage, session resumes afterwards), and a grandchild shell process that is reaped (0 left in the workspace). The agent leads its own process group and the engine reports none, so the adapter reports the group to the host's `onSpawn`. A deadline that fires only after Vibe answered the turn (during the engine's cleanup) does not turn a completed run into a timeout.

### 4. Limits, errors and usage

- Max turns: `max_turns` is applied as a string option; `stopReason: max_turn_requests` maps to `vibe_turn_limit` (real: `max_turns=1` stops a two-request task, `5` completes).
- Token and price bounds (assessment): **not enforceable** on 3.2.8. `max_price` is rejected by Vibe; `max_tokens` is accepted but not enforced. `maxPrice`/`maxTokens` therefore fail closed at setup (fake + real).
- An agent command that cannot be found (looked up in the PATH the agent is configured with, as the environment test does) is `vibe_adapter_setup_error` / `configuration` before anything is created, as for the CLI engine, not the engine's own start failure (which has no error family).
- Setup that could not be completed: a policy Vibe rejects or reads back differently gives `vibe_acp_setup_refused` / `configuration`; a Vibe that exits or stays silent while the policy is applied gives `vibe_acp_setup_unanswered` with no family, since nothing about the configuration was refused.
- A turn Vibe ends as `cancelled` when neither the host nor the deadline asked for a stop gives `vibe_turn_cancelled` (the engine alone reports it as a failed exit with no code and no message).
- Structured errors: `-31001` with `data.reason == "usage_limit"` gives `vibe_usage_limit` / `provider_quota` with `retryNotBefore` from `resetAt`; other `-31001` gives `vibe_rate_limited` / `transient_upstream`; `-31002` and `-32000` give configuration-family errors. The same codes are classified when Vibe answers them while it opens the session (the guard keeps that error, the engine alone reports `acpx_session_init_failed` with no family): real, an agent home with no login ends as `vibe_auth_error` / `configuration`. A structured refusal Vibe answered before the deadline fired is the outcome even when the deadline fires during cleanup; an error with no such code is not (it may be what the stop produced). Real: HTTP 402 gives `vibe_usage_limit`. Real: an HTTP 429 is retried by Vibe with backoff and ends at the single deadline as `vibe_timeout` (documented limitation).
- Usage accounting: fake tests cover identical token counts across turns, cancelled runs and incomplete usage; `usageComplete` is true only when Vibe's prompt result carried both input and output token counts, the engine did not mark the usage incomplete and the run was not interrupted (an empty `usage: {}` is incomplete). The usage receipts the engine reports to the host while the run goes on are held to the same rule, so a stopped turn is never called complete there (fake test). Real `basic`: usage from the prompt result (64 in / 12 out).
- Mistral billing identity: provider and biller `mistral`; `billingType` is `metered_api` when `config.env.MISTRAL_API_KEY` is non-empty and `unknown` otherwise. The SDK has no Mistral entry, so subscription billing identity is **not** established.
- Timeout reporting: the engine runs without a timer of its own, so the adapter rewrites its "timeout: none" log line and `resultJson.adapterExecutionTimeout` to the configured `timeoutSec`, and passes `adapterType` so the invocation record names this adapter.
- Safe readiness probe: `testEnvironment` under ACP runs an `initialize`-only probe (no session, no model call) and reports version and capabilities. It uses the `PATH` and `HOME` the agent is configured with (host values only as defaults) and starts the agent in a throwaway `VIBE_HOME` unless the home it would use already exists, whether an agent's dedicated home or one the operator named (Vibe writes its log, history and trust list into its home as it starts, and a diagnostic must not create a home: not the host's `~/.vibe`, not a dedicated home that the first run has yet to create, not a configured one that is not there yet), refuses the environment keys a run refuses and fails while the server's environment holds `ACPX_AUTH_*` credentials (the engine refuses every run then), warns on `auto-approve` and notes that `trustWorkspace` is not applied over ACP. It reports authentication as "not checked".
- Titles disabled: `VIBE_SESSION_LOGGING__GENERATE_TITLES=false`; real: the model server saw no utility request (2 requests for a two-request task).

### 5. Evidence

- `npm run check` (typecheck, 413 tests, build) passes; CI runs the same on Node 24.11.0 and 24 (exact-head CI status is on the PR).
- Fake tests: `test/acp-guard.test.ts` (37), `test/acp-execute.test.ts` (94), `test/acp-launch.test.ts` (10), `test/acp-contract.test.ts` (14), `test/acp-result.test.ts` (15), `test/acp-settings.test.ts` (7), `test/acp-probe.test.ts` (5), `test/acp-reap.test.ts` (2).
- Real run: `test/real/acp-real-vibe.ts`, all scenarios pass (basic, policy, limits, tools, mcp, mcp-config, recovery, overlap, cancel, timeout, errors, home). Reproduce (needs `vibe-acp` 3.2.8 on `PATH`; the scrubbed environment is deliberate because the engine and Vibe read credentials from it):

  ```bash
  env -i PATH="$PATH" HOME="$(mktemp -d)" TMPDIR="$(mktemp -d)" \
    node_modules/.bin/tsx test/real/acp-real-vibe.ts [scenario-substring]
  ```
- Live provider test: **not run.** No Mistral test account was provisioned. A live probe must use an explicitly provisioned test account, an isolated home and one bounded harmless prompt; nothing in the repo uses host credentials or production agents.

## Parity matrix

| Capability | CLI engine | ACP experimental | Notes |
| --- | --- | --- | --- |
| Session resume | Yes | Yes, guarded | ACP records live in `vibe-acp-state/<company>/<agent>` and Vibe's home |
| Missing-session recovery | Verified stderr + export (`retry.ts`) | Verified wire error naming the session | Both retry once on proof |
| Overlap | Not distinguished from other failures | `vibe_session_busy` | Not tested on the CLI path |
| `ask` / `accept-edits` / `auto-approve` | Yes | Yes, applied and read back | |
| `smart-approve` | Yes | **No** (fail closed) | Not offered over ACP in 3.2.8 |
| Interactive approval | Denied headless | Denied (`deny-all`) | Same outcome |
| Model, thinking | Flags | Applied and read back | |
| `agent` profile | Yes | **No** (fail closed) | |
| `maxTurns` | Yes | Yes, accepted by Vibe, no readback | Enforcement shown by the real `max_turns=1` scenario |
| `maxPrice`, `maxTokens` | Yes | **No** (fail closed) | Not enforceable over ACP 3.2.8 |
| `enabledTools` / `disabledTools` | Flags | Env layer; enforced at call time | Tools are still offered to the model but refused when called |
| `trustWorkspace` | `--trust` | **Not applied** | Workspace runs untrusted; project config and skills are ignored. Status is recorded |
| Paperclip skills | Symlinked into home | Same code | Shared |
| MCP | Not wired by this adapter | Run-scoped tokens through env | New capability; gateway not verified |
| Titles | Not changed by the adapter | Disabled | |
| Usage | From export | From prompt result; completeness flagged | Cancelled runs are marked incomplete |
| Cancellation | Process group | Process group, plus engine cancel | Verified with grandchild processes |
| 429 | Not tested; the CLI path classifies output matching `rate limit` as `provider_quota` after exit | Vibe retries, ends at the deadline as `vibe_timeout` | Different outcomes; CLI behavior not run |
| Quota exhaustion | Text match on output (`src/server/execute.ts` `errorFamily`), no reset time | Structured `-31001` with `retryNotBefore` | CLI side read from code, not run |
| Readiness probe | Version and flags | `initialize` only | No auth check |
| Host environment | The Paperclip server's whole environment | An allowlist (see known gap 16) plus the agent's `env` | A provider key only the server holds does not reach `vibe-acp` |
| Transcript UI | `ui-parser` | Same file, delegates `acpx.*` lines | |

## Known gaps

1. `smart-approve`, `maxPrice`, `maxTokens`, `agent` fail closed. Workspace trust is not applied.
2. Filtered tools are offered to the model and refused at call time. The model can waste a turn on them.
3. A 429 runs to the deadline (Vibe's retry); no early failure.
4. Resume of a session whose resume fails for an unproven reason keeps the stored session and fails the run (it never starts a replacement on a guess).
5. If the engine itself falls back from `session/resume` to `session/new` without a failed resume, the engine builds a full prompt; the guard still verifies policy before dispatch.
6. Unverified: live Mistral account, real Paperclip gateway, subscription billing identity, `max_tokens` enforcement, billing of an incomplete real stream.
7. The `acpx/runtime` module is not resolvable through the shared package's exports; the adapter resolves it with `createRequire` from the engine's own location (a tripwire test fails if upstream changes this).
8. Vibe 3.2.8 reaches MCP tools only through its "code mode" (`search_tool_functions`, `run_typescript`); this is Vibe's behavior, not the adapter's, and may change.
9. Vibe may write `trusted_folders.toml` into its own home.
10. MCP servers in an explicit home's own `config.toml` stay active alongside the run-scoped ones (merged, not replaced).
11. Environment values are redacted from logs, the result and the engine's stderr file by key name (the CLI engine's `redactEnvForLogs` rule), by URL password and by common token shapes. A secret under an innocuous key name that never appears as `key=value` is not detected.
12. Residual redaction gaps (log output only, never the stored session): a credential that contains whitespace and is glued to a pattern keyword can leak its tail in rare cases; a masked run that ends exactly at the end of a buffer with the secret arriving after whitespace; values under 4 characters are not redacted (they would shred the text around them); JSON-RPC batch arrays bypass the wire guard (the stock engine never sends them); a token that only the shared patterns recognize is not recognized if a tool call arrives in the middle of it: a tool call ends the model's output, so the text held so far is written ahead of it and only the start of a known credential stays held for a continuation. The redaction logic has needed several review rounds and is the most fragile part of the prototype; a production version should hold model output until a stretch of text ends instead of cutting it.
13. The shared engine ties an ACP session to the agent's `cwd`, `acpCommand` and every `env` value. Changing one (rotating `MISTRAL_API_KEY`, for example) starts a fresh session with the full prompt, where the CLI engine resumes by session id, `cwd` and home only. Keeping credentials out of that identity would need them delivered through the launch environment instead of `env`, which the billing identity and the redaction rely on today.
14. Clearing `model` or `thinking` on an agent does not revert a session that is resumed: the guard sets them only when they are configured, and neither is part of the engine's session fingerprint, so a session keeps the value it was last given until a fresh one starts (unverified against a real Vibe).
15. The engine renders `promptTemplate` without `context.paperclipWorkspace` and `context.paperclipWorkspaces`, which the adapter withholds so the engine runs in the configured `cwd`: a template that reads them renders empty where the CLI engine renders them.
16. The agent started by the shared engine inherits only an allowlist of the Paperclip server's environment (`PATH`, `HOME`, locale, temporary and XDG directories, certificate and proxy variables) plus the agent's own `env`, where the CLI engine inherits the server's whole environment. A provider key that only the server's environment holds (a `MISTRAL_API_KEY` set for the Paperclip process, say) reaches the CLI but not `vibe-acp`, so switching an agent to the ACP engine can lose authentication without any message. Put such a key in the agent's `env` as a secret reference.
17. The engine appends the agent's stderr to `vibe-acp-state/<company>/<agent>/run-stderr/<runId>.log` and never removes it. The adapter redacts that file after each run (and removes it if it cannot be rewritten), but it does not prune old ones, so the directory grows by one file per run that wrote to stderr.

## Net maintenance burden (estimate)

Counted from source lines:

- Added for ACP: about 2,200 lines under `src/server/acp/` (guard 576, redact 529, executor 434, result 192, launch 158, settings 123, probe 85, reap 82, launch-env 38), a vendored 183-line UI parser inlined in `src/ui-parser.ts`, and small edits to config, session codec, dispatch and `test.ts` (about 2,000 source lines added in total).
- CLI code that ACP could replace if the CLI were retired: execute (432), retry (184), parse (154), runtime (123), cancellation (155): about 1,050 lines. Skills, home and session-state code (about 1,600 lines) is shared and stays.
- So **while both engines exist the cost is purely additive (about +2,000 lines of source and about +2,200 of tests, fixtures and real-Vibe scripts)**. If the CLI were retired the source would be roughly neutral, not smaller, because the guard, launcher and reaper replace the CLI's own process, retry and parsing code.
- Added coupling: a pinned SDK/`acpx` pair and the Vibe ACP wire behavior (error codes, `set_config_option` names and string-typed values, `VIBE_*` env layer). Each Vibe minor release needs a rerun of `test/real/` (a few minutes, local only).
- The main saving the shared engine offers (maintained ACP transport, session records, transcript format) is real but small next to the guard code the adapter still needs for safety.

## Recommendation

- **Do not migrate.** Keep the CLI as the default. The ACP path works and is safe in the cases tested, but it does not yet cover the CLI's policy surface (`smart-approve`, price and token bounds, agent profiles, workspace trust), and it did not reduce code.
- Keep the opt-in prototype behind `executionEngine` only if someone needs run-scoped MCP credentials or overlap detection; otherwise it can be dropped from `main` and kept as a branch.
- Before any live use: a provisioned Mistral test account for a bounded live probe, and a provisioned Paperclip gateway path for the real token lifecycle.
- Backlog, given "do not migrate": **keep all of #11-#15 on the CLI path**; none is made unnecessary, and the prototype shows how little of them it can borrow.
  - #11 (render a full wake prompt when a missing-session retry starts fresh): still needed on the CLI. The ACP path gets it from the shared engine (a fresh session after the guarded retry receives the full prompt; fake and real `recovery`), which is evidence for the design but not code the CLI can reuse.
  - #12 (declare the requirement for materialized runtime skills): independent of the engine; ACP calls the same `syncSkillsForRun`.
  - #13 (environment diagnostics that validate authentication): the ACP probe checks `initialize` only and reports authentication as "not checked", so it does not answer #13 for either engine.
  - #14 (model and thinking only when creating a session): ACP applies and reads back both on every session open, which is a different design; the CLI still needs its own change.
  - #15 (structured warnings from `export.json`): ACP has no `export.json`; its structured errors come from the wire and the engine drops `error.data` (an upstream need).
  - #16 (home isolation, already merged) is reused unchanged.

## Upstream needs

1. Export `createAcpRuntime`, or a documented `createRuntime` seam, from `@paperclipai/adapter-utils` (today `acpx/runtime` must be resolved through the engine's own location).
2. A launch-env hook for run-scoped credentials. The adapter uses `spawnAgent`, which works but relies on call order.
3. Hooks after `session/new|load|resume` to apply and verify configuration, instead of a stdio guard.
4. `error.data` passthrough, so structured error codes need no wire interception.
5. A missing-session classification API, and a retry-on-missing-session option.
6. Descendant process cleanup after deadline or cancel.
7. A published browser-safe export of the ACP transcript parser, replacing the copy inlined in `src/ui-parser.ts`.
8. A Mistral entry for billing identity.

## What I could not check

- Behavior against a live Mistral account and a real Paperclip gateway.
- Anything on Windows (process groups do not apply).
- Vibe versions other than 3.2.8.
