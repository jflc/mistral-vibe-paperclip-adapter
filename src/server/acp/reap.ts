import fs from "node:fs/promises";
import { setTimeout as delay } from "node:timers/promises";
import { GROUP_POLL_MS, KILL_CONFIRM_MS, groupAlive, signalGroup } from "../cancellation.js";

/** How often a group that does not empty is checked for members that only look alive (see `hasRunningMember`). */
const ZOMBIE_CHECK_MS = 250;

/**
 * Whether a process of the group still runs. `kill(-group, 0)` also succeeds for a zombie, and a zombie whose
 * parent never waits for it (an init that does not reap, as in a container started without one) stays in the group
 * for good: nothing signals it away, so it must not count as something left to stop. Only Linux can tell; elsewhere,
 * and wherever `/proc` cannot be read, a group that answers is taken to run.
 */
async function hasRunningMember(groupId: number): Promise<boolean> {
  if (process.platform !== "linux") return true;
  // The leader's pid is the group id, and it usually still runs: one read answers the common case.
  if (await runsInGroup(String(groupId), groupId)) return true;
  let entries: string[];
  try {
    entries = await fs.readdir("/proc");
  } catch {
    return true;
  }
  for (const entry of entries) {
    if (/^\d+$/.test(entry) && (await runsInGroup(entry, groupId))) return true;
  }
  return false;
}

/** Whether process `pid` is in the group and is not a zombie. A process that is gone by now is not; a read that fails is not proof of a running one. */
async function runsInGroup(pid: string, groupId: number): Promise<boolean> {
  const stat = await fs.readFile(`/proc/${pid}/stat`, "utf8").catch(() => null);
  if (stat === null) return false;
  // `pid (comm) state ppid pgrp ...`: the name can hold anything, so the fields are counted from its end.
  const [state, , pgrp] = stat.slice(stat.lastIndexOf(")") + 2).split(" ");
  return Number(pgrp) === groupId && state !== "Z" && state !== "X";
}

async function waitEmpty(groupId: number, ms: number): Promise<boolean> {
  const until = Date.now() + ms;
  let nextCheck = Date.now() + ZOMBIE_CHECK_MS;
  while (groupAlive(groupId)) {
    const now = Date.now();
    if (now >= until) return false;
    if (now >= nextCheck) {
      if (!(await hasRunningMember(groupId))) return true;
      nextCheck = now + ZOMBIE_CHECK_MS;
    }
    await delay(GROUP_POLL_MS);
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
 * period. A group that only holds zombies has nothing left to stop.
 */
export async function reapProcessGroups(groupIds: Iterable<number>, graceMs: number): Promise<ReapReport> {
  const report: ReapReport = { found: 0, forced: 0, survivors: 0 };
  for (const groupId of new Set(groupIds)) {
    if (!groupAlive(groupId) || !(await hasRunningMember(groupId))) continue;
    report.found += 1;
    signalGroup(groupId, "SIGTERM");
    if (await waitEmpty(groupId, graceMs)) continue;
    report.forced += 1;
    signalGroup(groupId, "SIGKILL");
    if (!(await waitEmpty(groupId, KILL_CONFIRM_MS))) report.survivors += 1;
  }
  return report;
}
