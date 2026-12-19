import { randomUUID } from "node:crypto";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import type { AdapterExecutionContext, AdapterExecutionResult } from "@paperclipai/adapter-utils";
import {
  DEFAULT_PAPERCLIP_AGENT_PROMPT_TEMPLATE,
  ensureAbsoluteDirectory,
  joinPromptSections,
  redactEnvForLogs,
  renderPaperclipWakePrompt,
  renderTemplate,
  runChildProcess,
} from "@paperclipai/adapter-utils/server-utils";
import { type } from "../metadata.js";
import { createRunCancellation, RunCancelledError, type RunCancellation } from "./cancellation.js";
import { readConfig, type VibeAdapterConfig } from "./config.js";
import { parseVibeExport, parseVibeStreamingOutput, type VibeExportMetadata } from "./parse.js";
import {
  createAttemptOutputTap,
  describeResumeDisposition,
  type AttemptOutputTap,
  type ResumeDisposition,
  type ResumeDispositionReason,
  type VibeResumeEvidence,
} from "./retry.js";
import { buildEnvironment, assertVibeSupport, buildVibeArgs } from "./runtime.js";
import { canResumeSession, createSessionParams, parseSessionParams, type VibeSessionParams } from "./session.js";
import { syncSkillsForRun } from "./skills.js";
import { UnsupportedExecutionTargetError, unsupportedExecutionTargetMessage } from "./target.js";

interface AttemptResult {
  proc: Awaited<ReturnType<typeof runChildProcess>>;
  metadata: VibeExportMetadata | null;
  exportShowsWork: boolean;
  stream: ReturnType<typeof parseVibeStreamingOutput>;
  /** Null when a new session was never opened, so there is nothing to store. */
  session: VibeSessionParams | null;
  tap: AttemptOutputTap;
}

export interface ResumeEvidenceSummary extends Pick<
  VibeResumeEvidence,
  "stdoutCharsObserved" | "unverifiable" | "matchedDiagnostic"
> {
  disposition: ResumeDisposition;
  reason: ResumeDispositionReason;
  captureTruncated: boolean;
  droppedSessionId: string | null;
}

function promptForRun(ctx: AdapterExecutionContext, config: VibeAdapterConfig, resumedSession: boolean): string {
  if (!config.promptTemplate.trim() && ctx.context.paperclipWake) {
    return renderPaperclipWakePrompt(ctx.context.paperclipWake, { resumedSession });
  }
  const prompt = renderTemplate(config.promptTemplate.trim() || DEFAULT_PAPERCLIP_AGENT_PROMPT_TEMPLATE, {
    agentId: ctx.agent.id,
    companyId: ctx.agent.companyId,
    runId: ctx.runId,
    company: ctx.context.company,
    agent: ctx.agent,
    run: ctx.context.run,
    context: ctx.context,
  });
  const connection = ctx.context.connectionInstructions;
  const connectionText = connection && typeof connection === "object" && !Array.isArray(connection)
    ? (connection as Record<string, unknown>).text
    : null;
  return joinPromptSections([prompt, typeof connectionText === "string" ? connectionText : ""]);
}

function storedSession(ctx: AdapterExecutionContext, config: VibeAdapterConfig): VibeSessionParams | null {
  const structured = parseSessionParams(ctx.runtime.sessionParams);
  if (structured) return structured;
  if (!ctx.runtime.sessionId) return null;
  return parseSessionParams(createSessionParams(ctx.runtime.sessionId, config.cwd, config.vibeHome));
}

/** `showsWork`: an export exists and does not say that the run never started. */
async function readExport(
  outputDir: string,
  sessionId: string,
): Promise<{ metadata: VibeExportMetadata | null; showsWork: boolean }> {
  try {
    const raw = JSON.parse(await fs.readFile(path.join(outputDir, "export.json"), "utf8"));
    const metadata = parseVibeExport(raw, sessionId);
    return { metadata, showsWork: !metadata?.didNotStart };
  } catch (error) {
    return { metadata: null, showsWork: (error as NodeJS.ErrnoException).code !== "ENOENT" };
  }
}

async function runAttempt(
  ctx: AdapterExecutionContext,
  config: VibeAdapterConfig,
  env: Record<string, string>,
  prompt: string,
  sessionId: string,
  resume: boolean,
  cancellation: RunCancellation,
): Promise<AttemptResult> {
  const outputDir = await fs.mkdtemp(path.join(os.tmpdir(), "paperclip-vibe-"));
  const tap = createAttemptOutputTap(sessionId);
  try {
    const args = buildVibeArgs(config, sessionId, outputDir, resume);
    await ctx.onMeta?.({
      adapterType: type,
      command: config.command,
      commandArgs: args,
      cwd: config.cwd,
      env: redactEnvForLogs({ ...config.env, VIBE_HOME: config.vibeHome }),
      prompt,
      promptMetrics: { characters: prompt.length },
      context: { resume, sessionId },
    });
    cancellation.throwIfCancelled();
    // Every process of this run registers under the original run ID so the
    // host's cancellation lookup (runningProcesses.get(runId)) always finds
    // the active child. Spawns are strictly sequential and the SDK deletes
    // the map key before runChildProcess resolves, so no two children ever
    // hold the key concurrently; the retry's fresh identity is carried by its
    // session ID, not the map key.
    const proc = await runChildProcess(ctx.runId, config.command, args, {
      cwd: config.cwd,
      env,
      timeoutSec: config.timeoutSec,
      graceSec: config.graceSec,
      onLog: async (stream, chunk) => {
        tap.observe(stream, chunk);
        await ctx.onLog(stream, chunk);
      },
      onSpawn: cancellation.wrapOnSpawn(ctx.onSpawn, { providerWork: true }),
      stdin: prompt,
    });
    tap.finish();
    const [{ metadata, showsWork: exportShowsWork }, stream] = await Promise.all([
      readExport(outputDir, sessionId),
      Promise.resolve(parseVibeStreamingOutput(proc.stdout)),
    ]);
    const candidate = createSessionParams(metadata?.sessionId ?? sessionId, config.cwd, config.vibeHome);
    // A resumed session may still be valid when its run never started.
    const session = !resume && metadata?.didNotStart
      ? null
      : parseSessionParams(candidate) ?? createSessionParams(sessionId, config.cwd, config.vibeHome);
    return { proc, metadata, exportShowsWork, stream, session, tap };
  } finally {
    await fs.rm(outputDir, { recursive: true, force: true });
  }
}

function errorFamily(attempt: AttemptResult): AdapterExecutionResult["errorFamily"] {
  const output = `${attempt.proc.stdout}\n${attempt.proc.stderr}`;
  if (/rate limit|quota|insufficient credits|billing/i.test(output)) return "provider_quota";
  if (attempt.proc.exitCode === 1) return "configuration";
  if (attempt.proc.exitCode === 2) return "transient_upstream";
  return null;
}

interface ToExecutionResultOptions {
  clearSession?: boolean;
  dropSessionIdentifiers?: boolean;
  resumeEvidence?: ResumeEvidenceSummary | null;
}

function toExecutionResult(attempt: AttemptResult, config: VibeAdapterConfig, options: ToExecutionResultOptions = {}): AdapterExecutionResult {
  const { clearSession = false, dropSessionIdentifiers = false, resumeEvidence = null } = options;
  const { proc, metadata, stream, session } = attempt;
  const stopReason = metadata?.stopReason ?? null;
  const timedOut = proc.timedOut || /time.?limit|timed? ?out/i.test(stopReason ?? "");
  const errors: string[] = [];
  if (timedOut) errors.push(`Vibe timed out after ${config.timeoutSec} seconds`);
  else if (proc.exitCode !== 0) errors.push(`Vibe exited with code ${proc.exitCode ?? "unknown"}${stopReason ? `: ${stopReason}` : ""}`);
  if (!metadata) errors.push("Vibe did not produce a readable export.json");
  const result: AdapterExecutionResult = {
    exitCode: proc.exitCode,
    signal: proc.signal,
    timedOut,
    errorMessage: errors.length > 0 ? errors.join("; ") : null,
    errorCode: errors.length === 0 ? null : timedOut ? "vibe_timeout" : `vibe_exit_${proc.exitCode ?? "unknown"}`,
    errorFamily: errorFamily(attempt),
    usage: metadata?.usage ?? undefined,
    usageBasis: metadata?.usage ? "per_run" : null,
    provider: metadata?.provider ?? null,
    model: metadata?.model ?? (config.model || null),
    costUsd: metadata?.costUsd ?? null,
    resultJson: {
      vibeVersion: metadata?.vibeVersion ?? null,
      stopReason,
      outcome: metadata?.outcome ?? null,
      warnings: metadata?.warnings ?? [],
      exportRead: metadata !== null,
      invalidStreamingLines: stream.invalidLines.length,
      ...(resumeEvidence ? { resumeEvidence } : {}),
    },
    summary: stream.summary ?? metadata?.outcome ?? null,
    clearSession,
  };
  if (dropSessionIdentifiers || !session) {
    // The identifiers name a session that does not exist: a resumed one
    // verified missing, or a new one Vibe never opened. Null the legacy views
    // and omit sessionParams so a host re-save cannot persist the dead id; a
    // resumed id stays in resumeEvidence.droppedSessionId.
    result.sessionId = null;
    result.sessionDisplayId = null;
  } else {
    result.sessionId = session.sessionId;
    result.sessionParams = { ...session };
    result.sessionDisplayId = session.sessionId;
  }
  return result;
}

function summarizeResumeEvidence(
  verdict: ReturnType<typeof describeResumeDisposition>,
  evidence: VibeResumeEvidence,
  attempt: AttemptResult,
  sessionId: string,
): ResumeEvidenceSummary {
  return {
    ...verdict,
    stdoutCharsObserved: evidence.stdoutCharsObserved,
    unverifiable: evidence.unverifiable,
    matchedDiagnostic: evidence.matchedDiagnostic,
    captureTruncated: evidence.stdoutCharsObserved > attempt.proc.stdout.length,
    droppedSessionId: verdict.disposition === "retained" ? null : sessionId,
  };
}

interface CancelledResultOptions {
  /** Whether a provider attempt process has spawned (selects the shape). */
  providerWorkStarted: boolean;
  /** The stored session before this run, preserved on cancellation. */
  previousSession: VibeSessionParams | null;
  /** Whether the adapter's own SIGKILL escalation timer fired. */
  forced: boolean;
  /** The settled attempt process, when one exists. */
  proc?: AttemptResult["proc"];
}

/**
 * Builds the cancellation result. Operator cancellation dominates
 * classification (errorCode, errorFamily, executionRecovery, session
 * disposition); `timedOut` stays factual from the settled attempt so a
 * concurrent SDK timeout is not masked. The cancellation path never acts on
 * the resume disposition: no retry, no clear — the stored session is
 * preserved, a deliberate deviation from the timeout path's signal-tolerant
 * clear (retry.ts), because a cancel reflects operator intent rather than
 * session state and the host has already classified the run as cancelled.
 */
function cancelledExecutionResult(options: CancelledResultOptions): AdapterExecutionResult {
  const { providerWorkStarted, previousSession, forced, proc } = options;
  const acknowledgedAt = new Date().toISOString();
  if (!providerWorkStarted) {
    // Bootstrap: cancelled before the first attempt's process spawned.
    return {
      exitCode: null,
      signal: null,
      timedOut: false,
      errorCode: "cancelled",
      errorMessage: "Stopped before provider startup",
      errorFamily: null,
      executionRecovery: { kind: "bootstrap", providerWorkStarted: false },
      resultJson: { executionCancellation: { state: "acknowledged", acknowledgedAt, forced } },
      clearSession: false,
    };
  }
  // Interrupted: provider work started. A fresh cancelled run has no prior
  // session; null identifiers plus clearSession: false read as "nothing was
  // cleared" under the type-forced sessionPreserved: true literal.
  return {
    exitCode: proc?.exitCode ?? null,
    signal: proc?.signal ?? null,
    timedOut: proc?.timedOut ?? false,
    errorCode: "cancelled",
    errorMessage: "Run cancelled by operator",
    errorFamily: null,
    executionRecovery: { kind: "interrupted", providerStopped: true, sessionPreserved: true, actionOutcomes: "settled" },
    resultJson: { executionCancellation: { state: "acknowledged", acknowledgedAt, forced } },
    clearSession: false,
    sessionId: previousSession?.sessionId ?? null,
    sessionParams: previousSession ? { ...previousSession } : undefined,
    sessionDisplayId: previousSession?.sessionId ?? null,
  };
}

async function executeInternal(ctx: AdapterExecutionContext): Promise<AdapterExecutionResult> {
  // Outside the try: throws propagate straight to execute()'s catch, keeping
  // the deterministic unsupported-target mapping and exempting setup failures
  // (including onCancellationReady itself) from abort-dominant conversion.
  const targetError = unsupportedExecutionTargetMessage(ctx.executionTarget, ctx.executionTransport?.remoteExecution);
  if (targetError) throw new UnsupportedExecutionTargetError(targetError);
  // Opt in to signal-based cancellation before starting provider work; this is
  // what makes the host wire ctx.signal for this adapter at all.
  await ctx.onCancellationReady?.();

  let previous: VibeSessionParams | null = null;
  let cancellation: RunCancellation | null = null;
  try {
    if (ctx.signal?.aborted) throw new RunCancelledError(false);
    const config = readConfig(ctx.config);
    await ensureAbsoluteDirectory(config.cwd);
    const env = buildEnvironment(ctx, config);
    cancellation = createRunCancellation(ctx, config.graceSec);
    cancellation.throwIfCancelled();
    await assertVibeSupport(config, env, ctx.runId, cancellation.wrapOnSpawn());
    cancellation.throwIfCancelled();
    await syncSkillsForRun(ctx.config, ctx.onLog);
    cancellation.throwIfCancelled();
    const stored = storedSession(ctx, config);
    previous = stored;
    const resume = canResumeSession(stored, config.cwd, config.vibeHome);
    const sessionId = resume ? stored.sessionId : randomUUID();
    const prompt = promptForRun(ctx, config, resume);
    const first = await runAttempt(ctx, config, env, prompt, sessionId, resume, cancellation);
    if (ctx.signal?.aborted) {
      return cancelledExecutionResult({
        providerWorkStarted: true,
        previousSession: previous,
        forced: cancellation.forced,
        proc: first.proc,
      });
    }
    const evidence: VibeResumeEvidence = {
      resume,
      timedOut: first.proc.timedOut,
      exitCode: first.proc.exitCode,
      exportShowsWork: first.exportShowsWork,
      stdoutCharsObserved: first.tap.stdoutCharsObserved,
      unverifiable: first.tap.unverifiable,
      matchedDiagnostic: first.tap.matchedDiagnostic,
      patternMatched: first.tap.patternMatched,
    };
    const verdict = describeResumeDisposition(evidence);
    if (verdict.disposition === "retried") {
      // The retry's own pre-spawn checkpoint is the between-attempts guard: a
      // cancel landing here throws RunCancelledError with providerWorkStarted
      // already true, so the retry never spawns and the verdict — computed
      // from a normally-settled attempt — is never acted on.
      const retry = await runAttempt(ctx, config, env, prompt, randomUUID(), false, cancellation);
      if (ctx.signal?.aborted) {
        return cancelledExecutionResult({
          providerWorkStarted: true,
          previousSession: previous,
          forced: cancellation.forced,
          proc: retry.proc,
        });
      }
      return toExecutionResult(retry, config, {
        clearSession: true,
        resumeEvidence: summarizeResumeEvidence(verdict, evidence, first, sessionId),
      });
    }
    const clear = verdict.disposition === "cleared";
    return toExecutionResult(first, config, {
      clearSession: clear,
      dropSessionIdentifiers: clear,
      resumeEvidence: resume ? summarizeResumeEvidence(verdict, evidence, first, sessionId) : null,
    });
  } catch (error) {
    if (error instanceof RunCancelledError) {
      return cancelledExecutionResult({
        providerWorkStarted: error.providerWorkStarted,
        previousSession: previous,
        forced: cancellation?.forced ?? false,
      });
    }
    if (ctx.signal?.aborted) {
      // Abort-dominant: any other error thrown while the run is cancelled
      // (for example the help probe failing because we killed it) reports
      // cancelled rather than a setup error.
      return cancelledExecutionResult({
        providerWorkStarted: cancellation?.providerWorkStarted ?? false,
        previousSession: previous,
        forced: cancellation?.forced ?? false,
      });
    }
    throw error;
  } finally {
    cancellation?.disarm();
  }
}

export async function execute(ctx: AdapterExecutionContext): Promise<AdapterExecutionResult> {
  try {
    return await executeInternal(ctx);
  } catch (error) {
    if (error instanceof RunCancelledError) {
      // Backstop only: executeInternal converts cancellation itself. This
      // prevents any future escape path from being misclassified as a setup
      // error; no session state is available here, so nothing is preserved.
      return cancelledExecutionResult({
        providerWorkStarted: error.providerWorkStarted,
        previousSession: null,
        forced: false,
      });
    }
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
}
