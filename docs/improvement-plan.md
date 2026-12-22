# Soma Improvement Plan (Worker-Executable Work Orders)

> [!IMPORTANT]
> This plan decomposes the Soma architectural and product review into **17 atomic, one-PR slices (`S1`–`S17`)** designed for execution by smaller builder models or isolated worker sessions. Every slice specifies **exact files to read**, **strict file allowlists**, **what it removes**, **concrete contracts**, and **deterministic acceptance probes**.

**Status (2026-12-22):** All 17 slices are merged: `S1` ([#1402](https://github.com/the-metafactory/soma/pull/1402)), `S2` ([#1406](https://github.com/the-metafactory/soma/pull/1406)), `S3` ([#1412](https://github.com/the-metafactory/soma/pull/1412)), `S4` ([#1417](https://github.com/the-metafactory/soma/pull/1417), [#1420](https://github.com/the-metafactory/soma/pull/1420)), `S5` ([#1419](https://github.com/the-metafactory/soma/pull/1419)), `S6` ([#1430](https://github.com/the-metafactory/soma/pull/1430)), `S7` ([#1431](https://github.com/the-metafactory/soma/pull/1431)), `S8` ([#1439](https://github.com/the-metafactory/soma/pull/1439)), `S9` ([#1422](https://github.com/the-metafactory/soma/pull/1422)), `S10` ([#1432](https://github.com/the-metafactory/soma/pull/1432)), `S11` ([#1433](https://github.com/the-metafactory/soma/pull/1433)), `S12` ([#1423](https://github.com/the-metafactory/soma/pull/1423)), `S13` ([#1424](https://github.com/the-metafactory/soma/pull/1424)), `S14` ([#1425](https://github.com/the-metafactory/soma/pull/1425)), `S15` ([#1426](https://github.com/the-metafactory/soma/pull/1426)), `S16` ([#1427](https://github.com/the-metafactory/soma/pull/1427)), `S17` ([#1440](https://github.com/the-metafactory/soma/pull/1440)). The principal amendments D1 (closure ceilings) and D2 (test files added to the Allowed paths of `S7`, `S11` and `S17`) are recorded in the slice cards and under Key Architectural Decisions.

---

## 0. Mandatory Worker Rules (Prepend to Every Worker Session Prompt)

Every worker session executing a slice from this plan **MUST** follow all seven rules below without exception:

1. **One slice = one PR.** Only create, edit, or delete files matching your slice's **Allowed paths**. If you believe a file outside `Allowed paths` must change, **stop and report** the blocker instead of editing it.
2. **Never call `process.cwd()` under `src/`.** Import and call `invocationCwd()` from `src/core/index.ts`. Enforced by [invocation-cwd-boundary.test.ts](../test/core/invocation-cwd-boundary.test.ts).
3. **Never discard an error in `src/`.** No `catch {}`, no unused catch binding, and no `.catch(() => fallback)`. Handle expected error codes explicitly (e.g., `if (isEnoent(error)) ...; throw error;`) or rethrow with `{ cause: error }`. Never increase any count in [eslint-suppressions.json](../eslint-suppressions.json).
4. **One owner per 3+ string-literal set.** Any array or union of 3 or more string literals must have one `as const` array owner; derive types via `(typeof XS)[number]`. Never grow [baseline.json](../scripts/literal-sets/baseline.json).
5. **Respect component boundaries and hook startup budgets.** Cross-component imports must target `publicEntries` in [src/components.ts](../src/components.ts). Keep [src/cli.ts](../src/cli.ts), [src/cli/policy.ts](../src/cli/policy.ts), [src/cli/algorithm-classify.ts](../src/cli/algorithm-classify.ts), [src/cli/policy-worker.ts](../src/cli/policy-worker.ts), and [src/cli/mode-classifier-worker.ts](../src/cli/mode-classifier-worker.ts) free of eager heavy imports.
6. **Use [CONTEXT.md](../CONTEXT.md) glossary terms and keep public files private-data-free.**
   - Write `substrate` (never `host` or `harness`, except network hostnames or proper nouns like DeepSeek Harness).
   - Write `principal` (never `user`).
   - Write `compartment` (never `layer` or `domain` for Soma's seven subdivisions).
   - Write `project` / `projection` (never `render` or `compile` as domain verbs).
   - Never write bare `agent`—qualify as `worker session`, `in-substrate assistant`, `Claude Code sub-agent`, or `Cortex agent`.
   - Never include real principal names, personal goal wording, or machine-local paths in code, fixtures, or docs.
7. **Run the Mandatory Gate Block before claiming done.** Every command below must exit `0`:
   ```sh
   bun --bun tsc --noEmit
   bun --bun eslint . --ignore-pattern "integrations/**"
   bun run check:boundaries
   bun run check:literal-sets
   bun run check:suppressions
   bun run check-release-privacy
   bun run test:portability
   ```

---

## Key Architectural Decisions Locked for This Plan

- **Flow decomposition layout (`S3`):** Keep domain orchestrators nested under `src/flows/<domain>/` (`src/flows/onboarding/`, `src/flows/lifecycle/`, `src/flows/goals/`, `src/flows/errata/`), each registered as its own component in `src/components.ts`, and retire the root `src/flows/index.ts` catch-all barrel. This preserves top-level `src/` directories for domain compartments/primitives. Measured on `f4dfb773`, where `S3` landed: `flows-goals` 21,270, `flows-errata` 27,385, `flows-lifecycle` 52,161, `flows-onboarding` 48,492 lines (the single `flows` component was ~65,200). None reached the ~5,000–18,000 target, because the residual is the components the flows call — `substrates` 42,072, `algorithm` 17,090, `memory` 9,984, `graph` 8,903. Stage 5 (`S15`–`S17`) cuts that residual, and its closing section records the floor it cannot pass.
- **Leaf entries before barrels (`S3`, `S15`–`S17`):** A cross-component helper is a leaf `publicEntry` in `src/components.ts`, never another component's barrel. A `types.ts` public entry must **declare** the types in place: `export type … from "./heavy-module"` is still an import edge and keeps the whole closure. `scripts/check-boundaries.ts --update-baseline` rewrites every ceiling from the actual size, so after running it restore every entry the change did not shrink — a raised ceiling is a loosened gate, not a passed check.
- **Command slices may raise two ceilings (D1, principal amendment 2026-12-19):** `S6`, `S8`, `S9`, `S10`, `S12` and `S13` may edit `scripts/boundaries/closure-baseline.json` to raise the `cli` ceiling and the ceiling of a new component the slice adds, and no other. Each goes to the measured size from `bun run check:boundaries`, rounded up to the next 500 (not the `--update-baseline` value, which adds 5%); restore every other entry `--update-baseline` touched. The PR body states the old ceiling, the new ceiling and the measured size. The `cli` closure reaches nearly all of `src/` (90,668 lines under a 91,000 ceiling on `43a174db`), so its ceiling is in effect a total-size gate: any new command code raises it. Since #1446 the `cli` closure is measured as start-up cost (from its `startupEntries`, over static value imports and re-exports), so a command module reached by dynamic `import()` no longer moves it and D1 has nothing left to raise for `cli`.
- **Hook policy unification (`S4`):** Author a single typed `src/policy/shell-policy-core.ts` in TypeScript and generate standalone `.mjs` hook bundles via `bun build --target=node --format=esm` (enforced by a CI freshness test), rather than migrating Codex and Grok hooks to Bun `Worker` scripts. Pre-bundled `.mjs` keeps hook cold-start minimal (~15–25 ms), carries zero checkout-path fragility, and runs identically under both Bun and Node (preserving DD-14 Windows/Node hook test compatibility) while giving full TypeScript, ESLint, boundary, and literal-set coverage on the single source of truth.

---

## Execution Dependency Graph

```mermaid
flowchart TD
  subgraph Stage1["Stage 1: Toolchain & Structural Foundations"]
    S1["S1: Bun-native scripts & fast unit/integration split"]
    S2["S2: Generic substrate install/plan/uninstall dispatch"]
    S3["S3: Split src/flows megabarrel into src/flows/<domain>"]
  end

  subgraph Stage2["Stage 2: Security Unification & Error Hygiene"]
    S4["S4: Single TS shell/policy hook bundle for Codex & Grok"]
    S5["S5: Burn down critical no-discarded-error suppressions"]
  end

  subgraph Stage3["Stage 3: Intent Alignment & CLI Usefulness"]
    S6["S6: Cross-substrate Read-the-VSA pre-edit gate (ISC-1,4-7)"]
    S7["S7: Actionable Goal fields (ISC-8) & Errata->Eval gate (ISC-9)"]
    S8["S8: Permissions table CLI grant/revoke & parity (ISC-10-11)"]
    S9["S9: CLI porcelain/plumbing help, soma status & reproject --all"]
    S10["S10: Quarantined memory review & unified recall"]
  end

  subgraph Stage4["Stage 4: Multi-Environment Versatility"]
    S11["S11: Pluggable goal sensors, config timezone & session-env"]
    S12["S12: --public-safe projection & export tier"]
    S13["S13: Read-only MCP server (DD-10)"]
    S14["S14: Git-backed home replication (DD-11)"]
  end

  subgraph Stage5["Stage 5: Residual Closure Reduction"]
    S15["S15: graph leaf entries for type-only and repo-ref consumers"]
    S16["S16: memory leaf entries for digest, index, note & category consumers"]
    S17["S17: substrates install-spec facts/hooks split"]
  end

  S1 --> S2
  S1 --> S4
  S1 --> S5
  S2 --> S3
  S3 --> S7
  S3 --> S9
  S3 --> S11
  S4 --> S6
  S4 --> S8
  S2 --> S12
  S3 --> S13
  S5 --> S14
  S3 --> S15
  S15 --> S16
  S16 --> S17
```

---

## Stage 1: Toolchain & Structural Foundations

### Slice S1 — Bun-Native Scripts, Fast Test Tiering, and Stale Bootstrap Cleanup

- **Goal:** Make `bun run typecheck` and `bun run lint` work on Bun-only machines without `node` in `PATH`, split fast unit tests from heavy filesystem/subprocess integration tests, and remove the obsolete Codex bootstrap instructions from `AGENTS.md`.
- **Depends on:** `none`
- **What it removes:** Node-shebang dependency in `package.json` scripts; monolithic-only test execution for inner-loop checks; obsolete "Codex Bootstrap / Next Step: Add `src/adapters/codex.ts`" prose in `AGENTS.md`.
- **Read first:**
  - [package.json](../package.json)
  - [AGENTS.md](../AGENTS.md)
  - [test-timings.md](./test-timings.md)
  - [node-1065-test-timings.md](./verification/node-1065-test-timings.md)
- **Allowed paths:** `package.json`, `scripts/run-test-tier.ts`, `test/test-tier-runner.test.ts`, `AGENTS.md`, `docs/test-timings.md`
- **Do NOT touch:** `src/**`, existing `test/**/*.test.ts` behavior
- **Step-by-step instructions:**
  1. In [package.json](../package.json), update `"typecheck"` to `"bun --bun tsc --noEmit"`, `"lint"` to `"bun --bun eslint . --ignore-pattern \"integrations/**\""`, and `"lint:fix"` to `"bun --bun eslint . --ignore-pattern \"integrations/**\" --fix"`.
  2. Create `scripts/run-test-tier.ts` that discovers `test/**/*.test.ts` deterministically (sorted POSIX paths) and partitions them into two disjoint sets:
     - `integration`: any test file matching `*install*.test.ts`, `*doctor*.test.ts`, `*hook*.test.ts`, `*runtime-artifact*.test.ts`, `*statusline*.test.ts`, `*knowledge-eval*.test.ts`, `*harness-gate*.test.ts`, `test/cli.test.ts`, `test/boundaries.test.ts`, `test/substrates/skill-projection.test.ts`, `test/substrates/tool-nudges.test.ts`.
     - `unit`: every remaining `test/**/*.test.ts` file.
     - Verify in `test/test-tier-runner.test.ts` that `unit ∪ integration` equals the exact set of all `test/**/*.test.ts` files and `unit ∩ integration` is empty (so zero tests can ever be dropped).
  3. Add `"test:unit": "bun scripts/run-test-tier.ts unit"` and `"test:integration": "bun scripts/run-test-tier.ts integration"` to `package.json` while keeping `"test": "bun test --timeout=60000 --parallel=6"` unchanged.
  4. In [AGENTS.md](../AGENTS.md), remove the outdated `## Codex Bootstrap` and `## Next Step` sections that still instruct builders to create `src/adapters/codex.ts`. Keep all enforced rules and adapter descriptions intact.
- **Acceptance probes:**
  ```sh
  PATH="$(dirname "$(which bun)"):$PATH" bun run typecheck
  PATH="$(dirname "$(which bun)"):$PATH" bun run lint
  bun test test/test-tier-runner.test.ts
  ! grep -q "src/adapters/codex.ts" AGENTS.md
  ```

---

### Slice S2 — Generic Substrate Dispatch (Retire Per-Substrate `installSomaForX` Proliferation)

- **Goal:** Replace per-substrate wrapper functions (`installSomaForX`, `planSomaForXInstall`, `uninstallSomaForX`, `buildXHomeProjection` switches) in `flows` and `cli` with data-driven dispatch keyed by `InstallSubstrate` over `installSpecFor(substrate)`.
- **Depends on:** `S1`
- **What it removes:** Per-substrate boilerplate functions and switch ladders in `src/flows/install.ts`, `src/flows/index.ts`, and `src/cli/substrate-lifecycle.ts` whenever a substrate is added.
- **Read first:**
  - `src/flows/install.ts` — pre-`S3` path; shipped as [src/flows/onboarding/install.ts](../src/flows/onboarding/install.ts)
  - `src/flows/index.ts` — pre-`S3` catch-all barrel, retired by `S3`
  - [src/cli/substrate-lifecycle.ts](../src/cli/substrate-lifecycle.ts)
  - [src/substrates/index.ts](../src/substrates/index.ts)
  - [design-decisions.md](../design/design-decisions.md) (DD-4)
- **Allowed paths:** `src/substrates/**`, `src/flows/install.ts`, `src/flows/index.ts`, `src/cli/substrate-lifecycle.ts`, `test/install.test.ts`, `test/substrates/**`
- **Do NOT touch:** `src/policy/**`, `src/memory/**`, `src/graph/**`
- **Step-by-step instructions:**
  1. Ensure every adapter's `SubstrateInstallSpec` in `src/substrates/` exposes uniform `buildHomeProjection`, `installHome`, and optional `uninstallHome` methods so `src/flows/install.ts` can execute `planSomaInstall(substrate, options)`, `installSoma(substrate, options)`, and `uninstallSoma(substrate, options)` without switching on substrate names.
  2. Update `src/cli/substrate-lifecycle.ts` to call `planSomaInstall`, `installSoma`, `uninstallSoma`, and a single `buildHomeProjectionFor(substrate, input)` helper instead of importing 25+ substrate-named functions.
  3. Keep thin deprecated re-exports (`installSomaForCodex`, etc.) in `src/flows/install.ts` only where existing tests in `test/` import them directly, and add a test asserting every `InstallSubstrate` resolves through `installSoma` and `planSomaInstall`.
- **Acceptance probes:**
  ```sh
  bun run typecheck
  bun run check:boundaries
  bun test --timeout=60000 test/install.test.ts test/portability-ci.test.ts
  ```

---

### Slice S3 — Split the `src/flows/` 66k-LOC Megabarrel into `src/flows/<domain>/` Sub-Components

- **Goal:** Decompose `src/flows/` (currently 33 files and a 66,000-line import closure) into four focused sub-components under `src/flows/<domain>/` so CLI commands no longer pull ~3 MB across unrelated compartments.
- **Depends on:** `S2`
- **What it removes:** The monolithic `src/flows/index.ts` catch-all barrel and the fragile manual workaround where CLI files must remember dynamic `import("../flows/index")` inside individual action branches.
- **Read first:**
  - [src/components.ts](../src/components.ts)
  - `src/flows/index.ts` — the megabarrel this slice retires; gone from `main` since `S3`
  - [scripts/check-boundaries.ts](../scripts/check-boundaries.ts)
  - [scripts/boundaries/closure-baseline.json](../scripts/boundaries/closure-baseline.json)
  - [src/cli/goal.ts](../src/cli/goal.ts)
- **Allowed paths:** `src/components.ts`, `src/flows/**`, `src/cli/**`, `test/**` (import paths only), `scripts/boundaries/closure-baseline.json`, `AGENTS.md`
- **Do NOT touch:** Business logic inside any flow module (pure relocation + import rewiring only)
- **Step-by-step instructions:**
  1. Relocate files inside `src/flows/` into four domain sub-components and replace `flows` in `src/components.ts` with four explicit components (`flows-goals`, `flows-errata`, `flows-lifecycle`, `flows-onboarding`), each declaring `publicEntries: ["src/flows/<domain>/index.ts"]` (plus `types.ts` where needed) and minimal `mayImport` lists:
     - `src/flows/goals/` (`goal-*`, `goal-kinds/**`, `run-ledger*`, `workdays.ts`)
     - `src/flows/errata/` (`errata.ts`, `errata-classifier.ts`)
     - `src/flows/lifecycle/` (`lifecycle.ts`, `writeback.ts`, `learning-readback.ts`, `session-harvester.ts`, `feedback.ts`, `result-capture.ts`, `memory-projection-reproject.ts`, `memory-promotion.ts`, `algorithm-vsa-*`, `algorithm-loop-executor.ts`)
     - `src/flows/onboarding/` (`home-bootstrap.ts`, `home-migration.ts`, `install.ts`, `onboarding.ts`)
  2. Delete the root `src/flows/index.ts` barrel and update `src/cli/*.ts` and `test/**` imports to point to the owning `src/flows/<domain>/index`. Do **not** alter runtime behavior of any function.
  3. Run `bun scripts/check-boundaries.ts --update-baseline` and verify every new `flows-*` component's closure ceiling is well below the old 66,000-line `flows` ceiling and `violations.json` remains `[]`.
  4. Update the barrel note in `AGENTS.md` to reflect `src/flows/<domain>/index`.
- **Acceptance probes:**
  ```sh
  bun run check:boundaries
  bun run typecheck
  bun run lint
  bun run test:unit
  ```

---

## Stage 2: Security Unification & Error Hygiene

### Slice S4 — Unify Shell-Target & Policy Hook Engines (Bundle `.mjs` Hooks from TypeScript)

- **Goal:** Eliminate security and parsing drift between `src/policy/` (TypeScript), `src/substrates/adapters/grok/hooks/shell-policy-core.mjs` (943 LOC untyped JS), and `src/substrates/adapters/codex/hooks/codex-policy-targets.mjs` (532 LOC untyped JS) by authoring one typed target/shell-policy core in TypeScript and generating standalone `.mjs` hook bundles deterministically via `bun build`.
- **Depends on:** `S1`
- **What it removes:** ~1,600 lines of hand-maintained, untyped, duplicated `.mjs` shell-tokenizing and path-matching code across Codex and Grok adapters.
- **Read first:**
  - [src/policy/policy-targets.ts](../src/policy/policy-targets.ts)
  - [src/policy/policy-path-guard.ts](../src/policy/policy-path-guard.ts)
  - [src/substrates/adapters/grok/hooks/shell-policy-core.mjs](../src/substrates/adapters/grok/hooks/shell-policy-core.mjs)
  - [src/substrates/adapters/grok/hooks/grok-policy-targets.mjs](../src/substrates/adapters/grok/hooks/grok-policy-targets.mjs)
  - [src/substrates/adapters/codex/hooks/codex-policy-targets.mjs](../src/substrates/adapters/codex/hooks/codex-policy-targets.mjs)
  - [scripts/generate-bundled-skill-files.ts](../scripts/generate-bundled-skill-files.ts)
- **Allowed paths:** `src/policy/shell-policy-core.ts`, `src/policy/index.ts`, `src/components.ts`, `src/substrates/adapters/codex/hooks/**`, `src/substrates/adapters/grok/hooks/**`, `scripts/generate-hook-bundles.ts`, `package.json`, `eslint-suppressions.json` (shrink only!), `test/substrates/grok-hook*.test.ts`, `test/substrates/codex-*.test.ts`, `test/policy/**`
- **Do NOT touch:** `src/memory/**`, `src/graph/**`, `src/vsa/**`
- **Step-by-step instructions:**
  1. Port the superset shell-policy extraction logic from `shell-policy-core.mjs` (including Windows 8.3 short-path canonicalization, `pwsh`/`cmd` verb tables, POSIX passes, and fail-closed unknown-verb backstop) into strict TypeScript at `src/policy/shell-policy-core.ts` with full types and zero discarded errors (`catch (error)` must inspect `error`).
  2. Parameterize adapter differences strictly via a typed `AdapterPolicyTargetDescriptor` (relative path prefixes and tool-name/input-key mappings only—never allowing a descriptor to weaken fail-closed behavior).
  3. Add `scripts/generate-hook-bundles.ts` (using `bun build --target=node --format=esm`) to emit deterministic, header-marked standalone `.mjs` artifacts for Codex and Grok hooks (runnable under both Bun and Node), plus `"generate-hook-bundles"` in `package.json`.
  4. Add a CI freshness test (modeled on `test/repo-path-compile.test.ts`) that fails if `src/policy/shell-policy-core.ts` changes without regenerating the `.mjs` hook bundles.
  5. Ensure all existing Codex and Grok hook regression tests pass byte-for-byte on decision outcomes, plus add a cross-substrate parity test running the same adversarial shell commands (including `pwsh`, redirections, and relative `.soma/` paths) against Claude Code, Codex, and Grok extractors.
- **Acceptance probes:**
  ```sh
  bun run generate-hook-bundles
  bun run typecheck
  bun run check:boundaries
  bun run check:literal-sets
  bun run check:suppressions
  bun test --timeout=60000 test/substrates/grok-hook.test.ts test/policy-path-guard.test.ts
  ```

---

### Slice S5 — Burn Down Critical `soma/no-discarded-error` Suppressions in State & Memory Paths

- **Goal:** Eliminate grandfathered silent error catches in Soma's core state journals and memory mutation paths so corrupted files or I/O failures never silently masquerade as empty state.
- **Depends on:** `S1`
- **What it removes:** At least 35 grandfathered `soma/no-discarded-error` suppressions from [eslint-suppressions.json](../eslint-suppressions.json) across `event-log.ts` (8), `memory-write.ts` (5), `memory-consolidate.ts` (10), `learning-readback.ts` (12), and `lifecycle.ts` (6).
- **Read first:**
  - [AGENTS.md](../AGENTS.md) (`soma/no-discarded-error` rule)
  - [eslint-suppressions.json](../eslint-suppressions.json)
  - [src/events/event-log.ts](../src/events/event-log.ts)
  - [src/memory/memory-write.ts](../src/memory/memory-write.ts)
  - [src/memory/memory-consolidate.ts](../src/memory/memory-consolidate.ts)
- **Allowed paths:** `src/events/event-log.ts`, `src/memory/memory-write.ts`, `src/memory/memory-consolidate.ts`, `src/flows/**/learning-readback.ts`, `src/flows/**/lifecycle.ts`, `eslint-suppressions.json`, `test/events/**`, `test/memory/**`, `test/learning-readback.test.ts`
- **Do NOT touch:** `src/substrates/**`, `src/graph/**`
- **Step-by-step instructions:**
  1. Inspect every suppressed `catch` in those five files.
  2. Distinguish expected absence (`if (isEnoent(error)) return ...`) from unexpected permission/corruption/EIO errors (which MUST rethrow with `{ cause: error }`, or on explicitly documented best-effort cleanup/rollback paths attach the cleanup error onto the primary diagnostic rather than discarding it).
  3. Add unit tests proving that an unreadable (`chmod 000` or directory-in-place-of-file) ledger or note fails closed instead of returning empty state, while `ENOENT` still behaves as absent.
  4. Lower or remove each file's entry in `eslint-suppressions.json` to `0`.
- **Acceptance probes:**
  ```sh
  bun run lint
  bun run check:suppressions
  bun test --timeout=60000 test/memory-write.test.ts test/learning-readback.test.ts test/no-discarded-error.test.ts
  ```

---

## Stage 3: Intent Alignment & Daily Usefulness

### Slice S6 — Cross-Substrate Read-the-`VSA.md` Pre-Edit Gate (`ISC-1, 4–7`)

- **Goal:** Ensure `soma vsa check --project .` passes on the Soma repo root and enforce across interactive sessions (Claude Code, Codex, Grok, Pi.dev) that the first mutating file edit in a workspace containing `VSA.md` is denied until `VSA.md` has been read in that session.
- **Depends on:** `S4`
- **What it removes:** Blind first-turn edits that ignore a project's confirmed ideal state (`VSA.md`).
- **Read first:**
  - [VSA.md](../VSA.md) (`ISC-1` through `ISC-7`)
  - [src/vsa/vsa-project.ts](../src/vsa/vsa-project.ts)
  - [src/cli/vsa.ts](../src/cli/vsa.ts)
  - [src/policy/tool-policy-guard.ts](../src/policy/tool-policy-guard.ts)
  - [test/vsa-project-check.test.ts](../test/vsa-project-check.test.ts)
- **Allowed paths:** `src/vsa/**`, `src/cli/vsa.ts`, `src/policy/**`, `src/substrates/adapters/{claude-code,codex,grok,pi-dev}/**`, `VSA.md`, `ISA.md`, `test/vsa-project-check.test.ts`, `test/policy/vsa-read-gate.test.ts`
- **Do NOT touch:** `src/memory/**`, `src/graph/**`
- **Step-by-step instructions:**
  1. Verify `soma vsa check --project` validates the three-level `Vision` (`Level 1`, `Level 2`, `Level 3`) and exits non-zero naming `"Level 2"` when Level 2 is absent (`ISC-4`), and exits `0` on Soma's root `VSA.md` (`ISC-1`). Convert `ISA.md` to a one-line pointer to `VSA.md` per the `2026-11-16` decision in `VSA.md`.
  2. Implement a core policy helper `evaluateVsaReadBeforeEditGate(options)` in `src/policy/` (honoring `VSA.md` constraint *"A hook may enforce a rule, but the rule lives in the core"*):
     - Given `{ somaHome, sessionId, cwd, toolName, targetPaths, actor }`:
     - If actor is a `ranger` worker session or no `sessionId` is provided: allow.
     - Walk upward from `cwd` (bounded to git repo root) for `VSA.md`. If no `VSA.md` exists: allow (`ISC-7`).
     - If `toolName` is a read of `VSA.md`: record the session's `vsa-read` receipt in `<soma-home>/memory/STATE/` (keyed by `sessionId` + canonical `VSA.md` path) and allow (`ISC-7`).
     - If `toolName` is a mutating file tool (`Edit`, `Write`, `MultiEdit`, `NotebookEdit`, `StrReplace`, `apply_patch`) and no receipt exists for `(sessionId, vsaPath)`: return `deny` with an actionable message naming `VSA.md` (`ISC-5`). Once read, allow (`ISC-6`).
  3. Wire `evaluateVsaReadBeforeEditGate` into `tool-policy-guard.ts` and substrate pre-tool hooks so Claude Code, Codex, Grok, and Pi.dev share the exact same gate.
- **Acceptance probes:**
  ```sh
  bun src/cli.ts vsa check --project .
  bun test --timeout=60000 test/vsa-project-check.test.ts test/policy/vsa-read-gate.test.ts
  ```

---

### Slice S7 — Actionable Goal Records (`ISC-8`) and Errata-to-Eval Closure Gate (`ISC-9`)

- **Goal:** Require new goals to specify how they are measured, what moves them, and their first move (`ISC-8`), and refuse closing `"rejected after passing"` errata entries without a linked eval check that fails on the rejected artifact and passes on the fix (`ISC-9`).
- **Depends on:** `S3`
- **What it removes:** Unmeasurable wish-list goal drafts (`soma goal add --wording x` alone) and closed errata entries that produce no regression defense.
- **Read first:**
  - [VSA.md](../VSA.md) (`ISC-8`, `ISC-9`)
  - [src/goal-records.ts](../src/goal-records.ts)
  - [src/cli/goal.ts](../src/cli/goal.ts)
  - [src/cli/errata.ts](../src/cli/errata.ts)
  - [errata.md](./errata.md)
- **Allowed paths:** `src/goal-records.ts`, `src/cli/goal.ts`, `src/flows/goals/**`, `src/flows/errata/**`, `src/cli/errata.ts`, `README.md`, `docs/errata.md`, `test/goal-*.test.ts`, `test/errata*.test.ts`, `test/cli-goal.test.ts`, `test/cli-errata.test.ts`, `VSA.md` (only the line about `soma goal add` flags)
- **Do NOT touch:** `src/substrates/**`, `src/policy/**`
- **Step-by-step instructions:**
  1. **Goal fields (`ISC-8`):** Update `addGoalRecord` and `soma goal add` so creating a goal without `--accept <hash>` requires `--sensor <id>`, `--mechanism <text>`, and `--first-move <text>` in addition to `--wording`. Missing any of the three exits non-zero (`exit 2`) with an error explicitly naming the missing field (`Sensor`, `Mechanism`, or `First move`). Store `mechanism` and `first_move` cleanly in goal frontmatter while preserving back-compat reading of existing `G<n>.md` files on disk.
  2. **Errata → Eval link (`ISC-9`):** Add `soma errata link-eval <id> --check <command-or-eval-id> --rejected-fixture <path> --fixed-fixture <path>` and update `soma errata close` for entries classified as `"rejected after passing"`: closing fails non-zero unless the linked eval check fails on the rejected artifact and passes on the fixed artifact, recording the verification digest on the errata record.
- **Acceptance probes:**
  ```sh
  bun test --timeout=60000 test/goal-records.test.ts test/errata.test.ts
  ```

---

### Slice S8 — Permissions Table CLI Porcelain (`grant` / `revoke` / `list`) & Enforcement Parity (`ISC-10–11`)

- **Goal:** Give principals safe CLI commands to inspect, grant (with TTL and `cwd` scope), and revoke permissions in `<soma-home>/policy/permissions.json`, verify coverage against `policy/behavior.md` (`ISC-10–11`), and ensure Codex, Grok, and Pi.dev enforce the table identically to Claude Code.
- **Depends on:** `S4`
- **What it removes:** Manual JSON editing of `<soma-home>/policy/permissions.json` for temporary grants and drift between prose `behavior.md` permission boundaries and machine enforcement.
- **Read first:**
  - [VSA.md](../VSA.md) (`ISC-10`, `ISC-11`)
  - [src/policy/permissions.ts](../src/policy/permissions.ts)
  - [permissions-table.md](./permissions-table.md)
  - [src/cli/policy.ts](../src/cli/policy.ts)
- **Allowed paths:** `src/policy/permissions.ts`, `src/policy/tool-policy-guard.ts`, `src/cli/policy.ts`, `src/substrates/adapters/{codex,grok,pi-dev}/**`, `docs/permissions-table.md`, `test/policy/permissions*.test.ts`
- **Do NOT touch:** `src/memory/**`, `src/graph/**`
- **Step-by-step instructions:**
  1. Add `soma policy permissions list`, `soma policy permissions check-behavior`, `soma policy grant <action> [--cwd <dir>] [--ttl <minutes>m|<hours>h] [--note <text>]`, and `soma policy revoke <action> [--cwd <dir>] [--expired]`.
  2. Guard self-escalation: runtime policy / `permissions.ts` MUST continue denying `soma policy grant` or any write to `policy/permissions.json` when invoked from an in-substrate assistant tool call (`permissions-table-edit` match in `permissions.ts`), so only an out-of-band principal terminal can mint grants. Add an explicit test asserting `Bash("soma policy grant send")` is denied by the pre-tool policy guard.
  3. Verify `ISC-10` (outbound send absent from table is denied) and `ISC-11` (`check-behavior` verifies every ask/deny action in `policy/behavior.md` `"Permission boundaries"` maps to `ask` or `deny` in the table) across Claude Code, Codex, Grok, and Pi.dev tool-guard paths.
- **Acceptance probes:**
  ```sh
  bun test --timeout=60000 test/policy/permissions.test.ts
  ```

---

### Slice S9 — CLI Ergonomics: Categorized Help, `soma status`, `soma reproject --all`, and Human `goal project` Flags

- **Goal:** Reduce CLI cognitive load by grouping `soma --help` into Porcelain vs. Plumbing categories, adding `soma status` and `soma reproject --all` to eliminate silent projection staleness, and adding flag-based `soma goal project` subcommands over the version-2 `projects.yaml` engine.
- **Depends on:** `S3`
- **What it removes:** The 45-command uncategorized `--help` wall, one-substrate-at-a-time manual reprojection loops, and the need to hand-craft UUIDv4 + SHA-256 revision JSON payloads on stdin for terminal project edits.
- **Read first:**
  - [src/cli.ts](../src/cli.ts)
  - [src/cli/substrate-lifecycle.ts](../src/cli/substrate-lifecycle.ts)
  - [src/cli/onboarding.ts](../src/cli/onboarding.ts)
  - [src/cli/goal.ts](../src/cli/goal.ts)
  - [README.md](../README.md)
- **Allowed paths:** `src/cli.ts`, `src/cli/status.ts`, `src/cli/substrate-lifecycle.ts`, `src/cli/skill.ts`, `src/cli/snapshots.ts`, `src/cli/goal.ts`, `src/flows/onboarding/**`, `test/cli.test.ts`, `test/status-cli.test.ts`, `test/project-edit.test.ts`
- **Do NOT touch:** `src/policy/**`, `src/graph/**`, existing `project-edit` JSON stdin contract (must remain 100% intact)
- **Step-by-step instructions:**
  1. **Categorized `--help`:** Add a `category: "core" | "inspection" | "plumbing" | "deprecated"` tag to `CommandHelp` in `src/cli.ts`. Default `soma --help` lists **Core Commands** (`init`, `install`, `reproject`, `status`, `doctor`, `vsa`, `goal`, `memory`, `skill`, `policy`, `graph`, `ship`) and **Inspection & Maintenance** (`export`, `snapshot`, `telemetry`, `errata`, `feedback`, `migrate`, `uninstall`, `upgrade`), plus a footer `"Run 'soma --help --all' to include hook/daemon plumbing commands."` `soma --help --all` lists everything.
  2. **Subcommand aliases for split verbs:** Expose `soma skill project` / `soma skill unproject` and `soma snapshot history` / `soma snapshot rollback` while keeping top-level `project-skill`, `unproject-skill`, `history`, and `rollback` working as compatibility aliases.
  3. **`soma reproject --all`:** Detect every substrate with an existing projection under `<soma-home>/projections/` (or installed home binding) and reproject all of them in one command, reporting per-substrate status.
  4. **`soma status`:** Add a lightweight top-level `status` command showing: Soma home path, installed substrates + whether any projection is older than modified `~/.soma/{profile,policy,skills}/` sources, active VSA summary, and active work-registry session count.
  5. **Human project CLI:** Add `soma goal project set --id P1 --title "..." --lifecycle active [--parent P0] [--add-goal G1]... --confirm` as a thin terminal wrapper calling the exact same locked revision/receipt engine as `project-edit` (requiring explicit `--confirm` so principal confirmation discipline is preserved).
- **Acceptance probes:**
  ```sh
  bun src/cli.ts --help
  bun src/cli.ts --help --all
  bun test --timeout=60000 test/cli.test.ts test/status-cli.test.ts test/project-edit.test.ts
  ```

---

### Slice S10 — Quarantined Memory Triage & Unified Memory Recall Surface

- **Goal:** Bridge the split between legacy `MEMORY/*` / `quarantined` backfilled notes and active governed notes (`semantic/`, `procedural/`) so migrated history can be reviewed and promoted without manual file surgery.
- **Depends on:** `S5`
- **What it removes:** Dead-end `quarantined` backfill notes that `soma memory verify` refuses to promote, and confusion between `soma memory search` vs `soma memory recall`.
- **Read first:**
  - [architecture.md](./architecture.md)
  - [src/memory/memory-backfill.ts](../src/memory/memory-backfill.ts)
  - [src/memory/memory-recall.ts](../src/memory/memory-recall.ts)
  - [src/memory/memory-write.ts](../src/memory/memory-write.ts)
  - [src/cli/memory.ts](../src/cli/memory.ts)
- **Allowed paths:** `src/memory/**`, `src/cli/memory.ts`, `docs/architecture.md`, `test/memory-recall.test.ts`, `test/memory-backfill.test.ts`, `test/memory/quarantine-review.test.ts`
- **Do NOT touch:** `src/substrates/**`, `src/policy/**`
- **Step-by-step instructions:**
  1. Add `soma memory quarantine list [--limit <n>]` to list quarantined notes ranked by recall hit count (from `memory.recall` events) or recency.
  2. Add `soma memory quarantine approve <note-id> --principal-authority [--body <revised-text>]` (and `archive <note-id>`), routing promotion through the existing governed `supersede` / `principal-correction` atomic write + `events.jsonl` journal + `INDEX.md` rebuild contract (never mutating trust silently without `--principal-authority`).
  3. Add `--include-legacy` to `soma memory recall <query>` so a single query can optionally return governed notes first plus clearly badged `[legacy-unverified]` matches from uppercase `WORK/` / `KNOWLEDGE/` / `LEARNING/` directories.
- **Acceptance probes:**
  ```sh
  bun test --timeout=60000 test/memory-recall.test.ts test/memory-backfill.test.ts test/memory/quarantine-review.test.ts
  ```

---

## Stage 4: Multi-Environment Versatility

### Slice S11 — Pluggable Goal Sensors, Config-Driven Timezone, and Cross-Substrate `session-env`

- **Goal:** Remove hardcoded Meta Factory paths (`~/.config/ranger/state.sqlite`, `--tana-tag`), replace the hardcoded `Europe/Zurich` default timezone with `<soma-home>/config.yaml` + system IANA fallback, and add verified session-environment propagation beyond Claude Code.
- **Depends on:** `S3`
- **What it removes:** Hardcoded `Europe/Zurich` defaults in core flows, fixed unconfigurable Ranger SQLite paths in `goal sense`, and Claude-only session-env bias where other substrates expose session identifiers.
- **Read first:**
  - [src/home/soma-config.ts](../src/home/soma-config.ts)
  - [src/flows/goals/goal-sense-queue.ts](../src/flows/goals/goal-sense-queue.ts)
  - [src/flows/goals/goal-sense-rate.ts](../src/flows/goals/goal-sense-rate.ts)
  - [src/flows/goals/goal-sweep.ts](../src/flows/goals/goal-sweep.ts)
  - [src/substrates/adapters/session-env.ts](../src/substrates/adapters/session-env.ts)
- **Allowed paths:** `src/home/soma-config.ts`, `src/flows/goals/**`, `src/cli/goal.ts`, `src/substrates/adapters/session-env.ts`, `src/substrates/adapters/*/session-env.ts`, `README.md`, `test/goal-sense*.test.ts`, `test/goal-sweep.test.ts`, `test/substrates/session-env.test.ts`, and `test/goal-kinds.test.ts` and `test/flows/goal-baseline.test.ts` only if dropping the `Europe/Zurich` default needs them
- **Do NOT touch:** `src/policy/**`, `src/memory/**`
- **Step-by-step instructions:**
  1. **Timezone config:** Add optional `timezone?: string` (validated as a valid IANA zone via `Intl.DateTimeFormat`) to `<soma-home>/config.yaml` in `soma-config.ts`. Resolve timezone across `goal sweep` and `goal sense rate` as: explicit `--timezone` CLI flag → `config.timezone` → `Intl.DateTimeFormat().resolvedOptions().timeZone` → `"UTC"`.
  2. **Configurable JSON & SQLite goal sensors:** Allow `goals.sources.<name>` in `<soma-home>/config.yaml` (outside in-substrate-writable workspace trees, preserving path safety) to declare custom read-only SQLite or JSON-file sensor sources alongside the built-in `ranger-escalations` preset so non-Ranger principals can measure local queues and closure rates without editing Soma source code.
  3. **Session environment resolvers:** Audit hook payloads and environment variables across shipped adapters (`codex`, `grok`, `pi-dev`, `dsh`) so lifecycle/hook launchers propagate `SOMA_SESSION_ID` consistently whenever they spawn Soma child commands, and register verified native env vars in `session-env.ts` (never inventing fake IDs when none exists).
- **Acceptance probes:**
  ```sh
  bun test --timeout=60000 test/goal-sense-queue.test.ts test/goal-sense-rate.test.ts test/substrates/session-env.test.ts
  ```

---

### Slice S12 — `--public-safe` Projection & Export Mode for Cloud, CI, and Devcontainers

- **Goal:** Add a deterministic `--public-safe` flag to `soma export <substrate>` and `soma install <substrate> --workspace` that projects Soma's portable working method, communication contract, behavioral policy, and public/official skills while guaranteeing zero private Identity, Purpose wording, or personal Memory content is emitted.
- **Depends on:** `S2`
- **What it removes:** The all-or-nothing choice between exposing private `~/.soma` data inside a workspace/container or running cloud/CI coding sessions with no Soma method/skills at all.
- **Read first:**
  - [boundaries.md](./boundaries.md)
  - [copilot-cli-adapter.md](./copilot-cli-adapter.md)
  - [opencode-projection.md](./opencode-projection.md)
  - [src/cli/substrate-lifecycle.ts](../src/cli/substrate-lifecycle.ts)
  - [scripts/check-release-privacy.ts](../scripts/check-release-privacy.ts)
- **Allowed paths:** `src/home/**`, `src/substrates/**`, `src/flows/onboarding/**`, `src/cli/substrate-lifecycle.ts`, `docs/substrate-adapters.md`, `test/substrates/public-safe-projection.test.ts`
- **Do NOT touch:** `src/memory/**`, `src/graph/**`
- **Step-by-step instructions:**
  1. Add `publicSafe?: boolean` to `ProjectionInput` / `SomaInstallOptions`.
  2. Build a `scrubProjectionInputForPublicSafe(input)` transformer in `src/home/` that strips principal profile facts, mission/goal wording (retaining goal IDs only if referenced by project `VSA.md`), `MEMORY.md` / `INDEX.md` personal notes, relationship/private root paths, and non-public imported skills (keeping only official `soma-*` pack skills and skills explicitly marked `visibility: public` in frontmatter), while keeping `behavior.md` rules, working-method principles, and project `VSA.md`.
  3. Add a post-projection assertion in `--public-safe` mode that scans every emitted byte against the private-marker detector and fails closed before writing if any private marker or `~/.soma` home path remains.
  4. Test across all shipped substrates in `test/substrates/public-safe-projection.test.ts` by seeding canary private strings in every compartment (`principal.md`, `purpose.md`, `goals/G5.md`, `memory/semantic/`, `relationship/`) and asserting zero canary occurrences in the exported bundle.
- **Acceptance probes:**
  ```sh
  bun test --timeout=60000 test/substrates/public-safe-projection.test.ts test/release-privacy-guard.test.ts
  ```

---

### Slice S13 — Read-Only MCP Server (`soma mcp serve`, DD-10)

- **Goal:** Implement the read-only first slice of the Soma MCP Server over stdio JSON-RPC so MCP-capable substrates (Cursor, Claude Code, Codex, OpenCode, Copilot CLI, Antigravity) get budgeted, on-demand access to memory, skills, VSA, and identity without per-substrate extension code.
- **Depends on:** `S3`
- **What it removes:** Static-dump-only limitations on substrates that lack Pi-style in-process TypeScript extension APIs, and replaces doc-only coverage in `test/mcp-server-design.test.ts` with a real executable server.
- **Read first:**
  - [mcp-server.md](./mcp-server.md)
  - [design-decisions.md](../design/design-decisions.md) (DD-10)
  - [test/mcp-server-design.test.ts](../test/mcp-server-design.test.ts)
  - [src/components.ts](../src/components.ts)
- **Allowed paths:** `src/mcp/**`, `src/components.ts`, `src/cli.ts`, `src/cli/mcp.ts`, `docs/mcp-server.md`, `test/mcp/**`, `scripts/boundaries/closure-baseline.json`
- **Do NOT touch:** `src/graph/**`, `src/ship/**`
- **Step-by-step instructions:**
  1. Create a new `mcp` component in `src/mcp/` (`publicEntries: ["src/mcp/index.ts"]`) implementing a minimal, dependency-free stdio MCP JSON-RPC 2.0 server (`initialize`, `tools/list`, `tools/call`) with strict response-byte and pagination budgets per [mcp-server.md](./mcp-server.md).
  2. Expose the read-only first-slice tools from DD-10 (using canonical `soma_vsa_active` / `soma_vsa_check` names plus `soma_isa_*` aliases required by `mcp-server-design.test.ts`):
     - `soma_identity_context`
     - `soma_skill_registry`, `soma_skill_route`, `soma_skill_load`
     - `soma_vsa_active` (`soma_isa_active`), `soma_vsa_check` (`soma_isa_check`)
     - `soma_algorithm_classify`
     - `soma_memory_recall`, `soma_memory_search`, `soma_memory_read`
  3. Return structured `{ status: "requires_confirmation" }` stubs for the four deferred mutating tools (`soma_memory_promote`, `soma_vsa_scaffold`/`soma_isa_scaffold`, `soma_algorithm_new`, `soma_algorithm_advance`) per DD-10.
  4. Validate scope and path containment on every read tool; fail closed without leaking excerpts on out-of-scope paths. Never log raw prompts or tool outputs.
  5. Wire `soma mcp serve [--soma-home <dir>] [--substrate <id>]` as a lazy loader in `src/cli.ts`.
- **Acceptance probes:**
  ```sh
  bun run check:boundaries
  bun test --timeout=60000 test/mcp-server-design.test.ts test/mcp/
  ```

---

### Slice S14 — Git-Backed Home Replication (`soma replicate`, DD-11)

- **Goal:** Implement `soma replicate status|plan|push|pull` using a Git transport backend with Soma-owned scope filtering, secret/private-scope guards, pre-pull snapshots, deterministic `events.jsonl` / work-state merging, and explicit conflict reporting.
- **Depends on:** `S5`
- **What it removes:** Single-machine lock-in for `~/.soma/` and ad-hoc manual `git pull` / `rsync` hacks that risk leaking `memory/RAW/`, `memory/SECURITY/`, or silently clobbering profile edits with last-writer-wins.
- **Read first:**
  - [home-replication.md](./home-replication.md)
  - [design-decisions.md](../design/design-decisions.md) (DD-11)
  - [src/memory/memory-audit-replication.ts](../src/memory/memory-audit-replication.ts)
  - [src/home/snapshots.ts](../src/home/snapshots.ts)
- **Allowed paths:** `src/replicate/**`, `src/components.ts`, `src/cli.ts`, `src/cli/replicate.ts`, `docs/home-replication.md`, `test/replicate/**`, `scripts/boundaries/closure-baseline.json`
- **Do NOT touch:** `src/substrates/**`, `src/graph/**`
- **Step-by-step instructions:**
  1. Create a `replicate` component in `src/replicate/` implementing DD-11's scope eligibility table:
     - Eligible by default: `profile/`, `policy/` (excluding machine-local runtime staging), `skills/`, `vsa/`, closed `memory/STATE/events-archive/*` + `events.jsonl` merged deterministically by event ID, and session-keyed work pointers.
     - Opt-in only: `memory/semantic/`, `memory/procedural/`, `memory/KNOWLEDGE/`, `memory/LEARNING/`.
     - Off by default (refused unless explicitly configured and policy-cleared): `memory/RELATIONSHIP/`, `memory/RAW/`, `memory/SECURITY/`, `runtime/`.
  2. Before `pull` applies any remote state, take an automatic local snapshot via `src/home/snapshots.ts` so `soma rollback` always recovers cleanly.
  3. Auto-merge only append-only event streams (by event ID, preserving chronological segment order) and disjoint session-keyed work files; for any concurrent edit to durable markdown/YAML (`profile/*`, `projects.yaml`, notes, skills), **refuse last-writer-wins**, leave local files untouched or staged in a conflict report, and exit non-zero naming the conflicting paths.
  4. Do **not** auto-reproject substrates during `pull` (per DD-11 implication: *"Home replication must not automatically refresh substrate projections"*); print a reminder to run `soma reproject --all`.
- **Acceptance probes:**
  ```sh
  bun run check:boundaries
  bun test --timeout=60000 test/memory-audit-replication.test.ts test/replicate/
  ```

---

## Stage 5: Residual Closure Reduction

`bun run check:boundaries` on `f4dfb773` (S3 landed) still measures `flows-lifecycle` 52,161, `flows-onboarding` 48,492, `flows-errata` 27,385 and `flows-goals` 21,270 lines. The residual is not flow code: it is the components the flows call, counted through whichever entry the importing file names. Each slice below removes one fan-in by adding leaf `publicEntries` (or splitting one), then **lowers** the affected ceilings in [closure-baseline.json](../scripts/boundaries/closure-baseline.json).

Rules for every slice in this stage:

- **Never raise a ceiling.** `bun scripts/check-boundaries.ts --update-baseline` rewrites every ceiling from the actual size; after running it, restore every entry the change did not shrink, and check that `git diff -- scripts/boundaries/closure-baseline.json` contains no increased number.
- **A `types.ts` leaf declares, it does not re-export.** A `from "./heavy-module"` edge keeps that module's closure, so types a consumer needs move into the leaf.
- **Dynamic `import()` counts.** `scripts/check-boundaries.ts` records `import("…")` as a `dynamic-import` edge (the `ts.SyntaxKind.ImportKeyword` branch of `collectSpecifiers`) and `calculateClosures` walks every edge whatever its kind. A lazy loader therefore never shrinks a closure, and no slice in this stage may rely on one.
- **One fan-in per slice.** All three slices edit `src/components.ts` and `closure-baseline.json`; land them in order (`S15` → `S16` → `S17`) so the two files never conflict in a stack.
- **No behavior change.** These are import-graph slices. `S17` is the one exception to "no signature change": it narrows `installSpecFor`'s return type to facts, and its card names every call site outside `substrates` that moves as a result.

---

### Slice S15 — `graph` Leaf Entries for Type-Only and Repo-Ref Consumers

- **Goal:** Take the `graph` barrel (8,903-line closure, 36 files reachable) out of the components that import only its types or its repo-ref/proposal helpers, without changing any `graph` function's behavior.
- **Depends on:** `S3`
- **What it removes:** the `graph/index` edges at [src/algorithm/algorithm.ts:10](../src/algorithm/algorithm.ts) (`type BridgedNodeReport`), [src/cli/algorithm.ts:31](../src/cli/algorithm.ts) (`type BridgedNodeReport`), [src/flows/goals/goal-sweep.ts:8](../src/flows/goals/goal-sweep.ts) (`type GraphStore`) — a type-only import still counts the full 8,903-line closure — and at [src/flows/errata/errata.ts:12](../src/flows/errata/errata.ts) (`GITHUB_DOTCOM`, `parseProposal`, `parseRemoteUrl`, `proposalFrontMatterSchema`, `runCommand`) and [src/ship/github.ts:3](../src/ship/github.ts) (`createGhCliTransport`, `GITHUB_DOTCOM`, `parseRemoteUrl`, `runCommand`, `GitHubApiTransport`).
- **Read first:**
  - [src/graph/index.ts](../src/graph/index.ts) — the re-export map, symbol by symbol
  - [src/graph/work-graph.ts](../src/graph/work-graph.ts) — `BridgedNodeReport` (~line 325) and `GraphStore` (~line 789) sit in this 2,117-line module
  - [src/graph/work-graph-ref.ts](../src/graph/work-graph-ref.ts), [src/graph/proposal-file.ts](../src/graph/proposal-file.ts), [src/graph/work-graph-probes.ts](../src/graph/work-graph-probes.ts), [src/graph/work-graph-github.ts](../src/graph/work-graph-github.ts)
  - [src/components.ts](../src/components.ts) — the `graph` entry and its node #810 note
  - `gh issue view 810`
- **Allowed paths:** `src/graph/**`, `src/algorithm/algorithm.ts`, `src/cli/algorithm.ts`, `src/flows/goals/goal-sweep.ts`, `src/flows/errata/errata.ts`, `src/ship/github.ts`, `src/components.ts`, `scripts/boundaries/closure-baseline.json`, `test/boundaries.test.ts`, `test/graph/**`
- **Do NOT touch:** the re-export lines in `src/graph/index.ts` (the barrel keeps working for `src/cli/graph.ts` and every other caller), the behavior of any `graph` function, `src/cli/policy.ts` and `src/cli/graph.ts` (their imports need `work-graph-bridge.ts`, whose own closure is 8,344 lines — a leaf there saves ~560 lines and is not worth the churn)
- **Step-by-step instructions:**
  1. Create `src/graph/types.ts` and **declare** there the types type-only consumers need: `BridgedNodeReport`, `GraphStore`, and the declarations they reference (`NodeState`, `NodeRef`, `StoreCreationData`). Give `types.ts` no import edge into `src/graph/**` other than leaves that are themselves type-only; `work-graph.ts` imports the declarations from `./types` and re-exports them unchanged so its own consumers keep working.
  2. Add `src/graph/types.ts` to `graph.publicEntries` in `src/components.ts` and rewrite the node #810 note: the single-entry shape still holds for runtime imports; a type-only consumer reads `types.ts`.
  3. Add `src/graph/work-graph-ref.ts`, `src/graph/proposal-file.ts` and `src/graph/work-graph-probes.ts` to `graph.publicEntries`, and repoint `src/flows/errata/errata.ts` at the module that declares each symbol (`work-graph-ref.ts`, `proposal-file.ts`, `work-graph-probes.ts`). Add `src/graph/work-graph-github.ts` as a public entry and repoint `src/ship/github.ts` (`work-graph-ref.ts` + `work-graph-github.ts`).
  4. Point the three type-only importers at `src/graph/types.ts`.
  5. Run `bun scripts/check-boundaries.ts --update-baseline`, then restore every ceiling that did not go down; the shrunken entries to expect are `algorithm`, `flows-goals`, `flows-errata`, `flows-lifecycle` (its `algorithm-loop-executor.ts` reaches `algorithm.ts`, which drops the graph closure) and `ship`.
- **Expected effect (measured before this slice, on `f4dfb773`):** `graph/index` 8,903 lines; `work-graph-ref` 2,619; `proposal-file` 3,739; `work-graph-probes` 4,084; `work-graph-github` 6,561; the ref+proposal+probes union 5,204. `algorithm` 17,090 → about 9,400; `flows-goals` 21,270 → about 13,500; `flows-errata` 27,385 → about 23,700; `flows-lifecycle` 52,161 → about 44,400; `ship` 14,900 → about 12,500.
- **Acceptance probes:**
  ```sh
  bun run typecheck
  bun run lint
  bun run check:boundaries
  ! grep -n 'graph/index' src/algorithm/algorithm.ts src/cli/algorithm.ts src/flows/goals/goal-sweep.ts src/flows/errata/errata.ts src/ship/github.ts
  bun test --timeout=60000 test/boundaries.test.ts test/graph/
  ```

---

### Slice S16 — `memory` Leaf Entries for Digest, Index, Note and Category Consumers

- **Goal:** Take the `memory` barrel (9,984-line closure, 42 files reachable) out of the components that need one memory helper, and give category consumers the 269-line leaf instead of the whole card.
- **Depends on:** `S15`
- **What it removes:** the `memory/index` edges in the three substrate session-digest adapters ([claude-code/session-digest.ts:5](../src/substrates/adapters/claude-code/session-digest.ts), [codex/session-digest.ts:7](../src/substrates/adapters/codex/session-digest.ts), [antigravity/session-digest.ts:9](../src/substrates/adapters/antigravity/session-digest.ts)), [src/substrates/doctor-projection-input.ts:4](../src/substrates/doctor-projection-input.ts), [src/flows/errata/errata.ts:14](../src/flows/errata/errata.ts), [src/flows/lifecycle/memory-projection-reproject.ts:6](../src/flows/lifecycle/memory-projection-reproject.ts), [src/flows/lifecycle/memory-promotion.ts:14](../src/flows/lifecycle/memory-promotion.ts), [src/flows/onboarding/install.ts:7](../src/flows/onboarding/install.ts) and [:13](../src/flows/onboarding/install.ts), and [src/flows/onboarding/home-bootstrap.ts:5](../src/flows/onboarding/home-bootstrap.ts).
- **Read first:**
  - [src/memory/index.ts](../src/memory/index.ts) — which module declares each symbol
  - [src/memory/memory-index.ts](../src/memory/memory-index.ts), [memory-episodic.ts](../src/memory/memory-episodic.ts), [memory-note.ts](../src/memory/memory-note.ts), [memory-write.ts](../src/memory/memory-write.ts), [memory-readmes.ts](../src/memory/memory-readmes.ts)
  - [src/components.ts](../src/components.ts) — `memory` lists `index.ts` and `types.ts` only
- **Allowed paths:** `src/memory/**`, `src/substrates/adapters/*/session-digest.ts`, `src/substrates/doctor-projection-input.ts`, `src/flows/errata/errata.ts`, `src/flows/lifecycle/memory-projection-reproject.ts`, `src/flows/lifecycle/memory-promotion.ts`, `src/flows/onboarding/install.ts`, `src/flows/onboarding/home-bootstrap.ts`, `src/components.ts`, `scripts/boundaries/closure-baseline.json`, `test/boundaries.test.ts`, `test/memory/**`, `test/flows/memory.test.ts`
- **Do NOT touch:** `src/cli/memory.ts` (the memory CLI is the one consumer that legitimately needs the barrel), any memory function's behavior, `src/memory/types.ts` (already a public entry)
- **Step-by-step instructions:**
  1. Add `src/memory/memory-readmes.ts`, `src/memory/memory-note.ts`, `src/memory/memory-episodic.ts`, `src/memory/memory-index.ts` and `src/memory/memory-write.ts` to `memory.publicEntries` in `src/components.ts`.
  2. Repoint each consumer at the module that declares the symbol: `SOMA_MEMORY_CATEGORIES` / `SOMA_MEMORY_CATEGORY_READMES` → `memory-readmes.ts`; `serializeMemoryNote` / `toNoteIdSlug` / `noteIdSlugSegment` → `memory-note.ts`; `hasSessionDigest` / `writeSessionDigest` → `memory-episodic.ts` (the result type from `memory/types.ts`); `loadMemoryIndexForProjection` / `reindexMemoryIfStale` → `memory-index.ts`; `writeMemoryNote` → `memory-write.ts`; `WritableNoteType` / `SOMA_MEMORY_BACKFILL_TYPE_MAP` → `memory/types.ts`.
  3. Where a leaf needs a type another memory module declares, import the type from `src/memory/types.ts` instead of from the module that carries code; a leaf that re-exports from a heavier module keeps that module's closure.
  4. Run `bun scripts/check-boundaries.ts --update-baseline` and restore every ceiling that did not go down.
- **Expected effect (leaf closures measured on `f4dfb773`):** `memory/index` 9,984; `memory-readmes` 269 (1 file); `memory-note` 3,500; `memory-episodic` 3,893; `memory-index` 5,600; `memory-write` 5,105; `memory/types` 3,175. `flows-errata` drops by about 6,500, `flows-lifecycle` by about 4,400, `flows-onboarding` by about 4,100 and `substrates` by about 4,000.
- **Acceptance probes:**
  ```sh
  bun run typecheck
  bun run lint
  bun run check:boundaries
  ! grep -nE 'memory(/index)?"' src/substrates/adapters/*/session-digest.ts src/substrates/doctor-projection-input.ts src/flows/errata/errata.ts src/flows/lifecycle/memory-projection-reproject.ts src/flows/lifecycle/memory-promotion.ts src/flows/onboarding/install.ts src/flows/onboarding/home-bootstrap.ts
  bun test --timeout=60000 test/boundaries.test.ts test/memory/ test/flows/memory.test.ts
  ```

---

### Slice S17 — `substrates` Install-Spec Facts/Hooks Split

- **Goal:** Make the adapter registry return facts only, so `installSpecFor(substrate)` stops pulling every adapter's code. Today [install-spec-registry.ts](../src/substrates/install-spec-registry.ts) statically imports all eight `adapters/<substrate>/install` modules and its closure is 25,768 lines over 135 files, 12,615 of them under `src/substrates/adapters`.
- **Depends on:** `S16`
- **What it removes:** the executable hook fields (`homeProjection`, `workspaceProjection`, `postProjection`, `validator`, `optionalHomeFiles`, `uninstall`) from the registry's return value, so the facts-only lookup stops reaching adapter code. The hook fan-in moves to a second registry that only hook consumers import.
- **Read first:**
  - [src/substrates/install-spec.ts](../src/substrates/install-spec.ts) — `SubstrateInstallSpec` mixes facts and hooks in one object
  - [src/substrates/install-spec-registry.ts](../src/substrates/install-spec-registry.ts), [src/substrates/home-projection.ts](../src/substrates/home-projection.ts), [src/substrates/skill-projection.ts](../src/substrates/skill-projection.ts)
  - [src/substrates/adapters/skill-stub-doctor.ts:35](../src/substrates/adapters/skill-stub-doctor.ts) and [src/substrates/adapters/claude-code/projection-self-repair.ts:43](../src/substrates/adapters/claude-code/projection-self-repair.ts) — two callers that read facts only and pay the fan-in today
  - [src/components.ts](../src/components.ts) — `substrates.publicEntries`
- **Allowed paths:** `src/substrates/**`, `src/cli/substrate-lifecycle.ts`, `src/flows/onboarding/install.ts`, `src/components.ts`, `scripts/boundaries/closure-baseline.json`, `test/substrates/**`, `test/install.test.ts`, `test/greenfield-install.test.ts`, `test/cli.test.ts`, `test/lifecycle-soma-home-isolation.test.ts`, `test/boundaries.test.ts`, `test/grok-install.test.ts`
- **Do NOT touch:** `src/memory/**`, `src/graph/**`, `src/flows/**` other than `src/flows/onboarding/install.ts`, `src/cli/**` other than `src/cli/substrate-lifecycle.ts`, the set of shipped substrates, any projection a substrate produces
- **Step-by-step instructions:**
  1. Split the spec type in `src/substrates/install-spec.ts` into `InstallSpecFacts` — `substrate`, `defaultHome`, `homeFiles`, `obsoleteHomeFiles`, `ownedSubtrees`, `vsaSkillProjection`, `skillsLoaderDir`, `skillsLoading`, `skillsDiscovery`, `lifecycleProjection`, `privateRoots` — and `InstallSpecHooks` — `homeProjection`, `workspaceProjection`, `postProjection`, `validator`, `optionalHomeFiles`, `uninstall`. Keep `SubstrateInstallSpec` as their intersection so every existing annotation compiles.
  2. Give each adapter a facts module (`src/substrates/adapters/<id>/spec.ts`) that imports only `../../install-spec` and type-only policy/core modules: no `./adapter`, no `./config`, no `node:fs`. Its `install.ts` composes `{ ...facts, ...hooks }` and keeps exporting the same `*InstallSpec` object, so a caller that imports the adapter's own spec object keeps working.
  3. Point `install-spec-registry.ts` at the facts modules only, so `installSpecFor(substrate)` is synchronous and returns `InstallSpecFacts`. Add `src/substrates/install-hooks-registry.ts` that imports the eight `adapters/<id>/install` modules and exports `installHooksFor(substrate)`, `installSpecWithHooksFor(substrate)` (the old combined shape) and `allInstallSpecsWithHooks()` (the enumerator the hook-reading tests need). It is a **static** import: a dynamic `import()` would record the same edge and leave the closure unchanged.
  4. Repoint the hook consumers inside `substrates` — `home-projection.ts`, `skill-projection.ts`, `adapters/content-compare-doctor.ts` — at `installSpecWithHooksFor`, and leave the facts-only ones on `installSpecFor`.
  5. `installSpecFor`'s return type narrows to `InstallSpecFacts` and `allInstallSpecs()` to `readonly InstallSpecFacts[]`, so every call site outside `substrates` that reads a hook field stops compiling. Repoint exactly these to `installSpecWithHooksFor`, changing nothing else: [src/cli/substrate-lifecycle.ts:219](../src/cli/substrate-lifecycle.ts) (`workspaceProjection`), [src/flows/onboarding/install.ts](../src/flows/onboarding/install.ts) (lines 65, 66, 187, 229, 274, 583 — `workspaceProjection`, `optionalHomeFiles`, `validator`, `uninstall`), `test/install.test.ts` (lines 440, 457, 459, 465, 469, 470, 473, 474 — line 440 enumerates through `allInstallSpecsWithHooks()`), `test/greenfield-install.test.ts:357`, `test/grok-install.test.ts:39` (line 40 expects the registry to return the `grokInstallSpec` object itself). Repoint every other site `tsc` names only if it reads a hook field; leave facts readers on `installSpecFor`. `src/substrates/index.ts` keeps exporting both lookups.
  6. Add a `test/boundaries.test.ts` case asserting `install-spec-registry.ts` imports no `adapters/*/install` module and no hooks registry, then run `bun scripts/check-boundaries.ts --update-baseline` and restore every ceiling that did not go down.
- **Expected effect (measured on `f4dfb773`, before `S15`/`S16`):** `install-spec-registry.ts` 25,768 → about 4,600 (`install-spec.ts` alone is 4,431, plus the eight facts modules). The facts-only consumers drop by the fan-in they stop reaching: `adapters/skill-stub-doctor.ts` 36,527, `adapters/doctor.ts` 36,527, `adapters/claude-code/projection-self-repair.ts` 25,813.
- **Signature change:** two narrowings and no behavior change: `installSpecFor` returns `InstallSpecFacts` and `allInstallSpecs()` returns `readonly InstallSpecFacts[]`. The eight adapters' `*InstallSpec` constants keep their combined type. Hook readers named in step 5 move to `installSpecWithHooksFor`.
- **What this slice does not do:** `home-projection.ts` (25,924) and `skill-projection.ts` (26,785) call `installSpecWithHooksFor`, so they keep the adapter fan-in, and so do `flows-lifecycle` and `flows-onboarding`. Their ceilings barely move; see the floor section below.
- **Acceptance probes:**
  ```sh
  bun run typecheck
  bun run lint
  bun run check:boundaries
  ! grep -E 'adapters/.*/install' src/substrates/install-spec-registry.ts
  ! grep -E 'install-hooks-registry' src/substrates/install-spec-registry.ts
  bun test --timeout=60000 test/boundaries.test.ts test/substrates/ test/install.test.ts test/greenfield-install.test.ts test/cli.test.ts
  ```

---

### The closure floor after S17

After `S15`–`S17` there is no S18: what remains on `flows-lifecycle` and `flows-onboarding` is the fan-in of generic substrate dispatch, and no further leaf entry reaches it.

- **A lazy loader is not a lever.** `scripts/check-boundaries.ts` records `import("…")` as a `dynamic-import` edge (`ts.SyntaxKind.ImportKeyword` in `collectSpecifiers`, ~line 166) and `calculateClosures` walks every edge whatever its kind (~line 402). Wrapping an adapter in `() => import("./adapters/<id>/install")` leaves the closure exactly as it was.
- **Generic dispatch must reach all eight adapters.** Every path that builds a projection for a substrate named at runtime — `soma install <substrate>`, `soma reproject --substrate`, `flows/lifecycle/memory-projection-reproject.ts` — reaches all eight adapters' projection builders. That fan-in is 25,768 lines over 135 files, of which 12,615 are the adapters' own code (`claude-code` 2,625, `codex` 1,936, `pi-dev` 1,848, `shared` 1,591, `antigravity` 1,461, `grok` 1,422, `dsh` 723, `cursor` 127, `anthropic-cowork` 113).
- **Measured, not estimated:** repointing the three `src/flows/onboarding/*.ts` files off the `substrates/index` barrel (39,161 lines) to the eleven leaf modules their 28 imported names live in gives 37,641 lines — a 1,520-line saving, because `home-projection.ts` and `skill-projection.ts` are among those leaves and carry the fan-in with them.
- **What would go below the floor:** a caller that names its substrate at compile time (so the other seven adapters are never in its graph), or smaller adapter projection modules. Both are a design change to `S2`'s dispatch, not an atomic one-PR slice, and neither is planned here.
