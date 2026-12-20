import { createHash, randomUUID } from "node:crypto";
import fs from "node:fs/promises";
import path from "node:path";

/**
 * Persistent ownership state for Paperclip-managed skill symlinks.
 *
 * The state file lives outside `vibeHome/skills` (every dirent there is
 * reported as an installed skill) and is scoped per agent so agents sharing a
 * default `~/.vibe` never prune each other's links. It is treated as
 * untrusted, user-editable input: every record is validated on load and every
 * mutation is verified against the on-disk link before it is applied.
 */

export const SAFE_SKILL_NAME = /^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/;

const STATE_DIRECTORY = "paperclip-skill-links";
const STATE_VERSION = 1;

export interface SkillSyncScope {
  agentId: string;
  companyId: string;
}

export interface ManagedSkillLinkRecord {
  key: string;
  /** Normalized absolute source path the link currently points at. */
  source: string;
  /**
   * Journal field: the previous source while a repoint is in flight. Written
   * before the disk mutation and cleared after verified success, so a crash on
   * either side of the mutation still verifies against a known source.
   */
  previousSource?: string;
}

export interface SkillLinksState {
  version: number;
  /** Raw `companyId/agentId`, stored for debuggability; the filename is the hash. */
  scope: string;
  links: Record<string, ManagedSkillLinkRecord>;
}

export interface LoadedSkillLinksState {
  state: SkillLinksState;
  /** Null when the scope is invalid: state tracking is disabled for the call. */
  statePath: string | null;
  enabled: boolean;
  warnings: string[];
}

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

function emptyState(scope: SkillSyncScope): SkillLinksState {
  return { version: STATE_VERSION, scope: `${scope.companyId}/${scope.agentId}`, links: {} };
}

function validateScope(scope: SkillSyncScope): string | null {
  if (!scope.companyId || !scope.companyId.trim() || !scope.agentId || !scope.agentId.trim()) {
    return "agentId and companyId must be non-empty";
  }
  return null;
}

/**
 * State file path for a scope. The filename is a fixed-length lowercase hex
 * hash of an unambiguous encoding, so long ids cannot overflow filename
 * limits, case-variant ids cannot collide on case-insensitive filesystems,
 * and no separator can appear in the name.
 */
export function skillLinksStatePath(vibeHome: string, scope: SkillSyncScope): string {
  const hash = createHash("sha256")
    .update(JSON.stringify([scope.companyId, scope.agentId]))
    .digest("hex")
    .slice(0, 32);
  return path.join(vibeHome, STATE_DIRECTORY, `${hash}.json`);
}

/** Normalize a configured source for comparison and for symlink text. */
export function normalizeSkillSource(raw: string, cwd: string): string {
  return path.resolve(cwd, raw.trim());
}

/**
 * Normalize an absolute path read from the state file. Returns null when the
 * stored value cannot ever match a resolved link target (relative paths),
 * so invalid records fail safe instead of matching unexpectedly.
 */
function normalizeStoredSource(value: unknown): string | null {
  if (typeof value !== "string" || !value.trim()) return null;
  const trimmed = value.trim();
  if (!path.isAbsolute(trimmed)) return null;
  return path.resolve(trimmed);
}

export async function loadSkillLinksState(vibeHome: string, scope: SkillSyncScope): Promise<LoadedSkillLinksState> {
  const warnings: string[] = [];
  const scopeError = validateScope(scope);
  if (scopeError) {
    warnings.push(`Skill link tracking is disabled: ${scopeError}.`);
    return { state: emptyState(scope), statePath: null, enabled: false, warnings };
  }
  const statePath = skillLinksStatePath(vibeHome, scope);
  const disabled = { state: emptyState(scope), statePath, enabled: true, warnings };

  let raw: string;
  try {
    raw = await fs.readFile(statePath, "utf8");
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return disabled;
    warnings.push(`Skill link state could not be read; ignoring it: ${errorMessage(error)}`);
    return disabled;
  }

  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    warnings.push("Skill link state is corrupt; ignoring it.");
    return disabled;
  }
  if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed)) {
    warnings.push("Skill link state is corrupt; ignoring it.");
    return disabled;
  }
  const record = parsed as Record<string, unknown>;
  if (record.version !== STATE_VERSION || typeof record.links !== "object" || record.links === null || Array.isArray(record.links)) {
    warnings.push("Skill link state has an unsupported shape; ignoring it.");
    return disabled;
  }

  const state = emptyState(scope);
  for (const [name, value] of Object.entries(record.links as Record<string, unknown>)) {
    if (!SAFE_SKILL_NAME.test(name)) {
      warnings.push(`Skill link state record for "${name}" was ignored because its runtime name is unsafe.`);
      continue;
    }
    if (typeof value !== "object" || value === null || Array.isArray(value)) {
      warnings.push(`Skill link state record for "${name}" was ignored because it is invalid.`);
      continue;
    }
    const raw3 = value as Record<string, unknown>;
    const source = normalizeStoredSource(raw3.source);
    const key = typeof raw3.key === "string" ? raw3.key.trim() : "";
    if (!source || !key) {
      warnings.push(`Skill link state record for "${name}" was ignored because it is invalid.`);
      continue;
    }
    const link: ManagedSkillLinkRecord = { key, source };
    if (raw3.previousSource !== undefined) {
      const previousSource = normalizeStoredSource(raw3.previousSource);
      if (previousSource) link.previousSource = previousSource;
      else warnings.push(`Skill link state record for "${name}" had an invalid previous source; the field was dropped.`);
    }
    state.links[name] = link;
  }
  return { state, statePath, enabled: true, warnings };
}

/**
 * Atomically persist the state (unique temp file + rename in the same
 * directory). Failures only warn and report false: every decision re-verifies
 * against the on-disk link, so a lost persist degrades to a warning or
 * residue, never a wrong deletion. Process-crash safe; not power-loss safe
 * (no fsync). Callers keep their dirty flag on failure so the next persist
 * retries.
 */
export async function persistSkillLinksState(statePath: string, state: SkillLinksState, warnings: string[]): Promise<boolean> {
  const tmp = `${statePath}.${process.pid}.${randomUUID()}.tmp`;
  try {
    await fs.mkdir(path.dirname(statePath), { recursive: true });
    await fs.writeFile(tmp, `${JSON.stringify(state, null, 2)}\n`, "utf8");
    await fs.rename(tmp, statePath);
    return true;
  } catch (error) {
    await fs.unlink(tmp).catch(() => {});
    warnings.push(`Could not persist skill link state: ${errorMessage(error)}`);
    return false;
  }
}

/**
 * Compare two paths the way ownership verification needs: lexical equality of
 * normalized absolute paths, or realpath equality when both exist on disk
 * (covers `/var` vs `/private/var` and symlinked source directories). A
 * dangling side falls back to lexical comparison only. Results are memoized
 * per sync.
 */
export function createSamePath(): (a: string, b: string) => Promise<boolean> {
  const realpathCache = new Map<string, Promise<string | null>>();
  const realpath = (candidate: string): Promise<string | null> => {
    let cached = realpathCache.get(candidate);
    if (!cached) {
      cached = fs.realpath(candidate).catch(() => null);
      realpathCache.set(candidate, cached);
    }
    return cached;
  };
  return async (a, b) => {
    const na = path.normalize(a);
    const nb = path.normalize(b);
    if (na === nb) return true;
    const [ra, rb] = await Promise.all([realpath(na), realpath(nb)]);
    return ra !== null && rb !== null && ra === rb;
  };
}
