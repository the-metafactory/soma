# Node #1065 test timing evidence

Acceptance run: 2026-12-10, checkout based on `00120a6`, macOS arm64,
Bun 1.4.4, 18 logical processors reported by `getconf NPROCESSORS_ONLN`.
Load averages before the run were 3.17, 6.71, and 7.49.

```sh
/usr/bin/time -p bun run test:timings
bun run typecheck
```

The timing wrapper executed the existing `bun run test` command with only
`--timings=<fresh-file>` and `--update-timings` added. The standard command
uses `bun test --timeout=60000 --parallel=6`.

- Wall time including the wrapper: **118.76 seconds**.
- Test command wall time: **118.735 seconds**.
- Result: **4,470 pass, 2 skip, 0 fail**, 4,472 tests across 249 files.
- Typecheck: passed.
- Headroom under the 900-second close deadline: **781.24 seconds**.
- CPU time: 151.60 seconds user, 709.56 seconds system.

This is one full acceptance run, as required by the ranger worker SOP. It
establishes the under-600-second target on this host. It does not establish
a before-and-after speedup for this commit. Earlier changes already shipped
stub runtimes (#915), shared staged runtimes (node #929), and six parallel
workers with shared hook-decision homes (#1113). This commit adds measurement;
it retains those optimizations. No additional fixture changes were needed to
meet the target.

System time remains much larger than user time. Install and runtime tests
dominate the per-file report, consistent with filesystem and subprocess cost.
The install file took 23.55 seconds in a separate single-file probe and 69.688
seconds alongside other workers. File durations therefore reflect contention;
they are not estimates of isolated cost or removable wall time.

## Slowest 20 files

The cumulative duration of all 249 files was 696.651 seconds. The top 20
accounted for 72.9% of that sum. Files overlap under parallel execution;
the wall ratios in this table do not add to 100%.

| File | Seconds | Share of cumulative file time | Ratio to command wall time |
| --- | ---: | ---: | ---: |
| `test/install.test.ts` | 69.688 | 10.0% | 58.7% |
| `test/onboarding-doctor.test.ts` | 68.669 | 9.9% | 57.8% |
| `test/greenfield-install.test.ts` | 38.844 | 5.6% | 32.7% |
| `test/substrates/grok-hook.test.ts` | 34.673 | 5.0% | 29.2% |
| `test/substrates/claude-code-policy-guard-runtime.test.ts` | 34.597 | 5.0% | 29.1% |
| `test/claude-code-install.test.ts` | 33.849 | 4.9% | 28.5% |
| `test/content-compare-doctor.test.ts` | 27.824 | 4.0% | 23.4% |
| `test/cli.test.ts` | 21.342 | 3.1% | 18.0% |
| `test/substrates/claude-code-session-hook-fanout.test.ts` | 19.348 | 2.8% | 16.3% |
| `test/knowledge-eval-batch.test.ts` | 18.908 | 2.7% | 15.9% |
| `test/substrates/runtime-artifact.test.ts` | 18.095 | 2.6% | 15.2% |
| `test/harness-gate-ledger.test.ts` | 15.958 | 2.3% | 13.4% |
| `test/boundaries.test.ts` | 15.899 | 2.3% | 13.4% |
| `test/flows/claude-code-statusline.test.ts` | 14.340 | 2.1% | 12.1% |
| `test/goal-sense-active-items.test.ts` | 13.899 | 2.0% | 11.7% |
| `test/substrates/skill-projection.test.ts` | 13.532 | 1.9% | 11.4% |
| `test/substrates/tool-nudges.test.ts` | 13.468 | 1.9% | 11.3% |
| `test/flows/adapter-active-vsa.test.ts` | 12.124 | 1.7% | 10.2% |
| `test/grok-install.test.ts` | 11.598 | 1.7% | 9.8% |
| `test/knowledge-eval-trial.test.ts` | 11.534 | 1.7% | 9.7% |

## Reporter verification

A targeted reporter run passed all 22 runtime-artifact tests and returned 0.
An intentional temporary failing test returned 1 and still produced its
timing report. That probe included 100 ms each in `beforeAll` and `afterAll`;
its reported file duration was 256 ms, confirming that setup and teardown
are included. The temporary test was removed before the full run.

An independent read-only review found no blocking issues. Its documentation
caveat was incorporated: reporting failures also return nonzero.
`bunx --no-install eslint scripts/test-timings.ts` and `git diff --check`
passed.

Reproduce the report with [the timing command](../test-timings.md).
