import { mkdtemp, mkdir, rm, writeFile, readFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, spyOn, test } from "bun:test";
import { promoteAlgorithmRunMemory } from "../src/flows/lifecycle/memory-promotion";
import { syncAlgorithmRunFromVsa, formatSyncResult } from "../src/flows/lifecycle/algorithm-vsa-sync";
import { readAlgorithmRunById, writeAlgorithmRun } from "../src/algorithm/algorithm-store";
import { syncBridgedPlanStep } from "../src/algorithm/algorithm";
import { getCriteria } from "../src/vsa/vsa-accessors";
import { getRunPhase } from "../src/algorithm/algorithm-lifecycle";

async function withSomaHome<T>(fn: (somaHome: string, dir: string) => Promise<T>): Promise<T> {
  const dir = await mkdtemp(join(tmpdir(), "soma-vsa-sync-"));
  const somaHome = join(dir, ".soma");
  try {
    return await fn(somaHome, dir);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
}

async function writeVsaFile(dir: string, slug: string, markdown: string): Promise<string> {
  const vsaDir = join(dir, "work", slug);
  await mkdir(vsaDir, { recursive: true });
  const path = join(vsaDir, "VSA.md");
  await writeFile(path, markdown, "utf8");
  return path;
}

function vsaMarkdown(input: {
  slug: string;
  phase: string;
  progress?: string;
  effort?: string;
  goal: string;
  criteria: { id: string; text: string; done?: boolean }[];
  decisions?: string[];
}): string {
  const criteriaLines = input.criteria
    .map((c) => `- [${c.done ? "x" : " "}] ${c.id}: ${c.text}`)
    .join("\n");
  const decisions = input.decisions ?? [];
  const decisionBlock =
    decisions.length > 0 ? `\n\n## Decisions\n\n${decisions.map((d) => `- ${d}`).join("\n")}` : "";
  return `---
task: ${input.goal}
slug: ${input.slug}
effort: ${input.effort ?? "E2"}
phase: ${input.phase}
progress: ${input.progress ?? `0/${input.criteria.length}`}
mode: ALGORITHM
started: 2026-05-29
updated: 2026-05-29
---

## Goal

${input.goal}

## Criteria

${criteriaLines}${decisionBlock}
`;
}

test("sync mutations track substrate sessions and attribute reconstructed verification", async () => {
  await withSomaHome(async (somaHome, dir) => {
    const input = {
      slug: "session-sync",
      phase: "observe",
      goal: "Track sync sessions",
      criteria: [{ id: "C3", text: "Keep verification provenance", done: false }],
    };
    const vsaPath = await writeVsaFile(dir, input.slug, vsaMarkdown(input));
    const options = { vsaPath, somaHome, substrate: "claude-code" as const, timestamp: "2026-10-14T10:00:00.000Z" };
    const first = await syncAlgorithmRunFromVsa({ ...options, env: { CLAUDE_CODE_SESSION_ID: "S1" } });
    expect(first.created).toBe(true);
    if (first.runId === null) throw new Error("Expected a sync run");
    expect((await readAlgorithmRunById(first.runId, { somaHome })).run.sessionIds).toEqual(["S1"]);
    // An unchanged sync is a read, so a later session must not be added yet.
    const unchanged = await syncAlgorithmRunFromVsa({ ...options, env: { CLAUDE_CODE_SESSION_ID: "S2" } });
    expect(unchanged.noop).toBe(true);
    expect((await readAlgorithmRunById(first.runId, { somaHome })).run.sessionIds).toEqual(["S1"]);
    await writeFile(vsaPath, vsaMarkdown({ ...input, criteria: [{ ...input.criteria[0], done: true }] }));
    await syncAlgorithmRunFromVsa({ ...options, env: { CLAUDE_CODE_SESSION_ID: "S2" } });
    const { run } = await readAlgorithmRunById(first.runId, { somaHome });
    expect(run.sessionIds).toEqual(["S1", "S2"]);
    expect(run.verification.at(-1)).toMatchObject({ criterionId: "C3", outcome: "passed", sessionId: "S2" });
    await syncAlgorithmRunFromVsa({ ...options, env: {} });
    expect((await readAlgorithmRunById(first.runId, { somaHome })).run.sessionIds).toEqual(["S1", "S2"]);
  });
});

test("creates a soma run from an VSA, keyed by slug, mapping goal + criteria", async () => {
  await withSomaHome(async (somaHome, dir) => {
    const vsaPath = await writeVsaFile(
      dir,
      "demo-create",
      vsaMarkdown({
        slug: "demo-create",
        phase: "think",
        goal: "Ship the cross-substrate demo",
        criteria: [
          { id: "ISC-1", text: "first criterion" },
          { id: "ISC-2", text: "second criterion" },
        ],
      }),
    );

    const result = await syncAlgorithmRunFromVsa({
      vsaPath,
      substrate: "claude-code",
      somaHome,
      timestamp: "2026-06-02T10:00:00.000Z",
    });

    expect(result.created).toBe(true);
    expect(result.slug).toBe("2026-06-02-demo-create");
    expect(result.runId).toBeTruthy();
    expect(result.criteriaTotal).toBe(2);

    const { run } = await readAlgorithmRunById(result.runId!, { somaHome });
    expect(run.substrate).toBe("claude-code");
    expect(run.provenance.map((entry) => [entry.operation, entry.substrate])).toEqual([
      ["run.created", "claude-code"],
      // sync satisfies the OBSERVE current-state floor by reconstructing the probe
      // declared by the VSA's advanced phase.
      ["observation.record", "claude-code"],
      ["phase.advance", "claude-code"],
    ]);
    const criteria = getCriteria(run.vsa);
    expect(criteria.map((c) => c.id)).toEqual(["ISC-1", "ISC-2"]);
    // Advanced forward to match VSA phase `think`.
    expect(getRunPhase(run)).toBe("think");
  });
});

test("normalizes bare OBSERVE VSA slugs through dated Algorithm run ids", async () => {
  await withSomaHome(async (somaHome, dir) => {
    const vsaPath = await writeVsaFile(
      dir,
      "switch-phish-to-learn",
      vsaMarkdown({
        slug: "switch-phish-to-learn",
        phase: "observe",
        goal: "Learn from the phishing switch",
        criteria: [{ id: "ISC-1", text: "the run id is date-prefixed" }],
      }),
    );

    const result = await syncAlgorithmRunFromVsa({
      vsaPath,
      substrate: "claude-code",
      somaHome,
      timestamp: "2026-06-02T11:30:00.000Z",
    });

    expect(result.created).toBe(true);
    expect(result.slug).toBe("2026-06-02-switch-phish-to-learn");
    expect(result.runId).toBe("2026-06-02-switch-phish-to-learn");

    const { run } = await readAlgorithmRunById(result.runId!, { somaHome });
    expect(run.id).toBe("2026-06-02-switch-phish-to-learn");
    expect(run.vsa.slug).toBe("2026-06-02-switch-phish-to-learn");

    const rewritten = await readFile(vsaPath, "utf8");
    expect(rewritten).toContain("slug: 2026-06-02-switch-phish-to-learn");
  });
});

test("resumes a normalized bare VSA when edited on a later date", async () => {
  await withSomaHome(async (somaHome, dir) => {
    const vsaPath = await writeVsaFile(
      dir,
      "long-lived-bare",
      vsaMarkdown({
        slug: "long-lived-bare",
        phase: "observe",
        goal: "Keep one run across edits",
        criteria: [{ id: "ISC-1", text: "the run remains stable" }],
      }),
    );

    const first = await syncAlgorithmRunFromVsa({
      vsaPath,
      substrate: "claude-code",
      somaHome,
      timestamp: "2026-06-02T11:30:00.000Z",
    });
    const second = await syncAlgorithmRunFromVsa({
      vsaPath,
      substrate: "claude-code",
      somaHome,
      timestamp: "2026-06-03T11:30:00.000Z",
    });

    expect(first.created).toBe(true);
    expect(second.created).toBe(false);
    expect(second.runId).toBe("2026-06-02-long-lived-bare");
  });
});

test("keeps already dated OBSERVE VSA slugs stable on sync", async () => {
  await withSomaHome(async (somaHome, dir) => {
    const vsaPath = await writeVsaFile(
      dir,
      "2026-06-02-already-dated",
      vsaMarkdown({
        slug: "2026-06-02-already-dated",
        phase: "observe",
        goal: "Do not double-prefix",
        criteria: [{ id: "ISC-1", text: "the run id is stable" }],
      }),
    );

    const result = await syncAlgorithmRunFromVsa({
      vsaPath,
      substrate: "claude-code",
      somaHome,
      timestamp: "2026-06-03T11:30:00.000Z",
    });

    expect(result.created).toBe(true);
    expect(result.runId).toBe("2026-06-02-already-dated");
  });
});

test("resumes the existing run on a second sync of the same slug (no duplicate run)", async () => {
  await withSomaHome(async (somaHome, dir) => {
    const vsaPath = await writeVsaFile(
      dir,
      "demo-resume",
      vsaMarkdown({
        slug: "demo-resume",
        phase: "think",
        goal: "Resume goal",
        criteria: [{ id: "ISC-1", text: "c1" }],
      }),
    );

    const first = await syncAlgorithmRunFromVsa({ vsaPath, substrate: "claude-code", somaHome });
    expect(first.created).toBe(true);

    const second = await syncAlgorithmRunFromVsa({ vsaPath, substrate: "claude-code", somaHome });
    expect(second.created).toBe(false);
    expect(second.runId).toBe(first.runId);
  });
});

test("corrupt run index starts fresh and emits bounded debug output", async () => {
  await withSomaHome(async (somaHome, dir) => {
    const vsaPath = await writeVsaFile(
      dir,
      "demo-corrupt-index",
      vsaMarkdown({
        slug: "demo-corrupt-index",
        phase: "think",
        goal: "Recover from corrupt index",
        criteria: [{ id: "ISC-1", text: "c1" }],
      }),
    );
    const stateDir = join(somaHome, "memory", "STATE");
    await mkdir(stateDir, { recursive: true });
    await writeFile(join(stateDir, "vsa-run-index.json"), "{not json", "utf8");

    let stderr = "";
    const stderrSpy = spyOn(process.stderr, "write").mockImplementation((chunk: string | Uint8Array) => {
      stderr += typeof chunk === "string" ? chunk : chunk.toString();
      return true;
    });
    try {
      const result = await syncAlgorithmRunFromVsa({
        vsaPath,
        substrate: "claude-code",
        somaHome,
        timestamp: "2026-06-02T10:00:00.000Z",
      });
      expect(result.created).toBe(true);
      expect(result.slug).toBe("2026-06-02-demo-corrupt-index");
    } finally {
      stderrSpy.mockRestore();
    }

    expect(stderr).toContain("sync-from-isa");
    expect(stderr).toContain("ignored malformed vsa-run-index.json");
    expect(stderr.length).toBeLessThan(512);
  });
});

test("advances the run forward across the build->execute gate, recording a synthetic change", async () => {
  await withSomaHome(async (somaHome, dir) => {
    const vsaPath = await writeVsaFile(
      dir,
      "demo-execute",
      vsaMarkdown({
        slug: "demo-execute",
        phase: "execute",
        goal: "Reach execute",
        criteria: [{ id: "ISC-1", text: "c1" }],
      }),
    );

    const result = await syncAlgorithmRunFromVsa({ vsaPath, substrate: "claude-code", somaHome });
    expect(result.phase).toBe("execute");

    const { run } = await readAlgorithmRunById(result.runId!, { somaHome });
    expect(getRunPhase(run)).toBe("execute");
    // A synthetic build change was recorded to satisfy the gate.
    expect(run.changelog.length).toBeGreaterThan(0);
  });
});

test("reconciles checked VSA criteria [x] into passed run criteria", async () => {
  await withSomaHome(async (somaHome, dir) => {
    const vsaPath = await writeVsaFile(
      dir,
      "demo-reconcile",
      vsaMarkdown({
        slug: "demo-reconcile",
        phase: "verify",
        goal: "Reconcile criteria",
        criteria: [
          { id: "ISC-1", text: "first", done: true },
          { id: "ISC-2", text: "second", done: false },
        ],
      }),
    );

    const result = await syncAlgorithmRunFromVsa({ vsaPath, substrate: "claude-code", somaHome });
    expect(result.criteriaPassed).toBe(1);
    expect(result.criteriaTotal).toBe(2);

    const { run } = await readAlgorithmRunById(result.runId!, { somaHome });
    const criteria = getCriteria(run.vsa);
    expect(criteria.find((c) => c.id === "ISC-1")?.status).toBe("passed");
    expect(criteria.find((c) => c.id === "ISC-2")?.status).toBe("open");
  });
});

test("reconciles frontmatter progress when VSA checkboxes remain unticked", async () => {
  await withSomaHome(async (somaHome, dir) => {
    const vsaPath = await writeVsaFile(
      dir,
      "demo-frontmatter-progress",
      vsaMarkdown({
        slug: "demo-frontmatter-progress",
        phase: "learn",
        progress: "3/3",
        goal: "Honor frontmatter completion",
        criteria: [
          { id: "ISC-1", text: "first", done: false },
          { id: "ISC-2", text: "second", done: false },
          { id: "ISC-3", text: "third", done: false },
        ],
      }),
    );

    const result = await syncAlgorithmRunFromVsa({ vsaPath, substrate: "claude-code", somaHome });
    expect(result.criteriaPassed).toBe(3);
    expect(result.criteriaTotal).toBe(3);
    // Passes fabricated from a frontmatter progress counter are specification-grade
    // only, so the LEARN integrity gate caps the run at VERIFY despite the VSA
    // frontmatter claiming `learn`. Reconciliation still marks the criteria passed.
    expect(result.phase).toBe("verify");

    const { run } = await readAlgorithmRunById(result.runId!, { somaHome });
    expect(getCriteria(run.vsa).map((c) => c.status)).toEqual(["passed", "passed", "passed"]);
    expect(getCriteria(run.vsa).every((c) => c.evidenceKind === "specified")).toBe(true);
    expect(run.verification.map((entry) => entry.text)).toContain(
      "ISC-1: passed. synced from VSA progress: Honor frontmatter completion",
    );
  });
});

test("frontmatter progress never reopens checked VSA criteria", async () => {
  await withSomaHome(async (somaHome, dir) => {
    const vsaPath = await writeVsaFile(
      dir,
      "demo-frontmatter-lower",
      vsaMarkdown({
        slug: "demo-frontmatter-lower",
        phase: "verify",
        progress: "1/3",
        goal: "Prefer stronger checkbox signal",
        criteria: [
          { id: "ISC-1", text: "first", done: true },
          { id: "ISC-2", text: "second", done: true },
          { id: "ISC-3", text: "third", done: false },
        ],
      }),
    );

    const result = await syncAlgorithmRunFromVsa({ vsaPath, substrate: "claude-code", somaHome });
    expect(result.criteriaPassed).toBe(2);

    const { run } = await readAlgorithmRunById(result.runId!, { somaHome });
    expect(getCriteria(run.vsa).map((c) => c.status)).toEqual(["passed", "passed", "open"]);
  });
});

test("idempotent re-run with an unchanged VSA is a no-op (no extra changelog/verification)", async () => {
  await withSomaHome(async (somaHome, dir) => {
    const vsaPath = await writeVsaFile(
      dir,
      "demo-idempotent",
      vsaMarkdown({
        slug: "demo-idempotent",
        phase: "execute",
        goal: "Idempotent goal",
        criteria: [
          { id: "ISC-1", text: "first", done: true },
          { id: "ISC-2", text: "second", done: false },
        ],
      }),
    );

    const first = await syncAlgorithmRunFromVsa({ vsaPath, substrate: "claude-code", somaHome });
    const { run: runAfterFirst } = await readAlgorithmRunById(first.runId!, { somaHome });

    const second = await syncAlgorithmRunFromVsa({ vsaPath, substrate: "claude-code", somaHome });
    expect(second.noop).toBe(true);
    const { run: runAfterSecond } = await readAlgorithmRunById(second.runId!, { somaHome });

    expect(runAfterSecond.changelog.length).toBe(runAfterFirst.changelog.length);
    expect(runAfterSecond.verification.length).toBe(runAfterFirst.verification.length);
    expect(getRunPhase(runAfterSecond)).toBe(getRunPhase(runAfterFirst));
  });
});

test("never advances the run backward when VSA phase is behind the run phase", async () => {
  await withSomaHome(async (somaHome, dir) => {
    const vsaPath = await writeVsaFile(
      dir,
      "demo-noback",
      vsaMarkdown({
        slug: "demo-noback",
        phase: "execute",
        goal: "No backward",
        criteria: [{ id: "ISC-1", text: "c1" }],
      }),
    );
    const first = await syncAlgorithmRunFromVsa({ vsaPath, substrate: "claude-code", somaHome });
    expect(first.phase).toBe("execute");

    // Now rewrite the VSA with an earlier phase.
    await writeFile(
      vsaPath,
      vsaMarkdown({
        slug: "demo-noback",
        phase: "think",
        goal: "No backward",
        criteria: [{ id: "ISC-1", text: "c1" }],
      }),
      "utf8",
    );
    const second = await syncAlgorithmRunFromVsa({ vsaPath, substrate: "claude-code", somaHome });
    expect(second.phase).toBe("execute");
  });
});

test("malformed / non-VSA path is a no-op and never throws", async () => {
  await withSomaHome(async (somaHome, dir) => {
    const garbage = join(dir, "not-an-isa.md");
    await writeFile(garbage, "this is not frontmatter at all\njust text\n", "utf8");

    const result = await syncAlgorithmRunFromVsa({ vsaPath: garbage, substrate: "claude-code", somaHome });
    expect(result.noop).toBe(true);
    expect(result.created).toBe(false);
  });
});

test("missing path is a no-op and never throws", async () => {
  await withSomaHome(async (somaHome, dir) => {
    const missing = join(dir, "does-not-exist.md");
    const result = await syncAlgorithmRunFromVsa({ vsaPath: missing, substrate: "claude-code", somaHome });
    expect(result.noop).toBe(true);
    expect(result.created).toBe(false);
  });
});

test("promote-on-complete passes explicit lesson, trigger and evidence through the shared path", async () => {
  await withSomaHome(async (somaHome, dir) => {
    const vsaPath = await writeVsaFile(
      dir,
      "demo-promote",
      vsaMarkdown({
        slug: "demo-promote",
        phase: "learn",
        goal: "Promote goal",
        criteria: [{ id: "ISC-1", text: "only", done: true }],
        decisions: ["2026-05-29 key insight worth keeping"],
      }),
    );

    const result = await syncAlgorithmRunFromVsa({
      vsaPath,
      substrate: "claude-code",
      somaHome,
      promoteOnComplete: true,
      principalAuthority: true,
      lesson: "Schema validation keeps malformed network messages out of domain logic.",
      appliesWhen: "Accepting external input.",
      evidence: ["ISC-1", "parser.test.ts"],
    });

    expect(result.phase).toBe("learn");
    expect(result.promoted).toBe(true);
    expect(result.promotionPath).toBeTruthy();

    const { run } = await readAlgorithmRunById(result.runId!, { somaHome });
    expect(run.learning.length).toBeGreaterThan(0);

    const promoted = await readFile(result.promotionPath!, "utf8");
    expect(promoted).toContain("# Promote goal");
    expect(promoted).toContain("Schema validation keeps malformed network messages out of domain logic.");
    expect(promoted).toContain("## Recall When\n\nAccepting external input.");
    expect(promoted).toContain("- ISC-1\n- parser.test.ts");
    expect(promoted).not.toMatch(/## Source (Goal|Criteria|Decisions|Verification)/);
    expect(promoted).not.toContain("key insight worth keeping");
  });
});

test("sync promote-on-complete refuses without --principal-authority instead of swallowing it", async () => {
  await withSomaHome(async (somaHome, dir) => {
    const vsaPath = await writeVsaFile(
      dir,
      "noauth",
      vsaMarkdown({
        slug: "noauth",
        phase: "learn",
        goal: "Promote goal",
        criteria: [{ id: "ISC-1", text: "only", done: true }],
        decisions: ["2026-05-29 key insight worth keeping"],
      }),
    );
    await expect(
      syncAlgorithmRunFromVsa({ vsaPath, substrate: "claude-code", somaHome, promoteOnComplete: true }),
    ).rejects.toThrow("requires --principal-authority");
  });
});

test("CLI: soma algorithm sync-from-isa wires through and reports a summary", async () => {
  await withSomaHome(async (somaHome, dir) => {
    const { runSomaCli } = await import("../src/cli");
    const vsaPath = await writeVsaFile(
      dir,
      "demo-cli",
      vsaMarkdown({
        slug: "demo-cli",
        phase: "think",
        goal: "CLI goal",
        criteria: [{ id: "ISC-1", text: "c1" }],
      }),
    );
    const text = await runSomaCli([
      "algorithm",
      "sync-from-isa",
      "--isa",
      vsaPath,
      "--substrate",
      "claude-code",
      "--soma-home",
      somaHome,
    ]);
    expect(text).toContain("demo-cli");
    expect(text).toContain("phase: think");
    expect(text).toContain("created");
  });
});

test("CLI: sync refuses lesson options without --promote-on-complete before writing", async () => {
  await withSomaHome(async (somaHome, dir) => {
    const { runSomaCli } = await import("../src/cli");
    const vsaPath = await writeVsaFile(dir, "unused-lesson", vsaMarkdown({
      slug: "unused-lesson", phase: "think", goal: "Refuse unused lesson flags",
      criteria: [{ id: "ISC-1", text: "no sync writes" }],
    }));
    for (const flag of ["--lesson", "--applies-when", "--evidence"]) {
      await expect(runSomaCli([
        "algorithm", "sync-from-isa", "--isa", vsaPath,
        "--soma-home", somaHome, "--substrate", "codex", flag, "Explicit promotion input",
      ])).rejects.toThrow(`${flag} requires --promote-on-complete`);
    }
    expect(await Bun.file(join(somaHome, "memory", "STATE", "vsa-run-index.json")).exists()).toBe(false);
  });
});

test("an open BRIDGED plan step caps the sync at EXECUTE instead of discarding the whole sync", async () => {
  await withSomaHome(async (somaHome, dir) => {
    // Regression (PR #555): the §2.7 sweep leaves a bridged open step `open`, which
    // the VERIFY gate refuses. Unguarded, that throw unwound to the outer
    // failure-isolation catch and no-op'd the ENTIRE sync — silently discarding the
    // criteria reconciliation that had already succeeded. Cap, don't throw.
    const vsaPath = await writeVsaFile(
      dir,
      "bridged-cap",
      vsaMarkdown({
        slug: "bridged-cap",
        phase: "build",
        goal: "A bridged step caps the advance",
        criteria: [{ id: "ISC-1", text: "the sync still reconciles", done: false }],
      }),
    );

    const first = await syncAlgorithmRunFromVsa({
      vsaPath,
      substrate: "claude-code",
      somaHome,
      timestamp: "2026-08-06T10:00:00.000Z",
    });
    expect(first.created).toBe(true);

    // The synthetic BUILD plan step exists; bridge it to an OPEN work-graph node.
    const { run: created } = await readAlgorithmRunById(first.runId!, { somaHome });
    const stepId = created.planSteps[0].id;
    expect(getCriteria(created.vsa).find((c) => c.id === "ISC-1")?.status).toBe("open");
    await writeAlgorithmRun(
      syncBridgedPlanStep(
        created,
        stepId,
        { ref: { id: "501" }, status: "open", blockedBy: [], hasCloseReceipt: false },
        { bind: true },
        "2026-08-06T10:01:00.000Z",
      ),
      { somaHome },
    );

    // Re-sync with ISC-1 now checked and the VSA declaring `verify`: there is real
    // reconciliation work to lose if the advance throws instead of capping.
    const rewritten = await writeVsaFile(
      dir,
      "bridged-cap",
      vsaMarkdown({
        slug: "bridged-cap",
        phase: "verify",
        progress: "1/1",
        goal: "A bridged step caps the advance",
        criteria: [{ id: "ISC-1", text: "the sync still reconciles", done: true }],
      }),
    );

    await syncAlgorithmRunFromVsa({
      vsaPath: rewritten,
      substrate: "claude-code",
      somaHome,
      timestamp: "2026-08-06T10:02:00.000Z",
    });

    const { run } = await readAlgorithmRunById(first.runId!, { somaHome });
    // The sync did NOT no-op: the criterion reconciled to passed.
    expect(getCriteria(run.vsa).find((c) => c.id === "ISC-1")?.status).toBe("passed");
    // …and it stopped at the gate the bridged step blocks, rather than throwing past it.
    expect(getRunPhase(run)).toBe("execute");
    expect(run.planSteps.find((step) => step.id === stepId)?.status).toBe("open");
  });
});

test("sync reports no promotion without a lesson despite learning, then enforces the shared cap", async () => {
  await withSomaHome(async (somaHome, dir) => {
    const vsaPath = await writeVsaFile(dir, "explicit-only", vsaMarkdown({
      slug: "explicit-only", phase: "learn", goal: "Keep lessons bounded",
      criteria: [{ id: "ISC-1", text: "verified", done: true }],
      decisions: ["2026-05-29 Implicit decisions must stay in the run."],
    }));
    const options = { vsaPath, somaHome, substrate: "codex", promoteOnComplete: true, principalAuthority: true } as const;
    const first = await syncAlgorithmRunFromVsa(options);
    expect(first.promoted).toBe(false);
    expect(formatSyncResult(first)).toContain("requires --lesson");
    const { run, path } = await readAlgorithmRunById(first.runId!, { somaHome });
    expect(run.learning.length).toBeGreaterThan(0);
    expect(run.provenance.some((entry) => entry.operation === "memory.promote")).toBe(false);
    expect(await Array.fromAsync(new Bun.Glob("**/PROMOTED/*.md").scan({ cwd: somaHome }))).toEqual([]);
    expect(await Array.fromAsync(new Bun.Glob("**/semantic/*.md").scan({ cwd: somaHome }))).toEqual([]);
    const missingTrigger = await syncAlgorithmRunFromVsa({ ...options, lesson: "Never promote implicit decisions." });
    expect(missingTrigger.promotionReason).toContain("--applies-when");
    const missingEvidence = await syncAlgorithmRunFromVsa({ ...options, lesson: "Never promote implicit decisions.", appliesWhen: "Completing runs." });
    expect(missingEvidence.promotionReason).toContain("--evidence");
    for (const [index, detail] of [
      { title: "Atomic settings", lesson: "Write replacement configuration into a temporary sibling file and rename it only after serialization succeeds, so interrupted updates preserve the last readable version.", appliesWhen: "Persisting settings during concurrent reads.", evidence: ["config.test.ts"] },
      { title: "Subprocess termination", lesson: "The component that starts a child process must also own cancellation cleanup and await termination, so aborted requests release descriptors and cannot leave subprocesses running.", appliesWhen: "Cancelling a request with a child process.", evidence: ["process.test.ts"] },
    ].entries()) {
      await promoteAlgorithmRunMemory({ somaHome, fromRun: run.id, store: index === 0 ? "learning" : "knowledge", principalAuthority: true, ...detail });
    }
    const { runSomaCli } = await import("../src/cli");
    const args = ["algorithm", "sync-from-isa", "--isa", vsaPath, "--soma-home", somaHome, "--substrate", "codex",
      "--promote-on-complete", "--principal-authority", "--lesson",
      "Validate incoming network messages against their schema before passing them into domain logic, so malformed payloads produce useful errors at the boundary that received them.",
      "--applies-when", "Accepting websocket payloads.", "--evidence", "ISC-1", "--evidence", "parser.test.ts"];
    const promoted = await runSomaCli(args);
    expect(promoted).toContain("promoted: ");
    expect(promoted).not.toContain("promoted: no");
    const { run: after } = await readAlgorithmRunById(run.id, { somaHome });
    expect(after.provenance.filter((entry) => entry.operation === "memory.promote")).toHaveLength(3);
    const runBefore = await readFile(path, "utf8");
    const { somaMemoryEventsPath } = await import("../src/events/index");
    const eventsBefore = await readFile(somaMemoryEventsPath(somaHome), "utf8");
    const fourth = await runSomaCli(args);
    expect(fourth).toContain(`Algorithm run ${run.id} has reached the cap of 3`);
    expect(await readFile(path, "utf8")).toBe(runBefore);
    expect(await readFile(somaMemoryEventsPath(somaHome), "utf8")).toBe(eventsBefore);
  });
});
