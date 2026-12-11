---
name: orienteer
description: "Use to chart a shared map of decision nodes for a loose idea whose route to the destination needs more than one session, or to walk an existing map's frontier. Every operation is a `soma graph` verb and nodes close through their checkpoint gate."
effort: medium
version: 1.0.0
metadata:
  short-description: Soma work-graph navigation doctrine
---

# Orienteer

## Ideal result

A map whose frontier names the next takeable node, and every worked node closed through its checkpoint gate with a resolution someone else can check.

Chart a map when the path to the destination still needs decisions across sessions. Work directly when the route is clear and fits one session. If charting finds no fog, report that and stop.

## Route notes

Use [Chart the map](Workflows/ChartTheMap.md) for a loose idea and [Walk the map](Workflows/WalkTheMap.md) for an existing map. The root node identifies the map.

## Tools

| Verb | What it does |
| --- | --- |
| `soma graph frontier <root>` | open ∧ unassigned ∧ unblocked, confirmed by direct fetch; ordered by how many open map nodes each one unblocks, then shallowest, then oldest |
| `soma graph node <id>` / `soma graph list [--root <id>] [--state open\|closed\|all] [--limit <n>] [--cursor <opaque>]` | read one node, body included — never `gh issue view`; `list` pages a repository or a root's subtree read-only, `next` continuing where the page stopped and null only at the end |
| `soma graph claim <id>` | assign, re-read, tie-break on race; refuses a closed node or one with an open blocker |
| `soma graph release <id>` | identity-bound self-release: abandon your own claim (the claim-race loser's DELETE-self, promoted to a verb); only ever unassigns the acting identity |
| `soma graph add <root> … --checkpoint <id>` | create node (+ `--blocked-by` edges, which may name `owner/name#N` in another repo), structurally validated; refuses without a checkpoint or with an unreadable blocker; refuses a `--kind build` body missing `## Deliverable` or `## Acceptance criteria`, and any body carrying `[NEEDS CLARIFICATION]` (`references/build-brief.md`); a `build` or `task` node in a repo with a root `VSA.md` needs `--isc <ISC-n>` (the criterion it moves) or `--isc-none "<reason>"` when none fits; `--once <marker>` (GitHub, with `--label`) returns the node you already filed with that marker instead of a second; `--once <marker> --dry-run` only reports that node and its parent (or `found:false`), writing nothing; refuses when the parent already has the children-per-node cap its map root declares, or the map is at its declared open-node cap, unless `--over-budget "<reason>"` is given, which records the reason under `## Over budget` in the new node's body; it also refuses when the root's typed block does not parse or the budget cannot be read, and `--over-budget` then files anyway and records `Budget not checked: …` |
| `soma graph link <id> [--blocked-by <ref>]… [--parent <id>]` | add blocking edges to an existing node: a dependency found later; with `--parent`, the repair a failed `add` prints (edges first, then attach) |
| `soma graph chart … --checkpoint <id>` | create a typed map root; GitLab requires `--home-project <group/project>`; `--spawn-children-per-node <n>` / `--spawn-open-nodes <n>` declare the map's spawn budget (see `references/map.md`); `--once <marker>` (GitHub, with `--label`) returns the root you already charted with that marker instead of a second; `--once <marker> --dry-run` only reports it (or `found:false`), writing nothing |
| `soma graph close <id> --resolution-file <path> [--gist <line>]` | post the prose, run declared probes, derive the receipt, refuse a hollow close. A PR, MR or commit says `Refs #N`, never a closing keyword: the tracker would close the node on merge and skip the gate (`references/closing.md`) |
| `soma graph audit <root>` | what the gates cannot see: closed-without-receipt, can-never-close, claimed-in-flight; plus a spawn section with open and closed counts, the spawn rate R (mean children per closed node), the caps, and the nodes over them |
| `soma graph decisions <root> [--write]` | the map's decision index, derived from receipts; `--write` splices it into the map body |
| `soma graph rule <id> --text <ruling>` | append a dated ruling (`--text-file` for several lines) under the node body's `## Rulings`, where a resumed worker reads it; append-only; refuses a closed node |

`--repo github:github.com/<owner/name>` (or `SOMA_GRAPH_REPO`) picks the store;
it defaults to the origin remote, and a node named in full (`…#N`) picks its own.
A bare `owner/name` takes the remote's host, and refuses outside a checkout.

## Guards

- Use `soma graph` for every graph operation. Its verbs enforce structural validation, cycle rejection, claim tie-breaks, and the checkpoint gate. Creation flags follow the forge's capabilities.
- **Plan, don't do.** Each node resolves a decision. The pull to just do the
  work is usually the signal you've reached the edge of the map and it's time to
  hand off. Map **Notes** can override this (how a walked map allows **Build**
  nodes, `references/walker.md`); absent that, produce decisions, not deliverables.
- **File only what the destination needs.** Before any `add`, ask whether the destination's test fails without it; if not, it is one line under **Out of scope**, no node. In scope is not the bar; necessary is (`references/fog.md`).
- **One node per session** — research nodes excepted.
- **Claim first**, before any work, so concurrent sessions skip it.
- **Refer by name.** In everything the human reads, name a map or node by its
  title, never by a bare id. A wall of `#42, #43, #44` is illegible; the id and
  URL ride *inside* the name, never stand in for it.
- **The map is an index, not a store.** A decision lives in exactly one place —
  its node. The map gists and links, never restates.
- **HITL means a human speaks for themselves.** The agent never stands in for
  their side; a grilling agent that answers its own questions has broken this.
- **Scaffold nodes attach below their spawning node, never to the map.** The
  map's children are the route; work thrown off by one step is an
  implementation detail of that step, and the edge records which one. This is
  **provenance, not concealment** — the frontier walks the whole subtree, so
  placement never hides a node (#557). To keep work off the frontier, use one
  of the three things the predicate actually reads: **close** it (past the
  destination), **block** it (waiting on something), or **claim** it (yours,
  in flight). Burying it is not among them.

## References

Load only what the task routes to.

| File | Load when |
| --- | --- |
| `Workflows/ChartTheMap.md` | Charting a new map from a loose idea |
| `Workflows/WalkTheMap.md` | Resolving a node on an existing map |
| `references/map.md` | Writing the map body, or creating a node — anatomy, constraints, `autonomy` vs `kind`, the five work kinds |
| `references/closing.md` | Closing a node — checkpoints, probes, the probe registry, AFK vs HITL receipts, attestation |
| `references/fog.md` | Deciding whether something is fog, a node, or out of scope — or a constraint instead (`map.md`) |
| `references/walker.md`, `references/build-brief.md` | Filing build work an autonomous walker (e.g. ranger) should take: unclaimed, `build` kind, squash-safe probes, bundles split (walker); the body itself — the brief template, nothing left to decide, one vertical slice per node, retro the expensive PRs (build-brief) |

## Lineage

Forked from Matt Pocock's `wayfinder` skill and re-based onto the `soma graph` verbs. Upstream is a **manual cherry-pick** relationship: improvements are ported by hand through a reviewed PR, never by re-syncing. Two copies with diverging conventions would be the two-authoritative-homes problem this doctrine exists to prevent.

Doctrine record: DD-16 and its Amendment A in `design/design-decisions.md`; the typed contracts in `docs/work-graph.md`.
