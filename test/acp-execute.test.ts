import assert from "node:assert/strict";
import fs from "node:fs/promises";
import path from "node:path";
import test from "node:test";
import { hostSecrets, redactedLog, redactLine, redactor, secretValues } from "../src/server/acp/redact.js";
import { withSkillSyncLock } from "../src/server/skill-lock.js";
import { FAKE_ACP, fakeLog, makeAcpHarness, prompts, runAcp, spawns } from "./helpers/acp-harness.js";

const acpOf = (result: { resultJson?: Record<string, unknown> | null }) => (result.resultJson as { acp: Record<string, unknown> }).acp;
const sessionIdOf = (result: { sessionParams?: Record<string, unknown> | null }) => String(result.sessionParams?.acpSessionId);

/** Every file below `dir` containing `needle`. */
async function filesContaining(dir: string, needle: string): Promise<string[]> {
  const hits: string[] = [];
  for (const entry of await fs.readdir(dir, { withFileTypes: true }).catch(() => [])) {
    const file = path.join(dir, entry.name);
    if (entry.isDirectory()) hits.push(...(await filesContaining(file, needle)));
    else if ((await fs.readFile(file, "utf8").catch(() => "")).includes(needle)) hits.push(file);
  }
  return hits;
}

async function pidAlive(pid: number): Promise<boolean> {
  try {
    process.kill(pid, 0);
  } catch {
    return false;
  }
  // A killed process that nobody has waited for (when pid 1 does not reap) still answers signal 0, but it is gone.
  const state = await fs.readFile(`/proc/${pid}/stat`, "utf8").then((stat) => stat.slice(stat.lastIndexOf(")") + 2, stat.lastIndexOf(")") + 3), () => "");
  return state !== "Z";
}

test("a fresh run applies and reads back the policy before the prompt is forwarded", async (t) => {
  const harness = await makeAcpHarness(t, { approvalPolicy: "ask", maxTurns: 7, model: "mistral-small", thinking: "low" });
  const { result } = await runAcp(harness);
  assert.equal(result.errorMessage ?? null, null);
  assert.equal(result.exitCode, 0);
  assert.deepEqual(acpOf(result).applied, { mode: "ask", model: "mistral-small", thinking: "low", maxTurns: 7 });
  const [prompt] = prompts(await fakeLog(harness));
  assert.deepEqual({ mode: prompt?.mode, maxTurns: prompt?.maxTurns, model: prompt?.model, thinking: prompt?.thinking }, { mode: "ask", maxTurns: 7, model: "mistral-small", thinking: "low" });
  assert.equal(result.provider, "mistral");
  assert.equal(result.billingType, "metered_api");
});

test("a thinking level that Vibe does not offer fails closed before any prompt, though Vibe would take it", async (t) => {
  const harness = await makeAcpHarness(t, { thinking: "hgih" });
  const { result } = await runAcp(harness);
  assert.equal(result.errorCode, "vibe_acp_setup_refused");
  assert.equal(result.errorFamily, "configuration");
  assert.match(String(result.errorMessage), /Vibe offers thinking low, medium, high, not hgih/);
  assert.equal(prompts(await fakeLog(harness)).length, 0, "nothing reached the model");
  assert.equal(acpOf(result).promptForwarded, false);
});

test("the host's cancellation opt-in is made once per run, not again by the engine for each attempt", async (t) => {
  const harness = await makeAcpHarness(t);
  let calls = 0;
  const { result } = await runAcp(harness, { onCancellationReady: async () => void (calls += 1) });
  assert.equal(result.errorMessage ?? null, null);
  assert.equal(calls, 1);
});

test("a resumed session gets the delta prompt, a fresh one the full prompt and handoff", async (t) => {
  const harness = await makeAcpHarness(t, { promptTemplate: "" });
  const context = { paperclipSessionHandoffMarkdown: "HANDOFF-MARKER", paperclipWake: { reason: "issue_assigned", issue: { id: "i1", identifier: "T-1", title: "Title", status: "todo" }, commentIds: [], latestCommentId: null, comments: [], commentWindow: { requestedCount: 0, includedCount: 0, missingCount: 0 }, truncated: false, fallbackFetchNeeded: false } };
  const first = await runAcp(harness, { runId: "run-1", context });
  assert.equal(first.result.errorMessage ?? null, null, JSON.stringify(first.result));
  const second = await runAcp(harness, { runId: "run-2", sessionParams: first.result.sessionParams ?? null, context });
  assert.equal(second.result.errorMessage ?? null, null);
  assert.equal(sessionIdOf(second.result), sessionIdOf(first.result));
  const [one, two] = prompts(await fakeLog(harness));
  assert.match(String(one?.text), /HANDOFF-MARKER/);
  assert.doesNotMatch(String(one?.text), /Resume Delta/);
  assert.match(String(two?.text), /^## Paperclip Resume Delta/);
});

test("a missing session is recovered with a fresh full prompt and no prompt reaches the missing one", async (t) => {
  const harness = await makeAcpHarness(t, { promptTemplate: "" });
  const context = { paperclipSessionHandoffMarkdown: "HANDOFF-MARKER", paperclipWake: { reason: "issue_assigned", issue: { id: "i1", identifier: "T-1", title: "Title", status: "todo" }, commentIds: [], latestCommentId: null, comments: [], commentWindow: { requestedCount: 0, includedCount: 0, missingCount: 0 }, truncated: false, fallbackFetchNeeded: false } };
  const first = await runAcp(harness, { runId: "run-1", context });
  await fs.rm(path.join(harness.vibeHome, "fake-sessions"), { recursive: true, force: true });
  const second = await runAcp(harness, { runId: "run-2", sessionParams: first.result.sessionParams ?? null, context });
  assert.equal(second.result.errorMessage ?? null, null, JSON.stringify(second.result));
  assert.notEqual(sessionIdOf(second.result), sessionIdOf(first.result));
  const sent = prompts(await fakeLog(harness));
  assert.equal(sent.length, 2);
  assert.notEqual(sent[1]?.sessionId, sessionIdOf(first.result));
  assert.match(String(sent[1]?.text), /HANDOFF-MARKER/);
});

test("a resume that fails without proof the session is gone starts no fresh session and sends no prompt", async (t) => {
  const harness = await makeAcpHarness(t);
  const first = await runAcp(harness, { runId: "run-1" });
  await fs.writeFile(path.join(harness.vibeHome, "fake-control.json"), JSON.stringify({ resumeError: "generic" }));
  const second = await runAcp(harness, { runId: "run-2", sessionParams: first.result.sessionParams ?? null });
  assert.ok(second.result.errorMessage, "the run fails");
  assert.equal(prompts(await fakeLog(harness)).length, 1, "only the first run's prompt");
  const methods = (await fakeLog(harness)).filter((entry) => entry.ev === "rpc").map((entry) => String(entry.method));
  assert.equal(methods.filter((method) => method === "session/new").length, 1, "no fresh session after the failed resume");
  assert.equal(acpOf(second.result).promptForwarded, false);
  assert.equal(second.result.clearSession, false, "without proof the session is gone it is kept");
  assert.equal(sessionIdOf(second.result), sessionIdOf(first.result));
});

test("a resume that fails without proof stays unproven when the engine retries it with a new agent process", async (t) => {
  const harness = await makeAcpHarness(t);
  const first = await runAcp(harness, { runId: "run-1" });
  // Without its own record of the session the engine retries a failed resume itself, as a fresh session in a new agent process.
  const stateDir = String(first.result.sessionParams?.stateDir);
  for (const entry of await fs.readdir(stateDir)) if (entry !== "run-stderr") await fs.rm(path.join(stateDir, entry), { recursive: true, force: true });
  await fs.writeFile(path.join(harness.vibeHome, "fake-control.json"), JSON.stringify({ resumeError: "generic" }));
  const second = await runAcp(harness, { runId: "run-2", sessionParams: first.result.sessionParams ?? null });
  assert.ok(second.result.errorMessage, "the run fails");
  assert.equal(prompts(await fakeLog(harness)).length, 1, "only the first run's prompt");
  const methods = (await fakeLog(harness)).filter((entry) => entry.ev === "rpc").map((entry) => String(entry.method));
  assert.equal(methods.filter((method) => method === "session/new").length, 1, "no fresh session after the failed resume");
  assert.equal(acpOf(second.result).promptForwarded, false);
  assert.equal(second.result.clearSession, false, "without proof the session is gone it is kept");
  assert.equal(sessionIdOf(second.result), sessionIdOf(first.result));
});

test("an agent that dies while resuming leaves the session unproven: no fresh session replaces it", async (t) => {
  const harness = await makeAcpHarness(t);
  const first = await runAcp(harness, { runId: "run-1" });
  // Without its own record of the session the engine retries a failed resume itself, in a new agent process.
  const stateDir = String(first.result.sessionParams?.stateDir);
  for (const entry of await fs.readdir(stateDir)) if (entry !== "run-stderr") await fs.rm(path.join(stateDir, entry), { recursive: true, force: true });
  await fs.writeFile(path.join(harness.vibeHome, "fake-control.json"), JSON.stringify({ resumeExit: true }));
  const second = await runAcp(harness, { runId: "run-2", sessionParams: first.result.sessionParams ?? null });
  assert.ok(second.result.errorMessage, "the run fails");
  assert.equal(prompts(await fakeLog(harness)).length, 1, "only the first run's prompt");
  const methods = (await fakeLog(harness)).filter((entry) => entry.ev === "rpc").map((entry) => String(entry.method));
  assert.equal(methods.filter((method) => method === "session/new").length, 1, "no fresh session after a resume nobody answered");
  assert.equal(acpOf(second.result).promptForwarded, false);
  assert.equal(second.result.clearSession, false, "without proof the session is gone it is kept");
  assert.equal(sessionIdOf(second.result), sessionIdOf(first.result));
});

test("a session open in another process is kept, not cleared or replaced, and no prompt is sent", async (t) => {
  const harness = await makeAcpHarness(t);
  const first = await runAcp(harness, { runId: "run-1" });
  await fs.writeFile(path.join(harness.vibeHome, "fake-control.json"), JSON.stringify({ busy: true }));
  const second = await runAcp(harness, { runId: "run-2", sessionParams: first.result.sessionParams ?? null });
  assert.equal(second.result.errorCode, "vibe_session_busy");
  assert.equal(second.result.clearSession, false);
  assert.equal(sessionIdOf(second.result), sessionIdOf(first.result));
  assert.equal(prompts(await fakeLog(harness)).length, 1);
});

test("a stored CLI session is not resumed over ACP: a fresh session starts and the transition is recorded", async (t) => {
  const harness = await makeAcpHarness(t);
  const legacy = { version: 1, sessionId: "123e4567-e89b-42d3-a456-426614174000", cwd: harness.cwd, vibeHome: harness.vibeHome };
  const { result } = await runAcp(harness, { sessionParams: legacy });
  assert.equal(result.errorMessage ?? null, null);
  assert.notEqual(sessionIdOf(result), legacy.sessionId);
  assert.equal(acpOf(result).legacySessionIgnored, true);
  assert.ok(!(await fakeLog(harness)).some((entry) => entry.ev === "rpc" && entry.method === "session/resume"));
});

test("empty session params are not mistaken for a CLI session", async (t) => {
  const harness = await makeAcpHarness(t);
  const { result, logs } = await runAcp(harness, { sessionParams: {} });
  assert.equal(result.errorMessage ?? null, null);
  assert.equal(acpOf(result).legacySessionIgnored, false);
  assert.ok(!logs.some((line) => line.includes("belongs to the CLI engine")));
});

test("the agent runs in the configured cwd, not in a workspace the host's context names", { skip: process.platform === "win32" }, async (t) => {
  const harness = await makeAcpHarness(t);
  const other = path.join(harness.root, "host-workspace");
  await fs.mkdir(other);
  const workspace = { cwd: other, source: "project_primary", strategy: "project_primary", workspaceId: "w1" };
  const { result } = await runAcp(harness, { context: { paperclipWorkspace: workspace, paperclipWorkspaces: [workspace] } });
  assert.equal(result.errorMessage ?? null, null, JSON.stringify(result));
  const [spawned] = spawns(await fakeLog(harness));
  assert.equal(await fs.realpath(String(spawned?.cwd)), await fs.realpath(harness.cwd));
  assert.equal(await fs.realpath(String(result.sessionParams?.cwd)), await fs.realpath(harness.cwd));
});

test("a mode that Vibe does not apply refuses setup before any prompt", async (t) => {
  const harness = await makeAcpHarness(t, { approvalPolicy: "ask" }, { FAKE_STALE_MODE: "1" });
  const { result } = await runAcp(harness);
  assert.equal(result.errorCode, "vibe_acp_setup_refused");
  assert.match(String(result.errorMessage), /mode=accept-edits instead of ask/);
  assert.equal(prompts(await fakeLog(harness)).length, 0);
});

test("Vibe's rejection text is redacted before it is cut for the report, so a credential at the cut is not halved", async (t) => {
  // The fake echoes the configured model in its rejection: its text is 33 characters of prefix, then the model, so the credential straddles the 200th character.
  const secret = "ZETA-s3cr3t-0123456789";
  const harness = await makeAcpHarness(t, { model: `${"m".repeat(160)}${secret}` }, { MY_API_TOKEN: secret });
  const { result, logs } = await runAcp(harness);
  assert.equal(result.errorCode, "vibe_acp_setup_refused");
  assert.match(String(result.errorMessage), /Vibe rejected model=/);
  for (const piece of [secret, "ZETA", "s3cr3t"]) {
    assert.ok(!String(result.errorMessage).includes(piece), `${piece} in the error message`);
    assert.ok(!logs.join("").includes(piece), `${piece} in the logs`);
    assert.ok(!JSON.stringify(result).includes(piece), `${piece} in the result`);
  }
});

test("a run that cannot start because of a managed environment key creates no state directory, home or skill link", async (t) => {
  const harness = await makeAcpHarness(t, { vibeHome: "" }, { PAPERCLIP_API_KEY: "x-managed-key-1234" });
  const { result, logs } = await runAcp(harness);
  assert.equal(result.errorCode, "vibe_adapter_setup_error");
  assert.match(String(result.errorMessage), /PAPERCLIP_API_KEY is managed by Paperclip/);
  assert.ok(!String(result.errorMessage).includes("x-managed-key-1234"));
  const created = await fs.readdir(path.join(harness.root, "paperclip"), { recursive: true }).catch(() => [] as string[]);
  assert.deepEqual(created, [], "nothing was created below the instance directory");
  assert.ok(!logs.join("").includes("Using dedicated Vibe home"));
  assert.equal((await fakeLog(harness)).length, 0, "no agent was started");
});

test("an agent command that cannot be found is a configuration failure before anything is created, as for the CLI engine", async (t) => {
  const harness = await makeAcpHarness(t, { vibeHome: "", acpCommand: "no-such-vibe-acp" });
  const { result, logs } = await runAcp(harness);
  assert.equal(result.errorCode, "vibe_adapter_setup_error");
  assert.equal(result.errorFamily, "configuration");
  assert.match(String(result.errorMessage), /no-such-vibe-acp/);
  const created = await fs.readdir(path.join(harness.root, "paperclip"), { recursive: true }).catch(() => [] as string[]);
  assert.deepEqual(created, [], "nothing was created below the instance directory");
  assert.ok(!logs.join("").includes("Using dedicated Vibe home"));
  // The agent's own PATH decides, as it does for the engine that starts it.
  const bin = path.join(harness.root, "bin");
  await fs.mkdir(bin);
  await fs.symlink(FAKE_ACP, path.join(bin, "configured-vibe-acp"));
  const configured = await makeAcpHarness(t, { acpCommand: "configured-vibe-acp" }, { PATH: `${bin}${path.delimiter}${process.env.PATH}` });
  assert.equal((await runAcp(configured)).result.errorMessage ?? null, null);
});

test("a rejected max_turns, an unknown model and a missing capability each refuse setup", async (t) => {
  for (const [env, overrides, message] of [
    [{ FAKE_REJECT_MAX_TURNS: "1" }, {}, /max_turns/],
    [{}, { model: "no-such-model" }, /no-such-model/],
    [{ FAKE_NO_RESUME_CAP: "1" }, {}, /session resume/],
  ] as const) {
    const harness = await makeAcpHarness(t, overrides, env);
    const { result } = await runAcp(harness);
    assert.equal(result.errorCode, "vibe_acp_setup_refused", String(message));
    assert.match(String(result.errorMessage), message);
    assert.equal(prompts(await fakeLog(harness)).length, 0);
  }
});

test("unsupported Vibe versions are refused", async (t) => {
  for (const version of ["3.2.7", "3.1.0", "3.3.0", "4.0.0"]) {
    const harness = await makeAcpHarness(t, {}, { FAKE_VERSION: version });
    const { result } = await runAcp(harness);
    assert.equal(result.errorCode, "vibe_acp_setup_refused", version);
    assert.equal(prompts(await fakeLog(harness)).length, 0);
  }
  const ok = await makeAcpHarness(t, {}, { FAKE_VERSION: "3.2.9" });
  assert.equal((await runAcp(ok)).result.errorMessage ?? null, null);
});

test("a policy change on the same session is applied before the next prompt, in both directions", async (t) => {
  const harness = await makeAcpHarness(t, { approvalPolicy: "auto-approve" });
  const first = await runAcp(harness, { runId: "run-1", marker: "WRITE" });
  assert.equal(first.result.errorMessage ?? null, null);
  await fs.rm(path.join(harness.cwd, "bash-ran.txt"));
  harness.config.approvalPolicy = "ask";
  const second = await runAcp(harness, { runId: "run-2", marker: "WRITE", sessionParams: first.result.sessionParams ?? null });
  assert.equal(sessionIdOf(second.result), sessionIdOf(first.result), "the session continues");
  assert.deepEqual(acpOf(second.result).applied, { mode: "ask", model: null, thinking: null, maxTurns: 30 });
  assert.equal(await fs.stat(path.join(harness.cwd, "bash-ran.txt")).then(() => true, () => false), false, "ask must not have run the write");
  const modes = prompts(await fakeLog(harness)).map((entry) => entry.mode);
  assert.deepEqual(modes, ["auto-approve", "ask"]);
});

test("settings the prototype cannot verify fail closed before Vibe starts", async (t) => {
  for (const [overrides, message] of [
    [{ approvalPolicy: "smart-approve" }, /smart-approve/],
    [{ maxPrice: 1 }, /maxPrice and maxTokens/],
    [{ maxTokens: 1000 }, /maxPrice and maxTokens/],
    [{ agent: "plan" }, /agent profile/],
    [{ acpCommand: "vibe-acp --x" }, /acpCommand/],
  ] as const) {
    const harness = await makeAcpHarness(t, overrides as Record<string, unknown>);
    const { result } = await runAcp(harness);
    assert.equal(result.errorCode, "vibe_adapter_setup_error", JSON.stringify(overrides));
    assert.match(String(result.errorMessage), message);
    assert.equal(spawns(await fakeLog(harness)).length, 0);
  }
});

test("env.VIBE_HOME is refused: the home is set by vibeHome", async (t) => {
  const harness = await makeAcpHarness(t, {}, { VIBE_HOME: "/elsewhere" });
  const { result } = await runAcp(harness);
  assert.equal(result.errorCode, "vibe_adapter_setup_error");
  assert.match(String(result.errorMessage), /vibeHome/);
});

test("run-scoped credentials differ per run, stay out of the fingerprint and never touch disk or this process", async (t) => {
  const harness = await makeAcpHarness(t, {}, { FAKE_STDERR_ECHO: "1" });
  const servers = (token: string) => [{ name: "paperclip", url: "http://127.0.0.1:9/mcp", token, connectionId: "c1" }];
  const before = { ...process.env };
  const first = await runAcp(harness, { runId: "run-1", authToken: "jwt-synthetic-AAAAAAAA", mcpServers: servers("mcp-synthetic-AAAAAAAA") });
  const second = await runAcp(harness, { runId: "run-2", authToken: "jwt-synthetic-BBBBBBBB", mcpServers: servers("mcp-synthetic-BBBBBBBB"), sessionParams: first.result.sessionParams ?? null });
  assert.equal(sessionIdOf(second.result), sessionIdOf(first.result), "token rotation keeps the session");
  const [one, two] = spawns(await fakeLog(harness));
  assert.notEqual(one?.paperclipApiKey, two?.paperclipApiKey);
  assert.notEqual((one?.mcpTokens as Record<string, string>).PAPERCLIP_MCP_TOKEN_0, (two?.mcpTokens as Record<string, string>).PAPERCLIP_MCP_TOKEN_0);
  assert.deepEqual(JSON.parse(String(one?.vibeMcpServers)), [{ name: "paperclip", transport: "streamable-http", url: "http://127.0.0.1:9/mcp", auth: { type: "static", api_key_env: "PAPERCLIP_MCP_TOKEN_0" } }]);
  assert.deepEqual((await fakeLog(harness)).filter((entry) => entry.ev === "rpc" && (entry.method === "session/new" || entry.method === "session/resume")).flatMap((entry) => (entry.params as { mcpServers: unknown[] }).mcpServers), [], "one delivery channel: no ACP mcpServers");
  for (const secret of ["mcp-synthetic-AAAAAAAA", "mcp-synthetic-BBBBBBBB", "jwt-synthetic-AAAAAAAA"]) {
    assert.deepEqual(await filesContaining(harness.root, secret), [], `${secret} on disk`);
    assert.ok(![...first.logs, ...second.logs].join("").includes(secret), `${secret} in logs`);
  }
  assert.deepEqual(Object.keys(process.env).filter((key) => key.startsWith("PAPERCLIP_MCP_TOKEN_")), []);
  assert.deepEqual({ ...process.env }, before);
});

test("credentials the user put in env are redacted from logs and the engine's stderr file, whatever the key is called", async (t) => {
  const extra = "db=postgres://user:urlpass-synthetic@db.local/app pw=pw-synthetic-9X auth=Basic c3ludGhldGlj-synthetic";
  const harness = await makeAcpHarness(t, {}, { FAKE_STDERR_ECHO: "1", FAKE_ECHO_EXTRA: extra, DATABASE_URL: "postgres://user:urlpass-synthetic@db.local/app", MY_PASSWD: "pw-synthetic-9X", AUTHORIZATION: "Basic c3ludGhldGlj-synthetic" });
  const { result, logs, metas } = await runAcp(harness, { runId: "run-redact" });
  assert.ok(metas.length > 0, "the engine reports the invocation");
  for (const secret of ["urlpass-synthetic", "pw-synthetic-9X", "c3ludGhldGlj-synthetic"]) {
    assert.ok(!logs.join("").includes(secret), `${secret} in logs`);
    assert.ok(!JSON.stringify(metas).includes(secret), `${secret} in the invocation metadata`);
    assert.ok(!JSON.stringify(result).includes(secret), `${secret} in the result`);
    assert.deepEqual(await filesContaining(path.join(harness.root, "paperclip"), secret), [], `${secret} on disk`);
  }
});

test("the agent's identity key, which the engine puts into its environment, is redacted like the run token", async (t) => {
  const harness = await makeAcpHarness(t, {}, { FAKE_STDERR_ECHO: "1" });
  const material = "identitySyntheticKeyMaterial0123456789";
  const privateKeyPem = `-----BEGIN PRIVATE KEY-----\n${material}\n-----END PRIVATE KEY-----\n`;
  const { result, logs, metas } = await runAcp(harness, { runId: "run-identity", marker: "LEAK", agentIdentity: { keyId: "key-1", publicKeyPem: "public", privateKeyPem } });
  assert.ok(metas.length > 0, "the engine reports the invocation");
  assert.ok(!logs.join("").includes(material), "in logs");
  assert.ok(!JSON.stringify(metas).includes(material), "in the invocation metadata");
  assert.ok(!JSON.stringify(result).includes(material), "in the result");
  assert.deepEqual(await filesContaining(path.join(harness.root, "paperclip"), material), [], "on disk");
});

test("an MCP server that leaves the run's list is not passed on, and Vibe's own config is not written", async (t) => {
  const harness = await makeAcpHarness(t);
  await fs.writeFile(path.join(harness.vibeHome, "config.toml"), "# user-owned\n");
  const first = await runAcp(harness, { runId: "run-1", mcpServers: [{ name: "paperclip", url: "http://127.0.0.1:9/mcp", token: "mcp-synthetic-AAAAAAAA", connectionId: "c1" }] });
  await runAcp(harness, { runId: "run-2", sessionParams: first.result.sessionParams ?? null });
  const [one, two] = spawns(await fakeLog(harness));
  assert.ok(one?.vibeMcpServers);
  assert.equal(two?.vibeMcpServers, null);
  assert.equal(await fs.readFile(path.join(harness.vibeHome, "config.toml"), "utf8"), "# user-owned\n");
  assert.deepEqual((await fs.readdir(harness.vibeHome)).filter((name) => name !== "skills").sort(), ["config.toml", "fake-sessions"]);
});

test("titles are disabled and tool filters travel in the launch environment only", async (t) => {
  const harness = await makeAcpHarness(t, { enabledTools: ["read_file"], disabledTools: ["bash"] });
  await runAcp(harness);
  const [spawned] = spawns(await fakeLog(harness));
  assert.deepEqual(spawned?.vibeEnv, { VIBE_SESSION_LOGGING__GENERATE_TITLES: "false", VIBE_ENABLED_TOOLS: '["read_file"]', VIBE_DISABLED_TOOLS: '["bash"]' });
});

test("the agent process gets no host Paperclip credentials", async (t) => {
  const hostBrokerToken = process.env.PAPERCLIP_GITHUB_BROKER_TOKEN;
  process.env.PAPERCLIP_GITHUB_BROKER_TOKEN = "host-broker-token";
  t.after(() => {
    if (hostBrokerToken === undefined) delete process.env.PAPERCLIP_GITHUB_BROKER_TOKEN;
    else process.env.PAPERCLIP_GITHUB_BROKER_TOKEN = hostBrokerToken;
  });
  const harness = await makeAcpHarness(t);
  await runAcp(harness);
  const [spawned] = spawns(await fakeLog(harness));
  assert.deepEqual(spawned?.hostLeak, []);
  assert.equal(await filesContaining(harness.root, "host-broker-token").then((files) => files.length), 0);
});

test("provider errors keep their structure: quota with reset, rate limit, configuration, credentials", async (t) => {
  const harness = await makeAcpHarness(t);
  const run = async (marker: string) => (await runAcp(harness, { marker })).result;
  const usage = await run("USAGE_LIMIT");
  assert.deepEqual([usage.errorCode, usage.errorFamily, usage.retryNotBefore], ["vibe_usage_limit", "provider_quota", "2027-01-01T00:00:00.000Z"]);
  const rate = await run("RATE_LIMIT");
  assert.deepEqual([rate.errorCode, rate.errorFamily, rate.retryNotBefore ?? null], ["vibe_rate_limited", "transient_upstream", null]);
  const config = await run("CONFIG_ERROR");
  assert.deepEqual([config.errorCode, config.errorFamily], ["vibe_config_error", "configuration"]);
  const auth = await run("AUTH_ERROR");
  assert.deepEqual([auth.errorCode, auth.errorFamily], ["vibe_auth_error", "configuration"]);
  for (const result of [usage, rate, config, auth]) assert.equal(result.usageComplete, false);
});

test("a login or allowance Vibe asks for when it opens the session is classified like the same error at the prompt", async (t) => {
  const harness = await makeAcpHarness(t);
  await fs.writeFile(path.join(harness.vibeHome, "fake-control.json"), JSON.stringify({ newError: "auth" }));
  const auth = (await runAcp(harness)).result;
  assert.deepEqual([auth.errorCode, auth.errorFamily], ["vibe_auth_error", "configuration"]);
  assert.match(String(auth.errorMessage), /Sign in to Mistral/);
  await fs.writeFile(path.join(harness.vibeHome, "fake-control.json"), JSON.stringify({ newError: "usage_limit" }));
  const usage = (await runAcp(harness)).result;
  assert.deepEqual([usage.errorCode, usage.errorFamily, usage.retryNotBefore], ["vibe_usage_limit", "provider_quota", "2027-01-01T00:00:00.000Z"]);
  assert.equal(prompts(await fakeLog(harness)).length, 0, "no prompt reached a session that was never opened");
  // Once Vibe opens the session the earlier refusal is not the run's outcome.
  await fs.writeFile(path.join(harness.vibeHome, "fake-control.json"), "{}");
  const opened = (await runAcp(harness)).result;
  assert.equal(opened.errorCode ?? null, null);
  assert.equal(opened.exitCode, 0);
});

test("a log sink that fails on the notice of a fresh session does not turn the retry into a setup error", async (t) => {
  const harness = await makeAcpHarness(t);
  const first = await runAcp(harness, { runId: "run-1" });
  await fs.rm(path.join(harness.vibeHome, "fake-sessions"), { recursive: true, force: true });
  const second = await runAcp(harness, {
    runId: "run-2",
    sessionParams: first.result.sessionParams ?? null,
    onLog: async (_stream, chunk) => {
      if (chunk.includes("starting a fresh session")) throw new Error("the host's log sink failed");
    },
  });
  assert.equal(second.result.errorMessage ?? null, null, JSON.stringify(second.result));
  assert.equal(second.result.exitCode, 0);
  assert.notEqual(sessionIdOf(second.result), sessionIdOf(first.result));
  assert.equal(acpOf(second.result).recoveredMissingSession, true);
});

test("a secret that is part of the reset time does not rewrite the time the host reads", async (t) => {
  const harness = await makeAcpHarness(t, {}, { API_TOKEN: "2027-01" });
  const { result } = await runAcp(harness, { marker: "USAGE_LIMIT" });
  assert.equal(result.errorCode, "vibe_usage_limit");
  assert.equal(result.retryNotBefore, "2027-01-01T00:00:00.000Z");
});

test("the result names the model that was applied, not the one the session was opened with", async (t) => {
  const harness = await makeAcpHarness(t, { model: "mistral-small" });
  const { result } = await runAcp(harness);
  assert.equal(result.errorMessage ?? null, null, JSON.stringify(result));
  assert.equal(acpOf(result).applied && (acpOf(result).applied as { model: string }).model, "mistral-small");
  assert.equal(result.model, "mistral-small");
});

test("usage is reported for runs with identical token counts, and cost is per run", async (t) => {
  const harness = await makeAcpHarness(t, {}, { FAKE_FIXED_TOKENS: "1" });
  const first = await runAcp(harness, { runId: "run-1" });
  const second = await runAcp(harness, { runId: "run-2", sessionParams: first.result.sessionParams ?? null });
  for (const { result } of [first, second]) {
    assert.deepEqual([result.usage?.inputTokens, result.usage?.outputTokens], [100, 20]);
    assert.equal(result.usageComplete, true);
  }
  assert.ok(Math.abs((second.result.costUsd ?? 0) - 0.0042) < 1e-9, `cost ${second.result.costUsd}`);
});

test("the turn limit is mapped from Vibe's stop reason", async (t) => {
  const harness = await makeAcpHarness(t, { maxTurns: 1 });
  const first = await runAcp(harness, { runId: "run-1" });
  const second = await runAcp(harness, { runId: "run-2", marker: "TURNS", sessionParams: first.result.sessionParams ?? null });
  assert.equal(second.result.errorCode, "vibe_turn_limit");
  assert.match(String(second.result.errorMessage), /turn limit \(1\)/);
});

test("one deadline covers startup and the turn, and the stopped run leaves no process behind", async (t) => {
  const harness = await makeAcpHarness(t, { timeoutSec: 4, graceSec: 1 }, { FAKE_SLOW_START_MS: "1500" });
  const started = Date.now();
  const { result } = await runAcp(harness, { marker: "HANG SPAWN" });
  const elapsed = Date.now() - started;
  assert.equal(result.timedOut, true);
  assert.equal(result.errorCode, "vibe_timeout");
  assert.ok(elapsed < 12_000, `elapsed ${elapsed}ms`);
  assert.equal(result.executionRecovery, undefined, "a forwarded prompt never authorizes replay");
  const grandchild = (await fakeLog(harness)).find((entry) => entry.ev === "grandchild");
  assert.ok(grandchild, "the fake leaves a grandchild");
  assert.equal(await pidAlive(grandchild.pid), false, "the grandchild is gone");
  const agentPid = spawns(await fakeLog(harness))[0]?.pid as number;
  assert.equal(await pidAlive(agentPid), false, "the agent process is gone");
});

test("cancellation during setup spawns no prompt and is safe to replay", async (t) => {
  const harness = await makeAcpHarness(t, {}, { FAKE_SLOW_START_MS: "3000" });
  const controller = new AbortController();
  setTimeout(() => controller.abort(), 700);
  const { result } = await runAcp(harness, { signal: controller.signal });
  assert.equal(result.errorCode, "cancelled");
  assert.equal(prompts(await fakeLog(harness)).length, 0);
  assert.equal(await pidAlive(spawns(await fakeLog(harness))[0]?.pid as number), false);
});

test("a run cancelled before it starts acknowledges the stop and spawns nothing", async (t) => {
  const harness = await makeAcpHarness(t);
  const controller = new AbortController();
  controller.abort();
  const { result } = await runAcp(harness, { signal: controller.signal });
  assert.equal(result.errorCode, "cancelled");
  assert.deepEqual(result.executionRecovery, { kind: "bootstrap", providerWorkStarted: false });
  assert.equal((result.resultJson as { executionCancellation: { state: string } }).executionCancellation.state, "acknowledged");
  assert.equal(spawns(await fakeLog(harness)).length, 0);
});

test("cancellation during a prompt stops it, reports no replay marker and keeps the session resumable", async (t) => {
  const harness = await makeAcpHarness(t, { graceSec: 2 });
  const controller = new AbortController();
  const waiting = runAcp(harness, { runId: "run-1", marker: "HANG", signal: controller.signal });
  for (let i = 0; i < 100 && prompts(await fakeLog(harness)).length === 0; i += 1) await new Promise((resolve) => setTimeout(resolve, 100));
  controller.abort();
  const { result } = await waiting;
  assert.equal(result.errorCode, "cancelled");
  assert.equal(result.executionRecovery, undefined);
  assert.equal(result.usageComplete, false, "a prompt that never answered has no complete usage");
  assert.equal(await pidAlive(spawns(await fakeLog(harness))[0]?.pid as number), false);
  const again = await runAcp(harness, { runId: "run-2", sessionParams: result.sessionParams ?? null });
  assert.equal(again.result.errorMessage ?? null, null);
});

test("the usage receipts the host reads for a cancelled run are incomplete, as its result is", async (t) => {
  const harness = await makeAcpHarness(t, { graceSec: 2 });
  const receipts: Array<{ complete: boolean }> = [];
  const controller = new AbortController();
  const waiting = runAcp(harness, { runId: "run-1", marker: "HANG", signal: controller.signal, extra: { onUsage: async (receipt: { complete: boolean }) => void receipts.push(receipt) } });
  for (let i = 0; i < 100 && prompts(await fakeLog(harness)).length === 0; i += 1) await new Promise((resolve) => setTimeout(resolve, 100));
  controller.abort();
  const { result } = await waiting;
  assert.equal(result.usageComplete, false);
  assert.ok(receipts.length > 0, "the engine reports usage while the turn runs");
  // A receipt that calls the usage of a stopped turn complete would be read as final, though a request may still be in flight.
  assert.deepEqual(receipts.filter((receipt) => receipt.complete), []);
});

test("a resume error that names the session but is not 'not found' keeps the session and sends no second prompt", async (t) => {
  const harness = await makeAcpHarness(t);
  const first = await runAcp(harness, { runId: "run-1" });
  await fs.writeFile(path.join(harness.vibeHome, "fake-control.json"), JSON.stringify({ resumeError: "invalid" }));
  const second = await runAcp(harness, { runId: "run-2", marker: "WRITE", sessionParams: first.result.sessionParams ?? null });
  assert.ok(second.result.errorCode, "the run fails");
  assert.equal(second.result.clearSession, false);
  assert.equal(sessionIdOf(second.result), sessionIdOf(first.result), "the old session is kept");
  assert.equal(acpOf(second.result).recoveredMissingSession, false);
  assert.equal(prompts(await fakeLog(harness)).length, 1, "no prompt reached any session on the second run");
  await assert.rejects(fs.stat(path.join(harness.cwd, "bash-ran.txt")), "no side effect");
});

test("switching from the CLI engine starts a fresh session even when the engine still has its own record", async (t) => {
  const harness = await makeAcpHarness(t, { promptTemplate: "" });
  const first = await runAcp(harness, { runId: "run-1" });
  const legacy = { version: 1, sessionId: "123e4567-e89b-42d3-a456-426614174000", cwd: harness.cwd, vibeHome: harness.vibeHome };
  const second = await runAcp(harness, { runId: "run-2", sessionParams: legacy, context: { paperclipSessionHandoffMarkdown: "HANDOFF-NOTE" } });
  assert.equal(second.result.errorMessage ?? null, null);
  assert.notEqual(sessionIdOf(second.result), sessionIdOf(first.result), "the stale ACP record is not reopened");
  assert.equal(acpOf(second.result).legacySessionIgnored, true);
  const log = await fakeLog(harness);
  assert.equal(prompts(log).length, 2);
  assert.match(String(prompts(log)[1]?.text), /HANDOFF-NOTE/);
  // The new session is the one later runs resume.
  const third = await runAcp(harness, { runId: "run-3", sessionParams: second.result.sessionParams ?? null });
  assert.equal(sessionIdOf(third.result), sessionIdOf(second.result));
});

test("a run without stored session params does not reopen the engine's own record of an earlier session", async (t) => {
  const harness = await makeAcpHarness(t, { promptTemplate: "" });
  const first = await runAcp(harness, { runId: "run-1" });
  // Paperclip reset the session, or cleared it after a failure: nothing is stored, but the engine still has its record.
  const second = await runAcp(harness, { runId: "run-2", sessionParams: null, context: { paperclipSessionHandoffMarkdown: "HANDOFF-NOTE" } });
  assert.equal(second.result.errorMessage ?? null, null, JSON.stringify(second.result));
  assert.notEqual(sessionIdOf(second.result), sessionIdOf(first.result), "the old session is not reopened");
  assert.equal(acpOf(second.result).legacySessionIgnored, false, "this is a reset, not an engine switch");
  const log = await fakeLog(harness);
  assert.equal(log.filter((entry) => entry.ev === "rpc" && entry.method === "session/resume").length, 0, "Vibe was never asked to resume");
  assert.match(String(prompts(log)[1]?.text), /HANDOFF-NOTE/);
  assert.doesNotMatch(String(prompts(log)[1]?.text), /Resume Delta/);
  const third = await runAcp(harness, { runId: "run-3", sessionParams: second.result.sessionParams ?? null });
  assert.equal(sessionIdOf(third.result), sessionIdOf(second.result), "later runs resume the new session");
});

test("a credential that also appears in the session identity does not corrupt the stored session", async (t) => {
  // The word is both a secret value and the name of the workspace directory.
  const harness = await makeAcpHarness(t, { promptTemplate: "" }, { DB_PASSWORD: "workspace" });
  const context = { paperclipWake: { reason: "issue_assigned", issue: { id: "i1", identifier: "T-1", title: "Title", status: "todo" }, commentIds: [], latestCommentId: null, comments: [], commentWindow: { requestedCount: 0, includedCount: 0, missingCount: 0 }, truncated: false, fallbackFetchNeeded: false } };
  const first = await runAcp(harness, { runId: "run-1", context });
  assert.equal(first.result.errorMessage ?? null, null, JSON.stringify(first.result));
  assert.equal(first.result.sessionParams?.cwd, harness.cwd, "the stored path is the real one");
  const second = await runAcp(harness, { runId: "run-2", sessionParams: first.result.sessionParams ?? null, context });
  assert.equal(sessionIdOf(second.result), sessionIdOf(first.result));
  assert.match(String(prompts(await fakeLog(harness))[1]?.text), /^## Paperclip Resume Delta/, "the stored session is still recognised as resumable");
});

test("the host is told the agent's process group, since the agent leads its own", { skip: process.platform === "win32" }, async (t) => {
  const harness = await makeAcpHarness(t);
  const spawned: Array<{ pid: number; processGroupId: number | null }> = [];
  const { result } = await runAcp(harness, { onSpawn: (_pid, meta) => void spawned.push(meta) });
  assert.equal(result.errorMessage ?? null, null);
  assert.ok(spawned.length > 0, "the engine reported the agent");
  for (const meta of spawned) assert.equal(meta.processGroupId, meta.pid);
});

test("redaction replaces overlapping, JSON-escaped and multi-line secrets whole", () => {
  const key = "-----BEGIN KEY-----\nMIIEvQIBADANBgkqhkiG9w0B\n-----END KEY-----";
  const redact = redactor(["abcdef", "abcdef123456", 'pa"ss\\word', key]);
  assert.equal(redact("x abcdef123456 y"), "x [redacted] y", "the longer secret goes whole, not leaving its tail");
  assert.equal(redact(JSON.stringify({ value: 'pa"ss\\word' })), JSON.stringify({ value: "[redacted]" }), "a log line carries the escaped form");
  assert.equal(redact(JSON.stringify({ text: key })), JSON.stringify({ text: "[redacted]" }));
  assert.equal(redact("MIIEvQIBADANBgkqhkiG9w0B"), "[redacted]", "a line of a multi-line secret is known on its own");
});

test("run credentials never reach the host's stderr, the result or the saved logs, even from a provider error", async (t) => {
  const harness = await makeAcpHarness(t, {}, { FAKE_STDERR_ECHO: "1" });
  const hostStderr: string[] = [];
  const write = process.stderr.write.bind(process.stderr);
  process.stderr.write = ((chunk: string | Uint8Array, ...rest: unknown[]) => {
    hostStderr.push(String(chunk));
    return (write as (...args: unknown[]) => boolean)(chunk, ...rest);
  }) as typeof process.stderr.write;
  t.after(() => {
    process.stderr.write = write;
  });
  const mcp = "mcp-synthetic-LEAKTOKEN1";
  const jwt = "jwt-synthetic-LEAKTOKEN2";
  const { result, logs } = await runAcp(harness, { marker: "LEAK", authToken: jwt, mcpServers: [{ name: "paperclip", url: "http://127.0.0.1:9/mcp", token: mcp, connectionId: "c1" }] });
  process.stderr.write = write;
  for (const secret of [mcp, jwt]) {
    assert.ok(!hostStderr.join("").includes(secret), `${secret} on the host's stderr`);
    assert.ok(!logs.join("").includes(secret), `${secret} in the logs`);
    assert.ok(!JSON.stringify(result).includes(secret), `${secret} in the result`);
    assert.deepEqual(await filesContaining(path.join(harness.root, "paperclip"), secret), [], `${secret} on disk`);
  }
  assert.equal(result.errorCode, "vibe_config_error");
});

test("a prompt result without token counts is reported as incomplete usage", async (t) => {
  const harness = await makeAcpHarness(t);
  await fs.writeFile(path.join(harness.vibeHome, "fake-control.json"), JSON.stringify({ emptyUsage: true }));
  const { result } = await runAcp(harness);
  assert.equal(result.errorMessage ?? null, null);
  assert.equal(result.usageComplete, false);
  assert.equal(acpOf(result).usageComplete, false);
});

test("a skill-sync queue wait ends at the run's deadline", async (t) => {
  const harness = await makeAcpHarness(t, { timeoutSec: 1, graceSec: 0 });
  let release!: () => void;
  const held = new Promise<void>((resolve) => {
    release = resolve;
  });
  const holder = withSkillSyncLock(harness.vibeHome, () => held);
  t.after(async () => {
    release();
    await holder;
  });
  const started = Date.now();
  const { result } = await runAcp(harness);
  assert.equal(result.errorCode, "vibe_timeout");
  // The holder never lets go during the run, so a wait that ignored the deadline would not end at all; the bound only has to survive a loaded machine.
  assert.ok(Date.now() - started < 10_000, `ended after ${Date.now() - started} ms`);
  assert.equal((await fakeLog(harness)).filter((entry) => entry.ev === "spawn").length, 0);
});

test("an error that surfaces after the host cancelled a run that never started an agent is the cancellation, and replay stays safe", async (t) => {
  const harness = await makeAcpHarness(t);
  // Without an explicit home the run creates its dedicated one and says so in the log.
  delete harness.config.vibeHome;
  const controller = new AbortController();
  const { result } = await runAcp(harness, {
    signal: controller.signal,
    onLog: async (_stream, chunk) => {
      if (!chunk.includes("Using dedicated Vibe home")) return;
      controller.abort();
      throw new Error("the host's log sink failed");
    },
  });
  assert.equal(result.errorCode, "cancelled");
  assert.equal(result.errorFamily, null);
  assert.deepEqual(result.executionRecovery, { kind: "bootstrap", providerWorkStarted: false });
  assert.equal((result.resultJson as { executionCancellation?: { state?: string } }).executionCancellation?.state, "acknowledged");
  assert.equal(spawns(await fakeLog(harness)).length, 0);
});

test("an error that surfaces after the host cancelled a run whose agent had started is the cancellation, with no replay", async (t) => {
  const harness = await makeAcpHarness(t);
  const first = await runAcp(harness, { runId: "run-1" });
  await fs.rm(path.join(harness.vibeHome, "fake-sessions"), { recursive: true, force: true });
  const spawnedBefore = spawns(await fakeLog(harness)).length;
  const controller = new AbortController();
  const { result } = await runAcp(harness, {
    runId: "run-2",
    sessionParams: first.result.sessionParams ?? null,
    signal: controller.signal,
    // The missing session is noticed after the first agent ran; the log of the fresh start fails as the cancel arrives.
    onLog: async (_stream, chunk) => {
      if (!chunk.includes("starting a fresh session")) return;
      controller.abort();
      throw new Error("the host's log sink failed");
    },
  });
  assert.ok(spawns(await fakeLog(harness)).length > spawnedBefore, "an agent had started");
  assert.equal(result.errorCode, "cancelled");
  assert.equal(result.errorFamily, null);
  assert.equal(result.executionRecovery, undefined);
  assert.equal(result.clearSession, false);
  assert.equal(result.usageComplete, false, "an agent had started, so what it may have billed is not known to be none");
  assert.equal((result.resultJson as { executionCancellation?: { state?: string } }).executionCancellation?.state, "acknowledged");
  assert.equal(prompts(await fakeLog(harness)).length, 1, "no prompt reached the replacement session");
});

test("a credential the model spells out in two output pieces is redacted in the host log", async () => {
  const secret = "sk-split-credential-0123456789";
  const seen: string[] = [];
  const { log, flush } = redactedLog(async (_stream, chunk) => void seen.push(chunk), redactor([secret]));
  const delta = (text: string, channel = "output") => `${JSON.stringify({ type: "acpx.text_delta", text, channel })}\n`;
  await log("stdout", delta("the key is sk-split-cred"));
  await log("stdout", delta("ential-0123456789 and more"));
  await log("stdout", delta("thinking", "thought"));
  await log("stdout", "[paperclip] plain line\n");
  await log("stdout", delta("tail sk-split-"));
  await flush();
  const text = (line: string) => (line.startsWith("{") ? (JSON.parse(line) as { text: string }).text : line);
  const joined = seen.map(text).join("");
  const output = seen.filter((line) => line.includes('"channel":"output"')).map(text).join("");
  assert.ok(!joined.includes("sk-split-c"), joined);
  assert.match(output, /^the key is (?:\[redacted\]|\*\*\*REDACTED\*\*\*) and more.*tail sk-split-$/s, output);
  assert.ok(joined.includes("thinking") && joined.includes("[paperclip] plain line"));
});

test("log calls that overlap are written in the order they were made", async () => {
  const seen: string[] = [];
  let calls = 0;
  // The first write is the slow one: a second call that does not wait for it would be written first.
  const { log, flush } = redactedLog(async (_stream, chunk) => {
    await new Promise((resolve) => setTimeout(resolve, calls++ === 0 ? 30 : 1));
    seen.push(chunk);
  }, redactor([]));
  const delta = (text: string) => `${JSON.stringify({ type: "acpx.text_delta", text, channel: "output" })}\n`;
  const first = "a".repeat(1500);
  const second = "b".repeat(1500);
  await Promise.all([log("stdout", delta(first)), log("stdout", delta(second))]);
  await flush();
  assert.equal(seen.map((line) => (JSON.parse(line) as { text: string }).text).join(""), first + second);
  // A sink that fails once does not stop the calls behind it.
  let failures = 1;
  const flaky = redactedLog(async () => {
    if (failures-- > 0) throw new Error("sink down");
  }, redactor([]));
  await assert.rejects(flaky.log("stderr", "one\n"), /sink down/);
  await flaky.log("stderr", "two\n");
});

test("a credential the model spells out around a status line is still redacted in the host log", async () => {
  const secret = "sk-split-credential-0123456789";
  const seen: string[] = [];
  const { log, flush } = redactedLog(async (_stream, chunk) => void seen.push(chunk), redactor([secret]));
  const delta = (text: string) => `${JSON.stringify({ type: "acpx.text_delta", text, channel: "output" })}\n`;
  await log("stdout", delta("the key is sk-split-cred"));
  await log("stdout", `${JSON.stringify({ type: "acpx.status", text: "usage", used: 10, size: 100 })}\n`);
  await log("stdout", delta("ential-0123456789 and more"));
  await flush();
  const joined = seen.map((line) => (line.startsWith('{"type":"acpx.text_delta"') ? (JSON.parse(line) as { text: string }).text : line)).join("");
  assert.ok(!joined.includes("sk-split-c"), joined);
  assert.ok(!joined.includes("ential-0123456789"), joined);
  assert.match(joined, /the key is (?:\[redacted\]|\*\*\*REDACTED\*\*\*) and more/);
  assert.ok(seen.some((line) => line.includes('"acpx.status"')), "the status line itself is still written");
});

test("a URL password is redacted as the URL writes it, percent-encoded or not, and a malformed escape does not hide it", () => {
  const env = { DATABASE_URL: "postgres://user:p%40ssw0rd%21x@db.local/app", CACHE_URL: "redis://:100%sure-secret@cache.local:6379", PLAIN_URL: "postgres://u:plainpass1@h/db" };
  const redact = redactor(secretValues([], { env }));
  const out = redact(`${env.DATABASE_URL} ${env.CACHE_URL} ${env.PLAIN_URL} and decoded p@ssw0rd!x`);
  for (const secret of ["p%40ssw0rd%21x", "100%sure-secret", "plainpass1", "p@ssw0rd!x"]) assert.ok(!out.includes(secret), `${secret} in ${out}`);
});

test("a host context that cannot be read is a failed run, not a rejection", async (t) => {
  const harness = await makeAcpHarness(t);
  // The exporter credentials are read before anything else: a malformed launch must still end as a result.
  const { result } = await runAcp(harness, { extra: { observability: {} } });
  assert.equal(result.errorCode, "vibe_adapter_setup_error");
  assert.equal(result.errorFamily, "configuration");
  assert.equal(result.exitCode, null);
  assert.deepEqual(spawns(await fakeLog(harness)), [], "nothing was started");
});

test("the run-scoped tool token the host hands over is a known credential", () => {
  const token = "runtime-tools-bearer-0123456789";
  const known = hostSecrets({ runtimeTools: { bearerToken: token } } as never);
  assert.ok(known.includes(token));
  assert.equal(redactor(known)(`Authorization seen: ${token} end`).includes(token), false);
});

test("the password of a proxy the agent inherits from the server's environment is a known credential", () => {
  const password = "proxy-pw-0123456789";
  // The engine matches the names without regard to case; a proxy without a password and other variables name no credential.
  const env = { https_proxy: `http://user:${password}@proxy.local:3128`, NO_PROXY: "localhost", HTTP_PROXY: "http://proxy.local:3128", UNRELATED_URL: "http://u:other-pw-0123456789@h" };
  const known = hostSecrets({} as never, env);
  assert.deepEqual(known, [password]);
  const message = `ProxyError: cannot connect to http://user:${password}@proxy.local:3128`;
  assert.equal(redactor(known)(message).includes(password), false);
  assert.deepEqual(hostSecrets({} as never, {}), []);
});

test("a setup failure after the config is read keeps the config's secrets out of its message", async (t) => {
  const harness = await makeAcpHarness(t, { cwd: "/proc/nope/hunter2hunter2" }, { DB_URL: "postgres://user:hunter2hunter2@db.local/app" });
  const { result } = await runAcp(harness);
  assert.ok(result.errorMessage, "the run fails in setup");
  assert.ok(!JSON.stringify(result).includes("hunter2hunter2"), JSON.stringify(result));
});

test("a credential is redacted at every split point, also behind a key= prefix that patterns would mask", async () => {
  const secret = "abcdef123456789xyz";
  const text = `token=${secret}`;
  for (let at = 1; at < text.length; at += 1) {
    const seen: string[] = [];
    const { log, flush } = redactedLog(async (_stream, chunk) => void seen.push(chunk), redactor([secret]));
    const delta = (part: string) => `${JSON.stringify({ type: "acpx.text_delta", text: part, channel: "output" })}\n`;
    await log("stdout", delta(text.slice(0, at)));
    await log("stdout", delta(text.slice(at)));
    await flush();
    const joined = seen.map((line) => (JSON.parse(line) as { text: string }).text).join("");
    for (let n = 6; n <= secret.length; n += 1) {
      for (let i = 0; i + n <= secret.length; i += 1) assert.ok(!joined.includes(secret.slice(i, i + n)), `split ${at}: ${JSON.stringify(joined)}`);
    }
  }
});

test("a token that only the patterns recognize is not cut into pieces that none of them recognizes", async () => {
  const token = `ghp_${"abcdefghijklmnopqrstuvwxyz0123456789"}`;
  const delta = (text: string) => `${JSON.stringify({ type: "acpx.text_delta", text, channel: "output" })}\n`;
  const written = async (...pieces: string[]) => {
    const seen: string[] = [];
    const { log, flush } = redactedLog(async (_stream, chunk) => void seen.push(chunk), redactor(["paperclip-run-jwt-1234567"]));
    for (const piece of pieces) await log("stdout", delta(piece));
    await flush();
    return seen.map((line) => (JSON.parse(line) as { text: string }).text).join("");
  };
  // One piece, with the cut that holds back a known credential's length falling anywhere inside the token.
  for (const lead of [0, 5, 10, 18, 30]) {
    const out = await written(`${"x".repeat(lead)} the token is ${token}`);
    for (const part of [token.slice(4, 16), token.slice(-12)]) assert.ok(!out.includes(part), `lead ${lead}: ${out}`);
  }
  // Two pieces, and a header whose value comes after a space.
  for (let at = 1; at < token.length; at += 3) {
    const out = await written(`here ${token.slice(0, at)}`, `${token.slice(at)} and more words after it`);
    for (const part of [token.slice(4, 16), token.slice(-12)]) assert.ok(!out.includes(part), `split ${at}: ${out}`);
  }
  const header = await written("curl -H 'Authorization: Bearer abc", "def123456789' https://example.test and a long enough tail of text");
  assert.ok(!header.includes("abcdef123456789") && !header.includes("def123456789"), header);
  assert.match(header, /and a long enough tail of text/, "the text around the token is still written");
});

test("redaction keeps a serialized log line parseable when a pattern's value ends at an escaped quote", async () => {
  const seen: string[] = [];
  const { log } = redactedLog(async (_stream, chunk) => void seen.push(chunk), redactor(["paperclip-run-jwt-1234567"]));
  const text = 'curl -H "Authorization: Bearer abc123def" https://example.test';
  await log("stdout", `${JSON.stringify({ type: "acpx.tool_call", name: "bash", text })}\n`);
  await log("stdout", `${JSON.stringify({ type: "acpx.status", text: 'export API_KEY="abc123def456" && run' })}\n`);
  assert.equal(seen.length, 2);
  for (const line of seen) {
    const parsed = JSON.parse(line) as { text: string };
    assert.ok(!parsed.text.includes("abc123def"), line);
    assert.ok(line.endsWith("\n"));
  }
  assert.match((JSON.parse(seen[0]!) as { text: string }).text, /^curl -H "Authorization: Bearer \*\*\*REDACTED\*\*\*" https:\/\/example\.test$/);
});

test("a secret-named field is still masked when a pattern's value ends at an escaped quote in the same line", () => {
  const redact = redactor([]);
  const input = { password: "opaque-value-1", token: "opaque-value-2", command: 'curl -H "Authorization: Bearer abc123def"', nested: { api_key: "opaque-value-3", note: "plain" } };
  const line = redactLine(`${JSON.stringify({ type: "acpx.tool_call", name: "bash", input })}\n`, redact);
  assert.ok(line.endsWith("\n"));
  const parsed = JSON.parse(line) as { type: string; input: typeof input };
  assert.equal(parsed.type, "acpx.tool_call");
  for (const leaked of ["opaque-value-1", "opaque-value-2", "opaque-value-3", "abc123def"]) assert.ok(!line.includes(leaked), leaked);
  assert.equal(parsed.input.nested.note, "plain", "values under other keys are kept");
  assert.match(parsed.input.command, /^curl -H "Authorization: Bearer \*\*\*REDACTED\*\*\*"$/);
});

test("a token masked whole at the end of a message does not swallow the first word of the next one", async () => {
  const seen: string[] = [];
  const { log, flush } = redactedLog(async (_stream, chunk) => void seen.push(chunk), redactor([]));
  const delta = (text: string) => `${JSON.stringify({ type: "acpx.text_delta", text, channel: "output" })}\n`;
  // A run with no whitespace that is far longer than a cut may move back, so it is masked from its start.
  await log("stdout", delta(`${"intro ".repeat(1200)} ghp_${"A".repeat(36)}${"y".repeat(7000)}`));
  await log("stdout", `${JSON.stringify({ type: "acpx.tool_call", name: "bash", status: "pending" })}\n`);
  await log("stdout", delta("Hello world, the next message"));
  await flush();
  const joined = seen.filter((line) => line.startsWith('{"type":"acpx.text_delta"')).map((line) => (JSON.parse(line) as { text: string }).text).join("");
  assert.ok(!joined.includes("ghp_") && !joined.includes("yyyyyyyy"), "the token is not written");
  assert.ok(joined.endsWith("Hello world, the next message"), joined.slice(-60));
});

test("a configuration change and back does not bring back an older session than the one Paperclip stored", async (t) => {
  const harness = await makeAcpHarness(t, {}, { MARKER_ENV: "A" });
  const envOf = (value: string) => ({ ...(harness.config.env as Record<string, string>), MARKER_ENV: value });
  const first = await runAcp(harness, { runId: "run-1" });
  // Another configuration is another session (the engine's fingerprint covers the environment).
  const other = await runAcp({ ...harness, config: { ...harness.config, env: envOf("B") } }, { runId: "run-2", sessionParams: first.result.sessionParams ?? null });
  assert.notEqual(sessionIdOf(other.result), sessionIdOf(first.result));
  // Back to the first configuration, with the second one's session stored: the engine still holds its record of the first.
  const back = await runAcp(harness, { runId: "run-3", sessionParams: other.result.sessionParams ?? null });
  assert.equal(back.result.errorMessage ?? null, null, JSON.stringify(back.result));
  const entries = await fakeLog(harness);
  const reopened = entries.filter((entry) => entry.ev === "rpc" && /^session\/(resume|load)$/.test(String(entry.method)));
  assert.deepEqual(reopened.map((entry) => (entry.params as { sessionId: string }).sessionId), [], "no session is reopened");
  assert.notEqual(sessionIdOf(back.result), sessionIdOf(first.result));
  assert.notEqual(sessionIdOf(back.result), sessionIdOf(other.result));
  assert.equal(acpOf(back.result).recoveredMissingSession, false, "the stored session was not reported missing");
  assert.equal(prompts(entries).length, 3);
});

test("the invocation record and the log name this adapter and the deadline that really bounds the run", async (t) => {
  const harness = await makeAcpHarness(t, { timeoutSec: 90 });
  const { result, logs, metas } = await runAcp(harness);
  assert.equal(result.errorMessage ?? null, null, JSON.stringify(result));
  assert.equal((metas[0] as { adapterType?: string }).adapterType, "mistral_vibe_local");
  const timeoutLines = logs.filter((chunk) => chunk.includes("Adapter execution timeout"));
  assert.equal(timeoutLines.length, 1);
  assert.match(timeoutLines[0]!, /timeoutSec=90 /);
  assert.doesNotMatch(timeoutLines[0]!, /none/);
  assert.deepEqual((result.resultJson as { adapterExecutionTimeout: unknown }).adapterExecutionTimeout, { timeoutSec: 90, source: "configured" });
});

test("a stop that arrives while the first attempt is cleaned up is the run's result, not the engine's error", { skip: process.platform === "win32" }, async (t) => {
  const harness = await makeAcpHarness(t, { graceSec: 1 });
  const first = await runAcp(harness, { runId: "run-1" });
  // Vibe has lost the session, and its resume leaves a process in the agent's group that survives SIGTERM: the adapter stops it only after a grace period.
  await fs.rm(path.join(harness.vibeHome, "fake-sessions"), { recursive: true, force: true });
  await fs.writeFile(path.join(harness.vibeHome, "fake-control.json"), JSON.stringify({ resumeGrandchild: true }));
  const controller = new AbortController();
  const marker = `${harness.fakeLog}.term`;
  let watching = true;
  const watcher = (async () => {
    while (watching && !(await fs.stat(marker).then(() => true, () => false))) await new Promise((resolve) => setTimeout(resolve, 10));
    // The adapter has signalled the leftover group: the engine has returned and the first attempt is being cleaned up.
    controller.abort();
  })();
  const second = await runAcp(harness, { runId: "run-2", sessionParams: first.result.sessionParams ?? null, signal: controller.signal });
  watching = false;
  await watcher;
  assert.equal(second.result.errorCode, "cancelled", JSON.stringify(second.result));
  // The engine finished that attempt without seeing the stop, so the adapter acknowledges it: the agent and its leftovers are gone.
  assert.equal((second.result.resultJson as { executionCancellation?: { state: string } }).executionCancellation?.state, "acknowledged", JSON.stringify(second.result.resultJson));
  assert.equal(prompts(await fakeLog(harness)).length, 1, "no retry and no prompt");
  assert.deepEqual(acpOf(second.result).leftoverProcessGroups, { found: 1, forced: 1, survivors: 0 }, "the stubborn leftover was stopped");
});

test("a token with no safe cut is masked whole, with its continuation, on stdout", async () => {
  const seen: string[] = [];
  const { log, flush } = redactedLog(async (_stream, chunk) => void seen.push(chunk), redactor(["paperclip-run-jwt-1234567"]));
  const delta = (text: string) => `${JSON.stringify({ type: "acpx.text_delta", text, channel: "output" })}\n`;
  await log("stdout", delta("x".repeat(4200) + "=ghp_abcdefghijklmnopqrstuvwxyz0123456789"));
  await log("stdout", delta("MORETOKEN more words"));
  await flush();
  const joined = seen.map((line) => (JSON.parse(line) as { text: string }).text).join("");
  for (const part of ["ghp_", "abcdefghijkl", "mnopqrstuvwxyz", "0123456789", "MORETOKEN"]) assert.ok(!joined.includes(part), `${part}: ${joined.slice(-80)}`);
  assert.ok(joined.endsWith(" more words"), joined.slice(-40));
});

test("pending credential text survives unrelated log lines and the other channel", async () => {
  const secret = "abcdef123456789xyz";
  for (const prefix of ["", "token="]) {
    const seen: string[] = [];
    const { log, flush } = redactedLog(async (_stream, chunk) => void seen.push(chunk), redactor([secret]));
    const delta = (text: string, channel = "output") => `${JSON.stringify({ type: "acpx.text_delta", text, channel })}\n`;
    await log("stdout", delta(`${prefix}abcdef123`));
    await log("stderr", "warning\n");
    await log("stdout", delta("thinking", "thought"));
    await log("stdout", `${JSON.stringify({ type: "acpx.tool_call", title: "t" })}\n`);
    await log("stdout", delta("456789xyz"));
    await flush();
    const joined = seen.map((line) => (line.startsWith('{"type":"acpx.text_delta"') ? (JSON.parse(line) as { text: string }).text : line)).join("");
    assert.ok(!joined.includes("456789xyz") && !joined.includes("abcdef123"), `${JSON.stringify(prefix)}: ${joined}`);
  }
});

test("text held on one channel is written before the other channel's text that follows it", async () => {
  const seen: string[] = [];
  const { log, flush } = redactedLog(async (_stream, chunk) => void seen.push(chunk), redactor(["sk-split-credential-0123456789"]));
  const delta = (text: string, channel: string) => `${JSON.stringify({ type: "acpx.text_delta", text, channel })}\n`;
  for (let i = 0; i < 30; i += 1) await log("stdout", delta(`T${i} `.padEnd(100, "t"), "thought"));
  for (let i = 0; i < 30; i += 1) await log("stdout", delta(`O${i} `.padEnd(100, "o"), "output"));
  await log("stdout", `${JSON.stringify({ type: "acpx.result", summary: "done" })}\n`);
  await flush();
  const channels = seen.filter((line) => line.startsWith('{"type":"acpx.text_delta"')).map((line) => (JSON.parse(line) as { channel: string }).channel);
  const firstOutput = channels.indexOf("output");
  assert.ok(firstOutput > 0 && !channels.slice(firstOutput).includes("thought"), `the thought ends before the answer starts: ${channels.join(",")}`);
  const thought = seen.filter((line) => line.includes('"channel":"thought"')).map((line) => (JSON.parse(line) as { text: string }).text).join("");
  assert.equal(thought, Array.from({ length: 30 }, (_, i) => `T${i} `.padEnd(100, "t")).join(""), "nothing of the thought is lost or reordered");
});

test("a credential cut between a held thought and the answer is still redacted", async () => {
  const secret = "abcdef123456789xyz";
  const seen: string[] = [];
  const { log, flush } = redactedLog(async (_stream, chunk) => void seen.push(chunk), redactor([secret]));
  const delta = (text: string, channel: string) => `${JSON.stringify({ type: "acpx.text_delta", text, channel })}\n`;
  await log("stdout", delta("thinking about abcdef123", "thought"));
  await log("stdout", delta("answer", "output"));
  await log("stdout", delta("456789xyz done", "thought"));
  await flush();
  const joined = seen.map((line) => (JSON.parse(line) as { text: string }).text).join("");
  assert.ok(!joined.includes("456789xyz") && !joined.includes("abcdef123"), joined);
});

test("one line of a multi-line JSON credential is redacted inside a JSON log line", () => {
  const secret = '{\n  "type": "service_account",\n  "private_key_id": "abcd1234efgh5678",\n  "client_email": "svc@proj.example"\n}';
  const redact = redactor([secret]);
  const line = `${JSON.stringify({ type: "acpx.tool_result", name: "bash", content: 'cat creds.json\n  "private_key_id": "abcd1234efgh5678",\n' })}\n`;
  const out = redactLine(line, redact);
  assert.ok(!out.includes("abcd1234efgh5678"), out);
  assert.doesNotThrow(() => JSON.parse(out));
});

test("a secret that is also a word in the adapter type does not rename the adapter in the invocation record", async (t) => {
  const harness = await makeAcpHarness(t, {}, { SOME_SECRET_TOKEN: "vibe" });
  const { result, metas } = await runAcp(harness);
  assert.equal(result.errorMessage ?? null, null);
  assert.ok(metas.length > 0);
  for (const meta of metas) assert.equal((meta as { adapterType: string }).adapterType, "mistral_vibe_local");
});

test("a short URL password is redacted too", () => {
  const redact = redactor(secretValues([], { env: { DATABASE_URL: "postgres://user:abc12@localhost/db" } }));
  assert.ok(!redact("password was abc12").includes("abc12"));
});

test("model text before a tool call or a result is written before it, not after the run", async () => {
  // A run token is hundreds of characters long, and that is how much of each output channel is held back.
  const secret = `eyJ${"a".repeat(400)}`;
  const seen: string[] = [];
  const { log, flush } = redactedLog(async (_stream, chunk) => void seen.push(chunk), redactor([secret]));
  const delta = (text: string) => `${JSON.stringify({ type: "acpx.text_delta", text, channel: "output" })}\n`;
  await log("stdout", delta("I'll check the file first."));
  await log("stdout", `${JSON.stringify({ type: "acpx.tool_call", name: "bash", status: "completed", text: "ls" })}\n`);
  await log("stdout", delta("Done: the file exists."));
  await log("stdout", `${JSON.stringify({ type: "acpx.result", summary: "end_turn" })}\n`);
  await flush();
  const order = seen.map((line) => {
    const entry = JSON.parse(line) as { type: string; text: string };
    return entry.type === "acpx.text_delta" ? entry.text : entry.type;
  });
  assert.deepEqual(order, ["I'll check the file first.", "acpx.tool_call", "Done: the file exists.", "acpx.result"]);
});

test("the start of a credential stays held across a tool call and is still redacted when the rest follows", async () => {
  const secret = "sk-split-credential-0123456789";
  const seen: string[] = [];
  const { log, flush } = redactedLog(async (_stream, chunk) => void seen.push(chunk), redactor([secret]));
  const delta = (text: string) => `${JSON.stringify({ type: "acpx.text_delta", text, channel: "output" })}\n`;
  await log("stdout", delta("the key is sk-split-cred"));
  await log("stdout", `${JSON.stringify({ type: "acpx.tool_call", name: "bash" })}\n`);
  await log("stdout", delta("ential-0123456789 and more"));
  await flush();
  const joined = seen.filter((line) => line.startsWith('{"type":"acpx.text_delta"')).map((line) => (JSON.parse(line) as { text: string }).text).join("");
  assert.ok(!joined.includes("sk-split-c") && !joined.includes("ential-0123456789"), joined);
  assert.match(joined, /^the key is (?:\[redacted\]|\*\*\*REDACTED\*\*\*) and more$/);
  assert.ok(seen.findIndex((line) => line.includes("the key is ")) < seen.findIndex((line) => line.includes("acpx.tool_call")), "the text before the tool call is written first");
});

test("a credential with whitespace in it is not left half visible when a token run is masked", async () => {
  const secret = "mTocOO\\ft9uOqH RFBIML vR\\g5V:";
  const seen: string[] = [];
  const { log, flush } = redactedLog(async (_stream, chunk) => void seen.push(chunk), redactor([secret]));
  for (const piece of ["token=m", "TocOO\\ft9uOqH RF", "BIML", " vR\\", "g5V:\n mT", "ocOO\\ft9u", "OqH RFBI", "ML vR", "\\g5V:token="]) {
    await log("stdout", `${JSON.stringify({ type: "acpx.text_delta", text: piece, channel: "output" })}\n`);
  }
  await flush();
  const joined = seen.map((line) => (JSON.parse(line) as { text: string }).text).join("");
  for (const part of ["RFBIML", "vR\\g5V", "ocOO", "OqH"]) assert.ok(!joined.includes(part), `${part}: ${JSON.stringify(joined)}`);
});

test("a short secret that is also a word in a log line's type or in the result's codes does not rewrite them", async (t) => {
  const redact = redactor(secretValues([], { env: { DB_PASSWORD: "tool", API_TOKEN: "mistral" } }));
  const line = redactLine(`${JSON.stringify({ type: "acpx.tool_call", name: "bash", text: "run tool now" })}\n`, redact);
  assert.deepEqual(JSON.parse(line), { type: "acpx.tool_call", name: "bash", text: "run [redacted] now" });
  assert.ok(line.endsWith("\n"));
  const harness = await makeAcpHarness(t, {}, { API_TOKEN: "mistral" });
  const { result } = await runAcp(harness);
  assert.equal(result.errorMessage ?? null, null, JSON.stringify(result));
  assert.equal(result.provider, "mistral");
  assert.equal(result.biller, "mistral");
});

test("a secret that is also a word in the stop acknowledgement or the model name does not rewrite what the host reads", { skip: process.platform === "win32" }, async (t) => {
  const harness = await makeAcpHarness(t, { graceSec: 2, model: "mistral-large" }, { API_TOKEN: "mistral", STATE_TOKEN: "acknowledged" });
  const controller = new AbortController();
  const waiting = runAcp(harness, { runId: "run-1", marker: "HANG", signal: controller.signal });
  for (let i = 0; i < 100 && prompts(await fakeLog(harness)).length === 0; i += 1) await new Promise((resolve) => setTimeout(resolve, 100));
  controller.abort();
  const { result } = await waiting;
  assert.equal(result.errorCode, "cancelled");
  const acknowledgement = (result.resultJson as { executionCancellation?: { state?: string; acknowledgedAt?: string } }).executionCancellation;
  assert.equal(acknowledgement?.state, "acknowledged");
  assert.ok(!Number.isNaN(Date.parse(String(acknowledgement?.acknowledgedAt))), "the acknowledgement time is still a time");
  assert.equal(result.model, "mistral-large");
});

test("a pattern-recognized token is not split by a pending credential prefix when a tool call releases held text", async () => {
  const known = "ijklmnopqrstuvwxyz0123456789secretLongCredential12345678901234567890123456789";
  const token = "ghp_abcdefghijklmnopqrstuvwxyz0123456789";
  for (const continuation of [null, "tail more"]) {
    const seen: string[] = [];
    const { log, flush } = redactedLog(async (_stream, chunk) => void seen.push(chunk), redactor([known]));
    const delta = (text: string) => `${JSON.stringify({ type: "acpx.text_delta", text, channel: "output" })}\n`;
    await log("stdout", delta(token));
    await log("stdout", `${JSON.stringify({ type: "acpx.tool_call", title: "t" })}\n`);
    if (continuation) await log("stdout", delta(continuation));
    await flush();
    const joined = seen.filter((line) => line.startsWith('{"type":"acpx.text_delta"')).map((line) => (JSON.parse(line) as { text: string }).text).join("");
    for (const part of ["ghp_abcdefgh", "ijklmnopqrstuvwxyz", "abcdefghijkl", "0123456789"]) assert.ok(!joined.includes(part), `${part}: ${joined}`);
  }
});

/** Streams `text` through the log redaction in small pieces, as the engine writes model output, and returns what was written. */
async function streamed(text: string, secrets: string[], piece = 3): Promise<string> {
  const seen: string[] = [];
  const { log, flush } = redactedLog(async (_stream, chunk) => void seen.push(chunk), redactor(secrets));
  for (let i = 0; i < text.length; i += piece) {
    await log("stdout", `${JSON.stringify({ type: "acpx.text_delta", text: text.slice(i, i + piece), channel: "output" })}\n`);
  }
  await flush();
  return seen.map((line) => (JSON.parse(line) as { text: string }).text).join("");
}

test("a credential that follows a keyword is not released when only the keyword was masked", async () => {
  const value = "n2L2NJ4m04qRGjZfWCT355fVrHvHx8zR";
  const lead = "The model streams a long answer before it runs the request. ".repeat(24);
  const trail = " and keeps talking for a good while afterwards so that the held window moves well past it. ".repeat(6);
  const shapes = [
    `curl -H "Authorization: Bearer ${value}" https://example.test`,
    `Authorization: Bearer ${value}`,
    `mysql --password ${value} -h db`,
    `tool --api-key ${value} run`,
    `{"password": "${value}"}`,
  ];
  for (const shape of shapes) {
    // The run token sets how much each channel holds; the stream is far longer than that.
    for (const piece of [2, 5]) {
      const out = await streamed(`${lead}${shape}${trail}`, [`eyJ${"a".repeat(300)}`], piece);
      assert.ok(!out.includes(value.slice(0, 12)), `${shape} (pieces of ${piece}): ${out.slice(lead.length - 20, lead.length + shape.length + 40)}`);
    }
  }
});

test("a token that only the shared patterns recognize is masked even when the run knows no credential at all", async () => {
  const token = "ghp_AbCdEfGhIjKlMnOpQrStUvWxYz0123456789";
  for (const piece of [1, 3, 8, 13]) {
    const out = await streamed(`Pushing with ${token} now`, [], piece);
    assert.ok(!out.includes("AbCdEfGhIjKl"), `pieces of ${piece}: ${out}`);
    assert.ok(out.startsWith("Pushing with ") && out.endsWith(" now"), out);
  }
});

test("stored ACP params without a session id do not let the engine reopen its own record", async (t) => {
  const harness = await makeAcpHarness(t);
  const first = await runAcp(harness, { runId: "run-1" });
  assert.equal(first.result.errorMessage ?? null, null, JSON.stringify(first.result));
  const { acpSessionId: _id, agentSessionId: _agent, ...withoutId } = first.result.sessionParams ?? {};
  assert.ok(withoutId.runtimeSessionName, "the params still name the engine's record");
  const second = await runAcp(harness, { runId: "run-2", sessionParams: withoutId });
  assert.equal(second.result.errorMessage ?? null, null, JSON.stringify(second.result));
  assert.notEqual(sessionIdOf(second.result), sessionIdOf(first.result), "a fresh session, not the record the engine still holds");
  const methods = (await fakeLog(harness)).filter((entry) => entry.ev === "rpc").map((entry) => String(entry.method));
  assert.equal(methods.filter((method) => method === "session/resume" || method === "session/load").length, 0, "nothing was reopened");
});

test("a known value that is also a pattern keyword does not expose the value after it", async () => {
  const cases: Array<[string, string, string]> = [
    ["password", "mysql --password samplePrivateValue999 -h db", "samplePrivateValue999"],
    ["Bearer", "Authorization: Bearer abcdefghijklmnop123456", "abcdefghijklmnop123456"],
  ];
  for (const [known, text, value] of cases) {
    for (const split of [false, true]) {
      const seen: string[] = [];
      const { log, flush } = redactedLog(async (_stream, chunk) => void seen.push(chunk), redactor([known]));
      const delta = (part: string) => `${JSON.stringify({ type: "acpx.text_delta", text: part, channel: "output" })}\n`;
      const at = text.indexOf(value) + 5;
      for (const part of split ? [text.slice(0, at), text.slice(at)] : [text]) await log("stdout", delta(part));
      await log("stdout", `${JSON.stringify({ type: "acpx.tool_call", name: "t" })}\n`);
      await flush();
      const joined = seen.filter((line) => line.startsWith('{"type":"acpx.text_delta"')).map((line) => (JSON.parse(line) as { text: string }).text).join("");
      assert.ok(!joined.includes(value.slice(5)) && !joined.includes(value.slice(0, 8)), `${known} split=${split}: ${joined}`);
    }
  }
  const redact = redactor(["password"]);
  assert.ok(!redact("mysql --password samplePrivateValue999 -h db").includes("samplePrivateValue999"));
});

test("a known credential that a pattern would cut short is replaced whole, in a tool log line and in split deltas", async () => {
  const secret = "sk-abcdefghijklmnop.privateSuffix987";
  const line = redactLine(JSON.stringify({ type: "acpx.tool_call", input: secret }), redactor([secret]));
  assert.ok(!line.includes("privateSuffix987") && !line.includes("sk-abcdefghijklmnop"), line);
  for (let at = 1; at < secret.length; at += 3) {
    const seen: string[] = [];
    const { log, flush } = redactedLog(async (_stream, chunk) => void seen.push(chunk), redactor([secret]));
    const delta = (part: string) => `${JSON.stringify({ type: "acpx.text_delta", text: part, channel: "output" })}\n`;
    await log("stdout", delta(secret.slice(0, at)));
    await log("stdout", delta(secret.slice(at)));
    await flush();
    const joined = seen.map((entry) => (JSON.parse(entry) as { text: string }).text).join("");
    assert.ok(!joined.includes("privateSuffix987") && !joined.includes("abcdefghijklmnop"), `split ${at}: ${joined}`);
  }
});

test("a known credential that a pattern stops at a hyphen or underscore is replaced whole, at every split", async () => {
  for (const secret of ["ghp_abcdefghijklmnop-privateSuffix", "sk_live_abcdefghijklmnop-privateSuffix", "sk-abcdefghijklmnop-privateSuffix"]) {
    const line = redactLine(JSON.stringify({ type: "acpx.tool_call", input: secret }), redactor([secret]));
    assert.ok(!line.includes("privateSuffix") && !line.includes("abcdefghijklmnop"), `${secret}: ${line}`);
    for (let at = 1; at < secret.length; at += 1) {
      const seen: string[] = [];
      const { log, flush } = redactedLog(async (_stream, chunk) => void seen.push(chunk), redactor([secret]));
      const delta = (part: string) => `${JSON.stringify({ type: "acpx.text_delta", text: part, channel: "output" })}\n`;
      await log("stdout", delta(secret.slice(0, at)));
      await log("stdout", delta(secret.slice(at)));
      await flush();
      const joined = seen.map((entry) => (JSON.parse(entry) as { text: string }).text).join("");
      assert.ok(!joined.includes("privateSuffix") && !joined.includes("abcdefghijklmnop"), `${secret} split ${at}: ${joined}`);
    }
  }
});

test("a vendor-shaped credential that ends in a keyword is replaced whole, at every split, and a following value stays masked", async () => {
  for (const word of ["token", "secret", "password", "Token", "credentials", "api_key", "apikey", "passwd"]) {
    const secret = `ghp_abcdefghijklmnop-privateSuffix-${word}`;
    const redact = redactor(secretValues([], { env: { API_TOKEN: secret } }));
    for (const text of [secret, `x ${secret}=followingValue1234567`, `${secret}: followingValue1234567`, `--${secret} followingValue1234567`, `mysql --${secret}=followingValue1234567`]) {
      const out = redact(text);
      assert.ok(!out.includes("privateSuffix") && !out.includes("abcdefghijklmnop"), `${word}: ${out}`);
    }
    for (const form of [`x ${secret}=followingValue1234567`, `--${secret} followingValue1234567`, `--${secret}=followingValue1234567`]) assert.ok(!redact(form).includes("followingValue1234567"), `${word}: ${redact(form)}`);
    const line = redactLine(JSON.stringify({ type: "acpx.tool_call", input: secret }), redact);
    assert.ok(!line.includes("privateSuffix") && !line.includes("abcdefghijklmnop"), line);
    for (let at = 1; at < secret.length; at += 1) {
      const seen: string[] = [];
      const { log, flush } = redactedLog(async (_stream, chunk) => void seen.push(chunk), redact);
      const delta = (part: string) => `${JSON.stringify({ type: "acpx.text_delta", text: part, channel: "output" })}\n`;
      await log("stdout", delta(secret.slice(0, at)));
      await log("stdout", delta(secret.slice(at)));
      await flush();
      const joined = seen.map((entry) => (JSON.parse(entry) as { text: string }).text).join("");
      assert.ok(!joined.includes("privateSuffix") && !joined.includes("abcdefghijklmnop"), `${word} split ${at}: ${joined}`);
    }
  }
});

test("another configured value that is part of the stand-in word does not expose a value after a credential that ends in a keyword", () => {
  const secret = "ghp_abcdefghijklmnop-privateSuffix-token";
  for (const other of ["mark", "zqmark", "zq0z", "mark0zq", "zqma", "rk0z", "ztok", "zqzt", "oken", "zq0zq", "zqmarkzq0zqmarkzqtoken", "dact", "redacted"]) {
    const redact = redactor(secretValues([], { env: { API_TOKEN: secret, DB_PASSWORD: other } }));
    for (const text of [`--${secret} followingValue1234567`, `--${secret}=followingValue1234567`, `x ${secret}=followingValue1234567`, secret]) {
      const out = redact(text);
      assert.ok(!out.includes("followingValue1234567") && !out.includes("privateSuffix") && !out.includes("abcdefghijklmnop"), `${other}: ${out}`);
    }
  }
});

test("known values that overlap in the text are replaced as one span, whichever starts first", async () => {
  const credential = "bcdefghijklmnop-token";
  const redact = redactor(secretValues([], { env: { API_TOKEN: credential, DB_PASSWORD: "abcd" } }));
  for (const text of ["--abcdefghijklmnop-token followingValue1234567", "x abcdefghijklmnop-token=followingValue1234567", "abcdefghijklmnop-token"]) {
    const out = redact(text);
    assert.ok(!out.includes("efghijklmnop") && !out.includes("followingValue1234567") && !out.includes("ghijkl"), `${text}: ${out}`);
  }
  // Plain values, the shorter one starting first, and three that chain.
  for (const known of [["abcd", "bcdefghijklmnop"], ["abcdefgh", "efghijklmnop"], ["abcd", "bcdefghijklmnop", "mnop"], ["abcdefgh", "efghijkl", "ijklmnop"]]) {
    const out = redactor(known)("abcdefghijklmnop and again abcdefghijklmnop");
    assert.equal(out, "[redacted] and again [redacted]", `${known.join("+")}: ${out}`);
  }
  // Streamed in pieces, split at every position.
  const secret = "abcdefghijklmnop";
  for (let at = 1; at < secret.length; at += 1) {
    const seen: string[] = [];
    const sink = redactedLog(async (_stream, chunk) => void seen.push(chunk), redactor(["abcd", "bcdefghijklmnop"]));
    const delta = (part: string) => `${JSON.stringify({ type: "acpx.text_delta", text: part, channel: "output" })}\n`;
    await sink.log("stdout", delta(secret.slice(0, at)));
    await sink.log("stdout", delta(secret.slice(at)));
    await sink.flush();
    const joined = seen.map((entry) => (JSON.parse(entry) as { text: string }).text).join("");
    assert.ok(!joined.includes("efgh") && !joined.includes("ijkl"), `split ${at}: ${joined}`);
  }
});

test("a known value that overlaps a keyword-like known value keeps the keyword's masking of what follows", async () => {
  for (const [known, text] of [
    [["abcdp", "password"], "--abcdpassword followingValue1234567"],
    [["abcdp", "password"], "abcdpassword=followingValue1234567"],
    [["abcdp", "password"], "x --password followingValue1234567 abcdp"],
    [["xtok", "token"], "--xtoken followingValue1234567"],
    [["abcdpa", "password"], "--abcdpassword followingValue1234567"],
  ] as const) {
    const out = redactor(known)(text);
    assert.ok(!out.includes("followingValue1234567") && !out.includes("assword") && !out.includes("abcd"), `${known.join("+")}: ${text} -> ${out}`);
  }
  // Streamed in pieces, split at every position: neither the suffix nor the next argument comes out.
  const text = "--abcdpassword followingValue1234567";
  for (let at = 1; at < text.length; at += 1) {
    const seen: string[] = [];
    const sink = redactedLog(async (_stream, chunk) => void seen.push(chunk), redactor(["abcdp", "password"]));
    const delta = (part: string) => `${JSON.stringify({ type: "acpx.text_delta", text: part, channel: "output" })}\n`;
    await sink.log("stdout", delta(text.slice(0, at)));
    await sink.log("stdout", delta(text.slice(at)));
    await sink.flush();
    const joined = seen.map((entry) => (JSON.parse(entry) as { text: string }).text).join("");
    assert.ok(!joined.includes("assword") && !joined.includes("followingValue1234567"), `split ${at}: ${joined}`);
  }
});

test("a known value that ends partway through a keyword keeps the keyword's masking of what follows", async () => {
  for (const [known, text] of [
    [["abcda", "access-t"], "--abcdaccess-token followingValue1234567"],
    [["abcda", "access-t"], "abcdaccess-token=followingValue1234567"],
    [["access-t"], "--access-token followingValue1234567"],
    [["abcdp", "pass"], "--abcdpassword followingValue1234567"],
    [["passwo", "swor"], "--password followingValue1234567"],
    [["passwo", "swor"], "password=followingValue1234567"],
    [["abcdpasswo", "swor"], "--abcdpassword followingValue1234567"],
  ] as const) {
    const out = redactor(known)(text);
    assert.ok(!out.includes("followingValue1234567") && !out.includes("abcd") && !out.includes("access-t"), `${known.join("+")}: ${text} -> ${out}`);
  }
  const text = "--abcdaccess-token followingValue1234567";
  for (let at = 1; at < text.length; at += 1) {
    const seen: string[] = [];
    const sink = redactedLog(async (_stream, chunk) => void seen.push(chunk), redactor(["abcda", "access-t"]));
    const delta = (part: string) => `${JSON.stringify({ type: "acpx.text_delta", text: part, channel: "output" })}\n`;
    await sink.log("stdout", delta(text.slice(0, at)));
    await sink.log("stdout", delta(text.slice(at)));
    await sink.flush();
    const joined = seen.map((entry) => (JSON.parse(entry) as { text: string }).text).join("");
    assert.ok(!joined.includes("followingValue1234567") && !joined.includes("abcd"), `split ${at}: ${joined}`);
  }
});

test("known values in any overlap never leave a character of themselves behind, and the keyword that ends one still masks the next argument", () => {
  // A seeded generator, so a failure repeats: credentials cut from one run of distinct capitals, some ending in a keyword.
  let state = 20260228;
  const next = (n: number) => {
    state = (state * 1103515245 + 12345) % 2147483648;
    return state % n;
  };
  const capitals = "BFGHIJKLMNOPQSUVWXYZ"; // none is a letter of the mask the patterns write (REDACTED)
  for (let round = 0; round < 1500; round += 1) {
    const from = next(6);
    const body = capitals.slice(from, from + 8 + next(10));
    const keyword = ["", "token", "password", "secret"][next(4)]!;
    const separator = ["=", " ", ": "][next(3)]!;
    const text = `${["", "--", "x "][next(3)]}${body}${keyword}${separator}zzfollow1234567`;
    const known = new Set<string>();
    for (let count = 1 + next(4); count > 0; count -= 1) {
      // Cut from the credential and its keyword together, so a value can end or start inside the keyword.
      const whole = body + keyword;
      const start = next(whole.length - 3);
      known.add(whole.slice(start, start + 4 + next(whole.length - start - 3)));
    }
    if (next(2) === 0 && keyword) known.add(keyword);
    const values = [...known].filter((value) => value.length >= 4);
    const out = redactor(values)(text);
    const covered = new Set<number>();
    for (const value of values) {
      for (let at = text.indexOf(value); at !== -1; at = text.indexOf(value, at + 1)) for (let i = at; i < at + value.length; i += 1) covered.add(i);
    }
    const left = [...covered].map((i) => text[i]!).filter((ch) => capitals.includes(ch) && out.includes(ch));
    const shown = `values ${JSON.stringify(values)} in ${JSON.stringify(text)} -> ${JSON.stringify(out)}`;
    assert.deepEqual(left, [], shown);
    // When a known value covers the keyword to its end, the argument after it is masked, as it is with no known value.
    const keywordEnd = text.indexOf(keyword, text.indexOf(body)) + keyword.length;
    if (keyword && separator === "=" && covered.has(keywordEnd - 1)) assert.ok(!out.includes("zzfollow1234567"), shown);
  }
});

test("keyword-like known values are still replaced after the patterns", () => {
  for (const [known, text, value] of [["Bearer", "Authorization: Bearer abcdefghijklmnop123456", "abcdefghijklmnop123456"], ["pass", "mysql --password samplePrivateValue999", "samplePrivateValue999"], ["password", "mysql --password samplePrivateValue999", "samplePrivateValue999"]] as const) {
    assert.ok(!redactor([known])(text).includes(value), known);
  }
});

test("a known value that is part of a longer keyword-like known value does not leave the rest of it behind", () => {
  for (const [known, text] of [
    [["hunter2", "hunter2-prod-token"], "password: hunter2-prod-token end"],
    [["hunter2", "hunter2-prod-token"], "hunter2-prod-token end"],
    [["hunter2", "hunter2-prod-token"], "token=hunter2-prod-token"],
    [["pgpass1", "pgpass1-api_key"], "Authorization: Bearer pgpass1-api_key"],
    [["secret9", "secret9.db-password"], "--password secret9.db-password"],
  ] as const) {
    const out = redactor([...known])(text);
    assert.ok(!out.includes("prod-token") && !out.includes("api_key") && !out.includes("db-password"), `${known.join(" + ")}: ${out}`);
  }
  // The shorter value is still replaced where it stands alone, and a plain value that holds a keyword-like one is replaced whole.
  const alone = redactor(["hunter2", "hunter2-prod-token"])("hunter2 and hunter2-prod-token");
  assert.ok(!alone.includes("hunter2"), alone);
  const holding = redactor(["x-hunter2-prod-token-suffix9", "hunter2-prod-token", "hunter2"])("x-hunter2-prod-token-suffix9");
  assert.ok(!holding.includes("suffix9") && !holding.includes("hunter2"), holding);
});

test("a credential that is a JSON number, or a key, is redacted in a log line and the line stays valid JSON", () => {
  const redact = redactor(["12345678", "keyed-credential-7"]);
  const line = redactLine('{"type":"acpx.tool_result","content":{"pin":12345678,"list":[1,12345678],"keyed-credential-7":"x"}}\n', redact);
  assert.ok(!line.includes("12345678") && !line.includes("keyed-credential-7"), line);
  const parsed = JSON.parse(line) as { type: string; content: { pin: unknown; list: unknown[] } };
  assert.equal(parsed.type, "acpx.tool_result");
  assert.equal(parsed.content.pin, "[redacted]");
  assert.deepEqual(parsed.content.list, [1, "[redacted]"]);
  // A number that no credential matches stays a number.
  assert.equal((JSON.parse(redactLine('{"type":"acpx.status","used":42,"size":99}\n', redact)) as { used: number }).used, 42);
});
