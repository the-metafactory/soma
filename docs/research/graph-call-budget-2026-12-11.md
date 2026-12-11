# Graph transport call budget — node #1305

Audit makes half as many transport calls on the unchanged 96-node map
[the-metafactory/soma#781](https://github.com/the-metafactory/soma/issues/781):
18 → 9. Frontier also benefits. Node reads retain their three REST calls.

## Measurement

The unit is one store transport invocation, including failed attempts. REST and
GraphQL have separate counters. A paginated `gh api` invocation counts once,
even when `gh` requests several HTTP pages. GraphQL invocation counts are not
GitHub primary rate-limit points; batching aliases does not imply an equal
reduction in those points. This report makes no latency or quota-point claim.

Baseline: `ec6208f723c922cec3cf5aca510b3f1f91112e39`. The first successful live
captures finished at 2026-12-10T23:40:49Z and 23:45:06Z. The map had 96 nodes,
including its root, on both sides. All three verb outputs were identical after
removing `githubCalls` from the new output.

| Verb | Before REST | Before GraphQL | After REST | After GraphQL | Total reduction |
| --- | ---: | ---: | ---: | ---: | ---: |
| `frontier 781` | 0 | 8 | 0 | 3 | 62.5% |
| `audit 781` | 3 | 15 | 3 | 6 | 50% |
| `node 781` | 3 | 0 | 3 | 0 | 0% |

Audit had the highest count per invocation. Its trace explains the reduction:

| Audit operation | Before | After |
| --- | ---: | ---: |
| Subtree GraphQL queries | 8 | 3 |
| Comment GraphQL queries | 5 | 1 |
| Repository open-issue GraphQL pages | 2 | 2 |
| Root issue, parent and blockers REST reads | 3 | 3 |
| **Total** | **18** | **9** |

The local probe registry was enabled, so audit scanned the repository's open
issues. Without a registry, those two GraphQL calls are absent. Parent absence
is an expected REST 404 and still counts. Each measurement returned successfully.
These captures did not count handled backend errors. An earlier development
probe rejected a malformed batch query; it was corrected before the successful
after capture.

The same live harness then ran five alternating baseline/current pairs between
23:50:34Z and 23:52:32Z. Every verb had the same count on all five samples,
with identical output hashes in each pair. Every invocation returned successfully.
Audit's median and range were 18 [18, 18] before and 9 [9, 9] after. The
[per-sample counts and hashes](graph-call-budget-2026-12-11.json) accompany this
table.

## Reduction and limits

The limiter is the number of independent network round trips. The old walk
re-rooted each truncated branch separately. The new walk gathers those branches
and sends up to eight selections per GraphQL request, then assembles the same
depth-first result. Each selection retains the existing `20/3/3` widths,
connection counts and pagination checks. It neither caches between processes
nor skips a closed branch. Single-node reads and all write paths retain their
fresh reads.

Independent repair batches run with at most four batches in flight. Results
are assembled in batch order. All batches settle before a quota fallback, and
a non-quota failure in any batch refuses the read.

Eight selections have a worst-case node expansion of 8 × 8,270 = 66,160, below
GitHub's 500,000-node limit. Their primary-point estimate adds across aliases:
up to 64 points per batch, compared with eight points per single selection.
The existing ten-point guard still bounds each selection. This change reduces
transport invocations; it does not claim to halve primary-point consumption.

Receipt scans now group up to 100 independent comment connections instead of
20. At 100 comments per connection, that is at most 10,000 comment nodes in
one response. Further pages retain independent cursors and complete-count
checks. The existing quota-exhaustion REST fallback remains available for both
walks and comments; other errors refuse the read.

## Reproduction

Run the same read-only measurement script on either source revision:

```sh
bun scripts/measure-graph-calls.ts --root 781 --repo the-metafactory/soma
bun scripts/measure-graph-calls.ts --fixture --samples 5
```

The script records independent transport counts, operation groups and a SHA-256
of each verb's complete JSON object without telemetry. It also counts rejected
transport invocations as `transportFailures` and GraphQL responses containing
errors as `graphqlErrorResponses`, including errors the store handles. The
expected parent 404 contributes to `transportFailures`. It exits nonzero when
an error escapes the CLI. Successful completion does not establish that the
store handled no backend errors. A different probe registry or a changed map
can change the live count or digest.

To measure the old revision without switching this branch, extract its source
into a temporary directory with `git archive`, copy the measurement script and
`test/fixtures/graph-call-budget.ts` into the same relative paths, and link the
same `node_modules` there. Both scripts import the source beside them. No
installed Soma runtime or persistent cache is involved.

The fixture contains 65 nodes: one open root, eight closed children, and seven
closed grandchildren per child. Its registry is absent. Five alternating
before/after audit runs returned identical complete outputs and completed
successfully:

| Fixture verb | Before REST | Before GraphQL | After REST | After GraphQL |
| --- | ---: | ---: | ---: | ---: |
| `frontier 1` | 0 | 9 | 0 | 2 |
| `audit 1` | 3 | 13 | 3 | 3 |
| `node 1` | 3 | 0 | 3 | 0 |

Audit's total fell from 16 to 6 (62.5%); the median and range were 16 [16, 16]
before and 6 [6, 6] after. Five additional samples of all three verbs against
the pristine baseline and current source had identical output hashes. The
fixture audit digest was
`01e9f3c8eff9e1aec2b2d6a6cedc0daf498aa66c2fa8693fbce51ca3eed3b41a`.
`test/graph-call-budget.test.ts` pins the new count and all 65 returned nodes.
`test/work-graph-github.test.ts` checks independent pagination, missing data,
quota fallback and a 340-node receipt scan on repeated reads.

The machine load average at preflight was 3.35/3.01/3.60. The sandbox denied
`sysctl hw.ncpu`. These are deterministic call counts, not throughput or timing
measurements; machine scheduling does not change the counted work.

## CLI contract

Every `soma graph` result under `--json` carries
`"githubCalls": { "rest": n, "graphql": m }`. Counters are scoped to one CLI
invocation, including all stores it creates, and increment before calling the
transport. Pending transport work settles before a refusal reports its final
counts. Concurrent library invocations cannot mix counts. Structured
refusals retain their fields and exit code; other failures have an `error`
field. Close's existing prose is returned as `output` under `--json`.

GitLab uses the same mechanism and adds `gitlabCalls` when it makes a call;
GitLab calls leave `githubCalls` at zero. No GitLab reduction is included.
Without `--json`, the rendered result stays the same. `--calls` additionally
writes `GitHub calls: REST n, GraphQL m` to stderr, including on failure, and
prints a separate GitLab line when applicable.

The requested source-tree live probe returned:

```sh
bun src/cli.ts graph frontier 921 --repo the-metafactory/soma --json | jq .githubCalls
```

```json
{ "rest": 0, "graphql": 3 }
```

This node changes no Algorithm doctrine, skill projection or pstack A/B
protocol. It adds transport telemetry and batches graph reads only.
