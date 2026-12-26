import type { AdapterConfigSchema, ServerAdapterModule } from "@paperclipai/adapter-utils";
import { agentConfigurationDoc, models, type } from "../metadata.js";
import { execute } from "./dispatch.js";
import { sessionCodec } from "./session.js";
import { listSkills, syncSkills } from "./skills.js";
import { testEnvironment } from "./test.js";

export { execute } from "./dispatch.js";
export { parseVibeExport, parseVibeStreamingOutput } from "./parse.js";
export { sessionCodec } from "./session.js";
export { listSkills, syncSkills } from "./skills.js";
export { testEnvironment } from "./test.js";

const configSchema: AdapterConfigSchema = {
  fields: [
    { key: "cwd", label: "Working directory", type: "text", required: true, hint: "Absolute path to the dedicated automation workspace." },
    {
      key: "executionEngine",
      label: "Execution engine",
      type: "select",
      default: "cli",
      hint: "Experimental: \"acp-experimental\" runs vibe-acp through Paperclip's shared ACP engine. See docs/acp-prototype.md for what it does not support yet.",
      options: [
        { label: "Vibe CLI", value: "cli" },
        { label: "ACP (experimental)", value: "acp-experimental" },
      ],
    },
    { key: "command", label: "Vibe executable", type: "text", default: "vibe" },
    { key: "acpCommand", label: "vibe-acp executable (ACP engine)", type: "text", default: "vibe-acp" },
    { key: "vibeHome", label: "Vibe home", type: "text", hint: "Leave empty for a dedicated per-agent home under the Paperclip instance (vibe-homes/<companyId>/<agentId>). Set a path only to use an existing home, for example ~/.vibe." },
    { key: "model", label: "Model alias", type: "text", hint: "Leave empty to use Vibe's active model." },
    { key: "agent", label: "Agent profile", type: "text" },
    { key: "thinking", label: "Thinking level", type: "text", hint: "For example: low or high." },
    {
      key: "approvalPolicy",
      label: "Approval policy",
      type: "select",
      default: "accept-edits",
      options: [
        { label: "Ask", value: "ask" },
        { label: "Accept edits", value: "accept-edits" },
        { label: "Smart approve", value: "smart-approve" },
        { label: "Auto approve (dangerous)", value: "auto-approve" },
      ],
    },
    { key: "promptTemplate", label: "Prompt template", type: "textarea", hint: "Leave empty for Paperclip's standard wake prompt and agent contract." },
    { key: "timeoutSec", label: "Timeout (seconds)", type: "number", default: 1800 },
    { key: "graceSec", label: "Cleanup grace (seconds)", type: "number", default: 10 },
    { key: "maxTurns", label: "Maximum turns", type: "number", default: 30 },
    { key: "maxPrice", label: "Maximum price (USD)", type: "number" },
    { key: "maxTokens", label: "Maximum tokens", type: "number" },
    { key: "trustWorkspace", label: "Trust workspace for this invocation", type: "toggle", default: true },
  ],
};

export function createServerAdapter(): ServerAdapterModule {
  return {
    type,
    execute,
    testEnvironment,
    sessionCodec,
    listSkills,
    syncSkills,
    supportsLocalAgentJwt: true,
    // The reconciler links the skill sources Paperclip lists, so they must exist on disk.
    requiresMaterializedRuntimeSkills: true,
    models,
    agentConfigurationDoc,
    getConfigSchema: () => configSchema,
  };
}
