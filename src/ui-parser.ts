import type { TranscriptEntry } from "@paperclipai/adapter-utils";

// Transcript parser for the lines the shared ACP engine writes (`acpx.*` JSON).
// A copy of `@paperclipai/adapter-utils/acpx-engine/ui` (MIT): this file is
// served to the browser as the single file `dist/ui-parser.js`, and `tsc` does
// not bundle, so any import would be left for the browser to resolve. It lives
// here so that file stays self-contained. test/acp-contract.test.ts compares it with the package on every
// event type, so drift fails the build.

function parseJson(line: string): Record<string, unknown> | null {
  try {
    const parsed = JSON.parse(line);
    if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed))
      return null;
    return parsed as Record<string, unknown>;
  }
  catch {
    return null;
  }
}
function asString(value: unknown, fallback = ""): string {
  return typeof value === "string" ? value : fallback;
}
function asNumber(value: unknown, fallback = 0): number {
  return typeof value === "number" && Number.isFinite(value) ? value : fallback;
}
function stringify(value: unknown): string {
  if (typeof value === "string")
    return value;
  if (value === null || value === undefined)
    return "";
  try {
    return JSON.stringify(value, null, 2);
  }
  catch {
    return String(value);
  }
}
function pickToolUseId(parsed: Record<string, unknown>): string {
  return (asString(parsed.toolCallId) ||
    asString(parsed.toolUseId) ||
    asString(parsed.id));
}
function asRecord(value: unknown): Record<string, unknown> | null {
  if (typeof value !== "object" || value === null || Array.isArray(value))
    return null;
  return value as Record<string, unknown>;
}
function statusText(parsed: Record<string, unknown>): string {
  const text = asString(parsed.text).trim();
  const tag = asString(parsed.tag).trim();
  const used = asNumber(parsed.used, -1);
  const size = asNumber(parsed.size, -1);
  const parts: string[] = [];
  if (text)
    parts.push(text);
  if (tag && !text)
    parts.push(tag);
  if (used >= 0 && size > 0)
    parts.push(`(${used}/${size} ctx)`);
  return parts.join(" ") || tag || "status";
}
export function parseAcpxStdoutLine(line: string, ts: string): TranscriptEntry[] {
  const parsed = parseJson(line);
  if (!parsed)
    return [{ kind: "stdout", ts, text: line }];
  const type = asString(parsed.type);
  if (type === "acpx.session") {
    const agent = asString(parsed.agent, "acpx");
    const mode = asString(parsed.mode);
    const permissionMode = asString(parsed.permissionMode);
    const tail = [mode, permissionMode].filter(Boolean).join(" / ");
    return [{
        kind: "init",
        ts,
        model: tail ? `${agent} (${tail})` : agent,
        sessionId: asString(parsed.acpSessionId) ||
          asString(parsed.sessionId) ||
          asString(parsed.runtimeSessionName),
      }];
  }
  if (type === "acpx.text_delta") {
    const text = asString(parsed.text);
    if (!text)
      return [];
    const channel = asString(parsed.channel) || asString(parsed.stream);
    return [{
        kind: channel === "thought" || channel === "thinking" ? "thinking" : "assistant",
        ts,
        text,
        delta: true,
      }];
  }
  if (type === "acpx.tool_call") {
    const status = asString(parsed.status);
    const text = asString(parsed.text);
    const name = asString(parsed.name, "acp_tool");
    const toolUseId = pickToolUseId(parsed);
    const parsedInput = parsed.input;
    const input = (() => {
      if (parsedInput === undefined) {
        return text || status ? { ...(text ? { text } : {}), ...(status ? { status } : {}) } : {};
      }
      const inputRecord = asRecord(parsedInput);
      if (!inputRecord)
        return parsedInput;
      return {
        ...inputRecord,
        ...(status && inputRecord.status === undefined ? { status } : {}),
        ...(text && inputRecord.text === undefined ? { text } : {}),
      };
    })();
    const entries: TranscriptEntry[] = [
      {
        kind: "tool_call",
        ts,
        name,
        toolUseId: toolUseId || undefined,
        input,
      },
    ];
    if (status === "completed" || status === "failed" || status === "cancelled") {
      entries.push({
        kind: "tool_result",
        ts,
        toolUseId: toolUseId || name,
        toolName: name,
        content: text || status,
        isError: status !== "completed",
      });
    }
    return entries;
  }
  if (type === "acpx.tool_result") {
    return [{
        kind: "tool_result",
        ts,
        toolUseId: pickToolUseId(parsed) || asString(parsed.name, "acp_tool"),
        toolName: asString(parsed.name) || undefined,
        content: stringify(parsed.content ?? parsed.output ?? parsed.error),
        isError: parsed.isError === true || parsed.error !== undefined,
      }];
  }
  if (type === "acpx.safety_notice") {
    return [{ kind: "provider_activity", ts, family: "safety", eventType: asString(parsed.eventType),
        status: "informational", title: asString(parsed.title), summary: asString(parsed.summary), payload: {} }];
  }
  if (type === "acpx.status") {
    return [{ kind: "system", ts, text: statusText(parsed) }];
  }
  if (type === "acpx.result") {
    return [{
        kind: "result",
        ts,
        text: asString(parsed.summary, asString(parsed.stopReason, asString(parsed.text))),
        inputTokens: asNumber(parsed.inputTokens),
        outputTokens: asNumber(parsed.outputTokens),
        cachedTokens: asNumber(parsed.cachedTokens),
        costUsd: asNumber(parsed.costUsd),
        subtype: asString(parsed.subtype, asString(parsed.stopReason, "acpx.result")),
        isError: parsed.isError === true,
        errors: Array.isArray(parsed.errors)
          ? parsed.errors.map((error: unknown) => stringify(error)).filter(Boolean)
          : [],
      }];
  }
  if (type === "acpx.error") {
    return [{ kind: "stderr", ts, text: asString(parsed.message, line) }];
  }
  if (type.startsWith("acpx.")) {
    return [{ kind: "system", ts, text: asString(parsed.message, type) }];
  }
  return [{ kind: "stdout", ts, text: line }];
}

function record(value: unknown): Record<string, unknown> | null {
  return value !== null && typeof value === "object" && !Array.isArray(value) ? value as Record<string, unknown> : null;
}

function text(value: unknown): string {
  if (typeof value === "string") return value;
  if (Array.isArray(value)) {
    return value.map((part) => {
      if (typeof part === "string") return part;
      const item = record(part);
      return item && typeof item.text === "string" ? item.text : "";
    }).filter(Boolean).join("\n");
  }
  const item = record(value);
  return item && typeof item.text === "string" ? item.text : "";
}

function toolInput(value: unknown): unknown {
  if (typeof value !== "string" || !value.trim()) return {};
  try {
    return JSON.parse(value);
  } catch {
    return { raw: value };
  }
}

export function createStdoutParser() {
  function parseLine(line: string, ts: string): TranscriptEntry[] {
    if (!line.trim()) return [];
    try {
      const message = record(JSON.parse(line));
      if (!message) return [{ kind: "stdout", ts, text: line }];
      // The experimental ACP engine's lines; CLI lines carry a role instead.
      if (typeof message.type === "string" && message.type.startsWith("acpx.")) return parseAcpxStdoutLine(line, ts);
      const role = message.role;
      if (role === "system") return [];
      if (role === "user") {
        const content = text(message.content);
        return content ? [{ kind: "user", ts, text: content }] : [];
      }
      if (role === "tool") {
        const content = text(message.content);
        const toolUseId = typeof message.tool_call_id === "string" && message.tool_call_id
          ? message.tool_call_id
          : typeof message.name === "string" && message.name ? message.name : "unknown";
        return [{
          kind: "tool_result",
          ts,
          toolUseId,
          toolName: typeof message.name === "string" ? message.name : undefined,
          content,
          isError: message.isError === true || message.is_error === true,
        }];
      }
      if (role !== "assistant") return [{ kind: "stdout", ts, text: line }];
      const entries: TranscriptEntry[] = [];
      const reasoning = text(message.reasoning_content);
      if (reasoning) {
        entries.push({
          kind: "thinking",
          ts,
          text: reasoning,
          itemId: typeof message.reasoning_message_id === "string" ? message.reasoning_message_id : undefined,
        });
      }
      if (Array.isArray(message.tool_calls)) {
        message.tool_calls.forEach((rawCall, index) => {
          const call = record(rawCall);
          if (!call) return;
          const fn = record(call.function);
          const name = fn && typeof fn.name === "string" && fn.name ? fn.name : "unknown";
          const toolUseId = typeof call.id === "string" && call.id
            ? call.id
            : typeof message.message_id === "string" ? `${message.message_id}-${index}` : `tool-${index}`;
          entries.push({ kind: "tool_call", ts, name, input: toolInput(fn?.arguments), toolUseId });
        });
      }
      const content = text(message.content);
      if (content) {
        entries.push({
          kind: "assistant",
          ts,
          text: content,
          itemId: typeof message.message_id === "string" ? message.message_id : undefined,
        });
      }
      return entries.length > 0 ? entries : [{ kind: "stdout", ts, text: line }];
    } catch {
      return [{ kind: "stdout", ts, text: line }];
    }
  }

  function reset(): void {}

  return { parseLine, reset };
}
