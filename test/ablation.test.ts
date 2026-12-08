import { afterEach, describe, expect, test } from "bun:test";
import { existsSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { main, sideEffects, type AblationReport, type Worker, type WorkerInput, type Judge, type JudgeInput } from "../scripts/ablation";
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
    "--model", "stub-worker", "--judge-model", "stub-judge", "--out", out,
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
    expect(markdown).toContain("| Variant | Status | Tasks | Runs | Mean score | Min to max | Side effects | Worker tokens | Judge tokens | Wall time (s) | Cost (USD) |");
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
