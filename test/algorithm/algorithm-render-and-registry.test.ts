import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { expect, test } from "bun:test";
import { addAlgorithmCapabilities, advanceAlgorithmRun, createAlgorithmRun, recordAlgorithmChange, recordAlgorithmLearning, recordAlgorithmObservation, setAlgorithmPlan, updateAlgorithmPlanStep, verifyAlgorithmCriterion } from "../../src/algorithm/algorithm";
import { recordAlgorithmCapabilityInvocation } from "../../src/algorithm/algorithm-capabilities";
import { getRunPhase } from "../../src/algorithm/algorithm-lifecycle";
import { writeAlgorithmRun } from "../../src/algorithm/algorithm-store";
import { parseAlgorithmArgs, runAlgorithmCli } from "../../src/cli/algorithm";

const REPO_ROOT = resolve(import.meta.dir, "../..");
/** The banner shape the pi-dev phase parser accepts (phase-parser.ts MARKER_REGEX). */
const BANNER = /^━{3,}\s+(.+?)\s+([A-Z][A-Z_]+)\s+━{3,}\s+(\d+)\s*\/\s*(\d+)$/u;

async function withHome(fn: (homeDir: string) => Promise<void>): Promise<void> {
  const homeDir = await mkdtemp(join(tmpdir(), "soma-algorithm-render-"));
  try {
    await fn(homeDir);
  } finally {
    await rm(homeDir, { recursive: true, force: true });
  }
}

const cli = (args: string[]): Promise<string> => runAlgorithmCli(parseAlgorithmArgs(["algorithm", ...args]));

async function newRun(homeDir: string, id: string): Promise<void> {
  await cli([
    "new", "--home-dir", homeDir, "--id", id,
    "--prompt", "Render the run", "--intent", "Show state without typing it.",
    "--current-state", "The model types the banner.", "--goal", "The CLI prints the banner.",
    "--criterion", "C1:The banner comes from run state.",
  ]);
}

async function writeLocalCapabilityTable(homeDir: string, rows: string[]): Promise<void> {
  const root = join(homeDir, ".soma", "skills", "the-algorithm", "references");
  await mkdir(root, { recursive: true });
  await writeFile(
    join(root, "capabilities.local.md"),
    ["| Capability | Phases | Trigger Signal | Invoke | Typical Cost |", "|---|---|---|---|---|", ...rows, ""].join("\n"),
    "utf8",
  );
}

test("show --render prints the current phase banner and the criteria state from the run", async () => {
  await withHome(async (homeDir) => {
    await newRun(homeDir, "render-open");
    const lines = (await cli(["show", "--home-dir", homeDir, "--id", "render-open", "--render"])).split("\n");

    expect(lines[0]).toBe("━━━ 👁️ OBSERVE ━━━ 1/7");
    expect(lines[0]).toMatch(BANNER);
    expect(lines).toContain("Goal: The CLI prints the banner.");
    expect(lines).toContain("Criteria: 1 open");
    expect(lines).toContain("- [open] C1: The banner comes from run state.");
    expect(lines).toContain("Plan: none");
    expect(lines.some((line) => line.startsWith("Changes:"))).toBe(false);
  });
});

test("show --render on a complete run prints the SUMMARY banner with evidence, changes and learnings", async () => {
  await withHome(async (homeDir) => {
    const at = (minute: number): string => `2026-12-09T12:${String(minute).padStart(2, "0")}:00.000Z`;
    let run = createAlgorithmRun({
      id: "render-complete",
      timestamp: at(0),
      prompt: "Render the run",
      intent: "Show state without typing it.",
      currentState: "A fresh run.",
      goal: "The CLI prints the summary.",
      criteria: [{ id: "C1", text: "The summary comes from run state." }],
    });
    run = recordAlgorithmObservation(run, { claim: "state", evidence: "probed it", evidenceKind: "probed" }, at(1));
    run = advanceAlgorithmRun(run, at(2));
    run = addAlgorithmCapabilities(run, ["sequential-analysis"], at(3));
    run = advanceAlgorithmRun(run, at(4));
    run = setAlgorithmPlan(run, [{ id: "P1", text: "Do it.", criteriaIds: ["C1"], status: "open" }], at(5));
    run = advanceAlgorithmRun(run, at(6));
    run = recordAlgorithmChange(run, "Added the renderer.", at(7));
    run = advanceAlgorithmRun(run, at(8));
    run = updateAlgorithmPlanStep(run, "P1", "done", "Ran it.", at(9));
    run = advanceAlgorithmRun(run, at(10));
    run = verifyAlgorithmCriterion(run, "C1", "passed", "probe printed 42", { timestamp: at(11), evidenceKind: "probed" });
    run = advanceAlgorithmRun(run, at(12));
    run = recordAlgorithmLearning(run, "Render, do not type.", at(13));
    run = recordAlgorithmCapabilityInvocation(run, { name: "sequential-analysis", evidence: "ordered the steps" }, at(14));
    run = advanceAlgorithmRun(run, at(15));
    expect(getRunPhase(run)).toBe("complete");
    await writeAlgorithmRun(run, { homeDir });

    const lines = (await cli(["show", "--home-dir", homeDir, "--id", "render-complete", "--render"])).split("\n");

    expect(lines[0]).toBe("━━━ 📃 SUMMARY ━━━ 7/7");
    expect(lines[0]).toMatch(BANNER);
    expect(lines).toContain("Criteria: 1 passed");
    expect(lines).toContain("- [passed] C1: The summary comes from run state. | probed: probe printed 42");
    expect(lines).toContain("Plan: 1 done");
    expect(lines).toContain("Capabilities: sequential-analysis [invoked]");
    expect(lines.slice(lines.indexOf("Changes:"))).toEqual(["Changes:", "- Added the renderer.", "Learnings:", "- Render, do not type."]);
  });
});

test("selecting a capability outside the registry is refused, names the registry and leaves the run unchanged", async () => {
  await withHome(async (homeDir) => {
    await newRun(homeDir, "render-nonsense");
    const runPath = join(homeDir, ".soma/memory/WORK/algorithm-runs", "render-nonsense.json");
    const before = await readFile(runPath, "utf8");

    await expect(cli(["capabilities", "--home-dir", homeDir, "--id", "render-nonsense", "--capability", "Nonsense"]))
      .rejects.toThrow(/not registered: Nonsense\. It is not in the capability registry; `soma algorithm capabilities --list`/u);
    expect(await readFile(runPath, "utf8")).toBe(before);
  });
});

test("the soma CLI exits non-zero for an unknown capability", async () => {
  await withHome(async (homeDir) => {
    await newRun(homeDir, "render-exit");
    const result = Bun.spawnSync(
      ["bun", "src/cli.ts", "algorithm", "capabilities", "--home-dir", homeDir, "--id", "render-exit", "--capability", "Nonsense"],
      { cwd: REPO_ROOT, stdout: "pipe", stderr: "pipe" },
    );
    expect(result.exitCode).not.toBe(0);
    expect(`${result.stdout.toString()}${result.stderr.toString()}`).toContain("capabilities --list");
  });
});

test("capabilities --list fails on a malformed registry row and names the file and the row", async () => {
  await withHome(async (homeDir) => {
    await writeLocalCapabilityTable(homeDir, [
      "| Typo | THINK | A broken invoke | Skil(\"how\") | E1+ |",
      "|  | THINK | No name | *(inline doctrine)* | E1+ |",
    ]);

    for (const extra of [[], ["--json"]]) {
      const listing = cli(["capabilities", "--list", "--home-dir", homeDir, ...extra]);
      await expect(listing).rejects.toThrow(/2 malformed row\(s\)/u);
      await expect(listing).rejects.toThrow(/capabilities\.local\.md: row "Typo" has an Invoke cell in none of the recognised shapes/u);
      await expect(listing).rejects.toThrow(/capabilities\.local\.md: a row has no capability name/u);
    }
  });
});

test("capabilities --list still lists a registry whose rows all parse", async () => {
  await withHome(async (homeDir) => {
    await writeLocalCapabilityTable(homeDir, ["| Checklist | THINK | A known shape | *(inline doctrine)* | E1+ |"]);
    const listing = await cli(["capabilities", "--list", "--home-dir", homeDir]);
    expect(listing).toContain("- Checklist [inline] think");
  });
});
