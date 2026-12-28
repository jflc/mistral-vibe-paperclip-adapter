import { asRecord } from "../parse.js";
import type { AdapterExecutionResult } from "@paperclipai/adapter-utils";
import type { VibeAdapterConfig } from "../config.js";
import type { AcpEvidence } from "./guard.js";
import type { ReapReport } from "./reap.js";
import type { AcpSettings } from "./settings.js";

export interface MapInput {
  evidence: AcpEvidence;
  config: VibeAdapterConfig;
  settings: AcpSettings;
  /** The ACP session this run was asked to resume, if any. */
  previousSession: Record<string, unknown> | null;
  deadlineTimedOut: boolean;
  hostCancelled: boolean;
  redact: (text: string) => string;
  /** Stored params were CLI-shaped, so a fresh ACP session was started. */
  legacySession: boolean;
  /** The stored session Vibe reported missing, replaced by a fresh one. */
  recoveredSessionId: string | null;
  reaped: ReapReport;
}

function resetTime(value: unknown): string | null {
  if (typeof value !== "string") return null;
  const time = Date.parse(value);
  return Number.isNaN(time) ? null : new Date(time).toISOString();
}

/**
 * Classifies Vibe's structured prompt error. The engine drops `error.data`,
 * so quota with a reset time, rate limits and configuration or credential
 * errors are told apart here, from the wire.
 */
function classifyPromptError(error: NonNullable<AcpEvidence["promptError"]>): Partial<AdapterExecutionResult> | null {
  if (error.code === -31001) {
    if (error.data?.reason === "usage_limit") {
      return { errorCode: "vibe_usage_limit", errorFamily: "provider_quota", retryNotBefore: resetTime(error.data.resetAt) };
    }
    return { errorCode: "vibe_rate_limited", errorFamily: "transient_upstream" };
  }
  if (error.code === -31002) return { errorCode: "vibe_config_error", errorFamily: "configuration" };
  if (error.code === -32000) return { errorCode: "vibe_auth_error", errorFamily: "configuration" };
  return null;
}

/**
 * Whether the usage of an attempt is complete. Counts Vibe did not report and an interrupted turn (a request may still be
 * in flight, which Vibe never reports) are not complete; an engine that already marked the usage incomplete decides that itself. The
 * result and the usage receipts the host reads while the run goes on must agree, so both ask this.
 */
export function usageIsComplete(evidence: AcpEvidence, interrupted: boolean): boolean {
  const counted = evidence.promptUsage !== null && evidence.promptUsage.inputTokens !== null && evidence.promptUsage.outputTokens !== null;
  return !evidence.promptForwarded || (counted && !interrupted);
}

/**
 * Applies what the guard saw to the engine's result. The guard's evidence wins
 * over the engine: a run is a success only if Vibe's session was verified, a
 * prompt was forwarded and Vibe answered it.
 */
export function mapAcpResult(result: AdapterExecutionResult, input: MapInput): AdapterExecutionResult {
  const { evidence, config, redact } = input;
  const out: AdapterExecutionResult = { ...result };
  const engineSucceeded = out.exitCode === 0 && !out.errorMessage && !out.errorCode;
  // Vibe answered the turn and the engine agrees. A deadline that fired only
  // afterwards, during the engine's cleanup, did not stop any work: reporting a
  // timeout would make the host redo a turn whose side effects already happened.
  const answered = engineSucceeded && evidence.verifiedSessionId !== null && evidence.promptForwarded
    && evidence.stopReason !== null && evidence.stopReason !== "cancelled";
  // Vibe's structured refusal (usage limit, configuration, credentials) is an answer too: a deadline that fired only
  // afterwards, during the engine's cleanup, must not replace it (and its reset time) with a timeout.
  const promptClass = evidence.promptError ? classifyPromptError(evidence.promptError) : null;
  const sessionClass = evidence.sessionError ? classifyPromptError(evidence.sessionError) : null;
  const refused = promptClass !== null || sessionClass !== null;
  const deadlineStopped = input.deadlineTimedOut && !answered && !refused;

  if (input.hostCancelled) {
    // A cancel that lands after the turn finished (during the engine's cleanup) leaves the engine's exit code 0; a run
    // reported as cancelled must not also read as a clean exit.
    Object.assign(out, { exitCode: out.exitCode === 0 ? 1 : out.exitCode, errorCode: "cancelled", errorMessage: "Run cancelled by operator", errorFamily: null, timedOut: false });
  } else if (deadlineStopped) {
    // As for a cancel: a run reported as timed out must not also read as a clean exit.
    Object.assign(out, { exitCode: out.exitCode === 0 ? 1 : out.exitCode, errorCode: "vibe_timeout", errorMessage: `Vibe timed out after ${config.timeoutSec} seconds`, errorFamily: null, timedOut: true });
  } else if (evidence.setupFailure) {
    // A Vibe that exited or stayed silent while the policy was applied refused nothing, so it is not reported as a configuration problem.
    Object.assign(out, evidence.setupUnanswered
      ? { exitCode: 1, errorCode: "vibe_acp_setup_unanswered", errorMessage: evidence.setupFailure, errorFamily: null }
      : { exitCode: 1, errorCode: "vibe_acp_setup_refused", errorMessage: evidence.setupFailure, errorFamily: "configuration" });
  } else if (evidence.promptError) {
    Object.assign(out, { exitCode: 1 }, promptClass);
    if (!out.errorMessage) out.errorMessage = evidence.promptError.message;
  } else if (evidence.sessionError && sessionClass) {
    // The same codes at session open, where Vibe asks for a login: the engine alone reports `acpx_session_init_failed`
    // with no family, which the host cannot tell from a crash and may retry.
    Object.assign(out, { exitCode: 1 }, sessionClass);
    if (!out.errorMessage) out.errorMessage = evidence.sessionError.message;
  } else if (evidence.stopReason === "max_turn_requests") {
    Object.assign(out, { exitCode: 1, errorCode: "vibe_turn_limit", errorMessage: `Vibe stopped at the turn limit (${config.maxTurns})`, errorFamily: null });
  } else if (evidence.stopReason === "cancelled" && !out.errorCode) {
    // A stop the host or the deadline asked for was handled above. Vibe ended the turn as cancelled on its own, and the engine
    // reports that as a failed exit with neither a code nor a message, which the host cannot tell from a crash.
    Object.assign(out, { exitCode: 1, errorCode: "vibe_turn_cancelled", errorMessage: out.errorMessage || "Vibe ended the turn as cancelled, but no stop was requested", errorFamily: null });
  } else if (engineSucceeded && (!evidence.verifiedSessionId || !evidence.promptForwarded || !evidence.stopReason)) {
    // The shared engine reported success without the guard having seen a
    // verified session answer a prompt.
    Object.assign(out, {
      exitCode: 1,
      errorCode: "vibe_acp_unverified_run",
      errorMessage: "The run finished without a verified Vibe session answering a prompt",
      errorFamily: "configuration",
    });
  }
  if (out.errorMessage) out.errorMessage = redact(out.errorMessage);
  if (typeof out.summary === "string") out.summary = redact(out.summary);
  // The engine names the model the session was opened with; the guard then set the configured one and read it back,
  // and that is the model the turn ran on.
  if (evidence.applied.model) out.model = evidence.applied.model;

  // Session: a session held open elsewhere is healthy and must not be cleared.
  if (evidence.sessionBusy) {
    out.clearSession = false;
    // A stop the operator asked for, or the deadline forced, is what the run reports.
    if (!input.hostCancelled && !deadlineStopped) {
      out.errorMessage = "The Vibe session is open in another process";
      out.errorCode = "vibe_session_busy";
      out.errorFamily = null;
    }
    if (input.previousSession) {
      out.sessionParams = { ...input.previousSession };
    }
  }

  // Without proof that Vibe lost the session, a failed resume keeps it:
  // clearing on a transient error would orphan a healthy conversation. A
  // session Vibe already reported missing (and the run replaced) is the proof,
  // so a failure of the replacement must not bring it back. Only a "not found"
  // for the stored session itself is that proof: the guard also records the id
  // of a record it refused on its own (the engine's record of another
  // configuration), which says nothing about the stored session.
  const storedMissing = input.previousSession !== null && evidence.missingSessionId === input.previousSession.acpSessionId;
  if (input.previousSession && input.recoveredSessionId === null && !evidence.promptForwarded && !storedMissing && out.errorCode) {
    out.clearSession = false;
    out.sessionParams = { ...input.previousSession };
  }
  // A replacement that failed before it opened a session of its own leaves the
  // host only the stored id, which Vibe has said is gone: drop it, so the next
  // run starts fresh instead of asking Vibe for it again.
  if (input.recoveredSessionId !== null && !out.sessionParams && !evidence.sessionBusy) out.clearSession = true;

  // Replay is only safe when no prompt reached Vibe.
  if (evidence.promptForwarded) delete out.executionRecovery;

  // Usage the engine could not attribute (for example identical token counts
  // on two runs) comes from Vibe's own prompt result.
  if (!out.usage && evidence.promptUsage && evidence.promptUsage.inputTokens !== null && evidence.promptUsage.outputTokens !== null) {
    out.usage = { inputTokens: evidence.promptUsage.inputTokens, outputTokens: evidence.promptUsage.outputTokens };
    out.usageBasis = "per_run";
  }
  // Without Vibe's answer to the prompt, what it billed is not known.
  // A stopped turn may have a model request in flight that Vibe never reports.
  const interrupted = input.hostCancelled || deadlineStopped || evidence.stopReason === "cancelled";
  out.usageComplete = out.usageComplete !== false && usageIsComplete(evidence, interrupted);

  // The engine acknowledges a stop when its own agent is gone; leftovers that survived SIGKILL mean the stop is not complete.
  // Only a stop the operator asked for is acknowledged: the engine also sees the deadline as a cancel, which no one requested.
  const { executionCancellation, ...engineJson } = out.resultJson ?? {};
  out.resultJson = {
    ...engineJson,
    // The engine ran without a timer of its own (the adapter's deadline bounds the run) and says "unlimited".
    ...(engineJson.adapterExecutionTimeout !== undefined ? { adapterExecutionTimeout: { timeoutSec: config.timeoutSec, source: "configured" } } : {}),
    // The leftovers were stopped after the engine settled its own stop, so a SIGKILL they needed is part of how this stop ended.
    ...(executionCancellation !== undefined && input.hostCancelled && input.reaped.survivors === 0
      ? { executionCancellation: input.reaped.forced > 0 ? { ...asRecord(executionCancellation), forced: true } : executionCancellation }
      : {}),
    acp: {
      agentVersion: evidence.agentVersion,
      verifiedSession: evidence.verifiedSessionId !== null,
      applied: evidence.applied,
      promptForwarded: evidence.promptForwarded,
      promptBlocked: evidence.promptBlocked,
      stopReason: evidence.stopReason,
      workspaceTrust: evidence.trustStatus,
      permissionRequests: evidence.permissionRequests,
      cumulativeCostUsd: evidence.cumulativeCostUsd,
      usageComplete: out.usageComplete,
      legacySessionIgnored: input.legacySession,
      recoveredMissingSession: input.recoveredSessionId !== null,
      leftoverProcessGroups: input.reaped,
    },
  };
  return out;
}
