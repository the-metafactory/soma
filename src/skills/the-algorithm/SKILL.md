---
name: the-algorithm
description: "Use when work should run through the Algorithm: current-state to ideal-state, VSA/ISC creation or refinement, gated phases, verification-first planning, substantial build/design/refactor/migration work, or explicit Algorithm requests."
metadata:
  short-description: Soma Algorithm execution doctrine
---

# The Algorithm

## Ideal result

A run whose VSA criteria each carry recorded evidence in run state before the work is called done.

The Algorithm is Soma's portable execution doctrine. It turns work into a transition from current state to ideal state, captured as a VSA whose criteria are granular, binary, and verifiable.

Prefer the Soma Algorithm harness over freeform execution when it is available. The harness is the deterministic layer; these files are the doctrine and substrate-facing instructions.

## Tools

- [Run doctrine](references/algorithm.md) defines the criteria, verbs and gates.
- [RunAlgorithm](Workflows/RunAlgorithm.md) carries the CLI help generated from `soma algorithm`.
- [Principles](references/principles.md) names the engineering rules. Pick a card by task shape from the working method's Playbooks section when the soma-pstack pack's `playbooks` skill is installed.

## Facts and gotchas

The portable contract is the run state and its gates. Claude Code hooks and subagents are substrate-specific, and voice notifications belong to the source history.
