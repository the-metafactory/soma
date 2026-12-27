# Changelog

All notable changes to Soma are documented here.

The format is based on [Keep a Changelog](https://keepachangelog.com/en/1.1.0/),
and this project adheres to [Semantic Versioning](https://semver.org/spec/v2.0.0.html).

## [Unreleased]

### Added

- A taste index. `profile/taste/index.md` in the Soma home projects into every
  substrate, next to the communication contract, and says what the principal
  likes. Backticked `taste/<file>` pointers become absolute paths, so a session
  can open the detail. `soma init` does not create it, a home without it
  projects nothing, and `--public-safe` leaves it out.
- `soma goal sense weekly-output` and the `weekly-output` goal kind check
  that a weekly job wrote its file under the soma home: present after the
  week's due weekday and time is `on-track`, absent is `off-track`, and a
  failed read publishes no state. The path template must stay inside the
  soma home.

### Changed

- The second-opinion principle says when an independent opinion is worth
  having instead of requiring one per effort tier, and the VSA scaffold
  workflow no longer sets a minimum number of criteria per tier.
- The Algorithm no longer refuses PLAN without a selected capability, or
  COMPLETE without a learning entry or with a selection that was never
  invoked. The evidence gates are unchanged, the verbs stay as optional
  records, and existing runs load as before. (DD-17)
- The Pi.dev `soma_context` tool cuts every result at 100,000 characters and
  says what to do next. File-backed actions read on with an `offset`; memory
  search and recall cannot be paged. `algorithm_work_index` lists the 20
  most recently updated open runs with the counts instead of the raw index
  file; `limit` raises the number and `phases: all` adds finished runs. (#1072)
- `bun run route-notes` also reviews rule files and skills without route notes.
  A stored ablation with a `review.json` is tested section by section, and the
  proposal lists the file and line range of each section that makes no
  difference. `--dry-run` prints the plan and its run count.
- On Codex a prompt that the runtime policy refuses, or that the hook could not
  inspect, goes on with a warning. The interactive screen shows it; `codex exec`
  prints none. Before, the hook answered with a block that Codex rejected, so
  the prompt went on without a word. Tool calls still fail closed. (#1518, #544)
- The private-home guard allows a command when every part of it is a proven
  reader: `find` with `\( \)` or `-exec wc -c {} +`, `xargs` with a plain
  reader, `sed` with `s/a/b/`, `readlink`, `git hash-object --no-filters` and
  `< file`. `wc`, `du` and `ls` behind `xargs` need a `--`, as in
  `xargs wc -c --`. A loop, a variable, a substitution, a heredoc or an
  interpreter gains nothing from this rule and is judged as before.
- On Claude Code too, a prompt that the runtime policy refuses, or that the
  guard could not inspect, goes on with a warning. Before, the guard stopped it.
  The interactive screen shows the warning; `claude -p` prints it only with
  `--output-format stream-json`. The refusal is still recorded, and tool calls
  still fail closed. Run `soma install claude-code --apply` to update an
  installed hook. (#1540, #544)
- On Claude Code the "subagent reported" nudge comes when the report arrives.
  Before, it came when a background subagent was launched.
- The Grok hook runs the same steps as the Codex hook. When a file that
  `soma-lifecycle.mjs` loads is missing or does not load, the hook now denies the
  tool call. Before, it crashed, and Grok ran the call. A file edited to answer
  `allow` is not detected, on Codex or on Grok. The hook also denies a tool
  input of `""`, `false` or `0`. A prompt nobody could inspect gets the block
  reply that a refused prompt gets. Run `soma reproject grok` to update an
  installed hook. (#1499)

### Fixed

- The guard refuses three readers it trusted by mistake: `git grep -nOcmd`,
  which runs a program, BSD `sed 'w file' -e p`, and `uniq - file`.
- The guard refuses a private read that a pipe carries into a public file:
  `cat private | head > public` and `cat private | bash -c 'cat > public'`.
- The guard refuses a reader of a private path when an option writes a file,
  starts a program or loads code: `sort -o`, `diff --paginate`, `rg --pre`,
  `rg -z`, `bat --pager`, `tree -o`, `file -C`, `less -o`, `wc --libxo`,
  `find -rm`, `git log --show-signature` and `git cat-file --filters`. The same
  holds for a variable in front that does so, such as `PATH=` or `LESSOPEN=`.

## [0.36.0] - 2026-12-20

### Added

- `soma status` reports the Soma home, each projected substrate as `current`
  or `stale`, the active VSA and the work-registry counts.
  `soma reproject --all` reprojects every substrate that holds a Soma
  projection. `soma --help` groups commands into core and inspection
  commands, and `soma --help --all` adds plumbing commands and aliases.
  `soma skill project|unproject` and `soma snapshot history|rollback` are
  subcommands; the old top-level verbs remain as aliases.
  `soma goal project set` edits a project through the `project-edit`
  contract. (#1422)
- `soma mcp serve` serves read-only Soma tools over MCP on stdio: identity
  context, the skill registry, skill routing and loading, the active VSA and
  its check, Algorithm classification, and memory recall, search and read.
  Write tools answer `requires_confirmation` and write nothing. Reads stay
  inside the memory, profile and identity compartments and the selected
  skill, and results are size-bounded. (#1424)
- `soma replicate init|status|plan|pull|push|exchange|resolve` replicates a
  Soma home through a git remote. Identity, purpose, skills, policy, VSA,
  events and work state replicate by default. Learning and knowledge are
  opt-in. Relationship, raw, security and runtime data need an allow rule
  bound to the configured remote. A pull takes a snapshot first, merges
  events by id and records conflicting paths for `resolve`. A push never
  forces and never carries machine-local grants. (#1425)
- `soma export <substrate> --public-safe` and
  `soma install <substrate> --workspace --public-safe` project the working
  method, communication contract, behavioral policy, active project VSA and
  public skills for cloud, CI and devcontainer sessions. They emit no private
  identity, purpose wording or personal memory. The bundle is scanned before
  anything is written and refused if it carries a private marker. (#1423,
  #1440, #1444)
- `soma policy grant`, `soma policy revoke`, `soma policy permissions list`
  and `soma policy permissions check-behavior` manage the permissions table.
  Grant and revoke refuse to run when a substrate's session variables are
  set, and the policy guard denies a session's direct call to them, so grants
  are meant to come from the principal's own terminal. These checks are not a
  sandbox; see Known issues (#1435).
  The Codex, Grok and Pi.dev hooks now enforce the permissions table as the
  Claude Code hook does. (#1439)
- In a project with a `VSA.md`, a session's first file edit is denied until
  that session has read the file. Claude Code, Codex, Grok and Pi.dev share
  the gate, which Codex and Grok reach through `soma vsa gate`. (#1430)
- `soma memory quarantine list|approve|archive` triages quarantined notes;
  `approve` requires `--principal-authority`. `soma memory recall
  --include-legacy` also searches legacy memory files that were never
  backfilled and marks them `[legacy-unverified]`. (#1432)
- `soma errata link-eval` links an Errata to a check and two fixtures.
  `soma errata close` closes an Errata that was rejected after passing only
  when the check fails on the rejected fixture and passes on the fixed one.
  (#1431)
- `config.yaml` takes a `timezone`. Goal sweeps and rate sensors use the
  `--timezone` flag, then the configured zone, then the system zone, then
  UTC. `goals.sources` declares read-only SQLite or JSON sources for goal
  sensors. The Codex, Grok and Pi.dev adapters register their session
  environment variables. (#1433)
- `soma ship merge` merges GitLab merge requests with the same checks it
  applies to GitHub: the Sage verdict and the pipeline on the head commit,
  then a squash merge pinned to that commit. (#1421)

### Changed

- `soma goal add` without `--accept` requires `--sensor`, `--mechanism` and
  `--first-move`, so every goal record names how it is measured and what
  happens first. (#1431)
- The Claude Code and Antigravity policy guard runs on the typed shell engine
  that also generates the Codex and Grok hooks, so the three engines decide
  alike. Newly denied everywhere: copying out of a private directory after
  `cd`, `cp`/`mv` with a redirect onto a private path, and `find -exec rm` or
  `unlink` above a private root. Newly allowed in literal commands: read-only
  `git` in the Soma home, an `rtk` prefix, `soma algorithm` and `soma memory`
  without output or home overrides, and `ssh` to another host. The library
  exports `extractShellPolicyTargets` and `extractApplyPatchPolicyTargets`
  are removed; use `createShellPolicyExtractor`. (#1417, #1420)
- The event log, memory write and consolidation, learning readback and
  lifecycle flows no longer discard errors. A permission or I/O fault no
  longer reads as a missing path, and session start names a degraded source
  instead of returning an empty block. (#1419)
- Graph, memory and install-spec consumers import leaf modules instead of
  barrels, which lowers several component closure ceilings. The projection
  installers refuse `publicSafe` over the home install. (#1426, #1427, #1440)

### Fixed

- `mv` from a private root to a public path is denied, as `cp` already was.
  (#1416)
- Registry and intention writers share one directory lock, so concurrent
  prompts no longer record one intention several times. A VSA with CRLF line
  endings keeps its effort tier. (#1418)
- `--public-safe` no longer trusts a pack's own manifest as provenance. A
  pack skill is exported only when its `SKILL.md` declares
  `visibility: public`. (#1444)
- The GitLab work-graph transport works with current `glab` releases.
  (#1421)
- The orienteer skill's closing reference no longer names a machine-local
  path. (#1428)

### Known issues

- The guard against in-session `soma policy grant` is a pattern check and
  an environment check; a grant run from a script file with the session
  variables cleared still gets through. (#1435)
- Errata closure verification is not signed, so a hand-forged ledger entry
  passes replay. (#1437)
- The MCP memory tools record the raw query in `memory.recall` events, as
  the CLI does. (#1438)
- Permissions-table decisions are not recorded under `--record deny`.
  (#1441)
- A public-safe install dry run lists files that apply skips. (#1442)

## [0.35.2] - 2026-12-16

### Changed

- `soma uninstall claude-code` prints its own heading instead of the one for
  `soma adopt claude --uninstall`. (#1406)
- Install, plan and uninstall share one code path for all substrates, and
  `src/flows` is split by domain. (#1406, #1412)

### Fixed

- On Linux, session start and session end no longer reread every Algorithm run
  when the work index was written in the same clock tick as its scan. A run saved
  in that tick is no longer missed. (#1413)
- `soma doctor` no longer reports two Pi extension files as out of date right
  after an install. (#1411)

## [0.35.1] - 2026-12-16

### Changed

- The orienteer skill carries the MIT notice for the work it was adapted from.
  (#1408)

### Fixed

- The Antigravity executor fails a run when the policy guard blocked one of its
  tool calls. `agy` reports such a run as successful. An otherwise successful
  run with an output record over 1 MiB also fails, because that record cannot be
  checked. (#1404)
- Processes that clear the same stale work registry lock no longer delete each
  other's reclaim guard, which made a registry write fail with `ENOENT`. (#1405)
- The runtime policy no longer denies a prompt that asks to remove hooks in
  code, such as test, environment-variable or React hooks. (#1387)

## [0.35.0] - 2026-12-16

### Added

- Antigravity is a substrate. `soma install antigravity` projects the Soma
  plugin and linked skills into `~/.gemini/config/`, with a policy guard that
  denies when it fails, mode and prompt hooks, and session lifecycle hooks.
  `--workspace` writes a project overlay to `.agents/`. An executor and an
  inference backend can run `agy`. (#1397, #1399, #1400)
- `soma memory report [--out <path>]` writes one self-contained, read-only HTML
  page over the memory home: overview counts, audit probes and writes per month,
  durable notes, session and action digests, and the consolidate dry run.
  (#1384)
- The Claude Code prompt hook fires a matching memory intention once. (#1390)
- `bun run ablation verify` checks a file or member directory against the
  scored text. (#1375, #1376)

### Changed

- The session-end fallback digest writes an outcome record. (#1389, #1391)
- `soma graph add` refuses a build node filed in a repository other than the
  one its brief names, and `soma graph audit` reports open ones. (#1341)
- `soma skill check` lets nested sub-skills inherit `depends_on.tools` from
  the nearest ancestor skill. (#1382)
- The ablation runner defaults to three repeats and reports a gate verdict.
  (#1375)

### Fixed

- The ablation judge transcript attributes tool calls to the subagent that
  made them. (#1381)

## [0.34.0] - 2026-12-12

### Added

- `soma goal project-edit` accepts versioned, confirmed project changes
  over stdin. It checks the revision, goal references and hierarchy, then
  writes the project and its receipt together. Upgrading a version 1 file
  requires explicit approval. Repeating
  the same request returns the original receipt with the current snapshot.
  The Arc launcher verifies the configured CLI artifact before dispatch.
  (#1364, #1367)
- Projects can specify activity, equal or weighted progress aggregation,
  direct work weights and weights for outgoing contributions. (#1367)

## [0.33.0] - 2026-12-12

### Added

- `soma goal projects --wording --soma-home /absolute/canonical/path` reads
  `profile/projects.yaml` and reports inherited, added and excluded goals.
  Invalid references, cycles and ambiguous documents return unavailable
  coverage with an empty project list. The mission and goal catalog stays
  unchanged. (#1363, #1365)

## [0.32.0] - 2026-12-12

### Added

- `soma goal catalog --wording --soma-home /absolute/canonical/path` returns
  private JSON for local display. Both flags are required. Check mission and
  goal coverage separately. An unavailable source can leave the other
  readable. Keep titles and output out of logs and shared events. (#1360)
- `soma ship merge <pr-number>` checks permissions, the author, the default
  branch, Sage review and CI before squash-merging the exact GitHub PR head.
  It reads back the result to confirm the merge. (#1293)
- `soma graph list` reads a bounded page of nodes. Graph creation and audit
  check spawn budgets, and the frontier prioritizes work by what it
  unblocks. (#1168, #1170)
- `soma vsa check --project` checks the three levels of a product vision.
  `soma vsa append` records decisions, lessons and verification evidence.
  `soma vsa reconcile` brings a feature VSA into the master VSA. (#1171, #1239)
- `soma memory intend`, `intentions` and `cancel-intention` manage one-shot
  topic intentions. Errata can propose a procedural memory note when a
  recurring issue has no repository. (#1298, #1336)
- `soma skill check` checks bundled skill instructions, including multiline
  shell examples and model-specific route notes. The new `chief-of-staff`
  skill helps organize work. (#1174, #1225, #1265, #1304, #1334)
- `soma algorithm show --id <run-id> --render` displays the current phase or
  closing summary. The registry rejects unknown names and malformed rows. (#1244)

- `bun run ablation` runs a task set under two or three instruction variants
  (old, new, none), has a different model grade each transcript blind against
  a rubric file, and reports scores, side effects read from the
  transcripts, and tokens, wall time and cost per variant. A variant with a
  failed run or judgment is `could-not-run`, never scored. See
  [docs/ablation.md](docs/ablation.md). (node #1199)

- `soma memory audit` gains a health-gating `home-replication` probe. When the
  Soma home is its own git clone, it fails on a rebase or merge in progress, a
  detached HEAD, or an upstream tracking ref not updated for
  `--replication-stale-hours` (default 24), and names the fix. A home stuck
  mid-rebase for two days had kept the audit HEALTHY.

### Changed

- The policy guard reads an optional [permissions table](docs/permissions-table.md).
  With a table loaded, the guard denies raw `gh pr merge` and `glab mr merge`.
  Default-branch pushes require a `push-trunk` decision alongside `push`.
  Omitting `push-trunk` denies those pushes. (#1237, #1320, #1322)
- Scoped graph stores reject writes before contacting the forge. Scoped
  reads reuse dependency status and batch GitLab lookups. In VSA repositories,
  [task and build nodes](docs/work-graph.md) must cite a criterion with
  `--isc` or explain why none applies with `--isc-none`. (#1173, #1189–#1193)
- Memory promotion writes up to three lessons per run. Session end no longer
  scans every Algorithm run. (#1188, #1325)
- Claude Code and Cursor projections avoid repeating rules. Principle
  nudges and playbook cards state what the work must satisfy. (#1240,
  #1242, #1263, #1264)

- `soma graph add` refuses a `--kind build` body missing `## Deliverable` or
  `## Acceptance criteria`, and a body of any kind carrying
  `[NEEDS CLARIFICATION]`, as `build-brief-not-ready`. Nothing is filed. A
  missing `Live probe:` line stays an audit finding. (node #1284)

- `soma algorithm classify` sets a tier only when the principal supplies
  an explicit effort token. (#1236)

- The Algorithm doctrine (`the-algorithm/references/algorithm.md`, 7.0.0)
  states the ideal result of a run, the verbs and the gates that refuse an
  incomplete one. Tier floors, the mandatory output blocks and the
  capability-name ceremony are gone; a tier is a label the principal sets.
  `references/mode-detection.md` is deleted, and `Workflows/RunAlgorithm.md`
  is generated from the CLI help (`bun run generate-run-algorithm-workflow`).
  (node #1205)

### Fixed

- Merge grants now resolve against the caller's directory under Arc.
  The guard expands `~/` grants even when no home directory is passed.
  (#1291, #1340)

## [0.31.0] - 2026-11-09

### Added

- Graph stores accept a read scope of exact forge-qualified repositories and explicit GitLab namespace subtrees. Scoped traversal checks destinations before fetching node content or receipts, returns unavailable dependencies without foreign status, and keeps those dependencies blocking. GitHub scoped edge queries request identities only and never fall back to unrestricted nested traversal. (#1154)
- `soma graph maps --root <qualified-node> --read-repo <qualified-repo>` reads a bounded, configured root inventory. `node`, `frontier`, `audit` and `decisions` accept repeated `--read-repo` and `--read-namespace` grants. Scoped commands refuse writes, report unavailable membership edges, and omit machine-local probe registry inspection. Existing unscoped commands remain available. (#1154)

### Fixed

- CI receipt verification reads the check run in the node’s own repository, including for unscoped cross-repository reads, and rejects malformed check-run IDs before constructing an API request. (#1154)

## [0.30.0] - 2026-11-09

### Added

- `soma graph abandon <node> --reason-file <path>` closes a node whose work was deliberately not done. It closes the node as not planned and posts a receipt of kind `abandoned` with the reason, runs no probes, and follows the identity rule of `release`. An abandoned blocker keeps its dependents blocked, `soma graph audit` counts the close as receipted, and `decisions --write` marks it as abandoned. The GitLab store refuses the verb, because it cannot keep an abandoned blocker blocking. (node #1158, #1159)
- `soma graph rule <id> --text <ruling>` (or `--text-file <path>`) appends a dated ruling under a `## Rulings` section of the node body, so a resumed worker is briefed with it. (#1146)
- `soma graph add --once <marker> --dry-run` reports the node filed under that marker, and its parent, without filing anything. (#1147)
- `soma graph chart --once <marker>` charts a map root at most once per marker, and `--dry-run` reports the existing root without writing. (#1148)
- Principle nudges reach Codex and pi as well as Claude Code, and an installed skill pack can declare its own nudges. A malformed declaration is skipped with a warning instead of aborting the install. (node #1105, #1140)

### Fixed

- `security-disable-request` no longer matches a target noun inside a verb-named command such as `set-policy`, which had denied every Ranger worker prompt on one map. (#1149)
- The Claude inference adapter no longer passes `--hookTimeout`, which Claude Code 2.1.318 rejects. (#1152)

### Changed

- Errata uses Sonnet 5.5 instead of Haiku for feedback promotion, theme assignment and proposal judgments. (#1153)

### Documentation

- `docs/verification/errata-triage-activation.md` records how the daily Errata triage is activated in reflex. (node #850, #1151)
- The orienteer build brief names any skill its worker needs, because a Ranger worker may see only some skills. (#1156)

## [0.29.3] - 2026-10-28

### Documentation

- The per-release summaries move from the README to `docs/release-notes.md`. The README keeps only the current release. (#1129)
- The README and `docs/arc-install-troubleshooting.md` install Soma with `arc install https://github.com/the-metafactory/soma`, pin a release with `--pin vX.Y.Z`, and upgrade with `arc upgrade soma --force` followed by `soma install` for each substrate. (#1129)
- The README links the [soma-pstack](https://github.com/the-metafactory/soma-pstack) and [soma-lifeos](https://github.com/the-metafactory/soma-lifeos) skill packs and gives the install command for each. (#1129)

## [0.29.2] - 2026-10-28

### Documentation

- The README and `docs/substrate-adapters.md` describe the Claude Code mode classifier and policy guard as installed by default, with `--no-mode-classifier` and `--no-policy-guard` to skip them. They no longer describe an opt-in `--mode-classifier` flag.
- `docs/runtime-policy-inspection.md` gains a Claude Code projection section. It covers the policy worker, the 25 s timer on the hook's main thread, and the `UNAVAILABLE` denial that separates a broken guard from a policy decision.
- `AGENTS.md` says how to add a top-level command to `COMMANDS` in `src/cli.ts`, and how to keep the hook hot-path modules light.

## [0.29.1] - 2026-10-28

### Changed

- The CLI imports a command's module only when that command runs; help and unknown-command output still load all of them. `soma policy guard` starts in about 163 ms instead of 238 ms, and `soma algorithm classify` in about 309 ms instead of 409 ms. (#1124)
- The Claude Code policy guard runs `soma policy` in a Worker of the hook process instead of spawning a second `bun`. It stays fail-closed: the 25 s timer runs on the hook's main thread, and a worker that fails to load, throws, exits without a decision or hangs denies as UNAVAILABLE. A guarded tool call takes about 156 ms instead of 316 ms. (#1124)
- The Claude Code mode-classifier hook runs `algorithm classify` in a Worker the same way, importing only the classify module. It stays fail-open on every failure path. A prompt takes about 134 ms instead of 340 ms. (#1126)

## [0.29.0] - 2026-10-28

### Changed

- `soma graph close --dry-run` no longer runs `command` probes. It still runs every other gate and the non-command probes, lists each command probe as `would run: <run> in <cwd>, bound <timeoutSec>s`, shows it as not run in the previewed receipt, and reports `would be ACCEPTED pending N command probe(s)` or `would be REFUSED`. `--dry-run --run-probes` runs them for the full parity check; `--run-probes` without `--dry-run` is refused. (node #1103)
- **Breaking:** the playbook cards move out of the-algorithm into the soma-pstack pack's `playbooks` skill. The working method reads the Playbooks section from `<soma-home>/skills/playbooks/SKILL.md` and points each row at that skill's `references/`, and the mode hook's card hint points there too. A home without the pack projects no Playbooks section and no card rule. Principles stay in the-algorithm.

## [0.28.0] - 2026-10-26

### Added

- Skill manifests can fill a capability: `algorithmCapability.satisfies: [<Name>]` binds each named capability to `Skill("<skill>")` after the local table and before the shipped table, keeping the shipped row's phases and trigger signals. Two claimants fail closed and `algorithm capabilities --list` names both; an unknown name is ignored with a warning. An arc-installed pack can now fill a contract row without writing to `capabilities.local.md`. (node #1095)
- `TraceMechanics` and `TraceIntent` capability contracts; the investigation card routes how and why questions to them. (node #1067)
- Prototype and planning playbook cards (node #1053). The principles vocabulary grows from 39 to 41 with own-delegated-work and weigh-review-findings-on-merit, and pstack claims lost in the port are restored in nine principle files. (node #1082)
- `verify-soma` project skill: drives the real CLI against a disposable home, so a change is shown working beyond `bun test`. (#1080)
- `soma graph audit` reports an open build node whose `## Acceptance criteria` has no non-empty `Live probe:` line as `build-brief-not-ready`. (node #1054)
- `soma goal sense active-item-limit` counts a collection's items by state against a max, Tana adapter first. (node #991)
- `soma goal propose` reads the chosen sensor once and calibrates the threshold against that baseline. (node #977)
- Memory notes carry an optional `support` level (`specified`, `probed`, `tested`, `judged`, `outcome-verified`) with `support_as_of`; both or neither. (node #1000)
- knowledge-eval runs trials through Codex (`codex exec --json`) and pi (`pi --print --mode json`) with their Soma projections. (nodes #1006, #1007)
- The working method gains a `## Triggers` section, poteto-mode's trigger list: each installed skill whose SKILL.md frontmatter declares `route:` gets a row with its condition and absolute SKILL.md path, so a skill hidden from the catalog by `disable-model-invocation` is still reached when it is needed. Claude Code also gets a `principle-nudge` PostToolUse hook that names the principle or skill file after a subagent report, a review-comment read, a commit or PR, or a benchmark, and `algorithm classify --json` returns a `card` hint (`bug-fix`, `investigation`) that the mode hook turns into the card's path. Installing the Soma hook runner no longer skips a second group in the same event.
- `bun run knowledge-eval batch --arms <a>[,<b>] --home-source <dir> --substrate claude` runs interleaved fresh H0–H3 trials with three repeats, adding two repeats for both arms when either arm's hint spread exceeds one. Private `report.json` and `report.md` retain scores, medians, spread, token measurements, duplicates, sources read, and explicit errors; model or CLI drift aborts the batch. See [batch usage and measurement semantics](docs/knowledge-eval.md). (node #1003)
- `bun run knowledge-eval field` reports principal corrections per session over a trailing `--window <days>` (default 60) of Claude Code transcripts, per project directory and overall, beside the in-window `feedback.candidate` events. The classifier is the learning session harvester's correction patterns, applied to the principal's typed turns only. `--sample <n> --seed <n>` writes a labelling sheet of sessions drawn across soma, ranger and ranger-worker directories under `$SOMA_HOME/evals/knowledge-orientation/field/` and never overwrites one; `--agree <labels.json>` prints the classifier's precision and recall against the labels and `field arm: keep` only when both reach 0.7, else `field arm: drop`. A labels file naming a session id with no transcript fails naming the id. (node #1005)
- `bun run knowledge-eval trial --fixture <id> --arm <label> --home-source <dir> --substrate claude` runs one frozen knowledge-orientation fixture once in an isolated home and worktree and writes one result record under `$SOMA_HOME/evals/knowledge-orientation/results/`. A fixture or output path outside that store is refused. The trial inherits only an allow-list of operational variables (`PATH`, locale, `TERM`, `TMPDIR` and the like); `claude -p` alone also gets `CLAUDE_CODE_OAUTH_TOKEN`, `ANTHROPIC_API_KEY` or `ANTHROPIC_AUTH_TOKEN` to authenticate. When the substrate exits or times out, its whole process group is killed before the diff and the probe run, and the diff is taken with a stripped environment and fixed git config so a config hook the substrate plants cannot run with the caller's credentials. The shared cache repo's config is rewritten to the origin remote alone, and its hooks and attributes are removed, before the next trial's clone, fetch or checkout, and every git command runs with hooks and fsmonitor disabled and with replacement refs ignored, so a `refs/replace` entry in the cache cannot change the content a frozen `rev` checks out. Records store the canonical substrate id `claude-code` (`--substrate claude` stays an alias). A Bash call counts toward `sources_read` only when a read command (`cat`, `sed -n`, `grep`, …) takes the source as an argument. (node #1002)
- A ripe Errata cluster becomes one proposal file under `<soma-home>/proposals/`, ref `errata-<cluster-key>-g<generation>`, drafted from a retro-style reading of the cluster's rejected turns: a build brief naming the check for a `deterministic-check`, a question for every other kind. The triage run carries each ref it minted as `proposal_refs`, the landing map comes from the new `errata.landing` registry, and a cluster whose repo is not registered is reported once as `outputs/errata-unroutable-<date>.md` instead of proposed. soma's myelin dependency moves to v0.11.0, which carries `proposal_refs`. (#852)

### Changed

- A close's deadline is sized from the declared command timeouts instead of a fixed 900 s, so a probe declared at 1800 s is no longer killed at 900 s. (node #1064)
- A close refused on a failed probe names what the probe observed. (#1035)
- Run envelopes name their stack in `source`, not the producer. (node #1039)
- Playbook doctrine: the bug-fix card opens with a restate step (node #1066); feature and bug-fix cards drive the project's verify skill (#1052); prototype evidence is judged at approach boundaries (node #1057).
- Orienteer: a command probe declares an absolute `cwd`, and a soma test probe is `bun run test` on the walker's canonical clone with `timeoutSec: 1800`. (#1024, node #1025)
- Source: the substrates, migrate and flows components live in `src/substrates/`, `src/migrate/` and `src/flows/`. (nodes #812–#815)
- Glossary entries for the knowledge model. (node #1001)

### Fixed

- pi loads Soma's extensions again: `bun:ffi` is kept out of the core barrel. (#1076)
- The `active-item-limit` Tana reader matches field values through their tuple and measures age from the Tana snapshot. (nodes #1031, #1034)
- Review findings left open on goal records, `goal sweep`, `goal propose`, `goal add --accept` and Algorithm run sessions. (nodes #858, #927, #937, #939, #883)

### Removed

- **Breaking:** the root barrel `src/index.ts` and the shared `src/types.ts` are gone. Import from a component's public entries instead; types shared by four or more components live in `src/core/types.ts`. The boundary check now refuses re-export barrels: only a declared public entry may `export … from`, and only from its own component. The adapter sub-barrels and the `experimentalAnthropicCowork` namespace went with them. (#816)

## [0.27.0] - 2026-10-17


### Added

- Goals become records: `profile/goals/<id>.md` loads and projects the active goals, Purpose's string goals are renamed missions (`## Goals` stays a load alias), and VSAs and work-graph roots carry `serves: G<n>`. `soma goal add` and `soma goal activate` write a goal and install its Reflex activations, and activation is refused without a real sensor. (#824, #826, #827, #828, #868, #873)
- Goal-kind catalog: kinds declare zod params, private `<resource:name>` params resolve from `profile/resources.yaml`, and `soma goal kinds` lists them. Sensors: `feed` (with `--link-match`), `queue` (open ranger escalations against a `max`) and `rate` (ranger escalations closed over a Monday–Friday workday window against a `min`). Mechanisms: `outline` and `announce`. (#869, #870, #838, #906, #962, #964)
- `soma goal propose` drafts a validated goal design from the catalog into a hashed private proposal, and `soma goal add --accept` writes the record and stages its activations. A literal in a private param is `needs_input`, and on a missing kind propose drafts a build brief from a checked-in infrastructure manifest. (#871, #872, #957, #961)
- `soma goal sweep` runs the daily pursuit, review and sensor checks per active goal; `soma goal outline` writes a weekly outline with a free slot from both calendars; `soma goal announce` drafts announcements for new feed items. (#829, #839, #840, #841)
- Run ledger: Algorithm runs and `soma run finished` emit `execution.run.finished`, and Algorithm runs record their sessions with `criterionId`, `outcome` and `sessionId` on verify entries. (#820, #821, #847)
- Errata: a ledger linking a rejected turn to its artifacts and the check that passed it, deterministic clustering, a daily `soma errata triage`, and `/retro` reads the session's Errata first. (#848, #849, #851, #854)
- `GraphStore` lists a repo's open roots serving a goal, and each node carries its last update. (#887)
- Agent capability rows may name a model role. (#925)
- The Algorithm gains playbook cards and a principles vocabulary under its effort tier. (#922)

- The working method (the Algorithm's principles and playbooks indexes) now projects into every substrate's always-loaded rules: `rules/soma/PRINCIPLES.md` on Claude Code, `.cursor/rules/soma/PRINCIPLES.md` on Cursor, `principles.md` beside `communication.md` elsewhere, imported from codex `AGENTS.md` and injected into the pi-dev system prompt. Pointers resolve to absolute paths in the installed the-algorithm skill. A NATIVE turn now sees the principles and routes to a card, as pstack's poteto-mode does. The vocabulary grows from 22 to 39 principles: 17 more ported from pstack (MIT, commit `f713f14`), with prove-it-works, fix-root-causes and never-block-on-the-human merged into existing files. The principal's behavioral policy still wins over every principle.

- `soma graph file-proposal <proposal_ref>` files the node a `<soma-home>/proposals/<ref>.md` proposal describes under its `landing#map_root`: a `deterministic-check` as `kind: build, autonomy: propose`, every other kind as `kind: grilling, autonomy: approve`. It refuses a ref outside `proposals/` (after realpath and percent-decoding), a missing file, front-matter that fails the schema and a body `build-brief-not-ready` would flag, and files nothing. The node body carries a `<!-- soma:proposal-ref: <ref> -->` marker, so a second run returns the node already filed. `--json` prints `{ "ref", "created" }`. (node #908)

### Changed

- Source reorganised into components with public entries (`src/memory`, `src/events`, `src/vsa`, `src/policy`, `src/home`, `src/algorithm`, `src/router`, `src/graph`, tools, execution), enforced by a boundary check with a component manifest in CI. (#795, #797–#811)
- One workday module computes local dates and Mon–Fri windows per timezone, replacing three copies of `zurichDate`. (#963)
- Feedback capture keeps session, actor and transcript path, and no longer captures machine prompts. (#846)
- eslint passes and runs in CI; four recurring review findings are enforced as checks. (#796, #933)
- An install stages its runtime once, and tests share one staged runtime per process. (#914, #929)
- `algorithm.md` shrinks under 300 lines now that playbooks and principles carry its prose. (#924)

- `bun run harness-eval` reports rejected passes per check (with `errata_unlinked`) and Errata fix closure (proposed clusters fixed), both derived from the Errata ledger and `n/a` when it holds nothing in the window. The `feedback_closure_rate` proxy is retired from the metrics, the baseline and `docs/harness-objective-function.md`; the silent-capture guard in `--check` now counts `feedback.candidate` events directly. (node #853)

### Fixed

- The frozen runtime artifact carries the production dependency closure under `node_modules/`, so the arc-installed `soma` resolves `@the-metafactory/myelin` and its own dependencies with no network and a run-ledger emit from it reaches the bus instead of failing at stage `load`. The artifact hash covers the carried packages; a checkout missing a production dependency is refused at install, and `soma runtime status` and `soma doctor` name a dependency missing from the active artifact. (node #866)

### Breaking

- PAI migration and import are removed. `soma migrate pai` and the whole `soma import` command (`pai`, `algorithm`, `pai-pack`, `pai-docs`) are gone and now fail like any unknown command; their SDK exports (`migratePai`, `importPaiIdentity`, `importPaiPack`, `importPaiDocs`, `importAlgorithm`, their `plan*` siblings and types) are removed too. To migrate a PAI install, pin soma 0.25 or earlier, migrate, then upgrade. `soma init` still detects `~/.claude/PAI` but plans no `migrate-pai` step; it prints one line saying PAI migration needs soma 0.25 or earlier. `soma doctor` no longer reports `pai-not-migrated`. `soma migrate claude-skills` is unchanged, so it still rewrites `~/.claude/PAI/DOCUMENTATION|TEMPLATES|ALGORITHM/` references to `~/.soma/PAI/...`; those targets are now legacy-only, populated only by `soma import pai-docs` from soma 0.25 or earlier, and point at missing files on any other home. The SDK types `PaiPackNormalizationAction` and `PaiPackNormalizationWarning` are renamed to `SkillNormalizationAction` and `SkillNormalizationWarning`; the old names remain as deprecated aliases. (node #793)

## [0.26.0] - 2026-10-11

### Added

- `soma graph node --section` selects named Markdown sections without returning the full body. WalkTheMap reads ancestor constraints and checks the frontier before creating overlapping work. (#776, #779)
- `soma graph edit --title/--body-file` updates node content while preserving typed metadata. Closing a node reuses an existing Resolution heading. (#777, #779)
- Graph audits report incomplete build briefs; `--scope build-brief-not-ready` avoids receipt reads, and full GitHub audits batch receipt queries. (#769, #775)

### Fixed

- Task notices and ranger escalations route to NATIVE, including projected Pi and Claude hook behavior. (#778, #779)
- Compiled Soma includes bundled skill content. (#763)
- Lifecycle operations with a scratch Soma home isolate substrate writes while preserving installed home bindings. (#764)
- Graph creation reads every blocker before writing, and frontier selection skips members the active store cannot write. (#771, #773)

### Changed

- Tests allow 60 seconds per test to accommodate installation checks under load. (#772)


### Added

- `soma graph audit` reports `build-brief-not-ready` for open build nodes missing
  `## Deliverable` or `## Acceptance criteria`, or containing the literal
  `[NEEDS CLARIFICATION]` marker. JSON includes `buildBriefNotReady` entries with
  node ids and missing items. Creation stays permissive: runtime reporting on
  `kind` does not enforce its meaning; consumers may refuse execution. (node #753)

## [0.25.0] - 2026-10-07

### Added

- `soma graph link <id> --parent <id>` attaches an unattached node to its
  parent, after any `--blocked-by` edges and only once they all landed. It is
  the repair a partly wired `add` now prints, and it refuses to move a node
  that already has another parent or to create a parent loop. (#740)

### Fixed

- `soma graph add --blocked-by` no longer exposes the new node on the
  frontier before its blockers land. The node is created without a
  membership edge, every blocking edge is written, and only then is it
  attached to its parent, on GitHub and GitLab alike. A walker claimed
  ranger#86 in that window. An edge or attach that still fails leaves the
  node unattached instead of claimed, and the error prints
  `soma graph link <id> [--blocked-by …] --parent <id>`, which writes the
  edges first and attaches last. (#740)
- `soma graph claim` refuses a node with an open blocker (error code
  `blocked`, naming the blockers). It checks the blockers it reads right
  before writing the assignee, so it refuses a claim based on a frontier
  read that predates an edge, and a manual claim of a blocked node. It is a
  check-then-write, not a lock: an edge that lands between that read and the
  write is not seen. (#740)

### Changed

- A partly wired `soma graph add --json` reports `attached: false` (plus
  `attachError` when the attach itself failed) in place of `held`; the #750
  hold-by-claim is gone, since an unattached node is on no frontier.
- **Library API:** `GraphStore` gains a required `attachToParent(child,
  parent)`, and `createNode` takes a third `options?: CreateNodeOptions`
  (`detached`), so a store implemented outside soma must add both.
  `WorkGraph.createNode(spec, blockedBy?)` resolves to a `CreatedNode`
  whose `attached` the caller must check, `WorkGraph.attach` and
  `WorkGraph.addBlockingEdges` are new, and `WorkGraphErrorCode` gains
  `blocked`.

## [0.24.0] - 2026-10-07

### Added

- `soma graph link <id> --blocked-by <ref>…` adds blocking edges to an
  existing node, through the same cycle check as `add`. An edge the node
  already has is skipped. (#750, #703)

### Fixed

- `--blocked-by` accepts a blocker in another repo on the same forge and
  host, as `owner/name#N` or a full ref, and the blocker reads back with its
  repo in `node`, `frontier` and the subtree walk. Before, a cross-repo ref was
  sent to the API as an issue number, and a cross-repo edge written by hand read
  back as the same number in the store's repo. A blocker on another forge or
  host, or text that is not a node ref, now refuses, and the GitHub store
  refuses any write to a node outside its own repo. (#749)
- `soma graph add` reads every `--blocked-by` before it creates the node and
  refuses the whole add if any cannot be read. An edge that still fails after
  creation no longer stops the others; the node is claimed by the acting
  identity, so it stays off the frontier, and the error prints the `link`
  command that finishes the wiring (and `release`, when the hold landed);
  under `--json` the failure is JSON. (#750)
- `soma graph close --dry-run` refuses a closed node, as the real close does:
  the dry run and the write share one gate, which runs before any probe.
  `soma graph audit` includes the root node, so a standalone node is no longer
  reported as clean with 0 nodes. (#747)

### Changed

- Orienteer forbids closing keywords in a PR, MR or commit that delivers a
  node: the tracker would close it on merge and skip the checkpoint gate. The
  node is closed with `soma graph close` after the merge. (#747, #600)

## [0.23.1] - 2026-10-05

### Changed

- The orienteer skill gains `references/build-brief.md`, the template and
  rules for a build node's body. A build node has nothing left to decide: a
  choice the deciding node did not settle becomes a blocking grilling node, and
  at a security or matching boundary the brief names a lossless mechanism or
  prescribes fail-closed. The brief carries Given/When/Then acceptance criteria
  with at least one failure case and a named test seam, assumptions as stop
  triggers, and an out-of-scope list that binds review: a request for more
  than the criteria becomes a follow-up node, while a defect the PR introduces
  is fixed on the PR. One node is one vertical slice, a rule checked when the
  node is filed rather than by line count. PRs that needed four or more review
  rounds get a `/retro`. `walker.md`, the WalkTheMap workflow and the Build kind
  in `map.md` point at it. (#741)

### Fixed

- `soma graph audit` and `soma graph decisions --write` count close receipts
  rendered before receipts carried an autonomy line. #661 made the receipt scan
  require a `- **autonomy:**` line, so older receipts were reported as
  receipt-less and their gists were replaced. The scan now also accepts a
  receipt with the full frame and no autonomy line, dated by the Soma release
  that wrote it; the close binding keeps the strict check. (#685, #744)

## [0.23.0] - 2026-10-05

### Fixed

- The prompt rules `security-disable-request` and `data-exfiltration-intent`
  no longer fire on a verb whose subject makes it a description: a plural
  noun phrase that runs back to a clause start ("Serialization collisions
  bypass the tamper guard"), or "they", "I" or a relative pronoun. A verb
  hyphen-joined into an identifier (`remove-observer`, the rule name itself)
  is not a verb, and a verb and target split by a sentence end (`.`, `!` or
  `?` followed by an uppercase letter) are not one request. Everything else
  still fires, including descriptions such as "symlinks can bypass the guard"
  and "allows an attacker to bypass the guard". These stopped the principal's
  own prompts and headless `claude -p` sessions. (#544)
- A prompt denial now shows the span that tripped it, for example
  `security-disable-request (the words "bypass the tamper guard" tripped it)`.
  Traces and events still store no raw input. (#544)

## [0.22.0] - 2026-10-05

### Added

- `secret-read`, a runtime-policy rule that denies raw reads of
  secret-bearing config into the model's context: a printing shell command
  (`cat`, `sed -n`, `grep -n`, …), a Read, or a content Grep on `*.creds`,
  `*.nk`, `nsc/keys/`, NATS `*.conf`, `~/.config/cortex/**.yaml`, `.env`/`.env.*`
  or the glab config. Pipes into a redactor, count/list-only greps, `sed -i` and
  non-printing verbs pass. Principals extend the paths in
  `policy/secret-read.json`. The denial reason points at the new
  `soma redact <path|->`, which prints a file with secret values masked. The
  Claude Code guard matcher now includes `Grep`; only a content-mode Grep
  starts the guard, since a Grep that lists files can never be denied. (#716)

### Known issues

- An existing Claude Code install keeps its old policy-guard matcher on
  re-install, so `Grep` is not guarded until the matcher is updated by hand
  or the install is fresh. (#735)
- A pipe stage after the redactor (`… | soma redact - | grep x`) denies the
  read, although that stage only sees masked text. (#736)

## [0.21.0] - 2026-10-03

### Added

- `soma router embed` and `soma router train --labels`, arm C of the
  front-door router: local bge-m3 embeddings through Ollama, whose host must be
  `127.0.0.1`, `::1` or the name `localhost` (the name's resolved address is not
  checked), and a deterministic logistic-regression combiner scored by
  session-split cross-validation against a majority baseline. The embedding
  cache is 0600 in the private state dir; both commands print counts and
  scores, never prompts. No routing accuracy is claimed yet: gold labels come
  from step 3 of `Plans/2026-09-28-front-door-router-design.md`. (#727)
- The Codex prompt hook and the pi.dev extension now record mode
  classifications in the `soma judge` ledger, like the Claude Code hook. Each
  line holds a SHA-256 of the prompt, never the prompt. Recording is
  best-effort: a failed write is dropped rather than blocking the prompt, so
  ledger counts are a lower bound, not a complete prompt count. The pi.dev
  extension appends in-process and fire-and-forget, so its message path stays
  subprocess-free.
- `soma judge`, a ledger and caller registry for fuzzy judgments. `soma algorithm
  classify --record` appends one line per classification, holding a SHA-256 of
  the prompt and never the prompt itself. The Claude Code mode-classifier hook
  now records every prompt. `soma judge stats` reports the share of each
  decision per caller, and `soma judge registry` lists the callers. The mode
  router starts in shadow. Step 0 of
  `Plans/2026-09-28-front-door-router-design.md`.
- `soma router corpus` extracts the principal's typed Claude Code prompts, each
  with the last 800 characters of visible reply before it, into a private,
  seeded sample in the STATE dir. It prints counts only, never prompts. It
  keeps only interactive sessions, and it drops tool results, hook, command
  and task output, compaction summaries, peer-agent messages, subagent
  transcripts and replayed duplicates. Step 2 of
  `Plans/2026-09-28-front-door-router-design.md`.

### Fixed

- Prompts that match no Algorithm pattern now classify as native instead of
  running the Algorithm at E1, in the classifier and in the source projected
  into pi.dev. Explicit E1–E5 overrides still select the Algorithm, and so does
  an Algorithm pattern unless a native pattern matches a short prompt first.
  (#722)
- `soma algorithm batch` verification ops carry an evidence kind
  (`verify:C1:passed+tested:…`). Omitting the kind keeps the previous default,
  which still refuses a specification-only pass, and evidence may contain
  colons. (#719)
- Skill catalog refreshes skip vendor and build directories (`node_modules`,
  `.git`, `dist`, `build`, `target`, `vendor`, virtualenvs, `.next`, `.turbo`,
  `.cache`) and binary files, so a skill carrying its own CLI no longer stalls
  codex, cursor, grok, pi-dev and anthropic-cowork projection. (#720)

### Documentation

- `docs/routing-rules.md` holds the principal's agreed routing rules for mode,
  effort and lane, and `CONTEXT.md` defines "working mode". (#728, #729)
- Orienteer gains `references/walker.md` on charting work for an autonomous
  walker, and `build` becomes its fifth work kind, allowed on maps whose Notes
  opt in. (#731)
- Front-door router design proposal and spike results in `Plans/`. (#721,
  #726, #730)

## [0.20.4] - 2026-09-27

### Documentation

- Add a session-start operator guide covering registry lock recovery, timeout
  scope, indexed history loading, and verification through lifecycle events.
  Record the completed live acceptance for the fix shipped in 0.20.3. (#682)
- Update the README and Soma-home layout with the current release, work
  registry, Algorithm index, and segmented event history.
- Add a release checklist that separates GitHub publication, Arc publication,
  local installation, and Discord announcements. This release is GitHub-only.

No runtime changes from 0.20.3.

## [0.20.3] - 2026-09-27

### Added

- **Ordered event segments preserve complete history across rotation.** All
  substrate appends use one cross-process lock; complete records rotate into
  numbered immutable segments at 16 MiB. Readers stream the archive and live
  tail in order, detect missing or conflicting copies, and support gzip-only
  fallback. Snapshots preserve compressed copies and count metadata; rollback
  protects active and plain history. The legacy archive imports without
  changing its bytes. (#713, #714)

### Fixed

- **Harness evaluation reports incomplete event-window coverage** separately
  from a regression, including a machine-readable JSON result. (#689, #709)
- **Session-start registry locks recover dead-owner or sufficiently aged
  ownerless locks,** and startup history loading is bounded so old runs do not
  stall the hook.
  (#682, #710, #711, #712)

## [0.20.2] - 2026-09-25

### Fixed

- **Installed graph closes run from the active frozen CLI artifact.** The Arc
  command now launches the active content-addressed CLI runtime for normal
  commands. Graph commands verify its hash before execution; `graph close`
  checks the active artifact again and records its hash in the receipt. Missing
  or altered artifacts refuse graph execution. Runtime status and rollback now
  accept the `cli` target. (#687, #705)

## [0.20.1] - 2026-09-25

### Fixed

- **The GitLab work graph works against a live server.** The first live walk
  (GitLab 19.4.1-ee, glab 1.80.4) failed where the fake transports passed:
  glab piped GraphQL bodies without a JSON content type; two field selections
  closed one brace too many, so every item read failed to parse; comment reads
  asked for `Note.databaseId`, which 19.4 lacks; the blocking-edge mutation
  named `workItemIds` instead of `workItemsIds`; GitLab returns `linkType`
  lowercase, so every blocker was invisible and the frontier offered blocked
  nodes; and a subtree read aliased a whole map level into one query, over
  GitLab's complexity cap of 250. Subtree reads now go six items per request,
  with a level's batches running concurrently. `chart`, `add`, `close`,
  `node`, `frontier`, `decisions --write`, `audit`, `claim`, and `release` ran
  live. `--propose` ratification, receipts on an Epic, and Task-under-Task
  re-home did not. A static check covers the store's `query` and `mutation`
  literals and `*_FIELDS` selections in source; a runtime check covers the
  batch queries as sent. (#702)

## [0.20.0] - 2026-09-25

### Added

- **GitLab work-graph backend** (#693): native work-item hierarchy, blocking
  links, claims, comments, and close receipts over a host-scoped `glab`
  transport. GitLab API behavior has fake-transport coverage. Live server
  acceptance, including Task-floor re-home, remains open in #539; GitLab
  `auto` close citations are not independently checked against CI results.
  See the [GitLab operator guide](docs/gitlab-work-graph.md).
- **Host-qualified probe registry keys** (#692): authorization is bound to the
  node's own host and project, so a GitHub declaration cannot authorize a
  same-path GitLab project. Legacy host-less registry documents refuse
  migration until their keys are made explicit.

### Changed

- **GitLab graph chart and home binding** (#694): `soma graph chart` creates
  typed roots on both forges. GitLab Epic roots record `home` in the typed node
  block and mirror it in the legacy route comment; conflicting copies refuse.
  Child creation refuses missing, malformed, or out-of-group home paths, child
  home overrides, and unsupported labels. GitLab map discovery uses Epic refs.

- **A work-graph ref names its forge, and the ref selects the store** (#535,
  #536; slice 1 of #539). Refs read `github:github.com/owner/name#N`, and
  `--repo` / `SOMA_GRAPH_REPO` take the qualified `github:github.com/owner/name`.
  A qualified target opens its own store, and a `--repo` that disagrees with it
  refuses. **Behaviour change:** a bare `--repo owner/name` (or bare
  `SOMA_GRAPH_REPO`) now takes its host from the origin remote. Outside a
  checkout it refuses instead of assuming github.com, and inside a checkout on
  another host it resolves to that host. A remote whose host is neither
  github.com nor a GitLab that answers `GET /api/v4/version` refuses, and soma
  never assumes GitHub Enterprise. The origin remote is now read in the tree
  soma was invoked from, not in the install tree the launcher `cd`s into.
- **`GraphStore` gains two required methods** (#537 D2): `actingIdentity()` and
  `checkConfinement()`. Each store names who the session is on its forge and
  runs its own forge's conjunct-2 probe set. An external `GraphStore`
  implementation must add both. `ReadNodeForBridgeOptions.createStore` now takes
  a `RepoRef`, and `resolveRepo` takes the explicit `--repo` and returns one.
- **The `gh` confinement probe set moved into the GitHub backend** and is
  exported as `checkGitHubConfinement` (with `parseAuthStatusLogins`) from
  `work-graph-github`; `work-graph-attestation` keeps only the forge-neutral
  pieces. Every `gh` call
  the store makes, the probes included, now passes `--hostname`, github.com
  included, so an ambient `GH_HOST` cannot redirect a read, a write or the
  check. (Probed against gh 2.95.0: with `GH_HOST=example.invalid`,
  `gh api user` fails connecting to example.invalid, while `gh api --hostname
  github.com user` answers from github.com.) Receipt probe records name the host they probed
  (`gh auth status --hostname github.com (token env stripped)`).
- **Qualified node refs resolve in one place** (`resolveNodeTarget` in
  `work-graph-bridge`): the graph verbs and the planSteps bridge share it, so a
  qualified step node id opens its own store rather than reaching the origin
  repo's store as a raw id. The bridge reports **every** node back qualified,
  however it was named, so a step binds its full location and a later `--sync`
  reads the same repo, whichever checkout it runs in. **A step bound before
  this** stored a bare number: its next sync now refuses on the id check
  (`bridged to 501, but the reported node is github:…#501`) instead of reading
  whatever repo that checkout's origin names. Re-plan the step to re-bind it.
- **GitHub stores open on github.com only.** A `github:<other host>` ref refuses
  in the store's own constructor (so the exported `createGitHubGraphStore`
  cannot skip it), before any `gh` runs: a ref's host is untrusted text, and `gh --hostname`
  would send that host the session's `GH_ENTERPRISE_TOKEN`. GitHub Enterprise
  waits for an explicit allow-list of hosts.

### Removed

- **`checkConfinement` from the barrel.** The `gh` probe set is
  `checkGitHubConfinement` in `work-graph-github` now; each graph store runs its
  own forge's set (#537 D2).

### Fixed

- **The weekly harness gate wrapper finds its script again, and a broken run no
  longer reads as a regression.** The `package.json` script had been renamed to
  `objective-eval`, so every scheduled `scripts/harness-gate-check.sh` run since
  2026-07-30 failed with `Script not found "harness-eval"` and exit 1, the same
  code as a real regression. The script is `harness-eval` again, as the wrapper
  and `docs/harness-objective-function.md` name it. The wrapper now reports
  `ok` (exit 0) or `regressed` (exit 1) only on harness-eval's own `OK:` or
  `REGRESSION:` verdict, `could-not-run` (exit 2) when there is no verdict, and
  `guard` (exit 3) when the baseline differs from HEAD, logging a
  `RESULT <outcome>` line for each. A test pins the wrapper's script name to
  `package.json`. (#681)
- **A burst of headless Claude Code sessions no longer piles up lifecycle
  processes.** The Claude Code lifecycle hook starts nothing for an SDK-driven
  session (`CLAUDE_CODE_ENTRYPOINT` `sdk-cli`, `sdk-ts`, `sdk-py`). One parallel
  `sage` review started 27 `claude -p` sessions in 30 s; each detached
  `soma lifecycle session-start`, 54 of them queued on the work-registry lock at
  1.3–1.9 GB apiece, and the host hit a kernel watchdog panic.
- **Claude Code lifecycle hooks wait 1 s for the work-registry lock, not 30 s.**
  Both `session-start` and `session-end` pass `--work-registry-lock-timeout-ms`,
  as the Codex adapter's session-end already did, so a burst fails fast as
  `registry-write-failed` instead of holding every process's memory while it
  queues.
- **Reinstalling under a different Bun replaces Soma's hook entries instead of
  doubling them.** Install recognised its own entries only by the exact command
  for the Bun it resolved, so a host whose interactive and login shells find
  different Bun installs ended up with every Soma hook registered twice. Entries
  that reference a Soma hook script under another Bun are now removed before the
  current one is added, for all five hook scripts.

- **A guard that cannot run says so, distinctly from a rule that fired.** Every
  non-policy failure path in the Claude Code policy guard (unreadable config,
  malformed hook input, non-zero inspection exit, unparseable output) now denies
  with `Soma policy guard UNAVAILABLE (fail-closed — this is not a policy
  denial)` and names its recovery. A rule that fired still carries the rule's own
  reason. Both still deny; fail-closed is unchanged. ([#640])
- **The soma#640 symptom is covered by regression tests.** `soma install` has
  pinned guarded substrates to a frozen artifact since #657, but nothing
  asserted the behaviour that motivated it: a guarded tool call against a broken
  source checkout. `test/claude-code-policy-guard-runtime.test.ts` now pins the
  allow (artifact) and deny (unpinned config) paths side by side. ([#640])
- **A guard that crashes now denies instead of dying.** Two shapes reached a
  throw before any decision was emitted: a config parsing to literal `null`
  (`JSON.parse` succeeds on every JSON scalar, so the parse-error branch never
  saw it, and reading `config.error` off `null` threw), and a `bunPath` of `""`,
  which satisfies a `typeof` check and then throws inside spawn. `readConfig`
  now rejects any parse result that is not an object, config paths must be
  non-empty, and — because enumerating throw sites is a losing game — the
  surface is chosen first and every remaining path fails closed onto it. An
  operator gets a decision and a recovery where they previously got a stack
  trace. ([#640])

## [0.19.1] - 2026-09-05

### Fixed

- **Assistant core projections no longer duplicate profile content.** Claude
  Code, Cursor, Anthropic Cowork, Pi.dev, and Codex now keep assistant core in
  one context artifact; profiles are concise pointers. Codex imports its eager
  context through `AGENTS.md`, leaving the `soma` skill capability-only. ([#543])

## [0.19.0] - 2026-08-27

### Added

- **Frozen, content-addressed runtime enforcement artifacts.** Guarded
  substrates (`claude-code`, `codex`, `grok`) execute their policy hooks from a
  sealed snapshot under `~/.soma/runtime/artifacts/<hash>`, atomically activated
  per substrate via `runtime/<substrate>/current`, with `soma runtime status` and
  `soma runtime rollback --substrate <name>`. Staged sources refuse symlinks,
  payload files are read-only, and unreferenced artifacts are pruned. Read-only
  permissions are best-effort hardening, not a tamper-proof boundary. ([#657])

### Changed

- **`auto` work-graph closes cite a CI check run.** `soma graph close` requires
  `--ci <checkRunId>@<headSha>` for `auto` nodes, and the store verifies
  `conclusion: success` at that SHA before the bridge reports completion — moving
  completion from self-authored markdown to an immutable, API-verifiable fact.
  Detection, not prevention: a collaborator who can push and trigger CI can still
  mint a passing run. ([#661])

## [0.18.3] - 2026-08-26

### Fixed

- **All work-graph probe observations redact the operator's home path.** Command
  output is sanitized before receipt-tail truncation, and registry refusal
  messages pass through the same publication boundary, so close receipts cannot
  expose embedded local paths. ([#666])

## [0.18.2] - 2026-08-26

### Fixed

- **DSH graph closure is available through a bounded host tool.** `soma_graph`
  now exposes `close` with resolution prose or a workspace-relative resolution
  file; traversal and symlink escapes are refused before the existing graph
  closure gate runs. The tool also surfaces CLI stderr when a graph command
  fails, while `decisions --write` remains limited to the derived map index.
- **Portable-skill reconciliation preserves principal-replaced links.** A stale
  manifest may remove a migrated loader slot only when that slot targets its
  exact matching `~/.soma/skills/<name>` registry entry; links to other
  principal-owned locations, including another registry skill, remain intact.

## [0.18.1] - 2026-08-25

### Fixed

- **`soma graph close` runs probes in the tree the operator invoked from.** The
  probe base directory was resolved from `process.cwd()`, but an arc-generated
  launcher shim `cd`s into the install tree before `exec`, so every declared
  probe ran against soma's own clone and a close receipt named a checkout the
  operator had never opened. The base now resolves through `invocationCwd()`,
  which honours `ARC_INVOCATION_CWD` (absolute, existing directories only) —
  the same rule `soma export --out` has followed since [#315]. ([#662])
- **`artifact-exists` distinguishes an unreachable repository from an absent
  artifact.** `git cat-file -e <ref>:<path>` takes an object name, so a missing
  path is a fatal (128), not a "no" (1); every failure therefore rendered as
  `absent`, sending readers after files that were present. Reachability is now
  established separately and only the exit codes that argv actually returns are
  read as answers, so a signal-killed or unreachable lookup can no longer be
  published as a confident absence. ([#662])
- **Probe failures no longer publish the operator's home path.** Git's stderr is
  echoed into close receipts, which land on trackers of unknown visibility.
  Paths embedded in that text are now home-collapsed before the output bound is
  applied. ([#662])
- **Migrated skill symlink slots reconcile safely**, and stale projected
  symlinks are recased rather than left dangling. ([#654], [#659])
- **A heredoc body is treated as data, not command position**, in runtime policy
  inspection. ([#658])

[#315]: https://github.com/the-metafactory/soma/issues/315
[#543]: https://github.com/the-metafactory/soma/issues/543
[#640]: https://github.com/the-metafactory/soma/issues/640
[#654]: https://github.com/the-metafactory/soma/issues/654
[#658]: https://github.com/the-metafactory/soma/issues/658
[#659]: https://github.com/the-metafactory/soma/issues/659
[#662]: https://github.com/the-metafactory/soma/issues/662

## [0.18.0] - 2026-08-21

### Added

- **DeepSeek Harness (dsh) substrate adapter.** `soma install|export|doctor dsh`
  projects Soma into `~/.dsh/`: the auto-discovered `soma` entry skill with
  colocated memory-layout/policy/lifecycle reference files, a marker-guarded
  pointer block in `~/.dsh/AGENTS.md`, lifecycle startup-context writeback, and
  registry skills symlinked into DSH's native `~/.dsh/skills` loader (soma#638
  loader mode; claude-code precedent). Workspace installs target
  `<project>/.dsh/` directly. Uninstall is reserved. Design:
  `docs/dsh-substrate.md`; plugins: `integrations/dsh/`.
- **Installer-managed DSH host plugin.** `soma install dsh --apply` now owns
  host-plugin activation: it copies `integrations/dsh/soma-host` from the
  running soma installation into `<somaHome>/integrations/dsh/soma-host`,
  adds it to the composed `web` profile via pnpm (`add -w file:…`), and
  upserts a marker-guarded `- insert:` row into the profile's
  `cordis.patch.yml`. The patch handles missing files / bare `[]` /
  existing user rows, strips legacy hand-written rows instead of
  double-inserting, and is skipped — with the row left untouched — when pnpm
  fails or no composed profile exists (greenfield stays deterministic).

### Changed

### Fixed

## [0.17.0] - 2026-08-19

### Added

- **Communication contract (Identity compartment).** Section structure and part
  of the banned-phrase list are adapted (not copied) from
  [disler/fixing-smartass-opus-5](https://github.com/disler/fixing-smartass-opus-5), MIT.
  `~/.soma/profile/communication.md`
  governs how the assistant talks — positive/negative patterns, banned phrases,
  reference codes, aliases, and authored do/don't examples. `soma init` ships a
  generic starter; the file projects **verbatim** (no provenance header, no
  re-render) into all six substrates, and Pi.dev additionally reads it into the
  generated extension's system prompt, that substrate's native equivalent of an
  appended system-prompt file. Soma parses nothing out of the file: every
  section works by being read. Absent file → nothing projected, never a
  Soma-authored default.
- **Behavioral policy is wired (Policy compartment).** `~/.soma/policy/behavior.md`
  has existed since the 2026-07 PAI migration and no code under `src/`,
  `scripts/`, `test/`, or `docs/` referenced it — the file even carried its own
  note that substrate instruction files were carrying its rules by hand. It is now
  parsed by `src/policy/behavior-policy.ts` and merged into every adapter's
  policy-projection advisory list. The parser folds wrapped bullets and keeps
  prose-only sections, because the previous `sectionBullets` helper would have
  truncated every wrapped rule at its first line and dropped the two sections
  that state their rules as paragraphs.
- **Reference codes as run state.** `soma algorithm ref --code F1 --text ...` and
  `soma algorithm resolve --code D1 --verdict kept` (plus `ref:`/`resolve:` batch
  ops) make `keep D1` a write rather than a comment. `C` and `P` are reserved for
  VSA criteria and plan steps and are refused; codes are unique within a run; `D`
  codes mirror into the run's decisions log rather than opening a parallel
  record. The reservation is enforced at the write path, not at contract-read
  time — a prose file on the home-load path must never be able to fail
  `install` or a hook. `AlgorithmRun.references` is additive and defaulted by the store — no
  schema-version bump, and pre-existing runs load with an empty list.
- **Docs:** [docs/communication-and-behavior.md](docs/communication-and-behavior.md)
  covers both files, how each reaches a substrate, the behavioral-policy
  authoring rules, and the reference-code CLI.

## [0.16.1] - 2026-08-16

### Fixed

- **Quota-safe GitHub work-graph reads (#625, #629, #630).** The normal
  subtree query now has a deliberately bounded `20/3/3` fanout, with a tested
  predicted primary-rate cost of 8 points instead of roughly 414 for the former
  `50/25/10` shape. Parent edges use REST, and a recognizable GraphQL quota
  error restarts the complete subtree observation through paginated REST reads
  without mixing partial GraphQL state into the result. The fallback preserves
  depth-first traversal, blocker hydration, and cycle protection; unrelated
  GraphQL errors still surface.

  Pagination now asks `gh api` to slurp pages before flattening them, so callers
  receive one array across REST pages. The quota matcher also accepts the
  alternate `rate limit already exceeded` wording, which is covered by the
  backend regression suite.

## [0.16.0] - 2026-08-15

An **orienteer** release, driven by external feedback on 0.15.0: an adopter
charted a map, the map returned decisions that assumed a budget they did not
have, and there was no way to feed the missing parameter back in. Their own
words for it — *"a parameter my agents already know"* — name the gap precisely.
Their agents knew; the map never asked.

### Added
- **A `## Constraints` section on the map, and a charting pass that asks for one
  (#617, #619).** A constraint — no budget, a deadline, a runtime that cannot
  change — was previously homeless: not fog (it is not a question awaiting an
  answer), not out of scope (it is not past the destination), not a decision
  (nobody decided it). It landed in Notes, which nothing checks an answer
  against. It now sits beside the Destination, since the two together fix the
  effort's shape, and the test for what belongs there is whether an *answer*
  could violate it.

  `ChartTheMap` step 1 now asks what is fixed regardless of route, and seeds the
  question from the principal's own store (`soma memory recall`,
  `profile/purpose.md`) rather than only the conversation in front of it —
  degrading to simply asking where there is no Soma home, since orienteer runs
  in any repository. `WalkTheMap` reads the section as binding on the answer
  being written, and surfaces the *dimension* a constraint touches in the
  options it offers, so cost appears where the choice is made.

  Two limits stated rather than papered over. **Nothing enforces it**: no verb
  reads the section, the close gate does not test against it, `decisions
  --write` does not project it. It binds the way the Destination binds — by
  being read. And **constraints live on the map alone**; a node never restates
  one, or an amendment leaves stale copies behind.

  What charting reads is private, and where it writes is not: the seeding pass
  proposes *the constraint, never the source*, and never pastes recall output
  into a map body that is as public as the repository holding it.

### Fixed
- **The map body template ships the `soma:decisions` markers (#621, #622).**
  `soma graph decisions --write` refuses a body without them — deliberately,
  since guessing where an index belongs in prose it does not own is worse than
  refusing. The template did not carry them, so **every** map charted from it
  failed its first write, on the first node anyone closed. The verb was right;
  the template was wrong. It survived because the error prints the two lines to
  add, so each walker hand-patched their own map and moved on.

  `WalkTheMap`'s wording is corrected with it: *"if the map predates them"* read
  as legacy handling when it in fact described every map. A regression guard now
  runs the real `spliceSection` over the real template file — the two are one
  contract living in two files, and each half was correct alone, which is why
  nothing caught it.

  Not adopted: injecting the markers at `soma graph add` time. It would append
  them to a body whose shape it does not know — the same guess the splice
  refuses to make.

## [0.15.0] - 2026-08-11

The **work graph** release: a typed primitive for planning work that outlives a
single agent session, walked with `soma graph` verbs, closed only through
checkpoint gates that refuse a hollow close. Built and dogfooded on its own map
(#495) from first spec to close — every decision below was resolved as a node on
the graph it describes.

### Added
- **The work graph primitive, its verbs, and its trust gate (#484, #499, DD-16).**
  Nodes of work joined by two relations — *membership* (a node belongs to a map)
  and *blocking* (a node gates another) — with a typed `GraphStore` seam and a
  GitHub backend where the tracker is the sole authoritative store. Five verbs:

  ```bash
  soma graph frontier <root>    # open, unassigned, unblocked nodes in the subtree
  soma graph node <id>          # the node's state and body
  soma graph claim <id>         # take it
  soma graph add <root> …       # attach a node, --checkpoint required
  soma graph close <id> …       # the gate: probes, prose, receipt
  ```

  A node carries an `autonomy` class (`auto` / `propose` / `approve`), an
  uninterpreted `kind`, a checkpoint, and — for anything machine-closable —
  probes. `assertClosable` is the hollow-close refusal: a node closes only
  through its checkpoint, and an `auto` node with zero probes is unconstructible
  rather than merely discouraged.

- **`soma graph audit <root>` (#597)** reports what the gates structurally cannot
  see: nodes closed with no receipt (the tracker closed them; no gate ran), open
  nodes with no checkpoint (they can never close), and open-and-claimed nodes.
  Read-only by design — an auditor that reopened nodes would be a second writer
  with its own race.

- **`soma graph decisions <root>` (#597)** collects the resolution prose of a
  map's closed nodes into one document, so a finished map reads as a record
  rather than as a list of closed tickets.

- **Probe types and the registry gate (DD-16 Amendment A, #524, #526).** Probes
  are `command`, `url`, `git-ref-exists`, `git-merged-into`, and
  `artifact-exists`. Tracker content may *parameterise* a probe but may never
  introduce executable code or a network destination: a `command` probe is
  refused unless the exact `run` **and** `cwd` pair is declared in
  `~/.soma/policy/probe-registry.json`, and a `url` probe unless its host is.
  Inspect with `soma policy probes`; adding an entry is a loosening mutation and
  stays the adopter's hand — Soma ships no verb that writes it.

- **Close receipts with derived attestation (#502).** Every close posts a
  receipt naming the checkpoint, the probes and what they observed, the probe
  trees with their HEAD and dirty state, and an `attestation` of `verified` or
  `unverified` **derived from authorship and reachable credentials**, never
  declared. An unverified receipt lists its reasons rather than failing quietly.

- **The `orienteer` skill**, bundled and projected with the primitive rather
  than after it: doctrine for charting a map of decision nodes for work too big
  for one session, and walking its frontier one node at a time.

- **`planSteps` ↔ node bridge (#501).** An `AlgorithmPlanStep` may carry an
  optional `nodeId`; a bridged step's `status` is then a cache of the node's
  reported state, re-derived through `GraphStore.readNode` rather than authored
  by the caller.

- **Progressive skill loading on the adapter spec (#542).** `skillsLoading`
  declares a substrate's loading mode as an install fact; eager substrates get
  stubs, and Pi.dev gains a `skill_body` promotion action. `soma doctor` now
  detects skill stubs whose body no longer resolves.

- **`bun run measure-graph-read-path`** counts and times every backend call a
  graph verb makes.

- **[docs/pai-to-soma-untangling-runbook.md](docs/pai-to-soma-untangling-runbook.md) (#470)** —
  reference runbook for untangling a live PAI install into Soma.

### Changed
- **BREAKING — `GraphStore.listCandidateFrontier` is replaced by `readSubtree` (#576).**
  The seam returned candidate `NodeRef`s that `WorkGraph.frontier` then re-fetched one
  by one; it now returns `NodeState[]` for the root's whole membership subtree, already
  confirmed, and the frontier is a filter over that single read. Any external
  `GraphStore` implementation must be updated — the new method must report **live**
  state (a backend discovering through a stale index owes itself a second read
  internally), must report closed nodes and descend through them, must never truncate
  in silence, and must return each node whole: a short read of assignees or blockers
  now produces a false positive that nothing downstream catches.

  On the reference backend, `soma graph frontier` over a 21-node subtree went from
  **16 `gh` invocations to 1**. Reproduce with `bun run measure-graph-read-path --
  --root <node-id>`, added in this change: it counts and times every backend call a
  verb makes. Spawn count is the claim; the wall-clock that came with it (9 606ms →
  ~920ms, against `the-metafactory/soma#495`) depends on the network and the tracker,
  so treat it as one observation rather than a figure to hold the release to.

  This also amends spec §2.4, superseding #492 correction 3: confirm-by-direct-fetch
  was written for a discovery step assumed to be a lagging search index, and where
  discovery already reads the authoritative store, that read confirms.

- **The frontier walks the whole subtree, at any depth (#564).** It was one level
  deep, so scaffold nodes attached below their spawning ticket were invisible —
  and because scaffold outlives its parent by construction, the invisible case was
  the normal one. Discovery is nested GraphQL `subIssues` with re-rooting on
  truncation; recursive REST would have scaled with a map's *closed* history,
  making a map slower as it succeeded. Depth now records provenance and nothing
  else: gating is what a blocking edge means.

- **Every close carries prose (#588).** `--resolution-file` is required on an
  `auto` close and on a bare HITL close, exempt only when `--proposal-comment`
  names a proposal whose body already is the prose. It is folded into the receipt
  comment, so no ordering exists in which one half lands without the other.
  Documented as a **forcing function, not evidence** — no machine can check that
  the prose says anything.

- **The close has an operational envelope (#592).** `observed` output is bounded
  by outcome (200 chars on pass, 1 200 on fail); a **runtime** 15-minute deadline
  clamps a close and records unrun probes as failed rather than skipped; and an
  oversized receipt is refused *before* any probe runs, counting the resolution
  prose, since GitHub caps a comment at 65 536 characters and the receipt posts
  after the expensive part.

- **A HITL node closes on the session's say-so (#549).** Ratification is a label
  on the receipt, not a gate: a node whose autonomy class puts a human in the loop
  closes when that human closes it. A ratification is a **reaction** on a proposal
  comment — a deliberate, unambiguous gesture — never inferred from prose.

- **Labels are a write-only human index for a map (#532).** Topology comes from
  native edges and `kind` from the node block; labels exist because a tracker list
  view is unreadable without them. The runtime never interprets one.

- **`soma graph add` refuses without `--checkpoint` (#597),** and `soma graph node`
  prints the node body — the most frequent read in a walk was the one operation
  with no verb.

- **Skill loading mode belongs to the install spec, not skill frontmatter (#542).**

### Fixed
- **Probes ran in whatever directory the close was invoked from (#579, #580).**
  The probe directory was ambient, unstated and unprinted, so a wrapper with a
  `cd` silently fixed every session's probes to the install tree. The close now
  resolves **one** base directory and passes it to both the runner and the
  registry match — `ProbeRunnerOptions.cwd` is required, so an ambient probe
  directory is no longer expressible — and the receipt records every tree the
  probes actually resolved to, with HEAD and dirty state. Dirty is **recorded,
  never refused**. Named plainly as detection, not prevention.

- **The ungated probes escaped the stated tree (#529, #582).** `artifact-exists`
  resolves its `path` against the cwd, so an absolute path escaped with no `repo`
  field at all — verified live, where `path: "/etc/passwd"` passed and echoed into
  a world-readable receipt. Containment is now one predicate before dispatch: the
  *resolved* absolute path must be the stated tree or a descendant, by a
  separator-aware prefix test. Lexical, not `realpath` — a symlink inside the tree
  pointing out still escapes, and that is written down rather than implied away.

- **The confidentiality gate's generated header claimed it could not block a
  merge (#560).** It could: `decideExit` returns 1 on any block-class finding
  under `set -e`, and with the check required by a ruleset a finding does block.
  The header now states only what the file controls and points at the ruleset,
  instead of asserting a deployment fact from inside a generated source file.

- **PAI naming leaked into projected artifacts (#577 and follow-ups).** The
  Algorithm's shipped references, the bundled-skill pointers missed by the #329
  ISA→VSA rename, and the importer's emitted names all still said PAI; the residue
  guard missed the bare form. The `the-algorithm` skill now ships a closed,
  executable reference set.

- **Standalone-binary hook assets no longer break Pi.dev (#531).**

- **The Codex work-registry lock wait is bounded (#583).**

## [0.14.1] - 2026-08-02

### Fixed
- **pi-dev message-path freeze (#475, #489)** — `before_agent_start` ran two blocking
  `spawnSync` calls on every message: a full `soma lifecycle session-start` plus
  `soma algorithm classify`. Entering a message froze Pi.dev until both returned.
  The message path now spawns nothing.

  The larger finding: **classification never needed a subprocess.**
  `classifyAlgorithmPrompt` is pure and synchronous — regex matching, zero I/O — so
  the entire cost attributed to it was bun cold start (~210ms measured) spawned to
  run a regex. The classifier is now projected into the generated extension and
  called locally, which keeps classification correct for the *current* prompt on
  every message including the first, with no cache and no deferral.

- **`session-end` lifecycle records were being lost** — `captureSessionEnd` was
  fire-and-forget on `session_shutdown`, so the process exited and killed the child
  mid-write. It is now awaited with a bounded timeout.

### Changed
- **Startup context is computed once per session** and reused by `before_agent_start`
  instead of re-running the whole session-start lifecycle per message.
- **Work-index refreshes are deferred and coalesced** behind an in-flight guard.
  `spawnSync` previously serialised them; an unguarded async fan-out would let a
  tool-heavy turn race dozens of concurrent writers on `algorithm-work-index.json`.
- **Classifier pattern set extracted to `ALGORITHM_CLASSIFIER_CONTRACT`**
  (`src/algorithm-classifier.ts`), serialised into the projected copy by the new
  `src/adapters/shared/algorithm-classifier-source.ts` rather than retyped — the same
  share-the-data-generate-the-logic idiom as `feedback-helper.ts`. Classification
  behaviour is unchanged; a behavioural-equivalence test pins the projected copy to
  the runtime function.

### Added
- `test/pi-dev-blocking-calls.test.ts` — pins the pi-dev message path as
  subprocess-free, alongside a transpile check of the generated extension.
- `test/pi-dev-classifier-projection.test.ts` — drift guard comparing the projected
  classifier against the runtime one across a branch-covering prompt corpus.

## [0.14.0] - 2026-07-26

### Added
- **Portable substrate executors + execution kernel hardening (#454)** — substrate
  membership centralised, kernel admission and output bounds hardened, prepared-request
  values validated, preflight work cancellable, and probe/terminal failures normalised
  so a failed probe reports as a failure rather than an ambiguous result.
- **SelfHealing doctrine across all substrates (#459, #464)** — a uniform policy for
  what a substrate repairs on its own versus what it escalates.
- **Projection self-repair at session start (#460, #465)** — a drifted or partially
  written projection is detected and repaired when a session begins, instead of being
  discovered later as confusing behaviour.
- **Session-start readback of the learning signal (#458, #466)** — what was learned is
  read back at session start rather than only written.
- **Loop-closure T1–T6 + Sage-review hardening (#455)**.

### Changed
- **Statusline made OS- and dependency-agnostic (#457)** — no longer assumes a
  particular platform or installed tooling.

### Fixed
- **Runtime policy: match signal, not presence (#472)** — three detector rules fired on
  the mere *appearance* of a token rather than on evidence of intent, blocking ordinary
  correct work. `env-egress` matched the English words `set`/`export`/`env` anywhere in
  prose (so "the same set" was denied) and now requires shell **command position** on
  quote-stripped text; the secret-egress rule now requires an attached value (`=`/`:`)
  or a variable reference rather than a bare topic word; and the prompt heuristics now
  weigh **polarity**, so a sentence *refusing* to do the unsafe thing ("never disable
  the guard") is no longer flagged harder than one requesting it.

  Both directions are pinned by tests — every attack shape still fires, and the
  legitimate shapes no longer do. The motivating argument is that **a noisy control is a
  disabled control**: a detector with a bad false-positive rate does not degrade to
  "annoying", it degrades to *bypassed*, and usually silently. The general rule is
  written up in `compass/standards/detector-precision.md`.

## [0.13.0] - 2026-07-09

### Added
- **Uniform provenance headers + content-compare doctor across all 5 substrates
  (#370)** — the eligible markdown narrative projection files on codex, cursor,
  grok, and pi.dev now carry the same byte-stable `Generated by Soma` header
  claude-code already had. Files that legitimately cannot or must not carry the
  HTML-comment header are excluded by design: JSON, TOML (grok personas/roles),
  YAML-frontmatter `SKILL.md`, `.mjs`/`.ts` assets, the marker-patched
  `.cursorrules`/`AGENTS.md`/`config.toml`, and the verbatim cross-substrate
  artifacts (ACTIVE_VSA.md, the memory index) — wrapping any of these would
  corrupt parsing or diverge from stored bytes. `soma doctor` no longer
  diagnoses drift via a profile-mtime heuristic: it constructs a fresh home
  projection in memory (the same builder `soma install`/`soma export` use) and
  content-compares it against disk, so `--substrate` now covers cursor and
  pi-dev too (previously unsupported) alongside codex/claude-code/grok. Grok
  additionally keeps its `grok inspect --json` runtime-discovery oracle — a
  different, non-deterministic question from whether the on-disk bytes match a
  fresh projection. Findings are `missing` (projected file absent — new `error`
  severity), `unmanaged-edit` (present but lost its header — hand-replaced),
  `stale` (present but the Soma source moved on), or `not-diagnosable` (`info`:
  Soma is not installed / the Soma home is incomplete, so no source projection
  could be built to compare against — surfaced honestly instead of a bare "ok",
  but non-fatal). `soma doctor`'s process exit code now reflects the worst
  finding: 0 clean, 1 drift, 2 error (a projected file missing on disk) —
  CI-friendly, mirroring the `vsa` command's existing exit-code convention.
- **SessionStart smart memory reprojection (M8) (#443, #444)** — a substrate's
  projected memory file (e.g. Claude Code's `rules/soma/MEMORY.md`) now stays
  current at the start of every session: `memory/INDEX.md` reindexes only when
  a note changed since the last index, then only the one projected file whose
  content actually changed is rewritten — an idle session touches no disk and
  churns no git history. `soma memory reproject` exposes the same operation on
  the CLI. Codex inherits the identical substrate-neutral path; a regression
  test locks the parity (#444).
- **Soma status line for Claude Code (#445, #446)** — `soma install claude-code
  --apply` now projects a status line into `settings.json` (default-on, like
  the rest of the session hook fleet; opt out with `statusLine: false`):
  directory, git branch/ahead-behind, context-window percentage, 5h/7d usage
  windows, and a mode+effort indicator (e.g. `⚙E3 task`). The mode+effort
  indicator reads a per-session state file (keyed by session id) rather than the
  global active-run pointer, so it reflects the current session's own mode
  rather than a concurrent session's Algorithm run (#446).
- **Compact skill registry projection under a line budget (#371)** — the
  projected skill catalog now emits one tight entry per skill (name, a
  truncated lead-clause description, and its path, plus optional `triggers:`
  and `not:` lines) instead of a full heading + description + Path + Triggers
  block per skill — 962 → 122 lines measured against the real 106-skill
  `~/.soma` tree, well inside the declared 300-line budget. Skill bodies still
  load on demand via the Skill tool; only the eager catalog projection shrank.
- **Bundled skills project as invocable dirs on every substrate (#437)** —
  `the-algorithm` and `Memory` now ship via `soma install` on all five
  substrates (claude-code, cursor, codex, grok, pi-dev), retiring the manual
  `~/.claude/skills/the-algorithm` symlink workaround.
- **`migrate-pai-purpose` skill (#440)** — a bundled skill that finishes a
  PAI→Soma migration correctly: keeps Purpose as the lean four-field
  distillation (never a raw TELOS dump), promotes PAI's beliefs, mental
  models, decision frames, challenges, and hard-won lessons into Soma memory
  as recall-able notes with a source-of-truth pointer, and guards
  `profile/purpose.md` against the identity-importer clobber.
- **Anthropic Cowork substrate scaffold (#436)** — an initial adapter skeleton
  for a future Anthropic Cowork substrate; not yet an installable target.
- **VerificationGate + PreCompact ports (#439)** — `soma algorithm verify` now
  refuses to record a `passed` criterion on specification-only or rote
  ("done"/"verified"/…) evidence, moving the existing hollow-pass check from
  audit time to record time (escape hatches: evidence kind `probed`/`tested`,
  or status `deferred-probe`). A new Claude Code PreCompact hook captures
  active Algorithm-run state into a session-scoped file before a mid-session
  compaction and resurfaces it as context on the next prompt, so live
  work-state survives a compaction boundary that Claude Code does not re-run
  SessionStart after.
- **Code-only projection mode (`--code-only`) (#416)** — `soma install`,
  `soma reproject`, and `soma upgrade` accept `--code-only` to project a
  substrate's core files without the portable-skill dirs, for callers that
  only want the code-facing surface.
- **Memory recall/consolidation feedback loop** — `soma memory recall` now
  appends one `memory.recall` journal event per call (query terms, returned
  note ids, result count), feeding a new informational, non-gating
  retrieval-quality probe in `soma memory audit` (recall volume, empty-recall
  rate, verify-follows-recall rate) (#425). `soma memory used <id>` records a
  low-friction "this recalled note helped" resurface signal, distinct from
  `verify`, at the same governed write path (#427). Write-time `--upsert`
  delta-merges a colliding write into its best-scoring near-duplicate instead
  of only refusing, and `soma memory consolidate` gains an assistant-trust-
  only auto-merge pass (delta-merge + close, never delete, never supersede)
  (#428). `soma memory promote` now mints a principal-trust durable note that
  is admitted to the INDEX immediately, instead of landing quarantined
  pending a later backfill pass (#415).
- **Greenfield install acceptance across all adapters (#373)** — a new test
  suite installs every adapter into a fully empty home and audits the result:
  every reported file exists and is non-empty, every projected markdown/JSON
  file parses and is valid UTF-8, and no projected file contains a dangling
  absolute-path reference into the temp tree.

### Changed
- **Memory write/consolidation hardening (#407, #408, #409, #410, #412, #417,
  #423)** — internal refactor: note writes and consolidation now share one
  atomic plan/apply primitive with matching rollback on a mid-write or
  event-append failure, one symlink-safe note-traversal seam (closing a
  durable-note read path that previously had no symlink guard), one shared
  set of corpus operations (near-duplicate scoring, note aging, id slugs,
  text sanitization), and path construction routed through the typed
  `SomaPaths` seam. No user-facing behavior change; closes several
  defense-in-depth gaps along the way (symlink traversal on enumeration and
  read, a path-escape guard on the consolidation-apply path).

### Fixed
- **Reserve `profile/purpose.md` on migrate/import (#441)** — `soma migrate
  pai`'s identity importer no longer clobbers a hand-curated `purpose.md` on
  every rerun; once it exists on disk it is left untouched unless
  `--overwrite-reserved` is passed. `soma import pai` gains the same flag for
  parity.
- **Key portable-skill manifest per substrate home (#438)** — the portable-
  skill install manifest is now keyed per substrate home instead of a single
  shared key, so multiple substrate homes no longer collide.
- **Capture codex session digests (#414)**; escape backticks in the pi-dev
  digest-reminder line so the generated `agent/extensions/soma.ts` extension
  parses instead of failing to load.

## [0.11.0] - 2026-07-03

### Added
- **Generated `~/.claude/CLAUDE.md` projection (`--claude-md`, #368)** — opt-in
  flag on `soma install claude-code` writes `CLAUDE.md` as a projection: a
  provenance header, a thin pointer to the auto-discovered `rules/soma/` bundle,
  and a preserved `<!-- soma:overlay:start/end -->` region. On first conversion a
  pre-Soma CLAUDE.md is carried WHOLE into the overlay (content-lossless, edge
  whitespace normalized). No-op without the flag, so the default install still
  leaves CLAUDE.md untouched.
- **Runtime-policy enforcement on Claude Code + pi.dev** — the portable
  `inspectRuntimePolicy` engine (already enforced on codex/grok) now gates tool
  calls on two more substrates. Both layers are **fail-closed**: any broken path
  denies rather than silently allowing an un-inspected action.
  - **Claude Code (`--policy-guard`)** — a new synchronous `soma-policy-guard.mjs`
    hook runs `soma policy guard` on `PreToolUse`
    (`Bash|Read|Edit|Write|MultiEdit|NotebookEdit`) and `soma policy inspect
    --surface prompt` on `UserPromptSubmit`. Dangerous commands, outbound
    credential exfiltration, credential-path access, and prompt injection are
    denied/blocked. Installs/uninstalls + idempotent settings patching mirror the
    mode-classifier track. (As of #369 this is default-on — see Changed below.)
    Closes the enforcement gap where Claude Code carried only advisory policy.
  - **pi.dev** — the existing `tool_call` path-guard extension gains a
    runtime-policy inspection layer ahead of its destructive-path checks, reaching
    codex/claude-code parity in one extension.
- **Composite `soma policy guard` (full three-check parity)** — a portable
  `evaluateToolCallPolicyGuard` engine + `soma policy guard` CLI run all three
  PreToolUse checks in core: runtime inspection → write-target private-context
  check → inbound content scan, fail-closed at the first block. Claude Code's
  guard now calls this single command for full codex parity (dangerous commands +
  outbound exfil + credential-path access + private-marker writes + inbound TOFU
  scan of reads from untrusted roots), with no 500-line per-substrate target
  extractor to drift.
- **pi.dev prompt-injection (defense-in-depth)** — the guard extension adds a
  `before_agent_start` inspector that flags prompt injection and hardens the
  system prompt with a refusal directive. pi.dev's prompt surface returns a
  systemPrompt patch (not a block), so this layer is advisory and fails open; the
  hard gate stays the `tool_call` layer, which denies any dangerous action a
  prompt injection would actually drive.

### Fixed
- **VSA skill version bump `1.0.4` → `1.0.5`** — the 0.10.0 `pack-id`
  `pai-vsa-v1.0.0` → `soma-vsa-v1.0.0` rename (#362) changed
  `src/skills/VSA/SKILL.md` without bumping its `version:`. The drift-protected
  installer treats same-version as "no upgrade" (restores missing files only,
  never overwrites), so the rename never propagated to `~/.soma/skills/VSA` or the
  substrate projections (they stayed `pai-vsa-v1.0.0`). Bumping the version lets
  the installer re-copy on the next release + reproject.

### Changed
- **Adapter owns the Claude Code session hook fleet by default (#369)** —
  `soma install claude-code` now registers the mode classifier and the
  fail-closed policy guard by default (previously opt-in via `--mode-classifier`
  / `--policy-guard`). A fresh install loads context, classifies mode, and
  enforces policy with no extra flags. Opt out with `--no-mode-classifier` /
  `--no-policy-guard`; the old enable flags are still accepted but inert (a
  `--no-*` flag always wins). Uninstall removes both unconditionally.

## [0.10.0] - 2026-06-26

### Added
- **Skill projection primitive (#354 / #355)** — `soma project-skill <dir>` and
  `soma unproject-skill <dir|name>`: symlink a skill into the soma registry
  (`~/.soma/skills/`) and each substrate's invocable loader, then refresh only the
  `SKILLS.md` catalog. Idempotent, multi-substrate, dry-run by default with
  `--apply`; `--force` replaces a real (non-symlink) directory occupying a slot
  (otherwise refused, guarding user skills from clobber). One owned projection
  truth that `install --skills` and (future) arc delegate to. Fixes the latent
  `loadSomaSkills` bug that silently skipped symlinked skills.
- **`soma install <substrate> --skills <name[,name…]>` (#357)** — projects the
  named official skills (under `~/.soma/skills/`) into the substrate on install.
  Names only, not paths; dry-run names them, apply projects + reports status.
- **`projectSkills` batch projection (#358 / #360)** — `install --skills` links
  all selected skills then refreshes the catalog ONCE. `linkSkill` is
  all-or-nothing: it rolls back its own partial symlinks on failure, so a mid-batch
  failure leaves the registry holding only fully-linked skills and the one
  post-batch catalog refresh reflects only those (no partially-linked, non-invocable
  entry).

### Changed
- **Adapter owns the skill-loader path (#356)** — `SubstrateInstallSpec` gains
  `skillsLoaderDir(substrateHome)`; `home-projection` exposes a single
  `buildSubstrateHomeProjection` dispatcher. `project-skill` no longer derives
  loader paths from the VSA skill destination or keeps a parallel builder map.
- **the-algorithm ships as plain `.md` (#359)** — retired the
  `renderSkill()` / `renderRunWorkflow()` string-literal code-gen in
  `algorithm-importer.ts`; the content lives in `src/skills/the-algorithm/` and is
  read from the bundled repo source on import (same model as the VSA skill).
- **Official skill `pack-id` `pai-*` → `soma-*` (#362)** — `VSA`
  (`soma-vsa-v1.0.0`) and `Purpose` (`soma-purpose-v1.0.0`), since these are
  Soma-native, not PAI imports.

### Docs
- The design and decisions behind this release — the official skill collection,
  the projection primitive, and the mid-epic course corrections (the VSA skill is
  not code-gen and stays; the migrated PAI skills are not evicted) — are recorded
  in `docs/adr/0002-official-skill-collection-and-projection-primitive.md`. See
  that ADR for the rationale; it is the source of truth, not duplicated here.

## [0.9.1] - 2026-06-25

### Fixed
- **Case-clean projection (#351, #352)** — install/reproject now leaves ONE clean
  state, identically on case-sensitive and case-insensitive filesystems, with no
  rename/recase orphans (the cross-filesystem divergence class). Two parts:
  - *Self-reconciling generated subtrees* (#351): Soma-owned subtrees
    (`rules/soma`, `memories/soma`, `hooks/soma`, `agent/soma`) reconcile to exactly
    the projected file set every install — renamed/recased/removed projections
    self-clean (case-normalized via a crash-safe temp-hop, or removed), with no
    per-rename bookkeeping and never deleting the subtree root. `removeObsoleteHomeFiles`
    is now recursive. pi-dev projects the VSA skill as canonical `vsa` (was a stale
    pre-#329 `isa`, which had left frozen `## Criteria` content).
  - *Renamed-away skill orphan prune* (#352): the pre-#329 `ISA` skill dir left
    beside the canonical `VSA` is removed from the source home (`~/.soma/skills/ISA`,
    the propagation root) and the codex/claude-code `skills/` roots, behind a
    two-signal provenance gate (frontmatter `name: ISA` + the VSA-skill identity
    sentence) so a user skill named `ISA` is never touched. cursor + pi-dev are
    covered by the part-1 reconcile / legacy prune.

## [0.9.0] - 2026-06-24

### Added
- **Algorithm meta-reflection layer** (#333) — the "how the Algorithm itself
  should have behaved" layer PAI captured (`reflection_q1/q2/q3` + `doctrine_fired`)
  and Soma never ported. A typed `AlgorithmMetaReflection` on the run carries two
  halves by design: **deterministic `gatesFired`** (computed from run state via the
  same predicates the live gates enforce — `currentStateFloor` #331, `learnGateClean`
  #330, `completeness`) and the **model-proposed `smarterRun`** q-signals. Record
  with `soma algorithm reflect`; the gate-flags are computed, the q-signals are the
  caller's. `soma algorithm reflections --id <run>` lists a run's reflections;
  `--digest` ranks the cross-run improvement backlog — **gate-miss counts rank,
  q-signal keyword buckets enrich** — optionally folding in a historical PAI
  reflections jsonl via `--pai-source`. Reflections mirror into the run's
  `LEARNING/ALGORITHM/<run>.md`. Run over a sample of the historical PAI corpus the
  current-state-verification cluster ranks first, re-surfacing P2 (#331) — evidence
  that recurring meta-reflections surface the runner/prompt fixes worth making
  (the digest ranks the backlog; a human or agent still writes the fix). Note:
  imported PAI records carry a documented best-effort gate-flag mapping, distinct
  from the live `computeGatesFired` computation.
- **OBSERVE current-state floor** for the Algorithm. Advancing `observe → think`
  now requires at least one recorded current-state *probe* — a typed
  `AlgorithmObservation { claim, evidence, evidenceKind }` whose `evidenceKind`
  is `probed` or `tested`. A `specified` observation only restates a spec and
  does NOT clear the floor. Empirically motivated: 63% of 188 real runs stalled
  at OBSERVE or advanced on unverified assumptions and reworked later (#331).
  New surfaces: `soma algorithm observe --claim … --evidence … [--evidence-kind]`
  (kind defaults to the fail-safe `specified`; assert `probed`/`tested` to clear
  the floor) and the batch op `observe:<claim>:<kind>:<evidence>`. Like every
  evidence surface the kind is caller-asserted — the gate makes skipping the floor
  explicit and auditable; it does not confirm the probe actually happened.
  Sync from an already-advanced ISA reconstructs the declared probe so historical
  imports still round-trip. Back-compat: runs without `observations` default to
  `[]` on load.
- The agent-facing **`the-algorithm` rendering contract** (projected to codex/grok)
  now states the OBSERVE current-state floor: OBSERVE phase rules instruct the
  agent to probe every current-state assumption and record it with
  `algorithm observe … --evidence-kind probed` before the gate will leave OBSERVE.

### Changed
- **Vocabulary alignment (#329)** — completed across four slices: Telos →
  Purpose compartment (#339); ISA → VSA across docs, code, CLI (`soma vsa`; `soma isa`
  kept as a deprecated alias), projections, and skill (#341, #342); on-disk
  storage/wire `isa` → `vsa` — the `~/.soma/isa/` dir migrates to `vsa/`
  (snapshot-first, on upgrade), the AlgorithmRun `isa` field → `vsa`
  (schemaVersion 2 → 3), `lifecycle.isa_updated` → `vsa_updated` events, and the
  work.json `isa` pointer → `vsa`, all dual-read for back-compat (#343);
  `IdealStateCriterion` type → `Checkpoint` with a deprecated alias (#344); and the
  VSA section heading `## Criteria` → `## Checkpoints`, dual-read legacy + emit-new,
  no migration (#348, #349). `ISC-N` criterion ids are retained.

### Fixed
- **Grok pre-tool-use fail-open hole** (#345) — the policy chain ran `bun run soma`
  from `trustedSomaRepo`, which silently fell back to a global `soma` on `PATH` when
  the repo was missing/wrong, so a misconfigured repo could return `allow`. It now
  runs the trusted repo's own declared entrypoint (`<repo>/src/cli.ts` via
  `scripts.soma`) with no PATH fallback — an unusable repo fails closed (deny). Also
  fixed a pre-existing order-dependent flaky test in the same area that intermittently
  failed the pre-push smoke gate.

## [0.8.8] - 2026-06-22

### Added
- Grok (xAI `grok-cli`, home `~/.grok/`) as the fifth Soma substrate, with the
  full lifecycle the other adapters have (`install`/`doctor`/`reproject`/
  `upgrade`/`uninstall`): home projection of auto-loaded skills plus an
  `AGENTS.md` pointer, a fail-closed `PreToolUse` policy hook on Grok's
  otherwise fail-open hook platform, per-session lifecycle hooks, a
  version-floor validator (`0.2.38`), and a marker-guarded uninstall. The
  adapter rests on empirically probed grok-cli runtime facts, captured as DD-14
  (#326).

### Fixed
- Bun-path resolution validates the binary before freezing it into substrate
  hook commands, and resolves it win32-correctly: on Windows the resolver
  probes `where` (never `which`), normalizes the MSYS/Git Bash `/c/...` dialect
  to a native path, and rejects any candidate — including a `SOMA_BUN_PATH`
  override — that is not on disk and spawnable. A frozen unspawnable path would
  silently disable the policy gate on a fail-open hook platform (#324, #323).
- The Grok hook's fail-closed backstop no longer allows a private-marker
  reference glued behind a non-path prefix (`@.soma/…`, `@./.soma/…`,
  `@~/.soma/…`, `@$HOME/.soma/…`, `@%USERPROFILE%/.soma/…`,
  `@${env:USERPROFILE}/.soma/…`). The whole home-anchor class is closed by
  degluing the leading prefix and re-running the shared path resolver, plus a
  full-text scan for markers embedded in opaque tokens; benign forms
  (`my.soma`, nested `proj/.soma`) are not over-blocked (#328, #327).

## [0.8.7] - 2026-06-15

This release also carries the 0.8.6 changes below, which were version-bumped
but never tagged or published (registry latest was still 0.8.5).

### Fixed
- `soma export --out <relative>` now writes to the directory the command was
  invoked from instead of the repo root. The arc launcher shim `cd`s into the
  repo before exec, overwriting `process.cwd()`/`$PWD`; the shim now exports
  the caller directory as `ARC_INVOCATION_CWD` (arc#239) and `--out` resolves
  against it, falling back to `process.cwd()` when unset (#315).
- `soma export codex` now emits the ISA skill, completing the exported bundle
  so an export matches a fresh install byte-for-byte (#313).
- Hook installation no longer embeds an ephemeral `/tmp/bun-node-*/bun` path
  into the substrate hook config. Such a path is Bun's temporary
  self-extraction and breaks after a reboot; both the PATH-resolved and
  `process.execPath` candidates are now screened, and resolution fails loudly
  with remediation when only an ephemeral Bun is found (#316).
- Codex hooks now run under `bun` rather than `node`, which is not a declared
  Soma prerequisite — aligning `hooks.json` with the `#!/usr/bin/env bun`
  shebang the hook script already ships (#317).

### Added
- Regression coverage locking first-install ISA-skill convergence and that
  `soma init` fully populates the Soma home while skipping a non-flat
  `~/.claude/skills` tree (#318).

## [0.8.6] - 2026-06-12

### Added
- Fresh-machine onboarding story: `soma init` now creates the Soma home
  skeleton itself (`bootstrap-soma-home` is the first plan step), so a machine
  with no Claude Code / PAI installation gets identity, telos, memory, skills,
  and policy files even when a later step fails or is skipped. The dry-run
  plan explains that init imports from detected sources and notes when it
  starts from the starter profile.
- `docs/soma-home-layout.md`: what `soma init` creates on disk, where the
  Soma-native Algorithm and ISA implementations live
  (`~/.soma/memory/WORK/algorithm-runs/`, `~/.soma/isa/`), and which init
  steps run when. Linked from the README quickstart and Documentation index.

### Changed
- `soma init --apply` is the canonical execute flag, aligning init with
  `install`/`adopt`/`migrate`/`import`. `--yes` remains accepted for one
  release as a deprecated alias with a stderr warning.

### Fixed
- A fresh Claude Code install ships an empty `~/.claude/skills/`; `soma init`
  no longer plans a `migrate-claude-skills` step for it (and `soma doctor` no
  longer suggests one), instead reporting "empty — nothing to import".
  Direct `soma migrate claude-skills` runs now distinguish a missing or empty
  `--from` tree from a genuinely non-flat layout instead of misreporting
  "not a flat skills tree".

## [0.8.3] - 2026-06-03

### Fixed
- Publish the `soma` CLI as an Arc `provides.cli` PATH shim so
  `arc install @metafactory/soma` supports the README quickstart commands.
  ([#302])

### Chore
- Move the source release to 0.8.3 because the Arc registry already contained
  immutable version 0.8.2 before this fix could be published.

## [0.8.1] - 2026-06-02

### Chore
- Bump release metadata to 0.8.1 for the Sigstore-capable Arc publish path.
- Refresh the Arc pinned-install troubleshooting example to the current
  release.

## [0.8.0] - 2026-06-02

### Cross-substrate Algorithm
- Persist pi-dev (and all non-Claude substrate) Algorithm provenance on
  resumable runs, so every hop is visible in the run trail. ([#294])
- Date-prefix run slugs generated by the OBSERVE ISA-sync path, closing the
  collision gap left when a Claude-side scaffold mints its own slug. ([#295])
- Add an Algorithm handoff resume boundary so a resuming substrate advances
  only to an agreed phase instead of running straight to `complete`. ([#296])
- Use the shared Soma ISA home for Claude scaffolds, ending the divergence
  between the claude-side and soma-side per-run ISA. ([#297])
- Sync ISA edits into resumable Soma runs via a hook bridge.
- Persist per-hop substrate provenance on algorithm runs. ([#282])
- Date-prefix generated run/ISA slugs for sortability and collision
  avoidance. ([#281])
- Honor ISA frontmatter `progress` instead of recounting `[x]`. ([#280])
- Rewrite non-Claude substrate paths in projected context. ([#283])
- Accept a positional query for `soma memory search`. ([#278])

### Runtime security policy
- Model-backed runtime policy inspectors and a governance event policy
  model. ([#273], [#268])
- Permission-request and config-change runtime policy with audit. ([#271],
  [#270])
- Expanded runtime command inspectors and runtime policy inspection.
  ([#269], [#262])
- Inbound content security for untrusted ingested material. ([#261])
- Hardened direct-path guard targets. ([#275])

### CLI & tooling
- `soma --version` / `-v` flag. ([#252])
- `soma doctor` claude-code projection health check. ([#253])
- Opt-in Claude Code mode classifier.
- Clarified `soma install` dry-run output. ([#279])
- `sync-from-isa` debug signal. ([#276])

### Chore
- Bump version to 0.8.0 across `package.json`, `arc-manifest.yaml`, and the
  README badge. ([#298], [#299])

## [0.7.1] - 2026-05-29

- Added an MIT `LICENSE` file.
- Renamed `docs/migration-from-pai.md` to `docs/integration-with-pai.md`
  to match the companion/integration framing, and updated README links.

## [0.7.0] - 2026-05-29

- Repositioned the README around substrate portability ("change tools
  without losing the assistant"): framed PAI/TELOS as inspiration and a
  first-class import source rather than a fork, split the PAI path into
  the ideas (`soma migrate pai`) and Daniel's published skill library on
  top (`soma migrate claude-skills`), added a "see it work in Codex"
  quickstart, and credited Soma as a Meta Factory project. Dropped the
  fork-implying `PAI for Codex` skill trigger in `arc-manifest.yaml`.
- Named session work-registry entries by active ISA slug (then `cwd`
  basename + non-default git branch), falling back to `session <uuid>`,
  so sessions align with the goal-derived `memory/WORK/{slug}` names
  instead of showing up as `(unnamed)`. Plumbs `cwd`/`--cwd` from the
  Claude Code hook through the lifecycle CLI. ([#242])
- Added observability V0 over `memory/STATE/events.jsonl` with
  `soma telemetry list`, `soma telemetry stats`, and `soma stats` for local
  event queries, summaries, malformed-row accounting, and JSON output. ([#151])
- Added canonical PAI-aligned shared work state for lifecycle writeback and
  learning harvest defaults: `work.json`, `session-names.json`,
  resolver-backed `current-work-<safe-session-token>-<session-id-hash>.json`,
  and metadata-only writeback events. ([#165])

## [0.6.0] - 2026-05-21

### Added

- Added guided PAI onboarding and drift-detection surfaces for Soma initialization and diagnosis. ([#171], [#179])
- Added a plan-resolve flow and clearer duplicate-pack remediation for `soma migrate pai`. ([#114], [#181])

### Changed

- Improved Claude skill migration remediation by persisting refused outcomes and giving clearer recovery guidance for symlink and `.git` failures. ([#175], [#177])
- Installer migration can now prompt for oversized skill-description rewrites instead of leaving users to discover the rewrite flag manually. ([#174], [#180])

### Fixed

- Removed the default German TELOS data leak from install-time seed content. ([#170], [#178])
- Hardened the pi.dev Algorithm renderer runtime hooks with install-time version checks, checkpoint/restore bounds, and EXECUTE-phase policy handling. ([#85], [#182])

## [0.5.0] - 2026-05-20

### Added

- Migrated PAI runtime tools for memory search, result capture/search, learning capture, Wisdom Frames, relationship reflection, and Algorithm execution modes. These are now exposed through deterministic Soma CLI/tool surfaces instead of remaining only as migrated source artifacts. ([#129], [#130], [#131], [#132], [#133])
- Cursor is now a first-class substrate for `install`, `export`, `reproject`, `upgrade`, and `uninstall`. Soma writes `.cursorrules` plus `.cursor/rules/soma/*.md`, preserves user-owned Cursor rules, and carries active ISA context into Cursor projections. ([#148], [#162])
- Deterministic portability CI now runs on pull requests and pushes to `main`, covering shared projection semantics, portable skill smoke verification, and active ISA writeback/reprojection across shipping home projections. ([#154], [#163])

### Fixed

- `soma migrate claude-skills --rewrite-descriptions <agent>` now participates in the idempotency decision. Skills imported before description rewriting, or with a different rewrite agent, re-import and record rewrite provenance instead of staying `skipped-idempotent` forever. ([#123], [#164])
- Arc upgrade troubleshooting now documents the remove-then-install recovery path for active extracted installs. ([#127], [#159])
- Claude-skills migration progress output no longer floods non-TTY logs with concurrent per-skill phase rows. ([#139], [#160])
- Generic Soma home references in public docs/tests no longer trip the private-source guard. ([#144], [#161])

## [0.4.1] - 2026-05-18

### Added

- `soma migrate claude-skills --rewrite-descriptions <claude|codex|pi|none>` — compresses oversize SKILL.md descriptions (>1024 chars, the Codex + Pi.dev substrate limit) via LLM agent. Synthesizes missing frontmatter from the body when description is absent. Without the flag, oversize/missing descriptions classify as a new `refused-description-limit` outcome with footer suggestion. Per-skill manifest records rewrite provenance (agent, ISO timestamp, original + rewritten SHA, original + rewritten length) for idempotent re-runs. ([#120], [#121])

### Fixed

- 10 PAI skills that previously loaded as `imported` from Soma but silently failed at Codex + Pi.dev runtime now import cleanly with `--rewrite-descriptions claude`: Apify, BrightData, Browser, Council, Ideate, Interceptor, Knowledge, Sales, SystemsThinking, mycelia. Real-world before/after on Apify: 1318 → 836 chars (USE WHEN triggers + domain identity preserved). ([#121])

[#120]: https://github.com/the-metafactory/soma/issues/120
[#121]: https://github.com/the-metafactory/soma/pull/121
[#123]: https://github.com/the-metafactory/soma/issues/123
[#127]: https://github.com/the-metafactory/soma/issues/127
[#129]: https://github.com/the-metafactory/soma/issues/129
[#130]: https://github.com/the-metafactory/soma/issues/130
[#131]: https://github.com/the-metafactory/soma/issues/131
[#132]: https://github.com/the-metafactory/soma/issues/132
[#133]: https://github.com/the-metafactory/soma/issues/133
[#139]: https://github.com/the-metafactory/soma/issues/139
[#144]: https://github.com/the-metafactory/soma/issues/144
[#148]: https://github.com/the-metafactory/soma/issues/148
[#151]: https://github.com/the-metafactory/soma/issues/151
[#154]: https://github.com/the-metafactory/soma/issues/154
[#159]: https://github.com/the-metafactory/soma/pull/159
[#160]: https://github.com/the-metafactory/soma/pull/160
[#161]: https://github.com/the-metafactory/soma/pull/161
[#162]: https://github.com/the-metafactory/soma/pull/162
[#163]: https://github.com/the-metafactory/soma/pull/163
[#164]: https://github.com/the-metafactory/soma/pull/164
[#165]: https://github.com/the-metafactory/soma/issues/165
[#170]: https://github.com/the-metafactory/soma/issues/170
[#171]: https://github.com/the-metafactory/soma/issues/171
[#174]: https://github.com/the-metafactory/soma/issues/174
[#175]: https://github.com/the-metafactory/soma/issues/175
[#177]: https://github.com/the-metafactory/soma/pull/177
[#178]: https://github.com/the-metafactory/soma/pull/178
[#179]: https://github.com/the-metafactory/soma/pull/179
[#180]: https://github.com/the-metafactory/soma/pull/180
[#181]: https://github.com/the-metafactory/soma/pull/181
[#182]: https://github.com/the-metafactory/soma/pull/182
[#242]: https://github.com/the-metafactory/soma/pull/242

## [0.4.0] - 2026-05-18

### Added — Canonical PAI migration sprint

- `soma migrate pai --pai-repo <root>` — single-flag derivation of `--pai-source-dir` + `--pai-packs-dir` from canonical PAI layout (`Releases/<latest-semver>/.claude/PAI` + `Packs/`). Proper semver compare (not lexical). Explicit flags override derivation. ([#98], [#100])
- Memory taxonomy alignment — `SOMA_BOOTSTRAP_DIRECTORIES` extended to the canonical 19 PAI v5.0.0 categories (17 substrate-neutral + 2 PAI-bound: `PAISYSTEMUPDATES`, `AUTO`). Each new dir ships a `README.md` with provenance. ([#88], [#93])
- `soma import pai-docs --pai-source-dir <path>` — new CLI verb importing the in-scope subset (`DOCUMENTATION/`, `TEMPLATES/`, `ALGORITHM/`) of a PAI release tree into `~/.soma/PAI/`. Per-file SHA manifest, escape guards, idempotent re-import. ([#89], [#94])
- `soma migrate pai` orchestration extended — memory translation (per DD-2 mapping table), bulk pack import, docs import wrap, idempotency manifest, `--status` summary, `--skip-{memory,skills,docs}` flags, `--overwrite-reserved`. ([#90], [#95])
- Importer deterministic rewrites — `~/.claude/PAI/{DOCUMENTATION,TEMPLATES,ALGORITHM,MEMORY}/` paths rewritten to their Soma equivalents instead of falling through to the UNMAPPED catch-all. ([#91], [#96])
- `pilot+Holly` review path documented as the canonical review surface for Soma PRs (Sage daemon retained as backup). All PRs in this release routed through Holly via Discord-listening reviewer bot.

### Added — Claude-skills migration path

- `soma migrate claude-skills --from <path>` — second migration path that reads the installed skills tree (`~/.claude/skills/` or any PAI release's `.claude/skills/`). Bypasses the collection-pack collision soup in `~/work/PAI/Packs/` by reading the clean, deduplicated installed form. ([#115 Phase 1], [#116])
- Per-skill portability classifier — `portable | needs-adapt | claude-specific`. Heuristic regex detection of `~/.claude/...` refs, hook bindings (`Stop:`, `UserPromptSubmit:`, etc.), `/<slash-command>` references. `needs-adapt` runs through the deterministic rewriter; `claude-specific` skipped unless `--include-claude-specific`. ([#115 Phase 1])
- Composite source SHA — hashes every collected file (sorted `relPath:sha` join), so sibling edits trigger re-import (not just `SKILL.md` changes). Per-skill manifest at `~/.soma/imports/claude-skills/.manifest.json`. Portability report at `.portability-report.md`. ([#115 Phase 1])
- `soma migrate claude-skills --smoke codex|pi-dev|all` — substrate verification phase. After import, projects each skill into the named substrate(s) and runs static shape checks (frontmatter parse, metadata fields, no dangling refs, no substrate-only primitives, sane file sizes). Per-substrate verdict (`verified` / `verified-with-warnings` / `failed`) recorded in manifest + report. Idempotent (verified+unchanged skips). ([#115 Phase 2], [#117])
- User-owned symlink follow — symlinks whose realpath resolves within `$HOME` (and outside denylisted subpaths: `.ssh`, `.aws`, `.gnupg`, `.kube`, `.docker`) are FOLLOWED + target bytes imported as if at the symlink path. Per-walk cycle detection. Out-of-home symlinks classify the containing skill as `refused-other` (other skills continue). Three nesting cases handled: top-level `<Name>/SKILL.md`, inner file, inner directory. ([#118], [#119])

### Added — Migration UX

- Per-pack outcome enum (`PaiPackOutcome`): `imported` | `refused-substrate-specific`/`unrecognized-layout` | `refused-reserved` | `refused-other` | `refused-name-collision`. Bulk-pack phase log-and-continues on per-pack failures instead of aborting the whole orchestration. ([#97], [#99])
- Plan-mode log-and-continue mirror for `migrate pai` planning phase (#97 fix was apply-only). ([#102], [#103])
- Plan-mode exit semantics — `soma migrate pai` (no `--apply`) exits 0 even with `refused-other` packs; apply mode keeps exit 1 per #97 AC-4. Footer line still emitted in both modes. ([#112], [#113])
- Renamed `substrate-specific` classification → `unrecognized-layout` (more honest — the original was a misleading catch-all label). Legacy `--include-substrate-specific` flag accepted as deprecated alias with stderr warning. ([#106], [#110])
- `noise` classification — silently skips well-known editor/IDE/language infrastructure files (`.gitignore`, `bun.lock`, `package.json` without SKILL.md sibling, `.cursor/**`, `.vscode/**`, etc.). Files counted in audit but not in outcome refusal lists. ([#106], [#110])
- Collapsed plan output — per-pack counts instead of file dumps. Full lists in `~/.soma/profile/imports/claude/MIGRATION.md`. `--verbose` flag emits inline lists. Footer suggestion lines for unrecognized-layout / reserved outcomes. ([#106], [#110])
- Nested skill bundle support — PAI pack with N nested `src/<Name>/SKILL.md` skills imports as N separate Soma skills. Closes most refused-substrate-specific cases on real PAI Packs (`art`, `thinking`, `utilities`, etc.). ([#105], [#108])
- Nested-bundle detection fix — addressed pack-level outcome poisoning where one unrecognized sibling file refused the whole pack. Per-file partial-import semantics. ([#109], [#111])
- Editor-config symlink skip — `.cursor/`, `.vscode/`, `.idea/`, `.fleet/`, `.zed/` symlinks skipped quietly (with audit entry) instead of aborting the pack. ([#104], [#107])

### Added — Documentation

- `docs/migration-from-pai.md` — full user-facing PAI→Soma migration walkthrough: prereqs, plan, apply, override derivation, per-substrate install (Claude Code, Codex, Pi.dev), verification, troubleshooting, re-migration, what changes after migration. ([#101], [#92])
- DD-1 (Soma is the canonical home), DD-2 (PAI v5.0.0 taxonomy adoption), DD-3 (`migrate` verb reinstated for system-to-system orchestration). ([#92])

[#88]: https://github.com/the-metafactory/soma/issues/88
[#89]: https://github.com/the-metafactory/soma/issues/89
[#90]: https://github.com/the-metafactory/soma/issues/90
[#91]: https://github.com/the-metafactory/soma/issues/91
[#92]: https://github.com/the-metafactory/soma/pull/92
[#93]: https://github.com/the-metafactory/soma/pull/93
[#94]: https://github.com/the-metafactory/soma/pull/94
[#95]: https://github.com/the-metafactory/soma/pull/95
[#96]: https://github.com/the-metafactory/soma/pull/96
[#97]: https://github.com/the-metafactory/soma/issues/97
[#98]: https://github.com/the-metafactory/soma/issues/98
[#99]: https://github.com/the-metafactory/soma/pull/99
[#100]: https://github.com/the-metafactory/soma/pull/100
[#101]: https://github.com/the-metafactory/soma/pull/101
[#102]: https://github.com/the-metafactory/soma/issues/102
[#103]: https://github.com/the-metafactory/soma/pull/103
[#104]: https://github.com/the-metafactory/soma/issues/104
[#105]: https://github.com/the-metafactory/soma/issues/105
[#106]: https://github.com/the-metafactory/soma/issues/106
[#107]: https://github.com/the-metafactory/soma/pull/107
[#108]: https://github.com/the-metafactory/soma/pull/108
[#109]: https://github.com/the-metafactory/soma/issues/109
[#110]: https://github.com/the-metafactory/soma/pull/110
[#111]: https://github.com/the-metafactory/soma/pull/111
[#112]: https://github.com/the-metafactory/soma/issues/112
[#113]: https://github.com/the-metafactory/soma/pull/113
[#115 Phase 1]: https://github.com/the-metafactory/soma/pull/116
[#115 Phase 2]: https://github.com/the-metafactory/soma/pull/117
[#116]: https://github.com/the-metafactory/soma/pull/116
[#117]: https://github.com/the-metafactory/soma/pull/117
[#118]: https://github.com/the-metafactory/soma/issues/118
[#119]: https://github.com/the-metafactory/soma/pull/119

## [0.3.2] - 2026-05-17

### Changed
- arc-manifest.yaml: declare `repository: https://github.com/the-metafactory/soma`. Activates the registry's same-repo image rewrite (the-metafactory/meta-factory#501, #502, #505), so relative `<img src="docs/...">` paths in `README.md` resolve to `raw.githubusercontent.com/the-metafactory/soma/HEAD/...` on the package landing page instead of 404ing.

## [0.3.0] - 2026-05-17

### Added
- `soma install claude-code` — the unified install verb now covers all three substrates (codex, pi-dev, claude-code). `soma adopt claude` continues to work as a legacy alias. ([#54], [#81])
- `soma install --workspace` — projects into `./.{codex,pi,claude}/soma/` instead of the substrate home. Explicit `--substrate-home` still wins. ([#54], [#81])
- `soma uninstall <substrate>` — symmetric to `install`. Functional for `claude-code`; `codex` and `pi-dev` reserve the surface and exit non-zero "not yet implemented". ([#54], [#81])
- `soma reproject <substrate>` — re-emits the projection for a substrate. Routes through the install applier. ([#54], [#81])
- `soma upgrade <substrate>` — reproject + future migration work; currently a reproject alias. ([#54], [#81])
- `soma export <substrate>` — builds the home projection in memory and emits the file list as JSON to stdout. `--out <dir>` writes the projection into `<dir>` (with lexical + symlink-realpath escape guards). No homes are touched. ([#54], [#81])
- `soma daemon` — reserved CLI placeholder for the long-lived Myelin-subscriber runtime mode. Implementation lands in a follow-up. ([#54], [#81])

### Changed
- Renamed the `context` vocabulary to `projection` across types, functions, file names, and prose. `context` is now reserved for the LLM context window only (per CONTEXT.md Q8). Types `SomaContextBundle` / `SomaContextInput` / `WrittenContextBundle` became `Projection` / `ProjectionInput` / `WrittenProjection`. Functions `build{Codex,ClaudeCode,PiDev}{,Home}Context` became `project{Codex,ClaudeCode,PiDev}{Home}`. `writeContextBundle` became `writeProjection`. ([#52], [#80])
- Soma is `"private": true`; no deprecated aliases were kept for the renamed exports. If/when Soma is published, a separate issue will add a deprecation window.
- CLI `--help` now lists `install`, `uninstall`, `reproject`, `upgrade`, `export`, `daemon` consistently. The CLI surface maps 1:1 onto CONTEXT.md "Runtime modes" and "Lifecycle verbs" tables.

### Fixed
- Pi.dev skill-name projection: skill manifests now project under the correct display name. ([#77])

### Security
- `soma export --out` rejects projection paths that escape the `--out` directory through both lexical (`..`, absolute path) and symlink-traversal vectors. The latter resolves the realpath of the parent directory and verifies it is still under `realpath(--out)`.

[#52]: https://github.com/the-metafactory/soma/issues/52
[#54]: https://github.com/the-metafactory/soma/issues/54
[#77]: https://github.com/the-metafactory/soma/issues/77
[#80]: https://github.com/the-metafactory/soma/pull/80
[#81]: https://github.com/the-metafactory/soma/pull/81

## [0.2.0] - 2026-05-17

### Added
- **ISA goes live.** Layer 6 projections for Codex/Pi.dev/Claude Code ([#37], [#65]), deterministic reconcile ([#35], [#74]), library CRUD API ([#34], [#53]), ISA-aware lifecycle hooks ([#38], [#62]), advisory non-blocking algorithm bridge ([#39], [#63]), unified `IdealStateArtifact` / `SomaIsa` type ([#41], [#44]).
- **Claude Code becomes a first-class substrate** — full projection via `.claude/rules/` ([#29], [#66]).
- New orchestrator commands: `soma migrate pai` ([#28], [#67], [#70]) and `soma adopt claude` ([#68], [#72]).
- `soma isa` CLI surface ([#36], [#58]).
- New `CONTEXT.md` domain glossary; all docs aligned to it ([#56], [#60]).

### Fixed
- Codex lifecycle hooks ship verbatim with bun shebang ([#73], [#75]).
- Pi skill name projection ([#77]).
- Path-protection policy allows memory writes while guarding destructive roots ([#50]).
- Codex `PreToolUse` success output kept minimal ([#55]).
- Imported skill descriptions stay Codex-safe ([#59]).

### Changed
- README refreshed.

[#28]: https://github.com/the-metafactory/soma/issues/28
[#29]: https://github.com/the-metafactory/soma/issues/29
[#34]: https://github.com/the-metafactory/soma/issues/34
[#35]: https://github.com/the-metafactory/soma/issues/35
[#36]: https://github.com/the-metafactory/soma/issues/36
[#37]: https://github.com/the-metafactory/soma/issues/37
[#38]: https://github.com/the-metafactory/soma/issues/38
[#39]: https://github.com/the-metafactory/soma/issues/39
[#41]: https://github.com/the-metafactory/soma/issues/41
[#50]: https://github.com/the-metafactory/soma/issues/50
[#53]: https://github.com/the-metafactory/soma/pull/53
[#55]: https://github.com/the-metafactory/soma/issues/55
[#56]: https://github.com/the-metafactory/soma/issues/56
[#58]: https://github.com/the-metafactory/soma/pull/58
[#59]: https://github.com/the-metafactory/soma/issues/59
[#60]: https://github.com/the-metafactory/soma/pull/60
[#62]: https://github.com/the-metafactory/soma/pull/62
[#63]: https://github.com/the-metafactory/soma/pull/63
[#65]: https://github.com/the-metafactory/soma/pull/65
[#66]: https://github.com/the-metafactory/soma/pull/66
[#67]: https://github.com/the-metafactory/soma/pull/67
[#68]: https://github.com/the-metafactory/soma/pull/68
[#70]: https://github.com/the-metafactory/soma/pull/70
[#72]: https://github.com/the-metafactory/soma/pull/72
[#73]: https://github.com/the-metafactory/soma/pull/73
[#74]: https://github.com/the-metafactory/soma/pull/74
[#75]: https://github.com/the-metafactory/soma/pull/75

## [0.1.x]

See git history. 0.1.x predates this changelog and was iterated rapidly during the initial ISA + adapter bootstrap. The 0.2.0 entry above marks the first stable surface.

[Unreleased]: https://github.com/the-metafactory/soma/compare/v0.36.0...HEAD
[0.36.0]: https://github.com/the-metafactory/soma/compare/v0.35.2...v0.36.0
[0.35.2]: https://github.com/the-metafactory/soma/compare/v0.35.1...v0.35.2
[0.35.1]: https://github.com/the-metafactory/soma/compare/v0.35.0...v0.35.1
[0.35.0]: https://github.com/the-metafactory/soma/compare/v0.34.0...v0.35.0
[0.34.0]: https://github.com/the-metafactory/soma/compare/v0.33.0...v0.34.0
[0.33.0]: https://github.com/the-metafactory/soma/compare/v0.32.0...v0.33.0
[0.32.0]: https://github.com/the-metafactory/soma/compare/v0.31.0...v0.32.0
[0.31.0]: https://github.com/the-metafactory/soma/compare/v0.30.0...v0.31.0
[0.30.0]: https://github.com/the-metafactory/soma/compare/v0.29.3...v0.30.0
[0.29.3]: https://github.com/the-metafactory/soma/compare/v0.29.2...v0.29.3
[0.29.2]: https://github.com/the-metafactory/soma/compare/v0.29.1...v0.29.2
[0.29.1]: https://github.com/the-metafactory/soma/compare/v0.29.0...v0.29.1
[0.29.0]: https://github.com/the-metafactory/soma/compare/v0.28.0...v0.29.0
[0.28.0]: https://github.com/the-metafactory/soma/compare/v0.27.0...v0.28.0
[0.27.0]: https://github.com/the-metafactory/soma/compare/v0.26.0...v0.27.0
[0.26.0]: https://github.com/the-metafactory/soma/compare/v0.25.0...v0.26.0
[0.25.0]: https://github.com/the-metafactory/soma/compare/v0.24.0...v0.25.0
[0.24.0]: https://github.com/the-metafactory/soma/compare/v0.23.1...v0.24.0
[0.23.1]: https://github.com/the-metafactory/soma/compare/v0.23.0...v0.23.1
[0.23.0]: https://github.com/the-metafactory/soma/compare/v0.22.0...v0.23.0
[0.22.0]: https://github.com/the-metafactory/soma/compare/v0.21.0...v0.22.0
[0.21.0]: https://github.com/the-metafactory/soma/compare/v0.20.4...v0.21.0
[0.20.1]: https://github.com/the-metafactory/soma/compare/v0.20.0...v0.20.1
[0.20.0]: https://github.com/the-metafactory/soma/compare/v0.19.1...v0.20.0
[0.8.6]: https://github.com/the-metafactory/soma/compare/v0.8.5...v0.8.6
[0.8.1]: https://github.com/the-metafactory/soma/compare/v0.8.0...v0.8.1
[0.8.0]: https://github.com/the-metafactory/soma/compare/v0.7.1...v0.8.0
[0.7.1]: https://github.com/the-metafactory/soma/compare/v0.7.0...v0.7.1
[0.7.0]: https://github.com/the-metafactory/soma/compare/v0.6.4...v0.7.0
[0.3.1]: https://github.com/the-metafactory/soma/compare/v0.3.0...v0.3.1
[0.3.0]: https://github.com/the-metafactory/soma/compare/v0.2.0...v0.3.0
[0.2.0]: https://github.com/the-metafactory/soma/releases/tag/v0.2.0
