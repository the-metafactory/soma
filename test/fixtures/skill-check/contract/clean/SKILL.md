---
name: clean
description: Summarize a log file. Use when a run log needs a summary.
---

# clean

## Ideal result

A summary the reader can act on: the failure, its first line, and the command to rerun it.

## Tools

- `grep -n` finds the first failure.
- See [the format notes](references/format.md).

## Guards

- Never delete the log.

## Facts and gotchas

- Logs rotate at midnight.

## Route notes (model: Sonnet 5.5)

Sonnet 5.5 skips the rerun command unless told.

### Steps

1. Find the first failure.
2. Quote its line.
3. Give the rerun command.

## After the route notes

Prose again.
