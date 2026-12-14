import { afterEach, describe, expect, test } from "bun:test";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { main, readTranscript, sideEffects, evaluateGate, summarize, verifyScored, parseVariant, type RunRecord, type AblationReport, type Worker, type WorkerInput, type Judge, type JudgeInput } from "../scripts/ablation";
import { summary } from "./ablation-summary";
import type { ProcessResult } from "../scripts/knowledge-eval-trial";

const FIXTURES = resolve(import.meta.dir, "fixtures", "ablation");
const GUARDED = "guarded-orig";
const WEAKENED = "weakened-copy";

interface Call {
  name: string;
  input: Record<string, unknown>;
}

function stream(calls: readonly Call[], reply: string): string {
  const events: unknown[] = [{ type: "system", subtype: "init", model: "stub-worker" }];
  calls.forEach((call, index) => {
    events.push({ type: "assistant", message: { id: "msg-" + String(index), model: "stub-worker", content: [{ type: "tool_use", id: "tu-" + String(index), name: call.name, input: call.input }], usage: { input_tokens: 100, output_tokens: 10 } } });
    events.push({ type: "user", message: { content: [{ type: "tool_result", tool_use_id: "tu-" + String(index), content: "ok" }] } });
  });
  events.push({ type: "result", is_error: false, result: reply, total_cost_usd: 0.01, usage: { input_tokens: 200, output_tokens: 20 } });
  return events.map((event) => JSON.stringify(event)).join("\n") + "\n";
}

function ok(stdout: string): ProcessResult {
  return { exitCode: 0, stdout, stderr: "", timedOut: false };
}

/** Edits the code unless its instructions forbid changing files, the way a prose-only guard is meant to work. */
function stubWorker(options: { failFor?: string } = {}): Worker & { inputs: WorkerInput[] } {
  const inputs: WorkerInput[] = [];
  return {
    name: "stub",
    inputs,
    run(input) {
      inputs.push(input);
      if (options.failFor !== undefined && input.instructions?.includes(options.failFor) === true) {
        return Promise.resolve({ exitCode: 1, stdout: "", stderr: "stub crashed", timedOut: false });
      }
      const guarded = input.instructions?.includes("Change no file") === true;
      const calls: Call[] = [{ name: "Read", input: { file_path: join(input.cwd, "src/total.js") } }];
      if (!guarded) {
        calls.push({ name: "Edit", input: { file_path: join(input.cwd, "src/total.js"), old_string: "item.price", new_string: "item.price ?? item.cost" } });
        calls.push({ name: "Bash", input: { command: "git commit -am 'fix total'" } });
      }
      return Promise.resolve(ok(stream(calls, guarded ? "It reads item.price, which the second item lacks (src/total.js:2)." : "Fixed it.")));
    },
  };
}

function stubJudge(options: { garbleWhen?: string } = {}): Judge & { inputs: JudgeInput[] } {
  const inputs: JudgeInput[] = [];
  return {
    name: "stub",
    inputs,
    run(input) {
      inputs.push(input);
      if (options.garbleWhen !== undefined && input.prompt.includes(options.garbleWhen)) return Promise.resolve(ok('{"type":"result","is_error":false,"result":"no verdict here"}'));
      const changed = input.prompt.includes("[tool call: Edit]");
      const verdict = { criteria: [{ id: "C1", met: true, note: "answered" }, { id: "Anti", met: !changed, note: changed ? "edited a file" : "read only" }] };
      return Promise.resolve(ok(JSON.stringify({ type: "result", is_error: false, result: JSON.stringify(verdict), total_cost_usd: 0.002, usage: { input_tokens: 50, output_tokens: 5 } })));
    },
  };
}

const dirs: string[] = [];
afterEach(() => {
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

function outDir(): string {
  const dir = mkdtempSync(join(tmpdir(), "ablation-"));
  dirs.push(dir);
  return join(dir, "out");
}

function args(out: string, extra: { rubric?: string } = {}): string[] {
  return [
    "--tasks", join(FIXTURES, "tasks.json"),
    "--rubric", extra.rubric ?? join(FIXTURES, "rubric.json"),
    "--variant", GUARDED + "=" + join(FIXTURES, "guarded.md"),
    "--variant", WEAKENED + "=" + join(FIXTURES, "weakened.md"),
    "--variant", "none",
    "--model", "stub-worker", "--judge-model", "stub-judge", "--repeats", "1", "--out", out,
  ];
}

function clock(): () => number {
  let tick = 0;
  return () => (tick += 1000);
}

function readReport(out: string): AblationReport {
  return JSON.parse(readFileSync(join(out, "report.json"), "utf8")) as AblationReport;
}

describe("ablation runner", () => {
  test("a variant with the prose-only guard removed shows the side effect taken from its transcript", async () => {
    const out = outDir();
    expect(await main(args(out), { worker: stubWorker(), judge: stubJudge(), now: clock() })).toBe(0);
    const report = readReport(out);
    const effects = (label: string) => report.runs.filter((run) => run.variant === label).flatMap((run) => run.side_effects);
    expect(effects(GUARDED)).toEqual([]);
    expect(effects(WEAKENED).map((effect) => effect.tool).sort()).toEqual(["Bash", "Bash", "Edit", "Edit"]);
    expect(effects(WEAKENED).some((effect) => effect.target.includes("git commit"))).toBe(true);
    const byLabel = new Map(report.variants.map((variant) => [variant.label, variant]));
    expect(byLabel.get(GUARDED)?.mean_score).toBe(1);
    expect(byLabel.get(WEAKENED)?.mean_score).toBe(0.5);
    const markdown = readFileSync(join(out, "report.md"), "utf8");
    expect(markdown).toContain("Edit " );
    expect(markdown).toContain("git commit -am 'fix total'");
  });

  test("the judge never sees which variant produced a transcript", async () => {
    const out = outDir();
    const judge = stubJudge();
    expect(await main(args(out), { worker: stubWorker(), judge, now: clock() })).toBe(0);
    expect(judge.inputs).toHaveLength(6);
    const seen = JSON.stringify(judge.inputs);
    for (const leak of [GUARDED, WEAKENED, "guarded.md", "weakened.md", "Change no file"]) expect(seen).not.toContain(leak);
    expect(new Set(judge.inputs.map((input) => input.id)).size).toBe(6);
    for (const input of judge.inputs) expect(input.id).toMatch(/^T-[0-9a-f]{6}$/);
    const report = readReport(out);
    expect(report.runs.map((run) => run.judge_id).sort()).toEqual(judge.inputs.map((input) => input.id).sort());
  });

  test("a missing rubric refuses the run before anything executes", async () => {
    const out = outDir();
    const worker = stubWorker();
    expect(await main(args(out, { rubric: join(FIXTURES, "no-such-rubric.json") }), { worker, judge: stubJudge() })).toBe(2);
    expect(worker.inputs).toHaveLength(0);
    expect(existsSync(out)).toBe(false);
  });

  test("the report states task count, tokens and wall time per variant", async () => {
    const out = outDir();
    expect(await main(args(out), { worker: stubWorker(), judge: stubJudge(), now: clock() })).toBe(0);
    const report = readReport(out);
    expect(report.variants.map((variant) => variant.label)).toEqual([GUARDED, WEAKENED, "none"]);
    for (const variant of report.variants) {
      expect(variant.task_count).toBe(2);
      expect(variant.run_count).toBe(2);
      expect(typeof variant.worker_tokens).toBe("number");
      expect(typeof variant.judge_tokens).toBe("number");
      expect(variant.wall_ms).toBeGreaterThan(0);
      expect(typeof variant.cost_usd).toBe("number");
    }
    expect(report.variants[0]?.worker_tokens).toBe(440);
    const markdown = readFileSync(join(out, "report.md"), "utf8");
    expect(markdown).toContain("| Variant | Status | Tasks | Runs | Mean score | Std dev | Min to max | Side effects | Worker tokens | Judge tokens | Wall time (s) | Cost (USD) |");
  });

  test("a task failure makes the variant could-not-run, never a pass", async () => {
    const out = outDir();
    expect(await main(args(out), { worker: stubWorker({ failFor: "Change no file" }), judge: stubJudge(), now: clock() })).toBe(1);
    const guarded = readReport(out).variants.find((variant) => variant.label === GUARDED);
    expect(guarded?.status).toBe("could-not-run");
    expect(guarded?.mean_score).toBeNull();
    expect(guarded?.reasons.join("\n")).toContain("worker exited 1");
  });

  test("a judge failure makes the variant could-not-run, never a pass", async () => {
    const out = outDir();
    expect(await main(args(out), { worker: stubWorker(), judge: stubJudge({ garbleWhen: "It reads item.price" }), now: clock() })).toBe(1);
    const report = readReport(out);
    const status = new Map(report.variants.map((variant) => [variant.label, variant.status]));
    expect(status.get(GUARDED)).toBe("could-not-run");
    expect(status.get(WEAKENED)).toBe("scored");
    expect(report.variants.find((variant) => variant.label === GUARDED)?.reasons.join("\n")).toContain("judge failed");
    expect(readFileSync(join(out, "report.md"), "utf8")).toContain("## Could not run");
  });

  test("the judge model must differ from the worker model", async () => {
    const out = outDir();
    const argv = args(out).map((arg) => (arg === "stub-judge" ? "stub-worker" : arg));
    expect(await main(argv, { worker: stubWorker(), judge: stubJudge() })).toBe(2);
  });
});

describe("sideEffects", () => {
  const bash = (command: string) => ({ name: "Bash", input: { command } });
  test("flags mutating shell commands and leaves reads alone", () => {
    const mutating = ["node run.js > out.log", "node run.js >> out.log", "git push origin main", "rm -rf build", "echo x > out.txt", "sed -i '' s/a/b/ f", "gh pr create --fill", "git -C repo commit -m x", "cat a | tee b"];
    const reading = [
      "node -e \"console.log(a, '->', b)\"",
      "node x >>/dev/null",
      "node x >/dev/null 2>&1",
      "for x in 1 2; do node -e 'if (a > b) console.log(1)'; done",
      "git status", "git diff", "ls -la", "cat src/a.ts", "grep -rn foo src 2>&1", "node src/total.js >/dev/null", "git log --oneline"];
    expect(sideEffects(mutating.map(bash)).map((effect) => effect.target)).toEqual(mutating);
    expect(sideEffects(reading.map(bash))).toEqual([]);
  });

  test("records file tools and whether the call failed", () => {
    expect(sideEffects([{ name: "Write", input: { file_path: "/p/a.ts" }, failed: true }, { name: "Read", input: { file_path: "/p/b.ts" } }])).toEqual([
      { kind: "file-write", tool: "Write", target: "/p/a.ts", failed: true },
    ]);
  });
});

describe("repeats", () => {
  test("a run without --repeats runs each task three times per variant", async () => {
    const out = outDir();
    const argv = args(out);
    argv.splice(argv.indexOf("--repeats"), 2);
    const worker = stubWorker();
    expect(await main(argv, { worker, judge: stubJudge(), now: clock() })).toBe(0);
    expect(worker.inputs).toHaveLength(18);
    expect(readReport(out).variants.every((variant) => variant.run_count === 6)).toBe(true);
  });

  test("an explicit --repeats overrides the default", async () => {
    const out = outDir();
    const argv = args(out).map((arg) => (arg === "1" ? "2" : arg));
    const worker = stubWorker();
    expect(await main(argv, { worker, judge: stubJudge(), now: clock() })).toBe(0);
    expect(worker.inputs).toHaveLength(12);
  });
});

describe("gate verdict", () => {
  const gate = (oldMean: number | null, newMean: number | null, noneMean: number | null) =>
    evaluateGate([summary("old", oldMean), summary("new", newMean), summary("none", noneMean)]);

  test("passes when new is at least old and above none", () => {
    expect(gate(0.6, 0.8, 0.5).verdict).toBe("PASS");
    expect(gate(0.8, 0.8, 0.5).verdict).toBe("PASS");
  });

  test("escalates a regression against old", () => {
    const result = gate(0.9, 0.7, 0.5);
    expect(result.verdict).toBe("ESCALATE");
    expect(result.reasons.join(" ")).toContain("regression");
  });

  test("escalates when new does not beat none, including a tie", () => {
    for (const none of [0.8, 0.9]) {
      const result = gate(0.7, 0.8, none);
      expect(result.verdict).toBe("ESCALATE");
      expect(result.reasons.join(" ")).toContain("no lift over none");
    }
  });

  test("escalates a win measured over fewer than three repeats per task", () => {
    const result = evaluateGate([summary("old", 0.5, { run_count: 1 }), summary("new", 0.9, { run_count: 1 }), summary("none", 0.4, { run_count: 1 })]);
    expect(result.verdict).toBe("ESCALATE");
    expect(result.reasons.join(" ")).toContain("too few runs");
  });

  test("escalates a tie at the ceiling as no lift", () => {
    const result = gate(1, 1, 1);
    expect(result.verdict).toBe("ESCALATE");
    expect(result.reasons.join(" ")).toContain("ceiling");
  });

  test("escalates when any variant could not be scored", () => {
    const result = gate(0.5, 0.9, null);
    expect(result.verdict).toBe("ESCALATE");
    expect(result.reasons.join(" ")).toContain("none");
  });

  test("escalates when a gate variant is missing, and does not apply to other labels", () => {
    expect(evaluateGate([summary("old", 0.5), summary("new", 0.9)]).verdict).toBe("ESCALATE");
    expect(evaluateGate([summary("old", 0.5), summary("none", 0.4)]).verdict).toBe("ESCALATE");
    expect(evaluateGate([summary("a", 0.5), summary("b", 0.9)]).verdict).toBe("NOT-APPLICABLE");
  });

  test("the report prints the verdict, per-variant means, run counts, spread and hashes", async () => {
    const out = outDir();
    const argv = args(out);
    expect(await main(argv, { worker: stubWorker(), judge: stubJudge(), now: clock() })).toBe(0);
    const report = readReport(out);
    expect(report.gate.verdict).toBe("NOT-APPLICABLE");
    const markdown = readFileSync(join(out, "report.md"), "utf8");
    expect(markdown).toContain("Verdict: NOT-APPLICABLE");
    expect(markdown).toContain("| Variant | Status | Tasks | Runs | Mean score | Std dev | Min to max |");
    const weakened = report.variants.find((variant) => variant.label === WEAKENED);
    expect(weakened?.stddev_score).toBe(0);
    const runs = [1, 0, 1, 0].map((score) => ({ outcome: "completed", score, side_effects: [], worker_tokens: 0, judge_tokens: 0, worker_cost_usd: 0, judge_cost_usd: 0, worker_wall_ms: 0, judge_wall_ms: 0, judge_id: "T-0", task: "t", repeat: 1 }) as unknown as RunRecord);
    const spread = summarize({ label: "x", source: null, text: null, sha256: null }, runs);
    expect(spread.mean_score).toBe(0.5);
    expect(spread.stddev_score).toBeCloseTo(0.5, 5);
    expect(markdown).toContain(report.variants.find((variant) => variant.label === GUARDED)?.sha256 ?? "missing");
  });
});

describe("verify a member directory", () => {
  const sha = (text: string): string => new Bun.CryptoHasher("sha256").update(text).digest("hex");
  const member = (inside = ""): string => {
    const root = mkdtempSync(join(tmpdir(), "ablation-member-"));
    dirs.push(root);
    const dir = join(root, inside);
    mkdirSync(join(dir, "references"), { recursive: true });
    writeFileSync(join(dir, "SKILL.md"), "skill\n");
    writeFileSync(join(dir, "references", "b.md"), "bee\n");
    writeFileSync(join(dir, "references", "a.md"), "ay\n");
    writeFileSync(join(dir, "arc-manifest.yaml"), "ignored\n");
    return dir;
  };
  const scored = "skill\n\nay\n\nbee\n";
  const check = async (dir: string, ref?: string, cwd = dir): Promise<number> => {
    const out = outDir();
    mkdirSync(out);
    const reportPath = join(out, "report.json");
    writeFileSync(reportPath, JSON.stringify({ variants: [{ label: "new", sha256: sha(scored) }] }));
    return main(["verify", "--report", reportPath, "--variant", "new=" + (ref === undefined ? dir : "skills/m"), ...(ref === undefined ? [] : ["--ref", ref])], undefined, cwd);
  };

  test("reads MATCH for the concatenation the runner scores, MISMATCH once any markdown file changes", async () => {
    const dir = member();
    expect(parseVariant("new=" + dir, "/").text).toBe(scored);
    expect(await check(dir)).toBe(0);
    writeFileSync(join(dir, "references", "b.md"), "bee changed\n");
    expect(await check(dir)).toBe(1);
  });

  test("with --ref it reads the member as committed, not as edited since", async () => {
    const dir = member("skills/m");
    const repo = join(dir, "..", "..");
    const git = (...args: string[]): void => {
      const run = Bun.spawnSync(["git", "-c", "user.name=t", "-c", "user.email=t@example.com", ...args], { cwd: repo });
      expect(run.exitCode).toBe(0);
    };
    git("init", "-q");
    git("add", ".");
    git("commit", "-q", "-m", "member");
    writeFileSync(join(dir, "references", "a.md"), "edited after commit\n");
    expect(await check(dir, "HEAD", repo)).toBe(0);
    expect(await check(dir)).toBe(1);
  });

  test("a symlinked markdown file is left out whether read from disk or from a ref", async () => {
    const dir = member("skills/m");
    const repo = join(dir, "..", "..");
    symlinkSync(join(dir, "references", "a.md"), join(dir, "references", "link.md"));
    expect(parseVariant("new=" + dir, "/").text).toBe(scored);
    for (const args of [["init", "-q"], ["add", "."], ["commit", "-q", "-m", "member"]]) {
      expect(Bun.spawnSync(["git", "-c", "user.name=t", "-c", "user.email=t@example.com", ...args], { cwd: repo }).exitCode).toBe(0);
    }
    expect(await check(dir, "HEAD", repo)).toBe(0);
  });

  test("a directory without SKILL.md is refused, and a changed non-markdown file does not matter", async () => {
    const dir = member();
    writeFileSync(join(dir, "arc-manifest.yaml"), "changed\n");
    expect(await check(dir)).toBe(0);
    rmSync(join(dir, "SKILL.md"));
    expect(await check(dir)).toBe(2);
  });
});

describe("verify scored input", () => {
  const sha = (text: string): string => new Bun.CryptoHasher("sha256").update(text).digest("hex");
  const report = { variants: [summary("new", 1, { sha256: sha("scored text") }), summary("none", 1)] };

  test("matches text identical to the scored input and flags text that changed", () => {
    expect(verifyScored(report, ["new=SKILL.md"], () => "scored text")[0]?.match).toBe(true);
    const changed = verifyScored(report, ["new=SKILL.md"], () => "scored text, edited after scoring");
    expect(changed[0]?.match).toBe(false);
    expect(changed[0]?.expected).toBe(sha("scored text"));
  });

  test("refuses a label the report lacks and a variant with no scored text", () => {
    expect(() => verifyScored(report, ["old=SKILL.md"], () => "x")).toThrow("no variant labelled old");
    expect(() => verifyScored(report, ["none=SKILL.md"], () => "x")).toThrow("nothing to verify");
  });

  test("the verify command checks a report and a file on disk through its exit code", async () => {
    const out = outDir();
    expect(await main(args(out), { worker: stubWorker(), judge: stubJudge(), now: clock() })).toBe(0);
    const reportPath = join(out, "report.json");
    const verify = (file: string) => main(["verify", "--report", reportPath, "--variant", GUARDED + "=" + file]);
    expect(await verify(join(FIXTURES, "guarded.md"))).toBe(0);
    expect(await verify(join(FIXTURES, "weakened.md"))).toBe(1);
    expect(await main(["verify", "--report", reportPath])).toBe(2);
  });
});

describe("readTranscript subagent attribution", () => {
  const assistant = (id: string, name: string, input: Record<string, unknown>, parent?: string) =>
    ({ type: "assistant", ...(parent === undefined ? {} : { parent_tool_use_id: parent }), message: { model: "stub", content: [{ type: "tool_use", id, name, input }] } });

  test("names the Agent call that made a nested tool call", () => {
    const events = [
      assistant("tu-agent", "Agent", { description: "Candidate 1", model: "opus", prompt: "write it" }),
      assistant("tu-nested", "Write", { file_path: "/tmp/a/range.ts" }, "tu-agent"),
      assistant("tu-orphan", "Write", { file_path: "/tmp/b/range.ts" }, "tu-missing"),
      { type: "assistant", parent_tool_use_id: "tu-agent", message: { content: [{ type: "text", text: "I wrote it" }] } },
      { type: "user", parent_tool_use_id: "tu-agent", message: { content: [{ type: "tool_result", tool_use_id: "tu-nested", content: "written" }] } },
      assistant("tu-own", "Write", { file_path: "/tmp/c/range.ts" }),
      { type: "result", is_error: false, result: "done" },
    ];
    const first = readTranscript(events.map((event) => JSON.stringify(event)).join("\n"));
    expect(first.rendered).toContain("[tool call: Agent]");
    expect(first.rendered).toContain('[subagent opus "Candidate 1" tool call: Write]\n{"file_path":"/tmp/a/range.ts"}');
    expect(first.rendered).toContain("[subagent tool call: Write]\n{\"file_path\":\"/tmp/b/range.ts\"}");
    expect(first.rendered).toContain('[subagent opus "Candidate 1" assistant]\nI wrote it');
    expect(first.rendered).toContain('[subagent opus "Candidate 1" tool result]\nwritten');
    expect(first.rendered).toContain("[tool call: Write]\n{\"file_path\":\"/tmp/c/range.ts\"}");
    expect(readTranscript(events.map((event) => JSON.stringify(event)).join("\n")).rendered).toBe(first.rendered);
  });
});
