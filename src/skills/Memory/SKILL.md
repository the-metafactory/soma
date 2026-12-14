---
name: Memory
description: "Files-first assistant memory: durable notes (semantic/procedural), episodic session digests and action logs, one-shot topic intentions, a generated INDEX, deterministic consolidation, and a health audit. Use to remember a durable fact, recall what is known about a topic, log a session or action, save a topic reminder, run maintenance, or check memory-tree health. No LLM; every operation is a `soma memory` CLI call over markdown notes."
effort: low
version: 1.2.0
pack-id: soma-memory-v0.1.0
---

# Memory

## Ideal result

The requested memory operation is done by one `soma memory` command and its output is reported as returned; no note file is edited by hand.

Soma memory is a files-first store of markdown notes under the `memory/` tree.
Durable and episodic notes carry frontmatter (id, type, created, last_verified,
provenance, trust, source_of_truth, links, resurface_count). The CLI runs each
operation deterministically.

## Note model (what lives where)

| Type | Dir | What it holds | Trust |
|------|-----|---------------|-------|
| semantic | `memory/semantic/` | durable facts | principal or assistant |
| procedural | `memory/procedural/` | durable how-to / SOPs | principal or assistant |
| episodic | `memory/episodic/sessions,actions/` | session digests + planned-action logs | assistant |
| (generated) | `memory/INDEX.md` | the earned-inclusion index over durable notes | — |
| (archive) | `memory/archive/` | pruned episodic notes + monthly digests | — |

Trust is DERIVED from how a note was written, never set by a flag. A
`principal-correction` write needs `--principal-authority`; `import` writes are
lower trust. Episodic notes (session digests, action logs) are written at
`assistant` trust by the assistant itself. Consolidation NEVER mints or elevates
trust — it only ages or relocates existing notes.

## Guards

- The CLI owns the note schema, INDEX, and event log. If an external edit has
  already changed a note, use `soma memory reindex` as a separate repair operation.
  Audit detects notes newer than INDEX by mtime. An edit that preserves mtime can
  slip past that check.
- Automated ranger runs and headless SDK runs cannot write intentions.

## Route notes

Load only the workflow for the requested operation. Use its single `soma memory`
command and return that command's output verbatim.

| Intent | Workflow | Command |
|--------|----------|---------|
| Save a one-shot topic reminder | `Workflows/Intentions.md` | `soma memory intend` / `intentions` / `cancel-intention` |
| Save a durable fact / SOP | `Workflows/Remember.md` | `soma memory write …` |
| Retrieve what is known about X | `Workflows/Recall.md` | `soma memory recall <query>` |
| Log a session digest or an action's plan, approval, or outcome | `Workflows/Remember.md` | `soma memory digest` / `soma memory action` |
| Run maintenance (prune, digest, stale-mark, dedup) | `Workflows/Consolidate.md` | `soma memory consolidate` |
| Check memory-tree health | `Workflows/Audit.md` | `soma memory audit` |
| Browse what the memory holds (one read-only HTML page) | `Workflows/Audit.md` | `soma memory report [--out <path>]` |

Use the path-based `soma memory search` for legacy `WORK/KNOWLEDGE` line searches
and `soma algorithm` for Algorithm run recall. Route those requests and
non-memory Soma commands outside these workflows.

## Promote a run lesson

`soma memory promote` requires a verified source run, `--principal-authority`,
`--title`, `--lesson`, `--applies-when`, and at least one `--evidence` pointer.
Repeat `--evidence` for additional pointers (criterion ids, commits, paths, or URLs).
Write one claim per lesson. Validation checks the 600-character limit after
trimming and refuses a lesson equal to the run's goal. It does not count semantic
claims. Supply a specific Recall When trigger.

At most three lessons per source run can be promoted across all stores, counted
from the run's `memory.promote` provenance entries. A fourth is refused before
any promotion write. Promotion writes a lesson record under `PROMOTED/` and a
durable procedural or semantic note with the title, claim, trigger, evidence,
and a link to the source run. It writes no episode note or copied run sections.

`algorithm sync-from-isa --promote-on-complete --principal-authority` uses the
same rules and cap. Without an explicit `--lesson`, it reports no promotion,
even when the run has learning entries. The lesson never falls back to learning,
decisions, or the goal. Sync uses the run's goal as the note title, or its slug
when no goal exists. Lesson options require `--promote-on-complete` on the CLI.

## Invariants (why the audit exists)

- Notes always parse against the schema (M0).
- A durable write updates the INDEX admission ladder (M1/M3).
- Recall is READ-ONLY — it never verifies or mutates (M2).
- Consolidation is idempotent, event-logged, and never auto-merges notes (M6).
- `soma memory audit` (M7) is a smoke check, not a proof. FOUR probes gate health:
  root-integrity (every note root is a real directory, not a symlink), schema (notes
  PARSE), index-freshness (INDEX.md is at least as NEW as every durable note by
  mtime — NOT a check of INDEX contents), and home-replication (when the Soma home is
  its own git clone: no rebase/merge in progress, no detached HEAD, upstream ref
  updated within 24 h). Four more are informational drift signals.
  It exits non-zero on any gating failure, so it can gate CI; a content-correct INDEX
  is not proven — `soma memory reindex` rebuilds it.
