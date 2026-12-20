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
import { readConfig, type VibeAdapterConfig } from "./config.js";
import { withSkillSyncLock } from "./skill-lock.js";
import {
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
const MISSING_DETAIL = "The Paperclip skill source is missing or the skill is not installed in Vibe.";
const EXTERNAL_CONFLICT_DETAIL = "A different user-owned skill occupies this name; Paperclip will not overwrite it.";
const EXTERNAL_DETAIL = "Installed in Vibe outside Paperclip management.";
const MANAGED_ORIGIN = { origin: "company_managed", originLabel: "Managed by Paperclip", readOnly: false } as const;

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

type DesiredOutcome = "ok" | "conflict" | "mount-failed" | "update-failed" | "removed-missing" | "skipped-missing" | "skipped-unsafe";

interface DesiredSkillOutcome {
  key: string;
  runtimeName: string;
  outcome: DesiredOutcome;
}

interface ApplyResult {
  warnings: string[];
  outcomes: DesiredSkillOutcome[];
}

interface LoadedSkills {
  config: VibeAdapterConfig;
  entries: PaperclipSkillEntry[];
  desiredSkills: string[];
  /** Explicitly chosen keys only (paperclipSkillSync.desiredSkills). Just these can fail a run; the legacy resolver's force-desired keys (operational, feedback) warn only — the operational skill has its own check. */
  explicitDesiredKeys: ReadonlySet<string>;
  skillsHome: string;
  /** True when paperclipRuntimeSkills is an explicit array (vs discovery). */
  catalogAuthoritative: boolean;
  /** Configured entries dropped as malformed; > 0 disables stale-link pruning. */
  normalizationDrops: number;
  /** Normalized keys of catalog entries with unsafe runtime names. Reconciliation that would touch a link sharing one of these keys is skipped (the assignment is ambiguous); unrelated unsafe names block nothing. */
  unsafeKeys: ReadonlySet<string>;
  /** Desired keys whose catalog entry lost runtime-name dedup to a different key, so no entry mounts them. */
  droppedDesiredKeys: string[];
  links: LoadedSkillLinksState;
  warnings: string[];
}

interface LiveTarget {
  kind: "symlink" | "directory" | "file";
  /** Resolved link target for symlinks; the path itself otherwise. */
  targetPath: string | null;
}

type Inspection =
  | { status: "present"; live: LiveTarget }
  | { status: "absent" }
  | { status: "error"; message: string };

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

/** Key comparison normalization shared by operational detection and unsafe-key ambiguity checks. */
function normalizedKey(key: string): string {
  return key.trim().toLowerCase();
}

/** The operational skill key, compared the way the desired-skill resolver compares it. */
function isOperationalKey(key: string): boolean {
  return normalizedKey(key) === PAPERCLIP_OPERATIONAL_SKILL_KEY;
}

/** True when an unsafe-named catalog entry shares this key, making its assignment ambiguous. */
function keyHasUnsafeCatalogEntry(loaded: LoadedSkills, key: string | undefined): boolean {
  return key !== undefined && loaded.unsafeKeys.has(normalizedKey(key));
}

/**
 * Fresh lstat + readlink of one skills-directory entry. Only ENOENT means
 * "absent": any other error is indeterminate and must never be treated as
 * absence (that would destroy ownership evidence on transient failures).
 */
async function inspectLiveTarget(target: string): Promise<Inspection> {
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
    return { status: "present", live: { kind: "symlink", targetPath: path.resolve(path.dirname(target), linked) } };
  }
  return { status: "present", live: { kind: stat.isDirectory() ? "directory" : "file", targetPath: target } };
}

/** Lexical ownership match against a record (source or journaled previousSource). */
function matchesRecord(targetPath: string, record: ManagedSkillLinkRecord | undefined): boolean {
  if (!record) return false;
  if (samePath(targetPath, record.source)) return true;
  return record.previousSource !== undefined && samePath(targetPath, record.previousSource);
}

async function loadSkills(configValue: Record<string, unknown>, config: VibeAdapterConfig, scope: SkillSyncScope): Promise<LoadedSkills> {
  const warnings: string[] = [];
  const rawEntries = await readPaperclipRuntimeSkillEntries(configValue, PACKAGE_ROOT);
  const rawCatalog = configValue.paperclipRuntimeSkills;
  const catalogAuthoritative = Array.isArray(rawCatalog);
  const normalizationDrops = Array.isArray(rawCatalog) ? rawCatalog.length - rawEntries.length : 0;
  if (catalogAuthoritative && normalizationDrops > 0) {
    warnings.push(
      `${normalizationDrops} configured skill ${normalizationDrops === 1 ? "entry was" : "entries were"} dropped because ` +
      `${normalizationDrops === 1 ? "it is" : "they are"} malformed; stale skill link cleanup is disabled for this sync.`,
    );
  }
  // Desired skills are resolved against the raw catalog so dedupe can
  // prioritize them (see the priority function below for the ranking).
  // A duplicate runtime name must never silently drop the desired or
  // operational entry.
  const desiredSkills = resolveLegacyPaperclipDesiredSkillNames(configValue, rawEntries);
  const desiredSet = new Set(desiredSkills);
  // Only explicitly chosen keys can fail a run: the legacy resolver also
  // force-desires the operational and feedback keys, which the user cannot
  // deselect — their mount failures must warn, not brick every run.
  const explicitDesiredKeys = new Set(resolvePaperclipDesiredSkillNames(configValue, rawEntries));
  // Dedup priority: operational > explicitly chosen > force-desired > first-listed.
  // An explicitly chosen skill must not lose its runtime name to a forced
  // feedback skill listed earlier — that would drop the chosen key and fail
  // the run, order-dependently (the round-5 brick via a different path).
  const priority = (entry: PaperclipSkillEntry): number =>
    isOperationalKey(entry.key) ? 3 : explicitDesiredKeys.has(entry.key) ? 2 : desiredSet.has(entry.key) ? 1 : 0;
  const seen = new Map<string, PaperclipSkillEntry>();
  const entries: PaperclipSkillEntry[] = [];
  const dropped: PaperclipSkillEntry[] = [];
  for (const raw of rawEntries) {
    const entry: PaperclipSkillEntry = { ...raw, source: normalizeSkillSource(raw.source, config.cwd) };
    const folded = entry.runtimeName.toLowerCase();
    const existing = seen.get(folded);
    if (!existing) {
      seen.set(folded, entry);
      entries.push(entry);
      continue;
    }
    const kept = priority(entry) > priority(existing) ? entry : existing;
    const droppedEntry = kept === entry ? existing : entry;
    dropped.push(droppedEntry);
    if (kept === entry) {
      seen.set(folded, entry);
      const index = entries.indexOf(existing);
      if (index >= 0) entries[index] = entry;
    }
    warnings.push(`Skipping skill ${droppedEntry.key} because its runtime name ${droppedEntry.runtimeName} duplicates skill ${kept.key}.`);
  }
  // Unsafe-named entries are never mounted; their keys make any reconciliation
  // touching a link with the same key ambiguous (the catalog may be trying to
  // reassign that key to an unmountable name). Computed pre-dedupe so a dropped
  // unsafe entry still flags its key. Unrelated unsafe names block nothing.
  const unsafeKeys = new Set(
    rawEntries.filter((entry) => !SAFE_SKILL_NAME.test(entry.runtimeName)).map((entry) => normalizedKey(entry.key)),
  );
  // A desired entry that lost dedup to a different key has no entry left to
  // mount it; the run-path post-condition fails such runs (OQ1 letter) — but
  // only for explicitly chosen keys (force-desired keys warn only).
  const keptKeys = new Set(entries.map((entry) => entry.key));
  const droppedDesiredKeys = dropped
    .filter((entry) => explicitDesiredKeys.has(entry.key) && !keptKeys.has(entry.key))
    .map((entry) => entry.key);
  const links = await loadSkillLinksState(config.vibeHome, scope);
  warnings.push(...links.warnings);
  return {
    config,
    entries,
    desiredSkills,
    skillsHome: path.join(config.vibeHome, "skills"),
    catalogAuthoritative,
    normalizationDrops,
    unsafeKeys,
    droppedDesiredKeys,
    explicitDesiredKeys,
    links,
    warnings,
  };
}

async function applySkills(loaded: LoadedSkills): Promise<ApplyResult> {
  const warnings: string[] = [];
  const outcomes: DesiredSkillOutcome[] = [];
  const { skillsHome, entries, desiredSkills, links } = loaded;
  const desired = new Set(desiredSkills);
  const state = links.state;
  // Destructive cleanup (removals and repoints) only runs for an authoritative,
  // faithfully parsed catalog with durable tracking. Non-destructive operations
  // (install, no-op/adopt, conflicts) still run. Unsafe runtime names gate per
  // key (keyHasUnsafeCatalogEntry), not globally: one unsafe name must not
  // freeze every other skill's cleanup (that would resurrect issue #10).
  const trustworthy = links.enabled && loaded.catalogAuthoritative && loaded.normalizationDrops === 0;
  // The actual reason cleanup is disabled, for accurate warnings: tracking
  // can be disabled while the catalog is authoritative, and vice versa.
  const cleanupDisabledReason = !links.enabled
    ? "ownership tracking is disabled"
    : !loaded.catalogAuthoritative
      ? "the catalog is not authoritative"
      : "the catalog had malformed entries";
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
  const removeVerifiedLink = async (target: string, expectedTargetPath: string): Promise<"removed" | "failed" | "reappeared"> => {
    const recheck = await inspectLiveTarget(target);
    if (recheck.status === "error") {
      warnings.push(`Could not re-inspect a skill link before removal; keeping it and its record: ${recheck.message}`);
      return "failed";
    }
    if (recheck.status === "absent") return "removed";
    if (recheck.live.kind !== "symlink" || recheck.live.targetPath === null || !samePath(recheck.live.targetPath, expectedTargetPath)) {
      return "reappeared";
    }
    if (!(await unlink(target))) return "failed";
    const after = await inspectLiveTarget(target);
    if (after.status === "error") {
      warnings.push(`Could not confirm a skill link removal; keeping its record: ${after.message}`);
      return "failed";
    }
    return after.status === "absent" ? "removed" : "reappeared";
  };

  const relinquish = async (name: string, record: ManagedSkillLinkRecord): Promise<void> => {
    warnings.push(`Skill link ${name} (key ${record.key}) no longer matches its recorded source; keeping the existing entry.`);
    delete state.links[name];
    dirty = true;
    await persist();
  };

  /**
   * Repoint a verified-owned link to a new source (decision branches 4 and 5
   * share this mutation). Journal-first: the record carries both the new
   * source and the on-disk previous source until the swap is verified, so a
   * crash on either side still verifies against a known source. The journal
   * must be saved before any disk mutation, and ownership is re-verified
   * immediately before the unlink (the journal write is an await during which
   * an external actor may replace the entry). Failures keep or revert the
   * record — ownership evidence is never deleted here.
   */
  const repoint = async (entry: PaperclipSkillEntry, target: string, live: LiveTarget, record: ManagedSkillLinkRecord): Promise<DesiredOutcome> => {
    const name = entry.runtimeName;
    if (!trustworthy) {
      warnings.push(`Skill ${entry.key} was not updated because cleanup is disabled for this sync (${cleanupDisabledReason}); the existing link was kept.`);
      return "update-failed";
    }
    if (keyHasUnsafeCatalogEntry(loaded, entry.key) || keyHasUnsafeCatalogEntry(loaded, record.key)) {
      warnings.push(`Skill ${entry.key} was not updated because an unsafe catalog entry shares its key; the existing link was kept.`);
      return "update-failed";
    }
    // Preflight the selected source before touching anything: repointing to an
    // unusable source must not destroy a working older link (the narrowed
    // fail-fast policy runs with a usable older version, not with nothing).
    if (!(await usableSkillDirectory(entry.source))) {
      warnings.push(`Skill ${entry.key} was not updated because the selected source is not usable; the existing link was kept.`);
      return "update-failed";
    }
    const previousSource = live.targetPath as string; // symlink branch: non-null
    state.links[name] = { key: entry.key, source: entry.source, previousSource };
    dirty = true;
    if (!(await persist())) {
      state.links[name] = record;
      dirty = true;
      await persist();
      warnings.push(`Skill ${entry.key} could not be updated because its ownership record could not be saved; the existing link was kept.`);
      return "update-failed";
    }
    const recheck = await inspectLiveTarget(target);
    if (recheck.status === "error") {
      warnings.push(`Skill ${entry.key} could not be updated because the entry could not be re-inspected; the existing link was kept.`);
      return "update-failed";
    }
    if (recheck.status === "present" && !(recheck.live.kind === "symlink" && recheck.live.targetPath !== null && samePath(recheck.live.targetPath, previousSource))) {
      // The entry changed during the journal write: not verifiably ours.
      await relinquish(name, record);
      return "conflict";
    }
    if (recheck.status === "present" && !(await unlink(target))) {
      state.links[name] = { key: record.key, source: previousSource };
      dirty = true;
      await persist();
      warnings.push(`Skill ${entry.key} could not be updated to its new source; the existing link was kept.`);
      return "update-failed";
    }
    await createLink(entry.source, target);
    const after = await inspectLiveTarget(target);
    if (after.status === "present" && after.live.kind === "symlink" && after.live.targetPath !== null && samePath(after.live.targetPath, entry.source)) {
      state.links[name] = { key: entry.key, source: entry.source };
      dirty = true;
      await persist();
      return "ok";
    }
    if (after.status !== "present") {
      // Nothing mounted: a mount failure, not a mere update failure.
      warnings.push(`Skill ${entry.key} could not be updated to its new source and is now unmounted; the update will be retried on the next sync.`);
      return "mount-failed";
    }
    if (after.live.kind === "symlink" && after.live.targetPath !== null && samePath(after.live.targetPath, previousSource)) {
      state.links[name] = { key: record.key, source: previousSource };
      dirty = true;
      await persist();
      warnings.push(`Skill ${entry.key} could not be updated to its new source; the existing link was kept.`);
      return "update-failed";
    }
    await relinquish(name, record);
    return "conflict";
  };

  await fs.mkdir(skillsHome, { recursive: true });

  // Pass 1 — catalog entries. The unsafe-name check stays first, before any
  // desired check: run-cancellation behavior depends on that warning firing.
  for (const entry of entries) {
    const name = entry.runtimeName;
    const key = entry.key;
    if (!SAFE_SKILL_NAME.test(name)) {
      warnings.push(`Skipping skill ${key} because its runtime name is unsafe.`);
      if (desired.has(key)) outcomes.push({ key, runtimeName: name, outcome: "skipped-unsafe" });
      continue;
    }
    const target = path.join(skillsHome, name);
    const isDesired = desired.has(key);
    const record = state.links[name];
    const inspected = await inspectLiveTarget(target);
    if (inspected.status === "error") {
      warnings.push(`Could not inspect skill entry ${name}; leaving it and its record untouched: ${inspected.message}`);
      continue;
    }
    const live = inspected.status === "present" ? inspected.live : null;

    // Missing source: revoked content must not stay discoverable — except the
    // operational skill, where a temporary materialization failure must not
    // destroy a working setup (keep the last-known link and warn).
    if (isPaperclipSkillSourceMissing(entry)) {
      if (isOperationalKey(key)) {
        warnings.push(`Operational skill ${key} source is missing; keeping the last-known link ${name}.`);
        if (isDesired) outcomes.push({ key, runtimeName: name, outcome: "skipped-missing" });
        continue;
      }
      if (!live) {
        if (record) {
          delete state.links[name];
          dirty = true;
          await persist();
        }
        if (isDesired) {
          warnings.push(`Skill ${key} is desired but its source is missing.`);
          outcomes.push({ key, runtimeName: name, outcome: "skipped-missing" });
        }
        continue;
      }
      const owned = live.kind === "symlink" && live.targetPath !== null &&
        (matchesRecord(live.targetPath, record) || samePath(live.targetPath, entry.source));
      if (owned) {
        if (keyHasUnsafeCatalogEntry(loaded, key) || keyHasUnsafeCatalogEntry(loaded, record?.key)) {
          warnings.push(`Skill ${key} source is missing, but an unsafe catalog entry shares its key; keeping link ${name}.`);
          if (isDesired) outcomes.push({ key, runtimeName: name, outcome: "update-failed" });
          continue;
        }
        if (!trustworthy) {
          warnings.push(`Skill ${key} source is missing, but cleanup is disabled for this sync (${cleanupDisabledReason}); keeping link ${name}.`);
          if (isDesired) outcomes.push({ key, runtimeName: name, outcome: "update-failed" });
          continue;
        }
        const removed = await removeVerifiedLink(target, live.targetPath as string);
        if (removed === "removed") {
          if (record) {
            delete state.links[name];
            dirty = true;
          }
          await persist();
          warnings.push(`Skill ${key} source is missing; removed managed link ${name}.`);
          if (isDesired) outcomes.push({ key, runtimeName: name, outcome: "removed-missing" });
        } else {
          if (removed === "reappeared") warnings.push(`Skill ${name} changed during cleanup and was kept.`);
          if (isDesired) outcomes.push({ key, runtimeName: name, outcome: "update-failed" });
        }
        continue;
      }
      warnings.push(`Skill ${key} source is missing; the existing entry at ${name} was kept.`);
      if (record) await relinquish(name, record);
      if (isDesired) outcomes.push({ key, runtimeName: name, outcome: "conflict" });
      continue;
    }

    if (isDesired) {
      let outcome: DesiredOutcome;
      if (!live) {
        // Branch 1 — install. New mounts are deferred when durable tracking is
        // unavailable (no untracked links that could never be cleaned up) and
        // when the selected source is not usable. Otherwise the ownership
        // record must be saved before the link is created; if it cannot be
        // saved, do not mount (cleanup authority would be lost).
        if (!links.enabled) {
          warnings.push(`Skill ${key} was not mounted because ownership tracking is disabled; no untracked link was created.`);
          outcome = "mount-failed";
        } else if (!(await usableSkillDirectory(entry.source))) {
          warnings.push(`Skill ${key} was not mounted because the selected source is not usable.`);
          outcome = "mount-failed";
        } else {
        const previous = record ? { ...record } : null;
        state.links[name] = { key, source: entry.source };
        dirty = true;
        if (!(await persist())) {
          if (previous) state.links[name] = previous;
          else delete state.links[name];
          dirty = true;
          await persist();
          warnings.push(`Skill ${key} could not be mounted because its ownership record could not be saved.`);
          outcome = "mount-failed";
        } else {
          await createLink(entry.source, target);
          const after = await inspectLiveTarget(target);
          if (after.status === "error") {
            // Indeterminate: the link may be on disk. Keep the committed
            // journal record — never roll back on an inspection failure.
            warnings.push(`Skill ${key} was created but could not be verified; keeping its ownership record: ${after.message}`);
            continue;
          }
          if (after.status === "present" && after.live.kind === "symlink" && after.live.targetPath !== null && samePath(after.live.targetPath, entry.source)) {
            await persist();
            outcome = "ok";
          } else {
            if (previous) state.links[name] = previous;
            else delete state.links[name];
            dirty = true;
            await persist();
            if (after.status === "present") {
              warnings.push(`Skill ${name} was not changed because a different entry already exists at ${target}.`);
              outcome = "conflict";
            } else {
              warnings.push(`Skill ${key} could not be mounted.`);
              outcome = "mount-failed";
            }
          }
        }
        }
      } else if (live.kind !== "symlink" || live.targetPath === null) {
        // Branch 2 — occupied by a user-owned directory/file: never touched.
        warnings.push(`Skill ${name} was not changed because a different entry already exists at ${target}.`);
        if (record) await relinquish(name, record);
        outcome = "conflict";
      } else if (samePath(live.targetPath, entry.source)) {
        // Branch 3 — already correct (lexical): no-op; upsert the record
        // (adoption of pre-state-file links, journal clearing after a crash).
        const existing = state.links[name];
        if (!existing || existing.key !== key || existing.source !== entry.source || existing.previousSource !== undefined) {
          state.links[name] = { key, source: entry.source };
          dirty = true;
          await persist();
        }
        outcome = "ok";
      } else if (record && samePath(live.targetPath, record.source) && !samePath(record.source, entry.source)) {
        // Branch 4 — verified-owned link at the recorded source: repoint.
        outcome = await repoint(entry, target, live, record);
      } else if (record?.previousSource !== undefined && samePath(live.targetPath, record.previousSource) && !samePath(live.targetPath, record.source)) {
        // Branch 5 — pending journal from a crashed repoint: complete it.
        outcome = await repoint(entry, target, live, record);
      } else {
        // Branch 6 — matches nothing verifiable: user-owned conflict.
        warnings.push(`Skill ${name} was not changed because a different entry already exists at ${target}.`);
        if (record) await relinquish(name, record);
        outcome = "conflict";
      }
      outcomes.push({ key, runtimeName: name, outcome });
      continue;
    }

    // Not desired: remove only verified-owned stale links, mutate-first.
    if (!live) {
      if (record) {
        delete state.links[name];
        dirty = true;
        await persist();
      }
      continue;
    }
    const owned = live.kind === "symlink" && live.targetPath !== null &&
      (matchesRecord(live.targetPath, record) || samePath(live.targetPath, entry.source));
    if (owned) {
      if (keyHasUnsafeCatalogEntry(loaded, key) || keyHasUnsafeCatalogEntry(loaded, record?.key)) {
        warnings.push(`Stale skill link ${name} was kept because an unsafe catalog entry shares its key.`);
        continue;
      }
      if (!trustworthy) {
        warnings.push(`Stale skill link ${name} was kept because cleanup is disabled for this sync (${cleanupDisabledReason}).`);
        continue;
      }
      const removed = await removeVerifiedLink(target, live.targetPath as string);
      if (removed === "removed") {
        if (record) {
          delete state.links[name];
          dirty = true;
        }
        await persist();
      } else if (removed === "reappeared") {
        warnings.push(`Stale skill ${name} changed during cleanup and was kept.`);
      }
      continue;
    }
    if (live.kind !== "symlink" && live.targetPath !== null && samePath(live.targetPath, entry.source)) {
      warnings.push(`Stale skill ${name} was not removed because it is not a symlink.`);
      continue;
    }
    if (record) await relinquish(name, record);
  }

  // Pass 2 — recorded links whose runtime name left the catalog. Runs only
  // for an authoritative, faithfully parsed catalog: an absent field
  // (discovery fallback) or malformed entries must never authorize pruning.
  // Records whose key is shared with an unsafe-named catalog entry are kept
  // (ambiguous assignment). Removals happen even when the key is still
  // desired (revocation wins); a warning is emitted in that case.
  if (trustworthy) {
    const catalogFolded = new Set(entries.map((entry) => entry.runtimeName.toLowerCase()));
    for (const [name, record] of Object.entries(state.links)) {
      if (catalogFolded.has(name.toLowerCase())) continue;
      if (keyHasUnsafeCatalogEntry(loaded, record.key)) {
        warnings.push(`Skill link ${name} (key ${record.key}) was kept because an unsafe catalog entry shares its key.`);
        continue;
      }
      if (!SAFE_SKILL_NAME.test(name)) {
        delete state.links[name];
        dirty = true;
        await persist();
        continue;
      }
      const target = path.join(skillsHome, name);
      const inspected = await inspectLiveTarget(target);
      if (inspected.status === "error") {
        warnings.push(`Could not inspect skill link ${name}; keeping it and its record: ${inspected.message}`);
        continue;
      }
      if (inspected.status === "absent") {
        // R2: nothing on disk — drop the record silently.
        delete state.links[name];
        dirty = true;
        await persist();
        continue;
      }
      const live = inspected.live;
      const owned = live.kind === "symlink" && live.targetPath !== null && matchesRecord(live.targetPath, record);
      if (owned) {
        const removed = await removeVerifiedLink(target, live.targetPath as string);
        if (removed === "removed") {
          delete state.links[name];
          dirty = true;
          await persist();
          if (desired.has(record.key)) {
            warnings.push(`Skill ${record.key} is no longer in the Paperclip catalog; removed its managed link ${name}.`);
          }
        } else if (removed === "reappeared") {
          warnings.push(`Stale skill link ${name} changed during cleanup and was kept.`);
        }
        continue;
      }
      await relinquish(name, record);
    }
  }

  return { warnings, outcomes };
}

/**
 * Does the link target resolve to an accessible skill directory with a
 * readable SKILL.md? Used by the narrowed fail-fast policy: a run fails only
 * when no usable operational skill is mounted, not when the mounted version
 * differs from the catalog selection.
 */
async function usableSkillDirectory(targetPath: string): Promise<boolean> {
  const resolved = await fs.realpath(targetPath).catch(() => null);
  if (!resolved) return false;
  const stat = await fs.stat(resolved).catch(() => null);
  if (!stat?.isDirectory()) return false;
  const skillMdPath = path.join(resolved, "SKILL.md");
  const skillMd = await fs.stat(skillMdPath).catch(() => null);
  if (!skillMd?.isFile()) return false;
  // stat alone does not check read permission: verify the file is readable.
  return fs.access(skillMdPath, fsConstants.R_OK).then(() => true).catch(() => false);
}

/**
 * Run-path post-condition (narrowed fail-fast policy): a desired, available
 * skill that failed to mount fails the run; the operational skill fails the
 * run only when no usable skill is mounted at its name after the install
 * attempt (a usable older version warns and runs). Discovery mode never fails
 * a run — its catalog is not authoritative. An unsafe operational runtime
 * name keeps main's warn-and-run behavior rather than bricking every run.
 */
async function evaluateRunPostCondition(loaded: LoadedSkills, applied: ApplyResult, warnings: string[]): Promise<SkillMountError | null> {
  if (!loaded.catalogAuthoritative) return null;
  const desired = new Set(loaded.desiredSkills);
  // Only explicitly chosen keys fail the run here; force-desired legacy keys
  // (feedback skills) warn only, and the operational skill has its own check.
  const trackingDisabledCause =
    " because ownership tracking is disabled (the state file is unreadable, corrupt, or for a different scope; repair or remove it and retry)";
  for (const outcome of applied.outcomes) {
    if (outcome.outcome === "mount-failed" && loaded.explicitDesiredKeys.has(outcome.key)) {
      const cause = loaded.links.enabled ? "" : trackingDisabledCause;
      return new SkillMountError(`Paperclip skill ${outcome.key} could not be mounted${cause}; refusing to start the run without it.`);
    }
  }
  // A desired entry that lost runtime-name dedup to a different key has no
  // entry left to mount it: fail the run (OQ1 letter), not just warn.
  if (loaded.droppedDesiredKeys.length > 0) {
    return new SkillMountError(
      `Paperclip skill ${loaded.droppedDesiredKeys[0]} could not be mounted because its runtime name duplicates another catalog entry; refusing to start the run without it.`,
    );
  }
  const operational = loaded.entries.find((entry) => isOperationalKey(entry.key));
  if (!operational || !desired.has(operational.key)) return null;
  if (!SAFE_SKILL_NAME.test(operational.runtimeName)) return null;
  const inspected = await inspectLiveTarget(path.join(loaded.skillsHome, operational.runtimeName));
  if (inspected.status === "error") {
    return new SkillMountError(
      `The Paperclip operational skill (${PAPERCLIP_OPERATIONAL_SKILL_KEY}, runtime name "${operational.runtimeName}") could not be inspected; refusing to start the run without Paperclip API access.`,
    );
  }
  const live = inspected.status === "present" ? inspected.live : null;
  if (live && live.kind === "symlink" && live.targetPath !== null) {
    if (await usableSkillDirectory(live.targetPath)) {
      if (!samePath(live.targetPath, operational.source)) {
        warnings.push(`Operational skill ${operational.key} is mounted from a source different from the catalog selection; running with the mounted version.`);
      }
      return null;
    }
  }
  // When no link exists and tracking is disabled, the install was deferred
  // for that reason: name the cause and the repair (owner-chosen policy).
  // A present-but-unusable entry (user directory, dangling link) fails for
  // its own reason and gets no tracking cause.
  const cause = !live && !loaded.links.enabled ? trackingDisabledCause : "";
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
  const desired = new Set(loaded.desiredSkills);
  const catalogFolded = new Set(loaded.entries.map((entry) => entry.runtimeName.toLowerCase()));
  const catalogTrustworthy = loaded.catalogAuthoritative && loaded.normalizationDrops === 0;
  const entries = base.entries.map((entry) => ({ ...entry }));
  const managedKeys = new Set<string>();

  for (const [name, record] of Object.entries(loaded.links.state.links)) {
    const live = installed.get(name);
    if (!live || live.kind !== "symlink" || !live.targetPath) continue;
    if (!matchesRecord(live.targetPath, record)) continue;
    const index = entries.findIndex((entry) => entry.runtimeName === name);
    const current = index >= 0 ? entries[index] : undefined;
    if (!current) continue;
    // A source-missing entry keeps adapter-utils' honest "missing" state.
    if (current.state === "missing" && current.sourcePath == null) continue;
    if (catalogFolded.has(name.toLowerCase())) {
      const pendingUpdate = current.sourcePath != null && !samePath(live.targetPath, current.sourcePath);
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
      const stillDesired = desired.has(record.key);
      const fate = !catalogTrustworthy
        ? "kept until an authoritative catalog sync"
        : keyHasUnsafeCatalogEntry(loaded, record.key)
          ? "kept while an unsafe catalog entry shares its key"
          : "removed on the next sync";
      entries[index] = {
        ...current,
        key: record.key,
        desired: stillDesired,
        managed: true,
        ...MANAGED_ORIGIN,
        state: "stale",
        detail: stillDesired
          ? `Managed link for a desired skill that is no longer in the Paperclip catalog; ${fate}.`
          : `Managed link no longer in the Paperclip catalog; ${fate}.`,
      };
      managedKeys.add(record.key);
    }
  }

  // Merge duplicate keys: drop the "desired but not available" placeholder
  // when a record-backed managed entry exists for the same key (its warning
  // is kept). Re-sort: adapter-utils sorted before this post-processing.
  const merged = entries.filter((entry) => !(entry.runtimeName === null && managedKeys.has(entry.key)));
  merged.sort((left, right) => left.key.localeCompare(right.key));
  return { ...base, entries: merged };
}

async function snapshot(loaded: LoadedSkills, applyWarnings: string[]): Promise<AdapterSkillSnapshot> {
  const installed = await readInstalledSkillTargets(loaded.skillsHome);
  const base = buildPersistentSkillSnapshot({
    adapterType: type,
    availableEntries: loaded.entries,
    desiredSkills: loaded.desiredSkills,
    installed,
    skillsHome: loaded.skillsHome,
    locationLabel: loaded.skillsHome,
    installedDetail: INSTALLED_DETAIL,
    missingDetail: MISSING_DETAIL,
    externalConflictDetail: EXTERNAL_CONFLICT_DETAIL,
    externalDetail: EXTERNAL_DETAIL,
    warnings: [...loaded.warnings, ...applyWarnings],
  });
  return applyRecordOwnership(base, loaded, installed);
}

export async function listSkills(ctx: AdapterSkillContext): Promise<AdapterSkillSnapshot> {
  const config = readConfig(ctx.config);
  const scope: SkillSyncScope = { agentId: ctx.agentId, companyId: ctx.companyId };
  return withSkillSyncLock(config.vibeHome, async () => {
    const loaded = await loadSkills(ctx.config, config, scope);
    return snapshot(loaded, []);
  });
}

export async function syncSkills(ctx: AdapterSkillContext, desiredSkills: string[]): Promise<AdapterSkillSnapshot> {
  const configValue = writePaperclipSkillSyncPreference(ctx.config, desiredSkills);
  const config = readConfig(configValue);
  const scope: SkillSyncScope = { agentId: ctx.agentId, companyId: ctx.companyId };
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
): Promise<void> {
  const config = readConfig(configValue);
  let warnings: string[] = [];
  const fatal = await withSkillSyncLock(config.vibeHome, async () => {
    const loaded = await loadSkills(configValue, config, scope);
    const applied = await applySkills(loaded);
    warnings = [...loaded.warnings, ...applied.warnings];
    return evaluateRunPostCondition(loaded, applied, warnings);
  });
  // Log after releasing the lock: onLog can call back into the host, which
  // may synchronize skills again for the same vibeHome.
  for (const warning of warnings) {
    await onLog("stderr", `[paperclip-skills] ${warning}\n`);
  }
  if (fatal) throw fatal;
}
