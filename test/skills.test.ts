import assert from "node:assert/strict";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import test, { type TestContext } from "node:test";
import type { AdapterSkillContext } from "@paperclipai/adapter-utils";
import { listSkills, syncSkills, syncSkillsForRun, SkillMountError } from "../src/server/skills.js";
import { withSkillSyncLock } from "../src/server/skill-lock.js";
import { scopeEncoding, skillLinksStatePath, type SkillLinksState, type SkillSyncScope } from "../src/server/skill-state.js";
import { type } from "../src/metadata.js";

const OPERATIONAL_KEY = "paperclipai/paperclip/paperclip";
const EXTRA_KEY = "example/extra";
const SCOPE: SkillSyncScope = { agentId: "agent-1", companyId: "company-1" };
const WIN32 = process.platform === "win32";

interface CatalogEntry {
  key: string;
  runtimeName: string;
  source: string;
  sourceStatus?: "available" | "missing";
}

type FixtureConfig = {
  cwd: string;
  vibeHome: string;
  paperclipRuntimeSkills?: CatalogEntry[];
  paperclipSkillSync?: { desiredSkills: string[] };
};

interface Fixture {
  root: string;
  cwd: string;
  vibeHome: string;
  operationalSource: string;
  extraSource: string;
  config: FixtureConfig;
  ctx: AdapterSkillContext;
}

async function makeSource(root: string, name: string): Promise<string> {
  const dir = path.join(root, name);
  await fs.mkdir(dir, { recursive: true });
  await fs.writeFile(path.join(dir, "SKILL.md"), `---\nname: ${name}\n---\n`);
  return dir;
}

async function fixture(t: TestContext) {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), "vibe-skills-test-"));
  t.after(() => fs.rm(root, { recursive: true, force: true }));
  const cwd = path.join(root, "workspace");
  const vibeHome = path.join(root, "vibe-home");
  const operationalSource = await makeSource(root, "operational");
  const extraSource = await makeSource(root, "extra");
  await Promise.all([
    fs.mkdir(cwd, { recursive: true }),
    fs.mkdir(vibeHome, { recursive: true }),
  ]);
  const config: FixtureConfig = {
    cwd,
    vibeHome,
    paperclipRuntimeSkills: [
      { key: OPERATIONAL_KEY, runtimeName: "paperclip", source: operationalSource },
      { key: EXTRA_KEY, runtimeName: "extra", source: extraSource },
    ],
  };
  const ctx: AdapterSkillContext = { agentId: SCOPE.agentId, companyId: SCOPE.companyId, adapterType: type, config };
  const value: Fixture = { root, cwd, vibeHome, operationalSource, extraSource, config, ctx };
  return value;
}

function catalog(value: Fixture): CatalogEntry[] {
  return value.config.paperclipRuntimeSkills ?? [];
}

function setCatalog(value: Fixture, entries: CatalogEntry[]): void {
  value.config.paperclipRuntimeSkills = entries;
}

function catalogEntry(value: Fixture, key: string): CatalogEntry {
  const entry = catalog(value).find((candidate) => candidate.key === key);
  assert.ok(entry, `catalog entry ${key}`);
  return entry;
}

function linkPath(value: Fixture, name: string): string {
  return path.join(value.vibeHome, "skills", name);
}

function statePath(value: Fixture, scope: SkillSyncScope = SCOPE): string {
  return skillLinksStatePath(value.vibeHome, scope);
}

async function readState(value: Fixture, scope: SkillSyncScope = SCOPE): Promise<SkillLinksState | null> {
  const raw = await fs.readFile(statePath(value, scope), "utf8").catch(() => null);
  return raw ? (JSON.parse(raw) as SkillLinksState) : null;
}

async function writeState(value: Fixture, state: SkillLinksState, scope: SkillSyncScope = SCOPE): Promise<void> {
  const filePath = statePath(value, scope);
  await fs.mkdir(path.dirname(filePath), { recursive: true });
  await fs.writeFile(filePath, JSON.stringify(state), "utf8");
}

const CORRUPT_STATE = "not json{";

/** A critical section that records how many copies of itself overlapped. */
function overlapProbe(): { section: () => Promise<void>; max: () => number; reset: () => void } {
  let active = 0;
  let maxActive = 0;
  return {
    async section() {
      active += 1;
      maxActive = Math.max(maxActive, active);
      await new Promise((resolve) => setTimeout(resolve, 25));
      active -= 1;
    },
    max: () => maxActive,
    reset: () => {
      maxActive = 0;
    },
  };
}

async function writeCorruptState(value: Fixture): Promise<void> {
  await fs.mkdir(path.dirname(statePath(value)), { recursive: true });
  await fs.writeFile(statePath(value), CORRUPT_STATE, "utf8");
}

/** Run-path sync capturing stderr warnings; pass `logs` to read them after a rejection. */
async function runSync(value: Fixture, scope: SkillSyncScope = SCOPE, logs: string[] = []): Promise<string[]> {
  await syncSkillsForRun(value.config, async (stream, chunk) => {
    if (stream === "stderr") logs.push(chunk);
  }, scope);
  return logs;
}

test("installs desired skills and removes only stale managed symlinks", async (t) => {
  const value = await fixture(t);
  const installed = await syncSkills(value.ctx, [OPERATIONAL_KEY, EXTRA_KEY]);
  assert.equal(installed.entries.find((entry) => entry.key === EXTRA_KEY)?.state, "installed");
  assert.equal(await fs.readlink(linkPath(value, "extra")), value.extraSource);
  const cleared = await syncSkills(value.ctx, []);
  assert.equal(cleared.entries.find((entry) => entry.key === OPERATIONAL_KEY)?.state, "installed");
  assert.equal(cleared.entries.find((entry) => entry.key === EXTRA_KEY)?.state, "available");
  await assert.rejects(fs.lstat(linkPath(value, "extra")));
  assert.equal(await fs.readlink(linkPath(value, "paperclip")), value.operationalSource);
  const listed = await listSkills(value.ctx);
  assert.equal(listed.mode, "persistent");
  assert.equal(listed.supported, true);
});

test("does not overwrite a conflicting user skill", async (t) => {
  const value = await fixture(t);
  const target = linkPath(value, "extra");
  await fs.mkdir(target, { recursive: true });
  await fs.writeFile(path.join(target, "SKILL.md"), "user owned");
  const snapshot = await syncSkills(value.ctx, [EXTRA_KEY]);
  assert.equal(snapshot.entries.find((entry) => entry.key === EXTRA_KEY)?.state, "external");
  assert.equal((await fs.lstat(target)).isSymbolicLink(), false);
  assert.equal(await fs.readFile(path.join(target, "SKILL.md"), "utf8"), "user owned");
});

test("removes managed links when the catalog becomes empty (issue repro)", async (t) => {
  const value = await fixture(t);
  await syncSkills(value.ctx, [OPERATIONAL_KEY, EXTRA_KEY]);
  assert.equal(await fs.readlink(linkPath(value, "extra")), value.extraSource);
  setCatalog(value, []);
  const cleared = await syncSkills(value.ctx, []);
  await assert.rejects(fs.lstat(linkPath(value, "extra")));
  await assert.rejects(fs.lstat(linkPath(value, "paperclip")));
  const state = await readState(value);
  assert.deepEqual(state?.links, {});
  assert.deepEqual(cleared.entries, []);
});

test("does not prune managed links when the catalog field is absent", async (t) => {
  const value = await fixture(t);
  await syncSkills(value.ctx, [OPERATIONAL_KEY, EXTRA_KEY]);
  delete value.config.paperclipRuntimeSkills;
  const snapshot = await syncSkills(value.ctx, []);
  // Discovery finds no bundled skills here, but an absent field is not an
  // authoritative empty catalog: nothing may be pruned.
  assert.equal(await fs.readlink(linkPath(value, "extra")), value.extraSource);
  assert.equal(await fs.readlink(linkPath(value, "paperclip")), value.operationalSource);
  const state = await readState(value);
  assert.ok(state?.links.extra);
  assert.ok(state?.links.paperclip);
  // The snapshot still honors the records: managed, stale, not user-installed.
  const extra = snapshot.entries.find((entry) => entry.runtimeName === "extra");
  assert.equal(extra?.managed, true);
  assert.equal(extra?.state, "stale");
  assert.equal(extra?.key, EXTRA_KEY);
  // The pruning gate is closed (absent field), so the detail must not claim
  // the link will be removed on the next sync.
  assert.ok(extra?.detail?.includes("kept until an authoritative catalog sync"));
});

test("does not prune managed links when catalog entries are dropped as malformed", async (t) => {
  const value = await fixture(t);
  await syncSkills(value.ctx, [EXTRA_KEY]);
  setCatalog(value, [{ key: EXTRA_KEY, runtimeName: "extra", source: "" }]);
  const snapshot = await syncSkills(value.ctx, []);
  assert.equal(await fs.readlink(linkPath(value, "extra")), value.extraSource);
  const state = await readState(value);
  assert.ok(state?.links.extra);
  assert.ok(snapshot.warnings.some((warning) => warning.includes("malformed")));
});

test("removes managed links on the run path even when the key is still desired", async (t) => {
  const value = await fixture(t);
  value.config.paperclipSkillSync = { desiredSkills: [EXTRA_KEY] };
  await runSync(value);
  assert.equal(await fs.readlink(linkPath(value, "extra")), value.extraSource);
  setCatalog(value, []);
  const logs = await runSync(value);
  await assert.rejects(fs.lstat(linkPath(value, "extra")));
  await assert.rejects(fs.lstat(linkPath(value, "paperclip")));
  assert.ok(logs.some((chunk) => chunk.includes("no longer in the Paperclip catalog")));
  const state = await readState(value);
  assert.deepEqual(state?.links, {});
});

test("preserves a user symlink that replaced a managed link removed from the catalog", async (t) => {
  const value = await fixture(t);
  await syncSkills(value.ctx, [EXTRA_KEY]);
  const userDir = await makeSource(value.root, "user-skill");
  await fs.unlink(linkPath(value, "extra"));
  await fs.symlink(userDir, linkPath(value, "extra"));
  setCatalog(value, catalog(value).filter((entry) => entry.key !== EXTRA_KEY));
  const snapshot = await syncSkills(value.ctx, []);
  assert.equal(await fs.readlink(linkPath(value, "extra")), userDir);
  const state = await readState(value);
  assert.equal(state?.links.extra, undefined);
  assert.ok(snapshot.warnings.some((warning) => warning.includes("no longer matches its recorded source")));
  assert.equal(snapshot.entries.find((entry) => entry.runtimeName === "extra")?.state, "external");
});

test("reports a single managed snapshot entry for a desired key absent from the catalog", async (t) => {
  const value = await fixture(t);
  await syncSkills(value.ctx, [EXTRA_KEY]);
  setCatalog(value, []);
  value.config.paperclipSkillSync = { desiredSkills: [EXTRA_KEY] };
  const snapshot = await listSkills(value.ctx);
  const matching = snapshot.entries.filter((entry) => entry.key === EXTRA_KEY);
  assert.equal(matching.length, 1);
  assert.equal(matching[0]?.runtimeName, "extra");
  assert.equal(matching[0]?.managed, true);
  assert.equal(matching[0]?.readOnly, false);
  // The adapter-utils "desired but not available" warning is kept.
  assert.ok(snapshot.warnings.some((warning) => warning.includes("not available")));
});

test("repoints a managed link when the skill source changes", async (t) => {
  const value = await fixture(t);
  await syncSkills(value.ctx, [EXTRA_KEY]);
  const updated = await makeSource(value.root, "extra-v2");
  catalogEntry(value, EXTRA_KEY).source = updated;
  const snapshot = await syncSkills(value.ctx, [EXTRA_KEY]);
  assert.equal(await fs.readlink(linkPath(value, "extra")), updated);
  const state = await readState(value);
  assert.equal(state?.links.extra?.source, updated);
  assert.equal(state?.links.extra?.previousSource, undefined);
  const entry = snapshot.entries.find((candidate) => candidate.key === EXTRA_KEY);
  assert.equal(entry?.state, "installed");
  assert.equal(entry?.managed, true);
});

test("completes a pending journaled repoint after a crash", async (t) => {
  const value = await fixture(t);
  const updated = await makeSource(value.root, "extra-v2");
  await fs.mkdir(path.join(value.vibeHome, "skills"), { recursive: true });
  await fs.symlink(value.extraSource, linkPath(value, "extra"));
  await writeState(value, {
    version: 1,
    scope: scopeEncoding(SCOPE),
    links: { extra: { key: EXTRA_KEY, source: updated, previousSource: value.extraSource } },
  });
  catalogEntry(value, EXTRA_KEY).source = updated;
  await syncSkills(value.ctx, [EXTRA_KEY]);
  assert.equal(await fs.readlink(linkPath(value, "extra")), updated);
  const state = await readState(value);
  assert.equal(state?.links.extra?.source, updated);
  assert.equal(state?.links.extra?.previousSource, undefined);
});

test("resolves relative skill sources against the workspace cwd", async (t) => {
  const value = await fixture(t);
  const relative = await makeSource(value.cwd, "relative-extra");
  setCatalog(value, [{ key: EXTRA_KEY, runtimeName: "extra", source: "relative-extra" }]);
  const first = await syncSkills(value.ctx, [EXTRA_KEY]);
  assert.equal(await fs.readlink(linkPath(value, "extra")), relative);
  assert.equal(first.entries.find((entry) => entry.key === EXTRA_KEY)?.state, "installed");
  // A second sync must not see a false conflict.
  const second = await syncSkills(value.ctx, [EXTRA_KEY]);
  const entry = second.entries.find((candidate) => candidate.key === EXTRA_KEY);
  assert.equal(entry?.state, "installed");
  assert.equal(entry?.managed, true);
  assert.deepEqual(second.warnings, []);
});

test("keeps ownership evidence when a repoint fails and retries later", { skip: WIN32 }, async (t) => {
  const value = await fixture(t);
  await syncSkills(value.ctx, [EXTRA_KEY]);
  const updated = await makeSource(value.root, "extra-v2");
  const home = path.join(value.vibeHome, "skills");
  await fs.chmod(home, 0o555);
  try {
    catalogEntry(value, EXTRA_KEY).source = updated;
    const failed = await syncSkills(value.ctx, [EXTRA_KEY]);
    assert.equal(await fs.readlink(linkPath(value, "extra")), value.extraSource);
    const state = await readState(value);
    assert.equal(state?.links.extra?.source, value.extraSource);
    assert.equal(state?.links.extra?.previousSource, undefined);
    assert.ok(failed.warnings.some((warning) => warning.includes("could not be updated")));
  } finally {
    await fs.chmod(home, 0o755);
  }
  await syncSkills(value.ctx, [EXTRA_KEY]);
  assert.equal(await fs.readlink(linkPath(value, "extra")), updated);
});

test("keeps the record when a stale-link removal fails and retries later", { skip: WIN32 }, async (t) => {
  const value = await fixture(t);
  await syncSkills(value.ctx, [EXTRA_KEY]);
  const home = path.join(value.vibeHome, "skills");
  await fs.chmod(home, 0o555);
  try {
    const failed = await syncSkills(value.ctx, []);
    assert.equal(await fs.readlink(linkPath(value, "extra")), value.extraSource);
    const state = await readState(value);
    assert.equal(state?.links.extra?.source, value.extraSource);
    assert.ok(failed.warnings.some((warning) => warning.includes("Could not remove skill link")));
  } finally {
    await fs.chmod(home, 0o755);
  }
  await syncSkills(value.ctx, []);
  await assert.rejects(fs.lstat(linkPath(value, "extra")));
  const cleared = await readState(value);
  assert.equal(cleared?.links.extra, undefined);
});

test("repoints a managed link whose old source was deleted", async (t) => {
  const value = await fixture(t);
  await syncSkills(value.ctx, [EXTRA_KEY]);
  const updated = await makeSource(value.root, "extra-v2");
  await fs.rm(value.extraSource, { recursive: true, force: true });
  catalogEntry(value, EXTRA_KEY).source = updated;
  await syncSkills(value.ctx, [EXTRA_KEY]);
  assert.equal(await fs.readlink(linkPath(value, "extra")), updated);
});

test("does not repoint a user symlink that matches no record", async (t) => {
  const value = await fixture(t);
  const userDir = await makeSource(value.root, "user-skill");
  await fs.mkdir(path.join(value.vibeHome, "skills"), { recursive: true });
  await fs.symlink(userDir, linkPath(value, "extra"));
  const snapshot = await syncSkills(value.ctx, [EXTRA_KEY]);
  assert.equal(await fs.readlink(linkPath(value, "extra")), userDir);
  assert.ok(snapshot.warnings.some((warning) => warning.includes("a different entry already exists")));
  assert.equal(snapshot.entries.find((entry) => entry.key === EXTRA_KEY)?.state, "external");
});

test("preserves a user directory that replaced a managed link", async (t) => {
  const value = await fixture(t);
  await syncSkills(value.ctx, [EXTRA_KEY]);
  await fs.unlink(linkPath(value, "extra"));
  await fs.mkdir(linkPath(value, "extra"), { recursive: true });
  await fs.writeFile(path.join(linkPath(value, "extra"), "SKILL.md"), "user owned");
  setCatalog(value, catalog(value).filter((entry) => entry.key !== EXTRA_KEY));
  const snapshot = await syncSkills(value.ctx, []);
  assert.equal(await fs.readFile(path.join(linkPath(value, "extra"), "SKILL.md"), "utf8"), "user owned");
  const state = await readState(value);
  assert.equal(state?.links.extra, undefined);
  assert.ok(snapshot.warnings.some((warning) => warning.includes("no longer matches its recorded source")));
});

test("preserves a managed link the user repointed elsewhere", async (t) => {
  const value = await fixture(t);
  await syncSkills(value.ctx, [EXTRA_KEY]);
  const userDir = await makeSource(value.root, "user-skill");
  await fs.unlink(linkPath(value, "extra"));
  await fs.symlink(userDir, linkPath(value, "extra"));
  const snapshot = await syncSkills(value.ctx, []);
  assert.equal(await fs.readlink(linkPath(value, "extra")), userDir);
  const state = await readState(value);
  assert.equal(state?.links.extra, undefined);
  assert.ok(snapshot.warnings.some((warning) => warning.includes("no longer matches its recorded source")));
});

test("disables tracking on a corrupt state file without overwriting it", async (t) => {
  const value = await fixture(t);
  await syncSkills(value.ctx, [EXTRA_KEY]);
  await writeCorruptState(value);
  const snapshot = await syncSkills(value.ctx, [EXTRA_KEY]);
  // Fail-closed: tracking is disabled, the corrupt file is never overwritten,
  // and the link is still handled via exact-match inference.
  assert.ok(snapshot.warnings.some((warning) => warning.includes("corrupt")));
  assert.equal(await fs.readFile(statePath(value), "utf8"), CORRUPT_STATE);
  assert.equal(await fs.readlink(linkPath(value, "extra")), value.extraSource);
  const entry = snapshot.entries.find((candidate) => candidate.key === EXTRA_KEY);
  assert.equal(entry?.state, "installed");
  assert.equal(entry?.managed, true);
});

test("drops unsafe runtime names from the state file", async (t) => {
  const value = await fixture(t);
  await syncSkills(value.ctx, [EXTRA_KEY]);
  const state = await readState(value);
  assert.ok(state);
  state.links["../evil"] = { key: "example/evil", source: value.extraSource };
  await writeState(value, state);
  const snapshot = await syncSkills(value.ctx, [EXTRA_KEY]);
  assert.ok(snapshot.warnings.some((warning) => warning.includes("unsafe")));
  await assert.rejects(fs.lstat(path.join(value.vibeHome, "evil")));
  await assert.rejects(fs.lstat(path.join(value.root, "evil")));
  assert.equal(await fs.readlink(linkPath(value, "extra")), value.extraSource);
});

test("dedupes case-variant runtime names, first entry wins", async (t) => {
  const value = await fixture(t);
  const first = await makeSource(value.root, "shared-one");
  const second = await makeSource(value.root, "shared-two");
  setCatalog(value, [
    { key: "example/one", runtimeName: "Shared", source: first },
    { key: "example/two", runtimeName: "shared", source: second },
  ]);
  const snapshot = await syncSkills(value.ctx, ["example/one", "example/two"]);
  assert.equal(await fs.readlink(linkPath(value, "Shared")), first);
  assert.ok(snapshot.warnings.some((warning) => warning.includes("example/one") && warning.includes("example/two")));
  const state = await readState(value);
  assert.equal(state?.links.Shared?.source, first);
  assert.equal(state?.links.shared, undefined);
});

test("serializes concurrent UI and run-path syncs", async (t) => {
  const value = await fixture(t);
  value.config.paperclipSkillSync = { desiredSkills: [EXTRA_KEY] };
  const logs: string[] = [];
  await Promise.all([
    syncSkills(value.ctx, [EXTRA_KEY]),
    runSync(value, SCOPE, logs),
  ]);
  assert.equal(await fs.readlink(linkPath(value, "extra")), value.extraSource);
  assert.equal(await fs.readlink(linkPath(value, "paperclip")), value.operationalSource);
  const state = await readState(value);
  assert.equal(state?.links.extra?.source, value.extraSource);
  assert.equal(state?.links.paperclip?.source, value.operationalSource);
});

test("isolates state per agent sharing one vibeHome", async (t) => {
  const value = await fixture(t);
  const extraEntry = catalogEntry(value, EXTRA_KEY);
  const operationalEntry = catalogEntry(value, OPERATIONAL_KEY);
  const config1: FixtureConfig = { cwd: value.cwd, vibeHome: value.vibeHome, paperclipRuntimeSkills: [extraEntry] };
  const config2: FixtureConfig = { cwd: value.cwd, vibeHome: value.vibeHome, paperclipRuntimeSkills: [operationalEntry] };
  const ctx1: AdapterSkillContext = { agentId: "agent-1", companyId: "company-1", adapterType: type, config: config1 };
  const ctx2: AdapterSkillContext = { agentId: "agent-2", companyId: "company-1", adapterType: type, config: config2 };
  await syncSkills(ctx1, [EXTRA_KEY]);
  await syncSkills(ctx2, [OPERATIONAL_KEY]);
  const scope2: SkillSyncScope = { agentId: "agent-2", companyId: "company-1" };
  const dir = path.join(value.vibeHome, "paperclip-skill-links");
  assert.equal((await fs.readdir(dir)).length, 2);
  config1.paperclipRuntimeSkills = [];
  await syncSkills(ctx1, []);
  await assert.rejects(fs.lstat(linkPath(value, "extra")));
  assert.equal(await fs.readlink(linkPath(value, "paperclip")), value.operationalSource);
  const state1 = await readState(value, SCOPE);
  assert.deepEqual(state1?.links, {});
  const state2 = await readState(value, scope2);
  assert.equal(state2?.links.paperclip?.source, value.operationalSource);
});

test("pins pre-existing exact-match removal across agents sharing a vibeHome", async (t) => {
  const value = await fixture(t);
  const shared = await makeSource(value.root, "shared-source");
  const entry: CatalogEntry = { key: "example/shared", runtimeName: "shared", source: shared };
  const config1: FixtureConfig = { cwd: value.cwd, vibeHome: value.vibeHome, paperclipRuntimeSkills: [entry] };
  const config2: FixtureConfig = { cwd: value.cwd, vibeHome: value.vibeHome, paperclipRuntimeSkills: [entry] };
  const ctx1: AdapterSkillContext = { agentId: "agent-1", companyId: "company-1", adapterType: type, config: config1 };
  const ctx2: AdapterSkillContext = { agentId: "agent-2", companyId: "company-1", adapterType: type, config: config2 };
  await syncSkills(ctx1, ["example/shared"]);
  assert.equal(await fs.readlink(linkPath(value, "shared")), shared);
  // Agent 2 does not desire the skill: the pre-existing exact-match rule
  // removes the link even though agent 1 owns the record. A dedicated
  // vibeHome per agent is required for full isolation (see README).
  await syncSkills(ctx2, []);
  await assert.rejects(fs.lstat(linkPath(value, "shared")));
});

test("removes managed links whose source is marked missing", async (t) => {
  const value = await fixture(t);
  await syncSkills(value.ctx, [EXTRA_KEY]);
  catalogEntry(value, EXTRA_KEY).sourceStatus = "missing";
  const snapshot = await syncSkills(value.ctx, [EXTRA_KEY]);
  await assert.rejects(fs.lstat(linkPath(value, "extra")));
  const state = await readState(value);
  assert.equal(state?.links.extra, undefined);
  assert.ok(snapshot.warnings.some((warning) => warning.includes("source is missing; removed managed link")));
});

test("preserves user-replaced links whose source is marked missing", async (t) => {
  const value = await fixture(t);
  await syncSkills(value.ctx, [EXTRA_KEY]);
  const userDir = await makeSource(value.root, "user-skill");
  await fs.unlink(linkPath(value, "extra"));
  await fs.symlink(userDir, linkPath(value, "extra"));
  catalogEntry(value, EXTRA_KEY).sourceStatus = "missing";
  const snapshot = await syncSkills(value.ctx, [EXTRA_KEY]);
  assert.equal(await fs.readlink(linkPath(value, "extra")), userDir);
  assert.ok(snapshot.warnings.some((warning) => warning.includes("source is missing")));
  const state = await readState(value);
  assert.equal(state?.links.extra, undefined);
});

test("aborts a repoint when the ownership record cannot be saved, then retries", { skip: WIN32 }, async (t) => {
  const value = await fixture(t);
  await syncSkills(value.ctx, [EXTRA_KEY]);
  const updated = await makeSource(value.root, "extra-v2");
  const stateDir = path.dirname(statePath(value));
  await fs.chmod(stateDir, 0o555);
  try {
    catalogEntry(value, EXTRA_KEY).source = updated;
    value.config.paperclipSkillSync = { desiredSkills: [EXTRA_KEY] };
    // The journal cannot be saved, so the repoint must not mutate the link.
    const logs = await runSync(value);
    assert.equal(await fs.readlink(linkPath(value, "extra")), value.extraSource);
    assert.ok(logs.some((chunk) => chunk.includes("Could not persist skill link state")));
    assert.ok(logs.some((chunk) => chunk.includes("ownership record could not be saved")));
  } finally {
    await fs.chmod(stateDir, 0o755);
  }
  // Once the state directory is writable again, the repoint completes.
  const logs = await runSync(value);
  assert.equal(await fs.readlink(linkPath(value, "extra")), updated);
  const state = await readState(value);
  assert.equal(state?.links.extra?.source, updated);
  assert.deepEqual(logs, []);
});

test("fails the run path when ownership state cannot be saved before mount", { skip: WIN32 }, async (t) => {
  const value = await fixture(t);
  setCatalog(value, [catalogEntry(value, EXTRA_KEY)]);
  value.config.paperclipSkillSync = { desiredSkills: [EXTRA_KEY] };
  const stateDir = path.dirname(statePath(value));
  await fs.mkdir(stateDir, { recursive: true });
  await fs.chmod(stateDir, 0o555);
  try {
    const logs: string[] = [];
    await assert.rejects(
      runSync(value, SCOPE, logs),
      (error: unknown) => error instanceof SkillMountError && error.message.includes(EXTRA_KEY),
    );
    await assert.rejects(fs.lstat(linkPath(value, "extra")));
    assert.ok(logs.some((chunk) => chunk.includes("ownership record could not be saved")));
  } finally {
    await fs.chmod(stateDir, 0o755);
  }
});

test("logs skill warnings with the paperclip-skills prefix on the run path", async (t) => {
  const value = await fixture(t);
  setCatalog(value, [{ key: EXTRA_KEY, runtimeName: "../evil", source: "/nonexistent" }]);
  const logs = await runSync(value);
  assert.ok(logs.some((chunk) => chunk.startsWith("[paperclip-skills] ") && chunk.includes("unsafe")));
});

test("defers new installs when scope ids are empty (tracking disabled)", async (t) => {
  const value = await fixture(t);
  const ctx: AdapterSkillContext = { agentId: "", companyId: "company-1", adapterType: type, config: value.config };
  const snapshot = await syncSkills(ctx, [EXTRA_KEY]);
  // No durable tracking → no new untracked links.
  await assert.rejects(fs.lstat(linkPath(value, "extra")));
  await assert.rejects(fs.lstat(path.join(value.vibeHome, "paperclip-skill-links")));
  assert.ok(snapshot.warnings.some((warning) => warning.includes("tracking is disabled")));
  assert.ok(snapshot.warnings.some((warning) => warning.includes("was not mounted")));
});

test("uses fixed-length hash filenames for long scope ids", async (t) => {
  const value = await fixture(t);
  const scope: SkillSyncScope = { agentId: "x".repeat(500), companyId: "company-1" };
  const ctx: AdapterSkillContext = { agentId: scope.agentId, companyId: scope.companyId, adapterType: type, config: value.config };
  await syncSkills(ctx, [EXTRA_KEY]);
  const files = await fs.readdir(path.join(value.vibeHome, "paperclip-skill-links"));
  assert.equal(files.length, 1);
  assert.equal(files[0]?.length, 32 + ".json".length);
});

test("separates state for case-variant scope ids", async (t) => {
  const value = await fixture(t);
  const lower: AdapterSkillContext = { agentId: "agent-1", companyId: "company-1", adapterType: type, config: value.config };
  const upper: AdapterSkillContext = { agentId: "Agent-1", companyId: "company-1", adapterType: type, config: value.config };
  await syncSkills(lower, [EXTRA_KEY]);
  await syncSkills(upper, [EXTRA_KEY]);
  const files = await fs.readdir(path.join(value.vibeHome, "paperclip-skill-links"));
  assert.equal(files.length, 2);
  assert.notEqual(files[0], files[1]);
});

test("drops an invalid previousSource field but keeps the record", async (t) => {
  const value = await fixture(t);
  await syncSkills(value.ctx, [EXTRA_KEY]);
  const state = await readState(value);
  assert.ok(state);
  const record = state.links.extra;
  assert.ok(record);
  await writeState(value, {
    ...state,
    links: { extra: { ...record, previousSource: "relative/path" } },
  });
  const snapshot = await syncSkills(value.ctx, [EXTRA_KEY]);
  assert.ok(snapshot.warnings.some((warning) => warning.includes("invalid previous source")));
  const entry = snapshot.entries.find((candidate) => candidate.key === EXTRA_KEY);
  assert.equal(entry?.managed, true);
  assert.equal(entry?.state, "installed");
});

test("fails the run path when a desired skill cannot be mounted", { skip: WIN32 }, async (t) => {
  const value = await fixture(t);
  setCatalog(value, [catalogEntry(value, EXTRA_KEY)]);
  value.config.paperclipSkillSync = { desiredSkills: [EXTRA_KEY] };
  const home = path.join(value.vibeHome, "skills");
  await fs.mkdir(home, { recursive: true });
  await fs.chmod(home, 0o555);
  try {
    const logs: string[] = [];
    await assert.rejects(
      runSync(value, SCOPE, logs),
      (error: unknown) => error instanceof SkillMountError && error.message.includes(EXTRA_KEY),
    );
    assert.ok(logs.some((chunk) => chunk.includes("could not be mounted")));
  } finally {
    await fs.chmod(home, 0o755);
  }
});

test("warns on non-operational conflict skips on the run path", async (t) => {
  const value = await fixture(t);
  setCatalog(value, [catalogEntry(value, EXTRA_KEY)]);
  value.config.paperclipSkillSync = { desiredSkills: [EXTRA_KEY] };
  await fs.mkdir(linkPath(value, "extra"), { recursive: true });
  await fs.writeFile(path.join(linkPath(value, "extra"), "SKILL.md"), "user owned");
  const logs = await runSync(value);
  assert.ok(logs.some((chunk) => chunk.includes("a different entry already exists")));
  assert.equal(await fs.readFile(path.join(linkPath(value, "extra"), "SKILL.md"), "utf8"), "user owned");
});

test("fails the run path when the operational skill is conflicted", async (t) => {
  const value = await fixture(t);
  setCatalog(value, [catalogEntry(value, OPERATIONAL_KEY)]);
  await fs.mkdir(linkPath(value, "paperclip"), { recursive: true });
  const logs: string[] = [];
  await assert.rejects(
    runSync(value, SCOPE, logs),
    (error: unknown) => error instanceof SkillMountError && error.message.includes(OPERATIONAL_KEY),
  );
  assert.ok(logs.some((chunk) => chunk.includes("a different entry already exists")));
});

test("handles runtime names that collide with Object.prototype", async (t) => {
  const value = await fixture(t);
  const userDir = await makeSource(value.root, "user-skill");
  await fs.mkdir(path.join(value.vibeHome, "skills"), { recursive: true });
  await fs.symlink(userDir, linkPath(value, "constructor"));
  await fs.symlink(userDir, linkPath(value, "toString"));
  setCatalog(value, [
    { key: "example/ctor", runtimeName: "constructor", source: value.extraSource },
    { key: "example/tostring", runtimeName: "toString", source: value.extraSource },
  ]);
  const snapshot = await syncSkills(value.ctx, ["example/ctor", "example/tostring"]);
  // No crash: inherited properties are never treated as ownership records.
  assert.equal(await fs.readlink(linkPath(value, "constructor")), userDir);
  assert.equal(await fs.readlink(linkPath(value, "toString")), userDir);
  assert.ok(snapshot.warnings.some((warning) => warning.includes("a different entry already exists")));
});

test("retains ownership records when link inspection fails", { skip: WIN32 }, async (t) => {
  const value = await fixture(t);
  await syncSkills(value.ctx, [OPERATIONAL_KEY, EXTRA_KEY]);
  const home = path.join(value.vibeHome, "skills");
  await fs.chmod(home, 0o000);
  try {
    setCatalog(value, []);
    const snapshot = await syncSkills(value.ctx, []);
    // EACCES is not absence: records are retained and nothing is pruned.
    const state = await readState(value);
    assert.ok(state?.links.extra);
    assert.ok(state?.links.paperclip);
    assert.ok(snapshot.warnings.some((warning) => warning.includes("Could not inspect")));
  } finally {
    await fs.chmod(home, 0o755);
  }
  // Once inspection works again, the authoritative empty catalog prunes.
  await syncSkills(value.ctx, []);
  await assert.rejects(fs.lstat(linkPath(value, "extra")));
  await assert.rejects(fs.lstat(linkPath(value, "paperclip")));
});

test("dedupe keeps the operational entry over an earlier duplicate name", async (t) => {
  const value = await fixture(t);
  const fakeSource = await makeSource(value.root, "fake-operational");
  setCatalog(value, [
    { key: "example/fake", runtimeName: "paperclip", source: fakeSource },
    catalogEntry(value, OPERATIONAL_KEY),
  ]);
  const snapshot = await syncSkills(value.ctx, [OPERATIONAL_KEY]);
  assert.equal(await fs.readlink(linkPath(value, "paperclip")), value.operationalSource);
  assert.ok(snapshot.warnings.some((warning) => warning.includes("example/fake") && warning.includes(OPERATIONAL_KEY)));
  const state = await readState(value);
  assert.equal(state?.links.paperclip?.source, value.operationalSource);
});

test("dedupe keeps a desired entry over an earlier undesired duplicate name", async (t) => {
  const value = await fixture(t);
  const undesiredSource = await makeSource(value.root, "undesired-shared");
  const desiredSource = await makeSource(value.root, "desired-shared");
  setCatalog(value, [
    { key: "example/undesired", runtimeName: "shared", source: undesiredSource },
    { key: "example/desired", runtimeName: "shared", source: desiredSource },
  ]);
  const snapshot = await syncSkills(value.ctx, ["example/desired"]);
  assert.equal(await fs.readlink(linkPath(value, "shared")), desiredSource);
  assert.ok(snapshot.warnings.some((warning) => warning.includes("example/undesired") && warning.includes("example/desired")));
});

test("detects the operational skill by normalized key, not exact case", async (t) => {
  const value = await fixture(t);
  const variantKey = "PaperclipAI/Paperclip/Paperclip";
  setCatalog(value, [{ key: variantKey, runtimeName: "paperclip", source: value.operationalSource }]);
  // Without a conflict the run path mounts and runs.
  await runSync(value);
  assert.equal(await fs.readlink(linkPath(value, "paperclip")), value.operationalSource);
  // A user directory at the name is not usable: the run fails fast.
  await fs.unlink(linkPath(value, "paperclip"));
  await fs.mkdir(linkPath(value, "paperclip"), { recursive: true });
  const logs: string[] = [];
  await assert.rejects(
    runSync(value, SCOPE, logs),
    (error: unknown) => error instanceof SkillMountError,
  );
});

test("keeps the last-known operational link when its source is marked missing", async (t) => {
  const value = await fixture(t);
  setCatalog(value, [catalogEntry(value, OPERATIONAL_KEY)]);
  await syncSkills(value.ctx, [OPERATIONAL_KEY]);
  assert.equal(await fs.readlink(linkPath(value, "paperclip")), value.operationalSource);
  catalogEntry(value, OPERATIONAL_KEY).sourceStatus = "missing";
  const snapshot = await syncSkills(value.ctx, [OPERATIONAL_KEY]);
  assert.equal(await fs.readlink(linkPath(value, "paperclip")), value.operationalSource);
  assert.ok(snapshot.warnings.some((warning) => warning.includes("keeping the last-known link")));
  // The old source still exists and is usable, so the run path proceeds.
  await runSync(value);
  // If the old source is gone too, nothing usable remains and the run fails.
  await fs.rm(value.operationalSource, { recursive: true, force: true });
  const logs: string[] = [];
  await assert.rejects(
    runSync(value, SCOPE, logs),
    (error: unknown) => error instanceof SkillMountError,
  );
});

test("preserves a user symlink chain that merely resolves to a recorded source", async (t) => {
  const value = await fixture(t);
  await syncSkills(value.ctx, [EXTRA_KEY]);
  // The user replaces the managed link with their own chain: skills/extra ->
  // alias -> extraSource. Lexical ownership must not match through the alias.
  const alias = path.join(value.root, "user-alias");
  await fs.symlink(value.extraSource, alias);
  await fs.unlink(linkPath(value, "extra"));
  await fs.symlink(alias, linkPath(value, "extra"));
  setCatalog(value, catalog(value).filter((entry) => entry.key !== EXTRA_KEY));
  const snapshot = await syncSkills(value.ctx, []);
  assert.equal(await fs.readlink(linkPath(value, "extra")), alias);
  const state = await readState(value);
  assert.equal(state?.links.extra, undefined);
  assert.ok(snapshot.warnings.some((warning) => warning.includes("no longer matches its recorded source")));
});

test("the mutex serializes one home and parallelizes distinct homes", async () => {
  const { section, max, reset } = overlapProbe();
  await Promise.all([
    withSkillSyncLock("/tmp/mutex-test-home-a", section),
    withSkillSyncLock("/tmp/mutex-test-home-a", section),
    withSkillSyncLock("/tmp/mutex-test-home-a", section),
  ]);
  assert.equal(max(), 1);
  reset();
  await Promise.all([
    withSkillSyncLock("/tmp/mutex-test-home-a", section),
    withSkillSyncLock("/tmp/mutex-test-home-b", section),
  ]);
  assert.equal(max(), 2);
});

test("a waiter that is aborted stops waiting without running, and later waiters stay behind the real holder", async () => {
  const home = "/tmp/mutex-test-home-abort";
  const order: string[] = [];
  let release!: () => void;
  const held = new Promise<void>((resolve) => {
    release = resolve;
  });
  const holder = withSkillSyncLock(home, async () => {
    order.push("holder start");
    await held;
    order.push("holder end");
  });
  // Each caller resolves its lock key before it queues, so they are started one after the other to queue in this order.
  const settle = () => new Promise((resolve) => setTimeout(resolve, 25));
  await settle();
  const controller = new AbortController();
  const aborted = withSkillSyncLock(home, async () => void order.push("aborted ran"), controller.signal);
  await settle();
  const later = withSkillSyncLock(home, async () => void order.push("later ran"));
  await settle();
  controller.abort(new Error("run stopped"));
  await assert.rejects(aborted, /run stopped/);
  await settle();
  assert.deepEqual(order, ["holder start"], "the later waiter does not overtake the holder because an earlier waiter left");
  release();
  await Promise.all([holder, later]);
  assert.deepEqual(order, ["holder start", "holder end", "later ran"]);
});

test("a signal that is already aborted never runs the section and leaves the home free; a section that has started always completes", async () => {
  const home = "/tmp/mutex-test-home-abort-started";
  const before = new AbortController();
  before.abort(new Error("already stopped"));
  let ran = false;
  await assert.rejects(withSkillSyncLock(home, async () => void (ran = true), before.signal), /already stopped/);
  assert.equal(ran, false);
  const during = new AbortController();
  const result = await withSkillSyncLock(home, async () => {
    during.abort(new Error("stopped mid-sync"));
    await new Promise((resolve) => setTimeout(resolve, 10));
    return "completed";
  }, during.signal);
  assert.equal(result, "completed", "a sync that started is never abandoned halfway");
  assert.equal(await withSkillSyncLock(home, async () => "free"), "free");
});

test("prunes stale links even when the catalog contains an unrelated unsafe runtime name", async (t) => {
  const value = await fixture(t);
  await syncSkills(value.ctx, [EXTRA_KEY]);
  setCatalog(value, [{ key: "example/evil", runtimeName: "../evil", source: "/nonexistent" }]);
  const snapshot = await syncSkills(value.ctx, []);
  // The unsafe entry's key (example/evil) is unrelated to the tracked key, so
  // it must not freeze cleanup: the stale link is pruned (issue #10).
  await assert.rejects(fs.lstat(linkPath(value, "extra")));
  const state = await readState(value);
  assert.equal(state?.links.extra, undefined);
  assert.ok(snapshot.warnings.some((warning) => warning.includes("unsafe")));
  assert.ok(!snapshot.warnings.some((warning) => warning.includes("shares its key")));
});

test("keeps a tracked link when an unsafe catalog entry shares its key", async (t) => {
  const value = await fixture(t);
  await syncSkills(value.ctx, [EXTRA_KEY]);
  // Same key as the tracked link, but an unmountable runtime name: the
  // assignment is ambiguous, so pruning must not touch the verified link.
  setCatalog(value, [{ key: EXTRA_KEY, runtimeName: "../extra", source: value.extraSource }]);
  const snapshot = await syncSkills(value.ctx, []);
  assert.equal(await fs.readlink(linkPath(value, "extra")), value.extraSource);
  const state = await readState(value);
  assert.ok(state?.links.extra);
  assert.ok(snapshot.warnings.some((warning) => warning.includes("shares its key")));
  const extra = snapshot.entries.find((entry) => entry.runtimeName === "extra");
  assert.ok(extra?.detail?.includes("kept while an unsafe catalog entry shares its key"));
});

test("does not repoint when an unsafe catalog entry shares the key", async (t) => {
  const value = await fixture(t);
  await syncSkills(value.ctx, [EXTRA_KEY]);
  const updated = await makeSource(value.root, "extra-v2");
  setCatalog(value, [
    { key: EXTRA_KEY, runtimeName: "extra", source: updated },
    { key: EXTRA_KEY, runtimeName: "../evil", source: updated },
  ]);
  const snapshot = await syncSkills(value.ctx, [EXTRA_KEY]);
  // The safe entry would repoint, but the same-key unsafe entry makes the
  // assignment ambiguous: the verified link is kept.
  assert.equal(await fs.readlink(linkPath(value, "extra")), value.extraSource);
  assert.ok(snapshot.warnings.some((warning) => warning.includes("shares its key")));
});

test("does not overwrite state that could not be read", { skip: WIN32 }, async (t) => {
  const value = await fixture(t);
  await syncSkills(value.ctx, [EXTRA_KEY]);
  const filePath = statePath(value);
  await fs.chmod(filePath, 0o000);
  try {
    const snapshot = await syncSkills(value.ctx, [EXTRA_KEY]);
    assert.ok(snapshot.warnings.some((warning) => warning.includes("could not be read")));
    assert.equal(await fs.readlink(linkPath(value, "extra")), value.extraSource);
  } finally {
    await fs.chmod(filePath, 0o644);
  }
  // The unreadable file was not overwritten: the original record survives.
  const state = await readState(value);
  assert.equal(state?.links.extra?.source, value.extraSource);
});

test("keeps a usable older operational link when the new source has vanished", async (t) => {
  const value = await fixture(t);
  setCatalog(value, [catalogEntry(value, OPERATIONAL_KEY)]);
  await syncSkills(value.ctx, [OPERATIONAL_KEY]);
  const v2 = await makeSource(value.root, "operational-v2");
  catalogEntry(value, OPERATIONAL_KEY).source = v2;
  // The selected v2 source vanishes without the host flagging it missing.
  await fs.rm(v2, { recursive: true, force: true });
  const snapshot = await syncSkills(value.ctx, [OPERATIONAL_KEY]);
  // The repoint is aborted: the usable v1 link and its record are kept.
  assert.equal(await fs.readlink(linkPath(value, "paperclip")), value.operationalSource);
  assert.ok(snapshot.warnings.some((warning) => warning.includes("selected source is not usable")));
  const state = await readState(value);
  assert.equal(state?.links.paperclip?.source, value.operationalSource);
  // The run path proceeds with the usable older version, with a warning.
  value.config.paperclipSkillSync = { desiredSkills: [OPERATIONAL_KEY] };
  const logs = await runSync(value);
  assert.ok(logs.some((chunk) => chunk.includes("different from the catalog selection")));
});

test("treats an unreadable SKILL.md as an unusable source", { skip: WIN32 }, async (t) => {
  const value = await fixture(t);
  setCatalog(value, [catalogEntry(value, OPERATIONAL_KEY)]);
  await syncSkills(value.ctx, [OPERATIONAL_KEY]);
  const v2 = await makeSource(value.root, "operational-v2");
  catalogEntry(value, OPERATIONAL_KEY).source = v2;
  await fs.chmod(path.join(v2, "SKILL.md"), 0o000);
  try {
    const snapshot = await syncSkills(value.ctx, [OPERATIONAL_KEY]);
    assert.equal(await fs.readlink(linkPath(value, "paperclip")), value.operationalSource);
    assert.ok(snapshot.warnings.some((warning) => warning.includes("selected source is not usable")));
  } finally {
    await fs.chmod(path.join(v2, "SKILL.md"), 0o644);
  }
  // Readable again: the repoint completes.
  await syncSkills(value.ctx, [OPERATIONAL_KEY]);
  assert.equal(await fs.readlink(linkPath(value, "paperclip")), v2);
});

test("the mutex shares one lock across aliased parents of a missing home", async () => {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), "vibe-mutex-alias-"));
  try {
    const realParent = path.join(root, "real-parent");
    await fs.mkdir(realParent, { recursive: true });
    const aliasParent = path.join(root, "alias-parent");
    await fs.symlink(realParent, aliasParent);
    // The home itself does not exist yet under either spelling.
    const viaAlias = path.join(aliasParent, "newhome");
    const viaReal = path.join(realParent, "newhome");
    const { section, max } = overlapProbe();
    await Promise.all([
      withSkillSyncLock(viaAlias, section),
      withSkillSyncLock(viaReal, section),
    ]);
    assert.equal(max(), 1);
  } finally {
    await fs.rm(root, { recursive: true, force: true });
  }
});

test("gates destructive pass-1 cleanup on a partially malformed catalog", async (t) => {
  const value = await fixture(t);
  await syncSkills(value.ctx, [EXTRA_KEY]);
  const otherSource = await makeSource(value.root, "other-source");
  // Key EXTRA_KEY's entry is dropped as malformed (empty source); another key
  // takes over the same runtime name. The catalog is not trustworthy, so the
  // still-desired key's link must not be removed via the other entry.
  setCatalog(value, [
    { key: EXTRA_KEY, runtimeName: "extra", source: "" },
    { key: "example/other", runtimeName: "extra", source: otherSource },
  ]);
  value.config.paperclipSkillSync = { desiredSkills: [EXTRA_KEY] };
  const snapshot = await syncSkills(value.ctx, [EXTRA_KEY]);
  assert.equal(await fs.readlink(linkPath(value, "extra")), value.extraSource);
  const state = await readState(value);
  assert.ok(state?.links.extra);
  assert.ok(snapshot.warnings.some((warning) => warning.includes("cleanup is disabled")));
});

test("reports a pending update as stale, not installed", async (t) => {
  const value = await fixture(t);
  await syncSkills(value.ctx, [EXTRA_KEY]);
  const updated = await makeSource(value.root, "extra-v2");
  catalogEntry(value, EXTRA_KEY).source = updated;
  value.config.paperclipSkillSync = { desiredSkills: [EXTRA_KEY] };
  // listSkills without a sync: the link still points at the old source.
  const snapshot = await listSkills(value.ctx);
  const entry = snapshot.entries.find((candidate) => candidate.key === EXTRA_KEY);
  assert.equal(entry?.managed, true);
  assert.equal(entry?.state, "stale");
  assert.ok(entry?.detail?.includes("source update pending"));
});

test("defers install when the selected source is not usable", async (t) => {
  const value = await fixture(t);
  // The selected source path does not exist (and was never flagged missing).
  const gone = path.join(value.root, "never-created-source");
  setCatalog(value, [{ key: EXTRA_KEY, runtimeName: "extra", source: gone }]);
  const snapshot = await syncSkills(value.ctx, [EXTRA_KEY]);
  await assert.rejects(fs.lstat(linkPath(value, "extra")));
  assert.ok(snapshot.warnings.some((warning) => warning.includes("selected source is not usable")));
  assert.equal(snapshot.entries.find((entry) => entry.key === EXTRA_KEY)?.state, "missing");
  // The run path fails fast for the desired skill.
  value.config.paperclipSkillSync = { desiredSkills: [EXTRA_KEY] };
  await assert.rejects(
    runSync(value),
    (error: unknown) => error instanceof SkillMountError && error.message.includes(EXTRA_KEY),
  );
});

test("defers new installs while the state file is corrupt", async (t) => {
  const value = await fixture(t);
  await writeCorruptState(value);
  const snapshot = await syncSkills(value.ctx, [EXTRA_KEY]);
  await assert.rejects(fs.lstat(linkPath(value, "extra")));
  assert.ok(snapshot.warnings.some((warning) => warning.includes("corrupt")));
  assert.ok(snapshot.warnings.some((warning) => warning.includes("tracking is disabled")));
  assert.equal(await fs.readFile(statePath(value), "utf8"), CORRUPT_STATE);
});

test("fails the run when a desired entry loses dedup to a different key", async (t) => {
  const value = await fixture(t);
  const sourceA = await makeSource(value.root, "dedup-a");
  const sourceB = await makeSource(value.root, "dedup-b");
  setCatalog(value, [
    { key: "example/a", runtimeName: "shared", source: sourceA },
    { key: "example/b", runtimeName: "shared", source: sourceB },
  ]);
  value.config.paperclipSkillSync = { desiredSkills: ["example/a", "example/b"] };
  const logs: string[] = [];
  await assert.rejects(
    runSync(value, SCOPE, logs),
    (error: unknown) => error instanceof SkillMountError && error.message.includes("example/b") && error.message.includes("duplicates"),
  );
  // The winner is still mounted; only the dropped desired key fails the run.
  assert.equal(await fs.readlink(linkPath(value, "shared")), sourceA);
  assert.ok(logs.some((chunk) => chunk.includes("duplicates skill")));
});

test("does not fail the run when a dropped duplicate shares the winner's key", async (t) => {
  const value = await fixture(t);
  const sourceA = await makeSource(value.root, "dedup-same-a");
  const sourceB = await makeSource(value.root, "dedup-same-b");
  setCatalog(value, [
    { key: "example/a", runtimeName: "shared", source: sourceA },
    { key: "example/a", runtimeName: "shared", source: sourceB },
  ]);
  value.config.paperclipSkillSync = { desiredSkills: ["example/a"] };
  // Same key twice: the skill is mounted via the winner, so the run proceeds.
  await runSync(value);
  assert.equal(await fs.readlink(linkPath(value, "shared")), sourceA);
});

test("force-desired feedback skills warn instead of failing the run", async (t) => {
  const value = await fixture(t);
  const complainKey = "paperclipai/paperclip/complain";
  // An unusable source that is NOT marked missing: a directory without SKILL.md.
  const brokenSource = path.join(value.root, "complain-broken");
  await fs.mkdir(brokenSource, { recursive: true });
  setCatalog(value, [
    { key: OPERATIONAL_KEY, runtimeName: "paperclip", source: value.operationalSource },
    { key: complainKey, runtimeName: "complain", source: brokenSource },
  ]);
  // No explicit preference: the legacy resolver force-desires the operational
  // and feedback keys. The broken feedback skill must warn, not brick runs.
  const logs = await runSync(value);
  assert.equal(await fs.readlink(linkPath(value, "paperclip")), value.operationalSource);
  await assert.rejects(fs.lstat(linkPath(value, "complain")));
  assert.ok(logs.some((chunk) => chunk.includes("selected source is not usable")));
  // Explicitly choosing the same broken skill still fails the run.
  value.config.paperclipSkillSync = { desiredSkills: [complainKey] };
  await assert.rejects(
    runSync(value),
    (error: unknown) => error instanceof SkillMountError && error.message.includes(complainKey),
  );
});

test("names the tracking-disabled cause when a new explicit skill cannot be mounted", async (t) => {
  const value = await fixture(t);
  await writeCorruptState(value);
  setCatalog(value, [catalogEntry(value, EXTRA_KEY)]);
  value.config.paperclipSkillSync = { desiredSkills: [EXTRA_KEY] };
  await assert.rejects(
    runSync(value),
    (error: unknown) =>
      error instanceof SkillMountError &&
      error.message.includes(EXTRA_KEY) &&
      error.message.includes("ownership tracking is disabled"),
  );
  await assert.rejects(fs.lstat(linkPath(value, "extra")));
  // Fail-closed: the corrupt file is still never overwritten.
  assert.equal(await fs.readFile(statePath(value), "utf8"), CORRUPT_STATE);
});

test("cleanup-disabled warnings name the actual cause", async (t) => {
  const value = await fixture(t);
  await syncSkills(value.ctx, [EXTRA_KEY]);
  // Corrupt the state file: tracking is disabled while the catalog stays
  // authoritative, so warnings must not blame the catalog.
  await writeCorruptState(value);
  // Deselect the skill: the entry stays in the catalog but is not desired.
  // The live link exact-matches the catalog source, so cleanup would run
  // but for disabled tracking.
  const snapshot = await syncSkills(value.ctx, []);
  assert.equal(await fs.readlink(linkPath(value, "extra")), value.extraSource);
  const warning = snapshot.warnings.find((candidate) => candidate.includes("cleanup is disabled"));
  assert.ok(warning?.includes("ownership tracking is disabled"), JSON.stringify(snapshot.warnings));
  assert.ok(!warning?.includes("catalog not authoritative"));
});

test("dedupe prefers an explicitly chosen skill over a forced one in either order", async (t) => {
  const forcedKey = "paperclipai/paperclip/complain";
  const chosenKey = "example/chosen";
  for (const forcedFirst of [true, false]) {
    const value = await fixture(t);
    const forcedSource = await makeSource(value.root, "forced-shared");
    const chosenSource = await makeSource(value.root, "chosen-shared");
    const forcedEntry = { key: forcedKey, runtimeName: "shared", source: forcedSource };
    const chosenEntry = { key: chosenKey, runtimeName: "shared", source: chosenSource };
    // The operational entry must be present for the legacy resolver to force
    // the feedback key into the desired set.
    setCatalog(value, [
      ...(forcedFirst ? [forcedEntry, chosenEntry] : [chosenEntry, forcedEntry]),
      { key: OPERATIONAL_KEY, runtimeName: "paperclip", source: value.operationalSource },
    ]);
    value.config.paperclipSkillSync = { desiredSkills: [chosenKey] };
    // Both orders must run and mount the explicitly chosen skill: a forced
    // feedback skill listed first must not displace it (order-dependent brick).
    await runSync(value);
    assert.equal(await fs.readlink(linkPath(value, "shared")), chosenSource);
  }
});

test("operational failure names the tracking-disabled cause when no link exists", async (t) => {
  const value = await fixture(t);
  await writeCorruptState(value);
  setCatalog(value, [catalogEntry(value, OPERATIONAL_KEY)]);
  // No explicit preference: the operational skill is force-desired and its
  // install is deferred (tracking disabled), so the run fails — with the cause.
  await assert.rejects(
    runSync(value),
    (error: unknown) =>
      error instanceof SkillMountError &&
      error.message.includes(OPERATIONAL_KEY) &&
      error.message.includes("ownership tracking is disabled"),
  );
  await assert.rejects(fs.lstat(linkPath(value, "paperclip")));
});

/** An explicitly chosen skill installed at runtime name "old" from source "v1". */
async function installAtOldName(t: TestContext, key: string) {
  const value = await fixture(t);
  const v1 = await makeSource(value.root, "v1");
  setCatalog(value, [{ key, runtimeName: "old", source: v1 }]);
  value.config.paperclipSkillSync = { desiredSkills: [key] };
  await runSync(value);
  return { value, v1, v2: path.join(value.root, "v2") };
}

test("fails the run when an installed explicit skill loses its source", async (t) => {
  for (const lost of ["", "SKILL.md"]) {
    const value = await fixture(t);
    value.config.paperclipSkillSync = { desiredSkills: [EXTRA_KEY] };
    await runSync(value);
    await fs.rm(path.join(value.extraSource, lost), { recursive: true });
    await assert.rejects(runSync(value), SkillMountError);
    assert.equal(await fs.readlink(linkPath(value, "extra")), value.extraSource);
  }
});

test("only warns when an installed feedback skill loses its source", async (t) => {
  const value = await fixture(t);
  const key = "paperclipai/paperclip/complain";
  setCatalog(value, [catalogEntry(value, OPERATIONAL_KEY), { key, runtimeName: "complain", source: value.extraSource }]);
  await runSync(value);
  await fs.rm(value.extraSource, { recursive: true });
  const logs = await runSync(value);
  assert.ok(logs.some((chunk) => chunk.includes("its source is not usable")));
});

test("runs on a usable older link after a refused update and fails once it is unusable", async (t) => {
  const value = await fixture(t);
  value.config.paperclipSkillSync = { desiredSkills: [EXTRA_KEY] };
  await runSync(value);
  catalogEntry(value, EXTRA_KEY).source = path.join(value.root, "never-created");
  await runSync(value);
  await fs.rm(value.extraSource, { recursive: true });
  await assert.rejects(runSync(value), SkillMountError);
});

test("fails the run when the chosen skill's name still links another skill", async (t) => {
  const value = await fixture(t);
  setCatalog(value, [{ key: "example/b", runtimeName: "shared", source: value.extraSource }]);
  await syncSkills(value.ctx, ["example/b"]);
  const missing = path.join(value.root, "never-created");
  setCatalog(value, [{ key: "example/a", runtimeName: "shared", source: missing }]);
  value.config.paperclipSkillSync = { desiredSkills: ["example/a"] };
  const logs: string[] = [];
  await assert.rejects(runSync(value, SCOPE, logs), SkillMountError);
  assert.ok(logs.some((chunk) => chunk.includes("still belongs to skill example/b")));
  await assert.rejects(fs.lstat(linkPath(value, "shared")), { code: "ENOENT" });
  assert.equal((await readState(value))?.links.shared, undefined);
});

test("attributes a journaled cross-key link to the skill it was mounted for", async (t) => {
  const value = await fixture(t);
  setCatalog(value, [{ key: "example/b", runtimeName: "shared", source: value.extraSource }]);
  await syncSkills(value.ctx, ["example/b"]);
  // A crash between journaling the repoint to example/a and the disk swap.
  const state = await readState(value);
  assert.ok(state);
  const missing = path.join(value.root, "never-created");
  state.links.shared = { key: "example/a", source: missing, previousSource: value.extraSource, previousKey: "example/b" };
  await writeState(value, state);
  setCatalog(value, [{ key: "example/a", runtimeName: "shared", source: missing }]);
  value.config.paperclipSkillSync = { desiredSkills: ["example/a"] };
  const logs: string[] = [];
  await assert.rejects(runSync(value, SCOPE, logs), SkillMountError);
  assert.ok(logs.some((chunk) => chunk.includes("still belongs to skill example/b")));
  await assert.rejects(fs.lstat(linkPath(value, "shared")), { code: "ENOENT" });
  assert.equal((await readState(value))?.links.shared, undefined);
});

test("leaves a user link that reaches elsewhere through '..' on deselect and update", async (t) => {
  for (const change of ["deselect", "update"]) {
    const value = await fixture(t);
    const recorded = await makeSource(value.root, "a/skill");
    await makeSource(value.root, "b/skill");
    await fs.mkdir(path.join(value.root, "b", "subdir"));
    await fs.symlink(path.join(value.root, "b", "subdir"), path.join(value.root, "a", "alias"));
    setCatalog(value, [{ key: EXTRA_KEY, runtimeName: "extra", source: recorded }]);
    await syncSkills(value.ctx, [EXTRA_KEY]);
    // Lexically a/skill, but the filesystem reaches b/skill.
    const userText = `${value.root}/a/alias/../skill`;
    await fs.unlink(linkPath(value, "extra"));
    await fs.symlink(userText, linkPath(value, "extra"));
    if (change === "update") catalogEntry(value, EXTRA_KEY).source = await makeSource(value.root, "v2");
    const snapshot = await syncSkills(value.ctx, change === "update" ? [EXTRA_KEY] : []);
    assert.equal(await fs.readlink(linkPath(value, "extra")), userText);
    assert.equal((await readState(value))?.links.extra, undefined);
    const entry = snapshot.entries.find((candidate) => candidate.runtimeName === "extra");
    assert.equal(entry?.state, "external");
  }
});

test("judges an operational '..' link by the directory it really reaches", async (t) => {
  const value = await fixture(t);
  await makeSource(value.root, "b/skill");
  await fs.mkdir(path.join(value.root, "b", "subdir"));
  await fs.mkdir(path.join(value.vibeHome, "skills"));
  await fs.symlink(path.join(value.root, "b", "subdir"), path.join(value.root, "alias"));
  // Collapsed lexically this is <root>/skill, which does not exist.
  await fs.symlink(`${value.root}/alias/../skill`, linkPath(value, "paperclip"));
  const logs = await runSync(value);
  assert.ok(logs.some((chunk) => chunk.includes("different from the catalog selection")));
});

test("still manages a relative link that has no '..' segment", async (t) => {
  const value = await fixture(t);
  const source = await makeSource(path.join(value.vibeHome, "skills"), "bundled");
  setCatalog(value, [{ key: EXTRA_KEY, runtimeName: "extra", source }]);
  await fs.symlink("bundled", linkPath(value, "extra"));
  await syncSkills(value.ctx, [EXTRA_KEY]);
  await syncSkills(value.ctx, []);
  await assert.rejects(fs.lstat(linkPath(value, "extra")));
});

test("keeps the old link while a rename cannot be mounted, then removes it", async (t) => {
  for (const key of [OPERATIONAL_KEY, EXTRA_KEY]) {
    const { value, v1, v2 } = await installAtOldName(t, key);
    setCatalog(value, [{ key, runtimeName: "new", source: v2 }]);
    const logs = await runSync(value);
    assert.equal(await fs.readlink(linkPath(value, "old")), v1);
    assert.ok(logs.some((chunk) => chunk.includes("keeping the previous link old")));
    const entry = (await listSkills(value.ctx)).entries.find((candidate) => candidate.runtimeName === "old");
    assert.equal(entry?.state, "stale");
    assert.equal(entry?.detail, "Managed link under a previous runtime name; kept until the skill is mounted at its new name.");
    await makeSource(value.root, "v2");
    const after = await runSync(value);
    assert.equal(await fs.readlink(linkPath(value, "new")), v2);
    await assert.rejects(fs.lstat(linkPath(value, "old")));
    assert.ok(after.some((chunk) => chunk.includes("changed runtime name")));
    assert.ok(!after.some((chunk) => chunk.includes("no longer in the Paperclip catalog")));
  }
});

test("runs on the old operational link when a user directory occupies the new name", async (t) => {
  const { value, v1 } = await installAtOldName(t, OPERATIONAL_KEY);
  await fs.mkdir(linkPath(value, "new"));
  setCatalog(value, [{ key: OPERATIONAL_KEY, runtimeName: "new", source: v1 }]);
  const logs = await runSync(value);
  assert.ok(logs.some((chunk) => chunk.includes("running with the previous link old")));
  assert.equal((await fs.lstat(linkPath(value, "new"))).isDirectory(), true);
});

test("matches a renamed operational skill across key casing", async (t) => {
  const { value, v1, v2 } = await installAtOldName(t, OPERATIONAL_KEY);
  value.config.paperclipSkillSync = undefined;
  setCatalog(value, [{ key: OPERATIONAL_KEY.toUpperCase(), runtimeName: "new", source: v2 }]);
  await runSync(value);
  assert.equal(await fs.readlink(linkPath(value, "old")), v1);
});

test("keeps the old operational link for a rename while cleanup is disabled", async (t) => {
  const { value, v1, v2 } = await installAtOldName(t, OPERATIONAL_KEY);
  setCatalog(value, [
    { key: OPERATIONAL_KEY, runtimeName: "new", source: v2 },
    { key: "example/malformed", runtimeName: "malformed", source: "" },
  ]);
  const logs = await runSync(value);
  assert.ok(logs.some((chunk) => chunk.includes("running with the previous link old")));
  assert.equal(await fs.readlink(linkPath(value, "old")), v1);
});

test("does not count another skill's link at the new name of a rename", async (t) => {
  const value = await fixture(t);
  const a = await makeSource(value.root, "a");
  setCatalog(value, [
    { key: "example/a", runtimeName: "old", source: a },
    { key: "example/b", runtimeName: "new", source: value.extraSource },
  ]);
  await syncSkills(value.ctx, ["example/a", "example/b"]);
  setCatalog(value, [{ key: "example/a", runtimeName: "new", source: path.join(value.root, "never-created") }]);
  value.config.paperclipSkillSync = { desiredSkills: ["example/a"] };
  await runSync(value);
  assert.equal(await fs.readlink(linkPath(value, "old")), a);
  await assert.rejects(fs.lstat(linkPath(value, "new")), { code: "ENOENT" });
});

test("removes the old link and fails a rename when neither link is usable", async (t) => {
  const { value, v1, v2 } = await installAtOldName(t, EXTRA_KEY);
  await fs.rm(v1, { recursive: true });
  setCatalog(value, [{ key: EXTRA_KEY, runtimeName: "new", source: v2 }]);
  await assert.rejects(runSync(value), SkillMountError);
  await assert.rejects(fs.lstat(linkPath(value, "old")));
});

test("removes the old link of a renamed skill whose source is marked missing", async (t) => {
  const { value, v1 } = await installAtOldName(t, EXTRA_KEY);
  setCatalog(value, [{ key: EXTRA_KEY, runtimeName: "new", source: v1, sourceStatus: "missing" }]);
  await runSync(value);
  await assert.rejects(fs.lstat(linkPath(value, "old")));
});

test("does not fail the run when a repoint cannot be verified", async (t) => {
  const value = await fixture(t);
  value.config.paperclipSkillSync = { desiredSkills: [EXTRA_KEY] };
  await runSync(value);
  const v2 = await makeSource(value.root, "extra-v2");
  catalogEntry(value, EXTRA_KEY).source = v2;
  const symlink = fs.symlink.bind(fs);
  const lstat = fs.lstat.bind(fs);
  // Fail only the inspection that follows the new link's creation.
  let failNext = false;
  t.mock.method(fs, "symlink", async (...args: Parameters<typeof fs.symlink>) => {
    await symlink(...args);
    failNext = true;
  });
  t.mock.method(fs, "lstat", (async (target: string) => {
    if (failNext && target === linkPath(value, "extra")) {
      failNext = false;
      throw Object.assign(new Error("EIO"), { code: "EIO" });
    }
    return lstat(target);
  }) as typeof fs.lstat);
  const logs = await runSync(value);
  assert.ok(logs.some((chunk) => chunk.includes("could not be verified")));
  assert.equal(await fs.readlink(linkPath(value, "extra")), v2);
  assert.equal((await readState(value))?.links.extra?.previousSource, value.extraSource);
});

test("disables tracking for a dangling state symlink without replacing it", async (t) => {
  const value = await fixture(t);
  await fs.mkdir(path.dirname(statePath(value)), { recursive: true });
  await fs.symlink(path.join(value.root, "unmounted-volume", "state.json"), statePath(value));
  const snapshot = await syncSkills(value.ctx, [EXTRA_KEY]);
  assert.equal((await fs.lstat(statePath(value))).isSymbolicLink(), true);
  assert.ok(snapshot.warnings.some((warning) => warning.includes("tracking is disabled")));
  await assert.rejects(fs.lstat(linkPath(value, "extra")));
});

test("does not blame disabled tracking for an installed skill with an unusable source", async (t) => {
  const value = await fixture(t);
  value.config.paperclipSkillSync = { desiredSkills: [EXTRA_KEY] };
  await runSync(value);
  await writeCorruptState(value);
  await fs.rm(value.extraSource, { recursive: true });
  await assert.rejects(
    runSync(value),
    (error: unknown) => error instanceof SkillMountError && !error.message.includes("tracking is disabled"),
  );
});

/** Fail one matching fs call with EIO, counting from one. */
function failOnce(t: TestContext, method: "lstat" | "stat", target: string, call = 1): void {
  const original = fs[method].bind(fs) as (file: string) => Promise<unknown>;
  let matches = 0;
  t.mock.method(fs, method, (async (file: string) => {
    if (file === target && ++matches === call) {
      throw Object.assign(new Error("EIO"), { code: "EIO" });
    }
    return original(file);
  }) as typeof fs.lstat);
}

test("fails the run when cleanup breaks what a new mount resolves through", async (t) => {
  // A rename of the same skill, and a fresh install of another one.
  for (const key of [EXTRA_KEY, "example/other"]) {
    const value = await fixture(t);
    value.config.paperclipSkillSync = { desiredSkills: [EXTRA_KEY] };
    await runSync(value);
    // The selected source is reached through a link that this sync prunes.
    setCatalog(value, [{ key, runtimeName: "new", source: linkPath(value, "extra") }]);
    value.config.paperclipSkillSync = { desiredSkills: [key] };
    await assert.rejects(runSync(value), SkillMountError);
    await assert.rejects(fs.lstat(linkPath(value, "extra")));
  }
});

test("fails the run when a kept operational link stops resolving after cleanup", async (t) => {
  const value = await fixture(t);
  const helper = { key: "example/helper", runtimeName: "helper", source: value.extraSource };
  setCatalog(value, [helper, { key: OPERATIONAL_KEY, runtimeName: "old", source: linkPath(value, "helper") }]);
  await syncSkills(value.ctx, ["example/helper"]);
  setCatalog(value, [{ key: OPERATIONAL_KEY, runtimeName: "new", source: path.join(value.root, "never-created") }]);
  value.config.paperclipSkillSync = { desiredSkills: [] };
  await assert.rejects(runSync(value), SkillMountError);
  await assert.rejects(fs.lstat(linkPath(value, "helper")));
});

test("does not prune a rename's old link after an indeterminate inspection", async (t) => {
  for (const [method, file] of [["lstat", ""], ["stat", "SKILL.md"]] as const) {
    const { value, v1, v2 } = await installAtOldName(t, EXTRA_KEY);
    setCatalog(value, [{ key: EXTRA_KEY, runtimeName: "new", source: v2 }]);
    failOnce(t, method, path.join(linkPath(value, "old"), file));
    await runSync(value);
    t.mock.restoreAll();
    assert.equal(await fs.readlink(linkPath(value, "old")), v1);
  }
});

test("keeps the old operational link when the renamed skill's source is marked missing", async (t) => {
  const { value, v1 } = await installAtOldName(t, OPERATIONAL_KEY);
  setCatalog(value, [{ key: OPERATIONAL_KEY, runtimeName: "new", source: v1, sourceStatus: "missing" }]);
  const logs = await runSync(value);
  assert.ok(logs.some((chunk) => chunk.includes("running with the previous link old")));
});

test("recovers the previous skill key after a transient inspection error during a rename", async (t) => {
  const { value, v1, v2 } = await installAtOldName(t, EXTRA_KEY);
  const state = await readState(value);
  assert.ok(state);
  state.links.old = {
    key: "example/other",
    source: value.operationalSource,
    previousKey: EXTRA_KEY,
    previousSource: v1,
  };
  await writeState(value, state);
  setCatalog(value, [{ key: EXTRA_KEY, runtimeName: "new", source: v2 }]);
  failOnce(t, "lstat", linkPath(value, "old"));
  const logs = await runSync(value);
  assert.ok(logs.some((line) => line.includes(`Skill ${EXTRA_KEY} is not mounted under its new runtime name`)));
  assert.equal(await fs.readlink(linkPath(value, "old")), v1);
});

test("warns without failing the run when the final mount inspection fails", async (t) => {
  const value = await fixture(t);
  value.config.paperclipSkillSync = { desiredSkills: [EXTRA_KEY] };
  await runSync(value);
  failOnce(t, "lstat", linkPath(value, "extra"), 2);
  const logs = await runSync(value);
  assert.ok(logs.some((line) => line.includes("extra") && line.includes("EIO")));
});

test("keeps a journaled link when the skill it was mounted for has an unsafe name", async (t) => {
  for (const name of ["shared", "gone"]) {
    const value = await fixture(t);
    setCatalog(value, [{ key: "example/a", runtimeName: name, source: value.extraSource }]);
    await syncSkills(value.ctx, ["example/a"]);
    const state = await readState(value);
    assert.ok(state);
    state.links[name] = { key: "example/b", source: path.join(value.root, "b"), previousSource: value.extraSource, previousKey: "example/a" };
    await writeState(value, state);
    setCatalog(value, [
      { key: "example/a", runtimeName: "../bad", source: value.extraSource },
      { key: "example/b", runtimeName: "shared", source: state.links[name].source },
    ]);
    await syncSkills(value.ctx, []);
    assert.equal(await fs.readlink(linkPath(value, name)), value.extraSource);
  }
});

test("does not report a link as managed when its text cannot be re-read", async (t) => {
  const value = await fixture(t);
  await syncSkills(value.ctx, [EXTRA_KEY]);
  const readlink = fs.readlink.bind(fs) as (file: string) => Promise<string>;
  let reads = 0;
  // listSkills reads each link twice: adapter-utils first, then the adapter.
  t.mock.method(fs, "readlink", (async (file: string) => {
    if (file === linkPath(value, "extra") && ++reads === 2) throw Object.assign(new Error("EIO"), { code: "EIO" });
    return readlink(file);
  }) as typeof fs.readlink);
  const snapshot = await listSkills(value.ctx);
  assert.equal(snapshot.entries.find((entry) => entry.runtimeName === "extra")?.state, "external");
});

test("reports a dangling state symlink only when the path is one", async (t) => {
  const value = await fixture(t);
  await syncSkills(value.ctx, [EXTRA_KEY]);
  const readFile = fs.readFile.bind(fs) as (file: string, encoding: "utf8") => Promise<string>;
  t.mock.method(fs, "readFile", (async (file: string, encoding: "utf8") => {
    if (file === statePath(value)) throw Object.assign(new Error("ENOENT"), { code: "ENOENT" });
    return readFile(file, encoding);
  }) as typeof fs.readFile);
  const snapshot = await listSkills(value.ctx);
  assert.ok(snapshot.warnings.some((warning) => warning.includes("could not be read")));
  assert.ok(!snapshot.warnings.some((warning) => warning.includes("symlink")));
});

test("prunes a revoked owner even when the replacement only warns", async (t) => {
  for (const missing of [false, true]) {
    const { value, v2 } = await installAtOldName(t, EXTRA_KEY);
    const key = missing ? "example/replacement" : "paperclipai/paperclip/complain";
    setCatalog(value, [{ key, runtimeName: "old", source: v2, sourceStatus: missing ? "missing" : "available" }]);
    value.config.paperclipSkillSync = { desiredSkills: missing ? [key] : [] };
    await runSync(value);
    await assert.rejects(fs.lstat(linkPath(value, "old")), { code: "ENOENT" });
    assert.equal((await readState(value))?.links.old, undefined);
  }
});

test("keeps a rename fallback under a reassigned name until the new mount succeeds", async (t) => {
  for (const key of [EXTRA_KEY, OPERATIONAL_KEY]) {
    for (const reverse of [false, true]) {
      for (const missing of [false, true]) {
        const { value, v1, v2 } = await installAtOldName(t, key);
        const incoming: CatalogEntry = {
          key: "example/other", runtimeName: "old", source: value.extraSource,
          sourceStatus: missing ? "missing" : "available",
        };
        const renamed = { key, runtimeName: "new", source: v2 };
        setCatalog(value, reverse ? [renamed, incoming] : [incoming, renamed]);
        if (missing) value.config.paperclipSkillSync = { desiredSkills: [key, incoming.key] };
        const logs = await runSync(value);
        assert.ok(logs.some((line) => line.includes("keeping the previous link old")));
        assert.equal(await fs.readlink(linkPath(value, "old")), v1);
        assert.equal((await readState(value))?.links.old?.key, key);
        const { entries } = await listSkills(value.ctx);
        assert.equal(entries.find((row) => row.runtimeName === "old" && row.key === key)?.state, "stale");
        assert.equal(entries.find((row) => row.key === incoming.key)?.state, missing ? "missing" : "available");
        await makeSource(value.root, "v2");
        await runSync(value);
        assert.equal(await fs.readlink(linkPath(value, "new")), v2);
        await assert.rejects(fs.lstat(linkPath(value, "old")), { code: "ENOENT" });
      }
    }
  }
});

test("never mounts or claims a lexically collapsed catalog source", async (t) => {
  for (const form of ["absolute", "relative", "cwd"]) {
    const value = await fixture(t);
    const collapsed = await makeSource(value.cwd, "skill");
    await makeSource(value.root, "cache/skill");
    const release = path.join(value.root, "cache", "release");
    await fs.mkdir(release);
    await fs.symlink(release, path.join(value.cwd, "vendor"));
    const base = value.cwd;
    if (form === "cwd") value.config.cwd = `  ${base}/vendor/..  `;
    const source = form === "cwd" ? "skill" : form === "relative" ? "vendor/../skill" : `${base}/vendor/../skill`;
    setCatalog(value, [{ key: EXTRA_KEY, runtimeName: "extra", source }]);
    value.config.paperclipSkillSync = { desiredSkills: [EXTRA_KEY] };
    await assert.rejects(runSync(value), SkillMountError);
    const link = linkPath(value, "extra");
    await assert.rejects(fs.lstat(link), { code: "ENOENT" });
    await fs.symlink(collapsed, link);
    for (const snapshot of [await listSkills(value.ctx), await syncSkills(value.ctx, [EXTRA_KEY]), await syncSkills(value.ctx, [])]) {
      assert.equal(snapshot.entries[0]?.state, "external");
      assert.ok(snapshot.warnings.some((warning) => warning.includes("ambiguous source")));
    }
    assert.equal((await readState(value))?.links.extra, undefined);
    assert.equal(await fs.readlink(link), collapsed);
  }
});

test("rejects parent traversal in stored ownership evidence", async (t) => {
  for (const field of ["source", "previousSource"]) {
    const { value, v1 } = await installAtOldName(t, EXTRA_KEY);
    const state = await readState(value);
    assert.ok(state);
    state.links.old = { key: EXTRA_KEY, source: value.extraSource, [field]: `${value.root}/alias/../v1` };
    await writeState(value, state);
    setCatalog(value, []);
    await syncSkills(value.ctx, []);
    assert.equal(await fs.readlink(linkPath(value, "old")), v1);
  }
});

test("does not let a trimmed stored source authorize removing a different user symlink", async (t) => {
  const value = await fixture(t);
  // A directory whose name ends in a space; the "/." keeps config trimming from eating it.
  const spaced = await makeSource(value.root, "spaced ");
  const trimmed = await makeSource(value.root, "spaced");
  catalogEntry(value, EXTRA_KEY).source = `${spaced}/.`;
  await syncSkills(value.ctx, [OPERATIONAL_KEY, EXTRA_KEY]);
  assert.equal(await fs.readlink(linkPath(value, "extra")), spaced);
  assert.equal((await readState(value))?.links.extra?.source, spaced);

  // The user swaps in their own link to the similarly named directory.
  await fs.rm(linkPath(value, "extra"));
  await fs.symlink(trimmed, linkPath(value, "extra"), "dir");
  setCatalog(value, []);
  await syncSkills(value.ctx, []);
  assert.equal(await fs.readlink(linkPath(value, "extra")), trimmed);
});

test("keeps the genuine link when its stored source has surrounding whitespace", async (t) => {
  const value = await fixture(t);
  const spaced = await makeSource(value.root, "spaced ");
  catalogEntry(value, EXTRA_KEY).source = `${spaced}/.`;
  await syncSkills(value.ctx, [OPERATIONAL_KEY, EXTRA_KEY]);
  // Still desired and unchanged: the record must keep matching the link.
  const state = await readState(value);
  await syncSkills(value.ctx, [OPERATIONAL_KEY, EXTRA_KEY]);
  assert.deepEqual((await readState(value))?.links.extra, state?.links.extra);
  // Revoking removes the genuine link, which the reloaded record must still own.
  await syncSkills(value.ctx, [OPERATIONAL_KEY]);
  await assert.rejects(fs.lstat(linkPath(value, "extra")));
});

test("disables tracking for a state symlink to valid state without replacing it", async (t) => {
  const value = await fixture(t);
  await syncSkills(value.ctx, [OPERATIONAL_KEY]);
  // Move the real state elsewhere and leave a user symlink to it in its place.
  const real = path.join(value.root, "shared-state.json");
  await fs.rename(statePath(value), real);
  await fs.symlink(real, statePath(value));
  const before = await fs.readFile(real, "utf8");

  const snapshot = await syncSkills(value.ctx, [OPERATIONAL_KEY, EXTRA_KEY]);

  assert.equal((await fs.lstat(statePath(value))).isSymbolicLink(), true);
  assert.equal(await fs.readFile(real, "utf8"), before);
  assert.ok(snapshot.warnings.some((warning) => warning.includes("tracking is disabled")));
  await assert.rejects(fs.lstat(linkPath(value, "extra")));
});

test("keeps a working link when the selected source is the link's own path", async (t) => {
  const value = await fixture(t);
  await syncSkills(value.ctx, [OPERATIONAL_KEY, EXTRA_KEY]);
  assert.equal(await fs.readlink(linkPath(value, "extra")), value.extraSource);

  catalogEntry(value, EXTRA_KEY).source = linkPath(value, "extra");
  const snapshot = await syncSkills(value.ctx, [OPERATIONAL_KEY, EXTRA_KEY]);

  assert.equal(await fs.readlink(linkPath(value, "extra")), value.extraSource);
  assert.equal((await readState(value))?.links.extra?.source, value.extraSource);
  assert.ok(snapshot.warnings.some((warning) => warning.includes("its own link")));
});

test("keeps a working link when the new source depends on the link being replaced", async (t) => {
  for (const form of ["alias", "below", "independent"]) {
    const value = await fixture(t);
    await syncSkills(value.ctx, [OPERATIONAL_KEY, EXTRA_KEY]);
    const link = linkPath(value, "extra");
    await makeSource(value.extraSource, "sub");
    let source: string;
    if (form === "alias") {
      await fs.symlink(value.vibeHome, path.join(value.root, "home-alias"), "dir");
      source = path.join(value.root, "home-alias", "skills", "extra");
    } else if (form === "below") {
      source = path.join(link, "sub");
    } else {
      source = path.join(value.root, "extra-alias");
      await fs.symlink(value.extraSource, source, "dir");
    }
    catalogEntry(value, EXTRA_KEY).source = source;
    value.config.paperclipSkillSync = { desiredSkills: [EXTRA_KEY] };

    const snapshot = await syncSkills(value.ctx, [OPERATIONAL_KEY, EXTRA_KEY]);

    if (form === "independent") {
      assert.equal(await fs.readlink(link), source);
      assert.equal(snapshot.entries.find((row) => row.key === EXTRA_KEY)?.state, "installed");
      continue;
    }
    assert.equal(await fs.readlink(link), value.extraSource, form);
    await fs.readFile(path.join(link, "SKILL.md"), "utf8");
    const record = (await readState(value))?.links.extra;
    assert.equal(record?.source, value.extraSource);
    assert.equal(record?.previousSource, undefined);
    assert.ok(snapshot.warnings.some((warning) => warning.includes("resolves through the link being replaced")), form);
    assert.equal(snapshot.entries.find((row) => row.key === EXTRA_KEY)?.state, "stale", form);
    await runSync(value);
  }
});

test("never reports a managed link as installed when it is unusable", async (t) => {
  const value = await fixture(t);
  await syncSkills(value.ctx, [OPERATIONAL_KEY, EXTRA_KEY]);
  await fs.rm(value.extraSource, { recursive: true });
  for (const snapshot of [await listSkills(value.ctx), await syncSkills(value.ctx, [OPERATIONAL_KEY, EXTRA_KEY])]) {
    const rows = snapshot.entries.filter((row) => row.key === EXTRA_KEY);
    assert.ok(rows.length > 0);
    assert.ok(rows.every((row) => row.state !== "installed"));
  }
});

const FEEDBACK_KEY = "paperclipai/paperclip/complain";

test("keeps a rename fallback when a force-desired feedback skill takes the reused name", async (t) => {
  for (const reverse of [false, true]) {
    for (const sameSource of [false, true]) {
      const value = await fixture(t);
      const v1 = await makeSource(value.root, "v1");
      const v2 = path.join(value.root, "v2");
      const operational = catalogEntry(value, OPERATIONAL_KEY);
      setCatalog(value, [operational, { key: EXTRA_KEY, runtimeName: "old", source: v1 }]);
      value.config.paperclipSkillSync = { desiredSkills: [EXTRA_KEY] };
      await runSync(value);

      const renamed: CatalogEntry = { key: EXTRA_KEY, runtimeName: "new", source: v2 };
      const feedback: CatalogEntry = { key: FEEDBACK_KEY, runtimeName: "old", source: sameSource ? v1 : value.extraSource };
      setCatalog(value, [operational, ...(reverse ? [renamed, feedback] : [feedback, renamed])]);
      const logs = await runSync(value);

      const label = `reverse=${reverse} sameSource=${sameSource}`;
      assert.ok(logs.some((line) => line.includes("keeping the previous link old")), label);
      assert.equal(await fs.readlink(linkPath(value, "old")), v1, label);
      assert.equal((await readState(value))?.links.old?.key, EXTRA_KEY, label);
      await assert.rejects(fs.lstat(linkPath(value, "new")), { code: "ENOENT" });

      // Once the renamed skill can mount, both skills end up at their names in one sync.
      await makeSource(value.root, "v2");
      await runSync(value);
      assert.equal(await fs.readlink(linkPath(value, "new")), v2, label);
      assert.equal(await fs.readlink(linkPath(value, "old")), feedback.source, label);
      assert.equal((await readState(value))?.links.old?.key, FEEDBACK_KEY, label);
    }
  }
});

test("keeps a rename fallback when its replacement is built from the name being taken over", async (t) => {
  for (const form of ["direct", "below"]) {
    for (const reverse of [false, true]) {
      const value = await fixture(t);
      const v1 = await makeSource(value.root, "v1");
      await makeSource(v1, "sub");
      const feedbackDir = await makeSource(value.root, "fb");
      const operational = catalogEntry(value, OPERATIONAL_KEY);
      setCatalog(value, [operational, { key: EXTRA_KEY, runtimeName: "old", source: v1 }]);
      value.config.paperclipSkillSync = { desiredSkills: [EXTRA_KEY] };
      await runSync(value);

      const old = linkPath(value, "old");
      const renamed: CatalogEntry = { key: EXTRA_KEY, runtimeName: "new", source: form === "direct" ? old : path.join(old, "sub") };
      const feedback: CatalogEntry = { key: FEEDBACK_KEY, runtimeName: "old", source: feedbackDir };
      setCatalog(value, [operational, ...(reverse ? [renamed, feedback] : [feedback, renamed])]);
      await runSync(value);

      const label = `${form} reverse=${reverse}`;
      assert.equal(await fs.readlink(old), v1, label);
      assert.equal((await readState(value))?.links.old?.key, EXTRA_KEY, label);
      assert.equal(await fs.readlink(linkPath(value, "new")), renamed.source, label);
      const expected = await fs.readFile(path.join(form === "direct" ? v1 : path.join(v1, "sub"), "SKILL.md"), "utf8");
      assert.equal(await fs.readFile(path.join(linkPath(value, "new"), "SKILL.md"), "utf8"), expected, label);

      // An independent source releases the name to the feedback skill.
      renamed.source = await makeSource(value.root, "v2");
      await runSync(value);
      assert.equal(await fs.readlink(linkPath(value, "new")), renamed.source, label);
      assert.equal(await fs.readlink(old), feedbackDir, label);
      assert.equal((await readState(value))?.links.old?.key, FEEDBACK_KEY, label);
    }
  }
});

test("never reports a link under an unsafe name as installed", async (t) => {
  const value = await fixture(t);
  const source = path.join(value.root, "unsafe-source");
  await fs.mkdir(source);
  await fs.writeFile(path.join(source, "SKILL.md"), "---\nname: unsafe\n---\n");
  await fs.mkdir(path.join(value.vibeHome, "skills"), { recursive: true });
  await fs.symlink(source, path.join(value.vibeHome, "skills", "bad name"), "dir");
  setCatalog(value, [catalogEntry(value, OPERATIONAL_KEY), { key: EXTRA_KEY, runtimeName: "bad name", source }]);
  value.config.paperclipSkillSync = { desiredSkills: [EXTRA_KEY] };
  for (const snapshot of [await listSkills(value.ctx), await syncSkills(value.ctx, [OPERATIONAL_KEY, EXTRA_KEY])]) {
    const rows = snapshot.entries.filter((row) => row.runtimeName === "bad name");
    assert.ok(rows.length > 0);
    assert.ok(rows.every((row) => row.state !== "installed"));
  }
});

test("vetoes dependent repoints on filesystems that report zero inode numbers", async (t) => {
  for (const form of ["alias", "below", "independent"]) {
    await t.test(form, async (st) => {
      const value = await fixture(st);
      await syncSkills(value.ctx, [OPERATIONAL_KEY, EXTRA_KEY]);
      const link = linkPath(value, "extra");
      await makeSource(value.extraSource, "sub");
      const lstat = fs.lstat.bind(fs) as unknown as (file: string, options?: { bigint?: boolean }) => Promise<Record<string, unknown>>;
      st.mock.method(fs, "lstat", (async (file: string, options?: { bigint?: boolean }) => {
        const stats = await lstat(file, options);
        return file === link && options?.bigint ? Object.assign(Object.create(Object.getPrototypeOf(stats)), stats, { ino: 0n }) : stats;
      }) as typeof fs.lstat);
      let source: string;
      if (form === "alias") {
        await fs.symlink(value.vibeHome, path.join(value.root, "home-alias"), "dir");
        source = path.join(value.root, "home-alias", "skills", "extra");
      } else if (form === "below") {
        source = path.join(link, "sub");
      } else {
        source = path.join(value.root, "extra-alias");
        await fs.symlink(value.extraSource, source, "dir");
      }
      catalogEntry(value, EXTRA_KEY).source = source;
      value.config.paperclipSkillSync = { desiredSkills: [EXTRA_KEY] };
      await syncSkills(value.ctx, [OPERATIONAL_KEY, EXTRA_KEY]);
      if (form === "independent") {
        assert.equal(await fs.readlink(link), source);
        return;
      }
      assert.equal(await fs.readlink(link), value.extraSource);
      assert.equal((await readState(value))?.links.extra?.previousSource, undefined);
      await runSync(value);
    });
  }
});

test("keeps a working link when another desired skill is mounted through the name being taken over", async (t) => {
  for (const form of ["direct", "below"]) {
    const value = await fixture(t);
    const v1 = await makeSource(value.root, "v1");
    await makeSource(v1, "sub");
    const feedbackDir = await makeSource(value.root, "fb");
    const v2 = await makeSource(value.root, "v2");
    const operational = catalogEntry(value, OPERATIONAL_KEY);
    setCatalog(value, [operational, { key: EXTRA_KEY, runtimeName: "old", source: v1 }]);
    value.config.paperclipSkillSync = { desiredSkills: [EXTRA_KEY] };
    await runSync(value);

    const old = linkPath(value, "old");
    const dependent = { key: "example/dependent", runtimeName: "dep", source: form === "direct" ? old : path.join(old, "sub") };
    setCatalog(value, [
      operational,
      { key: EXTRA_KEY, runtimeName: "new", source: v2 },
      dependent,
      { key: FEEDBACK_KEY, runtimeName: "old", source: feedbackDir },
    ]);
    value.config.paperclipSkillSync = { desiredSkills: [EXTRA_KEY, dependent.key] };
    await runSync(value);

    const expected = await fs.readFile(path.join(form === "direct" ? v1 : path.join(v1, "sub"), "SKILL.md"), "utf8");
    assert.equal(await fs.readFile(path.join(linkPath(value, "dep"), "SKILL.md"), "utf8"), expected, form);
    assert.equal(await fs.readlink(old), v1, form);
  }
});

test("swaps the runtime names of two explicit skills", async (t) => {
  const value = await fixture(t);
  const a = await makeSource(value.root, "a");
  const b = await makeSource(value.root, "b");
  const operational = catalogEntry(value, OPERATIONAL_KEY);
  setCatalog(value, [operational, { key: "example/a", runtimeName: "one", source: a }, { key: "example/b", runtimeName: "two", source: b }]);
  value.config.paperclipSkillSync = { desiredSkills: ["example/a", "example/b"] };
  await runSync(value);
  setCatalog(value, [operational, { key: "example/a", runtimeName: "two", source: a }, { key: "example/b", runtimeName: "one", source: b }]);
  await runSync(value);
  assert.equal(await fs.readlink(linkPath(value, "two")), a);
  assert.equal(await fs.readlink(linkPath(value, "one")), b);
});

test("does not retain a revoked owner's link just because another skill is mounted through it", async (t) => {
  const value = await fixture(t);
  const v1 = await makeSource(value.root, "v1");
  const feedbackDir = await makeSource(value.root, "fb");
  const operational = catalogEntry(value, OPERATIONAL_KEY);
  setCatalog(value, [operational, { key: EXTRA_KEY, runtimeName: "old", source: v1 }]);
  value.config.paperclipSkillSync = { desiredSkills: [EXTRA_KEY] };
  await runSync(value);

  const dependent = { key: "example/dependent", runtimeName: "dep", source: linkPath(value, "old") };
  setCatalog(value, [
    operational,
    { key: EXTRA_KEY, runtimeName: "new", source: v1, sourceStatus: "missing" },
    dependent,
    { key: FEEDBACK_KEY, runtimeName: "old", source: feedbackDir },
  ]);
  value.config.paperclipSkillSync = { desiredSkills: [EXTRA_KEY, dependent.key] };
  // Revocation wins: the dependent skill breaks and fails the run, not silently serving feedback content.
  await assert.rejects(runSync(value), SkillMountError);
  assert.notEqual(await fs.readlink(linkPath(value, "old")).catch(() => null), v1);
  assert.notEqual(await fs.readlink(linkPath(value, "old")).catch(() => null), feedbackDir);
});

test("sees a retained rename fallback when deciding whether a takeover is safe", async (t) => {
  const value = await fixture(t);
  const v1 = await makeSource(value.root, "v1");
  const feedbackDir = await makeSource(value.root, "fb");
  const v2 = await makeSource(value.root, "v2");
  const v3 = path.join(value.root, "v3");
  const operational = catalogEntry(value, OPERATIONAL_KEY);
  const b = { key: "example/b", runtimeName: "legacy", source: linkPath(value, "old") };
  setCatalog(value, [operational, { key: EXTRA_KEY, runtimeName: "old", source: v1 }, b]);
  value.config.paperclipSkillSync = { desiredSkills: [EXTRA_KEY, b.key] };
  await runSync(value);

  setCatalog(value, [
    operational,
    { key: EXTRA_KEY, runtimeName: "newA", source: v2 },
    { ...b, runtimeName: "newB", source: v3 },
    { key: FEEDBACK_KEY, runtimeName: "old", source: feedbackDir },
  ]);
  await runSync(value);
  assert.equal(await fs.readlink(linkPath(value, "old")), v1);
  assert.equal(await fs.readFile(path.join(linkPath(value, "legacy"), "SKILL.md"), "utf8"), await fs.readFile(path.join(v1, "SKILL.md"), "utf8"));

  // Once B can mount independently, the name is released to the feedback skill.
  await makeSource(value.root, "v3");
  await runSync(value);
  assert.equal(await fs.readlink(linkPath(value, "old")), feedbackDir);
});

test("an unrelated dangling external link does not veto a takeover", async (t) => {
  const value = await fixture(t);
  const v1 = await makeSource(value.root, "v1");
  const feedbackDir = await makeSource(value.root, "fb");
  const v2 = await makeSource(value.root, "v2");
  const operational = catalogEntry(value, OPERATIONAL_KEY);
  setCatalog(value, [operational, { key: EXTRA_KEY, runtimeName: "old", source: v1 }]);
  value.config.paperclipSkillSync = { desiredSkills: [EXTRA_KEY] };
  await runSync(value);

  await fs.symlink(path.join(value.root, "absent", "unrelated"), linkPath(value, "b"), "dir");
  const other = { key: "example/b", runtimeName: "b", source: value.extraSource };
  setCatalog(value, [
    operational,
    { key: EXTRA_KEY, runtimeName: "new", source: v2 },
    other,
    { key: FEEDBACK_KEY, runtimeName: "old", source: feedbackDir },
  ]);
  value.config.paperclipSkillSync = { desiredSkills: [EXTRA_KEY, other.key] };
  await runSync(value);
  assert.equal(await fs.readlink(linkPath(value, "old")), feedbackDir);
  assert.equal((await readState(value))?.links.old?.key, FEEDBACK_KEY);
});

test("sees a retained rename fallback that sits under an undesired catalog name", async (t) => {
  for (const reverse of [false, true]) {
    const value = await fixture(t);
    const v1 = await makeSource(value.root, "v1");
    const feedbackDir = await makeSource(value.root, "fb");
    const v2 = await makeSource(value.root, "v2");
    const unused = await makeSource(value.root, "unused");
    const v3 = path.join(value.root, "v3");
    const operational = catalogEntry(value, OPERATIONAL_KEY);
    const b = { key: "example/b", runtimeName: "legacy", source: linkPath(value, "old") };
    setCatalog(value, [operational, { key: EXTRA_KEY, runtimeName: "old", source: v1 }, b]);
    value.config.paperclipSkillSync = { desiredSkills: [EXTRA_KEY, b.key] };
    await runSync(value);

    const rows: CatalogEntry[] = [
      { key: EXTRA_KEY, runtimeName: "newA", source: v2 },
      { ...b, runtimeName: "newB", source: v3 },
      { key: "example/unused", runtimeName: "legacy", source: unused },
      { key: FEEDBACK_KEY, runtimeName: "old", source: feedbackDir },
    ];
    setCatalog(value, [operational, ...(reverse ? rows.reverse() : rows)]);
    await runSync(value);
    const label = `reverse=${reverse}`;
    assert.equal(await fs.readlink(linkPath(value, "old")), v1, label);
    assert.equal(
      await fs.readFile(path.join(linkPath(value, "legacy"), "SKILL.md"), "utf8"),
      await fs.readFile(path.join(v1, "SKILL.md"), "utf8"),
      label,
    );

    await makeSource(value.root, "v3");
    await runSync(value);
    assert.equal(await fs.readlink(linkPath(value, "old")), feedbackDir, label);
  }
});
