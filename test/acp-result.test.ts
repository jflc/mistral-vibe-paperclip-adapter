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
  assert.equal((out.resultJson as { acp: { recoveredMissingSession: boolean } }).acp.recoveredMissingSession, true);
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
  assert.equal(stopped.usageComplete, false);
});
