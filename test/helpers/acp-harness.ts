import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import type { TestContext } from "node:test";
import type { AdapterExecutionContext, AdapterExecutionResult } from "@paperclipai/adapter-utils";
import { executeAcp } from "../../src/server/acp/execute.js";
import { type } from "../../src/metadata.js";

export const FAKE_ACP = fileURLToPath(new URL("../fixtures/fake-vibe-acp.mjs", import.meta.url));

export interface AcpHarness {
  root: string;
  cwd: string;
  vibeHome: string;
  fakeLog: string;
  config: Record<string, unknown>;
}

export interface FakeLogEntry {
  ev: string;
  pid: number;
  [key: string]: unknown;
}

// A test may make several harnesses; the value to restore is the one before the first.
let liveHarnesses = 0;
let originalPaperclipHome: string | undefined;

/** A temporary Paperclip instance, workspace and Vibe home; the engine's state dir lives under PAPERCLIP_HOME. */
export async function makeAcpHarness(t: TestContext, overrides: Record<string, unknown> = {}, env: Record<string, string> = {}): Promise<AcpHarness> {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), "vibe-acp-test-"));
  if (liveHarnesses === 0) originalPaperclipHome = process.env.PAPERCLIP_HOME;
  liveHarnesses += 1;
  process.env.PAPERCLIP_HOME = path.join(root, "paperclip");
  t.after(async () => {
    liveHarnesses -= 1;
    if (liveHarnesses === 0) {
      if (originalPaperclipHome === undefined) delete process.env.PAPERCLIP_HOME;
      else process.env.PAPERCLIP_HOME = originalPaperclipHome;
    }
    await fs.rm(root, { recursive: true, force: true });
  });
  const cwd = path.join(root, "workspace");
  const vibeHome = path.join(root, "vibe-home");
  const fakeLog = path.join(root, "fake.log");
  await fs.mkdir(cwd, { recursive: true });
  await fs.mkdir(vibeHome, { recursive: true });
  const config = {
    executionEngine: "acp-experimental",
    cwd,
    vibeHome,
    acpCommand: FAKE_ACP,
    timeoutSec: 60,
    promptTemplate: "{{context.marker}}",
    ...overrides,
    env: { MISTRAL_API_KEY: "synthetic-mistral-key", FAKE_LOG: fakeLog, ...env },
  };
  return { root, cwd, vibeHome, fakeLog, config };
}

export interface RunOptions {
  runId?: string;
  marker?: string;
  sessionParams?: Record<string, unknown> | null;
  authToken?: string;
  agentIdentity?: { keyId: string; publicKeyPem: string; privateKeyPem: string };
  signal?: AbortSignal;
  mcpServers?: Array<{ name: string; url: string; token: string; connectionId: string }>;
  context?: Record<string, unknown>;
  onSpawn?: (pid: number, meta: { pid: number; processGroupId: number | null }) => void;
  onCancellationReady?: () => Promise<void>;
  /** Runs after the chunk is recorded; may throw, as a failing host log sink does. */
  onLog?: (stream: string, chunk: string) => Promise<void> | void;
  /** Further fields of the host's execution context (for example `observability` or `runtimeTools`). */
  extra?: Record<string, unknown>;
}

export async function runAcp(harness: AcpHarness, options: RunOptions = {}): Promise<{ result: AdapterExecutionResult; logs: string[]; metas: unknown[] }> {
  const logs: string[] = [];
  const metas: unknown[] = [];
  const ctx = {
    runId: options.runId ?? "run-1",
    agent: { id: "agent-1", companyId: "company-1", name: "Vibe", adapterType: type, adapterConfig: harness.config },
    runtime: { sessionId: null, sessionParams: options.sessionParams ?? null, sessionDisplayId: null, taskKey: "task-key" },
    config: harness.config,
    context: { taskId: "TASK-1", wakeReason: "issue_assigned", marker: options.marker ?? "do the task", ...options.context },
    authToken: options.authToken ?? "paperclip-run-jwt-1",
    ...(options.agentIdentity ? { agentIdentity: options.agentIdentity } : {}),
    signal: options.signal,
    onCancellationReady: options.onCancellationReady ?? (async () => {}),
    onLog: async (stream: string, chunk: string) => {
      logs.push(chunk);
      await options.onLog?.(stream, chunk);
    },
    onMeta: async (meta: unknown) => void metas.push(meta),
    onSpawn: async (spawned: { pid: number; processGroupId: number | null }) => options.onSpawn?.(spawned.pid, spawned),
    ...(options.mcpServers ? { runtimeMcp: { getServers: () => options.mcpServers! } } : {}),
    ...options.extra,
  } as unknown as AdapterExecutionContext;
  const result = await executeAcp(ctx);
  return { result, logs, metas };
}

export async function fakeLog(harness: AcpHarness): Promise<FakeLogEntry[]> {
  const text = await fs.readFile(harness.fakeLog, "utf8").catch(() => "");
  return text.split("\n").filter(Boolean).map((line) => JSON.parse(line) as FakeLogEntry);
}

export const prompts = (entries: FakeLogEntry[]) => entries.filter((entry) => entry.ev === "prompt");
export const spawns = (entries: FakeLogEntry[]) => entries.filter((entry) => entry.ev === "spawn");
