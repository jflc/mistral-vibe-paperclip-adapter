import fs from "node:fs/promises";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { redactDiagnosticText } from "@paperclipai/adapter-utils";
import type { AdapterSkillContext, AdapterSkillSnapshot } from "@paperclipai/adapter-utils";
import {
  buildPersistentSkillSnapshot,
  ensurePaperclipSkillSymlink,
  isPaperclipSkillSourceMissing,
  PAPERCLIP_OPERATIONAL_SKILL_KEY,
  readInstalledSkillTargets,
  readPaperclipRuntimeSkillEntries,
  resolveLegacyPaperclipDesiredSkillNames,
  writePaperclipSkillSyncPreference,
  type InstalledSkillTarget,
  type PaperclipSkillEntry,
} from "@paperclipai/adapter-utils/server-utils";
import { type } from "../metadata.js";
import { readConfig, type VibeAdapterConfig } from "./config.js";
import { withSkillSyncLock } from "./skill-lock.js";
import {
  createSamePath,
  loadSkillLinksState,
  normalizeSkillSource,
  persistSkillLinksState,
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
  skillsHome: string;
  /** True when paperclipRuntimeSkills is an explicit array (vs discovery). */
  catalogAuthoritative: boolean;
  /** Configured entries dropped as malformed; > 0 disables stale-link pruning. */
  normalizationDrops: number;
  links: LoadedSkillLinksState;
  warnings: string[];
  samePath: (a: string, b: string) => Promise<boolean>;
}

interface LiveTarget {
  kind: "symlink" | "directory" | "file";
  /** Resolved link target for symlinks; the path itself otherwise. */
  targetPath: string | null;
}

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

/** Fresh lstat + readlink of one skills-directory entry; null when absent. */
async function readLiveTarget(target: string): Promise<LiveTarget | null> {
  const stat = await fs.lstat(target).catch(() => null);
  if (!stat) return null;
  if (stat.isSymbolicLink()) {
    const linked = await fs.readlink(target).catch(() => null);
    return { kind: "symlink", targetPath: linked ? path.resolve(path.dirname(target), linked) : null };
  }
  return { kind: stat.isDirectory() ? "directory" : "file", targetPath: target };
}

async function matchesRecord(
  samePath: (a: string, b: string) => Promise<boolean>,
  targetPath: string,
  record: ManagedSkillLinkRecord | undefined,
): Promise<boolean> {
  if (!record) return false;
  if (await samePath(targetPath, record.source)) return true;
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
  // Normalize sources (relative paths resolve against the workspace cwd) and
  // dedupe runtime names case-insensitively: macOS/Windows filesystems cannot
  // hold two entries that differ only by case. First entry wins.
  const seen = new Map<string, PaperclipSkillEntry>();
  const entries: PaperclipSkillEntry[] = [];
  for (const raw of rawEntries) {
    const entry: PaperclipSkillEntry = { ...raw, source: normalizeSkillSource(raw.source, config.cwd) };
    const folded = entry.runtimeName.toLowerCase();
    const earlier = seen.get(folded);
    if (earlier) {
      warnings.push(`Skipping skill ${entry.key} because its runtime name ${entry.runtimeName} duplicates skill ${earlier.key}.`);
      continue;
    }
    seen.set(folded, entry);
    entries.push(entry);
  }
  const links = await loadSkillLinksState(config.vibeHome, scope);
  warnings.push(...links.warnings);
  return {
    config,
    entries,
    desiredSkills: resolveLegacyPaperclipDesiredSkillNames(configValue, entries),
    skillsHome: path.join(config.vibeHome, "skills"),
    catalogAuthoritative,
    normalizationDrops,
    links,
    warnings,
    samePath: createSamePath(),
  };
}

async function applySkills(loaded: LoadedSkills): Promise<ApplyResult> {
  const warnings: string[] = [];
  const outcomes: DesiredSkillOutcome[] = [];
  const { skillsHome, entries, desiredSkills, links, samePath } = loaded;
  const desired = new Set(desiredSkills);
  const state = links.state;
  let dirty = false;

  const persist = async (): Promise<void> => {
    if (!dirty || !links.statePath) return;
    // Keep the dirty flag on failure so the next persist retries.
    if (await persistSkillLinksState(links.statePath, state, warnings)) dirty = false;
  };

  /** Never throws: EEXIST means a racer created the target; callers re-verify from disk. */
  const ensureLink = async (source: string, target: string): Promise<void> => {
    try {
      await ensurePaperclipSkillSymlink(source, target);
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
   * Mutate-first removal of a verified-owned link: unlink, then confirm the
   * dirent is gone before the caller drops the record. "failed" means the
   * unlink itself failed (warning already pushed); "reappeared" means
   * something else took the name between unlink and the re-read.
   */
  const removeVerifiedLink = async (target: string): Promise<"removed" | "failed" | "reappeared"> => {
    if (!(await unlink(target))) return "failed";
    return (await readLiveTarget(target)) ? "reappeared" : "removed";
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
   * crash on either side still verifies against a known source. Failures
   * keep or revert the record — ownership evidence is never deleted here.
   */
  const repoint = async (entry: PaperclipSkillEntry, target: string, live: LiveTarget, record: ManagedSkillLinkRecord): Promise<DesiredOutcome> => {
    const name = entry.runtimeName;
    const previousSource = live.targetPath as string; // symlink branch: non-null
    state.links[name] = { key: entry.key, source: entry.source, previousSource };
    dirty = true;
    await persist();
    if (!(await unlink(target))) {
      // The link is still at previousSource: revert the record to disk truth.
      state.links[name] = { key: record.key, source: previousSource };
      dirty = true;
      await persist();
      warnings.push(`Skill ${entry.key} could not be updated to its new source; the existing link was kept.`);
      return "update-failed";
    }
    await ensureLink(entry.source, target);
    const after = await readLiveTarget(target);
    if (after?.kind === "symlink" && after.targetPath !== null && await samePath(after.targetPath, entry.source)) {
      state.links[name] = { key: entry.key, source: entry.source };
      dirty = true;
      await persist();
      return "ok";
    }
    if (!after) {
      // Link absent: the journal record stays; the next sync retries.
      warnings.push(`Skill ${entry.key} could not be updated to its new source; the update will be retried on the next sync.`);
      return "update-failed";
    }
    if (after.kind === "symlink" && after.targetPath !== null && await samePath(after.targetPath, previousSource)) {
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
    const live = await readLiveTarget(target);

    // Missing source (desired or not): revoked content must not stay discoverable.
    if (isPaperclipSkillSourceMissing(entry)) {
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
        (await matchesRecord(samePath, live.targetPath, record) || await samePath(live.targetPath, entry.source));
      if (owned) {
        // Mutate-first removal: unlink, verify absent, then drop the record.
        const removed = await removeVerifiedLink(target);
        if (removed === "removed") {
          if (record) {
            delete state.links[name];
            dirty = true;
          }
          await persist();
          warnings.push(`Skill ${key} source is missing; removed managed link ${name}.`);
          if (isDesired) outcomes.push({ key, runtimeName: name, outcome: "removed-missing" });
        } else {
          if (removed === "reappeared") {
            warnings.push(`Skill ${name} changed during cleanup and was kept.`);
          }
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
        // Branch 1 — install, journal-first.
        const previous = record ? { ...record } : null;
        state.links[name] = { key, source: entry.source };
        dirty = true;
        await persist();
        await ensureLink(entry.source, target);
        const after = await readLiveTarget(target);
        if (after?.kind === "symlink" && after.targetPath !== null && await samePath(after.targetPath, entry.source)) {
          await persist();
          outcome = "ok";
        } else {
          if (previous) state.links[name] = previous;
          else delete state.links[name];
          dirty = true;
          await persist();
          warnings.push(`Skill ${key} could not be mounted.`);
          outcome = "mount-failed";
        }
      } else if (live.kind !== "symlink" || live.targetPath === null) {
        // Branch 2 — occupied by a user-owned directory/file: never touched.
        warnings.push(`Skill ${name} was not changed because a different entry already exists at ${target}.`);
        if (record) await relinquish(name, record);
        outcome = "conflict";
      } else if (await samePath(live.targetPath, entry.source)) {
        // Branch 3 — already correct: no-op; upsert the record (adoption of
        // pre-state-file links, and journal clearing after a crashed repoint).
        const existing = state.links[name];
        if (!existing || existing.key !== key || existing.source !== entry.source || existing.previousSource !== undefined) {
          state.links[name] = { key, source: entry.source };
          dirty = true;
          await persist();
        }
        outcome = "ok";
      } else if (record && await samePath(live.targetPath, record.source) && !(await samePath(record.source, entry.source))) {
        // Branch 4 — verified-owned link at the recorded source: repoint.
        outcome = await repoint(entry, target, live, record);
      } else if (record?.previousSource !== undefined && await samePath(live.targetPath, record.previousSource) && !(await samePath(live.targetPath, record.source))) {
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
      (await matchesRecord(samePath, live.targetPath, record) || await samePath(live.targetPath, entry.source));
    if (owned) {
      const removed = await removeVerifiedLink(target);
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
    if (live.kind !== "symlink" && live.targetPath !== null && await samePath(live.targetPath, entry.source)) {
      warnings.push(`Stale skill ${name} was not removed because it is not a symlink.`);
      continue;
    }
    if (record) await relinquish(name, record);
  }

  // Pass 2 — recorded links whose runtime name left the catalog. Runs only
  // for an authoritative, faithfully parsed catalog: an absent field
  // (discovery fallback) or a partially malformed array must never authorize
  // pruning. Removals happen even when the key is still desired (revocation
  // wins); a warning is emitted in that case.
  if (loaded.catalogAuthoritative && loaded.normalizationDrops === 0) {
    const catalogFolded = new Set(entries.map((entry) => entry.runtimeName.toLowerCase()));
    for (const [name, record] of Object.entries(state.links)) {
      if (catalogFolded.has(name.toLowerCase())) continue;
      if (!SAFE_SKILL_NAME.test(name)) {
        delete state.links[name];
        dirty = true;
        await persist();
        continue;
      }
      const target = path.join(skillsHome, name);
      const live = await readLiveTarget(target);
      if (!live) {
        // R2: nothing on disk — drop the record silently.
        delete state.links[name];
        dirty = true;
        await persist();
        continue;
      }
      const owned = live.kind === "symlink" && live.targetPath !== null && await matchesRecord(samePath, live.targetPath, record);
      if (owned) {
        const removed = await removeVerifiedLink(target);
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
 * Run-path post-condition (fail-fast policy): a desired, available skill that
 * failed to mount, or the operational skill present in an authoritative
 * catalog but not mounted for any reason, fails the run before spawn.
 * Discovery mode never fails a run — its catalog is not authoritative.
 */
async function evaluateRunPostCondition(loaded: LoadedSkills, applied: ApplyResult): Promise<SkillMountError | null> {
  if (!loaded.catalogAuthoritative) return null;
  const desired = new Set(loaded.desiredSkills);
  for (const outcome of applied.outcomes) {
    if (outcome.outcome === "mount-failed" && desired.has(outcome.key)) {
      return new SkillMountError(`Paperclip skill ${outcome.key} could not be mounted; refusing to start the run without it.`);
    }
  }
  const operational = loaded.entries.find((entry) => entry.key === PAPERCLIP_OPERATIONAL_SKILL_KEY);
  // An unsafe operational runtime name can never be mounted (pass 1 skips it
  // with a warning); failing every run over it would brick the agent, so the
  // fatal check applies only to mountable names.
  if (!operational || !desired.has(operational.key) || !SAFE_SKILL_NAME.test(operational.runtimeName)) return null;
  const live = await readLiveTarget(path.join(loaded.skillsHome, operational.runtimeName));
  const mounted = live?.kind === "symlink" && live.targetPath !== null &&
    !isPaperclipSkillSourceMissing(operational) &&
    await loaded.samePath(live.targetPath, operational.source);
  if (!mounted) {
    return new SkillMountError(
      `The Paperclip operational skill (${PAPERCLIP_OPERATIONAL_SKILL_KEY}) is not mounted; refusing to start the run without Paperclip API access.`,
    );
  }
  return null;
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
  const entries = base.entries.map((entry) => ({ ...entry }));
  const managedKeys = new Set<string>();

  for (const [name, record] of Object.entries(loaded.links.state.links)) {
    const live = installed.get(name);
    if (!live || live.kind !== "symlink" || !live.targetPath) continue;
    if (!(await matchesRecord(loaded.samePath, live.targetPath, record))) continue;
    const index = entries.findIndex((entry) => entry.runtimeName === name);
    const current = index >= 0 ? entries[index] : undefined;
    if (!current) continue;
    // A source-missing entry keeps adapter-utils' honest "missing" state.
    if (current.state === "missing" && current.sourcePath == null) continue;
    if (catalogFolded.has(name.toLowerCase())) {
      const pendingUpdate = current.sourcePath != null && !(await loaded.samePath(live.targetPath, current.sourcePath));
      entries[index] = {
        ...current,
        managed: true,
        ...MANAGED_ORIGIN,
        state: current.desired ? "installed" : "stale",
        detail: pendingUpdate ? `${INSTALLED_DETAIL} (source update pending)` : INSTALLED_DETAIL,
      };
      managedKeys.add(current.key);
    } else {
      const stillDesired = desired.has(record.key);
      entries[index] = {
        ...current,
        key: record.key,
        desired: stillDesired,
        managed: true,
        ...MANAGED_ORIGIN,
        state: "stale",
        detail: stillDesired
          ? "Managed link for a desired skill that is no longer in the Paperclip catalog; removed on the next sync."
          : "Managed link no longer in the Paperclip catalog; removed on the next sync.",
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
    return evaluateRunPostCondition(loaded, applied);
  });
  // Log after releasing the lock: onLog can call back into the host, which
  // may synchronize skills again for the same vibeHome.
  for (const warning of warnings) {
    await onLog("stderr", `[paperclip-skills] ${warning}\n`);
  }
  if (fatal) throw fatal;
}
