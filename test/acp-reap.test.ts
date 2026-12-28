import assert from "node:assert/strict";
import { spawn, spawnSync } from "node:child_process";
import test from "node:test";
import { reapProcessGroups } from "../src/server/acp/reap.js";

const hasSetsid = process.platform === "linux" && spawnSync("sh", ["-c", "command -v setsid"]).status === 0;

test("a group that holds only a zombie nobody waits for has nothing left to stop", { skip: !hasSetsid && "needs Linux and setsid" }, async (t) => {
  // The parent never waits: its child is the sole member of a group of its own, and it exited at once, so it stays a zombie.
  const parent = spawn("sh", ["-c", "setsid sh -c 'echo $$; exit 0' & exec sleep 30"], { stdio: ["ignore", "pipe", "ignore"], detached: true });
  t.after(() => {
    try {
      process.kill(-parent.pid!, "SIGKILL");
    } catch {
      // The group is gone already: nothing left to clean up, and a failing hook would fail the test for it.
    }
  });
  const groupId = await new Promise<number>((resolve) => parent.stdout!.once("data", (data) => resolve(Number(String(data).trim()))));
  const started = Date.now();
  const report = await reapProcessGroups([groupId], 5_000);
  assert.deepEqual(report, { found: 0, forced: 0, survivors: 0 });
  assert.ok(Date.now() - started < 2_000, "no grace period is waited out for a group that cannot empty");
});

test("a group with a running member is stopped, and a group that is already gone is skipped", async () => {
  const child = spawn("sh", ["-c", "exec sleep 30"], { stdio: "ignore", detached: true });
  const report = await reapProcessGroups([child.pid!, 2 ** 22 + 12345], 2_000);
  assert.deepEqual(report, { found: 1, forced: 0, survivors: 0 });
});
