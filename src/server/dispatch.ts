import type { AdapterExecutionContext, AdapterExecutionResult } from "@paperclipai/adapter-utils";
import { asString } from "@paperclipai/adapter-utils/server-utils";
import { errorMessage } from "./skill-state.js";
import { execute as executeCli } from "./execute.js";

/**
 * The CLI engine unless the agent explicitly opts into the experimental ACP
 * engine, which is loaded only then so CLI agents never load the shared engine.
 */
export async function execute(ctx: AdapterExecutionContext): Promise<AdapterExecutionResult> {
  if (asString(ctx.config.executionEngine, "cli") !== "acp-experimental") return executeCli(ctx);
  let executeAcp: typeof import("./acp/execute.js").executeAcp;
  try {
    ({ executeAcp } = await import("./acp/execute.js"));
  } catch (error) {
    // As the CLI engine's execute does: a run that cannot start is a result, not a rejection.
    return {
      exitCode: null,
      signal: null,
      timedOut: false,
      errorMessage: `The experimental ACP engine could not be loaded: ${errorMessage(error)}`,
      errorCode: "vibe_adapter_setup_error",
      errorFamily: "configuration",
      clearSession: false,
    };
  }
  return executeAcp(ctx);
}
