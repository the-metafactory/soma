import { lstat } from "node:fs/promises";
import { dirname, join, relative } from "node:path";
import { defaultSomaHome, isEnoent, type SomaPathsOptions } from "../core/index";
import { detectProjectedSubstrates, listFilesUnder, newestModification, type ProjectedSubstrate } from "../flows/onboarding/index";
import { listSomaWorkRegistryEntries } from "../home/index";
import { SHIPPED_SUBSTRATES } from "../policy/types";
import { getActiveVsa, readVsa } from "../vsa/index";
import { readOption } from "./parse-utils";

export const STATUS_COMMAND_HELP = {
  usage: "Usage: soma status [--home-dir <dir>] [--soma-home <dir>]",
};

const RECENT_SESSION_MS = 24 * 60 * 60 * 1000;

/** The Soma home sources every projection is built from. */
const PROJECTION_SOURCE_DIRS = ["profile", "policy", "skills"] as const;

export interface ParsedStatusArgs {
  command: "status";
  options: SomaPathsOptions;
}

export function parseStatusArgs(args: string[]): ParsedStatusArgs {
  const [command, ...rest] = args;
  if (command !== "status") throw new Error(STATUS_COMMAND_HELP.usage);
  const options: SomaPathsOptions = {};
  for (let index = 0; index < rest.length; index += 1) {
    const arg = rest[index];
    if (arg !== "--home-dir" && arg !== "--soma-home") throw new Error(`Unknown option: ${arg}\n${STATUS_COMMAND_HELP.usage}`);
    options[arg === "--home-dir" ? "homeDir" : "somaHome"] = readOption(rest, index, arg);
    index += 1;
  }
  return { command: "status", options };
}

/**
 * Every install rewrites the skills bundled in this checkout (`src/skills`)
 * into the Soma home, so their copies are install output, not a principal's
 * source edit: counting them would mark every projection but the newest stale.
 */
async function isBundledSkillCopy(skillsRoot: string): Promise<(path: string) => boolean> {
  const bundled = await listFilesUnder(join(import.meta.dir, "..", "skills"));
  const bundledDirs = new Set<string>();
  for (const file of bundled) {
    for (let dir = dirname(file); dir !== "." && !bundledDirs.has(dir); dir = dirname(dir)) bundledDirs.add(dir);
  }
  return (path) => {
    const relativePath = relative(skillsRoot, path);
    return bundled.has(relativePath) || bundledDirs.has(relativePath);
  };
}

async function somaHomeModifiedAt(somaHome: string): Promise<Date | undefined> {
  try {
    return (await lstat(somaHome)).mtime;
  } catch (error) {
    if (isEnoent(error)) return undefined;
    throw error;
  }
}

/**
 * A missing source root dates from the Soma home's own modification time:
 * removing the root moves that time, so deleting a whole source directory
 * after a projection still marks the projection stale.
 */
async function newestSourceChange(somaHome: string): Promise<Date | undefined> {
  const times = await Promise.all(PROJECTION_SOURCE_DIRS.map(async (dir) => {
    const root = join(somaHome, dir);
    const newest = await newestModification(root, dir === "skills" ? await isBundledSkillCopy(root) : undefined);
    return newest ?? somaHomeModifiedAt(somaHome);
  }));
  return times.reduce<Date | undefined>((newest, time) => (time !== undefined && (newest === undefined || time > newest) ? time : newest), undefined);
}

function substrateLine(projection: ProjectedSubstrate, sourcesChanged: Date | undefined): string {
  if (projection.error !== undefined) {
    return `- ${projection.substrate}: unreadable at ${projection.substrateHome}: ${projection.error.message}`;
  }
  const stale = sourcesChanged !== undefined && sourcesChanged > projection.projectedAt;
  const refresh = (SHIPPED_SUBSTRATES as readonly string[]).includes(projection.substrate)
    ? "soma reproject --all"
    : `soma install ${projection.substrate} --apply`;
  const state = stale ? `stale: sources changed since; run ${refresh}` : "current";
  return `- ${projection.substrate}: projected ${projection.projectedAt.toISOString()} at ${projection.substrateHome} (${state})`;
}

async function activeVsaLine(options: SomaPathsOptions): Promise<string> {
  const active = await getActiveVsa(options);
  if (active?.activeSlug == null) return "active VSA: none";
  try {
    const { frontmatter } = await readVsa(active.activeSlug, options);
    return `active VSA: ${active.activeSlug} (phase ${frontmatter.phase}, progress ${frontmatter.progress})`;
  } catch (error) {
    if (isEnoent(error)) return `active VSA: ${active.activeSlug} (file missing)`;
    throw error;
  }
}

export async function runStatusCli(parsed: ParsedStatusArgs, { now = () => new Date() }: { now?: () => Date } = {}): Promise<string> {
  const { options } = parsed;
  const somaHome = defaultSomaHome(options);
  const [projections, sourcesChanged, vsa, sessions] = await Promise.all([
    detectProjectedSubstrates({ homeDir: options.homeDir }),
    newestSourceChange(somaHome),
    activeVsaLine(options),
    listSomaWorkRegistryEntries(options),
  ]);
  const open = sessions.filter((session) => session.phase !== "complete");
  // A session that never reaches `complete` stays open forever; the recent count is the live one.
  const since = new Date(now().getTime() - RECENT_SESSION_MS).toISOString();
  const recent = open.filter((session) => session.updatedAt >= since).length;
  return [
    "soma status",
    `somaHome: ${somaHome}`,
    `sources changed: ${sourcesChanged?.toISOString() ?? "never"} (${PROJECTION_SOURCE_DIRS.join(", ")})`,
    ...(projections.length === 0
      ? ["substrates: none projected (run soma install <substrate> --apply)"]
      : ["substrates:", ...projections.map((projection) => substrateLine(projection, sourcesChanged))]),
    vsa,
    `work registry: ${String(recent)} active (open, updated in the last 24h), ${String(open.length)} open, ${String(sessions.length)} total`,
  ].join("\n");
}
