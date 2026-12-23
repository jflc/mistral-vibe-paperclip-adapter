import { setTimeout as delay } from "node:timers/promises";

const POLL_MS = 25;
const KILL_CONFIRM_MS = 2_000;

/** Whether the process group still has a member. EPERM counts as alive. */
function groupAlive(groupId: number): boolean {
  try {
    process.kill(-groupId, 0);
    return true;
  } catch (error) {
    return (error as NodeJS.ErrnoException).code !== "ESRCH";
  }
}

function signalGroup(groupId: number, signal: NodeJS.Signals): void {
  try {
    process.kill(-groupId, signal);
  } catch {
    // Emptied since it was checked.
  }
}

async function waitEmpty(groupId: number, ms: number): Promise<boolean> {
  const until = Date.now() + ms;
  while (groupAlive(groupId)) {
    if (Date.now() >= until) return false;
    await delay(POLL_MS);
  }
  return true;
}

export interface ReapReport {
  /** Groups that still had members after the agent was gone. */
  found: number;
  /** Groups that needed SIGKILL. */
  forced: number;
  /** Groups still alive after SIGKILL. */
  survivors: number;
}

/**
 * The shared engine stops the agent but not what the agent's tools left
 * behind: a grandchild outlives a graceful exit, a timeout or a cancel. The
 * agent leads its own process group, so whatever still holds that group
 * after the run is the run's leftover: SIGTERM, then SIGKILL after the grace
 * period.
 */
export async function reapProcessGroups(groupIds: Iterable<number>, graceMs: number): Promise<ReapReport> {
  const report: ReapReport = { found: 0, forced: 0, survivors: 0 };
  for (const groupId of new Set(groupIds)) {
    if (!groupAlive(groupId)) continue;
    report.found += 1;
    signalGroup(groupId, "SIGTERM");
    if (await waitEmpty(groupId, graceMs)) continue;
    report.forced += 1;
    signalGroup(groupId, "SIGKILL");
    if (!(await waitEmpty(groupId, KILL_CONFIRM_MS))) report.survivors += 1;
  }
  return report;
}
