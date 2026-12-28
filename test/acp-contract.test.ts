import assert from "node:assert/strict";
import fs from "node:fs/promises";
import { createRequire } from "node:module";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";
import { parseAcpxStdoutLine as engineParser } from "@paperclipai/adapter-utils/acpx-engine/ui";
import { createServerAdapter } from "../src/server/index.js";
import { loadCreateAcpRuntime } from "../src/server/acp/launch.js";
import { isSupportedVibeAcpVersion } from "../src/server/acp/settings.js";
import { createStdoutParser, parseAcpxStdoutLine } from "../src/ui-parser.js";
import { testEnvironment } from "../src/server/test.js";
import { execute } from "../src/server/dispatch.js";
import { makeAcpHarness, fakeLog, prompts, runAcp, spawns, FAKE_ACP } from "./helpers/acp-harness.js";

const ROOT = fileURLToPath(new URL("../", import.meta.url));
const require = createRequire(import.meta.url);

/*
 * Contract tests: what the prototype relies on the pinned SDK to provide.
 * When one of them fails after a dependency bump, the prototype's assumptions
 * about the shared engine need re-checking, not just the test.
 */

test("the SDK is pinned exactly and bundles the acpx the engine was verified with", async () => {
  const pkg = JSON.parse(await fs.readFile(path.join(ROOT, "package.json"), "utf8"));
  assert.equal(pkg.dependencies["@paperclipai/adapter-utils"], "2026.1214.0");
  const installed = JSON.parse(await fs.readFile(path.join(ROOT, "node_modules/@paperclipai/adapter-utils/package.json"), "utf8"));
  assert.equal(installed.version, "2026.1214.0");
  assert.equal(installed.dependencies.acpx, "0.22.0");
  const acpx = JSON.parse(await fs.readFile(path.join(ROOT, "node_modules/@paperclipai/adapter-utils/node_modules/acpx/package.json"), "utf8"));
  assert.equal(acpx.version, "0.22.0");
});

test("the engine entry points the prototype uses resolve and keep their shape", async () => {
  const execute = await import("@paperclipai/adapter-utils/acpx-engine/execute");
  const codec = await import("@paperclipai/adapter-utils/acpx-engine/session-codec");
  const stock = await import("@paperclipai/adapter-utils/acpx-engine/stock-runtime-options");
  assert.equal(typeof execute.createAcpxEngineExecutor, "function");
  assert.equal(typeof codec.sessionCodec.deserialize, "function");
  assert.equal(typeof stock.stockAcpRuntimeOptions, "function");
  assert.equal(typeof stock.assertNoHostAcpxAuthEnvironment, "function");
  // The hook the launcher relies on: the stock options apply the launch
  // environment first and call the supplied spawnAgent last.
  let seen: { env?: NodeJS.ProcessEnv } | null = null;
  const options = stock.stockAcpRuntimeOptions({
    agentEnvironment: () => ({ FROM_ENGINE: "1" }),
    spawnAgent: (input: { options: { env?: NodeJS.ProcessEnv } }) => {
      seen = input.options;
      return {} as never;
    },
  } as never) as unknown as { spawnAgent: (input: unknown) => unknown };
  options.spawnAgent({ command: "x", args: [], options: { env: { FROM_SPAWN: "1" } } });
  assert.deepEqual(seen!.env, { FROM_ENGINE: "1" });
});

test("acpx's runtime factory is reachable only through the engine's own install", async () => {
  assert.equal(typeof (await loadCreateAcpRuntime()), "function");
  // Upstream gap: neither of these resolves from this package.
  assert.throws(() => require.resolve("acpx/runtime"), /Cannot find module/);
  assert.throws(() => require.resolve("@paperclipai/adapter-utils/acpx-engine"), /directory import|Cannot find|not defined|resolve/i);
});

test("only Vibe 3.2.8 and later 3.2 patch releases are supported", () => {
  for (const version of ["3.2.8", "3.2.9", "3.2.10", "3.2.8-rc1"]) assert.equal(isSupportedVibeAcpVersion(version), true, version);
  for (const version of ["3.2.7", "3.2", "3.1.9", "3.3.0", "4.0.0", "2.9.4", "", "3.2.x"]) assert.equal(isSupportedVibeAcpVersion(version), false, version);
});

test("the browser parser has no runtime imports and renders every ACP event the engine's parser does", async () => {
  for (const file of ["src/ui-parser.ts"]) {
    const source = await fs.readFile(path.join(ROOT, file), "utf8");
    const imports = [...source.matchAll(/^import\s+(type\s+)?[^;]*from\s+"([^"]+)"/gm)];
    for (const [, typeOnly, specifier] of imports) {
      assert.ok(typeOnly, `${file} imports ${specifier} at runtime`);
    }
  }
  const ts = "2026-01-01T00:00:00.000Z";
  const lines = [
    { type: "acpx.session", agent: "custom", mode: "persistent", permissionMode: "deny-all", acpSessionId: "s1" },
    { type: "acpx.text_delta", text: "hello", channel: "output" },
    { type: "acpx.text_delta", text: "hmm", channel: "thought" },
    { type: "acpx.text_delta", text: "" },
    { type: "acpx.tool_call", name: "bash", toolCallId: "t1", status: "completed", text: "ls", input: { command: "ls" } },
    { type: "acpx.tool_call", name: "read", id: "t2", status: "pending" },
    { type: "acpx.tool_result", toolUseId: "t1", content: { a: 1 } },
    { type: "acpx.tool_result", name: "bash", error: "boom" },
    { type: "acpx.safety_notice", eventType: "x", title: "T", summary: "S" },
    { type: "acpx.status", text: "working", used: 10, size: 100 },
    { type: "acpx.result", summary: "done", inputTokens: 1, outputTokens: 2, costUsd: 0.5, errors: ["e"] },
    { type: "acpx.error", message: "bad" },
    { type: "acpx.other", message: "m" },
    { type: "unknown" },
  ].map((value) => JSON.stringify(value));
  for (const line of [...lines, "not json", "[]", "null"]) {
    assert.deepEqual(parseAcpxStdoutLine(line, ts), engineParser(line, ts), line);
  }
  const parser = createStdoutParser();
  assert.deepEqual(parser.parseLine(lines[1]!, ts), engineParser(lines[1]!, ts), "ACP lines reach the engine parser through the adapter's parser");
  assert.equal(parser.parseLine(JSON.stringify({ role: "assistant", content: "cli line" }), ts)[0]?.kind, "assistant", "CLI lines still parse");
});

test("the adapter keeps the CLI engine unless an agent opts into ACP", async (t) => {
  const adapter = createServerAdapter();
  assert.equal(adapter.requiresMaterializedRuntimeSkills, true);
  const field = adapter.getConfigSchema?.();
  assert.ok(field);
  const schema = await field;
  const engine = schema.fields.find((entry) => entry.key === "executionEngine");
  assert.equal(engine?.default, "cli");
  const harness = await makeAcpHarness(t, { executionEngine: "bogus" });
  const rejected = await execute(contextFor(harness));
  assert.match(String(rejected.errorMessage), /executionEngine must be one of/);
  assert.equal(spawns(await fakeLog(harness)).length, 0);
  // Unset: the CLI engine runs; with a non-Vibe command it fails as the CLI engine does.
  const cli = await makeAcpHarness(t, { executionEngine: undefined, command: FAKE_ACP });
  const result = await execute(contextFor(cli));
  assert.match(String(result.errorMessage), /Vibe --help|flags|help/i);
});

test("an agent that opts into ACP runs through the ACP engine, not the CLI", async (t) => {
  const harness = await makeAcpHarness(t);
  const ctx = { ...(contextFor(harness) as object), context: { taskId: "T-1", marker: "do the task" }, authToken: "paperclip-run-jwt-1", onMeta: async () => {} } as never;
  const result = await execute(ctx);
  assert.equal(result.errorMessage ?? null, null, JSON.stringify(result));
  assert.equal(result.exitCode, 0);
  assert.equal(prompts(await fakeLog(harness)).length, 1, "the prompt reached vibe-acp");
  assert.ok((result.resultJson as { acp?: unknown } | undefined)?.acp, "the result carries the ACP engine's evidence");
});

function contextFor(harness: Awaited<ReturnType<typeof makeAcpHarness>>) {
  return {
    runId: "run-1",
    agent: { id: "agent-1", companyId: "company-1", name: "Vibe", adapterType: "mistral_vibe_local", adapterConfig: harness.config },
    runtime: { sessionId: null, sessionParams: null, sessionDisplayId: null, taskKey: "t" },
    config: harness.config,
    context: { taskId: "T-1" },
    onLog: async () => {},
  } as never;
}

test("engine settings are an allowlist: agent config cannot weaken the permission policy or swap the command", async (t) => {
  const harness = await makeAcpHarness(t, {
    permissionMode: "approve-all",
    nonInteractivePermissions: "approve",
    agentCommand: "/bin/false",
    mode: "oneshot",
    stateDir: "/tmp/not-the-state-dir",
    warmHandleIdleMs: 600000,
    timeoutSec: 60,
  });
  const { result } = await runAcp(harness, { marker: "PERMISSION" });
  assert.equal(result.errorMessage ?? null, null, JSON.stringify(result));
  const entries = await fakeLog(harness);
  assert.equal(spawns(entries).length, 1, "the configured acpCommand ran, not agentCommand");
  const outcome = entries.find((entry) => entry.ev === "permission_outcome")?.outcome as { outcome: { outcome: string; optionId?: string } };
  assert.equal(outcome.outcome.optionId, "reject_once", "deny-all");
  assert.notEqual(result.sessionParams?.stateDir, "/tmp/not-the-state-dir");
  assert.equal(prompts(entries).length, 1);
});

test("the environment test checks ACP readiness with no model request", async (t) => {
  const harness = await makeAcpHarness(t);
  const ctx = (config: Record<string, unknown>) => ({ companyId: "company-1", adapterType: "mistral_vibe_local", config }) as never;
  const ok = await testEnvironment(ctx(harness.config));
  assert.equal(ok.status, "pass", JSON.stringify(ok.checks));
  assert.ok(ok.checks.some((check) => check.code === "acp_initialize" && /3\.2\.8/.test(check.message)));
  assert.ok(ok.checks.some((check) => check.code === "billing_identity" && /metered API/.test(check.message)));
  assert.ok(ok.checks.some((check) => check.code === "trust" && check.level === "info" && /not applied/.test(check.message)), "the default trustWorkspace is not honored over ACP, and the test says so");
  assert.equal(prompts(await fakeLog(harness)).length, 0);
  assert.equal((await fakeLog(harness)).filter((entry) => entry.ev === "rpc").map((entry) => entry.method).join(), "initialize");
  const untrusted = await testEnvironment(ctx({ ...harness.config, trustWorkspace: false }));
  assert.ok(!untrusted.checks.some((check) => check.code === "trust"), "nothing to say when trust was not asked for");

  const old = await makeAcpHarness(t, {}, { FAKE_VERSION: "3.1.0" });
  const refused = await testEnvironment(ctx(old.config));
  assert.equal(refused.status, "fail");
  assert.ok(refused.checks.some((check) => check.code === "acp_initialize" && check.level === "error"));

  const unsupported = await testEnvironment(ctx({ ...harness.config, maxPrice: 1 }));
  assert.equal(unsupported.status, "fail");
  assert.ok(unsupported.checks.some((check) => check.code === "acp_settings" && check.level === "error"));

  const missing = await testEnvironment(ctx({ ...harness.config, acpCommand: "no-such-vibe-acp" }));
  assert.equal(missing.status, "fail");
  assert.ok(missing.checks.some((check) => check.code === "acp_command"));

  const managed = await testEnvironment(ctx({ ...harness.config, env: { ...(harness.config.env as object), PAPERCLIP_API_KEY: "x" } }));
  assert.equal(managed.status, "fail", "a run refuses a key Paperclip manages, so the test does too");
  assert.ok(managed.checks.some((check) => check.code === "env" && check.level === "error"));

  const auto = await testEnvironment(ctx({ ...harness.config, approvalPolicy: "auto-approve" }));
  assert.ok(auto.checks.some((check) => check.code === "approval" && check.level === "warn"));

  const keyless = await makeAcpHarness(t);
  (keyless.config.env as Record<string, string>).MISTRAL_API_KEY = "";
  const unknown = await testEnvironment(ctx(keyless.config));
  assert.ok(unknown.checks.some((check) => check.code === "billing_identity" && /unknown/.test(check.message)));
});

test("the environment test fails while the server holds credentials the engine refuses to start an agent with", async (t) => {
  const harness = await makeAcpHarness(t);
  const ctx = { companyId: "company-1", adapterType: "mistral_vibe_local", config: harness.config } as never;
  process.env.ACPX_AUTH_TEST_ONLY = "1";
  try {
    const result = await testEnvironment(ctx);
    assert.equal(result.status, "fail", JSON.stringify(result.checks));
    assert.ok(result.checks.some((check) => check.code === "acpx_auth_env" && check.level === "error" && /ACPX_AUTH_TEST_ONLY/.test(check.message)), JSON.stringify(result.checks));
    assert.equal(spawns(await fakeLog(harness)).length, 0, "no agent was started for a probe that every run would contradict");
    const { result: run } = await runAcp(harness);
    assert.equal(run.errorCode, "acpx_auth_required", "a run refuses for the same reason");
  } finally {
    delete process.env.ACPX_AUTH_TEST_ONLY;
  }
  assert.equal((await testEnvironment(ctx)).status, "pass");
});

test("the environment test keeps configured credentials out of an agent's startup error", async (t) => {
  const harness = await makeAcpHarness(t);
  const script = path.join(harness.root, "crashing-vibe-acp");
  // The key ends 295 characters before the end of the output, so the last 300 characters the report keeps would start inside it.
  await fs.writeFile(script, `#!/bin/sh\n{ printf '%05000d' 0 | tr 0 a; printf '%s' "$MISTRAL_API_KEY"; printf '%0295d' 0 | tr 0 c; } >&2\nexit 3\n`, { mode: 0o755 });
  const result = await testEnvironment({ companyId: "company-1", adapterType: "mistral_vibe_local", config: { ...harness.config, acpCommand: script } } as never);
  const check = result.checks.find((entry) => entry.code === "acp_initialize");
  assert.equal(check?.level, "error");
  assert.match(String(check?.message), /exited with code 3/);
  assert.doesNotMatch(String(check?.message), /synthetic|mistral-key|-key/, "no part of the credential, whole or cut");
  assert.match(String(check?.message), /exited with code 3 before answering initialize: .*c{100}$/, "the report carries the end of the agent's output");
});

test("the environment test reports a throwaway home it cannot create instead of throwing", async (t) => {
  const harness = await makeAcpHarness(t);
  const { vibeHome: _explicit, ...withoutHome } = harness.config;
  t.mock.method(fs, "mkdtemp", async () => {
    throw Object.assign(new Error("ENOSPC: no space left on device"), { code: "ENOSPC" });
  });
  const result = await testEnvironment({ companyId: "company-1", adapterType: "mistral_vibe_local", config: withoutHome } as never);
  assert.equal(result.status, "fail");
  assert.ok(result.checks.some((check) => check.code === "acp_initialize" && check.level === "error" && /no space left/.test(check.message)), JSON.stringify(result.checks));
});

test("the environment test finds the agent command through the PATH the agent is configured with", async (t) => {
  const harness = await makeAcpHarness(t);
  const bin = path.join(harness.root, "bin");
  await fs.mkdir(bin);
  await fs.symlink(FAKE_ACP, path.join(bin, "configured-vibe-acp"));
  const env = harness.config.env as Record<string, string>;
  const config = { ...harness.config, acpCommand: "configured-vibe-acp", env: { ...env, PATH: `${bin}${path.delimiter}${process.env.PATH}` } };
  const found = await testEnvironment({ companyId: "company-1", adapterType: "mistral_vibe_local", config } as never);
  assert.equal(found.status, "pass", JSON.stringify(found.checks));
  const hostOnly = await testEnvironment({ companyId: "company-1", adapterType: "mistral_vibe_local", config: { ...config, env } } as never);
  assert.ok(hostOnly.checks.some((check) => check.code === "acp_command" && check.level === "error"), "the host's own PATH does not know the command");
});

test("the environment test never starts the agent in a home nobody chose, and removes the one it made", { skip: process.platform === "win32" }, async (t) => {
  const harness = await makeAcpHarness(t);
  const seen = path.join(harness.root, "seen-home");
  const script = path.join(harness.root, "recording-vibe-acp");
  await fs.writeFile(script, `#!/bin/sh\nprintf '%s' "$VIBE_HOME" > '${seen}'\nexec '${FAKE_ACP}'\n`, { mode: 0o755 });
  const { vibeHome: _explicit, ...withoutHome } = harness.config;
  // No agent is known to the host's environment test, so no home can be resolved; an agent that is known has a dedicated one that may not exist yet.
  for (const [label, context] of [["no agent", {}], ["a dedicated home", { agentId: "agent-1" }]] as const) {
    await fs.rm(seen, { force: true });
    const result = await testEnvironment({ companyId: "company-1", adapterType: "mistral_vibe_local", config: { ...withoutHome, acpCommand: script }, ...context } as never);
    assert.equal(result.status, "pass", `${label}: ${JSON.stringify(result.checks)}`);
    const home = await fs.readFile(seen, "utf8");
    assert.ok(home.startsWith(path.join(os.tmpdir(), "vibe-acp-probe-")), `${label}: ${home}`);
    await assert.rejects(fs.stat(home), `${label}: the throwaway home is removed`);
  }
  // A dedicated home that exists is the one a run uses, so it is the one that is checked.
  const dedicated = path.join(process.env.PAPERCLIP_HOME as string, "instances", process.env.PAPERCLIP_INSTANCE_ID || "default", "vibe-homes", "company-1", "agent-1");
  await fs.mkdir(dedicated, { recursive: true, mode: 0o700 });
  await fs.rm(seen, { force: true });
  const existing = await testEnvironment({ companyId: "company-1", adapterType: "mistral_vibe_local", config: { ...withoutHome, acpCommand: script }, agentId: "agent-1" } as never);
  assert.equal(existing.status, "pass", JSON.stringify(existing.checks));
  assert.equal(await fs.readFile(seen, "utf8"), dedicated);
  // A home the operator chose is used as it is.
  await fs.rm(seen, { force: true });
  const explicit = await testEnvironment({ companyId: "company-1", adapterType: "mistral_vibe_local", config: { ...harness.config, acpCommand: script } } as never);
  assert.equal(explicit.status, "pass", JSON.stringify(explicit.checks));
  assert.equal(await fs.readFile(seen, "utf8"), harness.vibeHome);
  // A home the operator named that does not exist yet is not created by a diagnostic.
  await fs.rm(seen, { force: true });
  const notYet = path.join(harness.root, "not-yet-created-home");
  const missing = await testEnvironment({ companyId: "company-1", adapterType: "mistral_vibe_local", config: { ...harness.config, acpCommand: script, vibeHome: notYet } } as never);
  assert.equal(missing.status, "pass", JSON.stringify(missing.checks));
  assert.ok((await fs.readFile(seen, "utf8")).startsWith(path.join(os.tmpdir(), "vibe-acp-probe-")));
  await assert.rejects(fs.stat(notYet), "the named home was not created");
});
