import { redactDiagnosticText } from "@paperclipai/adapter-utils";
import { redactEnvForLogs } from "@paperclipai/adapter-utils/server-utils";
import type { VibeAdapterConfig } from "../config.js";

/** Removes credentials from text. `longest` is the length of the longest credential it knows, which bounds what a stream must hold back. */
export type Redactor = ((text: string) => string) & { longest: number };

/**
 * Credentials this run holds besides the MCP tokens: the Paperclip run token
 * and the env values the CLI engine's own log redaction treats as secret.
 */
export function secretValues(authToken: string | undefined, config: Pick<VibeAdapterConfig, "env">): string[] {
  const shown = redactEnvForLogs(config.env);
  const configured = Object.entries(config.env).filter(([key, value]) => shown[key] !== value).map(([, value]) => value);
  return [...(authToken ? [authToken] : []), ...configured, ...Object.values(config.env).flatMap(urlPassword)];
}

/** The password inside `scheme://user:password@host`, which no key name gives away. */
function urlPassword(value: string): string[] {
  try {
    const password = decodeURIComponent(new URL(value).password);
    return password ? [password] : [];
  } catch {
    return [];
  }
}

/** Redacts every string anywhere in a value, nested diagnostics included. */
export function redactDeep<T>(value: T, redact: (text: string) => string): T {
  if (typeof value === "string") return redact(value) as T;
  if (Array.isArray(value)) return value.map((entry) => redactDeep(entry, redact)) as T;
  if (value !== null && typeof value === "object") {
    return Object.fromEntries(Object.entries(value).map(([key, entry]) => [key, redactDeep(entry, redact)])) as T;
  }
  return value;
}

/**
 * The forms a secret takes in output: as it is, JSON-escaped (log lines are
 * JSON, so a value with a quote, backslash or newline appears escaped), and
 * for a multi-line value such as a key, each line on its own (output is
 * redacted line by line, so the whole value never appears in one piece).
 */
function secretForms(secret: string): string[] {
  const lines = secret.split(/\r?\n/).map((line) => line.trim());
  return [secret, JSON.stringify(secret).slice(1, -1), ...(lines.length > 1 ? lines : [])];
}

/**
 * Exact secret values first, longest first so a secret that contains another
 * is replaced whole, then the shared pattern redaction (URL passwords, bearer
 * tokens, `key=value`).
 */
export function redactor(secrets: readonly string[]): Redactor {
  const values = [...new Set(secrets.flatMap(secretForms))].filter((value) => value.length >= 6).sort((a, b) => b.length - a.length);
  const redact = (text: string) => redactDiagnosticText(values.reduce((acc, value) => acc.split(value).join("[redacted]"), text));
  // A stream that holds text back needs to know how much of a credential can still be pending.
  return Object.assign(redact, { longest: values[0]?.length ?? 0 });
}


type Log = (stream: "stdout" | "stderr", chunk: string) => Promise<void>;

interface Delta {
  fields: Record<string, unknown>;
  held: string;
}

/**
 * Redacts what goes to the host's log. The engine writes each piece of model
 * output as its own JSON line, so a credential the model spells out in two
 * pieces is in neither line. The last `longest - 1` characters of each output
 * channel are therefore held back until the next piece or another log line
 * (which keeps the order) shows they do not start a credential; `flush` writes
 * what is left when the run ends.
 */
export function redactedLog(log: Log, redact: Redactor): { log: Log; flush: () => Promise<void> } {
  const deltas = new Map<string, Delta>();
  const keepLength = Math.max(0, redact.longest - 1);
  const line = (fields: Record<string, unknown>, text: string) => log("stdout", `${JSON.stringify({ ...fields, text })}\n`);

  const flush = async (except?: string) => {
    for (const [channel, delta] of [...deltas]) {
      if (channel === except) continue;
      deltas.delete(channel);
      if (delta.held) await line(delta.fields, delta.held);
    }
  };

  return {
    flush: () => flush(),
    log: async (stream, chunk) => {
      const delta = stream === "stdout" ? parseDelta(chunk) : null;
      if (!delta) {
        await flush();
        return log(stream, redact(chunk));
      }
      const channel = String(delta.fields.channel);
      await flush(channel);
      const cleaned = redact((deltas.get(channel)?.held ?? "") + delta.text);
      const keep = Math.min(cleaned.length, keepLength);
      deltas.set(channel, { fields: delta.fields, held: cleaned.slice(cleaned.length - keep) });
      const out = cleaned.slice(0, cleaned.length - keep);
      if (out) await line(delta.fields, out);
    },
  };
}

function parseDelta(chunk: string): { fields: Record<string, unknown>; text: string } | null {
  try {
    const { text, ...fields } = JSON.parse(chunk) as Record<string, unknown>;
    return fields.type === "acpx.text_delta" && typeof text === "string" && chunk.indexOf("\n") === chunk.length - 1 ? { fields, text } : null;
  } catch {
    return null;
  }
}
