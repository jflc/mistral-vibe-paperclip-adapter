import assert from "node:assert/strict";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import test, { type TestContext } from "node:test";
import type { AdapterExecutionContext, AdapterInvocationMeta } from "@paperclipai/adapter-utils";
import { execute } from "../src/server/execute.js";
import { testEnvironment } from "../src/server/test.js";
import { type } from "../src/metadata.js";

const PROJECT_ROOT = fileURLToPath(new URL("../", import.meta.url));
const FAKE_VIBE = path.join(PROJECT_ROOT, "test", "fixtures", "fake-vibe.mjs");

interface Harness {
  root: string;
  cwd: string;
  vibeHome: string;
  capturePath: string;
  invocationPath: string;
  config: Record<string, unknown>;
}

interface Capture {
  args: string[];
  prompt: string;
  vibeHome: string;
  runId: string;
  taskId: string;
  hasPaperclipApiKey: boolean;
}

async function makeHarness(
  t: TestContext,
  configOverrides: Record<string, unknown> = {},
  envOverrides: Record<string, string> = {},
): Promise<Harness> {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), "vibe-adapter-test-"));
  t.after(() => fs.rm(root, { recursive: true, force: true }));
  const cwd = path.join(root, "workspace");
  const vibeHome = path.join(root, "vibe-home");
  const capturePath = path.join(root, "captures.ndjson");
  const invocationPath = path.join(root, "invocations.ndjson");
  await fs.mkdir(cwd, { recursive: true });
  await fs.mkdir(vibeHome, { recursive: true });
  const config = {
    cwd,
    command: FAKE_VIBE,
    vibeHome,
    promptTemplate: "Run {{runId}} for {{agent.name}}",
    ...configOverrides,
    env: {
      CAPTURE_PATH: capturePath,
      FAKE_INVOCATION_PATH: invocationPath,
      MISTRAL_API_KEY: "test-key",
      ...envOverrides,
    },
  };
  return { root, cwd, vibeHome, capturePath, invocationPath, config };
}

function makeContext(
  harness: Harness,
  sessionParams: Record<string, unknown> | null = null,
  runId = "run-123",
  contextOverrides: Record<string, unknown> = {},
) {
  const logs: Array<{ stream: string; chunk: string }> = [];
  const meta: AdapterInvocationMeta[] = [];
  const ctx = {
    runId,
    agent: {
      id: "agent-1",
      companyId: "company-1",
      name: "Test Agent",
      adapterType: type,
      adapterConfig: harness.config,
    },
    runtime: { sessionId: null, sessionParams, sessionDisplayId: null, taskKey: "task-key" },
    config: harness.config,
    context: { taskId: "task-123", wakeReason: "assignment" },
    authToken: "paperclip-test-token",
    onLog: async (stream: "stdout" | "stderr", chunk: string) => {
      logs.push({ stream, chunk });
    },
    onMeta: async (value: AdapterInvocationMeta) => {
      meta.push(value);
    },
    ...contextOverrides,
  } as AdapterExecutionContext;
  return { ctx, logs, meta };
}

async function captures(harness: Harness): Promise<Capture[]> {
  const content = await fs.readFile(harness.capturePath, "utf8").catch(() => "");
  return content.split(/\r?\n/).filter(Boolean).map((line) => JSON.parse(line) as Capture);
}

async function invocations(harness: Harness): Promise<Array<{ args: string[] }>> {
  const content = await fs.readFile(harness.invocationPath, "utf8").catch(() => "");
  return content.split(/\r?\n/).filter(Boolean).map((line) => JSON.parse(line) as { args: string[] });
}

function argValue(capture: Capture | undefined, flag: string): string | undefined {
  if (!capture) return undefined;
  const index = capture.args.indexOf(flag);
  return index >= 0 ? capture.args[index + 1] : undefined;
}

const STALE_SESSION_ID = "123e4567-e89b-42d3-a456-426614174000";

function staleSession(harness: Harness) {
  return {
    version: 1,
    sessionId: STALE_SESSION_ID,
    cwd: harness.cwd,
    vibeHome: harness.vibeHome,
  };
}

interface ResumeEvidenceView {
  disposition: string;
  reason: string;
  matchedDiagnostic: string | null;
  captureTruncated: boolean;
  droppedSessionId: string | null;
}

function resumeEvidenceOf(result: Awaited<ReturnType<typeof execute>>): ResumeEvidenceView {
  return (result.resultJson?.resumeEvidence ?? {}) as ResumeEvidenceView;
}

test("executes a fresh run with bounded arguments, usage, redaction, and cleanup", async (t) => {
  const harness = await makeHarness(t, {
    model: "fake-model",
    agent: "default",
    thinking: "high",
    maxPrice: 1.5,
    maxTokens: 1000,
    enabledTools: ["read*"],
    disabledTools: ["bash"],
  });
  const { ctx, meta } = makeContext(harness);
  const result = await execute(ctx);
  assert.equal(result.errorMessage, null);
  assert.equal(result.exitCode, 0);
  assert.equal(result.summary, "Done");
  assert.deepEqual(result.usage, { inputTokens: 123, outputTokens: 45, cachedInputTokens: 6 });
  assert.equal(result.usageBasis, "per_run");
  assert.equal(result.costUsd, 0.25);
  assert.equal(result.model, "fake-model");
  assert.equal(result.resultJson?.exportRead, true);
  assert.equal(result.resultJson?.resumeEvidence, undefined);
  assert.equal(JSON.stringify(result).includes("do-not-return"), false);
  assert.equal(JSON.stringify(meta).includes("test-key"), false);
  assert.equal(JSON.stringify(meta).includes("paperclip-test-token"), false);
  const runs = await captures(harness);
  assert.equal(runs.length, 1);
  const run = runs[0];
  assert.ok(run);
  assert.equal(run.prompt, "Run run-123 for Test Agent");
  assert.equal(run.vibeHome, harness.vibeHome);
  assert.equal(run.runId, "run-123");
  assert.equal(run.taskId, "task-123");
  assert.equal(run.hasPaperclipApiKey, true);
  assert.equal(run.args.includes("--session-id"), true);
  assert.equal(run.args.includes("--resume"), false);
  assert.equal(run.args.includes("Run run-123 for Test Agent"), false);
  assert.equal(argValue(run, "--approval-policy"), "accept-edits");
  assert.equal(argValue(run, "--max-turns"), "30");
  assert.equal(argValue(run, "--max-price"), "1.5");
  assert.equal(argValue(run, "--max-tokens"), "1000");
  assert.equal(argValue(run, "--thinking"), "high");
  assert.equal(argValue(run, "--enabled-tools"), "read*");
  assert.equal(argValue(run, "--disabled-tools"), "bash");
  const outputDir = argValue(run, "--output-dir");
  assert.ok(outputDir);
  await assert.rejects(fs.stat(outputDir));
});

test("resumes only in the same cwd and Vibe home", async (t) => {
  const harness = await makeHarness(t);
  const first = await execute(makeContext(harness).ctx);
  assert.ok(first.sessionParams);
  const second = await execute(makeContext(harness, first.sessionParams, "run-456").ctx);
  assert.equal(second.errorMessage, null);
  const runs = await captures(harness);
  assert.equal(runs.length, 2);
  const resumed = runs[1];
  assert.ok(resumed);
  assert.equal(argValue(resumed, "--resume"), first.sessionId);
  assert.equal(resumed.args.includes("--session-id"), false);
  const otherCwd = path.join(harness.root, "other-workspace");
  await fs.mkdir(otherCwd);
  const otherConfig = { ...harness.config, cwd: otherCwd };
  const otherHarness = { ...harness, config: otherConfig };
  await execute(makeContext(otherHarness, first.sessionParams, "run-789").ctx);
  const afterMismatch = await captures(harness);
  const mismatched = afterMismatch[2];
  assert.ok(mismatched);
  assert.equal(mismatched.args.includes("--session-id"), true);
  assert.equal(mismatched.args.includes("--resume"), false);
});

test("retries a missing resumed session with a fresh managed UUID", async (t) => {
  const harness = await makeHarness(t, {}, { FAKE_UNKNOWN_SESSION: "1" });
  const stale = staleSession(harness);
  const result = await execute(makeContext(harness, stale).ctx);
  assert.equal(result.errorMessage, null);
  assert.equal(result.clearSession, true);
  assert.notEqual(result.sessionId, stale.sessionId);
  const runs = await captures(harness);
  assert.equal(runs.length, 2);
  const firstAttempt = runs[0];
  const retryAttempt = runs[1];
  assert.ok(firstAttempt);
  assert.ok(retryAttempt);
  assert.equal(argValue(firstAttempt, "--resume"), stale.sessionId);
  assert.equal(retryAttempt.args.includes("--session-id"), true);
  const resumeEvidence = resumeEvidenceOf(result);
  assert.equal(resumeEvidence.disposition, "retried");
  assert.equal(resumeEvidence.reason, "retried");
  assert.equal(resumeEvidence.matchedDiagnostic, "session_not_found");
  assert.equal(resumeEvidence.droppedSessionId, stale.sessionId);
});

test("retains the session when a failed resume leaves an unreadable export", async (t) => {
  const harness = await makeHarness(t, {}, { FAKE_UNKNOWN_SESSION: "1", FAKE_BAD_EXPORT: "1" });
  const stale = staleSession(harness);
  const result = await execute(makeContext(harness, stale).ctx);
  assert.equal(result.clearSession, false);
  assert.equal(result.sessionId, stale.sessionId);
  assert.equal((await captures(harness)).length, 1);
  assert.equal(resumeEvidenceOf(result).reason, "export_present");
});

test("retries a missing session when Vibe leaves no export", async (t) => {
  const harness = await makeHarness(t, {}, { FAKE_UNKNOWN_SESSION: "1", FAKE_NO_EXPORT: "1" });
  await execute(makeContext(harness, staleSession(harness)).ctx);
  assert.equal((await captures(harness)).length, 2);
});

test("returns no session identifiers when a new session never started", async (t) => {
  const harness = await makeHarness(t, {}, { FAKE_CONFIG_ERROR: "1" });
  const result = await execute(makeContext(harness).ctx);
  assert.equal(result.exitCode, 1);
  assert.equal(result.clearSession, false);
  assert.equal(result.sessionId, null);
  assert.equal(result.sessionParams, undefined);
  assert.equal(result.sessionDisplayId, null);
});

test("retains a resumed session when the run never started for another reason", async (t) => {
  const harness = await makeHarness(t, {}, { FAKE_CONFIG_ERROR: "1" });
  const stale = staleSession(harness);
  const result = await execute(makeContext(harness, stale).ctx);
  assert.equal(result.clearSession, false);
  assert.equal(result.sessionId, stale.sessionId);
  assert.equal((await captures(harness)).length, 1);
});

test("clears the dead session and keeps no new one when the retry never starts", async (t) => {
  const harness = await makeHarness(t, {}, { FAKE_UNKNOWN_SESSION: "1", FAKE_CONFIG_ERROR: "1" });
  const result = await execute(makeContext(harness, staleSession(harness)).ctx);
  assert.equal((await captures(harness)).length, 2);
  assert.equal(result.clearSession, true);
  assert.equal(result.sessionId, null);
  assert.equal(result.sessionParams, undefined);
});

test("keeps raw CLI diagnostics out of the result", async (t) => {
  const harness = await makeHarness(t, {}, {
    FAKE_STDERR_DIAGNOSTIC: `Session '${STALE_SESSION_ID}' not found (MISTRAL_API_KEY=example-credential)`,
    FAKE_EXIT: "1",
    FAKE_NO_EXPORT: "1",
  });
  const result = await execute(makeContext(harness, staleSession(harness)).ctx);
  assert.equal(JSON.stringify(result).includes("example-credential"), false);
});

test("does not retry when a tool result mentions an unknown session", async (t) => {
  const harness = await makeHarness(t, {}, { FAKE_TOOL_UNKNOWN_SESSION: "1", FAKE_EXIT: "3" });
  const stale = staleSession(harness);
  const result = await execute(makeContext(harness, stale).ctx);
  assert.equal(result.exitCode, 3);
  assert.equal(result.clearSession, false);
  assert.equal(result.sessionId, stale.sessionId);
  assert.equal((await captures(harness)).length, 1);
  const resumeEvidence = resumeEvidenceOf(result);
  assert.equal(resumeEvidence.disposition, "retained");
  assert.equal(resumeEvidence.reason, "stdout_observed");
});

test("retains a valid session when bootstrap fails with an authentication error", async (t) => {
  const harness = await makeHarness(t, {}, { FAKE_AUTH_ERROR: "1" });
  const stale = staleSession(harness);
  const result = await execute(makeContext(harness, stale).ctx);
  assert.equal(result.exitCode, 1);
  assert.equal(result.clearSession, false);
  assert.equal(result.sessionId, stale.sessionId);
  assert.equal((await captures(harness)).length, 1);
  const resumeEvidence = resumeEvidenceOf(result);
  assert.equal(resumeEvidence.disposition, "retained");
  assert.equal(resumeEvidence.reason, "no_diagnostic");
});

test("retains a valid session when the diagnostic names a different session", async (t) => {
  const harness = await makeHarness(t, {}, { FAKE_UNKNOWN_SESSION_OTHER_ID: "1" });
  const stale = staleSession(harness);
  const result = await execute(makeContext(harness, stale).ctx);
  assert.equal(result.exitCode, 1);
  assert.equal(result.clearSession, false);
  assert.equal(result.sessionId, stale.sessionId);
  assert.equal((await captures(harness)).length, 1);
  const resumeEvidence = resumeEvidenceOf(result);
  assert.equal(resumeEvidence.disposition, "retained");
  assert.equal(resumeEvidence.reason, "id_mismatch");
});

test("does not retry when the missing-session wording lacks the requested session id", async (t) => {
  const harness = await makeHarness(t, {}, { FAKE_UNKNOWN_SESSION_NO_ID: "1" });
  const stale = staleSession(harness);
  const result = await execute(makeContext(harness, stale).ctx);
  assert.equal(result.exitCode, 1);
  assert.equal(result.clearSession, false);
  assert.equal(result.sessionId, stale.sessionId);
  assert.equal((await captures(harness)).length, 1);
});

test("does not retry when model output preceded the failure beyond the capture cap", async (t) => {
  const harness = await makeHarness(t, {}, {
    FAKE_FLOOD_STDOUT: "5000000",
    FAKE_STDERR_DIAGNOSTIC: `Session '${STALE_SESSION_ID}' not found`,
    FAKE_NO_EXPORT: "1",
    FAKE_EXIT: "3",
  });
  const stale = staleSession(harness);
  const result = await execute(makeContext(harness, stale).ctx);
  assert.equal(result.exitCode, 3);
  assert.equal(result.clearSession, false);
  assert.equal(result.sessionId, stale.sessionId);
  assert.equal((await captures(harness)).length, 1);
  const resumeEvidence = resumeEvidenceOf(result);
  assert.equal(resumeEvidence.disposition, "retained");
  assert.equal(resumeEvidence.reason, "stdout_observed");
  assert.equal(resumeEvidence.captureTruncated, true);
});

test("clears a positively-missing session without retrying when the attempt timed out", async (t) => {
  const harness = await makeHarness(t, { timeoutSec: 2, graceSec: 1 }, {
    FAKE_STDERR_DIAGNOSTIC: `Session '${STALE_SESSION_ID}' not found`,
    FAKE_SLEEP_MS: "10000",
  });
  const stale = staleSession(harness);
  const result = await execute(makeContext(harness, stale).ctx);
  assert.equal(result.timedOut, true);
  assert.equal(result.clearSession, true);
  assert.equal(result.sessionId, null);
  assert.equal(result.sessionParams, undefined);
  assert.equal(result.sessionDisplayId, null);
  assert.equal((await captures(harness)).length, 1);
  const resumeEvidence = resumeEvidenceOf(result);
  assert.equal(resumeEvidence.disposition, "cleared");
  assert.equal(resumeEvidence.reason, "cleared_timeout_or_signal");
  assert.equal(resumeEvidence.droppedSessionId, stale.sessionId);
});

test("reports old CLIs and missing exports without running unknown flags", async (t) => {
  const oldHarness = await makeHarness(t, {}, { FAKE_OLD: "1" });
  const oldResult = await execute(makeContext(oldHarness).ctx);
  assert.equal(oldResult.errorCode, "vibe_adapter_setup_error");
  assert.match(oldResult.errorMessage ?? "", /required flags/);
  assert.equal((await captures(oldHarness)).length, 0);
  const environment = await testEnvironment({ companyId: "company-1", adapterType: type, config: oldHarness.config });
  assert.equal(environment.status, "fail");
  assert.equal(environment.checks.find((check) => check.code === "capabilities")?.level, "error");
  const noExportHarness = await makeHarness(t, {}, { FAKE_NO_EXPORT: "1" });
  const noExport = await execute(makeContext(noExportHarness).ctx);
  assert.equal(noExport.exitCode, 0);
  assert.match(noExport.errorMessage ?? "", /export\.json/);
  assert.equal(noExport.resultJson?.exportRead, false);
});

test("passes environment diagnostics with a capable fake CLI", async (t) => {
  const harness = await makeHarness(t);
  const result = await testEnvironment({ companyId: "company-1", adapterType: type, config: harness.config });
  assert.equal(result.status, "pass");
  assert.equal(result.checks.find((check) => check.code === "capabilities")?.level, "info");
  assert.equal(result.checks.find((check) => check.code === "auth")?.level, "info");
});

test("rejects remote execution targets before launching the local CLI", async (t) => {
  const harness = await makeHarness(t);
  const sandbox = await execute(
    makeContext(harness, null, "run-123", {
      executionTarget: { kind: "remote", transport: "sandbox", remoteCwd: "/remote/workspace" },
    }).ctx,
  );
  assert.equal(sandbox.exitCode, null);
  assert.equal(sandbox.errorFamily, "configuration");
  assert.equal(sandbox.errorCode, "unsupported_execution_target");
  assert.match(sandbox.errorMessage ?? "", /transport: sandbox/);
  assert.match(sandbox.errorMessage ?? "", /\/remote\/workspace/);
  const ssh = await execute(
    makeContext(harness, null, "run-456", {
      executionTarget: { kind: "remote", transport: "ssh", remoteCwd: "/remote/workspace", spec: {} },
    }).ctx,
  );
  assert.equal(ssh.errorFamily, "configuration");
  assert.equal(ssh.errorCode, "unsupported_execution_target");
  assert.match(ssh.errorMessage ?? "", /transport: ssh/);
  assert.equal((await captures(harness)).length, 0);
  assert.equal((await invocations(harness)).length, 0);
});

test("rejects the legacy remote transport before launching the local CLI", async (t) => {
  const harness = await makeHarness(t);
  const legacy = await execute(
    makeContext(harness, null, "run-123", {
      executionTransport: { remoteExecution: { transport: "ssh" } },
    }).ctx,
  );
  assert.equal(legacy.errorFamily, "configuration");
  assert.equal(legacy.errorCode, "unsupported_execution_target");
  assert.match(legacy.errorMessage ?? "", /legacy remote execution transport/);
  const legacyWithLocalTarget = await execute(
    makeContext(harness, null, "run-456", {
      executionTarget: { kind: "local" },
      executionTransport: { remoteExecution: { transport: "ssh" } },
    }).ctx,
  );
  assert.equal(legacyWithLocalTarget.errorCode, "unsupported_execution_target");
  assert.equal((await captures(harness)).length, 0);
  assert.equal((await invocations(harness)).length, 0);
});

test("fails environment tests for remote targets before probing", async (t) => {
  const harness = await makeHarness(t);
  const result = await testEnvironment({
    companyId: "company-1",
    adapterType: type,
    config: harness.config,
    executionTarget: { kind: "remote", transport: "sandbox", remoteCwd: "/remote/workspace" },
    environmentName: "remote-sandbox",
  });
  assert.equal(result.status, "fail");
  const check = result.checks.find((entry) => entry.code === "local_target");
  assert.equal(check?.level, "error");
  assert.match(check?.message ?? "", /remote-sandbox/);
  assert.equal(result.checks.length, 1);
  assert.equal((await invocations(harness)).length, 0);
});

test("still executes locally when the target is explicitly local", async (t) => {
  const harness = await makeHarness(t);
  const result = await execute(
    makeContext(harness, null, "run-123", { executionTarget: { kind: "local" } }).ctx,
  );
  assert.equal(result.errorMessage, null);
  assert.equal(result.exitCode, 0);
  assert.equal((await captures(harness)).length, 1);
});
