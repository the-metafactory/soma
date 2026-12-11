# Scaffold

## Ideal result

A canonical VSA file captures the request as scoped, verifiable commitments at the selected tier. A full scaffold passes the applicable completeness check. A feature extraction contains the relevant portion of its master with stable criterion IDs and room to record the feature's evidence. Return the absolute path for the caller or Algorithm OBSERVE.

## Tools

| Input or intent | Contract |
| --- | --- |
| Scaffold from a request | `Skill("VSA", "scaffold from prompt: <prompt> at tier <tier>")`. The principal's direct request defaults to E3 if it omits the tier. |
| `project` | With a project specified, use the project's `VSA.md` at its root. A known project can be resolved from `PROJECTS.md`. |
| Task without a project | `<soma-home>/memory/WORK/{slug}/VSA.md`, with a slug of the form `YYYYMMDD-HHMMSS_kebab-task-description`. |
| `ephemeral_feature` | `Skill("VSA", "extract feature <name> as ephemeral file from <master-vsa-path>")` selects a feature in the master VSA at `master_isa_path` and writes `<soma-home>/memory/WORK/{slug}/_ephemeral/<feature>.md`. |
| Completeness | `soma vsa check <slug>` for a full task VSA, `soma vsa check --project <path>` for a product. Fill reported gaps before calling the full scaffold complete. |

`<soma-home>` is the configured shared Soma home. Substrates use that same home for task VSA writes and synchronization.

## Guards

- Extend an existing project VSA in place, preserving the commitments already recorded. Use the [format's](../references/format.md) tier and project Vision rules. Surface a mismatch between the requested tier and the work so the Algorithm can choose an appropriate tier.
- An ISC passes the Splitting Test when one named probe decides it. Split criteria that join independently verifiable claims with “and” or “with,” can fail in separate parts, cover unnamed cases under “all” or “every,” or cross domain boundaries such as UI, API and data. Ground any criterion without a plausible probe before calling it verifiable.
- Derive at least one `Anti:` from a scope or regression boundary. For experiential work, include an `Antecedent:` that names a precondition for the experience to land.
- The soft decomposition floors are E2 ≥16, E3 ≥32, E4 ≥128 and E5 ≥256. If the VSA comes in under its floor, split genuine independent criteria or record the reason for the lower count in Decisions.
- A feature extraction uses the feature's `satisfies:` IDs as recorded in the master. If an ID is missing from the master, surface the inconsistency and stop the extraction. Preserve the IDs and reconcile any resulting work through `soma vsa reconcile`.

## Facts and gotchas

A new task VSA uses the shared format. Example frontmatter:

```yaml
---
task: "Concise task description"
slug: YYYYMMDD-HHMMSS_kebab-description
effort: <tier>
effort_source: <auto|explicit|gate-floor>
phase: observe
progress: 0/<isc-count>
mode: interactive
started: <ISO-8601>
updated: <ISO-8601>
---
```

Include `project: <name>` when a new VSA targets a known project.

A derived feature file includes the master's Vision and Goal as read-only context, the relevant Constraints, the Checkpoints named by the feature's `satisfies:` list, the matching Test Strategy and any relevant Decisions. Its Verification section starts empty. The header identifies the source and merge verb.

```markdown
<!-- EPHEMERAL FEATURE FILE — derived from <master-vsa-path>. Reconcile via soma vsa reconcile <master-slug> <this-path>. -->
```

## Route notes

Distill the request into desired outcomes, explicit exclusions, any well-grounded scope inferences, domain constraints and applicable principles from the principal's Purpose. Use the [example index](../references/examples.md) for the nearest shape. The smallest E1 example shows the floor. The canonical example shows the full structure. The E5 enterprise, desktop and album examples cover different domains.
