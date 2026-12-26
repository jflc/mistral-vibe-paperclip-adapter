import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import {
  asBoolean,
  asNumber,
  asString,
  asStringArray,
  parseObject,
  resolvePaperclipInstanceRootForAdapter,
} from "@paperclipai/adapter-utils/server-utils";

/**
 * What an id may look like to become a directory name of a default home. Kept
 * apart from the skill-name pattern: relaxing that one must not widen the path
 * segments a home can be built from.
 */
export const SAFE_PATH_SEGMENT = /^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/;

export const APPROVAL_POLICIES = ["ask", "accept-edits", "smart-approve", "auto-approve"] as const;
export type ApprovalPolicy = (typeof APPROVAL_POLICIES)[number];

export const EXECUTION_ENGINES = ["cli", "acp-experimental"] as const;
export type ExecutionEngine = (typeof EXECUTION_ENGINES)[number];

export interface VibeAdapterConfig {
  /** "cli" (default) runs `vibe --prompt`; "acp-experimental" is the opt-in prototype (src/server/acp). */
  executionEngine: ExecutionEngine;
  cwd: string;
  command: string;
  /**
   * The Vibe home for CLI runs, readiness diagnostics and skill management.
   * Empty only when `readConfig` is given no scope and no home is configured
   * (environment tests without an agent id); run paths always have a scope.
   */
  vibeHome: string;
  /** True when `vibeHome` is the agent's resolved default home, not a configured path. */
  dedicatedHome: boolean;
  model: string;
  agent: string;
  thinking: string;
  approvalPolicy: ApprovalPolicy;
  promptTemplate: string;
  timeoutSec: number;
  graceSec: number;
  maxTurns: number;
  maxPrice: number | null;
  maxTokens: number | null;
  enabledTools: string[];
  disabledTools: string[];
  env: Record<string, string>;
  trustWorkspace: boolean;
}

function expandHome(value: string): string {
  if (value === "~") return os.homedir();
  if (value.startsWith("~/")) return path.resolve(os.homedir(), value.slice(2));
  return path.resolve(value);
}

function optionalPositiveNumber(value: unknown, field: string): number | null {
  if (value === undefined || value === null || value === "") return null;
  const parsed = asNumber(value, Number.NaN);
  if (!Number.isFinite(parsed) || parsed <= 0) {
    throw new Error(`${field} must be a positive number`);
  }
  return parsed;
}

function boundedNumber(value: unknown, fallback: number, field: string, minimum: number, maximum: number): number {
  const parsed = asNumber(value, fallback);
  if (!Number.isFinite(parsed) || parsed < minimum || parsed > maximum) {
    throw new Error(`${field} must be between ${minimum} and ${maximum}`);
  }
  return Math.floor(parsed);
}

function readEnv(value: unknown): Record<string, string> {
  const input = parseObject(value);
  const output: Record<string, string> = {};
  for (const [key, entry] of Object.entries(input)) {
    if (!/^[A-Za-z_][A-Za-z0-9_]*$/.test(key)) {
      throw new Error(`Invalid environment variable name: ${key}`);
    }
    if (key === "VIBE_HOME") {
      throw new Error("Set vibeHome instead of env.VIBE_HOME");
    }
    if (typeof entry !== "string") {
      throw new Error(`Environment variable ${key} must be a string`);
    }
    output[key] = entry;
  }
  return output;
}

/** The agent a Vibe home belongs to. */
export interface VibeHomeScope {
  companyId: string;
  agentId: string;
}

function homeSegment(label: string, value: string): string {
  // `test` coerces, so a missing id would otherwise become the directory "undefined".
  if (typeof value !== "string" || !SAFE_PATH_SEGMENT.test(value)) {
    throw new Error(
      `Cannot resolve a dedicated Vibe home: ${label} is not a safe directory name. Set vibeHome explicitly.`,
    );
  }
  return value;
}

/**
 * The dedicated default home of an agent, outside any shared Vibe home:
 * `<paperclip instance>/vibe-homes/<companyId>/<agentId>`. Ids are used
 * verbatim and must be safe single path segments, so distinct agents get
 * distinct paths and an id can never traverse out of the directory.
 */
export function defaultVibeHome(scope: VibeHomeScope): string {
  const company = homeSegment("companyId", scope.companyId);
  const agent = homeSegment("agentId", scope.agentId);
  return path.join(resolvePaperclipInstanceRootForAdapter(), "vibe-homes", company, agent);
}

type DedicatedHomeConfig = Pick<VibeAdapterConfig, "vibeHome" | "dedicatedHome">;

function homeError(home: string, reason: string): Error {
  return new Error(`Cannot use the dedicated Vibe home ${home}: ${reason}. Set vibeHome explicitly to use another directory.`);
}

/**
 * Walks `vibe-homes/<companyId>/<agentId>` below the Paperclip instance root
 * one component at a time and rejects anything that is not a plain directory
 * owned by this user. A symlink there would alias this agent's home onto
 * another agent's, or onto a shared home, so its credentials, sessions and
 * skill links would be shared; a directory owned by someone else lets that user
 * read them or swap what the agent runs with. Missing components are created
 * `0700` when `create` is set, otherwise the walk ends there. With `create`, a
 * parent that group or others can write to is tightened, since they could
 * rename the agent's directory after this check. The instance root itself may
 * be a symlink (a mount) and is not inspected.
 */
async function walkDedicatedHome(home: string, create: boolean): Promise<void> {
  // The root is resolved again here, so a home computed under another root must not walk out of this one.
  const root = resolvePaperclipInstanceRootForAdapter();
  const relative = path.relative(root, home);
  const segments = relative.split(path.sep);
  if (path.isAbsolute(relative) || segments.length !== 3 || segments.includes("..")) {
    throw homeError(home, `it is not inside the Paperclip instance directory ${root}`);
  }
  if (create) {
    await fs.mkdir(root, { recursive: true }).catch((error: NodeJS.ErrnoException) => {
      throw homeError(home, `${root} cannot be created (${error.code ?? error.message})`);
    });
  }
  const uid = typeof process.getuid === "function" ? process.getuid() : null;
  const inspect = (target: string) =>
    fs.lstat(target).catch((error: NodeJS.ErrnoException) => {
      if (error.code === "ENOENT") return null;
      throw homeError(home, `${target} cannot be inspected (${error.code ?? error.message})`);
    });
  let current = root;
  for (const [index, segment] of segments.entries()) {
    current = path.join(current, segment);
    let info = await inspect(current);
    if (!info) {
      if (!create) return;
      await fs.mkdir(current, { mode: 0o700 }).catch((error: NodeJS.ErrnoException) => {
        if (error.code !== "EEXIST") throw homeError(home, `${current} cannot be created (${error.code ?? error.message})`);
      });
      info = await inspect(current);
      if (!info) throw homeError(home, `${current} disappeared while it was being created`);
    }
    if (!info.isDirectory()) {
      throw homeError(home, `${current} is ${info.isSymbolicLink() ? "a symbolic link" : "not a directory"}, which could share another home`);
    }
    if (uid === null) continue;
    if (info.uid !== uid) throw homeError(home, `${current} is owned by another user (uid ${info.uid})`);
    // The home itself is made private by the caller; only its parents are handled here.
    if (create && index < segments.length - 1 && (info.mode & 0o022) !== 0) {
      await fs.chmod(current, info.mode & 0o7777 & ~0o022).catch((error: NodeJS.ErrnoException) => {
        throw homeError(home, `${current} is writable by other users and cannot be made private (${error.code ?? error.message})`);
      });
      const tightened = await inspect(current);
      if (!tightened || (tightened.mode & 0o022) !== 0) {
        throw homeError(home, `${current} is writable by other users and stayed that way after chmod`);
      }
    }
  }
}

/** Rejects an aliased default home without creating or changing anything. */
export async function checkDedicatedVibeHome(config: DedicatedHomeConfig): Promise<void> {
  if (config.dedicatedHome) await walkDedicatedHome(config.vibeHome, false);
}

/**
 * Creates the agent's default home, private to its owner: it holds credentials
 * and session journals. A directory that already exists (a skill sync or
 * `vibe --setup` can create it first, with the process umask) is tightened too,
 * and a home that cannot be made private, or that another user owns, is an
 * error, never silently shared. An explicitly configured home is never touched.
 * Returns whether the config names a dedicated home.
 */
export async function ensureDedicatedVibeHome(config: DedicatedHomeConfig): Promise<boolean> {
  if (!config.dedicatedHome) return false;
  // Validate every existing component before changing any of them, so a rejected
  // home never alters the permissions of directories shared with other agents.
  await checkDedicatedVibeHome(config);
  await walkDedicatedHome(config.vibeHome, true);
  if (process.platform === "win32") return true;
  const isPrivate = async () => ((await fs.stat(config.vibeHome)).mode & 0o077) === 0;
  if (!(await isPrivate())) {
    await fs.chmod(config.vibeHome, 0o700).catch((error: NodeJS.ErrnoException) => {
      throw homeError(config.vibeHome, `it is accessible to other users and cannot be made private (${error.code ?? error.message})`);
    });
    if (!(await isPrivate())) throw homeError(config.vibeHome, "it is accessible to other users and stayed that way after chmod 0700");
  }
  return true;
}

/**
 * `scope` is null only where the agent is unknown (environment tests); an
 * unset `vibeHome` then yields an empty `config.vibeHome` instead of a guess.
 */
export function readConfig(value: Record<string, unknown>, scope: VibeHomeScope | null): VibeAdapterConfig {
  const cwd = asString(value.cwd, "").trim();
  if (!cwd) throw new Error("cwd is required");
  const approvalPolicy = asString(value.approvalPolicy, "accept-edits") as ApprovalPolicy;
  if (!APPROVAL_POLICIES.includes(approvalPolicy)) {
    throw new Error(`approvalPolicy must be one of: ${APPROVAL_POLICIES.join(", ")}`);
  }
  const executionEngine = asString(value.executionEngine, "cli") as ExecutionEngine;
  if (!EXECUTION_ENGINES.includes(executionEngine)) {
    throw new Error(`executionEngine must be one of: ${EXECUTION_ENGINES.join(", ")}`);
  }
  const explicitHome = asString(value.vibeHome, "").trim();
  return {
    executionEngine,
    cwd: expandHome(cwd),
    command: asString(value.command, "vibe").trim() || "vibe",
    vibeHome: explicitHome ? expandHome(explicitHome) : scope ? defaultVibeHome(scope) : "",
    dedicatedHome: !explicitHome && scope !== null,
    model: asString(value.model, "").trim(),
    agent: asString(value.agent, "").trim(),
    thinking: asString(value.thinking, "").trim(),
    approvalPolicy,
    promptTemplate: asString(value.promptTemplate, ""),
    timeoutSec: boundedNumber(value.timeoutSec, 1800, "timeoutSec", 1, 86400),
    graceSec: boundedNumber(value.graceSec, 10, "graceSec", 0, 300),
    maxTurns: boundedNumber(value.maxTurns, 30, "maxTurns", 1, 1000),
    maxPrice: optionalPositiveNumber(value.maxPrice, "maxPrice"),
    maxTokens: optionalPositiveNumber(value.maxTokens, "maxTokens"),
    enabledTools: asStringArray(value.enabledTools).map((entry) => entry.trim()).filter(Boolean),
    disabledTools: asStringArray(value.disabledTools).map((entry) => entry.trim()).filter(Boolean),
    env: readEnv(value.env),
    trustWorkspace: asBoolean(value.trustWorkspace, true),
  };
}
