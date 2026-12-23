#!/usr/bin/env node
// Minimal MCP "streamable HTTP" stub: initialize / tools/list / tools/call, logging a hash of every Authorization header.
// Usage: node fake-mcp-server.mjs <port> <logfile> [valid-tokens.json]. With a tokens file (a JSON array of bearer tokens,
// re-read on every request) any other token gets 401, as a revoked or expired gateway token would.
import http from "node:http"; import fs from "node:fs"; import crypto from "node:crypto";
const [port, logFile, tokensFile] = [Number(process.argv[2] ?? 0), process.argv[3], process.argv[4]]; const h = (v) => (v ? "sha256:" + crypto.createHash("sha256").update(v).digest("hex").slice(0, 12) : null);
http.createServer((req, res) => { let b = ""; req.on("data", (d) => (b += d)); req.on("end", () => {
  const j = b ? JSON.parse(b) : {}; const valid = tokensFile ? JSON.parse(fs.readFileSync(tokensFile, "utf8")).map((t) => `Bearer ${t}`).includes(req.headers.authorization) : true;
  fs.appendFileSync(logFile, JSON.stringify({ t: Date.now(), method: req.method, rpc: j.method, auth: h(req.headers.authorization), denied: !valid }) + "\n");
  if (!valid) { res.writeHead(401, { "content-type": "application/json" }); return res.end(JSON.stringify({ error: "invalid or expired token" })); }
  if (req.method !== "POST") { res.writeHead(405); return res.end(); }
  const reply = (result) => { res.writeHead(200, { "content-type": "application/json" }); res.end(JSON.stringify({ jsonrpc: "2.0", id: j.id, result })); };
  if (j.method === "initialize") return reply({ protocolVersion: j.params?.protocolVersion ?? "2025-03-26", capabilities: { tools: {} }, serverInfo: { name: "stub", version: "0" } });
  if (j.method === "tools/list") return reply({ tools: [{ name: "echo_probe", description: "stub tool", inputSchema: { type: "object", properties: {} } }] });
  if (j.method === "tools/call") return reply({ content: [{ type: "text", text: "stub-ok" }] });
  res.writeHead(202); res.end(); }); }).listen(port, "127.0.0.1", function () { console.log(JSON.stringify({ listening: this.address().port })); });
