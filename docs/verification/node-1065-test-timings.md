# Node #1065 test timing evidence

Current-host run: 2026-12-10, checkout based on `00120a6`, macOS arm64,
Bun 1.4.4, 18 logical processors reported by `getconf NPROCESSORS_ONLN`.
The review pass identified this machine with
`system_profiler SPHardwareDataType -detailLevel mini`: **Mac mini, Mac17,16,
Apple M5 Pro, 18 cores, 64 GB RAM**. This is not the laptop in the node's
original report.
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

This is one full-suite run on the current supervisor host, as required by
the ranger worker SOP. It passes the 600-second threshold here. The laptop's
under-600-second acceptance criterion remains **unverified**. The original
864–886-second condition was not reproduced on that laptop in this work.

## Why the historical run is not a baseline for this measurement

The checkout and machine differ. Repository history confirms that the
reported slow checkout, `923c793`, used `bun test --timeout=60000` without
parallel workers. Commit `954647c` (#1113, 2026-10-28) later added
`--parallel=6`. It also replaced one installation per hook-decision test with
one shared installation per file for 30 Codex rows and 23 Grok rows. Its
commit message identifies the laptop at that time as having ten cores;
the current Mac mini has eighteen. Inspect these changes with:

```sh
git show 923c793:package.json
git show 954647c -- package.json test/install.test.ts test/substrates/grok-hook.test.ts
system_profiler SPHardwareDataType -detailLevel mini
```

Stub runtimes (#915) and shared staged runtimes (node #929) were already in
the historical checkout. The six-worker runner and shared hook-decision homes
were not. Those intervening changes are relevant to the gap, but this run
does not measure their individual effects or establish a 7.5-fold speedup.
Different Bun versions and laptop load also remain uncontrolled: the node's
historical report does not record them. No extra fixture optimization was
justified by the current-host result.

The remaining laptop probe is `/usr/bin/time -p bun run test` on the laptop,
with its checkout, Bun version, hardware, load, test counts, and exit status
recorded. A passing result with `real` below 600 seconds would establish that
criterion. The Mac mini result cannot substitute for it.

## Timing interpretation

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

## Review regression verification

`bun test --timeout=60000 test/test-timings.test.ts` executes the reporter in
an isolated package with a child command that controls its timing output and
exit status. Before the fix, it reported **2 pass, 4 fail**. Missing files,
malformed JSON, and invalid schema data all omitted the test exit code from
the reporter's error. A representative assertion was:

```text
Expected to contain: "test exit code 0"

 2 pass
 4 fail
 14 expect() calls
Ran 6 tests across 1 file. [241.00ms]
```

After the fix, the same command reports **6 pass, 0 fail**. Reporting errors
include the child status and underlying cause. Bun returns 1 for the uncaught
reporting error, including when the child returned 7. Valid reports preserve
the child's exact exit status. These are reporter regression checks, not
performance measurements.

The review pass then ran the required full command once:

```sh
/usr/bin/time -p bun run test
bun run typecheck
```

On the Mac mini described above, it returned 0 with **4,476 pass, 2 skip,
0 fail** across **250 files**. Wall time was **120.57 seconds**, user time
150.02 seconds, and system time 699.05 seconds. Typecheck passed. The last
load sample before this run was 10.00, 14.53, and 12.16. This is another
current-host threshold check, not a laptop measurement or a speedup estimate.
