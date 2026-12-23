import type { AdapterExecutionContext, AdapterExecutionResult } from "@paperclipai/adapter-utils";
import { asString } from "@paperclipai/adapter-utils/server-utils";
import { execute as executeCli } from "./execute.js";

/**
 * The CLI engine unless the agent explicitly opts into the experimental ACP
 * engine, which is loaded only then so CLI agents never load the shared engine.
 */
export async function execute(ctx: AdapterExecutionContext): Promise<AdapterExecutionResult> {
  if (asString(ctx.config.executionEngine, "cli") !== "acp-experimental") return executeCli(ctx);
  return (await import("./acp/execute.js")).executeAcp(ctx);
}
