---
name: VSA
description: "Use to articulate an ideal state or project spec in an Ideal State Artifact (VSA), derive or audit ISC criteria, scaffold from a request, interview the principal, seed a project from its repository, extract or reconcile a feature VSA, or record decisions and verification."
effort: medium
version: 1.2.0
pack-id: soma-vsa-v1.0.0
---

# VSA

## Ideal result

A VSA that `soma vsa check` passes, whose criteria are granular, binary and verifiable, and whose decisions and verification record match the work as built.

The VSA records the commitment about what done means for a task or product. Use the Algorithm skill to run the Algorithm and the VSA skill to shape or maintain its artifact.

## Tools

| Intent | Command or reference |
| --- | --- |
| Check a task or audit its completeness | `soma vsa check <slug>` |
| Check a product's root VSA | `soma vsa check --project <repo-dir\|VSA.md>` |
| Append a decision, changelog or verification entry | `soma vsa append <slug> <decision\|changelog\|verification> ...` |
| Reconcile a derived feature VSA into its master | `soma vsa reconcile <slug> <feature-vsa-path> [--dry-run]` |
| Create a VSA from a request or extract a feature | [Scaffold](Workflows/Scaffold.md) |
| Fill gaps or refine an existing VSA with the principal | [Interview](Workflows/Interview.md) |
| Draft a VSA from a repository with no VSA | [Seed](Workflows/Seed.md) |

Default to Scaffold for a new VSA and the appropriate check verb for an audit.
Read [verb behavior](references/verbs.md) for exact flags, evidence requirements and conflict handling.

## Guards

- Give every ISC one named tool probe with a binary result. Preserve ISC IDs on edit, split or reconciliation.
- Every tier requires an `Anti:` criterion. An experiential goal also requires an `Antecedent:` criterion that names a precondition for the intended experience.
- Populate required sections for the active tier and omit unused optional sections. A product's root VSA uses E3+ structure. E5 requires an Interview before BUILD.
- Keep the master VSA authoritative. A feature file is a derived view, and reconciliation merges by stable ISC ID.
- Record changes to the commitments in Decisions. In Verification, link each result to its ISC, the probe and its observed outcome.
- When documenting work already built, check each ISC directly established by a supplied probe result. Cite its source and distinguish reported results from probes you ran yourself. Update progress to match. A completion claim or suite total alone leaves individual criteria open. Honor any requirement for fresh verification.

## Facts and gotchas

| Need | Reference |
| --- | --- |
| Section order, tier gates, project Vision, ID stability and Algorithm integration | [Format](references/format.md) |
| Reconcile, edit and completeness traps | [Gotchas](references/gotchas.md) |
| Closest example by tier and domain | [Example index](references/examples.md) |
| Full structure and tone | [Canonical VSA](Examples/canonical-vsa.md) |
| Smallest E1 shape | [Minimal example](Examples/e1-minimal.md) |

Load the reference that answers the current question. For examples, choose the smallest close match.
