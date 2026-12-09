# VSA Verbs

What `soma vsa check`, `soma vsa append` and `soma vsa reconcile` do, and
nothing more. Each verb fails with the file's path when a VSA cannot be read.

## soma vsa check

`soma vsa check` passes when every section that the VSA's `effort` tier
requires (table in `references/format.md`) exists and is not empty, and
exits 1 listing each missing or empty one. `--project` raises the tier to at
least E3 and also requires Vision Levels 1, 2 and 3. It checks nothing else:
the anti-criterion, antecedent, granularity, ID-stability and E5 interview
rules in SKILL.md's Core Rules and `references/format.md` are yours to hold
when you read the VSA. A failed check blocks
nothing; at session end Soma logs a `lifecycle.tier-gate-unmet` event for an
active VSA that fails it.

## soma vsa append

`soma vsa append` adds one line, `- <timestamp> [<phase>] <text>`, to the
end of `## Decisions`, `## Changelog` or `## Verification` (creating the
section in its canonical place) and sets `updated`. The phase defaults to the
VSA's own; `--phase` overrides it. It refuses, naming each missing flag:

- `decision` without `--text`. Start the text with `refined:` when the
  decision changes the Goal or the criteria set, or with `dead end:` for an
  approach not to retry.
- `changelog` without all four of `--conjectured`, `--refuted-by`,
  `--learned` and `--criterion-now`. With one missing, it is a decision.
- `verification` without `--criterion`, `--probe` and `--evidence`, or
  naming a criterion the VSA does not have. Quote the evidence from tool
  output. Appending evidence does not change the criterion's status.

It also refuses any field that spans more than one line.

## soma vsa reconcile

`soma vsa reconcile` merges a feature VSA file into the master VSA
`<slug>` by criterion ID. A criterion takes the feature's status when it moves
forward, a dropped criterion stays dropped, and criteria the master lacks are
added. Decisions, Changelog and Verification entries are appended without
duplicates, and sections the master lacks are added. Differing text, evidence or section
content, a status regression, a duplicate ID, a likely section rename, or two
log entries with the same timestamp and phase are conflicts, settled by
`--on-conflict error|prefer-master|prefer-feature` (default from
`<soma-home>/vsa/config.json`, else `error`). Under `error` nothing is
written and the verb exits 1 listing the conflicts. A second run with the same
feature file changes nothing. The feature file is neither moved nor required
to carry an ephemeral header. `--dry-run` reports the merge without writing;
`--json` prints the report as JSON.
