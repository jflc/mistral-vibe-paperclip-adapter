import type { AdapterExecutionContext } from "@paperclipai/adapter-utils";
import {
  buildPaperclipEnv,
  ensureCommandResolvable,
  ensurePathInEnv,
  isForbiddenConfigEnvKey,
  runChildProcess,
  sanitizeInheritedPaperclipEnv,
} from "@paperclipai/adapter-utils/server-utils";
import type { VibeAdapterConfig } from "./config.js";
import type { SpawnCallback } from "./cancellation.js";

function stringValue(value: unknown): string | null {
  return typeof value === "string" && value.trim() ? value.trim() : null;
}

export function buildEnvironment(ctx: AdapterExecutionContext, config: VibeAdapterConfig): Record<string, string> {
  const inherited = sanitizeInheritedPaperclipEnv(process.env);
  const env: Record<string, string> = {};
  for (const [key, value] of Object.entries(inherited)) {
    if (value !== undefined) env[key] = value;
  }
  for (const [key, value] of Object.entries(config.env)) {
    if (isForbiddenConfigEnvKey(key)) throw new Error(`Environment variable ${key} is managed by Paperclip`);
    env[key] = value;
  }
  Object.assign(env, buildPaperclipEnv(ctx.agent));
  const context = ctx.context;
  const contextValues: Record<string, unknown> = {
    PAPERCLIP_RUN_ID: ctx.runId,
    PAPERCLIP_TASK_ID: context.taskId ?? context.issueId,
    PAPERCLIP_WAKE_REASON: context.wakeReason,
    PAPERCLIP_WAKE_COMMENT_ID: context.wakeCommentId ?? context.commentId,
    PAPERCLIP_APPROVAL_ID: context.approvalId,
    PAPERCLIP_APPROVAL_STATUS: context.approvalStatus,
  };
  for (const [key, value] of Object.entries(contextValues)) {
    const normalized = stringValue(value);
    if (normalized) env[key] = normalized;
  }
  const issueIds = Array.isArray(context.issueIds)
    ? context.issueIds.filter((entry): entry is string => typeof entry === "string").join(",")
    : null;
  if (issueIds) env.PAPERCLIP_LINKED_ISSUE_IDS = issueIds;
  if (ctx.authToken) env.PAPERCLIP_API_KEY = ctx.authToken;
  // Without a resolved home (environment test with an unknown agent) the host
  // process's own VIBE_HOME is not forwarded, so the probes run with Vibe's
  // built-in default home (`~/.vibe`). No run uses that fallback: runs always
  // have a resolved home.
  if (config.vibeHome) env.VIBE_HOME = config.vibeHome;
  else delete env.VIBE_HOME;
  const withPath = ensurePathInEnv(env);
  return Object.fromEntries(Object.entries(withPath).filter((entry): entry is [string, string] => typeof entry[1] === "string"));
}

export function requiredVibeFlags(config: VibeAdapterConfig): string[] {
  const flags = ["--prompt", "--output", "--output-dir", "--session-id", "--resume", "--max-turns", "--approval-policy"];
  if (config.trustWorkspace) flags.push("--trust");
  if (config.model) flags.push("--model");
  if (config.agent) flags.push("--agent");
  if (config.thinking) flags.push("--thinking");
  if (config.maxPrice !== null) flags.push("--max-price");
  if (config.maxTokens !== null) flags.push("--max-tokens");
  if (config.enabledTools.length > 0) flags.push("--enabled-tools");
  if (config.disabledTools.length > 0) flags.push("--disabled-tools");
  return flags;
}

export async function probeVibe(
  command: string,
  args: string[],
  cwd: string,
  env: Record<string, string>,
  runId: string,
  onSpawn?: SpawnCallback,
) {
  return runChildProcess(runId, command, args, {
    cwd,
    env,
    timeoutSec: 15,
    graceSec: 2,
    onLog: async () => {},
    onSpawn,
  });
}

export async function assertVibeSupport(
  config: VibeAdapterConfig,
  env: Record<string, string>,
  runId: string,
  onSpawn?: SpawnCallback,
): Promise<void> {
  await ensureCommandResolvable(config.command, config.cwd, env);
  // The original run ID, so cancellation finds the probe (see cancellation.ts).
  const probe = await probeVibe(config.command, ["--help"], config.cwd, env, runId, onSpawn);
  if (probe.exitCode !== 0) {
    throw new Error(`Vibe --help failed: ${probe.stderr.trim().slice(0, 1000) || `exit code ${probe.exitCode}`}`);
  }
  const missing = requiredVibeFlags(config).filter((flag) => !probe.stdout.includes(flag));
  if (missing.length > 0) {
    throw new Error(`Vibe is too old or does not support required flags: ${missing.join(", ")}. Upgrade Mistral Vibe and rerun the environment test.`);
  }
}

export function buildVibeArgs(config: VibeAdapterConfig, sessionId: string, outputDir: string, resume: boolean): string[] {
  const args = [
    "--prompt",
    "--output", "streaming",
    "--output-dir", outputDir,
    "--max-turns", String(config.maxTurns),
    "--approval-policy", config.approvalPolicy,
  ];
  args.push(...(resume ? ["--resume", sessionId] : ["--session-id", sessionId]));
  if (config.trustWorkspace) args.push("--trust");
  if (config.model) args.push("--model", config.model);
  if (config.agent) args.push("--agent", config.agent);
  if (config.thinking) args.push("--thinking", config.thinking);
  if (config.maxPrice !== null) args.push("--max-price", String(config.maxPrice));
  if (config.maxTokens !== null) args.push("--max-tokens", String(Math.floor(config.maxTokens)));
  for (const tool of config.enabledTools) args.push("--enabled-tools", tool);
  for (const tool of config.disabledTools) args.push("--disabled-tools", tool);
  return args;
}
