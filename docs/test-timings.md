# Measure test suite time

Run the standard test command with per-file timing enabled:

```sh
bun run test:timings
```

The command runs `bun run test` with Bun's `--timings` and `--update-timings`
flags. Use a Bun version whose `bun test --help` lists those flags. It keeps
the standard six workers and 60-second test timeout, streams the test output,
and preserves a completed test run's exit code. Missing or invalid timing data
reports that exit code with the underlying error and returns nonzero, even if
the tests passed. A failed test run is not a valid performance result.

The report prints wall time, cumulative file time, and the slowest 20 files.
File share is the file's duration divided by cumulative file time. Wall ratio
is the file's duration divided by the whole command's wall time. File durations
overlap when workers run in parallel, so wall ratios can sum above 100%.
Per-file durations include file setup and teardown. They are measured with
the standard runner's concurrency and can include contention from other files.

Each run saves `files.json` (Bun's timing format) and `report.json` (all files,
wall time, exit code, arguments, timestamp, and Bun version) in a fresh
`.tmp-tests/test-timings-*` directory. These local reports are ignored by Git.
Fresh directories prevent old durations from appearing in a new report.

Pass test paths or filters to measure a subset:

```sh
bun run test:timings test/substrates/runtime-artifact.test.ts
```

For an isolated per-file measurement, select one file and add `--parallel=1`.
Repeat representative measurements under similar machine load before
attributing a speed change to an edit. For node #1065, the acceptance probe is
the complete passing test command with wall time below 600 seconds; a subset
or the sum of file times does not establish that result.

The [node #1065 timing evidence](verification/node-1065-test-timings.md)
records the initial full-suite measurement, its slowest 20 files, and the
remaining laptop acceptance probe.

## Run one tier

`bun run test` runs the whole suite. For the inner loop, `scripts/run-test-tier.ts`
splits the suite and runs one half:

```sh
bun run test:unit
bun run test:integration
```

The integration tier holds the files that install substrates, drive hooks,
spawn subprocesses or otherwise touch the filesystem heavily: base names
matching `*install*`, `*doctor*`, `*hook*`, `*runtime-artifact*`,
`*statusline*`, `*knowledge-eval*` or `*harness-gate*`, plus `test/cli.test.ts`,
`test/boundaries.test.ts`, `test/substrates/skill-projection.test.ts` and
`test/substrates/tool-nudges.test.ts`. The unit tier holds every other
`test/**/*.test.ts` file. The two tiers partition the suite, so neither drops a
file; `test/test-tier-runner.test.ts` proves that and fails if a new file falls
outside both lists.

Both tiers run through `bun run test`, so the 60-second timeout and the six
workers stay defined once in `package.json`. A tier is not a replacement for
the full command before claiming done.
