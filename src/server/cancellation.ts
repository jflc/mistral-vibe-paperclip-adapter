import type { AdapterExecutionContext } from "@paperclipai/adapter-utils";
import { runningProcesses, signalRunningProcess } from "@paperclipai/adapter-utils/server-utils";

export type SpawnMeta = Parameters<NonNullable<AdapterExecutionContext["onSpawn"]>>[0];
export type SpawnCallback = NonNullable<AdapterExecutionContext["onSpawn"]>;

/**
 * Thrown when the Paperclip run is cancelled while the adapter is setting up
 * or between attempts. `providerWorkStarted` records whether a provider
 * process has already spawned, which selects the bootstrap vs interrupted
 * result shape in execute.ts.
 */
export class RunCancelledError extends Error {
  readonly providerWorkStarted: boolean;

  constructor(providerWorkStarted: boolean) {
    super("Run cancelled by operator");
    this.name = "RunCancelledError";
    this.providerWorkStarted = providerWorkStarted;
  }
}

export interface RunCancellation {
  /** Throws RunCancelledError when the run's signal has been aborted. */
  throwIfCancelled(): void;
  /**
   * Wraps an onSpawn callback so a cancel arriving between the last
   * checkpoint and the SDK's process registration still terminates the child.
   */
  wrapOnSpawn(inner?: SpawnCallback, options?: { providerWork?: boolean }): SpawnCallback;
  /** Signals the process currently registered under the run ID, if any. */
  terminateActive(): void;
  /** Whether a provider attempt process has spawned (set by wrapOnSpawn). */
  readonly providerWorkStarted: boolean;
  /** Whether this adapter's own SIGKILL escalation timer has fired. */
  readonly forced: boolean;
  /** Removes the abort listener and clears the escalation timer. */
  disarm(): void;
}

/**
 * Wires the run-scoped cancellation signal (ctx.signal) to the SDK's process
 * registry. runChildProcess accepts no signal of its own, so the adapter
 * terminates the active process group itself: SIGTERM at abort, SIGKILL after
 * the configured grace period — the same escalation the SDK's timeout path
 * uses. All of a run's processes register under ctx.runId, so the map lookup
 * always finds the active child (spawns are strictly sequential and the SDK
 * deletes the key before runChildProcess resolves).
 */
export function createRunCancellation(ctx: AdapterExecutionContext, graceSec: number): RunCancellation {
  let providerWorkStarted = false;
  let forced = false;
  let killTimer: NodeJS.Timeout | null = null;

  const terminateActive = (): void => {
    // Between processes the map holds no entry for this run: nothing to signal.
    const running = runningProcesses.get(ctx.runId);
    if (!running) return;
    signalRunningProcess(running, "SIGTERM");
    if (killTimer) return;
    killTimer = setTimeout(() => {
      killTimer = null;
      forced = true;
      // Re-lookup rather than signaling the captured entry: the process may
      // have exited and a later process of the same run may hold the key.
      const current = runningProcesses.get(ctx.runId);
      if (current) signalRunningProcess(current, "SIGKILL");
    }, Math.max(1, graceSec) * 1000);
    killTimer.unref?.();
  };

  const onAbort = (): void => terminateActive();
  ctx.signal?.addEventListener("abort", onAbort, { once: true });
  // Close the check/listen race: an already-aborted signal never fires the event.
  if (ctx.signal?.aborted) terminateActive();

  return {
    throwIfCancelled() {
      if (ctx.signal?.aborted) throw new RunCancelledError(providerWorkStarted);
    },
    wrapOnSpawn(inner, options) {
      return (meta) => {
        if (options?.providerWork) providerWorkStarted = true;
        // An undefined inner never throws; a synchronous throw from inner
        // propagates exactly as the direct onSpawn pass-through does today.
        const innerPromise = inner?.(meta) ?? Promise.resolve();
        // runChildProcess invokes onSpawn synchronously in the same block as
        // runningProcesses.set (adapter-utils 2026.1214.0), so one macrotask
        // later the map entry is guaranteed to exist. Re-check the aborted
        // flag rather than the event: the once-listener may be consumed.
        setImmediate(() => {
          if (ctx.signal?.aborted) terminateActive();
        });
        return innerPromise;
      };
    },
    terminateActive,
    get providerWorkStarted() {
      return providerWorkStarted;
    },
    get forced() {
      return forced;
    },
    disarm() {
      ctx.signal?.removeEventListener("abort", onAbort);
      if (killTimer) {
        clearTimeout(killTimer);
        killTimer = null;
      }
    },
  };
}
