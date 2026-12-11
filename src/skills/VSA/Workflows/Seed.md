# Seed

## Ideal result

A project without an existing VSA gets a reviewable draft grounded in its repository. The draft identifies the sources behind its claims, keeps open criteria unchecked and exposes gaps for the principal to refine. The report identifies the target and makes the review requirement explicit.

## Tools

Use `Skill("VSA", "seed <project-path>")` for a project that predates the VSA, including its first non-trivial Algorithm OBSERVE task. `project_path` is the repository root. The optional `name` defaults to its basename and `tier` defaults to E3. A higher tier can guide the draft. With `dry_run` set, emit the proposed VSA to stdout. Otherwise write `<project_path>/VSA.md`.

Report the applicable fields. For a draft, use the actual sources, sections and ISC count.

```yaml
status: created | dry_run | exists
path: <project_path>/VSA.md
sources_consulted:
  - README.md
  - package.json
  - recent git commits
sections_drafted: [Problem, Vision, Out of Scope, Constraints, Goal, Checkpoints, Test Strategy, Features]
sections_skipped: [Principles, Changelog, Verification]
isc_count: 18
review_required: true
```

## Guards

- An existing `VSA.md` ends Seed with `status: exists` and preserves the file. Use Interview or Scaffold for changes to it.
- A README is required. If absent, report the error and point to Scaffold from a prompt or a principal-supplied README. Leave a TODO in any section whose sources are silent, and cite the repository evidence behind the draft. For Vision, identify the missing result or experience for the principal to supply.
- Source atomic Checkpoints from test files or acceptance artifacts. When both are absent, derive 6–10 conservative open criteria from the README and observable build, typecheck or deploy outcomes, and record their provisional origin in Decisions. Include an `Anti:` tied to an Out of Scope boundary and name an actual probe for each ISC whose verification is known. Mark unproven or missing probes for review.
- Keep author-driven Principles, Changelog and Verification out until they have content. Reserve Decisions for repository provenance and the draft or refinement note unless the principal has supplied decisions. Use [Interview](Interview.md) to refine the draft before treating it as authoritative.
- Seed writes the draft and reports it for review. Completeness checks, scoring and commits are outside Seed. A draft at E4 or E5 can still have gaps.

## Facts and gotchas

Seed frontmatter records `project: <name>`, `task: "Project VSA — <name>"`, the selected `effort`, `effort_source: explicit`, `phase: observe`, `progress: 0/<isc-count>`, `mode: interactive` and ISO-8601 `started` and `updated` values.

## Route notes

The README's motivation and headline can ground Problem, Vision and Goal. Use a clear shipped or intended deliverable to state Goal in one to three sentences. Explicit non-goals in the README or spec can ground Out of Scope. Package, compiler and deploy configuration help identify Constraints. Existing docs such as `PRD.md`, `SPEC.md`, `SPECS.md`, `acceptance.yaml`, `acceptance.ts` and `requirements.md` can provide acceptance language and scope, and belong in the provenance when used.

Test names and acceptance checklists are candidates for Checkpoints. For Features, compare repository boundaries with the most recent 30 commits and map each proposed unit to its `satisfies:` ISCs and inferable `depends_on:` relationships. A repository with over 5,000 commits can be sampled from the most recent 100 for this purpose.
