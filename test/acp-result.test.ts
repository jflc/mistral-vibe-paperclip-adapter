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
