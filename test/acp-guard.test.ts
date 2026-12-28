import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import test from "node:test";
import { AcpWireGuard, createEvidence, interpose, LineSplitter, type GuardPolicy } from "../src/server/acp/guard.js";

type Json = Record<string, any>;

const policy: GuardPolicy = {
  approvalMode: "ask",
  model: "",
  thinking: "",
  maxTurns: 5,
  requiresMcp: false,
  isSupportedVersion: (version) => version.startsWith("3.2."),
  requestTimeoutMs: 100,
};

/** The guard between a scripted engine and a scripted agent. */
function wire(overrides: Partial<GuardPolicy> = {}, evidence = createEvidence()) {
  const toAgent: Json[] = [];
  const toClient: Json[] = [];
  const guard = new AcpWireGuard({ write: (line: string) => toAgent.push(JSON.parse(line)) } as never, (line) => toClient.push(line.startsWith("{") ? JSON.parse(line) : { raw: line }), { ...policy, ...overrides }, evidence);
  const engine = (message: Json) => guard.fromClient(JSON.stringify({ jsonrpc: "2.0", ...message }));
  const agent = (message: Json) => guard.fromAgent(JSON.stringify({ jsonrpc: "2.0", ...message }));
  /** Answers the guard's own requests the way Vibe does, applying each value. */
  const agentApplies = (state: Record<string, string>) => {
    const settle = () => {
      for (const request of toAgent.splice(0)) {
        if (request.method !== "session/set_config_option") continue;
        state[request.params.configId] = request.params.value;
        agent({ id: request.id, result: { configOptions: Object.entries(state).map(([id, currentValue]) => ({ id, currentValue })) } });
      }
    };
    return settle;
  };
  return { guard, evidence, toAgent, toClient, engine, agent, agentApplies };
}

const nextTick = () => new Promise((resolve) => setImmediate(resolve));

async function establish(w: ReturnType<typeof wire>, method = "session/new", sessionId = "S1") {
  w.engine({ id: 1, method: "initialize", params: {} });
  w.agent({ id: 1, result: { agentInfo: { version: "3.2.8" }, agentCapabilities: { loadSession: true, sessionCapabilities: { resume: {} } } } });
  w.engine({ id: 2, method, params: method === "session/new" ? { cwd: "/w" } : { sessionId, cwd: "/w" } });
  w.agent({ id: 2, result: method === "session/new" ? { sessionId } : {} });
  await nextTick();
}

test("a prompt is blocked until the session's policy was applied and read back", async () => {
  const w = wire();
  w.engine({ id: 9, method: "session/prompt", params: { sessionId: "S1", prompt: [] } });
  assert.equal(w.toAgent.length, 0, "an unknown session gets nothing");
  assert.match(w.toClient[0]?.error.message, /not verified/);
  assert.equal(w.evidence.promptBlocked, 1);
  assert.equal(w.evidence.promptForwarded, false);
});

test("the session response is held until mode and max_turns are set and the mode reads back", async () => {
  const w = wire();
  const settle = w.agentApplies({ mode: "accept-edits" });
  await establish(w);
  assert.equal(w.toClient.filter((message) => message.id === 2).length, 0, "held while the policy is being applied");
  settle();
  await nextTick();
  settle();
  await nextTick();
  assert.deepEqual(w.toClient.filter((message) => message.id === 2).map((message) => message.result.sessionId), ["S1"]);
  assert.deepEqual(w.evidence.applied, { mode: "ask", model: null, thinking: null, maxTurns: 5 });
  w.engine({ id: 3, method: "session/prompt", params: { sessionId: "S1", prompt: [] } });
  assert.equal(w.toAgent.at(-1)?.method, "session/prompt");
  assert.equal(w.evidence.promptForwarded, true);
});

test("a mode Vibe reports differently refuses the session and no prompt follows", async () => {
  const w = wire();
  await establish(w);
  const [request] = w.toAgent.splice(0).filter((message) => message.method === "session/set_config_option");
  w.agent({ id: request?.id, result: { configOptions: [{ id: "mode", currentValue: "auto-approve" }] } });
  await nextTick();
  const refusal = w.toClient.find((message) => message.id === 2);
  assert.match(refusal?.error.message, /mode=auto-approve instead of ask/);
  assert.equal(w.evidence.verifiedSessionId, null);
  w.engine({ id: 3, method: "session/prompt", params: { sessionId: "S1", prompt: [] } });
  assert.equal(w.evidence.promptForwarded, false);
});

test("a rejected, missing or timed-out set_config_option refuses the session", async () => {
  const rejected = wire();
  await establish(rejected);
  const [request] = rejected.toAgent.splice(0).filter((message) => message.method === "session/set_config_option");
  rejected.agent({ id: request?.id, error: { code: -32602, message: "Unsupported" } });
  await nextTick();
  assert.match(rejected.toClient.find((message) => message.id === 2)?.error.message, /rejected mode=ask/);

  const silent = wire();
  await establish(silent);
  await new Promise((resolve) => setTimeout(resolve, 150));
  assert.match(silent.toClient.find((message) => message.id === 2)?.error.message, /timed out/);
});

test("model and thinking are applied and read back when configured", async () => {
  const w = wire({ model: "small", thinking: "low" });
  const state: Record<string, string> = { mode: "accept-edits", model: "large", thinking: "high" };
  const settle = w.agentApplies(state);
  await establish(w);
  for (let i = 0; i < 4; i += 1) {
    settle();
    await nextTick();
  }
  assert.deepEqual(state, { mode: "ask", model: "small", thinking: "low", max_turns: "5" });
  assert.deepEqual(w.evidence.applied, { mode: "ask", model: "small", thinking: "low", maxTurns: 5 });
});

/** Answers the guard's requests as Vibe 3.2.8 does: any thinking value is taken, and listed among the levels afterwards. */
function agentOffering(w: ReturnType<typeof wire>, levels: unknown[], state: Record<string, string>) {
  return () => {
    for (const request of w.toAgent.splice(0)) {
      if (request.method !== "session/set_config_option") continue;
      state[request.params.configId] = request.params.value;
      const listed = levels.length > 0 && !JSON.stringify(levels).includes(`"${state.thinking}"`) ? [...levels, { value: state.thinking, name: state.thinking }] : levels;
      // An agent that lists no levels sends no list at all.
      w.agent({ id: request.id, result: { configOptions: [{ id: "mode", currentValue: state.mode }, { id: "thinking", currentValue: state.thinking, ...(listed.length > 0 ? { options: listed } : {}) }] } });
    }
  };
}

test("a thinking level that Vibe does not offer is refused, though Vibe takes it and reads it back", async () => {
  const w = wire({ thinking: "hgih" });
  const state: Record<string, string> = { mode: "accept-edits", thinking: "high" };
  const settle = agentOffering(w, ["low", "medium", "high"].map((value) => ({ value, name: value })), state);
  await establish(w);
  for (let i = 0; i < 3; i += 1) {
    settle();
    await nextTick();
  }
  assert.match(w.toClient.find((message) => message.id === 2)?.error.message, /Vibe offers thinking low, medium, high, not hgih/);
  assert.equal(w.evidence.setupUnanswered, false, "Vibe was asked nothing it failed to answer: the configuration is what is wrong");
  assert.equal(state.thinking, "high", "the level was never sent");
  assert.equal(w.evidence.applied.thinking, null);
  assert.equal(w.evidence.verifiedSessionId, null);
  w.engine({ id: 9, method: "session/prompt", params: { sessionId: "S1", prompt: [] } });
  assert.equal(w.evidence.promptForwarded, false, "no prompt reaches a session whose policy was refused");
});

test("a thinking level is accepted when Vibe offers it, in groups too, and when Vibe lists no levels", async () => {
  for (const [label, levels] of [
    ["flat", ["low", "medium", "high"].map((value) => ({ value, name: value }))],
    ["grouped", [{ group: "levels", name: "Levels", options: ["low", "medium", "high"].map((value) => ({ value, name: value })) }]],
    ["unlisted", []],
  ] as const) {
    const w = wire({ thinking: "low" });
    const state: Record<string, string> = { mode: "accept-edits", thinking: "high" };
    const settle = agentOffering(w, [...levels], state);
    await establish(w);
    for (let i = 0; i < 4; i += 1) {
      settle();
      await nextTick();
    }
    assert.equal(w.evidence.applied.thinking, "low", label);
    assert.equal(w.evidence.verifiedSessionId, "S1", label);
  }
});

test("the levels a model offers decide which thinking levels exist: the list is read after the model was set", async () => {
  const w = wire({ model: "small", thinking: "off" });
  const state: Record<string, string> = { mode: "accept-edits", model: "large", thinking: "high" };
  const settle = () => {
    for (const request of w.toAgent.splice(0)) {
      if (request.method !== "session/set_config_option") continue;
      state[request.params.configId] = request.params.value;
      // The small model has a level that the large one lacks.
      const levels = state.model === "small" ? ["off", "low"] : ["low", "medium", "high"];
      w.agent({ id: request.id, result: { configOptions: [{ id: "mode", currentValue: state.mode }, { id: "model", currentValue: state.model }, { id: "thinking", currentValue: state.thinking, options: levels.map((value) => ({ value, name: value })) }] } });
    }
  };
  // The session was opened on the large model, which does not know "off".
  w.engine({ id: 1, method: "initialize", params: {} });
  w.agent({ id: 1, result: { agentInfo: { version: "3.2.8" }, agentCapabilities: { loadSession: true, sessionCapabilities: { resume: {} } } } });
  w.engine({ id: 2, method: "session/new", params: { cwd: "/w" } });
  w.agent({ id: 2, result: { sessionId: "S1", configOptions: [{ id: "thinking", currentValue: "high", options: ["low", "medium", "high"].map((value) => ({ value, name: value })) }] } });
  await nextTick();
  for (let i = 0; i < 5; i += 1) {
    settle();
    await nextTick();
  }
  assert.equal(w.evidence.applied.thinking, "off");
  assert.equal(w.evidence.verifiedSessionId, "S1");
});

test("the engine cannot change the mode or the limit after setup", () => {
  const w = wire();
  w.engine({ id: 5, method: "session/set_mode", params: { sessionId: "S1", modeId: "auto-approve" } });
  w.engine({ id: 6, method: "session/set_config_option", params: { sessionId: "S1", configId: "mode", value: "auto-approve" } });
  w.engine({ id: 7, method: "session/set_config_option", params: { sessionId: "S1", configId: "max_turns", value: "999" } });
  w.engine({ id: 8, method: "session/set_config_option", params: { sessionId: "S1", configId: "model", value: "other" } });
  w.engine({ id: 9, method: "session/set_config_option", params: { sessionId: "S1", configId: "thinking", value: "high" } });
  w.engine({ id: 10, method: "session/set_model", params: { sessionId: "S1", modelId: "other" } });
  assert.equal(w.toAgent.length, 0);
  assert.equal(w.toClient.filter((message) => /managed by the adapter/.test(message.error?.message)).length, 6);
});

test("an answer to a request of the guard's own that already timed out never reaches the engine", async () => {
  const w = wire();
  await establish(w);
  const [request] = w.toAgent.splice(0).filter((message) => message.method === "session/set_config_option");
  await new Promise((resolve) => setTimeout(resolve, 150));
  assert.match(w.toClient.find((message) => message.id === 2)?.error.message, /timed out/);
  const before = w.toClient.length;
  w.agent({ id: request?.id, result: { configOptions: [{ id: "mode", currentValue: "ask" }] } });
  await nextTick();
  assert.equal(w.toClient.length, before, "the late answer is dropped");
});

test("only Vibe's own 'not found' for the requested id is evidence that a session is gone", async () => {
  const gone = wire();
  gone.engine({ id: 2, method: "session/resume", params: { sessionId: "S1" } });
  gone.agent({ id: 2, error: { code: -32602, message: "Session not found: S1", data: { session_id: "S1" } } });
  assert.equal(gone.evidence.missingSessionId, "S1");
  gone.engine({ id: 3, method: "session/new", params: { cwd: "/w" } });
  assert.equal(gone.toAgent.at(-1)?.method, "session/new", "a fresh session may follow proof");

  for (const error of [
    { code: -32602, message: "Session not found" },
    { code: -32602, message: "Invalid cwd for session: S1", data: { session_id: "S1" } },
    { code: -32602, message: "Session not found: S1 (retry)", data: { session_id: "S2" } },
    { code: -32602, message: "Session not found: S2", data: { session_id: "S2" } },
    { code: -32603, message: "Session not found: S1", data: { session_id: "S1" } },
    { code: -32000, message: "boom" },
  ]) {
    const w = wire();
    w.engine({ id: 2, method: "session/resume", params: { sessionId: "S1" } });
    w.agent({ id: 2, error });
    assert.equal(w.evidence.missingSessionId, null, JSON.stringify(error));
    w.engine({ id: 3, method: "session/new", params: { cwd: "/w" } });
    assert.equal(w.toAgent.filter((message) => message.method === "session/new").length, 0, "no fresh session without proof");
    assert.match(w.toClient.at(-1)?.error.message, /without proof/);
  }
});

test("a failed resume without proof blocks a fresh session on the run's next agent process", () => {
  // The engine retries a failed resume with a new agent process; each process has its own guard but they share the run's evidence.
  const evidence = createEvidence();
  const first = wire({}, evidence);
  first.engine({ id: 2, method: "session/resume", params: { sessionId: "S1" } });
  first.agent({ id: 2, error: { code: -32602, message: "Session not found" } });
  const second = wire({}, evidence);
  second.engine({ id: 3, method: "session/new", params: { cwd: "/w" } });
  assert.equal(second.toAgent.filter((message) => message.method === "session/new").length, 0, "no fresh session without proof");
  assert.match(second.toClient.at(-1)?.error.message, /without proof/);
});

test("a resume the guard itself refused during setup does not allow a fresh session either", async () => {
  const evidence = createEvidence();
  const first = wire({}, evidence);
  await establish(first, "session/resume", "S1");
  const [request] = first.toAgent.splice(0).filter((message) => message.method === "session/set_config_option");
  first.agent({ id: request?.id, result: { configOptions: [{ id: "mode", currentValue: "auto-approve" }] } });
  await nextTick();
  assert.match(first.toClient.find((message) => message.id === 2)?.error.message, /mode=auto-approve instead of ask/);
  const second = wire({}, evidence);
  second.engine({ id: 3, method: "session/new", params: { cwd: "/w" } });
  assert.equal(second.toAgent.filter((message) => message.method === "session/new").length, 0, "no fresh session after a refused resume");
  assert.match(second.toClient.at(-1)?.error.message, /without proof/);
});

test("a session open elsewhere is recorded and not replaced", () => {
  const w = wire();
  w.engine({ id: 2, method: "session/load", params: { sessionId: "S1" } });
  w.agent({ id: 2, error: { code: -31011, message: "open elsewhere" } });
  assert.equal(w.evidence.sessionBusy, true);
  w.engine({ id: 3, method: "session/new", params: {} });
  assert.equal(w.toAgent.filter((message) => message.method === "session/new").length, 0);
});

test("the error that refused a session is kept with its code, and is gone once a session is verified", async () => {
  const w = wire();
  const settle = w.agentApplies({ mode: "ask" });
  w.engine({ id: 1, method: "initialize", params: {} });
  w.agent({ id: 1, result: { agentInfo: { version: "3.2.8" }, agentCapabilities: { loadSession: true, sessionCapabilities: { resume: {} } } } });
  // Vibe asks for a login when the session is opened (-32000), as it does at the prompt.
  w.engine({ id: 2, method: "session/new", params: { cwd: "/w" } });
  w.agent({ id: 2, error: { code: -32000, message: "Sign in to Mistral to continue.", data: { reason: "login" } } });
  assert.deepEqual(w.evidence.sessionError, { code: -32000, message: "Sign in to Mistral to continue.", data: { reason: "login" } });
  assert.equal(w.evidence.resumeFailedUnverified, false, "a failed new session leaves nothing unproven");
  // A later agent process of the run opens the session: that, not the earlier refusal, is the outcome.
  w.engine({ id: 3, method: "session/new", params: { cwd: "/w" } });
  w.agent({ id: 3, result: { sessionId: "S1" } });
  for (let i = 0; i < 3; i += 1) {
    settle();
    await nextTick();
  }
  assert.equal(w.evidence.verifiedSessionId, "S1");
  assert.equal(w.evidence.sessionError, null);
});

test("a resumed session is verified under the requested id", async () => {
  const w = wire();
  const settle = w.agentApplies({ mode: "accept-edits" });
  await establish(w, "session/resume", "S7");
  for (let i = 0; i < 3; i += 1) {
    settle();
    await nextTick();
  }
  assert.equal(w.evidence.verifiedSessionId, "S7");
  w.engine({ id: 3, method: "session/prompt", params: { sessionId: "S7", prompt: [] } });
  w.engine({ id: 4, method: "session/prompt", params: { sessionId: "OTHER", prompt: [] } });
  assert.equal(w.toAgent.filter((message) => message.method === "session/prompt").length, 1);
});

test("a Vibe that stays silent or exits while the policy is applied is not recorded as rejecting it", async () => {
  const silent = wire({ requestTimeoutMs: 20 });
  await establish(silent);
  await new Promise((resolve) => setTimeout(resolve, 80));
  assert.match(String(silent.evidence.setupFailure), /did not answer mode=ask: session\/set_config_option timed out/);
  assert.equal(silent.evidence.setupUnanswered, true);

  const exited = wire();
  await establish(exited);
  exited.guard.close();
  await nextTick();
  assert.match(String(exited.evidence.setupFailure), /did not answer mode=ask: Vibe exited/);
  assert.equal(exited.evidence.setupUnanswered, true);

  const rejected = wire();
  await establish(rejected);
  const [request] = rejected.toAgent.splice(0).filter((message) => message.method === "session/set_config_option");
  rejected.agent({ id: request?.id, error: { code: -32602, message: "Unsupported config option mode" } });
  await nextTick();
  assert.match(String(rejected.evidence.setupFailure), /rejected mode=ask/);
  assert.equal(rejected.evidence.setupUnanswered, false);
});

test("version and capabilities are checked at initialize", () => {
  const cases: Array<[Json, RegExp]> = [
    [{ agentInfo: { version: "3.1.0" }, agentCapabilities: {} }, /3\.1\.0 is not a supported/],
    [{ agentInfo: {}, agentCapabilities: {} }, /unknown is not a supported/],
    [{ agentInfo: { version: "3.2.8" }, agentCapabilities: { sessionCapabilities: { resume: {} } } }, /session loading/],
    [{ agentInfo: { version: "3.2.8" }, agentCapabilities: { loadSession: true } }, /session resume/],
  ];
  for (const [result, message] of cases) {
    const w = wire();
    w.engine({ id: 1, method: "initialize", params: {} });
    w.agent({ id: 1, result });
    assert.match(w.toClient[0]?.error.message, message);
    assert.match(String(w.evidence.setupFailure), message);
  }
  const mcp = wire({ requiresMcp: true });
  mcp.engine({ id: 1, method: "initialize", params: {} });
  mcp.agent({ id: 1, result: { agentInfo: { version: "3.2.8" }, agentCapabilities: { loadSession: true, sessionCapabilities: { resume: {} } } } });
  assert.match(mcp.toClient[0]?.error.message, /HTTP MCP/);
});

test("structured prompt errors, usage and cost are kept from the wire", async () => {
  const w = wire();
  const settle = w.agentApplies({ mode: "accept-edits" });
  await establish(w);
  for (let i = 0; i < 3; i += 1) {
    settle();
    await nextTick();
  }
  w.engine({ id: 3, method: "session/prompt", params: { sessionId: "S1", prompt: [] } });
  w.agent({ method: "session/update", params: { sessionId: "S1", update: { sessionUpdate: "usage_update", cost: { amount: 0.5, currency: "USD" } } } });
  w.agent({ id: 3, error: { code: -31001, message: "out of allowance", data: { reason: "usage_limit", resetAt: "2027-01-01T00:00:00+00:00" } } });
  assert.deepEqual(w.evidence.promptError, { code: -31001, message: "out of allowance", data: { reason: "usage_limit", resetAt: "2027-01-01T00:00:00+00:00" } });
  assert.equal(w.evidence.cumulativeCostUsd, 0.5);
  assert.equal(w.toClient.at(-1)?.id, 3, "the engine still receives the error");

  w.engine({ id: 4, method: "session/prompt", params: { sessionId: "S1", prompt: [] } });
  w.agent({ id: 4, result: { stopReason: "end_turn", usage: { inputTokens: 10, outputTokens: 2, totalTokens: 12 } } });
  assert.deepEqual([w.evidence.stopReason, w.evidence.promptUsage], ["end_turn", { inputTokens: 10, outputTokens: 2, totalTokens: 12 }]);
});

test("a prompt that fails after an answered one does not keep the earlier stop reason and usage", async () => {
  const w = wire();
  const settle = w.agentApplies({ mode: "accept-edits" });
  await establish(w);
  for (let i = 0; i < 3; i += 1) {
    settle();
    await nextTick();
  }
  w.engine({ id: 3, method: "session/prompt", params: { sessionId: "S1", prompt: [] } });
  w.agent({ id: 3, result: { stopReason: "end_turn", usage: { inputTokens: 10, outputTokens: 2, totalTokens: 12 } } });
  w.engine({ id: 4, method: "session/prompt", params: { sessionId: "S1", prompt: [] } });
  w.agent({ id: 4, error: { code: -31001, message: "rate limited" } });
  assert.equal(w.evidence.promptError?.code, -31001);
  assert.equal(w.evidence.stopReason, null, "the failed prompt was not answered");
  assert.equal(w.evidence.promptUsage, null, "its usage is not the earlier prompt's");
});

test("a later answer without a stop reason or counts does not inherit an earlier prompt's", async () => {
  const w = wire();
  const settle = w.agentApplies({ mode: "accept-edits" });
  await establish(w);
  for (let i = 0; i < 3; i += 1) {
    settle();
    await nextTick();
  }
  w.engine({ id: 3, method: "session/prompt", params: { sessionId: "S1", prompt: [] } });
  w.agent({ id: 3, result: { stopReason: "max_turn_requests", usage: { inputTokens: 10, outputTokens: 2, totalTokens: 12 } } });
  w.engine({ id: 4, method: "session/prompt", params: { sessionId: "S1", prompt: [] } });
  w.agent({ id: 4, result: {} });
  assert.equal(w.evidence.stopReason, null, "the second answer named no stop reason");
  assert.equal(w.evidence.promptUsage, null, "its usage is not the first prompt's, so it cannot read as complete");
});

test("the engine looking for a record of its own after Vibe proved the stored session gone does not replace that proof", () => {
  const w = wire({ resumeOnly: "S1" });
  w.engine({ id: 2, method: "session/resume", params: { sessionId: "S1" } });
  w.agent({ id: 2, error: { code: -32602, message: "Session not found: S1", data: { session_id: "S1" } } });
  assert.equal(w.evidence.missingSessionId, "S1");
  w.engine({ id: 3, method: "session/load", params: { sessionId: "S2" } });
  assert.match(w.toClient.at(-1)?.error.message, /Session not found: S2/, "the record of another session is still refused");
  assert.equal(w.evidence.missingSessionId, "S1", "Vibe's proof about the stored session stays what the run acts on");
  // The other way round, Vibe's own answer for the stored session is the proof whatever the guard refused before.
  const first = wire({ resumeOnly: "S1" });
  first.engine({ id: 2, method: "session/load", params: { sessionId: "S2" } });
  assert.equal(first.evidence.missingSessionId, "S2");
  first.engine({ id: 3, method: "session/resume", params: { sessionId: "S1" } });
  first.agent({ id: 3, error: { code: -32602, message: "Session not found: S1", data: { session_id: "S1" } } });
  assert.equal(first.evidence.missingSessionId, "S1");
});

test("a last message the engine wrote without a newline reaches the agent before its stdin closes", async () => {
  const child = spawn(process.execPath, ["-e", "process.stdin.on('data', (data) => process.stdout.write(data))"], { stdio: ["pipe", "pipe", "ignore"] });
  interpose(child, policy, createEvidence());
  child.stdin!.on("error", () => {});
  const chunks: Buffer[] = [];
  child.stdout!.on("data", (chunk: Buffer) => chunks.push(chunk));
  child.stdin!.end(JSON.stringify({ jsonrpc: "2.0", id: 7, method: "session/cancel", params: { sessionId: "S1" } }));
  await new Promise((resolve) => child.once("close", resolve));
  assert.match(Buffer.concat(chunks).toString(), /"id":7/);
});

test("a last line without a newline is delivered at the end of the stream when it is complete JSON, and dropped when it was cut short", () => {
  const lines: string[] = [];
  const splitter = new LineSplitter((line) => lines.push(line));
  splitter.push('{"id":1}\n{"id":2,"result":{"x":"é€"}}');
  assert.deepEqual(lines, ['{"id":1}']);
  splitter.end();
  assert.deepEqual(lines, ['{"id":1}', '{"id":2,"result":{"x":"é€"}}']);
  splitter.end();
  assert.equal(lines.length, 2, "delivered once");

  const cut: string[] = [];
  const dying = new LineSplitter((line) => cut.push(line));
  dying.push(Buffer.from('{"id":3,"result":{"x":"par'));
  dying.end();
  assert.deepEqual(cut, [], "a line a dying writer cut short is not a message");
});

test("the engine receives an answer that the agent wrote without a final newline before its stdout ended", async () => {
  const child = spawn(process.execPath, ["-e", 'process.stdout.write(JSON.stringify({ jsonrpc: "2.0", id: 1, result: { agentInfo: { version: "3.2.8" } } }))'], { stdio: ["pipe", "pipe", "ignore"] });
  const evidence = createEvidence();
  interpose(child, policy, evidence);
  child.stdin!.on("error", () => {});
  const chunks: Buffer[] = [];
  for await (const chunk of child.stdout!) chunks.push(chunk as Buffer);
  assert.match(Buffer.concat(chunks).toString(), /"id":1/);
});

test("permission requests are counted and forwarded untouched, and non-JSON lines pass through", () => {
  const w = wire();
  w.agent({ id: 1000, method: "session/request_permission", params: {} });
  assert.equal(w.evidence.permissionRequests, 1);
  assert.equal(w.toClient[0]?.method, "session/request_permission");
  w.guard.fromAgent("not json");
  assert.deepEqual(w.toClient[1], { raw: "not json" });
});

test("a line that arrives in many chunks is delivered once, whole, with the lines around it", () => {
  const lines: string[] = [];
  const splitter = new LineSplitter((line) => lines.push(line));
  const long = "x".repeat(10_000);
  splitter.push("first\nsec");
  for (let i = 0; i < long.length; i += 7) splitter.push(long.slice(i, i + 7));
  splitter.push("\n\n  \nthird\nfourth");
  assert.deepEqual(lines, ["first", `sec${long}`, "third"]);
  splitter.push("\n");
  assert.deepEqual(lines.at(-1), "fourth");
});

test("a character cut by a chunk boundary is decoded whole", () => {
  const lines: string[] = [];
  const splitter = new LineSplitter((line) => lines.push(line));
  const payload = Buffer.from(`${JSON.stringify({ text: "héllo €, 日本語 🚀" })}\n${JSON.stringify({ text: "second" })}\n`);
  for (const byte of payload) splitter.push(Buffer.from([byte]));
  assert.deepEqual(lines.map((line) => JSON.parse(line).text), ["héllo €, 日本語 🚀", "second"]);
});

test("writing to an agent that already closed its stdin is not an uncaught exception", async () => {
  // The engine only sees the replaced streams, so nothing but the guard listens to the real pipes.
  for (let i = 0; i < 20; i += 1) {
    const child = spawn("sh", ["-c", "exit 0"], { stdio: ["pipe", "pipe", "pipe"] });
    interpose(child, policy, createEvidence());
    const exited = new Promise((resolve) => child.once("close", resolve));
    child.stdin!.write(`${JSON.stringify({ jsonrpc: "2.0", id: 1, method: "initialize", params: {} })}\n`);
    await exited;
  }
  await new Promise((resolve) => setTimeout(resolve, 50));
});

test("an answer the guard has for the engine after the agent's stdout ended is dropped, not an unhandled error", async () => {
  // The agent answers session/new, then ends its stdout and exits while the guard waits for set_config_option.
  const agent = `
    let rest = "";
    process.stdin.setEncoding("utf8");
    process.stdin.on("data", (chunk) => {
      rest += chunk;
      let index;
      while ((index = rest.indexOf("\\n")) >= 0) {
        const message = JSON.parse(rest.slice(0, index));
        rest = rest.slice(index + 1);
        if (message.method === "session/new") process.stdout.write(JSON.stringify({ jsonrpc: "2.0", id: message.id, result: { sessionId: "S1" } }) + "\\n");
        if (message.method === "session/set_config_option") process.stdout.end(() => setTimeout(() => process.exit(0), 100));
      }
    });`;
  const uncaught: string[] = [];
  const onUncaught = (error: Error) => void uncaught.push(error.message);
  process.on("uncaughtException", onUncaught);
  const evidence = createEvidence();
  try {
    const child = spawn(process.execPath, ["-e", agent], { stdio: ["pipe", "pipe", "pipe"] });
    interpose(child, policy, evidence);
    const exited = new Promise((resolve) => child.once("close", resolve));
    child.stdin!.write(`${JSON.stringify({ jsonrpc: "2.0", id: 1, method: "session/new", params: {} })}\n`);
    await exited;
    await new Promise((resolve) => setTimeout(resolve, 100));
  } finally {
    process.off("uncaughtException", onUncaught);
  }
  assert.deepEqual(uncaught, []);
  assert.ok(evidence.setupFailure, "the session was refused, since the policy could not be applied");
});

test("a resume nobody answered leaves the session unproven for the engine's retry in a new agent process", () => {
  const evidence = createEvidence();
  const first = wire({}, evidence);
  first.engine({ id: 2, method: "session/resume", params: { sessionId: "S1", cwd: "/w" } });
  assert.equal(first.toAgent.at(-1)?.method, "session/resume");
  // The agent exited without answering; the retry has its own guard and the run's evidence.
  first.guard.close();
  const retry = wire({}, evidence);
  retry.engine({ id: 1, method: "session/new", params: { cwd: "/w" } });
  assert.equal(retry.toAgent.length, 0, "no fresh session is started");
  assert.match(retry.toClient[0]?.error.message, /without proof/);
});

test("an answered resume settles it: proof the session is gone allows a fresh one", () => {
  const evidence = createEvidence();
  const first = wire({}, evidence);
  first.engine({ id: 2, method: "session/resume", params: { sessionId: "S1", cwd: "/w" } });
  first.agent({ id: 2, error: { code: -32602, message: "Session not found: S1", data: { session_id: "S1" } } });
  assert.equal(evidence.missingSessionId, "S1");
  assert.equal(evidence.resumeFailedUnverified, false);
  const retry = wire({}, evidence);
  retry.engine({ id: 1, method: "session/new", params: { cwd: "/w" } });
  assert.equal(retry.toAgent.at(-1)?.method, "session/new");
});

test("proof from a later agent process that the session is gone settles what an earlier process left unproven", () => {
  const evidence = createEvidence();
  const first = wire({}, evidence);
  first.engine({ id: 2, method: "session/resume", params: { sessionId: "S1", cwd: "/w" } });
  first.agent({ id: 2, error: { code: -32602, message: "Session not found" } });
  assert.equal(evidence.resumeFailedUnverified, true, "a missing-session error that names no session is no proof");
  const retry = wire({}, evidence);
  retry.engine({ id: 2, method: "session/resume", params: { sessionId: "S1", cwd: "/w" } });
  assert.equal(evidence.resumeFailedUnverified, true, "unanswered until Vibe settles it");
  retry.agent({ id: 2, error: { code: -32602, message: "Session not found: S1", data: { session_id: "S1" } } });
  assert.equal(evidence.missingSessionId, "S1");
  assert.equal(evidence.resumeFailedUnverified, false);
  retry.engine({ id: 3, method: "session/new", params: { cwd: "/w" } });
  assert.equal(retry.toAgent.at(-1)?.method, "session/new", "the proof allows a fresh session");
});

test("a resume Vibe opened is not left unproven once its policy is verified", async () => {
  const w = wire();
  const settle = w.agentApplies({ mode: "accept-edits" });
  await establish(w, "session/resume");
  assert.equal(w.evidence.resumeFailedUnverified, true, "unanswered until the policy is verified");
  for (let i = 0; i < 2; i += 1) {
    settle();
    await nextTick();
  }
  assert.equal(w.evidence.verifiedSessionId, "S1");
  assert.equal(w.evidence.resumeFailedUnverified, false);
});

test("a resume that failed without proof stays unproven", () => {
  const w = wire();
  w.engine({ id: 2, method: "session/resume", params: { sessionId: "S1", cwd: "/w" } });
  w.agent({ id: 2, error: { code: -32602, message: "Session not found" } });
  assert.equal(w.evidence.resumeFailedUnverified, true);
});

test("a refusal or a busy answer of an earlier agent process does not outlive a session that was verified and answered", async () => {
  const evidence = createEvidence();
  const first = wire({}, evidence);
  first.engine({ id: 2, method: "session/resume", params: { sessionId: "S1", cwd: "/w" } });
  first.agent({ id: 2, error: { code: -31011, message: "open elsewhere" } });
  evidence.setupFailure = "Vibe rejected mode=ask: timed out";
  assert.equal(evidence.sessionBusy, true);
  // The engine retries the resume in a new agent process, which Vibe opens.
  const retry = wire({}, evidence);
  const settle = retry.agentApplies({ mode: "accept-edits" });
  await establish(retry, "session/resume", "S1");
  for (let i = 0; i < 3; i += 1) {
    settle();
    await nextTick();
  }
  assert.equal(evidence.verifiedSessionId, "S1");
  assert.equal(evidence.sessionBusy, false);
  assert.equal(evidence.setupFailure, null);
  // A prompt error that a later prompt answers is not the run's failure either.
  evidence.promptError = { code: -31001, message: "rate limited", data: null };
  retry.engine({ id: 5, method: "session/prompt", params: { sessionId: "S1", prompt: [] } });
  retry.agent({ id: 5, result: { stopReason: "end_turn" } });
  assert.equal(evidence.promptError, null);
  assert.equal(evidence.stopReason, "end_turn");
});

test("only the stored session may be reopened: a record of any other id is answered as not found", () => {
  const w = wire({ resumeOnly: "STORED" });
  w.engine({ id: 2, method: "session/resume", params: { sessionId: "OTHER", cwd: "/w" } });
  assert.equal(w.toAgent.length, 0, "the other session is not asked for");
  assert.equal(w.toClient.at(-1)?.error.code, -32602);
  assert.match(w.toClient.at(-1)?.error.message, /Session not found: OTHER/);
  assert.equal(w.evidence.missingSessionId, "OTHER");
  w.engine({ id: 3, method: "session/load", params: { sessionId: "OTHER", cwd: "/w" } });
  assert.equal(w.toAgent.length, 0);
  w.engine({ id: 4, method: "session/resume", params: { sessionId: "STORED", cwd: "/w" } });
  assert.equal(w.toAgent.at(-1)?.method, "session/resume", "the stored session is asked for");
  assert.equal(w.toAgent.at(-1)?.params.sessionId, "STORED");
});
