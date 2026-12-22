import assert from "node:assert/strict";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import test, { after, type TestContext } from "node:test";
import { fileURLToPath } from "node:url";
import type { AdapterExecutionContext, AdapterSkillContext } from "@paperclipai/adapter-utils";
import { defaultVibeHome, readConfig } from "../src/server/config.js";
import { execute } from "../src/server/execute.js";
import { buildEnvironment } from "../src/server/runtime.js";
import { createSessionParams } from "../src/server/session.js";
import { skillLinksStatePath } from "../src/server/skill-state.js";
import { listSkills, syncSkills } from "../src/server/skills.js";
import { testEnvironment } from "../src/server/test.js";
import { type } from "../src/metadata.js";

const FAKE_VIBE = fileURLToPath(new URL("./fixtures/fake-vibe.mjs", import.meta.url));
const SCOPE = { companyId: "company-1", agentId: "agent-1" };

// Never touch the real Paperclip or Vibe homes: everything lives under one temp root.
const SANDBOX = await fs.mkdtemp(path.join(os.tmpdir(), "vibe-home-test-"));
process.env.PAPERCLIP_HOME = path.join(SANDBOX, "paperclip");
process.env.PAPERCLIP_INSTANCE_ID = "test";
after(() => fs.rm(SANDBOX, { recursive: true, force: true }));

interface Harness {
  cwd: string;
  capturePath: string;
  config: Record<string, unknown>;
}

async function makeHarness(t: TestContext, config: Record<string, unknown> = {}, env: Record<string, string> = {}): Promise<Harness> {
  const root = await fs.mkdtemp(path.join(SANDBOX, "case-"));
  const cwd = path.join(root, "workspace");
  const capturePath = path.join(root, "captures.ndjson");
  await fs.mkdir(cwd, { recursive: true });
  return {
    cwd,
    capturePath,
    config: { cwd, command: FAKE_VIBE, env: { CAPTURE_PATH: capturePath, MISTRAL_API_KEY: "test-key", ...env }, ...config },
  };
}

function makeContext(harness: Harness, scope = SCOPE, sessionParams: Record<string, unknown> | null = null, sessionId: string | null = null) {
  const logs: string[] = [];
  const ctx = {
    runId: "run-1",
    agent: { id: scope.agentId, companyId: scope.companyId, name: "Agent", adapterType: type, adapterConfig: harness.config },
    runtime: { sessionId, sessionParams, sessionDisplayId: null, taskKey: null },
    config: harness.config,
    context: { taskId: "task-1" },
    onLog: async (_stream: "stdout" | "stderr", chunk: string) => {
      logs.push(chunk);
    },
    onMeta: async () => {},
  } as unknown as AdapterExecutionContext;
  return { ctx, logs };
}

async function captured(harness: Harness): Promise<Array<{ args: string[]; vibeHome: string }>> {
  const text = await fs.readFile(harness.capturePath, "utf8").catch(() => "");
  return text.split("\n").filter(Boolean).map((line) => JSON.parse(line));
}

function skillContext(harness: Harness, scope = SCOPE): AdapterSkillContext {
  return { ...scope, adapterType: type, config: harness.config };
}

async function addSkill(harness: Harness): Promise<string> {
  const source = path.join(path.dirname(harness.cwd), "extra-source");
  await fs.mkdir(source, { recursive: true });
  await fs.writeFile(path.join(source, "SKILL.md"), "---\nname: extra\n---\n");
  harness.config.paperclipRuntimeSkills = [{ key: "example/extra", runtimeName: "extra", source }];
  harness.config.paperclipSkillSync = { desiredSkills: ["example/extra"] };
  return source;
}

test("default homes are scoped by company and agent and stable across calls", () => {
  const home = defaultVibeHome(SCOPE);
  assert.equal(home, defaultVibeHome({ ...SCOPE }));
  assert.ok(home.startsWith(path.join(SANDBOX, "paperclip", "instances", "test") + path.sep));
  const others = [
    defaultVibeHome({ companyId: "company-1", agentId: "agent-2" }),
    defaultVibeHome({ companyId: "company-2", agentId: "agent-1" }),
    // A naive "company-agent" join would collide these two pairs.
    defaultVibeHome({ companyId: "a-b", agentId: "c" }),
    defaultVibeHome({ companyId: "a", agentId: "b-c" }),
  ];
  assert.equal(new Set([home, ...others]).size, others.length + 1);
});

test("rejects ids that cannot form a safe home directory", () => {
  for (const bad of ["", " ", "..", ".", "a/b", "a\\b", "../escape", ".hidden", "x".repeat(129)]) {
    assert.throws(() => defaultVibeHome({ companyId: SCOPE.companyId, agentId: bad }), /agentId is not a safe directory name/, bad);
    assert.throws(() => defaultVibeHome({ companyId: bad, agentId: SCOPE.agentId }), /companyId is not a safe directory name/, bad);
  }
});

test("an explicit vibeHome wins, including ~/.vibe, and is not validated against ids", () => {
  assert.equal(readConfig({ cwd: "/w", vibeHome: "/data/home" }, SCOPE).vibeHome, "/data/home");
  assert.equal(readConfig({ cwd: "/w", vibeHome: "~/.vibe" }, SCOPE).vibeHome, path.join(os.homedir(), ".vibe"));
  assert.equal(readConfig({ cwd: "/w", vibeHome: "/data/home" }, { companyId: "..", agentId: "" }).vibeHome, "/data/home");
});

test("an unset or blank vibeHome resolves to the dedicated home, never a shared one", () => {
  for (const vibeHome of [undefined, "", "   "]) {
    assert.equal(readConfig({ cwd: "/w", vibeHome }, SCOPE).vibeHome, defaultVibeHome(SCOPE));
  }
  assert.throws(() => readConfig({ cwd: "/w" }, { companyId: "company-1", agentId: "../x" }), /safe directory name/);
});

test("runs, skills and diagnostics share one default home that stays the same across heartbeats", async (t) => {
  const harness = await makeHarness(t);
  const source = await addSkill(harness);
  const home = defaultVibeHome(SCOPE);
  const first = makeContext(harness);
  const firstResult = await execute(first.ctx);
  assert.equal(firstResult.errorMessage, null);
  assert.ok(first.logs.some((chunk) => chunk.includes(home)));
  assert.equal((await fs.stat(home)).mode & 0o777, 0o700);
  assert.equal(await fs.readlink(path.join(home, "skills", "extra")), source);
  await fs.stat(skillLinksStatePath(home, SCOPE));
  const snapshot = await listSkills(skillContext(harness));
  assert.equal(snapshot.entries.find((entry) => entry.key === "example/extra")?.state, "installed");
  assert.deepEqual(snapshot.warnings, []);
  const second = await execute(makeContext(harness, SCOPE, firstResult.sessionParams ?? null).ctx);
  assert.equal(second.errorMessage, null);
  const runs = await captured(harness);
  assert.deepEqual(runs.map((run) => run.vibeHome), [home, home]);
  assert.equal(runs[1]?.args.includes("--resume"), true);
});

test("a skill sync before the first run creates the default home private to its owner", async (t) => {
  const harness = await makeHarness(t);
  await addSkill(harness);
  const scope = { companyId: "company-s", agentId: "agent-s" };
  const home = defaultVibeHome(scope);
  await syncSkills(skillContext(harness, scope), ["example/extra"]);
  assert.equal((await fs.stat(home)).mode & 0o777, 0o700);
  assert.equal((await fs.stat(path.join(home, "skills"))).isDirectory(), true);
});

test("a default home that already exists with wider permissions is tightened on the next run", async (t) => {
  const harness = await makeHarness(t);
  const scope = { companyId: "company-p", agentId: "agent-p" };
  const home = defaultVibeHome(scope);
  await fs.mkdir(home, { recursive: true, mode: 0o755 });
  await fs.chmod(home, 0o755);
  const result = await execute(makeContext(harness, scope).ctx);
  assert.equal(result.errorMessage, null);
  assert.equal((await fs.stat(home)).mode & 0o777, 0o700);
});

test("an explicit vibeHome still runs when the ids could not form a default home", async (t) => {
  const explicit = path.join(SANDBOX, "explicit-unsafe-ids");
  const harness = await makeHarness(t, { vibeHome: explicit });
  await fs.mkdir(explicit, { recursive: true });
  const result = await execute(makeContext(harness, { companyId: "company-1", agentId: "../escape" }).ctx);
  assert.equal(result.errorMessage, null);
  assert.deepEqual((await captured(harness)).map((run) => run.vibeHome), [explicit]);
});

test("two agents never share a home, sessions, or skill links", async (t) => {
  const harness = await makeHarness(t);
  await addSkill(harness);
  const other = { companyId: "company-1", agentId: "agent-2" };
  const first = await execute(makeContext(harness).ctx);
  const second = await execute(makeContext(harness, other, first.sessionParams ?? null).ctx);
  assert.equal(second.errorMessage, null);
  const runs = await captured(harness);
  assert.deepEqual(runs.map((run) => run.vibeHome), [defaultVibeHome(SCOPE), defaultVibeHome(other)]);
  // The first agent's session lives in its own home, so the second starts fresh.
  assert.equal(runs[1]?.args.includes("--resume"), false);
  await fs.lstat(path.join(defaultVibeHome(other), "skills", "extra"));
});

test("an explicit vibeHome is used as is, creates no default home, and keeps its sessions", async (t) => {
  const explicit = path.join(SANDBOX, "explicit-home");
  const harness = await makeHarness(t, { vibeHome: explicit });
  const scope = { companyId: "company-x", agentId: "agent-explicit" };
  await fs.mkdir(explicit, { recursive: true });
  const first = await execute(makeContext(harness, scope).ctx);
  const second = await execute(makeContext(harness, scope, first.sessionParams ?? null).ctx);
  assert.equal(second.errorMessage, null);
  const runs = await captured(harness);
  assert.deepEqual(runs.map((run) => run.vibeHome), [explicit, explicit]);
  assert.equal(runs[1]?.args.includes("--resume"), true);
  await assert.rejects(fs.stat(defaultVibeHome(scope)));
});

test("sessions from a previous shared home are not resumed or touched after the switch", async (t) => {
  const shared = path.join(SANDBOX, "shared-home");
  const journal = path.join(shared, "logs", "session.json");
  await fs.mkdir(path.dirname(journal), { recursive: true });
  await fs.writeFile(journal, "keep");
  const harness = await makeHarness(t);
  const scope = { companyId: "company-t", agentId: "agent-t" };
  const stored = createSessionParams("123e4567-e89b-42d3-a456-426614174000", harness.cwd, shared);
  const before = await fs.readdir(shared, { recursive: true });
  const result = await execute(makeContext(harness, scope, { ...stored }).ctx);
  assert.equal(result.errorMessage, null);
  const [run] = await captured(harness);
  assert.equal(run?.vibeHome, defaultVibeHome(scope));
  assert.equal(run?.args.includes("--resume"), false);
  assert.deepEqual(await fs.readdir(shared, { recursive: true }), before);
  assert.equal(await fs.readFile(journal, "utf8"), "keep");
});

test("a legacy bare session id from the shared home ends in a clean fresh run", async (t) => {
  const harness = await makeHarness(t, {}, { FAKE_UNKNOWN_SESSION: "1" });
  const scope = { companyId: "company-l", agentId: "agent-l" };
  const sessionId = "123e4567-e89b-42d3-a456-426614174000";
  const result = await execute(makeContext(harness, scope, null, sessionId).ctx);
  assert.equal(result.errorMessage, null);
  assert.equal(result.clearSession, true);
  assert.notEqual(result.sessionId, sessionId);
  assert.equal((await captured(harness)).length, 2);
});

test("an agent id that cannot form a safe home fails before Vibe starts", async (t) => {
  const harness = await makeHarness(t);
  const result = await execute(makeContext(harness, { companyId: "company-1", agentId: "../escape" }).ctx);
  assert.equal(result.errorCode, "vibe_adapter_setup_error");
  assert.match(result.errorMessage ?? "", /Cannot resolve a dedicated Vibe home.*Set vibeHome explicitly/);
  assert.equal((await captured(harness)).length, 0);
  await assert.rejects(fs.stat(path.join(SANDBOX, "paperclip", "instances", "test", "escape")));
});

test("diagnostics warn instead of guessing when no agent is known, and never inherit a shared home", async (t) => {
  const harness = await makeHarness(t, {}, { MISTRAL_API_KEY: "" });
  const result = await testEnvironment({ companyId: "company-1", adapterType: type, config: harness.config });
  assert.equal(result.status, "warn");
  const check = result.checks.find((entry) => entry.code === "vibe_home");
  assert.equal(check?.level, "warn");
  assert.match(check?.message ?? "", /vibe-homes\/<companyId>\/<agentId>/);
  assert.equal(result.checks.some((entry) => entry.code === "auth"), false);
  await assert.rejects(fs.stat(path.join(SANDBOX, "paperclip", "instances", "test", "vibe-homes", "company-1", "environment-test")));
  const previous = process.env.VIBE_HOME;
  process.env.VIBE_HOME = "/shared/vibe";
  t.after(() => {
    if (previous === undefined) delete process.env.VIBE_HOME;
    else process.env.VIBE_HOME = previous;
  });
  const env = buildEnvironment(makeContext(harness).ctx, readConfig(harness.config, null));
  assert.equal("VIBE_HOME" in env, false);
});

test("diagnostics check the run-time home when the host names the agent", async (t) => {
  const harness = await makeHarness(t, {}, { MISTRAL_API_KEY: "" });
  const scope = { companyId: "company-d", agentId: "agent-d" };
  const input = { companyId: scope.companyId, agentId: scope.agentId, adapterType: type, config: harness.config };
  const missing = await testEnvironment(input);
  assert.equal(missing.checks.find((entry) => entry.code === "auth")?.level, "warn");
  assert.equal(missing.checks.some((entry) => entry.code === "vibe_home"), false);
  await fs.mkdir(defaultVibeHome(scope), { recursive: true });
  await fs.writeFile(path.join(defaultVibeHome(scope), ".env"), "MISTRAL_API_KEY=x\n");
  const present = await testEnvironment(input);
  assert.equal(present.checks.find((entry) => entry.code === "auth")?.level, "info");
});
