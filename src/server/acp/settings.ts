import fs from "node:fs/promises";
import path from "node:path";
import { asString, ensurePathInEnv, resolvePaperclipInstanceRootForAdapter } from "@paperclipai/adapter-utils/server-utils";
import { SAFE_PATH_SEGMENT, type VibeAdapterConfig, type VibeHomeScope } from "../config.js";
import { APPROVAL_MODES, type ApprovalMode } from "./guard.js";

const ACP_COMMAND_PATTERN = /^[A-Za-z0-9_./+-]+$/;

/** A bare name (looked up on the agent's PATH) or an absolute path: never a path relative to the workspace. */
function isValidAcpCommand(command: string): boolean {
  if (!ACP_COMMAND_PATTERN.test(command)) return false;
  if (command.includes("/")) return path.isAbsolute(command);
  return !command.startsWith(".");
}

/** Vibe ACP versions the prototype was verified against: 3.2.8 and later 3.2 patches. */
export function isSupportedVibeAcpVersion(version: string): boolean {
  const match = /^3\.2\.(\d+)(?:$|[-+.])/.exec(version);
  return match !== null && Number(match[1]) >= 8;
}

/**
 * The environment the agent command is looked up in: the PATH and HOME the agent is configured with, the host's own only
 * as defaults. A run and the environment test must agree on it, so that a command one of them finds the other finds too.
 */
export function acpLookupEnv(config: Pick<VibeAdapterConfig, "env">): Record<string, string> {
  return ensurePathInEnv({ PATH: process.env.PATH ?? "", HOME: process.env.HOME ?? "", ...config.env }) as Record<string, string>;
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
  const acpCommand = asString(raw.acpCommand, "vibe-acp").trim() || "vibe-acp";
  if (!isValidAcpCommand(acpCommand)) {
    throw new Error("acpCommand must be a command name or an absolute path made only of letters, digits and the characters . _ / + -");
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
    // `test` coerces, and a missing id would otherwise reach `path.join` as a bare TypeError.
    if (typeof id !== "string" || !SAFE_PATH_SEGMENT.test(id)) throw new Error(`Cannot resolve the ACP state directory: ${label} is not a safe directory name`);
  }
  return { ...support, stateDir: path.join(resolvePaperclipInstanceRootForAdapter(), "vibe-acp-state", scope.companyId, scope.agentId) };
}

function stateDirError(stateDir: string, reason: string): Error {
  return new Error(`Cannot use the ACP state directory ${stateDir}: ${reason}`);
}

/**
 * Creates the agent's state directory below the Paperclip instance root, one
 * component at a time, and rejects what could share it with another agent: a
 * symbolic link, a non-directory, or a directory another user owns. It holds
 * session records and the engine's stderr log, so every component is kept
 * private to this user. The instance root itself may be a symlink (a mount)
 * and is not inspected.
 */
export async function ensurePrivateStateDir(stateDir: string): Promise<void> {
  const root = resolvePaperclipInstanceRootForAdapter();
  const relative = path.relative(root, stateDir);
  const segments = relative.split(path.sep);
  if (!relative || path.isAbsolute(relative) || segments.includes("..")) {
    throw stateDirError(stateDir, `it is not inside the Paperclip instance directory ${root}`);
  }
  await fs.mkdir(root, { recursive: true });
  const uid = typeof process.getuid === "function" ? process.getuid() : null;
  const inspect = (target: string) =>
    fs.lstat(target).catch((error: NodeJS.ErrnoException) => {
      if (error.code === "ENOENT") return null;
      throw stateDirError(stateDir, `${target} cannot be inspected (${error.code ?? error.message})`);
    });
  let current = root;
  for (const segment of segments) {
    current = path.join(current, segment);
    let info = await inspect(current);
    if (!info) {
      await fs.mkdir(current, { mode: 0o700 }).catch((error: NodeJS.ErrnoException) => {
        if (error.code !== "EEXIST") throw stateDirError(stateDir, `${current} cannot be created (${error.code ?? error.message})`);
      });
      info = await inspect(current);
      if (!info) throw stateDirError(stateDir, `${current} disappeared while it was being created`);
    }
    if (!info.isDirectory()) {
      throw stateDirError(stateDir, `${current} is ${info.isSymbolicLink() ? "a symbolic link" : "not a directory"}, which could share another agent's state`);
    }
    if (uid === null) continue;
    if (info.uid !== uid) throw stateDirError(stateDir, `${current} is owned by another user (uid ${info.uid})`);
    if ((info.mode & 0o077) !== 0) {
      await fs.chmod(current, 0o700).catch((error: NodeJS.ErrnoException) => {
        throw stateDirError(stateDir, `${current} is accessible to other users and cannot be made private (${error.code ?? error.message})`);
      });
      // A chmod that succeeds can still change nothing (some mounts ignore it), and this directory holds session records and the agent's stderr.
      const tightened = await inspect(current);
      if (!tightened || (tightened.mode & 0o077) !== 0) {
        throw stateDirError(stateDir, `${current} is accessible to other users and stayed that way after chmod 0700`);
      }
    }
  }
}
