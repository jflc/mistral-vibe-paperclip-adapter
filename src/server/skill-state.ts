import { createHash, randomUUID } from "node:crypto";
import fs from "node:fs/promises";
import path from "node:path";
import { asRecord } from "./parse.js";

/**
 * Persistent ownership state for Paperclip-managed skill symlinks.
 *
 * The state file lives outside `vibeHome/skills` (every dirent there is
 * reported as an installed skill) and is scoped per agent so agents sharing a
 * default `~/.vibe` never prune each other's records. It is treated as
 * untrusted, user-editable input: every record is validated on load and every
 * mutation is verified against the on-disk link before it is applied.
 *
 * Loading is fail-closed: only a clean ENOENT means "no state yet". Any other
 * read problem (permission error, corrupt JSON, unsupported version, scope
 * mismatch) disables tracking for that call and never overwrites the existing
 * file, so ownership evidence is never destroyed by a transient failure.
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
  /**
   * Journal field: the key of the link at previousSource, when the repoint
   * moves this runtime name to a different skill.
   */
  previousKey?: string;
}

export interface SkillLinksState {
  version: number;
  /** Unambiguous JSON encoding of [companyId, agentId]; verified on load. */
  scope: string;
  links: Record<string, ManagedSkillLinkRecord>;
}

export interface LoadedSkillLinksState {
  state: SkillLinksState;
  /** Null when tracking is disabled for this call: nothing is persisted. */
  statePath: string | null;
  enabled: boolean;
  warnings: string[];
}

export function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

export function scopeEncoding(scope: SkillSyncScope): string {
  return JSON.stringify([scope.companyId, scope.agentId]);
}

function emptyState(scope: SkillSyncScope): SkillLinksState {
  // Null-prototype dictionary: valid runtime names like "constructor" or
  // "toString" must not resolve to inherited Object.prototype properties.
  const links = Object.create(null) as Record<string, ManagedSkillLinkRecord>;
  return { version: STATE_VERSION, scope: scopeEncoding(scope), links };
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
  const hash = createHash("sha256").update(scopeEncoding(scope)).digest("hex").slice(0, 32);
  return path.join(vibeHome, STATE_DIRECTORY, `${hash}.json`);
}

// Resolving ".." lexically can cross a symlinked parent and change the target.
export function hasParentSegment(value: string): boolean {
  return value.split(process.platform === "win32" ? /[\\/]/ : "/").includes("..");
}

/** Normalize a configured source for comparison and for symlink text. */
export function normalizeSkillSource(raw: string, cwd: string, rawCwd: string): string | null {
  const source = raw.trim();
  if (hasParentSegment(source) || (!path.isAbsolute(source) && hasParentSegment(rawCwd.trim()))) return null;
  return path.resolve(cwd, source);
}

/**
 * Lexical equality of normalized absolute paths. Ownership never relies on
 * realpath: a user's own symlink chain that merely resolves to a recorded
 * source is not ours, and must not be adopted or removed because of it.
 */
export function samePath(a: string, b: string): boolean {
  return path.normalize(a) === path.normalize(b);
}

/**
 * Normalize an absolute path read from the state file. Returns null when the
 * stored value cannot ever match a resolved link target (relative paths),
 * so invalid records fail safe instead of matching unexpectedly.
 */
function normalizeStoredSource(value: unknown): string | null {
  // Never trim: the state file stores resolved paths, and a directory name can
  // legitimately end in whitespace. Trimming would make a record match a
  // different, user-owned link.
  if (typeof value !== "string" || !value.trim()) return null;
  if (!path.isAbsolute(value) || hasParentSegment(value)) return null;
  return path.resolve(value);
}

export async function loadSkillLinksState(vibeHome: string, scope: SkillSyncScope): Promise<LoadedSkillLinksState> {
  const warnings: string[] = [];
  const disabled = (warning: string): LoadedSkillLinksState => {
    warnings.push(warning);
    return { state: emptyState(scope), statePath: null, enabled: false, warnings };
  };
  const scopeError = validateScope(scope);
  if (scopeError) return disabled(`Skill link tracking is disabled: ${scopeError}.`);
  const statePath = skillLinksStatePath(vibeHome, scope);

  // The state file is replaced by rename on every write, which would destroy a
  // user's symlink and leave its target stale, so never follow one.
  const stateStats = await fs.lstat(statePath).then(
    (stats) => stats,
    (error: NodeJS.ErrnoException) => error,
  );
  if (stateStats instanceof Error) {
    if (stateStats.code === "ENOENT") return { state: emptyState(scope), statePath, enabled: true, warnings };
    return disabled(`Skill link tracking is disabled because the state file could not be read; it will not be overwritten: ${errorMessage(stateStats)}`);
  }
  if (stateStats.isSymbolicLink()) {
    return disabled("Skill link tracking is disabled because the state file is a symlink; it will not be followed or overwritten.");
  }

  let raw: string;
  try {
    raw = await fs.readFile(statePath, "utf8");
  } catch (error) {
    return disabled(`Skill link tracking is disabled because the state file could not be read; it will not be overwritten: ${errorMessage(error)}`);
  }

  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    return disabled("Skill link tracking is disabled because the state file is corrupt; remove or fix it to re-enable tracking. The file will not be overwritten.");
  }
  const file = asRecord(parsed);
  if (!file) {
    return disabled("Skill link tracking is disabled because the state file has an unsupported shape; it will not be overwritten.");
  }
  if (file.version !== STATE_VERSION) {
    return disabled("Skill link tracking is disabled because the state file version is unsupported; it will not be overwritten.");
  }
  if (file.scope !== scopeEncoding(scope)) {
    return disabled("Skill link tracking is disabled because the state file belongs to a different agent scope; it will not be overwritten.");
  }
  const links = asRecord(file.links);
  if (!links) {
    return disabled("Skill link tracking is disabled because the state file has an unsupported shape; it will not be overwritten.");
  }

  const state = emptyState(scope);
  for (const [name, value] of Object.entries(links)) {
    if (!SAFE_SKILL_NAME.test(name)) {
      warnings.push(`Skill link state record for "${name}" was ignored because its runtime name is unsafe.`);
      continue;
    }
    const fields = asRecord(value);
    if (!fields) {
      warnings.push(`Skill link state record for "${name}" was ignored because it is invalid.`);
      continue;
    }
    const source = normalizeStoredSource(fields.source);
    const key = typeof fields.key === "string" ? fields.key.trim() : "";
    if (!source || !key) {
      warnings.push(`Skill link state record for "${name}" was ignored because it is invalid.`);
      continue;
    }
    const link: ManagedSkillLinkRecord = { key, source };
    if (fields.previousSource !== undefined) {
      const previousSource = normalizeStoredSource(fields.previousSource);
      if (previousSource) link.previousSource = previousSource;
      else warnings.push(`Skill link state record for "${name}" had an invalid previous source; the field was dropped.`);
    }
    if (fields.previousKey !== undefined) {
      const previousKey = typeof fields.previousKey === "string" ? fields.previousKey.trim() : "";
      if (previousKey && link.previousSource) link.previousKey = previousKey;
      else warnings.push(`Skill link state record for "${name}" had an invalid previous key; the field was dropped.`);
    }
    state.links[name] = link;
  }
  return { state, statePath, enabled: true, warnings };
}

/**
 * Atomically persist the state (unique temp file + rename in the same
 * directory). Failures only warn and report false: callers keep their dirty
 * flag so the next persist retries, and journal-first mutations abort when
 * the ownership record cannot be saved. Process-crash safe; not power-loss
 * safe (no fsync).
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
