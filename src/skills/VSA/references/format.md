# VSA Format Reference

Load this reference only when the active task needs exact VSA structure, tier
requirements, guardrail distinctions, ID stability, ephemeral feature behavior,
or Algorithm integration details.

## Frontmatter: the goal this work serves

An optional authored field links the VSA to a goal record:

```yaml
serves: G5
```

The parser exposes it as `frontmatter.serves` and preserves it when rendering.
Goal records live in `<soma-home>/profile/goals/G<n>.md`. A reference to an
unknown or non-active goal (`draft`, `paused`, `achieved`, `dropped`) emits one
warning naming the ID and state; parsing still succeeds. A VSA without
`serves` performs no goal lookup and parses as before. Library callers may
pass `somaHome`, `goalStatus`, or a `warn` callback as the parser's third argument;
otherwise it uses `SOMA_HOME` or `~/.soma` and warns on stderr.

Only the ID belongs here; private goal wording stays in soma-home. On a work
graph, `soma graph chart --serves G5` writes the ID into the map root's typed
block. Descendants neither inherit nor override it (D10). There is no verb
for changing an existing root's `serves`.

## Twelve-Section Body

Every VSA may contain up to twelve body sections. The tier completeness gate
decides which are required. Sections never appear empty. Order is fixed.

| # | Section | Purpose | Written at |
| --- | --- | --- | --- |
| 1 | `## Problem` | What is broken or missing right now | OBSERVE |
| 2 | `## Vision` | What euphoric surprise looks like | OBSERVE |
| 3 | `## Out of Scope` | What is explicitly not included | OBSERVE |
| 4 | `## Principles` | Substrate-independent truths the work must respect | OBSERVE |
| 5 | `## Constraints` | Immovable mandates that bound the solution space | OBSERVE |
| 6 | `## Goal` | Verifiable done in 1-3 sentences | OBSERVE |
| 7 | `## Checkpoints` | Atomic ISCs, including derived `Anti:` ISCs | OBSERVE to EXECUTE |
| 8 | `## Test Strategy` | Per-ISC verification approach | OBSERVE / PLAN |
| 9 | `## Features` | Work breakdown tied to ISC IDs | PLAN |
| 10 | `## Decisions` | Timestamped decisions and dead ends | any phase |
| 11 | `## Changelog` | Conjecture / refuted-by / learned / criterion-now trail | LEARN |
| 12 | `## Verification` | Evidence that each ISC passed | VERIFY |

> Section 7 was renamed `## Criteria` → `## Checkpoints` (soma#329). The reader
> dual-reads both headings (slice-4 code, #348), so pre-rename VSAs that still
> carry `## Criteria` keep loading; that section is rewritten to `## Checkpoints`
> only when it is next mutated. No migration. Where a workflow names
> `## Checkpoints`, operate on `## Criteria` instead if that is what the file has.

## Guardrail Taxonomy

| Guardrail | Binds | Tone | Lives in |
| --- | --- | --- | --- |
| Principles | The thinking | Aspirational and generalizable | `## Principles` |
| Constraints | The solution space | Immovable and non-negotiable | `## Constraints` |
| Out of Scope | The vision | Explicit prose boundary | `## Out of Scope` |
| Anti-criteria | The test surface | Granular yes/no probe | `## Checkpoints` with `Anti:` |

Principles, Constraints, and Out of Scope are author-stated. Anti-criteria are
derived from those guardrails so they become probe-able.

## Tier Completeness Gate

| Tier | Required sections |
| --- | --- |
| E1 | Goal, Checkpoints |
| E2 | Problem, Goal, Checkpoints, Test Strategy |
| E3 | Problem, Vision, Out of Scope, Constraints, Goal, Checkpoints, Features, Test Strategy |
| E4 | All twelve sections |
| E5 | All twelve sections plus an active Interview workflow run before BUILD |

Project VSA override: a product's root `<project>/VSA.md` requires E3+ structure
regardless of its own effort tier, and its `## Vision` states three levels, each
on a line or subheading that opens with `Level N`:

```markdown
## Vision

- **Level 1 — Life outcome.** What changes in the principal's life when this product works.
- **Level 2 — System behavior.** What the product reliably does, observed from outside.
- **Level 3 — Mechanism.** The parts that make Level 2 true.
```

The principal confirms Levels 1 and 2; Level 3 is the builders' to change.
`soma vsa check --project <repo-dir|VSA.md>` enforces both rules and names
each missing section or level.

`soma vsa check <slug>` reports each required section that is missing or
empty. It does not block `phase: complete`.

## ID Stability

ISC IDs never renumber on edit. If `ISC-7` is split, preserve it as the parent
and add `ISC-7.1`, `ISC-7.2`, etc. If an ISC is dropped, leave a tombstone:

```markdown
- [ ] ISC-7: [DROPPED - see Decisions 2026-04-15]
```

Reconcile is keyed on ISC IDs. Renumbering breaks feature-file merges and
historical references in Decisions, Changelog, and Verification.

## Ephemeral Feature Files

For isolated feature work, the Algorithm may invoke:

```text
Skill("VSA", "extract feature <name> as ephemeral file")
```

`Scaffold` with ephemeral mode writes a derived view at
`<soma-home>/memory/WORK/{slug}/_ephemeral/<feature>.md` containing only:

- Vision and Goal as read-only context
- relevant Constraints
- ISCs from the feature's `satisfies:` list, with stable IDs preserved
- matching Test Strategy entries
- optional Decisions mentioning those ISC IDs
- empty Verification section

A fresh-context agent works against the ephemeral file.
`soma vsa reconcile <master-slug> <ephemeral-path>` then merges criterion
status, Verification evidence, Decisions, and Changelog entries back to the
master VSA. The ephemeral file stays where it is.

Ephemeral files are derived views. They are never sources of truth and should
not be used to hand-edit the master VSA.

## Relationship To The Algorithm

The Algorithm may use this skill at specific phases, but this skill does not run
the Algorithm.

| Phase | VSA skill action |
| --- | --- |
| OBSERVE | scaffold from prompt at tier T |
| OBSERVE | `soma vsa check <slug>` |
| PLAN | extract feature as ephemeral file |
| LEARN | `soma vsa reconcile <master-slug> <ephemeral-path>` |

## Format Authority

The canonical format lives in Soma's VSA library and workflow files. If this
reference ever contradicts the parser, serializer, accessor tests, or workflow
contracts in this repo, update this reference to match the executable contract.
