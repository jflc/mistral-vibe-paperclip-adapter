export const type = "mistral_vibe_local";
export const label = "Mistral Vibe (local)";
export const models: Array<{ id: string; label: string }> = [];

export const agentConfigurationDoc = `# mistral_vibe_local agent configuration

Use when:
- Paperclip should run Mistral Vibe CLI on the same host as the Paperclip server.
- The task needs a coding agent with Vibe tools and persistent sessions across heartbeats.
- Vibe is installed and authenticated for the configured vibeHome.

Don't use when:
- You only need a one-shot shell command; use the Process adapter instead.
- Vibe runs on another host; use an HTTP or remote-runtime integration instead.
- The workspace is not dedicated to automated agent access.

Core fields:
- cwd (string, required): absolute working directory for the Vibe process.
- command (string, optional): Vibe executable, default "vibe".
- vibeHome (string, optional): Vibe home directory. Unset (default) gives each agent its own dedicated home under the Paperclip instance (vibe-homes/<companyId>/<agentId>). Set it only to use an existing home, for example ~/.vibe; agents sharing a home share sessions and skill links.
- model (string, optional): Vibe model alias. Leave empty to use Vibe's active model.
- agent (string, optional): Vibe agent profile name.
- thinking (string, optional): Vibe thinking level, such as "low" or "high".
- approvalPolicy (select, optional): "ask", "accept-edits", "smart-approve", or "auto-approve"; default "accept-edits". "auto-approve" is dangerous and must be chosen explicitly.
- promptTemplate (string, optional): Paperclip prompt template. The default uses Paperclip's standard agent contract.
- timeoutSec (number, optional): process timeout, default 1800.
- graceSec (number, optional): cleanup grace period, default 10.
- maxTurns (number, optional): assistant-turn limit, default 30.
- maxPrice (number, optional): maximum run cost in USD. Vibe pricing data can be incomplete.
- maxTokens (number, optional): maximum prompt plus completion tokens.
- enabledTools (string array, optional): allow-list of Vibe tool names, globs, or re: regexes.
- disabledTools (string array, optional): deny-list applied after enabledTools.
- env (object, optional): additional environment variables. Secrets must be secret references, never prompt text.
- trustWorkspace (boolean, optional): pass --trust for this invocation, default true. Only enable for dedicated automation workspaces.
- executionEngine (select, optional): "cli" (default) or "acp-experimental", an opt-in prototype that runs vibe-acp through the shared Paperclip ACP engine. It refuses smart-approve, maxPrice, maxTokens and agent, and does not apply trustWorkspace. See docs/acp-prototype.md.
- acpCommand (string, optional): vibe-acp executable for the experimental engine, default "vibe-acp".

Sessions are resumed only when both cwd and vibeHome match the stored session. Paperclip skills are symlinked into vibeHome/skills and reconciled from a per-agent state file: removed when they leave the catalog, repointed when their source changes, and never overwritten when a user-owned entry occupies the name. Leave vibeHome unset for a dedicated per-agent home.`;
