import fs from "node:fs/promises";
import { constants as fsConstants } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { redactDiagnosticText } from "@paperclipai/adapter-utils";
import type { AdapterSkillContext, AdapterSkillSnapshot } from "@paperclipai/adapter-utils";
import {
  buildPersistentSkillSnapshot,
  isPaperclipSkillSourceMissing,
  PAPERCLIP_OPERATIONAL_SKILL_KEY,
  readInstalledSkillTargets,
  readPaperclipRuntimeSkillEntries,
  resolveLegacyPaperclipDesiredSkillNames,
  resolvePaperclipDesiredSkillNames,
  writePaperclipSkillSyncPreference,
  type InstalledSkillTarget,
  type PaperclipSkillEntry,
} from "@paperclipai/adapter-utils/server-utils";
import { type } from "../metadata.js";
import { checkDedicatedVibeHome, ensureDedicatedVibeHome, readConfig, type VibeAdapterConfig } from "./config.js";
import { withSkillSyncLock } from "./skill-lock.js";
import {
  errorMessage,
  hasParentSegment,
  loadSkillLinksState,
  normalizeSkillSource,
  persistSkillLinksState,
  samePath,
  SAFE_SKILL_NAME,
  type LoadedSkillLinksState,
  type ManagedSkillLinkRecord,
  type SkillSyncScope,
} from "./skill-state.js";

const PACKAGE_ROOT = fileURLToPath(new URL("../../", import.meta.url));

const INSTALLED_DETAIL = "Symlinked from Paperclip into Vibe's skills directory.";
const UNUSABLE_DETAIL = "The Paperclip skill link is installed, but its skill directory is missing or unusable.";
const UNVERIFIED_DETAIL = "The Paperclip skill link is installed, but its skill directory could not be verified.";
const MISSING_DETAIL = "The Paperclip skill source is missing or the skill is not installed in Vibe.";
const EXTERNAL_CONFLICT_DETAIL = "A different user-owned skill occupies this name; Paperclip will not overwrite it.";
const EXTERNAL_DETAIL = "Installed in Vibe outside Paperclip management.";
const MANAGED_ORIGIN = { origin: "company_managed", originLabel: "Managed by Paperclip", readOnly: false } as const;
const TRACKING_DISABLED_CAUSE =
  " because ownership tracking is disabled (the state file is unreadable, corrupt, or for a different scope; repair or remove it and retry)";

/**
 * Fatal run-path mount failure. Messages must stay path-free and redacted:
 * execute() surfaces error.message verbatim in the run result.
 */
export class SkillMountError extends Error {
  constructor(message: string) {
    super(redactDiagnosticText(message));
    this.name = "SkillMountError";
  }
}

interface ApplyResult {
  warnings: string[];
  /** Desired keys left unmounted by a failed install or repoint, in catalog order. */
  mountFailedKeys: string[];
  /** The failed keys whose install was deferred because tracking is disabled. */
  trackingDeferredKeys: ReadonlySet<string>;
  /** Normalized key to the previous runtime name whose link stands in for a rename that could not be mounted. */
  retained: ReadonlyMap<string, string>;
}

interface SkillEntry extends PaperclipSkillEntry {
  /** Only this path may be used for mounting or verifying ownership. */
  mountSource: string | null;
}

interface LoadedSkills {
  entries: SkillEntry[];
  desiredSkills: string[];
  desiredKeys: ReadonlySet<string>;
  /** Explicitly chosen keys only (paperclipSkillSync.desiredSkills). Just these can fail a run; the legacy resolver's force-desired keys (operational, feedback) warn only — the operational skill has its own check. */
  explicitDesiredKeys: ReadonlySet<string>;
  skillsHome: string;
  /** True when paperclipRuntimeSkills is an explicit array (vs discovery). */
  catalogAuthoritative: boolean;
  /** Case-folded runtime names present in the catalog. */
  catalogNames: ReadonlySet<string>;
  /** Why removals and repoints are disabled for this sync; null when they may run. */
  cleanupDisabledReason: string | null;
  /** Normalized keys of catalog entries with unsafe runtime names. Reconciliation that would touch a link sharing one of these keys is skipped (the assignment is ambiguous); unrelated unsafe names block nothing. */
  unsafeKeys: ReadonlySet<string>;
  /** Desired keys whose catalog entry lost runtime-name dedup to a different key, so no entry mounts them. */
  droppedDesiredKeys: string[];
  links: LoadedSkillLinksState;
  warnings: string[];
}

/**
 * What lives at a skill path. For a symlink, `live.targetPath` is the resolved
 * link target, or null when it cannot be compared lexically (never ours).
 */
type Inspection =
  | { status: "present"; live: InstalledSkillTarget }
  | { status: "absent" }
  | { status: "error"; message: string };

/** Key comparison normalization shared by operational detection and unsafe-key ambiguity checks. */
function normalizedKey(key: string): string {
  return key.trim().toLowerCase();
}

function sameKey(a: string, b: string): boolean {
  return normalizedKey(a) === normalizedKey(b);
}

/** The operational skill key, compared the way the desired-skill resolver compares it. */
function isOperationalKey(key: string): boolean {
  return normalizedKey(key) === PAPERCLIP_OPERATIONAL_SKILL_KEY;
}

/** True when an unsafe-named catalog entry shares any of these keys, making the assignment ambiguous. */
function hasUnsafeKey(loaded: LoadedSkills, ...keys: (string | undefined)[]): boolean {
  return keys.some((key) => key !== undefined && loaded.unsafeKeys.has(normalizedKey(key)));
}

/**
 * Where a link's text leads, or null when it has a ".." segment: collapsing
 * ".." lexically can name a different directory from the one the filesystem
 * reaches through a symlinked parent. The adapter never writes such text.
 */
function resolveLinkText(linkPath: string, text: string): string | null {
  if (hasParentSegment(text)) return null;
  return path.resolve(path.dirname(linkPath), text);
}

/**
 * Fresh lstat + readlink of one skills-directory entry. Only ENOENT means
 * "absent": any other error is indeterminate and must never be treated as
 * absence (that would destroy ownership evidence on transient failures).
 */
async function inspectInstalledSkillTarget(target: string): Promise<Inspection> {
  let stat;
  try {
    stat = await fs.lstat(target);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return { status: "absent" };
    return { status: "error", message: errorMessage(error) };
  }
  if (stat.isSymbolicLink()) {
    let linked: string;
    try {
      linked = await fs.readlink(target);
    } catch (error) {
      return { status: "error", message: errorMessage(error) };
    }
    return { status: "present", live: { kind: "symlink", targetPath: resolveLinkText(target, linked) } };
  }
  return { status: "present", live: { kind: stat.isDirectory() ? "directory" : "file", targetPath: target } };
}

/** Lexical ownership match against a record (source or journaled previousSource). */
function matchesRecord(targetPath: string | null, record: ManagedSkillLinkRecord | undefined): boolean {
  if (!record || targetPath === null) return false;
  if (samePath(targetPath, record.source)) return true;
  return record.previousSource !== undefined && samePath(targetPath, record.previousSource);
}

/** A symlink Paperclip may remove: it matches the record, or points exactly at the catalog source. */
function isOwnedLink(live: InstalledSkillTarget, record: ManagedSkillLinkRecord | undefined, catalogSource: string | null): boolean {
  if (live.kind !== "symlink" || live.targetPath === null) return false;
  return matchesRecord(live.targetPath, record) || (catalogSource !== null && samePath(live.targetPath, catalogSource));
}

function liveLinksTo(live: InstalledSkillTarget, source: string | null): boolean {
  return live.kind === "symlink" && source !== null && live.targetPath !== null && samePath(live.targetPath, source);
}

function linksTo(inspection: Inspection, source: string | null): boolean {
  return inspection.status === "present" && liveLinksTo(inspection.live, source);
}

/** The key a link was mounted for, or null when the record does not vouch for the link. */
function managedKeyOf(live: InstalledSkillTarget, record: ManagedSkillLinkRecord | undefined): string | null {
  if (!record || live.kind !== "symlink" || !matchesRecord(live.targetPath, record)) return null;
  return liveLinksTo(live, record.source) ? record.key : record.previousKey ?? record.key;
}

/** True when the entry at linkPath is our link for this key and resolves to a usable skill. */
async function isMounted(linkPath: string, key: string, record: ManagedSkillLinkRecord | undefined): Promise<boolean> {
  const inspected = await inspectInstalledSkillTarget(linkPath);
  if (inspected.status !== "present") return false;
  const owner = managedKeyOf(inspected.live, record);
  return owner !== null && sameKey(owner, key) && usableSkillDirectory(linkPath);
}

/** Catalog entries that carry a desired skill and could mount it, leaving out revoked ones. */
function mountableEntries(loaded: LoadedSkills, key: string): PaperclipSkillEntry[] {
  return loaded.entries.filter((entry) =>
    sameKey(entry.key, key) &&
    loaded.desiredKeys.has(entry.key) &&
    SAFE_SKILL_NAME.test(entry.runtimeName) &&
    (isOperationalKey(entry.key) || !isPaperclipSkillSourceMissing(entry)));
}

async function loadSkills(configValue: Record<string, unknown>, config: VibeAdapterConfig, scope: SkillSyncScope): Promise<LoadedSkills> {
  // Before any state is read or any link is reconciled in a possibly aliased home.
  await checkDedicatedVibeHome(config);
  const warnings: string[] = [];
  const rawEntries = await readPaperclipRuntimeSkillEntries(configValue, PACKAGE_ROOT);
  const rawCatalog = configValue.paperclipRuntimeSkills;
  const catalogAuthoritative = Array.isArray(rawCatalog);
  const normalizationDrops = Array.isArray(rawCatalog) ? rawCatalog.length - rawEntries.length : 0;
  if (normalizationDrops > 0) {
    warnings.push(
      `${normalizationDrops} configured skill ${normalizationDrops === 1 ? "entry was" : "entries were"} dropped because ` +
      `${normalizationDrops === 1 ? "it is" : "they are"} malformed; stale skill link cleanup is disabled for this sync.`,
    );
  }
  // Desired skills are resolved against the raw catalog so dedupe can
  // prioritize them: a duplicate runtime name must never silently drop the
  // operational or a desired entry.
  const desiredSkills = resolveLegacyPaperclipDesiredSkillNames(configValue, rawEntries);
  const desiredKeys = new Set(desiredSkills);
  const explicitDesiredKeys = new Set(resolvePaperclipDesiredSkillNames(configValue, rawEntries));
  // Dedup priority: operational > explicitly chosen > force-desired > first-listed,
  // so a forced feedback skill never takes the name of a chosen one.
  const priority = (entry: PaperclipSkillEntry): number =>
    isOperationalKey(entry.key) ? 3 : explicitDesiredKeys.has(entry.key) ? 2 : desiredKeys.has(entry.key) ? 1 : 0;
  const seen = new Map<string, SkillEntry>();
  const dropped: PaperclipSkillEntry[] = [];
  const skillsHome = path.join(config.vibeHome, "skills");
  for (const raw of rawEntries) {
    let mountSource = normalizeSkillSource(raw.source, config.cwd, String(configValue.cwd));
    if (!mountSource) warnings.push(`Skill ${raw.key} has an ambiguous source containing ".." and cannot be mounted from it.`);
    else if (samePath(mountSource, path.join(skillsHome, raw.runtimeName))) {
      // A link to its own path would replace the working link with a loop.
      warnings.push(`Skill ${raw.key} has a source that is its own link and cannot be mounted from it.`);
      mountSource = null;
    }
    const entry: SkillEntry = { ...raw, source: mountSource ?? raw.source, mountSource };
    const folded = entry.runtimeName.toLowerCase();
    const existing = seen.get(folded);
    if (!existing) {
      seen.set(folded, entry);
      continue;
    }
    const kept = priority(entry) > priority(existing) ? entry : existing;
    const droppedEntry = kept === entry ? existing : entry;
    dropped.push(droppedEntry);
    seen.set(folded, kept);
    warnings.push(`Skipping skill ${droppedEntry.key} because its runtime name ${droppedEntry.runtimeName} duplicates skill ${kept.key}.`);
  }
  // Setting an existing Map key keeps its position: this is first-listed order.
  const entries = [...seen.values()];
  // Unsafe-named entries are never mounted; their keys make any reconciliation
  // touching a link with the same key ambiguous (the catalog may be trying to
  // reassign that key to an unmountable name). Computed pre-dedupe so a dropped
  // unsafe entry still flags its key. Unrelated unsafe names block nothing.
  const unsafeKeys = new Set(
    rawEntries.filter((entry) => !SAFE_SKILL_NAME.test(entry.runtimeName)).map((entry) => normalizedKey(entry.key)),
  );
  // A desired entry that lost dedup to a different key has no entry left to
  // mount it; the run-path post-condition fails such runs.
  const keptKeys = new Set(entries.map((entry) => entry.key));
  const droppedDesiredKeys = dropped
    .filter((entry) => explicitDesiredKeys.has(entry.key) && !keptKeys.has(entry.key))
    .map((entry) => entry.key);
  const links = await loadSkillLinksState(config.vibeHome, scope);
  warnings.push(...links.warnings);
  // Removals and repoints need durable tracking and an authoritative,
  // faithfully parsed catalog.
  const cleanupDisabledReason = !links.enabled
    ? "ownership tracking is disabled"
    : !catalogAuthoritative
      ? "the catalog is not authoritative"
      : normalizationDrops > 0
        ? "the catalog had malformed entries"
        : null;
  return {
    entries,
    desiredSkills,
    desiredKeys,
    skillsHome,
    catalogAuthoritative,
    catalogNames: new Set(seen.keys()),
    cleanupDisabledReason,
    unsafeKeys,
    droppedDesiredKeys,
    explicitDesiredKeys,
    links,
    warnings,
  };
}

async function applySkills(loaded: LoadedSkills): Promise<ApplyResult> {
  const warnings: string[] = [];
  const mountFailedKeys: string[] = [];
  const trackingDeferredKeys = new Set<string>();
  const { skillsHome, entries, desiredKeys: desired, links, cleanupDisabledReason } = loaded;
  const state = links.state;
  let dirty = false;

  /**
   * Returns true when there is nothing left to save or the save succeeded.
   * When tracking is disabled (no statePath) there is nothing to save and
   * record-less operation proceeds; a failed save returns false so
   * journal-first mutations can abort instead of losing ownership authority.
   */
  const persist = async (): Promise<boolean> => {
    if (!dirty || !links.statePath) return true;
    const ok = await persistSkillLinksState(links.statePath, state, warnings);
    if (ok) dirty = false;
    return ok;
  };

  /**
   * Set or drop (undefined) one ownership record, then save. Dropping a record
   * that does not exist changes nothing but still retries an earlier failed save.
   */
  const setRecord = (name: string, record: ManagedSkillLinkRecord | undefined): Promise<boolean> => {
    if (record || name in state.links) dirty = true;
    if (record) state.links[name] = record;
    else delete state.links[name];
    return persist();
  };

  /**
   * Plain symlink creation: never repairs or overwrites an existing entry.
   * EEXIST means a racer created the target; callers re-read and re-verify.
   */
  const createLink = async (source: string, target: string): Promise<void> => {
    try {
      await fs.symlink(source, target);
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "EEXIST") {
        warnings.push(`Could not create skill link: ${errorMessage(error)}`);
      }
    }
  };

  /** ENOENT-tolerant unlink; other failures warn and report false. */
  const unlink = async (target: string): Promise<boolean> => {
    try {
      await fs.unlink(target);
      return true;
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === "ENOENT") return true;
      warnings.push(`Could not remove skill link: ${errorMessage(error)}`);
      return false;
    }
  };

  /**
   * Mutate-first removal of a verified-owned link. The entry is re-inspected
   * immediately before the unlink and must still be the same symlink that was
   * verified (expectedTargetPath); anything else is kept. The dirent is
   * confirmed gone before the caller drops the record.
   */
  const removeVerifiedLink = async (target: string, expectedTargetPath: string | null): Promise<"removed" | "failed" | "reappeared"> => {
    const recheck = await inspectInstalledSkillTarget(target);
    if (recheck.status === "error") {
      warnings.push(`Could not re-inspect a skill link before removal; keeping it and its record: ${recheck.message}`);
      return "failed";
    }
    if (recheck.status === "absent") return "removed";
    if (!linksTo(recheck, expectedTargetPath)) return "reappeared";
    if (!(await unlink(target))) return "failed";
    const after = await inspectInstalledSkillTarget(target);
    if (after.status === "error") {
      warnings.push(`Could not confirm a skill link removal; keeping its record: ${after.message}`);
      return "failed";
    }
    return after.status === "absent" ? "removed" : "reappeared";
  };

  const relinquish = async (name: string, record: ManagedSkillLinkRecord): Promise<void> => {
    warnings.push(`Skill link ${name} (key ${record.key}) no longer matches its recorded source; keeping the existing entry.`);
    await setRecord(name, undefined);
  };

  const warnOccupied = (name: string, target: string): void => {
    warnings.push(`Skill ${name} was not changed because a different entry already exists at ${target}.`);
  };

  /**
   * Mount a desired skill where nothing exists. Deferred when tracking is
   * disabled (no untracked links that could never be cleaned up) or the source
   * is not usable. The ownership record is saved before the link is created.
   */
  const install = async (entry: SkillEntry, target: string, record: ManagedSkillLinkRecord | undefined): Promise<void> => {
    const { key, runtimeName: name } = entry;
    const fail = (warning: string): void => {
      warnings.push(warning);
      mountFailedKeys.push(key);
    };
    if (!links.enabled) {
      trackingDeferredKeys.add(key);
      return fail(`Skill ${key} was not mounted because ownership tracking is disabled; no untracked link was created.`);
    }
    if (!entry.mountSource || !(await usableSkillDirectory(entry.mountSource))) return fail(`Skill ${key} was not mounted because the selected source is not usable.`);
    if (!(await setRecord(name, { key, source: entry.mountSource }))) {
      await setRecord(name, record);
      return fail(`Skill ${key} could not be mounted because its ownership record could not be saved.`);
    }
    await createLink(entry.mountSource, target);
    const after = await inspectInstalledSkillTarget(target);
    if (after.status === "error") {
      // Indeterminate: the link may be on disk. Keep the committed journal
      // record — never roll back on an inspection failure.
      warnings.push(`Skill ${key} was created but could not be verified; keeping its ownership record: ${after.message}`);
      return;
    }
    if (linksTo(after, entry.mountSource)) return;
    await setRecord(name, record);
    if (after.status === "present") warnOccupied(name, target);
    else fail(`Skill ${key} could not be mounted.`);
  };

  /**
   * A desired skill whose name holds one of our links is only mounted if that
   * link is for this skill and usable. An entry that is not ours stays a
   * warn-only conflict, and the operational skill has its own check.
   */
  const requireMounted = async (entry: PaperclipSkillEntry, target: string): Promise<void> => {
    const { key, runtimeName: name } = entry;
    if (isOperationalKey(key)) return;
    const inspected = await inspectInstalledSkillTarget(target);
    if (inspected.status === "error") {
      warnings.push(`Could not verify the mount for skill ${key} at ${name}: ${inspected.message}`);
      return;
    }
    if (inspected.status === "absent") return;
    const owner = managedKeyOf(inspected.live, state.links[name]);
    if (owner === null) return;
    if (!sameKey(owner, key)) {
      if (mountFailedKeys.includes(key)) return;
      warnings.push(`Skill ${key} is not mounted: the managed link ${name} still belongs to skill ${owner}.`);
    } else if (!(await usableSkillDirectory(target))) warnings.push(`Skill ${key} is linked at ${name} but its source is not usable.`);
    else return;
    mountFailedKeys.push(key);
  };

  /**
   * Repoint a verified-owned link to a new source. Journal-first: the record
   * carries both the new source and the on-disk previous source until the swap
   * is verified, so a crash on either side still verifies against a known
   * source. The journal must be saved before any disk mutation, and ownership
   * is re-verified immediately before the unlink (the journal write is an await
   * during which an external actor may replace the entry). Failures keep or
   * revert the record — ownership evidence is never deleted here.
   */
  const repoint = async (entry: SkillEntry, target: string, mounted: { key: string; source: string }, record: ManagedSkillLinkRecord): Promise<void> => {
    const name = entry.runtimeName;
    if (cleanupDisabledReason) {
      warnings.push(`Skill ${entry.key} was not updated because cleanup is disabled for this sync (${cleanupDisabledReason}); the existing link was kept.`);
      return;
    }
    if (hasUnsafeKey(loaded, entry.key, record.key, mounted.key)) {
      warnings.push(`Skill ${entry.key} was not updated because an unsafe catalog entry shares its key; the existing link was kept.`);
      return;
    }
    // A previous version can stand in for the same key. Other owners are
    // reconciled separately after the mount attempts.
    const dependency = entry.mountSource ? await dependsOnLink(entry.mountSource, target) : false;
    if (!entry.mountSource || dependency !== false || !(await usableSkillDirectory(entry.mountSource))) {
      const outcome = sameKey(mounted.key, entry.key) ? "; the existing link was kept" : "";
      const reason = dependency === false ? "" : dependency === true ? " (it resolves through the link being replaced)" : " (it could not be inspected)";
      warnings.push(`Skill ${entry.key} was not updated because the selected source is not usable${reason}${outcome}.`);
      return;
    }
    const previousSource = mounted.source;
    /** Record what is still on disk: the old source, under the old key. */
    const revert = () => setRecord(name, { key: mounted.key, source: previousSource });
    const journal: ManagedSkillLinkRecord = { key: entry.key, source: entry.mountSource, previousSource };
    if (mounted.key !== entry.key) journal.previousKey = mounted.key;
    if (!(await setRecord(name, journal))) {
      await setRecord(name, record);
      warnings.push(`Skill ${entry.key} could not be updated because its ownership record could not be saved; the existing link was kept.`);
      return;
    }
    const recheck = await inspectInstalledSkillTarget(target);
    if (recheck.status === "error") {
      warnings.push(`Skill ${entry.key} could not be updated because the entry could not be re-inspected; the existing link was kept.`);
      return;
    }
    if (recheck.status === "present") {
      // The entry changed during the journal write: not verifiably ours.
      if (!linksTo(recheck, previousSource)) return relinquish(name, record);
      if (!(await unlink(target))) {
        await revert();
        warnings.push(`Skill ${entry.key} could not be updated to its new source; the existing link was kept.`);
        return;
      }
    }
    await createLink(entry.mountSource, target);
    const after = await inspectInstalledSkillTarget(target);
    if (after.status === "error") {
      // Indeterminate, as in install: keep the journal record.
      warnings.push(`Skill ${entry.key} was updated but could not be verified; keeping its ownership record: ${after.message}`);
      return;
    }
    if (linksTo(after, entry.mountSource)) {
      await setRecord(name, { key: entry.key, source: entry.mountSource });
      return;
    }
    if (after.status === "absent") {
      // Nothing mounted: a mount failure, not a mere update failure.
      warnings.push(`Skill ${entry.key} could not be updated to its new source and is now unmounted; the update will be retried on the next sync.`);
      mountFailedKeys.push(entry.key);
      return;
    }
    if (linksTo(after, previousSource)) {
      await revert();
      warnings.push(`Skill ${entry.key} could not be updated to its new source; the existing link was kept.`);
      return;
    }
    await relinquish(name, record);
  };

  await fs.mkdir(skillsHome, { recursive: true });

  // Pass 1 — catalog entries. The unsafe-name check stays first, before any
  // desired check: run-cancellation behavior depends on that warning firing.
  // Unsafe names gate cleanup per key, never globally, so one odd name cannot
  // freeze every other skill's cleanup.
  // A reused name may still hold another key's only working installation.
  // Decide its fate after every key has had a chance to mount at its new name.
  const reassigned = new Map<string, { owner: string; source: string; incoming: SkillEntry }>();
  const desiredEntries: PaperclipSkillEntry[] = [];
  const takeovers: { entry: SkillEntry; target: string }[] = [];
  /** Names a deferred takeover left to their owner: pass 2 must not prune them this sync. */
  const protectedNames = new Set<string>();

  /** True when the catalog still carries this desired skill but none of its names holds it. */
  const awaitsMount = async (key: string): Promise<boolean> => {
    const replacements = mountableEntries(loaded, key);
    const mounted = await Promise.all(replacements.map((entry) =>
      isMounted(path.join(skillsHome, entry.runtimeName), entry.key, state.links[entry.runtimeName])));
    return replacements.length > 0 && !mounted.includes(true);
  };

  /**
   * Whether any other desired skill's mounted link is built on `target`
   * ("depends"), or could not be shown independent of it ("unknown"). The
   * previous owner's replacement is one such link, but so is any unrelated
   * skill whose source sits under the name about to change hands.
   */
  const dependentMount = async (target: string, ownName: string): Promise<"depends" | "unknown" | null> => {
    let unknown = false;
    const scanned = new Set<string>([ownName]);
    for (const other of loaded.entries) {
      if (!desired.has(other.key) || !SAFE_SKILL_NAME.test(other.runtimeName) || scanned.has(other.runtimeName)) continue;
      scanned.add(other.runtimeName);
      const inspected = await inspectInstalledSkillTarget(path.join(skillsHome, other.runtimeName));
      if (inspected.status === "error") {
        unknown = true;
        continue;
      }
      if (inspected.status !== "present" || inspected.live.kind !== "symlink" || !inspected.live.targetPath) continue;
      const result = await dependsOnLink(inspected.live.targetPath, target);
      if (result === true) return "depends";
      if (result === null) unknown = true;
    }
    // A recorded link whose owner still awaits its mount stands in for it and
    // is retained later, so it counts even though no catalog name points at it.
    for (const [name, record] of Object.entries(state.links)) {
      if (scanned.has(name)) continue;
      const inspected = await inspectInstalledSkillTarget(path.join(skillsHome, name));
      if (inspected.status === "error") {
        unknown = true;
        continue;
      }
      if (inspected.status !== "present" || inspected.live.kind !== "symlink" || !inspected.live.targetPath) continue;
      const key = managedKeyOf(inspected.live, record);
      if (key === null || !(await awaitsMount(key))) continue;
      const result = await dependsOnLink(inspected.live.targetPath, target);
      if (result === true) return "depends";
      if (result === null) unknown = true;
    }
    return unknown ? "unknown" : null;
  };

  /** A force-desired skill (not chosen, not operational) taking a name an explicit or operational skill holds. */
  const isFeedbackTakeover = (incoming: SkillEntry, owner: string): boolean =>
    !isOperationalKey(incoming.key) &&
    ![...loaded.explicitDesiredKeys].some((chosen) => sameKey(chosen, incoming.key)) &&
    (isOperationalKey(owner) || [...loaded.explicitDesiredKeys].some((chosen) => sameKey(chosen, owner)));

  /** Mount a desired entry at its name: install, adopt a matching link, repoint an owned one, or leave an occupant alone. */
  const mountDesired = async (
    entry: SkillEntry,
    target: string,
    inspected: Inspection,
    record: ManagedSkillLinkRecord | undefined,
    owner: string | null,
  ): Promise<void> => {
    const { runtimeName: name, key } = entry;
    if (inspected.status !== "present") {
      await install(entry, target, record);
      return;
    }
    const { live } = inspected;
    if (entry.mountSource && linksTo(inspected, entry.mountSource)) {
      // Already correct: upsert the record (adoption of pre-state-file
      // links, journal clearing after a crash).
      if (!record || record.key !== key || !samePath(record.source, entry.mountSource) || record.previousSource !== undefined) {
        await setRecord(name, { key, source: entry.mountSource });
      }
    } else if (record && owner !== null && live.targetPath !== null) {
      // Verified-owned link at a recorded source, including the journal of a
      // crashed repoint.
      await repoint(entry, target, { key: owner, source: live.targetPath }, record);
    } else {
      // A directory, file or link that is not verifiably ours: never touched.
      warnOccupied(name, target);
      if (record) await relinquish(name, record);
    }
  };
  for (const entry of entries) {
    const { runtimeName: name, key } = entry;
    if (!SAFE_SKILL_NAME.test(name)) {
      warnings.push(`Skipping skill ${key} because its runtime name is unsafe.`);
      continue;
    }
    const target = path.join(skillsHome, name);
    const isDesired = desired.has(key);
    const record = state.links[name];
    const inspected = await inspectInstalledSkillTarget(target);
    if (inspected.status === "error") {
      warnings.push(`Could not inspect skill entry ${name}; leaving it and its record untouched: ${inspected.message}`);
      continue;
    }
    const live = inspected.status === "present" ? inspected.live : null;

    const owner = live && managedKeyOf(live, record);
    if (owner && live?.targetPath && !sameKey(owner, key)) {
      reassigned.set(name, { owner, source: live.targetPath, incoming: entry });
      if (!isDesired || isPaperclipSkillSourceMissing(entry)) {
        if (isDesired) warnings.push(`Skill ${key} is desired but its source is missing.`);
        continue;
      }
    }

    // Missing source: revoked content must not stay discoverable — except the
    // operational skill, where a temporary materialization failure must not
    // destroy a working setup (keep the last-known link and warn).
    if (isPaperclipSkillSourceMissing(entry)) {
      if (isOperationalKey(key)) {
        warnings.push(`Operational skill ${key} source is missing; keeping the last-known link ${name}.`);
        continue;
      }
      if (!live) {
        if (record) await setRecord(name, undefined);
        if (isDesired) warnings.push(`Skill ${key} is desired but its source is missing.`);
        continue;
      }
      if (isOwnedLink(live, record, entry.mountSource)) {
        if (hasUnsafeKey(loaded, key, record?.key, record?.previousKey)) {
          warnings.push(`Skill ${key} source is missing, but an unsafe catalog entry shares its key; keeping link ${name}.`);
          continue;
        }
        if (cleanupDisabledReason) {
          warnings.push(`Skill ${key} source is missing, but cleanup is disabled for this sync (${cleanupDisabledReason}); keeping link ${name}.`);
          continue;
        }
        const removed = await removeVerifiedLink(target, live.targetPath);
        if (removed === "removed") {
          await setRecord(name, undefined);
          warnings.push(`Skill ${key} source is missing; removed managed link ${name}.`);
        } else if (removed === "reappeared") {
          warnings.push(`Skill ${name} changed during cleanup and was kept.`);
        }
        continue;
      }
      warnings.push(`Skill ${key} source is missing; the existing entry at ${name} was kept.`);
      if (record) await relinquish(name, record);
      continue;
    }

    if (isDesired) {
      desiredEntries.push(entry);
      if (owner && !sameKey(owner, key) && isFeedbackTakeover(entry, owner)) {
        // Decided after every ordinary mount: the previous owner may still need
        // this link as its rename fallback.
        takeovers.push({ entry, target });
        continue;
      }
      await mountDesired(entry, target, inspected, record, owner);
      continue;
    }

    // Not desired: remove only verified-owned stale links, mutate-first.
    if (!live) {
      if (record) await setRecord(name, undefined);
      continue;
    }
    if (isOwnedLink(live, record, entry.mountSource)) {
      if (hasUnsafeKey(loaded, key, record?.key, record?.previousKey)) {
        warnings.push(`Stale skill link ${name} was kept because an unsafe catalog entry shares its key.`);
        continue;
      }
      if (cleanupDisabledReason) {
        warnings.push(`Stale skill link ${name} was kept because cleanup is disabled for this sync (${cleanupDisabledReason}).`);
        continue;
      }
      const removed = await removeVerifiedLink(target, live.targetPath);
      if (removed === "removed") await setRecord(name, undefined);
      else if (removed === "reappeared") warnings.push(`Stale skill ${name} changed during cleanup and was kept.`);
      continue;
    }
    if (live.kind !== "symlink" && live.targetPath !== null && entry.mountSource && samePath(live.targetPath, entry.mountSource)) {
      warnings.push(`Stale skill ${name} was not removed because it is not a symlink.`);
      continue;
    }
    if (record) await relinquish(name, record);
  }

  // Deferred feedback takeovers, now that every ordinary mount has been tried.
  // The previous owner keeps the name while it still awaits its own mount and
  // the link works; otherwise the takeover proceeds with all the usual gates.
  for (const { entry, target } of takeovers) {
    const inspected = await inspectInstalledSkillTarget(target);
    if (inspected.status === "error") {
      warnings.push(`Could not inspect skill entry ${entry.runtimeName}; skipping its takeover and keeping the link: ${inspected.message}`);
      protectedNames.add(entry.runtimeName);
      continue;
    }
    const record = state.links[entry.runtimeName];
    const owner = inspected.status === "present" ? managedKeyOf(inspected.live, record) : null;
    if (owner && !sameKey(owner, entry.key)) {
      if ((await awaitsMount(owner)) && (await skillDirectoryState(target)) !== "unusable") continue;
      const dependent = await dependentMount(target, entry.runtimeName);
      if (dependent) {
        const reason = dependent === "depends" ? "another desired skill's mount is built on that link" : "it could not be verified that no desired skill's mount is built on that link";
        warnings.push(`Skill ${entry.key} was not mounted at ${entry.runtimeName}: ${reason}.`);
        // Only an owner that is still authorized to mount keeps the name; a
        // revoked one is pruned as usual (and the dependent skill fails the run).
        if (mountableEntries(loaded, owner).length > 0) protectedNames.add(entry.runtimeName);
        continue;
      }
    }
    await mountDesired(entry, target, inspected, record, owner);
  }

  // Renames: a desired skill that is mounted under no catalog name keeps its
  // working link under the previous one. Decided before pass 2 prunes, so it
  // also holds when cleanup is disabled. A link that cannot be inspected is
  // held too: only a confirmed problem may authorize its removal.
  const kept = new Set<string>(protectedNames);
  for (const [name, record] of Object.entries(state.links)) {
    const prior = reassigned.get(name);
    if (!prior && loaded.catalogNames.has(name.toLowerCase())) continue;
    const linkPath = path.join(skillsHome, name);
    const inspected = await inspectInstalledSkillTarget(linkPath);
    if (inspected.status === "error") {
      warnings.push(`Could not inspect skill link ${name}; keeping it and its record: ${inspected.message}`);
      kept.add(name);
      continue;
    }
    if (inspected.status === "absent") continue;
    const key = managedKeyOf(inspected.live, record);
    if (prior) {
      // Only reconcile the original occupant. A successful swap or adoption
      // transfers the name, and a concurrent user replacement is never ours.
      if (!key || !sameKey(key, prior.owner) || !linksTo(inspected, prior.source)) {
        reassigned.delete(name);
        continue;
      }
      const { incoming } = prior;
      if (desired.has(incoming.key) && !isPaperclipSkillSourceMissing(incoming)) {
        // requireMounted cannot detect a failed replacement after pruning.
        mountFailedKeys.push(incoming.key);
        warnings.push(`Skill ${incoming.key} is not mounted: the managed link ${name} still belongs to skill ${key}.`);
      }
    }
    if (key === null || !(await awaitsMount(key))) continue;
    if ((await skillDirectoryState(linkPath)) !== "unusable") kept.add(name);
  }

  // Pass 2 — recorded links whose runtime name left the catalog or changed hands. An absent
  // field (discovery fallback) or malformed entries must never authorize
  // pruning. Records whose key is shared with an unsafe-named entry are kept.
  // Removals happen even when the key is still desired (revocation wins); a
  // warning is emitted in that case. Links kept for a rename are skipped.
  if (!cleanupDisabledReason) {
    for (const [name, record] of Object.entries(state.links)) {
      const prior = reassigned.get(name);
      if (kept.has(name) || (!prior && loaded.catalogNames.has(name.toLowerCase()))) continue;
      if (hasUnsafeKey(loaded, record.key, record.previousKey, prior?.incoming.key)) {
        warnings.push(`Skill link ${name} (key ${record.key}) was kept because an unsafe catalog entry shares its key.`);
        continue;
      }
      if (!SAFE_SKILL_NAME.test(name)) {
        await setRecord(name, undefined);
        continue;
      }
      const target = path.join(skillsHome, name);
      const inspected = await inspectInstalledSkillTarget(target);
      if (inspected.status === "error") {
        warnings.push(`Could not inspect skill link ${name}; keeping it and its record: ${inspected.message}`);
        continue;
      }
      if (inspected.status === "absent") {
        // Nothing on disk: drop the record silently.
        await setRecord(name, undefined);
        continue;
      }
      const { live } = inspected;
      if (prior && !linksTo(inspected, prior.source)) {
        warnings.push(`Skill link ${name} changed during reconciliation and was kept.`);
        continue;
      }
      if (live.kind === "symlink" && matchesRecord(live.targetPath, record)) {
        const removed = await removeVerifiedLink(target, live.targetPath);
        if (removed === "removed") {
          await setRecord(name, undefined);
          const owner = prior?.owner ?? managedKeyOf(live, record) ?? record.key;
          const renamed = entries.some((entry) => desired.has(entry.key) && sameKey(entry.key, owner));
          if (renamed) {
            warnings.push(`Skill ${owner} changed runtime name; removed its managed link under the previous name ${name}.`);
          } else if (prior) {
            warnings.push(`Removed managed link ${name} for revoked skill ${owner}.`);
          } else if (desired.has(owner)) {
            warnings.push(`Skill ${owner} is no longer in the Paperclip catalog; removed its managed link ${name}.`);
          }
        } else if (removed === "reappeared") {
          warnings.push(`Stale skill link ${name} changed during cleanup and was kept.`);
        }
        continue;
      }
      await relinquish(name, record);
    }
  }

  // Mounts are judged after pruning, which may have removed something a link
  // resolves through.
  for (const entry of desiredEntries) {
    await requireMounted(entry, path.join(skillsHome, entry.runtimeName));
  }
  const retained = new Map<string, string>();
  for (const name of kept) {
    const linkPath = path.join(skillsHome, name);
    const inspected = await inspectInstalledSkillTarget(linkPath);
    if (inspected.status !== "present") continue;
    // A journaled link may still point to the previous skill after an interrupted repoint.
    const key = managedKeyOf(inspected.live, state.links[name]);
    if (key === null || !(await awaitsMount(key)) || !(await usableSkillDirectory(linkPath))) continue;
    warnings.push(`Skill ${key} is not mounted under its new runtime name; keeping the previous link ${name}.`);
    retained.set(normalizedKey(key), name);
  }

  return {
    warnings,
    mountFailedKeys: mountFailedKeys.filter((key) => !retained.has(normalizedKey(key))),
    trackingDeferredKeys,
    retained,
  };
}

/**
 * Does the link target resolve to an accessible skill directory with a
 * readable SKILL.md? Used by the narrowed fail-fast policy: a run fails only
 * when no usable operational skill is mounted, not when the mounted version
 * differs from the catalog selection.
 */
async function usableSkillDirectory(targetPath: string): Promise<boolean> {
  return (await skillDirectoryState(targetPath)) === "usable";
}

/** The directory entry at `entryPath` with its parents resolved but its own name left unfollowed. */
async function canonicalEntry(entryPath: string): Promise<string> {
  const resolved = path.join(await fs.realpath(path.dirname(entryPath)), path.basename(entryPath));
  return process.platform === "win32" ? resolved.toLowerCase() : resolved;
}

/**
 * True when resolving `source` passes through the entry at `target` itself, so
 * pointing `target` at `source` would make a loop. Compares physical identity
 * (dev/ino) of every prefix of the source path: lstat follows symlinked
 * parents but not the last component, so an alias of the skills directory and
 * a path below the link are both caught, while an unrelated alias of the same
 * directory is not. A prefix that does not exist (ENOENT/ENOTDIR) cannot be a
 * working dependency: the path is dead, so the answer is false. Null when the
 * answer cannot be established (any other error, or the target itself cannot
 * be inspected). This only ever vetoes a mutation; it never establishes
 * ownership. It examines the lexical prefixes of `source`, not every hop of a
 * symlink chain the final component may lead into. On a filesystem with no
 * inode numbers that is also case-insensitive (outside Windows), a source
 * spelled with different casing than the link can be missed.
 */
async function dependsOnLink(source: string, target: string): Promise<boolean | null> {
  try {
    const link = await fs.lstat(target, { bigint: true });
    // Without stable inode numbers, identity is the canonical parent plus the
    // un-followed final name, which still sees through aliased parents.
    const hasIdentity = link.ino !== 0n;
    const canonicalTarget = hasIdentity ? "" : await canonicalEntry(target);
    const { root } = path.parse(source);
    let prefix = root;
    for (const part of source.slice(root.length).split(path.sep).filter(Boolean)) {
      prefix = path.join(prefix, part);
      try {
        if (hasIdentity) {
          const stats = await fs.lstat(prefix, { bigint: true });
          if (stats.ino === link.ino && stats.dev === link.dev) return true;
        } else if ((await canonicalEntry(prefix)) === canonicalTarget) {
          return true;
        }
      } catch (error) {
        const { code } = error as NodeJS.ErrnoException;
        if (code === "ENOENT" || code === "ENOTDIR") return false;
        return null;
      }
    }
    return false;
  } catch {
    return null;
  }
}

/** Errors that show a path cannot be used; any other may be transient. */
const UNUSABLE_CODES = new Set(["ENOENT", "ENOTDIR", "ELOOP", "EACCES", "EPERM"]);

/** As usableSkillDirectory, telling a confirmed problem from a failed inspection. */
async function skillDirectoryState(targetPath: string): Promise<"usable" | "unusable" | "unknown"> {
  try {
    // stat follows symlinks, so a link chain is judged by what it ends at.
    if (!(await fs.stat(targetPath)).isDirectory()) return "unusable";
    const skillMdPath = path.join(targetPath, "SKILL.md");
    if (!(await fs.stat(skillMdPath)).isFile()) return "unusable";
    // stat alone does not check read permission: verify the file is readable.
    await fs.access(skillMdPath, fsConstants.R_OK);
    return "usable";
  } catch (error) {
    return UNUSABLE_CODES.has((error as NodeJS.ErrnoException).code ?? "") ? "unusable" : "unknown";
  }
}

/**
 * Run-path post-condition (narrowed fail-fast policy): a desired, available
 * skill that failed to mount fails the run; the operational skill fails the
 * run only when no usable skill is mounted at its name after the install
 * attempt (a usable older version warns and runs) and no usable link under a
 * previous runtime name stands in for it. Discovery mode never fails
 * a run — its catalog is not authoritative. An unsafe operational runtime
 * name keeps main's warn-and-run behavior rather than bricking every run.
 */
async function evaluateRunPostCondition(loaded: LoadedSkills, applied: ApplyResult, warnings: string[]): Promise<SkillMountError | null> {
  if (!loaded.catalogAuthoritative) return null;
  // Only explicitly chosen keys fail the run here. The legacy resolver also
  // force-desires keys the user cannot deselect: feedback skills warn only, and
  // the operational skill has its own check below.
  const failedKey = applied.mountFailedKeys.find((key) => loaded.explicitDesiredKeys.has(key));
  if (failedKey !== undefined) {
    const cause = applied.trackingDeferredKeys.has(failedKey) ? TRACKING_DISABLED_CAUSE : "";
    return new SkillMountError(`Paperclip skill ${failedKey} could not be mounted${cause}; refusing to start the run without it.`);
  }
  // A desired entry that lost runtime-name dedup to a different key has no
  // entry left to mount it: fail the run, not just warn.
  if (loaded.droppedDesiredKeys.length > 0) {
    return new SkillMountError(
      `Paperclip skill ${loaded.droppedDesiredKeys[0]} could not be mounted because its runtime name duplicates another catalog entry; refusing to start the run without it.`,
    );
  }
  const operational = loaded.entries.find((entry) => isOperationalKey(entry.key));
  if (!operational || !loaded.desiredKeys.has(operational.key)) return null;
  if (!SAFE_SKILL_NAME.test(operational.runtimeName)) return null;
  const linkPath = path.join(loaded.skillsHome, operational.runtimeName);
  const inspected = await inspectInstalledSkillTarget(linkPath);
  if (inspected.status === "error") {
    return new SkillMountError(
      `The Paperclip operational skill (${PAPERCLIP_OPERATIONAL_SKILL_KEY}, runtime name "${operational.runtimeName}") could not be inspected; refusing to start the run without Paperclip API access.`,
    );
  }
  const live = inspected.status === "present" ? inspected.live : null;
  if (live?.kind === "symlink") {
    // Our own link for another skill is not the operational skill.
    const owner = managedKeyOf(live, loaded.links.state.links[operational.runtimeName]);
    if ((owner === null || isOperationalKey(owner)) && (await usableSkillDirectory(linkPath))) {
      if (!linksTo(inspected, operational.mountSource)) {
        warnings.push(`Operational skill ${operational.key} is mounted from a source different from the catalog selection; running with the mounted version.`);
      }
      return null;
    }
  }
  const previousName = applied.retained.get(normalizedKey(operational.key));
  if (previousName !== undefined) {
    const previousPath = path.join(loaded.skillsHome, previousName);
    if (await isMounted(previousPath, operational.key, loaded.links.state.links[previousName])) {
      warnings.push(`Operational skill ${operational.key} could not be mounted as ${operational.runtimeName}; running with the previous link ${previousName}.`);
      return null;
    }
  }
  // When no link exists and tracking is disabled, the install was deferred
  // for that reason: name the cause and the repair.
  // A present-but-unusable entry (user directory, dangling link) fails for
  // its own reason and gets no tracking cause.
  const cause = !live && !loaded.links.enabled ? TRACKING_DISABLED_CAUSE : "";
  return new SkillMountError(
    `The Paperclip operational skill (${PAPERCLIP_OPERATIONAL_SKILL_KEY}, runtime name "${operational.runtimeName}") is not mounted and usable${cause}; refusing to start the run without Paperclip API access.`,
  );
}

/**
 * Re-label snapshot entries using the ownership records: a recorded link that
 * still matches its recorded source on disk is Paperclip-managed even when
 * the catalog no longer describes it (adapter-utils infers management from
 * the current catalog source only). Entries that do not match are left
 * exactly as adapter-utils computed them.
 */
async function applyRecordOwnership(base: AdapterSkillSnapshot, loaded: LoadedSkills, installed: Map<string, InstalledSkillTarget>): Promise<AdapterSkillSnapshot> {
  if (!loaded.links.enabled) return base;
  const entries = base.entries.map((entry) => ({ ...entry }));
  const managedKeys = new Set<string>();

  for (const [name, record] of Object.entries(loaded.links.state.links)) {
    const live = installed.get(name);
    if (!live || live.kind !== "symlink" || !live.targetPath) continue;
    const owner = managedKeyOf(live, record);
    if (owner === null) continue;
    const index = entries.findIndex((entry) => entry.runtimeName === name);
    const current = index >= 0 ? entries[index] : undefined;
    if (!current) continue;
    const selected = loaded.entries.find((entry) => entry.runtimeName === name);
    if (selected && sameKey(owner, current.key)) {
      if (isPaperclipSkillSourceMissing(selected)) continue;
      const pendingUpdate = !selected.mountSource || !samePath(live.targetPath, selected.mountSource);
      entries[index] = {
        ...current,
        managed: true,
        ...MANAGED_ORIGIN,
        // A pending update means the mounted version is NOT the selected one:
        // report stale rather than installed so the snapshot stays honest.
        state: current.desired && !pendingUpdate ? "installed" : "stale",
        detail: pendingUpdate ? `${INSTALLED_DETAIL} (source update pending)` : INSTALLED_DETAIL,
      };
      managedKeys.add(current.key);
    } else {
      const renamed = loaded.entries.some((entry) => sameKey(entry.key, owner));
      const awaitingRename = mountableEntries(loaded, owner).length > 0;
      const stillDesired = awaitingRename || loaded.desiredKeys.has(owner);
      const fate = loaded.cleanupDisabledReason
        ? "kept until an authoritative catalog sync"
        : hasUnsafeKey(loaded, owner)
          ? "kept while an unsafe catalog entry shares its key"
          : awaitingRename
            ? "kept until the skill is mounted at its new name"
            : "removed on the next sync";
      const subject = renamed
        ? "Managed link under a previous runtime name"
        : stillDesired
          ? "Managed link for a desired skill that is no longer in the Paperclip catalog"
          : "Managed link no longer in the Paperclip catalog";
      // Keep the incoming catalog row separate from the previous owner's link.
      entries[selected ? entries.length : index] = {
        runtimeName: name,
        sourcePath: null,
        targetPath: live.targetPath,
        key: owner,
        desired: stillDesired,
        managed: true,
        ...MANAGED_ORIGIN,
        state: "stale",
        detail: `${subject}; ${fate}.`,
      };
      managedKeys.add(owner);
    }
  }

  // Merge duplicate keys: drop the "desired but not available" placeholder
  // when a record-backed managed entry exists for the same key (its warning
  // is kept). Re-sort: adapter-utils sorted before this post-processing.
  const merged = entries.filter((entry) => !(entry.runtimeName === null && managedKeys.has(entry.key)));
  merged.sort((left, right) => left.key.localeCompare(right.key));
  return { ...base, entries: merged };
}

/**
 * adapter-utils collapses ".." in link text. Derive each target again from the
 * raw text, so such a link (or one that cannot be re-read) never reads as managed.
 */
async function readComparableSkillTargets(skillsHome: string): Promise<Map<string, InstalledSkillTarget>> {
  const installed = await readInstalledSkillTargets(skillsHome);
  for (const [name, target] of installed) {
    if (target.kind !== "symlink") continue;
    const linkPath = path.join(skillsHome, name);
    const text = await fs.readlink(linkPath).catch(() => null);
    installed.set(name, { ...target, targetPath: text === null ? null : resolveLinkText(linkPath, text) });
  }
  return installed;
}

async function snapshot(loaded: LoadedSkills, applyWarnings: string[]): Promise<AdapterSkillSnapshot> {
  const installed = await readComparableSkillTargets(loaded.skillsHome);
  const catalogTargets = new Map(installed);
  for (const { runtimeName, key } of loaded.entries) {
    const live = installed.get(runtimeName);
    const owner = live && managedKeyOf(live, loaded.links.state.links[runtimeName]);
    if (owner && !sameKey(owner, key)) catalogTargets.delete(runtimeName);
  }
  const base = buildPersistentSkillSnapshot({
    adapterType: type,
    availableEntries: loaded.entries,
    desiredSkills: loaded.desiredSkills,
    installed: catalogTargets,
    skillsHome: loaded.skillsHome,
    locationLabel: loaded.skillsHome,
    installedDetail: INSTALLED_DETAIL,
    missingDetail: MISSING_DETAIL,
    externalConflictDetail: EXTERNAL_CONFLICT_DETAIL,
    externalDetail: EXTERNAL_DETAIL,
    warnings: [...loaded.warnings, ...applyWarnings],
  });
  return confirmInstalledRows(await applyRecordOwnership(base, loaded, installed), loaded.skillsHome);
}

/** Never report a link as installed unless its skill directory is confirmed usable. */
async function confirmInstalledRows(base: AdapterSkillSnapshot, skillsHome: string): Promise<AdapterSkillSnapshot> {
  const entries = await Promise.all(base.entries.map(async (entry) => {
    if (entry.state !== "installed") return entry;
    // An unsafe name is never joined into a path or statted: it cannot be confirmed.
    if (!entry.runtimeName || !SAFE_SKILL_NAME.test(entry.runtimeName)) return { ...entry, state: "stale" as const, detail: UNVERIFIED_DETAIL };
    const state = await skillDirectoryState(path.join(skillsHome, entry.runtimeName));
    if (state === "usable") return entry;
    const detail = state === "unusable" ? UNUSABLE_DETAIL : UNVERIFIED_DETAIL;
    return { ...entry, state: "stale" as const, detail };
  }));
  return { ...base, entries };
}

export async function listSkills(ctx: AdapterSkillContext): Promise<AdapterSkillSnapshot> {
  const scope: SkillSyncScope = { agentId: ctx.agentId, companyId: ctx.companyId };
  const config = readConfig(ctx.config, scope);
  return withSkillSyncLock(config.vibeHome, async () => {
    const loaded = await loadSkills(ctx.config, config, scope);
    return snapshot(loaded, []);
  });
}

export async function syncSkills(ctx: AdapterSkillContext, desiredSkills: string[]): Promise<AdapterSkillSnapshot> {
  const configValue = writePaperclipSkillSyncPreference(ctx.config, desiredSkills);
  const scope: SkillSyncScope = { agentId: ctx.agentId, companyId: ctx.companyId };
  const config = readConfig(configValue, scope);
  // Before the first run the skill sync would otherwise create the home itself, with the umask's mode.
  await ensureDedicatedVibeHome(config);
  return withSkillSyncLock(config.vibeHome, async () => {
    const loaded = await loadSkills(configValue, config, scope);
    const applied = await applySkills(loaded);
    return snapshot(loaded, applied.warnings);
  });
}

export async function syncSkillsForRun(
  configValue: Record<string, unknown>,
  onLog: (stream: "stdout" | "stderr", chunk: string) => Promise<void>,
  scope: SkillSyncScope,
  signal?: AbortSignal,
): Promise<void> {
  const config = readConfig(configValue, scope);
  // Skill sync would otherwise create an absent default home with the umask's mode.
  await ensureDedicatedVibeHome(config);
  let warnings: string[] = [];
  const fatal = await withSkillSyncLock(config.vibeHome, async () => {
    const loaded = await loadSkills(configValue, config, scope);
    const applied = await applySkills(loaded);
    warnings = [...loaded.warnings, ...applied.warnings];
    return evaluateRunPostCondition(loaded, applied, warnings);
  }, signal);
  // Log after releasing the lock: onLog can call back into the host, which
  // may synchronize skills again for the same vibeHome.
  for (const warning of warnings) {
    await onLog("stderr", `[paperclip-skills] ${warning}\n`);
  }
  if (fatal) throw fatal;
}
