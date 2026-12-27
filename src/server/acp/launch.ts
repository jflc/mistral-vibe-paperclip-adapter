import { spawn } from "node:child_process";
import { createRequire } from "node:module";
import { PassThrough } from "node:stream";
import { StringDecoder } from "node:string_decoder";
import { pathToFileURL } from "node:url";
import type { createAcpxEngineExecutor } from "@paperclipai/adapter-utils/acpx-engine/execute";
import { assertNoHostAcpxAuthEnvironment, stockAcpRuntimeOptions } from "@paperclipai/adapter-utils/acpx-engine/stock-runtime-options";
import { settle, skipRun, type Redactor } from "./redact.js";
import { interpose, type AcpEvidence, type GuardPolicy } from "./guard.js";

type EngineOptions = NonNullable<Parameters<typeof createAcpxEngineExecutor>[0]>;
type CreateRuntime = NonNullable<EngineOptions["createRuntime"]>;
type RuntimeOptions = Parameters<CreateRuntime>[0];
type CreateAcpRuntime = (options: never) => ReturnType<CreateRuntime>;

/**
 * The engine bundles `acpx` inside `@paperclipai/adapter-utils` and does not
 * export a runtime factory, and the bare `acpx/runtime` specifier does not
 * resolve from this package. Resolve it from the engine's own location, so the
 * adapter and the engine share one copy and one set of error classes. An
 * upstream export (or a `createRuntime` that wraps the stock one) would remove
 * this; see docs/acp-prototype.md.
 */
export function loadCreateAcpRuntime(): Promise<CreateAcpRuntime> {
  loaded ??= resolveCreateAcpRuntime().catch((error) => {
    loaded = null;
    throw error;
  });
  return loaded;
}

let loaded: Promise<CreateAcpRuntime> | null = null;

async function resolveCreateAcpRuntime(): Promise<CreateAcpRuntime> {
  const engineUrl = import.meta.resolve("@paperclipai/adapter-utils/acpx-engine/execute");
  const resolved = createRequire(engineUrl).resolve("acpx/runtime");
  const module = (await import(pathToFileURL(resolved).href)) as { createAcpRuntime?: CreateAcpRuntime };
  if (typeof module.createAcpRuntime !== "function") throw new Error("acpx/runtime no longer exports createAcpRuntime");
  return module.createAcpRuntime;
}

export interface GuardedLaunch {
  policy: GuardPolicy;
  evidence: AcpEvidence;
  /**
   * Environment for this run's Vibe process only: Vibe settings, run-scoped
   * MCP tokens. It never reaches the engine's fingerprint, its saved session
   * record or this process's own environment.
   */
  launchEnv: Record<string, string>;
  /** Called with the pid of every agent process, which leads its own process group. */
  onAgentSpawn: (pid: number) => void;
  /** Called when that agent process has exited, while its group may still hold what its tools left behind. */
  onAgentExit?: (pid: number) => void;
  /** This run's credentials are removed by it; the agent's stderr passes through it before anything else sees it. */
  redact: Redactor;
}

/** Longest stretch of an unterminated stderr line held back, so a line with no newline cannot grow without bound. */
export const STDERR_PARTIAL_LIMIT = 64 * 1024;
/** What stays unwritten at least when that limit is hit: room for a credential that the next chunk completes. */
const STDERR_TAIL_KEEP = 1024;

/**
 * Replaces the child's stderr with a redacted copy. The engine writes what it
 * reads from stderr to its saved log and to this process's stderr as it
 * arrives, so a credential must be gone before it gets there. Redaction is
 * per line, so the redactor also knows each line of a multi-line credential.
 */
export function redactChildStderr(child: ReturnType<typeof spawn>, redact: GuardedLaunch["redact"]): void {
  const source = child.stderr;
  if (!source) return;
  // A credential that a later chunk completes starts within its own length of
  // the end of what is held, so that much stays unwritten.
  const keepLength = Math.max(STDERR_TAIL_KEEP, redact.longest);
  const limit = Math.max(STDERR_PARTIAL_LIMIT, keepLength * 2);
  const clean = new PassThrough();
  const decoder = new StringDecoder("utf8");
  let rest = "";
  let skipping = false;
  const emit = (text: string) => {
    if (text) clean.write(redact(text));
  };
  source.on("data", (chunk: Buffer | string) => {
    let text = typeof chunk === "string" ? chunk : decoder.write(chunk);
    if (skipping) ({ text, skipping } = skipRun(text));
    rest += text;
    const end = rest.lastIndexOf("\n");
    if (end >= 0) {
      emit(rest.slice(0, end + 1));
      rest = rest.slice(end + 1);
    }
    if (rest.length > limit) {
      // The tail a later chunk can still complete stays raw: a pattern (`token=`,
      // a key's first characters) would mask the start of a credential whose rest
      // has yet to arrive, and the rest would then be written unmasked. The cut
      // keeps a token that the patterns recognize whole on one side of it.
      const settled = settle(rest, keepLength, redact);
      clean.write(settled.out);
      rest = settled.held;
      skipping = skipping || settled.skipping;
    }
  });
  const finish = () => {
    emit(rest + decoder.end());
    rest = "";
    clean.end();
  };
  source.once("end", finish);
  source.once("error", finish);
  Object.defineProperty(child, "stderr", { value: clean, configurable: true });
}

/**
 * Puts this run's guards on a freshly spawned agent: its pid is reported, its
 * stderr is redacted and the wire guard sits on its stdio. Without file
 * descriptors to spare (EMFILE, ENFILE) Node returns a child that has no pipes
 * and reports the failure as an `error` event on the next tick: there is no
 * stdio to guard then, and the event needs a listener of its own, as one that
 * the engine attaches later may come too late to keep it from being uncaught.
 */
export function guardSpawnedAgent(child: ReturnType<typeof spawn>, launch: GuardedLaunch): void {
  if (child.pid !== undefined) {
    const pid = child.pid;
    launch.onAgentSpawn(pid);
    child.once("exit", () => launch.onAgentExit?.(pid));
  }
  if (!child.stdin || !child.stdout) {
    child.once("error", () => {});
    return;
  }
  redactChildStderr(child, launch.redact);
  interpose(child, launch.policy, launch.evidence);
}

/**
 * A `createRuntime` for the engine that starts Vibe with the run's launch
 * environment and puts the wire guard on the child's stdio.
 */
export function guardedRuntimeFactory(createAcpRuntime: CreateAcpRuntime, launch: GuardedLaunch): CreateRuntime {
  return (options: RuntimeOptions) => {
    assertNoHostAcpxAuthEnvironment();
    const launcher = (input: { command: string; args: readonly string[]; options: Parameters<typeof spawn>[2] }) => {
      // The stock hook has already applied the engine's launch environment.
      // The agent leads its own process group, so that whatever its tools
      // leave behind can be stopped as a group (see reap.ts).
      const child = spawn(input.command, [...input.args], {
        ...input.options,
        env: { ...input.options?.env, ...launch.launchEnv },
        detached: process.platform !== "win32",
      });
      guardSpawnedAgent(child, launch);
      return child;
    };
    const { getRuntimeParentContext: _parentContext, ...stock } = stockAcpRuntimeOptions({ ...options, spawnAgent: launcher as never });
    return createAcpRuntime(stock as never);
  };
}
