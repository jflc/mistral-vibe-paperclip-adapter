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
      MISTRAL_API_KEY: "test-key",
      ...envOverrides,
    },
  };
  return { root, cwd, vibeHome, capturePath, config };
}

function makeContext(harness: Harness, sessionParams: Record<string, unknown> | null = null, runId = "run-123") {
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
  } as AdapterExecutionContext;
  return { ctx, logs, meta };
}

async function captures(harness: Harness): Promise<Capture[]> {
  const content = await fs.readFile(harness.capturePath, "utf8").catch(() => "");
  return content.split(/\r?\n/).filter(Boolean).map((line) => JSON.parse(line) as Capture);
}

function argValue(capture: Capture | undefined, flag: string): string | undefined {
  if (!capture) return undefined;
  const index = capture.args.indexOf(flag);
  return index >= 0 ? capture.args[index + 1] : undefined;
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
  const stale = {
    version: 1,
    sessionId: "123e4567-e89b-42d3-a456-426614174000",
    cwd: harness.cwd,
    vibeHome: harness.vibeHome,
  };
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
