import type { AdapterExecutionTarget } from "@paperclipai/adapter-utils/execution-target";

export class UnsupportedExecutionTargetError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "UnsupportedExecutionTargetError";
  }
}

export function unsupportedExecutionTargetMessage(
  target: AdapterExecutionTarget | null | undefined,
  legacyRemoteExecution?: Record<string, unknown> | null,
): string | null {
  if (target && target.kind !== "local") {
    return `Unsupported execution target "${target.kind}" (transport: ${target.transport}, remoteCwd: ${target.remoteCwd}): this adapter only runs Vibe on the Paperclip host. Use a local execution target.`;
  }
  if (legacyRemoteExecution) {
    return "Unsupported legacy remote execution transport: this adapter only runs Vibe on the Paperclip host. Use a local execution target.";
  }
  return null;
}
