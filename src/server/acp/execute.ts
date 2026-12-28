import fs from "node:fs/promises";
import path from "node:path";
import type { AdapterExecutionContext, AdapterExecutionResult } from "@paperclipai/adapter-utils";
import { createAcpxEngineExecutor } from "@paperclipai/adapter-utils/acpx-engine/execute";
import { ensureAbsoluteDirectory, ensureCommandResolvable, isForbiddenConfigEnvKey } from "@paperclipai/adapter-utils/server-utils";
import { type } from "../../metadata.js";
import { groupAlive, type SpawnMeta } from "../cancellation.js";
import { ensureDedicatedVibeHome, readConfig, type VibeAdapterConfig } from "../config.js";
import { asRecord } from "../parse.js";
import { parseAcpSessionParams, parseSessionParams } from "../session.js";
import { syncSkillsForRun } from "../skills.js";
import { UnsupportedExecutionTargetError, unsupportedExecutionTargetMessage } from "../target.js";
import { createEvidence, type AcpEvidence } from "./guard.js";
import { guardedRuntimeFactory, loadCreateAcpRuntime } from "./launch.js";
import { buildVibeLaunchEnv } from "./launch-env.js";
import { acpLookupEnv, ensurePrivateStateDir, isSupportedVibeAcpVersion, readAcpSettings, type AcpSettings } from "./settings.js";
import { hostSecrets, redactDeep, redactedLog, redactor, secretValues } from "./redact.js";
import { mapAcpResult, usageIsComplete } from "./result.js";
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
 * The session identity the host stores and hands back on the next run. It is
 * ids, paths and hashes, never credentials, and it must come back unchanged:
 * redacting a path or id that happens to contain a secret-looking value (a URL
 * password such as `postgres`) would corrupt the stored session.
 */
const SESSION_IDENTITY_FIELDS = new Set<string>(["sessionParams", "sessionId", "sessionDisplayId"]);

/**
 * Fields the host switches on: codes and the billing identity. They are never
 * free text, and a short secret that is also a word in one (a password
 * `mistral` against the provider `mistral`) would rewrite the value the host
 * reads.
 */
const CONTROL_FIELDS = new Set<string>(["errorCode", "errorFamily", "provider", "biller", "billingType", "usageBasis", "retryNotBefore", "executionRecovery", "signal", "model"]);

/** Redacts the strings of `resultJson`, except the stop acknowledgement (its state and time are read by the host, never free text). */
function redactResultJson(value: unknown, redact: (text: string) => string): unknown {
  const record = asRecord(value);
  if (record === null || !("executionCancellation" in record)) return redactDeep(value, redact);
  return { ...redactDeep(record, redact), executionCancellation: record.executionCancellation };
}

/** Redacts every string in a result except the session identity and the fields the host switches on. */
function redactResult(result: AdapterExecutionResult, redact: (text: string) => string): AdapterExecutionResult {
  return Object.fromEntries(
    Object.entries(result).map(([key, value]) => [
      key,
      SESSION_IDENTITY_FIELDS.has(key) || CONTROL_FIELDS.has(key) ? value : key === "resultJson" ? redactResultJson(value, redact) : redactDeep(value, redact),
    ]),
  ) as unknown as AdapterExecutionResult;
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

/** Refuses the environment keys Paperclip manages, as the CLI engine does before it creates anything. */
function assertNoManagedEnv(config: Pick<VibeAdapterConfig, "env">): void {
  for (const key of Object.keys(config.env)) {
    if (isForbiddenConfigEnvKey(key)) throw new Error(`Environment variable ${key} is managed by Paperclip`);
  }
}

function engineConfig(config: VibeAdapterConfig, settings: AcpSettings): Record<string, unknown> {
  const env: Record<string, string> = { ...config.env };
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

/** The host's stop request, completed. */
const acknowledgedStop = (forced: boolean) => ({ executionCancellation: { state: "acknowledged", acknowledgedAt: new Date().toISOString(), forced } });

/** A run that was stopped (by the deadline or the host) and returned no outcome of its own. */
function stoppedResult(timedOut: boolean, timeoutSec: number, cancelMessage: string, extra: Partial<AdapterExecutionResult>): AdapterExecutionResult {
  return {
    exitCode: null,
    signal: null,
    timedOut,
    errorCode: timedOut ? "vibe_timeout" : "cancelled",
    errorMessage: timedOut ? `Vibe timed out after ${timeoutSec} seconds` : cancelMessage,
    errorFamily: null,
    ...extra,
    clearSession: false,
  };
}

/** Stopped before the engine started anything: replay is safe. */
function stoppedBeforeStart(timedOut: boolean, timeoutSec: number): AdapterExecutionResult {
  // No process of this run exists yet, so a cancel is complete as it is acknowledged (as the CLI engine and the shared engine do).
  return stoppedResult(timedOut, timeoutSec, "Stopped before provider startup", {
    executionRecovery: { kind: "bootstrap", providerWorkStarted: false },
    ...(timedOut ? {} : { resultJson: acknowledgedStop(false) }),
  });
}

/**
 * An error surfaced once the run was already stopped, after an agent had started:
 * the stop is what the run reports (as the CLI engine's `execute` does), not a
 * setup error. A prompt may have reached Vibe, so no replay is authorized, and the
 * stop is acknowledged only when the host asked for it and every process is gone.
 */
function stoppedAfterStart(timedOut: boolean, timeoutSec: number, acknowledged: boolean, forced: boolean): AdapterExecutionResult {
  // A model request may be in flight that nothing reports, so the usage that is not here is not known to be none.
  return stoppedResult(timedOut, timeoutSec, "Run cancelled by operator", { usageComplete: false, ...(!timedOut && acknowledged ? { resultJson: acknowledgedStop(forced) } : {}) });
}

/** How the engine reports the run's timeout: it was given none, because the adapter keeps the one deadline itself. */
const ENGINE_NO_TIMEOUT_LINE = "[paperclip] Adapter execution timeout: none";

/** Says what really bounds the run instead of the engine's "none". */
function withRealTimeoutLine(log: AdapterExecutionContext["onLog"], timeoutSec: number): AdapterExecutionContext["onLog"] {
  return (stream, chunk) =>
    stream === "stderr" && chunk.startsWith(ENGINE_NO_TIMEOUT_LINE)
      ? log(stream, `[paperclip] Adapter execution timeout: timeoutSec=${timeoutSec} (configured via adapterConfig.timeoutSec, enforced by the adapter over the whole run).\n`)
      : log(stream, chunk);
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
  // What the host hands the run joins once it is read; until then nothing is known, and reading it is part of the run, so a failure is a result.
  const redaction: RunRedaction = { redact: redactor([]) };
  try {
    const host = hostSecrets(ctx);
    redaction.redact = redactor(host);
    return await executeAcpInternal(ctx, redaction, host);
  } catch (error) {
    return setupError(error, redaction.redact);
  }
}

async function executeAcpInternal(ctx: AdapterExecutionContext, redaction: RunRedaction, host: readonly string[]): Promise<AdapterExecutionResult> {
  const targetError = unsupportedExecutionTargetMessage(ctx.executionTarget, ctx.executionTransport?.remoteExecution);
  if (targetError) throw new UnsupportedExecutionTargetError(targetError);
  await ctx.onCancellationReady?.();

  const scope = { agentId: ctx.agent.id, companyId: ctx.agent.companyId };
  const config = readConfig(ctx.config, scope);
  // A failure from here on can name config values, so their secrets are known now.
  redaction.redact = redactor(secretValues(host, config));
  const settings = readAcpSettings(config, ctx.config, scope);
  const deadline = startDeadline(ctx.signal, config.timeoutSec);
  const stopped = () => deadline.signal.aborted;
  // Declared ahead of the run so that an error which surfaces after a stop can tell whether any agent was ever started.
  let agentStarted = false;
  const agentGroups = new Set<number>();
  const leftovers: ReapReport = { found: 0, forced: 0, survivors: 0 };
  const stoppedRun = () => stoppedAfterStart(deadline.timedOut, config.timeoutSec, ctx.signal?.aborted === true && leftovers.survivors === 0, leftovers.forced > 0);
  try {
    if (stopped()) return stoppedBeforeStart(deadline.timedOut, config.timeoutSec);
    // Before anything is created: a run that cannot start leaves nothing behind (the state directory, the home and the skill links).
    assertNoManagedEnv(config);
    await ensureAbsoluteDirectory(config.cwd);
    // As the CLI engine's support check does: an agent command that is not there is a configuration failure of this adapter, found
    // before anything is created, not the engine's own start failure (which carries no error family).
    await ensureCommandResolvable(settings.acpCommand, config.cwd, acpLookupEnv(config));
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
    const redact = redactor([...launch.secrets, ...secretValues(host, config)]);
    redaction.redact = redact;
    const hostLog = redactedLog(withRealTimeoutLine(ctx.onLog, config.timeoutSec), redact);
    const createAcpRuntime = await loadCreateAcpRuntime();
    const hasMcp = mcpServers.length > 0;
    // The engine runs in the directory `context.paperclipWorkspace` names, whatever `cwd` it is configured with. This
    // adapter validates and runs in `config.cwd`, as the CLI engine does, so the host's workspace hints are not handed over.
    // The host's cancellation opt-in was made once, above: the engine would repeat it for every attempt it runs.
    const { runtimeMcp: _runtimeMcp, onCancellationReady: _cancellationReady, context: hostContext, ...base } = ctx;
    const { paperclipWorkspace: _workspace, paperclipWorkspaces: _workspaces, ...context } = hostContext;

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
        // The invocation record names this adapter, not the engine's default.
        adapterType: type,
        createRuntime: guardedRuntimeFactory(createAcpRuntime, {
          evidence,
          launchEnv: launch.env,
          onAgentSpawn: (pid) => {
            agentStarted = true;
            agentGroups.add(pid);
          },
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
            redact,
            // Params without a session id (nothing to resume by) are as good as none: the engine's own record must not be reopened for them.
            refuseResume: typeof stored?.acpSessionId !== "string",
            // Paperclip's session is the only one that may be reopened: the engine's own record of a run under another configuration is not.
            ...(typeof stored?.acpSessionId === "string" ? { resumeOnly: stored.acpSessionId } : {}),
          },
        }),
        warmHandles: new Map(),
        resolveBillingIdentity: (run) => {
          const key = (run.config.env as Record<string, unknown> | undefined)?.MISTRAL_API_KEY;
          return { ...MISTRAL_BILLING, billingType: typeof key === "string" && key.trim() ? "metered_api" : "unknown" };
        },
      });
      const onMeta = ctx.onMeta;
      const onUsage = ctx.onUsage;
      const engineCtx: AdapterExecutionContext = {
        ...base,
        context,
        config: engineConfig(config, settings),
        runtime: { ...ctx.runtime, sessionParams: stored, sessionId: null },
        signal: deadline.signal,
        onLog: hostLog.log,
        // The engine masks env values by key name only; a URL password under any other name would reach the host's record of the invocation.
        // The adapter type names the adapter, not a credential: a secret that is also a word in it (`mistral`) must not rename it.
        ...(onMeta ? { onMeta: (meta: Parameters<typeof onMeta>[0]) => onMeta({ ...redactDeep(meta, redact), adapterType: meta.adapterType }) } : {}),
        // The engine calls the usage of a stopped turn complete when the agent reports a total afterwards; the result says
        // otherwise, and a receipt the host reads as final must not claim more than the result does.
        ...(onUsage
          ? {
            onUsage: (receipt: Parameters<typeof onUsage>[0]) =>
              onUsage({ ...receipt, complete: receipt.complete && usageIsComplete(evidence, deadline.signal.aborted || evidence.stopReason === "cancelled") }),
          }
          : {}),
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
        await hostLog.flush().catch(() => {});
        await reapAgents();
      }
    };

    // Only an ACP-shaped stored session can resume; a CLI session id is not
    // handed over, so switching engines starts fresh with the full prompt. The
    // same holds when Paperclip stored nothing: a reset session stays reset.
    const storedParams = parseAcpSessionParams(ctx.runtime.sessionParams);
    const legacySession = !storedParams && parseSessionParams(ctx.runtime.sessionParams) !== null;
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
      if (outcome.evidence.missingSessionId !== null && !outcome.evidence.promptForwarded) {
        if (deadline.signal.aborted) {
          // The stop arrived while the first attempt was being cleaned up, after its facts were read. No retry follows, so the run reports the stop.
          const hostCancelled = ctx.signal?.aborted === true;
          // The engine finished that attempt without seeing the stop, so it acknowledged nothing. Its agent is gone and the
          // leftovers were stopped with it (the result mapper withholds the acknowledgement if any survived).
          const result = hostCancelled && outcome.result.resultJson?.executionCancellation === undefined
            ? { ...outcome.result, resultJson: { ...outcome.result.resultJson, ...acknowledgedStop(leftovers.forced > 0) } }
            : outcome.result;
          outcome = { ...outcome, result, deadlineTimedOut: deadline.timedOut, hostCancelled };
        } else {
          // Only the stored session's own absence is proof that it is gone; a record of another session that the guard refused is not.
          const storedMissing = storedParams !== null && outcome.evidence.missingSessionId === storedParams.acpSessionId;
          if (storedMissing) recoveredSessionId = outcome.evidence.missingSessionId;
          const reason = legacySession
            ? "The stored session belongs to the CLI engine"
            : storedMissing
              ? "The stored Vibe session no longer exists"
              : "The engine's own session record was not reopened";
          // A notice: a log sink that fails must not turn the retry it announces into a setup error, like the leftover-process notice.
          await ctx.onLog("stderr", `[paperclip-vibe] ${reason}; starting a fresh session\n`).catch(() => {});
          // The call can be the one that sees the stop (a sink that fails as the host cancels): the stop is what the run
          // reports, and no replacement session starts. An agent has run by now, so no replay is authorized either.
          if (stopped()) return stoppedRun();
          outcome = await attempt(null);
        }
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
  } catch (error) {
    // Abort-dominant, as the CLI engine's `execute`: once the run was stopped, an error that surfaces (a host callback that
    // failed while it was being cancelled, an engine that threw on the abort) is the stop, not a configuration problem.
    if (!stopped()) throw error;
    // No agent ever started: nothing ran, so replay is safe.
    if (!agentStarted) return stoppedBeforeStart(deadline.timedOut, config.timeoutSec);
    return stoppedRun();
  } finally {
    deadline.dispose();
  }
}
