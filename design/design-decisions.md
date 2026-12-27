# soma — Design Decisions

**Date:** 2026-05-17
**Authors:** Jens-Christian Fischer
**Status:** Living document — updated as decisions are made
**Format:** metafactory DD (lightweight ADR)

---

## How This Document Works

Each decision is numbered, dated, and linked to the discussion or research that informed it. Decisions are grouped by domain. Status values: **decided**, **superseded**, **open**.

`VSA.md` is the live source of truth for current scope and verification. DDs are the durable rule-record — the *why* behind decisions that future readers would otherwise have to reconstruct.

---

## 1. Boundary & Canonical Home

### DD-1: Soma is the new canonical home of personal AI state

**Status:** Decided (2026-05-17)

**Context:** Soma's mission is "substrate-portable Personal AI Assistant core" (per `VSA.md`, `CONTEXT.md`). A live migration path from PAI to Soma forced a foundational question: where does personal state *live*?

Three candidates surfaced:
- **(a) Soma is the new canonical home.** PAI's `~/.claude/` becomes a *projection* that Soma writes (via `soma install claude-code`). PAI conventions are translated to Soma's shape during import.
- **(b) Soma is a portable wrapper around PAI.** Soma mirrors PAI's structure. PAI conventions win where they conflict. Soma's existing memory/identity taxonomies adjust to match PAI's.
- **(c) Dual-write contract.** Soma and PAI both write to a shared "personal data" location via a write-through layer.

**Decision:** **(a)** — Soma is the canonical home. The `*core*` lives in Soma; substrates (Codex, Pi.dev, Claude Code) are projections of it. PAI becomes one substrate among several, projected into via the existing `soma install claude-code` verb.

**Rejected:**
- (b) would invert the stated mission — Soma would be a packaging tool, not the canonical home.
- (c) is genuinely powerful but introduces coupling that breaks Soma's "filesystem-native, no-daemon-required" principle. Tracked as a possible future direction; not a prerequisite.

**Implications:**
- Migration from PAI to Soma is fundamentally a **translation** (PAI memory taxonomy → Soma taxonomy, PAI skill format → Soma skill format), not a copy.
- Once migrated, PAI continues to work iff the user runs `soma install claude-code --apply` so Soma's projection covers PAI's runtime surface.
- The "perfect world" dual-write (`(c)`) is a deferred follow-on, not a blocker.

**Discussion:** `/grill-with-docs` session 2026-05-17 (Q6).

---

## 2. Memory Taxonomy

### DD-2: Adopt PAI v5.0.0 memory taxonomy wholesale, mark PAI-specific categories

**Status:** Decided (2026-05-17)

**Context:** Soma currently bootstraps 5 memory categories (`WORK`, `KNOWLEDGE`, `LEARNING`, `RELATIONSHIP`, `STATE`). PAI v5.0.0 canonical form has 19 categories — the above 5 plus 12 substrate-neutral (`OBSERVABILITY`, `SECURITY`, `SCRATCHPAD`, `BOOKMARKS`, `RESEARCH`, `PROJECT`, `WISDOM`, `VERIFICATION`, `DATA`, `RAW`, `REFERENCE`, `SKILLS`) plus 2 PAI-specific (`PAISYSTEMUPDATES`, `AUTO`).

PAI's v5.0.0 hooks actively write to several categories Soma does not bootstrap (`OBSERVABILITY`, `SECURITY` are referenced by `ToolActivityTracker.hook.ts`, `ConfigAudit.hook.ts`, `StopFailureHandler.hook.ts`, `TaskGovernance.hook.ts`). Soma's existing 5-category bootstrap is pre-v5.0.0 PAI taxonomy.

Three candidates:
- **(a) Wholesale** — adopt all v5.0.0 categories verbatim including PAI-specific ones.
- **(b) Substrate-neutral subset** — adopt the categories that have substrate-neutral meaning; skip `PAISYSTEMUPDATES`/`AUTO`; allow free-form extension.
- **(c) Wholesale + mark PAI-specific** — adopt all, tag PAI-bound categories in their READMEs.

**Decision:** **(c)** — wholesale adoption of v5.0.0 taxonomy, with READMEs in `PAISYSTEMUPDATES/`, `AUTO/`, and any other PAI-bound categories explicitly marking them as substrate-bound. Soma's canonical taxonomy includes both portable and substrate-bound categories; READMEs do the explanatory work.

**Rejected:**
- (a) wholesale-without-marking weakens Soma's portability claim by smuggling PAI-specific categories in unannotated.
- (b)'s purity is academic — every Soma user today is migrating from PAI; the PAI-specific categories will be populated regardless.

**Implications:**
- `SOMA_BOOTSTRAP_DIRECTORIES` in `src/install.ts` grows from 5 to 19 categories (14 new: 12 substrate-neutral + 2 PAI-bound).
- New entries each ship a `README.md` describing what belongs there. PAI-bound ones additionally state "this category is populated by the PAI substrate; portable Soma cores may leave it empty".
- No backcompat migration needed (pre-release per principal directive).
- The 1:1 alignment with v5.0.0 means PAI hooks writing to `MEMORY/SECURITY/...` resolve to `~/.soma/memory/SECURITY/...` cleanly after `soma install claude-code` projection.

**Discussion:** `/grill-with-docs` session 2026-05-17 (Q5, Q7).

---

## 3. Glossary

### DD-3: `migrate` reinstated for system-to-system orchestration

**Status:** Decided (2026-05-17)

**Context:** An earlier glossary lock (`CONTEXT.md` Q10) killed `migrate` as a synonym for [[upgrade]], on the principle of "one canonical term per concept". This conflicted with the existing CLI verb `soma migrate pai` (PR #67) and with the natural prose for moving an existing PAI installation into Soma.

After [[DD-1]] established Soma as the new canonical home, the verb describes a real, distinct operation that `upgrade` cannot:
- `upgrade` = same system, new version
- `migrate` = move ownership from one system-of-record to another

Three candidates:
- **(a) Rename CLI to `soma import pai`** — drop `migrate` entirely, subsume into existing `import` verb.
- **(b) Un-ban `migrate`** with sharper meaning.
- **(c) Keep `migrate pai` as legacy alias** while building forward under `import`.

**Decision:** **(b)** — `migrate` reinstated with sharper meaning. Glossary updated inline (`CONTEXT.md` new `## migrate (system-to-system orchestration)` section).

| Term | Direction | Scope |
| --- | --- | --- |
| **import** | external source → Soma | one artifact (one pack, one identity file, one algorithm) |
| **migrate** | external system → Soma | full orchestration: multiple imports + structural alignment + manifest |
| **upgrade** | Soma → Soma (or adapter → adapter) | new version of same thing |

**Rejected:**
- (a) loses the principal-facing simplicity of "I want to move from PAI to Soma" as one verb.
- (c) keeps two names for one concept — drift later; principal directed "no backcompat worry pre-release" so cleaner to commit to one verb.

**Killed synonyms (still banned):**
- `transfer`, `move`, `port`, `convert` → `migrate`

**Naming for future migrations:** `soma migrate <source-system>` where `<source-system>` is the system being moved out of (`migrate pai`, future: `migrate cortex`, `migrate <other-personal-ai>`).

**Supersedes:** `CONTEXT.md` line 235 ("`migrate`, `republish`, `bump` → `upgrade`") — `migrate` removed from that kill-list; `republish` and `bump` remain killed.

**Discussion:** `/grill-with-docs` session 2026-05-17 (Q8).

## 4. Adapter Install Facts

### DD-4: Adapters own install facts; installer owns lifecycle orchestration

**Status:** Decided (2026-05-22)

**Context:** Soma's install path had substrate-specific facts spread across the
installer, home projection, active VSA projection paths, private projection
roots, and adapter modules. Adding or changing a substrate required editing
multiple unrelated modules, which weakened locality and made install,
reproject, upgrade, and uninstall behavior harder to compare.

Three candidates surfaced:
- **(a) Central install registry.** Keep all substrate install facts in one
  installer-owned module.
- **(b) Adapter-owned install facts.** Each adapter exports its own install
  facts; the installer consumes them.
- **(c) Push full install behavior into adapters.** Each adapter owns planning,
  projection writing, lifecycle refresh, and uninstall behavior end to end.

**Decision:** **(b)** — adapter-owned install facts with installer-owned
orchestration.

Adapters own substrate-native facts: default home, projected file paths,
substrate-specific skill destinations, lifecycle projection paths, validators,
cleanup hooks, private projection roots, and uninstall targets. The installer
owns orchestration: bootstrapping Soma home, loading active VSA, running
lifecycle updates, writing projections, and applying the install, reproject,
upgrade, and uninstall verbs.

**Rejected:**
- (a) improves switch locality but keeps substrate-native knowledge far from
  the adapter code that defines the projection.
- (c) gives maximum adapter autonomy but makes adapters too deep in the wrong
  direction: they would own lifecycle and Soma home behavior that is
  substrate-neutral.

**Implications:**
- A future substrate should add an adapter-local install spec rather than
  editing scattered installer tables.
- Existing public per-substrate projection functions can remain as compatibility
  and test surface while sharing a generic internal install/projection path.
- The install spec stays internal until external/custom adapter installation
  needs a stable public API.
- Missing uninstall support should be represented explicitly as reserved install
  spec data, not hidden only in CLI branching.

**Discussion:** `/grill-with-docs` session 2026-05-22.

## 5. Shared Work State

### DD-5: Soma canonicalizes the PAI-style work registry

**Status:** Decided (2026-05-26)

**Context:** Issue #165 exposed a mismatch between Soma learning tools and
live PAI conventions. `soma learning harvest` had an implicit default
`memory/STATE/sessions/*.jsonl`, but current PAI v5 uses
`MEMORY/STATE/work.json`, `MEMORY/STATE/session-names.json`,
session-scoped current-work pointers, and durable
`MEMORY/WORK/<slug>/` artifacts as the continuation surface. PAI v5 no longer
treats full session transcripts as the primary memory model.

Three candidates surfaced:
- **(a) Preserve `STATE/sessions` as a Soma-native transcript store.**
- **(b) Invent a cleaner Soma-only registry and map PAI into it.**
- **(c) Canonicalize the PAI-style work/session registry in Soma.**

**Decision:** **(c)** — Soma adopts the PAI-style work/session registry as
canonical Soma state. `memory/STATE/work.json` is the **work registry** and
`memory/STATE/session-names.json` is the **session name registry**. They are
not compatibility shims. Current-work pointer filenames include a bounded safe
session token plus a hash suffix; adapters should resolve them through
`somaWorkRegistryPaths(..., sessionId).currentWork` rather than constructing
the filename by hand.

Raw transcript sources are explicit, adapter-declared, and policy-governed.
They are not default Soma state and `soma learning harvest` must not silently
scan an unproduced transcript directory.

Issue #165 should define the minimal writeback observability event that points
to updated state and artifacts. Full tool activity/failure observability remains
separate work, tracked by the observability feature area.

**Rejected:**
- (a) recreates an older PAI model that v5 intentionally moved away from and
  risks storing full private prompts/results by default.
- (b) is theoretically cleaner but creates unnecessary translation work and
  loses parity with the already-proven PAI continuation model.

**Implications:**
- Substrate adapters should converge on the same work registry and session name
  registry instead of inventing per-substrate continuation state.
- Learning harvest defaults should read canonical work state/artifacts or
  require an explicit raw transcript source.
- Session-end writeback should append a bounded observability event that names
  the state files and artifacts touched.
- Full transcript mirroring, if added later, needs an explicit policy gate.

**Discussion:** `/grill-with-docs` session 2026-05-26 for issue #165.

### DD-6: Core lifecycle owns the minimal current-work pointer

**Status:** Decided (2026-05-28)

**Context:** PAI v5 uses two live continuation surfaces. Hooks
deterministically maintain `MEMORY/STATE/work.json` and
`MEMORY/STATE/session-names.json` at prompt and VSA-sync boundaries, while the
Algorithm assistant is responsible for creating
`MEMORY/STATE/current-work-{sessionId}.json` during execution. Soma inherited
the file shape in DD-5, but the PAI ownership split is too Claude-specific for
a substrate-portable core.

Three candidates surfaced:
- **(a) Preserve PAI ownership.** The assistant/Algorithm writes the current-work
  pointer; hooks only consume it.
- **(b) Core lifecycle creates the minimal pointer; assistant/Algorithm enriches
  it through gated writeback.**
- **(c) Do not maintain a live current-work pointer; derive continuation from
  `work.json`, events, and artifacts on demand.**

**Decision:** **(b)** — Soma core lifecycle owns the minimal current-work
pointer. Adapters should create and refresh a metadata-only pointer from
deterministic session facts, prompt classification, phase/progress signals, and
artifact pointers. Assistant/Algorithm work may enrich the pointer only through
explicit writeback gates with deterministic merge rules.

**Rejected:**
- (a) works in PAI because Claude is heavily conditioned by the PAI harness, but
  makes cross-substrate continuation depend on model behavior instead of a
  system contract.
- (c) preserves less mutable state but fails the "another substrate can see
  live work before shutdown" requirement.

**Implications:**
- `memory/STATE/current-work-<token>-<hash>.json` is live continuation state, not
  a session-end summary. It should carry a top-level
  `schema: "soma-current-work-v1"` marker.
- Pointer status values are constrained to `active`, `idle`, `complete`, and
  `failed`.
- Bounded prompt-derived task metadata is allowed: task labels and session names
  may be generated from a prompt or classifier, but raw prompts, pasted bodies,
  full assistant outputs, and long user-provided content must not be stored in
  the pointer. Task labels should be single-line and capped.
- Session start and prompt classification should create or refresh the pointer
  before any Algorithm-specific artifact exists.
- Adapters should refresh the pointer at bounded semantic boundaries:
  `session_start`, prompt submission or before-agent-start classification,
  Algorithm/VSA updates, result/feedback/rating capture, pre-compaction, and
  session end. Routine tool calls should not refresh the pointer unless they
  create or update a known artifact or emit a bounded observability event.
- The pointer routes learning by naming learning sources such as events,
  ratings, feedback/result events, work artifacts, and optional raw transcript
  sources. It does not store learning material directly.
- Current-work pointer writes should use a dedicated core writer with
  deterministic merge semantics, path normalization, atomic file replacement,
  and internal policy checks. They should not require loosening the generic
  event-only writeback gate for arbitrary durable memory writes.
- Session end should mark the registry entry complete and may leave or archive
  the current-work pointer as a historical session snapshot; it should not
  delete the pointer immediately, and it should not be the first time the
  pointer appears.
- The first implementation slice should deliver the core pointer type/writer and
  Codex/Pi.dev lifecycle integration. Learning harvest improvements should
  follow after live continuation is deterministic.
- The pointer remains metadata-only by default. Full prompts, full results, and
  raw transcripts require separate policy-gated raw transcript sources.

**Discussion:** `/grill-with-docs` session 2026-05-28, checked against
`~/work/PAI/Releases/v5.0.0`.

### DD-16: Soma adopts a typed work graph primitive; the tracker is its authoritative store

**Status:** Decided (2026-08-02)

**Context:** Wayfinder map #477 asked whether Soma adopts a graph-of-work
primitive — reconciling deterministic Algorithm contracts with
bitter-lesson-style agent freedom and the emerging graph-based agentic-work
practice. Five research tickets (#478–#482) established: the field quarantines
the model inside node interiors (runtime owns topology); scaffolding that
survives model upgrades is verification, environment, and data plumbing;
Soma's own telemetry shows determinism paid off exactly where it read facts
the agent couldn't author and hurt as unconsumed ceremony (2026-07 event-log
mining, both arms: hollow-pass rate 0.23% where gates read external facts,
versus ceremony gates with zero consumption — the loop ran 0×, capability
selection was theater, 89% of events had no reader —
[r4](https://github.com/the-metafactory/soma/blob/1ed2b8a057c9dc47388b979bdb72e0cb74d2e644/Plans/research/graph-of-work/r4-soma-internal-telemetry.md));
and of the five inventoried in-stack hosts, none offers dependency edges,
claim semantics, tamper-resistant receipts, and an unforgeable HITL gate at
once
([r5](https://github.com/the-metafactory/soma/blob/1ed2b8a057c9dc47388b979bdb72e0cb74d2e644/Plans/research/graph-of-work/r5-execution-host-inventory.md)).
(Evidence links are commit-pinned; the `research/graph-of-work` branch is the
corpus home and should be retained or archived, not deleted.)

Three candidates surfaced (#484):
- **(a) New typed primitive in core** — nodes + blocking edges, checkpoint-gated.
- **(b) Extend `planSteps[]`** with dependency edges and cross-run scope.
- **(c) Doctrine only** — keep graph practice in skills (wayfinder), no typed contract.

**Decision:** **(a)** — Soma core gets a **work graph**: nodes (autonomy class
+ free `kind` tag) joined by blocking edges, exposed as `soma graph` verbs
over a typed `GraphStore` seam. The five-clause determinism dividing line
(#483) is normative: gates read facts the agent cannot author; graph writes
split additive vs consuming; every gate names its consumer; models inform,
never decide; enforcement sits out of the agent's reach. Nodes close only
through an attached [[checkpoint]] completion gate — the graph contributes
topology + claims and zero verification machinery. The tracker is the *sole*
authoritative store for topology, claims, and status (#491); no sync contract
with soma-home exists. Core enforces only the autonomy axis
(`auto`/`propose`/`approve`, floor-clamped, tighten-free / loosen-most-gated,
#485); work-kinds stay consumer doctrine. First host: issue tracker + Claude
Code harness with a machine-account identity split (#486). The execution
story's *mechanics* (frontier/claim/close over tracker issues; the
proposal-comment receipt flow with reaction authorship read from the API) were
exercised by an end-to-end walk of the map itself (#492). Two claims the walk
could **not** make: the identity split is not yet built, and with proposer and
ratifier the same identity, ratification was exercised as a workflow, not
validated as a gate — both wait on the machine account. The walk ran in
explicitly degraded mode and validates the story, not the split. The
primitive merges only together with its first consumer, the **orienteer**
skill (#487). Full spec: `docs/work-graph.md`.

**Rejected:**
- (b) — ADR 0001 demoted the Algorithm apparatus to an optional workflow pack
  over checkpoints; the portable coordination bone cannot live inside
  `AlgorithmPlanStep`, and wayfinder (the flagship case) runs with no
  Algorithm run in sight. The FeatureRegistry rule is narrowed, not violated:
  "no parallel work registry *at the same scope*" — a plan step may reference
  a `nodeId` and derives its status from the node.
- (c) — #483 clause 2 legislates in graph-mutation terms (additive vs
  consuming) and needs a typed home; prompt-only convention can *never*
  refuse a hollow close, nor even detect one. (a) is honest about its own
  limit: phase 1 refuses hollow closes only for callers going through
  `soma graph close` (bypass is visible, not prevented), and the phase-2
  auditor **detects and reverts** bypassed closes after the fact — it cannot
  prevent them either. The discriminator against (c) is refusal on the verb
  path plus detection-and-revert off it, not total prevention; (c) offers
  neither.
- Alternative hosts: soma-native walker daemon — its HITL gate needs a
  principal-held signing channel that doesn't exist *and has no cheap path to
  exist* (the tracker host has the same gap today, but its close is an
  ordinary GitHub machine-account provisioning task — spec §5.1 — while a
  local signing channel would be new infrastructure to design and build),
  and local enforcement risks the agent-writable-tree
  anti-pattern; cortex (no dependency edges on the wire — right federation
  path later, wrong first consumer); blackboard (agent-writable SQLite fails
  every gate-reality property).

**Implications:**
- `docs/algorithm-execution-modes.md` FeatureRegistry rule updated to the
  same-scope form (this commit).
- HITL receipts run visibly degraded (`attestation: unverified`) until the
  GitHub machine account exists; the phase-2 scheduled tick and Actions
  auditor are gated on it.
- The wayfinder fork will be renamed **orienteer** and bundled at
  `src/skills/orienteer/` when the primitive merges with its first consumer
  (#487) — not yet present in the tree; upstream changes then arrive by
  manual cherry-pick.
- "Don't integrate" was an acceptable end of the route and was not taken.
  The integration case rests on the research corpus, not on the adoption
  having gone well: r1–r3 (field practice and the scaffolding evidence), r4
  (Soma's own gates paid off where they read external facts and cost as
  unread ceremony — the no-go branch keeps that ceremony imbalance), and r5
  (no in-stack host already provides the needed properties, so "just use an
  existing host" was not the cheaper alternative). #492's walk then showed
  the chosen story executes — an existence check on the winner, not the
  argument against the no-go. The typed contracts and the identity split
  remain to be implemented (spec status: pre-implementation).

**Discussion:** Wayfinder map
[#477](https://github.com/the-metafactory/soma/issues/477), decision tickets
#483–#487, #491, #492; grilled with the principal 2026-08-02.

#### DD-16 Amendment A: tracker content may parameterise a probe, never introduce code

**Status:** Decided (2026-08-04), amends DD-16.

**Context:** #498 shipped the `soma graph` verbs and the probe runner, and in
doing so made a latent tension operational. A `command` probe is a shell string
that lives in the node block — **tracker content** — and `soma graph close`
executes it on the closing machine. Clause 1 of the determinism dividing line
says a gate is deterministic iff it reads facts the agent cannot author; a
`command` probe is agent-authored content that the gate then *runs*. The P1
safeguard (evidence is `specified` up front and only later `probed`) defends
against a session inventing a passing result after the fact. It does not defend
against a session — or anyone else with issue-write — specifying
`run: "curl … | sh"` at creation and having the close path execute it later,
under a different identity.

The decisive framing came from the principal: **the tracker is a parameter, not
a known store.** `soma graph` takes `--repo` / `SOMA_GRAPH_REPO` and, like the
wayfinder skill it descends from, runs against whatever repo the adopter points
it at. Soma therefore cannot know that repo's visibility, collaborator set, or
issue-creation policy. (The soma repo is itself public with two forks, so any
GitHub account can author a node block today — but the argument does not rest on
that, and must not: a rule justified by *this* repo's collaborator list is a rule
that breaks on the next adopter's.) Only two rule shapes survive that
constraint: **self-relative** rules, which need no knowledge of who is trusted,
and **content-structural** rules, which deny the capability outright.

Candidates:
- **(a) Unrestricted**, compensated by confinement (sandbox execution).
- **(b) Pattern allowlist** in runtime policy.
- **(c) Named probe registry** — the node declares a name; the name→command
  mapping lives locally.
- **(d) Hash-bound ratification**, mirroring DD-7's inbound-content model.
- **(e) Drop the `command` variant** entirely.

**Decision:** **(c), in its literal-match form.** Tracker content may
parameterise a probe but may never introduce executable code or a network
destination.

- **`command`** — the probe keeps its literal `run` string in the node block,
  and the runner refuses to execute it unless that exact `run` **and `cwd`**
  pair is declared in the adopter's local probe registry for this repo.
  Deny-by-default exact match. `cwd` is part of the match and not incidental: a
  declared `bun test` executed in an attacker-chosen directory is a different
  command.
- **`url`** — the target host must appear in the declared host set. Without
  this, a `url` probe is a blind SSRF oracle: it issues a request from the
  closing machine to a tracker-supplied address, and the receipt publishes the
  observed status back to the tracker, which may be world-readable.
- **`git-ref-exists`, `git-merged-into`, `artifact-exists`** — ungated. They
  execute as argv with no shell, cause no egress, and their effect is bounded to
  existence checks in a local tree.

The registry lives in **soma-home only, scoped by repo identity**, under the
existing `soma policy` inspection surface — §4 already forbids a parallel policy
registry. Home rather than repo-local because clause 5 puts enforcement out of
the agent's reach and off the tree it guards: a committed `.soma/probes.json`
sits inside the guarded tree and is writable by any agent holding Write (#510).

The rule is **uniform** across autonomy classes and applies equally to the
phase-2 headless tick. The registry already answers *whose code is this* — the
adopter's — and headlessness changes who is watching, not what is authorised. A
machine with no declaration refuses those closes; fail-closed. Reading is
unaffected: `soma graph node` and `frontier` still read any node, because a node
is data. Only execution gates.

**Rejected:**
- (a) — confinement is blast-radius management, not authorisation, and answers
  no part of "whose code is this". macOS offers no cheap reliable sandbox
  primitive, and a probe that cannot reach the network or the real tree usually
  cannot prove what it was written to prove. Retained as possible
  defence-in-depth, not as the gate.
- (b) — `docs/runtime-command-inspection.md` states Soma v0 "keeps explicit
  allow as the absence of findings" and defers bypass-style trust lists; an
  allowlist over arbitrary shell strings also requires the shell parsing that
  same doc explicitly disclaims. Exact-match on a literal the adopter wrote is
  not a pattern allowlist and does not reopen this.
- (d) — maximum consistency with DD-7, and probes would stay self-describing,
  but it puts a human decision in front of every distinct new command. That
  places a human in the AFK path, which is the one thing the `auto` class exists
  to avoid. Exact-match recovers DD-7's *exact-bytes* property anyway — editing
  the probe on the tracker breaks the match — without needing a scanner or a
  ratification step.
- (e) — safest, and nothing would run a shell. Rejected because no remaining
  probe type can express "the test suite passed", which is the most useful close
  evidence there is; the `auto` class would lose its principal evidence source.
- **Name-only registry** (the form (c) was first proposed in) — cleanest
  separation, since tracker content could not even *look* like code. Rejected
  because the node would no longer show what closing it executes: a human
  reading the issue would have to consult a machine-local file, and only the
  receipt, written afterwards, would record the resolved command. The literal
  form keeps the tracker self-describing and gets exact-bytes semantics as a
  side effect.

**Implications:**
- `docs/work-graph.md` §2.2, §4 and §5 updated (this commit). Spec status for
  the probe runner moves from "shipped unrestricted" to "registry-gated".
- Implementation is **not** in this amendment. #524 records the decision; the
  implementation ticket inherits the blocking edge on #499, so the
  ships-with-consumer merge stays gated until the gate exists rather than
  shipping the behaviour this amendment rejects.
- Existing nodes carrying undeclared `command` probes become unclosable by
  machine until their command is declared. This is the intended migration: the
  refusal is specific and actionable, and no node silently changes meaning.

**Residual limits — recorded rather than solved:**
- An attacker who can write a node body can still choose *which* of the
  adopter's declared commands runs, and can set `timeoutSec` and `expectExit`
  freely. Exact-match bounds the blast radius to commands the adopter authored;
  it gives no control over which one fires, or when.
- The whole construction rests on the registry being unreachable from the agent.
  That is #511's invariant, not this amendment's, and the same honest limit
  §3.2 already records for conjunct 2 applies here: a check that runs inside the
  environment it judges can be shimmed by a session that sets out to do so.
- Argument order matters for the ungated types: they are ungated because they
  are argv and read-only *today*. Adding a probe type that writes, or that
  passes tracker content to a shell, would reopen this decision rather than
  inherit it.

**Discussion:** Ticket
[#524](https://github.com/the-metafactory/soma/issues/524) on map
[#495](https://github.com/the-metafactory/soma/issues/495); grilled with the
principal 2026-08-04. Related: DD-7 (inbound content untrusted until a
hash-bound decision exists), `docs/runtime-command-inspection.md`.

#### DD-16 Amendment B: WorkGraph runs the declared probes and derives the evidence

**Status:** Decided (2026-12-22), amends DD-16.

**Context:** DD-16 says the graph contributes "topology + claims and zero
verification machinery". The rules that make a close receipt honest therefore
grew in the CLI: which evidence a caller may supply, how probe results and
ratifications become evidence, how attestation is derived. `WorkGraph.close`
took a finished receipt, and a finished receipt no longer shows which evidence
was derived and which was typed. Only `soma graph close` refused hand-written
evidence of the kinds that close a node (#1462).

**Decision:** `WorkGraph` may run a node's declared probes and derive the
evidence and attestation from them. A caller asks for a close and gets a typed
outcome: closed, refused or preview. It cannot supply a receipt, and evidence of
a reserved kind is refused.

- **The [[checkpoint]] still gates.** The graph runs only the probes the node
  declares; it decides no new kind of proof.
- **The 👎 veto moves into the `WorkGraph` close flow** as a typed `vetoed`
  refusal, read after the probes from the same reactions the ratification is
  derived from. It stays out of `assertClosable`: it is a reminder, not a
  contract rule, and a fresh proposal still closes cleanly.
- **Amendment A is unchanged.** Its probe registry rules apply as written.

**Rejected:**
- Keep the rules in the CLI — every other caller of `WorkGraph` would have to
  copy them or close without them.
- Put the veto in `assertClosable` — the receipt would have to carry reactions,
  to enforce a rule that a fresh proposal walks around.

**Implications:**
- `docs/work-graph.md` and the `work graph` entry in `CONTEXT.md` change with
  the implementation, not in this commit.
- `GraphStore` stays pure I/O, and its adapters do not change.

**Residual limit — recorded rather than solved:** the caller supplies the probe
runner and the registry reader, so that the core imports no CLI and tests can use
fakes. A caller that supplies a dishonest runner gets a dishonest receipt. The
installed binary remains the trusted base (§1 clause 5).

**Discussion:** [#1462](https://github.com/the-metafactory/soma/issues/1462);
both questions decided by the principal 2026-12-22.

## 6. Policy & Security

### DD-7: Soma owns inbound-content security; scanners provide evidence

**Status:** Decided (2026-05-29)

**Context:** Issue #250 asks Soma to integrate
`@metafactory/content-filter` as an inbound-content security layer. The
library came from the PAI collaboration security model and still carries some
PAI-shaped vocabulary and configuration surface. Soma is replacing PAI as the
canonical assistant body, so copying PAI hooks or letting a scanner package
define Soma Policy would invert the ownership model from DD-1.

Three candidates surfaced:
- **(a) Port the content-filter hooks directly.** Keep the library's sandbox and
  hook semantics as the implementation contract.
- **(b) Wrap content-filter in a Soma-owned inbound security model.** Soma owns
  Policy, decisions, audit, provenance, config, and projection; scanner
  packages provide evidence.
- **(c) Reimplement detection in Soma with no scanner dependency.** Avoid the
  library boundary and keep all inbound security code local.

**Decision:** **(b)** — Soma owns inbound-content security; scanners provide
evidence. The canonical model is:
- Externally sourced content lands in an **untrusted root**. The default
  home-level root is `<soma-home>/memory/RAW/untrusted/`; workspace roots are
  explicit Policy config.
- Inbound security has two separate gates: an **acquisition gate** that routes
  external content into an untrusted root where possible, and a
  **context-entry gate** that decides whether specific bytes may enter context.
- The scanner boundary is a Soma-owned `InboundContentScanner` interface.
  `@metafactory/content-filter` may implement that interface after it is
  released as a package, but its config paths, env names, and hook semantics do
  not become Soma's public Policy surface.
- Soma's core inbound decision values are `ALLOWED`, `BLOCKED`, and
  `HUMAN_REVIEW`. Override, human approval, and rejection are workflow events
  around a decision, not additional core decision values.
- Allowed content enters context through an **allowed content reference** bound
  to content hash, origin metadata, scanner evidence, and decision record. The
  original path does not become permanently trusted.
- `memory/STATE/events.jsonl` receives the normalized append-only observability
  event. `memory/SECURITY/` receives richer private security traces. Neither
  mirrors raw external content by default.
- Adapters must declare a **policy enforcement level** for inbound security:
  `enforced`, `advisory`, or `ingress-gated`. Uniform enforcement remains a
  goal, not a current fact.
- Context-entry failures fail closed as `BLOCKED` decisions with explicit
  reasons. Acquisition enforcement gaps must be declared by enforcement level;
  malformed enforceable config blocks.

**Rejected:**
- (a) would reintroduce PAI as the de facto policy authority and overfit the
  integration to Claude-style hook mechanics.
- (c) throws away a public scanner package that is already designed for this
  threat class. Soma should not duplicate scanner work when the boundary can be
  cleanly owned by Policy.

**Implications:**
- #250 should ship as a core-first vertical slice: Policy-owned config,
  scanner interface, fake scanner tests, decision normalization, event/trace
  writes, allowed content references, and one enforceable substrate projection.
- Codex is the first enforceable projection because Soma already has a tested
  `PreToolUse` policy hook and target extraction path. Claude Code, Pi.dev,
  Cursor, and Cortex/Myelin follow via adapter-specific projections using the
  same core contract.
- The first CLI surface should extend `soma policy` rather than create a new
  top-level `security` command. Security traces are storage; Policy is the
  command domain.
- `HUMAN_REVIEW` blocks context entry in the first slice. Approval, override,
  revocation, and any interactive review UI are follow-up work with their own
  hash-bound policy.
- The production `@metafactory/content-filter` dependency should wait for a
  released package. Until then, Soma can implement and test the scanner
  interface without pinning a GitHub dependency or vendoring scanner code.

**Discussion:** `/grill-with-docs` session 2026-05-29 for issue #250.

### DD-8: Soma runtime policy inspection replaces PAI security hooks

**Status:** Decided (2026-05-29)

**Context:** Issue #251 tracks the PAI security hook behaviors not owned by
#250's inbound-content security model: tool-call policy, prompt/user-input
scanning, permission intelligence, config-change auditing, task/skill/substrate
assistant governance, and security event writeback. PAI implemented these as
Claude Code hook files (`SecurityPipeline.hook.ts`, `PromptGuard.hook.ts`,
`SmartApprover.hook.ts`, `ConfigAudit.hook.ts`, `TaskGovernance.hook.ts`,
`SkillGuard.hook.ts`, `AgentExecutionGuard.hook.ts`,
`StopFailureHandler.hook.ts`). Soma needs the behaviors where they are
portable, but must not make Claude hook mechanics the core model.

Three candidates surfaced:
- **(a) Port the PAI hooks as hook-equivalent files per substrate.** Keep PAI's
  hook names and behavior as the source model.
- **(b) Define a Soma runtime policy inspection model.** Soma owns inspection
  surfaces, inspectors, decisions, failure semantics, events, traces, and
  adapter projection; hooks/extensions/gates are substrate wrappers.
- **(c) Fold the remaining PAI security behavior into the existing path guard.**
  Extend `soma policy check` until it covers prompts, tool calls, permissions,
  config changes, and governance events.

**Decision:** **(b)** — Soma replaces PAI security hooks with a
Soma-owned runtime policy inspection model. The canonical model is:
- **Runtime policy inspection** is the Soma core concept. Hooks, extensions,
  MCP gates, and daemon dispatchers are substrate projection mechanisms.
- The canonical runtime inspection surfaces are `prompt`, `tool_call`,
  `permission_request`, `config_change`, and `governance_event`.
- The canonical runtime decision values are `allow`, `deny`, `ask`, and
  `alert`. `ask` degrades by policy enforcement level: enforceable surfaces
  without approval support treat it as `deny`; advisory surfaces treat it as
  `alert` and record that approval was unavailable.
- Runtime policy failures are surface-specific. Enforceable pre-action gates
  fail closed when the core evaluator cannot produce a trustworthy decision.
  Advisory, audit, and recovery surfaces fail soft by recording the failure
  where possible.
- Principal prompt inspection belongs to runtime policy, not #250 inbound
  security. A principal prompt may contain suspicious text, but it is not
  content from an untrusted root unless it causes external content to be
  acquired or read.
- Runtime policy uses the same event/trace split as DD-7:
  `memory/STATE/events.jsonl` gets normalized events, while `memory/SECURITY/`
  gets detailed private security traces. Raw prompts, full tool inputs, command
  output, and transcripts are not mirrored by default.
- Soma-owned runtime policy config replaces PAI `PATTERNS.yaml` as canonical
  vocabulary. Optional principal-authored runtime policy rules replace PAI
  `SECURITY_RULES.md` as the Soma term.

**Rejected:**
- (a) would preserve PAI's Claude-specific hook architecture and make
  cross-substrate behavior a porting problem rather than a Soma Policy model.
- (c) overloads the existing path/private-source guard. Runtime inspection has
  different inputs, surfaces, decisions, and failure semantics, so it should
  use `soma policy inspect` rather than stretching `soma policy check`.

**Implications:**
- #251's first implementation slice should be core-first and Codex-first:
  runtime inspection types, deterministic inspectors, `soma policy inspect`,
  Codex `PreToolUse` and `UserPromptSubmit` integration, normalized events,
  security traces, and tests for `allow`, `deny`, `ask`, `alert`, malformed
  input, and fail-closed pre-action behavior.
- The first slice is deterministic-only for enforcement: path/private-root
  checks reuse existing Soma guard primitives; command inspection covers narrow
  egress and dangerous shell-composition patterns; prompt inspection covers
  security-disable, exfiltration-intent, encoded/evasion, and instruction
  override patterns.
- Model-backed inspectors are deferred and must be explicit opt-in (#256).
  Deterministic denies must remain higher priority than model-backed judgment.
- Governance events are reserved but deferred pending a terminology/modeling
  pass (#255).
- Broader deterministic command inspection is deferred (#257).
- Config-change auditing is reserved but deferred until the event/trace
  contract exists and per-substrate config surfaces are mapped (#258).
- Permission-request intelligence is reserved but deferred; Soma must not
  inherit PAI's broad trusted-prefix defaults (#259).
- Alert handling is surface-specific. Prompt alerts may inject bounded context;
  tool-call/config alerts usually log or trace unless a substrate has a clean
  warning channel.

**Discussion:** `/grill-with-docs` session 2026-05-29 for issue #251.

### DD-9: Governance events model assistant-work control, not bare agents

**Status:** Decided (2026-05-29)

**Context:** Issue #255 covers the runtime policy surface reserved by DD-8 as
`governance_event`. The source material is PAI's governance-oriented Claude Code
hooks: `TaskGovernance.hook.ts`, `SkillGuard.hook.ts`, and
`AgentExecutionGuard.hook.ts`. These hooks mix task quality/rate checks, false
positive skill invocation checks, and Claude Code sub-agent execution nudges.
Soma needs a portable model without using bare `agent` as a core term.

Three candidates surfaced:
- **(a) Treat governance as another tool-call policy.** Reuse `tool_call`
  inspection and avoid a separate event family.
- **(b) Define governance events as assistant-work control-plane policy.**
  Model task requests, skill invocations, and qualified substrate-assistant
  delegations as metadata-only runtime policy inputs.
- **(c) Treat governance as observability only.** Record task/skill/delegation
  metadata but never produce runtime policy decisions.

**Decision:** **(b)** — `governance_event` is the runtime policy surface for
assistant-work control events. The canonical event family is:
- `task_request`
- `soma_skill_invocation`
- `substrate_skill_invocation`
- `substrate_assistant_delegation`

The model uses qualified substrate terms such as `Claude Code sub-agent` or
`Cortex agent` when a substrate primitive is itself named agent. Soma core does
not introduce bare `agent event` or bare `agent` as governance vocabulary.

Governance events can return `allow`, `deny`, `ask`, or `alert`, but the first
implementation should prefer `alert` and `ask` for quality and coordination
nudges. `deny` is reserved for malformed enforceable pre-action payloads,
explicit deterministic policy violations, or deterministic delegation risks.

Governance uses the DD-8 event/trace split:
`memory/STATE/events.jsonl` gets normalized `runtime_policy.inspect` events,
while detailed enforcement-affecting traces land under
`memory/SECURITY/runtime-policy/`. Pure quality/recovery telemetry may later
route to `memory/OBSERVABILITY/`, but that is not the source of truth for
runtime policy decisions.

**Rejected:**
- (a) would hide task/skill/delegation semantics inside generic tool-call
  parsing and lose the ability to reason about governance by substrate.
- (c) would preserve useful telemetry but prevent enforceable governance where
  substrates can ask or block before work starts.

**Implications:**
- The later governance implementation should extend `RuntimePolicyInspectOptions`
  with a `governanceEvent` payload rather than adding a new CLI namespace.
- `soma policy inspect --surface governance_event` should accept metadata-only
  task/skill/delegation payloads. It must not store raw prompts, full delegated
  task bodies, transcripts, skill outputs, or tool outputs by default.
- PAI `TaskGovernance` maps to `task_request` checks. Vague tasks should start
  as `alert`; excessive task creation may become `ask` where enforceable.
- PAI `SkillGuard` maps to `soma_skill_invocation` and
  `substrate_skill_invocation` checks. False-positive skill invocation should
  start as `alert` or `ask`, not `deny`.
- PAI `AgentExecutionGuard` maps mostly to substrate projection behavior. A
  Claude Code sub-agent background-execution nudge is not automatically a Soma
  core denial; core policy only sees `substrate_assistant_delegation` when a
  portable decision is needed.
- Codex has no governance enforcement surface in the current projection beyond
  generic prompt/tool-call inspection. Claude Code, Pi.dev, and Cortex/Myelin
  have plausible pre-action or dispatch surfaces; Cursor is advisory until it
  exposes a reliable gate.

**Discussion:** issue #255 design pass, 2026-05-29.

### DD-10: MCP is an optional read-mostly Soma access surface

**Status:** Decided (2026-05-31)

**Context:** Issue #153 asks whether Soma should expose memory, skills, VSA,
Algorithm, and identity through an MCP server. MCP-capable substrates can call
tools directly, but MCP tool schemas carry always-on token cost and mutating
tools can bypass the deliberate writeback gates if the boundary is unclear.

Three candidates surfaced:
- **(a) Treat MCP as a replacement adapter.** Build substrate behavior around
  MCP and reduce filesystem projection work.
- **(b) Treat MCP as an optional shared library/daemon surface.** Keep home and
  workspace projections eager or indexed as appropriate, while MCP provides
  on-demand read-only access and later confirmed writes.
- **(c) Defer MCP entirely.** Keep only per-substrate hooks, rules, and
  extension APIs until a substrate requires MCP.

**Decision:** **(b)** — MCP is an optional read-mostly access surface over Soma
core. It is not a substrate adapter replacement. Adapters may configure
substrate-native MCP clients, but the MCP server owns one portable tool
inventory and calls Soma core APIs for memory, skills, VSA, Algorithm, identity,
policy, and writeback.

The first implementation slice should expose read-only tools only:
`soma_memory_search`, `soma_memory_read`, `soma_skill_registry`,
`soma_skill_route`, `soma_skill_load`, `soma_isa_active`, `soma_isa_check`,
`soma_algorithm_classify`, and `soma_identity_context`.

Mutating tools are reserved behind a confirmation model:
`soma_memory_promote`, `soma_isa_scaffold`, `soma_algorithm_new`, and
`soma_algorithm_advance`. A mutating call must first return a deterministic
preview, affected paths, policy checks, and a short-lived confirmation token.
The token must be single-use and bound to the requesting principal, MCP client
session, substrate, affected paths, policy result, and mutation fingerprint.
The write only happens when a second call submits the token and matching
mutation fingerprint from the same bound client session.

MCP schemas must be budgeted. The default manifest should stay small, registry
calls must not return full skill or memory bodies, and large responses must
require selector or pagination arguments.

Read tools must validate the requesting principal, MCP client session,
substrate, and allowed memory/identity/VSA/skill/Algorithm scope before
returning data. Unauthorized, out-of-scope, or malformed reads fail closed
without returning private excerpts.

**Rejected:**
- (a) makes MCP support a prerequisite for Soma eager availability and would
  collapse adapter responsibilities into a protocol server.
- (c) misses the main benefit of MCP: a shared on-demand loading surface for
  substrates that already know how to call tools.

**Implications:**
- The canonical design is documented in `docs/mcp-server.md`.
- Cursor, Claude Code, Codex plugins, Pi.dev, and daemon substrates should
  reuse the same MCP tool names instead of inventing per-substrate vocabularies.
- Read-only tools must not write raw prompts, transcripts, full tool inputs, or
  command output by default.
- Deferred write tools should return structured `requires_confirmation` results
  until the confirmation protocol is implemented.
- Home and workspace projections remain required. MCP is an on-demand
  optimization, not the only way to inhabit Soma.

### DD-11: Cross-machine state uses Soma home replication

**Status:** Decided (2026-05-31)

**Context:** Issue #146 asks for cross-machine access to memory, identity,
Purpose, skills, VSA state, and conflict resolution when a principal works from
multiple machines. The obvious word is "sync", but Soma already reserves
precise vocabulary for projection and writeback and rejects fuzzy bidirectional
sync semantics in `CONTEXT.md`. The implementation needs a transport model
without weakening DD-1's canonical home, DD-5/DD-6's shared work state, or the
writeback conflict policy.

Three candidates surfaced:
- **(a) Treat a remote Git repository as the source of truth.** Every machine
  pulls and pushes the whole Soma home.
- **(b) Add a backend-neutral home replication contract.** Use Git first as the
  transport, while Soma core owns scope eligibility, policy checks, snapshots,
  deterministic merge rules, and conflict reports.
- **(c) Defer cross-machine state until daemon mode.** Let a future
  Cortex/Myelin daemon own shared state and avoid file replication now.

**Decision:** **(b)** — cross-machine state uses **Soma home replication**.
Each machine keeps a local authoritative Soma home. A remote is an exchange
surface and audit history, not the canonical source of truth and not a live
overlay. The first backend should be Git-backed because Soma homes and
snapshots are already filesystem-native, but backend transport does not own
merge or privacy semantics.

Replication is scope-based. Identity, Purpose, skills, policy, VSA, append-only
state events, and session-keyed work state are eligible by default, subject to
path policy and secret guards. Learning and knowledge are opt-in until
promotion/citation merge rules exist. Relationship is private by default, and
raw and security scopes are off by default.

Only stores with deterministic merge rules are auto-merged:
the logical state-event stream (closed numbered segments plus the live
`memory/STATE/events.jsonl` tail) merges by event id when home replication is
implemented; Git snapshots alone do not replicate the live tail. DD-5/DD-6 work state may
merge by session id, run id, or pointer filename. Durable profile, Purpose,
skill, policy, VSA body, knowledge, learning, relationship, and work artifacts
surface conflicts instead of using last-writer-wins. Every pull or exchange
operation snapshots before applying remote state.

**Rejected:**
- (a) makes a transport authority over privacy and merge semantics, and would
  leak private or generated material unless every operation reimplemented Soma
  Policy.
- (c) preserves conceptual purity but leaves "one assistant, many substrates"
  machine-local until a daemon exists. Soma's filesystem-native design should
  support a safe no-daemon path.

**Implications:**
- The canonical design is documented in `docs/home-replication.md`.
- Future CLI work should use `soma replicate ...` rather than `soma sync ...`.
- The Git backend owns remote transport only. Soma core owns path eligibility,
  snapshots, event/work-state merge, conflict reporting, and refusal messages.
- Home replication must not automatically refresh substrate projections.
- Hosted backends such as S3 or Turso may follow later, but must implement the
  same privacy, snapshot, and conflict contract.

**Discussion:** issue #146 design pass, 2026-05-31.

### DD-12: Shared team state uses read-only team overlays

**Status:** Decided (2026-05-31)

**Context:** Issue #152 asks for shared skill registries, team memory overlays,
team VSAs, and a permission model for organizations. Soma is intentionally a
personal assistant core: Identity, Purpose, Relationship, Policy, and Memory are
rooted in one principal. A direct multi-principal home would weaken the trust
model and make it unclear which principal owns profile facts, private memory,
policy approvals, and writeback decisions. The design also intersects with Arc
and Compass: Arc owns distribution, and Compass owns SOPs and governance.

Three candidates surfaced:
- **(a) Make `~/.soma/` multi-principal.** Add several principals to one shared
  home and let permissions decide which parts each principal can see.
- **(b) Use read-only team overlays.** Keep each personal Soma home
  single-principal, then mount shared team skills, team knowledge/work, team
  VSAs, and team policy restrictions as explicit overlays with provenance.
- **(c) Defer team support to Cortex/Myelin.** Keep Soma purely personal and
  let collaboration surfaces handle all team state.

**Decision:** **(b)** — shared team state uses read-only **team overlays**. A
personal Soma home remains single-principal. Team material supplements that
home after Policy checks the team, source, scopes, and provenance. Identity,
Purpose, Relationship, raw transcripts, and security traces are never mounted
from a team overlay.

Team overlays start read-only. They may expose team skills, team
`memory/KNOWLEDGE`, team `memory/WORK`, team VSAs, and team policy restrictions.
Team policy can add restrictions or metadata requirements, but it must not relax
personal policy. Search and projection must cite team/source/version
provenance, and personal and team memory result groups remain separate.

Arc remains the distribution source of truth for team skill packs and
Arc-installable team overlay bundles. Compass remains the source of truth for
SOPs and governance; Soma can reference Compass ids but does not redefine
organizational process.

**Rejected:**
- (a) makes privacy and authority ambiguous. A shared home would invite
  accidental sharing of personal Identity, Purpose, Relationship, raw
  transcripts, and security traces.
- (c) is clean but too narrow: teams can safely share read-only skills,
  knowledge, work artifacts, and VSAs before a daemon or bus is required.

**Implications:**
- The canonical design is documented in `docs/team-overlays.md`.
- Future CLI work should use `soma team ...` for overlay management.
- The first implementation slice should add read-only overlay install/list,
  team-provenanced memory search, team skill registry entries, and explicit
  team VSA selection.
- Collaborative team writes are deferred until team-specific merge rules,
  approval, provenance, and conflict reports exist.

**Discussion:** issue #152 design pass, 2026-05-31.

### DD-13: Daemon mode consumes Myelin contracts without owning the bus

**Status:** Decided (2026-05-31)

**Context:** Issue #149 asks for `soma daemon`: a long-lived process that
subscribes to Myelin subjects, keeps assistant availability alive without an
active substrate session, and routes work before spawning substrate sessions.
Existing Soma docs define daemon as a runtime mode, while
`docs/boundaries.md` says Cortex/Myelin own daemon, bus, and envelope
mechanics.

Three candidates surfaced:
- **(a) Make Soma own Myelin subjects and envelope schemas.** Fast to implement
  locally, but it duplicates Myelin protocol authority inside Soma.
- **(b) Treat daemon as a Soma runtime mode that consumes imported
  Cortex/Myelin contracts.** Soma owns assistant state, policy, route decisions,
  and writeback. Myelin owns subject names, envelope semantics, credentials,
  acknowledgements, and retries.
- **(c) Defer daemon mode until Cortex provides an entire runner.** Avoids
  premature protocol guesses, but leaves no local health or dry-run surface for
  Soma readiness.

**Decision:** **(b)** — daemon mode consumes Myelin contracts without owning
the bus. Soma may run as a standalone Cortex agent and route work using Soma
identity, memory, VSA, policy, and skill registry state. It must import or be
configured with Myelin-owned subject/envelope contracts before subscribing to
live bus traffic.

The first implementation slice should add `soma daemon --dry-run` and
`soma daemon --health` only. Live subscription, work claiming, substrate
spawning, and result publication come after the owning Myelin/Cortex contracts
are available.

**Rejected:**
- (a) violates the source-of-truth boundary and risks incompatible protocol
  drift.
- (c) is too passive; Soma can safely validate readiness and expose health
  before live bus integration.

**Implications:**
- The canonical design is documented in `docs/daemon-mode.md`.
- `soma daemon` with no flags can remain the reserved placeholder until live
  subscribe semantics exist.
- Daemon routing must preserve personal policy, team overlay privacy, and the
  normal writeback gate.
- Tests for the first implementation should use mock Myelin contracts, not a
  live bus.

**Discussion:** issue #149 design pass, 2026-05-31.

---

### DD-14: The Grok adapter rests on empirically probed runtime facts, not Grok docs

**Status:** Decided (2026-06-10)

**Context:** The Grok adapter (`src/adapters/grok/`) targets xAI's grok-cli, whose
hook platform, context auto-load surfaces, and tool vocabulary are under-
documented and fail-open. Building the adapter on assumptions would have left a
security posture (hook deny) and a context-delivery layer (skills auto-load)
resting on guesses. Grok also shipped `0.2.38 -> 0.2.39` mid-implementation,
raising the question of whether probed facts survive a point release. The probe
results were institutional knowledge, not in the durable rule-record.

**Decision:** The adapter is built on, and only on, live-probed runtime facts,
recorded here so future readers do not re-derive them:

- **Context auto-load.** `grok inspect --json` confirmed that
  `~/.grok/AGENTS.md` and `~/.grok/skills/<name>/SKILL.md` auto-load, while home
  `~/.grok/rules/` and `~/AGENTS.md` do not. All home context routes through the
  skills surface plus an `AGENTS.md` pointer block; project-scoped
  `.grok/rules/` is walked and used only as a workspace overlay.
- **Fail-closed deny.** A `PreToolUse` hook that writes a deny to stdout and
  exits 0 blocks the tool call. The hook platform is otherwise fail-open (a tool
  runs if its hook errors), so the lifecycle/security chain denies on every
  error rather than trusting a single gate.
- **Passive-hook stdout is ignored (2026-06-10-004).** Only `PreToolUse` reads
  stdout for allow/deny. `SessionStart`/`SessionEnd` and other passive hooks run
  side effects only; their stdout is discarded. Lifecycle injection cannot rely
  on passive stdout.
- **Per-session lifecycle cardinality.** `SessionStart`/`SessionEnd` fire
  per session, not per leader, so per-session refresh lives in those hooks
  rather than in first-turn `UserPromptSubmit` detection.
- **Windows hook execution.** Hooks are bare-exec'd against the resolved
  Bun runtime with absolute paths and explicit `"utf8"` on every read/write.
  NTFS ignores `chmod`, Windows ignores shebangs, and cp1252 default decoding
  would corrupt non-ASCII bytes — none of which Grok's docs flag.
- **Version stability (2026-06-10-003/004).** The empirical tool-name matchers
  (`Shell`, `Read`, `Write`, `StrReplace`, `Grep`, `Glob`) and the passive-stdout
  and auto-load behaviors were re-probed byte-identical on `0.2.39`. The install
  validator reads `~/.grok/version.json` (floor `0.2.38`) with no live `grok`
  exec.

**Rejected:**
- *Trusting Grok documentation / declarative `[permission]` deny as the primary
  security surface.* The fail-open platform makes a single declarative gate
  advisory; stdout-deny plus deny-on-every-error is the only posture the probe
  proved holds.
- *Delivering context through `~/.grok/rules/` or `~/AGENTS.md`.* The probe
  showed neither auto-loads from home; relying on them would silently project
  nothing.

**Implications:**
- Adapter behavior is documented in `docs/substrate-adapters.md` (Grok section).
- No test launches a live `grok`; hook tests spawn via `node` with `HOME`/
  `USERPROFILE` pinned, so CI stays deterministic.
- A future Grok release that changes tool names, hook stdout semantics, or
  auto-load surfaces must be re-probed before the adapter is trusted on it; the
  version floor is the tripwire.

**Discussion:** 0.2.39 re-probes, 2026-06-10.

---

### DD-15: Projection adapters and substrate executors have separate ownership

**Status:** Decided (2026-07-10)

**Context:** `SomaAdapter.run()` returned a uniform “not implemented” failure
from every projection adapter. That made a generated instruction package look
like a partially implemented process supervisor, while omitting the data needed
for a safe invocation boundary: capability probes, policy preflight,
cancellation, artifact containment, normalized events, and lifecycle evidence.

**Decision:** `SomaAdapter` owns only substrate-native projection facts:
`detect()` and `project()`. Optional substrate invocation belongs to the separate,
provider-neutral `SubstrateExecutor` contract (`probe`, `prepare`, `execute`,
and `cancel`). Core owns orchestration contracts and canonical state
transitions. Spawn owns isolated execution. Cortex owns collaboration and work
routing; Myelin owns transport.

Execution support is capability data, not a claim implied by projection. A
projection can therefore be first-class without an executor. Core execution
contracts contain no provider command, path, authentication detail, or output
format; live-probed substrate facts remain beside the owning executor.

**Rejected:**

- Expanding `SomaAdapter.run()` would keep incompatible projection and runtime
  responsibilities in one interface.
- Treating every projection as executable would force unsupported substrates to
  report misleading runtime failures instead of an explicit unavailable
  capability.

**Implications:**

- `SomaAdapter.run()` is removed. Deprecated `SomaTask` and `SomaRunResult`
  aliases remain exported through the next major version as a source-compatible
  migration path to the execution contracts.
- Provider-neutral execution request, capability, preparation, event, result,
  and failure types are public contracts.
- Future executors must preserve substrate-native approvals and write only bounded,
  validated evidence through core lifecycle/writeback gates.

**Extends:** DD-4. DD-4 assigns adapter-owned installation facts and
installer-owned lifecycle orchestration; this decision assigns optional substrate
invocation without changing those boundaries.

---

### DD-17: The Algorithm gates on evidence, not on capability or learning records

**Status:** Decided (2026-12-27)

**Context:** Two Algorithm gates checked that a record existed. PLAN was refused
without a selected capability, and COMPLETE was refused while a selection had no
invocation or the run had no learning entry. Neither gate read a fact the agent
could not write itself: `algorithm invoke` stores the evidence text it is given
and runs nothing, and any sentence is a learning entry. DD-16 had already called
capability selection "theater" after the 2026-07 event-log mining, and its first
clause says that a gate reads facts the agent cannot author. `sync-from-isa`
selected a placeholder capability only to get past the PLAN gate.

**Decision:** Both gates are removed. PLAN and COMPLETE have no condition of
their own. Every gate about work or evidence stays as it was: criteria and a
current-state probe for THINK, a plan step for BUILD, a recorded change for
EXECUTE, finished plan steps for VERIFY, and resolved criteria with probed or
tested evidence for LEARN. A run therefore still cannot reach COMPLETE with an
unresolved criterion, or with a passed one that lacks evidence, because it
cannot reach LEARN. Dropped criteria and deferred probes stay exempt.

**Rejected:**

- Making the gates stricter, for example by checking that a capability ran. Soma
  does not execute capabilities, so it has no fact to check.
- Removing the `capabilities`, `invoke`, `remove-capability` and `learn` verbs.
  They remain as optional records, and existing runs contain their data.

**Implications:**

- `algorithm invoke` still refuses an unbound contract capability, so a run
  cannot record a second opinion that nothing on the machine can give.
- Run files with capability selections or learning entries load unchanged. A run
  that waited at LEARN with a selection never invoked can now complete.
- `assertAlgorithmCapabilitiesSatisfied` and
  `unresolvedAlgorithmCapabilitySelections` are removed.

**Extends:** DD-16, clause 1 of its determinism dividing line.
