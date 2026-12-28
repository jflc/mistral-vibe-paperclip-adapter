import assert from "node:assert/strict";
import type { ChildProcess } from "node:child_process";
import { EventEmitter } from "node:events";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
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

test("the agent's last words are reported even when a process it left behind holds the pipes open", { skip: process.platform === "win32" }, async (t) => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), "vibe-probe-"));
  t.after(() => fs.rm(dir, { recursive: true, force: true }));
  const script = path.join(dir, "leaves-a-sleeper");
  await fs.writeFile(script, "#!/bin/sh\nsleep 30 &\necho last words >&2\nexit 3\n", { mode: 0o755 });
  const started = Date.now();
  const probe = await probeAcpInitialize(script, dir, { PATH: process.env.PATH ?? "" }, 10_000, (text) => text);
  assert.equal(probe.ok, false);
  assert.match(String((probe as { error: string }).error), /exited with code 3 before answering initialize: last words/);
  assert.ok(Date.now() - started < 5_000, "the report does not wait for the left-behind process to end");
});

test("an agent that Node could not give pipes (out of file descriptors) is reported, not thrown or left as an uncaught error", async () => {
  // Node returns such a child with no stdio and reports the failure as an `error` event on the next tick.
  const start = () => {
    const child = new EventEmitter() as unknown as ChildProcess;
    process.nextTick(() => child.emit("error", Object.assign(new Error("spawn vibe-acp EMFILE"), { code: "EMFILE" })));
    return child;
  };
  const probe = await probeAcpInitialize("vibe-acp", os.tmpdir(), {}, 3_000, (text) => text, start);
  assert.deepEqual(probe, { ok: false, error: "spawn vibe-acp EMFILE" });
});

test("an answer to initialize that has no final newline is read when the agent's stdout ends", { skip: process.platform === "win32" }, async (t) => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), "vibe-probe-"));
  t.after(() => fs.rm(dir, { recursive: true, force: true }));
  const script = path.join(dir, "no-newline");
  await fs.writeFile(script, `#!/bin/sh\nread line\nprintf '%s' '{"jsonrpc":"2.0","id":1,"result":{"agentInfo":{"version":"3.2.8"}}}'\nexit 0\n`, { mode: 0o755 });
  const probe = await probeAcpInitialize(script, dir, { PATH: process.env.PATH ?? "" }, 5_000, (text) => text);
  assert.deepEqual(probe, { ok: true, result: { agentInfo: { version: "3.2.8" } } });
});
