import assert from "node:assert/strict";
import os from "node:os";
import test from "node:test";
import { probeAcpInitialize } from "../src/server/acp/probe.js";

test("an agent that exits at once is reported, not thrown as an uncaught EPIPE", { skip: process.platform === "win32" }, async () => {
  const env = { PATH: process.env.PATH ?? "" };
  for (let i = 0; i < 20; i += 1) {
    const probe = await probeAcpInitialize("true", os.tmpdir(), env, 3_000, (text) => text);
    assert.equal(probe.ok, false);
    assert.match(String((probe as { error: string }).error), /exited with code 0 before answering initialize/);
  }
  await new Promise((resolve) => setTimeout(resolve, 50));
});

test("a missing agent command is reported", async () => {
  const probe = await probeAcpInitialize("no-such-vibe-acp-command", os.tmpdir(), { PATH: process.env.PATH ?? "" }, 3_000, (text) => text);
  assert.equal(probe.ok, false);
  assert.match(String((probe as { error: string }).error), /ENOENT/);
});
