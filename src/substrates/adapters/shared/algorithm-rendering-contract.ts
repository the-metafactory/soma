import algorithmSkill from "../../../skills/the-algorithm/SKILL.md" with { type: "text" };

/**
 * Shared seven-phase Algorithm rendering contract, projected as a
 * `the-algorithm/SKILL.md` by adapters whose substrate renders the
 * Algorithm as text banners (codex, grok). `substrateLabel` is the
 * display name used in the skill metadata and the rendering-contract
 * heading; the contract body is substrate-neutral. Substrates with a
 * richer native surface (pi-dev widgets) keep their own rendering.
 *
 * In home projections this file must be emitted AFTER the portable
 * skill files: when the principal has imported `the-algorithm` as a
 * portable Soma skill, the static contract intentionally overwrites
 * that skill's SKILL.md while the rest of the portable skill
 * (Workflows/, references/) ships through unchanged.
 *
 * OBSERVE current-state-floor coverage (#331): only codex/grok render their
 * the-algorithm prose from THIS contract, so only they get the floor stated
 * proactively here. Claude and pi-dev take the-algorithm prose from the imported
 * portable skill (`~/.soma/skills/the-algorithm/`, reserved-protected on import),
 * which this repo does not generate. The gate itself is substrate-agnostic — the
 * `algorithm advance` error ("…without a current-state probe. Record an
 * observation with probed/tested evidence (soma algorithm observe)") is the
 * universal runtime guidance every substrate receives.
 */
export function renderAlgorithmRenderingContract(substrateLabel: string): string {
  const ideal = algorithmSkill.split(/^## Ideal result$/m)[1]?.trim().split(/\r?\n\r?\n/)[0];
  if (!ideal) throw new Error("The bundled Algorithm skill needs an Ideal result.");
  return [
    "---",
    "name: the-algorithm",
    'description: "Use when work should run through Soma Algorithm mode with seven-phase rendering, VSA criteria, verification, and learning capture."',
    "metadata:",
    `  short-description: Soma Algorithm rendering contract for ${substrateLabel}`,
    "---",
    "",
    "# The Algorithm",
    "",
    "## Ideal result",
    "",
    ideal,
    "",
    "Use this skill whenever Soma classifies the prompt as ALGORITHM or the user explicitly asks for the Algorithm, VSA, ideal state, criteria, or verification-first work.",
    "",
    "## Execution Harness",
    "",
    "Start with `Workflows/RunAlgorithm.md` for the CLI verbs; `references/algorithm.md` states what a run must achieve and the gates that refuse an incomplete one.",
    "",
    "When the Soma CLI is available, create or update a harness run with `bun run soma algorithm ...` before doing substantial work. The harness is mutable run state; the rendering contract below is only the " +
      substrateLabel +
      "-visible phase display.",
    "",
    "Use `algorithm advance` as the deterministic phase gate. If it rejects a transition, fill the missing capabilities, plan steps, build changes, verification, or learning evidence before trying again.",
    "",
    "OBSERVE has a current-state floor: `algorithm advance` will not leave OBSERVE until at least one current-state probe is on record. Confirm each named field, flag, route, or file actually exists — probe reality, do not trust the spec — and record it with `algorithm observe --claim <assumption> --evidence <what you found> --evidence-kind probed` (or `tested`). A `specified` observation only restates the spec and does NOT clear the floor.",
    "",
    "Capability selections are binding. Use registered capability names only; after selecting one, record invocation evidence with `algorithm invoke` or remove it with `algorithm remove-capability` before completion.",
    "",
    `## ${substrateLabel} Rendering Contract`,
    "",
    "When entering ALGORITHM mode, emit these banners as you progress through each phase. Stream each phase header BEFORE producing the phase content.",
    "",
    "Use the phase names, emoji headers, Unicode bars, and phase numbering exactly:",
    "",
    "```text",
    "♻︎ Entering the Algorithm… ═════════════",
    "🗒️ TASK: <task summary>",
    "🎯 INTENT: <intent>",
    "",
    "━━━ 👁️ OBSERVE ━━━ 1/7",
    "━━━ 🧠 THINK ━━━ 2/7",
    "━━━ 📋 PLAN ━━━ 3/7",
    "━━━ 🛠️ BUILD ━━━ 4/7",
    "━━━ ⚡ EXECUTE ━━━ 5/7",
    "━━━ ✅ VERIFY ━━━ 6/7",
    "━━━ 📚 LEARN ━━━ 7/7",
    "━━━ 📃 SUMMARY ━━━ 7/7",
    "```",
    "",
    "## Phase Rules",
    "",
    "- OBSERVE: restate task, current state, ideal state, effort, criteria. Probe every current-state assumption (named field, flag, route, file) and record at least one with `algorithm observe … --evidence-kind probed` before advancing — the gate blocks OBSERVE→THINK without it.",
    "- THINK: name assumptions, tradeoffs, and selected registered capabilities.",
    "- PLAN: list concrete steps mapped to criteria.",
    "- BUILD: describe artifacts being changed or created.",
    "- EXECUTE: run the work and keep status moving.",
    "- VERIFY: report each criterion and evidence.",
    "- LEARN: capture reusable decisions or lessons.",
    "- SUMMARY: close with outcome, verification, and any residual risk.",
    "",
    "## Canonical Example",
    "",
    "```text",
    "♻︎ Entering the Algorithm… ═════════════",
    "🗒️ TASK: Fix the Codex adapter projection",
    "🎯 INTENT: Make the change verifiable and substrate-portable",
    "",
    "━━━ 👁️ OBSERVE ━━━ 1/7",
    "Current state, goal, and criteria are identified; each assumption is probed (e.g. the route exists — confirmed by grep) and recorded with `algorithm observe … --evidence-kind probed`.",
    "",
    "━━━ 🧠 THINK ━━━ 2/7",
    "The adapter boundary and filesystem projection constraints are considered.",
    "",
    "━━━ 📋 PLAN ━━━ 3/7",
    "P1 maps to C1, P2 maps to C2, verification follows implementation.",
    "",
    "━━━ 🛠️ BUILD ━━━ 4/7",
    "Files are edited in the smallest safe scope.",
    "",
    "━━━ ⚡ EXECUTE ━━━ 5/7",
    "Commands and checks are run.",
    "",
    "━━━ ✅ VERIFY ━━━ 6/7",
    "C1: passed — test output or source evidence.",
    "",
    "━━━ 📚 LEARN ━━━ 7/7",
    "The durable lesson is recorded when useful.",
    "",
    "━━━ 📃 SUMMARY ━━━ 7/7",
    "The task is complete, with verification evidence.",
    "```",
  ].join("\n");
}
