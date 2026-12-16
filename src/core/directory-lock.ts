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

function isProcessAlive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch (error: unknown) {
    return !(error instanceof Error && "code" in error && error.code === "ESRCH");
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
      if (error instanceof Error && "code" in error && error.code === "ENOENT") {
        return Date.now() - lock.mtimeMs >= ownerlessTimeoutMs;
      }
      if (error instanceof SyntaxError) return false;
      throw error;
    }
  } catch (error: unknown) {
    if (error instanceof Error && "code" in error && error.code === "ENOENT") return false;
    throw error;
  }
}

function hasErrorCode(error: unknown, ...codes: string[]): boolean {
  return error instanceof Error && "code" in error && typeof error.code === "string" && codes.includes(error.code);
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
async function publishLock(path: string, ownerFile: string): Promise<boolean> {
  const staged = `${path}.new-${process.pid}-${randomUUID()}`;
  await mkdir(staged);
  let published = false;
  try {
    const owner = { pid: process.pid, hostname: hostname(), acquiredAt: new Date().toISOString() };
    await writeFile(join(staged, ownerFile), `${JSON.stringify(owner)}\n`, "utf8");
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
  if (await publishLock(path, owner)) return true;
  return await clearDeadReclaimGuard(path) && await publishLock(path, owner);
}

async function reclaimStaleLock(lockPath: string, ownerlessTimeoutMs: number): Promise<boolean> {
  const reclaimPath = `${lockPath}${LOCK_RECLAIM_SUFFIX}`;
  if (!(await acquireReclaimGuard(reclaimPath))) return false;

  try {
    if (!(await isReclaimableLock(lockPath, ownerlessTimeoutMs))) return false;

    // The reclaim guard serializes stale-lock inspection and rename. Once moved,
    // later writers may acquire a fresh lock at `lockPath`; only this retired
    // directory is removed, so a fresh owner cannot be deleted by a reclaimer.
    return await retireLockDirectory(lockPath);
  } finally {
    // Deleting in place would empty the guard first, and a new holder could take it mid-delete.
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
    // An empty pre-metadata directory can still belong to a running older writer.
    try {
      await lstat(lockPath);
    } catch (error) {
      if (!hasErrorCode(error, "ENOENT")) throw error;
      if (await publishLock(lockPath, LOCK_OWNER_FILE)) break;
    }
    if (Date.now() >= nextReclaimAttemptAt) {
      nextReclaimAttemptAt = Date.now() + 1_000;
      if (await reclaimStaleLock(lockPath, reclaimOwnerlessAfter)) continue;
    }
    if (Date.now() - started >= timeout) throw new Error(`Timed out waiting for lock at ${lockPath}`);
    await sleep(10);
  }

  try {
    return await fn();
  } finally {
    await retireLockDirectory(lockPath);
  }
}
