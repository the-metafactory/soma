import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname } from "node:path";
import { SKILL_VIOLATION_KINDS, SkillCheckError, type SkillCheckReport, type SkillViolation, type SkillViolationKind } from "./lint";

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

/** One report line: `<prefix>/<file>:<line>  <kind>  <detail>`. */
export function renderViolation(violation: SkillViolation, prefix: string): string {
  return `${prefix}/${violation.file}:${String(violation.line)}  ${violation.kind}  ${violation.detail}`;
}

export function readBaselineFile(path: string): SkillCheckBaseline {
  try {
    return JSON.parse(readFileSync(path, "utf8")) as SkillCheckBaseline;
  } catch (error) {
    throw new SkillCheckError(`cannot read baseline ${path}: ${error instanceof Error ? error.message : String(error)}`, { cause: error });
  }
}

/**
 * Write the baseline for this run's kinds, keeping the existing counts of the
 * kinds it did not look for. An existing baseline may only shrink: when a
 * count grew, nothing is written and the grown cells are returned.
 */
export function writeBaselineFile(path: string, report: SkillCheckReport): { written: true } | { written: false; grew: BaselineDrift[] } {
  const exists = existsSync(path);
  const existing = exists ? readBaselineFile(path) : {};
  const grew = compareWithBaseline(report, existing).added;
  if (exists && grew.length > 0) return { written: false, grew };
  const active = new Set<SkillViolationKind>(report.kinds);
  const current = baselineOf(report);
  const merged: SkillCheckBaseline = {};
  for (const skill of [...new Set([...Object.keys(existing), ...Object.keys(current)])].sort()) {
    const now: Partial<Record<SkillViolationKind, number>> = Object.hasOwn(current, skill) ? current[skill] : {};
    const before: Partial<Record<SkillViolationKind, number>> = Object.hasOwn(existing, skill) ? existing[skill] : {};
    const counts = Object.fromEntries(
      SKILL_VIOLATION_KINDS.flatMap((kind) => {
        const count = active.has(kind) ? now[kind] : before[kind];
        return count === undefined || count === 0 ? [] : [[kind, count] as const];
      }),
    );
    if (Object.keys(counts).length > 0) merged[skill] = counts;
  }
  mkdirSync(dirname(path), { recursive: true });
  writeFileSync(path, `${JSON.stringify(merged, null, 2)}\n`);
  return { written: true };
}

export function renderDrift(drift: BaselineDrift): string {
  return `${drift.skill} ${drift.kind}: ${String(drift.current)} (baseline ${String(drift.baseline)})`;
}
