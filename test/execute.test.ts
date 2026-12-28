import assert from "node:assert/strict";
import { once } from "node:events";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { fileURLToPath } from "node:url";
import test, { type TestContext } from "node:test";
import type { AdapterExecutionContext, AdapterInvocationMeta, AdapterExecutionResult } from "@paperclipai/adapter-utils";
import { runningProcesses, signalRunningProcess } from "@paperclipai/adapter-utils/server-utils";
import { execute, type ResumeEvidenceSummary } from "../src/server/execute.js";
import { createSessionParams } from "../src/server/session.js";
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

/** The non-empty lines of a file; none while it does not exist. */
async function readRecords(filePath: string): Promise<string[]> {
  const content = await fs.readFile(filePath, "utf8").catch(() => "");
  return content.split(/\r?\n/).filter(Boolean);
}

async function captures(harness: Harness): Promise<Capture[]> {
  return (await readRecords(harness.capturePath)).map((line) => JSON.parse(line) as Capture);
}

async function invocations(harness: Harness): Promise<Array<{ args: string[] }>> {
  return (await readRecords(harness.invocationPath)).map((line) => JSON.parse(line) as { args: string[] });
}

function argValue(capture: Capture | undefined, flag: string): string | undefined {
  if (!capture) return undefined;
  const index = capture.args.indexOf(flag);
  return index >= 0 ? capture.args[index + 1] : undefined;
}

const STALE_SESSION_ID = "123e4567-e89b-42d3-a456-426614174000";

function staleSession(harness: Harness) {
  return { ...createSessionParams(STALE_SESSION_ID, harness.cwd, harness.vibeHome) };
}

function resumeEvidenceOf(result: Awaited<ReturnType<typeof execute>>): ResumeEvidenceSummary {
  return (result.resultJson?.resumeEvidence ?? {}) as ResumeEvidenceSummary;
}

function executionCancellationOf(result: AdapterExecutionResult): { state?: string; forced?: boolean } {
  return (result.resultJson?.executionCancellation ?? {}) as { state?: string; forced?: boolean };
}

/** Polls an NDJSON file until it holds at least `count` records or the deadline passes. */
async function waitForRecords(filePath: string, count: number, timeoutMs: number): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  for (;;) {
    const seen = (await readRecords(filePath)).length;
    if (seen >= count) return;
    if (Date.now() >= deadline) {
      throw new Error(`timed out waiting for ${count} record(s) in ${filePath} (saw ${seen})`);
    }
    await delay(15);
  }
}

/** Fails the test instead of hanging when execute() never settles after a cancel. */
async function settleWithin<T>(promise: Promise<T>, ms: number, label: string): Promise<T> {
  let timer: NodeJS.Timeout | null = null;
  try {
    return await Promise.race([
      promise,
      new Promise<never>((_, reject) => {
        timer = setTimeout(() => reject(new Error(`${label} did not settle within ${ms}ms`)), ms);
      }),
    ]);
  } finally {
    if (timer) clearTimeout(timer);
  }
}

/** A context whose run the test can cancel, reaping any child the test leaves behind. */
function cancellableContext(
  t: TestContext,
  harness: Harness,
  runId: string,
  overrides: (controller: AbortController) => Record<string, unknown> = () => ({}),
  sessionParams: Record<string, unknown> | null = null,
) {
  const controller = new AbortController();
  // A failed test must never leak a 60 s-sleeping fake child.
  t.after(() => {
    const running = runningProcesses.get(runId);
    if (running) signalRunningProcess(running, "SIGKILL");
  });
  const context = makeContext(harness, sessionParams, runId, { signal: controller.signal, ...overrides(controller) });
  return { controller, ...context };
}

/** The stored session survives and the run is not repeated. */
async function assertRetained(harness: Harness, result: Awaited<ReturnType<typeof execute>>) {
  assert.equal(result.clearSession, false);
  assert.equal(result.sessionId, STALE_SESSION_ID);
  assert.equal((await captures(harness)).length, 1);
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

test("never resumes a session that the experimental ACP engine stored", async (t) => {
  const harness = await makeHarness(t);
  const acpParams = { runtimeSessionName: "acpx:v2:x", acpSessionId: "123e4567-e89b-42d3-a456-426614174000", agent: "custom", cwd: harness.cwd };
  const { ctx } = makeContext(harness, acpParams);
  // A host also stores the display id in the legacy field.
  ctx.runtime.sessionId = "123e4567-e89b-42d3-a456-426614174000";
  const result = await execute(ctx);
  assert.equal(result.errorMessage, null);
  const [run] = await captures(harness);
  assert.ok(run);
  assert.equal(run.args.includes("--resume"), false);
  assert.equal(run.args.includes("--session-id"), true);
  assert.notEqual(result.sessionId, "123e4567-e89b-42d3-a456-426614174000");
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
  await assertRetained(harness, result);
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
  await assertRetained(harness, result);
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
  await assertRetained(harness, result);
  const resumeEvidence = resumeEvidenceOf(result);
  assert.equal(resumeEvidence.disposition, "retained");
  assert.equal(resumeEvidence.reason, "stdout_observed");
});

test("retains a valid session when bootstrap fails with an authentication error", async (t) => {
  const harness = await makeHarness(t, {}, { FAKE_AUTH_ERROR: "1" });
  const stale = staleSession(harness);
  const result = await execute(makeContext(harness, stale).ctx);
  assert.equal(result.exitCode, 1);
  await assertRetained(harness, result);
  const resumeEvidence = resumeEvidenceOf(result);
  assert.equal(resumeEvidence.disposition, "retained");
  assert.equal(resumeEvidence.reason, "no_diagnostic");
});

test("retains a valid session when the diagnostic names a different session", async (t) => {
  const harness = await makeHarness(t, {}, { FAKE_UNKNOWN_SESSION: "other_id" });
  const stale = staleSession(harness);
  const result = await execute(makeContext(harness, stale).ctx);
  assert.equal(result.exitCode, 1);
  await assertRetained(harness, result);
  const resumeEvidence = resumeEvidenceOf(result);
  assert.equal(resumeEvidence.disposition, "retained");
  assert.equal(resumeEvidence.reason, "id_mismatch");
});

test("does not retry when the missing-session wording lacks the requested session id", async (t) => {
  const harness = await makeHarness(t, {}, { FAKE_UNKNOWN_SESSION: "no_id" });
  const stale = staleSession(harness);
  const result = await execute(makeContext(harness, stale).ctx);
  assert.equal(result.exitCode, 1);
  await assertRetained(harness, result);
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
  await assertRetained(harness, result);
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

test("returns a bootstrap cancellation for a pre-aborted signal without starting any process", async (t) => {
  const harness = await makeHarness(t);
  const controller = new AbortController();
  controller.abort();
  let readyCalls = 0;
  const { ctx } = makeContext(harness, null, "run-cancel-pre", {
    signal: controller.signal,
    onCancellationReady: async () => {
      readyCalls += 1;
    },
  });
  const result = await execute(ctx);
  assert.equal(result.errorCode, "cancelled");
  assert.equal(result.errorFamily, null);
  assert.equal(result.clearSession, false);
  assert.deepEqual(result.executionRecovery, { kind: "bootstrap", providerWorkStarted: false });
  assert.equal(executionCancellationOf(result).state, "acknowledged");
  assert.equal(readyCalls, 1);
  assert.equal((await invocations(harness)).length, 0);
  assert.equal((await captures(harness)).length, 0);
});

test("calls onCancellationReady before provider work on a normal run", async (t) => {
  const harness = await makeHarness(t);
  let readyCalls = 0;
  const { ctx } = makeContext(harness, null, "run-ready", {
    onCancellationReady: async () => {
      readyCalls += 1;
    },
  });
  const result = await execute(ctx);
  assert.equal(result.errorMessage, null);
  assert.equal(result.exitCode, 0);
  assert.equal(readyCalls, 1);
  assert.equal((await captures(harness)).length, 1);
});

test("cancellation during the help probe starts no run", async (t) => {
  const harness = await makeHarness(t, {}, { FAKE_HELP_SLEEP_MS: "60000" });
  const runId = "run-cancel-probe";
  const { controller, ctx } = cancellableContext(t, harness, runId);
  const resultPromise = execute(ctx);
  // The probe writes its invocation record before entering the help sleep.
  await waitForRecords(harness.invocationPath, 1, 10000);
  controller.abort();
  const result = await settleWithin(resultPromise, 10000, "execute");
  assert.equal(result.errorCode, "cancelled");
  assert.equal(result.errorFamily, null);
  assert.deepEqual(result.executionRecovery, { kind: "bootstrap", providerWorkStarted: false });
  assert.equal((await invocations(harness)).length, 1);
  assert.equal((await captures(harness)).length, 0);
  assert.equal(runningProcesses.get(runId), undefined);
});

test("cancellation during skill synchronization starts no attempt", async (t) => {
  const harness = await makeHarness(t, {
    paperclipRuntimeSkills: [{ key: "example/extra", runtimeName: "../evil", source: "/nonexistent" }],
  });
  const runId = "run-cancel-skills";
  const { ctx } = cancellableContext(t, harness, runId, (controller) => ({
    onLog: async (stream: "stdout" | "stderr", chunk: string) => {
      // The unsafe runtime name makes applySkills emit a warning through onLog.
      if (stream === "stderr" && chunk.includes("[paperclip-skills]")) controller.abort();
    },
  }));
  const result = await settleWithin(execute(ctx), 10000, "execute");
  assert.equal(result.errorCode, "cancelled");
  assert.deepEqual(result.executionRecovery, { kind: "bootstrap", providerWorkStarted: false });
  assert.equal((await captures(harness)).length, 0);
  assert.equal((await invocations(harness)).length, 1);
  assert.equal(runningProcesses.get(runId), undefined);
});

test("cancellation mid-attempt terminates the process group and settles cleanup before returning", async (t) => {
  const harness = await makeHarness(t, { graceSec: 10 }, { FAKE_SLEEP_MS: "60000" });
  const runId = "run-cancel-attempt";
  const { controller, ctx } = cancellableContext(t, harness, runId);
  const resultPromise = execute(ctx);
  // The capture is written after the stdin read and before the sleep, so the
  // child is confirmed running (past Node bootstrap) when we abort.
  await waitForRecords(harness.capturePath, 1, 10000);
  const abortedAt = Date.now();
  controller.abort();
  const result = await settleWithin(resultPromise, 10000, "execute");
  const elapsed = Date.now() - abortedAt;
  assert.equal(result.errorCode, "cancelled");
  assert.equal(result.executionRecovery, undefined);
  assert.equal(result.signal, "SIGTERM");
  assert.equal(result.timedOut, false);
  assert.equal(executionCancellationOf(result).forced, false);
  assert.equal(result.clearSession, false);
  assert.equal(result.sessionId, null);
  const runs = await captures(harness);
  assert.equal(runs.length, 1);
  const outputDir = argValue(runs[0], "--output-dir");
  assert.ok(outputDir);
  await assert.rejects(fs.stat(outputDir));
  assert.equal(runningProcesses.get(runId), undefined);
  // SIGTERM worked, so the grace-period SIGKILL never fired.
  assert.ok(elapsed < 5000, `expected fast SIGTERM settle, took ${elapsed}ms`);
});

test("escalates to SIGKILL after the grace period when the child ignores SIGTERM", async (t) => {
  const harness = await makeHarness(t, { graceSec: 1 }, { FAKE_SLEEP_MS: "60000", FAKE_IGNORE_SIGTERM: "1" });
  const runId = "run-cancel-escalate";
  const { controller, ctx } = cancellableContext(t, harness, runId);
  const resultPromise = execute(ctx);
  await waitForRecords(harness.capturePath, 1, 10000);
  const abortedAt = Date.now();
  controller.abort();
  const result = await settleWithin(resultPromise, 15000, "execute");
  const elapsed = Date.now() - abortedAt;
  assert.equal(result.errorCode, "cancelled");
  assert.equal(result.signal, "SIGKILL");
  assert.equal(result.timedOut, false);
  assert.equal(executionCancellationOf(result).forced, true);
  assert.equal((await captures(harness)).length, 1);
  assert.equal(runningProcesses.get(runId), undefined);
  // The no-op handler makes the child survive SIGTERM; only the adapter's
  // grace-period escalation kills it.
  assert.ok(elapsed >= 900, `expected escalation after ~1s grace, took ${elapsed}ms`);
  assert.ok(elapsed < 15000, `escalation took too long: ${elapsed}ms`);
});

async function assertProcessExits(pid: number, timeoutMs: number): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  for (;;) {
    try {
      process.kill(pid, 0);
    } catch (error) {
      assert.equal((error as NodeJS.ErrnoException).code, "ESRCH");
      return;
    }
    assert.ok(Date.now() < deadline, `process ${pid} is still running`);
    await delay(15);
  }
}

/** Gives the fake CLI a tool-like subprocess that ignores SIGTERM. Returns the file holding its pid. */
async function useStubbornChild(t: TestContext, harness: Harness): Promise<string> {
  // Not under harness.root, which is removed before this cleanup runs.
  const directory = await fs.mkdtemp(path.join(os.tmpdir(), "vibe-stubborn-"));
  const pidFile = path.join(directory, "pid");
  (harness.config.env as Record<string, string>).FAKE_STUBBORN_CHILD_PIDFILE = pidFile;
  t.after(async () => {
    const pid = Number((await readRecords(pidFile))[0]);
    try {
      if (pid) process.kill(pid, "SIGKILL");
    } catch {
      // Already gone.
    }
    await fs.rm(directory, { recursive: true, force: true });
  });
  return pidFile;
}

test("kills a tool subprocess that ignores SIGTERM before acknowledging cancellation", {
  skip: process.platform === "win32",
}, async (t) => {
  const harness = await makeHarness(t, { graceSec: 1 }, { FAKE_SLEEP_MS: "60000" });
  const pidFile = await useStubbornChild(t, harness);
  const { controller, ctx } = cancellableContext(t, harness, "run-cancel-subprocess");
  const resultPromise = execute(ctx);
  // Aborting before the pid is written could signal the subprocess before its trap exists.
  await waitForRecords(pidFile, 1, 10000);
  const pid = Number((await fs.readFile(pidFile, "utf8")).trim());
  const abortedAt = Date.now();
  controller.abort();
  const result = await settleWithin(resultPromise, 10000, "execute");
  const elapsed = Date.now() - abortedAt;
  await assertProcessExits(pid, 2000);
  assert.equal(result.errorCode, "cancelled");
  assert.equal(executionCancellationOf(result).state, "acknowledged");
  assert.equal(executionCancellationOf(result).forced, true);
  assert.ok(elapsed >= 900, `expected escalation after ~1s grace, took ${elapsed}ms`);
});

test("cancellation between attempts prevents the fresh-session retry", async (t) => {
  const harness = await makeHarness(t, {}, { FAKE_UNKNOWN_SESSION: "1" });
  const runId = "run-cancel-between";
  let metaCalls = 0;
  const { ctx } = cancellableContext(t, harness, runId, (controller) => ({
    onMeta: async () => {
      metaCalls += 1;
      // onMeta fires once per attempt, before the pre-spawn checkpoint.
      if (metaCalls === 2) controller.abort();
    },
  }), staleSession(harness));
  const result = await settleWithin(execute(ctx), 10000, "execute");
  assert.equal(result.errorCode, "cancelled");
  assert.equal(result.executionRecovery, undefined);
  assert.equal(result.clearSession, true);
  assert.equal(result.sessionId, null);
  assert.equal(result.sessionParams, undefined);
  assert.equal(resumeEvidenceOf(result).droppedSessionId, STALE_SESSION_ID);
  // The retry never spawned: only the probe and the first attempt ran.
  assert.equal((await captures(harness)).length, 1);
  assert.equal((await invocations(harness)).length, 2);
  assert.equal(runningProcesses.get(runId), undefined);
});

test("cancellation during a silent fresh-session retry drops the dead session and stores none", async (t) => {
  const harness = await makeHarness(t, {}, { FAKE_UNKNOWN_SESSION: "1", FAKE_SLEEP_MS: "60000" });
  const runId = "run-cancel-retry";
  const { controller, ctx } = cancellableContext(t, harness, runId, undefined, staleSession(harness));
  const resultPromise = execute(ctx);
  // Attempt 1 fails fast on the unknown-session branch (before the sleep) but
  // still writes its capture; the retry writes the second capture, then sleeps.
  await waitForRecords(harness.capturePath, 2, 15000);
  controller.abort();
  const result = await settleWithin(resultPromise, 10000, "execute");
  assert.equal(result.errorCode, "cancelled");
  assert.equal(result.signal, "SIGTERM");
  assert.equal(result.clearSession, true);
  assert.equal(result.sessionId, null);
  assert.equal(result.sessionParams, undefined);
  assert.equal((await captures(harness)).length, 2);
  assert.equal((await invocations(harness)).length, 3);
  assert.equal(runningProcesses.get(runId), undefined);
});

test("preserves the stored session when a resume attempt is cancelled after a missing-session diagnostic", async (t) => {
  const harness = await makeHarness(t, {}, {
    FAKE_STDERR_DIAGNOSTIC: `Session '${STALE_SESSION_ID}' not found`,
    FAKE_SLEEP_MS: "60000",
    FAKE_NO_EXPORT: "1",
  });
  const runId = "run-cancel-diagnostic";
  const { ctx } = cancellableContext(t, harness, runId, (controller) => ({
    onLog: async (stream: "stdout" | "stderr", chunk: string) => {
      // The diagnostic is written before the sleep; the adapter's tap observes
      // it before this callback runs, so the evidence exists in-process.
      if (stream === "stderr" && chunk.includes("not found")) controller.abort();
    },
  }), staleSession(harness));
  const result = await settleWithin(execute(ctx), 10000, "execute");
  assert.equal(result.errorCode, "cancelled");
  assert.equal(result.signal, "SIGTERM");
  // Same evidence clears the session on the timeout path; a cancel preserves it.
  assert.equal(result.clearSession, false);
  assert.equal(result.sessionId, STALE_SESSION_ID);
  assert.equal(runningProcesses.get(runId), undefined);
});

test("kills a child whose spawn raced with cancellation and tolerates a double abort", async (t) => {
  const harness = await makeHarness(t, {}, { FAKE_SLEEP_MS: "60000" });
  const runId = "run-cancel-race";
  const { ctx } = cancellableContext(t, harness, runId, (controller) => ({
    onSpawn: async () => {
      // onSpawn fires synchronously before the SDK registers the child, so the
      // abort listener finds no map entry and must reach the child through its
      // process group (on Windows, through the wrapper's deferred re-check).
      // Assertions deliberately ignore child-side records:
      // the child may die during Node bootstrap before executing any JS.
      controller.abort();
      controller.abort();
    },
  }));
  // Were the child missed, it would sleep 60 s.
  const result = await settleWithin(execute(ctx), 15000, "execute");
  assert.equal(result.errorCode, "cancelled");
  assert.equal(result.executionRecovery, undefined);
  assert.equal(runningProcesses.get(runId), undefined);
});

test("reports cancellation over a concurrent timeout while keeping timedOut factual", async (t) => {
  const harness = await makeHarness(
    t,
    { timeoutSec: 4, graceSec: 5 },
    { FAKE_SLEEP_MS: "60000", FAKE_IGNORE_SIGTERM: "1" },
  );
  const runId = "run-cancel-timeout";
  const { controller, ctx } = cancellableContext(t, harness, runId);
  const resultPromise = execute(ctx);
  await waitForRecords(harness.capturePath, 1, 10000);
  controller.abort();
  // Timeline: adapter SIGTERM at abort (survived); SDK timeout at 4 s sets
  // timedOut and SIGTERMs (survived); the adapter's SIGKILL lands at
  // abort+5 s, before the SDK's own SIGKILL at 9 s. The fake CLI therefore has
  // up to 4 s to start.
  const result = await settleWithin(resultPromise, 20000, "execute");
  assert.equal(result.errorCode, "cancelled");
  assert.equal(result.timedOut, true);
  assert.equal(result.signal, "SIGKILL");
  assert.equal(executionCancellationOf(result).forced, true);
  assert.equal(result.executionRecovery, undefined);
  assert.equal(runningProcesses.get(runId), undefined);
});

/** Resolves once the CLI process has exited, while the SDK may still be draining its output. */
async function childExited(runId: string): Promise<void> {
  const child = runningProcesses.get(runId)?.child;
  if (child && child.exitCode === null && child.signalCode === null) await once(child, "exit");
}

test("keeps usage, cost and the new session when cancelled after the export is written", async (t) => {
  const harness = await makeHarness(t, {}, { FAKE_SLEEP_AFTER_EXPORT_MS: "60000" });
  const runId = "run-cancel-exported";
  const { controller, ctx, meta } = cancellableContext(t, harness, runId);
  const resultPromise = execute(ctx);
  await waitForRecords(harness.capturePath, 1, 10000);
  const outputDir = argValue((await captures(harness))[0], "--output-dir");
  assert.ok(outputDir);
  await waitForRecords(path.join(outputDir, "export.json"), 1, 10000);
  controller.abort();
  const result = await settleWithin(resultPromise, 10000, "execute");
  assert.equal(result.errorCode, "cancelled");
  assert.equal(result.errorFamily, null);
  assert.equal(result.executionRecovery, undefined);
  assert.equal(executionCancellationOf(result).state, "acknowledged");
  assert.deepEqual(result.usage, { inputTokens: 123, outputTokens: 45, cachedInputTokens: 6 });
  assert.equal(result.usageBasis, "per_run");
  assert.equal(result.costUsd, 0.25);
  assert.equal(result.provider, "mistral");
  assert.equal(result.model, "fake-model");
  assert.equal(result.summary, "Done");
  assert.equal(result.clearSession, false);
  assert.equal(result.sessionId, meta[0]?.context?.sessionId);
  assert.equal(result.sessionParams?.sessionId, result.sessionId);
  assert.equal(JSON.stringify(result).includes("do-not-return"), false);
});

test("returns the new session when a fresh run is cancelled after producing output", async (t) => {
  const harness = await makeHarness(t, {}, { FAKE_SLEEP_AFTER_OUTPUT_MS: "60000" });
  const runId = "run-cancel-output";
  const { ctx, meta } = cancellableContext(t, harness, runId, (controller) => ({
    onLog: async (stream: "stdout" | "stderr") => {
      if (stream === "stdout") controller.abort();
    },
  }));
  const result = await settleWithin(execute(ctx), 10000, "execute");
  assert.equal(result.errorCode, "cancelled");
  assert.equal(result.clearSession, false);
  assert.equal(result.sessionId, meta[0]?.context?.sessionId);
  assert.equal(result.usage, undefined);
});

test("replaces the dead session with the retry's when cancelled after the retry produced output", async (t) => {
  const harness = await makeHarness(t, {}, { FAKE_UNKNOWN_SESSION: "1", FAKE_SLEEP_AFTER_OUTPUT_MS: "60000" });
  const runId = "run-cancel-retry-output";
  const { ctx, meta } = cancellableContext(t, harness, runId, (controller) => ({
    onLog: async (stream: "stdout" | "stderr") => {
      if (stream === "stdout") controller.abort();
    },
  }), staleSession(harness));
  const result = await settleWithin(execute(ctx), 10000, "execute");
  assert.equal(result.errorCode, "cancelled");
  assert.equal(result.clearSession, true);
  assert.notEqual(result.sessionId, STALE_SESSION_ID);
  assert.equal(result.sessionId, meta[1]?.context?.sessionId);
  assert.equal(resumeEvidenceOf(result).disposition, "retried");
});

test("drops a verified-missing session when cancelled while its failed attempt drains", async (t) => {
  const harness = await makeHarness(t, {}, { FAKE_UNKNOWN_SESSION: "1", FAKE_NO_EXPORT: "1" });
  const runId = "run-cancel-draining";
  const { ctx } = cancellableContext(t, harness, runId, (controller) => ({
    onLog: async (stream: "stdout" | "stderr", chunk: string) => {
      if (stream !== "stderr" || !chunk.includes("Session not found")) return;
      await childExited(runId);
      controller.abort();
    },
  }), staleSession(harness));
  const result = await settleWithin(execute(ctx), 10000, "execute");
  assert.equal(result.errorCode, "cancelled");
  assert.equal(result.clearSession, true);
  assert.equal(result.sessionId, null);
  assert.equal(executionCancellationOf(result).forced, false);
  assert.equal((await captures(harness)).length, 1);
});

test("kills a leftover subprocess when cancelled after the CLI has already exited", {
  skip: process.platform === "win32",
}, async (t) => {
  const harness = await makeHarness(t, { graceSec: 1 });
  const pidFile = await useStubbornChild(t, harness);
  const runId = "run-cancel-leftover";
  const { controller, ctx } = cancellableContext(t, harness, runId);
  const readFile = fs.readFile;
  let registeredAtAbort: unknown = "not aborted";
  t.mock.method(fs, "readFile", async (...args: Parameters<typeof fs.readFile>) => {
    // The export is read after the SDK has dropped the run's process entry.
    if (String(args[0]).endsWith("export.json")) {
      registeredAtAbort = runningProcesses.get(runId);
      controller.abort();
    }
    return readFile(...args);
  });
  const result = await settleWithin(execute(ctx), 10000, "execute");
  assert.equal(registeredAtAbort, undefined);
  await assertProcessExits(Number(await readFile(pidFile, "utf8")), 2000);
  assert.equal(result.errorCode, "cancelled");
  assert.equal(executionCancellationOf(result).forced, true);
  assert.equal(result.costUsd, 0.25);
});

test("does not report a retry that was cancelled before its invocation", async (t) => {
  const harness = await makeHarness(t, {}, { FAKE_UNKNOWN_SESSION: "1" });
  const { controller, ctx, meta } = cancellableContext(
    t, harness, "run-cancel-before-meta", undefined, staleSession(harness),
  );
  const mkdtemp = fs.mkdtemp;
  const outputDirs: string[] = [];
  t.mock.method(fs, "mkdtemp", async (prefix: string) => {
    const directory = await mkdtemp(prefix);
    if (prefix.endsWith("paperclip-vibe-") && outputDirs.push(directory) === 2) controller.abort();
    return directory;
  });
  const result = await settleWithin(execute(ctx), 10000, "execute");
  assert.equal(result.errorCode, "cancelled");
  assert.equal(result.clearSession, true);
  assert.equal(meta.length, 1);
  assert.equal(outputDirs.length, 2);
  for (const directory of outputDirs) await assert.rejects(fs.stat(directory));
});

test("logs a redacted warning for an error that coincides with a cancel", async (t) => {
  const harness = await makeHarness(t);
  const { ctx, logs } = cancellableContext(t, harness, "run-cancel-error", (controller) => ({
    onMeta: async () => {
      controller.abort();
      throw new Error("could not record invocation: Authorization: Bearer example-credential");
    },
  }));
  const result = await execute(ctx);
  assert.equal(result.errorCode, "cancelled");
  const warning = logs.find((entry) => entry.chunk.startsWith("[paperclip-vibe]"));
  assert.match(warning?.chunk ?? "", /could not record invocation/);
  assert.equal(warning?.chunk.includes("example-credential"), false);
});

test("reconciles managed skill links on the run path when the catalog shrinks", async (t) => {
  const harness = await makeHarness(t);
  const source = path.join(harness.root, "extra-source");
  await fs.mkdir(source, { recursive: true });
  await fs.writeFile(path.join(source, "SKILL.md"), "---\nname: extra\n---\n");
  harness.config.paperclipRuntimeSkills = [{ key: "example/extra", runtimeName: "extra", source }];
  harness.config.paperclipSkillSync = { desiredSkills: ["example/extra"] };
  const link = path.join(harness.vibeHome, "skills", "extra");
  await execute(makeContext(harness).ctx);
  assert.equal(await fs.readlink(link), source);
  assert.equal((await captures(harness)).length, 1);
  // The catalog shrinks while the stored preference still desires the key:
  // the run path removes the verified-owned link and warns.
  harness.config.paperclipRuntimeSkills = [];
  const { ctx, logs } = makeContext(harness);
  await execute(ctx);
  await assert.rejects(fs.lstat(link));
  assert.ok(logs.some((entry) => entry.chunk.includes("no longer in the Paperclip catalog")));
  assert.equal((await captures(harness)).length, 2);
});

test("fails the run before spawn when the operational skill cannot be mounted", async (t) => {
  const harness = await makeHarness(t);
  const source = path.join(harness.root, "operational-source");
  await fs.mkdir(source, { recursive: true });
  await fs.writeFile(path.join(source, "SKILL.md"), "---\nname: paperclip\n---\n");
  harness.config.paperclipRuntimeSkills = [
    { key: "paperclipai/paperclip/paperclip", runtimeName: "paperclip", source },
  ];
  // A user-owned directory occupies the operational skill's name.
  await fs.mkdir(path.join(harness.vibeHome, "skills", "paperclip"), { recursive: true });
  const result = await execute(makeContext(harness).ctx);
  assert.equal(result.errorCode, "vibe_adapter_setup_error");
  assert.equal(result.errorFamily, "configuration");
  assert.match(result.errorMessage ?? "", /paperclipai\/paperclip\/paperclip/);
  assert.equal((await captures(harness)).length, 0);
});

test("runs with a warning when a usable older operational skill is mounted", async (t) => {
  const harness = await makeHarness(t);
  // Pre-upgrade residue: a legacy link to v1, no state file, catalog on v2.
  const v1 = path.join(harness.root, "operational-v1");
  const v2 = path.join(harness.root, "operational-v2");
  for (const dir of [v1, v2]) {
    await fs.mkdir(dir, { recursive: true });
    await fs.writeFile(path.join(dir, "SKILL.md"), "---\nname: paperclip\n---\n");
  }
  await fs.mkdir(path.join(harness.vibeHome, "skills"), { recursive: true });
  await fs.symlink(v1, path.join(harness.vibeHome, "skills", "paperclip"));
  harness.config.paperclipRuntimeSkills = [
    { key: "paperclipai/paperclip/paperclip", runtimeName: "paperclip", source: v2 },
  ];
  const { ctx, logs } = makeContext(harness);
  const result = await execute(ctx);
  // The mounted v1 skill is usable, so the run proceeds with a warning
  // instead of bricking the upgrade (main warned and ran too).
  assert.equal((await captures(harness)).length, 1);
  assert.notEqual(result.errorCode, "vibe_adapter_setup_error");
  assert.ok(logs.some((entry) => entry.chunk.includes("different from the catalog selection")));
});
