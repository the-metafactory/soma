# Audit Workflow

Run the deterministic, read-only health check over the memory tree. No LLM: each
probe reports a deterministic filesystem observation (the event-ratio count is
best-effort — an unreadable/symlinked events file counts 0). It is a SMOKE check: a
HEALTHY exit means no health-GATING drift was detected, NOT that the tree is fully
clean — the informational probes (e.g. orphaned-archive) can still report drift on a
healthy exit, so read the whole report, not just the exit code. Use it to catch
obvious breakage, or to gate CI / a pre-consolidation check.

## When to invoke

- Before trusting recall on a load-bearing question.
- After a manual touch of the `memory/` tree, or a crashed consolidation.
- As a CI gate — it EXITS NON-ZERO when the tree is unhealthy.
- Principal says: "audit memory", "is memory healthy", "check the memory tree".

## Command

```
soma memory audit
```

## Probes

| Probe | Gates health? | What it checks |
|-------|---------------|----------------|
| root-integrity | YES | Every expected note root is absent or a REAL directory (not a symlink/non-dir). |
| schema | YES | Every note file parses against the schema. |
| index-freshness | YES | INDEX.md is at least as new as every durable note (else run `soma memory reindex`). |
| digest-coverage | no (info) | Counts session/action notes and monthly digest files. |
| orphaned-archive | no (info) | Archived episodic notes missing from a digest (run `soma memory consolidate`). |
| event-ratio | no (info) | Event-stream lines over valid-note count. |
| retrieval-quality | no (info) | Recall volume, empty-recall rate, and verify-follows-recall rate — computed purely from the `memory.recall`/`memory.verify` journal (#425; measure only, does not gate anything yet). |
| home-replication | YES | Only when the Soma home is the top level of its own git clone (else skipped). Fails on a rebase or merge in progress, a detached HEAD, or an upstream tracking ref not updated for `--replication-stale-hours` (default 24). Ahead/behind counts are reported, not gated. Reads local git state only; never fetches. |

## Exit code

- HEALTHY → exit 0.
- UNHEALTHY → exit NON-ZERO. Cause is one of the FOUR health-gating probes:
  root-integrity, schema, index-freshness, or home-replication. The full report is still printed;
  read each probe's `gatesHealth`/`ok` rather than assuming the cause.

## Acting on failures

- root-integrity FAIL: a note root (e.g. `memory/semantic`) exists but is a symlink
  or non-directory — the corpus is inaccessible/redirected. Restore it to a real
  directory before trusting recall.
- schema FAIL: a listed note file does not parse. Inspect it; fix or remove it
  (never leave a corrupt note — it is invisible to recall and dedup).
- index-freshness FAIL: run `soma memory reindex` (a durable write landed after
  the last index build, or INDEX.md is missing/abnormal).
- home-replication FAIL: the line names the fix. A stuck rebase or merge: resolve
  or abort it in the Soma home, then run `soma-sync`. A detached HEAD: switch back
  to `main`, then run `soma-sync`. A stale upstream: the replication job stopped
  fetching; check the `soma-sync` job and its log, then run it.
- orphaned-archive (info): run `soma memory consolidate` to regenerate digests.

## Report

Return the report verbatim, then state the single next command to run for any
failing gated probe. Do not claim "memory is healthy" unless the audit exited 0.

## Browse the tree

```
soma memory report [--out <path>]
```

Writes one self-contained, read-only HTML page: overview counts and audit probes,
durable notes, session and action digests, the consolidate dry run and the audit
output. The file holds note text, so keep it local. Return the printed path; the command never
opens or uploads it.
