import assert from "node:assert/strict";
import type { ChildProcess } from "node:child_process";
import { EventEmitter } from "node:events";
import { PassThrough } from "node:stream";
import test from "node:test";
import { redactor, type Redactor } from "../src/server/acp/redact.js";
import { createEvidence } from "../src/server/acp/guard.js";
import { guardedRuntimeFactory, guardSpawnedAgent, redactChildStderr, STDERR_PARTIAL_LIMIT } from "../src/server/acp/launch.js";

const SECRET = "SECRET-TOKEN-0123456789";
const redact = redactor([SECRET]);

/** A child whose stderr is redacted, the raw pipe to write to, and what a reader of the redacted pipe gets. */
function redactedStderr(redactText: Redactor = redact) {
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
  assert.ok(text.endsWith("\n"), "the line still ends (what shares a run with a masked credential is masked with it)");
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

test("a credential cut by the line limit is not left with a masked start and a bare tail", async () => {
  // `sk-` followed by 12 or more characters is masked by the shared patterns, so the held-back head would be masked and the tail left bare if the tail came from the masked text.
  const credential = "sk-split-credential-0123456789";
  const { source, output } = redactedStderr(redactor([credential]));
  source.write(`${"a".repeat(STDERR_PARTIAL_LIMIT)} the key is ${credential.slice(0, 24)}`);
  source.write(`${credential.slice(24)} and more\n`);
  source.end();
  const text = await output;
  assert.ok(!text.includes("456789"), `the credential's tail got through: ${JSON.stringify(text.slice(-60))}`);
  assert.ok(!text.includes("sk-split-c"), "its start got through");
});

test("a token that only the patterns recognize is never cut at the line limit", async () => {
  const token = `ghp_${"abcdefghijklmnopqrstuvwxyz0123456789"}`;
  for (const lead of [0, 3, 11, 20, 40]) {
    const { source, output } = redactedStderr(redactor(["SECRET-TOKEN-0123456789"]));
    // The limit falls `lead` characters into the token.
    source.write(`${"a ".repeat(STDERR_PARTIAL_LIMIT / 2)}${token.slice(0, lead)}`);
    source.write(`${token.slice(lead)} done\n`);
    source.end();
    const text = await output;
    for (const part of [token.slice(4, 16), token.slice(-12)]) assert.ok(!text.includes(part), `lead ${lead}: ${JSON.stringify(text.slice(-80))}`);
  }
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
      redact: redactor([]),
    },
  );
  createRuntime({} as never);
  const child = launch!({ command: process.execPath, args: ["-e", "0"], options: { stdio: ["pipe", "pipe", "pipe"] } });
  await new Promise((resolve) => child.once("exit", resolve));
  assert.deepEqual(seen, [`spawn ${child.pid}`, `exit ${child.pid}`]);
});

test("a pattern-recognized token with no safe cut in a long stderr line is masked whole, with its continuation", async () => {
  const { source, output } = redactedStderr();
  // The token runs on for 1,000 characters, so the cut (1,024 before the end) falls inside it.
  source.write(`${"x".repeat(STDERR_PARTIAL_LIMIT)}=ghp_abcdefghijklmnopqrstuvwxyz0123456789${"y".repeat(1000)}`);
  source.write("MORETOKEN more\n");
  source.end();
  const text = await output;
  for (const part of ["ghp_", "abcdefghijkl", "mnopqrstuvwxyz", "0123456789", "yyyyyy", "MORETOKEN"]) assert.ok(!text.includes(part), part);
  assert.ok(text.endsWith(" more\n"));
});

test("a long run of characters with no whitespace before a pattern-recognized token does not stall the host", async () => {
  const { source, output } = redactedStderr();
  const started = Date.now();
  // The cut falls inside the token, and no whitespace is within reach, so the run it belongs to is masked: finding where that run starts must be linear.
  source.write(`${"a".repeat(60_000)} Authorization: Bearer ${"A".repeat(6_000)}`);
  source.end("\n");
  const text = await output;
  assert.ok(!text.includes("AAAAAAAAAA"), "the token is not written");
  assert.ok(Date.now() - started < 2_000, `took ${Date.now() - started} ms`);
});

test("a value that follows a keyword is not written when only the keyword had to be masked in a long stderr line", async () => {
  const value = "n2L2NJ4m04qRGjZfWCT355fVrHvHx8zR";
  for (const shape of [`=Authorization: Bearer ${value}`, `=--password ${value}`, `"password": "${value}"`]) {
    // The run that holds the keyword has no whitespace for far longer than a cut may move back, so it cannot be cut at a word boundary.
    for (const offset of [0, 5, 11]) {
      const { source, output } = redactedStderr();
      const line = `${"x".repeat(STDERR_PARTIAL_LIMIT + 2_000)}${shape}${" tail".repeat(600)}`;
      // The cut (1,024 characters before the end of what has arrived) falls inside the keyword.
      const arrived = STDERR_PARTIAL_LIMIT + 2_000 + offset + 1_024;
      source.write(line.slice(0, arrived));
      source.write(`${line.slice(arrived)}\n`);
      source.end();
      const text = await output;
      assert.ok(!text.includes(value.slice(0, 12)), `${shape} at ${offset}: ${text.slice(STDERR_PARTIAL_LIMIT, STDERR_PARTIAL_LIMIT + 200)}`);
    }
  }
});

test("an agent that Node could not give pipes is left to the engine, with its error event heard", () => {
  // Out of file descriptors (EMFILE): no pipes, no pid, and the failure arrives as an `error` event on the next tick.
  const child = new EventEmitter() as unknown as ChildProcess;
  const spawned: number[] = [];
  const launch = { policy: {} as never, evidence: createEvidence(), launchEnv: {}, onAgentSpawn: (pid: number) => void spawned.push(pid), redact };
  assert.doesNotThrow(() => guardSpawnedAgent(child, launch));
  assert.doesNotThrow(() => child.emit("error", new Error("spawn EMFILE")), "an `error` event with no listener would be an uncaught exception");
  assert.deepEqual(spawned, []);
});
