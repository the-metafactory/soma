import type { AlgorithmPhase } from "../core/types";
import { getCriteria, getGoal } from "../vsa/index";
import { getRunPhase } from "./algorithm-lifecycle";
import type { AlgorithmRun } from "./types";

/** Banner per phase, in the `━━━ <emoji> <NAME> ━━━ N/7` shape the pi-dev widget and the codex and grok banners parse. */
export const ALGORITHM_PHASE_BANNERS: Record<AlgorithmPhase, { emoji: string; name: string; position?: number }> = {
  observe: { emoji: "👁️", name: "OBSERVE", position: 1 },
  think: { emoji: "🧠", name: "THINK", position: 2 },
  plan: { emoji: "📋", name: "PLAN", position: 3 },
  build: { emoji: "🛠️", name: "BUILD", position: 4 },
  execute: { emoji: "⚡", name: "EXECUTE", position: 5 },
  verify: { emoji: "✅", name: "VERIFY", position: 6 },
  learn: { emoji: "📚", name: "LEARN", position: 7 },
  complete: { emoji: "📃", name: "SUMMARY", position: 7 },
  // Not one of the seven phases, so it carries no position and no parser reads it as one.
  abandoned: { emoji: "⏹️", name: "ABANDONED" },
};

function countBy<T>(items: readonly T[], key: (item: T) => string): string {
  const counts = new Map<string, number>();
  for (const item of items) counts.set(key(item), (counts.get(key(item)) ?? 0) + 1);
  return [...counts].map(([name, count]) => `${count} ${name}`).join(", ");
}

/**
 * The phase banner and the run's state, rendered from the run alone (`show --render`).
 * A complete run renders the SUMMARY banner; a finished run (complete or abandoned) also lists its changes and learnings.
 */
export function renderAlgorithmRun(run: AlgorithmRun): string {
  const phase = getRunPhase(run);
  const banner = ALGORITHM_PHASE_BANNERS[phase];
  const criteria = getCriteria(run.vsa);
  const selections = (run.capabilitySelections ?? []).filter((selection) => selection.status !== "removed");
  const lines = [
    `━━━ ${banner.emoji} ${banner.name} ━━━${banner.position === undefined ? "" : ` ${banner.position}/7`}`,
    `Goal: ${getGoal(run.vsa) ?? ""}`,
    `Criteria: ${criteria.length === 0 ? "none" : countBy(criteria, (criterion) => criterion.status)}`,
    ...criteria.map(
      (criterion) =>
        `- [${criterion.status}] ${criterion.id}: ${criterion.text}`
        + (criterion.verification ? ` | ${criterion.evidenceKind === undefined ? "" : `${criterion.evidenceKind}: `}${criterion.verification}` : ""),
    ),
    `Plan: ${run.planSteps.length === 0 ? "none" : countBy(run.planSteps, (step) => step.status)}`,
    `Capabilities: ${selections.length === 0 ? "none" : selections.map((selection) => `${selection.name} [${selection.status}]`).join(", ")}`,
  ];
  if (phase === "complete" || phase === "abandoned") {
    lines.push(
      "Changes:",
      ...(run.changelog.length === 0 ? ["- none"] : run.changelog.map((entry) => `- ${entry.text}`)),
      "Learnings:",
      ...(run.learning.length === 0 ? ["- none"] : run.learning.map((entry) => `- ${entry.text}`)),
    );
  }
  return lines.join("\n");
}
