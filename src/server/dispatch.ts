import type { AdapterExecutionContext, AdapterExecutionResult } from "@paperclipai/adapter-utils";
import { asString } from "@paperclipai/adapter-utils/server-utils";
import { executeAcp } from "./acp/execute.js";
import { execute as executeCli } from "./execute.js";

/** The CLI engine unless the agent explicitly opts into the experimental ACP engine. */
export function execute(ctx: AdapterExecutionContext): Promise<AdapterExecutionResult> {
  return asString(ctx.config.executionEngine, "cli") === "acp-experimental" ? executeAcp(ctx) : executeCli(ctx);
}
