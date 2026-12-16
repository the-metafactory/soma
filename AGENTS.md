# Soma Agent Instructions

Soma is the substrate-portable Personal AI Assistant core. It extracts the
assistant body from any one host: identity, telos, ISA, skills, memory, policy,
learning, and adapter contracts.

## How To Work In This Repo

- Treat `VSA.md` as the current source of truth for scope, criteria, decisions,
  and verification.
- Read `README.md`, `docs/architecture.md`, and
  `docs/substrate-adapters.md` before changing architecture.
- Keep substrate-specific behavior behind adapter boundaries.
- Keep the core filesystem-native and model-provider-neutral.
- Prefer deterministic TypeScript contracts over prompt-only conventions.
- Use Bun for scripts and tests.
- To add a top-level command, add a loader to `COMMANDS` in `src/cli.ts` and
  its usage to `loadCommandHelp`. The loader imports the command's module when
  the command runs. Hooks call `soma policy guard` on every tool call and
  `algorithm classify` on every prompt, and each module that `soma` loads up
  front adds to that start time.
- Keep the hook hot paths light: `src/cli/policy.ts`,
  `src/cli/algorithm-classify.ts`, and the workers that load them
  (`src/cli/policy-worker.ts`, `src/cli/mode-classifier-worker.ts`). Inside a
  component, import from the defining module. Across components,
  `bun run check:boundaries` requires the public entry, and some of those are
  large: the four `src/flows/<domain>/index.ts` entries reach 21,000 to 62,000
  lines each. Move an import that only some actions use inside those actions,
  as `src/cli/algorithm.ts` does for `../flows/lifecycle/index`.
- Verify changes with `bun run test` and `bun run typecheck` (`bun run test` passes `--timeout=60000`, since bun's default 5 s per test is too short for the install tests on a loaded host, and `--parallel=6`, which runs the files across six workers; one worker per core timed out install tests on a loaded laptop). Use `bun run test:unit` while iterating: it runs every test file except the ones `INTEGRATION_PATTERNS` in `scripts/run-test-tier.ts` names, and `bun run test:integration` runs those. Read the list there rather than guessing from a name: the families are name matches such as install, hook and worker, and CLI coverage is thinner than the name suggests — `test/cli-goal.test.ts` and the other `cli-*.test.ts` files are unit tier. Every test file `bun test` finds under `test/` lands in one tier, which `test/test-tier-runner.test.ts` proves.

## Enforced rules

Each rule pairs with the check that enforces it and the commit it was proven
on: the check fails on that commit's mistake and passes on the fix. When a
rule here is broken and nothing failed, fix the check, not only the code.

| Rule | Enforced by | Proven on |
| --- | --- | --- |
| Intention and work registry writes share one portable directory lock. Competing prompts fire an intention once. | `src/core/portable-directory-lock.ts`, `test/memory-intention-fire.test.ts`, `test/memory-intentions.test.ts` and `test/home/work-registry.test.ts` | 4dfc435 (six fired records for one intention), 1a2ee1d (legacy writer displaced, `test/core/directory-lock.test.ts`) |
| The grant, map limit and manifest tests must reject a denied grant, a rejected 100th root and a leaked pack manifest. | `bun run check:guard-mutations` in Portability CI | 31cfb53 (assertion), c3516bd (missing boundary), c972beb (fixture) |
| VSA readers must preserve CRLF metadata and unchanged input bytes. | Shared `splitFrontmatter` in `src/vsa/vsa-parse.ts`, tested in `test/vsa.test.ts` | 7df2f1b (CRLF input lost its effort in `parseVsa`) |
| A list of three or more string literals has one owner; other copies derive from it (`(typeof XS)[number]`). Add a substrate to `SHIPPED_SUBSTRATES` in `src/policy/types.ts`, not per command. | `bun run check:literal-sets` (`scripts/check-literal-sets.ts`, shrink-only `scripts/literal-sets/baseline.json`), CI step "Literal sets". It scans `src/**/*.ts` and catches a new list with the same members as another, or one member added or dropped; a copy that drifted further is a review call. The `.mjs` hook sources run standalone and cannot import the owners, so they are not scanned. | be80040 (#856, `GoalStatus` copied from `GOAL_STATUSES`) |
| A `catch` in `src/` reads its error. No `catch {}`, no unread binding, no `.catch(() => fallback)`. Reading it is the floor: handle the case you expect (`isEnoent(error)`) and rethrow the rest, or rethrow with `{ cause }`; logging and then returning a fallback still fails open, and that is a review call. | ESLint `soma/no-discarded-error` (`eslint.config.js`), grandfathered in `eslint-suppressions.json`; `bun run check:suppressions` fails when any file's count grows against the Git base, counting bulk suppressions, inline disables that name the rule, and bare inline disables. A new exception is the principal's call | c2d2f92 (#723, unreadable ledger read as empty) |
| Code under `src/` that needs the caller's directory calls `invocationCwd()`, not `process.cwd()`: the arc launcher `cd`s into soma's install tree first. A file that must read `process.cwd()` joins the allowlist with its reason. | `test/core/invocation-cwd-boundary.test.ts`. It catches a call, a reference or a destructure of `process.cwd`, line by line; it does not check how often an allowlisted file reads it. | 1940225 (#1337, `soma ship merge` checked its grant against the install tree) |
| A runtime-policy prompt-rule change is judged on real text, not on the one case in front of it. A witnessed false positive lands in the corpus as a `"denied": true` row before its fix, and the fix flips it. | `test/flows/runtime-policy-corpus.test.ts` over `test/fixtures/runtime-policy/corpus.jsonl` (372 passages from this repo's reviews, commits and docs) | 1240631^ (before #472: 32 passages denied that the current rules clear) |
| Use the glossary's words: CONTEXT.md "Not synonyms" lines name the banned alias for each term (`substrate`, not `host` or `harness`; `principal`, not `user`; no bare `agent`). | Docs only. Sage's ContextDrift lens flags it in review. A word lint fired mostly on correct text (`host` as a forge host or the machine, `harness-eval`, DeepSeek Harness), so none ships. | none (#577, #639, #763, #881, #925 flagged in review) |

## Substrate Adapters

Shipped adapters, each projecting the same Soma core into substrate-native
primitives (see `docs/substrate-adapters.md`):

- **codex** — `~/.codex/` rules + lifecycle hook
- **claude-code** — `CLAUDE.md`, `~/.claude/` rules, hooks, skills
- **cursor** — `.cursorrules` + `.cursor/rules/soma/`
- **pi-dev** — `~/.pi/agent/` core extension + skills
- **grok** — `~/.grok/` auto-loaded skills + `AGENTS.md` pointer, native
  subagent surfaces, and fail-closed `PreToolUse` hooks (Windows-verified)
- **dsh** — `~/.dsh/` auto-discovered skills + `AGENTS.md` pointer (DeepSeek
  Harness; loader-mode registry symlinks)

## Design Boundaries

Soma does not replace:

- Cortex as the collaboration surface
- Myelin as the bus/protocol stack
- Arc as the package manager
- Signal as observability
- Spawn as isolated execution
- Compass as governance

Soma supplies the portable personal assistant core those systems can host,
install, observe, execute, or govern.

## Public/Private Boundary

Do not add private principal data, credentials, customer data, or local secrets
to public templates. Use placeholders and generic examples.

## Agent skills

### Issue tracker

Issues live in the-metafactory/soma GitHub Issues, accessed via the `gh` CLI. See `docs/agents/issue-tracker.md`.

### Triage labels

Five canonical roles (`needs-triage`, `needs-info`, `ready-for-agent`, `ready-for-human`, `wontfix`) used as-is. See `docs/agents/triage-labels.md`.

### Design Decisions

Single-context repo. Design Decisions follow the **metafactory DD format** (numbered DD-N) at `design/design-decisions.md`. `VSA.md` is the live source of truth; DDs are the durable rule-record. See `docs/agents/domain.md`.

