# Antigravity Substrate

**Status:** Implemented (Slices 1–3: `#1392`, `#1393`, `#1394`)
**Target substrate id:** `antigravity`
**Primary mode:** `home`
**Secondary modes:** `workspace`, `export`
**Last reviewed against Antigravity CLI:** `1.5.31`
**Tracking issues:** Slice 1 (`#1392`), Slice 2 (`#1393`), Slice 3 (`#1394`)

**Verification state:** Empirical probes 1, 2, 3a, 3b, and 3c executed on 2026-12-15 against `agy` `1.5.31` in an isolated `/tmp` workspace (see [Empirical Probes](#empirical-probes)). Slices 1–3 implemented in `src/substrates/adapters/antigravity/`, `src/execution/antigravity-executor.ts`, and `src/tools/inference/backends/antigravity.ts`.

This document specifies how Soma projects into **Antigravity** (`agy` CLI, Antigravity Desktop App, and Antigravity IDE) as a first-class substrate, how Antigravity lifecycle hooks enforce Soma runtime policy and mode classification, and how optional `SubstrateExecutor` and `InferenceBackend` contracts integrate with `agy`.

## Purpose & Scope

Soma separates three decoupled contracts for Antigravity, delivered in independent slices:

1. **Substrate Adapter** (`SomaAdapter` + `SubstrateInstallSpec`): Projects Soma's portable compartments (Identity, Purpose, Verification, Skills, Memory, Policy, Learning) into Antigravity's native customization surfaces (`~/.gemini/config/` globally, `.agents/` per workspace) so Soma has presence across `agy`, Antigravity Desktop, and Antigravity IDE sessions without making Antigravity the source of truth.
2. **Optional `SubstrateExecutor`** (`src/execution/antigravity-executor.ts`): Headless task invocation via `agy -p --output-format stream-json --sandbox`, separate from projection.
3. **Optional `InferenceBackend`** (`src/tools/inference/backends/antigravity.ts`): One-shot internal model calls (`inference()`, `advisor()`, model-backed policy inspection), gated on verifying `privateCall: true` isolation.

## Antigravity Substrate Facts

All three Antigravity surfaces (`agy` CLI, Antigravity Desktop App, and Antigravity IDE) share the same customization discovery roots and loader rules:

| Antigravity Surface | Mechanism | Soma Projection Target |
|---|---|---|
| Global customization root | `~/.gemini/config/` auto-discovers plugins, skills, hooks, and MCP configs | `defaultHome: ".gemini/config"` |
| Workspace customization root | `.agents/` (walks from `cwd` up to repository root) | `<cwd>/.agents/` |
| Native plugin bundle | `plugins/<name>/` with `plugin.json`, `rules/`, `skills/`, `hooks.json` at plugin root, `mcp_config.json` | `~/.gemini/config/plugins/soma/` (`ownedSubtrees: ["plugins/soma"]`) |
| Always-on rules | `rules/AGENTS.md` (and `GEMINI.md` / `AGENTS.md`); **24,000-byte per-file cap** (line-truncated after `@[label](path)` expansion) and **20,000-token aggregate rules budget** (over-budget rules demote to path pointers) | `plugins/soma/rules/AGENTS.md` |
| Progressive-disclosure skills | `skills/<name>/SKILL.md` (`name` + `description` injected up front; body loaded on demand) | `plugins/soma/skills/soma/` + `~/.gemini/config/skills/` |
| Lifecycle hooks | `hooks.json` at plugin root (`SessionStart`, `PreInvocation`, `PreToolUse`, `PostToolUse`, `PostInvocation`, `Stop`), strict camelCase protojson I/O | `plugins/soma/hooks.json` + `plugins/soma/hooks/*` |
| MCP client config | `mcp_config.json` (Stdio or Streamable HTTP) | Optional `plugins/soma/mcp_config.json` |
| Plugin validator | `agy plugin validate <target> --strict --json` | `soma doctor` oracle for `antigravity` |
| Non-interactive CLI | `agy -p --output-format stream-json --sandbox` | Optional `AntigravityExecutor` |

**Non-touch boundary:** Soma must never edit Antigravity authentication state, `~/.gemini/antigravity-cli/settings.json`, `~/.gemini/config/config.json` (plugin enable/disable preferences), conversation transcripts, or caches.

## Projection Layout

### Why a Hybrid Plugin + Global Skill Loader

Packaging Soma's owned files as an Antigravity plugin under `~/.gemini/config/plugins/soma/` while placing curated registry skills in `~/.gemini/config/skills/` gives four properties:

1. **Zero shared-file patching:** Rules, entry skill, hooks, and optional MCP live inside `plugins/soma/`, an exclusive Soma subtree (`ownedSubtrees: ["plugins/soma"]`). Soma never marker-patches principal-owned global `hooks.json`, `mcp_config.json`, or `AGENTS.md`.
2. **Principal-controlled toggle:** The principal can enable or disable Soma natively with `agy plugin enable soma` / `agy plugin disable soma`. Antigravity persists that toggle in `config.json`, so it survives `soma reproject antigravity`.
3. **Built-in doctor oracle:** `agy plugin validate ~/.gemini/config/plugins/soma --strict --json` checks the exact loader rules Antigravity uses at runtime.
4. **Clean progressive skill loading:** Antigravity's native skill loader discovers `skills/<name>/SKILL.md` with progressive disclosure (`name` + `description` only until activated). Setting `skillsLoading: "on-demand"` and `skillsDiscovery: "loader"` avoids projecting a redundant eager skill catalog. Linking curated `~/.soma/skills/*` into `~/.gemini/config/skills/` reuses Soma's existing `projectSkills` and `removeProjectedSkillLinks` pipeline while avoiding plugin-level skill namespacing collisions. *(An alternative is registering `~/.soma/skills` via `~/.gemini/config/skills.json`; symlinks in `skillsLoaderDir` are preferred initially because they require no special-cased pruning or uninstall logic.)*

### Home Projection (`~/.gemini/config/`)

```text
~/.gemini/config/
├── plugins/
│   └── soma/                        # ownedSubtrees: ["plugins/soma"]
│       ├── plugin.json              # { "name": "soma", "version": "..." } ("version" required for --strict)
│       ├── rules/
│       │   └── AGENTS.md            # Lean always-on core + communication + principles + pointers (<= 24 KB)
│       ├── skills/
│       │   └── soma/
│       │       ├── SKILL.md         # Entry skill (no provenance header — frontmatter intact)
│       │       ├── memory-layout.md # withProvenance("antigravity", ...)
│       │       ├── policy.md        # withProvenance("antigravity", ...)
│       │       ├── lifecycle.md     # withProvenance("antigravity", ...)
│       │       ├── communication.md # Verbatim copy of ~/.soma/profile/communication.md (conditional)
│       │       ├── principles.md    # workingMethodFile (conditional)
│       │       ├── taste.md         # tasteIndexFile (conditional; home projection only)
│       │       ├── memory-index.md  # Tier-0 durable memory INDEX (conditional)
│       │       ├── active-vsa.md    # Active VSA via activeVsaBundleFile (conditional)
│       │       ├── startup-context.md # Lifecycle-generated startup context
│       │       └── soma-repo.txt    # Lifecycle repo pointer
│       ├── hooks.json               # Strictly at plugin root (not hooks/hooks.json) — Slice 2
│       ├── hooks/                   # Bun hook runners + colocated config JSONs — Slice 2
│       └── mcp_config.json          # Optional Soma read-only MCP stdio config
└── skills/                          # skillsLoaderDir (shared directory; NOT in ownedSubtrees)
    ├── VSA/                         # Versioned VSA skill via vsaSkillProjection
    └── <name> -> ~/.soma/skills/<name>
```

#### Rules Size Cap & Budget Discipline

Antigravity truncates any rule file exceeding **24,000 bytes** on line boundaries and demotes rules that push total always-on rules past the **20,000-token** `defaultRulesBudget` into file-path pointers. Consequently:

- `plugins/soma/rules/AGENTS.md` stays compact: assistant identity, principal summary, purpose summary, active VSA pointer, verbatim `communication.md` (when short/present) or direct read instruction, `workingMethodFile` (`principles.md`) trigger index, and instructions to read `skills/soma/*` files on demand.
- Bulky references (`memory-layout.md`, `policy.md`, `memory-index.md`, `active-vsa.md`, `startup-context.md`, `lifecycle.md`) live under `plugins/soma/skills/soma/` rather than `plugins/soma/rules/`.
- Slice 1 tests must assert that projected `plugins/soma/rules/AGENTS.md` remains well below 24,000 bytes on standard profiles and gracefully points rather than truncating silently.

### Workspace Projection (`<cwd>/.agents/`)

Workspace mode (`soma install antigravity --workspace --apply` / `projectAntigravity(input)`) projects a public-safe, project-scoped overlay into `<cwd>/.agents/plugins/soma/` (`plugin.json`, `rules/AGENTS.md`, `skills/soma/*`), leveraging Antigravity's native CWD-to-repo-root discovery precedence to overlay the global home projection. The overlay leaves out the assistant and principal profile, purpose, memory index, memory paths, active VSA, lifecycle files and skill registry links; only skills named with `--skills` are linked. It does copy the communication contract, the behavioral policy and the working-method index, so review those before committing `.agents/`.

### Communication Contract, Working Method, & Behavioral Policy

All shared Soma policy and identity rails follow the repository contract:

- **Communication contract:** `~/.soma/profile/communication.md` projects verbatim via `communicationContractFile` (no provenance header, no re-projection) into `plugins/soma/skills/soma/communication.md` and is referenced/inlined in `plugins/soma/rules/AGENTS.md` within the 24 KB cap.
- **Working method:** `workingMethodFile` projects `principles.md` into `plugins/soma/skills/soma/principles.md` (omitted when neither `the-algorithm` nor `soma-pstack` is installed).
- **Behavioral policy:** `behaviorPolicyAdvisory(input.behavior)` merges ahead of `SELF_HEALING_DOCTRINE_ADVISORY` into `renderPolicyProjection("antigravity", ...)` inside `plugins/soma/skills/soma/policy.md` without restating any rule.
- **Active VSA & provenance:** `activeVsaBundleFile("antigravity", input.activeVsa)` projects `plugins/soma/skills/soma/active-vsa.md` conditionally; markdown reference files (excluding frontmatter `SKILL.md`, `memory-index.md`, `active-vsa.md`, and verbatim `communication.md`) carry `withProvenance("antigravity", ...)`.

## Lifecycle Hooks & Runtime Policy Enforcement (Slice 2)

Antigravity supports six synchronous command-hook events configured in `plugins/soma/hooks.json`. Hook payloads use strict **camelCase protojson** (`conversationId`, `workspacePaths`, `transcriptPath`, `artifactDirectoryPath`, `modelName`, `lastUserInput`, `hookEventName`, `cwd`), and Antigravity provides `PLUGIN_ROOT` and `PLUGIN_DATA` environment variables to plugin hooks.

### Event Mapping

| Antigravity Hook | Firing Cadence | Soma Surface | Behavior |
|---|---|---|---|
| `SessionStart` | Once when conversation starts | `soma lifecycle session-start --substrate antigravity` | Refreshes `startup-context.md` (1 s work-registry lock timeout) and injects bounded startup context via `injectSteps: [{ systemMessage: { systemMessage } }]`. |
| `PreInvocation` | Before **every** model call (`invocationNum: 0, 1, 2, ...`) | Prompt inspection + mode classifier (`invocationNum === 0`) & nudge flush (`invocationNum > 0`) | **Must gate prompt guard and `algorithm classify` on `invocationNum === 0`.** Blocks disallowed prompts with `{"injectSteps": [{"errorMessage": {"userMessage": "..."}}], "terminationBehavior": "terminate"}`. Output uses strict `PreInvocationHookResult` keys only (unknown keys like `additionalContext` break protojson parsing and fail open). |
| `PreToolUse` | Before tool execution | `soma policy guard` (runtime policy + permissions table + private-root write guard + inbound content scan) | **Fail-closed wrapper.** Maps `allow`/`alert` → `"allow"`, `deny` → `"deny"`, `ask` → `"force_ask"` (preventing Antigravity's "Always Allow" cache from bypassing Soma `permissions.json` grants). An edit in a project with a `VSA.md` whose payload has no `conversationId` is allowed with a `reason` that says the read-the-VSA gate is off. |
| `PostToolUse` | After tool execution | `toolNudgeLines()` + metadata-only writeback | `PostToolUse` stdout supports only `{}` or `{"overwriteResult": "..."}` (no `additionalContext`). Evaluates `toolNudgeLines()`, buffers non-empty nudges to `artifactDirectoryPath/scratch/.soma_nudges.json`, and returns `{}` so tool output is never clobbered. |
| `Stop` | When execution loop ends | `soma lifecycle session-end --substrate antigravity` + digest capture | Fires per turn, not once per session. Gates on `terminationReason === "NO_TOOL_CALL"`, `fullyIdle === true`, and `!continuationActive`, performing idempotent per-`conversationId` writeback from `transcriptPath`. |

### Critical Enforcement Invariants

1. **Fail-Closed `PreToolUse` Wrapper:** Antigravity's `PreToolUse` handler for principal and workspace plugins **fails open** on non-zero exit, timeout, missing binary, or malformed JSON. Mirroring [Grok](../src/substrates/adapters/grok/install.ts) and [Claude Code](../src/substrates/adapters/claude-code/policy-guard-hook.mjs), the Antigravity hook wrapper must catch all errors, exit `0`, and emit:
   ```json
   {
     "decision": "deny",
     "reason": "Soma policy guard UNAVAILABLE (fail-closed — this is not a policy denial): <detail>"
   }
   ```
   Installation runs a post-projection smoke test invoking the exact frozen hook command to prove the guard executes and returns valid `PreToolUse` JSON.
2. **Adapter-Side Tool & Argument Normalization:** Live probes observed two Antigravity tool naming surfaces across CLI configurations: hook `toolCall.name` emitted `read_file`, `write_file`, `edit_file`, and `run_command` with PascalCase args (`Path`, `Content`, `Overwrite`, `Target`, `Replacement`, `CommandLine`, `WaitMsBeforeAsync`, `toolSummary`), while `stream-json` `init.tools` also advertised `view_file`, `write_to_file`, `replace_file_content`, `multi_replace_file_content`, `grep_search`, `find_by_name`, `list_dir`, `notebook_edit`, and `invoke_subagent`. The Antigravity hook wrapper must normalize both families and PascalCase argument keys (`Path` → `file_path`, `Content` → `content`, `Target`/`Replacement` → `old_string`/`new_string`, `CommandLine` → `command`) before calling `policy-worker.ts` or `toolNudgeLines()`, keeping Soma core substrate-neutral.
3. **Two-Stage `PostToolUse` → `PreInvocation` Nudge Bridge:** Because `PostToolUse` cannot append `additionalContext` without overwriting the entire tool result, `PostToolUse` records pending nudge lines under `artifactDirectoryPath/scratch/.soma_nudges.json` (keyed by `conversationId`), and the next `PreInvocation` (`invocationNum > 0`) atomically drains that file and injects `injectSteps: [{ systemMessage: { systemMessage } }]`.
4. **Hot-Path Latency via Frozen Runtime & Bun `Worker`:** Add `"antigravity"` to `GUARDED_RUNTIME_SUBSTRATES` in `src/substrates/runtime-artifact.ts` and execute `src/cli/policy-worker.ts` and `src/cli/mode-classifier-worker.ts` inside Bun `Worker` threads with main-thread timeouts (25 s guard, 3 s classifier), avoiding per-call `bun` subprocess startup on synchronous `PreInvocation` and `PreToolUse` paths.

## Codebase Wiring Checklist

Adding `antigravity` as a shipped substrate requires updating Soma's single-owner registries and exhaustive tables (`bun run check:literal-sets` and `bun run check:boundaries` enforce single ownership):

1. `src/core/types.ts` — add `"antigravity"` to `SUBSTRATE_IDS`.
2. `src/policy/types.ts` — add `"antigravity"` to `SHIPPED_SUBSTRATES`.
3. `src/substrates/runtime-artifact.ts` — add `"antigravity"` to `GUARDED_RUNTIME_SUBSTRATES` (Slice 2).
4. `src/components.ts` — add `"antigravity"` to `substrateUnitNames`.
5. `src/policy/private-roots.ts` & `src/policy/projection-private-roots.ts` — add `ANTIGRAVITY_DEFAULT_HOME = ".gemini/config"` and `antigravityProjectionPrivateRoots` (`[["plugins", "soma"]]`). Keep this strictly in the leaf module with zero adapter imports (`test/pi-dev-extension-import-graph.test.ts`).
6. `src/vsa/adapter-active-vsa.ts` — map `"antigravity"` to `"plugins/soma/skills/soma/active-vsa.md"`.
7. `src/substrates/adapters/antigravity/` — new adapter package (`adapter.ts`, `install.ts`, `doctor.ts`, and in Slice 2 `hooks/*` + `normalize.ts` + `transcript.ts`).
8. `src/substrates/install-spec-registry.ts` — register `antigravityInstallSpec` in `INSTALL_SPECS`.
9. `src/substrates/home-projection.ts` & `src/substrates/index.ts` — export `antigravityAdapter`, `projectAntigravity`, `projectAntigravityHome`, `buildAntigravityHomeProjection`, `installAntigravityHomeProjection`.
10. `src/flows/onboarding/install.ts` — add `planSomaForAntigravityInstall` / `installSomaForAntigravity` / `uninstallSomaForAntigravity`.
11. `src/cli/substrate.ts`, `src/cli/substrate-lifecycle.ts`, `src/cli/onboarding.ts`, `src/cli/runtime.ts` — wire CLI planners, installers, uninstallers, workspace target resolution (`.agents`), help strings, and runtime status/rollback targets.
12. `src/substrates/adapters/doctor.ts` — integrate `agy plugin validate --strict --json` alongside `diagnoseContentCompareDrift` and `diagnoseSkillStubDrift`.

## Optional `SubstrateExecutor` (Slice 3, Part A)

`src/execution/antigravity-executor.ts` implements `SubstrateExecutor` for headless `agy` execution, mirroring `ClaudeCodeExecutor`:

- **Probe:** Run `agy --version` and `agy --help`; verify `-p`/`--print`, `--print-timeout`, `--output-format`, `stream-json`, and `--sandbox` are supported.
- **Execute:** Invoke `agy --output-format stream-json --sandbox` (with `--print-timeout` mapped from `timeoutMs`) and pass the prompt directly to `-p <prompt>` or `--print=<prompt>` (`-p` consumes the immediately following token as the prompt value, so other flags must precede `-p`). Never pass `--dangerously-skip-permissions`. Note: headless `-p` auto-denies write/command tools that lack an allow rule unless `--settings '{"permissions":{"allow":[...]}}'` or explicit workspace permissions are supplied.
- **Completion:** Exit `0` is not success. `agy` exits `0` after a refused tool call and reports it as `denied_actions` in the final `result` record (`agy changelog`), so the executor completes only when that record has `status: "SUCCESS"`, no `denied_actions` and no `finished_reason`. A tool call blocked by a `PreToolUse` hook is missing from `denied_actions`: `agy` reports it only as a tool step with `state: "ERROR"` and a message that starts with `tool call denied by pre-tool hook:`. The executor fails the run on either, even when the session recovered. It also fails a run that emitted a record over 1 MiB, because it cannot check that record for a denial. Both shapes were observed live on `agy` `1.5.31`.
- **Lifecycle & stream reduction:** Reuse `RequestScopedExecutionLifecycle` and `boundedJsonlSummaries` (64 records × 16 KiB cap), leaving raw stdout/stderr unpersisted and artifact event parsing deferred until a versioned `stream-json` schema is pinned.

## Optional `InferenceBackend` (Slice 3, Part B)

`src/tools/inference/backends/antigravity.ts` adds `"antigravity"` to `InferenceBackendKind` and invokes `agy -p --model <mapped> --effort <low|medium|high> --disable-slash-commands --sandbox`.

- **Required precondition for `privateCall: true`:** Unlike `claude`, `agy --help` does not expose explicit `--no-session-persistence` or `--tools ""` flags. Before enabling `privateCall: true` (used by `advisor --auto-state` and model-backed runtime policy inspection), verify whether `--settings <json>` disables tools, hooks, MCP servers, and transcript persistence on `agy -p`. Until verified, `AntigravityBackend` must refuse `privateCall: true` rather than failing open on privacy isolation.

## Delivery Slices

- **Slice 1 (`#1392`) — Substrate Adapter Projection, Skill Loader, Uninstall, and Doctor:** `antigravity` substrate registration, `plugins/soma/` home projection (with 24 KB `rules/AGENTS.md` budget), `~/.gemini/config/skills/` on-demand loader symlinks + VSA, workspace `.agents/` overlay, full `uninstall`, and `agy plugin validate --strict --json` doctor check.
- **Slice 2 (`#1393`) — Fail-Closed Policy Guard, Mode/Prompt Hooks, Lifecycle, and Nudge Bridge:** `GUARDED_RUNTIME_SUBSTRATES`, plugin-root `hooks.json`, frozen-runtime Bun `Worker` hooks (`SessionStart`, `PreInvocation` gated on `invocationNum === 0`, fail-closed `PreToolUse` with `force_ask` + PascalCase tool/arg normalization + smoke test, `PostToolUse`→`PreInvocation` nudge bridge, idempotent `Stop` lifecycle/digest capture).
- **Slice 3 (`#1394`) — Optional `SubstrateExecutor` & `InferenceBackend`:** Part A (`AntigravityExecutor` via `agy -p --output-format stream-json --sandbox`) and Part B (`AntigravityBackend`, gated on `privateCall: true` settings isolation verification).

## Empirical Probes

Executed on 2026-12-15 against `agy` `1.5.31` using an isolated temporary git repository (`/tmp/soma-agy-probe`) with a workspace plugin at `.agents/plugins/soma/` (`plugin.json`, `rules/AGENTS.md`, `skills/soma/SKILL.md`, `hooks.json`, `hooks/probe-hook.mjs`).

### Probe 1: Plugin Validation (`agy plugin validate`)

- **Command:** `agy plugin validate /tmp/soma-agy-probe/.agents/plugins/soma --strict --json`
- **Finding 1 (manifest without `version`):** Failed in strict mode (`exit 1`) with 1 warning: `"no version: the plugin marketplace in Antigravity doesn't list a plugin without one. Add a \"version\", such as \"1.0.0\""` (plus 1 informational note about missing `logo`).
- **Finding 2 (with `"version": "1.0.0"`):** Exited `0` with `components: { "agents": 0, "hooks": 1, "mcpServers": 0, "rules": 1, "sidecars": 0, "skills": 1 }`. Confirms `plugin.json` must emit `"version"` for `--strict` doctor checks to pass.

### Probe 2: Auto-Load & Tool Payload Capture

- **CLI flag parsing nuance:** `-p` consumes the next token as the prompt string (`agy -p --mode auto ...` parsed `"--mode"` as the prompt and exited `2`). Flags must precede `-p <prompt>` (or use `--print=<prompt>`).
- **Headless permission behavior:** Running `agy --mode auto -p ...` auto-denied `write_file` (`"denied_actions":[{"action":"write_file","display_name":"Edit"}]`) because headless mode cannot prompt. Running inside the isolated `/tmp` probe repo with `--dangerously-skip-permissions` completed all steps and confirmed:
  - `rules/AGENTS.md` auto-loaded into model context (`SOMA_PROBE_RULE_MARKER=ANTIGRAVITY_OK` reported verbatim in the response).
  - Exact hook payloads observed:
    - `SessionStart`: `["artifactDirectoryPath","conversationId","cwd","hookEventName","lastUserInput","modelName","rootConversationId","transcriptPath","workspacePaths"]`
    - `PreInvocation`: adds `"initialNumSteps"`, `"invocationNum"` (observed incrementing `0, 1, 2, 3, 4, 5, 6` across tool round-trips).
    - `PreToolUse`: adds `"stepIdx"`, `"toolCall"`.
    - `PostToolUse`: adds `"error"`, `"result"`, `"stepIdx"`, `"toolCall"`.
    - `Stop`: `["artifactDirectoryPath","continuationActive","conversationId","cwd","error","executionNum","fullyIdle","hookEventName","lastUserInput","modelName","rootConversationId","terminationReason","transcriptPath","workspacePaths"]` with `terminationReason: "NO_TOOL_CALL"`, `fullyIdle: true`, `continuationActive: false`.
  - Exact tool names and argument keys observed in `PreToolUse` / `PostToolUse`:
    - `read_file`: `["Path"]`
    - `run_command`: `["CommandLine", "WaitMsBeforeAsync", "toolSummary"]`
    - `write_file`: `["Content", "Overwrite", "Path"]`
    - `edit_file`: `["Path", "Replacement", "Target"]`

### Probe 3a: `PreToolUse` Deny Enforcement

- **Setup:** Probe hook emitted `{"decision": "deny", "reason": "SOMA_PROBE_DENY_OK"}` on `PreToolUse` for `run_command` (even with `--dangerously-skip-permissions` passed).
- **Result:** `agy` exited `0`, `blocked.txt` was **not** created, `PostToolUse` was **not** called for `run_command`, and the model received `"Encountered error in tool execution: tool call denied by pre-tool hook: SOMA_PROBE_DENY_OK"`.

### Probe 3b: `PreInvocation` Terminate Enforcement

- **Setup:** Probe hook emitted `{"injectSteps": [{"errorMessage": {"userMessage": "SOMA_PROBE_TERMINATE_OK"}}], "terminationBehavior": "terminate"}` on `PreInvocation` when `invocationNum === 0`.
- **Result:** Terminated before any model invocation (`input_tokens: 0`, `output_tokens: 0`, `duration_seconds: 0.048827`), exited `3` with `{"status":"ERROR","error":"SOMA_PROBE_TERMINATE_OK","finished_reason":"error"}`, and fired `Stop` with `terminationReason: "TERMINAL_CUSTOM_HOOK"`, `fullyIdle: true`, `continuationActive: false`.

### Probe 3c: `agy -p --output-format stream-json` NDJSON Shape

- **Command:** `agy --output-format stream-json --sandbox --print-timeout 30s -p "Reply with the single word OK"`
- **Result:** Exited `0` and emitted 5 NDJSON lines:
  - `{"event":"init","conversation_id":...,"init":{"cwd":...,"tools":[...],"permission_mode":"request-review"}}` (the `init.tools` array advertised `view_file`, `write_to_file`, `replace_file_content`, `multi_replace_file_content`, `run_command`, `grep_search`, `find_by_name`, `list_dir`, `notebook_edit`, `sed_file`, `invoke_subagent`, confirming Slice 2's normalizer must cover both tool naming families)
  - `{"event":"step_update","step_update":{"conversation_id":...,"step_index":0,"state":"DONE","step_type":"user_input"}}`
  - `{"event":"step_update","step_update":{"conversation_id":...,"step_index":1,"state":"ACTIVE","step_type":"agent_response","text_delta":"OK"}}`
  - `{"event":"step_update","step_update":{"conversation_id":...,"step_index":1,"state":"DONE","step_type":"agent_response","text_delta":"\n","duration_seconds":...,"usage":{...}}}`
  - `{"event":"result","result":{"conversation_id":...,"status":"SUCCESS","response":"OK\n","duration_seconds":...,"num_turns":1,"usage":{...}}}`
