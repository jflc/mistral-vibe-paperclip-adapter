import type { UsageSummary } from "@paperclipai/adapter-utils";

type UnknownRecord = Record<string, unknown>;

export interface VibeStreamParseResult {
  messages: UnknownRecord[];
  summary: string | null;
  invalidLines: string[];
}

export interface VibeExportMetadata {
  sessionId: string;
  usage: UsageSummary | null;
  costUsd: number | null;
  model: string | null;
  provider: string | null;
  vibeVersion: string | null;
  stopReason: string | null;
  outcome: string | null;
  warnings: string[];
  /** Vibe's own record that the run ended before it opened a session. */
  didNotStart: boolean;
}

export function asRecord(value: unknown): UnknownRecord | null {
  return value !== null && typeof value === "object" && !Array.isArray(value) ? value as UnknownRecord : null;
}

function contentText(value: unknown): string {
  if (typeof value === "string") return value;
  if (Array.isArray(value)) {
    return value.map((part) => {
      if (typeof part === "string") return part;
      const record = asRecord(part);
      return record && typeof record.text === "string" ? record.text : "";
    }).filter(Boolean).join("\n");
  }
  const record = asRecord(value);
  return record && typeof record.text === "string" ? record.text : "";
}

export function parseVibeStreamingOutput(stdout: string): VibeStreamParseResult {
  const messages: UnknownRecord[] = [];
  const invalidLines: string[] = [];
  for (const line of stdout.split(/\r?\n/)) {
    const trimmed = line.trim();
    if (!trimmed) continue;
    try {
      const parsed = asRecord(JSON.parse(trimmed));
      if (parsed) messages.push(parsed);
      else invalidLines.push(trimmed.slice(0, 500));
    } catch {
      invalidLines.push(trimmed.slice(0, 500));
    }
  }
  let summary: string | null = null;
  for (let index = messages.length - 1; index >= 0; index -= 1) {
    const message = messages[index];
    if (message?.role !== "assistant") continue;
    const text = contentText(message.content).trim();
    if (text) {
      summary = text;
      break;
    }
  }
  return { messages, summary, invalidLines: invalidLines.slice(0, 20) };
}

function valueAtPath(root: UnknownRecord, path: readonly string[]): unknown {
  let current: unknown = root;
  for (const segment of path) {
    const record = asRecord(current);
    if (!record) return undefined;
    current = record[segment];
  }
  return current;
}

function firstNumber(root: UnknownRecord, paths: readonly (readonly string[])[]): number | null {
  for (const path of paths) {
    const value = valueAtPath(root, path);
    if (typeof value === "number" && Number.isFinite(value) && value >= 0) return value;
  }
  return null;
}

function firstString(root: UnknownRecord, paths: readonly (readonly string[])[]): string | null {
  for (const path of paths) {
    const value = valueAtPath(root, path);
    if (typeof value === "string" && value.trim()) return value.trim();
  }
  return null;
}

/**
 * A run Vibe could not start as asked (a missing session, a missing key)
 * still writes export.json, with `session_id`, `usage` and `steps` all null.
 * The keys must be present: an export that merely omits them proves nothing.
 */
function didNotStart(root: UnknownRecord): boolean {
  return (root.outcome === "usage_error" || root.outcome === "config_error")
    && root.session_id === null
    && root.usage === null
    && root.steps === null;
}

function readUsage(root: UnknownRecord): UsageSummary | null {
  const inputPaths = [
    ["usage", "inputTokens"], ["usage", "input_tokens"], ["usage", "prompt_tokens"],
    ["token_usage", "inputTokens"], ["token_usage", "input_tokens"], ["token_usage", "prompt_tokens"],
    ["tokenUsage", "inputTokens"], ["tokenUsage", "input_tokens"], ["tokenUsage", "prompt_tokens"],
    ["run", "usage", "inputTokens"], ["run", "usage", "input_tokens"], ["run", "usage", "prompt_tokens"],
  ] as const;
  const outputPaths = [
    ["usage", "outputTokens"], ["usage", "output_tokens"], ["usage", "completion_tokens"],
    ["token_usage", "outputTokens"], ["token_usage", "output_tokens"], ["token_usage", "completion_tokens"],
    ["tokenUsage", "outputTokens"], ["tokenUsage", "output_tokens"], ["tokenUsage", "completion_tokens"],
    ["run", "usage", "outputTokens"], ["run", "usage", "output_tokens"], ["run", "usage", "completion_tokens"],
  ] as const;
  const cachedPaths = [
    ["usage", "cachedInputTokens"], ["usage", "cached_input_tokens"], ["usage", "cached_tokens"],
    ["token_usage", "cachedInputTokens"], ["token_usage", "cached_input_tokens"], ["token_usage", "cached_tokens"],
    ["tokenUsage", "cachedInputTokens"], ["tokenUsage", "cached_input_tokens"], ["tokenUsage", "cached_tokens"],
  ] as const;
  const inputTokens = firstNumber(root, inputPaths);
  const outputTokens = firstNumber(root, outputPaths);
  if (inputTokens === null || outputTokens === null) return null;
  return {
    inputTokens,
    outputTokens,
    cachedInputTokens: firstNumber(root, cachedPaths) ?? 0,
  };
}

export function parseVibeExport(raw: unknown, fallbackSessionId: string): VibeExportMetadata | null {
  const root = asRecord(raw);
  if (!root) return null;
  const warningsValue = root.warnings;
  const warnings = Array.isArray(warningsValue)
    ? warningsValue.filter((entry): entry is string => typeof entry === "string").slice(0, 20).map((entry) => entry.slice(0, 2000))
    : [];
  return {
    sessionId: firstString(root, [["session_id"], ["sessionId"], ["session", "id"], ["run", "session_id"]]) ?? fallbackSessionId,
    usage: readUsage(root),
    costUsd: firstNumber(root, [["costUsd"], ["cost_usd"], ["cost", "usd"], ["cost", "amount"], ["cost"], ["run", "costUsd"], ["run", "cost_usd"]]),
    model: firstString(root, [["model"], ["model_id"], ["active_model"], ["config", "active_model"], ["effective_config", "active_model"], ["run", "model"]]),
    provider: firstString(root, [["provider"], ["provider_id"], ["config", "provider"], ["run", "provider"]]),
    vibeVersion: firstString(root, [["vibe_version"], ["vibeVersion"], ["version"]]),
    stopReason: firstString(root, [["stop_reason"], ["stopReason"], ["outcome", "stop_reason"], ["run", "stop_reason"]]),
    outcome: firstString(root, [["outcome"], ["outcome", "status"], ["status"], ["run", "outcome"]]),
    warnings,
    didNotStart: didNotStart(root),
  };
}
