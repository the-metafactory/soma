# Chart the map

## Ideal result

One session leaves a typed map with a testable destination, confirmed constraints, and checkpoint-backed nodes for the decisions that can already be specified. The report names the map, the frontier, and the fog that remains.

## Guards

- Chart decisions for later sessions to resolve. If the route is clear and fits one session, report that there is no fog and stop charting.
- Treat a constraint found in memory or Purpose as a candidate. Have the principal confirm, amend, or drop it before it enters the map.
- Propose the constraint in terms of the work. Keep private details, source notes, and raw recall output out of the tracker. Confirmation of a constraint grants no disclosure permission.

## Route notes

### 1. Name the destination and its constraints

Run a `/grilling` and `/domain-modeling` session to pin down what this map is
finding its way to — the spec, decision, or change. One or two lines that a
later session can orient to before choosing a node.

Write it as a **test someone can run**: who does what, and what they observe.
"A newcomer installs it with one installer and works on real data without help"
is a destination. "Every load-bearing decision is resolved" is not: no one can
check it, so nothing ever falls outside it and the map never closes. When the
test passes, the map closes; what is left becomes a new map.

The destination fixes the scope, so it is settled first: everything the test
does not need is out of scope, and everything it needs is either charted or fog.

Then ask what is **fixed regardless of route** — budget, time, tooling that
cannot change, things that must not break, capabilities not available. This pass
is easy to skip, because nobody volunteers a constraint they think is obvious;
it is not obvious to the map. And a constraint that surfaces late is expensive:
the decisions it invalidates were charted, worked, and closed against options
that were never on the table. What to do with those closed decisions is an open
question with no verb behind it — which is why eliciting the constraint now is
the cheap half.

**Seed it from the principal's own store, then confirm.** A principal's recorded
purpose and constraints routinely encode exactly this class of fact — capacity,
budget, time, non-negotiables — and reading them costs less than waiting to be
told:

```bash
soma memory recall "budget capacity constraint deadline"   # read-only
```

Vary the query to the effort — that one is a starting point, and whole-file term
scoring returns near-misses beside the hits. Every result carries a verification
banner with an age on it: **respect it**. A note records what was true when it
was written, and a stale one proposed as a live constraint puts a predicate on
every answer that may no longer hold.

`~/.soma/profile/purpose.md` carries the same class under Commitments. Where
there is no Soma home — orienteer runs in any repository — this pass is simply
the question, asked.

Phrase a candidate constraint as, for example, *"no budget for paid services"*. Confirmed constraints go in the map's **Constraints** section (`references/map.md`).

### 2. Map the frontier

Grill again, **breadth-first** this time: fan out across the whole space rather
than deep on any one thread, surfacing the open decisions and the first steps
takeable now.

**If this surfaces no fog** — the way to the destination is already clear, the
whole journey small enough for one session — you don't need a map. Stop and ask
the user how they'd like to proceed.

### 3. Create the map

The map is the typed root node: a GitHub issue or GitLab Epic whose body carries Destination, Constraints,
and Notes filled in, Decisions-so-far empty, and the fog sketched into **Not yet
specified**. The body template is in `references/map.md`. On GitHub, label it
`orienteer:map` for list discovery. On GitLab, retain the Epic ref returned by
`chart`; GitLab chart refuses labels.

Put in **Notes** what every later session needs before choosing a node: the
domain, the skills to consult, standing preferences, and any override of the
plan-don't-do default. Notes orient the session; anything an *answer* could
violate is a constraint, and belongs in Constraints where a later session will
check its options against it.

```text
soma graph chart --title "…" --autonomy approve --checkpoint <id> \
  --body-file <path> \
  [--repo <forge>:<host>/<path>] [--home-project <group/project>]
```

On GitHub, also pass `--label orienteer:map`.

On GitLab, `--home-project` is required. Its project must sit under the Epic's
group; the typed root records it as `home`, and every new route node goes there.
Use `--repo` for that same project when charting outside its checkout.

### 4. Create the nodes you can specify now

Usage notation. Choose one value for each alternative and substitute the placeholders before running the command.

```text
soma graph add <root> \
  --title "…" --autonomy <auto|propose|approve> --kind <research|prototype|grilling|task|build> \
  --checkpoint <id> --body-file <path> \
  [--probe '{"type":"command","run":"…","timeoutSec":600,"expectExit":0}'] \
  [--blocked-by <id>]… \
  [--isc <ISC-n> ... | --isc-none "<reason>"]
```

When filing a `build` or `task` node in a repo with a root `VSA.md`, pass
`--isc` with the criterion the node moves, or `--isc-none "<reason>"` when none
fits; `add` refuses the node otherwise.

On GitHub, also pass `--label orienteer:<kind>`.
On GitHub an unknown label is created by the call rather than rejected by it, so
there is no pre-step — but a typo silently adds a junk label instead of failing,
so check what you wrote. Labels are write-only decoration, not a second source of
truth (`references/map.md`); skipping them leaves the human with a list of
indistinguishable rows. GitLab currently refuses labels; record its Epic
and child refs for navigation.

Ids don't exist until create returns, so wire the edges you can and make a
second pass for the rest. Wiring sorts the nodes into the frontier and the
blocked; everything you can't yet specify stays in the fog.

Before choosing `autonomy` and `kind`, read `references/map.md` — they are
different vocabularies and only one is enforced. Before declaring probes, read
`references/closing.md`: an `auto` node with zero probes is refused at creation,
and a `command` probe the adopter's registry doesn't authorise will refuse at
close. Give every `command` probe an absolute `cwd` that matches its registry
entry: ranger checks the literal `run` and `cwd` before it takes a node, so a
probe with no `cwd` sends a walkable node to provisioning.

Check the result: `soma graph frontier <root>` should return exactly the nodes
you expect to be takeable. A short frontier means a missing membership edge.

### 5. Resolve independent research in parallel

For each `research` node you just created, spin up a `/research` subagent to
resolve it in parallel, capturing its findings on a throwaway `research/<name>`
branch with a context pointer from the node. Research is the one kind that may
resolve more than one per session.

### 6. Report the frontier

Report the map by name, the frontier, and what stayed in the fog. Do not start
resolving — that is the next session's work.
