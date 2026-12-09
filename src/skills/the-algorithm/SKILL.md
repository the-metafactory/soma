---
name: the-algorithm
description: "Use when work should run through the Algorithm: current-state to ideal-state, VSA/ISC creation or refinement, gated phases, verification-first planning, substantial build/design/refactor/migration work, or explicit Algorithm requests."
metadata:
  short-description: Soma Algorithm execution doctrine
---

# The Algorithm

The Algorithm is Soma's portable execution doctrine. It turns work into a transition from current state to ideal state, captured as a VSA whose criteria are granular, binary, and verifiable.

Prefer the Soma Algorithm harness over freeform execution when it is available. The harness is the deterministic layer; these files are the doctrine and substrate-facing instructions.

## Use

- Read `references/algorithm.md`: what a run must achieve, the verbs and the gates.
- `Workflows/RunAlgorithm.md` is the CLI help for every verb, generated from `soma algorithm`.
- Pick a card by task shape from the Playbooks section of the working method, when the soma-pstack pack's `playbooks` skill is installed; name principles from `references/principles.md`.
- Treat Claude-specific hooks, voice curls, and Claude Code sub-agents as source history, not portable requirements.

## Triggers

- algorithm
- ideal state
- VSA
- ISC
- verification criteria
- current state to ideal state
- substantial build/design/refactor/migration work
