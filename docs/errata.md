# Errata ledger and linker

An Errata records a principal rejection of a delivered output. Its anchor is
`sessionId` plus `rejectedTurnUuid`; it stores artifact paths and an optional
`passedBy` reference, never assistant output content. Complaints share feedback's
secret-redaction patterns and are capped at 2,000 characters after redaction.

Private state lives at `<soma-home>/memory/STATE/errata/ledger.jsonl`. Creation
and veto are appended events; a directory lock serializes allocation and append
across processes. A torn or invalid ledger refuses writes rather than risking
id reuse. A writer that dies holding the lock requires operator recovery; the
next writer times out rather than stealing the lock.

```sh
soma errata list
soma errata list --all --json
soma errata drop E2
soma errata triage
soma errata link-eval E1 --check '<command>' --rejected-fixture <path> --fixed-fixture <path>
soma errata close E1 --approve <token>
```

### Closing an Errata against an eval check

An Errata whose `passedBy` is not null was rejected after passing: a check
passed the delivered output and the principal rejected it anyway. Such an
Errata closes only when an eval check defends the fix. `soma errata link-eval`
records the check, the directory it was run from, and two fixture files,
resolved to absolute paths: the rejected artifact and the fixed one. A later
link replaces an earlier one until the Errata closes. Both fixtures must be
readable and different. An eval is linked by the command that runs it.

`soma errata close` copies both fixtures into a private temporary directory
while hashing them, so a later change to the linked files never reaches the
check. A fixture must be a regular file; a device or FIFO is refused. The
close runs the check twice through the shell, in the linked directory, with
`SOMA_ERRATA_FIXTURE` set to each snapshot's path; the snapshot keeps the
fixture's file name. The check must exit non-zero on the rejected fixture and
zero on the fixed one; a check that does not finish within 300 seconds is
neither and refuses the close. The close then appends a `closed` event with a
verification digest: SHA-256 over the check, its directory, both fixture paths,
their content hashes and both exit codes. A snapshot or a linked fixture that
differs from its hash after the checks ran, or a link that changes before the
close is written, refuses the close. The approved check itself decides its
exit codes, so the gate records that the principal's check failed on the
rejected snapshot and then passed on the fixed one; it does not prove why, for
example a check that depends on a warm cache. The checks run outside the
ledger lock.

A linked check runs only with the principal's approval of that exact check.
The ledger is data, and a Soma home passed with `--soma-home` may come from
elsewhere, so `close` without `--approve` prints the stored check, its
directory and both fixtures, with every character other than printable ASCII,
and backslash itself, escaped as `\u{..}`, and the close command to approve them, and runs nothing.
`link-eval` prints the same command for the check the principal just wrote.
The token is 16 hex digits of SHA-256 over the Soma home, the Errata id and
the link, including a random id each link gets, so
it approves one link in one ledger: a replaced link needs a new token, even
with the same check and paths. The printed command names the ledger with
`--soma-home`. An `--approve` on an Errata with no linked check is refused and
closes nothing. The check runs with the principal's environment.

Replay checks each `closed` event against the gate: a gated Errata needs a
link and a verification with the right exit codes. Replay does not
authenticate the digest, so a hand-written `closed` event with a made-up
passing verification is accepted. This residual is accepted: anyone who can
write the private (0700) ledger can already write any record in it.

An Errata with `passedBy: null` closes without a check, and runs its check the
same way when one is linked. A dropped Errata does not close. A closed Errata
still joins a cluster at triage, so the landed fix measurement counts its
complaint, but it never makes a cluster ripe or feeds a proposal.

The `eval-linked` and `closed` events are newer than the rest of the ledger: a
Soma release from before slice S7 fails to read a ledger that holds either
event. Downgrading after closing or linking an Errata means upgrading again
before the ledger can be read.

`linkErrataCandidate({ candidate, readTranscript, readRuns, readCloseReceipts })`
is read-only. The transcript reader defaults to a local JSONL file; the run
reader defaults to the Algorithm store. The last assistant UUID before the
complaint anchors the rejection. Edit, Write, MultiEdit and NotebookEdit calls
in that delivered response provide paths; tool-result user entries do not start
a new principal turn. Absolute paths under the transcript's working directory
are normalized relative to it.

Only structured Algorithm passes in the same session, before the rejected
turn, whose historical evidence names an artifact qualify. The close-receipt
reader supplies receipts attributable to the session's time window and the
files touched by their PRs. It returns `null` when attribution is ambiguous;
the linker reports `receipt-session-unattributable` for the caller to escalate
and considers no receipt passes. The latest qualifying pass across both kinds
wins; otherwise `passedBy` is null.

A missing transcript returns `unlinkable: transcript-missing` and reads no
checks. The caller can continue processing other candidates. Only a linked
result should be handed to `appendErrata(somaHome, result.errata)`.

## Triage

`soma errata triage` reads feedback candidates from the event log, including
rotated segments. Only `metadata.actor: "interactive"` with a nonempty
`redactedExcerpt` is eligible; other actors and missing excerpts count as
skipped. It never recovers raw complaint text from a transcript. Previously
judged event IDs are ignored, and overlapping triage jobs serialize their work.

An excerpt starting with `errata:` promotes directly, with backend
`explicit-marker`, version `1`. Otherwise headless `claude -p` classifies the
redacted excerpt as `promote` or `drop` with a short reason. The model is fixed
to `claude-haiku-4-5-20251001`; JSON schema output is validated again locally.
The invocation uses an empty temporary working directory, a replacement system
prompt, safe mode, no settings sources, no tools, no MCP servers, disabled hooks
and skills, and no session persistence. Authentication remains Claude's own.
No goal records or transcript content enter the classifier prompt.

Every verdict is recorded under caller `errata-triage` in the judge ledger,
with event ID, input hash, backend, CLI version (for `claude-p`) and link status.
The shared filesystem ledger lives in core (`src/judge-ledger.ts`); caller
registration and measurement remain in `src/router/judge.ts` behind the router boundary.
The caller starts in `shadow` for measurement; promotion is autonomous as
settled for node #849. Classification of the entire batch precedes any writes:
missing Claude, a nonzero exit or invalid output fails the run and leaves all
its candidates unjudged for the next attempt, including explicit markers.

Promotions go through the linker and private Errata append. Missing session or
transcript anchors count as unlinkable, and the verdict is still recorded.
The CLI cannot establish graph close-receipt session attribution, so its default
receipt reader returns `null`; Algorithm checks remain available. Callers can
inject an attributable receipt reader. If judgment persistence fails after an
Errata append, the next attempt reuses that rejection's session/turn/complaint
timestamp anchor. A vetoed Errata is preserved rather than recreated.

Each attempt calls the run-ledger funnel once with
`ran: {kind: "job", ref: "errata-triage"}`. Its `detail_ref` points at
`memory/STATE/errata/triage-runs/<run-id>.json`, containing outcome, timestamps
and promoted/dropped/skipped/unlinkable counts, never complaints or reasons.
The usual run-ledger configuration and outbox semantics apply. A failed triage
exits nonzero after reporting. Scheduling the daily invocation is operator work.

## Clusters

After a triage batch promotes, `clusterErrata` assigns every active, unclustered
Errata to a cluster (soma#785 Q15), appending one `clustered` event per Errata
to the same ledger. The cluster id is `EC<n>`; an Errata's `clusterId` never
changes afterwards. Keys, in order:

1. `check`: the same `passedBy` check and criterion (Algorithm run plus
   criterion, or close receipt).
2. `artifact`: a `passedBy: null` Errata sharing an artifact path with another
   null-link Errata, whether already clustered (in any cluster kind) or promoted
   in the same batch. Pending null-link Errata are grouped as connected sets
   over shared paths first, so three Errata on `a`, `b` and `a, b` form one
   cluster; a group touching an existing cluster joins it whole (the earliest
   cluster when it touches several). No judge is called. A linked Errata's paths
   never key a cluster.
3. `theme`: a null-link Errata nothing shares is given a theme by headless
   `claude -p` (same model and isolation as the verdict call). The judge sees the
   redacted complaint and the theme labels already in use; it reuses one or
   coins a new one. A label is at most 60 characters, one line, in Ivy's words.
   A label that quotes the complaint (the whole label, or any three consecutive
   words of it) is refused locally. Every theme verdict is recorded under caller
   `errata-triage` with `decision.verdict: "theme"`, the Errata and cluster ids
   and the label, before the `clustered` event is written. Labels match
   case-insensitively.

Clustering takes the ledger lock twice. First it applies and writes the
deterministic keys and lists the Errata nothing shares; then it releases the lock
while every one of those is judged, so readers never wait on a Claude call; then,
under the lock again, it re-reads the ledger and commits each verdict whose
Errata is still unshared (recording the judgment first). A verdict whose Errata
was dropped or keyed deterministically meanwhile is discarded. All themes of a
batch are judged before any theme is written. A judge failure, a refused label or
a judgment that cannot be recorded fails the triage run; the deterministic
assignments, already written, stand, and the themes are retried on the next run.
An explicit `errata:` marker therefore still promotes without Claude, but the run
reports failure until its theme is judged.

Ripeness (soma#785 Q16) is derived on read, never stored: a cluster is `ripe`
with one member whose `passedBy` is not null, or with two members whose
`complaintAt` dates, as Europe/Zurich calendar days, lie at most 30 days apart.
Dropped Errata are never clustered, drop out of their cluster's members and count
toward no threshold; a cluster with no active member is not reported.
`readErrataClusters(somaHome)` returns the folded clusters; the triage report and
`soma errata triage` output add `clustered`, `ripe`, `proposed` and `unroutable` counts.

`clusterErrata(deps)` accepts an injected clock, ledger reader and appender,
theme judge and judgment writer. `runErrataTriage(deps)` accepts an injected clock, event reader, classifier,
linker, Errata append, judge reader/writer and run publisher for deterministic
testing. Classifier input is only the redacted feedback string.

## Proposals

A ripe cluster becomes one proposal file the principal can answer (soma#785 Q17/Q20,
soma#903 D2/D3/D9). Triage proposes after clustering, so a cluster this batch made ripe is
drafted in the same run.

The ref is `errata-<cluster-key>-g<generation>` and it is the dedup key: the same ref while
Vigil's item is open updates that item, and a new generation is the producer's act. The
cluster key is the cluster's own spelling — `check-<passedBy kind>-<run or repo>-<criterion>`,
`artifact-<path>`, or `theme-<label>` — folded to `[A-Za-z0-9._-]`: accented letters to their
base, anything else to one `-`, runs of separators collapsed, ends trimmed. Every key gets a
16-hex-character SHA-256 suffix over its ordered field array, preserving identity when
punctuation, accents or field separators fold to the same readable head. The head is trimmed
to keep the whole slug within 80 characters. Already minted refs remain as recorded in the
ledger for delivery and answers. The file sits at
`<soma-home>/proposals/<ref>.md` with front-matter that `soma graph file-proposal` reads —
`proposal_kind`, `landing`, `map_root`, `title`, `checkpoint: errata-<cluster-key>` and
`cites` — and it is validated through that same schema before anything is written. A
`deterministic-check` body is a build brief naming the check that should have caught the miss;
every other kind is the question that settles the standard. Triage never files the node: on
approve, cortex runs `soma graph file-proposal`.

The retro-style reading (soma#785 Q22) runs only for ripe clusters, over the turn each member
rejected: the principal's prompt and that turn's own words and tool calls, redacted and capped.
The transcript path is the one the session's capture recorded, since an Errata keeps only the
session and the turn. The call is the same isolated `claude -p` as the verdict and the theme —
an empty working directory, a replacement system prompt, no tools, no MCP servers, no hooks, no
session persistence — and no goal records or Soma home instructions enter it. The draft is
refused locally when its kind is not one of the five, when a `deterministic-check` lacks its
check or its brief or another kind lacks its question, when any field carries 41 or more
folded characters of a member's complaint (soma#785 Q23), or when a field names the Soma home,
a cluster session's working directory, or an absolute local path (POSIX with two or more
segments, Windows drive or UNC), home-relative path or file URI. Repository-relative paths,
public links, slash commands such as `/correct` and single-segment routes such as `GET /api`
remain usable.
Every cluster of a batch is drafted before any file
is written, using at most three concurrent planning workers. One refused draft stops new
planning, waits for the in-flight workers, and leaves the whole batch for the next run
without committing a file. A filesystem failure during the subsequent commits can leave
earlier proposals committed; their delivery remains pending.

What a cluster is owed is folded from the ledger, never stored:

| Last mint | Answer after it | Newer Errata joined | Triage writes |
| --- | --- | --- | --- |
| none | — | — | generation 1 |
| `proposed` | none | any | nothing: the item is still open |
| `proposed` | `expired`, `dismissed` or `resolved` | yes | the next generation |
| `unroutable` naming a repo | — | yes | the report again |
| `unroutable` naming no repo | — | any | a memory proposal |

A `memory-proposed` event reads as `proposed` in this table, and the two share one generation
count. An `unroutable` event with no repo predates memory proposals; no run appends one now.

Registering an `unroutable` cluster's named repo in `errata.landing` releases it for a
proposal on the next triage run, without requiring a new Errata. An unroutable report
does not consume a proposal generation.

Triage appends the `proposed`, `memory-proposed` and `unroutable` events. The answer kinds — `resolved`,
`dismissed`, `expired` — are appended by the answer reader that drains Vigil's resolution
records; triage only reads them to decide what a cluster is owed.

Every committed `proposed` or `memory-proposed` event also represents pending delivery. The next successful run
carries all pending refs as `proposal_refs` on its `execution.run.finished`, in the
`soma:proposals/<ref>.md` form myelin requires. A failed batch, report write, or delivery
before spooling leaves those refs pending; retry sends the existing files without drafting
or incrementing their generations. Publication and acknowledgments serialize across jobs.
After publication or confirmed outbox persistence, triage writes private receipt markers
under `memory/STATE/errata/proposal-deliveries/<ref>.delivered`. An answer also establishes
delivery. A crash between delivery and the receipt can resend a ref; it never remints it.
The run-ledger funnel reports `spooled` when it confirms the exact envelope's outbox entry
after a send failure. An unreachable bus therefore keeps delivery in the outbox, and the
proposal file stays written once.

`proposeFromCluster(deps)` is the seam for one cluster: injected transcript reader, repo
resolver, draft judge, clock, ledger reader and appender. `planClusterProposal` decides and
drafts without writing; `commitClusterProposal` writes the file and appends the event.

### Memory-rule proposals

A ripe cluster with no close receipt and no working directory that names a repo is drafted as
one procedural memory note (node #1283). The same applies when the transcript is gone, the
directory has no `origin` remote or the remote is not on github.com. The draft call has the
isolation of the repo draft, and the same local checks refuse it: a quoted complaint, an
absolute local path, the Soma home or a session working directory. Each field is one line:
`title` (120 characters), `rule`, one claim (300), `recall_when` (200) and `reason` (240).

The file is `<soma-home>/proposals/memory/<ref>.md`, with the ref spelled as a repo proposal's
is. Its front-matter holds `landing: memory`, `checkpoint`, `title`, `rule`, `recall_when`,
`type: procedural`, `trust: assistant`, the member Errata ids with their Europe/Zurich complaint
dates, and `payload_hash`. The body ends with the note exactly as it would be written, between
tilde fences longer than any tilde run in the note; `payload_hash` is the SHA-256 of those bytes.
`soma graph file-proposal` refuses
the file because `memory` is not `owner/repo`, so its content never reaches a tracker. Delivery
carries only `soma:proposals/memory/<ref>.md`.

Triage never applies the draft: it writes nothing under `memory/` except its own ledger and
state. Applying an approved draft belongs to the W3 apply path, which does not exist yet.
A memory proposal counts in triage's `proposed` figure. `soma errata landed` does not measure it.

### Landing maps

Soma's config registers the maps a proposal may land on (soma#903 D11):

```yaml
errata:
  landing:
    the-metafactory/soma: 781
```

Each row has to read the way the proposal front-matter reads: `owner/repo` and a positive
integer root. The landing repo comes from evidence before any model runs — a member's close
receipt names its repo, otherwise the rejected turn's working directory answers with its
`origin` remote, and only a github.com remote names one. A ripe cluster whose repo the registry
does not register gets no proposal and costs no inference; one whose sessions name no repo at
all gets a [memory proposal](#memory-rule-proposals). For the unregistered repo the run writes `<soma-home>/outputs/errata-unroutable-<date>.md` naming
every cluster still waiting for a landing map, carries it as the run's `result_ref`, and
appends `unroutable` so the same cluster is not planned again until a newer Errata joins it
or its repo gains a registered map.

Each `unroutable` event remains a pending notice until publication or confirmed spooling of
its `result_ref`. Under the same delivery lock as proposal refs, the next successful run
rebuilds its day's summary from the ledger, including every pending notice and the clusters
still waiting for a map. A failed summary write, run-report write or delivery before spooling
leaves the notice pending without appending another event or rereading transcripts. Private
receipts under `memory/STATE/errata/unroutable-deliveries/<event-hash>.delivered` acknowledge
each event separately, so a newer Errata can produce a fresh notice. The hash includes the
ledger position, cluster, repo and timestamp. A crash after delivery and before its receipt
may resend the notice; it cannot silently consume it.

## Landed fix measurement

`soma errata landed <proposal-ref>` compares a proposal's errata rate before
and after its first matching `node-closed` event. `--all` prints one row per
`proposed` ref, including earlier generations. `--json` returns the same fields
as an object for one ref or an array for `--all`. No proposals prints
`No Errata proposals.` or an empty JSON array. The command only reads state.

Each row includes `ref`, `clusterId`, `key`, `landedAt`, `windowDays`, `before`,
`after`, `verdict`, and `reason`. The windows are exactly 14 elapsed days:
`[landing - 14 days, landing)` and `[landing, landing + 14 days)`, in UTC.
Each window reports its start, end, errata count, candidate count, and rate.

The numerator counts active errata by `complaintAt` whose recorded cluster key
matches the proposal's key, including matching keys under other cluster IDs.
Theme keys match without regard to case or surrounding spaces. Vetoed errata
do not count. The denominator counts distinct `feedback.candidate` event IDs
with `metadata.actor: "interactive"` in that window, including rotated event
segments. It does not require a stored excerpt or a promotion. The rate is
errata divided by candidates; it is not a rate per all assistant outputs.

Fewer than three errata in either window gives `insufficient-data` with reason
`too-few-errata`. A zero denominator gives `insufficient-data` with reason
`zero-denominator` and a null rate. Otherwise the rate difference gives `lower`,
`higher`, or `unchanged`, with a null reason. Counts describe the ledger at
read time; an after window can still be in progress. A verdict measures an
observed difference and does not establish that the fix caused it.

Untriaged feedback and active errata awaiting clustering do not enter the
numerator, while their interactive feedback candidates already enter the
denominator. Triage lag can therefore produce a `lower` verdict without any
improvement, especially after a recent landing. Compare again after both
windows have elapsed and triage has processed their feedback and clustered
their errata. The command cannot certify that triage is complete.

A closure event carries `kind: "node-closed"`, `clusterId`, proposal `ref`,
`at`, and optional `nodeRef`. A `resolved` answer does not establish landing.
Without a matching closure, a single-ref command exits nonzero naming the
missing `node-closed` event. `--all` retains that proposal with verdict
`insufficient-data`, reason `missing-node-closed`, and null landing and windows.
Unknown refs and malformed ledger input fail. This command never records a
closure or changes a proposal's lifecycle.

The intended `node-closed` writer is the graph checkpoint close path, after
the node passes its close gate. It must append the proposal's `ref` and
`clusterId`, the closure time as `at`, and optionally the graph `nodeRef`
using the `ErrataClusterEvent` contract. That producer integration is not
implemented here; a `resolved` Vigil answer cannot substitute for it.
