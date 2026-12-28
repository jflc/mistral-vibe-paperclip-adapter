# Mistral Vibe Paperclip Adapter

A standalone external adapter that runs Mistral Vibe CLI on the same host as Paperclip. It provides managed session resume, bounded headless runs, Paperclip skill mounting, environment diagnostics, usage/cost extraction, and a browser-safe streaming transcript parser.

## Requirements

- Node.js 24.11.0 or newer, matching the current `@paperclipai/adapter-utils` engine requirement.
- A Paperclip installation with external adapter support.
- A Vibe build whose `--help` includes `--session-id`, `--output-dir`, and `--approval-policy`, plus any optional flags used in the agent configuration. The environment test checks this before a run. Vibe 2.9.4 is too old; current Vibe 3.x documentation describes the required interface.
- Vibe authentication for the configured `vibeHome`.

## Build and install

```bash
npm install
npm run build
```

Install the package from Paperclip's Adapter Manager using its absolute local path, or use the install API:

```bash
curl -X POST https://your-paperclip-host/api/adapters/install \
  -H 'Content-Type: application/json' \
  -d '{
    "packageName": "/absolute/path/to/mistral-vibe-paperclip-adapter",
    "isLocalPath": true
  }'
```

The adapter type is `mistral_vibe_local`.

## Agent configuration

```yaml
adapterType: mistral_vibe_local
adapterConfig:
  cwd: /absolute/path/to/dedicated/workspace
  command: vibe
  # vibeHome is optional: unset gives the agent its own dedicated home
  approvalPolicy: accept-edits
  timeoutSec: 1800
  graceSec: 10
  maxTurns: 30
  trustWorkspace: true
```

Optional fields include `model`, `agent`, `thinking`, `promptTemplate`, `maxPrice`, `maxTokens`, `enabledTools`, `disabledTools`, and `env`. Leave `model` empty to use Vibe's active model. Tool filters accept exact names, globs, and `re:` regular expressions.

### Vibe home

Each agent gets a dedicated Vibe home, which holds its credentials, session journals, settings and skill links. When `vibeHome` is unset, the adapter uses `<paperclip instance>/vibe-homes/<companyId>/<agentId>`. The instance directory is `$PAPERCLIP_HOME/instances/$PAPERCLIP_INSTANCE_ID` (default `~/.paperclip/instances/default`), so the home sits on Paperclip's persistent storage and is never nested in a shared Vibe home. The path depends only on the two ids, which are used verbatim, so an agent keeps it across heartbeats and no two agents share one (on a case-insensitive filesystem, ids that differ only in case would share one). The adapter creates it with mode `0700` on first run (or first skill sync), tightens an existing one to `0700`, and logs its path at the start of every run. If an id is not a safe directory name, the run fails with a configuration error asking you to set `vibeHome` explicitly. The same error is raised, before Vibe or skill sync touches anything, when `vibe-homes`, the company directory or the agent directory is a symlink (or not a directory), because it could alias another agent's or a shared home; when any of them is owned by another user; and, on a run or skill sync, when the home is accessible to other users and cannot be made `0700`. A `vibe-homes` or company directory that group or others can write to is tightened by a run or skill sync, because they could rename the agent's directory; if that fails, so does the run or sync. The environment test and skill listing check for symlinks and ownership but never change permissions. Fix the path or set `vibeHome` explicitly; a configured `vibeHome` may be a symlink.

The same path is used for CLI runs, skill management, and the environment test. The host's environment test does not name an agent, so with `vibeHome` unset it cannot check a home's authentication: it reports a warning (`vibe_home`), or an informational note when `MISTRAL_API_KEY` is set, since that key does not depend on the home. Set `vibeHome` explicitly to have that test check a specific home.

An explicit `vibeHome` is used exactly as configured, with the same session resume and skill-link protections as before. Agents that point at the same explicit home share its sessions and skill links.

Authenticate a dedicated home on the Paperclip host, using the path from the run log:

```bash
VIBE_HOME="<paperclip instance>/vibe-homes/<companyId>/<agentId>" vibe --setup
```

#### Moving from the shared `~/.vibe`

Earlier versions used `~/.vibe` when `vibeHome` was unset, and their config schema offered `~/.vibe` as the field default. An agent whose stored configuration already contains `vibeHome: ~/.vibe` keeps the shared home; clear the field to move it to a dedicated home. After upgrading, an agent without `vibeHome` switches to its empty dedicated home. The adapter never moves, copies or deletes the shared home. Choose one of these for each agent:

- Keep using the shared home: set `vibeHome: ~/.vibe` (or the path you had). Sessions, credentials and skill links stay exactly as they are, and sessions keep resuming.
- Move to a dedicated home: authenticate it (`vibe --setup` as above, or set `MISTRAL_API_KEY` through Paperclip secrets). Copy credentials yourself only if you want to reuse them (for example `.env` and `config.toml`).

Sessions stored for the old home are not resumed from the new one, because resume requires the same `vibeHome`: the next run starts a fresh session. A run resumed from a stored session ID without its parameters is retried once as a fresh session (see below). Old session data stays in the shared home until you remove it, as do the Paperclip-managed skill links in its `skills` directory and their ownership state in `paperclip-skill-links`: the adapter no longer reconciles them once the agent leaves that home, so remove them yourself if no other agent still uses the shared home.

Alternatively, inject `MISTRAL_API_KEY` or another supported provider credential through Paperclip's secret environment mechanism. Never put credentials in `promptTemplate`, agent instructions, or source control.

## Safety and execution behavior

- `accept-edits` is the default. Headless Vibe cannot answer interactive approval prompts, so tools requiring approval are denied. `ask` is more restrictive; `auto-approve` permits every tool call and should only be used in a fully isolated workspace.
- `trustWorkspace: true` passes `--trust` for that invocation so Vibe can load project configuration and skills. Use it only in dedicated automation workspaces.
- `timeoutSec`, `graceSec`, `maxTurns`, `maxTokens`, and `maxPrice` bound execution. Vibe describes its price limit as indicative because local model pricing can be missing or outdated.
- Fresh runs receive an adapter-generated UUID. Later runs resume only when both `cwd` and `vibeHome` match. A resumed run is retried once as a fresh session only when the CLI verifiably failed to load the requested session: the failure diagnostic must appear on the CLI's own stderr, name the requested session id, and the attempt must have produced no stdout output and no export, other than Vibe's own record that the run never started (a `usage_error` or `config_error` with a null session, usage and step count). An unreadable export blocks recovery. Model messages and tool results streamed to stdout never influence this decision. A verified-missing session whose attempt timed out or was signal-killed is cleared without a retry (stopping a run is the exception, below). When a new session's run never starts, for example because the API key is missing, the adapter returns no session ID to store.
- Stopping a run sends SIGTERM to Vibe's process group, then SIGKILL after `graceSec` to whatever is left of it, including tool subprocesses that outlive Vibe (process groups do not apply on Windows). The result is `cancelled` and keeps the usage, cost, model and summary that Vibe had already written. It never claims that interrupted tool actions settled; check the workspace before repeating them. In a container, run Paperclip under an init that reaps orphaned processes (for example `docker run --init`); otherwise exited subprocesses can still count as running, and the stop is reported without an acknowledgement.
- A stopped run keeps the session it resumed, even if a signal-killed attempt reported it missing, unless the absence had already justified a fresh-session retry, in which case the dead session is cleared. A new session ID is returned only if its attempt produced output or an export.
- Paperclip skills are symlinked into `vibeHome/skills`. The adapter tracks the links it manages in a per-agent state file under `vibeHome/paperclip-skill-links/` and reconciles them on every sync and run: links whose skill left the catalog are removed (except as described under renames below), and links are repointed when a skill's source changes (version updates). Before any removal or replacement, the adapter re-verifies that the on-disk entry is still the same symlink pointing at a recorded source; user-owned directories, files, and symlinks are never touched. Ownership is compared lexically on normalized absolute paths — a user's own symlink chain that merely resolves to a recorded source is not adopted or removed. A link whose text contains a `..` segment is never treated as managed, because it can reach a different directory through a symlinked parent; this also applies to legacy links that still contain literal `..` segments. A symlink whose target text matches a Paperclip catalog source exactly is treated as Paperclip-managed and adopted into the state file (pre-existing semantics). Relative skill sources resolve against the workspace `cwd`. A `..` segment in a configured source (or in the workspace path for a relative source) makes the source unusable. Supply a path without parent traversal. The adapter warns and skips mounting or claiming links from that path. An explicitly chosen skill without a usable fallback then follows the usual mount failure policy. Paperclip’s explicit `sourceStatus: "missing"` remains warning-only for non-operational skills. Links installed by older adapter versions for skills that already left the catalog cannot be proven managed: they are reported as external/user-installed in the snapshot and left in place — remove them manually once. The same applies to a legacy operational link that still points at an older source after the catalog selection changed: the adapter warns and runs with the mounted older version, but once that old source directory is deleted the run fails until you remove the stale `vibeHome/skills/<runtimeName>` link manually (the run error names the runtime name) so the adapter can install the selected version. Duplicate runtime names are deduplicated with priority operational > explicitly chosen > force-desired > first-listed; an explicitly chosen entry that loses dedup to a different key fails the run. State loading is fail-closed: an unreadable (including a dangling symlink), corrupt, unsupported-version, or wrong-scope state file disables tracking for that sync and is never overwritten — remove or fix it to re-enable tracking. State writes are atomic and process-crash safe (not power-loss safe).
- Run policy: an explicitly chosen skill (`paperclipSkillSync.desiredSkills`) fails the run before Vibe starts when it cannot be mounted (tracking disabled, unusable source, failed link or record write, duplicate runtime name) or when the managed link at its name is unusable or still belongs to another skill — when ownership tracking is disabled, the error names that cause and the repair. These cases only warn: a directory, file, or link that is not managed (including one another writer creates during the install) at the name; a refused update that leaves a usable older link of the same skill; `sourceStatus: "missing"`; an unsafe runtime name; a malformed catalog entry; and a new link that cannot be inspected. Skills the legacy resolver force-desires (the feedback skills `complain` and `suggestion-box`) warn only. The operational Paperclip skill fails the run only when no usable skill is mounted at its name after the install attempt (a symlink resolving to an accessible directory with a readable `SKILL.md`); a usable older version warns and runs, and a temporary `sourceStatus: "missing"` keeps the last-known operational link with a warning instead of removing it. When a desired skill's runtime name changes and the new name cannot be mounted, its usable old link is kept and the run proceeds on it with a warning (the operational skill included); the old link is removed once the new name is mounted. If another catalog entry takes the old name without mounting there, the adapter still preserves a needed rename fallback. While a previous owner still occupies a reassigned name, the skill snapshot lists the incoming catalog entry and the previous owner’s stale link separately. Use the skill key and runtime name together to distinguish them. If the previous skill was revoked, the adapter removes its verified link even when the replacement fails to mount. A renamed non-operational skill marked `sourceStatus: "missing"` is removed. New installs are deferred whenever ownership tracking is disabled or the selected source is not usable (no untracked or dangling links). Removals and repoints only run for an authoritative, faithfully parsed catalog — on an absent or malformed catalog they are skipped with a warning and links are kept. An entry with an unsafe runtime name is never mounted, and any removal or repoint that would touch a link whose key it shares is skipped with a warning (the assignment is ambiguous); unsafe names with unrelated keys do not block other skills' cleanup. Inspection and cleanup failures warn instead of failing the run; a state-save failure before a new mount, and an operational skill that cannot be inspected or is not usable, fail the run as described above. Known limitation: a case-only runtimeName rename (for example `Skill` → `skill`) is not yet reconciled — on case-insensitive filesystems the update conflicts, on case-sensitive ones the old-cased link can linger; avoid case-only renames until this is fixed. Unsupported: a catalog source that lies inside `vibeHome/skills` (for example a skill sourced from another skill's link, `vibeHome/skills/<runtimeName>`). The adapter vetoes updates and feedback takeovers that would turn such a source into a loop or change the content another desired skill is mounted through, and it fails an explicit skill whose only source was revoked. It does not track that dependency across syncs: after a revocation fails a run, repeating the same configuration lets a force-desired feedback skill install at the now vacant name, and the dependent skill then resolves through it. Source skills from directories outside `vibeHome/skills`. Also not covered: a separate user symlink pointing at a managed link, a `SKILL.md` that resolves back through its own mount, and explicit-vs-explicit or same-key reassignment of a name that another desired skill is mounted through. Residuals: ownership checks are verify-then-mutate, so a non-cooperating external writer can still race a mutation (Node provides no atomic compare-and-unlink); a repoint briefly unlinks before recreating; the mutex is in-process only, so multi-process hosts are uncoordinated. Use a dedicated `vibeHome` per agent: agents sharing one `vibeHome` share the skills directory, and both pre-existing exact-match rules and reconciliation can remove each other's links — if two agents manage the same skill name, either agent's catalog change can remove the shared link even while the other still desires it.
- Vibe writes `export.json` in a temporary per-run directory. The adapter extracts only sanitized session, usage, cost, model, outcome, and warning fields, then deletes the directory. Vibe's effective config and full export are not returned to Paperclip.
- This package intentionally supports local-host execution only. It does not start a listener, tunnel, or remote service.

## Experimental ACP execution (opt-in)

Set `executionEngine: "acp-experimental"` to run an agent through the shared Paperclip ACP engine and `vibe-acp` (3.2.8 or a later 3.2 patch) instead of the Vibe CLI. The default is `"cli"` and its runs are unchanged, except that the adapter now declares `requiresMaterializedRuntimeSkills` for both engines, so the host writes the skill sources the reconciler links before every run. `acpCommand` (default `vibe-acp`) names the executable. Existing CLI sessions are never resumed over ACP and the reverse, so switching engines starts a fresh session. An ACP session is also tied to the agent's `cwd`, `acpCommand` and `env` values: changing one of them (rotating `MISTRAL_API_KEY`, for example) starts a fresh session. The ACP agent inherits only an allowlist of the Paperclip server's own environment (`PATH`, `HOME`, locale, temporary directories, certificate and proxy variables), so a `MISTRAL_API_KEY` that only the server process holds must be set in the agent's `env` (as a secret reference) before switching.

This is a prototype, not a migration. It fails closed, before any model call, for settings it cannot apply and verify: `approvalPolicy: smart-approve`, `maxPrice`, `maxTokens` and `agent`. It does not apply `trustWorkspace`. Mode, model and thinking are applied and read back before the first prompt; `maxTurns` is applied and Vibe's acceptance is checked, but not read back. See [docs/acp-prototype.md](docs/acp-prototype.md) for the parity matrix, evidence, known gaps and recommendation.

The opt-in scenarios against a real `vibe-acp` use a local fake model and MCP server (no network or account). They are not part of `npm test`:

```bash
env -i PATH="$PATH" HOME="$(mktemp -d)" TMPDIR="$(mktemp -d)" \
  node_modules/.bin/tsx test/real/acp-real-vibe.ts [scenario-substring]
```

## Development

```bash
npm run typecheck
npm test
npm run build
```

The tests use a fake Vibe executable and make no model API calls. They cover process arguments, stdin prompts, environment injection, secret redaction, session resume and retry, old CLI detection, missing exports, usage parsing, skill conflicts, and UI transcript parsing.

The package is marked `private` while it is being evaluated. Change the package name, license, and `private` setting before any intentional publication.
