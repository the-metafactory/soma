---
name: migrate-pai-purpose
description: "Finish a PAI→Soma migration by placing PAI's imported life-OS content correctly: keep the Purpose compartment as a lean 4-field distillation, promote the rich imported categories (beliefs, mental models, decision frames, challenges, lessons) into Soma memory as recall-able notes, and protect the curated purpose.md from being clobbered. USE WHEN migrating from PAI, after `soma migrate pai`, or a fresh Soma install with imported PAI life-OS files under profile/imports/claude/."
metadata:
  short-description: Place PAI's imported life-OS into Soma Purpose + memory the right way
---

# Migrate PAI's life-OS into Soma Purpose + memory

## Ideal result

After a PAI migration, `purpose.md` holds only the four Purpose fields in a few curated lines each, every other imported category is a recall-able memory note that points at its snapshot, and a later `soma migrate pai` does not overwrite the curated file.

## Tools

- The snapshot directory is `$SOMA_HOME/profile/imports/claude/TELOS/`. `SOMA_HOME` defaults to `~/.soma`. The source-of-truth pointer on each note is the path relative to the Soma home.
- A new note uses `soma memory write` with the flags below. Use `--trigger import` for an unattended import or `--trigger principal-correction --principal-authority` once the principal confirms the specific distillation.

  ```sh
  soma memory write --trigger import \
    --id "$note_id" --type semantic \
    --source-of-truth "profile/imports/claude/TELOS/$source_file" \
    --recall-trigger "$when_to_recall_it" --body "$distilled_body"
  ```

  For related notes, add `--links` with comma-separated sibling IDs.

- `soma precompact capture --session-id x` or a startup-context read shows the parsed `Mission:`. Verify the mission against the curated text before reprojecting.
- `soma memory reindex` rebuilds `$SOMA_HOME/memory/INDEX.md`. Check that eligible principal-trust notes have pointers. Use `soma memory recall "<topic>"` for each imported category. Confirm the returned note ID matches the one you wrote and its source-of-truth pointer resolves to the imported snapshot.
- `soma reproject <substrate>` refreshes the substrate's projected memory pointers. On Claude Code, confirm them in `rules/soma/MEMORY.md` inside the Claude Code home.

## Guards

- Keep Purpose short because it projects into every session. Use one real `Mission: <one line>` and short `- ` bullet lists under `## Missions`, `## Principles` and `## Commitments`. Preserve source snapshots and put only distillations in Purpose and memory.
- Inspect each source for substantive content before writing a note. Leave template-only files, including headings around placeholders, in the archive. Keep time-bound status and projects in work-state or Algorithm runs.
- Confirm a suspected clobber by opening `profile/purpose.md` and examining the mission and lists. A `- ---` match is a signal to inspect. Preserve a sound existing curation and verify the parse before projecting recovered text.
- Omit `--overwrite-reserved` on a legacy rerun to protect the curated `profile/purpose.md`. For an importer older than the #441 fix, use a separate private Soma home. When a rerun is needed, compare the curated file before and after to verify identical bytes.
- Use `--principal-authority` only after the principal confirms the actual note. This gives the confirmed wording principal trust and conversation provenance. Keep the PAI origin explicit via `--source-of-truth`. Governance refuses `--provenance import` with that trigger. Keep unattended imports on the `import` trigger and preserve their quarantine.
- Work from a neutral directory with absolute paths for private files. Reading a private Soma home while the working directory is a public checkout can trip the private-to-public egress guard.

## Facts and gotchas

Soma calls the compartment **Purpose**. `TELOS` names the literal PAI snapshot directory. Disposition of substantive material in that directory:

| Imported file | Destination |
|---|---|
| `MISSION.md` (M#) | **Mission** in one or two sentences on a single line and the durable M0–Mn **Missions**. |
| `BELIEFS.md` (B#) | The load-bearing few become **Principles**. Distill the full B-set in a memory note. |
| `STRATEGIES.md` (S#) and the master-narrative filter | **Commitments** that guide decisions. |
| `MODELS.md` (MO#), `FRAMES.md` (FR#), `CHALLENGES.md` (C#), `LEARNED.md` | One semantic note per category. |
| `NARRATIVES.md`, `WISDOM.md`, `PROBLEMS.md`, `IDEAS.md`, `TRAUMAS.md`, `WRONG.md`, `PREDICTIONS.md`, `BOOKS.md`, `MOVIES.md` | One semantic note per substantive category, including material kept for reference. |
| `STATUS.md`, `PROJECTS.md` | Keep the snapshot in the archive. Any active work belongs in work-state. |
| `GOALS.md` (G#) | Use durable, mission-level entries to inform **Missions**. Route time-bound rows to work-state. |

- Soma 0.25 supports `soma migrate pai` and includes #441, which reserves an existing `profile/purpose.md`. Current Soma removed the PAI importer. A pre-fix importer can overwrite Purpose with a raw `GOALS`/`BELIEFS`/`STRATEGIES` dump, including separator bullets, tables and diagrams, and can put a template placeholder on the `Mission:` line. That file feeds the next projection.
- Current `--trigger import` derives quarantined trust. The note is discoverable through lexical search, recall shows a quarantine warning, and the note stays out of `INDEX.md`. Verification alone cannot elevate it. Active principal-trust notes are eligible for the index immediately. Other eligible non-quarantined notes need at least two verified resurfacings. There is no `--trust` flag.
- Sessions load indexed pointers and can retrieve the full notes by search or recall. There is no per-prompt auto-recall hook.

## Route notes

- For missing snapshots, use pinned Soma 0.25 to plan `soma migrate pai --pai-repo "$pai_repo" --soma-home "$soma_home"` and apply the reviewed plan with `--apply`. Use `--pai-install "$pai_install"` when the source install is outside the default Claude Code home. `soma migrate pai --status --soma-home "$soma_home"` displays the migration manifest. Resume curation with current Soma after the import.
- To spot a mechanical dump, try `grep -qE '^- ---' "$SOMA_HOME/profile/purpose.md"` and inspect the file. If clobbered, reconstruct it from a known-good substrate `PURPOSE.md` projection, for example `rules/soma/PURPOSE.md` in an existing Claude Code home. Otherwise curate the four fields with the principal using the imported Mission, Beliefs and Strategies and any durable mission-level goals.
- A placeholder search such as `grep -qE '\[[A-Za-z][^]]*\]|\bYour\b' "$source"` can flag template-looking content, including `[Aphorism 1]`, `[Your one-line description]` and `[Quote]`. Inspect the substantive sections before deciding whether to promote the file.
- Keep the principal's language and voice in each note body, with one short bullet per substantive numbered item. Write the recall trigger in the language in which the assistant usually reasons so likely searches find the note. The trigger also supplies the index descriptor. Suggested IDs include `principal-core-beliefs`, `principal-mental-models`, `principal-decision-frames`, `principal-challenges` and `principal-lessons-learned`. Cross-link siblings to form `[[id]]` edges.
