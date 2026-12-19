import { Database, SQLiteError } from "bun:sqlite";
import { readFileSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import type { loadSomaConfig } from "../../home/index";
import { defaultRangerJournalPath, type QueueParams } from "./goal-kinds/queue";

type SomaConfig = Awaited<ReturnType<typeof loadSomaConfig>>;
export type GoalSourceDeclarations = NonNullable<NonNullable<SomaConfig["goals"]>["sources"]>;
type GoalSourceDeclaration = GoalSourceDeclarations[string];

export const RANGER_ESCALATIONS_SOURCE = "ranger-escalations";

/** A named source with its path resolved to an absolute file. */
export type GoalSensorSource = { name: string } & GoalSourceDeclaration;

/** The preset: Ranger's journal at `path`. */
export function rangerEscalationsSource(path: string): GoalSensorSource {
  return { name: RANGER_ESCALATIONS_SOURCE, type: "ranger-escalations", path };
}

/**
 * undefined: the name is neither the preset nor declared under `goals.sources`.
 * A declaration named `ranger-escalations` replaces the preset's journal path.
 */
export function resolveGoalSensorSource(
  name: string,
  options: { homeDir?: string; sources?: GoalSourceDeclarations },
): GoalSensorSource | undefined {
  const declared = options.sources !== undefined && Object.hasOwn(options.sources, name) ? options.sources[name] : undefined;
  if (declared === undefined) {
    return name === RANGER_ESCALATIONS_SOURCE ? rangerEscalationsSource(defaultRangerJournalPath(options.homeDir)) : undefined;
  }
  const path = declared.path.startsWith("~/") ? join(options.homeDir ?? homedir(), declared.path.slice(2)) : declared.path;
  return { ...declared, name, path };
}

/** A refusal before any read: the source has no query for this sensor. */
export function unsupportedSourceReason(source: GoalSensorSource, sensor: "queue" | "rate"): string | undefined {
  if (source.type !== "sqlite") return undefined;
  if (sensor === "queue" && source.open_count === undefined) return "source declares no open_count query";
  if (sensor === "rate" && source.closed_at === undefined) return "source declares no closed_at query";
  return undefined;
}

/** What a source counts, for the sensor's one-line report. A declared name never reaches output: it can describe private work. */
export function sourceItems(source: GoalSensorSource, route: QueueParams["route"]): string {
  return source.type === "ranger-escalations" ? `${route} escalations` : "source items";
}

/** The redacted noun for a failed read: the path itself never reaches output. */
export function sourceLabel(source: GoalSensorSource): string {
  return source.type === "ranger-escalations" ? "journal" : "source";
}

export interface GoalSourceItem { status: string; closed_at?: string }

/** Parse failures stay structural: a JSON error can quote the file's private contents. */
export function readJsonSourceItems(path: string): GoalSourceItem[] {
  const text = readFileSync(path, "utf8");
  let raw: unknown;
  try {
    raw = JSON.parse(text);
  } catch (error) {
    // Only the structural message reaches output; the cause stays for debugging.
    throw new Error("source is not valid JSON", { cause: error });
  }
  if (!Array.isArray(raw)) throw new Error("source is not a JSON array");
  return raw.map((item: unknown) => {
    if (typeof item !== "object" || item === null) throw new Error("source item is not an object");
    const { status, closed_at: closedAt } = item as Record<string, unknown>;
    if (typeof status !== "string") throw new Error("source item has no string status");
    if (closedAt !== undefined && closedAt !== null && typeof closedAt !== "string") {
      throw new Error("source item closed_at is not a string");
    }
    return { status, ...(typeof closedAt === "string" ? { closed_at: closedAt } : {}) };
  });
}

/**
 * The reason a failed read reports. A declared SQLite source reports only the error code:
 * SQLite's message quotes the query's own table and column names, which can describe private work.
 */
export function sourceReadFailureReason(failure: unknown, source: GoalSensorSource): string {
  if (source.type === "sqlite" && failure instanceof SQLiteError) return `query failed (${failure.code ?? "SQLITE_ERROR"})`;
  const reason = failure instanceof Error ? failure.message : String(failure);
  return reason.replaceAll(source.path, `<${sourceLabel(source)}>`);
}

/** Read-only and never created: a missing file is a failed read, not an empty source. */
export function openReadOnlySource(path: string): Database {
  return new Database(path, { readonly: true, create: false, strict: true });
}

/** A zone-less timestamp would be read in the machine's zone, so the same data could measure differently per host. */
const EXPLICIT_OFFSET = /(?:Z|[+-]\d{2}:?\d{2})$/i;

/** Compare instants, not ISO strings: offsets need not match UTC spelling. */
export function closedInWindow(closedAt: unknown, start: Date, end: Date): boolean {
  const instant = typeof closedAt === "string" && EXPLICIT_OFFSET.test(closedAt) ? Date.parse(closedAt) : Number.NaN;
  if (!Number.isFinite(instant)) throw new Error("closed_at is not an ISO instant");
  return instant >= start.getTime() && instant <= end.getTime();
}
