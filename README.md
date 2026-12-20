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
  vibeHome: /absolute/path/to/paperclip-vibe-homes/agent-1
  approvalPolicy: accept-edits
  timeoutSec: 1800
  graceSec: 10
  maxTurns: 30
  trustWorkspace: true
```

Optional fields include `model`, `agent`, `thinking`, `promptTemplate`, `maxPrice`, `maxTokens`, `enabledTools`, `disabledTools`, and `env`. Leave `model` empty to use Vibe's active model. Tool filters accept exact names, globs, and `re:` regular expressions.

Use a dedicated `vibeHome` for each agent. It isolates sessions and skill symlinks; place it on persistent storage. Authenticate it interactively on the Paperclip host:

```bash
VIBE_HOME=/absolute/path/to/paperclip-vibe-homes/agent-1 vibe --setup
```

Alternatively, inject `MISTRAL_API_KEY` or another supported provider credential through Paperclip's secret environment mechanism. Never put credentials in `promptTemplate`, agent instructions, or source control.

## Safety and execution behavior

- `accept-edits` is the default. Headless Vibe cannot answer interactive approval prompts, so tools requiring approval are denied. `ask` is more restrictive; `auto-approve` permits every tool call and should only be used in a fully isolated workspace.
- `trustWorkspace: true` passes `--trust` for that invocation so Vibe can load project configuration and skills. Use it only in dedicated automation workspaces.
- `timeoutSec`, `graceSec`, `maxTurns`, `maxTokens`, and `maxPrice` bound execution. Vibe describes its price limit as indicative because local model pricing can be missing or outdated.
- Fresh runs receive an adapter-generated UUID. Later runs resume only when both `cwd` and `vibeHome` match. A resumed run is retried once as a fresh session only when the CLI verifiably failed to load the requested session: the failure diagnostic must appear on the CLI's own stderr, name the requested session id, and the attempt must have produced no stdout output and no export, other than Vibe's own record that the run never started (a `usage_error` or `config_error` with a null session, usage and step count). An unreadable export blocks recovery. Model messages and tool results streamed to stdout never influence this decision. A verified-missing session whose attempt timed out or was signal-killed is cleared without a retry (stopping a run is the exception, below). When a new session's run never starts, for example because the API key is missing, the adapter returns no session ID to store.
- Stopping a run sends SIGTERM to Vibe's process group, then SIGKILL after `graceSec` to whatever is left of it, including tool subprocesses that outlive Vibe (process groups do not apply on Windows). The result is `cancelled` and keeps the usage, cost, model and summary that Vibe had already written. It never claims that interrupted tool actions settled; check the workspace before repeating them. In a container, run Paperclip under an init that reaps orphaned processes (for example `docker run --init`); otherwise exited subprocesses can still count as running, and the stop is reported without an acknowledgement.
- A stopped run keeps the session it resumed, even if a signal-killed attempt reported it missing, unless the absence had already justified a fresh-session retry, in which case the dead session is cleared. A new session ID is returned only if its attempt produced output or an export.
- Paperclip skills are symlinked into `vibeHome/skills`. The adapter tracks the links it manages in a per-agent state file under `vibeHome/paperclip-skill-links/` and reconciles them on every sync and run: links whose skill left the catalog are removed, and links are repointed when a skill's source changes (version updates). Before any removal or replacement, the adapter verifies the on-disk entry is still a symlink pointing at a recorded source; user-owned directories, files, and symlinks are never touched. A symlink that points exactly at a Paperclip catalog source (lexically, or via realpath when both exist) is treated as Paperclip-managed and adopted into the state file. Relative skill sources resolve against the workspace `cwd`. Links installed by older adapter versions for skills that already left the catalog cannot be proven managed and are left in place with a warning — remove them manually once. State writes are atomic and process-crash safe (not power-loss safe); state or cleanup failures warn instead of failing the run, except that a desired skill that cannot be mounted — and above all the operational Paperclip skill — fails the run before Vibe starts. Use a dedicated `vibeHome` per agent: agents sharing one `vibeHome` share the skills directory, and pre-existing exact-match rules can still remove each other's links.
- Vibe writes `export.json` in a temporary per-run directory. The adapter extracts only sanitized session, usage, cost, model, outcome, and warning fields, then deletes the directory. Vibe's effective config and full export are not returned to Paperclip.
- This package intentionally supports local-host execution only. It does not start a listener, tunnel, or remote service.

## Development

```bash
npm run typecheck
npm test
npm run build
```

The tests use a fake Vibe executable and make no model API calls. They cover process arguments, stdin prompts, environment injection, secret redaction, session resume and retry, old CLI detection, missing exports, usage parsing, skill conflicts, and UI transcript parsing.

The package is marked `private` while it is being evaluated. Change the package name, license, and `private` setting before any intentional publication.
