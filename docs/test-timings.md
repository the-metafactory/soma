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

`bun run test` runs the whole suite. To iterate on a change,
`scripts/run-test-tier.ts` splits the suite and runs one half:

```sh
bun run test:unit
bun run test:integration
```

The split is by file name, not by what a file does. `INTEGRATION_PATTERNS` in
`scripts/run-test-tier.ts` is the one owner of the list; it matches the
families that install a substrate or drive a hook or worker runtime. Every
other test file under `test/` is unit tier, so a file that spawns a subprocess
under some other name stays in unit.

Discovery uses the file-name shapes `bun test` treats as tests, and it scans
`test/` only. `test/test-tier-runner.test.ts` checks that discovery agrees with
the file list `bun test` reports from a fixture tree holding one file per
shape, that no test file of the repository sits outside `test/` (a `node:fs`
walk that skips only `node_modules` and dot-directories, which a fixture test
shows `bun test` ignores too), and that the two tiers partition every one of
them.

Both tiers run through `bun run test`, so the 60-second timeout and the six
workers stay defined once in `package.json`.

Measured on the author host (Bun 1.4.4, 18 logical processors, loaded): the
unit tier holds 228 files and runs in about 40 s wall; the integration tier
holds 34 files and runs in about two minutes. The full `bun run test` takes
about the same two minutes there, so the unit tier is roughly a third of it.
Counts drift as tests are added; the wall times are the useful part. Neither
tier replaces the full command before claiming a change is done.
