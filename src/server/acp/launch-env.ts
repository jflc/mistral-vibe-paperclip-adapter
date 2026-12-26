import type { AdapterRuntimeMcpServer } from "@paperclipai/adapter-utils";

export interface VibeLaunchSettings {
  enabledTools: readonly string[];
  disabledTools: readonly string[];
  mcpServers: readonly AdapterRuntimeMcpServer[];
}

/**
 * Vibe reads `VIBE_*` variables as a config layer, so everything run-specific
 * travels in the process environment and nothing is written to the home:
 * - titles off: Vibe's utility title request is not wanted in automation, and
 *   session logging stays on;
 * - tool filters;
 * - MCP servers whose bearer token Vibe reads from a variable (`api_key_env`),
 *   so the token itself is never in Vibe's config, on disk or in the layer.
 * Returns the environment and the secret values, for redaction.
 */
export function buildVibeLaunchEnv(settings: VibeLaunchSettings): { env: Record<string, string>; secrets: string[] } {
  const env: Record<string, string> = { VIBE_SESSION_LOGGING__GENERATE_TITLES: "false" };
  const secrets: string[] = [];
  if (settings.enabledTools.length > 0) env.VIBE_ENABLED_TOOLS = JSON.stringify(settings.enabledTools);
  if (settings.disabledTools.length > 0) env.VIBE_DISABLED_TOOLS = JSON.stringify(settings.disabledTools);
  if (settings.mcpServers.length > 0) {
    env.VIBE_MCP_SERVERS = JSON.stringify(settings.mcpServers.map((server, index) => {
      const variable = `PAPERCLIP_MCP_TOKEN_${index}`;
      env[variable] = server.token;
      secrets.push(server.token);
      return {
        name: server.name,
        transport: "streamable-http",
        url: server.url,
        auth: { type: "static", api_key_env: variable },
      };
    }));
  }
  return { env, secrets };
}
