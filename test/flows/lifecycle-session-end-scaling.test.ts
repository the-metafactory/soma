import * as fs from "node:fs/promises";
import { join, sep } from "node:path";
import { tmpdir } from "node:os";
import { expect, spyOn, test } from "bun:test";
import { createAlgorithmRun, listAlgorithmRunSummaries, writeAlgorithmRun } from "../../src/algorithm/index";
import { captureCompletedAlgorithmLearnings, runSomaLifecycleSessionEnd } from "../../src/flows/lifecycle/lifecycle";

const timestamp = "2026-11-30T10:00:00.000Z";

function fixture(id: string, complete = true): ReturnType<typeof createAlgorithmRun> {
  const run = createAlgorithmRun({
    id,
    prompt: "History fixture " + "x".repeat(8192),
    intent: "Capture completed work",
    currentState: "Completed work awaiting capture",
    goal: `Learning for ${id}`,
    criteria: [{ id: "C1", text: "Capture the learning" }],
    timestamp,
  });
  return {
    ...run,
    vsa: { ...run.vsa, frontmatter: { ...run.vsa.frontmatter, phase: complete ? "complete" as const : "observe" as const } },
    learning: [{ timestamp, phase: "learn", text: `Lesson from ${id}` }],
  };
}

test("incremental session-end artifacts match a full scan after run changes and a missing capture", async () => {
  const root = await fs.mkdtemp(join(tmpdir(), "soma-session-end-equivalence-"));
  const somaHome = join(root, "incremental");
  const referenceHome = join(root, "full-scan");
  const learningDir = join(somaHome, "memory/LEARNING/ALGORITHM");
  const runsDir = join(somaHome, "memory/WORK/algorithm-runs");
  try {
    await writeAlgorithmRun(fixture("captured"), { somaHome });
    await writeAlgorithmRun(fixture("recapture"), { somaHome });
    await writeAlgorithmRun(fixture("reopened"), { somaHome });
    await writeAlgorithmRun(fixture("deleted"), { somaHome });
    await writeAlgorithmRun(fixture("finishing", false), { somaHome });
    await Bun.sleep(10);
    await runSomaLifecycleSessionEnd({ somaHome, timestamp });
    const capturedBefore = await fs.readFile(join(learningDir, "captured.md"), "utf8");

    await fs.rm(join(runsDir, "deleted.json"));
    await fs.rm(join(learningDir, "recapture.md"));
    await writeAlgorithmRun({ ...fixture("captured"), learning: [] }, { somaHome });
    await writeAlgorithmRun(fixture("reopened", false), { somaHome });
    await writeAlgorithmRun(fixture("finishing"), { somaHome });
    await writeAlgorithmRun(fixture("new-run"), { somaHome });
    await fs.cp(somaHome, referenceHome, { recursive: true });
    await fs.rm(join(referenceHome, "memory/STATE/algorithm-work-index.json"));

    const incremental = await runSomaLifecycleSessionEnd({ somaHome, timestamp });
    const fullScan = await runSomaLifecycleSessionEnd({ somaHome: referenceHome, timestamp });
    const learningWrites = (files: string[], home: string) => files
      .filter((path) => path.startsWith(join(home, "memory/LEARNING/ALGORITHM") + sep))
      .map((path) => path.slice(home.length)).sort();
    expect(learningWrites(incremental.files, somaHome)).toEqual(learningWrites(fullScan.files, referenceHome));
    expect(learningWrites(incremental.files, somaHome)).toEqual([
      "/memory/LEARNING/ALGORITHM/finishing.md",
      "/memory/LEARNING/ALGORITHM/new-run.md",
      "/memory/LEARNING/ALGORITHM/recapture.md",
    ]);
    for (const name of await fs.readdir(learningDir)) {
      expect(await fs.readFile(join(learningDir, name), "utf8")).toBe(
        await fs.readFile(join(referenceHome, "memory/LEARNING/ALGORITHM", name), "utf8"),
      );
    }
    expect(await fs.readFile(join(learningDir, "captured.md"), "utf8")).toBe(capturedBefore);
    const indexPath = join(somaHome, "memory/STATE/algorithm-work-index.json");
    const index = JSON.parse(await fs.readFile(indexPath, "utf8"));
    expect(index.runs).toEqual(await listAlgorithmRunSummaries({ somaHome }));
    const referenceIndex = JSON.parse((await fs.readFile(join(referenceHome, "memory/STATE/algorithm-work-index.json"), "utf8"))
      .replaceAll(referenceHome, somaHome));
    expect(index.runs).toEqual(referenceIndex.runs);
    const active = JSON.parse(await fs.readFile(join(somaHome, "memory/STATE/active-algorithm-run.json"), "utf8"));
    expect(active).toEqual(index.runs.find((run: { phase: string }) => run.phase !== "complete"));

    expect(await captureCompletedAlgorithmLearnings({ somaHome, timestamp })).toEqual([]);
  } finally {
    await fs.rm(root, { recursive: true, force: true });
  }
});

for (const cachedIndex of ["missing", "legacy", "malformed"]) {
  test(`session-end rebuilds a ${cachedIndex} work index without losing learning`, async () => {
    const somaHome = await fs.mkdtemp(join(tmpdir(), "soma-session-end-fallback-"));
    try {
      await writeAlgorithmRun(fixture("completed"), { somaHome });
      if (cachedIndex !== "missing") {
        await fs.mkdir(join(somaHome, "memory/STATE"), { recursive: true });
        await fs.writeFile(join(somaHome, "memory/STATE/algorithm-work-index.json"),
          cachedIndex === "legacy" ? JSON.stringify({ runs: [] }) : "{broken json", "utf8");
      }
      const result = await runSomaLifecycleSessionEnd({ somaHome, timestamp });
      expect(result.files).toContain(join(somaHome, "memory/LEARNING/ALGORITHM/completed.md"));
      const index = JSON.parse(await fs.readFile(join(somaHome, "memory/STATE/algorithm-work-index.json"), "utf8"));
      expect(index.runs).toEqual(await listAlgorithmRunSummaries({ somaHome }));
    } finally {
      await fs.rm(somaHome, { recursive: true, force: true });
    }
  });
}

test("session-end reports learning-directory errors and retries uncaptured learning", async () => {
  const somaHome = await fs.mkdtemp(join(tmpdir(), "soma-session-end-capture-error-"));
  const learningDir = join(somaHome, "memory/LEARNING/ALGORITHM");
  try {
    await writeAlgorithmRun(fixture("uncaptured"), { somaHome });
    await fs.mkdir(join(somaHome, "memory/LEARNING"), { recursive: true });
    await fs.writeFile(learningDir, "not a directory", "utf8");
    await expect(runSomaLifecycleSessionEnd({ somaHome, timestamp })).rejects.toMatchObject({ code: "ENOTDIR" });
    await fs.rm(learningDir);
    const result = await runSomaLifecycleSessionEnd({ somaHome, timestamp });
    expect(result.files).toContain(join(learningDir, "uncaptured.md"));
  } finally {
    await fs.rm(somaHome, { recursive: true, force: true });
  }
});

for (const historySize of [8, 256]) {
  test(`session-end reads bounded run bodies after ${historySize} captured runs`, async () => {
    const somaHome = await fs.mkdtemp(join(tmpdir(), "soma-session-end-scaling-"));
    const runsDir = join(somaHome, "memory/WORK/algorithm-runs");
    try {
      await Promise.all(Array.from({ length: historySize }, (_, index) =>
        writeAlgorithmRun(fixture(`history-${index}`), { somaHome }),
      ));
      // Runs written just before a scan are read again, so let the history age.
      await Bun.sleep(50);
      await runSomaLifecycleSessionEnd({ somaHome, timestamp });
      await writeAlgorithmRun(fixture("new-run"), { somaHome });

      const reads = spyOn(fs, "readFile");
      try {
        const result = await runSomaLifecycleSessionEnd({ somaHome, timestamp });
        const runReads = reads.mock.calls.map(([path]) => path).filter((path) =>
          typeof path === "string" && path.startsWith(`${runsDir}${sep}`),
        );
        expect(result.files).toContain(join(somaHome, "memory/LEARNING/ALGORITHM/new-run.md"));
        expect(runReads.length).toBeLessThanOrEqual(2);
        expect(new Set(runReads)).toEqual(new Set([join(runsDir, "new-run.json")]));
      } finally {
        reads.mockRestore();
      }
      const index = JSON.parse(await fs.readFile(join(somaHome, "memory/STATE/algorithm-work-index.json"), "utf8"));
      expect(index.runs).toEqual(await listAlgorithmRunSummaries({ somaHome }));
    } finally {
      await fs.rm(somaHome, { recursive: true, force: true });
    }
  });
}

test("session-end preserves symlinked captures without reading their contents and recaptures dangling links", async () => {
  const somaHome = await fs.mkdtemp(join(tmpdir(), "soma-session-end-capture-link-"));
  const learningDir = join(somaHome, "memory/LEARNING/ALGORITHM");
  try {
    await writeAlgorithmRun(fixture("linked"), { somaHome });
    await writeAlgorithmRun(fixture("dangling"), { somaHome });
    await fs.mkdir(learningDir, { recursive: true });
    const existingTarget = join(somaHome, "existing-learning.md");
    const missingTarget = join(somaHome, "missing-learning.md");
    await fs.writeFile(existingTarget, "Original captured learning\n", "utf8");
    await fs.symlink(existingTarget, join(learningDir, "linked.md"));
    await fs.symlink(missingTarget, join(learningDir, "dangling.md"));
    const reads = spyOn(fs, "readFile");
    let result;
    try {
      result = await runSomaLifecycleSessionEnd({ somaHome, timestamp });
      const captureReads = reads.mock.calls.map(([path]) => path).filter((path) =>
        typeof path === "string" && path.startsWith(`${learningDir}${sep}`),
      );
      expect(captureReads).toEqual([]);
    } finally {
      reads.mockRestore();
    }
    expect(result.files).not.toContain(join(learningDir, "linked.md"));
    expect(await fs.readFile(existingTarget, "utf8")).toBe("Original captured learning\n");
    expect(result.files).toContain(join(learningDir, "dangling.md"));
    expect(await fs.readFile(missingTarget, "utf8")).toContain("Lesson from dangling");
  } finally {
    await fs.rm(somaHome, { recursive: true, force: true });
  }
});

test("session-end reconciles restored run phases with preserved old mtimes", async () => {
  const somaHome = await fs.mkdtemp(join(tmpdir(), "soma-session-end-restored-"));
  const runsDir = join(somaHome, "memory/WORK/algorithm-runs");
  const learningDir = join(somaHome, "memory/LEARNING/ALGORITHM");
  try {
    await writeAlgorithmRun(fixture("unchanged"), { somaHome });
    await writeAlgorithmRun(fixture("restored-complete", false), { somaHome });
    await writeAlgorithmRun(fixture("restored-active"), { somaHome });
    await Bun.sleep(10);
    await runSomaLifecycleSessionEnd({ somaHome, timestamp });

    const oldTime = new Date("2020-01-01T00:00:00.000Z");
    for (const [id, complete] of [["restored-complete", true], ["restored-active", false]] as const) {
      const path = join(runsDir, `${id}.json`);
      await writeAlgorithmRun(fixture(id, complete), { somaHome });
      await fs.utimes(path, oldTime, oldTime);
    }

    const result = await runSomaLifecycleSessionEnd({ somaHome, timestamp });
    expect(result.files).toContain(join(learningDir, "restored-complete.md"));
    expect(await fs.readFile(join(learningDir, "restored-complete.md"), "utf8")).toContain("Lesson from restored-complete");
    const index = JSON.parse(await fs.readFile(join(somaHome, "memory/STATE/algorithm-work-index.json"), "utf8"));
    expect(index.runs).toEqual(await listAlgorithmRunSummaries({ somaHome }));
    expect(index.runs.find((run: { id: string }) => run.id === "restored-active").phase).toBe("observe");
  } finally {
    await fs.rm(somaHome, { recursive: true, force: true });
  }
});
