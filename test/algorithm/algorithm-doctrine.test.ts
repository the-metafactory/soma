import { expect, test } from "bun:test";
import { existsSync, readdirSync, readFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { advanceAlgorithmRun, createAlgorithmRun, recordAlgorithmObservation } from "../../src/algorithm/algorithm";
import { walkFiles } from "../../src/core/index";
import { getCriteria, SECTION_NAME_MAP } from "../../src/vsa/index";
import { renderRunAlgorithmWorkflow, RUN_ALGORITHM_WORKFLOW } from "../../scripts/generate-run-algorithm-workflow";

const REPO_ROOT = resolve(import.meta.dir, "../..");
const SKILL_DIR = join(REPO_ROOT, "src", "skills", "the-algorithm");
const DOCTRINE = readFileSync(join(SKILL_DIR, "references", "algorithm.md"), "utf8");

/** The doctrine's sections, keyed by their `###` heading. */
function sections(markdown: string): Map<string, string> {
  const out = new Map<string, string>();
  let heading = "";
  for (const line of markdown.split("\n")) {
    const match = /^###\s+(.+)$/u.exec(line);
    if (match?.[1] !== undefined) heading = match[1].trim();
    else out.set(heading, `${out.get(heading) ?? ""}${line}\n`);
  }
  return out;
}

test("every must or never in the doctrine names its gate or states the ideal result", () => {
  const offenders: string[] = [];
  for (const [heading, body] of sections(DOCTRINE)) {
    if (heading === "Ideal result") continue;
    for (const sentence of body.split(/(?<=[.!?])\s+|\n(?=\s*[-|])/u)) {
      if (!/\b(must|never)\b/iu.test(sentence)) continue;
      if (/`(soma )?algorithm [a-z-]+`|\brefuses?\b|\bgate\b/iu.test(sentence)) continue;
      offenders.push(`[${heading}] ${sentence.trim()}`);
    }
  }
  expect(offenders).toEqual([]);
  expect(sections(DOCTRINE).has("Ideal result")).toBe(true);
});

test("the doctrine carries no tier floors and no mandatory output blocks", () => {
  expect(DOCTRINE).not.toMatch(/floor/iu);
  expect(DOCTRINE).not.toMatch(/MANDATORY|STOP-THE-LINE|NON-NEGOTIABLE|CRITICAL FAILURE/u);
  expect(DOCTRINE).not.toContain("━━━ 📃 SUMMARY");
});

test("mode-detection and capability backups are gone from the skill and nothing cites them", () => {
  const files = walkFiles(SKILL_DIR, { skipHidden: true });
  expect(files.some((path) => path.endsWith("mode-detection.md"))).toBe(false);
  expect(files.some((path) => path.includes("capabilities.pre-upgrade."))).toBe(false);
  const citing = walkFiles(join(REPO_ROOT, "src"), { skipHidden: true })
    .filter((path) => path.endsWith(".md") || path.endsWith(".ts"))
    .filter((path) => readFileSync(path, "utf8").includes("mode-detection"));
  expect(citing).toEqual([]);
});

test("RunAlgorithm.md is the CLI help, regenerated from ALGORITHM_COMMAND_HELP", () => {
  expect(existsSync(RUN_ALGORITHM_WORKFLOW)).toBe(true);
  expect(readFileSync(RUN_ALGORITHM_WORKFLOW, "utf8")).toBe(renderRunAlgorithmWorkflow());
  expect(readdirSync(join(SKILL_DIR, "Workflows"))).toEqual(["RunAlgorithm.md"]);
});

test("a run with zero criteria is refused: at creation, and at the THINK gate", () => {
  const input = {
    id: "zero-criteria",
    timestamp: "2026-12-09T10:00:00.000Z",
    prompt: "Exercise the criteria gate",
    intent: "Refuse a run with no ideal state.",
    currentState: "A run without criteria.",
    goal: "The gate refuses it.",
  };
  expect(() => createAlgorithmRun({ ...input, criteria: [] })).toThrow(/at least one criterion/u);

  let run = createAlgorithmRun({ ...input, criteria: [{ id: "C1", text: "Something is true." }] });
  run = recordAlgorithmObservation(run, { claim: "state", evidence: "probed it", evidenceKind: "probed" }, "2026-12-09T10:00:30.000Z");
  const emptied = {
    ...run,
    vsa: {
      ...run.vsa,
      sections: run.vsa.sections.map((section) => (section.name === SECTION_NAME_MAP.criteria ? { ...section, content: "" } : section)),
    },
  };
  expect(getCriteria(emptied.vsa)).toEqual([]);
  expect(() => advanceAlgorithmRun(emptied, "2026-12-09T10:01:00.000Z")).toThrow(/without criteria/u);
});
