import { constants as fsConstants } from "node:fs";
import { lstat, open, readdir } from "node:fs/promises";
import { join } from "node:path";
import { isEnoent } from "../core/index";
import { SCOPE_ROOTS, WORK_STATE_KEYED_FILES, refusalFor, scopeForPath, type ReplicationRefusal, type ReplicationScope } from "./scopes";

export interface LocalFile {
  path: string;
  scope: ReplicationScope;
  mode: "100644" | "100755";
  content: Buffer;
}

export interface RefusedPath {
  path: string;
  scope: ReplicationScope | null;
  reason: ReplicationRefusal;
}

export interface LocalScan {
  files: Map<string, LocalFile>;
  refused: RefusedPath[];
  /** Files present in scopes this replica does not replicate, counted, never listed. */
  heldBack: Partial<Record<ReplicationScope, number>>;
}

interface WalkEntry {
  path: string;
  kind: "file" | "symlink";
  /** A symlinked directory above a scope root: refused for the scope whatever path it has. */
  ancestor?: boolean;
}

async function lstatOrUndefined(path: string): Promise<Awaited<ReturnType<typeof lstat>> | undefined> {
  try {
    return await lstat(path);
  } catch (error) {
    if (isEnoent(error)) return undefined;
    throw error;
  }
}

async function* walk(somaHome: string, relative: string): AsyncGenerator<WalkEntry> {
  const info = await lstatOrUndefined(join(somaHome, relative));
  if (info === undefined) return;
  if (info.isSymbolicLink()) {
    yield { path: relative, kind: "symlink" };
    return;
  }
  if (info.isFile()) {
    yield { path: relative, kind: "file" };
    return;
  }
  if (!info.isDirectory()) return;
  const names = (await readdir(join(somaHome, relative))).sort();
  for (const name of names) yield* walk(somaHome, `${relative}/${name}`);
}

/**
 * Walks a scope root only when every directory between the home and the root
 * is a real directory, so a symlinked `profile/` or `memory/` never exposes
 * files outside the home through a nested root such as `profile/goals`.
 */
async function* walkRooted(somaHome: string, root: string, inner: (root: string) => AsyncGenerator<WalkEntry>): AsyncGenerator<WalkEntry> {
  const segments = root.split("/");
  for (let depth = 1; depth < segments.length; depth += 1) {
    const ancestor = segments.slice(0, depth).join("/");
    const info = await lstatOrUndefined(join(somaHome, ancestor));
    if (info === undefined) return;
    if (info.isSymbolicLink()) {
      yield { path: ancestor, kind: "symlink", ancestor: true };
      return;
    }
    if (!info.isDirectory()) return;
  }
  yield* inner(root);
}

function entriesFor(somaHome: string, scope: ReplicationScope): AsyncGenerator<WalkEntry>[] {
  if (scope === "state-events") return [];
  if (scope === "work-state") {
    return [
      ...WORK_STATE_KEYED_FILES.map((path) => walkRooted(somaHome, path, (root) => walk(somaHome, root))),
      walkRooted(somaHome, "memory/STATE/current-work", () => workPointers(somaHome)),
    ];
  }
  return SCOPE_ROOTS[scope].map((root) => walkRooted(somaHome, root, (inner) => walk(somaHome, inner)));
}

/** Reads a regular file without following a symlink swapped in after the walk. */
async function readRegularFile(path: string): Promise<{ content: Buffer; executable: boolean } | "gone" | "not-regular"> {
  let handle;
  try {
    handle = await open(path, fsConstants.O_RDONLY | fsConstants.O_NOFOLLOW);
  } catch (error) {
    if (isEnoent(error)) return "gone";
    if ((error as { code?: unknown }).code === "ELOOP") return "not-regular";
    throw error;
  }
  try {
    const info = await handle.stat();
    if (!info.isFile()) return "not-regular";
    return { content: await handle.readFile(), executable: (info.mode & 0o111) !== 0 };
  } finally {
    await handle.close();
  }
}

/**
 * Reads every eligible file of the active scopes from the home. A symlink is
 * refused rather than followed, so replication never reads outside the home.
 * `countHeldBack` also walks the inactive scopes to count what stays local.
 */
export async function scanLocal(somaHome: string, active: readonly ReplicationScope[], all: readonly ReplicationScope[], countHeldBack: boolean): Promise<LocalScan> {
  const files = new Map<string, LocalFile>();
  const refused: RefusedPath[] = [];
  const refusedPaths = new Set<string>();
  const heldBack: Partial<Record<ReplicationScope, number>> = {};
  const refuse = (path: string, scope: ReplicationScope, reason: ReplicationRefusal): void => {
    if (refusedPaths.has(path)) return;
    refusedPaths.add(path);
    refused.push({ path, scope, reason });
  };
  for (const scope of all) {
    const isActive = active.includes(scope);
    if (!isActive && !countHeldBack) continue;
    const seen = new Set<string>();
    for (const entries of entriesFor(somaHome, scope)) {
      for await (const entry of entries) {
        if (seen.has(entry.path) || (entry.ancestor !== true && scopeForPath(entry.path) !== scope)) continue;
        seen.add(entry.path);
        if (!isActive) {
          heldBack[scope] = (heldBack[scope] ?? 0) + 1;
          continue;
        }
        if (entry.kind === "symlink") {
          refuse(entry.path, scope, "symlink");
          continue;
        }
        const refusal = refusalFor(entry.path);
        if (refusal !== undefined) {
          refuse(entry.path, scope, refusal);
          continue;
        }
        const read = await readRegularFile(join(somaHome, entry.path));
        if (read === "gone") continue;
        if (read === "not-regular") {
          refuse(entry.path, scope, "symlink");
          continue;
        }
        files.set(entry.path, { path: entry.path, scope, mode: read.executable ? "100755" : "100644", content: read.content });
      }
    }
  }
  return { files, refused, heldBack };
}

async function* workPointers(somaHome: string): AsyncGenerator<WalkEntry> {
  let names: string[];
  try {
    names = await readdir(join(somaHome, "memory", "STATE"));
  } catch (error) {
    if (isEnoent(error)) return;
    throw error;
  }
  for (const name of names.filter((entry) => entry.startsWith("current-work-")).sort()) {
    const path = `memory/STATE/${name}`;
    const info = await lstatOrUndefined(join(somaHome, path));
    if (info === undefined) continue;
    if (info.isSymbolicLink()) yield { path, kind: "symlink" };
    else if (info.isFile()) yield { path, kind: "file" };
  }
}
