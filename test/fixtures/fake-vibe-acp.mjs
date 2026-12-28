#!/usr/bin/env node
// Fake `vibe-acp` for the experimental ACP path. It copies the wire behaviour
// observed on vibe-acp 3.2.8: config option ids mode/model/thinking, an
// unadvertised string-valued `max_turns`, -32602 for a missing session, -31011
// for a session open elsewhere, -31001 usage limits, cumulative usage_update
// cost and per-turn usage. Sessions persist as files under $VIBE_HOME so they
// survive process restarts. Every message is appended to $FAKE_LOG, with secret
// values reduced to a short hash.
//
// Behaviour switches (environment): FAKE_VERSION, FAKE_STALE_MODE (mode never
// changes), FAKE_REJECT_MAX_TURNS, FAKE_BUSY (resume says "open elsewhere"),
// FAKE_INITIAL_MODE, FAKE_FIXED_TOKENS (identical usage every turn),
// FAKE_SLOW_START_MS (delay before answering initialize), FAKE_NO_RESUME_CAP,
// FAKE_RESUME_ERROR=generic (a missing-session error that names no session),
// $VIBE_HOME/fake-control.json {"busy":true,"resumeError":"generic"} (same, changeable between runs),
// {"resumeExit":true} (the agent exits while it resumes a session, without answering),
// {"resumeGrandchild":true} (a resume leaves an orphaned process in the agent's group that survives SIGTERM, noting it in $FAKE_LOG.term),
// FAKE_STDERR_ECHO (print the run's tokens to stderr),
// $VIBE_HOME/fake-control.json {"resumeError":"invalid"} (a -32602 that names the session but says the parameters are invalid, session intact),
// {"emptyUsage":true} (the prompt result carries `usage: {}`),
// {"newError":"auth"} or {"newError":"usage_limit"} (`session/new` fails as Vibe does without a login or without allowance).
// Behaviour switches (prompt text): RATE_LIMIT, USAGE_LIMIT, CONFIG_ERROR,
// SPAWN (leave a grandchild), PERMISSION (ask to run a tool), HANG, SLOW, WRITE
// (write bash-ran.txt in the cwd, as an approved tool would).
import { spawn } from "node:child_process";
import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";

const home = process.env.VIBE_HOME ?? "/nonexistent";
const logFile = process.env.FAKE_LOG;
const sessions = path.join(home, "fake-sessions");
fs.mkdirSync(sessions, { recursive: true });
const hash = (value) => (value ? `sha256:${crypto.createHash("sha256").update(String(value)).digest("hex").slice(0, 12)}` : null);
const log = (entry) => logFile && fs.appendFileSync(logFile, `${JSON.stringify({ pid: process.pid, ...entry })}\n`);
log({
  ev: "spawn",
  cwd: process.cwd(),
  paperclipApiKey: hash(process.env.PAPERCLIP_API_KEY),
  mcpTokens: Object.fromEntries(Object.entries(process.env).filter(([k]) => k.startsWith("PAPERCLIP_MCP_TOKEN_")).map(([k, v]) => [k, hash(v)])),
  vibeMcpServers: process.env.VIBE_MCP_SERVERS ?? null,
  vibeEnv: Object.fromEntries(Object.entries(process.env).filter(([k]) => k.startsWith("VIBE_") && k !== "VIBE_MCP_SERVERS" && k !== "VIBE_HOME")),
  hostLeak: ["PAPERCLIP_GITHUB_BROKER_TOKEN", "GH_CONFIG_DIR"].filter((k) => process.env[k] !== undefined),
  envKeys: Object.keys(process.env).sort(),
});

if (process.env.FAKE_STDERR_ECHO) process.stderr.write(`token=${process.env.PAPERCLIP_MCP_TOKEN_0 ?? ""} key=${process.env.PAPERCLIP_API_KEY ?? ""} ${process.env.FAKE_ECHO_EXTRA ?? ""}\n${process.env.PAPERCLIP_AGENT_PRIVATE_KEY ?? ""}\n`);

// Switches that must change between runs of one session are read from a file in
// the home, because config.env is part of the engine's session fingerprint.
const control = () => {
  try {
    return JSON.parse(fs.readFileSync(path.join(home, "fake-control.json"), "utf8"));
  } catch {
    return {};
  }
};

const readControl = control;
const send = (message) => process.stdout.write(`${JSON.stringify({ jsonrpc: "2.0", ...message })}\n`);
const file = (id) => path.join(sessions, `${id}.json`);
const load = (id) => {
  try {
    return JSON.parse(fs.readFileSync(file(id), "utf8"));
  } catch {
    return null;
  }
};
const save = (session) => fs.writeFileSync(file(session.id), JSON.stringify(session));
const modes = ["ask", "accept-edits", "auto-approve"];
const options = (s) => [
  { id: "mode", name: "Session Mode", category: "mode", type: "select", currentValue: s.mode, options: modes.map((value) => ({ value, name: value })) },
  { id: "model", name: "Model", category: "model", type: "select", currentValue: s.model, options: ["mistral-large", "mistral-small"].map((value) => ({ value, name: value })) },
  { id: "thinking", name: "Thinking", category: "thought_level", type: "select", currentValue: s.thinking, options: [...new Set(["low", "medium", "high", s.thinking])].map((value) => ({ value, name: value })) },
];
const fail = (id, code, message, data = null) => send({ id, error: { code, message, data } });
const update = (sessionId, payload) => send({ method: "session/update", params: { sessionId, update: payload } });
const running = new Map();
const outbound = new Map();
let outboundId = 1000;

async function prompt(id, params) {
  const session = load(params.sessionId);
  if (!session) return fail(id, -32602, `Session not found: ${params.sessionId}`, { session_id: params.sessionId });
  const text = params.prompt.map((block) => block.text ?? "").join("\n");
  session.history.push({ role: "user", text });
  session.turns = (session.turns ?? 0) + 1;
  save(session);
  log({ ev: "prompt", sessionId: session.id, text, mode: session.mode, maxTurns: session.maxTurns ?? null, model: session.model, thinking: session.thinking });
  const control = { cancelled: false, wake: null };
  running.set(session.id, control);
  const finish = (stopReason, usage = process.env.FAKE_FIXED_TOKENS ? { input: 100, output: 20 } : { input: 100 + session.history.length, output: 20 + session.history.length }) => {
    session.cost = Number((session.cost + (stopReason === "end_turn" ? 0.0042 : 0.001)).toFixed(6));
    save(session);
    update(session.id, { sessionUpdate: "usage_update", used: 1000, size: 400000, cost: { amount: session.cost, currency: "USD" }, _meta: { steps: 1 } });
    send({ id, result: { stopReason, usage: readControl().emptyUsage ? {} : { inputTokens: usage.input, outputTokens: usage.output, totalTokens: usage.input + usage.output } } });
    running.delete(session.id);
  };
  if (/\bRATE_LIMIT\b/.test(text)) { running.delete(session.id); return fail(id, -31001, "Rate limit exceeded for mistral.", { provider: "mistral" }); }
  if (/\bUSAGE_LIMIT\b/.test(text)) {
    running.delete(session.id);
    return fail(id, -31001, "You're out of Vibe allowance. It resets on January 1, 2027.", { provider: "mistral", reason: "usage_limit", resetAt: "2027-01-01T00:00:00+00:00" });
  }
  if (/\bLEAK\b/.test(text)) { running.delete(session.id); return fail(id, -31002, `Invalid configuration near ${process.env.PAPERCLIP_MCP_TOKEN_0} and ${process.env.PAPERCLIP_API_KEY}`, { echoed: process.env.PAPERCLIP_MCP_TOKEN_0 }); }
  if (/\bCONFIG_ERROR\b/.test(text)) { running.delete(session.id); return fail(id, -31002, "Invalid configuration: bad model"); }
  if (/\bAUTH_ERROR\b/.test(text)) { running.delete(session.id); return fail(id, -32000, "Invalid API key. Please check your API key and try again."); }
  if (/\bSPAWN\b/.test(text)) {
    const child = spawn(process.execPath, ["-e", "setInterval(()=>{},1000)"], { stdio: "ignore" });
    log({ ev: "grandchild", pid: child.pid });
  }
  if (/\bWRITE\b/.test(text) && session.mode !== "ask") fs.writeFileSync(path.join(process.cwd(), "bash-ran.txt"), "ran");
  if (/\bPERMISSION\b/.test(text)) {
    const requestId = outboundId++;
    send({ id: requestId, method: "session/request_permission", params: { sessionId: session.id, toolCall: { toolCallId: "t1", title: "bash: rm -rf x", kind: "execute" }, options: [{ optionId: "allow_once", name: "Allow", kind: "allow_once" }, { optionId: "reject_once", name: "Reject", kind: "reject_once" }] } });
    const outcome = await new Promise((resolve) => { outbound.set(requestId, resolve); control.wake = () => resolve({ outcome: { outcome: "cancelled" } }); });
    log({ ev: "permission_outcome", outcome });
    if (control.cancelled) return finish("cancelled");
  }
  update(session.id, { sessionUpdate: "agent_message_chunk", content: { type: "text", text: `ack(${session.history.length}): ${text.slice(0, 60)}` } });
  if (/\bHANG\b/.test(text)) {
    await new Promise((resolve) => { control.wake = resolve; });
    return finish("cancelled", { input: 10, output: 0 });
  }
  if (/\bSLOW\b/.test(text)) await new Promise((resolve) => setTimeout(resolve, 4000));
  if (session.maxTurns !== undefined && session.turns > session.maxTurns && /\bTURNS\b/.test(text)) return finish("max_turn_requests");
  session.history.push({ role: "assistant", text: "done" });
  save(session);
  finish("end_turn");
}

function handle(message) {
  const { id, method, params } = message;
  if (method) log({ ev: "rpc", method, params: method === "session/prompt" ? undefined : JSON.parse(JSON.stringify(params ?? {}, (key, value) => (/token|authorization/i.test(key) ? hash(value) : value))) });
  else if (id !== undefined && outbound.has(id)) {
    outbound.get(id)(message.result);
    outbound.delete(id);
    return;
  }
  switch (method) {
    case "initialize":
      return setTimeout(() => send({
        id,
        result: {
          protocolVersion: 1,
          agentCapabilities: {
            loadSession: true,
            promptCapabilities: { image: true },
            mcpCapabilities: { http: true, sse: false },
            sessionCapabilities: process.env.FAKE_NO_RESUME_CAP ? {} : { list: {}, resume: {}, close: {} },
          },
          authMethods: [],
          agentInfo: { name: "@mistralai/mistral-vibe", title: "fake Mistral Vibe", version: process.env.FAKE_VERSION ?? "3.2.8" },
        },
      }), Number(process.env.FAKE_SLOW_START_MS ?? 0));
    case "session/new": {
      // As the real Vibe 3.2.8 with no login: the session cannot be opened, and Vibe says so with -32000.
      if (control().newError === "auth") return fail(id, -32000, "Sign in to Mistral to continue.");
      if (control().newError === "usage_limit") return fail(id, -31001, "You're out of Vibe allowance. It resets on January 1, 2027.", { provider: "mistral", reason: "usage_limit", resetAt: "2027-01-01T00:00:00+00:00" });
      const session = { id: crypto.randomUUID(), cwd: params.cwd, mode: process.env.FAKE_INITIAL_MODE ?? "accept-edits", model: "mistral-large", thinking: "high", cost: 0, history: [] };
      save(session);
      return send({ id, result: { sessionId: session.id, modes: { currentModeId: session.mode, availableModes: [] }, configOptions: options(session), _meta: { workspace_trust: { status: "untrusted" } } } });
    }
    case "session/load":
    case "session/resume": {
      if (control().resumeExit) process.exit(1);
      if (control().resumeGrandchild) {
        // Orphaned at once, so it stays in the agent's process group but is nobody's descendant.
        const child = spawn("sh", ["-c", `sh -c "$LOOP" & exit 0`], { stdio: "ignore", env: { ...process.env, LOOP: `trap 'echo term >> "$FAKE_LOG.term"' TERM; while :; do sleep 0.2; done` } });
        log({ ev: "grandchild", pid: child.pid });
      }
      if (process.env.FAKE_BUSY || control().busy) return fail(id, -31011, "Session is open in another process.", { session_id: params.sessionId });
      if (control().resumeError === "invalid") return fail(id, -32602, `Invalid cwd for session: ${params.sessionId}`, { session_id: params.sessionId });
      if (process.env.FAKE_RESUME_ERROR === "generic" || control().resumeError === "generic") return fail(id, -32602, "Session not found");
      const session = load(params.sessionId);
      if (!session) return fail(id, -32602, `Session not found: ${params.sessionId}`, { session_id: params.sessionId });
      return send({ id, result: { modes: { currentModeId: session.mode, availableModes: [] }, configOptions: options(session) } });
    }
    case "session/set_config_option": {
      const session = load(params.sessionId);
      if (!session) return fail(id, -32602, `Session not found: ${params.sessionId}`, { session_id: params.sessionId });
      if (params.configId === "max_turns") {
        if (process.env.FAKE_REJECT_MAX_TURNS || typeof params.value !== "string") return fail(id, -32602, "Unsupported config option max_turns");
        session.maxTurns = Number(params.value);
        save(session);
        return send({ id, result: { configOptions: options(session) } });
      }
      const allowed = { mode: modes, model: ["mistral-large", "mistral-small"] }[params.configId];
      // As the real Vibe 3.2.8: any thinking value is taken, and it is listed among the levels afterwards.
      const accepted = params.configId === "thinking" ? typeof params.value === "string" : allowed?.includes(params.value);
      if (!accepted) return fail(id, -32602, `Unsupported config option ${params.configId}='${params.value}'`);
      if (!(params.configId === "mode" && process.env.FAKE_STALE_MODE)) session[params.configId] = params.value;
      save(session);
      return send({ id, result: { configOptions: options(session) } });
    }
    case "session/prompt":
      return void prompt(id, params);
    case "session/cancel": {
      const control = running.get(params.sessionId);
      log({ ev: "cancel", sessionId: params.sessionId, running: Boolean(control) });
      if (control) {
        control.cancelled = true;
        control.wake?.();
      }
      return;
    }
    case "session/close":
      return send({ id, result: {} });
    default:
      if (id !== undefined) fail(id, -32601, `Method not implemented: ${method}`);
  }
}

let buffer = "";
process.stdin.on("data", (chunk) => {
  buffer += chunk;
  let index;
  while ((index = buffer.indexOf("\n")) >= 0) {
    const line = buffer.slice(0, index);
    buffer = buffer.slice(index + 1);
    if (line.trim()) handle(JSON.parse(line));
  }
});
process.stdin.on("end", () => process.exit(0));
process.on("SIGTERM", () => process.exit(0));
