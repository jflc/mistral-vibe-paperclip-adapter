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
  /** How many trailing characters of `text` are the start of a known credential, so that more text could still complete one. */
  pending: (text: string) => number;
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

/** Shorter values are not treated as secrets: replacing them would shred the text around them. */
const MIN_SECRET_LENGTH = 4;

/**
 * Exact secret values first, longest first so a secret that contains another
 * is replaced whole, then the shared pattern redaction (URL passwords, bearer
 * tokens, `key=value`).
 */
export function redactor(secrets: readonly string[]): Redactor {
  const values = [...new Set(secrets.flatMap(secretForms))].filter((value) => value.length >= MIN_SECRET_LENGTH).sort((a, b) => b.length - a.length);
  const exact = (text: string) => values.reduce((acc, value) => acc.split(value).join("[redacted]"), text);
  const redact = (text: string) => redactDiagnosticText(exact(text));
  const pending = (text: string) => {
    let kept = 0;
    for (const value of values) {
      for (let length = Math.min(value.length - 1, text.length); length > kept; length -= 1) {
        if (text.endsWith(value.slice(0, length))) {
          kept = length;
          break;
        }
      }
    }
    return kept;
  };
  // A stream that holds text back needs to know how much of a credential can still be pending.
  return Object.assign(redact, { longest: values[0]?.length ?? 0, exact, pending });
}

/** How far past the held window a cut may move back to keep a pattern-matched credential whole. */
const MAX_EXTRA_HOLD = 4096;

/** What `settle` decides about text that is still being assembled. */
export interface Settled {
  /** Redacted, to be written now. */
  out: string;
  /** Raw, kept until more text shows how it continues. */
  held: string;
  /** A token too long to cut safely was masked whole; the rest of it, up to the next whitespace, must be dropped. */
  skipping: boolean;
}

/**
 * Splits text that is still being assembled into what can be written now and
 * what must wait. At least `hold` characters stay raw (room for a known
 * credential that the next piece completes). The cut then moves back to a word
 * boundary until redacting the two parts gives what redacting the whole gives,
 * so that a token, a `Bearer` header or a `key=value` pair that the shared
 * patterns recognize is never cut into parts that none of them recognizes. When
 * no such boundary is within reach the token is masked from its start, and its
 * continuation is dropped (`skipping`): a cut there would write all of it.
 */
export function settle(raw: string, hold: number, redact: Redactor): Settled {
  const limit = raw.length - hold;
  if (limit <= 0) return { out: "", held: raw, skipping: false };
  const whole = redact(raw);
  const floor = Math.max(0, limit - MAX_EXTRA_HOLD);
  let cut = limit;
  while (redact(raw.slice(0, cut)) + redact(raw.slice(cut)) !== whole) {
    let boundary = cut - 1;
    while (boundary > floor && !/\s/.test(raw.charAt(boundary - 1))) boundary -= 1;
    if (boundary <= floor) return maskRun(raw, limit, redact);
    cut = boundary;
  }
  return { out: redact(raw.slice(0, cut)), held: raw.slice(cut), skipping: false };
}

/** The whitespace-delimited run that crosses `limit` is replaced by a marker; what follows its end stays. */
function maskRun(raw: string, limit: number, redact: Redactor): Settled {
  // A backward scan: `search(/\S*$/)` retries from every earlier start, which is quadratic in a long run with no whitespace.
  let start = limit;
  while (start > 0 && !/\s/.test(raw.charAt(start - 1))) start -= 1;
  const end = raw.slice(limit).search(/\s/);
  // A known credential that began inside the run and is not complete yet stays raw even where the run ends before it does (a credential with whitespace in it): otherwise only its tail would be left to find.
  const kept = Math.min(end < 0 ? raw.length : limit + end, raw.length - redact.pending(raw));
  return { out: `${redact(raw.slice(0, Math.min(start, kept)))}[redacted]`, held: raw.slice(kept), skipping: end < 0 && kept === raw.length };
}

/** Drops the start of `text` that continues a masked token; `skipping` tells whether the token goes on. */
export function skipRun(text: string): { text: string; skipping: boolean } {
  const end = text.search(/\s/);
  return end < 0 ? { text: "", skipping: true } : { text: text.slice(end), skipping: false };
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
  let parsed: Record<string, unknown>;
  try {
    parsed = JSON.parse(body) as Record<string, unknown>;
  } catch {
    return redacted; // Not a JSON line.
  }
  // `type` names the kind of line. A secret that is also a word in it (`tool`) would rename the event to something no reader knows, and the line would still parse.
  const { type, ...fields } = parsed;
  const typeKept = typeof type !== "string" || redact(type) === type;
  if (typeKept) {
    try {
      JSON.parse(redacted);
      return redacted;
    } catch {
      // The patterns cut through an escape.
    }
  }
  return `${JSON.stringify(typeKept ? redactDeep(parsed, redact) : { type, ...redactDeep(fields, redact) })}${chunk.slice(body.length)}`;
}

type Log = (stream: "stdout" | "stderr", chunk: string) => Promise<void>;

interface Delta {
  fields: Record<string, unknown>;
  held: string;
  skipping: boolean;
}

/** Engine events that continue a message: status lines come between the pieces of one, and text pieces are the message. */
const CONTINUING_EVENTS = new Set(["acpx.status", "acpx.text_delta"]);

/**
 * Whether a log line is an engine event that ends a stretch of model output (a
 * tool call, a result, an error). Nothing that follows it continues what was
 * written before it, so held text may be written ahead of it (the engine writes
 * `JSON.stringify({ type: ... })`).
 */
function endsOutput(chunk: string): boolean {
  if (!chunk.startsWith('{"type":"acpx.')) return false;
  try {
    const type = (JSON.parse(chunk) as { type?: unknown }).type;
    return typeof type === "string" && !CONTINUING_EVENTS.has(type);
  } catch {
    return false;
  }
}

/**
 * Redacts what goes to the host's log. The engine writes each piece of model
 * output as its own JSON line, so a credential the model spells out in two
 * pieces is in neither line. The last `longest - 1` characters of each output
 * channel (more, when a token that the patterns recognize would otherwise be
 * cut) are therefore held back until the next piece of the same channel shows
 * they do not start a credential. Other log lines and the other channel do not
 * show that, so they pass without releasing anything, except an event that ends
 * the output (a tool call, a result): what is held is written ahead of it, so
 * the transcript keeps its order, and only the end that could still become a
 * known credential stays held. `flush` writes what is left when the run ends.
 */
export function redactedLog(log: Log, redact: Redactor): { log: Log; flush: () => Promise<void> } {
  const deltas = new Map<string, Delta>();
  const keepLength = Math.max(0, redact.longest - 1);
  const line = (fields: Record<string, unknown>, text: string) => log("stdout", `${JSON.stringify({ ...fields, text })}\n`);
  // The model's text before a tool call or a result is written before it, not after the run: the credential-length hold would otherwise keep all of a short message back.
  // Nothing continues the text, so only the end that is the start of a known credential stays held. It is a plain cut: the held text was already stripped of known credentials, and a pattern that the cut separates (`token=` from a credential's first characters) writes nothing that matters.
  const release = async () => {
    for (const [channel, delta] of [...deltas]) {
      if (!delta.held) continue;
      const cut = delta.held.length - redact.pending(delta.held);
      deltas.set(channel, { ...delta, held: delta.held.slice(cut) });
      if (cut > 0) await line(delta.fields, redact(delta.held.slice(0, cut)));
    }
  };

  return {
    flush: async () => {
      for (const [channel, delta] of [...deltas]) {
        deltas.delete(channel);
        if (delta.held) await line(delta.fields, redact(delta.held));
      }
    },
    log: async (stream, chunk) => {
      const delta = stream === "stdout" ? parseDelta(chunk) : null;
      if (!delta) {
        if (stream === "stdout" && endsOutput(chunk)) await release();
        return log(stream, redactLine(chunk, redact));
      }
      const channel = String(delta.fields.channel);
      const before = deltas.get(channel);
      const next = before?.skipping ? skipRun(delta.text) : { text: delta.text, skipping: false };
      // Held text stays raw. A pattern such as `token=` would mask the start of a credential that the next piece completes, and exact matching could then no longer find it.
      const settled = settle(redact.exact((before?.held ?? "") + next.text), keepLength, redact);
      deltas.set(channel, { fields: delta.fields, held: settled.held, skipping: next.skipping || settled.skipping });
      if (settled.out) await line(delta.fields, settled.out);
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
