# The Soma home: what `soma init` creates

`soma init --apply` creates `~/.soma/` (override with `--soma-home`). This
directory is the portable source of truth for your assistant. Substrate homes
(`~/.codex`, `~/.claude`, …) are generated projections of it. Everything in
`~/.soma` is plain, readable files; profile, skills, memory, VSAs, and policy
are yours to edit directly, while `projections/` holds generated caches that
re-projection rewrites.

Every `soma` command resolves the home the same way: the `--soma-home <dir>`
flag wins, then the `SOMA_HOME` environment variable, then `~/.soma` (or
`<dir>/.soma` under `--home-dir <dir>`). An empty `SOMA_HOME` counts as unset,
and a relative value resolves against the invocation directory, as the flag
does. `soma lifecycle` treats `SOMA_HOME` like the flag: without `--home-dir`,
substrate writes land under `<SOMA_HOME>/.substrate-home`, unless the live
substrate installation is bound to that same Soma home (see
[Lifecycle home isolation](architecture.md#lifecycle-home-isolation)). When
`SOMA_HOME` moves the home elsewhere, `soma policy check` keeps guarding
`~/.soma` as a private root next to the home in use.

## Layout

```text
~/.soma/
├── profile/
│   ├── assistant.md        # assistant identity (name, traits)
│   ├── principal.md        # who the assistant works for
│   ├── purpose.md            # mission, goals, principles, commitments
│   ├── communication.md    # how the assistant talks (voice, reference codes, aliases)
│   ├── taste/              # what the principal likes; index.md projects into every substrate — NOT created by `soma init`
│   └── imports/            # provenance of migrated PAI/Claude identity
├── skills/                 # portable skill folders (<name>/SKILL.md)
├── memory/                 # Soma memory taxonomy (WORK, KNOWLEDGE, LEARNING, …)
│   ├── WORK/
│   │   └── algorithm-runs/ # Algorithm run state, one <run-id>.json per run
│   └── STATE/
│       ├── active.json              # active VSA pointer
│       ├── work.json                # sessions and current work registry
│       ├── algorithm-work-index.json # reconciled Algorithm summaries
│       ├── events.jsonl             # live event log
│       ├── events-index.json        # closed-segment high water mark
│       └── events-archive/          # immutable numbered segments and gzip copies
├── isa/                    # Verification State Artifacts, one <slug>.md per project/task
│   └── .templates/         # VSA scaffolding templates
├── policy/                 # substrate policy declarations
│   ├── behavior.md         # cross-substrate behavioral rules — NOT created by `soma init`
│   └── probe-registry.json # work-graph probe authorisations (see docs/work-graph.md §2.2)
├── imports/                # migration manifests and portability reports
├── runtime/                # frozen enforcement artifacts for guarded substrates
└── projections/            # cached generated projections (codex, claude-code, …)
```

### Frozen enforcement artifacts (`runtime/`)

Guarded substrates (`claude-code`, `codex`, `grok`) execute their policy hooks
from a **frozen, content-addressed runtime snapshot** rather than from the
source tree:

```text
~/.soma/runtime/
├── artifacts/<hash>/                # content-addressed frozen runtime snapshot
│   ├── src/                         # the soma source tree
│   ├── package.json                 # the manifest the snapshot was built from
│   └── node_modules/                # the production dependency closure
└── <target>/                        # cli, claude-code, codex or grok
    ├── current -> ../artifacts/<hash>  # atomic symlink the hook resolves
    └── active.json                  # { active, previous } — active + rollback target
```

Installing stages the snapshot under `artifacts/<hash>`, seals its payload
files read-only, and atomically repoints `<target>/current`; `soma runtime
rollback --target <name>` swaps back to the retained predecessor, and `soma
runtime status --target <name>` inspects the active state. The `cli` target is
what the arc launcher runs for every non-maintenance verb; the guarded
substrates run their hooks from their own target.

The snapshot carries its dependencies (node #866). `node_modules/` holds the
closure of the manifest's `dependencies` as resolved below the checkout:
`optionalDependencies` and `peerDependencies` travel when the install resolved
them, `devDependencies` never do. Packages keep the hoisted or nested position
they had in the checkout, so resolution inside the artifact finds the same
versions, and a git dependency such as `@the-metafactory/myelin` resolves with
no network and no Bun auto-install. A checkout whose `node_modules` lacks a
production dependency is refused at install time, and an artifact that lost
one reports it as `unloadable` with the dependency's name in `soma runtime
status` and `soma doctor`.

The content hash covers `src/`, `package.json` and every carried package in
deterministic path order, so a changed dependency changes the hash while an
unchanged checkout reinstalls to the same one. Symlinked or special files in
the staged source are refused; inside a dependency package they are skipped
(bin shims are not payload), as is any nested `node_modules` that resolution
did not reach. Unreferenced artifacts are pruned so the store does not grow
without bound.

Read-only payload permissions are **best-effort hardening, not a tamper-proof
boundary** — a same-UID actor can `chmod` them back, and no hash runs on the
hook path by design. They pin the snapshot against incidental edits, not
against an actor who sets out to modify it.

## Session startup and event history

Session startup uses the work registry and reconciled Algorithm index under
`memory/STATE/`. The [session-start guide](session-start.md) explains lock
recovery, timeout scope, and live verification.

The logical event history spans `events-archive/` and `events.jsonl`. Use
`soma telemetry list` or `soma telemetry stats` to read it; reading the live
file alone omits closed segments. See [Observability](observability.md) for
rotation, migration, compressed copies, and rollback behavior.

## How the assistant talks, and what it may do

Two principal-authored files govern conduct, and they are deliberately separate:

- **`profile/communication.md`** — the *communication contract*: voice, positive
  and negative patterns, the banned-phrase list, reference codes, and aliases.
  It belongs to the Identity compartment, which owns voice and personality.
  `soma init` writes a generic starter; edit it directly. Soma projects the file
  **verbatim** into every substrate and parses nothing out of it — every section
  does its work by being read, so there is nothing for Soma to extract, and a
  typo in it can never fail a command that loads the home.
- **`policy/behavior.md`** — the *behavioral policy*: scope discipline,
  verification, permission boundaries, external-content handling. It belongs to
  the Policy compartment. Its `## Heading` sections become advisory lines in
  every substrate's policy projection, wrapped bullets folded back into whole
  rules.

One rule, one home: an operational boundary goes in `behavior.md`, a habit of
speech goes in `communication.md`.

The two files differ in how they come into existence, and the difference
matters:

- `communication.md` **is** written by `soma init`, and its starter states rules
  Soma chose — "do not chain em dashes", a four-entry banned-phrase list, four
  aliases. Treat them as defaults to edit, not as Soma's opinion of you.
- `behavior.md` is **not** created by `soma init` (like `policy/probe-registry.json`
  below). Homes that came through the 2026-07 PAI migration have one; a fresh
  home does not, and the behavioural-policy rail simply projects nothing until
  the principal writes the file. Soma never invents conduct rules.

An absent file always projects nothing rather than a Soma-authored default.

Reference codes (`F1`, `O2`, `D3`) are addressable run state, not display
formatting: `soma algorithm ref` records one and `soma algorithm resolve`
records a disposition on it, so `keep D1` is a write. `C` and `P` are reserved
for VSA criteria and Algorithm plan steps and are refused **at the write path**
— declaring one in the contract is harmless, since a collision can only happen
when a code is recorded. `D` codes additionally mirror into the run's decisions
log.

`policy/probe-registry.json` is **not** created by `soma init`: it authorises
`command` and `url` probes to run on this machine, and its absence is the
fail-closed default — those probes refuse until an adopter writes it by hand. See
[`work-graph.md` §2.2](work-graph.md) for the format, or run `soma policy probes`
to see the current state.

`policy/permissions.json` is **not** created by `soma init` either: it is the
permissions table the policy guard reads for push, merge, deploy, delete, send
and `.env` edits. Absent, the gate is off. The principal writes it by hand, and
the guard refuses the session writes it can match. See [`permissions-table.md`](permissions-table.md), or run
`soma policy permissions` to check it against `behavior.md`.

On a fresh machine the profile files start as a **starter profile**
(`status: starter-profile` in `principal.md`). Replace them with your own
content, or import an existing installation (see below). `soma doctor` warns
while the starter profile is still in place.

## Where the Algorithm and VSA live

Soma ships its own, substrate-neutral implementation of the Algorithm work
harness and Verification State Artifacts — they do not depend on PAI or any
substrate being installed:

- **Implementation:** the `soma algorithm ...` and `soma vsa ...` CLI commands
  (see [README — The Algorithm](../README.md#the-algorithm) and
  [README — VSA](../README.md#isa)).
- **State on disk:** Algorithm runs persist as JSON under
  `memory/WORK/algorithm-runs/`; VSAs are markdown files under `isa/`, with
  the active VSA recorded in `memory/STATE/active.json`.
- **Projection:** substrate adapters surface the active VSA and Algorithm
  state into each substrate (for Claude Code: `~/.claude/rules/soma/`).

## How the home gets populated

`soma init` runs up to four steps, shown by the dry-run plan (`soma init`
without `--apply`):

1. `bootstrap-soma-home` — always. Creates the skeleton above; idempotent,
   existing files are never overwritten.
2. `migrate-claude-skills` — only when `~/.claude/skills` exists **and**
   contains at least one importable `<Name>/SKILL.md`. A fresh Claude Code
   install ships an empty skills directory; the plan reports it as
   "empty — nothing to import" and skips the step.
3. `migrate-pai` — only when a PAI installation (`~/.claude/PAI`) is detected.
   Imports identity, Purpose, Algorithm context, memory, and docs.
4. `install-<substrate>` — projects the Soma home into the selected substrate
   (default `codex`; choose with `--substrate`).

No Claude Code, no PAI? Steps 2 and 3 simply do not appear; you get a working
Soma home from the starter profile. Re-running `soma init --apply` later, after
installing Claude Code or PAI, picks the migrations up.
