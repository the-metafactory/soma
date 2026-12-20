import { lstat, open, realpath } from "node:fs/promises";
import { isAbsolute, join, relative, sep } from "node:path";
import { createPaths, runBoundedConcurrent } from "../core/index";
import { collectDurableNotes, isUnreadableNoteFailure } from "./memory-write";
import type { ScannedNote } from "./memory-write";
import { listMemoryNotes } from "./memory-fs";
import { NOFOLLOW_READ } from "./memory-journal";
import { memoryTerms } from "./memory-terms";
// Aliased: `toRecalledNote` below binds a local `ageDays` (the field name on
// SomaMemoryRecalledNote), so the imported function keeps a distinct name.
import { noteDateMs, ageDays as ageDaysSince } from "./memory-corpus";
import { appendSomaMemoryEvent } from "../events/index";
import type {
  SomaMemoryLegacyMatch,
  SomaMemoryNote,
  SomaMemoryRecallOptions,
  SomaMemoryRecalledNote,
  SomaMemoryRecallResult,
} from "./types";

/**
 * Memory recall (subsystem M2). Plan v2 §M2 — the read side that closes the loop
 * M1's verify feeds. Note-aware retrieval over the durable corpus
 * (`memory/semantic/` + `memory/procedural/`), reusing M1's `collectDurableNotes`
 * corpus reader:
 *
 * - **Term scoring** — the query is split into 3+char tokens; a note scores by the
 *   number of DISTINCT query terms present in its searchable surface (body + id +
 *   hook + project + source_of_truth). Ties break on total term frequency, then
 *   recency (`last_verified`), then id, so output is fully deterministic.
 * - **Whole-file retrieval** — a match returns the complete parsed note, not a
 *   line snippet (design §: summaries are the cognition unit, not atomic facts).
 * - **limit 3** — the primary term-matched set is capped (default 3); 1-hop link
 *   pulls are additional context beyond that cap.
 * - **1-hop links** — each primary match's `links` are followed exactly one hop;
 *   a linked note that is active and not already a match is appended as context.
 * - **Superseded excluded** — only ACTIVE notes (`valid_until === null`) are
 *   eligible, as matches AND as link targets. A superseded (or missing) link
 *   target is surfaced in `unresolvedLinks`, never silently dropped.
 * - **Verification banner** — every returned note carries a one-line banner whose
 *   age derives from the injected `now`; quarantined notes carry an explicit
 *   untrusted-content warning.
 * - **Legacy opt-in** — `includeLegacy` also scores the pre-note markdown under
 *   `memory/WORK`, `memory/KNOWLEDGE` and `memory/LEARNING` and returns it in a
 *   separate `legacy` list after the governed notes, never mixed into `matches`.
 *
 * Non-mutating: recall touches NO note frontmatter. Bumping a note's
 * `last_verified`/`resurface_count` is the separate, authority-gated `verify` act
 * (M1) — recall deliberately does not confer freshness by being read (that would
 * let a mere read keep a note artificially alive in the M3 index). #425 adds
 * exactly ONE observability side effect on top of that unchanged purity
 * invariant: every call appends a single `memory.recall` journal event (query
 * terms, returned note ids, result count, unresolved-link count) — nothing is
 * mutated, and what recall RETURNS is unchanged; only that the call is now
 * observed. The event is appended for the empty-terms early-return path too, so
 * an empty recall still contributes to the empty-recall-rate metric
 * (`memory-audit.ts`'s `retrieval-quality` probe reads this journal).
 */

const DEFAULT_LIMIT = 3;

/**
 * The lowercased text a note is scored against. The id is de-slugged (dashes →
 * spaces) so a hyphenated id matches its constituent query words. `hook` (the
 * recall-trigger phrase) and `project`/`source_of_truth` are high-signal recall
 * surfaces and count toward matching.
 */
function searchableText(note: SomaMemoryNote): string {
  return [
    note.body,
    note.id.replace(/-/g, " "),
    note.hook ?? "",
    note.project ?? "",
    note.source_of_truth ?? "",
  ]
    .join("\n")
    .toLowerCase();
}

/** Non-overlapping occurrence count of `needle` in `haystack` (both lowercased). */
function countOccurrences(haystack: string, needle: string): number {
  if (needle === "") return 0;
  let count = 0;
  let from = 0;
  for (;;) {
    const at = haystack.indexOf(needle, from);
    if (at === -1) return count;
    count += 1;
    from = at + needle.length;
  }
}

interface NoteScore {
  /** Distinct query terms present in the note. */
  matched: number;
  /** Total term occurrences across the searchable text — the frequency tiebreak. */
  freq: number;
}

function scoreNote(note: SomaMemoryNote, terms: string[]): NoteScore {
  return scoreText(searchableText(note), terms);
}

/** Score lowercased `text` against `terms`: distinct terms present, and their total occurrences. */
function scoreText(text: string, terms: string[]): NoteScore {
  let matched = 0;
  let freq = 0;
  for (const term of terms) {
    const occurrences = countOccurrences(text, term);
    if (occurrences > 0) {
      matched += 1;
      freq += occurrences;
    }
  }
  return { matched, freq };
}

/**
 * The read-time verification banner. Age derives from the injected `now`;
 * quarantined notes lead with an explicit untrusted-content warning so a reader
 * never mistakes imported/tool content for vouched fact.
 */
function verificationBanner(note: SomaMemoryNote, ageDays: number): string {
  const target = note.source_of_truth ?? "no recorded source";
  const base = `${ageDays}d old · ${note.trust} · ${note.provenance} · verify against ${target}`;
  return note.trust === "quarantined" ? `⚠ QUARANTINED (untrusted) · ${base}` : `⚠ ${base}`;
}

function toRecalledNote(
  scanned: ScannedNote,
  score: number,
  via: "match" | "link",
  linkedFrom: string | null,
  now: Date,
): SomaMemoryRecalledNote {
  const { note, path } = scanned;
  const ageDays = ageDaysSince(note.last_verified, now);
  return {
    id: note.id,
    type: note.type,
    path,
    score,
    via,
    linkedFrom,
    ageDays,
    quarantined: note.trust === "quarantined",
    banner: verificationBanner(note, ageDays),
    note,
  };
}

/**
 * The pre-note category dirs under `memory/` that `--include-legacy` reads.
 * Their markdown predates the governed note schema: no trust tier, no
 * verification date, no provenance.
 */
const LEGACY_RECALL_DIRS = ["WORK", "KNOWLEDGE", "LEARNING"] as const;
const LEGACY_READ_CONCURRENCY = 16;

interface LegacyScan {
  matches: SomaMemoryLegacyMatch[];
  unreadable: string[];
}

/**
 * Read a legacy file without following a final-component symlink; returns its
 * text and mtime. `O_NOFOLLOW` guards only the leaf, so the opened inode must
 * also be the file at `expectedReal`, its canonical path inside the memory
 * root: an ancestor swapped for a symlink after the walk resolves elsewhere and
 * is refused as unreadable (ELOOP).
 *
 * Accepted residual (principal decision D4, 2026-12-19): `realpath` and
 * `lstat` each resolve the ancestors again, so an attacker who can swap an
 * ancestor directory three times, in step with open, realpath and lstat, can
 * still get an outside inode accepted. Closing that needs descriptor-relative
 * no-follow opens (`openat`) from a pinned root, which Bun does not offer. The
 * same residual is accepted for `readSourceNoFollow` in memory-backfill.ts.
 */
async function readLegacyFile(path: string, expectedReal: string): Promise<{ content: string; mtimeMs: number }> {
  const handle = await open(path, NOFOLLOW_READ);
  try {
    const stats = await handle.stat();
    const real = await realpath(path);
    const pinned = await lstat(real);
    if (real !== expectedReal || pinned.dev !== stats.dev || pinned.ino !== stats.ino) {
      throw Object.assign(new Error(`legacy file ${path} resolves outside the memory root`), { code: "ELOOP" });
    }
    return { content: await handle.readFile("utf8"), mtimeMs: stats.mtimeMs };
  } finally {
    await handle.close();
  }
}

/**
 * Score the legacy markdown under {@link LEGACY_RECALL_DIRS} against `terms`.
 * Skipped: symlinks (never followed), the promotion-owned `PROMOTED/` subtree
 * directly under each dir (each file there already has a principal note), and
 * any file that some note names as its `source_of_truth` (backfill imported it,
 * so the note, closed or not, stands for it). A file that vanishes or cannot be
 * read is reported in `unreadable`; any other fault propagates.
 */
async function recallLegacy(
  somaHome: string,
  terms: string[],
  limit: number,
  now: Date,
  notes: ScannedNote[],
): Promise<LegacyScan> {
  const memoryRoot = createPaths(somaHome).memory();
  const represented = new Set<string>();
  for (const { note } of notes) {
    if (note.source_of_truth !== null && isAbsolute(note.source_of_truth)) represented.add(note.source_of_truth);
  }

  const candidates: { path: string; relativePath: string }[] = [];
  for (const dir of LEGACY_RECALL_DIRS) {
    const paths = await listMemoryNotes(join(memoryRoot, dir), {
      recursive: true,
      onSymlink: "skip",
      include: ({ name, depth, isDirectory }) => !(isDirectory && depth === 0 && name === "PROMOTED"),
    });
    for (const path of paths) candidates.push({ path, relativePath: relative(memoryRoot, path).split(sep).join("/") });
  }

  const unreadable: string[] = [];
  const realRoot = candidates.length > 0 ? await realpath(memoryRoot) : memoryRoot;
  // A source recorded through another spelling of the root (macOS /tmp vs
  // /private/tmp) still names the same file, so compare canonical paths too.
  if (candidates.length > 0 && represented.size > 0) {
    const canonical = await runBoundedConcurrent(
      [...represented],
      async (path) => {
        try {
          return await realpath(path);
        } catch (error) {
          // A source that is gone or unreadable is compared as recorded.
          if (isUnreadableNoteFailure(error) || (error instanceof Error && "code" in error && error.code === "ENOTDIR")) return path;
          throw error;
        }
      },
      LEGACY_READ_CONCURRENCY,
    );
    for (const path of canonical) represented.add(path);
  }
  const files = candidates.filter(
    (file) => !represented.has(file.path) && !represented.has(join(realRoot, ...file.relativePath.split("/"))),
  );
  const scored = await runBoundedConcurrent(
    files,
    async (file) => {
      let read;
      try {
        read = await readLegacyFile(file.path, join(realRoot, ...file.relativePath.split("/")));
      } catch (error) {
        if (!isUnreadableNoteFailure(error)) throw error;
        unreadable.push(file.path);
        return undefined;
      }
      const text = `${read.content}\n${file.relativePath.replace(/[-_/]/g, " ")}`.toLowerCase();
      const score = scoreText(text, terms);
      if (score.matched === 0) return undefined;
      return { ...file, ...score, content: read.content, mtimeMs: read.mtimeMs };
    },
    LEGACY_READ_CONCURRENCY,
  );

  const matches = scored
    .filter((entry) => entry !== undefined)
    .sort((a, b) => b.matched - a.matched || b.freq - a.freq || a.relativePath.localeCompare(b.relativePath))
    .slice(0, limit)
    .map((entry) => ({
      path: entry.path,
      relativePath: entry.relativePath,
      score: entry.matched,
      ageDays: ageDaysSince(new Date(entry.mtimeMs).toISOString().slice(0, 10), now),
      body: entry.content,
    }));
  return { matches, unreadable: unreadable.sort() };
}

/**
 * Append the ONE `memory.recall` journal event #425 adds — query terms, returned
 * note ids (both term-matched AND their 1-hop link pulls, i.e. every id in
 * `result.matches`), result count, and unresolved-link count. Called for every
 * `recallMemory` return path (including the empty-terms early return), so an
 * empty recall still contributes to the empty-recall-rate metric. This is the
 * ONLY new side effect — it appends, it does not mutate any note.
 */
async function appendRecallEvent(
  somaHome: string,
  options: SomaMemoryRecallOptions,
  now: Date,
  result: SomaMemoryRecallResult,
): Promise<void> {
  const noteIds = result.matches.map((m) => m.id);
  await appendSomaMemoryEvent(somaHome, {
    timestamp: now.toISOString(),
    substrate: options.substrate ?? "custom",
    kind: "memory.recall",
    summary: `Recalled ${noteIds.length} note(s) for "${result.query}"`,
    metadata: {
      query: result.query,
      terms: result.terms,
      noteIds,
      resultCount: noteIds.length,
      unresolvedLinksCount: result.unresolvedLinks.length,
      // Legacy files are not notes, so they never enter noteIds or resultCount.
      ...(result.legacy !== undefined ? { legacyCount: result.legacy.length } : {}),
    },
  });
}

/**
 * Recall active durable notes for `query`. See the module docstring for the full
 * contract (term scoring, whole-file, limit 3, 1-hop links, superseded-exclusion,
 * verification banner, and the `memory.recall` event #425 appends). Deterministic
 * and non-mutating (see module docstring for the recall-purity invariant).
 */
export async function recallMemory(options: SomaMemoryRecallOptions): Promise<SomaMemoryRecallResult> {
  const somaHome = createPaths(options).root();
  const now = options.now ?? new Date();
  const limit = options.limit ?? DEFAULT_LIMIT;
  // Validate at the API boundary, not just in the CLI parser — a direct SDK
  // caller (`recallMemory({ query, limit: 0 })`, NaN, negative, fractional) must
  // not silently get an empty or truncated result from `scored.slice(0, limit)`.
  if (!Number.isInteger(limit) || limit < 1) {
    throw new Error(`recall limit must be a positive integer (got ${String(options.limit)}).`);
  }
  const terms = memoryTerms(options.query);

  const { notes, unreadable } = await collectDurableNotes(somaHome);
  // Only ACTIVE notes are eligible — as matches and as link targets. A superseded
  // note is a closed replacement, not a recall result.
  const active = notes.filter((scanned) => scanned.note.valid_until === null);

  if (terms.length === 0) {
    const emptyResult: SomaMemoryRecallResult = {
      query: options.query,
      somaHome,
      terms,
      matches: [],
      unresolvedLinks: [],
      unreadable,
      ...(options.includeLegacy === true ? { legacy: [] } : {}),
    };
    await appendRecallEvent(somaHome, options, now, emptyResult);
    return emptyResult;
  }

  // Score, keep only notes matching at least one term, and rank deterministically:
  // distinct terms desc → frequency desc → recency (last_verified) desc → id asc.
  // Only the notes matching ≥1 term reach the sort. A full sort (O(m log m)) is
  // kept over a bounded top-k heap because the heap would have to replicate this
  // exact 4-key tiebreak to stay deterministic — added surface for no correctness
  // gain. If a large corpus makes this sort a measured hot spot, the top-k is the
  // localized optimization.
  const scored = active
    .map((scanned) => ({ scanned, ...scoreNote(scanned.note, terms) }))
    .filter((entry) => entry.matched > 0)
    .sort(
      (a, b) =>
        b.matched - a.matched ||
        b.freq - a.freq ||
        noteDateMs(b.scanned.note.last_verified) - noteDateMs(a.scanned.note.last_verified) ||
        a.scanned.note.id.localeCompare(b.scanned.note.id),
    );

  const primary = scored.slice(0, limit);
  const primaryIds = new Set(primary.map((entry) => entry.scanned.note.id));

  const matches: SomaMemoryRecalledNote[] = primary.map((entry) =>
    toRecalledNote(entry.scanned, entry.matched, "match", null, now),
  );

  // 1-hop link expansion: follow each match's `links` exactly one hop. A target is
  // included once (first linker wins), only if it is an active note that is not
  // already a primary match. Missing or superseded targets surface as unresolved.
  const activeById = new Map(active.map((scanned) => [scanned.note.id, scanned] as const));
  const seenLinks = new Set<string>();
  // O(1) membership for de-dup; the array preserves link-encounter order for output.
  const unresolvedSeen = new Set<string>();
  const unresolvedLinks: string[] = [];
  for (const entry of primary) {
    for (const linkId of entry.scanned.note.links) {
      if (primaryIds.has(linkId) || seenLinks.has(linkId)) continue;
      const target = activeById.get(linkId);
      if (target === undefined) {
        // Not active (missing OR superseded) — record once, in link-encounter order.
        if (!unresolvedSeen.has(linkId)) {
          unresolvedSeen.add(linkId);
          unresolvedLinks.push(linkId);
        }
        continue;
      }
      seenLinks.add(linkId);
      matches.push(toRecalledNote(target, 0, "link", entry.scanned.note.id, now));
    }
  }

  const result: SomaMemoryRecallResult = { query: options.query, somaHome, terms, matches, unresolvedLinks, unreadable };
  if (options.includeLegacy === true) {
    const legacy = await recallLegacy(somaHome, terms, limit, now, notes);
    result.legacy = legacy.matches;
    result.unreadable = [...unreadable, ...legacy.unreadable];
  }
  await appendRecallEvent(somaHome, options, now, result);
  return result;
}
