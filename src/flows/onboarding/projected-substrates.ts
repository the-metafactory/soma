import { homedir } from "node:os";
import { join, resolve } from "node:path";
import { lstat, readdir } from "node:fs/promises";
import { isEnoent } from "../../core/index";
import { allInstallSpecsWithHooks, type SubstrateInstallSpec } from "../../substrates/index";
import type { InstallSubstrate } from "../../policy/types";

/** A substrate whose default home holds a Soma projection, or could not be read. */
export type ProjectedSubstrate = {
  substrate: InstallSubstrate;
  substrateHome: string;
} & (
  /** Oldest modification time among the Soma-owned projected files: every install rewrites all of them. */
  | { projectedAt: Date; error?: undefined }
  | { projectedAt?: undefined; error: Error }
);

/**
 * The home files under a root the adapter declares as Soma's: an owned subtree
 * or an uninstall target. Shared files such as `settings.json`, `AGENTS.md` or
 * `config.toml` can exist without Soma, so they never count as a projection.
 */
function somaOwnedHomeFiles(spec: SubstrateInstallSpec): string[] {
  const roots = [...(spec.ownedSubtrees ?? []), ...(spec.uninstall.kind === "implemented" ? spec.uninstall.remove : [])];
  return spec.homeFiles.filter((path) => roots.some((root) => path === root || path.startsWith(`${root}/`)));
}

async function modifiedAt(path: string): Promise<Date | undefined> {
  try {
    return (await lstat(path)).mtime;
  } catch (error) {
    if (isEnoent(error)) return undefined;
    throw error;
  }
}

async function projectionTimes(substrateHome: string, spec: SubstrateInstallSpec): Promise<Date[]> {
  const times = await Promise.all(somaOwnedHomeFiles(spec).map((path) => modifiedAt(join(substrateHome, path))));
  return times.filter((time): time is Date => time !== undefined);
}

/**
 * Every registered substrate with a Soma projection in its default substrate
 * home under `homeDir`. A projection installed with `--substrate-home` or
 * `--workspace` lives elsewhere and is not reported. A home that cannot be
 * read is reported with its error, so one substrate never hides the others.
 */
export async function detectProjectedSubstrates(options: { homeDir?: string } = {}): Promise<ProjectedSubstrate[]> {
  const homeDir = resolve(options.homeDir ?? homedir());
  const detected: ProjectedSubstrate[] = [];
  for (const spec of allInstallSpecsWithHooks()) {
    const substrateHome = resolve(homeDir, spec.defaultHome);
    let times: Date[];
    try {
      times = await projectionTimes(substrateHome, spec);
    } catch (error) {
      if (!(error instanceof Error)) throw error;
      detected.push({ substrate: spec.substrate, substrateHome, error });
      continue;
    }
    if (times.length === 0) continue;
    detected.push({ substrate: spec.substrate, substrateHome, projectedAt: new Date(Math.min(...times.map((time) => time.getTime()))) });
  }
  return detected;
}

/**
 * The newest modification time of `root` and of any file or directory under
 * it that `exclude` does not name, without following symlinks. A directory's
 * own time moves when an entry in it is added, removed or renamed, so a
 * deleted source counts as a change. Undefined when `root` does not exist.
 */
export async function newestModification(root: string, exclude: (path: string) => boolean = () => false): Promise<Date | undefined> {
  let entries;
  try {
    entries = await readdir(root, { withFileTypes: true });
  } catch (error) {
    if (isEnoent(error)) return undefined;
    throw error;
  }
  let newest = exclude(root) ? undefined : await modifiedAt(root);
  for (const entry of entries) {
    const path = join(root, entry.name);
    if (!entry.isDirectory() && exclude(path)) continue;
    const time = entry.isDirectory() ? await newestModification(path, exclude) : await modifiedAt(path);
    if (time !== undefined && (newest === undefined || time > newest)) newest = time;
  }
  return newest;
}

/** Paths of every file under `root`, relative to it; empty when `root` does not exist. */
export async function listFilesUnder(root: string): Promise<Set<string>> {
  try {
    const entries = await readdir(root, { recursive: true, withFileTypes: true });
    return new Set(entries.filter((entry) => !entry.isDirectory()).map((entry) => join(entry.parentPath, entry.name).slice(root.length + 1)));
  } catch (error) {
    if (isEnoent(error)) return new Set();
    throw error;
  }
}
