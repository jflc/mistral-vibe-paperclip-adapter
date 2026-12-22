import assert from "node:assert/strict";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import test, { after, type TestContext } from "node:test";
import { fileURLToPath } from "node:url";
import type { AdapterExecutionContext, AdapterSkillContext } from "@paperclipai/adapter-utils";
import { checkDedicatedVibeHome, defaultVibeHome, ensureDedicatedVibeHome, readConfig } from "../src/server/config.js";
import { execute } from "../src/server/execute.js";
import { buildEnvironment } from "../src/server/runtime.js";
import { createSessionParams } from "../src/server/session.js";
import { skillLinksStatePath } from "../src/server/skill-state.js";
import { listSkills, syncSkills, syncSkillsForRun } from "../src/server/skills.js";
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

async function makeHarness(config: Record<string, unknown> = {}, env: Record<string, string> = {}): Promise<Harness> {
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

test("ids that are not strings cannot form a home directory", () => {
  // The safe-name pattern coerces its input, so "undefined" and "42" would otherwise pass.
  for (const bad of [undefined, null, 42, {}]) {
    assert.throws(() => defaultVibeHome({ companyId: bad as unknown as string, agentId: SCOPE.agentId }), /companyId is not a safe directory name/);
    assert.throws(() => defaultVibeHome({ companyId: SCOPE.companyId, agentId: bad as unknown as string }), /agentId is not a safe directory name/);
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
  const harness = await makeHarness();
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
  const harness = await makeHarness();
  await addSkill(harness);
  const scope = { companyId: "company-s", agentId: "agent-s" };
  const home = defaultVibeHome(scope);
  await syncSkills(skillContext(harness, scope), ["example/extra"]);
  assert.equal((await fs.stat(home)).mode & 0o777, 0o700);
  assert.equal((await fs.stat(path.join(home, "skills"))).isDirectory(), true);
});

test("a default home that already exists with wider permissions is tightened on the next run", async (t) => {
  const harness = await makeHarness();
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
  const harness = await makeHarness({ vibeHome: explicit });
  await fs.mkdir(explicit, { recursive: true });
  const result = await execute(makeContext(harness, { companyId: "company-1", agentId: "../escape" }).ctx);
  assert.equal(result.errorMessage, null);
  assert.deepEqual((await captured(harness)).map((run) => run.vibeHome), [explicit]);
});

test("two agents never share a home, sessions, or skill links", async (t) => {
  const harness = await makeHarness();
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
  const harness = await makeHarness({ vibeHome: explicit });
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
  const harness = await makeHarness();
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
  const harness = await makeHarness({}, { FAKE_UNKNOWN_SESSION: "1" });
  const scope = { companyId: "company-l", agentId: "agent-l" };
  const sessionId = "123e4567-e89b-42d3-a456-426614174000";
  const result = await execute(makeContext(harness, scope, null, sessionId).ctx);
  assert.equal(result.errorMessage, null);
  assert.equal(result.clearSession, true);
  assert.notEqual(result.sessionId, sessionId);
  assert.equal((await captured(harness)).length, 2);
});

test("an agent id that cannot form a safe home fails before Vibe starts", async (t) => {
  const harness = await makeHarness();
  const result = await execute(makeContext(harness, { companyId: "company-1", agentId: "../escape" }).ctx);
  assert.equal(result.errorCode, "vibe_adapter_setup_error");
  assert.match(result.errorMessage ?? "", /Cannot resolve a dedicated Vibe home.*Set vibeHome explicitly/);
  assert.equal((await captured(harness)).length, 0);
  await assert.rejects(fs.stat(path.join(SANDBOX, "paperclip", "instances", "test", "escape")));
});

test("diagnostics warn instead of guessing when no agent is known, and never inherit a shared home", async (t) => {
  const harness = await makeHarness({}, { MISTRAL_API_KEY: "" });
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
  const harness = await makeHarness({}, { MISTRAL_API_KEY: "" });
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

// An existing symlink at a default-home path would alias one agent's home onto
// another's (or onto a shared home): auth, sessions and skill links would leak.
const ALIAS_MESSAGE = /Cannot use the dedicated Vibe home .*symbolic link.*Set vibeHome explicitly/;

let instanceCounter = 0;

/** A fresh Paperclip instance for one test, so a planted symlink cannot leak into other tests. */
function isolateInstance(t: TestContext): string {
  const previous = process.env.PAPERCLIP_INSTANCE_ID;
  process.env.PAPERCLIP_INSTANCE_ID = `alias-${instanceCounter++}`;
  t.after(() => {
    if (previous === undefined) delete process.env.PAPERCLIP_INSTANCE_ID;
    else process.env.PAPERCLIP_INSTANCE_ID = previous;
  });
  return path.join(process.env.PAPERCLIP_HOME as string, "instances", process.env.PAPERCLIP_INSTANCE_ID);
}

async function aliasFixture(t: TestContext, link: "agent" | "company" | "root") {
  const instance = isolateInstance(t);
  const harness = await makeHarness();
  await addSkill(harness);
  const owner = { companyId: "company-o", agentId: "agent-owner" };
  assert.equal((await execute(makeContext(harness, owner).ctx)).errorMessage, null);
  let ownerHome = defaultVibeHome(owner);
  let victim = owner;
  if (link === "agent") {
    victim = { companyId: owner.companyId, agentId: "agent-victim" };
    await fs.symlink(ownerHome, defaultVibeHome(victim));
  } else if (link === "company") {
    victim = { companyId: "company-victim", agentId: owner.agentId };
    await fs.symlink(path.dirname(ownerHome), path.dirname(defaultVibeHome(victim)));
  } else {
    // The agent's own home was relocated and left reachable through a symlink.
    await fs.rename(path.join(instance, "vibe-homes"), path.join(instance, "real-homes"));
    await fs.symlink(path.join(instance, "real-homes"), path.join(instance, "vibe-homes"));
    ownerHome = path.join(instance, "real-homes", owner.companyId, owner.agentId);
  }
  await fs.writeFile(path.join(ownerHome, ".env"), "MISTRAL_API_KEY=owner\n");
  return { harness, victim, ownerHome };
}

for (const link of ["agent", "company", "root"] as const) {
  test(`a default home reached through a symlinked ${link === "root" ? "vibe-homes directory" : link} is rejected everywhere`, async (t) => {
    const { harness, victim, ownerHome } = await aliasFixture(t, link);
    const runsBefore = (await captured(harness)).length;
    const skillsBefore = await fs.readdir(path.join(ownerHome, "skills"));
    const result = await execute(makeContext(harness, victim).ctx);
    assert.equal(result.errorCode, "vibe_adapter_setup_error");
    assert.match(result.errorMessage ?? "", ALIAS_MESSAGE);
    assert.equal((await captured(harness)).length, runsBefore);
    await assert.rejects(listSkills(skillContext(harness, victim)), ALIAS_MESSAGE);
    harness.config.paperclipRuntimeSkills = [];
    await assert.rejects(syncSkills(skillContext(harness, victim), []), ALIAS_MESSAGE);
    await assert.rejects(syncSkillsForRun(harness.config, async () => {}, victim), ALIAS_MESSAGE);
    const env = await testEnvironment({ ...victim, adapterType: type, config: harness.config });
    assert.equal(env.status, "fail");
    assert.match(env.checks.find((entry) => entry.code === "vibe_home")?.message ?? "", ALIAS_MESSAGE);
    assert.equal(env.checks.some((entry) => entry.code === "auth"), false);
    // The owner's home is untouched: skills still linked, credentials unread by the victim.
    assert.deepEqual(await fs.readdir(path.join(ownerHome, "skills")), skillsBefore);
  });
}

test("a symlinked default home is not chmod-ed and never reaches a shared home", async (t) => {
  isolateInstance(t);
  const harness = await makeHarness();
  await addSkill(harness);
  const shared = path.join(SANDBOX, "legacy-shared");
  await fs.mkdir(shared, { recursive: true, mode: 0o755 });
  await fs.chmod(shared, 0o755);
  const scope = { companyId: "company-s", agentId: "agent-s" };
  await fs.mkdir(path.dirname(defaultVibeHome(scope)), { recursive: true });
  await fs.symlink(shared, defaultVibeHome(scope));
  const result = await execute(makeContext(harness, scope).ctx);
  assert.match(result.errorMessage ?? "", ALIAS_MESSAGE);
  assert.equal((await fs.stat(shared)).mode & 0o777, 0o755);
  assert.deepEqual(await fs.readdir(shared), []);
  assert.equal((await captured(harness)).length, 0);
});

test("a dangling symlink at the default home is rejected too", async (t) => {
  isolateInstance(t);
  const harness = await makeHarness();
  const scope = { companyId: "company-d2", agentId: "agent-d2" };
  await fs.mkdir(path.dirname(defaultVibeHome(scope)), { recursive: true });
  await fs.symlink(path.join(SANDBOX, "does-not-exist"), defaultVibeHome(scope));
  const result = await execute(makeContext(harness, scope).ctx);
  assert.match(result.errorMessage ?? "", ALIAS_MESSAGE);
  await assert.rejects(fs.stat(path.join(SANDBOX, "does-not-exist")));
});

test("an explicit vibeHome may still be a symlink", async () => {
  const real = path.join(SANDBOX, "real-explicit");
  const link = path.join(SANDBOX, "link-explicit");
  await fs.mkdir(real, { recursive: true });
  await fs.symlink(real, link);
  const harness = await makeHarness({ vibeHome: link });
  const result = await execute(makeContext(harness, { companyId: "company-e", agentId: "agent-e" }).ctx);
  assert.equal(result.errorMessage, null);
});

test("a home that cannot be made private fails the run before Vibe starts", async (t) => {
  isolateInstance(t);
  const harness = await makeHarness();
  await addSkill(harness);
  const scope = { companyId: "company-p", agentId: "agent-p" };
  const home = defaultVibeHome(scope);
  await fs.mkdir(home, { recursive: true, mode: 0o755 });
  await fs.chmod(home, 0o755);
  t.mock.method(fs, "chmod", async () => {
    throw Object.assign(new Error("operation not permitted"), { code: "EPERM" });
  });
  const result = await execute(makeContext(harness, scope).ctx);
  assert.equal(result.errorCode, "vibe_adapter_setup_error");
  assert.match(result.errorMessage ?? "", /accessible to other users and cannot be made private \(EPERM\)/);
  assert.equal((await captured(harness)).length, 0);
  await assert.rejects(fs.lstat(path.join(home, "skills")));
  await assert.rejects(syncSkills(skillContext(harness, scope), []), /cannot be made private/);
  t.mock.restoreAll();
  assert.equal((await execute(makeContext(harness, scope).ctx)).errorMessage, null);
  assert.equal((await fs.stat(home)).mode & 0o777, 0o700);
});

test("a home that stays accessible after chmod is rejected", async (t) => {
  isolateInstance(t);
  const harness = await makeHarness();
  const scope = { companyId: "company-q", agentId: "agent-q" };
  const home = defaultVibeHome(scope);
  await fs.mkdir(home, { recursive: true, mode: 0o755 });
  await fs.chmod(home, 0o755);
  t.mock.method(fs, "chmod", async () => {});
  const result = await execute(makeContext(harness, scope).ctx);
  assert.match(result.errorMessage ?? "", /stayed that way after chmod 0700/);
  assert.equal((await captured(harness)).length, 0);
});

/** Makes `lstat` report another owner for exactly `target`, leaving everything else real. */
function ownedByAnotherUser(t: TestContext, target: string): void {
  const original = fs.lstat;
  t.mock.method(fs, "lstat", async (file: string) => {
    const info = await original(file);
    return file === target ? Object.assign(Object.create(Object.getPrototypeOf(info)), info, { uid: info.uid + 1 }) : info;
  });
}

test("a default home owned by another user is rejected even when it is private", async (t) => {
  isolateInstance(t);
  const harness = await makeHarness();
  const scope = { companyId: "company-u", agentId: "agent-u" };
  const home = defaultVibeHome(scope);
  await fs.mkdir(home, { recursive: true, mode: 0o700 });
  const chmod = t.mock.method(fs, "chmod");
  ownedByAnotherUser(t, home);
  const config = readConfig({ cwd: harness.cwd }, scope);
  await assert.rejects(ensureDedicatedVibeHome(config), /Cannot use the dedicated Vibe home .*is owned by another user.*Set vibeHome explicitly/);
  await assert.rejects(checkDedicatedVibeHome(config), /is owned by another user/);
  const result = await execute(makeContext(harness, scope).ctx);
  assert.equal(result.errorCode, "vibe_adapter_setup_error");
  assert.match(result.errorMessage ?? "", /is owned by another user/);
  assert.equal((await captured(harness)).length, 0);
  assert.equal(chmod.mock.callCount(), 0);
});

test("a parent of the default home owned by another user is rejected", async (t) => {
  isolateInstance(t);
  const scope = { companyId: "company-v", agentId: "agent-v" };
  const home = defaultVibeHome(scope);
  await fs.mkdir(home, { recursive: true, mode: 0o700 });
  for (const parent of [path.dirname(home), path.dirname(path.dirname(home))]) {
    const config = readConfig({ cwd: "/w" }, scope);
    t.mock.restoreAll();
    ownedByAnotherUser(t, parent);
    await assert.rejects(ensureDedicatedVibeHome(config), (error: Error) => error.message.includes(`${parent} is owned by another user`));
    await assert.rejects(checkDedicatedVibeHome(config), /is owned by another user/);
  }
});

test("parents of the default home that others can write to are tightened, and only by a run", async (t) => {
  isolateInstance(t);
  const scope = { companyId: "company-w", agentId: "agent-w" };
  const home = defaultVibeHome(scope);
  const parents = [path.dirname(path.dirname(home)), path.dirname(home)];
  await fs.mkdir(home, { recursive: true, mode: 0o700 });
  for (const parent of parents) await fs.chmod(parent, 0o777);
  const config = readConfig({ cwd: "/w" }, scope);
  // The read-only check inspects and changes nothing.
  await checkDedicatedVibeHome(config);
  for (const parent of parents) assert.equal((await fs.stat(parent)).mode & 0o777, 0o777);
  assert.equal(await ensureDedicatedVibeHome(config), true);
  for (const parent of parents) assert.equal((await fs.stat(parent)).mode & 0o022, 0);
  assert.equal((await fs.stat(home)).mode & 0o777, 0o700);
});

test("a parent of the default home that cannot be made safe fails before anything is created", async (t) => {
  isolateInstance(t);
  const scope = { companyId: "company-x2", agentId: "agent-x2" };
  const home = defaultVibeHome(scope);
  await fs.mkdir(home, { recursive: true, mode: 0o700 });
  await fs.chmod(path.dirname(home), 0o777);
  const config = readConfig({ cwd: "/w" }, scope);
  t.mock.method(fs, "chmod", async () => {
    throw Object.assign(new Error("operation not permitted"), { code: "EPERM" });
  });
  await assert.rejects(ensureDedicatedVibeHome(config), /is writable by other users and cannot be made private \(EPERM\)/);
  t.mock.restoreAll();
  t.mock.method(fs, "chmod", async () => {});
  await assert.rejects(ensureDedicatedVibeHome(config), /is writable by other users and stayed that way after chmod/);
});

test("a home computed under another instance is never walked or created", async (t) => {
  const instance = isolateInstance(t);
  const config = readConfig({ cwd: "/w" }, { companyId: "company-r", agentId: "agent-r" });
  // Restored by isolateInstance when the test ends.
  process.env.PAPERCLIP_INSTANCE_ID = "alias-moved";
  const moved = path.join(path.dirname(instance), "alias-moved");
  await assert.rejects(ensureDedicatedVibeHome(config), /not inside the Paperclip instance directory/);
  await assert.rejects(checkDedicatedVibeHome(config), /not inside the Paperclip instance directory/);
  await assert.rejects(fs.lstat(moved));
  await assert.rejects(fs.lstat(instance));
});

test("a regular file in place of a home directory is rejected, not replaced", async (t) => {
  const instance = isolateInstance(t);
  const scope = { companyId: "company-f", agentId: "agent-f" };
  await fs.mkdir(path.join(instance, "vibe-homes"), { recursive: true });
  await fs.writeFile(path.join(instance, "vibe-homes", scope.companyId), "not a directory");
  const config = readConfig({ cwd: "/w" }, scope);
  await assert.rejects(ensureDedicatedVibeHome(config), /is not a directory/);
  await assert.rejects(checkDedicatedVibeHome(config), /is not a directory/);
  assert.equal(await fs.readFile(path.join(instance, "vibe-homes", scope.companyId), "utf8"), "not a directory");
});

test("an instance directory that cannot be created is reported with guidance", async (t) => {
  const blocker = path.join(SANDBOX, "blocker-file");
  await fs.writeFile(blocker, "x");
  const previous = process.env.PAPERCLIP_HOME as string;
  process.env.PAPERCLIP_HOME = path.join(blocker, "paperclip");
  t.after(() => {
    process.env.PAPERCLIP_HOME = previous;
  });
  const config = readConfig({ cwd: "/w" }, SCOPE);
  await assert.rejects(ensureDedicatedVibeHome(config), /Cannot use the dedicated Vibe home .*cannot be (created|inspected).*Set vibeHome explicitly/);
});

test("an environment key makes the unresolved home informational, and a blank agent id counts as no agent", async () => {
  const harness = await makeHarness();
  for (const extra of [{}, { agentId: "  " }]) {
    const input = { companyId: "company-1", adapterType: type, config: harness.config, ...extra };
    const result = await testEnvironment(input);
    assert.equal(result.status, "pass");
    assert.equal(result.checks.find((entry) => entry.code === "config")?.level, "info");
    assert.equal(result.checks.find((entry) => entry.code === "vibe_home")?.level, "info");
    assert.equal(result.checks.find((entry) => entry.code === "auth")?.level, "info");
  }
});

test("a rejected default home changes no permissions, even below a writable parent", async (t) => {
  isolateInstance(t);
  const harness = await makeHarness();
  await addSkill(harness);
  const owner = { companyId: "company-x1", agentId: "agent-owner" };
  const victim = { companyId: owner.companyId, agentId: "agent-victim" };
  assert.equal((await execute(makeContext(harness, owner).ctx)).errorMessage, null);
  const company = path.dirname(defaultVibeHome(owner));
  const vibeHomes = path.dirname(company);
  await fs.chmod(company, 0o777);
  await fs.chmod(vibeHomes, 0o777);
  const modes = async () => [company, vibeHomes, defaultVibeHome(owner)].map(async (dir) => (await fs.stat(dir)).mode & 0o777);
  const before = await Promise.all(await modes());
  // Alias: the victim's directory is a symlink to another agent's private home.
  await fs.symlink(defaultVibeHome(owner), defaultVibeHome(victim));
  const config = readConfig({ cwd: harness.cwd }, victim);
  await assert.rejects(ensureDedicatedVibeHome(config), ALIAS_MESSAGE);
  assert.match((await execute(makeContext(harness, victim).ctx)).errorMessage ?? "", ALIAS_MESSAGE);
  await assert.rejects(syncSkills(skillContext(harness, victim), []), ALIAS_MESSAGE);
  await assert.rejects(syncSkillsForRun(harness.config, async () => {}, victim), ALIAS_MESSAGE);
  assert.deepEqual(await Promise.all(await modes()), before);
});

test("a rejected other-owner default home changes no parent permissions", async (t) => {
  isolateInstance(t);
  const scope = { companyId: "company-x2", agentId: "agent-x2" };
  const home = defaultVibeHome(scope);
  await fs.mkdir(home, { recursive: true, mode: 0o700 });
  const parents = [path.dirname(path.dirname(home)), path.dirname(home)];
  for (const parent of parents) await fs.chmod(parent, 0o777);
  const chmod = t.mock.method(fs, "chmod");
  ownedByAnotherUser(t, home);
  await assert.rejects(ensureDedicatedVibeHome(readConfig({ cwd: "/w" }, scope)), /is owned by another user/);
  assert.equal(chmod.mock.callCount(), 0);
  for (const parent of parents) assert.equal((await fs.stat(parent)).mode & 0o777, 0o777);
});

test("a direct skill sync for a run creates an absent default home private", async () => {
  const harness = await makeHarness();
  await addSkill(harness);
  const scope = { companyId: "company-x3", agentId: "agent-x3" };
  const previous = process.umask(0o022);
  try {
    await syncSkillsForRun(harness.config, async () => {}, scope);
  } finally {
    process.umask(previous);
  }
  assert.equal((await fs.stat(defaultVibeHome(scope))).mode & 0o777, 0o700);
});
