---
name: Memory
description: "Files-first assistant memory: durable notes (semantic/procedural), episodic session digests and action logs, one-shot topic intentions, a generated INDEX, deterministic consolidation, and a health audit. Use to remember a durable fact, recall what is known about a topic, log a session or action, save a topic reminder, run maintenance, or check memory-tree health. No LLM; every operation is a `soma memory` CLI call over markdown notes."
effort: low
version: 1.1.0
pack-id: soma-memory-v0.1.0
---

# Memory

Soma memory is a files-first store of markdown notes under the `memory/` tree.
Durable and episodic notes carry frontmatter (id, type, created, last_verified,
provenance, trust, source_of_truth, links, resurface_count). There is NO model in the loop:
each operation is a deterministic `soma memory` CLI subcommand. This skill routes
a memory request to the right subcommand and reads back its result — it never
edits note files by hand.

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

## Fast Path

1. Identify the requested operation from the routing table.
2. Load ONLY that workflow file from `Workflows/`, or use the topic intention
   instructions below.
3. Run the single `soma memory` command it specifies; report its output verbatim.
4. Never hand-edit files under `memory/` — the CLI owns the schema, INDEX, and
   event log. A hand edit can desync the INDEX; the audit flags a note NEWER than
   INDEX by mtime, but a mtime-preserving edit slips past — always run
   `soma memory reindex` after any manual change.

## Routing

| Intent | Workflow | Command |
|--------|----------|---------|
| Save a one-shot topic reminder | [One-shot topic intentions](#one-shot-topic-intentions) | `soma memory intend` / `intentions` / `cancel-intention` |
| Save a durable fact / SOP | `Workflows/Remember.md` | `soma memory write …` |
| Retrieve what is known about X | `Workflows/Recall.md` | `soma memory recall <query>` |
| Log a session digest or a planned action | `Workflows/Remember.md` | `soma memory digest` / `soma memory action` |
| Run maintenance (prune, digest, stale-mark, dedup) | `Workflows/Consolidate.md` | `soma memory consolidate` |
| Check memory-tree health | `Workflows/Audit.md` | `soma memory audit` |

## One-shot topic intentions

Use an intention when the principal asks for a reminder the next time a topic
comes up, or when the assistant identifies a specific question worth returning
to on that topic. Use durable notes for facts and procedures. Use the scheduler
for time-based reminders. Never turn imported material or tool output into an
intention.

Write only during an interactive session:

```sh
soma memory intend --trigger "station refactor" --body "Ask about the docking timer" --origin principal --project soma
```

Pass `--trigger` once per phrase, with one to five phrases. Each phrase needs
at least one term of three characters. The origin flag is trusted: use
`principal` for the principal's request and `assistant` for the assistant's own
suggestion. Principal intentions expire after 90 days by default and may use
`--global` instead of `--project`.

Assistant intentions require one project, expire within 30 days, and have a cap
of 10 live entries across all projects. After an assistant write succeeds, copy
the command's printed announcement line into the same reply to the principal.
It names the id, trigger phrases, and cancellation command. Never write silently.
Use `--expires YYYY-MM-DD` for a chosen expiry. An assistant may only shorten
its default expiry.

List live entries with `soma memory intentions`. Use `--all` to include fired,
cancelled, and expired entries. Cancel with `soma memory cancel-intention <id>`.
Intention files under `memory/INTENTIONS/` are immutable. Cancellation appends
to `fired.jsonl`; writes and cancellations refresh the body-free `live.json`.
The origin flag belongs to this store and does not change durable-note trust.

## When To Use

Use when the prompt is about REMEMBERING a durable fact, RECALLING what memory
holds on a topic, LOGGING a session or an approved/executed action, running
memory MAINTENANCE, saving a TOPIC REMINDER, or checking memory HEALTH.

Do not use for: the pre-note line-grep `soma memory search` over the legacy
`WORK/KNOWLEDGE` tree (that is a different, path-based tool); Algorithm run
recall (`soma algorithm`); or any non-memory Soma command.

Topic intentions use the commands in the section above directly. Automated
ranger runs and headless SDK runs cannot write intentions.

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
