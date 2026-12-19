import assert from "node:assert/strict";
import test from "node:test";
import {
  createAttemptOutputTap,
  describeResumeDisposition,
  shouldClearStoredSession,
  shouldRetryMissingSession,
  VERIFIED_ID_LESS_DIAGNOSTICS,
  type VibeResumeEvidence,
} from "../src/server/retry.js";

const SESSION_ID = "123e4567-e89b-42d3-a456-426614174000";
const OTHER_SESSION_ID = "999e4567-e89b-42d3-a456-426614174000";

function evidence(overrides: Partial<VibeResumeEvidence> = {}): VibeResumeEvidence {
  return {
    resume: true,
    timedOut: false,
    exitCode: 1,
    exportShowsWork: false,
    stdoutCharsObserved: 0,
    unverifiable: false,
    matchedDiagnostic: `Session '${SESSION_ID}' not found`,
    patternMatched: true,
    ...overrides,
  };
}

test("assembles stderr diagnostic lines across arbitrary chunk boundaries", () => {
  const tap = createAttemptOutputTap(SESSION_ID);
  const line = `Session '${SESSION_ID}' not found`;
  tap.observe("stderr", line.slice(0, 10));
  tap.observe("stderr", line.slice(10, 25));
  assert.equal(tap.matchedDiagnostic, null);
  tap.observe("stderr", `${line.slice(25)}\n`);
  assert.equal(tap.matchedDiagnostic, "session_not_found");
  assert.equal(tap.patternMatched, true);
});

test("handles CRLF line endings and flushes a trailing partial line on finish", () => {
  const tap = createAttemptOutputTap(SESSION_ID);
  tap.observe("stderr", `Session '${SESSION_ID}' not found\r`);
  assert.equal(tap.matchedDiagnostic, null);
  tap.finish();
  assert.equal(tap.matchedDiagnostic, "session_not_found");
});

test("counts stdout characters across chunks without interpreting content", () => {
  const tap = createAttemptOutputTap(SESSION_ID);
  const first = "{\"role\":\"assistant\"}";
  tap.observe("stdout", first);
  tap.observe("stdout", "\nmore");
  assert.equal(tap.stdoutCharsObserved, first.length + "\nmore".length);
  assert.equal(tap.unverifiable, false);
  assert.equal(tap.matchedDiagnostic, null);
});

test("matches the pattern but not the diagnostic when another session is named", () => {
  const tap = createAttemptOutputTap(SESSION_ID);
  tap.observe("stderr", `Session '${OTHER_SESSION_ID}' not found\n`);
  assert.equal(tap.patternMatched, true);
  assert.equal(tap.matchedDiagnostic, null);
});

test("matches the line Vibe prints, whatever the case of the requested id", () => {
  const id = "123e4567-e89b-42d3-a456-42661417abcd";
  for (const line of [`Error: Session not found: ${id}`, `Session not found: ${id}`]) {
    const tap = createAttemptOutputTap(id.toUpperCase());
    tap.observe("stderr", `${line}\n`);
    assert.equal(tap.matchedDiagnostic, "session_not_found", line);
  }
});

test("rejects lines that mention the requested id without saying it is missing", () => {
  const lines = [
    `Failed to load session ${SESSION_ID}: Permission denied`,
    `Session '${OTHER_SESSION_ID}' not found (referenced by session ${SESSION_ID})`,
    `Error: Session not found: ${OTHER_SESSION_ID} (parent of ${SESSION_ID})`,
    `Error: Session not found: ${SESSION_ID} (MISTRAL_API_KEY=example)`,
  ];
  for (const line of lines) {
    const tap = createAttemptOutputTap(SESSION_ID);
    tap.observe("stderr", `${line}\n`);
    assert.equal(tap.patternMatched, true, line);
    assert.equal(tap.matchedDiagnostic, null, line);
  }
});

test("never matches diagnostics arriving on stdout, even when ID-tied", () => {
  const tap = createAttemptOutputTap(SESSION_ID);
  tap.observe("stdout", `Session '${SESSION_ID}' not found\n`);
  assert.equal(tap.patternMatched, false);
  assert.equal(tap.matchedDiagnostic, null);
  assert.equal(tap.stdoutCharsObserved, `Session '${SESSION_ID}' not found\n`.length);
});

test("accepts transcript-verified ID-less phrases only when provided", () => {
  assert.deepEqual(VERIFIED_ID_LESS_DIAGNOSTICS, []);
  const strict = createAttemptOutputTap(SESSION_ID);
  strict.observe("stderr", "Failed to load session\n");
  assert.equal(strict.matchedDiagnostic, null);
  const allowlisted = createAttemptOutputTap(SESSION_ID, ["failed to load session"]);
  allowlisted.observe("stderr", "Failed to load session\n");
  assert.equal(allowlisted.matchedDiagnostic, "session_not_found");
});

test("fails closed when a chunk boundary corrupts a multi-byte character", () => {
  const tap = createAttemptOutputTap(SESSION_ID);
  // String(chunk) decoding of a split multi-byte character yields a
  // replacement char, which breaks ID containment: pattern matches, diagnostic does not.
  tap.observe("stderr", `Session '${SESSION_ID.slice(0, 8)}\uFFFD${SESSION_ID.slice(8)}' not found\n`);
  assert.equal(tap.patternMatched, true);
  assert.equal(tap.matchedDiagnostic, null);
});

test("flags unverifiable on carry overflow and keeps counting characters", () => {
  const tap = createAttemptOutputTap(SESSION_ID);
  tap.observe("stderr", "x".repeat(70 * 1024));
  assert.equal(tap.unverifiable, true);
  tap.observe("stdout", "abc");
  assert.equal(tap.stdoutCharsObserved, 3);
});

test("flags unverifiable when a single stdout line exceeds the carry limit", () => {
  const tap = createAttemptOutputTap(SESSION_ID);
  tap.observe("stdout", "x".repeat(70 * 1024));
  assert.equal(tap.unverifiable, true);
  assert.equal(tap.stdoutCharsObserved, 70 * 1024);
  // A newline resets the partial-line count.
  const reset = createAttemptOutputTap(SESSION_ID);
  reset.observe("stdout", `${"x".repeat(70 * 1024)}\n`);
  assert.equal(reset.unverifiable, false);
});

test("never throws on hostile inputs and flags unverifiable", () => {
  const tap = createAttemptOutputTap(SESSION_ID);
  const hostile = [null, undefined, 42, {}, ["x"], 1n] as unknown[];
  for (const chunk of hostile) {
    tap.observe("stderr", chunk as string);
  }
  tap.observe("bogus" as "stdout", "text");
  assert.equal(tap.unverifiable, true);
});

test("retries only on verified missing-session evidence with a clean numeric exit", () => {
  assert.equal(shouldRetryMissingSession(evidence()), true);
  assert.equal(shouldRetryMissingSession(evidence({ resume: false })), false);
  assert.equal(shouldRetryMissingSession(evidence({ timedOut: true })), false);
  assert.equal(shouldRetryMissingSession(evidence({ exitCode: 0 })), false);
  assert.equal(shouldRetryMissingSession(evidence({ exitCode: null })), false);
  assert.equal(shouldRetryMissingSession(evidence({ exportShowsWork: true })), false);
  assert.equal(shouldRetryMissingSession(evidence({ stdoutCharsObserved: 1 })), false);
  assert.equal(shouldRetryMissingSession(evidence({ unverifiable: true })), false);
  assert.equal(shouldRetryMissingSession(evidence({ matchedDiagnostic: null })), false);
});

test("clears a verified missing session without retrying on timeout or signal", () => {
  assert.equal(shouldClearStoredSession(evidence()), false);
  assert.equal(shouldClearStoredSession(evidence({ timedOut: true })), true);
  assert.equal(shouldClearStoredSession(evidence({ exitCode: null })), true);
  assert.equal(shouldClearStoredSession(evidence({ exitCode: 0 })), false);
  assert.equal(shouldClearStoredSession(evidence({ matchedDiagnostic: null })), false);
  assert.equal(shouldClearStoredSession(evidence({ stdoutCharsObserved: 1 })), false);
  assert.equal(shouldClearStoredSession(evidence({ unverifiable: true })), false);
});

test("never retries or clears on unrelated bootstrap failures", () => {
  // Auth error: no pattern match at all.
  const authError = evidence({ matchedDiagnostic: null, patternMatched: false });
  assert.equal(shouldRetryMissingSession(authError), false);
  assert.equal(shouldClearStoredSession(authError), false);
  // Diagnostic about a different session: pattern matched, ID containment failed.
  const otherSession = evidence({ matchedDiagnostic: null, patternMatched: true });
  assert.equal(shouldRetryMissingSession(otherSession), false);
  assert.equal(shouldClearStoredSession(otherSession), false);
});

test("describes the disposition and reason for each outcome class", () => {
  assert.deepEqual(describeResumeDisposition(evidence()), { disposition: "retried", reason: "retried" });
  assert.deepEqual(describeResumeDisposition(evidence({ timedOut: true })), { disposition: "cleared", reason: "cleared_timeout_or_signal" });
  assert.deepEqual(describeResumeDisposition(evidence({ exitCode: null })), { disposition: "cleared", reason: "cleared_timeout_or_signal" });
  assert.deepEqual(describeResumeDisposition(evidence({ resume: false })), { disposition: "retained", reason: "not_resumed" });
  assert.deepEqual(describeResumeDisposition(evidence({ unverifiable: true })), { disposition: "retained", reason: "unverifiable" });
  assert.deepEqual(describeResumeDisposition(evidence({ exitCode: 0 })), { disposition: "retained", reason: "exit_zero" });
  assert.deepEqual(describeResumeDisposition(evidence({ stdoutCharsObserved: 5 })), { disposition: "retained", reason: "stdout_observed" });
  assert.deepEqual(describeResumeDisposition(evidence({ exportShowsWork: true })), { disposition: "retained", reason: "export_present" });
  assert.deepEqual(describeResumeDisposition(evidence({ matchedDiagnostic: null })), { disposition: "retained", reason: "id_mismatch" });
  assert.deepEqual(describeResumeDisposition(evidence({ matchedDiagnostic: null, patternMatched: false })), { disposition: "retained", reason: "no_diagnostic" });
});
