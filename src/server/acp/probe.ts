import { spawn } from "node:child_process";
import { reapProcessGroups } from "./reap.js";

export type AcpProbe = { ok: true; result: Record<string, unknown> } | { ok: false; error: string };

/**
 * Readiness probe: starts the agent, sends `initialize` and stops it. No model
 * request, no session and no credential is involved, so it is safe to run
 * from an environment test. Bounded by `timeoutMs`; the agent's process group
 * is always stopped.
 */
export async function probeAcpInitialize(command: string, cwd: string, env: Record<string, string>, timeoutMs = 15_000): Promise<AcpProbe> {
  const child = spawn(command, [], { cwd, env, stdio: ["pipe", "pipe", "pipe"], detached: process.platform !== "win32" });
  // An agent that exits at once closes its stdin under the write below; without
  // a listener that EPIPE would be an uncaught exception in the host process.
  // The failure is reported through the exit and error events instead.
  child.stdin.on("error", () => {});
  const outcome = await new Promise<AcpProbe>((resolve) => {
    let buffer = "";
    let stderr = "";
    const finish = (value: AcpProbe) => {
      clearTimeout(timer);
      resolve(value);
    };
    const timer = setTimeout(() => finish({ ok: false, error: `no initialize response within ${timeoutMs / 1000}s` }), timeoutMs);
    child.once("error", (error) => finish({ ok: false, error: error.message }));
    child.once("exit", (code) => finish({ ok: false, error: `exited with code ${code} before answering initialize${stderr ? `: ${stderr.trim().slice(0, 300)}` : ""}` }));
    child.stderr.setEncoding("utf8");
    child.stdout.setEncoding("utf8");
    child.stderr.on("data", (chunk) => {
      stderr = (stderr + chunk).slice(-1000);
    });
    child.stdout.on("data", (chunk) => {
      buffer += chunk;
      let index: number;
      while ((index = buffer.indexOf("\n")) >= 0) {
        const line = buffer.slice(0, index);
        buffer = buffer.slice(index + 1);
        try {
          const message = JSON.parse(line) as { id?: unknown; result?: Record<string, unknown>; error?: { message?: string } };
          if (message.id !== 1) continue;
          finish(message.result ? { ok: true, result: message.result } : { ok: false, error: message.error?.message ?? "initialize failed" });
        } catch {
          // Not a JSON line; keep reading.
        }
      }
    });
    child.stdin.write(`${JSON.stringify({ jsonrpc: "2.0", id: 1, method: "initialize", params: { protocolVersion: 1, clientCapabilities: {}, clientInfo: { name: "paperclip-vibe-environment-test", version: "0" } } })}\n`);
  });
  child.stdin.end();
  if (child.pid !== undefined) await reapProcessGroups([child.pid], 1_000);
  return outcome;
}
