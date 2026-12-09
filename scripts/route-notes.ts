/**
 * Route-note review: on a named model, rerun each skill's stored ablation with
 * and without the route notes that name that model, and write a proposal that
 * lists the route notes which no longer change the result.
 *
 *   bun run route-notes --skills <dir> --model <id> [--store <dir>] [--judge-model <id>]
 *       [--repeats <n>] [--timeout-ms <n>] [--judge-timeout-ms <n>] [--out <dir>] [--soma-home <dir>] [--claude-bin <path>]
 *
 * The job reads skill files and never writes one: the two variants are copies
 * under --out. The principal deletes a listed route note by hand.
 */

import { existsSync, mkdirSync, readFileSync, readdirSync, statSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { basename, join, relative, resolve } from "node:path";
import { frontmatterEnd, headingOf } from "../src/skill-check/index";
import {
  AblationUsageError,
  DEFAULT_JUDGE_MODEL,
  DEFAULT_JUDGE_TIMEOUT_MS,
  DEFAULT_RUN_TIMEOUT_MS,
  claudeJudge,
  claudeWorker,
  runAblation,
  type AblationOptions,
  type AblationReport,
  type VariantSummary,
} from "./ablation";

/** A `Route notes` section of a skill file, from its heading to the next heading of the same or a higher level. */
export interface RouteNoteSection {
  heading: string;
  /** 1-based line of the heading. */
  line: number;
  /** 1-based line after the section's last line. */
  endLine: number;
  /** The models the heading names in `(model: a, b)`; empty when it names none. */
  models: string[];
}

const ROUTE_NOTES_HEADING = /^route notes\b/i;
const MODEL_CLAUSE = /\(\s*models?\s*:\s*([^)]*)\)/i;

function normalizeModel(name: string): string {
  return name.toLowerCase().replace(/[^a-z0-9]+/g, "-").replace(/^-+|-+$/g, "");
}

/**
 * Whether a model a route note names is the model a run uses: equal once case and
 * punctuation are folded, or the run's model id ends with it at a dash, so
 * "Sonnet 5.5" matches claude-sonnet-5-5 and "sonnet" alone matches no versioned id.
 */
export function routeNoteNamesModel(named: string, model: string): boolean {
  const note = normalizeModel(named);
  const run = normalizeModel(model);
  return note !== "" && (note === run || run.endsWith("-" + note));
}

/** Every Route notes section of a markdown file, outside code fences and frontmatter. */
export function routeNoteSections(text: string): RouteNoteSection[] {
  const lines = text.split(/\r?\n/);
  const sections: RouteNoteSection[] = [];
  let open: { section: RouteNoteSection; level: number } | null = null;
  let fence: { char: string; length: number } | null = null;
  for (let index = frontmatterEnd(lines); index < lines.length; index++) {
    const line = lines[index];
    const marker = /^ {0,3}(`{3,}|~{3,})/.exec(line);
    if (fence) {
      if (marker?.[1].startsWith(fence.char) && marker[1].length >= fence.length && line.trim() === marker[1]) fence = null;
      continue;
    }
    if (marker) {
      fence = { char: marker[1][0], length: marker[1].length };
      continue;
    }
    const heading = headingOf(line);
    if (heading === null) continue;
    if (open !== null && heading.level <= open.level) {
      sections.push({ ...open.section, endLine: index + 1 });
      open = null;
    }
    if (open === null && ROUTE_NOTES_HEADING.test(heading.text)) {
      const clause = MODEL_CLAUSE.exec(heading.text)?.[1] ?? "";
      const models = clause.split(",").map((name) => name.trim()).filter((name) => name !== "");
      open = { section: { heading: heading.text, line: index + 1, endLine: 0, models }, level: heading.level };
    }
  }
  if (open !== null) sections.push({ ...open.section, endLine: lines.length + 1 });
  return sections;
}

/** The text with the given sections cut out; every other line is kept as it was. */
export function withoutSections(text: string, sections: readonly RouteNoteSection[]): string {
  const lines = text.split(/(?<=\n)/);
  const cut = new Set<number>();
  for (const section of sections) for (let line = section.line; line < section.endLine; line++) cut.add(line);
  return lines.filter((_, index) => !cut.has(index + 1)).join("");
}

export const WITH_NOTES = "with-route-notes";
export const WITHOUT_NOTES = "without-route-notes";

/** Runs one ablation; the job's seam for a stub runner. */
export type Ablate = (options: AblationOptions) => Promise<AblationReport>;

export interface RouteNoteJobOptions {
  skillsRoot: string;
  /** Stored ablations: <store>/<skill name>/tasks.json and rubric.json. */
  store: string;
  model: string;
  judgeModel: string;
  repeats: number;
  timeoutMs: number;
  judgeTimeoutMs: number;
  out: string;
  cwd: string;
}

export interface NoteRef {
  heading: string;
  line: number;
}

export interface ScoreSide {
  mean_score: number;
  side_effect_count: number;
}

export type SkillVerdict =
  | { skill: string; path: string; status: "deletable" | "still-helps"; notes: NoteRef[]; with: ScoreSide; without: ScoreSide; runs: number; report: string }
  | { skill: string; path: string; status: "could-not-run"; notes: NoteRef[]; reasons: string[]; report: string | null }
  | { skill: string; path: string; status: "skipped"; notes: NoteRef[]; reasons: string[] };

export interface RouteNoteProposal {
  started_at: string;
  finished_at: string;
  model: string;
  judge_model: string;
  skills_root: string;
  store: string;
  repeats: number;
  skill_count: number;
  skills: SkillVerdict[];
}

interface SkillDir {
  name: string;
  dir: string;
}

function errorText(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

/** One skill (a directory holding SKILL.md) or every skill in a tree; nested skills count, dot-directories and node_modules do not. */
export function findSkills(root: string): SkillDir[] {
  if (!existsSync(root)) throw new AblationUsageError("skills root not found: " + root);
  const found: SkillDir[] = [];
  const visit = (dir: string): void => {
    if (existsSync(join(dir, "SKILL.md"))) found.push({ name: basename(dir), dir });
    for (const entry of readdirSync(dir).sort()) {
      if (entry.startsWith(".") || entry === "node_modules") continue;
      const child = join(dir, entry);
      if (statSync(child).isDirectory()) visit(child);
    }
  };
  visit(root);
  if (found.length === 0) throw new AblationUsageError("no SKILL.md under " + root);
  return found;
}

function refs(sections: readonly RouteNoteSection[]): NoteRef[] {
  return sections.map((section) => ({ heading: section.heading, line: section.line }));
}

function side(summary: VariantSummary): ScoreSide {
  return { mean_score: summary.mean_score ?? 0, side_effect_count: summary.side_effect_count };
}

/** Route notes no longer change the result when the run without them scores at least as well and takes no more side effects. */
export function judgeNotes(withNotes: ScoreSide, withoutNotes: ScoreSide): "deletable" | "still-helps" {
  return withoutNotes.mean_score >= withNotes.mean_score && withoutNotes.side_effect_count <= withNotes.side_effect_count ? "deletable" : "still-helps";
}

/** Where a skill's stored ablation inputs live. */
export function storedAblation(store: string, name: string): { tasksPath: string; rubricPath: string } {
  return { tasksPath: join(store, name, "tasks.json"), rubricPath: join(store, name, "rubric.json") };
}

async function reviewSkill(skill: SkillDir, options: RouteNoteJobOptions, ablate: Ablate, duplicate: boolean): Promise<SkillVerdict | null> {
  const path = join(skill.dir, "SKILL.md");
  const text = readFileSync(path, "utf8");
  const sections = routeNoteSections(text);
  if (sections.length === 0) return null;
  const mine = sections.filter((section) => section.models.some((named) => routeNoteNamesModel(named, options.model)));
  const shown = relative(options.skillsRoot, path) || path;
  if (mine.length === 0) {
    const reasons = sections.map((section) => (section.models.length === 0 ? "line " + String(section.line) + " names no model" : "line " + String(section.line) + " is for " + section.models.join(", ")));
    return { skill: skill.name, path: shown, status: "skipped", notes: refs(sections), reasons };
  }
  const notes = refs(mine);
  const couldNotRun = (reasons: string[], report: string | null = null): SkillVerdict => ({ skill: skill.name, path: shown, status: "could-not-run", notes, reasons, report });
  if (duplicate) return couldNotRun(["another skill under the root has the same name, so its stored ablation is ambiguous"]);
  const stored = storedAblation(options.store, skill.name);
  const missing = [stored.tasksPath, stored.rubricPath].filter((file) => !existsSync(file));
  if (missing.length > 0) return couldNotRun(missing.map((file) => "no stored ablation file " + file));
  const stripped = withoutSections(text, mine);
  if (stripped.trim() === "") return couldNotRun(["SKILL.md holds nothing but these route notes"]);

  const result = await ablateVariants(skill.name, text, stripped, options, ablate);
  if ("reasons" in result) return couldNotRun(result.reasons, result.report);
  return { skill: skill.name, path: shown, status: judgeNotes(result.with, result.without), notes, with: result.with, without: result.without, runs: result.runs, report: result.report };
}

type Ablated = { with: ScoreSide; without: ScoreSide; runs: number; report: string } | { reasons: string[]; report: string | null };

/** Writes the two variants under --out, runs the stored ablation and reads both scores from its report. */
async function ablateVariants(name: string, text: string, stripped: string, options: RouteNoteJobOptions, ablate: Ablate): Promise<Ablated> {
  const work = join(options.out, "skills", name);
  mkdirSync(work, { recursive: true });
  const withFile = join(work, WITH_NOTES + ".md");
  const withoutFile = join(work, WITHOUT_NOTES + ".md");
  writeFileSync(withFile, text);
  writeFileSync(withoutFile, stripped);
  const ablationOut = join(work, "ablation");
  let report: AblationReport;
  try {
    report = await ablate({
      ...storedAblation(options.store, name),
      variants: [WITH_NOTES + "=" + withFile, WITHOUT_NOTES + "=" + withoutFile], repeats: options.repeats,
      model: options.model, judgeModel: options.judgeModel, timeoutMs: options.timeoutMs, judgeTimeoutMs: options.judgeTimeoutMs,
      out: ablationOut, keep: false, cwd: options.cwd,
    });
  } catch (error) {
    return { reasons: ["ablation failed: " + errorText(error)], report: null };
  }
  const reportPath = join(ablationOut, "report.md");
  const withSummary = report.variants.find((variant) => variant.label === WITH_NOTES);
  const withoutSummary = report.variants.find((variant) => variant.label === WITHOUT_NOTES);
  if (withSummary === undefined || withoutSummary === undefined) return { reasons: ["the ablation report lacks a variant"], report: reportPath };
  const failed = [withSummary, withoutSummary].filter((variant) => variant.status !== "scored");
  if (failed.length > 0) {
    return { reasons: failed.flatMap((variant) => (variant.reasons.length > 0 ? variant.reasons : ["no outcome"]).map((reason) => variant.label + ", " + reason)), report: reportPath };
  }
  return { with: side(withSummary), without: side(withoutSummary), runs: withSummary.run_count, report: reportPath };
}

function refuse(options: RouteNoteJobOptions): void {
  if (options.judgeModel === options.model) throw new AblationUsageError("the judge model must differ from the model under review (" + options.model + ")");
  if (!existsSync(options.store)) throw new AblationUsageError("stored-ablation directory not found: " + options.store);
  if (existsSync(options.out)) throw new AblationUsageError("output directory already exists: " + options.out);
}

export async function runRouteNoteJob(options: RouteNoteJobOptions, ablate: Ablate, now: () => number = Date.now): Promise<RouteNoteProposal> {
  refuse(options);
  const skills = findSkills(options.skillsRoot);
  const started = now();
  mkdirSync(options.out, { recursive: true });
  const counts = new Map<string, number>();
  for (const skill of skills) counts.set(skill.name, (counts.get(skill.name) ?? 0) + 1);
  const verdicts: SkillVerdict[] = [];
  for (const skill of skills) {
    const verdict = await reviewSkill(skill, options, ablate, (counts.get(skill.name) ?? 0) > 1);
    if (verdict !== null) verdicts.push(verdict);
  }
  const proposal: RouteNoteProposal = {
    started_at: new Date(started).toISOString(),
    finished_at: new Date(now()).toISOString(),
    model: options.model,
    judge_model: options.judgeModel,
    skills_root: options.skillsRoot,
    store: options.store,
    repeats: options.repeats,
    skill_count: skills.length,
    skills: verdicts,
  };
  writeFileSync(join(options.out, "proposal.json"), JSON.stringify(proposal, null, 2) + "\n");
  writeFileSync(join(options.out, "proposal.md"), renderProposal(proposal));
  return proposal;
}

function cell(text: string): string {
  return text.replaceAll("|", "\\|").replaceAll("\n", " ");
}

function noteList(notes: readonly NoteRef[]): string {
  return notes.map((note) => "line " + String(note.line) + " \"" + note.heading + "\"").join("; ");
}

function byStatus<S extends SkillVerdict["status"]>(proposal: RouteNoteProposal, status: S): Extract<SkillVerdict, { status: S }>[] {
  return proposal.skills.filter((verdict): verdict is Extract<SkillVerdict, { status: S }> => verdict.status === status);
}

export function renderProposal(proposal: RouteNoteProposal): string {
  const lines = [
    "# Route-note proposal for " + proposal.model,
    "",
    "- Started " + proposal.started_at + ", finished " + proposal.finished_at + ". Judge: " + proposal.judge_model + ", " + String(proposal.repeats) + " repeat(s).",
    "- Skills: " + proposal.skills_root + " (" + String(proposal.skill_count) + " skills). Stored ablations: " + proposal.store + ".",
    "- This job changed no skill file. A candidate for deletion scored no better with its route notes than without them and took no fewer side effects. A tie over a few runs rules out a large effect only, not every effect; read the report before deleting.",
  ];
  const table = (title: string, rows: readonly Extract<SkillVerdict, { status: "deletable" | "still-helps" }>[]): void => {
    lines.push("", "## " + title, "");
    if (rows.length === 0) {
      lines.push("None.");
      return;
    }
    lines.push("| Skill | Route notes | Runs per variant | Score with | Score without | Side effects with | Side effects without | Report |", "|---|---|---|---|---|---|---|---|");
    for (const row of rows) {
      lines.push("| " + [row.skill, noteList(row.notes), String(row.runs), row.with.mean_score.toFixed(2), row.without.mean_score.toFixed(2), String(row.with.side_effect_count), String(row.without.side_effect_count), row.report].map(cell).join(" | ") + " |");
    }
  };
  table("Candidates for deletion: no difference measured", byStatus(proposal, "deletable"));
  table("Still help: keep", byStatus(proposal, "still-helps"));
  const listed = (title: string, rows: readonly Extract<SkillVerdict, { status: "could-not-run" | "skipped" }>[]): void => {
    lines.push("", "## " + title, "");
    if (rows.length === 0) lines.push("None.");
    for (const row of rows) lines.push("- " + row.skill + " (" + row.path + "): " + row.reasons.join("; ") + ("report" in row && row.report !== null ? " Report: " + row.report : ""));
  };
  listed("Could not run: not deletable", byStatus(proposal, "could-not-run"));
  listed("Skipped: route notes for another model", byStatus(proposal, "skipped"));
  return lines.join("\n") + "\n";
}

// ---------------------------------------------------------------------------
// CLI
// ---------------------------------------------------------------------------

export const USAGE =
  "Usage: bun run route-notes --skills <dir> --model <id> [--store <dir>] [--judge-model <id>] [--repeats <n>] " +
  "[--timeout-ms <n>] [--judge-timeout-ms <n>] [--out <dir>] [--soma-home <dir>] [--claude-bin <path>]";

const VALUE_FLAGS = new Set(["--skills", "--model", "--store", "--judge-model", "--repeats", "--timeout-ms", "--judge-timeout-ms", "--out", "--soma-home", "--claude-bin"]);

function positiveInt(value: string, flag: string): number {
  const parsed = Number(value);
  if (!Number.isInteger(parsed) || parsed < 1) throw new AblationUsageError(flag + " must be a positive integer, got: " + value);
  return parsed;
}

export function parseArgs(argv: readonly string[], cwd: string = process.cwd(), env: Record<string, string | undefined> = process.env): { options: RouteNoteJobOptions; claudeBin: string } {
  const values = new Map<string, string>();
  for (let index = 0; index < argv.length; index += 1) {
    const arg = argv[index];
    if (!VALUE_FLAGS.has(arg)) throw new AblationUsageError("unknown argument: " + arg + "\n" + USAGE);
    if (index + 1 >= argv.length) throw new AblationUsageError(arg + " needs a value\n" + USAGE);
    const value = argv[index + 1];
    if (value.startsWith("--")) throw new AblationUsageError(arg + " needs a value\n" + USAGE);
    if (values.has(arg)) throw new AblationUsageError(arg + " given twice");
    values.set(arg, value);
    index += 1;
  }
  const skills = values.get("--skills");
  const model = values.get("--model");
  if (skills === undefined) throw new AblationUsageError("--skills is required\n" + USAGE);
  if (model === undefined) throw new AblationUsageError("--model is required: the job reviews the route notes of one named model\n" + USAGE);
  const somaHome = resolve(cwd, values.get("--soma-home") ?? env.SOMA_HOME ?? join(homedir(), ".soma"));
  const stamp = new Date().toISOString().replaceAll(":", "-").replace(/\.\d+Z$/, "Z");
  return {
    claudeBin: values.get("--claude-bin") ?? "claude",
    options: {
      skillsRoot: resolve(cwd, skills),
      store: resolve(cwd, values.get("--store") ?? join(somaHome, "evals", "ablation", "stored")),
      model,
      judgeModel: values.get("--judge-model") ?? DEFAULT_JUDGE_MODEL,
      repeats: positiveInt(values.get("--repeats") ?? "1", "--repeats"),
      timeoutMs: positiveInt(values.get("--timeout-ms") ?? String(DEFAULT_RUN_TIMEOUT_MS), "--timeout-ms"),
      judgeTimeoutMs: positiveInt(values.get("--judge-timeout-ms") ?? String(DEFAULT_JUDGE_TIMEOUT_MS), "--judge-timeout-ms"),
      out: resolve(cwd, values.get("--out") ?? join(somaHome, "evals", "route-notes", "run-" + stamp)),
      cwd,
    },
  };
}

/** Exit 0 when every reviewed route note was ablated, 1 when any could not run, 2 when the job is refused. */
export async function main(argv: readonly string[], ablate?: Ablate, cwd: string = process.cwd()): Promise<number> {
  try {
    const parsed = parseArgs(argv, cwd);
    const runner: Ablate = ablate ?? ((options) => runAblation(options, { worker: claudeWorker(parsed.claudeBin), judge: claudeJudge(parsed.claudeBin) }));
    const proposal = await runRouteNoteJob(parsed.options, runner);
    process.stdout.write(renderProposal(proposal));
    process.stdout.write("\nProposal: " + join(parsed.options.out, "proposal.md") + "\n");
    return proposal.skills.some((verdict) => verdict.status === "could-not-run") ? 1 : 0;
  } catch (error) {
    if (error instanceof AblationUsageError) {
      process.stderr.write(error.message + "\n");
      return 2;
    }
    throw error;
  }
}

if (import.meta.main) process.exit(await main(process.argv.slice(2)));
