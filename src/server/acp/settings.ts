import path from "node:path";
import { asString, resolvePaperclipInstanceRootForAdapter } from "@paperclipai/adapter-utils/server-utils";
import { type VibeAdapterConfig, type VibeHomeScope } from "../config.js";
import { APPROVAL_MODES, type ApprovalMode } from "./guard.js";

export const ACP_COMMAND_PATTERN = /^[A-Za-z0-9_./+-]+$/;
const SAFE_ID = /^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/;

/** Vibe ACP versions the prototype was verified against: 3.2.8 and later 3.2 patches. */
export function isSupportedVibeAcpVersion(version: string): boolean {
  const match = /^3\.2\.(\d+)(?:$|[-+.])/.exec(version);
  return match !== null && Number(match[1]) >= 8;
}

export interface AcpSupport {
  acpCommand: string;
  approvalMode: ApprovalMode;
}

export interface AcpSettings extends AcpSupport {
  /** Where the engine keeps its session records for this agent. */
  stateDir: string;
}

/**
 * What the ACP prototype can verify. Everything else fails closed at setup
 * instead of running with a policy the prototype cannot show was applied.
 */
export function checkAcpSupport(config: VibeAdapterConfig, raw: Record<string, unknown>): AcpSupport {
  const acpCommand = asString(raw.acpCommand, "vibe-acp").trim();
  if (!ACP_COMMAND_PATTERN.test(acpCommand)) {
    throw new Error("acpCommand must be a command name or an absolute path without spaces or quotes");
  }
  if (!(APPROVAL_MODES as readonly string[]).includes(config.approvalPolicy)) {
    throw new Error(`approvalPolicy "${config.approvalPolicy}" is not available over ACP (Vibe's ACP sessions support: ${APPROVAL_MODES.join(", ")})`);
  }
  if (config.maxPrice !== null || config.maxTokens !== null) {
    throw new Error("maxPrice and maxTokens are not enforced over ACP: Vibe ACP 3.2.8 rejects max_price and does not enforce max_tokens. Unset them or use the CLI engine.");
  }
  if (config.agent) {
    throw new Error("The Vibe agent profile cannot be applied and verified over ACP yet. Unset agent or use the CLI engine.");
  }
  return { acpCommand, approvalMode: config.approvalPolicy as ApprovalMode };
}

export function readAcpSettings(config: VibeAdapterConfig, raw: Record<string, unknown>, scope: VibeHomeScope): AcpSettings {
  const support = checkAcpSupport(config, raw);
  for (const [label, id] of [["companyId", scope.companyId], ["agentId", scope.agentId]] as const) {
    if (!SAFE_ID.test(id)) throw new Error(`Cannot resolve the ACP state directory: ${label} is not a safe directory name`);
  }
  return { ...support, stateDir: path.join(resolvePaperclipInstanceRootForAdapter(), "vibe-acp-state", scope.companyId, scope.agentId) };
}
