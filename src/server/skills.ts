import fs from "node:fs/promises";
import path from "node:path";
import { fileURLToPath } from "node:url";
import type { AdapterSkillContext, AdapterSkillSnapshot } from "@paperclipai/adapter-utils";
import {
  buildPersistentSkillSnapshot,
  ensurePaperclipSkillSymlink,
  readInstalledSkillTargets,
  readPaperclipRuntimeSkillEntries,
  resolveLegacyPaperclipDesiredSkillNames,
  writePaperclipSkillSyncPreference,
  type PaperclipSkillEntry,
} from "@paperclipai/adapter-utils/server-utils";
import { type } from "../metadata.js";
import { readConfig, type VibeAdapterConfig } from "./config.js";

const PACKAGE_ROOT = fileURLToPath(new URL("../../", import.meta.url));
const SAFE_SKILL_NAME = /^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/;

interface LoadedSkills {
  config: VibeAdapterConfig;
  entries: PaperclipSkillEntry[];
  desiredSkills: string[];
  skillsHome: string;
}

async function loadSkills(configValue: Record<string, unknown>): Promise<LoadedSkills> {
  const config = readConfig(configValue);
  const entries = await readPaperclipRuntimeSkillEntries(configValue, PACKAGE_ROOT);
  return {
    config,
    entries,
    desiredSkills: resolveLegacyPaperclipDesiredSkillNames(configValue, entries),
    skillsHome: path.join(config.vibeHome, "skills"),
  };
}

async function snapshot(loaded: LoadedSkills): Promise<AdapterSkillSnapshot> {
  const installed = await readInstalledSkillTargets(loaded.skillsHome);
  return buildPersistentSkillSnapshot({
    adapterType: type,
    availableEntries: loaded.entries,
    desiredSkills: loaded.desiredSkills,
    installed,
    skillsHome: loaded.skillsHome,
    locationLabel: loaded.skillsHome,
    installedDetail: "Symlinked from Paperclip into Vibe's skills directory.",
    missingDetail: "The Paperclip skill source is missing or the skill is not installed in Vibe.",
    externalConflictDetail: "A different user-owned skill occupies this name; Paperclip will not overwrite it.",
    externalDetail: "Installed in Vibe outside Paperclip management.",
  });
}

async function applySkills(loaded: LoadedSkills): Promise<string[]> {
  const warnings: string[] = [];
  const desired = new Set(loaded.desiredSkills);
  const installed = await readInstalledSkillTargets(loaded.skillsHome);
  await fs.mkdir(loaded.skillsHome, { recursive: true });
  for (const entry of loaded.entries) {
    if (!SAFE_SKILL_NAME.test(entry.runtimeName)) {
      warnings.push(`Skipping skill ${entry.key} because its runtime name is unsafe.`);
      continue;
    }
    const target = path.join(loaded.skillsHome, entry.runtimeName);
    const current = installed.get(entry.runtimeName);
    if (desired.has(entry.key)) {
      if (entry.sourceStatus === "missing") {
        warnings.push(`Skill ${entry.key} is desired but its source is missing.`);
        continue;
      }
      if (current && current.targetPath !== entry.source) {
        warnings.push(`Skill ${entry.runtimeName} was not changed because a different entry already exists at ${target}.`);
        continue;
      }
      await ensurePaperclipSkillSymlink(entry.source, target);
      continue;
    }
    if (current?.targetPath !== entry.source) continue;
    const stat = await fs.lstat(target).catch(() => null);
    if (stat?.isSymbolicLink()) {
      await fs.unlink(target);
    } else if (stat) {
      warnings.push(`Stale skill ${entry.runtimeName} was not removed because it is not a symlink.`);
    }
  }
  return warnings;
}

export async function listSkills(ctx: AdapterSkillContext): Promise<AdapterSkillSnapshot> {
  return snapshot(await loadSkills(ctx.config));
}

export async function syncSkills(ctx: AdapterSkillContext, desiredSkills: string[]): Promise<AdapterSkillSnapshot> {
  const config = writePaperclipSkillSyncPreference(ctx.config, desiredSkills);
  const loaded = await loadSkills(config);
  await applySkills(loaded);
  return snapshot(loaded);
}

export async function syncSkillsForRun(config: Record<string, unknown>, onLog: (stream: "stdout" | "stderr", chunk: string) => Promise<void>): Promise<void> {
  const loaded = await loadSkills(config);
  const warnings = await applySkills(loaded);
  for (const warning of warnings) {
    await onLog("stderr", `[paperclip-skills] ${warning}\n`);
  }
}
