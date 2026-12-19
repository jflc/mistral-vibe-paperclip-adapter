#!/usr/bin/env node
import { spawn } from "node:child_process";
import { once } from "node:events";
import fs from "node:fs";
import path from "node:path";

const args = process.argv.slice(2);
const has = (flag) => args.includes(flag);
const value = (flag) => {
  const index = args.indexOf(flag);
  return index >= 0 ? args[index + 1] : undefined;
};

// FAKE_IGNORE_SIGTERM=1 installs a no-op SIGTERM handler before anything else.
// Handler installation alone disables the default terminate action, so the
// process survives SIGTERM even while blocked in Atomics.wait below (the
// handler body never runs there) and dies only on SIGKILL — this exercises
// the adapter's grace-period escalation. Default off.
if (process.env.FAKE_IGNORE_SIGTERM === "1") {
  process.on("SIGTERM", () => {});
}

const invocationPath = process.env.FAKE_INVOCATION_PATH;
if (invocationPath) {
  fs.appendFileSync(invocationPath, `${JSON.stringify({ args })}\n`);
}

if (has("--version")) {
  console.log(process.env.FAKE_OLD === "1" ? "vibe 2.9.4" : "vibe 3.2.7");
  process.exit(0);
}

if (has("--help")) {
  // FAKE_HELP_SLEEP_MS blocks the probe so tests can cancel during it. No
  // signal handler is installed on this path unless FAKE_IGNORE_SIGTERM is
  // set, so the default SIGTERM action kills the sleep.
  const helpSleepMs = Number(process.env.FAKE_HELP_SLEEP_MS);
  if (Number.isFinite(helpSleepMs) && helpSleepMs > 0) {
    Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, helpSleepMs);
  }
  if (process.env.FAKE_OLD === "1") {
    console.log("usage: vibe --prompt --output --resume --max-turns");
  } else {
    console.log([
      "usage: vibe",
      "--prompt --output --output-dir --session-id --resume --trust",
      "--max-turns --max-price --max-tokens --approval-policy",
      "--model --agent --thinking --enabled-tools --disabled-tools",
    ].join("\n"));
  }
  process.exit(0);
}

const prompt = fs.readFileSync(0, "utf8");

// FAKE_STUBBORN_CHILD_PIDFILE spawns a tool-like subprocess in Vibe's process
// group that ignores SIGTERM and holds none of Vibe's output streams. It writes
// its pid only after the trap is installed, and Vibe waits for that.
const stubbornPidFile = process.env.FAKE_STUBBORN_CHILD_PIDFILE;
if (stubbornPidFile) {
  spawn("/bin/sh", ["-c", `trap "" TERM; echo $$ > "$0"; exec sleep 60`, stubbornPidFile], { stdio: "ignore" }).unref();
  const pause = new Int32Array(new SharedArrayBuffer(4));
  while (!fs.existsSync(stubbornPidFile) || fs.statSync(stubbornPidFile).size === 0) Atomics.wait(pause, 0, 0, 10);
}

const capturePath = process.env.CAPTURE_PATH;
if (capturePath) {
  fs.appendFileSync(capturePath, `${JSON.stringify({
    args,
    prompt,
    vibeHome: process.env.VIBE_HOME,
    runId: process.env.PAPERCLIP_RUN_ID,
    taskId: process.env.PAPERCLIP_TASK_ID,
    hasPaperclipApiKey: Boolean(process.env.PAPERCLIP_API_KEY),
  })}\n`);
}

const outputDir = value("--output-dir");

// What Vibe 3.2.7 writes when a run ends before it opens a session.
function failBeforeStart(outcome, message) {
  console.error(`Error: ${message}`);
  if (process.env.FAKE_BAD_EXPORT === "1") {
    fs.writeFileSync(path.join(outputDir, "export.json"), "{\"outcome\":");
  } else if (process.env.FAKE_NO_EXPORT !== "1") {
    fs.writeFileSync(path.join(outputDir, "export.json"), JSON.stringify({
      outcome,
      stop_reason: null,
      error: { message, code: null },
      session_id: null,
      usage: null,
      cost_usd: null,
      steps: null,
      config: null,
      vibe_version: "3.2.7",
    }));
  }
  process.exit(1);
}

// "1" names the requested session, "other_id" another one, "no_id" none.
const unknownSession = process.env.FAKE_UNKNOWN_SESSION;
if (has("--resume") && unknownSession) {
  const id = unknownSession === "other_id" ? "999e4567-e89b-42d3-a456-426614174000" : value("--resume").toLowerCase();
  failBeforeStart("usage_error", unknownSession === "no_id" ? "Failed to load session" : `Session not found: ${id}`);
}

if (process.env.FAKE_CONFIG_ERROR === "1") {
  failBeforeStart("config_error", "Missing MISTRAL_API_KEY environment variable for mistral provider");
}

if (process.env.FAKE_AUTH_ERROR === "1") {
  console.error("Authentication failed: MISTRAL_API_KEY expired");
  process.exit(1);
}

if (process.env.FAKE_STDERR_DIAGNOSTIC) {
  // Synchronous write: the process may be killed while blocked in the sleep
  // below, and an async pipe write would be lost before delivery.
  fs.writeSync(2, `${process.env.FAKE_STDERR_DIAGNOSTIC}\n`);
}

const sleepMs = Number(process.env.FAKE_SLEEP_MS);
if (Number.isFinite(sleepMs) && sleepMs > 0) {
  Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, sleepMs);
}

const sessionId = value("--session-id") ?? value("--resume") ?? "123e4567-e89b-42d3-a456-426614174000";
const messages = [
  { role: "system", content: "system prompt" },
  { role: "user", content: prompt },
  { role: "assistant", message_id: "message-1", content: "", tool_calls: [{ id: "call-1", function: { name: "read_file", arguments: "{\"path\":\"README.md\"}" } }] },
  { role: "tool", tool_call_id: "call-1", name: "read_file", content: process.env.FAKE_TOOL_UNKNOWN_SESSION === "1" ? "Application error: unknown session" : "fake contents" },
  { role: "assistant", message_id: "message-2", content: "Done" },
];
for (const message of messages) console.log(JSON.stringify(message));

const floodBytes = Number(process.env.FAKE_FLOOD_STDOUT);

// Non-blocking, so that output already written is flushed while lingering.
async function linger(name) {
  const ms = Number(process.env[name]);
  if (Number.isFinite(ms) && ms > 0) await new Promise((resolve) => setTimeout(resolve, ms));
}

async function writeExportAndExit() {
  await linger("FAKE_SLEEP_AFTER_OUTPUT_MS");
  if (process.env.FAKE_NO_EXPORT !== "1") {
    fs.mkdirSync(outputDir, { recursive: true });
    fs.writeFileSync(path.join(outputDir, "export.json"), JSON.stringify({
      vibe_version: process.env.FAKE_OLD === "1" ? "2.9.4" : "3.2.7",
      session_id: sessionId,
      token_usage: { input_tokens: 123, output_tokens: 45, cached_input_tokens: 6 },
      cost_usd: 0.25,
      model: "fake-model",
      provider: "mistral",
      stop_reason: "completed",
      outcome: "completed",
      warnings: [],
      effective_config: { api_key: "do-not-return" },
    }));
  }

  await linger("FAKE_SLEEP_AFTER_EXPORT_MS");
  if (process.env.FAKE_EXIT) process.exit(Number(process.env.FAKE_EXIT));
}

if (Number.isFinite(floodBytes) && floodBytes > 0) {
  // Async writes with backpressure: pipe fds are non-blocking, so synchronous
  // writes fail with EAGAIN once the pipe buffer fills. Push the captured
  // stdout past the 4 MiB tail cap in runChildProcess, then flush fully
  // before exiting so no data is truncated.
  const line = `${JSON.stringify({ role: "assistant", message_id: "flood", content: "x".repeat(1000) })}\n`;
  let written = 0;
  while (written < floodBytes) {
    written += line.length;
    if (!process.stdout.write(line)) await once(process.stdout, "drain");
  }
  process.stdout.write("", writeExportAndExit);
} else {
  await writeExportAndExit();
}
