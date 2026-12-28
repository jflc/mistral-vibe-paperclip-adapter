import type { ChildProcess } from "node:child_process";
import { PassThrough, Writable } from "node:stream";
import { StringDecoder } from "node:string_decoder";

/**
 * Sits on the stdio pipe between the shared engine (acpx) and `vibe-acp`. It is
 * the one place that sees both sides of the wire, so it enforces what the
 * engine cannot: the approval mode and limits are applied and read back before
 * the engine's `session/new|load|resume` call returns, a prompt is forwarded
 * only for a session verified in this process, and a failed resume is never
 * followed by a fresh session unless Vibe positively said the session is gone.
 * It also keeps the structured evidence the engine drops (error data, usage).
 */

export const APPROVAL_MODES = ["ask", "accept-edits", "auto-approve"] as const;
export type ApprovalMode = (typeof APPROVAL_MODES)[number];

export interface GuardPolicy {
  approvalMode: ApprovalMode;
  /** Applied and read back when set. */
  model: string;
  thinking: string;
  /** Applied as `max_turns`; Vibe does not advertise it, so it cannot be read back. */
  maxTurns: number;
  /** True when the engine supplies MCP servers, so the agent must support them. */
  requiresMcp: boolean;
  isSupportedVersion: (version: string) => boolean;
  /**
   * Answer `session/resume` and `session/load` here as "not found" without
   * asking Vibe, so the engine starts a fresh session. For a run that must not
   * reopen a session the engine still has on record (an engine switch).
   */
  refuseResume?: boolean;
  /**
   * The only session `session/resume` and `session/load` may reopen: the one
   * Paperclip stored. A request for any other id (a record the engine still
   * holds from a run under another configuration) is answered "not found"
   * here, so a session Paperclip no longer tracks is not brought back.
   */
  resumeOnly?: string;
  /** Bound on one guard request to Vibe. */
  requestTimeoutMs?: number;
  /**
   * Removes the run's credentials from Vibe's error text. It is applied before the text is cut to its
   * reported length: a credential that the cut halves no longer matches, and its start would be reported.
   */
  redact?: (text: string) => string;
}

export interface PromptError {
  code: number | null;
  message: string;
  data: Record<string, unknown> | null;
}

export interface AcpEvidence {
  agentVersion: string | null;
  /** Why setup was refused, when the guard refused it. */
  setupFailure: string | null;
  /** The refusal is that Vibe did not answer (it exited or timed out), not that it rejected the policy. */
  setupUnanswered: boolean;
  /** Set once a session was verified in this run. */
  verifiedSessionId: string | null;
  /** Vibe answered a resume of the requested id with "not found". */
  missingSessionId: string | null;
  /** Vibe says another process holds the session open. */
  sessionBusy: boolean;
  /**
   * Vibe's own error for the last `session/new|load|resume` it refused (the engine drops `error.data` and codes, so the
   * result mapper cannot tell a missing login from a crash without it). Cleared once a session is verified.
   */
  sessionError: PromptError | null;
  /**
   * A resume or load failed, or has not been answered, without proof that the
   * session is gone, so no fresh session may follow. It lives here, not in the
   * guard: the engine retries a failed resume with a new agent process, and
   * every process gets its own guard but shares the run's evidence.
   */
  resumeFailedUnverified: boolean;
  /** A prompt reached Vibe: its side effects are no longer knowable. */
  promptForwarded: boolean;
  promptBlocked: number;
  stopReason: string | null;
  promptUsage: { inputTokens: number | null; outputTokens: number | null; totalTokens: number | null } | null;
  promptError: PromptError | null;
  cumulativeCostUsd: number | null;
  trustStatus: string | null;
  permissionRequests: number;
  /** Mode, model and thinking Vibe reported after the guard set them. */
  applied: { mode: string | null; model: string | null; thinking: string | null; maxTurns: number | null };
}

export function createEvidence(): AcpEvidence {
  return {
    agentVersion: null,
    setupFailure: null,
    setupUnanswered: false,
    verifiedSessionId: null,
    missingSessionId: null,
    sessionBusy: false,
    sessionError: null,
    resumeFailedUnverified: false,
    promptForwarded: false,
    promptBlocked: 0,
    stopReason: null,
    promptUsage: null,
    promptError: null,
    cumulativeCostUsd: null,
    trustStatus: null,
    permissionRequests: 0,
    applied: { mode: null, model: null, thinking: null, maxTurns: null },
  };
}

type Json = Record<string, unknown>;
type Pending = { method: string; params: Json };
/** Why a policy could not be applied: Vibe rejected it, or never answered (`unanswered`: it exited or timed out). */
type EnforceFailure = { reason: string; unanswered: boolean };

const MISSING_SESSION_CODE = -32602;
const SESSION_BUSY_CODE = -31011;
const GUARD_ERROR_CODE = -32603;
/** Ids of the requests the guard sends to Vibe itself; the engine never sees their answers. */
const GUARD_REQUEST_PREFIX = "paperclip-guard-";

function record(value: unknown): Json | null {
  return value !== null && typeof value === "object" && !Array.isArray(value) ? (value as Json) : null;
}

function finiteNumber(value: unknown): number | null {
  return typeof value === "number" && Number.isFinite(value) ? value : null;
}

function parseMessage(line: string): Json | null {
  try {
    return record(JSON.parse(line));
  } catch {
    return null;
  }
}

/** Splits a byte stream into lines; a character cut by a chunk boundary is decoded whole. */
export class LineSplitter {
  private rest = "";
  private readonly decoder = new StringDecoder("utf8");
  constructor(private readonly onLine: (line: string) => void) {}
  push(chunk: Buffer | string): void {
    // Only the new text is searched: a long line that arrives in many chunks would otherwise be rescanned from its start each time.
    const text = typeof chunk === "string" ? chunk : this.decoder.write(chunk);
    let start = 0;
    let index: number;
    while ((index = text.indexOf("\n", start)) >= 0) {
      const line = this.rest + text.slice(start, index);
      this.rest = "";
      start = index + 1;
      if (line.trim()) this.onLine(line);
    }
    this.rest += text.slice(start);
  }

  /**
   * The stream ended: a last line that has no newline is delivered when it is complete JSON. A line that a dying
   * writer cut short does not parse and is dropped, not forwarded as if it were a message.
   */
  end(): void {
    const line = this.rest + this.decoder.end();
    this.rest = "";
    if (!line.trim()) return;
    try {
      JSON.parse(line);
    } catch {
      return;
    }
    this.onLine(line);
  }
}

export function acpAgentVersion(result: Record<string, unknown> | null): string | null {
  const version = record(result?.agentInfo)?.version;
  return typeof version === "string" ? version : null;
}

/**
 * The values a select option offers, with grouped options flattened. Null when the option is absent or lists none, so
 * that an agent that does not advertise its choices is not refused for it.
 */
function offeredValues(configOptions: unknown, configId: string): string[] | null {
  if (!Array.isArray(configOptions)) return null;
  const values: string[] = [];
  const collect = (list: unknown) => {
    if (!Array.isArray(list)) return;
    for (const item of list) {
      const option = record(item);
      if (!option) continue;
      if (typeof option.value === "string") values.push(option.value);
      else collect(option.options);
    }
  };
  collect(configOptions.map(record).find((option) => option?.id === configId)?.options);
  return values.length > 0 ? values : null;
}

/** What the prototype requires of `initialize`: a verified version and the capabilities it uses. Null when satisfied. */
export function checkInitializeResult(
  result: Record<string, unknown> | null,
  policy: Pick<GuardPolicy, "isSupportedVersion" | "requiresMcp">,
): string | null {
  const version = acpAgentVersion(result);
  if (!version || !policy.isSupportedVersion(version)) return `Vibe ACP version ${version ?? "unknown"} is not a supported version`;
  const capabilities = record(result?.agentCapabilities);
  if (capabilities?.loadSession !== true) return "Vibe does not advertise session loading";
  if (!record(record(capabilities.sessionCapabilities)?.resume)) return "Vibe does not advertise session resume";
  if (policy.requiresMcp && record(capabilities.mcpCapabilities)?.http !== true) return "Vibe does not advertise HTTP MCP servers";
  return null;
}

export class AcpWireGuard {
  private readonly clientRequests = new Map<string, Pending>();
  private readonly guardRequests = new Map<string, (message: Json) => void>();
  private readonly verified = new Set<string>();
  private guardSeq = 0;
  private closed = false;
  /** This guard set `resumeFailedUnverified` for a resume that Vibe has not answered yet. */
  private resumePending = false;

  constructor(
    private readonly agentIn: NodeJS.WritableStream,
    private readonly toClient: (line: string) => void,
    private readonly policy: GuardPolicy,
    readonly evidence: AcpEvidence,
  ) {}

  /** Bytes the engine wrote to the agent's stdin. */
  fromClient(line: string): void {
    const message = parseMessage(line);
    if (!message) return this.forwardToAgent(line);
    const method = typeof message.method === "string" ? message.method : null;
    const id = message.id;
    const params = record(message.params);
    if (method && id !== undefined) this.clientRequests.set(JSON.stringify(id), { method, params: params ?? {} });
    if (method === "session/prompt") return this.clientPrompt(message, id);
    if (
      (method === "session/resume" || method === "session/load") &&
      typeof params?.sessionId === "string" &&
      (this.policy.refuseResume || (this.policy.resumeOnly !== undefined && params.sessionId !== this.policy.resumeOnly))
    ) {
      // Vibe's own "not found" for the stored session, recorded earlier, is the proof the run acts on; a record the guard refuses
      // afterwards (the engine looking for its own) must not replace it.
      this.evidence.missingSessionId ??= params.sessionId;
      return this.replyToClient(id, { code: MISSING_SESSION_CODE, message: `Session not found: ${params.sessionId}` });
    }
    if (method === "session/new" && this.evidence.resumeFailedUnverified) {
      return this.replyToClient(id, { code: GUARD_ERROR_CODE, message: "[paperclip-guard] refusing a fresh session: the resume failed without proof that the session is gone" });
    }
    // The engine has no business changing what the guard verified.
    if (method === "session/set_mode" || method === "session/set_model" || (method === "session/set_config_option" && ["mode", "max_turns", "model", "thinking"].includes(String(params?.configId)))) {
      return this.replyToClient(id, { code: GUARD_ERROR_CODE, message: `[paperclip-guard] ${method} is managed by the adapter` });
    }
    if ((method === "session/resume" || method === "session/load") && id !== undefined) this.holdResume();
    this.forwardToAgent(line);
  }

  /** Bytes the agent wrote to its stdout. */
  fromAgent(line: string): void {
    const message = parseMessage(line);
    if (!message) return this.toClient(line);
    const id = message.id;
    const isResponse = id !== undefined && message.method === undefined;
    if (isResponse) {
      const key = JSON.stringify(id);
      const waiter = this.guardRequests.get(key);
      if (waiter) {
        this.guardRequests.delete(key);
        return waiter(message);
      }
      // The answer to a request of the guard's own that already timed out or was abandoned is not the engine's to see.
      if (typeof id === "string" && id.startsWith(GUARD_REQUEST_PREFIX)) return;
      const pending = this.clientRequests.get(key);
      this.clientRequests.delete(key);
      if (pending) return void this.agentResponse(message, pending);
    } else if (message.method === "session/update") {
      this.observeUpdate(record(message.params));
    } else if (message.method === "session/request_permission") {
      this.evidence.permissionRequests += 1;
    }
    this.toClient(line);
  }

  /** The agent exited: nothing pending will be answered. */
  close(): void {
    this.closed = true;
    for (const waiter of this.guardRequests.values()) waiter({ unanswered: true, error: { code: GUARD_ERROR_CODE, message: "Vibe exited" } });
    this.guardRequests.clear();
  }

  private forwardToAgent(line: string): void {
    this.agentIn.write(line.endsWith("\n") ? line : `${line}\n`);
  }

  private replyToClient(id: unknown, error: { code: number; message: string }): void {
    if (id === undefined) return;
    this.clientRequests.delete(JSON.stringify(id));
    this.toClient(JSON.stringify({ jsonrpc: "2.0", id, error }));
  }

  private clientPrompt(message: Json, id: unknown): void {
    const sessionId = record(message.params)?.sessionId;
    if (typeof sessionId !== "string" || !this.verified.has(sessionId)) {
      this.evidence.promptBlocked += 1;
      return this.replyToClient(id, { code: GUARD_ERROR_CODE, message: "[paperclip-guard] no prompt is sent to a session that was not verified in this run" });
    }
    this.evidence.promptForwarded = true;
    this.forwardToAgent(JSON.stringify(message));
  }

  private observeUpdate(params: Json | null): void {
    const update = record(params?.update);
    if (update?.sessionUpdate !== "usage_update") return;
    const cost = finiteNumber(record(update.cost)?.amount);
    if (cost !== null) this.evidence.cumulativeCostUsd = cost;
  }

  private async agentResponse(message: Json, pending: Pending): Promise<void> {
    const error = record(message.error);
    switch (pending.method) {
      case "initialize": {
        const failure = error ? null : this.checkInitialize(record(message.result));
        if (failure) return this.refuse(message.id, failure);
        break;
      }
      case "session/new":
      case "session/load":
      case "session/resume": {
        if (error) this.observeSessionError(pending, error);
        else return void (await this.establish(message, pending));
        break;
      }
      case "session/prompt": {
        this.observePrompt(message);
        break;
      }
    }
    this.toClient(JSON.stringify(message));
  }

  private refuse(id: unknown, reason: string, unanswered = false): void {
    if (this.evidence.setupFailure === null) {
      this.evidence.setupFailure = reason;
      this.evidence.setupUnanswered = unanswered;
    }
    this.toClient(JSON.stringify({ jsonrpc: "2.0", id, error: { code: GUARD_ERROR_CODE, message: `[paperclip-guard] ${reason}` } }));
  }

  private checkInitialize(result: Json | null): string | null {
    this.evidence.agentVersion = acpAgentVersion(result);
    return checkInitializeResult(result, this.policy);
  }

  private observeSessionError(pending: Pending, error: Json): void {
    const code = finiteNumber(error.code);
    const requested = pending.params.sessionId;
    const data = record(error.data);
    const message = typeof error.message === "string" ? error.message : "";
    // A login Vibe asks for, or a configuration it rejects, is answered when the session is opened, not at the prompt.
    this.evidence.sessionError = { code, message, data };
    if (pending.method === "session/new") return;
    if (code === SESSION_BUSY_CODE) {
      this.evidence.sessionBusy = true;
    } else if (
      code === MISSING_SESSION_CODE &&
      typeof requested === "string" &&
      data?.session_id === requested &&
      message === `Session not found: ${requested}`
    ) {
      this.evidence.missingSessionId = requested;
      this.settleResume();
      return;
    }
    // Any other failure leaves the session's state unknown.
    this.markResumeUnverified(pending);
  }

  /**
   * From the moment a resume or load leaves for Vibe until its answer settles
   * it, the session's state is unknown. If the agent dies first, no response
   * ever tells the engine's retry (a new agent process, the same evidence) that
   * the session may still exist, so the flag is set up front, not on a failure.
   */
  private holdResume(): void {
    // Also when an earlier agent process left the flag set: this process's own answer (proof the session is gone, or a
    // session that was opened and verified) must be able to settle it, and a failure without proof sets it again.
    this.evidence.resumeFailedUnverified = true;
    this.resumePending = true;
  }

  /** The answer proved the session gone, or Vibe opened it and the policy was verified: nothing is unproven any more. */
  private settleResume(): void {
    if (!this.resumePending) return;
    this.resumePending = false;
    this.evidence.resumeFailedUnverified = false;
  }

  /** A failed resume or load that did not prove the session gone: no fresh session may replace it. */
  private markResumeUnverified(pending: Pending): void {
    if (pending.method === "session/new") return;
    this.resumePending = false;
    this.evidence.resumeFailedUnverified = true;
  }

  private async establish(message: Json, pending: Pending): Promise<void> {
    const result = record(message.result);
    const sessionId = pending.method === "session/new" ? result?.sessionId : pending.params.sessionId;
    if (typeof sessionId !== "string" || !sessionId) return this.refuse(message.id, "Vibe returned no session id");
    const failure = await this.enforce(sessionId, result?.configOptions);
    if (failure) {
      // A resume the guard itself refused did not prove the session gone either.
      this.markResumeUnverified(pending);
      return this.refuse(message.id, failure.reason, failure.unanswered);
    }
    const trust = record(record(result?._meta)?.workspace_trust)?.status;
    this.evidence.trustStatus = typeof trust === "string" ? trust : null;
    this.evidence.verifiedSessionId = sessionId;
    this.verified.add(sessionId);
    // An earlier agent process of this run (the engine retries a failed resume in a new one) may have been refused or found the session busy; a session that is verified now and can be prompted is what the run reports.
    this.evidence.setupFailure = null;
    this.evidence.setupUnanswered = false;
    this.evidence.sessionBusy = false;
    this.evidence.sessionError = null;
    this.settleResume();
    this.toClient(JSON.stringify(message));
  }

  /**
   * Sets and reads back the policy. Returns why it failed, or null. `opened` is the configuration the session
   * response advertised, if it carried any.
   */
  private async enforce(sessionId: string, opened?: unknown): Promise<EnforceFailure | null> {
    const { policy, evidence } = this;
    const steps: Array<{ configId: string; value: string; readBack: boolean }> = [
      { configId: "mode", value: policy.approvalMode, readBack: true },
      ...(policy.model ? [{ configId: "model", value: policy.model, readBack: true }] : []),
      ...(policy.thinking ? [{ configId: "thinking", value: policy.thinking, readBack: true }] : []),
      { configId: "max_turns", value: String(policy.maxTurns), readBack: false },
    ];
    // What Vibe offered before the step that follows: it takes any thinking value and adds it to the list it returns, so
    // the readback alone cannot tell a typo from a level. The model that was just set decides which levels exist.
    let offered: unknown = opened;
    for (const step of steps) {
      if (step.configId === "thinking") {
        const levels = offeredValues(offered, "thinking");
        if (levels && !levels.includes(step.value)) {
          return { reason: `Vibe offers thinking ${levels.join(", ").slice(0, 200)}, not ${step.value}`, unanswered: false };
        }
      }
      const response = await this.guardRequest("session/set_config_option", { sessionId, configId: step.configId, value: step.value });
      const error = record(response.error);
      if (error) {
        // Redact before the cut: a credential that straddles it would be halved, and the half no longer matches.
        const message = String(error.message ?? "error");
        const detail = (policy.redact ? policy.redact(message) : message).slice(0, 200);
        // A Vibe that exited or did not answer in time rejected nothing: that is not a statement about the configuration.
        return response.unanswered === true
          ? { reason: `Vibe did not answer ${step.configId}=${step.value}: ${detail}`, unanswered: true }
          : { reason: `Vibe rejected ${step.configId}=${step.value}: ${detail}`, unanswered: false };
      }
      if (step.readBack) {
        const options = Array.isArray(record(response.result)?.configOptions) ? (record(response.result)!.configOptions as unknown[]) : [];
        const current = options.map(record).find((option) => option?.id === step.configId)?.currentValue;
        if (current !== step.value) return { reason: `Vibe reports ${step.configId}=${String(current)} instead of ${step.value}`, unanswered: false };
        if (step.configId === "mode") evidence.applied.mode = step.value;
        if (step.configId === "model") evidence.applied.model = step.value;
        if (step.configId === "thinking") evidence.applied.thinking = step.value;
      } else {
        evidence.applied.maxTurns = policy.maxTurns;
      }
      offered = record(response.result)?.configOptions ?? offered;
    }
    return null;
  }

  private guardRequest(method: string, params: Json): Promise<Json> {
    const id = `${GUARD_REQUEST_PREFIX}${++this.guardSeq}`;
    return new Promise((resolve) => {
      if (this.closed) return resolve({ unanswered: true, error: { code: GUARD_ERROR_CODE, message: "Vibe exited" } });
      const timer = setTimeout(() => {
        this.guardRequests.delete(JSON.stringify(id));
        resolve({ unanswered: true, error: { code: GUARD_ERROR_CODE, message: `${method} timed out` } });
      }, this.policy.requestTimeoutMs ?? 30_000);
      this.guardRequests.set(JSON.stringify(id), (response) => {
        clearTimeout(timer);
        resolve(response);
      });
      this.forwardToAgent(JSON.stringify({ jsonrpc: "2.0", id, method, params }));
    });
  }

  private observePrompt(message: Json): void {
    const error = record(message.error);
    // The last answer decides: a prompt that Vibe answered after an earlier error is not a failed run.
    this.evidence.promptError = null;
    if (error) {
      this.evidence.promptError = {
        code: finiteNumber(error.code),
        message: typeof error.message === "string" ? error.message : "",
        data: record(error.data),
      };
      // The last answer decides here too: the stop reason and the counts of an earlier prompt are not this one's, and
      // would make the failed turn look answered and its usage complete.
      this.evidence.stopReason = null;
      this.evidence.promptUsage = null;
      return;
    }
    const result = record(message.result);
    // The last answer decides here too: an answer that carries no stop reason or no counts does not inherit an earlier prompt's.
    this.evidence.stopReason = typeof result?.stopReason === "string" ? result.stopReason : null;
    const usage = record(result?.usage);
    this.evidence.promptUsage = usage
      ? {
        inputTokens: finiteNumber(usage.inputTokens),
        outputTokens: finiteNumber(usage.outputTokens),
        totalTokens: finiteNumber(usage.totalTokens),
      }
      : null;
  }
}

/**
 * Replaces the child's stdin and stdout with guarded pipes. The engine's ACP
 * client only reads them through the `ChildProcess` it was handed, so the
 * guard needs no separate process and its policy and evidence never leave the
 * run's own closure.
 */
export function interpose(child: ChildProcess, policy: GuardPolicy, evidence: AcpEvidence): AcpWireGuard {
  const agentIn = child.stdin!;
  const agentOut = child.stdout!;
  const clientOut = new PassThrough();
  // Once the agent's stdout ended nothing more can be delivered. A late answer
  // (a setup refusal after the agent exited) must be dropped: writing after
  // `end()` raises an 'error' event that is unhandled when nobody listens.
  const guard = new AcpWireGuard(agentIn, (line) => {
    if (!clientOut.writableEnded && !clientOut.destroyed) clientOut.write(`${line}\n`);
  }, policy, evidence);
  const fromClient = new LineSplitter((line) => guard.fromClient(line));
  const fromAgent = new LineSplitter((line) => guard.fromAgent(line));
  const clientIn = new Writable({
    write(chunk, _encoding, callback) {
      fromClient.push(chunk);
      callback();
    },
    final(callback) {
      // A last message that has no newline is still a message: it goes out before the agent's stdin closes.
      fromClient.end();
      agentIn.end();
      callback();
    },
    destroy(error, callback) {
      agentIn.end();
      callback(error);
    },
  });
  // The engine only sees the replaced streams, so nothing else listens to the
  // real pipes: a write to an agent that already closed its stdin (EPIPE) would
  // be an uncaught exception in the host. The engine learns of the agent's end
  // from its exit and from the guarded stdout ending.
  agentIn.on("error", () => {});
  agentOut.on("error", () => clientOut.end());
  agentOut.on("data", (chunk) => fromAgent.push(chunk));
  agentOut.on("end", () => {
    fromAgent.end();
    clientOut.end();
  });
  child.once("exit", () => guard.close());
  Object.defineProperty(child, "stdin", { value: clientIn, configurable: true });
  Object.defineProperty(child, "stdout", { value: clientOut, configurable: true });
  return guard;
}
