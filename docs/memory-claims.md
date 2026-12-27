# Soma memory: claims and evidence

What Soma memory says it does, what implements each claim, what shows it holds,
and where it does not. Statuses were set against `main` at 0f85b9b. A claim about
behavior that changes needs its row changed in the same PR.

| Status | Meaning |
| --- | --- |
| verified | The named test or audit probe on `main` covers the claim. |
| partial | Only part of the claim is covered or true. The row names the gap. |
| untested | No test or probe covers it. This includes decisions that are not built. |
| contradicted | The code does something else. The row links an issue. |

Claim text comes from the [Memory skill](../src/skills/Memory/SKILL.md) (tables
1 to 4), its workflows and `soma memory` help (tables 5 and 6), and the W2 and
W3 decisions (table 7). Test names are quoted from the file named before them.

## 1. Skill: scope and note model

| Claim | Mechanism | Measurement | Status |
| --- | --- | --- | --- |
| "The requested memory operation is done by one `soma memory` command and its output is reported as returned; no note file is edited by hand." | None. It is an instruction to the assistant; nothing enforces it. | None. | untested |
| "Soma memory is a files-first store of markdown notes under the `memory/` tree." | `src/memory/memory-write.ts` `writeMemoryNote`; `src/memory/memory-note.ts` `serializeMemoryNote` | `test/memory-write.test.ts`: "create writes a semantic note with principal trust derived from the trigger" | verified |
| "No LLM; every operation is a `soma memory` CLI call over markdown notes." | `src/cli/memory.ts` `runMemoryCli`; `src/memory/` calls no model | No test or boundary check forbids a model call in `src/memory/`. | untested |
| "Durable and episodic notes carry frontmatter (id, type, created, last_verified, provenance, trust, source_of_truth, links, resurface_count)." | `src/memory/memory-note.ts` `parseMemoryNote`, `serializeMemoryNote` | `test/memory/memory-note.test.ts`: "parse(serialize(n)) === n for a full note"; "missing required key throws naming the field" | verified |
| "The CLI runs each operation deterministically." | `src/memory/` (injected clock) | `test/memory-index.test.ts`: "rebuildMemoryIndex is deterministic"; `test/memory/memory-consolidate.test.ts`: "--dry-run changes nothing and its plan matches the subsequent real run" | partial: covers the index and consolidation. `writeMemoryIntention` mints a random id. |
| Semantic notes are durable facts and procedural notes durable how-to, in `memory/semantic/` and `memory/procedural/`, at "principal or assistant" trust. | `src/memory/memory-write.ts` `memoryNotePath`, `resolveMutationGovernance` | `test/memory-write.test.ts`: "trust is derived from the trigger" | partial: `import` and `soma memory backfill` also write `quarantined` notes into both directories, which the trust column omits. |
| Episodic session digests and action logs live in `memory/episodic/sessions,actions/` at assistant trust. | `src/memory/memory-episodic.ts` `writeSessionDigest`, `writeMemoryAction` | `test/memory-episodic.test.ts`: "writeSessionDigest writes an episodic assistant note under sessions/YYYY-MM"; "writeMemoryAction logs a plannedAction→approval→outcome note" | verified |
| "`memory/INDEX.md` — the earned-inclusion index over durable notes." | `src/memory/memory-index.ts` `isAdmitted`, `renderMemoryIndex` | `test/memory-index.test.ts`: "admission ladder: principal-marked OR resurfaced≥2 earns a line; non-principal recency does NOT" | verified |
| A note with a project is left out of `memory/INDEX.md` and loads only in sessions that start in that repository. | `src/memory/memory-index.ts` `renderMemoryIndex`, `loadProjectMemory`; the session-start hooks | `test/memory-project-scope.test.ts`: "a note with a project leaves the global index, which counts it in a footer"; "the installed claude-code session-start hook adds the rows in the project and none elsewhere" (also codex and antigravity) | partial: `test/substrates/grok-guard-hook.test.ts` covers Grok with a stub CLI; no test starts a Pi.dev session in a project. |
| `memory/archive/` holds pruned episodic notes. | `src/memory/memory-consolidate.ts` `applyEpisodicArchive` | `test/memory/memory-consolidate.test.ts`: "aged episodic session (>90d) is archived + folded into a monthly digest; recent stays" | verified |
| `memory/archive/` holds the monthly digests. | `src/memory/memory-consolidate.ts` `regenerateMonthlyDigests` | `test/memory/memory-consolidate.test.ts`: "the monthly digest is regenerated cumulatively from the archive across runs" | partial: digests are built from the archive but written to `memory/episodic/digests/`. No issue is filed for the wrong path in the skill. |
| "Trust is DERIVED from how a note was written, never set by a flag." | `src/memory/memory-write.ts` `resolveMutationGovernance`; `src/cli/memory.ts` `parseMemoryArgs` refuses `--trust` | `test/memory-write.test.ts`: "trust is derived from the trigger" | verified |
| "A `principal-correction` write needs `--principal-authority`; `import` writes are lower trust." | `src/memory/memory-write.ts` `assertTierAuthority` | `test/memory-write.test.ts`: "principal-correction without explicit authority is refused"; "import needs no authority; consolidation needs consolidation-authority" | verified |
| "Consolidation NEVER mints or elevates trust." | `src/memory/memory-consolidate.ts`; `src/memory/memory-write.ts` `mergeAndCloseAssistantPair` | `test/memory/memory-consolidate.test.ts`: "#428: a MIXED-trust pair (one principal, one assistant) is never auto-merged" | partial: no test asserts that trust is unchanged after a merge or a stale mark. |
| Consolidation "only ages or relocates existing notes." | `src/memory/memory-consolidate.ts` `planAutoMergePairs` | `test/memory/memory-consolidate.test.ts`: "#428: an assistant-trust near-dup pair is auto-merged" | contradicted: it also appends one note's body to another and closes the first. [#428](https://github.com/the-metafactory/soma/issues/428) added this; the drift is recorded on [#1268](https://github.com/the-metafactory/soma/issues/1268). |

## 2. Skill: guards and routes

| Claim | Mechanism | Measurement | Status |
| --- | --- | --- | --- |
| "The CLI owns the note schema, INDEX, and event log." | `src/memory/memory-write.ts` `writeNotesAtomically`; nothing blocks a hand edit | `soma memory audit` probes schema and index-freshness detect some hand edits. | partial: ownership is a convention. |
| "If an external edit has already changed a note, use `soma memory reindex` as a separate repair operation." | `src/memory/memory-index.ts` `rebuildMemoryIndex` | `test/memory-index.test.ts`: "reindexMemoryIfStale rebuilds when a note is newer than the index" | verified |
| "Audit detects notes newer than INDEX by mtime." | `src/memory/memory-audit.ts` `probeIndexFreshness` | `test/memory-audit.test.ts`: "a durable note newer than INDEX.md is a stale-INDEX failure" | verified |
| "An edit that preserves mtime can slip past that check." | `src/memory/memory-audit.ts` `probeIndexFreshness` compares mtimes only | No test pins the limit. | untested |
| "Automated ranger runs and headless SDK runs cannot write intentions." | `src/cli/memory.ts` `memoryIntentionActor`; `src/memory/memory-intentions.ts` `writeMemoryIntention` | `test/cli-memory-intentions.test.ts`: "CLI rejects automated and SDK actors without writing to HOME" | verified (the actor is read from environment variables) |
| Each routed operation has one `soma memory` command (`intend`, `intentions`, `cancel-intention`, `write`, `recall`, `digest`, `action`, `consolidate`, `audit`, `report`). | `src/cli/memory.ts` `parseMemoryArgs`, `runMemoryCli` | `test/cli-memory-intentions.test.ts`: "disposable HOME live probe"; `test/memory-recall.test.ts`: "parseMemoryArgs accepts recall with a positional query and --limit"; `test/memory-episodic.test.ts`: "runMemoryCli digest reports written then no-op on a repeat"; `test/memory-report.test.ts`: "soma memory report prints the path and a one-line count" | verified |
| "Browse what the memory holds (one read-only HTML page)" with `soma memory report`. | `src/memory/memory-report.ts` `writeMemoryReport` | `test/memory-report.test.ts`: "report changes nothing in the memory home, and the file is owner-only" | verified |
| `soma memory search` does line searches over legacy `WORK/KNOWLEDGE` files. | `src/memory/memory.ts` `searchSomaMemory` | `test/flows/memory.test.ts`: "searches Soma memory and profile files with cited snippets" | verified |
| "Save a one-shot topic reminder" (`soma memory intend`), to come back "the next time a topic comes up". | Storage only: `src/memory/memory-intentions.ts`. Nothing fires an intention. | `test/memory-intentions.test.ts`: "principal intention has immutable frontmatter, 90-day expiry and a body-free live entry" | contradicted: an intention is stored and never delivered. [#1281](https://github.com/the-metafactory/soma/issues/1281) |

## 3. Skill: promoting a run lesson

The mechanism is `src/flows/memory-promotion.ts` `promoteAlgorithmRunMemory`
unless the row says otherwise.

| Claim | Mechanism | Measurement | Status |
| --- | --- | --- | --- |
| Promotion "requires a verified source run". | `hasPromotionVerification` | `test/flows/memory.test.ts`: "refuses to promote unverified Algorithm runs" | verified |
| It requires `--principal-authority`. | `promoteAlgorithmRunMemory` | `test/flows/memory.test.ts`: "refuses to promote without --principal-authority even when verified" | verified |
| It requires `--title`, `--lesson`, `--applies-when` and at least one `--evidence`, which repeats. | `validatePromotionLesson`; `src/cli/memory.ts` `parseMemoryArgs` | `test/flows/memory.test.ts`: "promotion rejects missing explicit fields, oversized lessons and the source goal without writes" | partial: no case omits `--title`. |
| "Write one claim per lesson." Validation "does not count semantic claims". | None. | None. | untested |
| The lesson is at most 600 characters after trimming. | `validatePromotionLesson` | `test/flows/memory.test.ts`: "promotion measures the trimmed lesson and accepts the 600-character boundary" | verified |
| It "refuses a lesson equal to the run's goal". | `validatePromotionLesson` | `test/flows/memory.test.ts`: "promotion rejects missing explicit fields, oversized lessons and the source goal without writes" | verified |
| "Supply a specific Recall When trigger." | `validatePromotionLesson` checks for non-empty text only | `test/flows/memory.test.ts`: "promotion rejects missing explicit fields, oversized lessons and the source goal without writes" | partial: nothing judges specificity. |
| At most three lessons per source run across all stores, counted from `memory.promote` provenance; a fourth is refused before any write. | `promoteAlgorithmRunMemory` | `test/flows/memory.test.ts`: "promotion cap counts three provenance entries across procedural and semantic stores" | verified |
| It writes a record under `PROMOTED/` and a durable note with title, claim, trigger, evidence and a link to the source run. | `renderPromotionContent`, `writePromotionMemoryNote` | `test/flows/memory.test.ts`: "promotes an Algorithm run into durable Soma memory" | verified |
| "It writes no episode note or copied run sections." | `renderPromotionContent` | `test/flows/memory.test.ts`: "promotes an Algorithm run into durable Soma memory" | partial: copied sections are asserted absent; no assertion covers episode notes. |
| `algorithm sync-from-isa --promote-on-complete` uses the same authority rule and cap. | `src/flows/algorithm-vsa-sync.ts` `syncAlgorithmRunFromVsa` | `test/algorithm-vsa-sync.test.ts`: "sync promote-on-complete refuses without --principal-authority instead of swallowing it"; "sync reports no promotion without a lesson despite learning, then enforces the shared cap" | verified |
| Without `--lesson` it reports no promotion and never falls back to learning, decisions or the goal. | `syncAlgorithmRunFromVsa` | `test/algorithm-vsa-sync.test.ts`: "sync reports no promotion without a lesson despite learning, then enforces the shared cap" | verified |
| Sync uses the run's goal as the note title, "or its slug when no goal exists". | `syncAlgorithmRunFromVsa` | `test/algorithm-vsa-sync.test.ts`: "promote-on-complete passes explicit lesson, trigger and evidence through the shared path" | partial: the slug fallback has no test. |
| "Lesson options require `--promote-on-complete` on the CLI." | `src/cli/algorithm.ts` | `test/algorithm-vsa-sync.test.ts`: "CLI: sync refuses lesson options without --promote-on-complete before writing" | verified |

## 4. Skill: invariants

| Claim | Mechanism | Measurement | Status |
| --- | --- | --- | --- |
| "Notes always parse against the schema (M0)." | `src/memory/memory-note.ts` `serializeMemoryNote` on every CLI write | `soma memory audit` probe schema; `test/memory-audit.test.ts`: "a schema-invalid note file makes the audit UNHEALTHY and is listed" | partial: a hand edit can break a note. The audit detects it and does not prevent it. |
| "A durable write updates the INDEX admission ladder (M1/M3)." | None: `writeMemoryNote` does not rebuild `INDEX.md`. | `soma memory audit` probe index-freshness fails after a write. | contradicted: [#1380](https://github.com/the-metafactory/soma/issues/1380) |
| "Recall is READ-ONLY — it never verifies or mutates (M2)." | `src/memory/memory-recall.ts` `recallMemory` (appends one `memory.recall` journal event) | `test/memory-recall.test.ts`: "recall appends exactly one memory.recall event with the correct returned ids" | verified |
| "Consolidation is idempotent" (M6). | `src/memory/memory-consolidate.ts` `consolidateMemory` | `test/memory/memory-consolidate.test.ts`: "consolidation is idempotent — a second real run plans no file mutations"; "#428: auto-merge is idempotent" | verified |
| Consolidation is "event-logged" (M6). | `applyConsolidationPlan` appends `memory.consolidate`; `mergeAndCloseAssistantPair` appends `memory.consolidate.merge` | No test reads either event. | untested |
| Consolidation "never auto-merges notes" (M6). | `planAutoMergePairs`, `mergeAndCloseAssistantPair` merge assistant-trust near-duplicates | `test/memory/memory-consolidate.test.ts`: "#428: an assistant-trust near-dup pair is auto-merged" | contradicted: [#428](https://github.com/the-metafactory/soma/issues/428), recorded on [#1268](https://github.com/the-metafactory/soma/issues/1268). Principal and quarantined pairs are never merged. |
| The audit "is a smoke check, not a proof" and a content-correct INDEX is not proven. | `src/memory/memory-audit.ts` `probeIndexFreshness` reads mtimes, not contents | No test pins the limit. | untested |
| root-integrity gates health: every note root is a real directory, not a symlink. | `probeTreeIntegrity` | `test/memory-audit.test.ts`: "a durable ROOT replaced by a symlink is UNHEALTHY, not silently empty" | verified (tested on a durable root) |
| schema gates health: notes parse. | `probeSchema` | `test/memory-audit.test.ts`: "a schema-invalid note file makes the audit UNHEALTHY and is listed" | verified |
| index-freshness gates health: `INDEX.md` is at least as new as every durable note. | `probeIndexFreshness` | `test/memory-audit.test.ts`: "a durable note newer than INDEX.md is a stale-INDEX failure"; "durable notes present but INDEX.md absent is stale" | verified |
| home-replication gates health for a home that is its own clone: no rebase or merge in progress, no detached HEAD, upstream updated within 24 h. | `src/memory/memory-audit-replication.ts` `probeHomeReplication` | `test/memory-audit-replication.test.ts`: "a rebase stopped on a conflict FAILS and names the fix"; "a detached HEAD FAILS and names the fix"; "an upstream ref not updated for longer than the default 24 h FAILS" | verified |
| "Four more are informational drift signals." | `probeDigestCoverage`, `probeOrphanedArchive`, `probeEventRatio`, `probeRetrievalQuality` | `test/memory-audit.test.ts`: "soma memory audit renders the retrieval-quality probe, and it never changes healthy/exit code" | partial: only retrieval-quality is asserted not to gate. |
| The audit "exits non-zero on any gating failure". | `src/cli/memory.ts` `runMemoryCli` | `test/memory-audit.test.ts`: "the spawned CLI exits 0 on a healthy tree and non-zero on an unhealthy one" | verified |
| "`soma memory reindex` rebuilds it." | `rebuildMemoryIndex` | `test/memory-index.test.ts`: "rebuildMemoryIndex writes memory/INDEX.md and returns counts" | verified |

## 5. Admission, staleness and decay (CLI help)

| Claim | Mechanism | Measurement | Status |
| --- | --- | --- | --- |
| Quarantined and superseded notes never appear in the INDEX. | `src/memory/memory-index.ts` `isAdmitted` | `test/memory-index.test.ts`: "quarantined and superseded notes never earn an index line" | verified |
| The INDEX is budgeted (200 pointer lines, 25 KB) and sheds the lowest retention score first. | `selectIndexLines` | `test/memory-index.test.ts`: "line budget sheds the lowest-score notes first"; "byte budget holds with the shed footer included" | verified |
| Retention score decays with age since `last_verified` (90 day half-life). | `retentionScore` | `test/memory-index.test.ts`: "retentionScore applies trust × type × freshness, with the recall decay curve" | verified. Decay affects rank only, never eligibility: [#656](https://github.com/the-metafactory/soma/issues/656). |
| Recall excludes superseded notes and follows links one hop, limit 3. | `src/memory/memory-recall.ts` `recallMemory` | `test/memory-recall.test.ts`: "superseded notes are never returned"; "1-hop link expansion pulls active linked notes"; "term scoring ranks by distinct matches then frequency; limit caps the primary set" | verified |
| Every recalled note carries a verification banner, and a quarantined one says so. | `verificationBanner` | `test/memory-recall.test.ts`: "term-scored whole-file match with a verification banner whose age derives from injected now"; "quarantined notes carry the untrusted-content warning" | verified |
| `soma memory used` bumps an assistant note without an authority flag, is a no-op on principal notes and refuses quarantined ones. | `src/memory/memory-write.ts` `resurfaceMemoryNote` | `test/memory-write.test.ts`: "resurfacing an assistant note bumps last_verified/resurface_count"; "resurfacing a principal note is a no-op"; "resurfacing a quarantined note is refused" | verified |
| `soma memory verify` on a principal note needs `--principal-authority`. | `verifyMemoryNote` | `test/memory-write.test.ts`: "verifying a principal note needs authority" | verified |
| A `used` or `verify` after a recall counts in the audit's verify-follows-recall rate. | `src/memory/memory-journal.ts` `streamJournalStats` | `soma memory audit` probe retrieval-quality; `test/memory-audit.test.ts`: "a real recall(#425) followed by soma memory used" | verified. The rate counts reinforcement, not usefulness. |
| Consolidation prunes sessions older than 90 days and actions older than 180 days into digest and archive. | `src/memory/memory-consolidate.ts` `planEpisodicArchive` | `test/memory/memory-consolidate.test.ts`: "aged episodic session (>90d) is archived"; "aged episodic action uses the 180d TTL" | verified |
| It marks semantic notes unverified for over 180 days and never resurfaced `review:stale`, and never archives them. | `planStaleMarks`, `applyStaleMarks` | `test/memory/memory-consolidate.test.ts`: "aged-unverified semantic is marked review:stale but NEVER archived" | verified. It marks any trust tier, and runs only when someone runs the command: [#656](https://github.com/the-metafactory/soma/issues/656). |

## 6. Writes and maintenance (workflows and CLI help)

| Claim | Mechanism | Measurement | Status |
| --- | --- | --- | --- |
| A near-duplicate create is refused. | `src/memory/memory-write.ts` `createNote`, `findDuplicateCandidates` | `test/memory-write.test.ts`: "recall-first refusal fires on a Jaccard-0.6 near-duplicate" | verified |
| Supersede closes the old note and deletes nothing. | `supersedeNote` | `test/memory-write.test.ts`: "supersede closes the old note, cross-links, and mints the new one in one event" | verified |
| One digest per session, 8 to 15 non-empty lines; a second call no-ops. | `src/memory/memory-episodic.ts` `writeSessionDigest` | `test/memory-episodic.test.ts`: "a digest body outside 8–15 non-empty lines is rejected"; "a second digest for the same session no-ops with an event" | verified. Concurrent writers on different dates can still both write (stated in the module). |
| With no authored digest, SessionEnd attempts a marked fallback digest, and skips it for a marked sub-agent. | `src/substrates/adapters/claude-code/session-digest.ts` `writeSessionDigestFromTranscript` | `test/memory-episodic.test.ts`: "writeSessionDigestFromTranscript writes a digest marked hook: session-end"; "a sub-agent invocation is suppressed and writes nothing (ADR 0014)" | verified |
| An action id collision is refused. | `writeMemoryAction` | `test/memory-episodic.test.ts`: "a duplicate action id is refused (never overwrites)" | verified |
| `consolidate --dry-run` touches nothing and prints the operations the real run applies. | `src/memory/memory-consolidate.ts` `planConsolidation` | `test/memory/memory-consolidate.test.ts`: "--dry-run changes nothing and its plan matches the subsequent real run" | verified |
| State files are deleted only with `--gc-state`, after 7 days. | `planStateGc`, `applyStateGc` | `test/memory/memory-consolidate.test.ts`: "current-work state older than 7d is GC'd" | verified |
| The Consolidate workflow: "nothing is auto-merged." | `planAutoMergePairs` | `test/memory/memory-consolidate.test.ts`: "#428: an assistant-trust near-dup pair is auto-merged" | contradicted: [#428](https://github.com/the-metafactory/soma/issues/428), recorded on [#1268](https://github.com/the-metafactory/soma/issues/1268). |
| The audit is read-only. | `src/memory/memory-audit.ts` `auditMemory` | `test/memory-report.test.ts`: "report changes nothing in the memory home, and the file is owner-only" (the report runs the audit) | verified |
| Backfill writes every note at quarantined trust and is idempotent. | `src/memory/memory-backfill.ts` `runMemoryBackfill` | `test/memory-backfill.test.ts`: "every backfilled note lands at quarantined trust"; "idempotent rerun: 0 written" | verified |
| The report file is owner-readable only, a path inside the memory tree is refused, and the command "never uploads or opens the file". | `src/memory/memory-report.ts` `writeMemoryReport`, `assertOutsideMemory` | `test/memory-report.test.ts`: "report changes nothing in the memory home, and the file is owner-only"; "--out inside the memory tree is refused, directly or through a symlinked parent"; "the page makes no request and renders note markup as literal text" | partial: no test asserts that the command neither uploads nor opens the file. |
| Assistant intentions need one project, expire within 30 days and are capped at 10 live entries. | `src/memory/memory-intentions.ts` `writeMemoryIntention` | `test/memory-intentions.test.ts`: "assistant expiry is 30 days and may only be shortened"; "assistant global scope, missing project, and ambiguous scopes are refused without writes"; "the cap counts live assistant intentions across projects and allows principal writes" | verified |

## 7. W2 and W3 decisions

These are decided contracts from
[#649](https://github.com/the-metafactory/soma/issues/649) (W2),
[#650](https://github.com/the-metafactory/soma/issues/650) (W3) and
[#1269](https://github.com/the-metafactory/soma/issues/1269). Neither W2 nor W3
claimed an implementation, so an unbuilt row is untested, not contradicted.

| Claim | Mechanism | Measurement | Status |
| --- | --- | --- | --- |
| W2: session start loads at most three relevant excerpts and 600 tokens. | None. `src/flows/lifecycle.ts` `buildSomaStartupContext` reads recent `LEARNING/` and `RELATIONSHIP/` files, not a note bundle. | None. | untested |
| W2: quarantined content stays out of automatic recall. | The INDEX filter `isAdmitted`. No other automatic recall exists; an explicit `recall` returns it with a warning. | `test/memory-index.test.ts`: "quarantined and superseded notes never earn an index line" | partial: covers the projected INDEX, not a startup bundle or digest excerpts. |
| W2: the principal can signal "that helped", "irrelevant" or "outdated". | `resurfaceMemoryNote` covers "helped" only. | `test/memory-write.test.ts`: "CLI: soma memory used runs resurfaceMemoryNote end to end" | partial: no "irrelevant" or "outdated" signal. |
| #1269: a session-end fallback digest is never selected into the startup bundle. | None. There is no bundle yet. | None. | untested |
| W3: the proposer never applies. | `src/flows/errata.ts` `planMemoryRule` writes a proposal file, not a note. No apply path exists. | `test/flows/errata-proposals.test.ts`: "writes the draft note, its evidence and its hash, and no memory note" | partial: covers the errata memory-rule proposer only. |
| W3: approval covers the exact change. | `planMemoryRule` records `payload_hash`. Nothing consumes an approval. | `test/flows/errata-proposals.test.ts`: "writes the draft note, its evidence and its hash, and no memory note" | partial: the hash exists; approval binding is not built. |
| W3: principal-trust and quarantined notes are never mutation targets. | None for W3 proposals. Existing `consolidate` can stale-mark such notes (`planStaleMarks` has no trust filter). | None. | untested |
