import assert from "node:assert/strict";
import type { ChildProcess } from "node:child_process";
import { PassThrough } from "node:stream";
import test from "node:test";
import { redactor } from "../src/server/acp/execute.js";
import { createEvidence } from "../src/server/acp/guard.js";
import { guardedRuntimeFactory, redactChildStderr, STDERR_PARTIAL_LIMIT } from "../src/server/acp/launch.js";

const SECRET = "SECRET-TOKEN-0123456789";
const redact = (text: string) => text.split(SECRET).join("[redacted]");

/** A child whose stderr is redacted, the raw pipe to write to, and what a reader of the redacted pipe gets. */
function redactedStderr(redactText: (text: string) => string = redact) {
  const source = new PassThrough();
  const child = { stderr: source } as unknown as ChildProcess;
  redactChildStderr(child, redactText);
  const output = new Promise<string>((resolve) => {
    const chunks: string[] = [];
    child.stderr!.on("data", (chunk) => chunks.push(String(chunk)));
    child.stderr!.on("end", () => resolve(chunks.join("")));
  });
  return { source, output };
}

test("stderr is redacted line by line, also when a credential is split across chunks", async () => {
  const { source, output } = redactedStderr();
  source.write(`first ${SECRET.slice(0, 8)}`);
  source.write(`${SECRET.slice(8)} done\nsecond\n`);
  source.end();
  assert.equal(await output, "first [redacted] done\nsecond\n");
});

test("a credential cut by the length limit of an unterminated line is still redacted", async () => {
  const { source, output } = redactedStderr();
  // The limit cuts 1024 characters before the end of what is held: here, 8 characters into the credential.
  const total = STDERR_PARTIAL_LIMIT + 1;
  source.write(`${"a".repeat(total - 1024 - 8)}${SECRET}${"b".repeat(1024 + 8 - SECRET.length)}`);
  source.write("tail\n");
  source.end();
  const text = await output;
  assert.ok(!text.includes("SECRET"), "no part of the credential got through");
  assert.ok(text.includes("[redacted]"));
  assert.ok(text.endsWith("tail\n"));
});

test("a credential longer than the retained tail is redacted when the line limit falls inside it", async () => {
  // 2,000 characters, written as 1,200 right after an overlong stretch and 800 later.
  const long = Array.from({ length: 2000 }, (_, index) => String.fromCharCode(65 + ((index * 7) % 26))).join("");
  const { source, output } = redactedStderr(redactor([long]));
  source.write(`${"x".repeat(STDERR_PARTIAL_LIMIT)}${long.slice(0, 1200)}`);
  source.write(`${long.slice(1200)}\n`);
  source.end();
  const text = await output;
  assert.ok(!text.includes(long.slice(0, 40)), "the credential's start got through");
  assert.ok(!text.includes(long.slice(-40)), "the credential's end got through");
  assert.ok(text.includes("[redacted]"));
});

test("a launched agent reports its spawn and its exit, so a group that is already empty is not reaped later", async () => {
  const seen: string[] = [];
  let launch: ((input: unknown) => ChildProcess) | undefined;
  const createRuntime = guardedRuntimeFactory(
    ((options: { spawnAgent: (input: unknown) => ChildProcess }) => {
      launch = options.spawnAgent;
      return {};
    }) as never,
    {
      policy: { approvalMode: "ask", model: "", thinking: "", maxTurns: 1, requiresMcp: false, isSupportedVersion: () => true },
      evidence: createEvidence(),
      launchEnv: {},
      onAgentSpawn: (pid) => seen.push(`spawn ${pid}`),
      onAgentExit: (pid) => seen.push(`exit ${pid}`),
      redact: (text) => text,
    },
  );
  createRuntime({} as never);
  const child = launch!({ command: process.execPath, args: ["-e", "0"], options: { stdio: ["pipe", "pipe", "pipe"] } });
  await new Promise((resolve) => child.once("exit", resolve));
  assert.deepEqual(seen, [`spawn ${child.pid}`, `exit ${child.pid}`]);
});
