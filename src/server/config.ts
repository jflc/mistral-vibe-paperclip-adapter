import os from "node:os";
import path from "node:path";
import { asBoolean, asNumber, asString, asStringArray, parseObject } from "@paperclipai/adapter-utils/server-utils";

export const APPROVAL_POLICIES = ["ask", "accept-edits", "smart-approve", "auto-approve"] as const;
export type ApprovalPolicy = (typeof APPROVAL_POLICIES)[number];

export interface VibeAdapterConfig {
  cwd: string;
  command: string;
  vibeHome: string;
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

export function readConfig(value: Record<string, unknown>): VibeAdapterConfig {
  const cwd = asString(value.cwd, "").trim();
  if (!cwd) throw new Error("cwd is required");
  const approvalPolicy = asString(value.approvalPolicy, "accept-edits") as ApprovalPolicy;
  if (!APPROVAL_POLICIES.includes(approvalPolicy)) {
    throw new Error(`approvalPolicy must be one of: ${APPROVAL_POLICIES.join(", ")}`);
  }
  return {
    cwd: expandHome(cwd),
    command: asString(value.command, "vibe").trim() || "vibe",
    vibeHome: expandHome(asString(value.vibeHome, "~/.vibe").trim() || "~/.vibe"),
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
