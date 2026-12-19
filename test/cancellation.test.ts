import assert from "node:assert/strict";
import type { ChildProcess } from "node:child_process";
import test, { type TestContext } from "node:test";
import type { AdapterExecutionContext } from "@paperclipai/adapter-utils";
import { runningProcesses } from "@paperclipai/adapter-utils/server-utils";
import { createRunCancellation, RunCancelledError, type SpawnMeta } from "../src/server/cancellation.js";

let counter = 0;

function makeCtx(signal?: AbortSignal): { ctx: AdapterExecutionContext; runId: string } {
  const runId = `run-cancellation-unit-${counter += 1}`;
  const ctx = { runId, signal, onLog: async () => {} } as unknown as AdapterExecutionContext;
  return { ctx, runId };
}

function fakeMeta(): SpawnMeta {
  return { pid: 4242, processGroupId: null, startedAt: new Date().toISOString() };
}

interface FakeChild {
  child: ChildProcess;
  calls: string[];
}

/** A map entry whose direct-child kill is recorded; processGroupId null keeps it platform-independent. */
function injectFakeProcess(runId: string): FakeChild {
  const calls: string[] = [];
  const child = {
    exitCode: null,
    signalCode: null,
    kill: (signal: string) => {
      calls.push(signal);
      return true;
    },
  } as unknown as ChildProcess;
  runningProcesses.set(runId, { child, graceSec: 1, processGroupId: null });
  return { child, calls };
}

function cleanup(t: TestContext, runId: string, disarm?: () => void): void {
  t.after(() => {
    disarm?.();
    runningProcesses.delete(runId);
  });
}

test("throwIfCancelled is a no-op until the signal aborts, then throws with the tracker value", (t) => {
  const controller = new AbortController();
  const { ctx, runId } = makeCtx(controller.signal);
  const cancellation = createRunCancellation(ctx, 10);
  cleanup(t, runId, () => cancellation.disarm());
  cancellation.throwIfCancelled();
  controller.abort();
  assert.throws(
    () => cancellation.throwIfCancelled(),
    (error: unknown) => error instanceof RunCancelledError && error.providerWorkStarted === false,
  );
});

test("wrapOnSpawn marks provider work started synchronously", async (t) => {
  const controller = new AbortController();
  const { ctx, runId } = makeCtx(controller.signal);
  const cancellation = createRunCancellation(ctx, 10);
  cleanup(t, runId, () => cancellation.disarm());
  const wrapped = cancellation.wrapOnSpawn(undefined, { providerWork: true });
  assert.equal(cancellation.providerWorkStarted, false);
  const pending = wrapped(fakeMeta());
  assert.equal(cancellation.providerWorkStarted, true);
  await pending;
  controller.abort();
  assert.throws(
    () => cancellation.throwIfCancelled(),
    (error: unknown) => error instanceof RunCancelledError && error.providerWorkStarted === true,
  );
});

test("wrapOnSpawn with an undefined inner resolves without throwing", async (t) => {
  const { ctx, runId } = makeCtx();
  const cancellation = createRunCancellation(ctx, 10);
  cleanup(t, runId, () => cancellation.disarm());
  const wrapped = cancellation.wrapOnSpawn();
  await wrapped(fakeMeta());
});

test("wrapOnSpawn passes meta through and returns the inner promise", async (t) => {
  const { ctx, runId } = makeCtx();
  const cancellation = createRunCancellation(ctx, 10);
  cleanup(t, runId, () => cancellation.disarm());
  const seen: SpawnMeta[] = [];
  const inner = async (meta: SpawnMeta) => {
    seen.push(meta);
  };
  const wrapped = cancellation.wrapOnSpawn(inner);
  const meta = fakeMeta();
  await wrapped(meta);
  assert.deepEqual(seen, [meta]);
});

test("the deferred re-check kills a child registered after the abort consumed the listener", async (t) => {
  const controller = new AbortController();
  const { ctx, runId } = makeCtx(controller.signal);
  const cancellation = createRunCancellation(ctx, 60);
  cleanup(t, runId, () => cancellation.disarm());
  const wrapped = cancellation.wrapOnSpawn();
  // Schedule the deferred re-check, then abort while the map is still empty:
  // the once-listener fires, finds nothing, and is consumed.
  void wrapped(fakeMeta());
  controller.abort();
  // The SDK registers the child in the same synchronous block as onSpawn,
  // before the deferred re-check macrotask runs.
  const fake = injectFakeProcess(runId);
  await new Promise((resolve) => setImmediate(resolve));
  await new Promise((resolve) => setImmediate(resolve));
  assert.deepEqual(fake.calls, ["SIGTERM"]);
});

test("the abort listener terminates the registered process and escalates after the grace period", (t) => {
  t.mock.timers.enable({ apis: ["setTimeout"] });
  const controller = new AbortController();
  const { ctx, runId } = makeCtx(controller.signal);
  const cancellation = createRunCancellation(ctx, 1);
  cleanup(t, runId, () => cancellation.disarm());
  const fake = injectFakeProcess(runId);
  controller.abort();
  assert.deepEqual(fake.calls, ["SIGTERM"]);
  assert.equal(cancellation.forced, false);
  t.mock.timers.tick(1000);
  assert.deepEqual(fake.calls, ["SIGTERM", "SIGKILL"]);
  assert.equal(cancellation.forced, true);
});

test("disarm removes the listener and clears a pending escalation", (t) => {
  t.mock.timers.enable({ apis: ["setTimeout"] });
  const controller = new AbortController();
  const { ctx, runId } = makeCtx(controller.signal);
  const cancellation = createRunCancellation(ctx, 1);
  cleanup(t, runId);
  const fake = injectFakeProcess(runId);
  controller.abort();
  assert.deepEqual(fake.calls, ["SIGTERM"]);
  cancellation.disarm();
  t.mock.timers.tick(5000);
  assert.deepEqual(fake.calls, ["SIGTERM"]);
  assert.equal(cancellation.forced, false);
  // A second abort after disarm is a no-op.
  controller.abort();
  assert.deepEqual(fake.calls, ["SIGTERM"]);
});

test("abort with no registered process is a no-op", (t) => {
  const controller = new AbortController();
  const { ctx, runId } = makeCtx(controller.signal);
  const cancellation = createRunCancellation(ctx, 1);
  cleanup(t, runId, () => cancellation.disarm());
  controller.abort();
  assert.equal(cancellation.forced, false);
  assert.equal(runningProcesses.get(runId), undefined);
});

test("an already-aborted signal terminates the registered process at creation", (t) => {
  const controller = new AbortController();
  controller.abort();
  const { ctx, runId } = makeCtx(controller.signal);
  const fake = injectFakeProcess(runId);
  const cancellation = createRunCancellation(ctx, 60);
  cleanup(t, runId, () => cancellation.disarm());
  assert.deepEqual(fake.calls, ["SIGTERM"]);
});

test("does not report a forced stop when the process exited within the grace period", (t) => {
  t.mock.timers.enable({ apis: ["setTimeout"] });
  const controller = new AbortController();
  const { ctx, runId } = makeCtx(controller.signal);
  const cancellation = createRunCancellation(ctx, 1);
  cleanup(t, runId, () => cancellation.disarm());
  const fake = injectFakeProcess(runId);
  controller.abort();
  runningProcesses.delete(runId);
  t.mock.timers.tick(1000);
  assert.deepEqual(fake.calls, ["SIGTERM"]);
  assert.equal(cancellation.forced, false);
});

test("settle resolves true when nothing was spawned or the run was not cancelled", async (t) => {
  const controller = new AbortController();
  const { ctx, runId } = makeCtx(controller.signal);
  const cancellation = createRunCancellation(ctx, 1);
  cleanup(t, runId, () => cancellation.disarm());
  assert.equal(await cancellation.settle(), true);
  await cancellation.wrapOnSpawn()({ ...fakeMeta(), processGroupId: 4242 });
  assert.equal(await cancellation.settle(), true);
});

test("settle gives up on a process group that survives SIGKILL", async (t) => {
  const controller = new AbortController();
  const { ctx, runId } = makeCtx(controller.signal);
  const cancellation = createRunCancellation(ctx, 1);
  cleanup(t, runId, () => cancellation.disarm());
  const signals: Array<string | number> = [];
  t.mock.method(process, "kill", (pid: number, signal: string | number) => {
    assert.equal(pid, -4242);
    if (signal !== 0) signals.push(signal);
    return true;
  });
  await cancellation.wrapOnSpawn()({ ...fakeMeta(), processGroupId: 4242 });
  controller.abort();
  assert.equal(await cancellation.settle(), false);
  assert.deepEqual([...new Set(signals)], ["SIGTERM", "SIGKILL"]);
  assert.equal(cancellation.forced, true);
});
