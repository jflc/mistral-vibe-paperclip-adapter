import assert from "node:assert/strict";
import test from "node:test";
import { parseVibeExport, parseVibeStreamingOutput } from "../src/server/parse.js";

test("parses streaming messages and selects the final assistant response", () => {
  const lines = [
    JSON.stringify({ role: "system", content: "hidden" }),
    JSON.stringify({ role: "user", content: "Fix the bug" }),
    JSON.stringify({ role: "assistant", content: "", tool_calls: [{ id: "call-1", function: { name: "read_file", arguments: "{\"path\":\"a.ts\"}" } }] }),
    JSON.stringify({ role: "tool", tool_call_id: "call-1", name: "read_file", content: "contents" }),
    "not-json",
    JSON.stringify({ role: "assistant", content: "Fixed" }),
  ];
  const result = parseVibeStreamingOutput(lines.join("\n"));
  assert.equal(result.messages.length, 5);
  assert.equal(result.summary, "Fixed");
  assert.deepEqual(result.invalidLines, ["not-json"]);
});

test("parses snake_case export metadata without retaining effective config", () => {
  const result = parseVibeExport({
    vibe_version: "3.2.7",
    session_id: "123e4567-e89b-42d3-a456-426614174000",
    token_usage: { input_tokens: 100, output_tokens: 25, cached_input_tokens: 10 },
    cost_usd: 0.125,
    model: "mistral-large",
    provider: "mistral",
    stop_reason: "completed",
    outcome: "success",
    warnings: ["warning"],
    effective_config: { api_key: "must-not-leak" },
  }, "fallback");
  assert.equal(result?.sessionId, "123e4567-e89b-42d3-a456-426614174000");
  assert.deepEqual(result?.usage, { inputTokens: 100, outputTokens: 25, cachedInputTokens: 10 });
  assert.equal(result?.costUsd, 0.125);
  assert.equal(result?.model, "mistral-large");
  assert.equal(result?.stopReason, "completed");
  assert.equal(JSON.stringify(result).includes("must-not-leak"), false);
});

test("recognizes only Vibe's own record that a run never started", () => {
  const never = { outcome: "usage_error", session_id: null, usage: null, steps: null };
  assert.equal(parseVibeExport(never, "session")?.didNotStart, true);
  assert.equal(parseVibeExport({ ...never, outcome: "config_error" }, "session")?.didNotStart, true);
  for (const started of [
    { ...never, outcome: "infrastructure_failure" },
    { ...never, session_id: "123e4567-e89b-42d3-a456-426614174000" },
    { ...never, usage: { input_tokens: 0, output_tokens: 0 } },
    { ...never, steps: 1 },
    { outcome: "usage_error" },
  ]) {
    assert.equal(parseVibeExport(started, "session")?.didNotStart, false, JSON.stringify(started));
  }
});

test("handles camelCase usage and rejects malformed exports", () => {
  const result = parseVibeExport({ usage: { inputTokens: 5, outputTokens: 7 }, cost: { usd: 0.5 } }, "session");
  assert.deepEqual(result?.usage, { inputTokens: 5, outputTokens: 7, cachedInputTokens: 0 });
  assert.equal(result?.costUsd, 0.5);
  assert.equal(parseVibeExport([], "session"), null);
  assert.equal(parseVibeExport({ usage: { inputTokens: 5 } }, "session")?.usage, null);
});
