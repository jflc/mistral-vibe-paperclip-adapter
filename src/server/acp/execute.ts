import fs from "node:fs/promises";
import path from "node:path";
import { redactDiagnosticText, type AdapterExecutionContext, type AdapterExecutionResult } from "@paperclipai/adapter-utils";
import { createAcpxEngineExecutor } from "@paperclipai/adapter-utils/acpx-engine/execute";
import { ensureAbsoluteDirectory, isForbiddenConfigEnvKey, redactEnvForLogs } from "@paperclipai/adapter-utils/server-utils";
import { groupAlive, type SpawnMeta } from "../cancellation.js";
import { ensureDedicatedVibeHome, readConfig, type VibeAdapterConfig } from "../config.js";
import { parseAcpSessionParams } from "../session.js";
import { syncSkillsForRun } from "../skills.js";
import { UnsupportedExecutionTargetError, unsupportedExecutionTargetMessage } from "../target.js";
import { createEvidence, type AcpEvidence } from "./guard.js";
import { guardedRuntimeFactory, loadCreateAcpRuntime } from "./launch.js";
import { buildVibeLaunchEnv } from "./launch-env.js";
import { ensurePrivateStateDir, isSupportedVibeAcpVersion, readAcpSettings, type AcpSettings } from "./settings.js";
import { mapAcpResult } from "./result.js";
import { reapProcessGroups, type ReapReport } from "./reap.js";

const MISTRAL_BILLING = { provider: "mistral", biller: "mistral" } as const;

/**
 * One end-to-end bound over the whole run: preflight, handshake, turn and
 * cleanup requests. It combines the host's cancellation with a single timer,
 * and records which of the two ended the run.
 */
function startDeadline(parent: AbortSignal | undefined, timeoutSec: number) {
  const controller = new AbortController();
  let timedOut = false;
  const onParentAbort = () => controller.abort(parent?.reason);
  parent?.addEventListener("abort", onParentAbort, { once: true });
  if (parent?.aborted) controller.abort(parent.reason);
  const timer = setTimeout(() => {
    timedOut = true;
    controller.abort(new Error("timeout"));
  }, timeoutSec * 1000);
  return {
    signal: controller.signal,
    /** The deadline fired and the host had not cancelled. */
    get timedOut() {
      return timedOut && !parent?.aborted;
    },
    dispose() {
      clearTimeout(timer);
      parent?.removeEventListener("abort", onParentAbort);
    },
  };
}

/**
 * Credentials this run holds besides the MCP tokens: the Paperclip run token
 * and the env values the CLI engine's own log redaction treats as secret.
 */
function secretValues(ctx: AdapterExecutionContext, config: VibeAdapterConfig): string[] {
  const shown = redactEnvForLogs(config.env);
  const configured = Object.entries(config.env).filter(([key, value]) => shown[key] !== value).map(([, value]) => value);
  return [...(ctx.authToken ? [ctx.authToken] : []), ...configured, ...Object.values(config.env).flatMap(urlPassword)];
}

/** The password inside `scheme://user:password@host`, which no key name gives away. */
function urlPassword(value: string): string[] {
  try {
    const password = decodeURIComponent(new URL(value).password);
    return password ? [password] : [];
  } catch {
    return [];
  }
}

/** Redacts every string anywhere in a value, nested diagnostics included. */
function redactDeep<T>(value: T, redact: (text: string) => string): T {
  if (typeof value === "string") return redact(value) as T;
  if (Array.isArray(value)) return value.map((entry) => redactDeep(entry, redact)) as T;
  if (value !== null && typeof value === "object") {
    return Object.fromEntries(Object.entries(value).map(([key, entry]) => [key, redactDeep(entry, redact)])) as T;
  }
  return value;
}

/**
 * The session identity the host stores and hands back on the next run. It is
 * ids, paths and hashes, never credentials, and it must come back unchanged:
 * redacting a path or id that happens to contain a secret-looking value (a URL
 * password such as `postgres`) would corrupt the stored session.
 */
const SESSION_IDENTITY_FIELDS = new Set<string>(["sessionParams", "sessionId", "sessionDisplayId"]);

/** Redacts every string in a result except the session identity. */
function redactResult(result: AdapterExecutionResult, redact: (text: string) => string): AdapterExecutionResult {
  return Object.fromEntries(
    Object.entries(result).map(([key, value]) => [key, SESSION_IDENTITY_FIELDS.has(key) ? value : redactDeep(value, redact)]),
  ) as unknown as AdapterExecutionResult;
}

/**
 * The forms a secret takes in output: as it is, JSON-escaped (log lines are
 * JSON, so a value with a quote, backslash or newline appears escaped), and
 * for a multi-line value such as a key, each line on its own (output is
 * redacted line by line, so the whole value never appears in one piece).
 */
function secretForms(secret: string): string[] {
  const lines = secret.split(/\r?\n/).map((line) => line.trim());
  return [secret, JSON.stringify(secret).slice(1, -1), ...(lines.length > 1 ? lines : [])];
}

/**
 * Exact secret values first, longest first so a secret that contains another
 * is replaced whole, then the shared pattern redaction (URL passwords, bearer
 * tokens, `key=value`).
 */
export function redactor(secrets: readonly string[]) {
  const values = [...new Set(secrets.flatMap(secretForms))].filter((value) => value.length >= 6).sort((a, b) => b.length - a.length);
  const redact = (text: string) => redactDiagnosticText(values.reduce((acc, value) => acc.split(value).join("[redacted]"), text));
  // A stream that holds text back needs to know how much of a credential can still be pending.
  return Object.assign(redact, { longest: values[0]?.length ?? 0 });
}

/** The engine writes the agent's stderr below its state dir; keep run tokens out of it. */
async function scrubRunStderr(stateDir: string, runId: string, redact: (text: string) => string): Promise<void> {
  const file = path.join(stateDir, "run-stderr", `${runId}.log`);
  let text: string;
  try {
    text = await fs.readFile(file, "utf8");
  } catch {
    return; // No stderr file, nothing to scrub.
  }
  const clean = redact(text);
  if (clean === text) return;
  // A log that cannot be rewritten must not stay behind with the credential in it.
  await fs.writeFile(file, clean, { mode: 0o600 }).catch(() => fs.rm(file, { force: true })).catch(() => {});
}

function engineConfig(config: VibeAdapterConfig, settings: AcpSettings): Record<string, unknown> {
  const env: Record<string, string> = {};
  for (const [key, value] of Object.entries(config.env)) {
    if (isForbiddenConfigEnvKey(key)) throw new Error(`Environment variable ${key} is managed by Paperclip`);
    env[key] = value;
  }
  env.VIBE_HOME = config.vibeHome;
  // An allowlist, never a spread of ctx.config: `agent` means a Vibe profile
  // here but an ACP agent id in the engine, and the engine's own policy,
  // timeout and warm-handle settings must not be user-controlled.
  return {
    agent: "custom",
    agentCommand: settings.acpCommand,
    mode: "persistent",
    permissionMode: "deny-all",
    nonInteractivePermissions: "deny",
    // The adapter owns the single deadline; the engine's own timer stays off.
    timeoutSec: 0,
    graceSec: config.graceSec,
    warmHandleIdleMs: 0,
    cwd: config.cwd,
    stateDir: settings.stateDir,
    env,
    ...(config.promptTemplate.trim() ? { promptTemplate: config.promptTemplate } : {}),
  };
}

function setupError(error: unknown, redact: (text: string) => string): AdapterExecutionResult {
  return {
    exitCode: null,
    signal: null,
    timedOut: false,
    errorMessage: redact(error instanceof Error ? error.message : String(error)),
    errorCode: error instanceof UnsupportedExecutionTargetError ? "unsupported_execution_target" : "vibe_adapter_setup_error",
    errorFamily: "configuration",
    clearSession: false,
  };
}

/** Stopped before the engine started anything: replay is safe. */
function stoppedBeforeStart(timedOut: boolean, timeoutSec: number): AdapterExecutionResult {
  return {
    exitCode: null,
    signal: null,
    timedOut,
    errorCode: timedOut ? "vibe_timeout" : "cancelled",
    errorMessage: timedOut ? `Vibe timed out after ${timeoutSec} seconds` : "Stopped before provider startup",
    errorFamily: null,
    executionRecovery: { kind: "bootstrap", providerWorkStarted: false },
    clearSession: false,
  };
}

/** One engine run plus the facts that must be read the moment it returns. */
interface Attempt {
  result: AdapterExecutionResult;
  evidence: AcpEvidence;
  /** Read before the cleanup that follows, which can outlast the deadline or see a late cancel. */
  deadlineTimedOut: boolean;
  hostCancelled: boolean;
}

/** What the failure path may use to keep the run's credentials out of an error message. */
interface RunRedaction {
  redact: (text: string) => string;
}

export async function executeAcp(ctx: AdapterExecutionContext): Promise<AdapterExecutionResult> {
  // The run token is known before anything can fail; the rest joins once the run's secrets are.
  const redaction: RunRedaction = { redact: redactor(ctx.authToken ? [ctx.authToken] : []) };
  try {
    return await executeAcpInternal(ctx, redaction);
  } catch (error) {
    return setupError(error, redaction.redact);
  }
}

async function executeAcpInternal(ctx: AdapterExecutionContext, redaction: RunRedaction): Promise<AdapterExecutionResult> {
  const targetError = unsupportedExecutionTargetMessage(ctx.executionTarget, ctx.executionTransport?.remoteExecution);
  if (targetError) throw new UnsupportedExecutionTargetError(targetError);
  await ctx.onCancellationReady?.();

  const scope = { agentId: ctx.agent.id, companyId: ctx.agent.companyId };
  const config = readConfig(ctx.config, scope);
  const settings = readAcpSettings(config, ctx.config, scope);
  const deadline = startDeadline(ctx.signal, config.timeoutSec);
  try {
    const stopped = () => deadline.signal.aborted;
    if (stopped()) return stoppedBeforeStart(deadline.timedOut, config.timeoutSec);
    await ensureAbsoluteDirectory(config.cwd);
    await ensurePrivateStateDir(settings.stateDir);
    // Before any Vibe process, so none runs in a home that is not yet private.
    if (await ensureDedicatedVibeHome(config)) {
      await ctx.onLog("stderr", `[paperclip-vibe] Using dedicated Vibe home ${config.vibeHome}\n`);
    }
    if (stopped()) return stoppedBeforeStart(deadline.timedOut, config.timeoutSec);
    // The reconciler takes the per-home lock and checks its postconditions
    // before returning; selected skills are not given to the engine, because
    // for a custom agent they would only change its session fingerprint.
    try {
      await syncSkillsForRun(ctx.config, ctx.onLog, scope, deadline.signal);
    } catch (error) {
      // The run ended while it waited for another sync of this home; nothing was changed.
      if (stopped()) return stoppedBeforeStart(deadline.timedOut, config.timeoutSec);
      throw error;
    }
    if (stopped()) return stoppedBeforeStart(deadline.timedOut, config.timeoutSec);

    const mcpServers = ctx.runtimeMcp?.getServers() ?? [];
    const launch = buildVibeLaunchEnv({
      enabledTools: config.enabledTools,
      disabledTools: config.disabledTools,
      mcpServers,
    });
    const redact = redactor([...launch.secrets, ...secretValues(ctx, config)]);
    redaction.redact = redact;
    const createAcpRuntime = await loadCreateAcpRuntime();
    const hasMcp = mcpServers.length > 0;
    const { runtimeMcp: _runtimeMcp, ...base } = ctx;

    const agentGroups = new Set<number>();
    const leftovers: ReapReport = { found: 0, forced: 0, survivors: 0 };
    // Whatever the agent's tools left behind goes with its attempt. Reaping
    // right after it, not at the end of the run, keeps the group id with the
    // agent that owned it: once a group is empty its id can be handed to an
    // unrelated process.
    const reapAgents = async () => {
      const report = await reapProcessGroups(agentGroups, Math.max(1, config.graceSec) * 1000);
      agentGroups.clear();
      leftovers.found += report.found;
      leftovers.forced += report.forced;
      leftovers.survivors += report.survivors;
    };
    // The engine keeps its own record of the session, which it reopens whenever
    // it is given no stored params. Without ACP params from Paperclip (a first
    // run, a session reset or cleared, or params from the CLI engine) that
    // record is stale next to the session Paperclip tracks, so such an attempt
    // refuses every resume: the engine starts a fresh session with the full prompt.
    const attempt = async (stored: Record<string, unknown> | null): Promise<Attempt> => {
      const evidence = createEvidence();
      const executor = createAcpxEngineExecutor({
        createRuntime: guardedRuntimeFactory(createAcpRuntime, {
          evidence,
          launchEnv: launch.env,
          onAgentSpawn: (pid) => agentGroups.add(pid),
          // A group that is empty once its agent is gone has nothing to reap, and
          // its id may be handed to an unrelated process before the attempt ends.
          onAgentExit: (pid) => {
            if (!groupAlive(pid)) agentGroups.delete(pid);
          },
          redact,
          policy: {
            approvalMode: settings.approvalMode,
            model: config.model,
            thinking: config.thinking,
            maxTurns: config.maxTurns,
            requiresMcp: hasMcp,
            isSupportedVersion: isSupportedVibeAcpVersion,
            refuseResume: stored === null,
          },
        }),
        warmHandles: new Map(),
        resolveBillingIdentity: (run) => {
          const key = (run.config.env as Record<string, unknown> | undefined)?.MISTRAL_API_KEY;
          return { ...MISTRAL_BILLING, billingType: typeof key === "string" && key.trim() ? "metered_api" : "unknown" };
        },
      });
      const engineCtx: AdapterExecutionContext = {
        ...base,
        config: engineConfig(config, settings),
        runtime: { ...ctx.runtime, sessionParams: stored, sessionId: null },
        signal: deadline.signal,
        onLog: (stream, chunk) => ctx.onLog(stream, redact(chunk)),
        // The engine masks env values by key name only; a URL password under any other name would reach the host's record of the invocation.
        ...(ctx.onMeta ? { onMeta: (meta: Parameters<NonNullable<AdapterExecutionContext["onMeta"]>>[0]) => ctx.onMeta!(redactDeep(meta, redact)) } : {}),
        // The agent is started as the leader of its own process group, but the
        // engine reports no group; without it the host can only signal the pid.
        ...(ctx.onSpawn && process.platform !== "win32"
          ? { onSpawn: (meta: SpawnMeta) => ctx.onSpawn!({ ...meta, processGroupId: meta.processGroupId ?? meta.pid }) }
          : {}),
      };
      try {
        const result = await executor(engineCtx);
        return { result, evidence, deadlineTimedOut: deadline.timedOut, hostCancelled: ctx.signal?.aborted === true };
      } finally {
        await reapAgents();
      }
    };

    // Only an ACP-shaped stored session can resume; a CLI session id is not
    // handed over, so switching engines starts fresh with the full prompt. The
    // same holds when Paperclip stored nothing: a reset session stays reset.
    const storedParams = parseAcpSessionParams(ctx.runtime.sessionParams);
    const legacySession = !storedParams && Boolean(ctx.runtime.sessionParams);
    let outcome: Attempt;
    let recoveredSessionId: string | null = null;
    try {
      outcome = await attempt(storedParams);
      // The engine does not recover from a missing session. Vibe's own "not
      // found" for exactly the id it was asked to resume (the guard matches it),
      // before any prompt left, is the only reason to start a fresh session: the
      // full prompt and handoff are rebuilt. The engine can resume from its own
      // saved record even when Paperclip stored no params, so this does not
      // depend on them. The replacement must not reopen that record either.
      if (outcome.evidence.missingSessionId !== null && !outcome.evidence.promptForwarded && !deadline.signal.aborted) {
        if (storedParams !== null) recoveredSessionId = outcome.evidence.missingSessionId;
        const reason = legacySession
          ? "The stored session belongs to the CLI engine"
          : storedParams !== null
            ? "The stored Vibe session no longer exists"
            : "The engine's own session record was not reopened";
        await ctx.onLog("stderr", `[paperclip-vibe] ${reason}; starting a fresh session\n`);
        outcome = await attempt(null);
      }
    } finally {
      // Also when the engine threw: its stderr log can hold run credentials.
      await scrubRunStderr(settings.stateDir, ctx.runId, redact);
    }
    if (leftovers.found > 0) {
      await ctx.onLog("stderr", `[paperclip-vibe] Stopped ${leftovers.found} leftover process group(s) after the run${leftovers.survivors > 0 ? `; ${leftovers.survivors} could not be stopped` : ""}\n`).catch(() => {});
    }
    return redactResult(mapAcpResult(outcome.result, {
      evidence: outcome.evidence,
      config,
      settings,
      previousSession: storedParams,
      deadlineTimedOut: outcome.deadlineTimedOut,
      hostCancelled: outcome.hostCancelled,
      redact,
      legacySession,
      recoveredSessionId,
      reaped: leftovers,
    }), redact);
  } finally {
    deadline.dispose();
  }
}
