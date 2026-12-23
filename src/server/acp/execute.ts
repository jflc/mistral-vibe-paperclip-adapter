import fs from "node:fs/promises";
import path from "node:path";
import { redactDiagnosticText, type AdapterExecutionContext, type AdapterExecutionResult } from "@paperclipai/adapter-utils";
import { createAcpxEngineExecutor } from "@paperclipai/adapter-utils/acpx-engine/execute";
import { ensureAbsoluteDirectory, isForbiddenConfigEnvKey, redactEnvForLogs } from "@paperclipai/adapter-utils/server-utils";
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

/** Exact secret values first, then the shared pattern redaction (URL passwords, bearer tokens, `key=value`). */
/** Redacts every string anywhere in a result, nested diagnostics included. */
function redactDeep<T>(value: T, redact: (text: string) => string): T {
  if (typeof value === "string") return redact(value) as T;
  if (Array.isArray(value)) return value.map((entry) => redactDeep(entry, redact)) as T;
  if (value !== null && typeof value === "object") {
    return Object.fromEntries(Object.entries(value).map(([key, entry]) => [key, redactDeep(entry, redact)])) as T;
  }
  return value;
}

function redactor(secrets: readonly string[]) {
  const values = secrets.filter((value) => value.length >= 6);
  return (text: string) => redactDiagnosticText(values.reduce((acc, value) => acc.split(value).join("[redacted]"), text));
}

/** The engine writes the agent's stderr below its state dir; keep run tokens out of it. */
async function scrubRunStderr(stateDir: string, runId: string, redact: (text: string) => string): Promise<void> {
  const file = path.join(stateDir, "run-stderr", `${runId}.log`);
  try {
    const text = await fs.readFile(file, "utf8");
    const clean = redact(text);
    if (clean !== text) await fs.writeFile(file, clean, { mode: 0o600 });
  } catch {
    // No stderr file, nothing to scrub.
  }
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

function setupError(error: unknown): AdapterExecutionResult {
  return {
    exitCode: null,
    signal: null,
    timedOut: false,
    errorMessage: error instanceof Error ? error.message : String(error),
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

export async function executeAcp(ctx: AdapterExecutionContext): Promise<AdapterExecutionResult> {
  try {
    return await executeAcpInternal(ctx);
  } catch (error) {
    return setupError(error);
  }
}

async function executeAcpInternal(ctx: AdapterExecutionContext): Promise<AdapterExecutionResult> {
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
    // The engine keeps its own record of the session, which it reopens even
    // when Paperclip stored no ACP params. After an engine switch that record is
    // stale next to the session Paperclip tracks, so the first attempt must not
    // resume anything: the engine starts a fresh session with the full prompt.
    const attempt = async (stored: Record<string, unknown> | null, refuseResume = false): Promise<Attempt> => {
      const evidence = createEvidence();
      const executor = createAcpxEngineExecutor({
        createRuntime: guardedRuntimeFactory(createAcpRuntime, {
          evidence,
          launchEnv: launch.env,
          onAgentSpawn: (pid) => agentGroups.add(pid),
          redact,
          policy: {
            approvalMode: settings.approvalMode,
            model: config.model,
            thinking: config.thinking,
            maxTurns: config.maxTurns,
            requiresMcp: hasMcp,
            isSupportedVersion: isSupportedVibeAcpVersion,
            refuseResume,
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
      };
      try {
        const result = await executor(engineCtx);
        return { result, evidence, deadlineTimedOut: deadline.timedOut, hostCancelled: ctx.signal?.aborted === true };
      } finally {
        await reapAgents();
      }
    };

    // Only an ACP-shaped stored session can resume; a CLI session id is not
    // handed over, so switching engines starts fresh with the full prompt.
    const storedParams = parseAcpSessionParams(ctx.runtime.sessionParams);
    const legacySession = !storedParams && Boolean(ctx.runtime.sessionParams);
    let outcome: Attempt;
    let recoveredSessionId: string | null = null;
    try {
      outcome = await attempt(storedParams, legacySession);
      // The engine does not recover from a missing session. Vibe's own "not
      // found" for exactly the id it was asked to resume (the guard matches it),
      // before any prompt left, is the only reason to start a fresh session: the
      // full prompt and handoff are rebuilt. The engine can resume from its own
      // saved record even when Paperclip stored no params, so this does not
      // depend on them.
      if (outcome.evidence.missingSessionId !== null && !outcome.evidence.promptForwarded && !deadline.signal.aborted) {
        if (!legacySession) recoveredSessionId = outcome.evidence.missingSessionId;
        await ctx.onLog("stderr", `[paperclip-vibe] ${legacySession ? "The stored session belongs to the CLI engine" : "The stored Vibe session no longer exists"}; starting a fresh session\n`);
        outcome = await attempt(null);
      }
    } finally {
      // Also when the engine threw: its stderr log can hold run credentials.
      await scrubRunStderr(settings.stateDir, ctx.runId, redact);
    }
    if (leftovers.found > 0) {
      await ctx.onLog("stderr", `[paperclip-vibe] Stopped ${leftovers.found} leftover process group(s) after the run${leftovers.survivors > 0 ? `; ${leftovers.survivors} could not be stopped` : ""}\n`).catch(() => {});
    }
    return redactDeep(mapAcpResult(outcome.result, {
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
