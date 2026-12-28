import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import type { AdapterEnvironmentCheck, AdapterEnvironmentTestContext, AdapterEnvironmentTestResult, AdapterExecutionContext } from "@paperclipai/adapter-utils";
import { assertNoHostAcpxAuthEnvironment } from "@paperclipai/adapter-utils/acpx-engine/stock-runtime-options";
import { ensureAbsoluteDirectory, ensureCommandResolvable, isForbiddenConfigEnvKey } from "@paperclipai/adapter-utils/server-utils";
import { type } from "../metadata.js";
import { checkDedicatedVibeHome, readConfig } from "./config.js";
import { acpAgentVersion, checkInitializeResult } from "./acp/guard.js";
import { probeAcpInitialize } from "./acp/probe.js";
import { redactor, secretValues } from "./acp/redact.js";
import { acpLookupEnv, checkAcpSupport, isSupportedVibeAcpVersion } from "./acp/settings.js";
import { errorMessage } from "./skill-state.js";
import { buildEnvironment, probeVibe, requiredVibeFlags } from "./runtime.js";
import { unsupportedExecutionTargetMessage } from "./target.js";

function result(checks: AdapterEnvironmentCheck[]): AdapterEnvironmentTestResult {
  const status = checks.some((check) => check.level === "error")
    ? "fail"
    : checks.some((check) => check.level === "warn") ? "warn" : "pass";
  return { adapterType: type, status, checks, testedAt: new Date().toISOString() };
}

async function pathExists(value: string): Promise<boolean> {
  return fs.stat(value).then(() => true).catch(() => false);
}

/**
 * The experimental ACP engine's readiness: its settings are verifiable, the
 * agent starts and answers `initialize` with a supported version and the
 * capabilities the prototype uses. Nothing here calls a model or needs a
 * credential, so a passing probe says nothing about authentication.
 */
async function acpChecks(checks: AdapterEnvironmentCheck[], config: ReturnType<typeof readConfig>, raw: Record<string, unknown>): Promise<AdapterEnvironmentCheck[]> {
  let support: ReturnType<typeof checkAcpSupport>;
  try {
    support = checkAcpSupport(config, raw);
    checks.push({ code: "acp_settings", level: "info", message: "Settings are supported by the experimental ACP engine." });
  } catch (error) {
    checks.push({ code: "acp_settings", level: "error", message: error instanceof Error ? error.message : String(error) });
    return checks;
  }
  // A run refuses these keys, so the probe must not pass them off as usable.
  const managed = Object.keys(config.env).find((key) => isForbiddenConfigEnvKey(key));
  if (managed) {
    checks.push({ code: "env", level: "error", message: `Environment variable ${managed} is managed by Paperclip` });
    return checks;
  }
  // The shared engine refuses to start any agent while the server's environment holds ACPX_AUTH_* credentials, so a probe that passed
  // here would be followed by runs that all fail.
  try {
    assertNoHostAcpxAuthEnvironment();
  } catch (error) {
    checks.push({ code: "acpx_auth_env", level: "error", message: errorMessage(error), hint: "Unset these variables in the Paperclip server's environment." });
    return checks;
  }
  // Host defaults first: a PATH or HOME the agent configures is what its run uses, so it decides where the command is found.
  const env = acpLookupEnv(config);
  // The probe starts the real agent, and Vibe writes its log, history and trust list into its home as it starts. A diagnostic
  // must not create a home: with no agent known there is none to resolve (and the host's own `~/.vibe` is no one's to use),
  // a dedicated home that does not exist yet is created, private, by the first run, and a home the operator named that is
  // not there yet is theirs to create. The probe gets a throwaway one then.
  let probeHome: string | null;
  try {
    probeHome = config.vibeHome && (await pathExists(config.vibeHome)) ? null : await fs.mkdtemp(path.join(os.tmpdir(), "vibe-acp-probe-"));
  } catch (error) {
    // A full or read-only temporary directory is a finding of the test, not a failure of the test itself.
    checks.push({ code: "acp_initialize", level: "error", message: `Cannot create a throwaway Vibe home for the probe in ${os.tmpdir()}: ${errorMessage(error)}` });
    return checks;
  }
  env.VIBE_HOME = probeHome ?? config.vibeHome;
  try {
    return await probeAcp(checks, config, support, env);
  } finally {
    if (probeHome) await fs.rm(probeHome, { recursive: true, force: true }).catch(() => {});
  }
}

async function probeAcp(checks: AdapterEnvironmentCheck[], config: ReturnType<typeof readConfig>, support: ReturnType<typeof checkAcpSupport>, env: Record<string, string>): Promise<AdapterEnvironmentCheck[]> {
  try {
    await ensureCommandResolvable(support.acpCommand, config.cwd, env);
  } catch (error) {
    checks.push({ code: "acp_command", level: "error", message: error instanceof Error ? error.message : String(error), hint: "Install Mistral Vibe (it provides vibe-acp) or set acpCommand." });
    return checks;
  }
  // The agent's own error text can echo its environment; the report must not carry the configured credentials.
  const redact = redactor(secretValues([], config));
  const probe = await probeAcpInitialize(support.acpCommand, config.cwd, env, undefined, redact);
  if (!probe.ok) {
    checks.push({ code: "acp_initialize", level: "error", message: `${support.acpCommand} did not answer initialize: ${redact(probe.error)}` });
    return checks;
  }
  const refusal = checkInitializeResult(probe.result, { isSupportedVersion: isSupportedVibeAcpVersion, requiresMcp: false });
  checks.push(refusal
    ? { code: "acp_initialize", level: "error", message: refusal, hint: "The prototype is verified against Vibe 3.2.8 and later 3.2 releases." }
    : { code: "acp_initialize", level: "info", message: `${support.acpCommand} ${acpAgentVersion(probe.result)} supports session resume.` });
  checks.push({
    code: "billing_identity",
    level: "info",
    message: env.MISTRAL_API_KEY?.trim() ? "Usage is attributed to Mistral as metered API use (MISTRAL_API_KEY is set)." : "Billing type is reported as unknown: no MISTRAL_API_KEY is configured.",
  });
  checks.push({ code: "auth", level: "info", message: "Authentication is not checked by this probe: it makes no model request." });
  if (config.approvalPolicy === "auto-approve") {
    checks.push({ code: "approval", level: "warn", message: "auto-approve allows every Vibe tool call without confirmation.", hint: "Use accept-edits or ask unless this workspace is fully isolated." });
  }
  if (config.trustWorkspace) {
    checks.push({ code: "trust", level: "info", message: "trustWorkspace is not applied over ACP: Vibe runs in this workspace untrusted, so project configuration and skills are not loaded.", hint: "Use the CLI engine to pass --trust." });
  }
  return checks;
}

export async function testEnvironment(ctx: AdapterEnvironmentTestContext): Promise<AdapterEnvironmentTestResult> {
  const checks: AdapterEnvironmentCheck[] = [];
  const targetError = unsupportedExecutionTargetMessage(ctx.executionTarget);
  if (targetError) {
    checks.push({
      code: "local_target",
      level: "error",
      message: ctx.environmentName ? `[${ctx.environmentName}] ${targetError}` : targetError,
    });
    return result(checks);
  }
  let config: ReturnType<typeof readConfig>;
  try {
    // The host's environment test names no agent, so an unset vibeHome stays
    // unresolved here; a host that supplies agentId gets the run-time path.
    const agentId = (ctx as { agentId?: unknown }).agentId;
    config = readConfig(ctx.config, typeof agentId === "string" && agentId.trim() ? { companyId: ctx.companyId, agentId } : null);
    checks.push({ code: "config", level: "info", message: "Adapter configuration is valid." });
  } catch (error) {
    checks.push({ code: "config", level: "error", message: error instanceof Error ? error.message : String(error) });
    return result(checks);
  }
  try {
    await checkDedicatedVibeHome(config);
  } catch (error) {
    checks.push({ code: "vibe_home", level: "error", message: error instanceof Error ? error.message : String(error) });
    return result(checks);
  }
  try {
    await ensureAbsoluteDirectory(config.cwd);
    checks.push({ code: "cwd", level: "info", message: `Working directory is available: ${config.cwd}` });
  } catch (error) {
    checks.push({ code: "cwd", level: "error", message: error instanceof Error ? error.message : String(error) });
    return result(checks);
  }
  const probeContext = {
    runId: "environment-test",
    agent: { id: "environment-test", companyId: ctx.companyId, name: "Environment Test", adapterType: type, adapterConfig: ctx.config },
    runtime: { sessionId: null, sessionParams: null, sessionDisplayId: null, taskKey: null },
    config: ctx.config,
    context: {},
    onLog: async () => {},
  } as AdapterExecutionContext;
  if (config.executionEngine === "acp-experimental") return result(await acpChecks(checks, config, ctx.config));
  const env = buildEnvironment(probeContext, config);
  try {
    await ensureCommandResolvable(config.command, config.cwd, env);
    checks.push({ code: "command", level: "info", message: `Vibe executable is resolvable: ${config.command}` });
  } catch (error) {
    checks.push({ code: "command", level: "error", message: error instanceof Error ? error.message : String(error), hint: "Install Mistral Vibe or set command to its executable path." });
    return result(checks);
  }
  const version = await probeVibe(config.command, ["--version"], config.cwd, env, "environment-test-version");
  if (version.exitCode === 0) {
    checks.push({ code: "version", level: "info", message: version.stdout.trim().split(/\r?\n/)[0]?.slice(0, 200) || "Vibe version probe passed." });
  } else {
    checks.push({ code: "version", level: "error", message: `Vibe --version failed with exit code ${version.exitCode}.`, detail: version.stderr.trim().slice(0, 1000) });
  }
  const help = await probeVibe(config.command, ["--help"], config.cwd, env, "environment-test-help");
  const missing = help.exitCode === 0 ? requiredVibeFlags(config).filter((flag) => !help.stdout.includes(flag)) : requiredVibeFlags(config);
  if (help.exitCode === 0 && missing.length === 0) {
    checks.push({ code: "capabilities", level: "info", message: "Vibe supports the flags required by this adapter." });
  } else {
    checks.push({
      code: "capabilities",
      level: "error",
      message: help.exitCode === 0 ? `Vibe is missing required flags: ${missing.join(", ")}` : `Vibe --help failed with exit code ${help.exitCode}.`,
      detail: help.stderr.trim().slice(0, 1000) || null,
      hint: "Upgrade Mistral Vibe to a release with managed session IDs, output directories, and approval-policy flags.",
    });
  }
  const hasEnvironmentKey = Boolean(env.MISTRAL_API_KEY);
  if (!config.vibeHome) {
    // An environment key authenticates every agent's home, so only without one is there anything to warn about.
    const base = "vibeHome is not set, so each agent uses its own dedicated Vibe home, resolved when it runs: <paperclip instance>/vibe-homes/<companyId>/<agentId>.";
    checks.push(hasEnvironmentKey
      ? { code: "vibe_home", level: "info", message: `${base} MISTRAL_API_KEY is set, so authentication does not depend on that home.` }
      : {
        code: "vibe_home",
        level: "warn",
        message: `${base} Authentication there cannot be checked from this test.`,
        hint: "Authenticate each agent's home with VIBE_HOME=<path from the run log> vibe --setup, set MISTRAL_API_KEY through Paperclip secrets, or set vibeHome explicitly (for example ~/.vibe to keep using the shared home).",
      });
  }
  const hasHomeAuth = config.vibeHome
    ? (await pathExists(path.join(config.vibeHome, ".env"))) || (await pathExists(path.join(config.vibeHome, "config.toml")))
    : false;
  if (hasEnvironmentKey || hasHomeAuth) {
    checks.push({ code: "auth", level: "info", message: "Vibe authentication configuration is present; Vibe will validate it when a run starts." });
  } else if (config.vibeHome) {
    checks.push({ code: "auth", level: "warn", message: "No MISTRAL_API_KEY, vibeHome/.env, or vibeHome/config.toml was found.", hint: "Authenticate with Vibe, configure another supported provider, or set MISTRAL_API_KEY through Paperclip secrets." });
  }
  if (config.approvalPolicy === "auto-approve") {
    checks.push({ code: "approval", level: "warn", message: "auto-approve allows every Vibe tool call without confirmation.", hint: "Use accept-edits or ask unless this workspace is fully isolated." });
  }
  if (!config.trustWorkspace) {
    checks.push({ code: "trust", level: "warn", message: "trustWorkspace is disabled; Vibe may refuse project configuration and skills in a headless run." });
  }
  return result(checks);
}
