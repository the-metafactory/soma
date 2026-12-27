# Substrate Adapters

Soma treats execution environments as substrates. One adapter per substrate
projects the same Soma into different substrate-native primitives. See
[CONTEXT.md](../CONTEXT.md) for glossary.

The Claude Code, Cursor, Anthropic Cowork, Pi.dev, and Codex projections use
one eager assistant-core context artifact. Their profile files are on-demand
pointers with only assistant and principal names for fast orientation; they do
not repeat assistant-core sections. This prevents two independently generated
copies of the core from reaching a prompt when those substrates discover both
files.

## Codex

Codex is a coding-agent substrate. The Codex projection should carry:

- system/developer instruction fragments
- Soma identity and purpose
- active VSA summary
- relevant skills as local instructions
- memory readback
- verification policy

Open question: whether Codex plugins should carry the adapter or whether Soma
should project a workspace-local instruction set consumed by Codex.

Initial answer: start with a workspace projection. `projectCodex` returns
deterministic files under `.codex/soma/` plus an instruction string. Codex
execution and plugins
come later, after the same input can be projected into at least one second
substrate.

Next answer: add a home projection for `~/.codex/` so Soma is available by
default. Workspace projections under `.codex/soma/` overlay the home projection,
they are not the main install surface.

Inbound security: Codex is the first enforceable context-entry projection for
Soma inbound-content security. The home projection registers `Read` in `PreToolUse`; reads
from `<soma-home>/memory/RAW/untrusted/` are scanned by the policy guard.
`BLOCKED` and `HUMAN_REVIEW` decisions deny the read. Acquisition routing is still advisory
until Codex exposes a reliable external-content ingress surface.

Runtime policy: the same lifecycle hook calls `soma policy inspect` for
`UserPromptSubmit` and `soma policy guard --substrate codex` for `PreToolUse`.
For a tool call, decisions of `deny` or `ask` block the substrate action; `allow`
and `alert` continue. A refused prompt is only a warning: by the principal's
decision of 2026-12-24 (#544) the hook shows the reason and Codex sends the prompt
on, because the rule also flags text about security, such as a review prompt. The
decision is still recorded. A prompt the hook could not inspect goes on with a
warning as well. Neither kind is classified. The interactive screen shows the
warning; `codex exec` prints none. The one guard call covers runtime policy
([runtime-policy-inspection.md](./runtime-policy-inspection.md)), the
permissions table, private-source paths, inbound content and the read-the-VSA
gate. The hook only translates: it passes on the tool call, the directory, the
session id and the private roots in its config, and turns the answer into
Codex's deny shape. It denies when the guard gives no answer, and when the
payload names no tool or carries an input the guard cannot read (anything but an
object, or text for `apply_patch`). A `null` or missing input counts as a call
without arguments, which the guard still judges. An edit in a project with a `VSA.md` whose
payload has no session id goes through with a `systemMessage` that says the gate
is off.

Session digest capture: the Codex `SessionEnd` hook writes the digest, through
`soma lifecycle session-digest`. Codex runs it when the main thread ends: on
archive or delete, on a normal close, or after 30 idle minutes with no client
open, and not for sub-agents. Codex waits for the hook, but stops it after 3 s,
so it does no other session-end work. `Stop` runs after every turn; it calls
`session-end` for the lifecycle metadata and writes no digest. A session resumed
after `SessionEnd` keeps its first digest. A session that is killed or crashes
may never reach `SessionEnd`, and then gets no fallback digest.

Codex 0.145.0 introduced `SessionEnd`. An older Codex ignores the event and
loads the other hooks, the policy guard included, but gets no fallback digest.
An existing install gets the event from `soma reproject codex`; until then
`soma doctor` reports `hooks.json` as stale. Codex runs a new hook only after the
principal trusts it in `/hooks`; the hooks already trusted stay trusted.

Codex stores a transcript as `sessions/YYYY/MM/DD/rollout-<timestamp>-<id>.jsonl`.
When the payload carries no path, the hook looks there for the file whose `<id>`
equals the session id, and for `<session-id>.jsonl` directly under the session
root. The hook only locates the file; `session-digest` decides whether it may be
read. The Codex transcript
fallback is adapter-owned, deterministic, best-effort, and idempotent: it writes
at most one `hook: session-end` memory digest per qualifying session, accepts a
transcript directly under the session root or in a `YYYY/MM/DD` folder, refuses
every other path, and skips short sessions without error. Its principal prompts are the
`UserMessage` events on the session's own thread; user-role response items also
hold injected context and do not count. A rollout whose `session_meta` names a
sub-agent source has no principal prompts, so it is skipped. Transcripts that
Codex has compressed to `.jsonl.zst` are not read.

Execution is an optional `SubstrateExecutor`, separate from the projection
adapter. The E3 Codex executor probes `codex --version` and `codex exec --help`
before using only `--ephemeral --json --sandbox workspace-write --cd <cwd> -`.
The kernel admits a request only when its cwd stays inside a trusted,
caller-authorized workspace root and its required capabilities are probed as
supported. It forwards cancellation and timeout through the injected process
runner and asks the executor to release request-scoped state on cancellation or
validated terminal paths. Its
JSONL reduction consumes stdout incrementally, is deliberately bounded to 64
records of at most 16 KiB each, and emits only progress summaries. It neither
persists raw stdout/stderr nor claims
artifact paths or policy events from unprobed Codex JSON schemas; those remain
executor limitations until a versioned, live-probed contract exists.

The optional Claude Code executor separately probes and uses `claude -p
--output-format stream-json` without permission-bypass flags. It forwards
timeout/cancellation through an injected runner, cleans request-scoped state,
and incrementally emits only bounded progress summaries; raw streams, artifact paths, and
policy events remain unavailable until a versioned stream schema is probed.

## Execution Readiness And Smoke

Projection health and execution readiness are separate checks. The doctor
readiness API probes only a registered executor; it never prepares a request or
starts a model process. An unregistered substrate is reported as `projection-only`,
while a registered but unavailable substrate is `unavailable` and a successful probe
is `ready`.

Live execution is opt-in: use a temporary Soma home and workspace, a bounded
`timeoutMs`, and a narrow fixture prompt through the executor API. Do not use
permission-bypass flags. Rollback is to stop registering the executor (leaving
the projection installed) or disable the substrate-specific integration. Direct
executor calls return normalized in-memory results; append-only evidence is
written only when an orchestration caller applies the separate writeback bridge.

## Pi.dev

After updating a backing Soma checkout across the `src/substrates/adapters/`
relocation, regenerate its installed Pi.dev extension imports from that checkout:

```sh
bun run soma reproject pi-dev --code-only
```

Generated extensions use absolute file URLs into that checkout; old
`src/adapters/` URLs do not survive the move. Keep live installations backed by
the canonical checkout and regenerate after it contains the reviewed change.
Temporary worktrees are suitable only for scratch projections. Verify startup
with `pi --mode rpc --no-session --offline --no-mcp` and a successful `get_state`
response after regeneration.

Pi.dev is model-agnostic and supports extensions and skills. The adapter should
follow the reduced PAI-on-Pi pattern:

- one core extension
- registered tools for VSA, memory, learning, and notifications
- skill directories with `SKILL.md`
- settings and model provider config

The first useful Pi adapter can be a `soma-core` extension with:

- `isa_create`
- `isa_update`
- `memory_search` (legacy line-grep; kept for back-compat)
- `memory_recall` (note-aware retrieval over durable notes)
- `memory_index` (read the live durable memory INDEX)
- `capture_learning`
- `policy_check`

Digest capture on Pi is agent-invoked (no SessionEnd digest hook): the projected
context instructs the agent to run `soma memory digest` at wrap-up — a recorded
reduced-tempo limitation.

Initial implementation: `projectPiDev` generates a workspace-shaped
`soma-core` extension projection under
`.pi/extensions/soma-core/`. It includes an extension manifest, portable
content, tool contract, memory layout, skills, and policy projection. The tools
are named as the adapter contract; execution is not wired yet.

Home implementation: `projectPiDevHome` projects into `~/.pi/agent/`:
`agent/extensions/soma.ts` registers the
`soma_context` tool, while `agent/soma/` holds the generated projection
snapshot and `agent/skills/soma/SKILL.md` advertises the Soma skill as a Pi.dev
skill. The extension appends Soma identity to the LLM context on
`before_agent_start`; the tool can read projection files and detailed imported
PAI source files under `~/.soma`.

Compatibility: `installSomaForPiDev` probes `~/.pi/agent/package.json` when it
exists and refuses versions older than `0.10.0`. That minimum is the pinned
runtime surface for `ui.setWidget`, `ui.setStatus`, `message_update`, session
entries (`appendEntry`/`readEntries`), and `tool_call` blocking. Prerelease
versions do not satisfy the stable minimum. Missing
`package.json` is treated as an unknown local/dev runtime and does not block
install; explicit old versions fail with upgrade guidance.

Algorithm renderer: `agent/extensions/soma-algorithm.ts` persists active run
snapshots under the `soma-algorithm-run` session entry kind before compaction
and restores the latest unfinished snapshot on `session_start`. During EXECUTE
it calls Soma's policy API for tool-call targets and returns Pi.dev's blocking
shape when Soma denies the action or when a mutating tool call has no parseable
destination. Live RPC end-to-end coverage remains a
runtime-environment test, not a unit-test dependency of this repo.

## Claude Code

Claude Code has the richest native surface:

- system prompt append
- `CLAUDE.md`
- hooks
- Claude Code skills
- Claude Code sub-agents
- slash commands
- statusline

The Claude Code adapter can be the highest-fidelity implementation, but the
core must not depend on Claude-only primitives. Hooks should improve behavior;
they should not be required for the storage contract to function.

Initial implementation: `projectClaudeCode` generates a Claude-shaped
projection with `CLAUDE.md` plus `.claude/soma/`
projection files. Hooks are documented as optional enhancements, not
requirements for the portable core.

The Claude Code adapter should support a home projection into `~/.claude/`.
This is how PAI is deeply integrated: global `CLAUDE.md`, settings, hooks,
Claude Code skills, sub-agents, commands, principal identity, memory, and
daemon support are available at every Claude Code startup. Soma should project
into that shape without making Claude Code the source of truth.

Current home install behavior:

- `soma install claude-code --apply` writes context under
  `<claude-home>/rules/soma/` and the VSA skill under
  `<claude-home>/skills/VSA/`. Claude Code loads every file under
  `.claude/rules/` at session start, which is why Soma writes there rather than
  relying on `@`-imports from `~/.claude/CLAUDE.md`, which fail silently in
  some Claude Code versions (soma#64). Because every file there is read every
  session, each fact lands in one file (soma#1204):
  - `CONTEXT.md`: assistant identity, principal, purpose (mission, missions,
    goals, principles, commitments), active VSA and operating rules.
  - `MEMORY_LAYOUT.md`: paths into the Soma memory tree.
  - `POLICY.md`: the substrate policy projection.
  - `MEMORY.md`, `COMMUNICATION.md`, `PRINCIPLES.md`, `TASTE.md` and
    `ACTIVE_VSA.md`: each omitted when its source is absent.

  There is no `PURPOSE.md`, `PROFILE.md` or `README.md`: the first two repeated
  `CONTEXT.md`, and the third was this maintenance note. A reinstall removes
  them from an older home, since `rules/soma/` is an owned subtree. Skills
  are not cataloged there: Claude Code discovers them under `~/.claude/skills/`
  (soma#638). Each file carries a provenance header that says it is generated
  and how to regenerate it; hand edits are overwritten by the next install, and
  a second install with unchanged sources writes the same bytes.
- It installs a Soma-owned hook runner at
  `<claude-home>/hooks/soma/soma-claude-code-hook.mjs` with colocated runtime
  config.
- It patches `<claude-home>/settings.json` with Soma-owned hook entries for
  `SessionStart`, `SessionEnd`, `PostToolUse`, `SubagentStart`, and
  `SubagentStop`. Re-running install is idempotent and preserves existing
  user, project, PAI, and non-Soma hook entries. An install that resolves a
  different Bun than the previous one **replaces** that install's Soma entries
  rather than adding a second set: on a host with two Bun installs, matching
  only the exact command for the current Bun left every Soma hook registered
  twice.
- It installs a `UserPromptSubmit` mode-classifier hook,
  `<claude-home>/hooks/soma/soma-mode-classifier.mjs`. The hook runs
  `algorithm classify` and injects a short MODE context block when the prompt
  carries an explicit `/e1` to `/e5` token; otherwise it injects nothing about
  process depth. It also disables
  any PAI `ModeClassifier.hook.*` entry it finds. Uninstall removes Soma's
  classifier hook and restores the PAI entry. Pass `--no-mode-classifier` to
  skip it.
- It installs a policy guard,
  `<claude-home>/hooks/soma/soma-policy-guard.mjs`. The guard runs on
  `UserPromptSubmit` and on `PreToolUse` for `Bash`, `Read`, `Grep`, `Edit`,
  `Write`, `MultiEdit`, and `NotebookEdit`. It fails closed for tool calls. A
  prompt that the policy refuses, or that the guard could not inspect, goes on
  with a warning: the principal's decision of 2026-12-24 (#1540). An edit in a
  project with a `VSA.md` whose payload has no session id goes through with a
  `systemMessage` that says the read-the-VSA gate is off. See
  [runtime-policy-inspection.md](./runtime-policy-inspection.md#claude-code-projection).
  Pass `--no-policy-guard` to skip it.
- Both hooks run Soma inside their own process. Each hook loads a Worker from
  the runtime artifact in its config's `trustedSomaRepo`:
  `src/cli/mode-classifier-worker.ts` or `src/cli/policy-worker.ts`. Neither
  hook starts a second `bun`, which saves about 100 ms per prompt or tool call.
  The timeout stays on the hook's main thread, so a worker stuck in a loop
  cannot hold the hook. The classifier waits 3 s, and the guard waits 25 s.
  When the worker fails to load, throws, exits without an answer, or times
  out, the two hooks react in opposite ways. The classifier fails open: the
  prompt continues with no MODE block. The guard fails closed: it denies the
  tool call. A prompt goes on with a warning that nothing inspected it.
- Lifecycle hooks call Soma lifecycle APIs with `--substrate claude-code` and a
  1 s work-registry lock timeout, as the Codex adapter's session-end does. They
  start nothing for an SDK-driven session (`CLAUDE_CODE_ENTRYPOINT` of `sdk-cli`,
  `sdk-ts` or `sdk-py`): those are tool runs, not sessions a person resumes, and
  they arrive in bursts — one parallel `sage` review started 27 of them in 30 s,
  and 54 detached lifecycle processes waiting 30 s each on the lock at 1.3–1.9 GB
  apiece exhausted the host.
  Tool and subagent hooks emit metadata-only events through the Soma writeback
  gate; they do not mirror full raw transcripts or prompt text.
- `soma uninstall claude-code` removes only the generated `rules/soma/`
  projection, `skills/VSA/`, the Soma-owned hook runner/config, and matching
  Soma hook entries in `settings.json`.

Context projection, PAI Native Mode memory, and Soma shared memory remain
distinct. Claude Code may keep rich substrate-local PAI artifacts, while Soma
shared memory records portable lifecycle events, work-registry pointers, and
policy-gated writeback metadata in `<soma-home>/memory/STATE/events.jsonl`.

## Cursor

Cursor reads project-level rule files and can use MCP servers for additional
tools. The first Cursor adapter is intentionally filesystem-first:

- `.cursorrules` points Cursor at the generated Soma rule directory and names
  each file in it
- `.cursor/rules/soma/` carries each fact in one file (soma#1243):
  - `CONTEXT.md`: assistant identity, principal, purpose (mission, missions,
    goals, principles, commitments), active VSA and operating rules.
  - `MEMORY_LAYOUT.md`, `SKILLS.md`, `POLICY.md` and `MCP.md`: memory paths,
    the skill catalog, the substrate policy and the MCP notes.
  - `COMMUNICATION.md`, `PRINCIPLES.md`, `TASTE.md` and `ACTIVE_VSA.md`: each
    omitted when its source is absent.

  There is no `PURPOSE.md`, `PROFILE.md` or `README.md`: the first two
  repeated `CONTEXT.md`, and the third was a maintenance note. A reinstall
  removes them from an older home, since `.cursor/rules/soma/` is an owned
  subtree. Each file carries a provenance header; hand edits are overwritten by
  the next install, and a second install with unchanged sources writes the
  same bytes.
- `.cursor/rules/soma/skills/VSA/` carries the portable VSA skill source

Initial implementation: `projectCursor` and `projectCursorHome` generate the
same portable Soma context in Cursor's native rules shape. `soma install cursor
--apply` writes into the requested substrate home; `soma install cursor
--workspace --apply` targets the current project workspace. `soma export cursor`
emits the deterministic file bundle without writing files.

`soma uninstall cursor` removes only the generated `.cursor/rules/soma/`
projection and a Soma-owned `.cursorrules` marker file. A pre-existing
workspace `.cursorrules` that does not start with the Soma marker is preserved.
Cursor execution and MCP runtime wiring are deferred; the adapter exposes
context projection first. The portable MCP server contract is specified in
[mcp-server.md](./mcp-server.md); Cursor adapter work should configure that
server rather than defining a Cursor-only tool vocabulary.

## GitHub Copilot CLI

GitHub Copilot CLI is a local coding-agent substrate with a user-level
configuration home under `~/.copilot/`. The proposed adapter is a home
projection first: it should install compact instructions, Soma context files,
portable skills, custom agent profiles, lifecycle hooks, and optional MCP
configuration into Copilot CLI's native shape while keeping `~/.soma` as the
source of truth.

The design is specified in [copilot-cli-adapter.md](./copilot-cli-adapter.md).
It is not implemented yet. Copilot cloud agent support is intentionally scoped
as a later, public-safe workspace/repository projection because cloud sessions
cannot assume access to the principal's local Soma home.

## DeepSeek Harness

DeepSeek Harness (DSH) is a local, cordis-plugin coding agent (Web GUI +
headless CLI) whose runtime is a pure event/plugin surface. It auto-loads
`$DSH_HOME/AGENTS.md` (user-global) and per-project `AGENTS.md`/`CLAUDE.md`
into every session, auto-discovers skills from `~/.dsh/skills`,
`~/.agents/skills`, and project `.dsh/skills` (in the `SKILL.md` + frontmatter
format Soma already ships), and composes per-session tools/prompts/skills
through agent presets at `$DSH_HOME/.agent-presets/<id>/`. Its host plugin
surface exposes session/turn/tool lifecycle events that map one-to-one onto
Soma's SessionStart/SessionEnd/PostToolUse hooks.

The dsh adapter is implemented (`src/substrates/adapters/dsh/`) as a **loader** substrate:
DSH's own skill loader advertises its catalog, so the home projection emits the
`soma` entry skill + colocated reference files under `~/.dsh/skills/soma/`,
marker-guard-patches a pointer block into `~/.dsh/AGENTS.md`, and install links
the curated `~/.soma/skills` registry into `~/.dsh/skills` as symlinks
(claude-code precedent). Workspace installs target `<project>/.dsh/` directly —
the native DSH discovery root — not the `soma`-suffixed subdir convention.
Uninstall is reserved. The full design, including the DSH plugin pair that
carries Soma identity/lifecycle/memory into live sessions, is specified in
[dsh-substrate.md](./dsh-substrate.md).

## Anthropic Cowork

The Soma scaffold uses the vendor-prefixed substrate id `anthropic-cowork` for
this experimental Cowork projection.

The current implementation is not a verified Cowork-native adapter yet and
should not be treated as satisfying the normal substrate-native adapter
contract. It is an experimental local projection scaffold exposed through the
Soma install/export machinery while the real Cowork load surface remains
unverified: `soma install anthropic-cowork --apply` writes `SOMA.md`, `soma/`
projection files, a `memory-snapshot.md`, a top-level `capture/` inbox, and the
managed VSA skill under the selected local projection folder. The default target
is `~/.anthropic-cowork/`; pass `--substrate-home <projection-folder>` to choose
another local folder.

No Cowork-specific app-support path or hook/config surface is encoded as
verified in this implementation, so the adapter does not edit Claude/Cowork app
state, MCP config, preferences, session databases, plugin stores, or VM state.
Policy is advisory in the projection. Treat Cowork consumption of this folder as
manual/experimental until a future probe proves a Cowork-loaded folder or config
surface. Capture ingestion, MCP, plugin packaging, and doctor checks are
follow-up slices after verified Cowork surfaces exist.

The implementation notes are in
[anthropic-cowork-adapter.md](./anthropic-cowork-adapter.md).

## OpenCode

OpenCode is a local coding-agent substrate with native global and project
configuration under `~/.config/opencode/`, `opencode.json`, `AGENTS.md`, and
`.opencode/`. It already supports many Soma projection primitives directly:
global/project rules, native `SKILL.md` discovery, primary agents, subagents,
plugins, custom tools, MCP servers, and explicit allow/ask/deny permissions.

The proposed projection is documented in
[opencode-projection.md](./opencode-projection.md). It is not implemented yet.
The first slice should be a local home projection. GitHub/GitLab runner support
is deferred as a public-safe workspace projection because CI runners cannot
assume access to the principal's local Soma home.

## Antigravity

Antigravity (`agy` CLI, Antigravity Desktop App, and Antigravity IDE) shares a
global customization root under `~/.gemini/config/` and workspace discovery
under `.agents/`, with native support for plugins (`plugins/<name>/`),
progressive-disclosure skills (`skills/<name>/SKILL.md`), directory rules
(`rules/AGENTS.md`, capped at 24 KB per file and a 20,000-token rules budget),
lifecycle hooks (`hooks.json`), and MCP (`mcp_config.json`).

Slices 1–3 are implemented: home and workspace projection into `plugins/soma/`,
`skills/` loader symlinks, uninstall, `agy plugin validate` doctor checks, and
frozen-runtime fail-closed hooks + lifecycle + nudge bridge live in
`src/substrates/adapters/antigravity/`, alongside optional execution
(`src/execution/antigravity-executor.ts`) and inference backend
(`src/tools/inference/backends/antigravity.ts`). See
[antigravity-substrate.md](./antigravity-substrate.md).

## Grok

Grok is xAI's coding-agent CLI. Its config home is `~/.grok/`. The adapter is a
first-class home projection: `soma install grok --apply` makes Soma available at
every Grok startup, and `soma install grok --workspace --apply` overlays the
current project's auto-discovered `.grok/rules/`.

Context delivery routes only through binary-verified auto-load surfaces.
A live `grok inspect --json` probe confirmed that `~/.grok/AGENTS.md`
and `~/.grok/skills/<name>/SKILL.md` auto-load, while home `~/.grok/rules/` and
`~/AGENTS.md` do not. The adapter therefore delivers context as:

- `skills/soma/SKILL.md` — the auto-loaded entry skill carrying the portable
  assistant core, with `context.md`, `memory-layout.md`, `skills.md`,
  `policy.md`, `startup-context.md`, and (when a VSA is active)
  `active-vsa.md` colocated beside it.
- `skills/the-algorithm/SKILL.md` — the shared seven-phase Algorithm rendering
  contract plus a Grok-native verification-gates section (see below).
- `AGENTS.md` — a marked pointer block (appended idempotently, foreign content
  preserved) that points Grok at `skills/soma/SKILL.md` and the Soma home.
- `config.toml` — a marked block for Soma-owned config patches.

Native subagent surfaces project Soma onto Grok's own primitives, read by
`spawn_subagent`: `personas/soma.toml` (a Soma voice/instruction block),
`roles/soma-algorithm.toml` (an Algorithm capability preset), and
`agents/soma-explore.md` (a Soma-aware exploration subagent). The schema is
limited to fields observed in `~/.grok/bundled/`; the unconfirmed agent
`skills:` key is never emitted.

Hooks live in `~/.grok/hooks/*.json`. Grok's hook platform is fail-open — a tool
runs if its hook errors — so the `PreToolUse` hook, once loaded, answers a
failure it catches with a printed deny. When `~/.grok/version.json` names Grok 1.0.116 or
later, the entry also sets `failClosed`, with which Grok denies the call when the
hook crashes or runs into its timeout. On an older or unknown version, which might
reject the field, such a call still runs; reproject after updating Grok. The hook
denies a tool call when a file that `soma-lifecycle.mjs` loads is missing or does
not load, or when the loaded steps give no reply the launcher knows. It does not
detect a file edited to let calls through, for example one that always answers
`allow`. A hook installed by an earlier Soma crashes when a file it imports is
missing, until `soma reproject grok` replaces it. When `soma-lifecycle.mjs` itself is missing, calls are unguarded without
`failClosed`. `soma doctor` reports a missing hook file and `soma reproject grok`
restores it. The hook makes one `soma policy guard --substrate grok` call per tool
call and only translates: the payload in, the decision out. An `ask` becomes a
deny, and a payload without a tool name or with a tool input that is not an
object is denied unasked. An edit in a project with a `VSA.md` whose payload has
no session id goes through with a note to the model (`additionalContext`) that
the gate is off. The hook has no check of its own, so `soma runtime rollback`
refuses a retained Grok runtime whose guard does not check `search_replace`; to go
back further, run `soma install grok --apply` from the older Soma version. A `PreToolUse` hook's stdout-deny IS honored (the deny gate
proved fail-closed denial of a shell command), but passive lifecycle hooks'
stdout is ignored, so `SessionStart`/`SessionEnd` only run side effects. Those
lifecycle hooks fire per-session, not per-leader, which is why per-session
refresh lives there.

For a prompt the policy refuses, or that the hook could not inspect, the hook
prints a block reply with `continue: false` and `decision` inside
`hookSpecificOutput`. The inspection records a refusal; a prompt nobody could
inspect leaves no record. Whether the reply stops the prompt is unknown (#1518). Grok 0.2.38 ignored the output of this event.
xAI's [hook documentation](https://docs.x.ai/build/features/hooks), read on
2026-12-24 and not tested, says that exit code 2 or a top-level
`"decision": "block"` stops the prompt; the hook sends neither.

On Windows the hook runner is bare-exec'd against the
resolved Bun runtime with absolute paths and explicit `"utf8"` on every read and
write — NTFS ignores `chmod`, Windows ignores shebangs, and cp1252 default
decoding would otherwise corrupt non-ASCII bytes.

`installSomaForGrok` refuses runtimes below `0.2.38`, read from
`~/.grok/version.json` with no live `grok` exec; a missing manifest is
treated as an unversioned dev runtime and does not block. The adapter's
first tool names (`Shell`, `Read`, `Write`, `StrReplace`, `Grep`, `Glob`) were
probed live on `0.2.38` and `0.2.39`. Grok 1.0.116 reports `run_terminal_command`,
`read_file`, `search_replace` and others instead; those names and their input keys
are read from the hook guide and schemas in its binary, not from a live session.
`src/policy/grok-tool-dialect.ts` lists them all, and the hook matchers are built
from that list.

Algorithm rendering is honestly scoped to what Grok offers: text banners plus
the native todo list. There is no Pi-style widget API, so the Algorithm skill
instructs the in-substrate agent to mirror plan steps and active-VSA criteria
into `todo_write`, and to run verification-heavy work headless with
`--todo-gate` (a turn cannot end with open todos) and `--check` (Grok's
self-verification loop). The active VSA's open criteria seed the todo list.
Grok also has no sandbox on Windows (`--sandbox` is Landlock/Seatbelt-only) and
no statusline surface; isolation guidance uses git worktrees.

`soma uninstall grok` removes only marker-guarded Soma artifacts: the
`skills/soma/` and `skills/the-algorithm/` projections, the persona/role/agent
subagent files, the hook assets, the recorded portable-skill files, and the
Soma blocks in `AGENTS.md`/`config.toml`. A user-authored file that merely
shares a Soma name or directory is preserved.

## Cortex / Myelin

Cortex is the Meta Factory collaboration surface. Myelin is the protocol stack.
Soma can integrate in two ways:

1. **In-process assistant profile**: Cortex uses Soma when spawning a substrate
   session.
2. **Standalone Cortex agent**: Soma subscribes to Myelin subjects, claims
   personal assistant tasks, updates its own memory, and publishes envelopes.

The daemon shape should follow the existing standalone Cortex agent pattern:

- `type: agent`
- `targets: [cortex, darwin-launchd]`
- identity fragment in `~/.config/cortex/agents.d/`
- NATS credentials issued by Cortex
- capabilities registered on startup

Daemon ownership and Myelin contract boundaries are documented in
[daemon-mode.md](./daemon-mode.md). The adapter may consume Myelin-owned
contracts, but it must not make Soma the owner of bus protocol details.

When a Cortex/Myelin agent drives a Soma Algorithm run, capability names must
come from Soma's registry or the run's adapter-provided capability definitions.
Agents can register startup capabilities on the run with
`registerAlgorithmCapabilityDefinition(run, definition)` or
`registerAlgorithmCapabilityDefinitions(run, definitions)`. A selected
capability is a binding commitment until the agent either records invocation
evidence or removes the selection with a reason; COMPLETE is rejected while
structured selections remain unresolved.

## Communication Contract And Behavioral Policy

Two principal-authored surfaces reach every substrate through the adapters, and
neither is adapter-owned.

`~/.soma/profile/communication.md` (Identity) projects **verbatim** — no
provenance header, no re-render — under each substrate's native rules path:

| Substrate | Home path | Workspace path |
| --- | --- | --- |
| claude-code | `rules/soma/COMMUNICATION.md` | `.claude/soma/communication.md` |
| codex | `memories/soma/communication.md` | `.codex/soma/communication.md` |
| grok | `skills/soma/communication.md` | `.grok/rules/soma/communication.md` |
| pi-dev | `agent/soma/communication.md` | `.pi/extensions/soma-core/communication.md` |
| cursor | `.cursor/rules/soma/COMMUNICATION.md` | — |
| anthropic-cowork | `soma/communication.md` | — |

The file is conditional: a home with no contract projects nothing rather than a
Soma-authored default. Pi.dev additionally reads it into the generated
extension's system prompt, which is that substrate's native equivalent of an
appended system-prompt file — how the assistant talks has to be present on every
turn, not fetched on demand.

The working method rides the same rail. `src/home/working-method.ts` reads the
installed the-algorithm skill's `references/principles.md` and, when the
soma-pstack pack is installed, its `playbooks` skill's `SKILL.md`. From each it
takes the index table, states the absolute folder of its files once, and lists
one `name: condition` line per file. When a table row does not parse, the section
also points at the index file. The prose around the tables stays in the
skills. It projects the result as `PRINCIPLES.md` (claude-code home, cursor) or `principles.md`
(everywhere else, beside `communication.md`). So the one-line indexes are in
context in every mode, and a principle or card file is read when its trigger
fires. This is pstack's poteto-mode shape, except that it is always on. Codex
imports it from `AGENTS.md`, and pi-dev puts it in the extension system prompt.
A home without the pack has no Playbooks section and no card rule; a home
with neither the-algorithm nor the pack projects nothing.

The index also carries poteto-mode's trigger list. A skill kept out of the
skill catalog (`disable-model-invocation: true`) declares a `route:` line in its
SKILL.md frontmatter. The loader scans `<soma-home>/skills/*/SKILL.md` and
renders each declared route as a line of a `## Triggers` section, below the
absolute path pattern of the SKILL.md files. The agent reads the file by its path, so the
skill stays out of the catalog. Only installed skills that declare a route are
listed; a pack such as soma-pstack ships its own rows.

The taste index rides the same rail. `src/home/taste.ts` reads
`profile/taste/index.md`, turns each backticked `taste/<file>` pointer into an
absolute path under `<soma-home>/profile/taste/`, and projects the result as
`TASTE.md` (claude-code home, cursor) or `taste.md` (everywhere else, beside
`principles.md`). Codex imports it from `AGENTS.md`, and pi-dev puts it in the
extension system prompt. A home without the file projects nothing. Two limits:

- The Antigravity workspace overlay carries no taste index, because the overlay
  can be committed.
- A Claude Cowork session without access to the Soma home can read the index but
  not the files it names.

See [the taste index](communication-and-behavior.md#the-taste-index).

Tool nudges route on actions in Claude Code, Codex, and pi-dev. Each
`soma install claude-code`, `soma install codex`, or `soma install pi-dev`
collects the installed skills' declarations into
`<soma-home>/runtime/tool-nudges.json`. The shared Node-compatible evaluator is
`runtime/tool-nudges.mjs`. Claude Code's `principle-nudge` PostToolUse group,
Codex's `post-tool-use` lifecycle action, and pi's `soma-routing.ts`
`tool_result` handler read the same list. Claude Code and Codex inject additional
context; pi appends text to the tool result and preserves its original content.
The shared runtime belongs to the Soma home rather than a substrate projection.
If it is missing or broken, nudge hooks leave tool results unchanged; reinstalling
Soma restores the runtime.

A skill declares `nudge:` beside `route:` in its SKILL.md frontmatter:

```yaml
nudge:
  - tool: Bash
    command: '\bhyperfine\b'
    text: 'Before you report this benchmark number, it must hold across repeated runs (checklist: {path}).'
```

`tool` is a regular expression against the normalized tool name. Shell tools
(`Bash`, `bash`, `shell`, `shell_command`, and `exec_command`, including namespaced
Codex names) normalize to `Bash`. Delegation-result tools (`Agent`, `Task`,
`subagent`, and `wait_agent`) normalize to `Agent`. Codex `wait` normalizes
to `Agent` when its input has an `ids` array. Other names pass through. On
Claude Code a background `Agent` call returns when the subagent starts, with
`status: "async_launched"`, and prints no nudge. The report arrives later as a
`<task-notification>` prompt, and the mode classifier hook adds the delegation
nudge there. Claude Code 2.1.358 ran `UserPromptSubmit` for that prompt in three
live runs: a report during a turn, one after the turn, and one from a named agent.
`command` is optional. When present, it must match at the start of an executable
shell command, after any `rtk` wrapper and environment assignments. The evaluator
separates shell commands, keeps quoted arguments together, and excludes heredoc
bodies and comments. It does not evaluate shell expansions or infer commands
executed by another program, such as `python -c` or `bash -c` in shell text.

`text` is required. It states in one sentence what the next action must satisfy;
`{path}` may stay as a reference, but the text does not order a read of it.
`{path}` expands to the declaring skill's installed SKILL.md.
A rule whose target file is absent prints nothing. Reinstallation replaces the
list, so editing a declaration or removing its skill changes every substrate's
nudges. Unknown declaration fields are ignored. Invalid declarations warn and
retain that installed skill's previous rules (or none on first installation);
other skills still update. Removing `nudge:` or uninstalling a skill removes its
rules on reinstallation. A skill needs no catalog entry or `route:` declaration
to supply nudges.

The three principle rules remain in Soma: `own-delegated-work`,
`weigh-review-findings-on-merit`, and `verify-before-claiming`. Skill-specific
rules come only from installed skills. Soma includes no benchmark rule.
Command-position tuning excludes quoted examples, heredoc bodies, and filenames
such as `benchmarks/`; `git -C <directory> commit` triggers a rule. The
[regression cases](../test/substrates/tool-nudges.test.ts) encode these classes
from the private 2026-10-29 routing-watch report, stored at
`<soma-home>/runtime/poteto-routing-watch/last-message.md`. The raw report
contains session text and is not shipped in this repository.

For the pstack A/B protocol, node #1105 changes action routing only: compare an
installed skill's declaration before and after its removal and reinstallation,
and assert that the three principle nudges remain. The reproducible probe is
`bun test --timeout=60000 test/substrates/tool-nudges.test.ts`; it installs all
three substrates into temporary homes and invokes their emitted hook surfaces.
The soma-pstack declaration itself is a separate pack change.

The playbook card hint remains in Claude Code's mode classifier.
`soma algorithm classify --json` adds a `card` hint (`bug-fix` or
`investigation`) from `PLAYBOOK_CARD_RULES`, and the mode hook prints the card's
path under `<soma-home>/skills/playbooks/references/` when the pack installs it.
The hint stays outside the mode classification, so pi-dev's projected classifier
is unchanged. `--record` writes it to the judge ledger as `decision.card`, so
`soma judge` counts it.

`~/.soma/policy/behavior.md` (Policy) is parsed by
`src/policy/behavior-policy.ts` and merged into each adapter's
`renderPolicyProjection` advisory list as `<Heading>: <rule>` lines, ahead of
the shipped SelfHealing doctrine. Adapters never restate a rule: a drift test
uppercases *every* entry at the source — a total mutation, so the original is
not a substring of the mutated text — then asserts each projection carries the
mutated form and contains neither the original rendered line nor its bare rule
text anywhere — so a hardcoded copy in an adapter's own advisory array, the
realistic drift shape, fails it. The guard is bounded by its fixture: it proves
no adapter restates *the rules it exercises*, not every rule a home might
contain. What it does establish for all rules is the mechanism — each adapter
renders from `behaviorPolicyAdvisory(input.behavior)` and nothing else.

The parser folds wrapped bullets and renders prose sections as rules, in source
order. All three behaviors are required, not cosmetic: `sectionBullets` keeps
only lines starting with `- `, so a rule that wraps would reach the substrate
missing its second half; two of `behavior.md`'s sections state their rules as
paragraphs; and a section that opens with a paragraph before its bullets must
not project with that paragraph moved to the end.

Fenced blocks are dropped whole — markers and contents both. A `#` inside a
fenced example must not close the section and discard the rules beneath it, and
a code sample must not fold into an entry and project as an advisory rule. If
the file's fences are unbalanced, fence handling is disabled for the whole file:
one stray ``` would otherwise swallow every section below it, and losing rules
to a typo is worse than projecting a stray code line, because only the second is
visible in the projection.

A `###`+ heading is dropped as structure while its body stays attached to the
parent `##` section, so nested rules keep the heading that owns them and the
advisory list carries no contentless `Scope: Analysis:` lines.

`soma-home.ts`'s `sectionBullets` is a separate, older scanner for the identity
files and is deliberately left alone — it serves a different format, and
converting it is not part of this rail.

## Public-Safe Projection

Cloud coding sessions, CI runners and devcontainers cannot read the
principal's Soma home, and a workspace projection that copied it would put
private Identity, Purpose and Memory content into a repository or a container
image. `--public-safe` projects Soma's method without that content:

```sh
soma export codex --public-safe --out ./soma-bundle
soma install claude-code --workspace --public-safe --apply
```

The projection keeps the working method, the communication contract
(verbatim), the behavioral policy (`policy/behavior.md`), the active project
VSA, and public skills. A skill's `SKILL.md` frontmatter decides first:
`visibility: public` keeps the home copy, and any other `visibility:` value
drops the skill. A skill that declares no visibility is kept only when it
ships in the Soma repository (`src/skills/*`). The projection then carries the
repository's files, never the home copy, so a principal's edits and overlays
stay home.

Pack skills that declare no visibility are left out, even when the pack looks
official. A pack's `arc-manifest.yaml` is written by whoever holds the
checkout, so its name and author do not prove the pack was published (#1443).
Packs stay out until a provenance record exists that the checkout cannot
forge. A directory name alone proves nothing either.

Inside a public skill, `*.local*` files and `*-local/` or `*.local/`
directories are the principal's own overlays and are left out.

Everything else is replaced or removed before any adapter runs
(`scrubProjectionInputForPublicSafe` in `src/substrates/public-safe.ts`):

- The assistant and principal identities become the neutral `soma` and
  `principal`.
- Missions, principles, commitments, the taste index and the memory index are
  removed. Goal records are removed too, except the goal the active VSA
  `serves`, which keeps only its ID.
- Machine paths become placeholders: the Soma home is `/home/principal/.soma`,
  the home directory `/home/principal`, the Soma checkout `/opt/soma`, and hook
  commands run the `bun` on `PATH`. Hooks in a public-safe bundle therefore only
  run where a Soma runtime is installed at those paths.

After the adapter builds the bundle and before anything is written, every
emitted path and byte is scanned for the private values of the unscrubbed
input: the Soma home and home directory paths, identity names and profile
values, Purpose wording, goal wording and memory index lines. A hit fails the
projection with `PublicSafeProjectionError`, which names the file and the
compartment but never the value it caught; a file path that itself carries a
private value is printed with that value replaced by `<redacted>`.

`soma install --public-safe` requires `--workspace` and rejects `--skills` and
`--claude-md`, which link or write private home content by design. It skips
the lifecycle startup context, the post-projection hook steps and the registry
skill links. A substrate that discovers skills through those links (Claude
Code) therefore gets the rules files but no skill directories; `soma export
codex --public-safe` shows the skill files a projecting substrate receives.

## Adapter Contract

### Adapter ownership

Adapters should be thin. They do not own identity, memory, VSA, skill schemas, or
policy semantics. They only project those contracts into a substrate's native
mechanisms, and write back substrate-side events through the writeback gate.
They do not invoke a substrate: optional invocation belongs to a separate
`SubstrateExecutor` with probe, prepare, execute, and cancel contracts. A
projection-only substrate remains first-class and reports no execution
capability rather than returning a misleading adapter-level failure stub.

Lifecycle hooks must persist the installation `homeDir` and pass both
`--soma-home` and `--home-dir` explicitly. Without a bound destination, an
explicit Soma source uses an isolated substrate tree; see
[lifecycle home isolation](./architecture.md#lifecycle-home-isolation).

Shared work state is a core contract, not a substrate convention. Adapters that
can identify a session should update:

- `<soma-home>/memory/STATE/work.json`
- `<soma-home>/memory/STATE/session-names.json`
- `<soma-home>/memory/STATE/current-work-<safe-session-token>-<session-id-hash>.json`
- `<soma-home>/memory/WORK/<slug>/` artifacts when they produce durable work

Algorithm library mutations read the neutral `SOMA_SESSION_ID` contract. CLI,
VSA sync and run-ledger boundaries resolve native session variables through
`src/substrates/adapters/session-env.ts`; currently only Claude Code's
`CLAUDE_CODE_SESSION_ID` has a resolver. An explicit nonempty `SOMA_SESSION_ID`
takes precedence. Algorithm `sessionIds` and verification `sessionId` retain
the raw ID; the run ledger uses it when `MF_CORRELATION_ID` is unset or empty.
No session ID is invented for substrates that provide none.

Adapters should treat `somaWorkRegistryPaths(..., sessionId).currentWork` as the
canonical resolver for the current-work pointer. The safe token is bounded and
human-readable; the hash suffix is part of the filesystem contract so distinct
raw session IDs that sanitize to the same token cannot overwrite each other.

The registry stores metadata and artifact pointers. It must not mirror full
private prompts, results, or raw transcripts by default. Session-end writeback
also appends a metadata-only `lifecycle.session_end` event to
`<soma-home>/memory/STATE/events.jsonl` with pointers to the shared state files
it updated. Soma's V0 observability surface reads the same append-only event
log through `soma telemetry list`, `soma telemetry stats`, and `soma stats`.
Full tool activity and tool failure capture remain adapter-specific event
extensions; Signal remains the telemetry-system owner.

Adapters own their substrate-native install facts: default home, projected file
paths, substrate-specific skill destinations, lifecycle projection paths,
validators, cleanup hooks, private projection roots, MCP client configuration,
and uninstall targets. The installer owns orchestration: bootstrapping Soma
home, loading active VSA, running lifecycle updates, writing projections, and
applying the install, reproject, upgrade, and uninstall verbs.

The optional MCP server is a shared library/daemon surface, not an adapter.
Adapters may install or advertise substrate-native MCP client configuration, but
the tool inventory, schema budget, confirmation model, and read/write semantics
belong to Soma core. See [mcp-server.md](./mcp-server.md).

The first portability proof is documented in
[portability-proof.md](./portability-proof.md). Memory and policy v0 are
documented in [memory-policy-v0.md](./memory-policy-v0.md).
