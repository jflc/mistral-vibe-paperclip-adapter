import assert from "node:assert/strict";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import test, { type TestContext } from "node:test";
import type { AdapterSkillContext } from "@paperclipai/adapter-utils";
import { listSkills, syncSkills } from "../src/server/skills.js";
import { type } from "../src/metadata.js";

const OPERATIONAL_KEY = "paperclipai/paperclip/paperclip";
const EXTRA_KEY = "example/extra";

async function fixture(t: TestContext) {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), "vibe-skills-test-"));
  t.after(() => fs.rm(root, { recursive: true, force: true }));
  const cwd = path.join(root, "workspace");
  const vibeHome = path.join(root, "vibe-home");
  const operationalSource = path.join(root, "operational");
  const extraSource = path.join(root, "extra");
  await Promise.all([
    fs.mkdir(cwd, { recursive: true }),
    fs.mkdir(vibeHome, { recursive: true }),
    fs.mkdir(operationalSource, { recursive: true }),
    fs.mkdir(extraSource, { recursive: true }),
  ]);
  await fs.writeFile(path.join(operationalSource, "SKILL.md"), "---\nname: paperclip\n---\n");
  await fs.writeFile(path.join(extraSource, "SKILL.md"), "---\nname: extra\n---\n");
  const config = {
    cwd,
    vibeHome,
    paperclipRuntimeSkills: [
      { key: OPERATIONAL_KEY, runtimeName: "paperclip", source: operationalSource },
      { key: EXTRA_KEY, runtimeName: "extra", source: extraSource },
    ],
  };
  const ctx: AdapterSkillContext = { agentId: "agent-1", companyId: "company-1", adapterType: type, config };
  return { root, cwd, vibeHome, operationalSource, extraSource, config, ctx };
}

test("installs desired skills and removes only stale managed symlinks", async (t) => {
  const value = await fixture(t);
  const installed = await syncSkills(value.ctx, [OPERATIONAL_KEY, EXTRA_KEY]);
  assert.equal(installed.entries.find((entry) => entry.key === EXTRA_KEY)?.state, "installed");
  assert.equal(await fs.readlink(path.join(value.vibeHome, "skills", "extra")), value.extraSource);
  const cleared = await syncSkills(value.ctx, []);
  assert.equal(cleared.entries.find((entry) => entry.key === OPERATIONAL_KEY)?.state, "installed");
  assert.equal(cleared.entries.find((entry) => entry.key === EXTRA_KEY)?.state, "available");
  await assert.rejects(fs.lstat(path.join(value.vibeHome, "skills", "extra")));
  assert.equal(await fs.readlink(path.join(value.vibeHome, "skills", "paperclip")), value.operationalSource);
  const listed = await listSkills(value.ctx);
  assert.equal(listed.mode, "persistent");
  assert.equal(listed.supported, true);
});

test("does not overwrite a conflicting user skill", async (t) => {
  const value = await fixture(t);
  const target = path.join(value.vibeHome, "skills", "extra");
  await fs.mkdir(target, { recursive: true });
  await fs.writeFile(path.join(target, "SKILL.md"), "user owned");
  const snapshot = await syncSkills(value.ctx, [EXTRA_KEY]);
  assert.equal(snapshot.entries.find((entry) => entry.key === EXTRA_KEY)?.state, "external");
  assert.equal((await fs.lstat(target)).isSymbolicLink(), false);
  assert.equal(await fs.readFile(path.join(target, "SKILL.md"), "utf8"), "user owned");
});
