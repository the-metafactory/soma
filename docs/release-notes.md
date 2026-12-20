# Release notes

One summary per release, newest first. The [changelog](../CHANGELOG.md)
lists every change. The
[GitHub releases](https://github.com/the-metafactory/soma/releases) carry the
tags.

## 0.36.0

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

## 0.35.2

[0.35.2](https://github.com/the-metafactory/soma/releases/tag/v0.35.2)
fixes two faults. On Linux, session start and session end could reread every
Algorithm run, and could miss a run saved just as the scan started.
`soma doctor` no longer reports two Pi extension files as out of date right
after an install. The install code and the flows component were also
restructured.

## 0.35.1

[0.35.1](https://github.com/the-metafactory/soma/releases/tag/v0.35.1)
fixes three faults. The Antigravity executor now fails a run when the policy
guard blocked one of its tool calls. Processes that clear the same stale work
registry lock no longer delete each other's guard, which made a registry write
fail with `ENOENT`. The prompt check no longer blocks a prompt that asks to
remove test, environment-variable or React hooks in code.

## 0.35.0

[0.35.0](https://github.com/the-metafactory/soma/releases/tag/v0.35.0)
adds Google Antigravity as a substrate. Run
`soma install antigravity --apply` to project Soma into `~/.gemini/config/`
with linked skills, a fail-closed policy guard and lifecycle hooks. Add
`--workspace` for a project overlay in `.agents/`, and review it before you
commit it. The [Antigravity guide](antigravity-substrate.md) lists the limits.
`soma memory report` writes a private, read-only HTML page over the memory
home. Keep that file out of shared locations.

## 0.34.0

[0.34.0](https://github.com/the-metafactory/soma/releases/tag/v0.34.0)
adds approved local project edits. Send `{"version":1,"op":"read"}` on
stdin to `soma goal project-edit --wording --soma-home /absolute/canonical/path`
for a revision. Confirm the exact edit before writing. New files use storage
version 2. Existing version 1 files require explicit upgrade approval and
`"upgradeFrom":1` on the first edit. Soma 0.33.0 reports version 2 files
as unavailable. Keep requests, snapshots and receipts private.

## 0.33.0

[0.33.0](https://github.com/the-metafactory/soma/releases/tag/v0.33.0) adds
a private, read-only project hierarchy. Run
`soma goal projects --wording --soma-home /absolute/canonical/path` to
inspect effective goals. Projects inherit goals from their primary parent.
Other contributions leave inheritance unchanged. Check `coverage.projects`
before using results and keep the JSON out of logs and shared events.

## 0.32.0

[0.32.0](https://github.com/the-metafactory/soma/releases/tag/v0.32.0) adds
an opt-in local catalog of missions, goals and the links between them.
Run `soma goal catalog --wording --soma-home /absolute/canonical/path`
for private JSON. Keep the output out of logs and shared events.

With a [permissions table](permissions-table.md) loaded, use
`soma ship merge <pr-number>` for GitHub pull requests and check the
`push-trunk` rule before pushing to the default branch. Soma also adds
one-shot memory intentions, skill checks and VSA reconciliation.
See the [changelog](../CHANGELOG.md#0320---2026-12-12).

## 0.31.0

[0.31.0](https://github.com/the-metafactory/soma/releases/tag/v0.31.0) adds
scoped read-only graph operations. Callers can permit exact repositories or
GitLab namespaces before Soma traverses membership and dependency edges or
reads receipts. Denied dependencies remain unavailable and blocking. The new
`graph maps` verb reads an explicitly configured set of permitted roots.
See the [changelog](../CHANGELOG.md#0310---2026-11-09).

## 0.30.0

[0.30.0](https://github.com/the-metafactory/soma/releases/tag/v0.30.0) adds
`soma graph abandon`, which closes a node whose work was deliberately not done
with an `abandoned` receipt that audit accepts. `soma graph rule` records a
dated ruling in a node body, and `add --once --dry-run` and `chart --once` let a
caller retry a filing without filing twice. Principle nudges now reach Codex and
pi, the Claude inference adapter works with Claude Code 2.1.318, and Errata
judges feedback with Sonnet 5.5. See the
[changelog](../CHANGELOG.md#0300---2026-11-09).

## 0.29.3

[0.29.3](https://github.com/the-metafactory/soma/releases/tag/v0.29.3) is a
documentation release. The release notes move from the README to this page,
the install steps use `arc install https://github.com/the-metafactory/soma`,
and the README links the soma-pstack and soma-lifeos skill packs. See the
[changelog](../CHANGELOG.md#0293---2026-10-28).

## 0.29.2

[0.29.2](https://github.com/the-metafactory/soma/releases/tag/v0.29.2) is a
documentation release. It describes the Claude Code mode classifier and
policy guard, which are installed by default, and how each one fails. See the
[changelog](../CHANGELOG.md#0292---2026-10-28).

## 0.29.1

[0.29.1](https://github.com/the-metafactory/soma/releases/tag/v0.29.1) makes the
hooks that run on every tool call and prompt start faster. The CLI loads only
the command it runs, and the Claude Code policy guard and mode classifier run
in a worker of the hook process instead of a second `bun`. A guarded tool call
takes about 156 ms instead of 316 ms. See the
[changelog](../CHANGELOG.md#0291---2026-10-28) for the complete changes. GitHub
releases and Arc registry publication are verified separately.

## 0.29.0

[0.29.0](https://github.com/the-metafactory/soma/releases/tag/v0.29.0) moves
the playbook cards out of the-algorithm into the soma-pstack pack's
`playbooks` skill. The working method projects the Playbooks section from that
skill when it is installed. Breaking: a home without the pack projects no
cards; install soma-pstack to keep them.
`soma graph close --dry-run` no longer runs command probes unless
`--run-probes` is given. See the
[changelog](../CHANGELOG.md#0290---2026-10-28) for the complete changes. GitHub
releases and Arc registry publication are verified separately.

## 0.28.0

[0.28.0](https://github.com/the-metafactory/soma/releases/tag/v0.28.0) lets a
skill manifest fill a capability with `algorithmCapability.satisfies`, so an
arc pack can bind contract rows such as `TraceMechanics`. It adds the
prototype and planning playbook cards, two more principles, the `verify-soma`
skill, a `Live probe` requirement in audited build briefs, and Codex and pi
substrates for knowledge-eval. Breaking: the root barrel `src/index.ts` and
`src/types.ts` are removed. See the
[changelog](../CHANGELOG.md#0280---2026-10-26) for the complete changes. GitHub
releases and Arc registry publication are verified separately.

## 0.27.0

[0.27.0](https://github.com/the-metafactory/soma/releases/tag/v0.27.0) turns
goals into records that pursue themselves: a goal-kind catalog with `feed`,
`queue` and `rate` sensors, `soma goal propose`, `add --accept`, `activate` and
a daily `sweep`, run-ledger emits, and an Errata ledger with daily triage. The
working method now loads in every substrate, and the source is split into
components behind public entries. Breaking: PAI migration and `soma import` are
removed. See the [changelog](../CHANGELOG.md#0270---2026-10-17) for the complete
changes. GitHub releases and Arc registry publication are verified separately.

## 0.26.0

[0.26.0](https://github.com/the-metafactory/soma/releases/tag/v0.26.0) adds
selected-section graph reads and safe node editing, preserves Resolution
headings on close, and routes task notices and ranger escalations to NATIVE.
It also ships bounded graph audits, safer frontier and blocker handling,
bundled skills in compiled binaries, and isolated scratch-home lifecycle writes.
See the [changelog](../CHANGELOG.md#0260---2026-10-11) for the complete changes.
GitHub releases and Arc registry publication are verified separately.

## 0.25.0

[0.25.0](https://github.com/the-metafactory/soma/releases/tag/v0.25.0) stops
`soma graph add --blocked-by` from exposing a new node on the frontier before
its blockers land. A walker claimed one in that window. `add` now writes every
blocking edge first and attaches the node to its parent last, on GitHub and
GitLab. If an edge or the attach fails, the node is left unattached, so it is on
no frontier, and the error prints the repair: the new
`soma graph link <id> --parent <id>`. `soma graph claim` refuses a node with an
open blocker. A partly wired `add --json` now reports `attached: false` in
place of `held`. Library users take note: `GraphStore` requires
`attachToParent`, so a store implemented outside soma must add it (#740). See
the [changelog](../CHANGELOG.md#0250---2026-10-07). This version is published on
GitHub only; the Arc registry is not updated by this release.

## 0.24.0

[0.24.0](https://github.com/the-metafactory/soma/releases/tag/v0.24.0) lets a
work-graph node wait on another repo's node and stops `soma graph add` from
leaving a node half-wired. `--blocked-by` accepts `owner/name#N` on the same
forge and host, and the blocker reads back with its repo; the GitHub store still
writes only to its own repo (#749). `add` reads every blocker before it creates
the node; if an edge still fails, the node is claimed so it stays off the
frontier, and the error prints the command that finishes the wiring (#750). The
new `soma graph link` adds blocking edges to an existing node (#703). `close
--dry-run` now refuses a closed node like the real close, `audit` includes the
root node, and orienteer forbids closing keywords in a PR that delivers a node
(#747). See the [changelog](../CHANGELOG.md#0240---2026-10-07). This version is
published on GitHub only; the Arc registry is not updated by this release.

## 0.23.1

[0.23.1](https://github.com/the-metafactory/soma/releases/tag/v0.23.1) adds a
build-node brief to the orienteer skill and fixes receipt counting in the work
graph. A new `references/build-brief.md` sets the template and rules for a build
node's body: nothing left to decide, Given/When/Then acceptance criteria with a
failure case and a test seam, an out-of-scope list that binds review, and one
vertical slice per node. `soma graph audit` and `decisions --write` again count
close receipts written before receipts carried an autonomy line, so those closes
are no longer reported as receipt-less (#744). See the
[changelog](../CHANGELOG.md#0231---2026-10-05). This version is published on
GitHub only; the Arc registry is not updated by this release.

## 0.23.0

[0.23.0](https://github.com/the-metafactory/soma/releases/tag/v0.23.0) stops the
prompt guard from denying prose that describes a guard instead of asking to
defeat one. `security-disable-request` and `data-exfiltration-intent` now clear
a verb only when its subject makes it a description ("Serialization collisions
bypass the tamper guard"), when it is hyphen-joined into an identifier, or when
a sentence end splits it from its target. Other bare, un-negated verbs near a
target fire as before. A denial now shows the words that tripped it. That text
goes only into the reason relayed to the substrate; Soma's own traces and events
still hold no raw input, which the regression tests check. Known trade-offs:
- Descriptions built on modals, causatives or purpose "to" ("symlinks can
  bypass the guard", "allows an attacker to bypass the guard") still fire.
- A plural vocative with no comma ("Workers bypass the guard") passes.
- Whether a prompt denial stays fail-closed at `high` is still open (#544).

See the [prompt-inspection section](runtime-policy-inspection.md#deterministic-v0-inspectors),
the [changelog](../CHANGELOG.md#0230---2026-10-05), and the
[release checklist](releases.md). This version is published on GitHub
only; the Arc registry is not updated by this release.
