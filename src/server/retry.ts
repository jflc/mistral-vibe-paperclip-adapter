// Broad: only explains in the evidence why a session was retained.
const UNKNOWN_SESSION_PATTERN = /(session['"` ]+[^\n]{0,160}not found|no previous sessions found|failed to load session|unknown session|session not found)/i;

// Strict: whole-line missing-session statements, each capturing the session it
// is about. Only these can authorize a retry or a clear. The first is what Vibe
// 3.2.7 prints.
const MISSING_SESSION_PATTERNS = [
  /^(?:error: )?session not found: ([0-9a-f-]{36})$/i,
  /^(?:error: )?session '([0-9a-f-]{36})' not found$/i,
];

/**
 * ID-less diagnostic phrases verified against a recorded real-CLI transcript.
 * Initially empty: a phrase may only be added by a follow-up PR that cites the
 * transcript, because an unverified ID-less phrase weakens the "for the
 * requested session" evidence required before retrying or clearing a session.
 */
export const VERIFIED_ID_LESS_DIAGNOSTICS: readonly string[] = [];

const MAX_CARRY_CHARS = 64 * 1024;
// Recorded instead of the matched line, which is raw CLI output.
const MISSING_SESSION_DIAGNOSTIC = "session_not_found";

export interface VibeResumeEvidence {
  resume: boolean;
  timedOut: boolean;
  exitCode: number | null;
  /** An export exists that is unreadable or does not say the run never started. */
  exportShowsWork: boolean;
  stdoutCharsObserved: number;
  unverifiable: boolean;
  matchedDiagnostic: string | null;
  patternMatched: boolean;
}

export interface AttemptOutputTap {
  observe(stream: "stdout" | "stderr", chunk: string): void;
  finish(): void;
  readonly stdoutCharsObserved: number;
  readonly unverifiable: boolean;
  readonly matchedDiagnostic: string | null;
  readonly patternMatched: boolean;
}

/**
 * Incremental, uncapped tap over the child process output channels.
 *
 * runChildProcess tail-caps the returned stdout/stderr buffers at 4 MiB, so
 * they cannot be trusted as retry evidence: early assistant messages can be
 * sliced off and mid-line slices can fragment JSON message lines into
 * matchable noise. onLog, in contrast, receives every chunk raw, uncapped,
 * exactly once and in order. This tap records only what the resume-failure
 * predicates need: stdout is char-counted (any stdout at all blocks both
 * actions, so its content is never inspected), while stderr lines are
 * assembled for diagnostic matching.
 *
 * observe() never throws: any internal failure or hostile input sets
 * `unverifiable`, which fail-closes both predicates.
 */
export function createAttemptOutputTap(
  requestedSessionId: string,
  idLessPhrases: readonly string[] = VERIFIED_ID_LESS_DIAGNOSTICS,
): AttemptOutputTap {
  let stdoutCharsObserved = 0;
  let unverifiable = false;
  let matchedDiagnostic: string | null = null;
  let patternMatched = false;
  let stderrCarry = "";
  // Trailing partial-line length on stdout, mirroring a carry buffer: a
  // single stdout line beyond MAX_CARRY_CHARS marks the tap unverifiable.
  let stdoutLineChars = 0;
  // Phrase containment is case-insensitive, consistent with the pattern.
  const normalizedPhrases = idLessPhrases.map((phrase) => phrase.toLowerCase());

  const requestedId = requestedSessionId.toLowerCase();

  const checkDiagnostic = (rawLine: string): void => {
    const line = rawLine.trim();
    if (!UNKNOWN_SESSION_PATTERN.test(line)) return;
    patternMatched = true;
    if (matchedDiagnostic !== null) return;
    const normalizedLine = line.toLowerCase();
    const namesRequestedSession = MISSING_SESSION_PATTERNS.some(
      (pattern) => pattern.exec(line)?.[1]?.toLowerCase() === requestedId,
    );
    if (namesRequestedSession || normalizedPhrases.some((phrase) => normalizedLine.includes(phrase))) {
      matchedDiagnostic = MISSING_SESSION_DIAGNOSTIC;
    }
  };

  const assembleStderr = (chunk: string): void => {
    const lines = (stderrCarry + chunk).split("\n");
    stderrCarry = lines.pop() ?? "";
    for (const line of lines) checkDiagnostic(line);
    if (stderrCarry.length > MAX_CARRY_CHARS) {
      unverifiable = true;
      stderrCarry = "";
    }
  };

  return {
    observe(stream, chunk) {
      try {
        if ((stream !== "stdout" && stream !== "stderr") || typeof chunk !== "string") {
          unverifiable = true;
          return;
        }
        if (stream === "stdout") {
          stdoutCharsObserved += chunk.length;
          const lastNewline = chunk.lastIndexOf("\n");
          stdoutLineChars = lastNewline >= 0 ? chunk.length - lastNewline - 1 : stdoutLineChars + chunk.length;
          if (stdoutLineChars > MAX_CARRY_CHARS) {
            unverifiable = true;
            stdoutLineChars = 0;
          }
        } else {
          assembleStderr(chunk);
        }
      } catch {
        unverifiable = true;
      }
    },
    finish() {
      try {
        if (stderrCarry) checkDiagnostic(stderrCarry);
        stderrCarry = "";
      } catch {
        unverifiable = true;
      }
    },
    get stdoutCharsObserved() {
      return stdoutCharsObserved;
    },
    get unverifiable() {
      return unverifiable;
    },
    get matchedDiagnostic() {
      return matchedDiagnostic;
    },
    get patternMatched() {
      return patternMatched;
    },
  };
}

/**
 * Positive evidence that the requested session is missing and no work was
 * done: an ID-tied (or transcript-verified ID-less) missing-session diagnostic
 * on the CLI's own stderr channel, zero stdout bytes for the whole attempt,
 * no export that could reflect work, and a trustworthy tap. Both destructive
 * actions (retry, clear) require this evidence; exit semantics differ per
 * action below.
 */
function hasMissingSessionEvidence(evidence: VibeResumeEvidence): boolean {
  return evidence.resume
    && evidence.exitCode !== 0
    && !evidence.unverifiable
    && evidence.matchedDiagnostic !== null
    && evidence.stdoutCharsObserved === 0
    && !evidence.exportShowsWork;
}

/**
 * One-time recovery for a genuinely missing session. Re-execution is only
 * safe after a clean, non-timeout, numeric non-zero exit: a signal-killed or
 * timed-out attempt is never re-run.
 */
export function shouldRetryMissingSession(evidence: VibeResumeEvidence): boolean {
  return hasMissingSessionEvidence(evidence)
    && !evidence.timedOut
    && typeof evidence.exitCode === "number";
}

/**
 * Drop the stored pointer to a session that positive evidence says does not
 * exist, without re-executing. Clearing is costless once the session is
 * verified missing, so it tolerates timeout/signal exits that retry forbids.
 * Exit code 0 with a matching diagnostic is contradictory evidence and fails
 * closed (no clear) via hasMissingSessionEvidence's exitCode !== 0 gate.
 */
export function shouldClearStoredSession(evidence: VibeResumeEvidence): boolean {
  return hasMissingSessionEvidence(evidence) && !shouldRetryMissingSession(evidence);
}

export type ResumeDisposition = "retried" | "cleared" | "retained";
export type ResumeDispositionReason =
  | "retried"
  | "cleared_timeout_or_signal"
  | "not_resumed"
  | "unverifiable"
  | "exit_zero"
  | "stdout_observed"
  | "export_present"
  | "id_mismatch"
  | "no_diagnostic";

export function describeResumeDisposition(evidence: VibeResumeEvidence): {
  disposition: ResumeDisposition;
  reason: ResumeDispositionReason;
} {
  if (!evidence.resume) return { disposition: "retained", reason: "not_resumed" };
  if (shouldRetryMissingSession(evidence)) return { disposition: "retried", reason: "retried" };
  if (shouldClearStoredSession(evidence)) return { disposition: "cleared", reason: "cleared_timeout_or_signal" };
  if (evidence.unverifiable) return { disposition: "retained", reason: "unverifiable" };
  if (evidence.exitCode === 0) return { disposition: "retained", reason: "exit_zero" };
  if (evidence.stdoutCharsObserved > 0) return { disposition: "retained", reason: "stdout_observed" };
  if (evidence.exportShowsWork) return { disposition: "retained", reason: "export_present" };
  if (evidence.patternMatched) return { disposition: "retained", reason: "id_mismatch" };
  return { disposition: "retained", reason: "no_diagnostic" };
}
