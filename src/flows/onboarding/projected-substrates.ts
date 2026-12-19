import { homedir } from "node:os";
import { join, resolve } from "node:path";
import { lstat, readdir } from "node:fs/promises";
import { isEnoent } from "../../core/index";
import { allInstallSpecs } from "../../substrates/index";
import type { InstallSubstrate } from "../../policy/types";

/** A substrate whose default home holds a Soma projection. */
export interface ProjectedSubstrate {
  substrate: InstallSubstrate;
  substrateHome: string;
  /** Newest modification time among the Soma-owned projected files. */
  projectedAt: Date;
}

/**
 * Soma-owned home files only. Shared files such as `settings.json`, `AGENTS.md`
 * or `config.toml` can exist without Soma, so they never count as a projection.
 */
function somaOwnedHomeFiles(homeFiles: readonly string[]): string[] {
  return homeFiles.filter((path) => path.toLowerCase().includes("soma"));
}

async function modifiedAt(path: string): Promise<Date | undefined> {
  try {
    return (await lstat(path)).mtime;
  } catch (error) {
    if (isEnoent(error)) return undefined;
    throw error;
  }
}

/**
 * Every registered substrate with a Soma projection in its default substrate
 * home under `homeDir`. A projection installed with `--substrate-home` or
 * `--workspace` lives elsewhere and is not reported.
 */
export async function detectProjectedSubstrates(options: { homeDir?: string } = {}): Promise<ProjectedSubstrate[]> {
  const homeDir = resolve(options.homeDir ?? homedir());
  const detected: ProjectedSubstrate[] = [];
  for (const spec of allInstallSpecs()) {
    const substrateHome = resolve(homeDir, spec.defaultHome);
    const times = await Promise.all(somaOwnedHomeFiles(spec.homeFiles).map((path) => modifiedAt(join(substrateHome, path))));
    const present = times.filter((time): time is Date => time !== undefined);
    if (present.length === 0) continue;
    const projectedAt = new Date(Math.max(...present.map((time) => time.getTime())));
    detected.push({ substrate: spec.substrate, substrateHome, projectedAt });
  }
  return detected;
}

/**
 * The newest modification time of any file under `root` that `exclude` does
 * not name, without following symlinks. Undefined when `root` does not exist
 * or holds no such file.
 */
export async function newestModification(root: string, exclude: (path: string) => boolean = () => false): Promise<Date | undefined> {
  let entries;
  try {
    entries = await readdir(root, { withFileTypes: true });
  } catch (error) {
    if (isEnoent(error)) return undefined;
    throw error;
  }
  let newest: Date | undefined;
  for (const entry of entries) {
    const path = join(root, entry.name);
    if (!entry.isDirectory() && exclude(path)) continue;
    const time = entry.isDirectory() ? await newestModification(path, exclude) : await modifiedAt(path);
    if (time !== undefined && (newest === undefined || time > newest)) newest = time;
  }
  return newest;
}
