#!/usr/bin/env node
import fs from "node:fs";
import path from "node:path";

const args = process.argv.slice(2);
const has = (flag) => args.includes(flag);
const value = (flag) => {
  const index = args.indexOf(flag);
  return index >= 0 ? args[index + 1] : undefined;
};

const invocationPath = process.env.FAKE_INVOCATION_PATH;
if (invocationPath) {
  fs.appendFileSync(invocationPath, `${JSON.stringify({ args })}\n`);
}

if (has("--version")) {
  console.log(process.env.FAKE_OLD === "1" ? "vibe 2.9.4" : "vibe 3.2.7");
  process.exit(0);
}

if (has("--help")) {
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

if (process.env.FAKE_UNKNOWN_SESSION === "1" && has("--resume")) {
  console.error(`Session '${value("--resume")}' not found`);
  process.exit(1);
}

const outputDir = value("--output-dir");
const sessionId = value("--session-id") ?? value("--resume") ?? "123e4567-e89b-42d3-a456-426614174000";
const messages = [
  { role: "system", content: "system prompt" },
  { role: "user", content: prompt },
  { role: "assistant", message_id: "message-1", content: "", tool_calls: [{ id: "call-1", function: { name: "read_file", arguments: "{\"path\":\"README.md\"}" } }] },
  { role: "tool", tool_call_id: "call-1", name: "read_file", content: "fake contents" },
  { role: "assistant", message_id: "message-2", content: "Done" },
];
for (const message of messages) console.log(JSON.stringify(message));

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

if (process.env.FAKE_EXIT) process.exit(Number(process.env.FAKE_EXIT));
