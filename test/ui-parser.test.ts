import assert from "node:assert/strict";
import test from "node:test";
import { createStdoutParser } from "../src/ui-parser.js";

const TS = "2026-01-01T00:00:00.000Z";

test("renders reasoning, tool calls, results, and assistant text", () => {
  const parser = createStdoutParser();
  const call = parser.parseLine(JSON.stringify({
    role: "assistant",
    message_id: "message-1",
    reasoning_message_id: "reasoning-1",
    reasoning_content: "Inspecting",
    content: "I will read the file",
    tool_calls: [{ id: "call-1", function: { name: "read_file", arguments: "{\"path\":\"a.ts\"}" } }],
  }), TS);
  assert.deepEqual(call.map((entry) => entry.kind), ["thinking", "tool_call", "assistant"]);
  assert.deepEqual(call[1], { kind: "tool_call", ts: TS, name: "read_file", input: { path: "a.ts" }, toolUseId: "call-1" });
  const result = parser.parseLine(JSON.stringify({ role: "tool", tool_call_id: "call-1", name: "read_file", content: "contents" }), TS);
  assert.deepEqual(result, [{ kind: "tool_result", ts: TS, toolUseId: "call-1", toolName: "read_file", content: "contents", isError: false }]);
});

test("is error tolerant and suppresses system prompts", () => {
  const parser = createStdoutParser();
  assert.deepEqual(parser.parseLine("not json", TS), [{ kind: "stdout", ts: TS, text: "not json" }]);
  assert.deepEqual(parser.parseLine(JSON.stringify({ role: "system", content: "secret prompt" }), TS), []);
  assert.deepEqual(parser.parseLine("", TS), []);
  assert.doesNotThrow(() => parser.reset());
});
