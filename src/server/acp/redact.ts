import { redactDiagnosticText } from "@paperclipai/adapter-utils";
import type { AdapterExecutionContext } from "@paperclipai/adapter-utils";
import { observabilitySecretValues } from "@paperclipai/adapter-utils/agent-observability";
import { redactEnvForLogs } from "@paperclipai/adapter-utils/server-utils";
import type { VibeAdapterConfig } from "../config.js";

/** Removes credentials from text. `longest` is the length of the longest credential it knows, which bounds what a stream must hold back. */
export type Redactor = ((text: string) => string) & {
  longest: number;
  /** Only the exact secret values, none of the shared patterns: for text that is still being assembled. */
  exact: (text: string) => string;
};

/**
 * Credentials the host hands the run besides its config: the run token and the
 * agent's identity key (the engine puts both into the agent's environment) and
 * the exporter credentials of a company's observability.
 */
export function hostSecrets(ctx: Pick<AdapterExecutionContext, "authToken" | "agentIdentity" | "observability">): string[] {
  return [
    ...(ctx.authToken ? [ctx.authToken] : []),
    ...(ctx.agentIdentity?.privateKeyPem ? [ctx.agentIdentity.privateKeyPem] : []),
    ...observabilitySecretValues(ctx.observability),
  ];
}

/**
 * Credentials this run holds besides the MCP tokens: the host's (`hostSecrets`)
 * and the env values the CLI engine's own log redaction treats as secret.
 */
export function secretValues(host: readonly string[], config: Pick<VibeAdapterConfig, "env">): string[] {
  const shown = redactEnvForLogs(config.env);
  const configured = Object.entries(config.env).filter(([key, value]) => shown[key] !== value).map(([, value]) => value);
  return [...host, ...configured, ...Object.values(config.env).flatMap(urlPassword)];
}

/**
 * The password inside `scheme://user:password@host`, which no key name gives
 * away: as it is written in the URL (percent-encoded, which is how a log line
 * shows it) and, when it decodes, as the plain value.
 */
function urlPassword(value: string): string[] {
  try {
    const encoded = new URL(value).password;
    if (!encoded) return [];
    try {
      const decoded = decodeURIComponent(encoded);
      return decoded === encoded ? [encoded] : [encoded, decoded];
    } catch {
      return [encoded];
    }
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
  const exact = (text: string) => values.reduce((acc, value) => acc.split(value).join("[redacted]"), text);
  const redact = (text: string) => redactDiagnosticText(exact(text));
  // A stream that holds text back needs to know how much of a credential can still be pending.
  return Object.assign(redact, { longest: values[0]?.length ?? 0, exact });
}


type Log = (stream: "stdout" | "stderr", chunk: string) => Promise<void>;

interface Delta {
  fields: Record<string, unknown>;
  held: string;
}

/** How the engine's `acpx.status` lines begin (it writes `JSON.stringify({ type: ... })`). */
const STATUS_LINE = '{"type":"acpx.status"';

/**
 * Redacts what goes to the host's log. The engine writes each piece of model
 * output as its own JSON line, so a credential the model spells out in two
 * pieces is in neither line. The last `longest - 1` characters of each output
 * channel are therefore held back until the next piece or another log line
 * (which keeps the order) shows they do not start a credential; `flush` writes
 * what is left when the run ends. A status line (usage, context size) is no
 * such sign, since it says nothing about the text going on: it is written
 * ahead of the held tail instead of releasing it.
 */
export function redactedLog(log: Log, redact: Redactor): { log: Log; flush: () => Promise<void> } {
  const deltas = new Map<string, Delta>();
  const keepLength = Math.max(0, redact.longest - 1);
  const line = (fields: Record<string, unknown>, text: string) => log("stdout", `${JSON.stringify({ ...fields, text })}\n`);

  const flush = async (except?: string) => {
    for (const [channel, delta] of [...deltas]) {
      if (channel === except) continue;
      deltas.delete(channel);
      if (delta.held) await line(delta.fields, redact(delta.held));
    }
  };

  return {
    flush: () => flush(),
    log: async (stream, chunk) => {
      const delta = stream === "stdout" ? parseDelta(chunk) : null;
      if (!delta) {
        if (stream === "stdout" && chunk.startsWith(STATUS_LINE)) return log(stream, redact(chunk));
        await flush();
        return log(stream, redact(chunk));
      }
      const channel = String(delta.fields.channel);
      await flush(channel);
      // Held text stays raw. A pattern such as `token=` would mask the start of a credential that the next piece completes, and exact matching could then no longer find it.
      const raw = redact.exact((deltas.get(channel)?.held ?? "") + delta.text);
      const keep = Math.min(raw.length, keepLength);
      deltas.set(channel, { fields: delta.fields, held: raw.slice(raw.length - keep) });
      const out = redact(raw.slice(0, raw.length - keep));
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
