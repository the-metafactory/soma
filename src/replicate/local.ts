import { lstat, readdir, readFile } from "node:fs/promises";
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

async function lstatOrUndefined(path: string): Promise<Awaited<ReturnType<typeof lstat>> | undefined> {
  try {
    return await lstat(path);
  } catch (error) {
    if (isEnoent(error)) return undefined;
    throw error;
  }
}

async function* walk(somaHome: string, relative: string): AsyncGenerator<{ path: string; kind: "file" | "symlink" }> {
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

function entriesFor(somaHome: string, scope: ReplicationScope): AsyncGenerator<{ path: string; kind: "file" | "symlink" }>[] {
  if (scope === "state-events") return [];
  if (scope === "work-state") return [...WORK_STATE_KEYED_FILES.map((path) => walk(somaHome, path)), workPointers(somaHome)];
  return SCOPE_ROOTS[scope].map((root) => walk(somaHome, root));
}

/**
 * Reads every eligible file of the active scopes from the home. A symlink is
 * refused rather than followed, so replication never reads outside the home.
 */
export async function scanLocal(somaHome: string, active: readonly ReplicationScope[], all: readonly ReplicationScope[]): Promise<LocalScan> {
  const files = new Map<string, LocalFile>();
  const refused: RefusedPath[] = [];
  const heldBack: Partial<Record<ReplicationScope, number>> = {};
  for (const scope of all) {
    const isActive = active.includes(scope);
    const seen = new Set<string>();
    for (const entries of entriesFor(somaHome, scope)) {
      for await (const entry of entries) {
        if (seen.has(entry.path) || scopeForPath(entry.path) !== scope) continue;
        seen.add(entry.path);
        if (!isActive) {
          heldBack[scope] = (heldBack[scope] ?? 0) + 1;
          continue;
        }
        if (entry.kind === "symlink") {
          refused.push({ path: entry.path, scope, reason: "symlink" });
          continue;
        }
        const refusal = refusalFor(entry.path);
        if (refusal !== undefined) {
          refused.push({ path: entry.path, scope, reason: refusal });
          continue;
        }
        const absolute = join(somaHome, entry.path);
        const [content, info] = await Promise.all([readFile(absolute), lstat(absolute)]);
        files.set(entry.path, { path: entry.path, scope, mode: (info.mode & 0o111) !== 0 ? "100755" : "100644", content });
      }
    }
  }
  return { files, refused, heldBack };
}

async function* workPointers(somaHome: string): AsyncGenerator<{ path: string; kind: "file" | "symlink" }> {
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
