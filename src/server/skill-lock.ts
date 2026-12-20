import fs from "node:fs/promises";
import path from "node:path";

/**
 * In-process mutex serializing skill synchronization per vibeHome. The
 * Paperclip host loads this adapter in one process, but UI syncs and run-path
 * syncs can overlap; without serialization, concurrent reconciliations lose
 * state updates and race symlink creation (EEXIST).
 *
 * Each public entry point acquires the lock exactly once and holds it across
 * load → apply → persist → snapshot; internal helpers are lock-free and
 * receive already-loaded state, so no code path can deadlock on re-entry.
 * The key is the realpath of the home when it exists, so symlink aliases and
 * case-variant spellings of one physical home share a lock. Cross-process
 * hosting is out of scope (see README); verify-before-mutate plus
 * EEXIST/ENOENT tolerance bound the residual risk there.
 */

const locks = new Map<string, Promise<void>>();

async function lockKey(vibeHome: string): Promise<string> {
  const resolved = path.resolve(vibeHome);
  // Canonicalize the longest existing ancestor and append the missing
  // components, so symlinked parents of a not-yet-created home still share
  // one lock with its real-path spelling.
  let current = resolved;
  const missing: string[] = [];
  while (true) {
    const real = await fs.realpath(current).catch(() => null);
    if (real) return missing.length === 0 ? real : path.join(real, ...missing.reverse());
    const parent = path.dirname(current);
    if (parent === current) return resolved;
    missing.push(path.basename(current));
    current = parent;
  }
}

export async function withSkillSyncLock<T>(vibeHome: string, fn: () => Promise<T>): Promise<T> {
  const key = await lockKey(vibeHome);
  const previous = locks.get(key) ?? Promise.resolve();
  let release!: () => void;
  const current = new Promise<void>((resolve) => {
    release = resolve;
  });
  // Queue behind the previous holder; the chain never rejects.
  const tail = previous.then(() => current, () => current);
  locks.set(key, tail);
  await previous.catch(() => {});
  try {
    return await fn();
  } finally {
    release();
    // Drop the map entry only when no newer waiter queued behind us.
    if (locks.get(key) === tail) locks.delete(key);
  }
}
