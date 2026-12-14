import { mkdir, readFile, realpath, rename, rm, stat, writeFile } from "node:fs/promises";
import { basename, dirname, join, relative, resolve, sep } from "node:path";
import { createPaths, invocationCwd, isFsUtilsEnoent as isEnoent, isInsidePath } from "../core/index";
import { parseTelemetryEventLine, somaMemoryEventsPath, streamEventLines } from "../events/index";
import { auditMemory, scanMemoryTree } from "./memory-audit";
import { consolidateMemory } from "./memory-consolidate";
import { memoryIndexPath } from "./memory-index";
import { NOFOLLOW_READ } from "./memory-journal";
import { renderMemoryReportPage } from "./memory-report-page";
import type { SomaMemoryNote, SomaMemoryReportOptions, SomaMemoryReportResult } from "./types";

/**
 * `soma memory report` — one self-contained, read-only HTML view of the memory
 * home. It reads the tree, the INDEX and the journal, writes only the output
 * file, and refuses an output path inside `memory/` (invariant M2).
 */

export type ReportNoteStatus = "superseded" | "quarantined" | "stale" | "active";

interface ReportNoteBase {
  id: string;
  path: string;
  frontmatter: [string, string][];
  links: string[];
  project: string | null;
  body: string;
}

export interface ReportDurableNote extends ReportNoteBase {
  type: SomaMemoryNote["type"];
  trust: SomaMemoryNote["trust"];
  status: ReportNoteStatus;
  inIndex: boolean;
  provenance: string;
  lastVerified: string;
  created: string;
  resurfaceCount: number;
  hook: string;
  sourceOfTruth: string;
  supersededBy: string[];
}

export interface ReportDigest extends ReportNoteBase {
  kind: "session" | "action";
  fallback: boolean;
  archived: boolean;
  created: string;
}

export interface MemoryReportData {
  somaHome: string;
  generatedAt: string;
  tiles: [string, string][];
  probes: { name: string; ok: boolean; gatesHealth: boolean; detail: string }[];
  months: { month: string; selfWritten: number; fallback: number; durable: number }[];
  notes: ReportDurableNote[];
  digests: ReportDigest[];
  maintenance: { consolidate: string; audit: string };
}

/** The same precedence recall's eligibility implies: a closed note first, then trust, then the stale mark. */
function noteStatus(note: SomaMemoryNote): ReportNoteStatus {
  if (note.valid_until !== null) return "superseded";
  if (note.trust === "quarantined") return "quarantined";
  if (note.review === "stale") return "stale";
  return "active";
}

function frontmatter(note: SomaMemoryNote): [string, string][] {
  return Object.entries(note)
    .filter(([key]) => key !== "body")
    .map(([key, value]) => [key, Array.isArray(value) ? `[${value.join(", ")}]` : String(value)]);
}

/** Ids listed in INDEX.md (`- <id> — …`). A missing INDEX lists nothing. */
async function indexedIds(somaHome: string): Promise<Set<string>> {
  let content: string;
  try {
    content = await readFile(memoryIndexPath(somaHome), { encoding: "utf8", flag: NOFOLLOW_READ });
  } catch (error) {
    // ELOOP: a symlinked INDEX is not trusted; the audit probe reports it.
    if (isEnoent(error) || (error as NodeJS.ErrnoException).code === "ELOOP") return new Set();
    throw error;
  }
  return new Set(Array.from(content.matchAll(/^- (\S+) — /gm), (match) => match[1]));
}

/** Closed note id → the ids that replaced it, as the journal recorded each supersede and merge. */
async function replacements(somaHome: string): Promise<Map<string, string[]>> {
  const closedBy = new Map<string, string[]>();
  for await (const line of streamEventLines(somaMemoryEventsPath(somaHome))) {
    const event = parseTelemetryEventLine(line);
    let pair: [unknown, unknown] | undefined;
    if (event?.kind === "memory.write.supersede") pair = [event.metadata?.supersededId, event.metadata?.id];
    else if (event?.kind === "memory.consolidate.merge") pair = [event.metadata?.mergedId, event.metadata?.keptId];
    if (typeof pair?.[0] !== "string" || typeof pair[1] !== "string") continue;
    closedBy.set(pair[0], [...(closedBy.get(pair[0]) ?? []), pair[1]]);
  }
  return closedBy;
}

/** Contiguous months from the first to the last write, so a quiet month shows as a gap. */
function monthlyWrites(notes: ReportDurableNote[], digests: ReportDigest[]): MemoryReportData["months"] {
  const counts = new Map<string, MemoryReportData["months"][number]>();
  const bucket = (month: string) => {
    const entry = counts.get(month) ?? { month, selfWritten: 0, fallback: 0, durable: 0 };
    counts.set(month, entry);
    return entry;
  };
  for (const digest of digests) bucket(digest.created.slice(0, 7))[digest.fallback ? "fallback" : "selfWritten"] += 1;
  for (const note of notes) bucket(note.created.slice(0, 7)).durable += 1;
  const sorted = [...counts.keys()].sort();
  if (sorted.length === 0) return [];
  const [last] = sorted.slice(-1);
  let [year, month] = sorted[0].split("-").map(Number);
  const months: MemoryReportData["months"] = [];
  for (;;) {
    const key = `${year}-${String(month).padStart(2, "0")}`;
    months.push(bucket(key));
    if (key >= last) return months;
    month = (month % 12) + 1;
    if (month === 1) year += 1;
  }
}

export async function collectMemoryReport(options: SomaMemoryReportOptions): Promise<MemoryReportData> {
  const paths = createPaths(options);
  const somaHome = paths.root();
  const now = options.now ?? new Date();

  const audit = await auditMemory({ somaHome, now });
  let consolidate: string;
  try {
    consolidate = options.format.consolidate(await consolidateMemory({ somaHome, now, dryRun: true }));
  } catch (error) {
    // The plan refuses some unhealthy trees; the report exists to show those.
    consolidate = `consolidate dry run failed: ${error instanceof Error ? error.message : String(error)}`;
  }
  const { parsed } = await scanMemoryTree(paths);
  const indexed = await indexedIds(somaHome);
  const closedBy = await replacements(somaHome);
  const archiveRoot = paths.archive();
  const actionRoots = [paths.episodic("actions"), paths.archive("episodic", "actions")];

  const notes: ReportDurableNote[] = [];
  const digests: ReportDigest[] = [];
  for (const { path, note } of parsed) {
    if (note === undefined) continue; // named by the schema probe
    const base = {
      id: note.id,
      path: relative(somaHome, path).split(sep).join("/"),
      frontmatter: frontmatter(note),
      links: note.links,
      project: note.project,
      body: note.body,
      created: note.created,
    };
    if (note.type === "episodic") {
      digests.push({
        ...base,
        kind: actionRoots.some((root) => isInsidePath(path, root)) ? "action" : "session",
        fallback: note.hook === "session-end",
        archived: isInsidePath(path, archiveRoot),
      });
      continue;
    }
    notes.push({
      ...base,
      type: note.type,
      trust: note.trust,
      status: noteStatus(note),
      inIndex: indexed.has(note.id),
      provenance: note.provenance,
      lastVerified: note.last_verified,
      resurfaceCount: note.resurface_count,
      hook: note.hook ?? "",
      sourceOfTruth: note.source_of_truth ?? "",
      supersededBy: closedBy.get(note.id) ?? [],
    });
  }

  const withStatus = (status: ReportNoteStatus) => String(notes.filter((n) => n.status === status).length);
  const sessions = digests.filter((d) => d.kind === "session");
  const fallbacks = sessions.filter((d) => d.fallback).length;
  const tiles: [string, string][] = [
    ["Active durable notes", withStatus("active")],
    ["In INDEX", String(notes.filter((n) => n.inIndex).length)],
    ["Quarantined", withStatus("quarantined")],
    ["Superseded", withStatus("superseded")],
    ["Flagged stale", withStatus("stale")],
    ["Never resurfaced", String(notes.filter((n) => n.status !== "superseded" && n.resurfaceCount === 0).length)],
    ["Session digests", String(audit.digests.sessionNotes)],
    ["Archived", String(digests.filter((d) => d.archived).length)],
    [
      "Fallback share",
      sessions.length === 0 ? "n/a" : `${Math.round((fallbacks / sessions.length) * 100)}% (${fallbacks} of ${sessions.length})`,
    ],
  ];

  return {
    somaHome,
    generatedAt: now.toISOString(),
    tiles,
    probes: audit.probes,
    months: monthlyWrites(notes, digests),
    notes,
    digests,
    maintenance: { consolidate, audit: options.format.audit(audit) },
  };
}

/**
 * Refuse an output inside the memory tree. Compared by device + inode on every
 * existing ancestor, so a symlinked or differently-cased parent cannot slip past.
 */
async function assertOutsideMemory(out: string, memoryRoot: string): Promise<void> {
  const refuse = () => new Error(`soma memory report: --out must be outside the memory tree (${memoryRoot}).`);
  const statIfPresent = (path: string) =>
    stat(path).catch((error: unknown) => {
      if (isEnoent(error)) return undefined;
      throw error;
    });
  if (isInsidePath(out, memoryRoot)) throw refuse();
  const memory = await statIfPresent(memoryRoot);
  if (memory === undefined) return;
  let probe = dirname(out);
  while ((await statIfPresent(probe)) === undefined) probe = dirname(probe);
  for (let current = await realpath(probe); ; current = dirname(current)) {
    const info = await stat(current);
    if (info.dev === memory.dev && info.ino === memory.ino) throw refuse();
    if (dirname(current) === current) return;
  }
}

export async function writeMemoryReport(options: SomaMemoryReportOptions): Promise<SomaMemoryReportResult> {
  const out = resolve(invocationCwd(), options.out ?? "soma-memory-report.html");
  await assertOutsideMemory(out, createPaths(options).memory());
  const data = await collectMemoryReport(options);

  // Owner-only, and temp + rename: the page holds every note, and a symlink at
  // `out` is replaced rather than written through.
  await mkdir(dirname(out), { recursive: true });
  const temp = join(dirname(out), `.${basename(out)}.${process.pid}.tmp`);
  try {
    await writeFile(temp, renderMemoryReportPage(data), { encoding: "utf8", flag: "wx", mode: 0o600 });
    await rename(temp, out);
  } finally {
    await rm(temp, { force: true });
  }
  return { path: out, durableNotes: data.notes.length, digests: data.digests.length };
}
