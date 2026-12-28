// Opt-in scenarios against a REAL `vibe-acp`, driven through the adapter's ACP executor, with a local scripted
// model and MCP server (no network, no account). Not part of `npm test`.
//
//   env -i PATH="$PATH" HOME="$(mktemp -d)" node_modules/.bin/tsx test/real/acp-real-vibe.ts [scenario-substring]
//
// The scratch directory is removed afterwards (`KEEP_REAL=1` keeps it). Real Vibe leaves read-only files, so cleanup makes them writable first.
import { spawn, spawnSync, type ChildProcess } from "node:child_process";
import crypto from "node:crypto";
import { rmSync } from "node:fs";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import type { AdapterExecutionContext, AdapterExecutionResult } from "@paperclipai/adapter-utils";
import { executeAcp } from "../../src/server/acp/execute.js";
import { makeVibeHome } from "./make-vibe-home.mjs";

const HERE = path.dirname(fileURLToPath(import.meta.url));
const VIBE_ACP = spawnSync("sh", ["-c", "command -v vibe-acp"], { encoding: "utf8" }).stdout.trim();
if (!VIBE_ACP) throw new Error("vibe-acp is not on PATH");
const only = process.argv[2];
const keep = process.env.KEEP_REAL === "1";
const results: Array<{ name: string; ok: boolean; detail: string }> = [];
const check = (name: string, ok: boolean, detail = "") => {
  results.push({ name, ok, detail });
  console.log(`${ok ? "PASS" : "FAIL"}  ${name}${detail ? `  (${detail})` : ""}`);
};
const hash = (token: string) => `sha256:${crypto.createHash("sha256").update(`Bearer ${token}`).digest("hex").slice(0, 12)}`;

const root = await fs.mkdtemp(path.join(os.tmpdir(), "vibe-acp-real-"));
process.env.PAPERCLIP_HOME = path.join(root, "paperclip");
const children: ChildProcess[] = [];
// On every way out, a scenario that throws included: the fake servers and the scratch directory must not outlive the script.
// `KEEP_REAL=1` keeps the directory to look at what the run left.
process.on("exit", () => {
  for (const child of children) child.kill();
  if (keep) return console.log(`kept ${root}`);
  spawnSync("chmod", ["-R", "u+rwX", root]);
  rmSync(root, { recursive: true, force: true });
});
const serve = async (script: string, ...args: string[]) => {
  const child = spawn(process.execPath, [path.join(HERE, script), "0", ...args], { stdio: ["ignore", "pipe", "inherit"] });
  children.push(child);
  return await new Promise<number>((resolve) => child.stdout!.once("data", (data) => resolve(JSON.parse(String(data)).listening)));
};
const modelLog = path.join(root, "model.log");
const mcpLog = path.join(root, "mcp.log");
const validTokens = path.join(root, "valid-tokens.json");
await fs.writeFile(validTokens, "[]");
const modelPort = await serve("fake-model-server.mjs", modelLog);
const mcpPort = await serve("fake-mcp-server.mjs", mcpLog, validTokens);
const lines = async (file: string) => (await fs.readFile(file, "utf8").catch(() => "")).split("\n").filter(Boolean).map((line) => JSON.parse(line) as Record<string, any>);
const modelRequests = async () => (await lines(modelLog)).filter((entry) => entry.ev === "request");
const setValidTokens = (tokens: string[]) => fs.writeFile(validTokens, JSON.stringify(tokens));

let counter = 0;
interface Scenario {
  name: string;
  cwd: string;
  home: string;
  config: Record<string, unknown>;
}
async function scenario(name: string, overrides: Record<string, unknown> = {}, toml = ""): Promise<Scenario> {
  const dir = path.join(root, `s${(counter += 1)}`);
  const cwd = path.join(dir, "work");
  const home = path.join(dir, "home");
  await fs.mkdir(cwd, { recursive: true });
  makeVibeHome(home, modelPort, toml);
  return { name, cwd, home, config: { executionEngine: "acp-experimental", cwd, vibeHome: home, acpCommand: VIBE_ACP, timeoutSec: 90, graceSec: 3, promptTemplate: "{{context.marker}}", approvalPolicy: "accept-edits", maxTurns: 10, ...overrides, env: { FAKE_MODEL_KEY: "synthetic-model-key", ...((overrides.env as object) ?? {}) } } };
}
async function run(s: Scenario, marker: string, options: { runId?: string; session?: Record<string, unknown> | null; signal?: AbortSignal; mcp?: Array<{ name: string; url: string; token: string; connectionId: string }> } = {}): Promise<{ result: AdapterExecutionResult; logs: string[] }> {
  const logs: string[] = [];
  const ctx = {
    runId: options.runId ?? `run-${(counter += 1)}`,
    agent: { id: "agent-real", companyId: "company-real", name: "Vibe", adapterType: "mistral_vibe_local", adapterConfig: s.config },
    runtime: { sessionId: null, sessionParams: options.session ?? null, sessionDisplayId: null, taskKey: "task" },
    config: s.config,
    context: { taskId: "T-1", wakeReason: "issue_assigned", marker },
    authToken: `synthetic-run-jwt-${counter}-xxxxxxxx`,
    signal: options.signal,
    onCancellationReady: async () => {},
    onLog: async (_stream: string, chunk: string) => void logs.push(chunk),
    onMeta: async () => {},
    onSpawn: async () => {},
    ...(options.mcp ? { runtimeMcp: { getServers: () => options.mcp! } } : {}),
  } as unknown as AdapterExecutionContext;
  return { result: await executeAcp(ctx), logs };
}
const sid = (result: AdapterExecutionResult) => String(result.sessionParams?.acpSessionId);
const exists = (file: string) => fs.stat(file).then(() => true, () => false);
const mcpServer = (token: string) => [{ name: "paperclip", url: `http://127.0.0.1:${mcpPort}/mcp`, token, connectionId: "c1" }];
const wanted = (name: string) => !only || name.includes(only);

if (wanted("basic")) {
  const s = await scenario("basic", { approvalPolicy: "ask", thinking: "low" });
  const before = (await modelRequests()).length;
  const first = await run(s, "hello");
  const second = await run(s, "again", { session: first.result.sessionParams ?? null });
  check("basic: fresh run succeeds", first.result.exitCode === 0 && !first.result.errorMessage, String(first.result.errorMessage ?? ""));
  check("basic: resume keeps the session", sid(second.result) === sid(first.result) && !second.result.errorMessage);
  const acp = (first.result.resultJson as any).acp;
  check("basic: Vibe reports the applied mode and thinking", acp.applied.mode === "ask" && acp.applied.thinking === "low" && acp.agentVersion === "3.2.8", JSON.stringify(acp.applied));
  const requests = (await modelRequests()).slice(before);
  check("basic: no utility (title) model request", requests.length === 2 && requests.every((r) => r.tools?.length > 0), `${requests.length} requests`);
  check("basic: workspace trust is reported", acp.workspaceTrust === "untrusted", String(acp.workspaceTrust));
  check("basic: usage and billing identity", Boolean(first.result.usage?.inputTokens) && first.result.provider === "mistral", JSON.stringify(first.result.usage));
}

if (wanted("policy")) {
  const s = await scenario("policy", { approvalPolicy: "auto-approve" });
  const first = await run(s, "BASH_TOUCH");
  check("policy: auto-approve runs the tool", await exists(path.join(s.cwd, "bash-ran.txt")));
  await fs.rm(path.join(s.cwd, "bash-ran.txt"));
  s.config.approvalPolicy = "ask";
  const second = await run(s, "BASH_TOUCH", { session: first.result.sessionParams ?? null });
  check("policy: auto-approve -> ask on the same session denies the tool", sid(second.result) === sid(first.result) && !(await exists(path.join(s.cwd, "bash-ran.txt"))), `session continued=${sid(second.result) === sid(first.result)}`);
  s.config.approvalPolicy = "auto-approve";
  const third = await run(s, "BASH_TOUCH", { session: second.result.sessionParams ?? null });
  check("policy: ask -> auto-approve applies too", sid(third.result) === sid(first.result) && (await exists(path.join(s.cwd, "bash-ran.txt"))));
}

if (wanted("limits")) {
  const s = await scenario("limits", { approvalPolicy: "auto-approve", maxTurns: 1 });
  const limited = await run(s, "USE_TOOL");
  check("limits: max_turns=1 stops a two-request task with a mapped error", limited.result.errorCode === "vibe_turn_limit", `${limited.result.errorCode} stop=${(limited.result.resultJson as any).acp.stopReason}`);
  const free = await scenario("limits-free", { approvalPolicy: "auto-approve", maxTurns: 5 });
  const done = await run(free, "USE_TOOL");
  check("limits: max_turns=5 lets it finish", done.result.exitCode === 0 && !done.result.errorCode, String(done.result.errorCode));
  for (const [overrides, label] of [[{ maxPrice: 0.5 }, "maxPrice"], [{ maxTokens: 100 }, "maxTokens"]] as const) {
    const unsupported = await scenario(`limits-${label}`, overrides);
    const refused = await run(unsupported, "hi");
    check(`limits: ${label} fails closed`, refused.result.errorCode === "vibe_adapter_setup_error", String(refused.result.errorMessage).slice(0, 80));
  }
  // Vibe takes any thinking value and reads it back, so only the levels it offers tell a typo from a level.
  const typo = await run(await scenario("limits-thinking", { thinking: "hgih" }), "hi");
  const sent = (await modelRequests()).filter((entry) => entry.reasoning_effort === "hgih");
  check("limits: a thinking level Vibe does not offer fails closed and never reaches the model", typo.result.errorCode === "vibe_acp_setup_refused" && sent.length === 0, `${typo.result.errorCode}: ${String(typo.result.errorMessage).slice(0, 80)}`);
}

if (wanted("tools")) {
  // Vibe 3.2.8 still offers a filtered tool to the model over ACP, but refuses to run it.
  const disabled = await scenario("tools", { approvalPolicy: "auto-approve", disabledTools: ["bash"] });
  await run(disabled, "BASH_TOUCH");
  check("tools: a disabledTools entry does not run (control: it runs without the filter, see policy)", !(await exists(path.join(disabled.cwd, "bash-ran.txt"))));
  const enabled = await scenario("tools-enabled", { approvalPolicy: "auto-approve", enabledTools: ["read_file"] });
  await run(enabled, "BASH_TOUCH");
  check("tools: a tool outside enabledTools does not run", !(await exists(path.join(enabled.cwd, "bash-ran.txt"))));
  const control = await scenario("tools-control", { approvalPolicy: "auto-approve" });
  await run(control, "BASH_TOUCH");
  check("tools: control without filters runs the tool", await exists(path.join(control.cwd, "bash-ran.txt")));
}

if (wanted("mcp")) {
  const s = await scenario("mcp", { approvalPolicy: "auto-approve" });
  const tokens = { a: "mcp-synthetic-token-AAAAAAAA", b: "mcp-synthetic-token-BBBBBBBB", c: "mcp-synthetic-token-CCCCCCCC" };
  const callsWith = async (token: string, rpc: string) => (await lines(mcpLog)).filter((entry) => entry.rpc === rpc && entry.auth === hash(token) && !entry.denied).length;
  await setValidTokens([tokens.a]);
  const first = await run(s, "USE_MCP", { mcp: mcpServer(tokens.a) });
  check("mcp: a new session lists and calls the tool with run 1's token", (await callsWith(tokens.a, "tools/list")) > 0 && (await callsWith(tokens.a, "tools/call")) > 0 && /stub-ok/.test(String(first.result.summary ?? "")), `summary=${String(first.result.summary).slice(0, 60)} mcp=${(await lines(mcpLog)).map((e) => e.rpc + (e.denied ? "!" : "")).join(",")} error=${first.result.errorMessage}`);
  await setValidTokens([tokens.b]);
  const second = await run(s, "USE_MCP", { mcp: mcpServer(tokens.b), session: first.result.sessionParams ?? null });
  check("mcp: a cold resume of the same session calls the tool with run 2's token", sid(second.result) === sid(first.result) && (await callsWith(tokens.b, "tools/call")) > 0 && /stub-ok/.test(String(second.result.summary ?? "")));
  const staleBefore = (await lines(mcpLog)).filter((entry) => entry.auth === hash(tokens.a)).length;
  await run(s, "USE_MCP", { mcp: mcpServer(tokens.b), session: second.result.sessionParams ?? null });
  check("mcp: the rotated-out token is not used again", (await lines(mcpLog)).filter((entry) => entry.auth === hash(tokens.a)).length === staleBefore);
  await setValidTokens([]);
  const deniedBefore = (await lines(mcpLog)).filter((entry) => entry.denied).length;
  const revoked = await run(s, "USE_MCP", { mcp: mcpServer(tokens.c), session: second.result.sessionParams ?? null });
  const denied = (await lines(mcpLog)).filter((entry) => entry.denied);
  check("mcp: an expired or revoked token is denied by the gateway and the run does not get the tool result", denied.length > deniedBefore && !/stub-ok/.test(String(revoked.result.summary ?? "")), `denied requests=${denied.length - deniedBefore}, summary=${String(revoked.result.summary).slice(0, 50)}`);
  const logsBefore = (await lines(mcpLog)).length;
  const removed = await run(s, "USE_MCP", { session: revoked.result.sessionParams ?? null });
  check("mcp: a removed server gets no traffic and its tool is not offered", (await lines(mcpLog)).length === logsBefore && /run_typescript failed/.test(String(removed.result.summary ?? "")), String(removed.result.summary).slice(0, 60));
  const home = spawnSync("grep", ["-rl", "mcp-synthetic-token", s.home, path.join(root, "paperclip")], { encoding: "utf8" }).stdout.trim();
  check("mcp: no token is on disk in the Vibe home or the engine's state", home === "", home);
  check("mcp: Vibe's config was not written", !(await fs.readFile(path.join(s.home, "config.toml"), "utf8")).includes("paperclip"));
}

if (wanted("mcp-config")) {
  // A server the user put in the explicit home's config: does the run's VIBE_MCP_SERVERS add to it or replace it?
  const s = await scenario("mcp-config", { approvalPolicy: "auto-approve" }, `[[mcp_servers]]\nname = "userconf"\ntransport = "streamable-http"\nurl = "http://127.0.0.1:${mcpPort}/user"\n`);
  await setValidTokens(["mcp-synthetic-token-AAAAAAAA"]);
  const before = (await lines(mcpLog)).length;
  const first = await run(s, "USE_MCP", { mcp: mcpServer("mcp-synthetic-token-AAAAAAAA") });
  const traffic = (await lines(mcpLog)).slice(before);
  const user = traffic.filter((entry) => entry.auth === null).length;
  const runScoped = traffic.filter((entry) => entry.auth === hash("mcp-synthetic-token-AAAAAAAA") && !entry.denied).length;
  console.log(`INFO  mcp-config: user-configured server requests=${user}, run-scoped server requests=${runScoped} (${user > 0 ? "merged" : "replaced"}) summary=${String(first.result.summary ?? "").slice(0, 80)}`);
  check("mcp-config: the run-scoped server is reachable beside an explicit home's own config", runScoped > 0);
}

if (wanted("recovery")) {
  const s = await scenario("recovery");
  const first = await run(s, "one");
  // Vibe keeps a session as logs/session/unified/<id>; removing it makes the id unknown to Vibe.
  spawnSync("chmod", ["-R", "u+rwX", s.home]);
  await fs.rm(path.join(s.home, "logs", "session", "unified", sid(first.result)), { recursive: true, force: true });
  const before = (await modelRequests()).length;
  const second = await run(s, "two", { session: first.result.sessionParams ?? null });
  check("recovery: a deleted session is replaced by a fresh one, no prompt for the missing id", !second.result.errorMessage && sid(second.result) !== sid(first.result) && (second.result.resultJson as any).acp.recoveredMissingSession === true, `${String(second.result.errorMessage ?? "")} ${JSON.stringify((second.result.resultJson as any).acp)} ${second.logs.join("").slice(-300)}`);
  check("recovery: exactly one model request for the recovered run", (await modelRequests()).length - before === 1);
}

if (wanted("overlap")) {
  const s = await scenario("overlap");
  const first = await run(s, "one");
  const [slow, other] = await Promise.all([
    run(s, "SLOW", { session: first.result.sessionParams ?? null }),
    new Promise<{ result: AdapterExecutionResult }>((resolve) => setTimeout(() => resolve(run(s, "second", { session: first.result.sessionParams ?? null })), 2500)),
  ]);
  const codes = [slow.result.errorCode ?? "ok", other.result.errorCode ?? "ok"].sort();
  check("overlap: one of two runs on one session gets session_busy, the other completes; the session is kept", codes.join() === "ok,vibe_session_busy" && sid(other.result.errorCode ? other.result : slow.result) === sid(first.result), codes.join());
}

if (wanted("cancel")) {
  const s = await scenario("cancel", { approvalPolicy: "auto-approve" });
  const controller = new AbortController();
  const before = (await modelRequests()).length;
  const waiting = run(s, "SLOW", { signal: controller.signal });
  // Stop it once the model is streaming, not during startup.
  for (let i = 0; i < 200 && (await modelRequests()).length === before; i += 1) await new Promise((resolve) => setTimeout(resolve, 100));
  await new Promise((resolve) => setTimeout(resolve, 1500));
  controller.abort();
  const cancelled = await waiting;
  check("cancel: a run stopped mid-stream reports cancelled, no replay marker, incomplete usage", cancelled.result.errorCode === "cancelled" && cancelled.result.executionRecovery === undefined && cancelled.result.usageComplete === false, `${cancelled.result.errorCode} recovery=${JSON.stringify(cancelled.result.executionRecovery)} usageComplete=${cancelled.result.usageComplete} acp=${JSON.stringify((cancelled.result.resultJson as any).acp)}`);
  const resumed = await run(s, "hello again", { session: cancelled.result.sessionParams ?? null });
  check("cancel: the session resumes afterwards", !resumed.result.errorMessage && sid(resumed.result) === sid(cancelled.result), `${String(resumed.result.errorMessage ?? "")} acp=${JSON.stringify((resumed.result.resultJson as any).acp)} params=${JSON.stringify(cancelled.result.sessionParams)}`);
  const leftovers = spawnSync("sh", ["-c", `ls /proc/*/cwd 2>/dev/null | head -0; for p in /proc/[0-9]*; do readlink "$p/cwd" 2>/dev/null; done | grep -c ${JSON.stringify(s.cwd)} || true`], { encoding: "utf8" }).stdout.trim();
  check("cancel: no process is left in the workspace", leftovers === "0", leftovers);
}

if (wanted("timeout")) {
  const s = await scenario("timeout", { timeoutSec: 6 });
  const started = Date.now();
  const timedOut = await run(s, "SLOW");
  check("timeout: one deadline ends a slow turn", timedOut.result.timedOut === true && timedOut.result.errorCode === "vibe_timeout" && Date.now() - started < 20_000, `${Date.now() - started}ms`);
}

if (wanted("errors")) {
  // Vibe retries a 429 with backoff, so over ACP it ends at the run's deadline, as the CLI engine's run would at its own.
  const s = await scenario("errors", { timeoutSec: 25 });
  const rate = await run(s, "RATE_LIMIT");
  check("errors: HTTP 429 ends at the single deadline, with no replay marker", rate.result.timedOut === true && rate.result.errorCode === "vibe_timeout" && rate.result.executionRecovery === undefined, `${rate.result.errorCode}/${rate.result.errorFamily}: ${String(rate.result.errorMessage).slice(0, 80)}`);
  const quota = await scenario("errors-quota", { timeoutSec: 30 });
  const limit = await run(quota, "USAGE_LIMIT");
  check("errors: HTTP 402 is reported as usage exhaustion", limit.result.errorFamily === "provider_quota" || limit.result.errorCode === "vibe_usage_limit", `${limit.result.errorCode}/${limit.result.errorFamily}: ${String(limit.result.errorMessage).slice(0, 80)}`);
}

if (wanted("home")) {
  const s = await scenario("home", {}, "# user-owned setting\n");
  const configBefore = await fs.readFile(path.join(s.home, "config.toml"), "utf8");
  await run(s, "hello");
  check("home: an explicit home's config is byte-identical after a run", (await fs.readFile(path.join(s.home, "config.toml"), "utf8")) === configBefore);
  const dedicated = await scenario("dedicated", { vibeHome: undefined });
  delete dedicated.config.vibeHome;
  const dedicatedRun = await run(dedicated, "hello");
  const homeDir = path.join(process.env.PAPERCLIP_HOME!, "instances", "default", "vibe-homes", "company-real", "agent-real");
  const mode = (await fs.stat(homeDir).catch(() => null))?.mode;
  check("home: a dedicated home is created private for the run", mode !== undefined && (mode & 0o077) === 0, `mode=${mode?.toString(8)} error=${String(dedicatedRun.result.errorMessage ?? "").slice(0, 60)}`);
}

const failed = results.filter((entry) => !entry.ok);
console.log(`\n${results.length - failed.length}/${results.length} checks passed`);
process.exit(failed.length > 0 ? 1 : 0);
