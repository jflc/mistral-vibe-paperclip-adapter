import assert from "node:assert/strict";
import fs from "node:fs/promises";
import path from "node:path";
import test from "node:test";
import { readConfig } from "../src/server/config.js";
import { checkAcpSupport, ensurePrivateStateDir, readAcpSettings } from "../src/server/acp/settings.js";
import { makeAcpHarness } from "./helpers/acp-harness.js";

const scope = { companyId: "company-1", agentId: "agent-1" };

async function stateDirOf(config: Record<string, unknown>): Promise<string> {
  return readAcpSettings(readConfig(config, scope), config, scope).stateDir;
}

test("the state directory is created private, below the instance root", async (t) => {
  const harness = await makeAcpHarness(t);
  const stateDir = await stateDirOf(harness.config);
  await ensurePrivateStateDir(stateDir);
  for (let current = stateDir; path.basename(current) !== "vibe-acp-state"; current = path.dirname(current)) {
    assert.equal((await fs.stat(current)).mode & 0o077, 0, current);
  }
  assert.equal((await fs.stat(path.dirname(path.dirname(stateDir)))).mode & 0o077, 0);
  await assert.rejects(ensurePrivateStateDir(path.join(harness.root, "elsewhere")), /not inside the Paperclip instance directory/);
});

test("an existing state directory that others can read is made private", async (t) => {
  const harness = await makeAcpHarness(t);
  const stateDir = await stateDirOf(harness.config);
  await fs.mkdir(stateDir, { recursive: true, mode: 0o755 });
  await fs.chmod(stateDir, 0o755);
  await ensurePrivateStateDir(stateDir);
  assert.equal((await fs.stat(stateDir)).mode & 0o077, 0);
});

test("a state directory that stays open to others after chmod is rejected, not trusted", async (t) => {
  const harness = await makeAcpHarness(t);
  const stateDir = await stateDirOf(harness.config);
  await fs.mkdir(stateDir, { recursive: true, mode: 0o755 });
  await fs.chmod(stateDir, 0o755);
  // A mount that accepts chmod and changes nothing.
  t.mock.method(fs, "chmod", async () => {});
  await assert.rejects(ensurePrivateStateDir(stateDir), /stayed that way after chmod/);
});

test("a state directory reached through a symbolic link is rejected", async (t) => {
  const harness = await makeAcpHarness(t);
  const stateDir = await stateDirOf(harness.config);
  const other = path.join(harness.root, "other-agent-state");
  await fs.mkdir(other, { recursive: true });
  await fs.mkdir(path.dirname(stateDir), { recursive: true });
  await fs.symlink(other, stateDir);
  await assert.rejects(ensurePrivateStateDir(stateDir), /symbolic link/);
  // The link's company directory is checked too.
  await fs.rm(stateDir);
  await fs.rm(path.dirname(stateDir), { recursive: true });
  await fs.symlink(other, path.dirname(stateDir));
  await assert.rejects(ensurePrivateStateDir(stateDir), /symbolic link/);
});

test("a blank acpCommand falls back to vibe-acp, as a blank command does for the CLI", () => {
  const config = readConfig({ cwd: "/workspace", vibeHome: "/home/vibe" }, null);
  assert.equal(checkAcpSupport(config, {}).acpCommand, "vibe-acp");
  assert.equal(checkAcpSupport(config, { acpCommand: "   " }).acpCommand, "vibe-acp");
  assert.throws(() => checkAcpSupport(config, { acpCommand: "vibe acp" }), /acpCommand must be/);
});

test("acpCommand is a bare command name or an absolute path, never a path relative to the workspace", () => {
  const config = readConfig({ cwd: "/workspace", vibeHome: "/home/vibe" }, null);
  for (const good of ["vibe-acp", "vibe-acp3.2", "/usr/local/bin/vibe-acp", "/opt/vibe/bin/vibe-acp"]) assert.equal(checkAcpSupport(config, { acpCommand: good }).acpCommand, good);
  for (const bad of ["./vibe-acp", "../bin/vibe-acp", "bin/vibe-acp", ".hidden", "..", "~/bin/vibe-acp", "vibe\"acp"]) {
    assert.throws(() => checkAcpSupport(config, { acpCommand: bad }), /command name or an absolute path/, bad);
  }
});

test("an agent or company id that is not a string cannot form the state directory", () => {
  const config = readConfig({ cwd: "/workspace", vibeHome: "/home/vibe" }, null);
  for (const bad of [{ companyId: undefined, agentId: "agent-1" }, { companyId: "company-1", agentId: 7 }, { companyId: "../x", agentId: "agent-1" }]) {
    assert.throws(() => readAcpSettings(config, {}, bad as never), /not a safe directory name/);
  }
});
