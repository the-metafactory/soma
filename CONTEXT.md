# Soma — Context

Glossary of the domain language. One canonical term per concept. No implementation details.

---

## substrate

The substrate that Soma projects into. Examples: Claude Code, OpenAI Codex, Pi.dev, Cortex/Myelin.

Each substrate exposes its own primitives (system prompt, hooks, extensions, instruction files, tool surfaces). Soma is substrate-neutral; adapters translate Soma into substrate-native shape.

**Not synonyms:** Do not use `harness`, `host`, `runtime`, `platform`, `agent runtime` in Soma docs or code. `substrate` is the only word. `host` remains allowed only for a network hostname, such as a forge host in a ref or probe-registry key.

**Why:** Coheres with the biological metaphor (Soma = cell body, substrate = medium it lives in). Already entrenched in `docs/architecture.md`, `docs/boundaries.md`, `docs/substrate-adapters.md`, and TypeScript types (`SomaAdapter`, `buildClaudeCodeContext`). `harness` implies strap-in/constraint; `substrate` implies a medium Soma inhabits, not a strapped-in process.

---

## project (verb) / projection (noun)

The canonical act of mapping Soma state into substrate-native shape, and the artifact that results.

A **projection** is what a [[adapter]] writes into a substrate so Soma is present there. Examples: `~/.claude/CLAUDE.md`, `~/.codex/AGENTS.md`, `~/.pi/agent/extensions/soma.ts`, plus their accompanying context files.

**Not synonyms:** Do not use `translate`, `render`, `build context`, `emit`, `compile`, `serialize` as glossary terms for this act. `project` / `projection` is the only pair.

**Internal function naming:** `buildCodexContext`, `buildClaudeCodeContext`, `buildPiDevContext` are acceptable internal function names but should be read as "build the projection for X". Future renames may align them to `projectInto*`.

**Why:** Already the most-used verb in `docs/naming.md`, `docs/boundaries.md`, `docs/substrate-adapters.md`. Other verbs (`render`, `translate`, `build`) leaked in over time and create fuzzy synonyms. One verb keeps reasoning about projection lifecycle clean.

---

## install (verb)

The user-facing CLI action that makes Soma available by default in a substrate. Triggers a [[project|projection]] into the substrate's home directory.

```bash
soma install codex --apply
soma install pi-dev --apply
soma install claude-code --apply
```

**Distinct from `project`:** `install` is the one-time setup event the user runs from the terminal. `project` is the recurring act of mapping Soma state into substrate-native shape — it happens during install, on update, and (optionally) on Soma state change.

**Not synonyms:** Do not use `setup`, `bootstrap`, `attach`, `bind`, `register` for the CLI command. `install` is the only word.

**Why:** Users already say "install" for adding software to a system. README and CLI already use it. Splitting the install-event abstraction from the project-mapping abstraction keeps the user surface familiar while letting the engine talk about projection cleanly.

---

## Soma (whole-system noun)

The durable, portable assistant body. The thing that gets [[project|projected]] into a [[substrate]].

When you want to speak about "the whole assistant" — its identity, purpose, verification, skills, memory, policy, and learning together — the noun is **Soma**, not `identity`, not `assistant`, not `context`.

Examples of correct usage:
- "Soma projects into substrates."
- "Soma is filesystem-native at `~/.soma/`."
- "The user installs Soma into Codex."

**Distinct from:** the [[Identity]] layer (one narrow component inside Soma — profile, voice, personality), and from the named [[assistant]] persona that Soma carries (Ivy, Cedar, etc.).

---

## Identity (layer, narrow)

The one Soma layer that stores **who the principal is and who the assistant is**: profile facts, communication preferences, personality metadata, and optional voice metadata.

Use capital `I` and the qualifier `Identity layer` when ambiguity is possible. Never use `identity` to mean the whole [[Soma]].

**Why narrow:** Already specified this way in `docs/architecture.md` and `src/` types. Widening it would force renames across code and create a synonym fight with `Soma`.

---

## presence

Soma's **living existence inside a session** of a substrate. Distinct from [[project|projection]], which is the static artifact on disk.

- **Projection** = the files an [[adapter]] writes (`~/.claude/CLAUDE.md`, `~/.codex/AGENTS.md`, etc.). Static. Inspectable with `ls` and `cat`.
- **Presence** = what the running agent experiences when those files are loaded into its context. Dynamic. Visible only at runtime.

Use this term when reasoning about runtime behavior (e.g., "Soma's presence in Claude Code includes the system prompt append and the loaded statusline; in Codex it is the AGENTS.md content surfaced into the developer instruction.").

**Why introduce it:** Without `presence`, "projection" gets stretched to cover both the static artifact and the runtime experience, which produces fuzzy reasoning about what changes when (re-project on file change vs re-load on session start).

---

## compartment

One of the seven named subdivisions of [[Soma]]. Each compartment holds a coherent slice of the assistant body.

The seven compartments:

1. **Identity** — principal profile, assistant profile, voice, personality
2. **Purpose** — mission, goals, principles, commitments (the source of [[intent]])
3. **Verification** — the articulation and verification of done; holds [[VSA]]s and [[checkpoint]]s
4. **Skills** — portable capability folders
5. **Memory** — work, knowledge, learning, relationship, state stores
6. **Policy** — security, privacy, permission, evidence and audit rules
7. **Learning** — captured learnings, signals, performance feedback

**Not synonyms:** Do not use `layer`, `store`, `domain`, `component`, `module`, `section`, `part` as glossary terms for these. `compartment` is the only word.

Within the **Memory** compartment, the `work/knowledge/learning/relationship/state`
stores hold curated free-form material. The **memory-note subsystem** is a
further store *within* Memory (not a new compartment): schema-governed,
single-fact, trust- and decay-tracked notes. Mechanics (paths, frontmatter, the
`soma memory write|verify` surface) live in `docs/architecture.md`.

**Why:** Coheres with the cellular metaphor (a cell body has compartments — nucleus, mitochondria, etc., each doing its own job, not stacked or ordered). Captures the right shape: seven peer subdivisions, each with its own contract, no implied ordering. `layer` implies a stack (wrong); `store` implies storage and breaks for Policy and Learning; `domain` collides with DDD vocabulary already in use across the codebase.

---

## communication contract

The [[compartment|Identity]] artifact that governs **how the assistant talks**: positive and negative patterns, the banned-phrase list, [[reference code]] families, and aliases. Lives at `~/.soma/profile/communication.md` and projects verbatim into every [[substrate]].

Identity owns "voice, personality", which is exactly what this is. Its sibling is the [[behavioral policy]], which governs what the assistant may *do*. One rule, one home: a habit of speech goes here, an operational boundary goes there.

**Not synonyms:**
- `system prompt` — the substrate-side mechanism a contract may ride on (Pi's appended prompt, Claude Code's rules dir), not the artifact. Soma authors a contract; substrates carry it.
- `style guide`, `tone` — informal glosses. The contract is a verbatim-projected artifact, not advice filed somewhere. How it arrives differs by [[substrate]]: Pi.dev injects it into the system prompt so it is present on every turn, auto-discovered rules directories load it as session context, and the rest carry a "read this when present" instruction. Soma parses nothing out of it either way: its sections work by being read.
- [[behavioral policy]] — the Policy-compartment sibling. Distinct: conduct vs. speech.

**Why:** the highest-leverage place to change how an assistant communicates is the surface present on every turn, and Soma already owns exactly one such surface per substrate. Making it a compartment artifact rather than per-substrate configuration is what makes the contract portable. Projection is verbatim because the file is the principal's prose and a renderer round-trip loses authored nuance.

---

## taste index

The [[compartment|Identity]] artifact that says **what the principal likes and what good looks like** in the things the assistant makes: stack, writing, visual work, reports, brands. It is `profile/taste/index.md` in the Soma home and projects into every [[substrate]]. The files beside it hold the detail, and a session opens one when the work touches it.

**Not synonyms:**
- [[communication contract]] — how the assistant talks. Taste is about what it makes.
- [[behavioral policy]] — what the assistant may do. Taste carries no permission and no guard.
- `style guide` — an informal gloss.

---

## behavioral policy

The [[compartment|Policy]] artifact holding cross-substrate rules for **what the assistant may do**: verification, scope discipline, permission boundaries, external-content handling. Lives at `~/.soma/policy/behavior.md`; its `## Heading` sections project as advisory lines into every substrate's policy projection.

Principal-authored, and therefore the inverse of the SelfHealing doctrine, where the TypeScript module is authoritative and the markdown mirrors it. Here the markdown is the source and the module only reads it. `soma init` does not create the file: Soma projects conduct rules the principal wrote, or none.

**Not synonyms:**
- `runtime policy` / `policy enforcement level` — the mechanism-level surfaces that *enforce*. The behavioral policy is advisory and prompt-level.
- [[communication contract]] — the Identity-compartment sibling. Distinct: speech vs. conduct.
- `SelfHealing doctrine` — soma-shipped doctrine that also projects into the advisory list, but is owned by code, not the principal.

**Why:** the file predates its wiring — it shipped in the 2026-07 PAI migration carrying its own note that "substrate instruction files carry them by hand" until an adapter read it. A principal-authored rule that no substrate receives is worse than no rule, because it reads as active.

---

## reference code

A short code (`F1`, `O2`, `D3`) labelling one finding, option, risk, question, action, or decision, stable for the life of a conversation, so the principal can answer `keep D1, reject O2, answer Q1` instead of re-quoting. Families are declared in the [[communication contract]]; instances are recorded against an Algorithm run with `soma algorithm ref` and closed with `soma algorithm resolve`.

`C` and `P` are **reserved** — `C1` is a [[checkpoint|criterion]] and `P1` an Algorithm plan step — and recording a code under either letter is refused. The refusal lives at the write path only: a [[communication contract]] that declares `C` is harmless, because a collision can only occur when a code is recorded, and a prose file on the home-load path must never be able to fail `install`. `D` codes additionally mirror into the run's decisions log rather than opening a parallel record.

**Not synonyms:**
- `criterion id` / `plan step id` — the reserved space. A reference code is conversational; those are VSA and plan structure.
- `citation`, `footnote` — a reference code is addressable and writable, not a pointer to a source.
- [[checkpoint]] **verdict** — a reference *verdict* (`kept`/`rejected`/`answered`/`done`/`dropped`) is an ungated conversational disposition: no evidence required, no completion gate, revisable at will. A checkpoint's verdict is evidence-gated verification. The words collide; the concepts do not, and `dropped` appearing in both spaces is coincidence, not shared meaning.
- `soma graph close` — `soma algorithm resolve` records a disposition. Only a [[work graph]] node *closes*, and only through its attached checkpoint's completion gate.
- work-graph **ref** (`forge:host/path#N`) — a node's location on a tracker. `soma algorithm ref` names a reference code; the words collide, the concepts do not.

**Why:** without durable storage a reference code is display formatting. Storing it makes `keep D1` a write, which is the only version of the idea that survives past the current context window.

---

## inbound security decision

A [[Policy]] decision about whether externally sourced content may enter substrate context from an [[untrusted root]].

Allowed decisions are `ALLOWED`, `BLOCKED`, and `HUMAN_REVIEW`. Content scanners may provide evidence, but Policy owns the decision and its audit semantics. Override, human approval, and human rejection are workflow events around the decision, not additional decision values.

**Not synonyms:** Do not use `filter result` to mean the Policy decision. A filter result is scanner evidence; an inbound security decision is Soma's authorization outcome.

**Why:** Soma integrates scanners without letting scanner-specific vocabulary become the core policy model. The same decision must project into substrates with different enforcement capabilities.

---

## inbound content scanner

A replaceable scanner that evaluates externally sourced content and returns evidence for an [[inbound security decision]].

An inbound content scanner does not decide Policy, write audit events as the source of truth, or define substrate enforcement semantics. Those remain Soma responsibilities.

**Not synonyms:** Do not call this the `content-filter` layer. `@metafactory/content-filter` may implement the scanner interface, but the interface is Soma-owned.

**Why:** Keeps PAI-shaped library vocabulary out of Soma's core policy model while still allowing a public scanner package to do the detection work.

---

## policy enforcement level

An adapter-declared statement of how strongly a substrate can apply a Soma [[Policy]] rule at runtime.

Allowed levels are `enforced`, `advisory`, and `ingress-gated`. `enforced` means the substrate can synchronously block the action. `advisory` means Soma can project rules or instructions but cannot reliably block. `ingress-gated` means Soma can block content before it becomes a routed artifact, even if it cannot control every editor or tool read.

**Not synonyms:** Do not use `supported` to imply enforcement. A supported policy may still be advisory on a substrate.

**Why:** Soma has one policy model, but substrate enforcement varies. Naming the enforcement level prevents projection docs from overclaiming uniform behavior.

---

## security trace

A detailed private [[Memory]] artifact for security review, override workflow, and incident reconstruction.

Security traces live under `memory/SECURITY/`. They may expand on an [[observability event]], but the normalized cross-substrate event stream is the ordered closed segments in `memory/STATE/events-archive/` followed by the live tail at `memory/STATE/events.jsonl`.

**Not synonyms:** Do not call a security trace a transcript. Do not use `SECURITY/` as the canonical event stream.

**Why:** Security work needs richer review material than a minimal event, but Soma's cross-substrate continuation contract depends on bounded append-only events in the ordered `STATE/` stream.

---

## allowed content reference

A Soma-owned reference that lets externally sourced content enter context after an [[inbound security decision]] allows a specific content hash.

The source file may remain in an [[untrusted root]]. Trust attaches to the referenced content hash, origin metadata, scanner evidence, and decision record; it does not attach permanently to the mutable source path.

**Not synonyms:** Do not say the original file is "trusted" after it passes. Say Soma created an allowed content reference for a specific version of that content.

**Why:** Inbound security must preserve provenance across substrates and prevent "allowed once" from becoming "trusted forever" after source mutation.

---

## acquisition gate

A [[Policy]] gate that routes externally sourced content into an [[untrusted root]] where the substrate can enforce or encourage that routing.

The acquisition gate applies before content becomes a local file or routed artifact. It is separate from the [[context-entry gate]] because acquisition routing does not prove the content is safe to read.

## context-entry gate

A [[Policy]] gate that evaluates externally sourced content before it enters substrate context.

The context-entry gate uses scanner evidence to produce an [[inbound security decision]] and, when allowed, an [[allowed content reference]]. It applies even when content already exists in an [[untrusted root]].

**Why:** Inbound security has two different jobs: keep external bytes in a known place, and decide whether specific bytes may enter context. Collapsing them hides bypass paths.

---

## inbound security config

The Soma [[Policy]] configuration that names [[untrusted root|untrusted roots]], scanner settings, and substrate projection inputs for inbound-content security.

Adapters render substrate-native hook, extension, rules, or ingress settings from inbound security config. Scanner package config paths and environment variables are implementation details, not the canonical Soma configuration surface.

**Why:** Policy must stay Soma-owned even when a scanner or substrate hook has its own config format.

---

## inbound security failure

A failure while applying an [[acquisition gate]], [[context-entry gate]], or [[inbound content scanner]].

At the context-entry gate, inbound security failures are `BLOCKED` decisions with explicit reasons such as `scanner_error`. At the acquisition gate, malformed enforceable configuration blocks; unavailable enforcement must be declared in the adapter's [[policy enforcement level]] instead of silently pretending to enforce.

**Not synonyms:** Do not describe failure as "allow by default" for content inside an [[untrusted root]]. Fail-open behavior must be a substrate limitation stated by enforcement level, not hidden inside the policy model.

**Why:** Security failures must be observable and conservative without overclaiming uniform substrate enforcement.

---

## runtime policy inspection

A Soma [[Policy]] evaluation of runtime substrate activity before, during, or after that activity is allowed to affect the session.

Runtime policy inspection may evaluate prompts, tool calls, permission requests, configuration changes, or task/assistant-work events. Substrate hooks, extensions, MCP gates, or daemon dispatchers may invoke it, but they are projection mechanisms, not the core concept.

Runtime policy inspection surfaces are `prompt`, `tool_call`, `permission_request`, `config_change`, and `governance_event`.

**Not synonyms:** Do not call the Soma core concept a `hook`. Hooks are substrate-native projection mechanisms.

**Why:** Soma needs one policy vocabulary that can project into Claude Code hooks, Codex hooks, Pi.dev extensions, Cursor rules, and Cortex/Myelin gates without making Claude's hook model canonical.

---

## tool_call

A [[runtime policy inspection]] surface for a proposed or observed tool invocation, including bounded metadata such as tool name, command shape, target paths, and substrate-provided arguments.

Tool-call inspection is for concrete tool activity. Use [[governance event|governance events]] for task requests, skill invocations, and qualified assistant-work delegation unless the substrate exposes only a generic tool surface.

**Why:** Runtime policy needs to distinguish concrete tool execution from assistant-work coordination so governance rules do not become fragile command parsers.

---

## governance event

A [[runtime policy inspection]] surface for proposed, started, or completed assistant-work control events: task requests, skill invocations, and qualified substrate-assistant delegations.

Governance events describe control-plane activity around work, not the content of the work itself. A governance event may ask whether a task request is too vague, whether a skill invocation appears false-positive, whether a Claude Code sub-agent launch should be nudged to background execution, or whether a Cortex agent dispatch should be observable before it starts.

**Not synonyms:** Do not use bare `agent event`. Do not collapse governance events into [[tool call|tool_call]] unless the substrate exposes only a generic tool surface. Do not use `governance_event` for config auditing; that is `config_change`.

**Why:** PAI's governance hooks mixed task quality, skill invocation, and Claude sub-agent execution behavior. Soma needs a portable policy surface that can classify those behaviors without importing Claude-only nouns.

---

## assistant-work event

A substrate-neutral event about work being requested, delegated, started, stopped, or bounded for the [[assistant]].

Assistant-work events include task requests, Soma skill invocations, substrate skill invocations, and qualified substrate-assistant delegations such as a Claude Code sub-agent run or Cortex agent dispatch. They are the input family for [[governance event]] inspection.

**Not synonyms:** Do not shorten this to `agent event`. Use qualified terms such as `Claude Code sub-agent` or `Cortex agent` when naming substrate-native primitives.

**Why:** Governance needs to talk about work coordination without turning the overloaded word `agent` into a Soma core noun.

---

## principal prompt inspection

A [[runtime policy inspection]] of a prompt submitted by the [[principal]].

Principal prompt inspection may detect security-disable requests, exfiltration intent, encoded payloads, or instruction-override patterns in the submitted prompt. It is not [[inbound security decision|inbound security]] unless the prompt causes externally sourced content to be acquired or read.

**Not synonyms:** Do not classify the principal's prompt itself as content from an [[untrusted root]]. If the prompt references an external artifact, that artifact is governed by inbound security when acquired or read.

**Why:** PAI's `PromptGuard` protected the live prompt boundary. Soma keeps that protection, but separates it from the external-content model introduced for #250.

---

## inspector

A check that contributes findings to a [[runtime policy inspection]].

An inspector may be deterministic or model-backed. It does not own the final policy decision, audit contract, or substrate enforcement semantics.

**Not synonyms:** Do not use `inspector` to mean the substrate wrapper that invokes Policy. The wrapper is an adapter projection; the inspector is the check inside Soma Policy.

**Why:** PAI's security pipeline had useful inspector decomposition, but Soma keeps the decision and projection boundaries explicit.

---

## runtime policy decision

The outcome of a [[runtime policy inspection]].

Allowed decisions are `allow`, `deny`, `ask`, and `alert`. `allow` means no policy objection. `deny` means block where the substrate can enforce. `ask` means require principal approval where the substrate supports approval. `alert` means allow while recording or surfacing a warning. Alert handling is surface-specific: some alerts should enter model context, while audit and config alerts may only write events or traces.

When a substrate cannot ask the principal synchronously, `ask` degrades by [[policy enforcement level]]: enforceable surfaces without approval support treat it as `deny`; advisory surfaces treat it as `alert` and record that approval was unavailable.

The principal can make an enforceable surface advisory. The prompt surface on Codex and Claude Code is one (#544, #1540): `deny` and `ask` are recorded, and the prompt goes on with a warning.

**Not synonyms:** Do not use `require_approval` as the Soma term. That is PAI and Claude Code hook vocabulary. Do not use the uppercase [[inbound security decision]] values for runtime policy inspections.

**Why:** Runtime policy needs an advisory path and a principal-approval path in addition to allow/deny, but the terms must stay substrate-neutral.

---

## runtime policy failure

A failure while performing a [[runtime policy inspection]].

Runtime policy failures are interpreted by surface. Enforceable pre-action gates fail closed when the core evaluator cannot produce a trustworthy decision. Advisory, audit, and recovery surfaces fail soft by recording the failure where possible and allowing the substrate activity to continue.

**Not synonyms:** Do not say "security always fails closed" without naming the surface. Do not hide fail-open behavior inside an inspector.

**Why:** A broken pre-tool gate can permit unsafe action, while a broken audit trace should not freeze normal work. Soma needs explicit failure semantics per runtime surface.

---

## runtime policy config

The Soma [[Policy]] configuration that defines deterministic rules for [[runtime policy inspection]].

Runtime policy config may describe command, path, prompt, permission, config-change, or governance-event rules. It is Soma-owned; PAI file names such as `PATTERNS.yaml` are source material, not canonical Soma vocabulary.

**Why:** Soma should preserve the useful PAI rule capability without importing PAI's file layout or names as the policy model.

---

## runtime policy rules

Principal-authored natural-language rules used by explicitly enabled model-backed [[inspector|inspectors]].

Runtime policy rules complement deterministic [[runtime policy config]]. They do not override deterministic denies and are not enabled implicitly just because a rules file exists.

**Not synonyms:** Do not call these `SECURITY_RULES.md` in Soma core. That is a possible imported source name, not the canonical term.

**Why:** Natural-language rules are useful for principal intent, but model-backed policy must be clearly separated from deterministic policy.

---

## assistant

The named being that [[Soma]] makes portable. Examples: Ivy, Cedar, Sage, Fern, Alpha, Gorse.

The substrate sees an `assistant`, not "Soma". Soma is the body; the assistant is the named entity that lives in that body and shows up in a [[substrate]].

> "Ivy is the assistant. Soma is what makes Ivy portable."

**Decomposing the user's phrase "agentic identity":** the assistant's [[Identity]] compartment, projected into a substrate.

**Not synonyms:**
- `agent` — reserved for substrate-level concepts (Codex Agent, Cortex agent daemon, OpenAI Agent). Do not use `agent` to mean the named being Soma defines.
- `persona` — theatrical, suggests mask/costume. The assistant is the real entity, not a role.
- `bot` — banned. Trivializing.
- `DA` / `Digital Assistant` — PAI-internal jargon. Not portable.
- `identity` — already taken by the [[Identity]] compartment.

**Why:** Already used in user-facing README ("your AI assistant"). Distinct from heavily-overloaded `agent`. Allows "agentic identity" to decompose into precise glossary terms instead of standing as a fuzzy compound noun.

---

## principal

The human [[Soma]] serves. Owner of the [[assistant]], owner of the local Soma installation, root of the trust and policy model.

Pairs with [[assistant]]: principal ↔ assistant = the human and the named being that serves them.

**Where used:** Docs, code, glossary, `Identity` compartment definitions, security/policy contexts.

**Not synonyms in those contexts:** Do not use `user`, `owner`, `human`, `operator` in glossary or formal docs. `principal` is the only word.

**`user` (informal):** Acceptable in README copy, install prompts, CLI error messages, onboarding text — anywhere a casual reader expects the word "user". Never in `docs/`, `src/`, or this glossary.

**Why:** Already in `docs/architecture.md` and the `Identity` compartment. Inherited from PAI (`PRINCIPAL_IDENTITY.md`). Carries the right connotation (cryptographic principal, security principal) — implies authority and ownership rather than tenant or consumer. `user` is too generic and collides with "user of the substrate".

---

## team overlay

A policy-scoped shared Soma layer that supplements one principal's local Soma
home with team skills, team knowledge, team work artifacts, team ISAs, and
team policy restrictions.

Team overlays do not make a Soma home multi-principal. The personal Soma home
still has exactly one [[principal]]. Team overlay material is mounted beside
that home, read with explicit team provenance, and projected only when Policy
allows the team and scope.

**Not synonyms:** Do not call this `multi-principal home`, `shared home`, or
`team identity`. The canonical term is `team overlay`.

**Why:** Issue #152 needs shared team capability without violating the
principal-owned privacy model. An overlay lets team material supplement
personal Soma while keeping Identity, Purpose, Relationship, raw transcripts, and
security traces private.

---

## adapter

The actor that performs a [[project|projection]]. One adapter per [[substrate]]: Codex adapter, Pi.dev adapter, Claude Code adapter, Cortex adapter.

An adapter:
- Detects whether its substrate is present on the principal's machine.
- Projects [[Soma]] into substrate-native shape (files, hooks, extensions, manifests).

Optional invocation belongs to a separate [[substrate executor|SubstrateExecutor]], never to an adapter.

**Hard rule — one adapter per substrate.** No multi-substrate adapters. No adapter-of-adapters. If a substrate is genuinely distinct (different primitives, different install surface), it gets its own adapter.

**Not synonyms:** Do not use `projector`, `bridge`, `translator`, `membrane`, `binding`, `driver` as glossary terms. `adapter` is the only word.

**Why:** Already entrenched (`SomaAdapter` interface, `docs/substrate-adapters.md`, README copy). GoF Adapter pattern is genuinely accurate — same Soma interface, different substrate implementations. Pairs naturally with [[substrate]] as a noun pair. Renaming would be expensive and gain only metaphor cohesion; Soma already mixes biological and engineering vocabulary without harm.

---

## substrate executor

The optional actor that invokes one [[substrate]] against a prepared Soma execution request. One executor owns substrate-local capability probing, invocation, cancellation forwarding, and normalized event production.

An executor does not project files, own identity/memory/policy semantics, advance Algorithm criteria, or write durable Soma state. The [[adapter]] remains projection-only; the execution kernel validates the executor's bounded, provider-neutral event boundary before any governed writeback.

---

## context

Bytes that enter the LLM's context window during a session. Nothing else.

> "At session start, the substrate loads the relevant parts of the [[projection]] into the LLM's **context**. Soma now has [[presence]] in the substrate."

**Not synonyms in this glossary:**
- Do not use `context` to mean Soma source data → say [[Soma]].
- Do not use `context` to mean an adapter's output artifact → say [[projection]].
- Do not use `context` to mean the on-disk projection files → say "projection files".

**Cleanup mapping (old fuzzy term → new canonical):**

| Old | New |
| --- | --- |
| `SomaContextBundle` | `Projection` |
| `SomaContextInput` | `ProjectionInput` |
| `buildContext`, `buildCodexContext`, `buildClaudeCodeContext`, `buildPiDevContext` | `project`, `projectCodex`, `projectClaudeCode`, `projectPiDev` |
| "Soma context" (as source) | "Soma" or "Soma source" |
| "context rendering" | "projection" |
| "context files" (on disk) | "projection files" |
| "context window" / "loaded context" | "context" (kept) |

**The clean chain:** [[Soma]] → [[project|projection]] → context → [[presence]].

Source on disk projects into a projection artifact. The substrate loads the projection into the LLM's context. Soma now has presence in a running session.

**Why:** `context` was the most-overloaded word in the codebase (three meanings: Soma source, projection artifact, LLM context window). Reserving it for the LLM-window sense aligns Soma with industry usage (everyone calls the model's working memory "context") and frees [[projection]] to own the artifact sense without competition.

---

## portable, substrate-neutral, substrate-native

Three adjectives, three distinct meanings. Each answers a different question.

| Adjective | Applies to | Meaning | Question it answers |
| --- | --- | --- | --- |
| **portable** | [[Soma]] source | Same bytes work for every [[adapter]] | "Can it move?" |
| **substrate-neutral** | Kernel, types, core code | Depends on no substrate primitive | "Does it depend on anything substrate-specific?" |
| **substrate-native** | [[project|projection]] output, adapter outputs | Shaped to one specific substrate's primitives | "Is it shaped for one substrate?" |

The clean sentence:
> Soma is **portable**. The kernel is **substrate-neutral**. A projection is **substrate-native**.

**Not synonyms — killed from glossary:**
- `substrate-portable` → just `portable`
- `substrate-safe` → say what it means explicitly ("does not leak between substrates", "scrubs principal-only data")

**Adjacent but distinct (kept):**
- `filesystem-native` — about storage shape (plain files vs database), not portability. Independent axis.

**Why:** Three real concepts had collapsed across five words across docs. Locking one adjective per concept makes claims falsifiable ("this code depends on Claude Code's hooks → not substrate-neutral").

---

## Lifecycle verbs: install, reproject, upgrade, load, uninstall

Five verbs for five distinct lifecycle events. No overlap.

| Verb | Who triggers | What happens |
| --- | --- | --- |
| **[[install]]** | Principal (CLI) | First-time setup. Adapter projects Soma into substrate home. |
| **reproject** | Soma (on source change) or Principal (CLI) | Re-emits the projection because Soma source changed. Adapter projects again over the existing projection. |
| **upgrade** | Principal (CLI) | New Soma or adapter version. Migrates and reprojects. |
| **load** | Substrate (at session start) | Substrate reads the projection into the LLM's [[context]]. Soma now has [[presence]]. |
| **uninstall** | Principal (CLI) | Adapter removes its projection from the substrate. |

The lifecycle reads:
> Principal **installs** Soma into Codex → [[adapter]] **projects** → projection exists on disk. Principal edits Purpose → Soma **reprojects** → updated projection on disk. Codex session restarts → substrate **loads** the projection → Soma has fresh presence. New Soma version released → principal runs `soma upgrade codex` → adapter **upgrades** and reprojects. Principal runs `soma uninstall codex` → adapter removes the projection.

**Not synonyms — killed from glossary:**
- `sync`, `rebuild`, `refresh`, `regenerate` → `reproject`
- `republish`, `bump` → `upgrade`
- `rehydrate`, `wake`, `rebind`, `activate` → `load`
- `remove`, `detach`, `purge` → `uninstall`

**Why:** Without these verbs, the glossary was silent on the lifecycle and prose was inconsistent. `reproject` composes naturally with [[project]]. `upgrade` is user-familiar. `load` is passive because the substrate does it, not Soma — preserves the agency direction. `uninstall` is symmetric to `install`.

---

## migrate (system-to-system orchestration)

Distinct from [[upgrade]] (same system, new version). **`migrate`** is the orchestration verb for moving ownership of an existing personal-AI installation from one system-of-record into Soma. The canonical case today is `soma migrate claude-skills`, which moves an installed `.claude/skills/` tree into Soma. `soma migrate pai` (identity + Algorithm + memory + docs + packs in one command) and the `soma import` unit commands it wrapped were removed; they live on in soma ≤ 0.25.

| Term | Direction | Scope |
| --- | --- | --- |
| **[[import]]** (verb; no CLI command since `soma import` was removed) | external source → Soma | one artifact (one pack, one identity file, one algorithm) |
| **migrate** | external system → Soma | full orchestration: multiple imports + structural alignment + manifest |
| **[[upgrade]]** | Soma → Soma (or adapter → adapter) | new version of same thing |

**Why both `import` and `migrate`:** import is the unit; migrate is the orchestration. In soma ≤ 0.25, `soma import pai-pack ...` brought one skill in and `soma migrate pai` brought a whole PAI installation in. Conflating them loses the principal-facing simplicity of "I want to move from PAI to Soma" as one verb.

**Why `migrate` is no longer killed:** an earlier glossary lock killed `migrate` as a synonym for `upgrade`, on the principle that "one canonical term per concept". After Soma adopted the [[Soma|new-canonical-home]] stance — Soma is the canonical home of personal AI state, PAI is the source system being moved out of — the verb describes a real, distinct operation that `upgrade` cannot. Reinstated with the sharper meaning above.

**Not synonyms — still killed:**
- `transfer`, `move`, `port`, `convert` → `migrate`

**Naming for future migrations:** `soma migrate <source-system>` where the source-system is the system being moved out of (e.g., `migrate claude-skills`; `migrate pai` until soma 0.25; future: `migrate cortex`, `migrate <other-personal-ai>`).

---

## skill

A Soma capability [[compartment]] entry. Portable folder containing `SKILL.md`, workflows, tools, examples, references. Lives under `~/.soma/skills/<name>/`.

**Soma's canonical, unqualified term.** Whenever `skill` appears in Soma docs or code without a qualifier, it means a Soma skill.

### playbook card (always qualified)

A step list for one task shape under the Algorithm's effort tier, shipped by the soma-pstack pack's `playbooks` skill (`skills/playbooks/references/`); it moved there from the-algorithm's `references/playbooks/` (soma#922). A Soma home without the pack has no cards. Its steps are copied verbatim into the run's todo list. **Not** a procedural memory note (`memory/procedural/<id>.md`, "playbooks / how-to" in docs/architecture.md): that is principal-learned memory, recalled by trigger; a playbook card is shipped doctrine, picked by task shape.

### Algorithm principle (always qualified)

An engineering heuristic in the-algorithm's closed vocabulary (`references/principles/`, soma#922), named in a reply only next to the decision it changed. **Not** a Purpose principle (the principal's values in `profile/purpose.md`), and subordinate to the [[behavioral policy]]: some leaves restate conduct the policy owns, as advisory doctrine, and the policy wins on conflict. Adopters add or override them in `principles.local.md`, never in the policy.

### Substrate-native equivalents (always qualified)

A Soma skill projects into a substrate's own capability primitive. Each is a distinct concept and must carry the substrate qualifier:

| Soma | Substrate-native projection target | Qualified term |
| --- | --- | --- |
| skill | Claude Code's `~/.claude/skills/` entries | **Claude Code skill** |
| skill | Pi.dev's extension-advertised `SKILL.md` | **Pi.dev skill** |
| skill | Codex's AGENTS.md / plugin instruction fragments | **Codex instruction** (Codex has no native skill primitive) |
| skill | Compass governance entries | **Compass SOP** |

### Naming the projected output

A [[project|projection]] of the Skills compartment is a **skill projection**.

To talk about a specific skill in a specific substrate's projected shape, use a possessive: **"the skill's Claude Code projection"** (not "Claude Code skill projection" — ambiguous).

**Hard rule:** Never use `skill` for anything other than a Soma skill. If you mean a substrate-native one, qualify it. Always.

**Why:** Three different substrates call their capability primitive "skill" (or near-equivalent), and Soma also calls its capability primitive "skill". Without a hard rule, prose drifts and readers can't tell which "skill" the writer means. Locking unqualified `skill` to Soma — and forcing qualifiers everywhere else — makes every reference unambiguous on first read.

---

## re-port, fork (a pack skill's relation to its upstream)

A pack skill that came from an outside author is in one of two relations to that author's **upstream**.

A **re-port** tracks the upstream: it carries a pin to an upstream commit, and the pin is bumped to bring the upstream's changes in.

A **fork** has cut the pin. The upstream dropped the skill, or we rewrote it on purpose, and we maintain it ourselves.

A skill is forked only when it has a current use and its ideal result fits in a line or two; a skill without both is [[retire|retired]] instead. An upstream dropping a skill changes who maintains it, not whether it is useful.

**Not synonyms:** Do not say `own` or `keep as ours` for a fork, or `sync` or `vendor` for a re-port.

Authority: [#1213](https://github.com/the-metafactory/soma/issues/1213).

---

## retire, merge (ending a skill)

To **retire** a skill is to remove it from its pack or home. It is not archived beside the live skills, nor kept projected under a deprecation mark; the history is the record.

To **merge** two overlapping skills is to keep one, the **survivor**, and retire the other after its unique lines and its trigger phrases move into the survivor. The survivor is the one whose contract matches the tools that exist today; when both or neither match, the principal picks it.

**Not synonyms:** Do not say `deprecate`, `archive` or `evict` for retire, or `consolidate` for merge.

Authority: [#1213](https://github.com/the-metafactory/soma/issues/1213).

---

## ideal result (what a good outcome of a skill looks like)

A skill's **ideal result** says, in a line or two, what a good outcome of that skill looks like. The [[principal]] states it or confirms it, never the author who writes or rewrites the skill. It comes with two to four outcomes the principal accepted or rejected, and a judge grades a run of the skill against the statement and those examples.

The ideal result names the outcome, not the route to it. A run that reaches the outcome by another route still meets it.

**Not synonyms:** Do not say `ideal state`, `success criteria` or `done criteria` for an ideal result.

Authority: [#1214](https://github.com/the-metafactory/soma/issues/1214).

---

## Runtime modes: home, workspace, library, daemon, export

Where Soma's [[project|projection]] lives or runs from. Five modes, one-word names, no "Mode" suffix in glossary.

| Mode | What it means | Who invokes |
| --- | --- | --- |
| **home** | Projection lives in substrate's home dir (`~/.claude/`, `~/.codex/`, `~/.pi/`). Available by default in every session in that substrate. **Primary mode.** | Principal via `soma install <substrate>` |
| **workspace** | Projection lives in the current workspace (`./.claude/soma/`, `./.codex/soma/`). Only present when principal is in that workspace. **Overlays** the home projection if both exist. | Principal via `soma install <substrate> --workspace` |
| **library** | Soma loaded as code by a substrate CLI; no projection on disk. Substrate owns the process. | Other code |
| **daemon** | Soma runs as a long-lived process subscribing to Myelin subjects. No substrate involved. | Principal via `soma daemon` |
| **export** | Generate projection bytes to stdout or a tarball without writing them anywhere or running anything. Dry-run/inspection shape. | Principal via `soma export <substrate>` |

**Precedence rule:** workspace overlays home. If both projections exist, workspace files take precedence inside that workspace.

**Why one-word names:** "Home Install Mode" collided with the locked [[install]] verb. Short one-word nouns (`home`, `workspace`, `library`, `daemon`, `export`) read as flags or commands directly and avoid suffix noise. The "Mode" suffix is allowed in prose only when ambiguity would arise (rare).

---

## working mode: minimal, native, Algorithm

How one prompt is worked: **minimal** (a brief line), **native** (a direct answer or change, no harness), or **Algorithm** (a harness run with criteria and verification, at an effort tier E1–E5). The mode hook classifies every prompt into one of these; the front-door router learns to do the same. The rules that decide it live in `docs/routing-rules.md`, and nowhere else.

**Not synonyms:**
- A [[Runtime modes: home, workspace, library, daemon, export|runtime mode]] (`home`, `workspace`, …) is where a projection runs. A working mode is how one prompt is worked. In code, `mode` inside the classifier, the judge ledger (`mode-router`) and `soma router` always means working mode.
- `native` as a working mode means "no harness". It is unrelated to [[portable, substrate-neutral, substrate-native|substrate-native]], which describes a projection's shape.

---

## agent (always qualified, never bare)

`agent` is **banned bare** in Soma docs and code. It already carries at least three distinct meanings across nearby systems; adding a fourth from Soma would make every reference ambiguous.

| Qualified phrase | Means |
| --- | --- |
| **Codex agent** | The OpenAI Codex coding-agent surface — the substrate's user-facing process |
| **Claude Code sub-agent** | Short-lived task spawned via Claude Code's `Agent` tool |
| **Cortex agent** | Long-lived daemon subscribing to Myelin subjects |
| **AI agent** | Loose industry term — allowed in README hero copy only, banned in `docs/` and `src/` |
| bare `agent` | **Banned.** Always qualify. |

### Layer split: assistant ↔ agent

The two nouns name different layers, both required.

- **[[assistant]]** — the persistent-across-substrates named being defined by Soma (e.g., Ivy). Lives in Soma, not in any one substrate.
- **agent** (qualified) — the substrate-bound process or surface that hosts a session.

> "An assistant (e.g., Ivy) is a named being defined by Soma. It can run inside any substrate's agent surface (Codex agent, Claude Code, Pi.dev). It can also run as its own Cortex agent (daemon mode). Same assistant, different agent surfaces."

**Why:** `agent` is the single most-overloaded word in the agentic-systems ecosystem. Locking it as always-qualified, never-bare, prevents Soma from adding to the confusion and forces every reference to name *which* agent surface is meant. The assistant↔agent layer split makes it possible to talk about "the same assistant in a different substrate" without contradiction.

---

## writeback, write back, writeback gate, mirror

The reverse direction: [[substrate]] → [[Soma]]. Symmetric to [[project|projection]].

| Term | Part of speech | Meaning |
| --- | --- | --- |
| **writeback** | noun (one word) | A substrate-originated mutation that lands in Soma. |
| **write back** | verb (two words) | To perform a writeback. The [[adapter]] writes back. |
| **writeback gate** | noun | The [[Policy]] check the adapter applies before letting a substrate-side change touch Soma source. |
| **mirror** | verb | Passively reflect substrate-side state into Soma (e.g., Cortex task state in `MEMORY/STATE/`) without authority to mutate the substrate. Distinct from writeback because mirror is passive read-only reflection. |

### The closed loop

> Soma **projects** into the substrate (one-way). The adapter performs the projection. The substrate **loads** the projection into [[context]]. The [[assistant]] gains [[presence]]. During the session, the assistant captures learnings and updates its [[VSA]]s; the adapter **writes back** through the **writeback gate** into Soma. On the next session, Soma reprojects with the new state. Substrate-side state Soma doesn't author is **mirrored** into `MEMORY/STATE/`.

This makes Soma a closed loop, not a one-way pipe.

**Not synonyms — killed from glossary:**
- `sync` — bidirectional and fuzzy; replace with `project` (one-way) plus `writeback` (one-way).
- `push back`, `flush`, `commit` (when used for substrate → Soma) → `writeback`.
- `pull`, `fetch` (when used for substrate-state reflection) → `mirror`.

**Why:** Without symmetric vocabulary, the bidirectional reality leaked through `sync`, `update`, `flush`, `push` — none precise. `writeback` already appears in `docs/writeback-and-policy.md` so the term has prior art in the vault. The writeback gate makes Policy's role explicit: trust governs what may flow back from where. `mirror` separates passive reflection from authored mutation — different trust models apply to each.

---

## home replication

The cross-machine exchange of eligible Soma home state between two local Soma
homes through an explicit remote transport.

Home replication is not [[project|projection]] and not [[writeback]]. Projection
makes Soma present inside a substrate. Writeback accepts a substrate-originated
mutation into Soma. Home replication exchanges already-Soma-owned files between
machines after scope checks, Policy checks, snapshots, and merge/conflict
rules.

The first transport is Git-backed, but Git is transport and audit history only.
Soma core owns path eligibility, privacy gates, append-only event merge,
session-keyed work-state merge, and durable-file conflict reporting.

**Not synonyms:** Do not call the core model `sync`, `bidirectional sync`, or
`live sync`. Use `replicate` / `home replication`.

**Why:** Issue #146 needs the same assistant to travel between machines without
turning a remote repository into the source of truth or weakening writeback
gates. A separate term keeps cross-machine exchange distinct from both
substrate projection and substrate writeback.

---

## work registry

The canonical Soma state that records active and historical work across substrates.

The work registry is Soma-native. It is not a PAI compatibility shim.

## session name registry

The canonical Soma state that maps substrate session identifiers to human-readable work names.

The session name registry is Soma-native. It is not a PAI compatibility shim.

## current-work pointer

The session-scoped Soma state file that points to the work currently being continued.

The current-work pointer is live continuation state, not a shutdown summary. It gives another substrate enough metadata to identify the active task, owning session, substrate, phase, progress, durable artifacts, and learning sources without reading a raw transcript.

The current-work pointer routes learning; it does not contain learning material directly.

## raw transcript source

A substrate-local directory or file set containing full session transcripts that Soma may harvest only when explicitly requested or adapter-declared.

Raw transcript sources are not default Soma state.

## observability event

A bounded structured event that records substrate activity for monitoring and continuation without storing full transcripts by default.

### Relationship

- A **work registry** entry may reference one or more substrate sessions.
- The **session name registry** gives those substrate sessions stable human-readable names.
- Durable work artifacts belong in the **Memory** compartment, not in substrate-local transcript stores.
- A **raw transcript source** may feed learning harvest, but only when the principal passes it explicitly or an adapter declares it as a policy-governed source.
- An **observability event** may point to work registry entries and artifacts, but it is not a transcript.

**Not synonyms:** Do not use `progress registry`, `session registry`, or `transcript registry` for the work registry. Do not use `session map` for the session name registry. Do not use `session directory` to mean raw transcript source unless the content is specifically full substrate transcripts. Do not use `event log` to imply full observability coverage; #165 only needs the minimal writeback event contract.

**Why:** Cross-substrate continuation needs one shared state model. PAI proved the work-registry shape; Soma adopts it as canonical state so Codex, Claude Code, Pi.dev, and Cortex can converge on the same continuation surface.

---

## work graph

The typed primitive for cross-session effort topology: **nodes** of work joined by two distinct edge kinds, stored authoritatively on an issue tracker, walked by agent sessions, and closed only through an attached [[checkpoint]]'s completion gate.

**Where a graph lives:** a **ref** names the tracker by **forge** (`github`, `gitlab`), host and path — `github:github.com/owner/name#N`, `gitlab:<host>/<group>&N` — and the ref selects the **graph store** (`GraphStore`), the backend that forge needs (#535, #536) — not a Memory store. The tracker is the place; the graph store is soma's I/O to it. One GitHub graph store is one repository; one GitLab graph store is one host, since an epic lives in a group and its nodes in the group's projects — so `gitlab:h/csoc/a` and `gitlab:h/csoc/b#3` are the same store. A GitHub store writes only its own repository, but the far end of a **blocking edge** may sit in a sibling repo on the same forge and host, named `owner/name#N` (#749); targets and the membership edges soma writes never leave the store.

**GitLab routing:** a GitLab Epic root's typed node block stores `home`, the project where its descendant Issues are created. The CLI flag and store creation data call it `homeProject`. This `home` is map routing metadata, distinct from the assistant's Soma home and from graph topology. A route comment mirrors the same value for older readers; conflicting copies are refused. GitLab only natively nests Epic → Issue → Task. When a requested parent is a Task, the store creates the child under the nearest Issue and keeps the requested Task as native `RELATES_TO` provenance; the core reports that re-home without adding a third graph relation.

**Two relations, and conflating them is the classic error:**

- A **blocking edge** says *this must close before that is takeable*. It gates. The frontier reads it.
- A **membership edge** says *this node belongs to that one* — a child of a map, or scaffold thrown off the node whose work produced it. It is the parent/child relation, and a root's **membership subtree** is everything reachable through it. It records provenance and **never gates**. A non-root node with no membership edge is an **unattached node**: it is in no subtree, so it is on no frontier and invisible to `audit`. `soma graph add --blocked-by` keeps a node unattached until every blocking edge has landed (#740), and leaves it that way if one fails; `soma graph link --parent` attaches it. _Avoid_: orphan, parentless, detached (`detach` is a killed alias for `uninstall`; `CreateNodeOptions.detached` is only the store flag that produces an unattached node).

The frontier is computed *over* a root's membership subtree and *gated by* blocking edges. Membership scopes the question, blocking answers it. The frontier also excludes members outside the graph store's write scope; `WorkGraph.frontierReport` lists otherwise-ready excluded members separately as `notWritable`. Depth within the subtree carries no authority: a node three levels down is exactly as takeable as a direct child (#557), so within the store's write scope the way to keep work off the frontier is to close it, block it, or claim it — never to bury it.

A node carries an **autonomy class** (`auto` / `propose` / `approve`) and optionally a free-form `kind` tag whose vocabulary consumers (e.g. the orienteer skill) own. The runtime never *enforces* on `kind`'s meaning; `graph audit` may *report* on it, and a consumer may refuse to execute on it. The runtime enforces the autonomy class at close time — built and on `main` with the `soma graph` verbs (#499). It covers only closes going through them. Raw tracker writes are never prevented and, today, never detected either: catching them after the fact is the job of the phase-2 auditor, which is **not built**. Until it is, a hollow close made by editing the tracker directly simply stands. The **frontier** is the set of open, unclaimed nodes within the store's write scope whose blockers are all closed, taken over the whole membership subtree of the root it is asked about; a **claim** is the executing identity becoming the node's assignee before any work. The graph contributes topology and claims, and at close it runs the probes the node declares and derives the evidence and attestation from them (DD-16 Amendment B); the [[checkpoint]] still gates the close.

Exposed as `soma graph` verbs over a typed `GraphStore` seam. Spec: `docs/work-graph.md` (phase 1 implemented; the §5 phase-2 tick and auditor are not); stance: DD-16.

**Not synonyms:**
- `task graph` / `DAG` / `workflow` / `pipeline` — execution-engine vocabulary implying a runtime that schedules and runs nodes. The work graph is coordination state; sessions execute.
- `plan` / `planSteps` — the within-run execution checklist of an Algorithm run. A plan step may *reference* a node (`nodeId`) and derive status from it; the scopes never merge.
- `map` — orienteer doctrine for one graph instance rooted at a tracker map issue. Fine in skill prose, not the primitive's name.
- `work registry` — the flat canonical record of active/historical work (DD-5). The registry records *that* work exists; the graph records *what blocks what* and *what belongs to what*.
- `graph-of-work` — the wayfinder map #477 working label, retired at DD-16.

**Why:** Matches Soma's descriptive glossary register (checkpoint, compartment, presence) and the `soma graph` verb surface; **orienteer** names the practice of walking one, the work graph names the structure. Locked in the #488 grilling, 2026-08-02.

---

## eager, indexed, on-demand (loading tiers)

Three adjectives describing how a piece of a [[project|projection]] enters the LLM's [[context]] window at session start.

| Tier | Adjective | Behaviour | Typical use |
| --- | --- | --- | --- |
| 1 | **eager** | Loaded into context at every session start. | Identity profile, active Purpose, current VSA. Cheap, small, identity-defining. |
| 2 | **indexed** | A compact **registry** is eager; **bodies** load on demand when invoked. | Skills compartment by default. |
| 3 | **on-demand** | Nothing loads until the assistant explicitly retrieves it (search, read, query). | Memory archives, past learnings. |

### Structural nouns

- **registry** — the eager index entry that names what is available without loading the body. (Used in `docs/progressive-skill-loading.md` already.)
- **body** — the full content of an indexed item, fetched on demand. Examples: "skill body", "VSA body".
- **resident** — informal: a piece of the projection currently in the LLM context for this session. Used for runtime talk only; not a tier name.

### Sentence shape

> The Identity compartment projects **eagerly**. Skills project as an **indexed** registry; skill bodies are **on-demand**. Memory projects as an eager index with **on-demand** retrieval for store contents.

**Not synonyms — killed from glossary:**
- `default availability` (currently a doc title) → use `eager` when meaning "loaded by default", or `indexed` when meaning "named in the registry".
- `lazy` — banned to avoid the `lazy` / `on-demand` synonym fight.
- `progressive loading` — keep as document title (familiar engineering phrase) but in prose say "indexed with on-demand bodies".
- `available` — too vague; pick the precise tier.

**Why:** Without these adjectives, the projection sounded monolithic ("everything gets projected") when reality is layered. The three tiers are observable (you can check what is in context at session start) and falsifiable (a file that loaded eagerly when its glossary tier says on-demand is a bug). Locking them prevents the slide back into "default availability" hand-waving.

---

## private, protected, generated (data adjectives)

Three adjectives that classify a piece of Soma or [[project|projection]] data. Each answers a different question.

| Adjective | Locked meaning | Question it answers |
| --- | --- | --- |
| **private** | Belongs to the [[principal]]. Never appears in the public Soma repo. Never appears in a projection unless [[Policy]] clears it. | "Who is allowed to see this?" |
| **protected** | Cannot be destructively mutated (delete, move, overwrite) without explicit override. | "Who is allowed to destroy this?" |
| **generated** | Derived from Soma source. Safe to overwrite on [[reproject]]. Not authoritative. | "Is this authoritative, or derivable?" |

### Locked sentences

- "Identity is **private** and **protected**."
- "A projection is **generated**."
- "Memory stores are **private** and **protected**."
- "`events.jsonl` is **private**, **protected**, and append-only."

### Filesystem roots

- **private root** — filesystem root containing private content. Examples: `~/.soma/profile`, `~/.soma/memory`, `~/.codex/memories/soma/`, `~/.pi/agent/soma/`, Claude memory roots under `<claude-home>/memory` / `memories` / `PAI/MEMORY`. Listed in `docs/private-source-guard-v0.md`.
- **protected root** — filesystem root containing protected content. Largely overlaps with private roots; the distinction matters for the path guard (`policy-path-guard.ts`), which permits writes inside protected roots but blocks destructive operations against them.
- **public root** — any filesystem path that is neither private nor protected. Safe destination for non-private derivative content (e.g., `./README.md` of a public repo).
- **untrusted root** — filesystem root containing externally sourced content that [[Policy]] treats as untrusted until inbound security allows it into context. The default home-level untrusted root is `<soma-home>/memory/RAW/untrusted/`; workspace-level untrusted roots must be explicit [[inbound security config]]. Do not call this a sandbox unless the substrate-native enforcement actually isolates or routes access to the content.

**Not synonyms — killed from glossary:**
- `principal-only` → `private`.
- `durable` (used as a privacy/protection adjective) → say `protected` for non-destructibility, or "source of truth" for authoritativeness.
- "private context surface" → "private projection".

**Why:** Five overlapping adjectives (`private`, `protected`, `principal-only`, `durable`, `generated`) had drifted across three doc files. Each was doing slightly different work but readers couldn't tell which. Locking three orthogonal adjectives (visibility / destructibility / authoritativeness) makes every policy statement falsifiable.

---

## checkpoint

The unit of evidence-gated verification. A **checkpoint** is { criterion, required evidence, typed verdict, completion gate } — [[portable, substrate-neutral, substrate-native|portable]] across substrates, append-only audited, [[Lifecycle verbs: install, reproject, upgrade, load, uninstall|snapshot]]-reversible.

A checkpoint applies on two axes: **done-ness** ("is this task complete?") and [[intent]] ("is this work aligned with where the principal is headed?"). Same machinery, two questions.

The checkpoint is the deterministic spine of Soma's working method: inference may *propose* (a memory reorganization, an alignment judgment, whether to engage), but a checkpoint *disposes* — every proposal is typed, gated, audited, and reversible.

**Not synonyms:**
- `gate` — already overloaded ([[writeback, write back, writeback gate, mirror|writeback gate]], [[acquisition gate]], [[context-entry gate]], completion gate). A checkpoint *contains* a completion gate; it is not "a gate".
- `snapshot` — whole-home Git state (`soma snapshot`/`rollback`). A checkpoint is one verified criterion; a snapshot is the entire Soma home at a point in time. Never interchange them.
- `criterion` — one part of a checkpoint, not the whole.
- `ISA` / `ISC` — the PAI constructs the checkpoint was extracted from. The [[Verification (compartment, formerly ISA)|Verification]] compartment still *holds* checkpoints (bundled into [[VSA]]s); the Algorithm/effort-tier/euphoric-surprise apparatus is one optional workflow pack over checkpoints, never the canonical primitive name.
- `assertion` — a claim with no evidence is not a checkpoint.

**Why:** PAI's ISA buried "evidence-gated completion" under five constructs (ISA, ISC, Algorithm phases, effort tiers, euphoric surprise). Extracting it as one primitive — and pointing it at a second axis ([[intent]]) — lets one Soma-native bone underlie what were two inherited compartments (now [[Verification (compartment, formerly ISA)|Verification]] and [[Purpose (compartment, formerly Telos)|Purpose]]). The code already proves the shape: `IdealStateCriterion { text, status, verification }` is a checkpoint. See ADR on the working-method vocabulary alignment.

---

## intent

The [[principal]]'s checkable directional anchor for a scope of work — what "pointed the right way" means *here*. A [[checkpoint]] on the intent axis scores work against it for alignment or drift.

Intent is *informed by* [[Purpose]] content (mission, goals, principles, commitments) but is none of them individually: it is the directional reading of that content that a checkpoint can actually score. It lives as a domain term, not a struct field.

**Not synonyms:**
- `mission` — the durable "why," one per principal, too abstract to score a single task against. Intent is scoped and checkable.
- `goal` — a discrete target (done / not-done), checked on the *done-ness* axis. Intent is *direction*, not a checklist item.
- `commitment` — an accepted obligation; it feeds intent, it is not intent.
- `heading` — **banned** as the term for this concept. "Heading" already means a markdown section title across Soma docs; the homonym was rejected. Use `intent`.

**Why:** Keeps the forward-looking alignment value that self-organizing memory systems (e.g. letta) lack, without importing PAI's `telos` schema. Pairs with [[checkpoint]] as the second axis. The directional bone survives; the LifeOS apparatus does not ("PAI, not LifeOS").

---

## Purpose (compartment, formerly Telos)

The [[compartment]] holding the [[principal]]'s forward-looking direction content: mission, goals, principles, commitments. It is the source of [[intent]].

`Purpose` is the English meaning of *telos* (Greek: end, purpose) — the Soma-native replacement for the PAI term. The compartment is unchanged in shape and role; only the name moved to plain English.

**Not synonyms:**
- `telos` / `Telos` — **killed.** PAI term carrying a nine-category LifeOS schema (mission, beliefs, narratives, strategies, problems, challenges, measures). Banned in Soma docs and code. `Purpose` is the only word.
- `aim`, `direction`, `goals` — `aim` was the runner-up; `direction`/`goals` are too narrow (one field) for the whole compartment.
- `intent` — the *output* a checkpoint scores against, not the compartment that sources it. Distinct: Purpose (compartment) → intent (the scoped anchor) → checkpoint (scores it).

**Why:** "Telos" was the most PAI-specific word in the seven-compartment set, and JC's stance is "Personal AI Infrastructure, not a LifeOS." `Purpose` keeps the exact meaning (it *is* the translation of telos) while avoiding the inherited LifeOS schema. Seven compartments stay seven; this is a rename, not a merge. See ADR on the working-method vocabulary alignment.

---

## Verification (compartment, formerly ISA)

The [[compartment]] that articulates what "done" means and verifies work against it — the **done-ness** home (its sibling axis, [[intent]], lives in [[Purpose (compartment, formerly Telos)|Purpose]]). It holds [[VSA]]s and the [[checkpoint]]s inside them, plus the optional Algorithm-run apparatus.

**Not synonyms:**
- `ISA` (as a compartment name) — **killed.** PAI term. `Verification` is the only word for this compartment.
- `verification` (lowercase, the [[Policy]] sense) — Policy's "evidence and audit rules" govern *security* verification; the Verification *compartment* governs verification of *work/done-ness*. Capitalized `Verification` always means the compartment.
- `Method`, `Completion`, `Work` — considered. `Method` (zero-collision runner-up) was broader than the verification core; `Completion` overloads the checkpoint's completion gate; `Work` collides with [[work registry]] / Memory work stores.

**Why:** `ISA` was the second inherited compartment name (after Telos→Purpose). `Verification` names the compartment's actual job — done-ness, established with evidence — and pairs cleanly: Purpose sources intent, Verification houses done-ness, both scored by checkpoints. Renaming the box is cosmetic now that [[checkpoint]] is the extracted primitive. See ADR on the working-method vocabulary alignment.

---

## VSA (Verification State Artifact)

The artifact that defines "done" for a project, task, or work session and carries its [[checkpoint]]s and verdicts across substrates. Lives in the [[Verification (compartment, formerly ISA)|Verification]] compartment.

The Soma-native replacement for PAI's **ISA** (Ideal State Artifact): **I**deal → **V**erification, keeping **S**tate **A**rtifact. The swap is one-for-one — every former ISA is a VSA — so the migration is mechanical.

**Not synonyms:**
- `ISA` (Ideal State Artifact) — **killed.** The PAI name. `VSA` is the only word.
- `checkpoint` — the unit *inside* a VSA, not the VSA itself. A VSA bundles checkpoints.
- `spec`, `definition of done` — informal glosses; `VSA` is the canonical artifact noun.

**Why:** completes the vocabulary alignment pass of the seven-compartment set (Identity · [[Purpose (compartment, formerly Telos)|Purpose]] · [[Verification (compartment, formerly ISA)|Verification]] · Skills · Memory · Policy · Learning). The `VSA` cadence keeps the CLI familiar (`soma isa` → `soma vsa`) and signals deliberate lineage rather than a clean break. See ADR on the working-method vocabulary alignment.

---

## source

An authoritative artifact with an owner: a repo file, a `~/.soma` policy, profile or goal file, an ADR or DD, a work-graph node body, inbound content, a free-form PAI store file, a skill's `SKILL.md`. *Source* is a role, not a store: the same file is a source when something cites it as the place to read the truth. Its identity is `repo:path@rev`, a URL, or a sha256 for inbound content.

Only the owner writes a source. Knowledge maintenance never edits one. A source's [[authority]] is its writer's own, and its [[support]] is n/a: it *is* the evidence.

**Not synonyms:**
- `store` — a store is where bytes live; a source is the role an artifact plays when cited as authoritative.
- `raw transcript source` — a substrate-local transcript directory harvested only on request. A different term, unrelated to the knowledge-model role.
- `copy`, `mirror` — an independently edited copy is not a source. Prefer the maintained reference over the copy.

Authority: [#983](https://github.com/the-metafactory/soma/issues/983).

---

## claim

A statement about something, with a pointer to its evidence. Represented as a memory note (semantic or procedural). A claim carries [[authority]] from its note `trust`, a [[support]] level, and optionally a [[scope]].

The system may form claims from [[runtime observation|runtime observations]], but only at `specified` support, linked back to the observations they came from. A claim never becomes policy or a [[principal decision]] by being well supported; that is proposed only, through `rule-memory`.

**Not synonyms:**
- `fact`, `knowledge` — they imply settled truth. A claim is a statement with evidence and a rating, and it can be contested.
- `note` — the storage shape. Not every memory note is a claim.
- `observation` — a [[runtime observation]] is a timestamped event and makes no general statement. A claim does.
- `decision` — a [[principal decision]] is a principal act. A claim is never a decision.

Authority: [#983](https://github.com/the-metafactory/soma/issues/983).

---

## route

A stable pointer from a need ("how do I X") to a [[source]]. Represented as a procedural memory note: `hook` is the need, `source_of_truth` is `<repo>:<path>#<H2 heading>`. A route can be checked for breakage: if the heading is renamed, the check reports the route broken and does not silently repair it.

A route is never more visible than its target. A route into a private note is private too. A skill's `USE WHEN` / `NOT FOR` text is a route; the registry and the native loader listing are [[orientation view|orientation views]].

How the address prefix resolves to a checkout, and how a note is marked as a route, are unresolved; notes have no `kind` key today.

**Not synonyms:**
- `link`, `pointer` (bare) — a route has a need on one end and a source on the other, and is checkable.
- `routing metadata`, `route comment` — the work graph's GitLab routing (see [[work graph]]) is graph topology, unrelated.
- `skill trigger` — a registry trigger is not yet a route record and gets no breakage detection.
- `navigation-pointer` — the proposal kind for a route the system may not write itself, not the route.

Authority: [#983](https://github.com/the-metafactory/soma/issues/983).

---

## orientation view

A derived arrangement of [[route|routes]] and [[claim|claims]]: what exists, how it connects, where the current map ends. Never authoritative, regenerable, and safe to delete. A [[project (verb) / projection (noun)|projection]] output, written only by the projector. A hand edit is a defect, redirected to the source.

A view holds no [[authority]]; its [[support]] is inherited from what it arranges. A verbatim view, such as `MEMORY.md`, which is `memory/INDEX.md` byte for byte, may carry no provenance header.

**Not synonyms:**
- `source` — a view is never the place to read the truth. Deleting it loses nothing; reproject rebuilds it.
- `map` — orienteer doctrine for one [[work graph]] instance. A view is not a graph.
- `index` as a store — `INDEX.md` is one view, not a second copy of the notes.

Authority: [#983](https://github.com/the-metafactory/soma/issues/983).

---

## runtime observation

A timestamped event from execution (Ranger), Vigil, or Errata. Append-only, and it makes no general statement. A correction is an observation, not a separate kind. Soma references `{producer, id}` and never copies the producer's record.

An **[[observability event]]** is a record. A runtime observation is the role such a record plays when it is cited as evidence for a [[claim]]. The same record can be both.

An observation has no [[authority]] and governs nothing. Reproducing one 50 times does not turn [[support]] into authority.

**Not synonyms:**
- `observability event` — the record. A runtime observation is the evidence role it plays.
- `claim` — a claim makes a general statement and cites observations.
- `transcript`, `log` — an observation is one bounded event, not a stream.

Authority: [#983](https://github.com/the-metafactory/soma/issues/983).

---

## principal decision

A [[principal]] act. Its record is a [[source]] carrying `authority=principal`; there is no separate decision store. The record lands in the principal source it belongs to: `~/.soma/policy/behavior.md`, an ADR or DD, a work-graph node close receipt, `goal add --accept`, or `memory promote --principal-authority`.

A principal act is a principal-authored commit or edit to a principal source, the principal's 👍 on a close proposal, or `--principal-authority` passed in an interactive session at the principal's instruction. A HITL node closed by an agent without principal ratification carries system [[authority]] only.

**Not synonyms:**
- `approval` by an agent session — an agent close with no principal 👍 is not a principal decision.
- `claim` — a well-supported claim is never a decision.
- `rule-memory` — the proposal kind that turns a claim into policy or a decision. It proposes; only the principal decides.

Authority: [#983](https://github.com/the-metafactory/soma/issues/983).

---

## authority

Who stands behind an item and what it may govern. Values: `principal`, `system`, `external`. It changes only through a [[principal decision|principal act]]. Existing note `trust` maps onto it: `trust: principal` is principal, `assistant` is system, `quarantined` is external.

Authority and [[support]] are independent axes. Support never becomes authority, and authority does not raise support: a principal rule may sit at `specified` support, which is fine. The work graph's `approved` evidence kind is read as authority, not support; the schema is unchanged.

A [[runtime observation]] and an [[orientation view]] hold no authority.

**Not synonyms:**
- `support` — how well evidence backs an item. The other axis.
- `trust` — the existing note field that maps onto authority; not the axis name.
- `visibility` — who may see an item, inherited from its most restrictive source. Only the principal widens it, through `information-access`.
- `permission` — a [[behavioral policy]] concern, not a property of knowledge.

Authority: [#983](https://github.com/the-metafactory/soma/issues/983).

---

## support

How well the evidence backs an item. Ladder: `specified`, `probed`, `tested`, `judged`, `outcome-verified`, each with `support_as_of`. It moves both ways: it degrades when stale, and an item is marked `contested` when an observation contradicts it. A contested [[claim]] backed by a [[principal decision]] is escalated to the principal, never demoted by itself.

A run that succeeded is not `outcome-verified`; that needs a probe of the claimed thing. A note with no `support` field is *unrated*, never read as `specified` or any other level.

Support and [[authority]] are independent axes. The work graph's `approved` evidence kind mixes the two and is read as authority, not support.

**Not synonyms:**
- `authority` — who stands behind an item. The other axis.
- `confidence` — a feeling about a claim. Support is a rung with a date.
- `verified` — only `outcome-verified` carries that meaning, and it needs a probe. See [[checkpoint]].

Authority: [#983](https://github.com/the-metafactory/soma/issues/983).

---

## scope

An `applies-to` attribute on [[claim|claims]] and [[route|routes]], e.g. `{project, role, task, goal?}`. It is a filter, not a container. A missing key means "general". A goal is never required.

The existing **[[context]]** entry (bytes in the LLM's context window) is unchanged. Scope is not a synonym for it: scope selects which claims and routes apply, context is what was loaded.

**Not synonyms:**
- `context` — bytes in the context window. Unchanged.
- `container`, `namespace` — scope narrows a lookup and does not hold items.
- `write scope` — the work graph store's writable repositories, unrelated.
- `visibility` — who may see an item. Scope says where it applies.

Authority: [#983](https://github.com/the-metafactory/soma/issues/983).
