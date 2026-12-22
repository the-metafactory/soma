import { harvestSessions } from "../../flows/lifecycle/index";
import { addOpinion, addOpinionEvidence, captureFailure, completeSessionProgress, createSessionProgress, formatCountsShell, getSomaCounts, listOpinions, listSessionProgress, recordSessionBlocker, recordSessionDecision, recordSessionHandoff, recordSessionNextStep, recordSessionWork, resumeSessionProgress, showOpinion, synthesizeLearningPatterns } from "../../tools/learning/index";
import type { EvidenceType, LearningToolOptions, OpinionCategory } from "../../tools/learning/index";

function readOption(args: string[], index: number, name: string): string {
  const value = args[index + 1];
  if (!value || value.startsWith("--")) throw new Error(`${name} requires a value.`);
  return value;
}

function commonOptions(args: string[]): LearningToolOptions {
  const options: LearningToolOptions = {};
  for (let index = 0; index < args.length; index += 1) {
    if (args[index] === "--home-dir") options.homeDir = readOption(args, index, "--home-dir");
    if (args[index] === "--soma-home") options.somaHome = readOption(args, index, "--soma-home");
  }
  return options;
}

function stripCommon(args: string[]): string[] {
  const stripped: string[] = [];
  for (let index = 0; index < args.length; index += 1) {
    if (args[index] === "--home-dir" || args[index] === "--soma-home") {
      index += 1;
      continue;
    }
    stripped.push(args[index]);
  }
  return stripped;
}

/** Every occurrence must have a value, also one that is not used. */
function valueFlags<Flag extends string>(args: string[], ...flags: Flag[]): Partial<Record<Flag, string>> {
  const values: Partial<Record<Flag, string>> = {};
  args.forEach((arg, index) => {
    const flag = flags.find((name) => name === arg);
    if (flag === undefined) return;
    values[flag] = readOption(args, index, flag);
  });
  return values;
}

export async function runLearningCli(args: string[]): Promise<string> {
  const options = commonOptions(args);
  const local = stripCommon(args);
  const action = local[0];
  if (action === "synthesize") {
    const period = local.includes("--month") ? "month" : local.includes("--all") ? "all" : "week";
    const result = await synthesizeLearningPatterns(period, { ...options, dryRun: local.includes("--dry-run") });
    return [
      `soma learning synthesize - ${result.period}`,
      `ratings: ${result.totalRatings}`,
      `average: ${result.avgRating.toFixed(1)}`,
      `frustrations: ${result.frustrations.length}`,
      `successes: ${result.successes.length}`,
      result.path ? `report: ${result.path}` : "dry-run: report not written",
      "",
    ].join("\n");
  }
  if (action === "capture-failure") {
    const allowRemoteInference = local.includes("--allow-remote-inference");
    const [transcriptPath, ratingValue, sentimentSummary, detailedContext] = local.slice(1).filter((item) => item !== "--allow-remote-inference");
    if (!transcriptPath || !ratingValue || !sentimentSummary) {
      throw new Error("Usage: soma learning capture-failure <transcript-path> <rating> <summary> [detailed-context] [--allow-remote-inference]");
    }
    const rating = Number(ratingValue);
    if (!Number.isFinite(rating)) {
      throw new Error("capture-failure rating must be a finite number.");
    }
    const result = await captureFailure({
      ...options,
      transcriptPath,
      rating,
      sentimentSummary,
      detailedContext,
      allowRemoteInference,
    });
    return result.path ? `${result.path}\n` : "failure capture skipped\n";
  }
  if (action === "harvest") {
    const values = valueFlags(args, "--recent", "--session", "--session-dir");
    const recent = values["--recent"] === undefined ? undefined : Number(values["--recent"]);
    if (recent !== undefined && (!Number.isFinite(recent) || recent < 0)) {
      throw new Error("--recent must be a non-negative finite number.");
    }
    const learnings = await harvestSessions({
      ...options,
      recent,
      all: local.includes("--all"),
      dryRun: local.includes("--dry-run"),
      sessionId: values["--session"],
      sessionDir: values["--session-dir"],
    });
    return `soma learning harvest - ${learnings.length} learning(s)\n${learnings.map((learning) => learning.path ?? `${learning.category}/${learning.type}/${learning.sessionId}`).join("\n")}${learnings.length ? "\n" : ""}`;
  }
  throw new Error("Usage: soma learning <synthesize|capture-failure|harvest> ...");
}

export async function runOpinionCli(args: string[]): Promise<string> {
  const options = commonOptions(args);
  const local = stripCommon(args);
  const action = local[0];
  if (action === "add") {
    const statement = local[1];
    if (!statement) throw new Error("Usage: soma opinion add <statement> [--category <communication|technical|relationship|work_style>]");
    const opinion = await addOpinion(statement, (valueFlags(args, "--category")["--category"] ?? "relationship") as OpinionCategory, options);
    return `added opinion: ${opinion.statement} (${opinion.category}, ${opinion.confidence.toFixed(2)})\n`;
  }
  if (action === "evidence") {
    const statement = local[1];
    if (!statement) throw new Error("Usage: soma opinion evidence <statement> --supporting|--counter|--confirmation|--contradiction <description>");
    const types: EvidenceType[] = ["supporting", "counter", "confirmation", "contradiction"];
    const values = valueFlags(args, ...types.map((type) => `--${type}` as const));
    const type = types.find((candidate) => values[`--${candidate}`] !== undefined);
    const description = type && values[`--${type}`];
    if (!type || !description) throw new Error("Opinion evidence requires --supporting, --counter, --confirmation, or --contradiction.");
    const result = await addOpinionEvidence(statement, type, description, options);
    return `updated opinion: ${result.opinion.statement}\nconfidence: ${result.oldConfidence.toFixed(2)} -> ${result.opinion.confidence.toFixed(2)}\n`;
  }
  if (action === "list") {
    const opinions = await listOpinions(options);
    return `${opinions.map((opinion) => `${opinion.confidence.toFixed(2)} ${opinion.category} ${opinion.statement}`).join("\n")}${opinions.length ? "\n" : ""}`;
  }
  if (action === "show") {
    const statement = local[1];
    if (!statement) throw new Error("Usage: soma opinion show <statement>");
    const opinion = await showOpinion(statement, options);
    if (!opinion) throw new Error(`Opinion not found: ${statement}`);
    return JSON.stringify(opinion, null, 2) + "\n";
  }
  throw new Error("Usage: soma opinion <add|evidence|list|show> ...");
}

export async function runMetricsCli(args: string[]): Promise<string> {
  const options = commonOptions(args);
  const local = stripCommon(args);
  const single = valueFlags(args, "--single")["--single"];
  const counts = await getSomaCounts(options);
  if (single !== undefined) {
    const key = single as keyof typeof counts;
    if (!(key in counts)) throw new Error(`Unknown metric: ${key}`);
    return `${counts[key]}\n`;
  }
  if (local.includes("--shell")) return formatCountsShell(counts);
  return JSON.stringify(counts) + "\n";
}

export async function runSessionCli(args: string[]): Promise<string> {
  const options = commonOptions(args);
  const local = stripCommon(args);
  const [action, project, ...rest] = local;
  if (action === "create" && project) {
    const progress = await createSessionProgress(project, rest, options);
    return `created session: ${progress.project}\n`;
  }
  if (action === "decision" && project && rest[0]) return `recorded decision: ${(await recordSessionDecision(project, rest[0], options)).project}\n`;
  if (action === "work" && project && rest[0]) return `recorded work: ${(await recordSessionWork(project, rest[0], options)).project}\n`;
  if (action === "blocker" && project && rest[0]) return `recorded blocker: ${(await recordSessionBlocker(project, rest[0], options)).project}\n`;
  if (action === "next" && project && rest[0]) return `recorded next step: ${(await recordSessionNextStep(project, rest[0], options)).project}\n`;
  if (action === "handoff" && project && rest[0]) return `recorded handoff: ${(await recordSessionHandoff(project, rest[0], options)).project}\n`;
  if (action === "resume" && project) return `${await resumeSessionProgress(project, options)}\n`;
  if (action === "complete" && project) return `completed session: ${(await completeSessionProgress(project, options)).project}\n`;
  if (action === "list") {
    const records = await listSessionProgress(options);
    return `${records.map((record) => `${record.project} ${record.status} ${record.updated}`).join("\n")}${records.length ? "\n" : ""}`;
  }
  throw new Error("Usage: soma session <create|decision|work|blocker|next|handoff|resume|list|complete> ...");
}
