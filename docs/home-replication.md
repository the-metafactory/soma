# Soma Home Replication

Issue #146 asks for cross-machine access to the same Soma state. The
implementation term is **home replication**: exchanging eligible Soma home
state between machines while preserving `~/.soma/` as the local source of truth
and keeping projection/writeback semantics unchanged.

The issue uses the familiar word "sync", but Soma avoids that as a core term
because it hides direction, authority, privacy, and conflict behavior. Home
replication is explicit about what can move, when it can move, and what happens
when two machines edit the same durable artifact.

## Goals

- Let a principal carry one Soma home across laptop, VM, and future
  daemon-backed use.
- Preserve the existing filesystem-native home contract: profile, Purpose,
  memory, skills, policy, Algorithm runs, and VSAs remain plain files.
- Reuse Git history and the snapshot/rollback safety net before applying remote
  changes.
- Merge append-only state deterministically where Soma already has merge
  semantics.
- Refuse or surface conflicts for durable files that do not yet have a
  store-specific merge rule.
- Gate every replicated path through Policy so private compartments and secrets
  do not leak to a remote by default.

## Non-Goals

- Home replication is not a live overlay, shared filesystem, or substrate
  projection refresh.
- Home replication does not let substrates directly edit durable memory stores.
  Substrate-originated changes still enter through the writeback gate.
- The first backend does not need S3, Turso, or another hosted service.
- The first implementation does not automatically reconcile arbitrary Markdown
  conflicts in `KNOWLEDGE`, `RELATIONSHIP`, `LEARNING`, `WORK`, profile, Purpose,
  skills, policy, or VSA files.
- Home replication does not copy raw prompts, transcripts, full tool inputs, or
  command output unless a future policy explicitly allows that path.

## Model

Each machine has a local Soma home and an optional replica identity:

```text
~/.soma/
  .git/
  .soma-replica.json
  profile/
  memory/
  skills/
  policy/
  isa/
```

The local home is authoritative while a machine is running. The remote is an
exchange surface and audit history, not a daemon and not the global source of
truth. Replication happens only when a principal or substrate invokes a
replication operation.

The first backend should be Git-backed because Soma homes are already
filesystem-native and snapshots already initialize safe Git repositories. A
later cloud backend may implement the same exchange contract, but it must not
change conflict or privacy semantics.

## Replication Scopes

Replication operates on explicit scopes. The first implementation should expose
these scopes in status output and config instead of silently pushing the whole
home.

The `state-events` scope below is a contract for the future replication CLI;
the Git snapshot repository is not that CLI. With numbered event segments,
snapshots track closed gzip mirrors while the live tail and plain archives stay
local. A replication implementation must export the ordered closed segments
**and** a bounded copy of the live tail, then merge by event id. Publishing
only the tracked snapshot files would omit current events and does not satisfy
this scope. `soma replicate` implements it: see
[What ships](#what-ships) for the tree layout.

| Scope | Default | Merge rule |
| --- | --- | --- |
| `identity` | eligible | normal file, conflict surfaced |
| `purpose` | eligible | normal file, conflict surfaced |
| `skills` | eligible | normal file, conflict surfaced |
| `policy` | eligible | normal file, conflict surfaced |
| `isa` | eligible | normal file, conflict surfaced, append-only logs can be merged later |
| `state-events` | eligible | append-only event union by event id |
| `work-state` | eligible | session-keyed metadata merge for work registry and current-work pointers |
| `learning` | opt-in | normal file, conflict surfaced until promotion merge rules exist |
| `knowledge` | opt-in | normal file, conflict surfaced until citation merge rules exist |
| `relationship` | opt-in | private by default, conflict surfaced |
| `raw` | off | never replicated by default |
| `security` | off | never replicated by default |

Eligible does not mean public. It means the scope may be replicated after the
configured remote, path policy, and secret guard all allow the specific path.

## Privacy Gate

Before a path enters a replication commit or export bundle, Soma runs a
replication policy check:

1. The path must be inside the Soma home.
2. The path must match an enabled replication scope.
3. The path must not match snapshot safety ignores such as `.env`, key files,
   token files, `.ssh/`, `.aws/`, `.secrets/`, or `secrets/`.
4. The path must not be generated projection output.
5. Private scopes such as `relationship`, `raw`, and `security` require an
   explicit allow rule naming the scope and remote.

Policy refusal fails closed. A replication operation should return a report
listing refused paths by category without printing secret file contents.

## Operation Flow

The first CLI surface should be:

```bash
soma replicate init --remote <git-url>
soma replicate status
soma replicate plan
soma replicate pull
soma replicate push
soma replicate exchange
soma replicate resolve <path>... --keep local|remote
```

`pull` and `exchange` must create a Soma snapshot before applying remote state.
`push` must create a Soma snapshot before staging and publishing eligible local
state. `exchange` is shorthand for pull then push with the same safety checks.
`status` must show the configured remote, replica id, enabled scopes,
uncommitted local changes, pending remote changes, refused paths, and conflicts.

No operation should refresh substrate projections automatically. After a
replication operation changes the home, the principal or substrate still runs
`soma reproject <substrate>` or `soma install <substrate> --apply` when a
projection refresh is needed.

## Conflict Rules

Home replication has three conflict classes.

### Append-Only State

The logical event stream (numbered closed segments followed by
`memory/STATE/events.jsonl`) merges by event id. A merge keeps the first valid
event for an id, drops exact duplicate ids, preserves malformed rows in a
conflict report, and writes a deterministic file order:

1. valid events sorted by timestamp when present
2. ties ordered by event id
3. rows without timestamps ordered by original replica/source order

This is safe because the writeback gate already treats events as an audit log
and inbox, not durable learned truth.

### Session-Keyed Work State

`memory/STATE/work.json`, `memory/STATE/session-names.json`, and
`current-work-*.json` may merge by session id, run id, or pointer filename
because DD-5 and DD-6 made those files metadata-only continuation state.
Conflicting values for the same key must be reported, not silently overwritten.

### Durable Memory And Profile Files

Files in profile, Purpose, skills, policy, VSA bodies, `KNOWLEDGE`, `LEARNING`,
`RELATIONSHIP`, and `WORK` are normal durable artifacts. Until a store has a
specific merge rule, concurrent edits are conflicts. The first implementation
should keep both sides reachable through Git history and write a bounded
conflict report under `memory/STATE/replication-conflicts.json` instead of
choosing last-writer-wins.

## Backend Boundary

The Git backend owns transport:

- initialize or reuse the Soma home repository
- set and inspect a remote
- fetch remote refs
- stage only policy-eligible paths
- commit replication changes with replica metadata
- push or pull refs

Soma core owns semantics:

- scope eligibility
- policy checks
- snapshot creation before applying remote changes
- append-only event merge
- work-state merge
- conflict reports
- refusal messages

Hosted backends such as S3 or Turso must implement the same semantic contract.
They may optimize transport, but they must not invent weaker privacy or
conflict rules.

## First Implementation Slice

The first code slice should add the Git-backed CLI and library surface without
attempting full durable-memory auto-merge:

- `soma replicate init --remote <git-url>` stores remote and replica metadata.
- `soma replicate status` reports scopes, dirty state, pending remote changes,
  refused paths, and conflicts without mutating files.
- `soma replicate pull` snapshots first, fetches remote state, merges
  append-only state events, merges session-keyed work state, and reports
  durable-file conflicts.
- `soma replicate push` stages only policy-eligible paths and refuses if
  unresolved conflicts remain.
- Tests cover secret refusal, raw/security default refusal, event-log union,
  work-state keyed conflict reporting, snapshot-before-pull, and no projection
  refresh side effects.

## What ships

`soma replicate` (component `src/replicate/`) implements the first slice. The
details below are the contract its tests hold.

### Scope paths

| Scope | Home paths |
| --- | --- |
| `identity` | `identity/`, `profile/` except the Purpose files |
| `purpose` | `profile/purpose.md`, `profile/telos.md`, `profile/goals/` |
| `skills` | `skills/` |
| `policy` | `policy/`, except machine-local files |
| `isa` | `vsa/`, `isa/` |
| `state-events` | generated: `memory/STATE/events-replica/<YYYY-MM>.jsonl` |
| `work-state` | `memory/STATE/work.json`, `memory/STATE/session-names.json`, `memory/STATE/current-work-*.json` |
| `learning`, `knowledge`, `semantic`, `procedural` | `memory/LEARNING/`, `memory/KNOWLEDGE/`, `memory/semantic/`, `memory/procedural/` (opt-in with `init --enable <scope>`) |
| `relationship`, `raw`, `security`, `runtime` | `memory/RELATIONSHIP/`, `memory/RAW/`, `memory/SECURITY/`, `runtime/` (off; `init --allow-private <scope>` binds an allow rule to the configured remote) |

Machine-local files never replicate, even inside an eligible scope:
`policy/permissions.json` (a remote must not widen what this machine grants),
backup files (`*.bak`, `*.bak-*`), and temporary or lock files. A symlink is
refused, not followed; replication refuses to run while `memory/`,
`memory/STATE/`, the event log or its archive is a symlink. Scope roots match
their canonical spelling only: `MEMORY/semantic/` belongs to no scope and is
refused, while the secret and machine-local guards ignore case. `status`
counts the files an inactive scope holds back without listing them.

### Transport

The remote branch holds only the replication tree: eligible files at their
home paths plus the month files of the event stream. Replication state lives in
the home's own `.git` under `refs/soma/replica/base` (the last tree this home
exchanged) and `refs/soma/replica/remote` (the last fetch). The snapshot branch,
its index and the working files are not used for transport. The machine-local
`.soma-replica.json` at the home root stores the replica id, remote, branch and
scope choices; it lies outside every scope. The remote must name the
destination itself: a URL, an scp-style address or an absolute repository
path. A git remote name such as `origin` is refused, because its URL can change
under a private-scope allow rule bound to it, and so is a remote that embeds a
password, an HTTP(S) token, a query or a fragment. `push` (and the push
verdict of `plan`) also refuses while a git `url.<base>.insteadOf` or
`pushInsteadOf` rule rewrites the remote: a push carries the whole tree,
other replicas' private scopes included, so it goes only to the destination
the configuration names. Point `init --remote` at the rewritten destination
instead.

- `status` is offline: it compares the home with the last exchanged tree and
  the last fetched remote.
- `plan` fetches, then reports what `pull` and `push` would do without
  applying either.
- `pull` fetches, snapshots, then merges per path against the last exchanged
  tree. A path changed on one side only takes that side. A path changed on both
  sides is a conflict, except the work-state files, which merge by key. Remote
  paths outside the enabled scopes, secret paths, machine-local files,
  symlinks and other non-file modes are refused and listed; a refused remote
  entry leaves the local files at and beneath that path untouched, and the
  next `push` passes the remote entry through. The pull records
  conflicts in `memory/STATE/replication-conflicts.json` (paths and keys,
  never contents) and advances the base only when none remain.
- `push` snapshots, then publishes the local tree. It refuses while the remote
  holds changes this home has not pulled or while conflicts remain. It never
  forces.
- `resolve <path>... --keep remote` takes the remote version (key-merged for
  work-state files); `--keep local` keeps this home's file while the remote
  still holds the version it overrides. The next `pull` finishes the exchange.

A home that joins a remote with no shared history has no base, so any eligible
file that differs from the remote is a conflict; `resolve --all --keep remote`
adopts the remote version.

### Events

`push` reads the logical stream (closed segments, then the live tail), keeps
the first valid event per id, and writes one file per month of event
timestamp in the order given under [Append-Only State](#append-only-state);
events whose timestamp does not parse go to `undated.jsonl` in source order.
`pull` parses only the month files that changed since the last exchange and
appends the events this home has not seen to its own log through the event
log's lock. Malformed rows are reported by location and never appended.
`push` never drops an event the remote already holds: when this home's log
lost events since the last exchange, the remote's rows join the local ones in
the published month files.
