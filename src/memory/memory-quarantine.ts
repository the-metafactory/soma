/**
 * Quarantine triage: the principal's way to review backfilled notes and either
 * promote or retire them.
 *
 * `soma memory backfill` imports legacy markdown at `quarantined` trust, and
 * nothing short of a fresh principal-authored write lifts a note out of it:
 * `verify` only bumps freshness, and the INDEX admission filter excludes
 * quarantined notes unconditionally. Before this module, promoting one meant
 * hand-running `soma memory write --supersede` with every field retyped.
 *
 * - **list** ranks the active quarantined notes by how often recall returned
 *   them (the `memory.recall` journal), then by `last_verified`, then by id.
 *   Read-only.
 * - **approve** supersedes the quarantined note with a principal-trust copy
 *   through `writeMemoryNote` (mode `supersede`, trigger `principal-correction`).
 *   The write path's own governance demands `principalAuthority`, journals one
 *   `memory.write.supersede` event, and rolls both files back on failure. The
 *   INDEX is rebuilt afterwards so the new note is admitted at once.
 * - **archive** closes the quarantined note (`valid_until` = today) with no
 *   replacement, through the same atomic write + event primitive, and journals
 *   a `memory.quarantine.archive` event. Invalidate, never delete: the file
 *   stays, so backfill's manifest still sees it and never re-imports it.
 *
 * approve and archive refuse any note that is not active and quarantined, so
 * neither can touch an assistant- or principal-trust note.
 */
import { createPaths } from "../core/index";
import { rebuildMemoryIndex } from "./memory-index";
import { computeNoteRetrievalCounts } from "./memory-journal";
import { MemoryNoteError, NOTE_ID_MAX_LEN } from "./memory-note";
import { collectDurableNotes, loadNoteById, resolveMutationGovernance, writeMemoryNote, writeNotesAtomically, type LoadedNote } from "./memory-write";
import { noteDateMs } from "./memory-corpus";
import type {
  SomaMemoryQuarantineApproveOptions,
  SomaMemoryQuarantineApproveResult,
  SomaMemoryQuarantineArchiveOptions,
  SomaMemoryQuarantineArchiveResult,
  SomaMemoryQuarantinedNote,
  SomaMemoryQuarantineListOptions,
  SomaMemoryQuarantineListResult,
} from "./types";

const DEFAULT_LIST_LIMIT = 20;
const APPROVED_ID_SUFFIX = "-approved";

/** List active quarantined notes, most-recalled first. */
export async function listQuarantinedNotes(options: SomaMemoryQuarantineListOptions = {}): Promise<SomaMemoryQuarantineListResult> {
  const limit = options.limit ?? DEFAULT_LIST_LIMIT;
  if (!Number.isInteger(limit) || limit < 1) {
    throw new Error(`quarantine list limit must be a positive integer (got ${String(options.limit)}).`);
  }
  const somaHome = createPaths(options).root();
  const { notes, unreadable } = await collectDurableNotes(somaHome);
  const quarantined = notes.filter((scanned) => scanned.note.trust === "quarantined" && scanned.note.valid_until === null);
  const counts = quarantined.length > 0 ? await computeNoteRetrievalCounts(somaHome) : new Map<string, { recalled: number }>();

  const ranked: SomaMemoryQuarantinedNote[] = quarantined
    .map(({ note, path }) => ({
      id: note.id,
      type: note.type,
      path,
      recalled: counts.get(note.id)?.recalled ?? 0,
      lastVerified: note.last_verified,
      sourceOfTruth: note.source_of_truth,
      hook: note.hook ?? null,
    }))
    .sort(
      (a, b) =>
        b.recalled - a.recalled ||
        noteDateMs(b.lastVerified) - noteDateMs(a.lastVerified) ||
        a.id.localeCompare(b.id),
    );

  return { somaHome, total: ranked.length, notes: ranked.slice(0, limit), unreadable };
}

/** The default replacement id: `<id>-approved`, trimmed so the whole id stays within the id length cap. */
export function defaultApprovedNoteId(id: string): string {
  const base = id.slice(0, NOTE_ID_MAX_LEN - APPROVED_ID_SUFFIX.length).replace(/-+$/g, "");
  return `${base}${APPROVED_ID_SUFFIX}`;
}

/** Load `id` and refuse unless it is an active quarantined note. */
async function loadActiveQuarantined(somaHome: string, id: string, act: string): Promise<LoadedNote> {
  const loaded = await loadNoteById(somaHome, id);
  if (loaded.note.trust !== "quarantined") {
    throw new MemoryNoteError(`Cannot ${act} note ${id}: its trust is ${loaded.note.trust}, not quarantined.`, "id");
  }
  if (loaded.note.valid_until !== null) {
    throw new MemoryNoteError(`Cannot ${act} note ${id}: it is already closed (valid_until ${loaded.note.valid_until}).`, "id");
  }
  return loaded;
}

/**
 * Supersede a quarantined note with a principal-trust replacement. The
 * replacement keeps the note's type, project, source of truth, links and recall
 * trigger; its body is `options.body` when given, else the quarantined body.
 */
export async function approveQuarantinedNote(options: SomaMemoryQuarantineApproveOptions): Promise<SomaMemoryQuarantineApproveResult> {
  if (options.principalAuthority !== true) {
    throw new MemoryNoteError(
      `Approving a quarantined note mints a principal-trust note and requires --principal-authority.`,
      "principalAuthority",
    );
  }
  const somaHome = createPaths(options).root();
  const { note, type } = await loadActiveQuarantined(somaHome, options.id, "approve");

  const write = await writeMemoryNote({
    somaHome,
    substrate: options.substrate,
    now: options.now,
    mode: "supersede",
    trigger: "principal-correction",
    principalAuthority: true,
    targetId: note.id,
    id: options.newId ?? defaultApprovedNoteId(note.id),
    type,
    body: options.body ?? note.body,
    project: note.project,
    sourceOfTruth: note.source_of_truth,
    links: note.links,
    ...(note.hook !== undefined ? { hook: note.hook } : {}),
  });
  const index = await rebuildMemoryIndex({ somaHome });
  return { write, index };
}

/** Close a quarantined note without a replacement. The file stays; recall and the INDEX stop seeing it. */
export async function archiveQuarantinedNote(options: SomaMemoryQuarantineArchiveOptions): Promise<SomaMemoryQuarantineArchiveResult> {
  const somaHome = createPaths(options).root();
  const now = options.now ?? new Date();
  const { path, type, note, raw } = await loadActiveQuarantined(somaHome, options.id, "archive");
  // No incoming content, so this resolves the VERIFY shape: only the target's
  // own tier authority applies, and quarantined needs none.
  const governance = resolveMutationGovernance(undefined, note, {});
  const closed = { ...note, valid_until: now.toISOString().slice(0, 10) };
  const event = await writeNotesAtomically(
    somaHome,
    now,
    options.substrate,
    "memory.quarantine.archive",
    [{ path, flag: "w", note: closed, priorRaw: raw }],
    {
      summary: `Archived quarantined memory note ${note.id} (${type}); closed ${closed.valid_until}`,
      artifactPaths: [path],
      metadata: { id: note.id, type, ...governance.eventMeta },
    },
  );
  await rebuildMemoryIndex({ somaHome });
  return { somaHome, path, note: closed, event };
}
