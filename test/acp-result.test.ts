import assert from "node:assert/strict";
import test from "node:test";
import type { AdapterExecutionResult } from "@paperclipai/adapter-utils";
import { readConfig } from "../src/server/config.js";
import { createEvidence } from "../src/server/acp/guard.js";
import { mapAcpResult, type MapInput } from "../src/server/acp/result.js";

const previousSession = { runtimeSessionName: "acpx:v2:x", acpSessionId: "OLD", agent: "custom" };

function input(overrides: Partial<MapInput> = {}): MapInput {
  const config = readConfig({ cwd: "/workspace", vibeHome: "/home/vibe" }, null);
  return {
    evidence: createEvidence(),
    config,
    settings: { acpCommand: "vibe-acp", approvalMode: "accept-edits", stateDir: "/state" },
    previousSession,
    deadlineTimedOut: false,
    hostCancelled: false,
    redact: (text) => text,
    legacySession: false,
    recoveredSessionId: null,
    reaped: { found: 0, forced: 0, survivors: 0 },
    ...overrides,
  };
}

const failed = (): AdapterExecutionResult => ({ exitCode: 1, signal: null, timedOut: false, errorCode: "boom", errorMessage: "boom" });

test("a failed resume without proof keeps the stored session", () => {
  const out = mapAcpResult(failed(), input());
  assert.equal(out.clearSession, false);
  assert.deepEqual(out.sessionParams, previousSession);
});

test("a session Vibe reported missing does not come back when its replacement fails before a prompt", () => {
  const out = mapAcpResult(failed(), input({ recoveredSessionId: "OLD" }));
  assert.notDeepEqual(out.sessionParams, previousSession);
  assert.equal(out.clearSession, true, "the host must not keep asking Vibe for the dead session");
  assert.equal((out.resultJson as { acp: { recoveredMissingSession: boolean } }).acp.recoveredMissingSession, true);
});

test("a replacement that opened a session of its own is stored, not cleared", () => {
  const replacement = { runtimeSessionName: "acpx:v2:y", acpSessionId: "NEW", agent: "custom" };
  const out = mapAcpResult({ ...failed(), sessionParams: replacement }, input({ recoveredSessionId: "OLD" }));
  assert.deepEqual(out.sessionParams, replacement);
  assert.notEqual(out.clearSession, true);
});

test("a record the guard refused on its own is no proof about the stored session, so a failure keeps it", () => {
  const evidence = createEvidence();
  // The engine's record of another configuration, answered "not found" by the guard itself.
  evidence.missingSessionId = "ANOTHER";
  const out = mapAcpResult(failed(), input({ evidence }));
  assert.equal(out.clearSession, false);
  assert.deepEqual(out.sessionParams, previousSession);
  // Vibe's own answer for the stored id is the proof.
  const gone = createEvidence();
  gone.missingSessionId = "OLD";
  assert.notDeepEqual(mapAcpResult(failed(), input({ evidence: gone })).sessionParams, previousSession);
});

test("a turn Vibe answered is not reported as a timeout because the deadline fired during cleanup", () => {
  const usage = { inputTokens: 10, outputTokens: 2, totalTokens: 12 };
  const answered = createEvidence();
  Object.assign(answered, { verifiedSessionId: "S1", promptForwarded: true, stopReason: "end_turn", promptUsage: usage });
  const ok: AdapterExecutionResult = { exitCode: 0, signal: null, timedOut: false };
  const done = mapAcpResult(ok, input({ evidence: answered, deadlineTimedOut: true }));
  assert.equal(done.errorCode ?? null, null);
  assert.equal(done.timedOut, false);
  assert.equal(done.usageComplete, true);

  const cut = createEvidence();
  Object.assign(cut, { verifiedSessionId: "S1", promptForwarded: true, stopReason: "cancelled", promptUsage: usage });
  const stopped = mapAcpResult(ok, input({ evidence: cut, deadlineTimedOut: true }));
  assert.equal(stopped.errorCode, "vibe_timeout", "a turn the deadline stopped is still a timeout");
  assert.notEqual(stopped.exitCode, 0, "a run reported as timed out must not exit 0");
  assert.equal(stopped.usageComplete, false);
});

test("a cancel that lands after the turn finished is not a clean exit", () => {
  const answered = createEvidence();
  Object.assign(answered, { verifiedSessionId: "S1", promptForwarded: true, stopReason: "end_turn" });
  const out = mapAcpResult({ exitCode: 0, signal: null, timedOut: false }, input({ evidence: answered, hostCancelled: true }));
  assert.equal(out.errorCode, "cancelled");
  assert.notEqual(out.exitCode, 0, "a run reported as cancelled must not exit 0");
  // An engine that already stopped without an exit code keeps it.
  assert.equal(mapAcpResult({ exitCode: null, signal: null, timedOut: false }, input({ hostCancelled: true })).exitCode, null);
});

test("a stop is acknowledged only when nothing the agent started is left running", () => {
  const cancelled: AdapterExecutionResult = { exitCode: null, signal: null, timedOut: false, errorCode: "cancelled", resultJson: { executionCancellation: { state: "acknowledged", forced: false } } };
  const clean = mapAcpResult(cancelled, input({ hostCancelled: true }));
  assert.deepEqual((clean.resultJson as { executionCancellation?: unknown }).executionCancellation, { state: "acknowledged", forced: false });
  const leftover = mapAcpResult(cancelled, input({ hostCancelled: true, reaped: { found: 1, forced: 1, survivors: 1 } }));
  assert.equal("executionCancellation" in (leftover.resultJson as object), false);
  assert.equal(leftover.errorCode, "cancelled");
});

test("a stop that needed a SIGKILL for what the agent left behind says it was forced", () => {
  const cancelled: AdapterExecutionResult = { exitCode: null, signal: null, timedOut: false, errorCode: "cancelled", resultJson: { executionCancellation: { state: "acknowledged", forced: false } } };
  const out = mapAcpResult(cancelled, input({ hostCancelled: true, reaped: { found: 1, forced: 1, survivors: 0 } }));
  assert.deepEqual((out.resultJson as { executionCancellation?: unknown }).executionCancellation, { state: "acknowledged", forced: true });
  const graceful = mapAcpResult(cancelled, input({ hostCancelled: true, reaped: { found: 1, forced: 0, survivors: 0 } }));
  assert.deepEqual((graceful.resultJson as { executionCancellation?: unknown }).executionCancellation, { state: "acknowledged", forced: false });
});

test("a run the deadline stopped does not claim an operator's cancel was acknowledged", () => {
  // The engine sees the deadline as a cancel and acknowledges it; nobody asked for one.
  const engineView: AdapterExecutionResult = { exitCode: 1, signal: null, timedOut: false, errorCode: "cancelled", resultJson: { executionCancellation: { state: "acknowledged", forced: true } } };
  const timedOut = mapAcpResult(engineView, input({ deadlineTimedOut: true }));
  assert.equal(timedOut.errorCode, "vibe_timeout");
  assert.equal(timedOut.timedOut, true);
  assert.equal("executionCancellation" in (timedOut.resultJson as object), false);
});

test("a busy session does not replace a cancel or a timeout the run reports", () => {
  const busy = createEvidence();
  busy.sessionBusy = true;
  const cancelled = mapAcpResult(failed(), input({ evidence: busy, hostCancelled: true }));
  assert.equal(cancelled.errorCode, "cancelled");
  assert.deepEqual(cancelled.sessionParams, previousSession);
  const timedOut = mapAcpResult(failed(), input({ evidence: busy, deadlineTimedOut: true }));
  assert.equal(timedOut.errorCode, "vibe_timeout");
  const plain = mapAcpResult(failed(), input({ evidence: busy }));
  assert.equal(plain.errorCode, "vibe_session_busy");
  assert.equal(plain.clearSession, false);
});

test("a policy Vibe never answered is not reported as a configuration refusal", () => {
  const refused = createEvidence();
  refused.setupFailure = "Vibe rejected model=x: Unsupported";
  const out = mapAcpResult({ exitCode: 1, signal: null, timedOut: false, errorCode: "boom", errorMessage: "boom" }, input({ evidence: refused }));
  assert.equal(out.errorCode, "vibe_acp_setup_refused");
  assert.equal(out.errorFamily, "configuration");

  const unanswered = createEvidence();
  unanswered.setupFailure = "Vibe did not answer mode=ask: Vibe exited";
  unanswered.setupUnanswered = true;
  const silent = mapAcpResult({ exitCode: 1, signal: null, timedOut: false, errorCode: "boom", errorMessage: "boom" }, input({ evidence: unanswered }));
  assert.equal(silent.errorCode, "vibe_acp_setup_unanswered");
  assert.equal(silent.errorFamily, null);
  assert.equal(silent.errorMessage, "Vibe did not answer mode=ask: Vibe exited");
});

test("the model that was applied and read back is the one reported, not the one the session was opened with", () => {
  const evidence = createEvidence();
  evidence.applied.model = "mistral-small";
  const out = mapAcpResult({ exitCode: 0, signal: null, timedOut: false, model: "mistral-large" }, input({ evidence }));
  assert.equal(out.model, "mistral-small");
  // Nothing was applied (no model configured): the engine's own report of Vibe's active model stands.
  assert.equal(mapAcpResult({ exitCode: 0, signal: null, timedOut: false, model: "mistral-large" }, input()).model, "mistral-large");
});

test("a turn Vibe ended as cancelled on its own is a failure with a code, not an exit with neither code nor message", () => {
  const evidence = createEvidence();
  evidence.verifiedSessionId = "S1";
  evidence.promptForwarded = true;
  evidence.stopReason = "cancelled";
  // What the shared engine returns for a cancelled terminal that nobody asked for.
  const engine: AdapterExecutionResult = { exitCode: 1, signal: null, timedOut: false, errorCode: null, errorMessage: null };
  const out = mapAcpResult(engine, input({ evidence }));
  assert.equal(out.exitCode, 1);
  assert.equal(out.errorCode, "vibe_turn_cancelled");
  assert.match(String(out.errorMessage), /no stop was requested/);
  assert.equal(out.usageComplete, false, "a cancelled turn may have a request in flight");
  // A stop the host or the deadline asked for keeps its own code, and a failure the engine already named is not renamed.
  assert.equal(mapAcpResult(engine, input({ evidence, hostCancelled: true })).errorCode, "cancelled");
  assert.equal(mapAcpResult(engine, input({ evidence, deadlineTimedOut: true })).errorCode, "vibe_timeout");
  assert.equal(mapAcpResult({ ...engine, errorCode: "acpx_tool_stalled", errorMessage: "stalled" }, input({ evidence })).errorCode, "acpx_tool_stalled");
});

test("a structured error Vibe gave when it opened the session is classified, and a run that is not classified keeps the engine's own", () => {
  const engine: AdapterExecutionResult = { exitCode: 1, signal: null, timedOut: false, errorCode: "acpx_session_init_failed", errorMessage: "Sign in to Mistral to continue." };
  const login = createEvidence();
  login.sessionError = { code: -32000, message: "Sign in to Mistral to continue.", data: null };
  const out = mapAcpResult(engine, input({ evidence: login, previousSession: null }));
  assert.deepEqual([out.errorCode, out.errorFamily, out.exitCode], ["vibe_auth_error", "configuration", 1]);
  assert.equal(out.errorMessage, "Sign in to Mistral to continue.");

  const allowance = createEvidence();
  allowance.sessionError = { code: -31001, message: "out of allowance", data: { reason: "usage_limit", resetAt: "2027-01-01T00:00:00+00:00" } };
  const quota = mapAcpResult(engine, input({ evidence: allowance, previousSession: null }));
  assert.deepEqual([quota.errorCode, quota.errorFamily, quota.retryNotBefore], ["vibe_usage_limit", "provider_quota", "2027-01-01T00:00:00.000Z"]);

  // Any other code says nothing about the cause: the engine's report stands.
  const crash = createEvidence();
  crash.sessionError = { code: -32603, message: "internal error", data: null };
  const unclassified = mapAcpResult(engine, input({ evidence: crash, previousSession: null }));
  assert.deepEqual([unclassified.errorCode, unclassified.errorFamily ?? null], ["acpx_session_init_failed", null]);

  // A resumed session that Vibe would not open for lack of a login stays stored: nothing proves it is gone.
  const resumed = mapAcpResult(engine, input({ evidence: login }));
  assert.equal(resumed.errorCode, "vibe_auth_error");
  assert.equal(resumed.clearSession, false);
  assert.deepEqual(resumed.sessionParams, previousSession);
});

test("a structured refusal Vibe answered before the deadline fired is not replaced by a timeout", () => {
  const refusal = createEvidence();
  Object.assign(refusal, {
    verifiedSessionId: "S1",
    promptForwarded: true,
    promptError: { code: -31001, message: "out of allowance", data: { reason: "usage_limit", resetAt: "2027-01-01T00:00:00+00:00" } },
  });
  const engine: AdapterExecutionResult = { exitCode: 1, signal: null, timedOut: false, errorCode: "acpx_prompt_failed", errorMessage: "out of allowance" };
  const out = mapAcpResult(engine, input({ evidence: refusal, deadlineTimedOut: true }));
  assert.deepEqual([out.errorCode, out.errorFamily, out.retryNotBefore, out.timedOut], ["vibe_usage_limit", "provider_quota", "2027-01-01T00:00:00.000Z", false]);

  // An error that says nothing about its cause may be what the stop produced: the deadline stays the outcome.
  const unclassified = createEvidence();
  Object.assign(unclassified, { verifiedSessionId: "S1", promptForwarded: true, promptError: { code: -32603, message: "interrupted", data: null } });
  const stopped = mapAcpResult(engine, input({ evidence: unclassified, deadlineTimedOut: true }));
  assert.deepEqual([stopped.errorCode, stopped.timedOut], ["vibe_timeout", true]);
});
