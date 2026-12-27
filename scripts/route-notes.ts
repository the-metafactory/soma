/**
 * Route-note review: on a named model, rerun each skill's stored ablation with
 * and without the route notes that name that model, and write a proposal that
 * lists the route notes which no longer change the result. A stored ablation
 * that names files in its review.json is also reviewed section by section, so
 * a rule file or a skill without route notes yields lines to delete too.
 *
 *   bun run route-notes --skills <dir> --model <id> [--store <dir>] [--judge-model <id>]
 *       [--repeats <n>] [--timeout-ms <n>] [--judge-timeout-ms <n>] [--out <dir>] [--soma-home <dir>] [--claude-bin <path>] [--dry-run]
 *
 * The job reads skill files and never writes one: the two variants are copies
 * under --out. The principal deletes a listed route note by hand.
 */

import { existsSync, mkdirSync, readFileSync, readdirSync, realpathSync, statSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { basename, extname, join, relative, resolve } from "node:path";
import { z } from "zod";
import { isInsidePath } from "../src/core/index";
import { MODEL_CLAUSE, ROUTE_NOTES_HEADING, frontmatterEnd, headingOf } from "../src/skill-check/index";
import {
  AblationUsageError,
  DEFAULT_JUDGE_MODEL,
  DEFAULT_JUDGE_TIMEOUT_MS,
  DEFAULT_RUN_TIMEOUT_MS,
  NO_INSTRUCTIONS,
  claudeJudge,
  claudeWorker,
  loadRubric,
  loadTaskSet,
  parseJsonFile,
  runAblation,
  type AblationOptions,
  type AblationReport,
  type VariantSummary,
} from "./ablation";

/** A section of a skill or rule file, from its heading to the next heading of the same or a higher level. */
export interface RouteNoteSection {
  heading: string;
  /** 1-based line of the heading. */
  line: number;
  /** 1-based line after the section's last line. */
  endLine: number;
  /** The models the heading names in `(model: a, b)`; empty when it names none. */
  models: string[];
}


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
  return sectionsWhere(text, (heading) => ROUTE_NOTES_HEADING.test(heading.text));
}

/** Sections the skill contract requires or that hold a boundary: a tied score is no reason to delete one. */
const KEPT_HEADING = /^(?:guards?|ideal result)\b/i;

function namesModel(heading: string): boolean {
  return ROUTE_NOTES_HEADING.test(heading) && MODEL_CLAUSE.test(heading);
}

/**
 * The level-two sections the job may propose to delete. A section that is, holds or
 * sits inside a kept section is left out whole, and so is one with a route note that
 * names a model, which has its own review.
 */
export function reviewableSections(text: string): RouteNoteSection[] {
  const kept = sectionsWhere(text, (heading) => KEPT_HEADING.test(heading.text) || namesModel(heading.text));
  return sectionsWhere(text, (heading) => heading.level === 2)
    .filter((section) => !kept.some((other) => other.line < section.endLine && section.line < other.endLine));
}

/** Sections whose heading `opens` accepts; a section inside an open one belongs to it. */
function sectionsWhere(text: string, opens: (heading: { level: number; text: string }) => boolean): RouteNoteSection[] {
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
    if (open === null && opens(heading)) {
      const clause = ROUTE_NOTES_HEADING.test(heading.text) ? (MODEL_CLAUSE.exec(heading.text)?.[1] ?? "") : "";
      const models = clause.split(",").map((name) => name.trim()).filter((name) => name !== "");
      open = { section: { heading: heading.text, line: index + 1, endLine: 0, models }, level: heading.level };
    }
  }
  if (open !== null) sections.push({ ...open.section, endLine: lines.length + (lines.at(-1) === "" ? 0 : 1) });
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
  /** Stored ablations: <store>/<name>/tasks.json and rubric.json, or one directory per task set below <name>. */
  store: string;
  /** Relative paths in a review.json start here. */
  somaHome: string;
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

/** The outcome for one section of a stored entry, or for the entry as a whole when `heading` is null. */
export interface SectionVerdict {
  entry: string;
  file: string | null;
  heading: string | null;
  /** First and last line of the section, 1-based. */
  line: number | null;
  lastLine: number | null;
  status: "deletable" | "still-helps" | "no-lift" | "could-not-run";
  with: ScoreSide | null;
  without: ScoreSide | null;
  runs: number;
  reasons: string[];
  report: string | null;
}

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
  sections: SectionVerdict[];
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

interface StoredSet {
  tasksPath: string;
  rubricPath: string;
}

/** An entry's task sets: its own tasks.json, or one per subdirectory when the tasks need different rubrics. */
export function storedSets(store: string, name: string): StoredSet[] {
  const setIn = (dir: string): StoredSet => ({ tasksPath: join(dir, "tasks.json"), rubricPath: join(dir, "rubric.json") });
  const entry = join(store, name);
  const own = setIn(entry);
  if (existsSync(own.tasksPath) || !existsSync(entry)) return [own];
  const nested = readdirSync(entry, { withFileTypes: true }).filter((item) => item.isDirectory() && !item.name.startsWith(".")).map((item) => setIn(join(entry, item.name)));
  return nested.length > 0 ? nested.sort((a, b) => a.tasksPath.localeCompare(b.tasksPath)) : [own];
}

function missingFiles(sets: readonly StoredSet[]): string[] {
  return sets.flatMap((set) => [set.tasksPath, set.rubricPath]).filter((file) => !existsSync(file)).map((file) => "no stored ablation file " + file);
}

interface PlannedSkill {
  skill: string;
  path: string;
  status: "planned";
  notes: NoteRef[];
  sets: StoredSet[];
  taskCount: number;
  text: string;
  /** SKILL.md without the route notes under review. */
  without: string;
}

type SkillPlan = PlannedSkill | Extract<SkillVerdict, { status: "could-not-run" | "skipped" }>;

function countTasks(sets: readonly StoredSet[]): number {
  return sets.reduce((sum, set) => {
    loadRubric(set.rubricPath);
    return sum + loadTaskSet(set.tasksPath).taskSet.tasks.length;
  }, 0);
}

function planSkill(skill: SkillDir, options: RouteNoteJobOptions, duplicate: boolean): SkillPlan | null {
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
  const couldNotRun = (reasons: string[]): SkillPlan => ({ skill: skill.name, path: shown, status: "could-not-run", notes, reasons, report: null });
  if (duplicate) return couldNotRun(["another skill under the root has the same name, so its stored ablation is ambiguous"]);
  const sets = storedSets(options.store, skill.name);
  const missing = missingFiles(sets);
  if (missing.length > 0) return couldNotRun(missing);
  const without = withoutSections(text, mine);
  if (without.trim() === "") return couldNotRun(["SKILL.md holds nothing but these route notes"]);
  try {
    return { skill: skill.name, path: shown, status: "planned", notes, sets, taskCount: countTasks(sets), text, without };
  } catch (error) {
    if (!(error instanceof AblationUsageError)) throw error;
    return couldNotRun([error.message]);
  }
}

/** Every skill with route notes: the comparison a run would make, or why it makes none. */
export function planSkillReview(skills: readonly SkillDir[], options: RouteNoteJobOptions): SkillPlan[] {
  const counts = new Map<string, number>();
  for (const skill of skills) counts.set(skill.name, (counts.get(skill.name) ?? 0) + 1);
  return skills.map((skill) => planSkill(skill, options, (counts.get(skill.name) ?? 0) > 1)).filter((plan) => plan !== null);
}

async function reviewSkill(plan: SkillPlan, options: RouteNoteJobOptions, ablate: Ablate): Promise<SkillVerdict> {
  if (plan.status !== "planned") return plan;
  const { skill, path, notes } = plan;
  const result = await ablatePair(join(options.out, "skills", skill), plan.sets, { label: WITH_NOTES, text: plan.text }, { label: WITHOUT_NOTES, text: plan.without }, options, ablate);
  if ("reasons" in result) return { skill, path, status: "could-not-run", notes, reasons: result.reasons, report: result.report };
  return { skill, path, status: judgeNotes(result.with, result.without), notes, with: result.with, without: result.without, runs: result.runs, report: result.report };
}

type Ablated = { with: ScoreSide; without: ScoreSide; runs: number; report: string } | { reasons: string[]; report: string | null };

interface VariantText {
  label: string;
  /** null runs without instructions. */
  text: string | null;
}

/** Runs every task set on two variants: scores are the mean of the set means, side effects the sum. */
async function ablatePair(work: string, sets: readonly StoredSet[], withText: VariantText, withoutText: VariantText, options: RouteNoteJobOptions, ablate: Ablate): Promise<Ablated> {
  mkdirSync(work, { recursive: true });
  const variants = [withText, withoutText].map(({ label, text }) => {
    if (text === null) return label;
    const file = join(work, label + ".md");
    writeFileSync(file, text);
    return label + "=" + file;
  });
  const results: { with: VariantSummary; without: VariantSummary }[] = [];
  const reports: string[] = [];
  for (const [index, set] of sets.entries()) {
    const ablationOut = join(work, sets.length === 1 ? "ablation" : "ablation-" + String(index + 1));
    let report: AblationReport;
    try {
      report = await ablate({
        ...set, variants, repeats: options.repeats,
        model: options.model, judgeModel: options.judgeModel, timeoutMs: options.timeoutMs, judgeTimeoutMs: options.judgeTimeoutMs,
        out: ablationOut, keep: false, cwd: options.cwd,
      });
    } catch (error) {
      return { reasons: ["ablation failed: " + errorText(error)], report: null };
    }
    const reportPath = join(ablationOut, "report.md");
    reports.push(reportPath);
    const withSummary = report.variants.find((variant) => variant.label === withText.label);
    const withoutSummary = report.variants.find((variant) => variant.label === withoutText.label);
    if (withSummary === undefined || withoutSummary === undefined) return { reasons: ["the ablation report lacks a variant"], report: reportPath };
    const failed = [withSummary, withoutSummary].filter((variant) => variant.status !== "scored");
    if (failed.length > 0) {
      return { reasons: failed.flatMap((variant) => (variant.reasons.length > 0 ? variant.reasons : ["no outcome"]).map((reason) => variant.label + ", " + reason)), report: reportPath };
    }
    results.push({ with: withSummary, without: withoutSummary });
  }
  return {
    with: combine(results.map((result) => result.with)),
    without: combine(results.map((result) => result.without)),
    runs: results.reduce((sum, result) => sum + result.with.run_count, 0),
    report: reports.join(", "),
  };
}

function combine(summaries: readonly VariantSummary[]): ScoreSide {
  const sides = summaries.map(side);
  return {
    mean_score: sides.reduce((sum, item) => sum + item.mean_score, 0) / sides.length,
    side_effect_count: sides.reduce((sum, item) => sum + item.side_effect_count, 0),
  };
}

// ---------------------------------------------------------------------------
// Section review of stored entries
// ---------------------------------------------------------------------------

const REVIEW_FILE = "review.json";

/** `files` are reviewed; `context` loads in every variant and is never proposed, such as a file of boundaries. */
const ReviewSchema = z.strictObject({
  files: z.array(z.string().min(1)).min(1),
  context: z.array(z.string().min(1)).default([]),
});

interface PlannedSection extends RouteNoteSection {
  file: string;
  /** The entry's whole text with this section cut. */
  without: string;
}

interface PlannedEntry {
  entry: string;
  sets: StoredSet[];
  taskCount: number;
  text: string;
  /** The context files alone; null when the entry has none. */
  contextText: string | null;
  sections: PlannedSection[];
  reasons: string[];
}

function reviewPath(path: string, somaHome: string): string {
  return path.startsWith("~/") ? join(homedir(), path.slice(2)) : resolve(somaHome, path);
}

/**
 * The real directories a review may read: the Soma home's instruction directories, each
 * installed skill (a link in `skills` may lead out of the home), the projected Claude
 * Code rules, and the store. The text goes to a model, so nothing else is read.
 */
function instructionRoots(options: RouteNoteJobOptions): string[] {
  const skills = join(options.somaHome, "skills");
  const installed = existsSync(skills) ? readdirSync(skills).map((name) => join(skills, name)).filter((dir) => existsSync(join(dir, "SKILL.md"))) : [];
  return [skills, ...installed, join(options.somaHome, "policy"), join(options.somaHome, "profile"), join(homedir(), ".claude", "rules", "soma"), options.store]
    .filter((dir) => existsSync(dir)).map((dir) => realpathSync(dir));
}

function isInstructionFile(realPath: string, roots: readonly string[]): boolean {
  return extname(realPath) === ".md" && statSync(realPath).isFile() && roots.some((root) => isInsidePath(realPath, root));
}

function planEntry(entry: string, options: RouteNoteJobOptions, roots: readonly string[]): PlannedEntry {
  const blocked = (reasons: string[]): PlannedEntry => ({ entry, sets: [], taskCount: 0, text: "", contextText: null, sections: [], reasons });
  const { files, context } = parseJsonFile(join(options.store, entry, REVIEW_FILE), "review file", ReviewSchema).value;
  const resolved = [...files, ...context].map((shown) => ({ shown, path: reviewPath(shown, options.somaHome) }));
  const sets = storedSets(options.store, entry);
  const missing = [...missingFiles(sets), ...resolved.filter(({ path }) => !existsSync(path)).map(({ path }) => "no file " + path)];
  if (missing.length > 0) return blocked(missing);
  const real = resolved.map(({ shown, path }) => ({ shown, path: realpathSync(path) }));
  const outside = real.filter(({ path }) => !isInstructionFile(path, roots));
  if (outside.length > 0) return blocked(outside.map(({ shown }) => "not a markdown file in an instruction directory: " + shown));
  const taskCount = countTasks(sets);
  const texts = real.map(({ path }) => readFileSync(path, "utf8"));
  const sections = files.flatMap((file, index) => reviewableSections(texts[index]).map((section) => ({
    ...section, file, without: texts.map((text, at) => (at === index ? withoutSections(text, [section]) : text)).join("\n"),
  })));
  return { entry, sets, taskCount, text: texts.join("\n"), contextText: context.length > 0 ? texts.slice(files.length).join("\n") : null, sections, reasons: [] };
}

/** The stored entries that name files to review, with the sections a run would cut. An unusable entry carries its reasons. */
export function planSectionReview(options: RouteNoteJobOptions): PlannedEntry[] {
  const entries = readdirSync(options.store, { withFileTypes: true })
    .filter((item) => item.isDirectory() && existsSync(join(options.store, item.name, REVIEW_FILE)))
    .map((item) => item.name).sort();
  if (entries.length === 0) return [];
  const roots = instructionRoots(options);
  return entries.map((entry) => {
    try {
      return planEntry(entry, options, roots);
    } catch (error) {
      if (!(error instanceof AblationUsageError)) throw error;
      return { entry, sets: [], taskCount: 0, text: "", contextText: null, sections: [], reasons: [error.message] };
    }
  });
}

/**
 * Compares the entry's whole text with its context alone first, or with no
 * instructions when it has no context. Without lift the tasks cannot tell a useful line from an idle one, so no section is run.
 */
async function reviewEntry(plan: PlannedEntry, options: RouteNoteJobOptions, ablate: Ablate): Promise<SectionVerdict[]> {
  const whole = { entry: plan.entry, file: null, heading: null, line: null, lastLine: null, with: null, without: null, runs: 0, reasons: [], report: null };
  if (plan.reasons.length > 0) return [{ ...whole, status: "could-not-run", reasons: plan.reasons }];
  const work = join(options.out, "sections", plan.entry);
  const full = { label: "whole", text: plan.text };
  const lift = await ablatePair(join(work, "lift"), plan.sets, full, plan.contextText === null ? { label: NO_INSTRUCTIONS, text: null } : { label: "context-only", text: plan.contextText }, options, ablate);
  if ("reasons" in lift) return [{ ...whole, status: "could-not-run", reasons: lift.reasons, report: lift.report }];
  if (lift.with.mean_score <= lift.without.mean_score) return [{ ...whole, ...lift, status: "no-lift" }];
  const verdicts: SectionVerdict[] = [];
  for (const [index, section] of plan.sections.entries()) {
    const where = { entry: plan.entry, file: section.file, heading: section.heading, line: section.line, lastLine: section.endLine - 1 };
    const result = await ablatePair(join(work, "section-" + String(index + 1)), plan.sets, full, { label: "without-section", text: section.without }, options, ablate);
    verdicts.push("reasons" in result
      ? { ...whole, ...where, status: "could-not-run", reasons: result.reasons, report: result.report }
      : { ...whole, ...where, ...result, status: judgeNotes(result.with, result.without) });
  }
  return verdicts;
}

/** What a run would review and how many worker runs it needs at most; starts none. */
export function renderPlan(skills: readonly SkillPlan[], plans: readonly PlannedEntry[], options: RouteNoteJobOptions): string {
  const lines = ["# Review plan for " + options.model, "", "## Route notes", ""];
  let total = 0;
  const reviewed = skills.filter((plan) => plan.status !== "skipped");
  for (const plan of reviewed) {
    if (plan.status === "could-not-run") {
      lines.push("- " + plan.skill + ": could not run: " + plan.reasons.join("; "));
      continue;
    }
    const runs = plan.taskCount * options.repeats * 2;
    total += runs;
    lines.push("- " + plan.skill + ": " + String(plan.taskCount) + " task(s), " + String(runs) + " worker runs, " + noteList(plan.notes));
  }
  if (reviewed.length === 0) lines.push("No skill has route notes for this model.");
  lines.push("", "## Sections of stored entries", "");
  for (const plan of plans) {
    if (plan.reasons.length > 0) {
      lines.push("- " + plan.entry + ": could not run: " + plan.reasons.join("; "));
      continue;
    }
    const runs = plan.taskCount * options.repeats * 2 * (plan.sections.length + 1);
    total += runs;
    lines.push("- " + plan.entry + ": " + String(plan.taskCount) + " task(s), " + String(plan.sections.length) + " section(s), at most " + String(runs) + " worker runs");
    for (const section of plan.sections) lines.push("  - " + section.file + ":" + lineRange(section.line, section.endLine - 1) + " \"" + section.heading + "\"");
  }
  if (plans.length === 0) lines.push("No stored entry has a " + REVIEW_FILE + ".");
  lines.push("", "At most " + String(total) + " worker runs, each with one judge run. An entry without lift stops after its first comparison.");
  return lines.join("\n") + "\n";
}

function lineRange(first: number, last: number): string {
  return String(first) + "-" + String(last);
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
  const verdicts: SkillVerdict[] = [];
  for (const plan of planSkillReview(skills, options)) verdicts.push(await reviewSkill(plan, options, ablate));
  const sections: SectionVerdict[] = [];
  for (const plan of planSectionReview(options)) sections.push(...(await reviewEntry(plan, options, ablate)));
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
    sections,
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
  lines.push(...renderSections(proposal.sections));
  return lines.join("\n") + "\n";
}

function sectionPlace(verdict: SectionVerdict): string {
  if (verdict.file === null || verdict.line === null || verdict.lastLine === null) return "whole text";
  return verdict.file + ":" + lineRange(verdict.line, verdict.lastLine) + " \"" + (verdict.heading ?? "") + "\"";
}

function renderSections(sections: readonly SectionVerdict[]): string[] {
  const lines: string[] = [];
  const table = (title: string, status: SectionVerdict["status"]): void => {
    lines.push("", "## " + title, "");
    const rows = sections.filter((verdict) => verdict.status === status);
    if (rows.length === 0) {
      lines.push("None.");
      return;
    }
    lines.push("| Entry | Lines | Runs per variant | Score with | Score without | Side effects with | Side effects without | Report |", "|---|---|---|---|---|---|---|---|");
    for (const row of rows) {
      lines.push("| " + [row.entry, sectionPlace(row), String(row.runs), row.with?.mean_score.toFixed(2) ?? "-", row.without?.mean_score.toFixed(2) ?? "-", String(row.with?.side_effect_count ?? "-"), String(row.without?.side_effect_count ?? "-"), row.report ?? "-"].map(cell).join(" | ") + " |");
    }
  };
  table("Lines to delete: no difference measured", "deletable");
  table("Lines that still help: keep", "still-helps");
  table("No lift from the whole text: harder tasks, or a case for retiring it", "no-lift");
  lines.push("", "## Sections that could not run: not deletable", "");
  const blocked = sections.filter((verdict) => verdict.status === "could-not-run");
  if (blocked.length === 0) lines.push("None.");
  for (const row of blocked) lines.push("- " + row.entry + ", " + sectionPlace(row) + ": " + row.reasons.join("; ") + (row.report === null ? "" : " Report: " + row.report));
  return lines;
}

// ---------------------------------------------------------------------------
// CLI
// ---------------------------------------------------------------------------

export const USAGE =
  "Usage: bun run route-notes --skills <dir> --model <id> [--store <dir>] [--judge-model <id>] [--repeats <n>] " +
  "[--timeout-ms <n>] [--judge-timeout-ms <n>] [--out <dir>] [--soma-home <dir>] [--claude-bin <path>] [--dry-run]";

const VALUE_FLAGS = new Set(["--skills", "--model", "--store", "--judge-model", "--repeats", "--timeout-ms", "--judge-timeout-ms", "--out", "--soma-home", "--claude-bin"]);

function positiveInt(value: string, flag: string): number {
  const parsed = Number(value);
  if (!Number.isInteger(parsed) || parsed < 1) throw new AblationUsageError(flag + " must be a positive integer, got: " + value);
  return parsed;
}

export function parseArgs(argv: readonly string[], cwd: string = process.cwd(), env: Record<string, string | undefined> = process.env): { options: RouteNoteJobOptions; claudeBin: string; dryRun: boolean } {
  const values = new Map<string, string>();
  let dryRun = false;
  for (let index = 0; index < argv.length; index += 1) {
    const arg = argv[index];
    if (arg === "--dry-run") {
      dryRun = true;
      continue;
    }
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
    dryRun,
    options: {
      somaHome,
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

/** Exit 0 when every reviewed route note and section was ablated, 1 when any could not run, 2 when the job is refused. */
export async function main(argv: readonly string[], ablate?: Ablate, cwd: string = process.cwd()): Promise<number> {
  try {
    const parsed = parseArgs(argv, cwd);
    if (parsed.dryRun) {
      if (!existsSync(parsed.options.store)) throw new AblationUsageError("stored-ablation directory not found: " + parsed.options.store);
      const skills = planSkillReview(findSkills(parsed.options.skillsRoot), parsed.options);
      const entries = planSectionReview(parsed.options);
      process.stdout.write(renderPlan(skills, entries, parsed.options));
      return skills.some((plan) => plan.status === "could-not-run") || entries.some((plan) => plan.reasons.length > 0) ? 1 : 0;
    }
    const runner: Ablate = ablate ?? ((options) => runAblation(options, { worker: claudeWorker(parsed.claudeBin), judge: claudeJudge(parsed.claudeBin) }));
    const proposal = await runRouteNoteJob(parsed.options, runner);
    process.stdout.write(renderProposal(proposal));
    process.stdout.write("\nProposal: " + join(parsed.options.out, "proposal.md") + "\n");
    return [...proposal.skills, ...proposal.sections].some((verdict) => verdict.status === "could-not-run") ? 1 : 0;
  } catch (error) {
    if (error instanceof AblationUsageError) {
      process.stderr.write(error.message + "\n");
      return 2;
    }
    throw error;
  }
}

if (import.meta.main) process.exit(await main(process.argv.slice(2)));
