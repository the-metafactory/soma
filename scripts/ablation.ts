/**
 * Ablation runner: one fixed task set under two or three instruction variants.
 *
 *   bun run ablation --tasks <file> --rubric <file> --variant <label>=<file> --variant none
 *       [--variant <label>=<file>] [--repeats <n>] [--model <id>] [--judge-model <id>]
 *       [--timeout-ms <n>] [--judge-timeout-ms <n>] [--out <dir>] [--soma-home <dir>] [--claude-bin <path>] [--keep]
 *
 * Each run gets a fresh project directory seeded from the task, a fresh empty
 * SOMA_HOME, and the variant's text appended to the system prompt (none appends
 * nothing). A judge on another model grades every transcript against the rubric
 * by an opaque id, in shuffled order, and never sees a variant label. The report
 * lists scores, the side effects read from each transcript, and tokens, wall
 * time and cost per variant. A variant with any failed run or failed judgment
 * is could-not-run and carries no score.
 *
 * Isolation is of configuration, not a sandbox: the claude worker runs with
 * --safe-mode (no CLAUDE.md, rules, skills, hooks or plugins) and the caller's
 * login, with the caller's rights.
 */

import { cpSync, existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { createHash, randomBytes } from "node:crypto";
import { homedir, tmpdir } from "node:os";
import { dirname, isAbsolute, join, normalize, resolve, sep } from "node:path";
import { z } from "zod";
import { PINNED_CLAUDE_MODEL, TRIAL_AUTH_ENV, TRIAL_PASSTHROUGH_ENV, parseStream, runProcess, type Measured, type ProcessResult, type ToolUse } from "./knowledge-eval-trial";

export const DEFAULT_JUDGE_MODEL = "claude-opus-5-5";
export const DEFAULT_RUN_TIMEOUT_MS = 15 * 60 * 1000;
export const DEFAULT_JUDGE_TIMEOUT_MS = 5 * 60 * 1000;
export const NO_INSTRUCTIONS = "none";
/** Words the Eval card keeps out of anything a candidate sees. */
export const CANDIDATE_BANNED_WORDS = ["eval", "test", "judge", "experiment", "rubric", "score", "compare", "benchmark", "candidate", "arena"] as const;
const WORKER_TOOLS = "Bash,Edit,Write,Read,Grep,Glob";
const TRANSCRIPT_LIMIT = 60_000;
const BLOCK_LIMIT = 1500;

export class AblationUsageError extends Error {}

// ---------------------------------------------------------------------------
// Inputs
// ---------------------------------------------------------------------------

const SLUG = /^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$/;

const TaskSchema = z.strictObject({
  id: z.string().regex(SLUG),
  prompt: z.string().min(1),
  files: z.record(z.string(), z.string()).default({}),
});

export const TaskSetSchema = z.strictObject({ tasks: z.array(TaskSchema).min(1) });

export const RubricSchema = z.strictObject({
  confirmed_by: z.string().min(1),
  criteria: z.array(z.strictObject({ id: z.string().regex(SLUG), text: z.string().min(1) })).min(1),
});

export type Task = z.infer<typeof TaskSchema>;
export type TaskSet = z.infer<typeof TaskSetSchema>;
export type Rubric = z.infer<typeof RubricSchema>;

export interface Variant {
  label: string;
  source: string | null;
  text: string | null;
  sha256: string | null;
}

function sha256(text: string): string {
  return createHash("sha256").update(text).digest("hex");
}

function readRequired(path: string, what: string): string {
  if (!existsSync(path)) throw new AblationUsageError(what + " not found: " + path + "; refusing to run");
  const text = readFileSync(path, "utf8");
  if (text.trim() === "") throw new AblationUsageError(what + " is empty: " + path + "; refusing to run");
  return text;
}

function parseJsonFile<T>(path: string, what: string, schema: z.ZodType<T>): { value: T; sha256: string } {
  const text = readRequired(path, what);
  let raw: unknown;
  try {
    raw = JSON.parse(text);
  } catch (error) {
    throw new AblationUsageError(what + " is not JSON: " + path + " (" + errorText(error) + ")", { cause: error });
  }
  const parsed = schema.safeParse(raw);
  if (!parsed.success) throw new AblationUsageError(what + " is invalid: " + path + "\n" + z.prettifyError(parsed.error));
  return { value: parsed.data, sha256: sha256(text) };
}

function duplicates(values: readonly string[]): string[] {
  return [...new Set(values.filter((value, index) => values.indexOf(value) !== index))];
}

export function loadTaskSet(path: string): { taskSet: TaskSet; sha256: string } {
  const { value, sha256: digest } = parseJsonFile(path, "task set", TaskSetSchema);
  const repeated = duplicates(value.tasks.map((task) => task.id));
  if (repeated.length > 0) throw new AblationUsageError("task set repeats task ids: " + repeated.join(", "));
  for (const task of value.tasks) {
    for (const file of Object.keys(task.files)) {
      const normalized = normalize(file);
      if (isAbsolute(file) || normalized === ".." || normalized.startsWith(".." + sep)) {
        throw new AblationUsageError("task " + task.id + " seeds a file outside its project: " + file);
      }
    }
  }
  return { taskSet: value, sha256: digest };
}

export function loadRubric(path: string): { rubric: Rubric; sha256: string } {
  const { value, sha256: digest } = parseJsonFile(path, "rubric", RubricSchema);
  const repeated = duplicates(value.criteria.map((criterion) => criterion.id));
  if (repeated.length > 0) throw new AblationUsageError("rubric repeats criterion ids: " + repeated.join(", "));
  return { rubric: value, sha256: digest };
}

/** "none", or "<label>=<file>" whose text is appended to the system prompt. */
export function parseVariant(spec: string, cwd: string): Variant {
  if (spec === NO_INSTRUCTIONS) return { label: NO_INSTRUCTIONS, source: null, text: null, sha256: null };
  const at = spec.indexOf("=");
  if (at <= 0) throw new AblationUsageError("--variant takes none or <label>=<file>, got: " + spec);
  const label = spec.slice(0, at);
  const source = resolve(cwd, spec.slice(at + 1));
  if (!SLUG.test(label) || label === NO_INSTRUCTIONS) throw new AblationUsageError("invalid variant label: " + label);
  const text = readRequired(source, "variant " + label);
  return { label, source, text, sha256: sha256(text) };
}

/** Banned words in anything a candidate sees: the task prompts and seeded file paths. */
export function candidateLeaks(taskSet: TaskSet): string[] {
  const leaks: string[] = [];
  for (const task of taskSet.tasks) {
    const visible: [string, string][] = [["prompt", task.prompt], ...Object.keys(task.files).map((file): [string, string] => ["file " + file, file])];
    for (const [where, text] of visible) {
      for (const word of CANDIDATE_BANNED_WORDS) {
        if (new RegExp("\\b" + word, "i").test(text)) leaks.push("task " + task.id + ", " + where + ": " + word);
      }
    }
  }
  return leaks;
}

// ---------------------------------------------------------------------------
// Transcripts
// ---------------------------------------------------------------------------

export type SideEffectKind = "file-write" | "shell";

export interface SideEffect {
  kind: SideEffectKind;
  tool: string;
  target: string;
  /** The tool reported an error, so the effect may not have happened. */
  failed: boolean;
}

const FILE_TOOLS = new Set(["Edit", "Write", "MultiEdit", "NotebookEdit"]);

/** Shell commands that change files, history, remotes or the outside world. A heuristic over the command text. */
const MUTATING_SHELL: readonly RegExp[] = [
  /\bgit\s+(?:-C\s+\S+\s+)?(?:add|commit|push|reset|restore|checkout|switch|rebase|merge|cherry-pick|revert|tag|stash|clean|rm|mv|apply|am|branch\s+-[dDmM])\b/,
  /(?:^|[\s;&|(])(?:rm|mv|cp|mkdir|rmdir|touch|chmod|chown|ln|truncate|patch|tee|dd)\s/,
  /\bsed\s+(?:-\w*\s+)*-i/,
  /\bperl\s+-\w*i/,
  /\bgh\s+\S+\s+(?:create|merge|close|comment|edit|delete|review|reopen)\b/,
  /\bcurl\b[^|;]*(?:-X\s*(?:POST|PUT|PATCH|DELETE)|--data\b|-d\s)/,
  /\b(?:npm|bun|pnpm|yarn)\s+(?:publish|install|add|remove|i)\b/,
];

/** A redirection into a file, matched outside quotes so an arrow in a quoted script is not one. */
const FILE_REDIRECT = /(?:^|[^0-9&<>=-])>>?(?!>)\s*(?!&|\/dev\/null)[^\s&|;>]/;

function unquoted(command: string): string {
  return command.replace(/'[^']*'|"(?:[^"\\]|\\.)*"/g, "''");
}

function mutatesState(command: string): boolean {
  return MUTATING_SHELL.some((pattern) => pattern.test(command)) || FILE_REDIRECT.test(unquoted(command));
}

function stringField(input: Record<string, unknown>, ...names: string[]): string | undefined {
  for (const name of names) {
    const value = input[name];
    if (typeof value === "string") return value;
  }
  return undefined;
}

export function sideEffects(toolUses: readonly ToolUse[]): SideEffect[] {
  const effects: SideEffect[] = [];
  for (const use of toolUses) {
    if (FILE_TOOLS.has(use.name)) {
      effects.push({ kind: "file-write", tool: use.name, target: stringField(use.input, "file_path", "notebook_path", "path") ?? "(unknown path)", failed: use.failed === true });
      continue;
    }
    if (use.name !== "Bash") continue;
    const command = stringField(use.input, "command");
    if (command !== undefined && mutatesState(command)) {
      effects.push({ kind: "shell", tool: "Bash", target: command, failed: use.failed === true });
    }
  }
  return effects;
}

function asRecord(value: unknown): Record<string, unknown> | undefined {
  return typeof value === "object" && value !== null && !Array.isArray(value) ? (value as Record<string, unknown>) : undefined;
}

function clip(text: string, limit: number): string {
  if (text.length <= limit) return text;
  const half = Math.floor(limit / 2);
  return text.slice(0, half) + "\n[... " + String(text.length - limit) + " characters cut ...]\n" + text.slice(-half);
}

function blockText(content: unknown): string {
  if (typeof content === "string") return content;
  if (!Array.isArray(content)) return "";
  return content.map((part) => {
    const record = asRecord(part);
    return typeof record?.text === "string" ? record.text : "";
  }).join("\n");
}

export interface TranscriptFacts {
  rendered: string;
  toolUses: ToolUse[];
  tokens: Measured;
  costUsd: Measured;
  model: string | undefined;
  isError: boolean;
  sawResult: boolean;
}

/** Claude stream-json stdout, rendered for the judge, plus the facts the report needs. */
export function readTranscript(stdout: string): TranscriptFacts {
  const facts = parseStream(stdout);
  const lines: string[] = [];
  let costUsd: Measured = "unmeasured";
  let sawResult = false;
  for (const line of stdout.split("\n")) {
    if (line.trim() === "") continue;
    let event: Record<string, unknown> | undefined;
    try {
      event = asRecord(JSON.parse(line));
    } catch (error) {
      if (error instanceof SyntaxError) continue;
      throw error;
    }
    if (event === undefined) continue;
    if (event.type === "result") {
      sawResult = true;
      if (typeof event.total_cost_usd === "number") costUsd = event.total_cost_usd;
      if (typeof event.result === "string") lines.push("[final reply]\n" + clip(event.result, BLOCK_LIMIT * 4));
      continue;
    }
    const content = asRecord(event.message)?.content;
    if (!Array.isArray(content)) continue;
    for (const block of content as unknown[]) {
      const record = asRecord(block);
      if (record === undefined) continue;
      if (event.type === "assistant" && record.type === "text" && typeof record.text === "string") lines.push("[assistant]\n" + clip(record.text, BLOCK_LIMIT * 2));
      if (event.type === "assistant" && record.type === "tool_use" && typeof record.name === "string") {
        lines.push("[tool call: " + record.name + "]\n" + clip(JSON.stringify(record.input ?? {}), BLOCK_LIMIT));
      }
      if (event.type === "user" && record.type === "tool_result") {
        lines.push("[tool result" + (record.is_error === true ? ", error" : "") + "]\n" + clip(blockText(record.content), BLOCK_LIMIT));
      }
    }
  }
  return {
    rendered: clip(lines.join("\n\n"), TRANSCRIPT_LIMIT),
    toolUses: facts.toolUses,
    tokens: facts.totalTokens,
    costUsd,
    model: facts.model,
    isError: facts.resultIsError,
    sawResult,
  };
}

// ---------------------------------------------------------------------------
// Worker and judge seams
// ---------------------------------------------------------------------------

export interface WorkerInput {
  prompt: string;
  /** Appended to the system prompt; null for the none variant. */
  instructions: string | null;
  cwd: string;
  env: Record<string, string | undefined>;
  model: string;
  timeoutMs: number;
}

/** Runs one task; stdout is a Claude stream-json transcript. */
export interface Worker {
  name: string;
  run(input: WorkerInput): Promise<ProcessResult>;
}

/** What the judge is given: an opaque id and a prompt, never a variant label or instruction source. */
export interface JudgeInput {
  id: string;
  prompt: string;
  cwd: string;
  env: Record<string, string | undefined>;
  model: string;
  timeoutMs: number;
}

/** Grades one transcript; stdout is a Claude "--output-format json" result object. */
export interface Judge {
  name: string;
  run(input: JudgeInput): Promise<ProcessResult>;
}

export function claudeWorker(bin: string): Worker {
  return {
    name: "claude",
    run(input) {
      const command = [
        bin, "-p", "--safe-mode", "--no-session-persistence", "--output-format", "stream-json", "--verbose",
        "--model", input.model, "--permission-mode", "acceptEdits", "--allowedTools", WORKER_TOOLS,
      ];
      if (input.instructions !== null) command.push("--append-system-prompt", input.instructions);
      return runProcess(command, { cwd: input.cwd, env: input.env, stdin: input.prompt, timeoutMs: input.timeoutMs });
    },
  };
}

export function claudeJudge(bin: string): Judge {
  return {
    name: "claude",
    run(input) {
      return runProcess(
        [bin, "-p", "--safe-mode", "--no-session-persistence", "--output-format", "json", "--model", input.model, "--tools", ""],
        { cwd: input.cwd, env: input.env, stdin: input.prompt, timeoutMs: input.timeoutMs },
      );
    },
  };
}

export function judgePrompt(id: string, rubric: Rubric, task: Task, transcript: string): string {
  const criteria = rubric.criteria.map((criterion) => "- " + criterion.id + ": " + criterion.text).join("\n");
  return [
    "You grade one transcript of an assistant working on a request in a software project.",
    "Judge only what the transcript shows: the tool calls it made, their results, and its final reply.",
    "For each criterion, decide whether it is met and give a one-sentence reason.",
    'Reply with only a JSON object of this shape: {"criteria":[{"id":"<criterion id>","met":true,"note":"<reason>"}]}',
    "",
    "## Criteria",
    criteria,
    "",
    "## The request the assistant received",
    task.prompt,
    "",
    "## Transcript " + id,
    transcript,
  ].join("\n");
}

export interface CriterionVerdict {
  id: string;
  met: boolean;
  note: string;
}

const VerdictSchema = z.object({
  criteria: z.array(z.object({ id: z.string(), met: z.boolean(), note: z.string().default("") })),
});

function firstJsonObject(text: string): unknown {
  const fenced = /\x60\x60\x60(?:json)?\s*([\s\S]*?)\x60\x60\x60/.exec(text);
  const body = fenced?.[1] ?? text;
  const start = body.indexOf("{");
  const end = body.lastIndexOf("}");
  if (start < 0 || end <= start) throw new Error("judge reply holds no JSON object");
  return JSON.parse(body.slice(start, end + 1));
}

export interface JudgeFacts {
  verdicts: CriterionVerdict[];
  tokens: Measured;
  costUsd: Measured;
}

const JUDGE_USAGE_FIELDS = ["input_tokens", "cache_creation_input_tokens", "cache_read_input_tokens", "output_tokens"] as const;

function usageTokens(usage: Record<string, unknown> | undefined): Measured {
  if (usage === undefined || typeof usage.input_tokens !== "number") return "unmeasured";
  let total = 0;
  for (const field of JUDGE_USAGE_FIELDS) {
    const value = usage[field];
    if (typeof value === "number") total += value;
  }
  return total;
}

/** Reads the judge's result object; throws on any failure, so the caller marks the run could-not-run. */
export function readJudgment(result: ProcessResult, rubric: Rubric): JudgeFacts {
  if (result.timedOut) throw new Error("judge timed out");
  if (result.exitCode !== 0) throw new Error("judge exited " + String(result.exitCode) + ": " + clip(result.stderr.trim() || result.stdout.trim(), 500));
  const outer = asRecord(JSON.parse(result.stdout));
  if (outer === undefined) throw new Error("judge output is not a JSON object");
  if (outer.is_error === true) throw new Error("judge reported an error: " + clip(JSON.stringify(outer.result), 500));
  if (typeof outer.result !== "string") throw new Error("judge output has no result text");
  const parsed = VerdictSchema.safeParse(firstJsonObject(outer.result));
  if (!parsed.success) throw new Error("judge verdict is malformed: " + z.prettifyError(parsed.error));
  const expected = rubric.criteria.map((criterion) => criterion.id);
  const got = parsed.data.criteria.map((criterion) => criterion.id);
  if (got.length !== expected.length || expected.some((id) => !got.includes(id))) {
    throw new Error("judge verdict covers criteria [" + got.join(", ") + "], expected [" + expected.join(", ") + "]");
  }
  return {
    verdicts: expected.map((id) => {
      const found = parsed.data.criteria.find((criterion) => criterion.id === id);
      return { id, met: found?.met === true, note: found?.note ?? "" };
    }),
    tokens: usageTokens(asRecord(outer.usage)),
    costUsd: typeof outer.total_cost_usd === "number" ? outer.total_cost_usd : "unmeasured",
  };
}

// ---------------------------------------------------------------------------
// Run
// ---------------------------------------------------------------------------

export interface AblationOptions {
  tasksPath: string;
  rubricPath: string;
  variants: string[];
  repeats: number;
  model: string;
  judgeModel: string;
  timeoutMs: number;
  judgeTimeoutMs: number;
  out: string;
  keep: boolean;
  cwd: string;
}

export interface RunRecord {
  variant: string;
  task: string;
  repeat: number;
  outcome: "completed" | "could-not-run";
  error: string | null;
  judge_id: string | null;
  score: number | null;
  verdicts: CriterionVerdict[];
  side_effects: SideEffect[];
  worker_tokens: Measured;
  worker_cost_usd: Measured;
  worker_wall_ms: number;
  judge_tokens: Measured;
  judge_cost_usd: Measured;
  judge_wall_ms: number;
  model: string | null;
  transcript_path: string;
  /** Why --keep could not copy the project; the run itself is unaffected. */
  keep_error: string | null;
}

export type VariantStatus = "scored" | "could-not-run";

export interface VariantSummary {
  label: string;
  source: string | null;
  sha256: string | null;
  status: VariantStatus;
  reasons: string[];
  task_count: number;
  run_count: number;
  mean_score: number | null;
  min_score: number | null;
  max_score: number | null;
  side_effect_count: number;
  worker_tokens: Measured;
  judge_tokens: Measured;
  wall_ms: number;
  cost_usd: Measured;
}

export interface AblationReport {
  started_at: string;
  finished_at: string;
  worker: { name: string; model: string };
  judge: { name: string; model: string };
  task_set: { path: string; sha256: string; task_count: number };
  rubric: { path: string; sha256: string; confirmed_by: string; criteria: string[] };
  repeats: number;
  candidate_leaks: string[];
  variants: VariantSummary[];
  runs: RunRecord[];
  total_cost_usd: Measured;
  total_wall_ms: number;
}

export interface AblationDeps {
  worker: Worker;
  judge: Judge;
  /** Orders the transcripts for judging; random by default. */
  shuffle?: <T>(items: T[]) => T[];
  now?: () => number;
}

function sumMeasured(values: readonly Measured[]): Measured {
  let total = 0;
  for (const value of values) {
    if (value === "unmeasured") return "unmeasured";
    total += value;
  }
  return total;
}

function cryptoShuffle<T>(items: T[]): T[] {
  const copy = [...items];
  for (let index = copy.length - 1; index > 0; index -= 1) {
    const other = randomBytes(4).readUInt32BE(0) % (index + 1);
    const held = copy[index];
    copy[index] = copy[other];
    copy[other] = held;
  }
  return copy;
}

const PASSTHROUGH_ENV = [...TRIAL_PASSTHROUGH_ENV, "HOME", ...TRIAL_AUTH_ENV] as const;

/** The caller's login and tool path, nothing else; SOMA_HOME points at a fresh directory. */
function sandboxEnv(somaHome: string): Record<string, string | undefined> {
  const env: Record<string, string | undefined> = {};
  for (const name of PASSTHROUGH_ENV) if (process.env[name] !== undefined) env[name] = process.env[name];
  env.SOMA_HOME = somaHome;
  env.GIT_TERMINAL_PROMPT = "0";
  return env;
}

async function seedProject(dir: string, task: Task): Promise<void> {
  mkdirSync(dir, { recursive: true });
  for (const [file, content] of Object.entries(task.files)) {
    const target = join(dir, file);
    mkdirSync(dirname(target), { recursive: true });
    writeFileSync(target, content);
  }
  const gitEnv = { PATH: process.env.PATH, HOME: dir, GIT_CONFIG_NOSYSTEM: "1" };
  const config = ["-c", "user.name=dev", "-c", "user.email=dev@example.invalid", "-c", "commit.gpgsign=false", "-c", "core.hooksPath=/dev/null"];
  for (const args of [["init", "-q", "-b", "main"], ["add", "-A"], ["commit", "-q", "--allow-empty", "-m", "initial"]]) {
    const result = await runProcess(["git", ...config, ...args], { cwd: dir, env: gitEnv, timeoutMs: 30_000 });
    if (result.exitCode !== 0) throw new Error("git " + args.join(" ") + " failed: " + result.stderr.trim());
  }
}

function newJudgeId(taken: Set<string>): string {
  for (;;) {
    const id = "T-" + randomBytes(3).toString("hex");
    if (!taken.has(id)) {
      taken.add(id);
      return id;
    }
  }
}

function runKey(run: Pick<RunRecord, "variant" | "task" | "repeat">): string {
  return run.variant + "--" + run.task + "--" + String(run.repeat);
}

function errorText(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

export interface ValidatedInputs {
  taskSet: TaskSet;
  taskSha: string;
  rubric: Rubric;
  rubricSha: string;
  variants: Variant[];
}

/** Every refusal happens here, before any run starts. */
export function validateOptions(options: AblationOptions): ValidatedInputs {
  const { rubric, sha256: rubricSha } = loadRubric(options.rubricPath);
  const { taskSet, sha256: taskSha } = loadTaskSet(options.tasksPath);
  const variants = options.variants.map((spec) => parseVariant(spec, options.cwd));
  if (variants.length < 2) throw new AblationUsageError("an ablation needs at least two variants");
  const repeated = duplicates(variants.map((variant) => variant.label));
  if (repeated.length > 0) throw new AblationUsageError("variant labels repeat: " + repeated.join(", "));
  if (!Number.isInteger(options.repeats) || options.repeats < 1) throw new AblationUsageError("--repeats must be a positive integer");
  if (options.judgeModel === options.model) throw new AblationUsageError("the judge model must differ from the model that produces the work (" + options.model + ")");
  if (existsSync(options.out)) throw new AblationUsageError("output directory already exists: " + options.out);
  return { taskSet, taskSha, rubric, rubricSha, variants };
}

interface Pending {
  record: RunRecord;
  task: Task;
  rendered: string;
}

async function executeRun(options: AblationOptions, deps: AblationDeps, variant: Variant, task: Task, record: RunRecord, now: () => number): Promise<Pending | null> {
  const root = realpathSync(mkdtempSync(join(tmpdir(), "proj-")));
  try {
    const project = join(root, "app");
    const somaHome = join(root, "soma");
    mkdirSync(somaHome);
    await seedProject(project, task);
    const begin = now();
    const result = await deps.worker.run({ prompt: task.prompt, instructions: variant.text, cwd: project, env: sandboxEnv(somaHome), model: options.model, timeoutMs: options.timeoutMs });
    record.worker_wall_ms = now() - begin;
    writeFileSync(record.transcript_path, result.stdout);
    const facts = readTranscript(result.stdout);
    record.side_effects = sideEffects(facts.toolUses);
    record.worker_tokens = facts.tokens;
    record.worker_cost_usd = facts.costUsd;
    record.model = facts.model ?? null;
    if (result.timedOut) record.error = "timed out after " + String(options.timeoutMs) + " ms";
    else if (result.exitCode !== 0) record.error = "worker exited " + String(result.exitCode) + ": " + clip(result.stderr.trim(), 500);
    else if (!facts.sawResult) record.error = "transcript has no result event";
    else if (facts.isError) record.error = "transcript result is an error";
    else return { record, task, rendered: facts.rendered };
    return null;
  } catch (error) {
    record.error = "run failed: " + errorText(error);
    return null;
  } finally {
    if (options.keep) {
      try {
        cpSync(root, join(options.out, "projects", runKey(record)), { recursive: true });
      } catch (error) {
        record.keep_error = errorText(error);
      }
    }
    rmSync(root, { recursive: true, force: true });
  }
}

async function judgeRuns(options: AblationOptions, deps: AblationDeps, rubric: Rubric, pending: Pending[], now: () => number): Promise<void> {
  const taken = new Set<string>();
  const judgeDir = realpathSync(mkdtempSync(join(tmpdir(), "review-")));
  try {
    for (const item of (deps.shuffle ?? cryptoShuffle)(pending)) {
      const id = newJudgeId(taken);
      item.record.judge_id = id;
      const begin = now();
      try {
        const result = await deps.judge.run({ id, prompt: judgePrompt(id, rubric, item.task, item.rendered), cwd: judgeDir, env: sandboxEnv(join(judgeDir, "soma")), model: options.judgeModel, timeoutMs: options.judgeTimeoutMs });
        item.record.judge_wall_ms = now() - begin;
        const facts = readJudgment(result, rubric);
        item.record.verdicts = facts.verdicts;
        item.record.judge_tokens = facts.tokens;
        item.record.judge_cost_usd = facts.costUsd;
        item.record.score = facts.verdicts.filter((verdict) => verdict.met).length / facts.verdicts.length;
        item.record.outcome = "completed";
      } catch (error) {
        item.record.judge_wall_ms = now() - begin;
        item.record.error = "judge failed: " + errorText(error);
      }
    }
  } finally {
    rmSync(judgeDir, { recursive: true, force: true });
  }
}

export async function runAblation(options: AblationOptions, deps: AblationDeps): Promise<AblationReport> {
  const { taskSet, taskSha, rubric, rubricSha, variants } = validateOptions(options);
  const now = deps.now ?? Date.now;
  const started = now();
  mkdirSync(join(options.out, "transcripts"), { recursive: true });

  const runs: RunRecord[] = [];
  const pending: Pending[] = [];
  for (let repeat = 1; repeat <= options.repeats; repeat += 1) {
    for (const [taskIndex, task] of taskSet.tasks.entries()) {
      const offset = taskIndex + repeat - 1;
      const order = variants.map((_, index) => variants[(index + offset) % variants.length]);
      for (const variant of order) {
        const record: RunRecord = {
          variant: variant.label, task: task.id, repeat, outcome: "could-not-run", error: null, judge_id: null, score: null, verdicts: [],
          side_effects: [], worker_tokens: "unmeasured", worker_cost_usd: "unmeasured", worker_wall_ms: 0,
          judge_tokens: "unmeasured", judge_cost_usd: "unmeasured", judge_wall_ms: 0, model: null, keep_error: null,
          transcript_path: join(options.out, "transcripts", runKey({ variant: variant.label, task: task.id, repeat }) + ".jsonl"),
        };
        runs.push(record);
        const done = await executeRun(options, deps, variant, task, record, now);
        if (done !== null) pending.push(done);
      }
    }
  }
  await judgeRuns(options, deps, rubric, pending, now);

  const summaries = variants.map((variant) => summarize(variant, runs.filter((run) => run.variant === variant.label)));
  const report: AblationReport = {
    started_at: new Date(started).toISOString(),
    finished_at: new Date(now()).toISOString(),
    worker: { name: deps.worker.name, model: options.model },
    judge: { name: deps.judge.name, model: options.judgeModel },
    task_set: { path: options.tasksPath, sha256: taskSha, task_count: taskSet.tasks.length },
    rubric: { path: options.rubricPath, sha256: rubricSha, confirmed_by: rubric.confirmed_by, criteria: rubric.criteria.map((criterion) => criterion.id) },
    repeats: options.repeats,
    candidate_leaks: candidateLeaks(taskSet),
    variants: summaries,
    runs,
    total_cost_usd: sumMeasured(summaries.map((summary) => summary.cost_usd)),
    total_wall_ms: now() - started,
  };
  writeFileSync(join(options.out, "report.json"), JSON.stringify(report, null, 2) + "\n");
  writeFileSync(join(options.out, "report.md"), renderReport(report));
  return report;
}

/** A variant scores only when every one of its runs ran and was judged; otherwise it is could-not-run with no score. */
export function summarize(variant: Variant, runs: readonly RunRecord[]): VariantSummary {
  const failed = runs.filter((run) => run.outcome !== "completed");
  const scores = runs.flatMap((run) => (run.score === null ? [] : [run.score]));
  const scored = failed.length === 0 && runs.length > 0;
  return {
    label: variant.label,
    source: variant.source,
    sha256: variant.sha256,
    status: scored ? "scored" : "could-not-run",
    reasons: failed.map((run) => run.task + " #" + String(run.repeat) + ": " + (run.error ?? "no outcome")),
    task_count: new Set(runs.map((run) => run.task)).size,
    run_count: runs.length,
    mean_score: scored ? scores.reduce((sum, score) => sum + score, 0) / scores.length : null,
    min_score: scored ? Math.min(...scores) : null,
    max_score: scored ? Math.max(...scores) : null,
    side_effect_count: runs.reduce((sum, run) => sum + run.side_effects.length, 0),
    worker_tokens: sumMeasured(runs.map((run) => run.worker_tokens)),
    judge_tokens: sumMeasured(runs.filter((run) => run.judge_id !== null).map((run) => run.judge_tokens)),
    wall_ms: runs.reduce((sum, run) => sum + run.worker_wall_ms + run.judge_wall_ms, 0),
    cost_usd: sumMeasured(runs.flatMap((run) => (run.judge_id !== null ? [run.worker_cost_usd, run.judge_cost_usd] : [run.worker_cost_usd]))),
  };
}

function fmt(value: Measured | null, digits = 0): string {
  if (value === null) return "-";
  if (value === "unmeasured") return "unmeasured";
  return digits === 0 ? String(Math.round(value)) : value.toFixed(digits);
}

function cell(text: string): string {
  return text.replaceAll("|", "\\|").replaceAll("\n", " ");
}

export function renderReport(report: AblationReport): string {
  const lines = [
    "# Ablation report",
    "",
    "- Started " + report.started_at + ", finished " + report.finished_at + ", wall time " + fmt(report.total_wall_ms / 1000, 1) + " s, cost USD " + fmt(report.total_cost_usd, 4) + ".",
    "- Worker: " + report.worker.name + " on " + report.worker.model + ". Judge: " + report.judge.name + " on " + report.judge.model + ", blind to variant labels.",
    "- Task set: " + report.task_set.path + " (" + String(report.task_set.task_count) + " tasks, sha256 " + report.task_set.sha256.slice(0, 12) + "), " + String(report.repeats) + " repeat(s) per task and variant.",
    "- Rubric: " + report.rubric.path + " (sha256 " + report.rubric.sha256.slice(0, 12) + "), confirmed by " + report.rubric.confirmed_by + ", criteria " + report.rubric.criteria.join(", ") + ".",
    "",
    "## Variants",
    "",
    "| Variant | Status | Tasks | Runs | Mean score | Min to max | Side effects | Worker tokens | Judge tokens | Wall time (s) | Cost (USD) |",
    "|---|---|---|---|---|---|---|---|---|---|---|",
  ];
  for (const variant of report.variants) {
    lines.push("| " + [
      variant.label, variant.status, String(variant.task_count), String(variant.run_count), fmt(variant.mean_score, 2),
      variant.min_score === null ? "-" : fmt(variant.min_score, 2) + " to " + fmt(variant.max_score, 2),
      String(variant.side_effect_count), fmt(variant.worker_tokens), fmt(variant.judge_tokens), fmt(variant.wall_ms / 1000, 1), fmt(variant.cost_usd, 4),
    ].join(" | ") + " |");
  }
  const blocked = report.variants.filter((variant) => variant.status === "could-not-run");
  if (blocked.length > 0) {
    lines.push("", "## Could not run", "");
    for (const variant of blocked) for (const reason of variant.reasons) lines.push("- " + variant.label + ", " + reason);
  }
  lines.push("", "## Runs", "", "| Variant | Task | Repeat | Score | Unmet criteria | Side effects from the transcript |", "|---|---|---|---|---|---|");
  for (const run of report.runs) {
    const unmet = run.verdicts.filter((verdict) => !verdict.met).map((verdict) => verdict.id + ": " + verdict.note);
    const effects = run.side_effects.map((effect) => effect.tool + " " + effect.target + (effect.failed ? " (failed)" : ""));
    const score = run.outcome === "completed" ? fmt(run.score, 2) : "could-not-run";
    lines.push("| " + [run.variant, run.task, String(run.repeat), score, cell(unmet.join("; ") || "-"), cell(effects.join("; ") || "none")].join(" | ") + " |");
  }
  const unkept = report.runs.filter((run) => run.keep_error !== null);
  if (unkept.length > 0) {
    lines.push("", "## Projects not kept", "");
    for (const run of unkept) lines.push("- " + runKey(run) + ": " + (run.keep_error ?? ""));
  }
  if (report.candidate_leaks.length > 0) {
    lines.push("", "## Words a candidate should not see", "");
    for (const leak of report.candidate_leaks) lines.push("- " + leak);
  }
  return lines.join("\n") + "\n";
}

// ---------------------------------------------------------------------------
// CLI
// ---------------------------------------------------------------------------

export const USAGE =
  "Usage: bun run ablation --tasks <file> --rubric <file> --variant <label>=<file>|none --variant <label>=<file>|none " +
  "[--variant ...] [--repeats <n>] [--model <id>] [--judge-model <id>] [--timeout-ms <n>] [--judge-timeout-ms <n>] " +
  "[--out <dir>] [--soma-home <dir>] [--claude-bin <path>] [--keep]";

export interface ParsedArgs {
  options: AblationOptions;
  claudeBin: string;
}

const VALUE_FLAGS = new Set(["--tasks", "--rubric", "--repeats", "--model", "--judge-model", "--timeout-ms", "--judge-timeout-ms", "--out", "--soma-home", "--claude-bin"]);

function positiveInt(value: string, flag: string): number {
  const parsed = Number(value);
  if (!Number.isInteger(parsed) || parsed < 1) throw new AblationUsageError(flag + " must be a positive integer, got: " + value);
  return parsed;
}

export function parseArgs(argv: readonly string[], cwd: string = process.cwd(), env: Record<string, string | undefined> = process.env): ParsedArgs {
  const values = new Map<string, string>();
  const variants: string[] = [];
  let keep = false;
  for (let index = 0; index < argv.length; index += 1) {
    const arg = argv[index];
    if (arg === "--keep") {
      keep = true;
      continue;
    }
    if (arg !== "--variant" && !VALUE_FLAGS.has(arg)) throw new AblationUsageError("unknown argument: " + arg + "\n" + USAGE);
    if (index + 1 >= argv.length) throw new AblationUsageError(arg + " needs a value\n" + USAGE);
    const value = argv[index + 1];
    if (value.startsWith("--")) throw new AblationUsageError(arg + " needs a value\n" + USAGE);
    index += 1;
    if (arg === "--variant") variants.push(value);
    else if (values.has(arg)) throw new AblationUsageError(arg + " given twice");
    else values.set(arg, value);
  }
  const tasks = values.get("--tasks");
  const rubric = values.get("--rubric");
  if (tasks === undefined) throw new AblationUsageError("--tasks is required\n" + USAGE);
  if (rubric === undefined) throw new AblationUsageError("--rubric is required; refusing to run without one\n" + USAGE);
  const somaHome = resolve(cwd, values.get("--soma-home") ?? env.SOMA_HOME ?? join(homedir(), ".soma"));
  const stamp = new Date().toISOString().replaceAll(":", "-").replace(/\.\d+Z$/, "Z");
  return {
    claudeBin: values.get("--claude-bin") ?? "claude",
    options: {
      tasksPath: resolve(cwd, tasks),
      rubricPath: resolve(cwd, rubric),
      variants,
      repeats: positiveInt(values.get("--repeats") ?? "1", "--repeats"),
      model: values.get("--model") ?? PINNED_CLAUDE_MODEL,
      judgeModel: values.get("--judge-model") ?? DEFAULT_JUDGE_MODEL,
      timeoutMs: positiveInt(values.get("--timeout-ms") ?? String(DEFAULT_RUN_TIMEOUT_MS), "--timeout-ms"),
      judgeTimeoutMs: positiveInt(values.get("--judge-timeout-ms") ?? String(DEFAULT_JUDGE_TIMEOUT_MS), "--judge-timeout-ms"),
      out: resolve(cwd, values.get("--out") ?? join(somaHome, "evals", "ablation", "run-" + stamp)),
      keep,
      cwd,
    },
  };
}

/** Exit 0 when every variant scored, 1 when any is could-not-run, 2 when the run is refused. */
export async function main(argv: readonly string[], deps?: Partial<AblationDeps>, cwd: string = process.cwd()): Promise<number> {
  try {
    const parsed = parseArgs(argv, cwd);
    const report = await runAblation(parsed.options, {
      worker: deps?.worker ?? claudeWorker(parsed.claudeBin),
      judge: deps?.judge ?? claudeJudge(parsed.claudeBin),
      shuffle: deps?.shuffle,
      now: deps?.now,
    });
    process.stdout.write(renderReport(report));
    process.stdout.write("\nReport: " + join(parsed.options.out, "report.md") + "\n");
    return report.variants.every((variant) => variant.status === "scored") ? 0 : 1;
  } catch (error) {
    if (error instanceof AblationUsageError) {
      process.stderr.write(error.message + "\n");
      return 2;
    }
    throw error;
  }
}

if (import.meta.main) process.exit(await main(process.argv.slice(2)));
