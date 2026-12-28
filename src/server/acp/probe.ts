import { spawn, type ChildProcess, type SpawnOptions } from "node:child_process";
import { LineSplitter } from "./guard.js";
import { reapProcessGroups } from "./reap.js";

type AcpProbe = { ok: true; result: Record<string, unknown> } | { ok: false; error: string };
type StartAgent = (command: string, args: string[], options: SpawnOptions) => ChildProcess;

/** How much of the agent's stderr is kept to be redacted, so a credential is whole when it is replaced. */
const STDERR_KEPT = 64 * 1024;
/** How much of the redacted stderr tail a failure report carries. */
const STDERR_REPORTED = 300;
/** How long after the agent exited its output is still awaited, in case a process it left behind holds its pipes. */
const EXIT_DRAIN_MS = 250;

/**
 * Readiness probe: starts the agent, sends `initialize` and stops it. No model
 * request, no session and no credential is involved, so it is safe to run
 * from an environment test. Bounded by `timeoutMs`; the agent's process group
 * is always stopped.
 */
export async function probeAcpInitialize(
  command: string,
  cwd: string,
  env: Record<string, string>,
  timeoutMs = 15_000,
  /** Applied to the agent's stderr before it is cut for the report: a credential cut in half no longer matches. */
  redact: (text: string) => string,
  /** Starts the agent; a parameter so that a test can start one that Node could not give pipes. */
  start: StartAgent = spawn,
): Promise<AcpProbe> {
  const child = start(command, [], { cwd, env, stdio: ["pipe", "pipe", "pipe"], detached: process.platform !== "win32" });
  const { stdin: agentIn, stdout: agentOut, stderr: agentErr } = child;
  // Without file descriptors to spare (EMFILE, ENFILE) Node returns a child that has no pipes and reports the failure
  // as an `error` event on the next tick: touching its stdio would throw, and the event would have no listener.
  if (!agentIn || !agentOut || !agentErr) {
    return new Promise((resolve) => child.once("error", (error) => resolve({ ok: false, error: error.message })));
  }
  // An agent that exits at once closes its stdin under the write below; without
  // a listener that EPIPE would be an uncaught exception in the host process.
  // The failure is reported through the exit and error events instead.
  agentIn.on("error", () => {});
  const outcome = await new Promise<AcpProbe>((resolve) => {
    let stderr = "";
    let drainTimer: NodeJS.Timeout | undefined;
    let done = false;
    const finish = (value: AcpProbe) => {
      done = true;
      clearTimeout(timer);
      clearTimeout(drainTimer);
      resolve(value);
    };
    const timer = setTimeout(() => finish({ ok: false, error: `no initialize response within ${timeoutMs / 1000}s` }), timeoutMs);
    child.once("error", (error) => finish({ ok: false, error: error.message }));
    const exited = (code: number | null) => {
      const detail = redact(stderr).trim().slice(-STDERR_REPORTED);
      finish({ ok: false, error: `exited with code ${code} before answering initialize${detail ? `: ${detail}` : ""}` });
    };
    // `exit` can come before the agent's last output was read: report on `close`,
    // and on `exit` only when something else still holds the pipes open.
    child.once("exit", (code) => {
      // Once answered, the agent's exit (it follows the reaping below) has nothing left to report.
      if (!done) drainTimer = setTimeout(() => exited(code), EXIT_DRAIN_MS);
    });
    child.once("close", exited);
    agentErr.setEncoding("utf8");
    agentErr.on("data", (chunk) => {
      stderr = (stderr + chunk).slice(-STDERR_KEPT);
    });
    const lines = new LineSplitter((line) => {
      try {
        const message = JSON.parse(line) as { id?: unknown; result?: Record<string, unknown>; error?: { message?: string } };
        if (message.id !== 1) return;
        finish(message.result ? { ok: true, result: message.result } : { ok: false, error: message.error?.message ?? "initialize failed" });
      } catch {
        // Not a JSON line; keep reading.
      }
    });
    agentOut.on("data", (chunk: Buffer) => lines.push(chunk));
    agentOut.on("end", () => lines.end());
    agentIn.write(`${JSON.stringify({ jsonrpc: "2.0", id: 1, method: "initialize", params: { protocolVersion: 1, clientCapabilities: {}, clientInfo: { name: "paperclip-vibe-environment-test", version: "0" } } })}\n`);
  });
  agentIn.end();
  if (child.pid !== undefined) await reapProcessGroups([child.pid], 1_000);
  return outcome;
}
