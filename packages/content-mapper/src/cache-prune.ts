import { createHash, randomBytes } from "node:crypto";
import {
  access,
  mkdir,
  readFile,
  readdir,
  rename,
  rm,
  stat,
  writeFile,
} from "node:fs/promises";
import path from "node:path";
import { setTimeout as delay } from "node:timers/promises";

import {
  acquirePruneLock,
  HASH_RECOVER_LOCK_PATTERN,
  isPruneLockStale,
  isRecoverLockStale,
  PRUNE_LOCK_DIR,
  PRUNE_LOCK_RECLAIM_DIR,
  PRUNE_LOCK_RELEASING_PATTERN,
  RECOVER_MAX_WAIT_ATTEMPTS,
  RECOVER_WAIT_MS,
  removeStalePruneLock,
  STALE_STAGING_MAX_AGE_MS,
} from "./cache-lock.js";

const HASH_TEMP_PATTERN =
  /^[a-f0-9]{16}\.(?:staging|orphaned)-(\d+)-(\d+)(?:-[a-f0-9]+)?$/;
const CACHE_ENTRY_PATTERN = /^[a-f0-9]{16}$/;

/** Reader leases live beside the cache entries; their names never match CACHE_ENTRY_PATTERN. */
const READERS_DIR = ".readers";

/** One lease per (scope, pid, revision): `<scope>.<pid>.<cacheName>`. */
const READER_LEASE_PATTERN = /^([a-f0-9]{16})\.(\d+)\.([a-f0-9]{16})$/;

/** Leases written by an earlier, one-per-scope layout, cleaned up when abandoned. */
const LEGACY_READER_LEASE_PATTERN = /^([a-f0-9]{16})\.(\d+)$/;

export const DEFAULT_PRUNE_GRACE_MS = 60_000;

/**
 * Reader leases this process already wrote, keyed by
 * (cacheRoot, scope, cacheName), so repeat calls do not rewrite the file.
 */
const activeLeases = new Set<string>();

/** Why a published revision could not be pinned and returned. */
export type PinOutcome = "pinned" | "missing" | "lock-busy";

interface PinCacheEntryOptions {
  cacheName: string;
  cacheRoot: string;
  scope: string;
}

export interface PinVerifiedCacheEntryOptions extends PinCacheEntryOptions {
  checkAlive: (pid: number) => boolean;
}

interface PruneOldCachesOptions {
  cacheRoot: string;
  currentCacheName: string;
  currentCreatedAt: number;
  isInFlight: (entryDir: string) => boolean;
  optionsKey: string;
  pinned: ReadonlySet<string>;
  pruneGraceMs: number;
  specPath: string;
}

export interface PinAndPruneOptions extends PinVerifiedCacheEntryOptions {
  createdAt: number;
  isInFlight: (entryDir: string) => boolean;
  optionsKey: string;
  pruneGraceMs: number;
  specPath: string;
}

export async function exists(target: string): Promise<boolean> {
  try {
    await access(target);
    return true;
  } catch {
    return false;
  }
}

function isTempEntryStale(
  entry: string,
  pattern: RegExp,
  now: number,
  checkAlive: (pid: number) => boolean,
): boolean {
  const match = pattern.exec(entry);
  if (!match) {
    return false;
  }
  const pid = Number(match[1]);
  const createdAt = Number(match[2]);
  if (!checkAlive(pid)) {
    return true;
  }
  return now - createdAt >= STALE_STAGING_MAX_AGE_MS;
}

export async function removeStaleStaging(
  cacheRoot: string,
  checkAlive: (pid: number) => boolean,
): Promise<void> {
  const now = Date.now();
  for (const entry of await readdir(cacheRoot)) {
    if (entry === PRUNE_LOCK_DIR) {
      await removeStalePruneLock(
        cacheRoot,
        path.join(cacheRoot, entry),
        checkAlive,
      );
      continue;
    }
    if (entry === PRUNE_LOCK_RECLAIM_DIR) {
      const reclaimDir = path.join(cacheRoot, entry);
      if (await isPruneLockStale(reclaimDir, checkAlive)) {
        await rm(reclaimDir, { recursive: true, force: true });
      }
      continue;
    }
    if (HASH_RECOVER_LOCK_PATTERN.test(entry)) {
      const lockDir = path.join(cacheRoot, entry);
      if (await isRecoverLockStale(lockDir)) {
        await rm(lockDir, { recursive: true, force: true });
      }
      continue;
    }
    if (
      isTempEntryStale(entry, PRUNE_LOCK_RELEASING_PATTERN, now, checkAlive) ||
      isTempEntryStale(entry, HASH_TEMP_PATTERN, now, checkAlive)
    ) {
      await rm(path.join(cacheRoot, entry), { recursive: true, force: true });
    }
  }
}

async function replaceIncompleteCache(
  staging: string,
  outDir: string,
): Promise<string | undefined> {
  const completeMarker = path.join(outDir, ".complete");
  if (await exists(completeMarker)) {
    await rm(staging, { recursive: true, force: true });
    return undefined;
  }

  // Move the incomplete directory aside atomically while holding the lock so
  // concurrent processes cannot race on removing or replacing `outDir`.
  // Deleting `orphaned` happens after releasing the lock so waiting callers do
  // not time out during recursive removal of large caches.
  const orphaned = `${outDir}.orphaned-${process.pid}-${Date.now()}-${randomBytes(4).toString("hex")}`;
  let movedAside = false;
  try {
    await rename(outDir, orphaned);
    movedAside = true;
  } catch {
    // Another process may have already removed `outDir`.
  }

  try {
    await rename(staging, outDir);
  } catch (error) {
    if (movedAside) {
      await rm(orphaned, { recursive: true, force: true });
    }
    if (!(await exists(completeMarker))) {
      throw new Error(`Failed to publish generated cache at ${outDir}`, {
        cause: error,
      });
    }
    await rm(staging, { recursive: true, force: true });
    return undefined;
  }

  return movedAside ? orphaned : undefined;
}

export async function publishStaging(
  staging: string,
  outDir: string,
): Promise<void> {
  const completeMarker = path.join(outDir, ".complete");
  let lastError: unknown;
  try {
    await rename(staging, outDir);
    return;
  } catch (error) {
    lastError = error;
    // Target already exists: either a concurrent process published it first, or
    // an incomplete directory without `.complete` is sitting at `outDir`.
  }

  if (await exists(completeMarker)) {
    await rm(staging, { recursive: true, force: true });
    return;
  }

  const lockDir = `${outDir}.recover-lock`;
  for (let attempt = 0; attempt < RECOVER_MAX_WAIT_ATTEMPTS; attempt += 1) {
    try {
      await mkdir(lockDir);
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "EEXIST") {
        throw error;
      }
      lastError = error;
      if (await exists(completeMarker)) {
        await rm(staging, { recursive: true, force: true });
        return;
      }
      if (await isRecoverLockStale(lockDir)) {
        await rm(lockDir, { recursive: true, force: true });
        continue;
      }
      await delay(RECOVER_WAIT_MS);
      continue;
    }

    let orphaned: string | undefined;
    try {
      orphaned = await replaceIncompleteCache(staging, outDir);
      return;
    } finally {
      await rm(lockDir, { recursive: true, force: true });
      if (orphaned) {
        await rm(orphaned, { recursive: true, force: true });
      }
    }
  }

  if (await exists(completeMarker)) {
    await rm(staging, { recursive: true, force: true });
    return;
  }

  throw new Error(`Failed to publish generated cache at ${outDir}`, {
    cause: lastError,
  });
}

/**
 * Scope of a reader lease: one per (resolved spec, normalized options) pair, so
 * a process pins at most one revision of a given spec/options combination.
 */
export function readerScope(resolvedSpec: string, optionsKey: string): string {
  return createHash("sha256")
    .update(`${resolvedSpec}\0${optionsKey}`)
    .digest("hex")
    .slice(0, 16);
}

/**
 * Records that this process is using `cacheName` for `scope`.
 *
 * One lease file per (scope, pid, revision), so pinning a newer revision does
 * not mark the previous one unpinned while this process may still serve it.
 * Other processes read these leases before pruning. The lease stays valid for
 * exactly as long as this process lives, so a long-lived compiler or dev
 * server keeps its revisions however long it runs. Failure to create a lease
 * fails generation rather than returning a revision pruning may remove.
 */
async function pinCacheEntry({
  cacheName,
  cacheRoot,
  scope,
}: PinCacheEntryOptions): Promise<void> {
  const readersDir = path.join(cacheRoot, READERS_DIR);
  const leasePath = path.join(
    readersDir,
    `${scope}.${process.pid}.${cacheName}`,
  );
  const leaseKey = `${cacheRoot}\0${scope}\0${cacheName}`;
  if (activeLeases.has(leaseKey) && (await exists(leasePath))) {
    return;
  }
  await mkdir(readersDir, { recursive: true });
  await writeFile(leasePath, "", "utf8");
  activeLeases.add(leaseKey);
}

/**
 * Deletes `leasePath` when its owning `pid` is gone and returns whether the
 * lease is still valid.
 *
 * Liveness is PID-based rather than age-based: a lease cannot expire while its
 * process runs, which is what keeps a reader's revisions from being pruned
 * under it. A PID reused by an unrelated process can therefore retain a
 * superseded revision until that process exits; that is the accepted bound,
 * and it errs toward keeping files a reader might still import.
 */
async function removeIfStaleLease(
  leasePath: string,
  pid: number,
  checkAlive: (pid: number) => boolean,
): Promise<boolean> {
  if (checkAlive(pid)) {
    return true;
  }
  try {
    await rm(leasePath, { force: true });
  } catch {
    // Another process may have removed it first.
  }
  return false;
}

/**
 * Cache names another live process is still reading. Leases whose owner is
 * gone are removed so the directory does not grow without bound and abandoned
 * revisions become prunable again.
 */
async function collectPinnedCacheNames(
  cacheRoot: string,
  checkAlive: (pid: number) => boolean,
): Promise<Set<string>> {
  const pinned = new Set<string>();
  const readersDir = path.join(cacheRoot, READERS_DIR);
  const entries = await readdir(readersDir);

  for (const entry of entries) {
    const leasePath = path.join(readersDir, entry);
    const current = READER_LEASE_PATTERN.exec(entry);
    if (current) {
      const pid = Number(current[2]);
      if (!Number.isInteger(pid) || pid <= 0) {
        continue;
      }
      if (await removeIfStaleLease(leasePath, pid, checkAlive)) {
        pinned.add(current[3]!);
      }
      continue;
    }

    // Leases from the earlier one-per-scope layout cannot name a revision, so
    // they are never pinned; drop them once their process is gone.
    const legacy = LEGACY_READER_LEASE_PATTERN.exec(entry);
    if (legacy) {
      const pid = Number(legacy[2]);
      if (Number.isInteger(pid) && pid > 0) {
        await removeIfStaleLease(leasePath, pid, checkAlive);
      }
    }
  }

  return pinned;
}

async function completionMarkerMatchesKey(
  markerPath: string,
  cacheName: string,
): Promise<boolean> {
  try {
    const parsed: unknown = JSON.parse(await readFile(markerPath, "utf8"));
    if (typeof parsed !== "object" || parsed === null) {
      return true;
    }
    const key = Reflect.get(parsed, "key");
    // Markers written before the key was recorded only prove the directory
    // finished generating, which is all earlier versions relied on.
    return typeof key !== "string" || key === cacheName;
  } catch {
    return true;
  }
}

/**
 * True when `outDir` still holds the revision named by `cacheName`: `.complete`
 * exists and its marker names that key, so a directory generated from other
 * inputs is removed instead of served. Must run under the prune lock, the only
 * place an entry can be deleted.
 */
async function verifyPublishedEntry(
  outDir: string,
  cacheName: string,
): Promise<boolean> {
  const completeMarker = path.join(outDir, ".complete");
  if (!(await exists(completeMarker))) {
    return false;
  }
  if (!(await completionMarkerMatchesKey(completeMarker, cacheName))) {
    // The directory name is the cache key, so a marker naming another key
    // means this revision is corrupt: serving it would hand callers content
    // generated from inputs they never saw.
    await rm(outDir, { recursive: true, force: true });
    return false;
  }
  return true;
}

/**
 * Pins `cacheName` for `scope` while holding the cache-root lock, re-checking
 * the entry first so a revision pruned between the caller's existence check
 * and the pin is never returned. Returns `"missing"` when that happened and
 * `"lock-busy"` when the lock stayed busy, which the caller retries instead of
 * returning a directory a concurrent pruner may already have deleted.
 */
export async function pinVerifiedCacheEntry({
  cacheName,
  cacheRoot,
  checkAlive,
  scope,
}: PinVerifiedCacheEntryOptions): Promise<PinOutcome> {
  const release = await acquirePruneLock(cacheRoot, checkAlive);
  if (!release) {
    return "lock-busy";
  }
  try {
    if (
      !(await verifyPublishedEntry(path.join(cacheRoot, cacheName), cacheName))
    ) {
      return "missing";
    }
    await pinCacheEntry({ cacheName, cacheRoot, scope });
    return "pinned";
  } finally {
    await release();
  }
}

async function pruneOldCaches({
  cacheRoot,
  currentCacheName,
  currentCreatedAt,
  isInFlight,
  optionsKey,
  pinned,
  pruneGraceMs,
  specPath,
}: PruneOldCachesOptions): Promise<string[]> {
  const renamedAside: string[] = [];
  let entries: string[];
  try {
    entries = await readdir(cacheRoot);
  } catch {
    return renamedAside;
  }

  for (const entry of entries) {
    if (
      entry === currentCacheName ||
      pinned.has(entry) ||
      !CACHE_ENTRY_PATTERN.test(entry)
    ) {
      continue;
    }
    const entryDir = path.join(cacheRoot, entry);
    if (isInFlight(entryDir)) {
      continue;
    }
    try {
      const markerPath = path.join(entryDir, ".complete");
      const marker = await readFile(markerPath, "utf8");
      const parsed: unknown = JSON.parse(marker);
      if (
        typeof parsed !== "object" ||
        parsed === null ||
        Reflect.get(parsed, "spec") !== specPath ||
        Reflect.get(parsed, "options") !== optionsKey
      ) {
        continue;
      }
      const rawCreatedAt = Reflect.get(parsed, "createdAt");
      const entryCreatedAt =
        typeof rawCreatedAt === "number" && Number.isFinite(rawCreatedAt)
          ? rawCreatedAt
          : (await stat(markerPath)).mtimeMs;
      if (
        entryCreatedAt <= currentCreatedAt &&
        Date.now() - entryCreatedAt >= pruneGraceMs
      ) {
        const orphaned = `${entryDir}.orphaned-${process.pid}-${Date.now()}-${randomBytes(4).toString("hex")}`;
        await rename(entryDir, orphaned);
        renamedAside.push(orphaned);
      }
    } catch {
      // Leave entries from other specs, older formats, or active runs alone.
    }
  }
  return renamedAside;
}

/**
 * Pins `cacheName` and prunes superseded revisions while holding the
 * cache-root lock, so a concurrent pruner cannot delete the revision between
 * the pin and the first read. Re-checks the published entry under that lock:
 * a pruner deletes only there, so any entry that vanished between publication
 * and lock acquisition is detected and reported instead of returned.
 */
export async function pinAndPrune({
  cacheName,
  cacheRoot,
  checkAlive,
  createdAt,
  isInFlight,
  optionsKey,
  pruneGraceMs,
  scope,
  specPath,
}: PinAndPruneOptions): Promise<PinOutcome> {
  const release = await acquirePruneLock(cacheRoot, checkAlive);
  if (!release) {
    return "lock-busy";
  }
  let prunedAside: string[] = [];
  try {
    if (
      !(await verifyPublishedEntry(path.join(cacheRoot, cacheName), cacheName))
    ) {
      return "missing";
    }
    await pinCacheEntry({ cacheName, cacheRoot, scope });
    const pinned = await collectPinnedCacheNames(cacheRoot, checkAlive);
    prunedAside = await pruneOldCaches({
      cacheRoot,
      currentCacheName: cacheName,
      currentCreatedAt: createdAt,
      isInFlight,
      optionsKey,
      pinned,
      pruneGraceMs,
      specPath,
    });
    return "pinned";
  } finally {
    try {
      await release();
    } finally {
      await Promise.all(
        prunedAside.map((entry) => rm(entry, { recursive: true, force: true })),
      );
    }
  }
}
