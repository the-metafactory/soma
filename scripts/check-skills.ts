#!/usr/bin/env bun
/**
 * Skill contract ratchet for the skills this repository ships (`src/skills`).
 *
 * Runs the lint behind `soma skill check` (docs/skill-contract.md) and
 * compares the counts with `scripts/skill-check/baseline.json`, which may
 * only shrink: a new violation fails, a fixed one fails until the baseline is
 * rewritten (`--write-baseline`), and an entry raised against the Git base
 * fails. Dead-path detection stays off here: whether a path or command
 * resolves depends on the machine, so CI could not hold a stable count.
 *
 * Usage: bun scripts/check-skills.ts [--write-baseline]
 */
import { existsSync } from "node:fs";
import { join, resolve } from "node:path";
import {
  checkSkills,
  compareWithBaseline,
  readBaselineFile,
  renderDrift,
  renderViolation,
  writeBaselineFile,
  type SkillCheckBaseline,
} from "../src/skill-check/index";
import { readJsonAtBase } from "./git-base";

export const SKILL_BASELINE_PATH = "scripts/skill-check/baseline.json";
export const SKILLS_ROOT = "src/skills";

if (import.meta.main) {
  const root = resolve(".");
  const report = checkSkills(join(root, SKILLS_ROOT));
  const baselinePath = join(root, SKILL_BASELINE_PATH);
  if (process.argv.includes("--write-baseline")) {
    const result = writeBaselineFile(baselinePath, report);
    if (!result.written) {
      for (const drift of result.grew) console.error(`grew: ${renderDrift(drift)}`);
      console.error(`${SKILL_BASELINE_PATH} may only shrink; fix the new violations instead.`);
      process.exit(1);
    }
    console.log(`skill check: wrote ${SKILL_BASELINE_PATH} (${String(report.violations.length)} known violations)`);
    process.exit(0);
  }
  const baseline = existsSync(baselinePath) ? readBaselineFile(baselinePath) : {};
  const base = readJsonAtBase(root, SKILL_BASELINE_PATH) as SkillCheckBaseline | null;
  const { added, stale, raised } = compareWithBaseline(report, baseline, base);
  for (const drift of added) {
    console.error(`new violation: ${renderDrift(drift)}`);
    for (const violation of report.violations.filter((item) => item.skill === drift.skill && item.kind === drift.kind)) {
      console.error(`  ${renderViolation(violation, SKILLS_ROOT)}`);
    }
  }
  if (added.length > 0) console.error("\nA skill file holds the five kinds of content in docs/skill-contract.md. Move a procedure into a script or a Route notes section.");
  for (const drift of stale) console.error(`stale baseline entry ${drift.skill} ${drift.kind}: now ${String(drift.current)}; run \`bun scripts/check-skills.ts --write-baseline\` to shrink ${SKILL_BASELINE_PATH}`);
  for (const drift of raised) console.error(`baseline entry ${drift.skill} ${drift.kind} grew against the base revision; ${SKILL_BASELINE_PATH} may only shrink`);
  if (added.length + stale.length + raised.length > 0) process.exit(1);
  console.log(`skill check: no new violations (${String(report.violations.length)} known, baselined)`);
}
