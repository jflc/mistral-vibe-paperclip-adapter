import { setTimeout as delay } from "node:timers/promises";
import type { AdapterExecutionContext } from "@paperclipai/adapter-utils";
import { runningProcesses, signalRunningProcess } from "@paperclipai/adapter-utils/server-utils";

export type SpawnMeta = Parameters<NonNullable<AdapterExecutionContext["onSpawn"]>>[0];
export type SpawnCallback = NonNullable<AdapterExecutionContext["onSpawn"]>;

export const GROUP_POLL_MS = 25;
/** How long past the grace period to wait for a SIGKILLed group to disappear. */
export const KILL_CONFIRM_MS = 2_000;

/** Whether the process group still has a member. EPERM counts as alive. */
export function groupAlive(processGroupId: number): boolean {
  try {
    process.kill(-processGroupId, 0);
    return true;
  } catch (error) {
    return (error as NodeJS.ErrnoException).code !== "ESRCH";
  }
}

export function signalGroup(processGroupId: number, signal: NodeJS.Signals): void {
  try {
    process.kill(-processGroupId, signal);
  } catch {
    // The group emptied since it was checked; settle() confirms either way.
  }
}

/** Thrown by the checkpoints of a cancelled run, during setup or between attempts. */
export class RunCancelledError extends Error {
  constructor() {
    super("Run cancelled by operator");
    this.name = "RunCancelledError";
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
  /**
   * After a cancel, waits for the last spawned process group to empty.
   * Resolves false when members are still there after the SIGKILL escalation.
   */
  settle(): Promise<boolean>;
  /** Whether a provider attempt process has spawned (set by wrapOnSpawn). */
  readonly providerWorkStarted: boolean;
  /** Whether this adapter's SIGKILL escalation reached a live process. */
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
 * finds the active child (spawns are strictly sequential and the SDK deletes
 * the key before runChildProcess resolves). The SDK drops the entry as soon as
 * Vibe exits, while subprocesses of Vibe's tools can outlive it, so the last
 * spawned group ID is kept here and settle() waits for that group to empty.
 */
export function createRunCancellation(ctx: AdapterExecutionContext, graceSec: number): RunCancellation {
  const graceMs = Math.max(1, graceSec) * 1000;
  let providerWorkStarted = false;
  let processGroupId: number | null = null;
  let forced = false;
  let killTimer: NodeJS.Timeout | null = null;

  /** Signals the run's live process or process group. False when none is left. */
  const signalActive = (signal: NodeJS.Signals): boolean => {
    // Looked up each time rather than captured: the process may have exited and
    // a later process of the same run may hold the key.
    const running = runningProcesses.get(ctx.runId);
    if (running && running.child.exitCode === null && running.child.signalCode === null) {
      signalRunningProcess(running, signal);
      return true;
    }
    if (processGroupId === null || !groupAlive(processGroupId)) return false;
    signalGroup(processGroupId, signal);
    return true;
  };

  const terminateActive = (): void => {
    // Between processes, with nothing left behind, there is nothing to signal.
    if (!signalActive("SIGTERM") || killTimer) return;
    killTimer = setTimeout(() => {
      killTimer = null;
      if (signalActive("SIGKILL")) forced = true;
    }, graceMs);
    killTimer.unref?.();
  };

  ctx.signal?.addEventListener("abort", terminateActive, { once: true });
  // Close the check/listen race: an already-aborted signal never fires the event.
  if (ctx.signal?.aborted) terminateActive();

  return {
    throwIfCancelled() {
      if (ctx.signal?.aborted) throw new RunCancelledError();
    },
    wrapOnSpawn(inner, options) {
      return (meta) => {
        processGroupId = meta.processGroupId;
        if (options?.providerWork) providerWorkStarted = true;
        // An undefined inner never throws; a synchronous throw from inner
        // propagates exactly as the direct onSpawn pass-through does today.
        const innerPromise = inner?.(meta) ?? Promise.resolve();
        // The abort may already be past, with the once-listener consumed, so
        // check the flag. A process group can be signalled right away. Without
        // one, only the SDK's map entry reaches the child: runChildProcess
        // calls onSpawn synchronously in the same block as runningProcesses.set
        // (adapter-utils 2026.1214.0), so it exists one macrotask later.
        const terminateIfAborted = (): void => {
          if (ctx.signal?.aborted) terminateActive();
        };
        if (processGroupId === null) setImmediate(terminateIfAborted);
        else terminateIfAborted();
        return innerPromise;
      };
    },
    async settle() {
      const groupId = processGroupId;
      if (!ctx.signal?.aborted || groupId === null || !groupAlive(groupId)) return true;
      // Arms the escalation when the abort found nothing to signal.
      terminateActive();
      const deadline = Date.now() + graceMs + KILL_CONFIRM_MS;
      while (groupAlive(groupId)) {
        if (Date.now() >= deadline) return false;
        await delay(GROUP_POLL_MS);
      }
      return true;
    },
    get providerWorkStarted() {
      return providerWorkStarted;
    },
    get forced() {
      return forced;
    },
    disarm() {
      ctx.signal?.removeEventListener("abort", terminateActive);
      if (killTimer) {
        clearTimeout(killTimer);
        killTimer = null;
      }
    },
  };
}
