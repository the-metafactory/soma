<!--
  Soma
-->

<p align="center">
  <img src="docs/diagrams/2026-05-16-soma-nautilus.jpg" alt="Soma, chambered nautilus, the durable portable self" width="320" />
</p>

<h1 align="center">Soma</h1>

<p align="center">
  <strong>Soma lets you change tools without losing the assistant.</strong>
</p>

<p align="center">
  Your assistant's identity, purpose, memory, skills, and working method kept in one place —<br />
  projected into Claude Code, OpenAI Codex, Pi.dev, Cursor, and future substrates.
</p>

<p align="center">
  <img alt="Version" src="https://img.shields.io/badge/version-0.36.0-2A3F6A?labelColor=0E1726" />
  <img alt="License" src="https://img.shields.io/badge/license-MIT-2A3F6A?labelColor=0E1726" />
  <img alt="Runs in" src="https://img.shields.io/badge/runs%20in-Codex%20%C2%B7%20Pi.dev%20%C2%B7%20Claude%20Code%20%C2%B7%20Cursor-2A3F6A?labelColor=0E1726" />
</p>

<p align="center">
  Soma is <a href="https://meta-factory.ai">Meta Factory</a>'s first Arc-distributed package.<br />
  Join the Meta Factory community on <a href="https://discord.gg/32xa5ev6Tq">Discord</a>.
</p>

---

## Current release: 0.36.0

[0.36.0](https://github.com/the-metafactory/soma/releases/tag/v0.36.0)
adds commands and tightens the policy guard. `soma status` shows which
substrate projections are stale, and `soma reproject --all` refreshes them.
`soma mcp serve` offers read-only Soma tools to any MCP client.
`soma replicate` keeps a Soma home in sync through a git remote.
`--public-safe` projects the working method into cloud, CI and devcontainer
sessions without private identity, purpose or memory. `soma policy grant`
and `revoke` manage the permissions table from the principal's terminal, and
the Codex, Grok and Pi.dev hooks now enforce it as Claude Code does. A session's first edit in a project waits
until it has read the project's `VSA.md`. `soma ship merge` also merges GitLab
merge requests. Five known residuals are listed in the changelog.

Earlier releases are summarized in [docs/release-notes.md](docs/release-notes.md).

## Why this project?

Every coding agent you adopt rebuilds the assistant from scratch. Claude Code,
Codex, Pi.dev, and Cursor each want their own instruction files, their own
memory, their own skill format. Switch tools and you start over; run two at
once and you maintain two drifting assistants. The work that makes an assistant
*yours* — who it is, what it is for, what it has learned, how it works — ends up
trapped inside whichever host you happened to use.

A useful AI assistant is not just a model prompt. It is a portable operating
context around the model:

- identity: who the assistant is and who it serves
- purpose: goals, principles, commitments, and desired state
- memory: what has been learned across sessions
- skills: reusable procedures and capability folders
- working method: Algorithm, VSA, verification, and learning loops
- policy: privacy, permission, and evidence rules

Soma keeps that core in one filesystem-native home and projects it into each
host, so Codex, Claude Code, Pi.dev, Cursor, and future substrates share one
assistant instead of each becoming a separate island. Change tools without
losing the assistant.

This idea was proven before Soma. Daniel Miessler's
[Personal AI Infrastructure (PAI)](https://github.com/danielmiessler/Personal_AI_Infrastructure)
showed that deep operating context can become active inside an AI assistant,
and his [TELOS](https://github.com/danielmiessler/telos) framework gave that
context a structure — missions, goals, problems, strategies, projects, and
measures of progress. Soma takes the durable parts of that approach and makes
them substrate-portable. PAI and TELOS are the inspiration and a first-class
import source; Soma is independent, MIT-licensed tooling, not a PAI fork.

---

## The shape

```text
             +----------------+
             |   Soma home    |
             | identity       |
             | purpose        |
             | VSA            |
             | skills         |
             | memory         |
             | policy         |
             | Algorithm runs |
             +--------+-------+
                      |
        +-------------+-------------+
        |             |             |
     Codex      Claude Code      Pi.dev      Cursor      Cortex/Myelin
  projection     projection   projection   projection      planned
```

Soma owns the durable assistant core. Adapters own the substrate-native shape:
instruction files, rules, hooks, skills, extensions, lifecycle writeback, and
cleanup behavior.

Soma deliberately does not own the chat UI, model provider, package manager,
observability stack, bus, or agent orchestration layer. Those stay with the
host substrate and the surrounding Meta Factory stack. See
[docs/boundaries.md](docs/boundaries.md) and
[docs/substrate-adapters.md](docs/substrate-adapters.md).

---

## See it work in Codex (~5 minutes)

The fastest way to understand Soma is to project it into one substrate and run
a single gated task. This walk-through uses Codex; any supported host works.

### Prerequisite: install Arc

Soma is distributed as an Arc package. If you do not have `arc` yet, install
the Arc CLI first:

https://meta-factory.ai/download

If your Arc setup requires authentication, run `arc login` before installing
Soma.

```bash
# 1. Install Soma (Arc, or from source - see Install below)
arc install https://github.com/the-metafactory/soma

# 2. Create your Soma home (identity, purpose, memory, skills, policy).
#    If an existing Claude Code / PAI installation is found, init also
#    imports its skills and identity. On a fresh machine (no Claude at
#    all) it starts from the starter profile — run `soma init` without
#    --apply first to see the dry-run plan.
soma init --apply

# 3. Project that core into Codex
soma install codex --apply

# 4. Inspect exactly what was generated for the host
soma export codex --out ./soma-codex-preview
soma doctor --substrate codex
```

**What to expect from step 2:** `soma init --apply` prints `soma init — applied`
followed by one line per step. `bootstrap-soma-home` always runs first;
`migrate-claude-skills` and `migrate-pai` appear only when an existing
installation was detected (an empty `~/.claude/skills` is reported as
"empty — nothing to import" and skipped). Afterwards `~/.soma` contains
`profile/`, `skills/`, `memory/`, `isa/`, and `policy/` — see
[docs/soma-home-layout.md](docs/soma-home-layout.md) for the full layout and
which init steps run when.

Open `./soma-codex-preview` and you will see the same assistant context rendered
in Codex's native shape: AGENTS instructions, rules, skills, and memory
summaries. Nothing is hidden in a binary — it is all readable files.

Goal records live in `<soma-home>/profile/goals/G<n>.md`. Create a draft,
then activate it after its sensor has been provisioned in Reflex:

```bash
soma goal add --supports M1 --wording "<private wording>" \
  --sensor <activation-id> --mechanism "<what moves it>" \
  --first-move "<the next step>" --review-by 2026-12-31
soma goal activate G5
soma goal set-status G5 paused
soma goal list
soma goal list --wording
```

`add` prints only the new ID and always writes `status: draft`. Every goal says
how it is measured, what moves it and what happens next: `--sensor`,
`--mechanism` and `--first-move` are required, and a missing one exits 2 with
an error that names it (Sensor, Mechanism or First move). `--accept <hash>`
needs none of these flags: the goal takes its sensor from the accepted
proposal and lists the proposal's mechanisms in its body, and has no
`mechanism` or `first_move` field. IDs start at G5 and use the
largest existing `G<n>.md` filename plus one, leaving gaps untouched. Repeat
`--supports` to name multiple missions; `--review-by` is optional on creation.
Wording, mechanism and first move must each be one non-empty line; they are
stored as `mechanism` and `first_move` in the frontmatter. Goal files written
before these fields were required still load. Edit wording and supports by hand
afterwards.

`activate` requires `sensor` and a valid `review_by` date. It reads every
`*.yaml` under `~/.config/reflex/personal-activations` by default. Set
`goals.activations_dir` in `<soma-home>/config.yaml` to use another directory:

```yaml
goals:
  activations_dir: ~/.config/reflex/personal-activations
```

`REFLEX_ACTIVATIONS_DIR` takes precedence over that config key. Config paths
may be absolute, start with `~/` (expanded against `--home-dir` or the user's
home), or be relative to Soma home. Missing config or an unset key uses the
default; unreadable or invalid config refuses activation. `activate` requires
the sensor in a blueprint's
`activations[].id`, with `schema: metafactory/activation/v1`. A missing directory,
unreadable, unparseable or invalid blueprint, absent sensor, missing required
field, or nonexistent goal refuses activation with exit 1 and leaves the goal
unchanged. Soma never writes the Reflex blueprints.

`activate` and `set-status` change only the status scalar, preserving the rest
of the file. `set-status` accepts `paused`, `achieved`, `dropped` or `draft`;
becoming `active` requires `activate`. `list` prints ID, status, supports and
sensor for every goal. Only `--wording` includes the private first body line;
other body text is never printed. Goal commands other than `catalog`, `projects`
and `project-edit` accept `--soma-home <dir>`
or `--home-dir <dir>` (which resolves Soma to `<dir>/.soma` and Reflex to
`<dir>/.config/reflex/personal-activations` unless a config or environment
override is set). Without the flag they use `SOMA_HOME` when it is set and
non-empty; `catalog`, `projects` and `project-edit` still require the flag.
Keep wording in Soma home; use goal IDs in trackers, run metadata and logs.

`soma goal catalog --wording --soma-home /absolute/canonical/path` returns
private JSON for local display. Both flags are required. Version 1 has
`coverage` for missions and goals, `records` with ID, title, kind, lifecycle
and source, and `links` from goals to the listed missions they support.
Mission lifecycle is `unknown`. Only an empty section or empty goals directory
reports `ready` with no records. Missing, malformed or redirected sources
report `unavailable`. Each mission must be a `- M1: Title` style bullet with
a unique code. Keep stdout out of logs and shared events.

The catalog uses descriptor-relative reads on macOS and glibc Linux
(arm64 and x64). Unsupported systems report both collections unavailable. Limits are
1 MiB per file, 8 MiB total for goals, 1,024 records per collection, 4,096
entries per directory, 16,384 characters of frontmatter per goal,
16,384 support references across all goals, and 1 MiB for
the complete JSON response, split evenly between the two collections.

`soma goal projects --wording --soma-home /absolute/canonical/path` reads
`profile/projects.yaml` and validates every goal ID against the same goals
collection. Both flags are required. Keep the private JSON out of shared
events and logs. The command never creates or edits records.

```yaml
version: 1
projects:
  - id: P1
    title: Example
    lifecycle: active
    addGoals: [G1, G2]
  - id: P2
    title: Chapter
    lifecycle: draft
    parent: P1
    excludeGoals: [G2]
    contributesTo: [P3]
  - id: P3
    title: Collection
    lifecycle: paused
```

Use a unique ID starting with P followed by 1–127 ASCII letters, digits,
underscores or hyphens, a single-line title of 1–512 characters, and a
lifecycle of `draft`, `active`, `paused`, `completed` or `archived`.
Each project inherits goals from its one optional parent. It can drop
inherited IDs with `excludeGoals` or assign IDs with `addGoals`. Additional
`contributesTo` edges carry no inheritance. Together these edges and parent
links must form an acyclic graph with no missing targets or duplicate edges.
In this example P2 inherits G1 alone.

Version 1 returns `coverage.projects` and `projects` with resolved
`effectiveGoals`, absent parents as `null` and absent lists as `[]`.
Records and ID lists sort lexicographically by ID. A valid empty list with
a readable goals collection reports `ready`. A missing or invalid file,
unavailable goals, conflicting overrides, duplicate IDs, unsupported
platform, more than 1,024 projects or a response over 1 MiB reports
`unavailable` with no projects.

#### Approved project edits

`soma goal project-edit --wording --soma-home /absolute/canonical/path`
reads one private JSON request from stdin. The launcher verifies the active
CLI in the configured Soma home. The explicit path selects the target data.
Keep stdin, stdout and the profile private.

First send `{"version":1,"op":"read"}`. The reply contains `version`,
`status`, `revision` and the resolved `projects`. A valid profile with a
readable goals collection and no project file returns `missing`. An existing
catalog returns `ready`. The revision covers the profile identity, project
definitions, audit events and available goal IDs.

New project files use storage version 2. Both commands still read version 1
files without upgrading them. A read of an existing version 1 file returns
`"requiresUpgrade": 1`. Before writing, obtain explicit approval to upgrade
that file along with the proposed edit. Include `"upgradeFrom": 1` in that
request only. The first approved edit and the format upgrade take effect
together. **Soma 0.33.0 reports version 2 files as unavailable.** Keep a
private copy before upgrading if you need to restore a version 1 file.
The JSON request and response envelopes stay at version 1.

After the principal approves the exact change, submit a complete project
with a fresh request UUID and the revision you read. The caller obtains
approval. The CLI requires its explicit confirmation on every write.

```json
{
  "version": 1,
  "requestId": "11111111-1111-4111-8111-111111111111",
  "expectedRevision": "<64 lowercase hex characters from the read>",
  "confirmed": true,
  "project": {
    "id": "P1",
    "title": "Example",
    "lifecycle": "active",
    "parent": null,
    "contributesTo": [],
    "addGoals": [],
    "excludeGoals": [],
    "mode": "activity"
  }
}
```

An existing ID replaces that project's definition. Supply all four
relationship fields, even when empty. Archive by setting `lifecycle` to
`archived`. There is no delete action. Omit the computed `effectiveGoals`.
The optional aggregation `mode` accepts `activity` (default), `equal` and
`weighted`. Set a positive `directWeight` for direct work and use
`weights` for positive weights keyed by parent or additional contribution
target ID. Omitting an optional preference clears it on replacement.

Inspect `status` in the response. An `applied` write returns the new snapshot
and a `receipt` with `requestId`, `projectId`, `previousRevision`, `revision`
and `appliedAt`. Retry the identical request after an interrupted response.
A `replayed` reply carries the original receipt and the latest snapshot.
A stale revision or reused request ID with a different normalized request
returns `conflict`. Read again and reconfirm before resubmitting a change.
Missing confirmation, invalid relationships and malformed requests return
`invalid`. Unsafe paths, invalid sources and lock contention return
`unavailable`. Errors never include record details.

Writes lock the profile directory, recheck the source and atomically
replace `projects.yaml` with a private file containing both the projects
and their `receipts`. Use the editor for concurrent changes. External
writers must respect the same advisory lock. Each receipt binds its state digest and the
preceding receipt through SHA-256. The file also stores the latest revision
in `receiptHead` so an incomplete history fails validation.
It cannot authenticate the writer of a local file. Each request is limited
to 256 KiB. The file and response are each limited to 1 MiB. Once 2,048
receipts or a size limit would be exceeded, writes fail without pruning
history.

`soma goal sweep` checks each active goal's pursuit, review date and sensor.
It publishes three job runs through the run ledger, with check states `ok` or
`regressed` on `G<n>.pursuit`, `G<n>.review` and `G<n>.sensor`. Goal wording is
never included. Draft, paused, achieved and dropped goals are skipped.

Pursuit requires an open VSA or open map root serving the goal with an update
in the last 14 days (`pursuit_window` overrides this), or an enabled scheduled
Reflex blueprint serving it. A map's descendants count toward its latest
update; the goal's sensor blueprint never counts as pursuit. Reviews become
overdue the day after `review_by`, dated in the zone from `--timezone`, then
the `timezone` key in `<soma-home>/config.yaml`, then the system zone, then
UTC. Sensor existence checks
all blueprint IDs, including disabled ones. A missing review date or sensor
regresses its check.

Map discovery is restricted to `<soma-home>/profile/goals/sweep.yaml`:

```yaml
repos: [owner/name, owner/another-repo]
```

When the file is absent, one warning is printed and only VSAs and blueprints
are scanned. Blueprints use the same directory selection as `goal activate`.
An unreadable repo produces a failed pursuit run with no state; review and
sensor checks still run, and stderr names the repo. Other unreadable sources
likewise fail only the checks that need them. Check or publication failures
exit 1. With `SOMA_PRINCIPAL` unset, no envelopes are published: the sweep
prints ID-only results to stdout and exits 0. Scheduling this command in
Reflex is an operator task.

A goal's sensor reports its state on the run ledger (see [Run ledger](#run-ledger)).
`soma goal sense queue` measures the current open Ranger escalation queue:

```bash
soma goal sense queue --goal G8 --source ranger-escalations --max 2 [--route escalate-hitl|provisioning]
```

With the `ranger-escalations` preset it opens `~/.config/ranger/state.sqlite`
read-only and counts `escalations`
whose `status` is `open` and whose `route` matches the flag (default:
`escalate-hitl`). A count at or below the nonnegative integer `--max` is
`on-track`; above it is `off-track`. An empty queue counts as zero. There is
no time window or `at-risk` band. A missing or unreadable journal, including
a missing `escalations` table, publishes `outcome: failed` with no state and
exits 1. The sensor never creates, migrates or writes the journal. Unsupported
source names, invalid routes and negative or noninteger maxima are refused
with exit 2, before any journal read. There is no path flag; the journal path
moves only through config, below. The run ledger carries the goal ID and state,
never escalation titles or contents, using the same envelope shape as `feed`
below.

`--source` on `queue` and `rate` also names a source declared under
`goals.sources` in `<soma-home>/config.yaml`, so a principal without Ranger can
measure a local queue without changing Soma:

```yaml
timezone: America/New_York        # optional IANA zone for local dates
goals:
  sources:
    ranger-escalations:           # optional: move the preset's journal
      type: ranger-escalations
      path: ~/.config/ranger/state.sqlite
    tickets:
      type: sqlite
      path: ~/data/tickets.sqlite
      open_count: "SELECT COUNT(*) AS count FROM tickets WHERE state = 'open'"
      closed_at: "SELECT resolved_at AS closed_at FROM tickets WHERE state = 'done'"
    inbox:
      type: json
      path: /srv/queues/inbox.json
```

A `sqlite` source opens its file read-only and runs `open_count` (exactly one
row with a nonnegative integer `count` column; more rows fail the read) for `queue` and `closed_at` (a
`closed_at` column of ISO instants; null rows are skipped) for `rate`; a sensor whose query
is not declared is refused with exit 2. A failed query reports only its SQLite
error code, never the query's table or column names. A `json` source is an array of objects
with a string `status`: `queue` counts `open` items, and `rate` counts `closed`
items whose `closed_at` lies in the window. A `closed_at` must carry `Z` or a
numeric offset; a timestamp without a zone fails the read. A `ranger-escalations` source reads
a Ranger journal and is the only type that takes `--route`; the others refuse it
with exit 2. Paths are absolute or start with `~/` (expanded against
`--home-dir`); relative paths and `..` segments are invalid config, so a
declaration never resolves inside a workspace. Names are lowercase letters,
digits and hyphens. A declared name never reaches output: a sensor reports
`source items`, a config error shows it as `goals.sources.<name>`, and an
unknown name is refused with exit 2 without echoing it. A declaration named
`ranger-escalations` must keep the `ranger-escalations` type.
`soma goal propose` measures queue and rate baselines against the relocated
`ranger-escalations` journal too.
A read failure, including a query that tries to write, publishes
`outcome: failed` and exits 1 without quoting the file's contents.

`soma goal sense rate` measures Ranger escalation closures:

```bash
soma goal sense rate --goal G8 --source ranger-escalations --min 2 --window-workdays 3 [--timezone Europe/Zurich] [--route escalate-hitl|provisioning]
```

The preset opens the same journal read-only and counts rows whose `status` is
`closed`, whose `route` matches (default: `escalate-hitl`), and whose non-null
`closed_at` instant lies between the window start and now, inclusive. The
shared workday module starts the window at local midnight on the Nth most
recent Monday–Friday date, including today when it is a weekday. `--timezone`
accepts an IANA zone; without it the command uses `timezone` from
`<soma-home>/config.yaml`, then the system zone, then UTC. The `rate` goal kind
has no default timezone: a proposal passes `--timezone` only when its params
name one, and its baseline uses the same fallback order. For example,
on Wednesday, three workdays start on Monday at 00:00. Weekends inside the
window count; holidays are ordinary weekdays. A weekend run anchors its
window on the preceding Friday.

A count at or above the nonnegative integer `--min` is `on-track`; fewer is
`off-track`, without an `at-risk` band. A missing journal, table or `closed_at`
column (older Ranger), or another journal read failure, publishes
`outcome: failed` with no state and exits 1. The sensor never creates, migrates
or writes the journal. Invalid sources, routes, timezones, minima or workday
counts are refused before reading, with exit 2. Workday counts must be positive
integers. There are no private parameters or mechanism. Closures predating
Ranger's `closed_at` recording do not count, so early windows may read short.
The run ledger uses the same ID-only envelope as the other sensors.

`soma goal sense weekly-output` checks that a job which writes one file per
week wrote this week's file:

```bash
soma goal sense weekly-output --goal G8 --path 'outputs/G8-{week}.md' --due-weekday 5 --due-time 22:00 [--timezone Europe/Zurich]
```

`--path` is relative to the soma home and holds exactly one `{week}`, which
becomes the ISO date (`YYYY-MM-DD`) of the week's Monday. `--due-weekday`
counts from 0 for Sunday, as in cron, and `--due-time` is a local 24-hour
`HH:MM`. `--timezone` resolves as for `rate`: the flag, then `timezone` in
`<soma-home>/config.yaml`, then the system zone, then UTC. The sensor checks
the latest week whose due weekday and time have been reached; until then it
checks the week before, and a Sunday due day belongs to the week that started
the Monday before. If that week's file exists, the state is `on-track`; if it
is absent, `off-track`. Any other failure, such as a directory in the file's
place or a symlink that leads out of the soma home, publishes
`outcome: failed` with no state and exits 1. A template that is absolute, has a
`.` or `..` segment, or lacks or repeats `{week}` is refused before reading,
with exit 2. The sensor only checks that the file exists; it never reads or
writes its contents. There are no private parameters or mechanism.

`soma goal sense feed` is the feed sensor, meant to be run by a Reflex activation:

```bash
soma goal sense feed --goal G5 --url https://example.org/feed.xml [--window-days 7] [--min 1] [--link-match <substring>]
```

It fetches one RSS 2.0 or Atom feed over `https:` (10 s limit for the whole
fetch; up to 5 redirects, every hop `https:`; body at most 2 MiB), counts the
items dated in the last `--window-days` days (RSS `<pubDate>`; Atom
`<published>`, else `<updated>`; items dated after now do not count), and
publishes one `execution.run.finished` with `ran.kind = job`, `ran.ref =
goal-sense/G<n>`, `serves.goal = G<n>` and `state {subject: G<n>, value}`. At
least `--min` items is `on-track`, fewer (including none) is `off-track`.
With `--link-match <substring>`, only items whose link contains that literal,
case-sensitive substring count; items without a link do not count.
For example, `--link-match /shorts/` counts YouTube Shorts while excluding
`/watch?v=` entries. Without the flag, every item in the window counts. An
item with a missing or unparseable date is skipped with one stderr warning
naming its position. A failed fetch (network, timeout, non-2xx, a redirect off
`https:` or past 5 hops, a body over 2 MiB) or a body with
neither an `<rss>` nor a `<feed>` root publishes `outcome: failed` with no
state, names the cause on stderr and exits 1. A goal id that is not `G<n>`, a
non-`https:` URL or a `--window-days`/`--min` that is not a positive integer
exits 2 before anything is fetched or published. The envelope carries the goal
id and the state only, never the URL, the feed title or item text. The feed is
scanned for its item blocks and date elements, not parsed as XML: links are
never followed and entities never resolved. stdout prints the value, the count
and the ledger result; with `SOMA_PRINCIPAL` unset nothing is published and the
exit code is 0 (1 on a failed fetch).

### Proposing a goal

```bash
soma goal propose --wording "<private wording>" [--hint "<revision guidance>"] \
  [--param url=https://example.org/feed.xml] [--json]
```

The session assistant shows the proposal and asks the principal to accept it.
On a yes, the next step is `soma goal add --accept <hash>`. It verifies the
proposal's content hash and 24-hour lifetime, writes a private draft record and
`profile/goals/G<n>.activations.yaml` (0600), then deletes the proposal. Resource
values are resolved locally; stdout prints only the goal and activation ids.
Nothing is installed into Reflex by acceptance. An edit
means re-proposing with `--hint`, producing a new hash. Activation requires a
separate yes naming the goal id. Proposing creates neither a goal record nor an
activation and reserves no goal id; `params.goal: G0` is an acceptance placeholder.

The proposer uses standard-level `soma inference` over mission bullets,
existing goal ids, statuses, kinds and wording for overlap, the kind catalog,
and resource names and types. Wording and hints go to the inference provider;
resource values never do. Replies are validated locally against kind Zod
schemas, with one retry carrying value-free validation errors. A second invalid
reply becomes `validation_failed`, carrying the last value-free validation error
and no `needed_kind`. The CLI exits 1 and writes that failure to stderr in both
text and `--json` modes. `no_fit` is reserved for a validated catalog mismatch.
Before writing a fit, sensor kinds with a baseline (`queue`, `rate`, `feed`)
read their source once without publishing goal state, writing the run ledger or
reaching the bus. The proposal includes `baseline: {state, summary}`, shown next
to the threshold. An off-track reading sends the validated reply and reading
back for one calibration turn; the revised sensor is read against its own
parameters. If it still reads off-track, a warning appears next to the hash.
A failed read records `unknown` and warns without blocking the proposal; a kind
without a baseline warns that its threshold is uncalibrated. Baselines and
warnings are covered by the acceptance hash. Private resources resolve only
locally; baseline summaries and CLI output omit their values, including override
values retained on disk for staging.

Schedules and sensor state rules come from kinds;
`review_by` defaults to today plus 13 weeks. Zero mechanisms is allowed, with a
warning that nothing moves the goal and the sweep's pursuit check will flag it.

Private params use `<resource:name>`. Values come from `profile/resources.yaml`
or `--param key=value`: use `kind.parameter`, a private parameter name, resource
name or resource type (in that precedence order). Values may be JSON for
structured inputs, such as a channel array. Overrides stay local and are stored
only in the successful proposal for later staging. Missing required resources
return `needs_input: [<resource type>]` and create no file. A single matching
resource type can fill an omitted private param or replace a model-supplied
literal. Model-supplied private literals are discarded; ambiguous resources need
a named reference or override.

A valid proposal is written only to
`<soma-home>/profile/goals/proposals/<sha256>.yaml`, mode `0600`. The hash covers
the full YAML bytes. Local output shows the design, state rule, schedules, drop
line, review date, overlaps and any mechanism gap, followed by the hash;
`--json` returns the design as JSON, with resource names and types only. Proposal files older than 24 hours are
pruned on every invocation. Calls create no log or publication; the Claude
backend disables session persistence, hooks and tools for this private call.

On `no_fit` or a fit with a mechanism gap, a second standard-level call to the
same private backend drafts a `build_brief` from the checked-in infrastructure
manifest (`src/flows/goal-kinds/infrastructure.ts`). It lists documented parts from
reflex, pulse, cortex, myelin and soma goal kinds. The brief includes Deliverable,
Acceptance criteria, Touches, Assumptions, Out of scope, a kind sketch, slices
naming their repos, and open questions. Text and `--json` both show it beside the
result; the brief is outside the saved proposal and its hash. A fit without a
gap still uses only one call.

Every string in a brief passes the generic description's private-text check.
Invalid briefs retry once with value-free diagnostics; inference failure,
missing JSON, exhausted validation or copied private text falls back to `no_fit`
with a fixed generic `needed_kind` and no brief. A component beyond the manifest
requires an explicit `new_component` and justification; text output names it as
a breach of the reuse constraint for the principal to decide.

Show the brief to the principal. Only on a yes, file each slice as an unclaimed
`build` node on its repo's map. File each open question as a `grilling` node and
make the build `--blocked-by` it. If no brief is available, use the generic
needed-kind description for grilling. Keep wording, hints, drop text and resource
values out of the tracker. Proposing files no nodes itself.

`soma goal kinds --json` lists the goal-kind catalog for inference; without
`--json` it prints a compact ID, role and description list. The registry lives
in `src/flows/goal-kinds/registry.ts`. Each kind lives in
`src/flows/goal-kinds/<kind>.ts` and declares a strict Zod parameter object, public
parameters, private parameter resource types, its existing command and argv
mapping, a Reflex target, and a fixed default schedule. Sensors own a
state rule rendered from their threshold parameters. Unknown fields and missing
required fields fail `params.safeParse`; JSON output uses JSON Schema for public
parameters and only `{resourceType: "..."}` for private parameters.
Catalog listing never reads private resources. There is no `soma goal run`.

The first kind is `feed`: `goal` and `url` are required; `window_days` defaults
to 7 and `min` to 1, both positive integers. Its argv maps to `--goal`, `--url`,
`--window-days` and `--min` on `soma goal sense feed`. Optional `link_match`
is a string mapped to `--link-match`. Its default schedule is
`30 6 * * *`, timezone `Europe/Zurich`; the proposer must keep it. The declared
target `@jc/goal-sense-feed` uses Cortex's existing `process` handler. Binding
that target to a process spec on the personal stack belongs to goal activation
setup; listing a kind does not install a route or activation.

The `queue` sensor kind requires public `goal`, `source` (only
`ranger-escalations`) and nonnegative integer `max` parameters. Optional `route`
defaults to `escalate-hitl`; `provisioning` is the other accepted value. It has
no private parameters. Its default schedule is `30 6 * * *`, timezone
`Europe/Zurich`, and target is `@jc/goal-sense-queue`, bound during activation
setup in the same way as the feed target.

The `active-item-limit` sensor counts a principal-maintained collection by
state. Public params are `goal`, nonnegative integer `max`, and
`snapshot_weekday` (cron weekday 0–6, default 1/Monday). Its default snapshot
is Monday 07:00 Europe/Zurich (`0 7 * * 1`), after the export; choosing another
weekday derives a weekly 07:00 schedule. It never schedules daily reads.

```sh
soma goal sense active-item-limit --goal G8 --max 3
```

A private `tana-collection` resource in `<soma-home>/profile/resources.yaml`
has this shape (all identifiers below are placeholders):

```yaml
- name: projects
  type: tana-collection
  value:
    type: tana-collection
    status_option_states:
      ACTIVE_OPTION_ID: active
      ONGOING_OPTION_ID: active
      LATER_OPTION_ID: parked
      NEXT_OPTION_ID: parked
      DELEGATED_OPTION_ID: delegated
      COMPLETE_OPTION_ID: done
      CANCELLED_OPTION_ID: done
    excluded_sphere_option_ids: [EMPLOYER_OPTION_ID]
    source:
      index_path: /absolute/path/to/tana-index.sqlite
      tag_id: PROJECT_TAG_ID
      status_field_id: STATUS_FIELD_ID
      sphere_field_id: SPHERE_FIELD_ID
```

The reader selects tag membership, fields and options by ID, never by label.
Current `supertag` search uses labels and its display output collapses multiple
option IDs. The adapter therefore reads membership and all option IDs directly
from that index with SQLite `readonly: true`, and reads display names through
`supertag batch get <ids> --offline --db-path <index> --json --select id,name`.
Every subprocess uses a read verb and closed stdin; no collection writes occur.
The adapter estimates snapshot age from the newest usable `nodes.updated`
timestamp (positive integer milliseconds, at or before the read time) across
the index. This is time since the newest edit, a conservative upper bound on
snapshot age, not an export timestamp: even a fresh export of a workspace idle
for more than 26 hours returns `unknown`. The pinned supertag schema records
indexing time in `sync_metadata.last_sync_timestamp`, which cannot establish
snapshot freshness; see the [timestamp provenance](test/fixtures/tana-collection/README.md#timestamp-provenance).
Baseline labels this estimate as snapshot age, and the local state file records
it as `snapshot_age_ms`. The reader can use an existing `nodes.updated` index;
without one it scans the nodes table and never creates an index.
An estimated snapshot age over 26 hours, no usable timestamp, unknown tag, unreadable
index or failed subprocess returns `unknown`, exits 1 and emits a failed run without a goal
state. The last good local snapshot is retained. Missing resources use the
existing `needs_input: [tana-collection]` proposal path. Baseline calibration
uses the same reader and publishes and writes no sensor state.

Excluded spheres are omitted first. A missing sphere or status, unmapped status
or conflicting non-done statuses makes an item `unclassified`. Among status
values, `done` wins. `on-track` requires active ≤ max and zero unclassified;
an empty collection is on-track. The reader registry is keyed by resource
`value.type`; another source implements `CollectionReader` and registers its
type without changing classification or the kind. The catalog initially asks
for `tana-collection`; source configuration stays inside the private value.

Acceptance saves resolved collection config in the mode-0600 file
`profile/goals/G<n>.active-item-limit.params.json` under soma-home. The staged
activation contains only public params, and the command loads its config by
goal ID. Counts (`active`, `max`, `unclassified`, `parked`, `delegated`) are the
only collection data in stdout and baseline summaries. Run-ledger envelopes
keep the existing goal ID/state contract and contain no resource data. Names
appear only in the mode-0600 `profile/goals/G<n>.state.json`: unclassified items
and active items beyond the limit, ordered by item ID for a stable overflow
list. The list is a report; it does not rank or modify projects.

`integrations/reflex/active-item-limit.yaml` is a public-params-only blueprint
example for `@jc/goal-sense-active-item-limit`. Bind that target to the existing
Cortex process handler running the command above with public payload flags.
The principal cleans sphere/status options before proposing and accepting the
goal. `soma goal add --accept` stages its activation; `soma goal activate`
installs it. No activation or target is installed by this build.

Two mechanism kinds register the landed draft commands. Their default schedules
use `Europe/Zurich`, and private values are resolved locally before execution:

| Kind | Parameters | Private resource types | Schedule | Target |
| --- | --- | --- | --- | --- |
| `outline` | Required `goal`, `tana_tag`, `drafts_dir`; `days` defaults to 7; optional positive integer `slot_minutes` | `tana_tag`: `tana-tag`, `drafts_dir`: `directory` | Monday 06:00 (`0 6 * * 1`) | `@jc/g5-outline` |
| `announce` | Required `goal`, `url`, `channels` (nonempty list of channel names) | `url`: `feed`, `channels`: `channels` | Daily 06:35 (`35 6 * * *`) | `@jc/g5-announce` |

`outline` maps to `soma goal outline --goal ... --tana-tag ... --drafts-dir ...
--days ...`, adding `--slot-minutes` only when supplied. Both numeric parameters
are positive integers. The slot proposal is part of `outline`, with no separate
kind. Its existing target kickstarts the Calendar-granted launchd runner from
node #845: a Cortex-spawned process is silently denied calendar access.
`announce` maps to `soma goal announce --goal ... --url ... --channels ...`,
joining the channel list with commas. Feed URLs must use HTTPS; private parameters
also accept `<resource:name>` references for local resolution. Neither mechanism
publishes a post or writes a calendar event.

Private resources live only at `<soma-home>/profile/resources.yaml`, as one
YAML sequence of entries. For example, using a generic placeholder URL:

```yaml
- name: blog
  type: feed
  value: https://example.org/feed.xml
```

`loadGoalResources({somaHome})` returns the entries;
`resolveGoalResource(resources, "blog", "feed")` returns that pair's value or
`undefined` if absent or differently typed. Names and types are lowercase slugs
starting with a letter; values are JSON-compatible scalars, arrays or objects,
validated against the kind's parameters after resolution. Feed parameters accept
`<resource:blog>` before local resolution and an HTTPS URL afterwards. The loader
does not substitute references or stage activations. A missing file returns an
empty list. Malformed YAML, invalid entries, unknown fields, duplicate name/type
pairs and aliases fail with the file and source line, never resource values.
Keep this file private; inference receives names and types only.

Now run one Algorithm-backed task to see the working method, not just the
context:

```bash
soma algorithm classify --prompt "Add a health-check endpoint to the API"
soma algorithm new \
  --prompt "Add a health-check endpoint to the API" \
  --intent "Expose service liveness" \
  --current-state "No health endpoint exists" \
  --goal "GET /health returns 200 with build info" \
  --criterion "C1:Endpoint returns 200 and is covered by a test"
soma algorithm verify --id <run-id> --criterion-id C1 --status passed --evidence "bun test"
soma algorithm advance --id <run-id>
```

Generated run ids are date-prefixed when you omit `--id`, and `soma algorithm
show --id <run-id>` reports which substrates have touched the run. Phase
advances, criterion verification, capability invocation, and learning
promotion all append substrate provenance when the caller supplies
`--substrate`.

The Algorithm and VSA are implemented by Soma itself — `soma algorithm` and
`soma vsa` work on any substrate, with run state in
`~/.soma/memory/WORK/algorithm-runs/` and VSAs in `~/.soma/isa/`. See
[The Algorithm](#the-algorithm) and [VSA](#isa) below, and
[docs/soma-home-layout.md](docs/soma-home-layout.md) for the full on-disk
layout `soma init` creates.

That run, your identity, purpose, and anything learned now travel with you to the
next host. Switch to Claude Code or Cursor (`soma install claude-code --apply`)
and the same assistant shows up.

---

## Bring your PAI along

Soma runs alongside PAI, not instead of it — your PAI keeps working untouched.
There are two complementary things worth bringing across, and you can use
either or both.

### 1. The ideas: algorithm, memory, learning

Daniel Miessler's deep-context approach — the Algorithm harness, structured
memory, the learning loop, identity, and Purpose — is the durable base. Soma
ships its own Algorithm, memory and Purpose; it no longer syncs them from a PAI
install: `soma migrate pai` and `soma import` were removed. To
run a one-time PAI migration, pin soma 0.25 or earlier, migrate, then
upgrade. [docs/integration-with-pai.md](docs/integration-with-pai.md) describes
that older walkthrough.

### 2. The skills on top: Daniel's published library (and your own)

On top of those ideas, Daniel has published a rich and generous set of skills.
If you already run them through a `.claude` installation, Soma can pull that
whole skill library into a portable home — every skill you have installed, not
only PAI's, so anything you have added comes along too:

```bash
soma migrate claude-skills --from <claude-home>/skills
soma migrate claude-skills --from <claude-home>/skills --apply
```

The migrator classifies each skill as portable, needs adaptation, or
Claude-specific. Add substrate smoke checks when you want proof that imported
skills project cleanly:

```bash
soma migrate claude-skills --from <claude-home>/skills --smoke codex --smoke pi-dev
```

Oversize descriptions can be rewritten for substrate limits:

```bash
soma migrate claude-skills --from <claude-home>/skills --rewrite-descriptions auto --apply
```

Apply-mode migrations create a Git-backed Soma snapshot first, so you can
inspect or roll back the Soma home:

```bash
soma history
soma snapshot --name before-big-change
soma rollback <snapshot-id>
```

---

## One assistant, many substrates

Install Soma once, then project it into the agents you use:

```bash
soma install codex --apply
soma install claude-code --apply
soma install pi-dev --apply
soma install cursor --apply
```

Each adapter writes the same assistant context into the host's native shape:

| Substrate | Projection |
| --- | --- |
| OpenAI Codex | AGENTS instructions, rules, hooks, skills, and memory summaries |
| Claude Code | rules, hooks, settings entries, a status line (mode+effort, git, context %, 5h/7d usage windows), and generated Soma-owned skill files |
| Pi.dev | extensions, context files, skills, and Algorithm rendering support |
| Cursor | `.cursorrules` and `.cursor/rules/soma/` projection files |
| Cortex/Myelin | planned agent/daemon integration |

The shared experience comes from a single source of truth:

- session startup reads the same identity, purpose, active work, and learning
- Algorithm runs and VSA state stay portable
- feedback and lifecycle events write back through Soma's memory and policy gates
- uninstall removes only generated Soma projection files

The home projection is the default assistant context for a substrate: identity,
purpose, memory layout, policy, active work, and shared skills. A workspace
projection is an extra project-local layer. Use it when a repository needs its
own VSA, local rules, local skills, or project-specific memory pointers. The
workspace layer adds that context for sessions started in that repository
without forking the assistant or replacing the shared Soma home.

```bash
soma install codex --workspace --apply
soma install claude-code --workspace --apply
soma install cursor --workspace --apply
```

---

## Portable tools

Soma turns proven assistant patterns — several of them first demonstrated by
PAI — into typed, substrate-portable tools.

### The Algorithm

The Algorithm is the deterministic work harness around non-trivial AI work.
It turns "help me do this" into a gated run:

```text
OBSERVE -> THINK -> PLAN -> BUILD -> EXECUTE -> VERIFY -> LEARN -> COMPLETE
```

The assistant proposes current state, goal, criteria, plan, changes, evidence,
and learning. Soma stores the run and decides whether phase gates are allowed
to advance.

```bash
soma algorithm classify --prompt "..."
soma algorithm new --prompt "..." --intent "..." --current-state "..." --goal "..." --criterion "C1:..."
soma algorithm plan --id <run-id> --step "P1:C1:Implement the adapter"
soma algorithm verify --id <run-id> --criterion-id C1 --status passed --evidence "bun test"
soma algorithm advance --id <run-id>
```

Capabilities are registry-backed names. A run may record which ones it selected
and used; no phase gate requires it.

```bash
soma algorithm capabilities --id <run-id> --capability sequential-analysis --reason "Order the migration steps"
soma algorithm invoke --id <run-id> --capability sequential-analysis --evidence "Plan sequenced and recorded"
```

#### Run ledger

When a verb (`advance`, `resume`, `batch`) moves a run into `complete`, Soma
publishes one `execution.run.finished` envelope (`ran.kind = algorithm`,
outcome `succeeded`) through myelin's outbox. The outcome `cancelled` is
reserved for a run moved to `abandoned`, which no verb does today, so for now
Soma emits only `succeeded`. Hooks never emit, and `sync-from-isa` stops at `learn`, so
it never emits. Nothing is sent unless `SOMA_PRINCIPAL` is set.

| Variable | Default | Meaning |
| --- | --- | --- |
| `SOMA_PRINCIPAL` | unset (ledger off) | Principal segment of the subject `local.<principal>.<stack>.execution.run.finished` and of the source `<principal>.soma.run`. |
| `SOMA_STACK` | `default` | Stack segment of the subject. |
| `SOMA_NATS_URL` | `nats://127.0.0.1:4222` | NATS server. A non-loopback host requires `SOMA_NATS_CREDS`. |
| `SOMA_NATS_CREDS` | unset | Path to a NATS `.creds` file. A missing file fails the emit. |
| `MF_CORRELATION_ID` | unset (generated) | Passed through as `payload.correlation_id`; any non-empty string. |
| `MF_SERVES_GOAL` | unset | Goal ID the run serves (`serves.goal`). |
| `MF_SERVES_NODE` | unset | Work-graph node the run serves (`serves.node`). |

Delivery fails open. The emit (connect, replay the spool, publish, close)
gives up after 2 s. A failed or timed-out emit leaves the verb's output, exit
code and run file unchanged and appends one `run_ledger.publish_failed` event
to the Soma event log. An envelope whose send failed stays in
`<soma-home>/memory/STATE/run-ledger/outbox.jsonl`, and the next emit replays
it. A configuration failure (missing creds file, non-loopback URL without
creds) is refused before the spool and is not replayed. A timed-out emit is
abandoned, not cancelled: its bounded connect or publish can keep the process
alive a few seconds after the verb has printed.

The arc-installed `soma` runs a frozen runtime artifact
(`<soma-home>/runtime/artifacts/<hash>/`) that carries `src`, `package.json`
and the production dependency closure under `node_modules`, so myelin loads
from the artifact with no network (node #866). An artifact installed before
that change holds no `node_modules`; its emits fail at stage `load`, and
`soma doctor` reports the missing dependency until `soma install <substrate>
--apply` restages it. See [soma-home-layout.md](docs/soma-home-layout.md).

#### Scheduled job inventory

```bash
soma jobs
soma jobs --json
soma jobs --emit
```

Lists launchd plists in `~/Library/LaunchAgents` whose labels start with
`ch.`, `ai.meta-factory.`, `com.kai.`, or `com.pai.`. It also reads scheduled
Reflex activations from `~/.config/reflex/*activations*` and skill jobs from
`~/.config/ranger/ranger.yaml`. Backups and manual-only Reflex activations
are excluded. The command never starts, edits, or unloads a job.

A nonzero `launchctl list` last exit makes a job `failing`, including negative
signal exits. A periodic job is `late` when its last activity exceeds two
periods plus 15 minutes. `StartInterval` and regular minute, hourly, daily,
or weekly `StartCalendarInterval` schedules supply the period. Monthly,
irregular, and combined schedules remain `unknown`.

Launchd does not expose a last-run timestamp in `launchctl list`. The inventory
uses the newest modification time of a nonempty `StandardOutPath` or
`StandardErrorPath` log as an activity proxy. This is not an execution receipt:
quiet jobs can appear late, and shared logs can conceal missed runs. JSON rows
include `lastRunEvidence` to identify the log. A missing period, activity, or
last exit never produces `ok`. Unparseable plists appear as `unknown` with
their errors, and inventory gaps go to stderr. Observation still exits 0.

Reflex blueprints and Ranger skill declarations contain no execution history.
Their rows report that gap as `unknown`; Ranger declarations also leave the
period unknown because an external trigger supplies it. This inventory does
not infer runs from configuration modification times or daemon health.

`--json` prints the same rows as a JSON array. With `--emit` and
`SOMA_PRINCIPAL` set, each assessed job publishes one `execution.run.finished`
envelope through the run ledger: `ran.kind: job`, `ran.ref: job:<label>`, and
outcome `failed` for `failing` or `late`, or `succeeded` for `ok`. Unknown rows
publish nothing. Envelope timestamps describe the inventory observation,
not the historical execution. Jobs do not inherit the calling session's
`MF_SERVES_GOAL` or `MF_SERVES_NODE`. Publication results go to stderr, so JSON
stdout stays parseable. With `SOMA_PRINCIPAL` unset, nothing is published and
stderr says so. Scheduling this command is an operator task.

### Weekly goal outline

```bash
soma goal outline --goal G1 --tana-tag capture --drafts-dir /path/to/drafts --days 7 [--slot-minutes 60]
```

Reads recent captures from the local `supertag` index (`search --tag ...
--created-after ... --json --offline --limit -1`) and recursively reads files
whose YAML frontmatter has `draft: true`. Symlinks are skipped. With inputs,
one `soma inference` call at level `standard` recommends an outline. With no
inputs, it records that nothing was captured and skips inference.

The private output is `<soma-home>/outputs/G1-YYYY-Www.md`, using the current
ISO week in Europe/Zurich. It has Captures, Open drafts and Outline sections.
Re-running replaces it while preserving an existing `## Share drafts` section
verbatim. Generated outlines are fenced as Markdown source so their headings
and code fences cannot interfere with that section. This command only
recommends; it does not share or schedule anything.

With `--slot-minutes <n>`, the outline also gets a `## Proposed slot` section
(before `## Share drafts`): the first window of `n` minutes in the next 5
weekdays, 08:00–18:00 Europe/Zurich, free in both the macOS calendars and
Exchange. It reads `ical availability` and `ical exchange availability`, each
with `--next 7 --duration <n> --hours 08:00-18:00 --exclude-weekends --format
json`, intersects their slots and starts no earlier than the next quarter hour.
It never runs `ical create` or any Exchange write. If either read fails
(non-zero exit or unparseable JSON), the section names the calendar and
proposes nothing. If the macOS read returns every working hour of all 5
weekdays as free, the section warns that calendar access may have been denied
(macOS returns an empty calendar with exit 0 when access is refused) and
proposes nothing. Neither case changes the run's outcome, and the slot never
reaches the run envelope. Without the flag, no calendar is read.

One job run (`goal-outline/G1`, serving `G1`) finishes through the run-ledger
funnel. Success carries `result_ref: soma:outputs/G1-YYYY-Www.md`, without a
state or source text. With `SOMA_PRINCIPAL` unset, nothing is published.
Missing or failing `supertag` exits 1 without writing an output. Inference
failure or its 30-second timeout exits 1 after writing the sources and a
failure message in Outline. Failed runs carry no `result_ref`. Usage errors
exit 2. Ledger delivery retains the fail-open behavior documented above.

### Goal announcement drafts

```bash
soma goal announce --goal G5 --url https://example.org/feed.xml --channels linkedin,mastodon
```

Fetches the RSS or Atom feed through the feed sensor's bounded reader. On the
first run, records every current item link in the private JSON string array
`<soma-home>/memory/STATE/goal-announce/G5.json` and drafts nothing. Later runs
draft one short announcement per channel for each unseen link, using `soma
inference` at level `standard` through its tool-free Claude Code backend (no
HTTP API fallback). Item links are never fetched and nothing is posted.

Drafts are added under `## Share drafts` in
`<soma-home>/outputs/G5-YYYY-Www.md`, creating the file if needed. The ISO week
uses Europe/Zurich, like `goal outline`. Existing sections are retained;
generated text is fenced as Markdown source. Links join the seen-set only
after all their channel drafts are saved. Duplicate links and channel names
are collapsed; items without HTTP(S) links are skipped. With no unseen items,
inference is skipped and the output and seen-set are untouched.

Feed failure leaves both files untouched and exits 1. Inference failure or a
30-second timeout leaves that item unseen for retry, saves other successful
items and exits 1. Usage errors exit 2. Each run reports one `goal-announce/G5`
job serving `G5`, without state, URLs, titles or draft text. Only a succeeded
run that added drafts carries `result_ref: soma:outputs/G5-YYYY-Www.md`.
With `SOMA_PRINCIPAL` unset no ledger envelope is published; delivery otherwise
uses the existing fail-open ledger funnel.

### VSA

An Verification State Artifact is the definition of done for a project, task, or work
session. It carries criteria and verification evidence across substrates.

```bash
soma vsa scaffold --slug launch-plan --effort E2 --goal "Ship the launch plan with evidence"
soma vsa use <yyyy-mm-dd-launch-plan>
soma vsa active
soma vsa check <yyyy-mm-dd-launch-plan>
soma vsa append <yyyy-mm-dd-launch-plan> decision --text "Ship behind a flag"
soma vsa reconcile <yyyy-mm-dd-launch-plan> path/to/feature.md --dry-run
```

`soma vsa scaffold` date-prefixes newly scaffolded slugs unless the slug is
already date-prefixed. Use the slug printed by the scaffold command for
`use`, `active`, `check`, `append`, and `reconcile`.

`soma vsa check` reports each section the VSA's effort tier requires that is
missing or empty; `--project` also requires Vision Levels 1 to 3.
`soma vsa append` writes one Decisions, Changelog or Verification entry and
refuses a partial one, naming the missing flag: a changelog entry needs
`--conjectured`, `--refuted-by`, `--learned` and `--criterion-now`.

For parallel feature work, `soma vsa reconcile` merges a feature VSA back into
its master VSA by stable criterion IDs. See
[docs/vsa-reconcile.md](docs/vsa-reconcile.md).

### The work graph

Some work is too big for one agent session and too foggy to plan in one sitting.
The **work graph** is Soma's typed primitive for that case: nodes of work joined
by *membership* (a node belongs to a map) and *blocking* (a node gates another),
walked one node at a time, closed only through a checkpoint gate.

```bash
soma graph frontier <root>   # open, unassigned, unblocked nodes — anywhere in the subtree
soma graph node <id>         # its state and body
soma graph list --repo <ref> [--root <id>]  # one bounded, read-only page of nodes; --cursor continues
soma graph claim <id>        # take it
soma graph chart --title "…" --autonomy approve --checkpoint <id>  # create a typed graph root
soma graph add <root> --title "…" --autonomy approve --checkpoint <id>
soma graph link <id> [--blocked-by <ref>]... [--parent <id>]  # wire a blocker later (may name owner/name#N); --parent attaches an unattached node
soma graph close <id> --resolution-file <path>
soma graph audit <root>      # what the gates cannot see
soma graph decisions <root>  # the map's resolutions, collected
soma graph rule <id> --text "…"  # append a dated ruling to the node body, where a resumed worker reads it
soma graph file-proposal <proposal_ref>  # file an approved soma-home proposal; a re-run returns the same node
```

The store is a seam with GitHub and GitLab backends. On GitLab, a typed map root
is a group Epic bound to a home project; its children are Issues and Tasks in
that project. For example:

```bash
soma graph chart --repo gitlab:gitlab.example.com/acme/work \
  --home-project acme/work --title "Service roadmap" \
  --autonomy approve --checkpoint cp-roadmap
soma graph frontier 'gitlab:gitlab.example.com/acme&17'
```

Replace the example Epic number with the one printed by `chart`. See the
[GitLab work-graph guide](docs/gitlab-work-graph.md) for prerequisites, node
creation, refs, close receipts, and current limitations. GitLab API behavior
has fake-transport coverage, but server compatibility and Task-floor re-home
have not yet been exercised against a live GitLab instance. The tracker stays
the sole authoritative record — Soma keeps no parallel copy of the graph.

**A node closes only through its gate.** Each carries an autonomy class
(`auto` / `propose` / `approve`), a checkpoint, and — for anything machine-closable
— probes: `command`, `url`, `git-ref-exists`, `git-merged-into`, `artifact-exists`.
An `auto` node with zero probes cannot be constructed. The close runs the probes,
requires human-readable prose, and posts a **receipt** naming the checkpoint, what
each probe observed, the tree it ran in with its HEAD and dirty state, and an
attestation of `verified` or `unverified` derived from authorship and reachable
credentials rather than declared. An unverified receipt lists its reasons.

Because tracker content is untrusted input, a `command` probe runs only if its
exact command and directory are declared in your Soma home:

```bash
soma policy probes           # read the registry; Soma ships no verb that writes it
```

The same hand-written rule governs the permissions table, `policy/permissions.json`: the
policy guard refuses a push, merge, deploy, delete or outbound send the table does not allow
(`soma policy permissions` checks it; see [docs/permissions-table.md](docs/permissions-table.md)).
`soma ship merge <pr>` merges a PR only when the table, an allowlisted review of the head and CI allow it.

The **orienteer** skill is the doctrine for using this: chart a loose idea as a map
of decision nodes, then resolve them one at a time until the route is clear. The
map also records what is **fixed regardless of route** — budget, deadlines,
tooling that cannot change — so every node's options are weighed against the
constraints instead of discovering one after the decisions close.
See [docs/work-graph.md](docs/work-graph.md) for the spec.

### Skills

Skills are portable capability folders. A skill can include `SKILL.md`,
workflows, references, examples, tools, and a `soma-skill.json` manifest.
Adapters decide how the skill is projected into each substrate.

Soma supports progressive skill loading: project a compact registry by default,
then load the selected skill body only when a task route needs it. The
registry entry per skill is compact (name, a truncated description, and its
path, plus optional `triggers:`/`not:` lines) instead of a full heading block,
kept inside a declared line budget. See
[docs/progressive-skill-loading.md](docs/progressive-skill-loading.md).
MCP-capable substrates can use the optional
[docs/mcp-server.md](docs/mcp-server.md) surface for the same on-demand loading
without replacing the eager projection.

### Memory

Beyond Algorithm-run and learning state, Soma keeps a files-first memory of
markdown notes under `~/.soma/memory/`. There is no database and no model in the
loop — every operation is a deterministic `soma memory` subcommand over readable
files, and each note carries frontmatter (id, type, trust, provenance,
verification) so its origin and trust stay auditable.

Notes come in three kinds:

- **semantic** — durable facts
- **procedural** — durable how-to and SOPs
- **episodic** — session digests and a planned-action log

A generated `memory/INDEX.md` is the earned-inclusion index over durable notes.
Trust is *derived* from how a note was written, never set by a flag: a principal
correction requires `--principal-authority`, imports land at lower trust, and
consolidation never mints or elevates trust.

On substrates with a SessionStart hook (Claude Code, Codex, Grok), the
projected memory file (e.g. Claude Code's `rules/soma/MEMORY.md`) reprojects
from the shared `~/.soma` store at the start of each session, so a note written
via one of them surfaces in a later session of another without a full
`soma install` reproject — and, because the reprojection is mtime-gated, an
idle session touches no disk.

A note written with `--project <key>` leaves that shared index, which only counts
it. Its row loads when a session starts in the Git repository whose folder has
that name (linked worktrees count as the main repository): the session-start hook
of Claude Code, Codex, Grok, Antigravity and Pi.dev adds the output of
`soma memory project-index --cwd <dir>`. The project is fixed when the session
starts, and a substrate without such a hook shows only the count;
`soma memory recall` finds the note anywhere. A recall trigger holds at most 120
characters, so that no index row is cut in the middle.

```bash
# Save a durable fact (trust derived from the trigger, not a flag)
soma memory write --trigger principal-correction --principal-authority \
  --id client-sovereignty --type semantic --body "Clients own their agency data."

soma memory recall "client sovereignty"   # note-aware, read-only, with links
soma memory digest --session <id> --body "..."   # the one session digest
soma memory consolidate --dry-run          # deterministic maintenance, plan only
soma memory audit                          # health check; exits non-zero on failure
soma memory backfill --dry-run             # bulk-import legacy markdown → notes (plan only)
```

`soma memory recall` retrieves durable notes with a verification banner and
one-hop links, and never mutates. `soma memory consolidate` is idempotent and
event-logged: it prunes aged episodic notes into archived digests, marks
aged-unverified semantic notes `review: stale`, flags near-duplicate pairs for
review, and rebuilds the INDEX — it never auto-merges notes. `soma memory audit`
is a deterministic smoke check (note-root integrity, schema validity, INDEX
freshness, digest coverage) that exits non-zero on any health-gating failure, so
it can gate CI. `soma memory backfill` bulk-imports a principal's existing
free-form markdown (default source: the legacy `<somaHome>/memory` category dirs) into
schema-valid notes through the same governed write path — deterministically, no
LLM, idempotent via a SHA manifest. Every imported note lands at `quarantined`
trust (recall-discoverable with a ⚠ banner, held out of the INDEX until the
principal re-authors it at higher trust — `verify` alone does not elevate a
quarantined note); the category dir maps to a note type (`LEARNING`→procedural,
`KNOWLEDGE`→semantic) unless `--type` forces one. The note subsystem also ships
as the portable **Memory** skill,
which routes a remember/recall/log/maintain/audit request to the right
subcommand. See [docs/architecture.md](docs/architecture.md#memory) for the full
model.

### Learning patterns

PAI's strongest lesson is that the assistant should improve from verified
work, not vague session vibes. On top of the memory notes above, Soma exposes
explicit learning paths that turn a verified run into a durable lesson:

```bash
soma memory search --query "client sovereignty agency"
soma memory search "client sovereignty agency"
soma memory promote --from-run <run-id> --store learning --title "Reusable lesson" \
  --principal-authority --lesson "<one claim, at most 600 characters>" \
  --applies-when "<when to recall it>" --evidence "<criterion, commit, path, or URL>"
soma feedback capture --text "you missed the arc-manifest check"
```

`soma memory search` is the path-based line grep over the legacy
`WORK/`/`KNOWLEDGE/` stores — distinct from the note-aware `soma memory recall`
above. It accepts either `--query <text>` or a single positional query; when
both are present, `--query` wins.

Promotion requires an explicit lesson, recall trigger, and evidence from a verified
run. At most three lessons per run can be promoted across all stores. Feedback
capture is weaker by design: it records candidate corrections, preferences, or
learning events for review. Prompt excerpts are not stored by default; storing
one requires explicit opt-in.

---

## Install

Install with Arc:

1. Install the Arc CLI from https://meta-factory.ai/download.
2. Run `arc login` if your Arc setup requires authentication.
3. Install Soma from its GitHub repository:

```bash
arc install https://github.com/the-metafactory/soma
```

To install a specific release, pin its tag:

```bash
arc install https://github.com/the-metafactory/soma --pin v0.30.0
```

Arc installs the `soma` CLI on PATH. Verify the shim before continuing:

```bash
soma --version
```

`soma install <substrate> --apply` also activates a content-addressed CLI runtime
in `~/.soma/runtime/cli/current`. After that, Arc's `soma` launcher executes
this snapshot for normal commands and verifies its hash before graph commands.
Install, reproject, and `soma runtime`
remain source-backed recovery commands. `soma graph close` refuses to run from
a source checkout or an invalid runtime. Inspect it with
`soma runtime status --target cli`; if an upgrade is interrupted, use
`soma runtime rollback --target cli` or rerun the install.
The integrity check governs the installed PATH entrypoint; directly executing
modified artifact code bypasses that entrypoint's check.

To upgrade, pull the latest release and reproject each substrate you use.
`arc upgrade soma --check` consults the Arc registry and does not see a release
published only on GitHub, so pass `--force`:

```bash
arc upgrade soma --force
soma install claude-code --apply
soma install codex --apply
```

`soma --version` reports the new version only after `soma install` activates
the new runtime. If an upgrade fails, see
[docs/arc-install-troubleshooting.md](docs/arc-install-troubleshooting.md).

Or run from source:

```bash
git clone https://github.com/the-metafactory/soma.git
cd soma
bun install
bun run soma --help
```

Then project Soma into at least one substrate:

```bash
bun run soma install codex --apply
bun run soma install claude-code --apply
bun run soma install pi-dev --apply
bun run soma install cursor --apply
```

The Claude Code install includes two more hooks by default:

- The mode classifier adds a short MODE context block to each prompt. It
  disables the PAI mode classifier entry while Soma owns that hook. Skip it
  with `--no-mode-classifier`.
- The policy guard checks each prompt and each `Bash`, `Read`, `Grep`, `Edit`,
  `Write`, `MultiEdit`, and `NotebookEdit` call. It fails closed for tool calls;
  a refused prompt goes on with a warning. Skip it with `--no-policy-guard`.

Both hooks run Soma in a Worker of their own process instead of a second
`bun`. See
[docs/substrate-adapters.md](docs/substrate-adapters.md#claude-code) for how
each hook fails.

### Add skill packs

Soma ships its core skills. Two Arc packs add more, and Soma projects each
pack member into every substrate it is installed for:

- [soma-pstack](https://github.com/the-metafactory/soma-pstack) holds the
  pstack-ported skills, including the `playbooks` skill with the playbook
  cards. Since 0.29.0 the working method reads its Playbooks section from this
  pack, so a home without it gets no playbook cards.
- [soma-lifeos](https://github.com/the-metafactory/soma-lifeos) holds the PAI
  and LifeOS skills ported for Soma.

```bash
arc install https://github.com/the-metafactory/soma-pstack
arc install https://github.com/the-metafactory/soma-lifeos
```

---

## How the assistant talks, and what it may do

Two principal-authored files in the Soma home govern conduct, and they reach
every substrate:

- **`profile/communication.md`** — the *communication contract*: voice, positive
  and negative patterns, a banned-phrase list, reference codes, aliases, and
  authored do/don't examples. Identity compartment. `soma init` writes a generic
  starter; edit it directly. It projects **verbatim** into every substrate, and
  Pi.dev injects it into the system prompt so it is present on every turn.
  Soma parses nothing out of it — every section works by being read.
- **`policy/behavior.md`** — the *behavioral policy*: verification, scope
  discipline, permission boundaries, external-content handling. Policy
  compartment. Its `## Heading` sections become advisory lines in every
  substrate's policy projection. `soma init` does **not** create it: Soma
  projects conduct rules you wrote, or none.

One rule, one home. An absent file projects nothing rather than a default.

A third file, `profile/taste/index.md`, says what you like in the things the
assistant makes: stack, writing, visual work, reports, brands. It projects
into every substrate and points at the detail files beside it. `soma init` does
not create it.

### Reference codes

When the assistant presents three or more findings, options, risks, questions,
actions, or decisions, it labels each with a short code that stays stable for
the conversation, so your reply collapses to `keep D1, reject O2, answer Q1`.

`C` and `P` are reserved — `C1` is a VSA criterion and `P1` an Algorithm plan
step — so recording a code under either is refused. A code becomes durable when
written to a run, and a `D` code also lands in that run's decisions log:

```bash
soma algorithm ref     --id <run-id> --code D1 --text "Drop the co-author rule."
soma algorithm resolve --id <run-id> --code D1 --verdict kept --note "Applied."
```

See [docs/communication-and-behavior.md](docs/communication-and-behavior.md).

---

## Privacy and policy

Soma's V0 policy guard blocks obvious movement of private Soma or projection
source material into public destinations and records checks as events.

```bash
soma policy check --action write --destination ./README.md --content "..."
```

The guard allows normal writes under Soma's memory tree while protecting
public files and destructive root-level paths. See
[docs/private-source-guard-v0.md](docs/private-source-guard-v0.md).

---

## Status

Soma is a typed CLI and library with shipping home projections for Codex,
Claude Code, Pi.dev, and Cursor. The current center of gravity is the portable
filesystem contract: profile, purpose, memory, policy, skills, Algorithm runs,
and VSAs stay in the Soma home while adapters project that core into each
substrate's native shape.

`soma doctor --substrate <substrate>` content-compares each substrate's
projection against a fresh projection built in memory — not a timestamp
heuristic — across all 5 install substrates (codex, claude-code, cursor, grok,
pi-dev), catching hand-edited, stale, or missing projection files with
CI-friendly exit codes (0 clean, 1 drift, 2 error).

The work graph is phase 1: the primitive, its verbs, and its close gates are on
`main` and were dogfooded on their own map from spec to close. Phase 2 — a
scheduled unattended tick that walks a frontier without a human present — is
specified and deliberately unbuilt.

Daemon mode and deeper Cortex/Myelin integration come after the file format,
writeback gates, and adapter behavior are stable.

Cross-machine use is designed as Soma home replication: a policy-gated,
snapshot-backed exchange of eligible `~/.soma/` state between machines. It does
not change projection or writeback semantics. See
[docs/home-replication.md](docs/home-replication.md).

Team-shared skills, knowledge, work artifacts, and VSAs are designed as
read-only team overlays. A team overlay supplements one principal's Soma home;
it does not make the home multi-principal or share private Identity, Purpose, or
Relationship state. See [docs/team-overlays.md](docs/team-overlays.md).

Daemon mode is designed as a long-lived Soma process that consumes Myelin-owned
contracts through Cortex, routes centrally, and preserves the same policy and
writeback boundaries as substrate sessions. See
[docs/daemon-mode.md](docs/daemon-mode.md).

---

## Documentation

- [docs/judges.md](docs/judges.md), principal judgment labels, agreement statistics, and enforcement thresholds
- [docs/release-notes.md](docs/release-notes.md), one summary per release; [CHANGELOG.md](CHANGELOG.md) lists every change
- [docs/arc-install-troubleshooting.md](docs/arc-install-troubleshooting.md), upgrading and reinstalling with Arc
- [docs/mission-dashboard.md](docs/mission-dashboard.md), local read-only missions and goals prototype (`bun run dashboard`)
- [CONTEXT.md](CONTEXT.md), the shared Soma vocabulary used by docs, CLI, and VSA
- [docs/soma-home-layout.md](docs/soma-home-layout.md), what `soma init` creates and where Algorithm/VSA state lives
- [docs/communication-and-behavior.md](docs/communication-and-behavior.md), the communication contract, the behavioral policy, and reference codes
- [docs/architecture.md](docs/architecture.md), the core/adapters/runtime model
- [docs/boundaries.md](docs/boundaries.md), exactly what Soma owns and does not own
- [docs/substrate-adapters.md](docs/substrate-adapters.md), adapter behavior by host
- [docs/integration-with-pai.md](docs/integration-with-pai.md), PAI integration walkthrough (PAI migration needs soma ≤ 0.25)
- [docs/progressive-skill-loading.md](docs/progressive-skill-loading.md), skill registry and just-in-time loading
- [docs/mcp-server.md](docs/mcp-server.md), optional read-mostly MCP tool surface
- [docs/home-replication.md](docs/home-replication.md), cross-machine Soma home replication
- [docs/team-overlays.md](docs/team-overlays.md), read-only team overlays and shared-state boundaries
- [docs/daemon-mode.md](docs/daemon-mode.md), daemon mode ownership and Myelin contract boundaries
- [docs/work-graph.md](docs/work-graph.md), the work graph spec — node vocabulary, close gates, probes, and receipts
- [docs/gitlab-work-graph.md](docs/gitlab-work-graph.md), the GitLab setup and operation guide
- [docs/writeback-and-policy.md](docs/writeback-and-policy.md), projection, writeback, conflict, and policy semantics
- [docs/portability-proof.md](docs/portability-proof.md), the first portability proof and evidence contract

---

## License

MIT.

---

<p align="center">
  <sub>A <a href="https://meta-factory.ai">Meta Factory</a> project, by
  <a href="https://github.com/jcfischer">Jens-Christian Fischer</a> and
  <a href="https://github.com/mellanon">Andreas Aaström</a>.</sub><br />
  <sub>Inspired by <a href="https://github.com/danielmiessler/Personal_AI_Infrastructure">Daniel Miessler's PAI</a> and <a href="https://github.com/danielmiessler/telos">TELOS</a>.</sub>
</p>
