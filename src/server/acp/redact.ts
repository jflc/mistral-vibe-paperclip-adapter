import { redactDiagnosticText } from "@paperclipai/adapter-utils";
import type { AdapterExecutionContext } from "@paperclipai/adapter-utils";
import { observabilitySecretValues } from "@paperclipai/adapter-utils/agent-observability";
import { redactEnvForLogs } from "@paperclipai/adapter-utils/server-utils";
import type { VibeAdapterConfig } from "../config.js";

/** Removes credentials from text. `longest` is the length of the longest credential it knows, which bounds what a stream must hold back. */
export type Redactor = ((text: string) => string) & {
  longest: number;
  /** How many trailing characters of `text` are the start of a known credential, so that more text could still complete one. */
  pending: (text: string) => number;
};

/**
 * Credentials the host hands the run besides its config: the run token and the
 * agent's identity key (the engine puts both into the agent's environment) and
 * the exporter credentials of a company's observability.
 */
export function hostSecrets(
  ctx: Pick<AdapterExecutionContext, "authToken" | "agentIdentity" | "observability" | "runtimeTools">,
  hostEnv: NodeJS.ProcessEnv = process.env,
): string[] {
  return [
    ...(ctx.authToken ? [ctx.authToken] : []),
    // Handed to the engine with the rest of the context, so a version that delivers it must find it redacted.
    ...(ctx.runtimeTools?.bearerToken ? [ctx.runtimeTools.bearerToken] : []),
    ...(ctx.agentIdentity?.privateKeyPem ? [ctx.agentIdentity.privateKeyPem] : []),
    ...observabilitySecretValues(ctx.observability),
    ...inheritedProxyPasswords(hostEnv),
  ];
}

/** The proxy variables the engine lets the agent inherit from the server (it matches names without regard to case). */
const INHERITED_PROXY_KEYS = new Set(["HTTP_PROXY", "HTTPS_PROXY", "ALL_PROXY"]);

/**
 * The password of a proxy URL (`http://user:password@proxy:3128`) the agent inherits from the server's environment. It is
 * not in the agent's `env`, so `secretValues` does not know it, and Vibe's connection errors name the proxy it used.
 */
function inheritedProxyPasswords(hostEnv: NodeJS.ProcessEnv): string[] {
  return Object.entries(hostEnv).flatMap(([key, value]) => (INHERITED_PROXY_KEYS.has(key.toUpperCase()) && typeof value === "string" ? urlPassword(value) : []));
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
 * for a multi-line value such as a key, each line on its own, raw and
 * JSON-escaped (output is redacted line by line, so the whole value never
 * appears in one piece, and a line of a JSON credential holds quotes).
 */
function secretForms(secret: string): string[] {
  const lines = secret.split(/\r?\n/).map((line) => line.trim());
  return [secret, JSON.stringify(secret).slice(1, -1), ...(lines.length > 1 ? lines.flatMap((line) => [line, JSON.stringify(line).slice(1, -1)]) : [])];
}

/** Shorter values are not treated as secrets: replacing them would shred the text around them. */
const MIN_SECRET_LENGTH = 4;

/** A value no pattern or credential matches, put after a candidate keyword to see whether the patterns mask what follows it. */
const PROBE = "zQ9xW3vB7nM2kL5pT8";

/** Words the patterns key on. A known value inside one of them (`pass`, `word`) would break the keyword if replaced first. */
const KEYWORDS = ["password", "passwd", "secret", "token", "apikey", "api_key", "api-key", "authorization", "bearer", "credential", "private_key"];

/**
 * Whether a known value acts as a keyword of the shared patterns (`password`, `Bearer`, `x-api-key`): the patterns
 * mask a value that follows it. Such a value must still be there for the pattern to mask what follows, so it is
 * replaced after the patterns. Any other value is a credential, replaced before them: a pattern's value ends at
 * whitespace, a quote, a backslash, a `.` or a `-`, and a pattern that ran first would mask only the start of it.
 */
function actsAsKeyword(value: string): boolean {
  const lower = value.toLowerCase();
  return KEYWORDS.some((keyword) => keyword.includes(lower)) || masksFollowing(value);
}

/** Whether the shared patterns mask a value placed after `word` in any of the forms they recognize. */
function masksFollowing(word: string): boolean {
  return [`${word} ${PROBE}`, `${word}=${PROBE}`, `${word}: ${PROBE}`, `--${word} ${PROBE}`, `"${word}":"${PROBE}"`, `Authorization: ${word} ${PROBE}`].some(
    (probe) => !redactDiagnosticText(probe).includes(PROBE),
  );
}

/**
 * The stand-in for a credential whose last word is a keyword. It is made of word characters, so the patterns see a flag
 * (`--<marker>credentials value`) and a `key=value` name as they would see the credential, which a control character
 * would break. No replacement of a known value runs over it (the known values are replaced in one pass over the text,
 * and the stand-in is put back before the keyword-like values are replaced), so a known value that is part of it
 * (`mark`) cannot rewrite it.
 */
const TAIL_MARK = "zqmarkzq";

/**
 * Replaces every place a known value occurs, in one pass over the text, so that what one replacement wrote is not read
 * by the next. Values that overlap in the text (`abcd` and `bcdefg` in `abcdefg`) are replaced as one span, the union of
 * what they match, so a shorter value that starts earlier cannot leave the rest of a longer one behind.
 * `swap` is given the value that fills the span, when one does, the value that ends it, and the span's text.
 */
function replaceOnce(list: readonly string[], swap: (filling: string | undefined, last: string, span: string, following: string) => string): (text: string) => string {
  if (list.length === 0) return (text) => text;
  return (text) => {
    const found: Array<{ start: number; end: number; value: string }> = [];
    for (const value of list) {
      for (let at = text.indexOf(value); at !== -1; at = text.indexOf(value, at + 1)) found.push({ start: at, end: at + value.length, value });
    }
    if (found.length === 0) return text;
    // By start, and the longest first at one start: a span is closed by the first match that begins after it ends.
    found.sort((x, y) => x.start - y.start || y.end - x.end);
    let out = "";
    let cursor = 0;
    for (let index = 0; index < found.length;) {
      const first = found[index]!;
      let end = first.end;
      let filling: string | undefined = first.value;
      let last = first.value;
      let next = index + 1;
      for (; next < found.length && found[next]!.start < end; next += 1) {
        const match = found[next]!;
        if (match.end > end) {
          end = match.end;
          filling = undefined;
          last = match.value;
        }
      }
      out += text.slice(cursor, first.start) + swap(filling, last, text.slice(first.start, end), /^[\w-]*/.exec(text.slice(end, end + MAX_TAIL_LENGTH))![0]);
      cursor = end;
      index = next;
    }
    return out + text.slice(cursor);
  };
}

/** Keywords the patterns know are short; a longer tail is not searched for, so the search stays cheap for a long credential. */
const MIN_TAIL_LENGTH = 3;
const MAX_TAIL_LENGTH = 24;

/**
 * The shortest end of a credential that the shared patterns treat as a keyword after the rest of it is replaced
 * (`token`, `credentials`, whatever the patterns know), found by asking them rather than by a list.
 */
function keywordTail(value: string): string | undefined {
  for (let length = MIN_TAIL_LENGTH; length < value.length && length <= MAX_TAIL_LENGTH; length += 1) {
    const tail = value.slice(value.length - length);
    if (masksFollowing(`${TAIL_MARK}0${TAIL_MARK}${tail}`)) return tail;
  }
  return undefined;
}

/**
 * Credentials are replaced longest first, so that one that contains another is replaced whole. The shared
 * pattern redaction (`key=value` pairs, `Authorization: Bearer` headers, `--password <value>`, vendor token shapes)
 * runs between the two groups. It does not recognize a URL password or a bare `Bearer` value; a configured
 * URL's password is a known value (`urlPassword`), so only one the run never configured goes unmasked.
 */
export function redactor(secrets: readonly string[]): Redactor {
  const values = [...new Set(secrets.flatMap(secretForms))].filter((value) => value.length >= MIN_SECRET_LENGTH).sort((a, b) => b.length - a.length);
  const keywords = new Set(values.filter(actsAsKeyword));
  // A keyword-like value that is more than a keyword (`ghp_…-privateSuffix-token`) is a credential whose last word is
  // a keyword. The patterns would cut it at the `-` and leave its end, so it is swapped for a marker that keeps only that
  // last word, which still lets the patterns mask what follows it, and the marker is replaced once the patterns have run.
  const tails = new Map<string, string>();
  for (const value of keywords) {
    const tail = keywordTail(value);
    if (tail !== undefined) tails.set(value, tail);
  }
  const plain = values.filter((value) => !keywords.has(value));
  // A keyword-like value that holds a shorter known value (`hunter2` in `hunter2-prod`) would be cut by that value's
  // replacement, and `after` would no longer match the rest of it. It is swapped for a marker in its place in the
  // longest-first order, so a longer plain value that holds it is still replaced whole, and put back once the plain values are gone.
  const sheltered = values.filter((value) => keywords.has(value) && !tails.has(value) && plain.some((other) => value.includes(other)));
  // Every keyword-like value can end a span: the word that stays is its own last word, or all of it.
  const marked = [...keywords];
  const keptWord = (value: string) => tails.get(value) ?? value;
  const marker = (index: number) => `\u0000${index}\u0000`;
  const tailMarker = (value: string) => `${TAIL_MARK}${marked.indexOf(value)}${TAIL_MARK}`;
  // A span that ends with a keyword-like value keeps that word, whatever else the span covers, so the patterns still
  // mask what follows it. A keyword-like value that stands alone is left for the patterns (and for `after`).
  // A span can also end partway through a keyword (`access-t` before `oken`): the end of the span and the text after it
  // would still be a keyword for the patterns, so that end stays, behind a stand-in, until the patterns have run.
  let cut: string[] = [];
  const masked = (span: string, following: string, keep = false): string | undefined => {
    if (following !== "") {
      for (let length = 1; length <= Math.min(span.length, MAX_TAIL_LENGTH); length += 1) {
        const kept = span.slice(span.length - length);
        if (masksFollowing(`${TAIL_MARK}c${TAIL_MARK}${kept}${following}`)) {
          cut.push(kept);
          return `${TAIL_MARK}c${cut.length - 1}${TAIL_MARK}${kept}`;
        }
      }
    }
    return keep ? undefined : "[redacted]";
  };
  const swapFor = (filling: string | undefined, last: string, span: string, following: string) => {
    if (filling !== undefined && !tails.has(filling)) {
      if (sheltered.includes(filling)) return marker(sheltered.indexOf(filling));
      return keywords.has(filling) ? span : masked(span, following)!;
    }
    // A keyword-like value that ends the span keeps its own word, unless the span and the text after it
    // form a longer keyword (`passwo` + `swor` before `d`), which is kept instead.
    return keywords.has(last) ? masked(span, following, true) ?? tailMarker(last) + keptWord(last) : masked(span, following)!;
  };
  const swap = replaceOnce(values, swapFor);
  const before = sheltered.length === 0
    ? swap
    : (text: string) => sheltered.reduce((acc, value, index) => acc.split(marker(index)).join(value), swap(text));
  // The stand-ins are put back as soon as the patterns have run, so that nothing after reads them.
  const unmark = (text: string) => {
    if (!text.includes(TAIL_MARK)) return text;
    const cutOut = cut.reduce((acc, kept, index) => acc.split(`${TAIL_MARK}c${index}${TAIL_MARK}${kept}`).join("[redacted]"), text);
    return marked.reduce((acc, value) => acc.split(tailMarker(value) + keptWord(value)).join("[redacted]").split(tailMarker(value)).join("[redacted]"), cutOut);
  };
  const after = replaceOnce(values.filter((value) => keywords.has(value) && !tails.has(value)), () => "[redacted]");
  const redact = (text: string) => {
    cut = [];
    return after(unmark(redactDiagnosticText(before(text))));
  };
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
  return Object.assign(redact, { longest: values[0]?.length ?? 0, pending });
}

/** How far past the held window a cut may move back to keep a pattern-matched credential whole. */
const MAX_EXTRA_HOLD = 4096;

/**
 * The least that stays unwritten at the end of a stream of model output, whatever credentials are known: a token that
 * only the shared patterns recognize (a GitHub token, the value of an `Authorization: Bearer` header; a bare `Bearer`
 * value is not recognized at all) is not recognized until all of it has arrived,
 * so a piece that ends inside one would be written whole. Without this, a run that holds no known credential at all
 * (no run token, no secret environment) would hold nothing back.
 */
export const MIN_OUTPUT_HOLD = 1024;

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
 * no such boundary is within reach but all of `raw` is inside the window, all of
 * it is held. Only when `raw` reaches further back than the window is the token
 * masked from its start, and its continuation dropped (`skipping`): a cut there
 * would write all of it.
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
    if (boundary <= floor) {
      // Nothing older than the window to cut at means the start of `raw` is the cut: hold all of it. Masking the run
      // that crosses `limit` instead would drop only a keyword of a pattern that spans whitespace (`Bearer`,
      // `--password`, `"password":`) and release the secret that follows it. The window is bounded, so is the hold.
      return floor === 0 ? { out: "", held: raw, skipping: false } : maskRun(raw, limit, redact);
    }
    cut = boundary;
  }
  return { out: redact(raw.slice(0, cut)), held: raw.slice(cut), skipping: false };
}

/** How many runs after the one that crosses `limit` may be masked with it, to keep a keyword and its value together. */
const MAX_MASKED_RUNS = 16;

/** The whitespace-delimited run that crosses `limit` is replaced by a marker; what follows its end stays. */
function maskRun(raw: string, limit: number, redact: Redactor): Settled {
  // A backward scan: `search(/\S*$/)` retries from every earlier start, which is quadratic in a long run with no whitespace.
  let start = limit;
  while (start > 0 && !/\s/.test(raw.charAt(start - 1))) start -= 1;
  const end = raw.slice(limit).search(/\s/);
  // A run that goes on past `raw` is masked whole, a pending credential prefix inside it included. A known credential with whitespace in it that began inside a run that ends stays raw until it is complete.
  let skipping = end < 0;
  let kept = end < 0 ? raw.length : Math.min(limit + end, raw.length - redact.pending(raw));
  if (!skipping) {
    // A keyword masked on its own (`Bearer`, `--password`, `"password":`) would release the value after it as an ordinary word.
    // The cut is safe once what follows redacts alone as it does inside the whole; until then the next run is masked with it.
    const whole = redact(raw);
    for (let taken = 0; taken < MAX_MASKED_RUNS && redact(raw.slice(0, kept)) + redact(raw.slice(kept)) !== whole; taken += 1) {
      const next = raw.slice(kept).search(/\S/);
      if (next < 0) break;
      const length = raw.slice(kept + next).search(/\s/);
      if (length < 0) {
        kept = raw.length;
        skipping = true;
        break;
      }
      kept += next + length;
    }
  }
  return { out: `${redact(raw.slice(0, Math.min(start, kept)))}[redacted]`, held: raw.slice(kept), skipping };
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
  return `${JSON.stringify(typeKept ? redactFields(parsed, redact) : { type, ...redactFields(fields, redact) })}${chunk.slice(body.length)}`;
}

/**
 * What the shared patterns put in place of the value of a field whose key names a secret (`"password":"…"`), or null
 * when the key names none. Decided on the key alone, with a value that no pattern or credential can match.
 */
function secretFieldMarker(key: string): string | null {
  const probe = JSON.stringify({ [key]: "x" });
  const masked = redactDiagnosticText(probe);
  if (masked === probe) return null;
  try {
    const value = (JSON.parse(masked) as Record<string, unknown>)[key];
    return typeof value === "string" ? value : "[redacted]";
  } catch {
    return "[redacted]";
  }
}

/**
 * `redactDeep` for a parsed log line: a string under a key that names a secret is replaced as the text patterns would
 * have replaced it. The patterns need the key next to the value, which a value redacted on its own no longer has.
 */
function redactFields<T>(value: T, redact: (text: string) => string, key: string | null = null): T {
  if (typeof value === "string") return ((key === null ? null : secretFieldMarker(key)) ?? redact(value)) as T;
  // A number that is a credential (`"pin": 12345678`) is written as the marker, a string: the line stays valid JSON.
  if (typeof value === "number") {
    const text = String(value);
    const clean = redact(text);
    return (clean === text ? value : clean) as T;
  }
  if (Array.isArray(value)) return value.map((entry) => redactFields(entry, redact)) as T;
  if (value !== null && typeof value === "object") {
    // A key can hold a credential too (a map keyed by token); `type` names the kind of line and stays as it is.
    return Object.fromEntries(Object.entries(value).map(([name, entry]) => [name === "type" ? name : redact(name), redactFields(entry, redact, name)])) as T;
  }
  return value;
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
  if (!chunk.startsWith("{\"type\":\"acpx.")) return false;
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
 * channel (at least `MIN_OUTPUT_HOLD`, and more when a token that the patterns
 * recognize would otherwise be cut) are therefore held back until the next piece of the same channel shows
 * they do not start a credential. Other log lines do not show that, so they pass
 * without releasing anything, except an event that ends the output (a tool call,
 * a result) and a piece of the other channel: what is held is written ahead of
 * it, so the transcript keeps its order, and only the end that could still become
 * a known credential stays held. `flush` writes what is left when the run ends.
 */
export function redactedLog(log: Log, redact: Redactor): { log: Log; flush: () => Promise<void> } {
  const deltas = new Map<string, Delta>();
  const keepLength = Math.max(MIN_OUTPUT_HOLD, redact.longest - 1);
  const line = (fields: Record<string, unknown>, text: string) => log("stdout", `${JSON.stringify({ ...fields, text })}\n`);
  // The model's text before a tool call or a result is written before it, not after the run: the credential-length hold would otherwise keep all of a short message back.
  // Nothing continues the text, so only the end that is the start of a known credential stays held.
  const release = async (except?: string) => {
    for (const channel of [...deltas.keys()]) {
      if (channel === except) continue;
      // Read again each time: writing the previous channel's text waited, and a piece may have arrived meanwhile.
      const delta = deltas.get(channel);
      if (!delta || (!delta.held && !delta.skipping)) continue;
      // Through `settle`, so a token that the patterns recognize is not split at the credential prefix either.
      const settled = delta.held ? settle(delta.held, redact.pending(delta.held), redact) : { out: "", held: "", skipping: false };
      // The output ended here, so the rest of a token that was masked whole is not carried into what comes next.
      deltas.set(channel, { ...delta, held: settled.held, skipping: false });
      if (settled.out) await line(delta.fields, settled.out);
    }
  };

  // The engine does not wait for one log call before it makes the next, and each call may wait on the sink: run in turn, so the text keeps its order and the held text is never read half-updated.
  let queue: Promise<unknown> = Promise.resolve();
  const inTurn = <T>(work: () => Promise<T>): Promise<T> => {
    const run = queue.then(work);
    queue = run.catch(() => undefined);
    return run;
  };

  return {
    flush: () => inTurn(async () => {
      for (const [channel, delta] of [...deltas]) {
        deltas.delete(channel);
        if (delta.held) await line(delta.fields, redact(delta.held));
      }
    }),
    log: (stream, chunk) => inTurn(async () => {
      const delta = stream === "stdout" ? parseDelta(chunk) : null;
      if (!delta) {
        if (stream === "stdout" && endsOutput(chunk)) await release();
        return log(stream, redactLine(chunk, redact));
      }
      const channel = String(delta.fields.channel);
      // The other channel's held text came first: written ahead of this piece, so a thought is not shown after the answer that follows it.
      await release(channel);
      const before = deltas.get(channel);
      const next = before?.skipping ? skipRun(delta.text) : { text: delta.text, skipping: false };
      // Held text stays raw: a pattern such as `token=` would mask the start of a credential that the next piece completes.
      const settled = settle((before?.held ?? "") + next.text, keepLength, redact);
      deltas.set(channel, { fields: delta.fields, held: settled.held, skipping: next.skipping || settled.skipping });
      if (settled.out) await line(delta.fields, settled.out);
    }),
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
