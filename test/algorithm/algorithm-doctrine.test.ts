import { expect, test } from "bun:test";
import { existsSync, readdirSync, readFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { advanceAlgorithmRun, createAlgorithmRun, recordAlgorithmChange, recordAlgorithmObservation, setAlgorithmPlan, updateAlgorithmPlanStep, verifyAlgorithmCriterion } from "../../src/algorithm/algorithm";
import { getRunPhase } from "../../src/algorithm/algorithm-lifecycle";
import { ALGORITHM_ACTIONS } from "../../src/cli/algorithm";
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

/** A sentence names its gate by naming the CLI verb that enforces it. */
const NAMED_GATE = new RegExp(`\`(?:soma )?algorithm (?:${ALGORITHM_ACTIONS.join("|")})\\b`, "u");

test("every must or never in the doctrine names its gate or states the ideal result", () => {
  const offenders: string[] = [];
  for (const [heading, body] of sections(DOCTRINE)) {
    if (heading === "Ideal result") continue;
    for (const sentence of body.split(/(?<=[.!?])\s+|\n(?=\s*[-|])/u)) {
      if (!/\b(must|never)\b/iu.test(sentence)) continue;
      if (NAMED_GATE.test(sentence)) continue;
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

test("only the explicit-token rule names an effort tier", () => {
  const naming = walkFiles(SKILL_DIR, { skipHidden: true })
    .filter((path) => path.endsWith(".md"))
    .flatMap((path) => readFileSync(path, "utf8").split(/(?<=[.!?])\s+|\n/u)
      .filter((sentence) => /\bE[1-5]\b/u.test(sentence))
      .map((sentence) => `${path.slice(SKILL_DIR.length + 1)}: ${sentence.trim()}`));
  expect(naming.sort()).toEqual([
    expect.stringMatching(/^Workflows\/RunAlgorithm\.md: \[--effort <E1\|E2\|E3\|E4\|E5>\]/u),
    "references/algorithm.md: A tier (E1 to E5) is a label the principal sets with an explicit `/eN` or `EN` token.",
    "references/algorithm.md: Only an explicit token yields `algorithm` mode and a tier; `algorithm new` runs the same classifier when `--effort` is omitted and then records E1 with `source: auto`.",
  ]);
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

/** The Guards table's phase column: one row per transition `algorithm advance` refuses. */
function guardRows(): string[] {
  const guards = sections(DOCTRINE).get("Guards") ?? "";
  return [...guards.matchAll(/^\| ([A-Z]+) \|/gmu)].map((match) => match[1] ?? "");
}

test("the Guards table has one row per transition algorithm advance refuses, and each refusal is real", () => {
  const refused: string[] = [];
  const at = (minute: number): string => `2026-12-09T11:${String(minute).padStart(2, "0")}:00.000Z`;
  const expectRefusal = (current: ReturnType<typeof createAlgorithmRun>, into: string, minute: number): void => {
    expect(() => advanceAlgorithmRun(current, at(minute))).toThrow(new RegExp(`cannot (enter )?${into}`, "u"));
    refused.push(into);
  };

  let run = createAlgorithmRun({
    id: "guards-table",
    timestamp: at(0),
    prompt: "Walk every gate",
    intent: "Each Guards row is a real refusal.",
    currentState: "A fresh run.",
    goal: "Every transition refuses its missing condition.",
    criteria: [{ id: "C1", text: "Something is true." }],
  });
  expectRefusal(run, "THINK", 1);
  run = recordAlgorithmObservation(run, { claim: "state", evidence: "probed it", evidenceKind: "probed" }, at(2));
  run = advanceAlgorithmRun(run, at(3));
  run = advanceAlgorithmRun(run, at(6));
  expectRefusal(run, "BUILD", 7);
  run = setAlgorithmPlan(run, [{ id: "P1", text: "Do it.", criteriaIds: ["C1"], status: "open" }], at(8));
  run = advanceAlgorithmRun(run, at(9));
  expectRefusal(run, "EXECUTE", 10);
  run = recordAlgorithmChange(run, "Changed it.", at(11));
  run = advanceAlgorithmRun(run, at(12));
  expectRefusal(run, "VERIFY", 13);
  run = updateAlgorithmPlanStep(run, "P1", "done", "Ran it.", at(14));
  run = advanceAlgorithmRun(run, at(15));
  expectRefusal(run, "LEARN", 16);
  run = verifyAlgorithmCriterion(run, "C1", "passed", "probe printed 42", { timestamp: at(17), evidenceKind: "probed" });
  run = advanceAlgorithmRun(run, at(18));
  expect(getRunPhase(run)).toBe("learn");
  expect(getRunPhase(advanceAlgorithmRun(run, at(19)))).toBe("complete");

  expect(guardRows()).toEqual(refused);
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
