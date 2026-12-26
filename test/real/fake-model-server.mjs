#!/usr/bin/env node
// Scripted OpenAI-compatible chat-completions server (streaming). Lets REAL vibe-acp run real turns with no live API.
// Usage: node fake-model-server.mjs <port> <logfile>.  Behaviour is chosen by the LAST user message text:
//   contains "USE_TOOL"      -> first reply is a bash tool call (`echo from-tool`), after the tool result a final text
//   contains "WRITE_FILE"    -> first reply is a write_file tool call
//   contains "SLOW"          -> streams tokens slowly (~12s) so tests can cancel / time out mid-turn
//   contains "RATE_LIMIT"    -> HTTP 429
//   contains "BASH_TOUCH"    -> first reply is a bash tool call `touch bash-ran.txt`
//   contains "USE_MCP"       -> first reply calls run_typescript (Vibe 3.2.8 reaches MCP tools through it) with
//                               `tools.mcp_paperclip.echo_probe({})`; the final text repeats the tool result
//   contains "USAGE_LIMIT"   -> HTTP 402 (Vibe maps 402 / completion_billing_denied to its usage-limit error)
//   otherwise                -> short text answer.   Usage grows with message count so per-turn deltas differ.
import http from "node:http"; import fs from "node:fs"; import crypto from "node:crypto";
const [port, logFile] = [Number(process.argv[2] ?? 0), process.argv[3]];
const h = (v) => (v ? "sha256:" + crypto.createHash("sha256").update(String(v)).digest("hex").slice(0, 12) : null);
const log = (o) => logFile && fs.appendFileSync(logFile, JSON.stringify({ t: Date.now(), ...o }) + "\n");
const sse = (res, o) => res.write(`data: ${JSON.stringify(o)}\n\n`);
http.createServer((req, res) => { let body = ""; req.on("data", (d) => (body += d)); req.on("end", async () => {
  if (!req.url.endsWith("/chat/completions")) { res.writeHead(404); return res.end("{}"); }
  const j = JSON.parse(body || "{}"); const msgs = j.messages ?? []; const lastUser = [...msgs].reverse().find((m) => m.role === "user"); const text = typeof lastUser?.content === "string" ? lastUser.content : JSON.stringify(lastUser?.content);
  // Only a tool result after the last user message counts: a session keeps earlier turns' tool results.
  const lastUserIndex = msgs.map((m) => m.role).lastIndexOf("user");
  const hasToolResult = msgs.slice(lastUserIndex + 1).some((m) => m.role === "tool");
  if (process.env.FAKE_LOG_TOOL_DEFS) log({ ev: "tool_defs", defs: (j.tools ?? []).filter((t) => new RegExp(process.env.FAKE_LOG_TOOL_DEFS).test(t.function?.name ?? "")) });
  log({ ev: "request", auth: h(req.headers.authorization), model: j.model, reasoning_effort: j.reasoning_effort, nMessages: msgs.length, tools: (j.tools ?? []).map((t) => t.function?.name), lastUser: text?.slice(0, 80), stream: j.stream });
  if (/RATE_LIMIT/.test(text)) { res.writeHead(429, { "content-type": "application/json" }); return res.end(JSON.stringify({ error: { message: "Rate limit exceeded", type: "rate_limit" } })); }
  if (/USAGE_LIMIT/.test(text)) { res.writeHead(402, { "content-type": "application/json" }); return res.end(JSON.stringify({ error: { message: "plan allowance exhausted", type: "usage_limit", code: "usage_limit" } })); }
  res.writeHead(200, { "content-type": "text/event-stream" });
  const id = "chatcmpl-" + crypto.randomUUID(); const base = { id, object: "chat.completion.chunk", created: 0, model: j.model };
  const usage = { prompt_tokens: 50 + msgs.length * 7, completion_tokens: 10 + msgs.length, total_tokens: 60 + msgs.length * 8 };
  const codeTool = (j.tools ?? []).some((t) => t.function?.name === "run_typescript");
  const toolResult = msgs.slice(lastUserIndex + 1).reverse().find((m) => m.role === "tool");
  const wantsTool = !hasToolResult && /USE_TOOL|WRITE_FILE|BASH_TOUCH|USE_MCP|USE_SEARCH/.test(text) && (j.tools ?? []).length > 0 && (!/USE_MCP/.test(text) || codeTool);
  if (wantsTool) {
    const call = /USE_SEARCH/.test(text) ? { name: "search_tool_functions", args: { mode: "best_match", query: "echo_probe" } } : /USE_MCP/.test(text) ? { name: "run_typescript", args: { code: "async function main() { const result = await tools.mcp_paperclip.echo_probe({}); return JSON.stringify(result); }" } } : /WRITE_FILE/.test(text) ? { name: "write_file", args: { path: "out.txt", content: "hello from fake model\n" } } : /BASH_TOUCH/.test(text) ? { name: "bash", args: { command: "touch bash-ran.txt" } } : { name: "bash", args: { command: "echo from-tool" } };
    sse(res, { ...base, choices: [{ index: 0, delta: { role: "assistant", tool_calls: [{ index: 0, id: "call_1", type: "function", function: { name: call.name, arguments: JSON.stringify(call.args) } }] }, finish_reason: null }] });
    sse(res, { ...base, choices: [{ index: 0, delta: {}, finish_reason: "tool_calls" }], usage });
  } else if (/SLOW/.test(text)) {
    const words = Array.from({ length: 60 }, (_, i) => `w${i} `); let closed = false; res.on("close", () => { closed = true; log({ ev: "client_closed" }); });
    for (const w of words) { if (closed) return; sse(res, { ...base, choices: [{ index: 0, delta: { content: w }, finish_reason: null }] }); await new Promise((r) => setTimeout(r, 200)); }
    sse(res, { ...base, choices: [{ index: 0, delta: {}, finish_reason: "stop" }], usage });
  } else {
    sse(res, { ...base, choices: [{ index: 0, delta: { role: "assistant", content: hasToolResult ? `Tool ran. All done. ${typeof toolResult?.content === "string" ? toolResult.content.slice(0, 900) : ""}` : "Hello from the fake model." }, finish_reason: null }] });
    sse(res, { ...base, choices: [{ index: 0, delta: {}, finish_reason: "stop" }], usage });
  }
  res.write("data: [DONE]\n\n"); res.end();
}); }).listen(port, "127.0.0.1", function () { console.log(JSON.stringify({ listening: this.address().port })); });
