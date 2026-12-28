# Work graph — typed contracts and execution story

**Status:** Phase 1 implemented and released in 0.15.0 (§2-§4). GitLab GraphStore and chart support landed for 0.20.0; 0.20.1 makes it work against a live server, and [the GitLab guide](gitlab-work-graph.md) lists what has not run live. Map #495 closed 2026-08-11 through this spec's own gate — 27 nodes, receipt `unverified`. §5 phase 2 remains unbuilt. Locked by DD-16, wayfinder map #477
**Date:** 2026-08-02, status refreshed 2026-09-25

One destination clause of #495 did **not** land and is tracked rather than
assumed: HITL receipts still read `unverified`, because a closing session
reaches the principal's credential even though a distinct machine account
exists (#511). Two decisions graduated out of the map on its close — what
reconciles a node the tracker closed with no gate (#600), and what closes the
gap between a merged conjunct and an enforcing install (#601).

The **work graph** is Soma's typed primitive for cross-session effort
topology: nodes of work joined by blocking edges, walked by agent sessions,
closed only through [[checkpoint]] gates. This document is the implementable
spec the map's decision tickets converged on (#483–#487, #491, #492). The
vocabulary entry lives in `CONTEXT.md` (`work graph`); the stance and its
rationale live in DD-16.

## 1. The determinism dividing line (normative)

Every contract below derives from the five clauses locked in #483:

1. **A gate is deterministic iff it reads facts the agent cannot author.**
   Agent-authored content is a proposal until ratified.
2. **Graph writes split by consequence.** *Additive* mutations (new node, new
   edge, tightening an autonomy class, comments) are free after structural
   validation. *Consuming* mutations (closing a node, claiming, loosening a
   gate) need external evidence or a human tick.
3. **Ceremony guard.** Every gate names its consumer; zero-consumer structure
   gets deleted; nothing synchronous on the message hot path.
4. **Models inform, never decide.** `judged` evidence never suffices alone;
   gates key on artifacts, not names.
5. **Enforcement sits out of the agent's reach** and never executes from the
   tree it guards.

Corollary: prefer **derived** state over declared state.

## 2. Typed contracts

### 2.1 Node

```ts
interface WorkGraphNodeBase {
  id: string;            // backend-native identity (GitHub: issue number),
                         // assigned by the store — never caller-supplied
  title: string;
  serves?: string;       // G<n> goal ID on the map root only (D10);
                         // descendants neither inherit nor override it
  kind?: string;         // free-form doctrine tag (e.g. research, grilling);
                         // the runtime never enforces its MEANING but
                         // normalizes its FORM in createNode validation:
                         // absent kind is accepted; a present kind is stored
                         // trimmed + lowercased, and rejected if it trims
                         // to empty
  checkpointId?: string; // the checkpoint whose completion gate closes this
                         // node; may attach after creation, but close REFUSES
                         // while it is absent — required-by-close invariant
  budget?: NodeBudget;   // optional deterministic circuit breaker
  spawnBudget?: SpawnBudget; // map root only; rejected on a node with a parent
}

interface NodeBudget {   // deterministic circuit breaker (§3.3)
  tokens?: number;
  agentInvocations?: number;
  wallClockMin?: number;
}

interface SpawnBudget {  // positive integers, at least one; only a declared cap is enforced
  childrenPerNode?: number; // graph add refuses under a parent with this many children
  openNodes?: number;       // graph add refuses when the map has this many open nodes
}

type WorkGraphNode =
  | (WorkGraphNodeBase & { autonomy: "auto"; probes: [Probe, ...Probe[]] })
    // the tuple type only guards TS literal-construction sites; the
    // AUTHORITATIVE barrier is createNode's validation at the store
    // boundary, which rejects an `auto` node with zero probes regardless
    // of caller typing (JSON/store-returned data is never trusted by cast)
    // — zero probes would mean zero machine-checkable evidence at close
    // (§1 clause 1)
  | (WorkGraphNodeBase & { autonomy: "propose" | "approve"; probes?: Probe[] });
```

The runtime never *enforces* on `kind`'s meaning; `graph audit` may *report*
on it, and a consumer may refuse to execute on it (amends #485).

The GitLab store extends the persisted node block with `home` for Epic roots;
the shared node type does not interpret it. `NodeState.storeFields` carries that
store-owned binding through reads and the close hash. The GitLab codec writes
the same value to the route comment for older clients.

- `autonomy` is the only classification the runtime enforces (#485). The
  work-kind vocabulary (research / prototype / grilling / task / build) is doctrine
  owned by consumers such as the orienteer skill. The runtime never *enforces*
  on `kind`'s meaning; `graph audit` may *report* on it, and a consumer may refuse
  to execute on it (amends #485).
- `autonomy` is declared over a projected **policy floor** (§4) and clamped
  never-below-floor at creation.
- A node **closes only through its attached checkpoint's completion gate**
  (#484). Node autonomy classes differ only in admissible evidence types.

### 2.2 Probe (typed, not prose)

Prose probes are `judged` evidence in disguise (#492 correction 1). A probe is
a machine-checkable expectation:

```ts
type Probe =
  | { type: "command"; run: string; cwd?: string; timeoutSec: number; expectExit: number }
    // the probe runner MUST treat timeout expiry as probe failure (spec
    // obligation on the future runner, not a shipped property) so a
    // hanging command cannot block the close path
  | { type: "url"; target: string; expectStatus: number }
  | { type: "git-ref-exists"; ref: string; repo?: string }
  | { type: "git-merged-into"; ref: string; into: string; repo?: string }
  | { type: "artifact-exists"; path: string; atRef?: string; repo?: string };
// `type` alone is the runner's dispatch key — one switch, no nested
// discriminants.

type ProbeResult =               // stored with the node's checkpoint record (§5)
  | { probe: Probe; state: "specified" }              // declared, not yet run
  | { probe: Probe; state: "probed";                  // run — REQUIRED fields:
      outcome: "pass" | "fail"; // ran-and-passed vs ran-and-failed — close
                                 // requires every probe probed AND passed
      observed: string;          // for command: exit code + bounded stdout/
                                 // stderr tail; for url: status; for git/
                                 // artifact: resolved sha / path presence
      at: string;                // ISO timestamp of execution
      cwd?: string };            // resolved directory this probe was
                                 // dispatched to — where it ran, or was
                                 // refused for; absent for `url` (a host)
```

Probe lifecycle follows the algorithm-runner P1 lesson — self-declared
verification is hollow; the fix is typing evidence by whether it was
*specified up front* and then *actually probed* (see the telemetry mining in
[r4](https://github.com/the-metafactory/soma/blob/1ed2b8a057c9dc47388b979bdb72e0cb74d2e644/Plans/research/graph-of-work/r4-soma-internal-telemetry.md)):
evidence is typed `specified` at node creation and flips to `probed` only
when the runtime has executed the probe and recorded its output
(`ProbeResult` above).

Runner semantics settled while implementing #498:

- `repo` on the git and artifact probes is a **local working-tree path**
  (relative to the runner's cwd), not `owner/name` — `artifact-exists`'s
  `path` + `atRef` pair resolves as `git cat-file -e <atRef>:<path>`, which
  needs a checkout rather than an API.
- **A probe that cannot run is a failed probe, never a skipped one.** Runner
  errors (network refused, git absent, bad path) record `outcome: "fail"` with
  the reason in `observed`, so the close refuses. The one thing a runner may
  not do is let an unrun probe read as a passed one.
- Git probes execute as argv, never through a shell, so a ref name cannot
  inject.
- **The probe directory is stated once, and recorded** ([#579](https://github.com/the-metafactory/soma/issues/579),
  [#580](https://github.com/the-metafactory/soma/issues/580)). The close
  resolves **one** base directory — the one it was invoked from — and passes it
  to the runner and the registry match. A probe that names no `cwd`/`repo` runs
  there; one that does resolves it against that base, so a relative value lands
  under it and an absolute value replaces it outright. The receipt then records
  **every directory the declared probes actually resolve to** — each with its
  HEAD as of *before* the probes ran and whether it was dirty — on the probe
  section and on the derived `probed` evidence pointer. Every directory, not the
  base one: describing a base that an absolute `cwd` bypassed would be describing
  a tree nothing ran in. Each `ProbeResult` carries its own directory, and a
  probe line names it whenever more than one tree is in play. A tree with **no
  readable HEAD** anchors nothing and withholds the `probed` evidence for the
  whole set — one unanchored tree beside `n/n passed` is the same overstatement
  in miniature. The failure this closes: with the directory read wherever it was
  wanted, a launcher that `cd`s made probes execute in the install tree, so
  `bun test` passed against a commit that did not contain the work and the
  receipt said only `HEAD <sha>` — a true fact about the wrong tree.
  **The base is the *invocation* directory, not the process's cwd**
  ([#662](https://github.com/the-metafactory/soma/issues/662)). #579 read
  `process.cwd()` and called a `cd`-ing launcher an unfixable limit; arc then
  regenerated its shim with a `cd` into the install tree, reintroducing #579 on
  every arc install regardless of what a hand-edited launcher did. A shim that
  `cd`s exports where it came from first, so the close resolves its base from
  `ARC_INVOCATION_CWD` when that names an absolute directory and from
  `process.cwd()` otherwise — one rule, shared with `soma export --out` (#315),
  since two expressions of it is the drift #579 already cost this spec once. A
  relative or empty value is *not* trusted: resolving it against the moved cwd
  would name a third directory that is neither the caller's nor the install
  tree's.
  What is still **detection, not prevention**: a launcher that `cd`s without
  exporting the caller's directory moves the base and nothing here can tell.
  The receipt still buys that the substituted tree is named rather than silent.
  Refusing a probe tree that does not contain the work is the preventive version,
  and it needs to know which commit a node claims — #579 named it and left it out
  of scope.
- **"I could not look" is not "it is not there"** (#662). A runner that folds the
  two together publishes `<path> absent at <ref>` for a directory that is not a
  repository at all — the diagnosis a reader most needs is the one the message
  hides. On the three git probes, a failure that means *the repository or ref
  could not be reached* MUST say so and MUST name the resolved directory, rather
  than assert absence or non-ancestry. It is still `outcome: "fail"` — fail-closed
  is the runner's rule, and "could not reach the tree" is no more a pass than
  "not there" is.

  **Which exit code carries that distinction depends on the argv, and assuming
  otherwise is a defect** (#662 review B1). Verified on git 2.40.0:
  `rev-parse --verify --quiet <ref>^{commit}` and `merge-base --is-ancestor`
  answer "no" with **1** and report failure with **128**, so for those two the
  boundary is exactly 0/1-answered. `cat-file -e <ref>:<path>` does **not**:
  object-name syntax makes a genuinely missing path a *fatal*, so an absent file
  at a valid ref exits **128**, indistinguishable from a missing tree. An
  `artifact-exists` probe with `atRef` MUST therefore establish reachability with
  a separate ref resolution first, after which any non-zero from the path lookup
  is the path's answer. One extra spawn; a published attestation that states a
  falsehood costs more.

  The classification reads the **exit code**, never the stderr text, which is
  localizable and has been reworded across git versions. Any path echoed into
  `observed` — the resolved directory and git's own stderr alike — is
  home-collapsed before publication, because git names paths it was *redirected*
  to (a `.git` gitfile) that containment never bounded.
  A **dirty** probe tree is likewise *recorded, never refused*: it is a fact
  about the evidence, and refusing it would change what closes an `auto` node.
  A close whose probes are **all `url`** records no tree at all — it tested a
  host, not a checkout — and its `probed` evidence points at the targets, which
  is the thing a reader can re-check.
  Two constraints on that pre-flight read, both because the directory is
  **tracker-supplied** and the read happens *before* the registry has refused
  anything: it runs with `core.fsmonitor` overridden, since that config value is
  a program path in the target repo's own `.git/config` and `git status` would
  execute it (`core.pager` is pinned alongside it as belt-and-braces — porcelain
  output is not paged, so it is not a hole today); and the published path has the
  home prefix collapsed to `~`, because a
  receipt goes to a tracker whose visibility soma cannot know, and the account
  name is the one part of the path that does not help a reader tell one checkout
  from another.

#### Operational envelope

**Status: enforced**
([#592](https://github.com/the-metafactory/soma/issues/592)). What one close may
consume, and what it leaves behind
([#527](https://github.com/the-metafactory/soma/issues/527)). Four bounds; three
refuse before anything runs, and the exception is named as such.

- **`observed` is bounded by outcome, not by one number.** A *passing* command
  keeps a 200-character tail, a *failing* one 1 200. The tail is where a failure
  reason lives; a success has no reason to give. Measured before choosing:
  `bun test` on this repo emits 16 918 characters, of which a 1 200-char tail
  kept 7.1% — and that tail already *ended* with `2365 pass / 0 fail`. #527
  suspected the shape was wrong (a tail cutting off the summary); it was not.
  Only the size was, and only for the passing case, where a green probe spent
  1 200 characters to say yes in a comment a human scrolls past. Rejected:
  head+tail (the summary is in the tail), a per-probe `observedLimit` (tracker
  content sizing a tracker comment), and one lowered limit for both (a cheaper
  success bought with a less diagnosable failure).

- **A close has a wall-clock deadline**: 15 minutes (`CLOSE_DEADLINE_SEC`), or
  the sum of every probe's own bound when that is larger (#1064): a `command`'s
  declared `timeoutSec`, 60s per git spawn, 30s per `url`. Summing them all is
  what keeps a declared timeout from being clamped by a probe ahead of it. One
  clock over the whole probe sequence, clamping each probe's own timeout to what
  remains. Past it, the remaining probes are recorded as **failed** without
  running — not skipped, since a probe that could not run is already a failed
  probe. A probe killed by the deadline says so, because "outran its own timeout"
  and "the close ran out of time" have different fixes.

  **Runtime, not the declared sum**, deliberately: soma's own node declares
  900 + 600 = 1 500s for work that finishes in 138s, so refusing on
  Σ`timeoutSec` would punish an honest timeout rather than a slow probe. The
  cost, stated because it is the exception to this section's rule: this refusal
  arrives **after** the time is spent. Separate from §3.3's `budget`, a per-node
  circuit breaker read at claim/execution time — this bounds one close.

  What it guarantees, precisely: no probe *starts* past the deadline, and
  `command` and git spawns are clamped to what remains. Two bounded overruns
  remain — a `url` probe keeps its own 30s timeout (its seam takes a target and
  nothing else), and `git-merged-into`'s two commands share one remainder. Worst
  case is the deadline plus 60s, not the deadline exactly, and closing that gap
  costs a seam change to buy a minute on fifteen.

- **A close is atomic.** `runProbes` is sequential and the receipt is written
  once, after every probe returns, so an interrupt at probe 2 of 3 leaves the
  node open with **no record that anything ran** — the work is repeated on the
  next attempt. That is the decided behaviour, not an oversight: recording a
  partial run would add a second write path and a second receipt shape to save a
  re-run, and a receipt describing a close that did not happen is worth less than
  the re-run costs. Stated here so a reader knows the spent time bought nothing
  *by design*.

- **A receipt that cannot fit is refused before anything runs.** The tracker caps
  a comment (GitHub: 65 536 characters) and the receipt is posted *after* every
  probe has run, so an oversized one used to fail at the most expensive possible
  moment. The close estimates the worst case up front — resolution prose, plus
  the declared probe count at its **failing**-case size, plus a constant for the
  attestation facts — and refuses above a 60 000 budget, naming the count. Worst
  case means every probe failing: a close cannot know its outcomes before it
  runs, and planning for the passing case would refuse nothing until the day
  something breaks. **The prose counts** — §3.0 put an unbounded, human-written
  `resolution` on the same comment, and a long resolution and fifty probe lines
  overrun together with neither half at fault alone.

  Checked in **exactly one place, the `WorkGraph.close` flow**, before the probes
  run, so every caller of `WorkGraph` gets it (#1462). It is not in
  `assertClosable`, which sees a receipt only *after* the probes have run, the
  moment this bound exists to avoid. Two checks would also be two spellings of
  one bound, a shape that has bitten twice on this map (#582, #588).

#### Probe registry (DD-16 Amendment A)

**Status: enforced** ([#526](https://github.com/the-metafactory/soma/issues/526)),
in `src/work-graph-probe-registry.ts` — the gate — and `src/work-graph-probes.ts`,
which consults it before dispatch so a probe type added later cannot inherit
"ungated" by omission.

Probe declarations are **tracker content**, so they may parameterise a probe but
may never introduce executable code or a network destination. The tracker is a
parameter of `soma graph` — adopters point it at their own repos — so Soma
cannot know its visibility, collaborator set, or issue policy, and no rule may
depend on knowing who is trusted there.

| Probe type | Gate |
| --- | --- |
| `command` | Refused unless an exact `run` or test-file `prefix` matches, **and** `cwd` matches the declaration in the local probe registry for this repo. A declared command run in an attacker-chosen directory is a different command. |
| `url` | Refused unless the target host is in the declared host set. Ungated, this is a blind SSRF oracle — the request issues from the closing machine and the receipt publishes the observed status to a possibly world-readable tracker. |
| `git-ref-exists`, `git-merged-into`, `artifact-exists` | Ungated by the registry — argv, no shell, no egress — and **contained to the stated probe tree** (below). |

##### Containment of the ungated probes

**Status: enforced**
([#582](https://github.com/the-metafactory/soma/issues/582)), in
`src/work-graph-probes.ts` beside the registry gate, before dispatch and with the
same exhaustive switch — a probe type added later must not inherit "contained" by
omission either.

The row above previously read *"bounded to existence checks in a local tree"*.
That clause was **false as written**, which is what
[#529](https://github.com/the-metafactory/soma/issues/529) refuted: `repo` and
`path` are tracker content resolved against the runner's base cwd with no bound,
so a node body could name any directory on the closing machine. Verified live at
`dfea720`: `artifact-exists path:"/etc/passwd"` passed, as did
`path:"~/.ssh/id_rsa"` and `git-ref-exists repo:"../../.."`. The disclosure this
creates is the *same* one cited as the reason `url` is gated — the receipt
publishes the observed string to a possibly world-readable tracker — and it
applies to a probe whose path the reader chose.

The rule, now enforced:

- **Contained** means the *resolved absolute* path is the probe tree (§2.2's
  stated base cwd, [#580](https://github.com/the-metafactory/soma/issues/580)) or
  a descendant of it. The comparison is a separator-aware prefix test, so
  `/base-evil` is not a descendant of `/base`.
- **Every path the probe touches**, not just its directory. Two resolutions
  exist: `repo` → the probe directory, and `artifact-exists`'s `path` when no
  `atRef` is given, which resolves against that directory. A check seeing only
  the first is the defect, not the fix. With `atRef` the path is a
  repository-relative object name handed to `git cat-file` and never touches the
  filesystem, so only the directory is contained there.
- **Escape is a failed probe**, never an exception and never a skip — same shape
  as a registry refusal, refusing through the path `assertClosable` already owns.
  The message names the resolved path *and* the tree, since the node's literal
  field and the resolved path are different strings. `soma graph close` surfaces
  it ahead of that generic failure in its **own** section, separate from the
  registry's: the fix is the node, and pointing an adopter at their registry over
  an escape would send them to widen a gate that was never the one refusing.
- The pre-flight tree read (§2.2) skips uncontained directories **before**
  spawning in them: it runs in a directory a node body names and before any gate
  has refused anything.
- **Lexical, not `realpath`.** A symlink inside the tree pointing out of it still
  escapes. Resolving links would mean filesystem I/O in a predicate that runs
  before the runner has decided to touch anything, and would still race the probe.
- `command` and `url` are **not** contained, deliberately: a `command`'s resolved
  `cwd` must already match an absolute directory the adopter declared in
  soma-home, and a `url` names a host and no tree. Containment on top would
  forbid the adopter's own declaration — the authority the three argv probes
  never pass through.

The exemption rests on **containment, not on `git` being inert**. #529 pointed
five exec-capable config knobs (`core.fsmonitor`, `core.pager`,
`core.alternateRefsCommand`, `core.sshCommand`, `core.editor`) at a marker script
and none fired under the three verbs' exact argv on git 2.40.0. That is a
negative result on a tested set, and on this map a tested-negative has four times
looked identical to a proof (#557, #510, #561, #579). It is recorded as evidence,
not as the justification.

**Not covered, deliberately:** a registry `repoRoots` list for genuine cross-tree
probes — #529 ruled it fog, since no cross-tree probe has a consumer and #579
found the registry's existing worktree entries had never once been used. It
graduates when a real one appears. Bounding the `observed` string is also out:
against a chosen-path oracle the attacker already knows the path, so `pass`/`fail`
is the whole answer, and containment removes the oracle rather than muffling it.

The registry lives in **soma-home only, scoped by repo identity**, under the
`soma policy` surface (§4 forbids a parallel policy registry). Not repo-local:
§1 clause 5 keeps enforcement off the tree it guards, and a committed registry
is writable by any agent holding Write. Concretely
`~/.soma/policy/probe-registry.json` — and **the close path takes no flag that
moves it**. A caller-selectable registry path is the same hole the home
placement closes: point it at a file you just wrote and the exact-match
authorises itself. An adopter whose soma home is not `~/.soma` configures that
for the environment, never per invocation.

```json
{
  "version": 2,
  "repos": {
    "github.com/the-metafactory/soma": {
      "commands": [{ "run": "bun test", "cwd": "/Users/you/work/soma" }],
      "urlHosts": ["status.example.com"]
    }
  }
}
```

Declaration rules, all deny-by-default:

- `cwd` is matched as the **resolved absolute directory** the runner would
  execute in, not the literal `cwd` field on the node — that field is
  tracker-supplied and resolves against the closing session's cwd. Declared
  paths must be absolute (`~` expands); a relative declaration would authorise a
  different directory per invocation, which is the substitution the `cwd` match
  exists to prevent.
- `run` matches **byte for byte**. No trimming, no normalisation.
- A command entry can instead declare `{ "prefix": "bun run test", "cwd": "/Users/you/work/soma", "arg": "test-file" }`.
  It matches the exact prefix, one space, and one relative path ending in
  `.test.ts`, such as `test/busy-retry-park.test.ts`. Each slash-separated
  segment contains only `[A-Za-z0-9._-]` and cannot start with `.`. Empty
  segments, traversal, absolute paths, whitespace, quotes, shell syntax and
  extra arguments refuse. `cwd` must still match. No other argument kind is
  supported, and an entry cannot declare both `run` and `prefix`.
  The argument parameterises the declared runner by selecting a file from the
  declared checkout. Declaring a prefix trusts that checkout's code. For the
  selected test to be repository code at the closed commit, the closer must
  ensure the checkout and test file correspond to that commit. The registry
  checks syntax and `cwd`; it does not verify the commit, tracked-file membership
  or symlink targets, and does not exclude untracked test files.
- `urlHosts` are bare hostnames — no scheme, port, path, or wildcard. A declared
  host authorises any port on it; a non-http(s) target is refused outright,
  since a `file:` or `data:` URL has no host for a host set to authorise.
- Registry v2 keys are host-qualified `host/path`, with a dotted hostname. The
  dot disambiguates the key from a legacy `owner/name` entry; single-label forge
  hosts cannot use this registry. A v1 registry refuses with migration guidance:
  prefix each existing key with `github.com/`, then set `version` to 2. A
  same-path GitHub declaration therefore cannot authorise a GitLab project
  (#536 D2, #692). That prefix migration applies to v1's github.com-only keys;
  a new GitLab declaration uses its actual GitLab hostname. GitHub Enterprise
  is out of scope for this registry version.
- Repository keys are compared case-insensitively. The **whole document** is
  validated, not just the entry being read: in an authorisation list a
  silently-ignored typo is what makes an adopter believe something is declared
  when it is not.
- Adding an entry is a **loosening** mutation (§4), so it stays identity-bound
  and fail-closed: the adopter edits the document. `soma policy probes
  [--repo <forge>:<host>/<path>]` shows what is declared and where; soma ships no verb
  that writes it, because a gate the agent can widen is not a gate.
  The qualified form is recommended. A bare path remains accepted for
  compatibility and takes the current checkout's origin forge and host; in a
  GitHub checkout, bare `group/project` therefore resolves as GitHub.

The rule is **uniform** — same for every autonomy class and for the phase-2
headless tick (§5). A machine with no declaration refuses those closes;
fail-closed. Refusal is a **failed probe** (`outcome: "fail"`, reason in
`observed`), not an exception and not a skip, so `assertClosable` refuses the
close through the path it already owns; `soma graph close` additionally reports
the refusal ahead of that generic failure, naming the exact `run`/`cwd` to
declare. **Reading is not executing:** `soma graph node` and
`soma graph frontier` read any node regardless, because a node is data. Only the
close path gates.

For exact `run` entries, matching yields DD-7's *exact-bytes* property for the two fields it covers:
editing a probe's `run` or `cwd` on the tracker breaks its match and the close
refuses, with no scanner involved. It does **not** extend to the rest of the
probe. `expectExit` and `timeoutSec` remain tracker content the gate never reads
— which is the residual DD-16 Amendment A already records ("an attacker who can
write a node body … can set `timeoutSec` and `expectExit` freely"). Concretely:
flipping a declared `bun test` from `expectExit: 0` to `expectExit: 1` makes a
*failing* suite record as a passed probe. The registry bounds **whose code
runs**, not what counts as success; widening it to the whole probe would be a new
decision, not an implementation detail of this one.

**Migration:** existing nodes carrying undeclared `command` probes are
unclosable by machine until their command is declared. Intended — the refusal is
specific and copy-pasteable, and no node silently changes meaning.

### 2.3 Edge

Two edge kinds, and only two. They answer different questions, and the
ceremony guard is satisfied because each has a consumer that the other cannot
serve:

- **`blocks(a, b)`** — `b` is not frontier until `a` is closed. This is the
  gate, and the only relation that withholds work.
- **`memberOf(child, parent)`** — the child belongs to the parent: a step on a
  map, or scaffold thrown off the node whose work produced it. This is what
  `readSubtree(root)` walks (§2.4), what `CreateNodeSpec.parent`
  writes, and what the root walk behind §3.2 conjunct 4 follows. It records
  provenance and **never gates**: depth confers nothing, and a node three
  levels down is exactly as takeable as a direct child (#557).

Membership was present from #497 — `CreateNodeSpec.parent` had no other
purpose — but this section said "blocking only" until #564. Stating one
relation while shipping two is what let depth quietly acquire a gating role it
was never given.

No third kind without a consumer that neither of these serves.

The graph is a **DAG**: `addBlockingEdge` performs the structural validation
§1 clause 2 requires and **rejects any edge that would close a cycle**
(`blocks(a,b)` + `blocks(b,a)` would silently remove both nodes from the
frontier forever — no claim, no close, no error).

### 2.4 Frontier and claim

- **Frontier** = open ∧ unassigned ∧ all blockers closed ∧ store-writable, over the root's
  entire **membership subtree** — every descendant, at any depth, reported in
  depth-first pre-order (#557). Depth records where a node came from and never
  decides whether it is reported: gating is what a blocking edge means, and
  past-the-destination is what a close means. A one-level walk made scaffold
  invisible precisely when its spawning node closed and it became takeable,
  which is why the walk descends **into** closed nodes. The store *reports*
  them — `readSubtree` returns the whole subtree and the frontier predicate is
  applied above it, because filtering is the contract layer's job and a store
  that pre-filters is deciding §2.4 instead of serving it. An implementation
  that cannot carry a whole subtree in one request must detect the shortfall
  and complete it; truncating in silence is forbidden.
  Otherwise-ready nodes with `NodeState.writable === false` are returned separately
  by `WorkGraph.frontierReport` in `notWritable` (also in `--json`) and listed under
  `Skipped: this store cannot write these (another repo):`; an absent flag means writable.
  `WorkGraph.frontier` retains its array signature but now omits otherwise-ready
  unwritable members; its result carries neither those members nor a skipped count.
  Consumers that need to account for all ready members must use `frontierReport`,
  whose two lists preserve every ready member from the subtree read.
  For GitHub, the flag reports the same repository confinement that
  `writePath` enforces, not token permissions: a sibling blocker is read in its
  own repo, but its blocking edge is written on the blocked node in this store's
  repo. An own-repo node can still fail a write for permission or transport reasons.
  **Discovery must be a live read of the authoritative store, and when it is,
  it confirms** (#576, superseding #492 correction 3). The original rule
  required the verb to re-fetch every candidate, and it was written for a
  discovery step assumed to be a lagging *search index* — the fetch existed to
  drop hits the index had gone stale on. Where discovery already reads the
  store directly, the second read buys nothing and costs coherence: N
  sequential fetches describe the subtree as it was across however long they
  took, so the measured GitHub path blended observations up to ten seconds
  apart. A traversal is **not** automatically one observation — pagination and
  re-rooting are extra calls, and a subtree that needs them is still blended.
  The honest claim is narrower and still decisive: a traversal is one
  observation for a graph that fits a single request, and never more than the
  old shape otherwise — equal where a subtree pages or re-roots and yields no
  candidates, far fewer whenever it yields any. A backend that *does*
  discover through a stale index still owes the second read — internally,
  before returning — because the obligation attaches to the staleness, not to
  the ceremony.

  The GitHub query has a separate **primary GraphQL point budget** in addition
  to GitHub's 500,000-node validation ceiling. Its nested page sizes are
  `20/3/3`: with `subIssues`, `assignees`, and `blockedBy` at each position,
  GitHub's documented estimate is `3 × (1 + 20 + 60 + 180) / 100`, rounded to
  **8 points per query**. The previous `50/25/10` shape was valid by node count
  but predicted 414 points, enough to exhaust a 5,000-point hour in twelve
  calls. Width and depth remain tuning rather than correctness limits because
  `totalCount`, cursor paging, and re-rooting complete anything that does not
  fit the first request.

  Two consequences worth stating, because nothing downstream re-checks. Every
  returned state must be **whole**: a short read of assignees or blockers would
  make a claimed node look unclaimed or a blocked node look takeable. And
  membership is never revalidated — it never was, since the old fetch re-read
  the node and not its ancestry, so discovery has always been the only witness
  for whether a node belongs to this subtree. False *negatives* are not
  recoverable this way, so the frontier is advisory and may return short,
  self-healing on a later tick. Correctness never rests on frontier
  completeness; it rests on the claim and close gates.

  What can *produce* a false negative is backend-specific, and saying so
  matters because the two have different fixes. A store that discovers by
  search loses nodes its index has not caught up with. The GitHub backend does
  not search at all — it walks native sub-issue edges (#557) — so its false
  negatives come from **missing membership edges**: a node nobody attached is
  not in anyone's subtree, and no amount of confirmation will conjure it. A
  short read caused by the *walk* rather than by the graph is a defect, not a
  caveat, which is why truncation must refuse or recover.
  **Known fail-open path (phase 1):** frontier derives "blockers closed"
  purely from tracker status, so a blocker hand-closed via raw tracker writes
  (bypassing `soma graph close`) releases its dependents without any
  checkpoint gate having run. This is the §2.6 bypass propagated one hop.
  It is still accepted, but it is no longer undetected: `soma graph audit`
  (#597) names every closed node with no receipt. It does not repair them,
  since an auditor that reopened nodes would be a second writer with its own
  race. **Decided in #600:** the common source, a PR whose closing keyword
  makes the tracker close the node on merge, is addressed **at the source, by
  doctrine**. Orienteer forbids closing keywords in PRs, MRs and commits that
  deliver a node (`references/closing.md`), and ranger enforces it for the PRs
  it opens. That rule binds whoever writes the PR, not the tracker. Nothing in
  soma checks PR or commit text, so a person or another tool can still close a
  node this way, and `audit` stays the detector for that. The frontier does not filter
  receipt-less nodes, and there is **no retro-receipt**. A receipt counts only
  when it was posted before the close by the same account that closed the
  node (`hasCurrentCloseReceipt` in the GitHub store, which is what the §2.7
  bridge reads as done), and that check is not relaxed: a receipt posted after
  someone else's close would let anyone who can close an issue mint one.
- **Claim** = the executing identity becoming the node's **sole** assignee,
  written **before any work**. GitHub offers no compare-and-swap, so the
  claim verb re-reads assignees after writing; if the re-read shows more than
  one assignee, the deterministic tie-break applies — the assignee whose
  login sorts first lexicographically holds the claim, every other claimant
  removes itself (#492 correction 2). All racers compute the same rule over
  the same eventual assignee set, so the race converges to one holder without
  coordination.
  **Claim refuses a closed or blocked node** (#740): a closed node,
  and a node with an open blocker (`blocked`, naming the blockers). The claim
  reads the node right before writing, so a walker whose frontier read
  predates an edge, or a person claiming by hand, is refused rather than
  taking blocked work. It is a check-then-write, not a lock: an edge that
  lands between the read and the assignee write is not seen, which is why
  `add` closes the larger window by construction (below). It does not refuse
  an unattached node claimed by id: such a node may carry no blocker at all
  (its edge write failed), and the frontier never offers it.
  **A node becomes reachable only once it is fully blocked** (#740). A frontier
  walk reaches a node only through its membership edge, so `add` creates the
  node unattached, writes every `--blocked-by` edge, and attaches it to its
  parent last. Attaching first left a window of seconds in which the node was
  reachable with no blockers, and a walker claimed it (ranger#86). An edge or
  attach that fails leaves the node unattached, on no frontier, and the error
  prints the `soma graph link … --parent` that finishes the wiring. The cost
  is a quieter failure: a process killed between the create and the attach
  leaves an unattached node that no message names and `audit` cannot see. The
  #750 order had the same create-then-wire window but failed loud, as a node
  on the frontier; this order trades that for never exposing blocked work.
  **Self-release is a verb, not a raw write.** The claim-race loser's
  self-removal — DELETE self from the assignee set — is promoted to
  `soma graph release <node>`, the **identity-bound self-release**: a walker
  abandons its own claim without a raw tracker write. It only ever unassigns
  the acting identity — releasing a claim you do not hold is a no-op, never a
  release of someone else's — and it refuses on a closed node, matching
  `claim`.

### 2.5 GraphStore seam

A typed interface behind the verbs, separating contract logic (frontier
computation, claim semantics, close gating) from store I/O (#491):

```ts
interface GraphStore {
  attestation: "verifiable" | "unverified";  // backend capability: CAN receipts
                                             // be independently attested here?
  actingIdentity(): Promise<string>;         // who this session is on this forge (#537)
  checkConfinement(): Promise<ConfinementResult>; // §3.2 conjunct 2, this forge's probes
  createNode(spec, rehome?: RehomeSelection, options?: CreateNodeOptions): Promise<NodeRef>;
                                             // store assigns id; detached = no
                                             // membership edge yet (#740)
  attachToParent(child: NodeRef, parent: NodeRef): Promise<void>; // the edge a
                                             // create with `detached` left out
  addBlockingEdge(blocker: NodeRef, blocked: NodeRef): Promise<void>;
  readNode(ref: NodeRef): Promise<NodeState>;
  readSubtree(root: NodeRef): Promise<NodeState[]>;         // whole subtree, pre-order,
                                                            // already confirmed (#576)
  listNodes?(request: NodeListRequest): Promise<NodeListPage>; // one bounded page; next
                                                            // continues, null only at the end
  claim(ref: NodeRef, identity: string): Promise<ClaimResult>; // re-reads after write
  postComment(ref: NodeRef, body: string): Promise<CommentRef>;
  readCommentReactions(ref: CommentRef): Promise<Reaction[]>;  // author from API, not body text
  close(ref: NodeRef, receipt: CloseReceipt): Promise<void>;
}
```

- **Single authority:** the tracker is the *sole* authoritative store for
  topology, claims, and status. Soma-home holds at most a disposable derived
  cache and `nodeId` *references* (DD-5/DD-6 pointers); **no sync contract
  exists** (#491).
- **Per-graph backend binding:** a graph records its backend at creation and
  lives there forever; moving is a one-way export into a fresh graph.
  (Orienteer doctrine calls a graph instance a *map*; the seam does not.)
- **The ref selects the store** (#535 D1, #536 D1): a ref names forge, host and
  path — `github:github.com/owner/name#N`, `gitlab:<host>/<group>/<project>#N`,
  `gitlab:<host>/<group>&N` for an epic — and the store is built from the forge
  it names. A bare ref resolves through `--repo`, `SOMA_GRAPH_REPO`, then the
  origin remote; a bare `owner/name` takes the remote's host, and a host other
  than `github.com` is classified by `GET /api/v4/version` or refused, never
  assumed to be GitHub Enterprise. A GitHub store opens on `github.com` only: a
  ref's host is untrusted text, and `gh --hostname` would hand any other host
  the session's enterprise token, so GHES waits for an explicit host allow-list.
- **Identity and confinement are the store's** (#537 D2): one session can be a
  different login on each forge, and a credential for one forge cannot forge an
  award on the other, so each store names its acting identity and runs its own
  forge's conjunct-2 probe set, scoped to its host.
- **GitLab work graphs are Epic → Issue → Task** (#534). `soma graph chart` creates a
  typed root; a GitLab root's node block declares `home: <group/project>`, under its
  Epic group. New route nodes go to that home project and scaffolds inherit
  their Issue's project. At the Task floor, the GitLab GraphStore requests re-homing to
  the nearest Issue and a native `relates_to` provenance edge. This behavior is
  intended for fake-transport coverage; live GitLab Task-floor re-home behavior
  remains unverified. Roots created before the typed `home` field still read their
  route comment; close preserves it and writes `home` into the typed block.
  New roots write both fields for older clients; a mismatch refuses rather than
  silently choosing one. The route comment is a compatibility mirror of `home`.
  GitLab's current creation path refuses labels; navigate maps by Epic ref.
  GitLab `auto` closes require a CI citation, but the backend does not yet
  independently verify the cited run's conclusion as the GitHub backend does;
  do not treat that path as a verified auto gate.
- Backends: **GitHub** and **GitLab** (attestation capability: `verifiable` —
  each backend can read reaction/comment authorship via its API). GitLab's
  request/response behavior has fake-transport coverage; its live walk and
  Task-floor re-home remain unverified. See the
  [GitLab operator guide](gitlab-work-graph.md). Backend
  capability is necessary, not sufficient: a *receipt* is marked verified
  only when the backend attests **and** credential separation exists (§3.2);
  when those conditions fail, a HITL receipt carries `attestation:
  "unverified"` even on a verifiable backend. A backend that cannot attest at
  all runs degraded permanently.

### 2.6 CLI verbs

A blocker (`--blocked-by` on `add` and `link`) may live in another repo on the
same forge and host, named `owner/name#N` or in full (#749): a map can wait on
another repo's decision. On GitHub this is new and live-verified. On GitLab a
store is already one host, so a blocker in another project of that host was
accepted before #749; nothing about the GitLab store changed here. It reads back with its repo, so `node` shows
`owner/name#N` and the frontier judges it by its own status. Targets stay in
the store's own repo, and the membership edges soma writes do too: the GitHub
store refuses any write (claim, release, comment, body, close, child, edge) to
a node outside it. A sub-issue added by hand in another repo is still reported
by the walk, under its `owner/name#N` id rather than hidden or misnamed; a claim
on it refuses, so it reads as present but not takeable from this store.

```bash
soma graph frontier <root>         # open, unassigned, unblocked, over the whole
                                   # membership subtree; GraphStore.readSubtree
                                   # confirms (§2.4)
soma graph node <id>               # read one node, BODY INCLUDED — the walker's
                                   # first read must not need the tracker's CLI
soma graph list [--repo <ref>] [--root <id>] [--state open|closed|all] [--limit <n>] [--cursor <opaque>]
                                   # one bounded, read-only page of nodes from one
                                   # repository or one root's subtree
soma graph claim <node>            # assign, re-read, tie-break on race
soma graph release <node>          # identity-bound self-release: abandon your
                                   # own claim (the claim-race loser's
                                   # DELETE-self, promoted to a verb); only
                                   # ever unassigns the acting identity
soma graph abandon <node> --reason-file <path>  # close as not planned with an `abandoned`
                                   # receipt; no probes, dependents stay blocked
soma graph add <root> ...          # create node (+ edges) — additive, structurally
                                   # validated; --checkpoint is REQUIRED, since a
                                   # node without one can never close and no verb
                                   # attaches one later. Every --blocked-by is read
                                   # before the node is created; every edge is
                                   # written before the node is attached to its
                                   # parent, and an edge that still fails leaves
                                   # it unattached, on no frontier (#740).
                                   # --once <marker> (GitHub; needs --label): if one
                                   # node under the first label, by the acting
                                   # identity, has <marker> as its body's last line,
                                   # files nothing and reports it ("existing": true);
                                   # two such nodes, or a failed listing, refuse.
                                   # Otherwise <marker> becomes the last body line.
                                   # The guard lists, then creates: two concurrent
                                   # callers can both file, and the next --once then
                                   # refuses with once-ambiguous.
                                   # --once <marker> --dry-run runs the same lookup
                                   # and writes nothing: {"found":true,"repo","node",
                                   # "parent"} (parent null when unattached) or
                                   # {"found":false}; ambiguity and a failed read
                                   # refuse as --once does. --dry-run needs --once.
soma graph link <node> [--blocked-by <ref>]... [--parent <id>]
                                   # add blocking edges to an existing node, cycle
                                   # check included; an edge it has is skipped;
                                   # --parent then attaches an unattached node,
                                   # only once every edge landed (#740)
soma graph chart ... [--serves G<n>] # create a typed graph root; GitLab requires
                                   # --home-project <group/project>
                                   # --once <marker> [--dry-run] (GitHub; needs
                                   # --label): the same lookup as add --once; a found
                                   # root is printed with "existing": true and
                                   # nothing is charted, otherwise <marker> becomes
                                   # the last body line ("existing": false).
                                   # --dry-run prints {"found":true,"repo","node",
                                   # "parent"} or {"found":false} and writes nothing.
                                   # Lists, then creates, like add: two concurrent
                                   # callers can both chart, and the next --once then
                                   # refuses with once-ambiguous.
soma graph close <node>            # runs declared probes; refuses a hollow close;
                                   # refuses an already-closed node, --dry-run too;
                                   # --dry-run lists command probes without running
                                   # them, --dry-run --run-probes runs them (#1103);
                                   # --gist records the map index's one-line entry
soma graph audit <root>            # what the gates cannot see: closed nodes with
                                   # no receipt (a tracker-side close — the gate
                                   # never ran), open nodes that can never close,
                                   # open nodes declaring a full-suite command probe
                                   # (#1106), build briefs not ready, claimed nodes in flight,
                                   # probe-registry entries whose cwd is gone or that
                                   # no open node in the repo uses (node #1107; --verbose names
                                   # the nodes that do use one; a probe without its
                                   # own cwd resolves against where audit runs)
                                   # — the root included, so
                                   # a standalone node is audited too. Read-only: it
                                   # names, the human acts.
soma graph decisions <root>        # the map's decision index, DERIVED from close
                                   # receipts (gist + link per closed node);
                                   # --write splices it into the map body between
                                   # <!-- soma:decisions:begin/end --> markers and
                                   # refuses when they are absent
soma graph rule <node> --text <ruling>
                                   # append a dated ruling to the node body under
                                   # ## Rulings, before the typed block; also
                                   # --text-file; append-only (cortex#2829)
soma graph file-proposal <proposal_ref>
                                   # file the node a soma-home proposal file
                                   # describes; idempotent by a body marker
```

`soma graph chart ... --serves G5` links the map to a goal by writing
`"serves": "G5"` in the root's `soma:work-graph-node` typed block.
`soma graph node <root>` displays it in text and as `node.serves` in `--json`.
The ID must match `^G\d+$`; malformed IDs refuse before creation. The goal's
record lives only in `<soma-home>/profile/goals/G<n>.md` (`SOMA_HOME`, otherwise
`~/.soma`). Unknown or non-active goals (`draft`, `paused`, `achieved`, `dropped`)
produce one stderr warning naming the ID and state, and chart still succeeds.
No goal wording is stored in the tracker or printed in the warning.

`serves` belongs on the map root only (D10): `add --serves` and `link --serves`
refuse, and descendants neither inherit nor override the field. There is no
verb for setting it on an existing root. Roots without it read as before, with
no goal lookup or warning. VSAs can carry the same ID in authored frontmatter
as `serves: G5`; their parser preserves it and applies the same advisory check.

When the target repository has a root `VSA.md` on its default branch,
`soma graph add` requires a citation for `task` and `build` nodes. Pass
`--isc ISC-1` for a criterion listed there. Repeat the flag for additional
criteria. If none applies, pass `--isc-none "reason"` with a specific reason.
You can also put a line such as `Serves: ISC-1, ISC-2.` or
`ISC: none (routine maintenance)` in the body and omit the flags. Soma
checks cited IDs against the default branch before filing.

Audit's `build-brief-not-ready` finding reports every open `kind: build` node
missing the exact `## Deliverable` or `## Acceptance criteria` heading, or
containing the literal `[NEEDS CLARIFICATION]` marker anywhere in its body.
Headings are matched as whole lines (trailing spaces/tabs and CRLF are accepted).
JSON returns `buildBriefNotReady: [{ id, missing: ["## Deliverable", …] }]`;
`missing` names each absent heading and any clarification marker found. Other
kinds and closed builds are excluded. This judges structure, not criteria
quality. The existing subtree bodies supply the check without extra node reads.
`graph add --kind build` refuses a body missing either heading, and `graph add`
refuses the marker for every kind, as `file-proposal` does; both name each item
and file nothing. A missing `Live probe:` line is left to audit. `graph edit` and
the store check nothing, so a consumer such as ranger may refuse to execute a
not-ready node at walk time.

`soma graph audit <root> --scope build-brief-not-ready --json` checks only that
finding and reads no comments. It returns `repo`, `root`, `nodes`, and
`buildBriefNotReady`; unchecked finding fields are absent rather than empty.
Without a scope, all existing findings remain. GitHub receipt scans read up to
20 nodes' comments per request, with at most four batches in flight, following
each node's pagination to completion. Stores without batch reads retain bounded
individual reads; GitHub also falls back to these when GraphQL quota is exhausted.

`soma graph rule <node> --text <ruling>` (or `--text-file <path>`) records
the principal's ruling where a resumed worker reads it: walkers brief workers
from the node body, never from issue comments (cortex#2826). The verb appends
`- <YYYY-MM-DD HH:MM> (<acting login>): <ruling>` under a `## Rulings` section,
creating the section just before the node's typed block when it is absent. The
time is UTC. A multi-line ruling is one entry, its later lines indented two
spaces. Rulings are append-only: earlier entries stay byte-identical, and no
verb edits or deletes one. The verb refuses, and writes nothing, for a closed
node, an empty ruling, a line that looks like a Markdown heading, a
`<!-- soma:` marker, or a typed node whose raw body has no readable typed
block. It writes through the store's raw-body path, then reads the body back
and fails when it differs. The forge offers no conditional body write, so a
body edit landing between the verb's read and its write is lost, as with
`decisions --write`; the read-back only proves the verb's own bytes landed.
`--json` prints `{ repo, node, ruling: { at, by } }`.

`soma graph file-proposal <proposal_ref>` files the follow-up node a producer
(Errata first) proposed and the principal approved (soma#903 D6, D9). cortex
runs it on approve and never parses the file; the schema lives only in
`src/proposal-file.ts`. The ref is `soma:proposals/<ref>.md`, the run
envelope's form, or a bare `<ref>`; both read `<soma-home>/proposals/<ref>.md`
(`SOMA_HOME`, otherwise `~/.soma`). The ref is percent-decoded first, and a
path that leaves `proposals/`, lexically or after realpath (a symlink out),
is refused. The front-matter is strict:

```yaml
---
proposal_kind: deterministic-check # | reviewer-standard | navigation-pointer | information-access | rule-memory
landing: the-metafactory/soma      # owner/repo; the verb trusts it as written
map_root: 787                      # positive integer
title: One line
checkpoint: errata-<cluster-key>
cites: [E3, E7]                    # non-empty, Errata ids
---
The node body.
```

A `deterministic-check` is filed as `kind: build, autonomy: propose` and its
body must pass the `build-brief-not-ready` check; every other kind is filed as
`kind: grilling, autonomy: approve` and only the `[NEEDS CLARIFICATION]` marker
refuses it. The verb appends `<!-- soma:proposal-ref: <ref> -->` to the body
and refuses a body that already carries one. Before filing it reads the whole
map, closed nodes included: a node carrying the marker is returned and nothing
is filed (exit 0). When no map node matches, a live, fully paginated repository
scan checks for a marked issue left unattached by a failed membership write.
A marker alone does not authenticate a proposal: every matching node must have
the authenticated filer's API-reported author before it can be returned or
attached. A foreign or missing author, an unreadable acting identity, or multiple
matches refuses the operation before any write. A retry attaches an authenticated
existing issue through `WorkGraph.attach`, then returns its ref with
`created: false`. A failed scan or attachment refuses another
creation; a node under another parent is never moved. Discovery reads the
forge rather than a search index or local receipt, so a process restart keeps
the same retry behavior. The create goes through the same `WorkGraph.createNode` as
`add`, so a refused write or an unreadable map exits 1 with the forge's
reason. It prints the node ref (`owner/repo#N`); `--json` prints
`{ "ref": "owner/repo#N", "created": true|false }`.

`close` enforcement lives in the **installed** soma binary, never the dev tree
(#483 clause 5). Bypass via raw `gh` remains visible-but-unprevented in
phase 1 — but no longer *undetected*: `audit` reports every closed node whose
comments carry no close receipt, which is exactly the signature a tracker-side
close leaves (including GitHub auto-closing a node when a PR whose body holds
a closing keyword before the node's number merges — observed live on #588, two
seconds after #590 merged, `commit_id: null`. The keyword was past-tense prose,
"my first attempt closed #588", which GitHub parses like any `Closes #N`; #600).
A close run from a dev
tree warns on stderr rather than refusing — refusing would make the primitive
undevelopable, and the warning keeps the gap visible state rather than silent.
Every receipt also stamps `closedWith` — tool version, source tree, best-effort
commit — because "merged" and "enforced" are different dates (§1 clause 5 puts
enforcement in the install), and a receipt must say which rules produced it.

The `decisions` verb exists because the map is an **index, not a store** — and
until it, the index was hand-maintained prose kept honest by discipline alone,
which demonstrably drifted toward restating. Derived from receipts, a decision
lives in exactly one place (its node's receipt, via `--gist`) and the map body
carries a projection nobody edits by hand. The verb owns only the span between
its markers, never the prose around it, and refuses when the markers are absent
rather than guessing where an index belongs in prose it does not own. The
orienteer body template ships both markers as of 0.16.0 (#621); until then it did
not, so every map charted from it failed its first `--write` until someone
hand-patched the body. The refusal now covers what it was meant to cover —
hand-rolled bodies and maps charted before the fix.
`--write` is a read-modify-write with no compare-and-swap (GitHub offers none
for issue bodies): a concurrent hand edit to the *prose* can be clobbered by the
re-write. Accepted — the map body is low-contention, the span is derived state
that regenerating repairs, and the alternative is a lock the backend cannot
express.

HITL closes are two-phase, inside the same verb rather than a sixth one:
`close --propose` posts the proposal comment and stops; `close
--proposal-comment <id>` reads its reactions and derives the receipt. Two seam
addenda fell out of implementing it (#498), both the same class as the
`CreateNodeSpec` addendum on #497:

- `GraphStore.readComment` — conjunct 3 needs the *proposal's* author from the
  API, and the two phases are separate process invocations, so the author must
  come back from the backend rather than ride on the command line where it
  would be caller-authored.
- The parent edge reads from GitHub's dedicated **REST** `GET
  /repos/{repo}/issues/{n}/parent` endpoint. The ordinary issue response carries
  no `parent` key, and treating it as authoritative would silently degrade
  conjunct 4 from "the graph root's author may ratify" into "a ticket's own
  author may ratify its close". Keeping this one-edge read out of GraphQL also
  removes a separate quota dependency from every `readNode`. When a subtree's
  normal GraphQL observation is rate-limited, the membership walk restarts
  wholly through paginated REST `/sub_issues` reads, preserving depth-first
  order and whole-state confirmation at the cost of one child-list request per
  visited node plus blocker hydration. That fallback may blend observations
  across more calls; it is availability after quota exhaustion, not the normal
  coherence or latency path.

### 2.7 planSteps bridge

`planSteps[]` stays the within-run execution checklist. A plan step may carry
an optional `nodeId` reference and then **derives its status from the node** —
one work item never has two authoritative homes. This is a contract on the
Algorithm runner, not just prose: `updateAlgorithmPlanStep` MUST refuse a
direct status write on a bridged step — status arrives only by re-deriving
from the node, read via `GraphStore.readNode` (surfaced as
`soma graph node <id>` for CLI callers). The FeatureRegistry rule in
`docs/algorithm-execution-modes.md` is correspondingly narrowed to "no
parallel work registry **at the same scope**" (#484).

**Implemented** (#501). The spec named one write path to refuse. The run has
three *mutation helpers* that can reach a step's status, and each is handled — but
be precise about what that buys, because the first version of this section claimed
exhaustiveness on the strength of a hand-made list that had missed one:

> The invariant is enforced at the **mutation layer, not in the type**, and the
> mutation layer is a set of speed bumps rather than a seal. Two holes — the
> second demonstrated by a test, the first following from the signature:
>
> - `writeAlgorithmRun` is on the public barrel and takes a whole run, so a caller
>   can construct an `AlgorithmRun` literal with a bridged step and a hand-written
>   `done` and persist it.
> - `setAlgorithmPlan`'s un-bridge refusal is **per-call**. Removing the step in
>   one call and re-adding it unbridged in the next reproduces the end state the
>   single-call refusal rejects; nothing sees across two calls.
>
> Only moving `status` out of a bridged step's shape would actually close these,
> and that is a larger change than #501.

So the accurate claim is narrower than "one write path": a bridged step's status
cannot be forged **incidentally**. A re-plan that happens to omit a `nodeId`, a
VSA sweep that flushes every open step, a routine `--status done` — each is caught,
so a step's authority is never demoted as a side effect of something else. A caller
who sets out to un-bridge a step can still do it, and the end state is honest: the
step no longer claims a node backs it.

- `updateAlgorithmPlanStep` — the per-step write. **Refuses** on a bridged step.
  `applyAlgorithmBatch`'s `step` operation routes through it, so it is covered by
  construction rather than by a second check.
- `setAlgorithmPlan` — replaces `planSteps[]` wholesale with caller-authored
  status. **Refuses in both directions**, which took two passes to get right:
  - an *incoming* step carrying a `nodeId`, since bridging is not a planning act
    and a bridged step must not be authored into existence with a status that
    never came from its node; and
  - an incoming step reusing an *existing bridged* step's id, which silently
    dropped the bridge and left `updateAlgorithmPlanStep` willing to accept a
    hand-written `done` on a step a reader still believed was node-derived.

  Dropping the step from the plan entirely stays legal: the step ceases to exist,
  so nothing claims a node backs it. What is refused is the id surviving with its
  authority quietly removed.

  Note what that costs, since it is easy to read this section as stricter than it
  is: **dropping the step also clears the VERIFY gate**, because a removed step
  gates nothing. The "open bridged step holds the run short of VERIFY" property
  below is therefore a cost a caller can decline, not a lock — and the removal is
  neither refused nor recorded.
- The VSA sync's VERIFY sweep — flipped every open step to `done` from the VSA's
  phase alone. A whole-run map has no single step to refuse for, so
  `markUnbridgedPlanStepsDone` **skips** bridged steps instead of throwing.

- **Binding is a derivation.** `syncBridgedPlanStep(run, stepId, report, {bind})`
  is also how a step first acquires its `nodeId` — attaching the reference
  without deriving would leave the step bridged while still reporting its stale
  hand-written status, which is worse than two homes: it is none. `bind` does not
  license **re-homing**, either; an already-bridged step refuses a different node,
  or the one caller that always passes `bind` would make the mismatch check
  unreachable and a typo'd `--node` would move a step silently.
- **`BridgedNodeReport` is `Pick`ed from `NodeState`**, not re-declared to match
  it. Hand-written, its `blockedBy?` was optional where `NodeState`'s is
  required — a report missing the field type-checked and derived `open` where the
  node was `blocked`, a fail-open `tsc` could not see.

`status` on a bridged step is therefore a **cache** of the node's reported state,
and the derived `evidence` names the node and the derivation moment: a derived
status that is indistinguishable from a written one has the gate's shape without
its effect.

## 3. Receipts by autonomy class

**No caller hands `WorkGraph` a receipt** (DD-16 Amendment B, #1462).
`WorkGraph.close(ref, request, effects)` takes a request, runs the declared
probes, derives the evidence and the attestation, and builds the receipt itself.
A request may carry informational evidence only: a kind that closes the node's
autonomy class is refused, because a finished receipt cannot show which evidence
was derived and which was typed.

The outcome is a value: `closed`, `refused` or `preview`. A refusal names its
reason and carries its facts; the CLI owns the wording, the flag names and the
file reads. The rules run in this order, and all but the last three run before
any probe:

1. `node-closed`
2. `reserved-evidence`
3. `resolution-unreadable`, `resolution-empty`
4. `receipt-too-large`
5. `resolution-missing` (a preview reports this in its verdict instead)
6. `probes-blocked` (a preview reports this in its verdict instead)
7. `vetoed`
8. `not-closable`: `assertCloseTarget` against a fresh read of the node (a
   preview judges the first read, in its verdict)

`effects` is what a close needs from the machine: the runtime check, the probe
registry, the probe runner, the probe directory and tree reads, the tool stamp
and the clock. The flow trusts them, so a caller supplying a dishonest runner
gets a dishonest receipt; the installed binary stays the trusted base (§1 clause
5). Posting a proposal (`close --propose`) is not a close request: it is an
additive comment that closes nothing.

### 3.0 Every close carries prose

**Status: enforced**
([#588](https://github.com/the-metafactory/soma/issues/588)), in
`assertClosable` (on the receipt) and the `WorkGraph.close` flow (before the
probes).

A close has two halves: the receipt, written for machines, and the **resolution**
— why this node resolved the way it did, in prose. The second is the half a later
reader actually reads. It was doctrine with no implementation until
[#556](https://github.com/the-metafactory/soma/issues/556): `--body`/`--body-file`
fed `--propose` only, so recording a resolution the documented way meant reaching
past the verbs to `gh issue comment`, which made the one artefact humans consume
the one artefact with no contract, no repo resolution and no backend abstraction.

The rule:

| Path | What satisfies it |
| --- | --- |
| `auto` close | `--resolution-file <path>` |
| HITL **bare** close | `--resolution-file <path>` |
| HITL `--propose` → `close --proposal-comment <id>` | the proposal body, already posted |

One exemption, and only where prose demonstrably exists: the proposal body **is**
the resolution, and requiring a second would post the same thing twice. A bare
HITL close has no proposal — it is the normal single-operator route (§3.2) — so
it carries prose like any other. Exempting HITL wholesale would let a `grilling`
node whose entire output is a decision close with no human-readable half, while
an `auto` node that merely ran `bun test` was refused for the same omission.

**Folded into the receipt comment**, not posted beside it: `CloseReceipt.resolution`
is rendered above the receipt, and the backend's `close` posts one comment from
it. Posted separately, both orderings lose something — before the probes leaves
an orphan resolution on a node whose close then refuses; after them leaves a
receipt whose prose failed to post. Folded, neither state is reachable. The cost,
accepted: prose cannot react to probe output, because it is written first.

**This conjunct is a forcing function, not evidence.** The other three check
facts a session could not fake — a checkpoint is attached, a probe ran, a pointer
resolves. This one checks that *something was written*, and no machine can check
that it says anything. Adopted knowingly. Stating it plainly is load-bearing: a
conjunct described as verification when it is a prompt to write something is the
self-declared verification DD-16 exists to refuse.

`WorkGraph.close` refuses **before the probes run**, so a missing paragraph costs
nothing rather than a 900-second `bun test`; `assertClosable` refuses again on
the receipt, which is also how a dry run reports it. `--dry-run`
renders the prose and writes nothing. `--propose` with `--resolution-file` is
refused rather than silently preferring one.

### 3.1 AFK (`auto`)

`soma graph close` runs the node's declared probes and requires **≥1
agent-external evidence entry** (`probed` / `tested`: command exit codes, URL
responses, git state). `judged` evidence (e.g. adversarial review) may inform,
never suffices alone. The receipt proves *existence + probe passage, not
quality* — sound because `auto` work sits below the irreversibility line;
quality ratifies when a downstream HITL node consumes the artifact (#485).

An `auto` close must also cite a CI check run (`--ci
<checkRunId>@<headSha>`). On GitHub, the store verifies `conclusion: success`
at the cited SHA when the bridge reads the node back. Check-run conclusions
are written only by a GitHub App (GitHub Actions), so an issue editor who holds
no push/CI-trigger authority cannot fabricate one. The GitLab store records
the citation but does not independently verify its conclusion or SHA. Its
`auto` close is therefore not an independently verified gate yet.

**Detection, not prevention.** Both the run id and the SHA are supplied by the
closer, so a collaborator who *can* push and trigger CI can still mint a passing
run on a trivial commit and cite it. The binding refuses the fabricated-run
forgery (the common, issue-only-editor case); it does not replace
checkpoint-owned verification of what the probes actually ran against.

**A dry run lists command probes; it does not run them** (#1103). `--dry-run`
runs every gate that needs no command: the resolution, the closed-node refusal,
the registry and probe-tree gates on each probe, the CI citation, the proposal
veto, the attestation, and the non-command probes (`artifact-exists`,
`git-ref-exists`, `git-merged-into`, `url`), each bounded by a fixed timeout.
A command probe that passes its gates is reported as `would run: <run> in <cwd>,
bound <timeoutSec>s` and stays `specified, not run` in the previewed receipt; the
verdict reads `would be ACCEPTED pending N command probe(s)`, or `would be
REFUSED` for any refusal reachable without running them. A dry run never reports
an unrun probe as passed. `--dry-run --run-probes` runs the command probes too,
for the full parity check with the write; `--run-probes` without `--dry-run` is
refused, since a close always runs them. The cost that made this the default: a
dry run of a node declaring its full suite ran that suite for ten minutes on a
loaded host, after its PR had merged green.

### 3.2 HITL (`propose` / `approve`)

A HITL node **closes on the closing session's say-so**. The human in the loop is
the person running the session; requiring a second party to ratify named no
consumer where one person walks the map, and the rule did not verify those closes
— it prevented them (#499 is the worked example: finished, merged, evidenced work
that the gate refused, protecting nobody).

What remains:

- **The proposal flow is available, not required.** `close --propose` posts a
  proposal and `close --proposal-comment <id>` reads its reactions, for when a
  second opinion is genuinely wanted. Ratification is admissible evidence; its
  absence is not a defect.
- **An explicit refusal is surfaced, not enforced.** With `--proposal-comment`, a
  👎 from the graph root's author on that comment refuses that close, naming who
  refused.

  A reminder, not a control. It lives in the `WorkGraph.close` flow, as a typed
  `vetoed` refusal read after the probes, and not in `assertClosable`, because it
  is not a contract rule (DD-16 Amendment B). Its limits are not a closed list: a
  bare `close` reads no reactions; nothing binds a new proposal to
  a refused one; and it needs the root author to resolve, so where the root walk
  fails nothing refuses, silently.

- **A 👍 reaction is the only ratification (#525).** Literally that reaction —
  matched on `+1`, so no other emoji ratifies, and (per the rule above) any
  non-proposer's counts, with *whose* it is affecting `attestation` rather than
  admissibility.
  This section once admitted a second form — a principal-authored *comment*,
  winning over the 👍 when amending — and the seam carried a `"comment"`
  ratification kind nothing produced. It is withdrawn, not unimplemented: with
  ratification demoted from gate to label, deriving approval from free prose
  would let a root-author reply of "hold on, not this" produce `verified` on the
  one field the phase-2 auditor recomputes. A 👍 is a deliberate, unambiguous
  gesture; prose is not.

  The amendment rule it served is **caller discipline, not a structural
  guarantee**. Ratification is read from the comment id passed to
  `--proposal-comment`, so an amended proposal inherits nothing *when the new id
  is the one passed*; passing the superseded id ratifies from the superseded
  proposal, and nothing in the runtime rejects it. Same class of limit as the
  refusal one named above — nothing binds a new proposal to a refused one — and
  it has the same root: no verb binds a proposal to the one it supersedes.

- **The receipt distinguishes the two cases.** A ratified close records the
  proposal and ratifier; a bare one records their absence in
  `attestationFacts.reasons` ("no proposal comment recorded", "no ratification
  found"), alongside root authorship, confinement and `attestation`.

The removal is unconditional — it is not scoped to single-operator deployments.
A deployment wanting closes gated on a second party's approval does not get that
from this primitive; it gets a record of whether one happened.

#### Deriving `attestation` (#502)

`attestation` is **derived at close time, never configured**. There is no flag,
no policy field, no provisioning step that turns verification on: an adopter
with real credential isolation gets `verified` automatically, one without gets
honest `unverified` forever, and neither configures anything (§1 corollary —
derived over declared). Soma ships the rule, not the provisioning recipe.

`verified` asserts a **trust** claim — *a human the agent cannot impersonate
ratified this* — not merely that two logins appear. All four must hold:

1. **Backend attests** — `GraphStore.attestation === "verifiable"` (§2.5).
2. **Confinement** — the store's own probe set (`GraphStore.checkConfinement`,
   §2.5) finds no credential on that store's forge other than the acting
   identity reachable from the session. On GitHub: the token env stripped
   (`GH_TOKEN` and friends), then `gh auth status --hostname <host>`,
   `gh auth token --hostname <host>` and the `gh:<host>` OS keychain item. Each
   On GitLab: token env stripped, then `glab auth status --hostname <host>`,
   `glab config get token --host <host>`, config readability, and admin/sudo
   impersonation checks. Each forge supplies its own set (#537 D2); a set
   shaped for one forge never runs against another. **Downgrade-only:**
   reachability forces `unverified`; non-reachability never manufactures a
   `verified` by itself.
3. **Distinct authorship** — ratifier author ≠ proposal comment author, both
   read from the API author field, never from body text.
4. **Authorized ratifier** — the ratifier is the **author of the graph's root
   node**, reached by walking native parent edges up from the closing node.
   Deliberately not a configured binding: a configured one is agent-writable,
   and once the gate keys on *which* human, a rewritable binding is a forgery
   path — the agent may point it at an account it controls — not merely an
   authorization question. Root unreachable, or root authored by the acting
   agent identity → `unverified`.

Any conjunct failing yields `unverified`. `attestation` is a **label, not a
gate**: `close` proceeds either way. Refusing on `unverified` would deadlock
the bootstrap — the nodes that establish credential separation are themselves
`approve`-class, so they could never close.

The receipt records the **facts, not just the verdict**: proposal comment id +
author, ratifying comment/reaction id + author, root node id + author, backend
capability, and the confinement check's probe set, result, and timestamp.
Every input except the confinement result is re-derivable from the tracker
indefinitely; the session's credential topology is not, so an unrecorded check
leaves a future reader unable to tell *why* a receipt was unverified — wrong
ratifier and reachable-keyring have different remediations. The phase-2 close
auditor (§5) recomputes conjuncts 1, 3 and 4 from these fields — all
tracker-derived, all beyond the agent's reach — and reopens on mismatch.
Conjunct 2 is **not** recomputable: it is a session-asserted fact, and the
auditor can confirm only that a check was recorded, never that its result was
true.

#### Honest limits

- **Co-resident credentials are invisible at the tracker.** Distinct authorship
  alone cannot separate "the principal reacted" from "the session reacted as
  the principal". #496 is the worked example: clean, API-attested authorship
  separation, correctly closed `unverified`. Conjunct 2 catches this at
  runtime; the standing deployment invariant remains §5 — the principal's
  credential never enters an agent session — tracked as its own node (#511).
- **Conjunct 2 is a detector, not a defence.** It runs inside the environment
  it judges, so §1 clause 5 does not hold for it. An agent that shims it fakes
  confinement — and in exactly the deployment where the check would have
  failed, the credential the session can reach is the credential that produces
  the 👍. Conjuncts 3 and 4 then pass on a reaction the session made itself, so
  a shimmed check yields a **fully forged `verified`**, not a mislabelled one.
  The check earns its place by catching the honest-but-unisolated case
  automatically — today's case, and every adopter's until they isolate — and
  buys nothing against a session that sets out to subvert it. It is therefore
  necessary and never sufficient: it may lower `attestation`, and it may not,
  on its own, raise it.
- **What `verified` rests on.** Its trusted base is two facts the runtime
  cannot check: the §5 deployment invariant (#511) and an unshimmed installed
  binary (§1 clause 5). Conjunct 2 establishes neither. Read `verified` as
  *the four conjuncts held, under a deployment where that base is believed to
  hold* — which is why the receipt records facts rather than a bare verdict:
  where the base is later found not to have held, the recorded facts are what
  a re-audit re-judges.
- **Degraded mode:** whenever any conjunct fails, HITL receipts carry
  `attestation: "unverified"` — on **every** such receipt, visible state, never
  silent theater (#492 correction 4).

### 3.3 Budget circuit breaker

An optional per-node `budget` (`{ tokens?, agentInvocations?, wallClockMin? }`)
is a deterministic cap read at claim/execution time: exceeding it flips the
node to blocked with a budget-exhausted label. It is a circuit breaker, not a
scheduler (r3 evidence, folded from #485 fog).

## 4. Autonomy policy attachment

- The action-taxonomy policy (reversibility × blast radius →
  `auto` / `propose` / `approve`, per `docs/autonomy-hitl-design.md`) is a
  typed document under the existing `soma policy` inspection surface
  (`docs/governance-event-runtime-policy.md`) — no parallel policy registry.
- The policy maps node categories to a **minimum** class (comms, credentials,
  main-branch writes, self-governance ⇒ `approve`); declared classes are
  clamped never-below-floor.
- **Asymmetric mutation:** tightening (`auto → propose → approve`) is additive
  — free after structural validation, the agent may self-tighten. Loosening is
  a consuming mutation on the gate itself — the most-gated write there is:
  identity-bound `approved` evidence, fail-closed.
- The **probe registry** (§2.2, DD-16 Amendment A) is a typed document on this
  same surface — declared `command` literals (`run` + `cwd`) and `url` hosts,
  scoped by repo identity, held in soma-home
  (`~/.soma/policy/probe-registry.json`, read by `soma policy probes`). It is an
  authorisation list, not configuration: adding an entry is the adopter saying
  "I allow this command on this machine", so it follows the same
  asymmetric-mutation rule as the autonomy floors — tightening is additive,
  loosening is identity-bound and fail-closed. In practice that means the write
  is the adopter's hand: `soma policy probes` reads, and there is no verb that
  adds an entry.
- Graph-mutation events are an inspection surface beside `governance_event`.
  Enforcement sits where mutations are applied (the active content-addressed
  CLI runtime for `graph close`, auditor
  in phase 2) and never executes from the tree it guards.

## 5. Execution story: tracker + Claude Code harness

The chosen host (#486): tracker issues are the graph surface, Claude Code
sessions are the node executors, soma supplies the verbs.

- **Identity:** a dedicated GitHub **machine-user account + fine-grained PAT**
  scoped to the repos (machine account over GitHub App: App bots cannot be
  issue assignees, and claim-as-assignee must survive). Agent sessions run
  with `GH_TOKEN` = the bot PAT; the principal's credential never enters an
  agent session — the principal acts only as themself via GitHub UI/CLI.
- **Tick, phased:**
  - *Phase 1 (day one):* human-triggered sessions claim frontier nodes; AFK
    research fans out as subagents inside them. The graph advances only when
    the principal starts a session.
  - *Phase 2 — gated on the bot identity existing:* a scheduled tick claims
    `auto`-class frontier nodes headlessly. Each claim is announced to Discord
    with a **60s 👎 veto window**; silence proceeds; terminal states never
    auto-resume (operator verbs only). No autonomous graph-mutation under the
    principal's credentials, ever — read-only ticks may run under any
    identity, token-gated read-only. The tick runs `command` and `url` probes
    under the **same** registry gate as an interactive session (§2.2) — the
    registry answers *whose code this is*, and headlessness changes who is
    watching, not what is authorised. A tick machine with no registry refuses
    those closes rather than running them.
- **Close audit (phase 2):** a GitHub Actions auditor fires on issue-close,
  re-verifies structurally checkable evidence from the close receipt's
  pointers (commit SHAs, CI run URLs, comment IDs, probe outputs), and reopens
  the node with a failure label on mismatch — derived state over declared
  state, running where the agent has no hands.
- **Checkpoint record in Soma, receipt on the tracker** (#491): the typed
  checkpoint object stays in Soma's verification state; the close comment
  carries the checkpoint id plus externally checkable evidence pointers. The
  tracker never becomes a typed database; soma-home never becomes the
  authority.

### 5.1 Machine-account provisioning checklist

1. Create the GitHub machine-user account (one seat, org-invited).
2. Issue a fine-grained PAT: issues read/write + contents read on the target
   repos; no admin scopes.
3. Store the PAT where agent sessions resolve `GH_TOKEN` (env injection at
   session spawn, not in any repo or projection).
4. Flip HITL receipts from `attestation: "unverified"` to verified; phase-2
   tick and auditor unlock only after this.

## 6. First consumer: orienteer

Ships-with-consumer is structural (#484 clause 4): the primitive merges into
core only together with the **orienteer** skill (`src/skills/orienteer/`,
invoked `/orienteer`) — the wayfinder doctrine re-based onto the `soma graph`
verbs, versioned with them (#487). Upstream wayfinder changes arrive by manual
cherry-pick. Doctrine lines the prototype walk added (#492): scaffold nodes
attach below their spawning ticket, never to the map; work-kinds
(research / prototype / grilling / task) are orienteer vocabulary, not runtime
vocabulary.

### Reading selected map sections

`soma graph node <id> --section Constraints,Notes` selects H2 sections only.
Repeat `--section` to add names. Matching is case-insensitive; source order and
nested headings are preserved, and fenced examples do not split sections.
Missing sections fail explicitly. With `--json`, the response contains `repo`,
`ref`, and selected `sections`, without the full node body.

### Reading the close deadline

`soma graph node <id> --json` reports a top-level `closeDeadlineSec`: the
deadline `soma graph close` would run that node's probes under, from
`closeDeadlineSec(probes)` (max of 900 and the sum of each probe's own bound).
A caller sizes its own timeout from this field rather than a copy of the rule.
It is absent on an untyped node, which cannot close through the gate. The text
rendering and the `--section` form do not carry it.

### Editing node prose

`soma graph edit <id> --title "New title" --body-file brief.md` updates either
or both fields. Typed node metadata and GitLab routing metadata are preserved
byte-for-byte. A body file may contain prose alone or the unchanged metadata;
changed, duplicate, or unterminated metadata blocks are refused. This verb
does not change topology, autonomy, probes, or checkpoint rules. Existing
`graph link --parent` attaches unattached nodes; reparenting remains separate.

Close receipts keep a leading `## Resolution` heading supplied by the author
(including a subtitle), instead of prepending a duplicate heading.

### Listing nodes

`soma graph list --repo <ref> [--root <id>] [--state open|closed|all] [--limit <n>] [--cursor <opaque>] --json`
returns one bounded page: `{ nodes: [{ ref, title, status, kind, parent, url }], next }`.
`--state` defaults to `open` and `--limit` to 50, and a limit above 100 refuses
rather than clamping. `next` is opaque: pass it back as `--cursor` to continue
and stop when it is null. A page never repeats a row, and `next` is null only
where the listing ended, so an empty page is never a forge failure in disguise —
a failed read exits nonzero instead.

`--root <id>` pages that node's membership **subtree** in traversal order, the
root itself excluded, the way `frontier` and `decisions` scope to a root;
without it the page covers the repository. A row is a projection, not
`soma graph node`: `title` and `kind` come from the same typed block, while the
body and the edges stay unread. `kind`, `parent` and `url` are `null` when the
node or the backend has none, so a caller pages over a fixed row shape.

Both backends support it. On GitHub a page is one GraphQL read ordered by
creation, so a newly filed issue lands after the rows a caller already holds.
GitLab's work-item connection offers no creation order to key a boundary on and
its status filter runs locally, so a page may end mid-forge-page. The GitLab
cursor therefore records the forge page **and the ids already returned from
it**, and continuation skips by identity **inside that page**: a row filed or
deleted between two calls neither repeats a row the caller holds nor drops one
it has not seen, as long as both calls are still reading the same forge page.
That guarantee ends at a forge-page boundary, where the continuation is a
positional forge cursor: a filing or deletion that moves a row across the
boundary can repeat one row the caller holds or drop one it has not seen.
GitLab's work-item connection exposes no stable key to paginate on, so this is
a stated limit rather than a promise kept by the cursor; a caller that needs an
exact sweep re-reads from the first page. One GitLab call reads at most five
forge pages and returns what it found with a `next`, so a status that matches
little costs bounded reads rather than a walk over the project; a page that
finds nothing is a real page boundary, not a failure. A page that fills exactly
on a forge page's last entry continues at the next forge page, or reports
`next: null`, so the cursor never re-reads the page it just finished.

A `--root` page re-reads the subtree each time, so every row is reported at its
current state and paging a large subtree to its end costs one traversal per
page. Its cursor names the last row returned: a row that closed earlier in the
subtree shifts nothing, while the boundary row itself leaving the subtree
refuses rather than resuming at a guessed offset.

With a read scope the verb refuses a repository outside it **before any read**,
naming nothing from that repository, and a parent outside the scope is reported
`unavailable: true`. The verb reads only: no path in it writes.


## Scoped reads for consumers

Conversation tools must pass an explicit read scope. `--repo` selects a store;
it does not authorize its other repositories. Omitting read-scope flags retains
the existing unrestricted operator behavior. An empty library scope permits
nothing. Scope grants never come from graph edges or tracker text.

```sh
soma graph node 12 --repo gitlab:gitlab.example.test/group/project \
  --read-repo gitlab:gitlab.example.test/group/project --json
soma graph frontier github:github.com/example/project#1 \
  --read-repo github:github.com/example/project --json
soma graph maps --root github:github.com/example/project#1 \
  --read-repo github:github.com/example/project --json
```

`maps` accepts 1–100 explicit, fully qualified `--root` arguments from the
caller's configured inventory, and requires a scope. It does not enumerate an
account or invent a map registry. Roots are supplied by trusted caller configuration; Soma does not infer
map membership from free-form kind tags or require legacy roots to be typed. A denied root returns only its supplied
reference and `unavailable: true`, without opening its store. Permitted roots
return fresh node state and source links where the store provides them.

Repeat `--read-repo <forge>:<host>/<path>` for exact repositories or namespaces.
`--read-namespace gitlab:<host>/<group>` explicitly grants that GitLab namespace
and its slash-delimited descendants, never a similarly prefixed group or a
different host. The same flags are supported by `node`, `frontier`, `audit`,
`decisions`, and `list`. `list --repo` names what it lists; the scope is what
permits it, and an out-of-scope repository refuses before any read. Qualified forge and host identity is retained in scoped reports.
The library equivalent is `createGraphStore(repo, { repositories, namespaces })`;
backend constructors accept the same `readScope` option. Scope is snapshotted
when the store is created. Path matching is case-insensitive; namespace prefixes
end at a slash boundary. Scope does not supply write authority and grants none.
A scoped store refuses every write verb **before its first request**, so neither
the reads a write would perform nor any forge call reaches the transport.
`GRAPH_WRITE_VERBS` derives that set from the store's member table, which
classifies every `GraphStore` member as a read or a write, so a member added to
the interface fails the typecheck until it is classified. GitLab destination
checks still run on unscoped stores.

Stores first read edge identities from the permitted source, then authorize
each target before fetching its content or receipts. A denied blocker has
`status: "unavailable"`, no foreign status, and keeps its dependent blocked.
Denied parent references carry `unavailable: true`. Denied children are reported
in `unavailableChildren`; traversal reports aggregate them in
`unavailableMembership` with source and target identities. These omissions mean
the report is restricted to the permitted scope. A denied direct target fails
with a neutral unavailable error. Receipt batches are checked in full before
any request. Malformed or truncated scoped reads fail closed.

Scoped CLI operations are read-only, including refusal of `decisions --write`.
Scoped audit omits the machine-local probe registry, which can describe other
repositories. The caller still owns data policy, command timeouts, output
bounds, and validation before releasing results. A read scope does not grant
tracker write authority or prove permission for text already in a permitted
node body.
