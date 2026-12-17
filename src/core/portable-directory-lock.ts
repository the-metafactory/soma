import { randomUUID } from "node:crypto";
import { lstat, mkdir, readdir, readFile, rename, rm, rmdir, writeFile } from "node:fs/promises";
import { hostname } from "node:os";
import { join } from "node:path";
import { setTimeout as sleep } from "node:timers/promises";

const STALE_LOCK_MS = 30_000;
const LOCK_OWNER_FILE = "owner.json";
const LOCK_RECLAIM_SUFFIX = ".reclaim";
/** Also matches the fixed `owner.json` that guards from Soma 0.35.0 and earlier contain. */
const RECLAIM_OWNER_PREFIX = "owner";

function hasErrorCode(error: unknown, ...codes: string[]): boolean {
  return error instanceof Error && "code" in error && typeof error.code === "string" && codes.includes(error.code);
}

async function writeOwner(path: string, file: string): Promise<void> {
  const owner = { pid: process.pid, hostname: hostname(), acquiredAt: new Date().toISOString() };
  await writeFile(join(path, file), `${JSON.stringify(owner)}\n`, "utf8");
}

function isProcessAlive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch (error: unknown) {
    return !hasErrorCode(error, "ESRCH");
  }
}

async function isReclaimableLock(
  lockPath: string,
  ownerlessTimeoutMs = STALE_LOCK_MS,
  ownerFile = LOCK_OWNER_FILE,
): Promise<boolean> {
  try {
    const lock = await lstat(lockPath);
    if (!lock.isDirectory()) return false;

    try {
      const owner = JSON.parse(await readFile(join(lockPath, ownerFile), "utf8")) as unknown;
      if (Date.now() - lock.mtimeMs < STALE_LOCK_MS) return false;
      if (typeof owner !== "object" || owner === null || !("hostname" in owner) || !("pid" in owner)) return false;
      return owner.hostname === hostname() && typeof owner.pid === "number" &&
        Number.isSafeInteger(owner.pid) && owner.pid > 0 && !isProcessAlive(owner.pid);
    } catch (error: unknown) {
      // Only the registry has an age policy for legacy locks without owner metadata.
      if (hasErrorCode(error, "ENOENT")) {
        return Date.now() - lock.mtimeMs >= ownerlessTimeoutMs;
      }
      if (error instanceof SyntaxError) return false;
      throw error;
    }
  } catch (error: unknown) {
    if (hasErrorCode(error, "ENOENT")) return false;
    throw error;
  }
}

/**
 * Move a lock directory aside before deleting it, so the path is free in one
 * step. Returns false when the directory is already gone.
 */
async function retireLockDirectory(path: string): Promise<boolean> {
  const retiredPath = `${path}.stale-${process.pid}-${randomUUID()}`;
  try {
    await rename(path, retiredPath);
  } catch (error: unknown) {
    if (hasErrorCode(error, "ENOENT")) return false;
    throw error;
  }
  await rm(retiredPath, { recursive: true, force: true });
  return true;
}

/**
 * Clear a reclaim guard that nobody holds. Returns false when the guard is live
 * or another reclaimer got there first.
 *
 * A held guard always contains its owner file, so an empty directory is free to
 * remove, and `rmdir` cannot remove a held one. Each owner file has its own
 * name, so moving a dead one away can never hit a newer holder's file. The
 * emptied directory stays: the next holder replaces it.
 */
async function clearDeadReclaimGuard(reclaimPath: string): Promise<boolean> {
  try {
    const ownerFile = (await readdir(reclaimPath)).find((name) => name.startsWith(RECLAIM_OWNER_PREFIX));
    if (ownerFile === undefined) {
      await rmdir(reclaimPath);
      return true;
    }
    if (!(await isReclaimableLock(reclaimPath, STALE_LOCK_MS, ownerFile))) return false;
    const claimedOwner = `${reclaimPath}.stale-${process.pid}-${randomUUID()}.json`;
    await rename(join(reclaimPath, ownerFile), claimedOwner);
    await rm(claimedOwner, { force: true });
    return true;
  } catch (error: unknown) {
    // macOS reports EINVAL, not ENOENT, when the directory is moved during this rename.
    if (hasErrorCode(error, "ENOENT", "ENOTEMPTY", "EEXIST", "EINVAL")) return false;
    throw error;
  }
}

/** Publish a nonempty directory in one rename. Two contenders cannot replace each other's owner. */
async function publishGuard(path: string, ownerFile: string): Promise<boolean> {
  const staged = `${path}.new-${process.pid}-${randomUUID()}`;
  await mkdir(staged);
  let published = false;
  try {
    await writeOwner(staged, ownerFile);
    try {
      await rename(staged, path);
      published = true;
      return true;
    } catch (error) {
      // Windows reports EPERM for an existing directory.
      if (hasErrorCode(error, "ENOTEMPTY", "EEXIST") || (process.platform === "win32" && hasErrorCode(error, "EPERM"))) return false;
      throw error;
    }
  } finally {
    if (!published) await rm(staged, { recursive: true, force: true });
  }
}

async function acquireReclaimGuard(path: string): Promise<boolean> {
  const owner = `${RECLAIM_OWNER_PREFIX}-${randomUUID()}.json`;
  if (await publishGuard(path, owner)) return true;
  return await clearDeadReclaimGuard(path) && await publishGuard(path, owner);
}

async function tryAcquire(lockPath: string, ownerlessTimeoutMs: number): Promise<boolean> {
  const reclaimPath = `${lockPath}${LOCK_RECLAIM_SUFFIX}`;
  if (!(await acquireReclaimGuard(reclaimPath))) return false;
  try {
    if (await isReclaimableLock(lockPath, ownerlessTimeoutMs)) await retireLockDirectory(lockPath);
    // POSIX rename can replace an empty directory held by a legacy writer. mkdir cannot.
    try {
      await mkdir(lockPath);
    } catch (error) {
      if (hasErrorCode(error, "EEXIST")) return false;
      throw error;
    }
    try {
      await writeOwner(lockPath, LOCK_OWNER_FILE);
      return true;
    } catch (error) {
      await retireLockDirectory(lockPath);
      throw error;
    }
  } finally {
    await retireLockDirectory(reclaimPath);
  }
}

/** For writers that must coordinate with directory locks across Bun, Node and Windows. */
export async function withDirectoryLock<T>(
  lockPath: string,
  { timeout, reclaimOwnerlessAfter = Infinity }: { timeout: number; reclaimOwnerlessAfter?: number },
  fn: () => Promise<T>,
): Promise<T> {
  const started = Date.now();
  let nextReclaimAttemptAt = started;

  for (;;) {
    let missing = false;
    try {
      await lstat(lockPath);
    } catch (error) {
      if (!hasErrorCode(error, "ENOENT")) throw error;
      missing = true;
    }
    if (missing || Date.now() >= nextReclaimAttemptAt) {
      nextReclaimAttemptAt = Date.now() + 1_000;
      if (await tryAcquire(lockPath, reclaimOwnerlessAfter)) break;
    }
    if (Date.now() - started >= timeout) {
      throw new Error(`Timed out waiting for lock at ${lockPath}. Remove an abandoned lock only after confirming its writer has stopped, then retry.`);
    }
    await sleep(10);
  }

  try {
    return await fn();
  } finally {
    await retireLockDirectory(lockPath);
  }
}
