import path from "node:path";
import type { AdapterSessionCodec } from "@paperclipai/adapter-utils";
import { sessionCodec as acpSessionCodec } from "@paperclipai/adapter-utils/acpx-engine/session-codec";

const UUID_PATTERN = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;

export type VibeSessionParams = {
  version: 1;
  sessionId: string;
  cwd: string;
  vibeHome: string;
};

export function parseSessionParams(raw: unknown): VibeSessionParams | null {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return null;
  const value = raw as Record<string, unknown>;
  if (value.version !== 1 || typeof value.sessionId !== "string" || !UUID_PATTERN.test(value.sessionId)) return null;
  if (typeof value.cwd !== "string" || !path.isAbsolute(value.cwd)) return null;
  if (typeof value.vibeHome !== "string" || !path.isAbsolute(value.vibeHome)) return null;
  return {
    version: 1,
    sessionId: value.sessionId,
    cwd: path.resolve(value.cwd),
    vibeHome: path.resolve(value.vibeHome),
  };
}

export function createSessionParams(sessionId: string, cwd: string, vibeHome: string): VibeSessionParams {
  return { version: 1, sessionId, cwd: path.resolve(cwd), vibeHome: path.resolve(vibeHome) };
}

export function canResumeSession(session: VibeSessionParams | null, cwd: string, vibeHome: string): session is VibeSessionParams {
  return session !== null && session.cwd === path.resolve(cwd) && session.vibeHome === path.resolve(vibeHome);
}

/** Session params written by the experimental ACP engine (src/server/acp). */
export function parseAcpSessionParams(raw: unknown): Record<string, unknown> | null {
  return acpSessionCodec.deserialize(raw);
}

/**
 * Stored params are CLI-shaped (`version: 1`) or ACP-shaped. The two never
 * mix: each engine ignores the other's, so switching engines starts a fresh
 * session instead of resuming an id the other engine cannot vouch for.
 */
export const sessionCodec = {
  deserialize(raw) {
    const session = parseSessionParams(raw);
    return session ? { ...session } : parseAcpSessionParams(raw);
  },
  // Both directions validate the same way (as the upstream codec's serialize does), so a value that cannot be read back is never stored.
  serialize(params) {
    const session = parseSessionParams(params);
    return session ? { ...session } : parseAcpSessionParams(params);
  },
  getDisplayId(params) {
    return parseSessionParams(params)?.sessionId ?? acpSessionCodec.getDisplayId?.(parseAcpSessionParams(params)) ?? null;
  },
} satisfies AdapterSessionCodec;
