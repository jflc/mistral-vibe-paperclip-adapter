import assert from "node:assert/strict";
import type { ChildProcess } from "node:child_process";
import { PassThrough } from "node:stream";
import test from "node:test";
import { redactChildStderr, STDERR_PARTIAL_LIMIT } from "../src/server/acp/launch.js";

const SECRET = "SECRET-TOKEN-0123456789";
const redact = (text: string) => text.split(SECRET).join("[redacted]");

/** A child whose stderr is redacted, the raw pipe to write to, and what a reader of the redacted pipe gets. */
function redactedStderr() {
  const source = new PassThrough();
  const child = { stderr: source } as unknown as ChildProcess;
  redactChildStderr(child, redact);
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
