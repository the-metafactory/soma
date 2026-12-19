import { readFile } from "node:fs/promises";
import { isAbsolute, join, normalize } from "node:path";
import { isEnoent, defaultSomaHome, type SomaPathsOptions } from "../core/index";

/** Every goal sensor source type a config declaration may name. */
const GOAL_SOURCE_TYPES = ["ranger-escalations", "sqlite", "json"] as const;
/**
 * A read-only measurement source for `soma goal sense queue|rate`. `path` is
 * absolute or starts with `~/`; a relative path would resolve inside whatever
 * workspace the sensor runs from.
 */
type GoalSourceDeclaration =
  | { type: "ranger-escalations"; path: string }
  | {
    type: "sqlite";
    path: string;
    /** Returns one row with a numeric `count` column: the open queue size. */
    open_count?: string;
    /** Returns rows with a `closed_at` ISO instant: one row per closure. */
    closed_at?: string;
  }
  | { type: "json"; path: string };

export interface SomaConfig {
  /** IANA timezone for local dates; unset means the system zone, then UTC. */
  timezone?: string;
  goals?: {
    activations_dir?: string;
    /** Named sources for `soma goal sense queue|rate --source <name>`. */
    sources?: Record<string, GoalSourceDeclaration>;
  };
  /**
   * Landing maps an Errata proposal may file against (soma#903 D11): `owner/repo` to
   * that map's root node id. The registry is the router; a ripe cluster whose repo is not
   * registered is reported instead of proposed. The key and value grammar is checked where
   * the registry is read, against the `soma graph file-proposal` front-matter schema.
   */
  errata?: { landing?: Record<string, number> };
}

function isIanaTimezone(timezone: string): boolean {
  try {
    new Intl.DateTimeFormat("en", { timeZone: timezone });
    return true;
  } catch (error) {
    if (error instanceof RangeError) return false;
    throw error;
  }
}

/** Absolute or `~/`, with no `..` segment, so a declaration cannot name a path relative to a workspace. */
function isSourcePath(path: string): boolean {
  const absolute = path.startsWith("~/") ? path.slice(1) : path;
  return isAbsolute(absolute) && normalize(absolute) === absolute && !path.includes("\0");
}

/** Missing configuration uses defaults; unreadable or invalid configuration is an error. */
export async function loadSomaConfig(options: SomaPathsOptions = {}): Promise<SomaConfig> {
  const path = join(defaultSomaHome(options), "config.yaml");
  let content: string;
  try {
    content = await readFile(path, "utf8");
  } catch (error) {
    if (isEnoent(error)) return {};
    throw new Error(`Cannot read Soma config: ${path}`, { cause: error });
  }
  let raw: unknown;
  try {
    raw = Bun.YAML.parse(content) ?? {};
  } catch {
    throw new Error(`Invalid Soma config YAML: ${path}`);
  }
  const { z } = await import("zod");
  const sourcePath = z.string().refine(isSourcePath);
  const query = z.string().refine((value) => value.trim().length > 0);
  const source = z.discriminatedUnion("type", [
    z.strictObject({ type: z.literal(GOAL_SOURCE_TYPES[0]), path: sourcePath }),
    z.strictObject({ type: z.literal(GOAL_SOURCE_TYPES[1]), path: sourcePath, open_count: query.optional(), closed_at: query.optional() })
      .refine((declaration) => declaration.open_count !== undefined || declaration.closed_at !== undefined),
    z.strictObject({ type: z.literal(GOAL_SOURCE_TYPES[2]), path: sourcePath }),
  ]);
  const result = z.object({
    timezone: z.string().refine(isIanaTimezone).optional(),
    goals: z.object({
      activations_dir: z.string().refine((value) => value.trim().length > 0).optional(),
      // The preset's name keeps its meaning: queue and rate baselines and --route read it as a Ranger journal.
      sources: z.record(z.string().regex(/^[a-z0-9][a-z0-9-]{0,63}$/), source)
        .refine((sources) => !Object.hasOwn(sources, GOAL_SOURCE_TYPES[0]) || sources[GOAL_SOURCE_TYPES[0]].type === GOAL_SOURCE_TYPES[0],
          { path: [GOAL_SOURCE_TYPES[0], "type"] })
        .optional(),
    }).optional(),
    errata: z.object({
      landing: z.record(z.string().refine((value) => value.trim().length > 0), z.number().int().positive()).optional(),
    }).optional(),
  }).safeParse(raw);
  if (!result.success) {
    // Config values may be private; report field paths without their contents.
    // A declared source name can describe private work too, so it is redacted.
    const fields = result.error.issues.map((issue) => issue.path
      .map((segment, index) => index === 2 && issue.path[0] === "goals" && issue.path[1] === "sources" ? "<name>" : String(segment))
      .join(".") || "root").join(", ");
    throw new Error(`Invalid Soma config (${fields}): ${path}`);
  }
  return result.data;
}
