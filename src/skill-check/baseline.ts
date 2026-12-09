import { SKILL_VIOLATION_KINDS, type SkillCheckReport, type SkillViolationKind } from "./lint";

/** Known violations: skill directory → kind → count. It may only shrink. */
export type SkillCheckBaseline = Record<string, Partial<Record<SkillViolationKind, number>>>;

export function baselineOf(report: SkillCheckReport): SkillCheckBaseline {
  const counts = new Map<string, Partial<Record<SkillViolationKind, number>>>();
  for (const violation of report.violations) {
    const entry = counts.get(violation.skill) ?? {};
    entry[violation.kind] = (entry[violation.kind] ?? 0) + 1;
    counts.set(violation.skill, entry);
  }
  const baseline: SkillCheckBaseline = {};
  for (const skill of [...counts.keys()].sort()) {
    const entry = counts.get(skill) ?? {};
    baseline[skill] = Object.fromEntries(SKILL_VIOLATION_KINDS.filter((kind) => entry[kind] !== undefined).map((kind) => [kind, entry[kind]]));
  }
  return baseline;
}

export interface BaselineDrift {
  skill: string;
  kind: SkillViolationKind;
  baseline: number;
  current: number;
}

export interface BaselineFindings {
  /** More violations than the baseline allows: a new violation. */
  added: BaselineDrift[];
  /** Fewer violations than the baseline: rewrite the baseline so it shrinks with them. */
  stale: BaselineDrift[];
  /** A baseline entry higher than the same entry at the Git base. */
  raised: BaselineDrift[];
}

interface Cell {
  skill: string;
  kind: SkillViolationKind;
  count: number;
}

function cells(baseline: SkillCheckBaseline, kinds: readonly SkillViolationKind[]): Map<string, Cell> {
  const map = new Map<string, Cell>();
  for (const [skill, counts] of Object.entries(baseline)) {
    for (const kind of kinds) {
      const count = counts[kind];
      if (count !== undefined && count > 0) map.set(JSON.stringify([skill, kind]), { skill, kind, count });
    }
  }
  return map;
}

/** Compare a run with the baseline, only for the kinds the run looked for. `base` is the baseline at the Git base, or null. */
export function compareWithBaseline(report: SkillCheckReport, baseline: SkillCheckBaseline, base: SkillCheckBaseline | null = null): BaselineFindings {
  const current = cells(baselineOf(report), report.kinds);
  const allowed = cells(baseline, report.kinds);
  const added: BaselineDrift[] = [];
  const stale: BaselineDrift[] = [];
  for (const [key, cell] of current) {
    const limit = allowed.get(key)?.count ?? 0;
    if (cell.count > limit) added.push({ skill: cell.skill, kind: cell.kind, baseline: limit, current: cell.count });
  }
  for (const [key, cell] of allowed) {
    const count = current.get(key)?.count ?? 0;
    if (count < cell.count) stale.push({ skill: cell.skill, kind: cell.kind, baseline: cell.count, current: count });
  }
  const raised: BaselineDrift[] = [];
  if (base !== null) {
    const before = cells(base, report.kinds);
    for (const [key, cell] of allowed) {
      const previous = before.get(key)?.count ?? 0;
      if (cell.count > previous) raised.push({ skill: cell.skill, kind: cell.kind, baseline: previous, current: cell.count });
    }
  }
  return { added, stale, raised };
}
