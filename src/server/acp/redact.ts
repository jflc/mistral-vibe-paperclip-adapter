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

/** How far past the held window a cut may move back to keep a pattern-matched credential whole. */
const MAX_EXTRA_HOLD = 4096;

/**
 * Where text that is still being assembled can be cut: what lies before the
 * returned length is redacted and written now, the rest stays raw until more
 * text shows how it continues. At least `hold` characters stay raw (room for a
 * known credential that the next piece completes). The cut then moves back to a
 * word boundary until redacting the two parts gives what redacting the whole
 * gives, so that a token, a `Bearer` header or a `key=value` pair that the
 * shared patterns recognize is never cut into parts that none of them
 * recognizes: the written head would end in the credential's start, and the
 * held tail would be written later without it. When no such boundary is within
 * reach the cut stays where `hold` puts it.
 */
export function settledLength(raw: string, hold: number, redact: (text: string) => string): number {
  const limit = raw.length - hold;
  if (limit <= 0) return 0;
  const whole = redact(raw);
  const floor = Math.max(0, limit - MAX_EXTRA_HOLD);
  let cut = limit;
  while (redact(raw.slice(0, cut)) + redact(raw.slice(cut)) !== whole) {
    let boundary = cut - 1;
    while (boundary > floor && !/\s/.test(raw.charAt(boundary - 1))) boundary -= 1;
    if (boundary <= floor) return limit;
    cut = boundary;
  }
  return cut;
}

/**
 * Redacts one log line. The shared patterns work on text, and on a serialized
 * JSON line a quote inside a string is preceded by a backslash that a pattern's
 * value (`Bearer abc\"`) consumes along with the value, which leaves the line
 * unparseable. Such a line is redacted value by value and written again.
 */
export function redactLine(chunk: string, redact: (text: string) => string): string {
  const redacted = redact(chunk);
  if (redacted === chunk || !chunk.startsWith("{")) return redacted;
  const body = chunk.trimEnd();
  let parsed: unknown;
  try {
    parsed = JSON.parse(body);
  } catch {
    return redacted; // Not a JSON line.
  }
  try {
    JSON.parse(redacted);
    return redacted;
  } catch {
    // The patterns cut through an escape.
  }
  return `${JSON.stringify(redactDeep(parsed, redact))}${chunk.slice(body.length)}`;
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
 * channel (more, when a token that the patterns recognize would otherwise be
 * cut) are therefore held back until the next piece or another log line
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
        if (stream === "stdout" && chunk.startsWith(STATUS_LINE)) return log(stream, redactLine(chunk, redact));
        await flush();
        return log(stream, redactLine(chunk, redact));
      }
      const channel = String(delta.fields.channel);
      await flush(channel);
      // Held text stays raw. A pattern such as `token=` would mask the start of a credential that the next piece completes, and exact matching could then no longer find it.
      // The cut keeps a token that the patterns recognize whole on one side of it.
      const raw = redact.exact((deltas.get(channel)?.held ?? "") + delta.text);
      const cut = settledLength(raw, keepLength, redact);
      deltas.set(channel, { fields: delta.fields, held: raw.slice(cut) });
      const out = redact(raw.slice(0, cut));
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
