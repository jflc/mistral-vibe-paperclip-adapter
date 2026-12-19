import { setTimeout as delay } from "node:timers/promises";
import type { AdapterExecutionContext } from "@paperclipai/adapter-utils";
import { runningProcesses, signalRunningProcess } from "@paperclipai/adapter-utils/server-utils";

export type SpawnMeta = Parameters<NonNullable<AdapterExecutionContext["onSpawn"]>>[0];
export type SpawnCallback = NonNullable<AdapterExecutionContext["onSpawn"]>;

const GROUP_POLL_MS = 25;
/** How long past the grace period to wait for a SIGKILLed group to disappear. */
const KILL_CONFIRM_MS = 2_000;

/** Whether the process group still has a member. EPERM counts as alive. */
function groupAlive(processGroupId: number): boolean {
  try {
    process.kill(-processGroupId, 0);
    return true;
  } catch (error) {
    return (error as NodeJS.ErrnoException).code !== "ESRCH";
  }
}

function signalGroup(processGroupId: number, signal: NodeJS.Signals): void {
  try {
    process.kill(-processGroupId, signal);
  } catch {
    // The group emptied since it was checked; settle() confirms either way.
  }
}

/**
 * Thrown when the Paperclip run is cancelled while the adapter is setting up
 * or between attempts. `providerWorkStarted` records whether a provider
 * process has already spawned, which selects the bootstrap vs post-spawn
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
  /** Terminates the run's registered process, or what is left of its group. */
  terminateActive(): void;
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

  const escalate = (): void => {
    killTimer = null;
    // Re-lookup rather than signaling the captured entry: the process may
    // have exited and a later process of the same run may hold the key.
    const running = runningProcesses.get(ctx.runId);
    const childAlive = running !== undefined && running.child.exitCode === null && running.child.signalCode === null;
    if (!childAlive && (processGroupId === null || !groupAlive(processGroupId))) return;
    forced = true;
    if (running) signalRunningProcess(running, "SIGKILL");
    else if (processGroupId !== null) signalGroup(processGroupId, "SIGKILL");
  };

  const terminateActive = (): void => {
    const running = runningProcesses.get(ctx.runId);
    if (running) signalRunningProcess(running, "SIGTERM");
    else if (processGroupId !== null && groupAlive(processGroupId)) signalGroup(processGroupId, "SIGTERM");
    // Between processes, with nothing left behind: nothing to signal.
    else return;
    if (killTimer) return;
    killTimer = setTimeout(escalate, graceMs);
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
        processGroupId = meta.processGroupId;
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
      ctx.signal?.removeEventListener("abort", onAbort);
      if (killTimer) {
        clearTimeout(killTimer);
        killTimer = null;
      }
    },
  };
}
