import { randomBytes } from "node:crypto";
import { mkdir, readFile, rename, rm, stat, writeFile } from "node:fs/promises";
import path from "node:path";
import { setTimeout as delay } from "node:timers/promises";

/**
 * Maximum age of a staging directory whose owning PID still appears alive
 * (guards against PID reuse or a hung process).
 */
export const STALE_STAGING_MAX_AGE_MS = 10 * 60 * 1000;

export const HASH_RECOVER_LOCK_PATTERN = /^[a-f0-9]{16}\.recover-lock$/;

/** Serializes lease scans, pinning and pruning for one cache root. */
export const PRUNE_LOCK_DIR = ".prune-lock";

/** Recorded inside the prune lock directory so a dead owner is detected promptly. */
const PRUNE_LOCK_OWNER_FILE = "owner";

/** Serializes stale-lock reclamation. */
export const PRUNE_LOCK_RECLAIM_DIR = ".prune-lock-reclaim";

/** Temporary directory created while atomically releasing `.prune-lock`. */
export const PRUNE_LOCK_RELEASING_PATTERN =
  /^\.prune-lock\.releasing-(\d+)-(\d+)(?:-[a-f0-9]+)?$/;

export const RECOVER_WAIT_MS = 20;
export const RECOVER_MAX_WAIT_ATTEMPTS = 50;
const PRUNE_LOCK_MAX_WAIT_ATTEMPTS = RECOVER_MAX_WAIT_ATTEMPTS;

/**
 * Returns true when `pid` still refers to a live OS process.
 *
 * `EPERM` indicates the process exists under another user; `ESRCH` indicates it
 * has already exited.
 */
export function isProcessAlive(pid: number): boolean {
  if (!Number.isInteger(pid) || pid <= 0) {
    return false;
  }
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    return (error as NodeJS.ErrnoException).code === "EPERM";
  }
}

export async function isRecoverLockStale(lockDir: string): Promise<boolean> {
  try {
    const info = await stat(lockDir);
    return Date.now() - info.mtimeMs >= STALE_STAGING_MAX_AGE_MS;
  } catch {
    return false;
  }
}

/**
 * PID recorded in a lock directory's owner file, or `undefined` when the file
 * is missing or does not name a positive integer.
 */
async function readLockOwner(lockDir: string): Promise<number | undefined> {
  try {
    const parsed: unknown = JSON.parse(
      await readFile(path.join(lockDir, PRUNE_LOCK_OWNER_FILE), "utf8"),
    );
    if (typeof parsed !== "object" || parsed === null) {
      return undefined;
    }
    const pid = Reflect.get(parsed, "pid");
    return typeof pid === "number" && Number.isInteger(pid) && pid > 0
      ? pid
      : undefined;
  } catch {
    return undefined;
  }
}

/**
 * True when `lockDir` can be reclaimed. A recorded owner decides immediately:
 * a dead process is recovered on the next attempt instead of waiting out the
 * age limit. A missing or malformed owner record (a lock written by an older
 * version, or an owner that died between `mkdir` and the write) falls back to
 * the age limit so a half-written lock cannot stay busy forever.
 */
export async function isPruneLockStale(
  lockDir: string,
  checkAlive: (pid: number) => boolean,
): Promise<boolean> {
  const owner = await readLockOwner(lockDir);
  if (owner !== undefined) {
    return !checkAlive(owner);
  }
  return isRecoverLockStale(lockDir);
}

async function ownsPruneLock(lockDir: string, token: string): Promise<boolean> {
  try {
    const parsed: unknown = JSON.parse(
      await readFile(path.join(lockDir, PRUNE_LOCK_OWNER_FILE), "utf8"),
    );
    return (
      typeof parsed === "object" &&
      parsed !== null &&
      Reflect.get(parsed, "token") === token
    );
  } catch {
    return false;
  }
}

async function acquirePruneLockReclaim(
  cacheRoot: string,
  checkAlive: (pid: number) => boolean,
): Promise<(() => Promise<void>) | undefined> {
  const reclaimDir = path.join(cacheRoot, PRUNE_LOCK_RECLAIM_DIR);
  for (let attempt = 0; attempt < PRUNE_LOCK_MAX_WAIT_ATTEMPTS; attempt += 1) {
    try {
      await mkdir(reclaimDir);
      const token = randomBytes(16).toString("hex");
      try {
        await writeFile(
          path.join(reclaimDir, PRUNE_LOCK_OWNER_FILE),
          JSON.stringify({ at: Date.now(), pid: process.pid, token }),
          "utf8",
        );
      } catch {
        await rm(reclaimDir, { recursive: true, force: true });
        return undefined;
      }
      return async () => {
        if (await ownsPruneLock(reclaimDir, token)) {
          await rm(reclaimDir, { recursive: true, force: true });
        }
      };
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "EEXIST") {
        return undefined;
      }
      if (await isPruneLockStale(reclaimDir, checkAlive)) {
        await rm(reclaimDir, { recursive: true, force: true });
        continue;
      }
      await delay(RECOVER_WAIT_MS);
    }
  }
  return undefined;
}

/**
 * Releases `.prune-lock` directly by atomically renaming it away after checking
 * ownership, without waiting on `.prune-lock-reclaim`. While this process is
 * alive no other process can reclaim its lock, so avoiding the secondary lock
 * prevents a contended reclaim from leaving `.prune-lock` stranded under a
 * live PID.
 */
async function releasePruneLock(lockDir: string, token: string): Promise<void> {
  if (!(await ownsPruneLock(lockDir, token))) {
    return;
  }
  const releasingDir = `${lockDir}.releasing-${process.pid}-${Date.now()}-${randomBytes(4).toString("hex")}`;
  try {
    await rename(lockDir, releasingDir);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") {
      return;
    }
    await rm(lockDir, { recursive: true, force: true });
    return;
  }
  try {
    await rm(releasingDir, { recursive: true, force: true });
  } catch {
    // Leftover releasing directories are cleaned up by removeStaleStaging.
  }
}

export async function removeStalePruneLock(
  cacheRoot: string,
  lockDir: string,
  checkAlive: (pid: number) => boolean,
): Promise<void> {
  const releaseReclaim = await acquirePruneLockReclaim(cacheRoot, checkAlive);
  if (!releaseReclaim) {
    return;
  }
  try {
    if (await isPruneLockStale(lockDir, checkAlive)) {
      await rm(lockDir, { recursive: true, force: true });
    }
  } finally {
    await releaseReclaim();
  }
}

/**
 * Acquires the per-cache-root lock that serializes lease scans, pinning and
 * pruning. Returns the release function, or `undefined` when the lock stayed
 * busy for the whole retry budget.
 *
 * The owner PID is recorded inside the lock directory so a crashed holder is
 * recovered immediately rather than after the age limit.
 */
export async function acquirePruneLock(
  cacheRoot: string,
  checkAlive: (pid: number) => boolean,
): Promise<(() => Promise<void>) | undefined> {
  const lockDir = path.join(cacheRoot, PRUNE_LOCK_DIR);
  try {
    await mkdir(cacheRoot, { recursive: true });
  } catch {
    return undefined;
  }
  for (let attempt = 0; attempt < PRUNE_LOCK_MAX_WAIT_ATTEMPTS; attempt += 1) {
    const token = randomBytes(16).toString("hex");
    try {
      await mkdir(lockDir);
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "EEXIST") {
        return undefined;
      }
      if (await isPruneLockStale(lockDir, checkAlive)) {
        const releaseReclaim = await acquirePruneLockReclaim(
          cacheRoot,
          checkAlive,
        );
        if (!releaseReclaim) {
          return undefined;
        }
        try {
          if (!(await isPruneLockStale(lockDir, checkAlive))) {
            continue;
          }
          await rm(lockDir, { recursive: true, force: true });
          try {
            await mkdir(lockDir);
          } catch (reacquireError) {
            if ((reacquireError as NodeJS.ErrnoException).code === "EEXIST") {
              continue;
            }
            return undefined;
          }
          try {
            await writeFile(
              path.join(lockDir, PRUNE_LOCK_OWNER_FILE),
              JSON.stringify({ at: Date.now(), pid: process.pid, token }),
              "utf8",
            );
          } catch {
            await rm(lockDir, { recursive: true, force: true });
            return undefined;
          }
          return () => releasePruneLock(lockDir, token);
        } finally {
          await releaseReclaim();
        }
      }
      await delay(RECOVER_WAIT_MS);
      continue;
    }

    try {
      await writeFile(
        path.join(lockDir, PRUNE_LOCK_OWNER_FILE),
        JSON.stringify({ at: Date.now(), pid: process.pid, token }),
        "utf8",
      );
    } catch {
      // Without an owner record the lock could only be recovered by age, so
      // releasing it and reporting a busy lock is safer than holding it.
      await rm(lockDir, { recursive: true, force: true });
      return undefined;
    }
    return () => releasePruneLock(lockDir, token);
  }
  return undefined;
}
