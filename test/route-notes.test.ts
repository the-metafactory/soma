import { afterEach, describe, expect, test } from "bun:test";
import { createHash } from "node:crypto";
import { mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { runAblation, type AblationOptions, type AblationReport, type VariantSummary, type Worker, type Judge } from "../scripts/ablation";
import { WITHOUT_NOTES, WITH_NOTES, main, routeNoteNamesModel, routeNoteSections, withoutSections, type Ablate, type RouteNoteProposal } from "../scripts/route-notes";

const MODEL = "acme-small-2";

function skill(name: string, routeNotes: string): string {
  return ["---", "name: " + name, "description: Fixture skill. Use when testing.", "---", "", "# " + name, "", "## Ideal result", "", "A short answer.", "", routeNotes, "## Guards", "", "Change no file.", ""].join("\n");
}

const SKILLS: Record<string, string> = {
  helps: skill("helps", "## Route notes (model: Acme Small 2)\n\nNOTE-HELPS: read the config first.\n"),
  idle: skill("idle", "## Route notes (model: acme-small-2)\n\n### Order\n\nNOTE-IDLE: answer in one line.\n"),
  other: skill("other", "## Route notes (model: acme-large-9)\n\nNOTE-OTHER: think twice.\n"),
  broken: skill("broken", "## Route notes (model: acme-small-2)\n\nNOTE-BROKEN: crash the run.\n"),
  thrown: skill("thrown", "## Route notes (model: acme-small-2)\n\nNOTE-THROWN: refuse the run.\n"),
  unstored: skill("unstored", "## Route notes (model: acme-small-2)\n\nNOTE-UNSTORED: no ablation on file.\n"),
  plain: skill("plain", ""),
};

const dirs: string[] = [];
afterEach(() => {
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

function fixture(): { root: string; skills: string; store: string; out: string } {
  const root = mkdtempSync(join(tmpdir(), "route-notes-"));
  dirs.push(root);
  const skills = join(root, "skills");
  const store = join(root, "store");
  for (const [name, text] of Object.entries(SKILLS)) {
    mkdirSync(join(skills, name), { recursive: true });
    writeFileSync(join(skills, name, "SKILL.md"), text);
    if (name === "unstored") continue;
    mkdirSync(join(store, name), { recursive: true });
    writeFileSync(join(store, name, "tasks.json"), JSON.stringify({ tasks: [{ id: "one", prompt: "Where is the port set?", files: { "app.js": "listen(8080)\n" } }] }));
    writeFileSync(join(store, name, "rubric.json"), JSON.stringify({ confirmed_by: "fixture", criteria: [{ id: "C1", text: "Names app.js" }] }));
  }
  return { root, skills, store, out: join(root, "out") };
}

function treeHash(dir: string): string {
  const hash = createHash("sha256");
  const visit = (path: string): void => {
    for (const entry of readdirSync(path).sort()) {
      const child = join(path, entry);
      if (statSync(child).isDirectory()) visit(child);
      else hash.update(child).update(readFileSync(child));
    }
  };
  visit(dir);
  return hash.digest("hex");
}

function summary(label: string, score: number | null, reasons: string[] = []): VariantSummary {
  return {
    label, source: null, sha256: null, status: score === null ? "could-not-run" : "scored", reasons, task_count: 1, run_count: 1,
    mean_score: score, min_score: score, max_score: score, stddev_score: score === null ? null : 0, side_effect_count: 0, worker_tokens: 0, judge_tokens: 0, wall_ms: 0, cost_usd: 0,
  };
}

/** Scores a variant 1 unless it is the helps skill without its note; NOTE-BROKEN fails the run and NOTE-THROWN throws. */
function stubAblate(): Ablate & { calls: AblationOptions[] } {
  const calls: AblationOptions[] = [];
  const ablate = (options: AblationOptions): Promise<AblationReport> => {
    calls.push(options);
    const withText = readFileSync(options.variants[0].split("=")[1], "utf8");
    const withoutText = readFileSync(options.variants[1].split("=")[1], "utf8");
    if (withText.includes("NOTE-THROWN")) return Promise.reject(new Error("worker binary missing"));
    mkdirSync(options.out, { recursive: true });
    const score = (text: string): number => (withText.includes("NOTE-HELPS") && !text.includes("NOTE-HELPS") ? 0.5 : 1);
    const variants = withText.includes("NOTE-BROKEN")
      ? [summary(WITH_NOTES, 1), summary(WITHOUT_NOTES, null, ["one #1: worker exited 1"])]
      : [summary(WITH_NOTES, score(withText)), summary(WITHOUT_NOTES, score(withoutText))];
    return Promise.resolve({ variants } as AblationReport);
  };
  return Object.assign(ablate, { calls });
}

function args(paths: { skills: string; store: string; out: string }, model = MODEL): string[] {
  return ["--skills", paths.skills, "--store", paths.store, "--model", model, "--judge-model", "acme-judge", "--out", paths.out];
}

async function run(ablate: Ablate = stubAblate()): Promise<{ code: number; proposal: RouteNoteProposal; markdown: string; paths: ReturnType<typeof fixture> }> {
  const paths = fixture();
  const code = await main(args(paths), ablate);
  const proposal = JSON.parse(readFileSync(join(paths.out, "proposal.json"), "utf8")) as RouteNoteProposal;
  return { code, proposal, markdown: readFileSync(join(paths.out, "proposal.md"), "utf8"), paths };
}

function statusOf(proposal: RouteNoteProposal, name: string): string | undefined {
  return proposal.skills.find((verdict) => verdict.skill === name)?.status;
}

describe("route-note review job", () => {
  test("a skill whose route notes do not change the score on the named model is listed as deletable", async () => {
    const { proposal, markdown } = await run();
    expect(statusOf(proposal, "idle")).toBe("deletable");
    const deletable = markdown.slice(markdown.indexOf("## Candidates for deletion"), markdown.indexOf("## Still help"));
    expect(deletable).toContain("| idle |");
    expect(deletable).not.toContain("| helps |");
  });

  test("a skill whose route notes still help is not listed as deletable", async () => {
    const { proposal, markdown } = await run();
    expect(statusOf(proposal, "helps")).toBe("still-helps");
    const kept = markdown.slice(markdown.indexOf("## Still help"), markdown.indexOf("## Could not run"));
    expect(kept).toContain("| helps |");
  });

  test("a route note for another model is skipped and never ablated", async () => {
    const ablate = stubAblate();
    const { proposal } = await run(ablate);
    expect(statusOf(proposal, "other")).toBe("skipped");
    expect(ablate.calls.some((call) => call.tasksPath.includes(join("store", "other")))).toBe(false);
    expect(statusOf(proposal, "plain")).toBeUndefined();
  });

  test("a failed ablation lists the skill as could-not-run, never as deletable", async () => {
    const { code, proposal, markdown } = await run();
    for (const name of ["broken", "thrown", "unstored"]) expect(statusOf(proposal, name)).toBe("could-not-run");
    const blocked = markdown.slice(markdown.indexOf("## Could not run"), markdown.indexOf("## Skipped"));
    expect(blocked).toContain("broken");
    expect(blocked).toContain("worker binary missing");
    expect(blocked).toContain("no stored ablation file");
    expect(code).toBe(1);
  });

  test("a run changes no skill file", async () => {
    const paths = fixture();
    const before = treeHash(paths.skills);
    await main(args(paths), stubAblate());
    expect(treeHash(paths.skills)).toBe(before);
  });

  test("the variant without notes drops only the named model's section, subsections included", async () => {
    const ablate = stubAblate();
    await run(ablate);
    const call = ablate.calls.find((options) => options.tasksPath.includes(join("store", "idle")));
    const without = readFileSync(call?.variants[1].split("=")[1] ?? "", "utf8");
    expect(without).not.toContain("NOTE-IDLE");
    expect(without).not.toContain("### Order");
    expect(without).toContain("## Guards");
    expect(without).toContain("## Ideal result");
  });

  test("the job runs through the real ablation runner with a stub worker and judge", async () => {
    const paths = fixture();
    const worker: Worker = {
      name: "stub",
      run: () => Promise.resolve({ exitCode: 0, stderr: "", timedOut: false, stdout: JSON.stringify({ type: "result", is_error: false, result: "app.js" }) + "\n" }),
    };
    const judge: Judge = {
      name: "stub",
      run: () => Promise.resolve({ exitCode: 0, stderr: "", timedOut: false, stdout: JSON.stringify({ result: JSON.stringify({ criteria: [{ id: "C1", met: true, note: "named" }] }) }) }),
    };
    const code = await main(args({ ...paths, skills: join(paths.skills, "idle") }), (options) => runAblation(options, { worker, judge }));
    expect(code).toBe(0);
    const proposal = JSON.parse(readFileSync(join(paths.out, "proposal.json"), "utf8")) as RouteNoteProposal;
    expect(proposal.skills.map((verdict) => [verdict.skill, verdict.status])).toEqual([["idle", "deletable"]]);
  });

  test("the job refuses a judge on the reviewed model and an existing output directory", async () => {
    const paths = fixture();
    expect(await main(["--skills", paths.skills, "--store", paths.store, "--model", MODEL, "--judge-model", MODEL, "--out", paths.out], stubAblate())).toBe(2);
    mkdirSync(paths.out);
    expect(await main(args(paths), stubAblate())).toBe(2);
    expect(await main(["--skills", paths.skills, "--store", paths.store], stubAblate())).toBe(2);
  });
});

describe("route-note sections", () => {
  test("a heading names its models; a fenced heading is not a section", () => {
    const text = "# s\n\n## Route notes (model: Sonnet 5.5, qwen3-coder)\n\nstep\n\n```md\n## Route notes (model: x)\n```\n\n## Tools\n";
    const sections = routeNoteSections(text);
    expect(sections.map((section) => section.models)).toEqual([["Sonnet 5.5", "qwen3-coder"]]);
    expect(withoutSections(text, sections)).toBe("# s\n\n## Tools\n");
  });

  test("a bare Route notes heading names no model; other text after Route notes opens no section", () => {
    const text = "# s\n\n## Route notes\n\nany model\n\n## Route notes for Spark\n\nnot a section\n\n## Known route\n\nnot a section\n";
    expect(routeNoteSections(text).map((section) => [section.heading, section.models])).toEqual([["Route notes", []]]);
  });

  test("a model name matches the run's model id by its versioned suffix only", () => {
    expect(routeNoteNamesModel("Sonnet 5.5", "claude-sonnet-5-5")).toBe(true);
    expect(routeNoteNamesModel("claude-sonnet-5-5", "claude-sonnet-5-5")).toBe(true);
    expect(routeNoteNamesModel("sonnet", "claude-sonnet-5-5")).toBe(false);
    expect(routeNoteNamesModel("Sonnet 5.5", "claude-opus-5-5")).toBe(false);
  });
});
