# Writing a build node

A build node's body is the worker's whole brief (`references/walker.md`). The
worker reads it, the map's Destination, Constraints and Notes, and nothing else,
then opens a PR that a reviewer judges round by round. The rules below come from
reading the review threads of the costliest PRs among 77 node → PR pairs across
ranger, soma and seelite (2026-10-05). That was a case reading, not a controlled
study, and each rule cites the PR whose miss it targets so the reasoning can be
checked there. Two patterns recurred in those threads: **design left open in
the brief**, which the worker settles by invention and the reviewer then takes
apart one hole per round, and **work too wide for one review**, either bundled
in from the start or added while the PR was in review. Reviewer noise also cost
rounds, but that is not a brief problem and is not addressed here.

## Nothing is left to decide

A build node is filed below a closed decision, because the decision made it
specifiable (`references/fog.md`). If writing the brief surfaces a choice the
decision did not settle, **you settle it in the brief**: pick the simplest
reversible option and write it under **Assumptions** as
`Default: <choice>, because <one line>`. The worker builds it, the PR body and
close receipt list it, and the principal overturns it on the PR if it is wrong.
Taste counts as reversible: wording, layout and feel take a default and merge
normally.

Only three kinds of choice are not yours to default. Each becomes a `grilling`
node below the decision, and the build node `--blocked-by` it:

- **irreversible**: deletion, a data migration, published content, money spent;
- **a security or matching boundary**: what is allowed, matched or trusted;
- **a contract across repositories**: an API another repository consumes.

When you cannot tell whether a choice is one of these, treat it as one.

Never hand the choice to the worker. A brief with a section headed "Shape (to
settle in the build)" let the worker on ranger#82 hand-roll a config-include
walker, and rounds three to five each found a new hole in it (unicode paths,
`~user` expansion, symlinks) until the brief was amended to fail closed and the
walker deleted. A `[NEEDS CLARIFICATION]` marker anywhere in the body means
the same thing: not ready to file as build.

`soma graph audit <root>` reports every open `kind: build` node missing the exact
`## Deliverable` or `## Acceptance criteria` heading, missing a `Live probe:`
line with non-empty text under `## Acceptance criteria`, or carrying the literal
`[NEEDS CLARIFICATION]` marker, as `build-brief-not-ready`. JSON lists these under
`buildBriefNotReady` with the node `id` and a `missing` array naming absent
headings, `Live probe`, and any marker found. A line outside the acceptance
section or with only whitespace after `Live probe:` does not count. It checks
structure and the declared repository: an open build node whose body, or failing
that its parent's, declares another repository than its own is listed with
`repository-mismatch`. Empty or vague criteria and the probe's meaning
remain a review concern.

`soma graph add --kind build` refuses a body missing either heading, and
`soma graph add` refuses the marker for every kind; both name each missing item
as `build-brief-not-ready` and file nothing. A missing `Live probe:` line is left
to audit. `graph add --kind build` also refuses, as `repository-mismatch`, a node
that would be filed outside its declared repository. `graph edit` and the store
check nothing, so a consumer such as ranger may refuse to execute a not-ready
node at walk time (`references/map.md`).

**Name the mechanism at a security or matching boundary.** Where the change
decides what is allowed, matched, or trusted, the brief states the approach:
an allowlist, fail-closed on the unknown case, an exact comparison over a
canonical form. Naming it is necessary, not sufficient: the named form must be
lossless. ranger#63 prescribed "sorted `key=value` records", and in PR #74 the
sorting and then the serialisation each became the next bypass, six rounds on
397 lines. Where losslessness is in doubt, prescribe fail-closed.

## The brief

```markdown
## Deliverable

<one sentence: what exists or behaves differently when this lands, observable
from outside the module>

## Settled by

<the decision node this implements, by name with link, and the rule it settled,
in one or two lines; never restate a map constraint>

## Acceptance criteria

- Given <state>, when <action>, then <observable result>
- Given <a failure case: bad input, missing dependency, denied access>, when …,
  then <the defined failure behaviour>

Test seam: <the interface the tests drive, the highest one that reaches the
behaviour>

Live probe: <command or verify-skill run that shows the change working beyond
the test suite>

## Touches

Repository: <owner>/<name>

<modules or areas, not line numbers>

## Assumptions

- <assumption>: if it turns out false, stop and escalate on the node instead of
  working around it

## Out of scope

- <adjacent work this node does not do>
```

- **`Repository:`** names where the change lands, on its own line under
  `## Touches`. A line in a code block, quote or comment, or one that opens in inline code, does not count. A walker builds a node in the repository its issue is filed in,
  so write the line when that could be in doubt, and file the node there with
  `--repo`. A build brief without it inherits the line of its direct parent;
  its own line overrides the parent's.
- **Acceptance criteria** are testable and observable. "Fast", "robust",
  "clean" are not criteria. At least one criterion is a failure case, and the
  named seam is where the tests drive them; an untested failure path is what
  reviewers flag round after round (seelite#687: "seed 0 only", "printed, not
  asserted").
- **Assumptions** are stop triggers and defaults, not a risk register. List
  only the ones whose failure would change the deliverable, and each
  `Default:` the brief chose; `- none` is a real answer.
- **A skill the worker needs** is named by path under **Touches**. A walker's
  session may list only some skills, and a worker cannot find one it is not told
  about: for example, if the writer skill is installed, give the worker the resolved path to `skills/writer/SKILL.md` in the Soma home.
- **Out of scope** binds the review too. A finding that asks for *more* than the
  acceptance criteria (a further feature, an adjacent improvement) is neither
  another commit on the PR nor, by default, a new node: it goes through the
  necessity test (`references/fog.md`) and usually lands as one line under the
  map's **Out of scope**. seelite#561
  added five features after its seventh round and needed three more. A defect
  the PR itself introduces is not new scope: a regression, a security hole or a
  broken invariant in the changed code is fixed on the PR, whether or not the
  criteria named it.

## One slice per node

One node is one vertical slice: a narrow path through every layer it needs,
complete on its own and reviewable in one sitting. The size rule has to be
checkable when the node is filed, before any code exists, so it is
structural, not a line count:

- **One cluster of acceptance criteria.** Criteria that could be met, merged,
  and judged independently are separate nodes.
- **No slices inside a node.** A brief whose plan reads "slice 1 / 2 / 3"
  is three nodes chained with `--blocked-by`. seelite#687 shipped three slices
  in one PR.
- **Split before filing.** If the brief needs more than one Deliverable
  sentence, or Touches lists areas that do not change together, split it now.
  Splitting after a review has started costs the rounds already spent.
- **Wide mechanical changes** (a rename, a schema migration) go expand →
  migrate → contract, one node each, so no single PR has to be reviewed whole.

A line budget belongs to the walker, which can measure the diff; orienteer
cannot.

## After the batch: retro the expensive ones

When a walked batch lands, run `/retro` on any PR that needed four or more
review rounds. The point is not the PR but the environment: a missing check, a
reviewer rule that misfires, a brief section that would have caught it. A fix
that belongs in this doctrine comes back here as a reviewed PR.
