import type { TranscriptEntry } from "@paperclipai/adapter-utils";
import { parseAcpxStdoutLine } from "./acp-ui-parser.js";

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
