import { harvestSessions } from "../../flows/lifecycle/index";
import { addOpinion, addOpinionEvidence, captureFailure, completeSessionProgress, createSessionProgress, formatCountsShell, getSomaCounts, listOpinions, listSessionProgress, recordSessionBlocker, recordSessionDecision, recordSessionHandoff, recordSessionNextStep, recordSessionWork, resumeSessionProgress, showOpinion, synthesizeLearningPatterns } from "../../tools/learning/index";
import type { EvidenceType, OpinionCategory } from "../../tools/learning/index";
import { HOME_FLAGS, flagError, flagTable, flagUsage, oneOfUsage, parseFlags } from "../flags";
import { readHomes, readKnownFlags } from "./tool-flags";

const PERIOD_FLAGS = flagTable({ "--week": {}, "--month": {}, "--all": {} });
const DRY_RUN_FLAGS = flagTable({ "--dry-run": {} });
const CAPTURE_FLAGS = flagTable({ "--allow-remote-inference": {} });
const SELECTION_FLAGS = flagTable({ "--recent": { value: "<n>", parse: Number }, "--all": {}, "--session": { value: "<id>" } });
const SOURCE_FLAGS = flagTable({ "--session-dir": { value: "<dir>" }, ...DRY_RUN_FLAGS });
const ADD_FLAGS = flagTable({
  "--category": { value: "<communication|technical|relationship|work_style>", parse: (value) => value as OpinionCategory },
});
const EVIDENCE_FLAGS = flagTable({
  "--supporting": { value: "<description>" },
  "--counter": { value: "<description>" },
  "--confirmation": { value: "<description>" },
  "--contradiction": { value: "<description>" },
}) satisfies Record<`--${EvidenceType}`, unknown>;
const EVIDENCE_TYPES = Object.keys(EVIDENCE_FLAGS).map((flag) => flag.slice(2) as EvidenceType);
const METRICS_FLAGS = flagTable({ "--shell": {}, "--single": { value: "<key>" }, ...HOME_FLAGS });

const HOMES = flagUsage(HOME_FLAGS);
const CAPTURE_USAGE = `Usage: soma learning capture-failure <transcript-path> <rating> <summary> [detailed-context] ${flagUsage(CAPTURE_FLAGS)}`;
const ADD_USAGE = `Usage: soma opinion add <statement> ${flagUsage(ADD_FLAGS)}`;
const EVIDENCE_CHOICE = Object.keys(EVIDENCE_FLAGS).join("|");
const SHOW_USAGE = "Usage: soma opinion show <statement>";

export const LEARNING_COMMAND_HELP = {
  learning: {
    usage: "Usage: soma learning <synthesize|capture-failure|harvest> ...",
    subcommands: {
      synthesize: `Usage: soma learning synthesize ${oneOfUsage(PERIOD_FLAGS)} ${flagUsage(DRY_RUN_FLAGS)} ${HOMES}`,
      "capture-failure": `${CAPTURE_USAGE} ${HOMES}`,
      harvest: `Usage: soma learning harvest ${oneOfUsage(SELECTION_FLAGS)} ${flagUsage(SOURCE_FLAGS)} ${HOMES} (default: work registry; --session-dir: raw transcript JSONL)`,
    },
  },
  opinion: {
    usage: "Usage: soma opinion <add|evidence|list|show> ...",
    subcommands: {
      add: `${ADD_USAGE} ${HOMES}`,
      evidence: `Usage: soma opinion evidence <statement> (${EVIDENCE_CHOICE}) <description> ${HOMES}`,
      list: `Usage: soma opinion list ${HOMES}`,
      show: `${SHOW_USAGE} ${HOMES}`,
    },
  },
  metrics: { usage: `Usage: soma metrics ${flagUsage(METRICS_FLAGS)}` },
  session: { usage: "Usage: soma session <create|decision|work|blocker|next|handoff|resume|list|complete> ..." },
};

export async function runLearningCli(args: string[]): Promise<string> {
  const { homes: options, local } = readHomes(args);
  const action = local[0];
  if (action === "synthesize") {
    const { month, all, dryRun } = readKnownFlags({ ...PERIOD_FLAGS, ...DRY_RUN_FLAGS }, local);
    const result = await synthesizeLearningPatterns(month ? "month" : all ? "all" : "week", { ...options, dryRun });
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
    const positional: string[] = [];
    const { allowRemoteInference } = parseFlags(CAPTURE_FLAGS, local.slice(1), flagError, (argument) => { positional.push(argument); });
    const [transcriptPath, ratingValue, sentimentSummary, detailedContext] = positional;
    if (!transcriptPath || !ratingValue || !sentimentSummary) {
      throw new Error(CAPTURE_USAGE);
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
    const { recent, all, session, sessionDir, dryRun } = readKnownFlags({ ...SELECTION_FLAGS, ...SOURCE_FLAGS, ...HOME_FLAGS }, args);
    if (recent !== undefined && (!Number.isFinite(recent) || recent < 0)) {
      throw new Error("--recent must be a non-negative finite number.");
    }
    const learnings = await harvestSessions({
      ...options,
      recent,
      all,
      dryRun,
      sessionId: session,
      sessionDir,
    });
    return `soma learning harvest - ${learnings.length} learning(s)\n${learnings.map((learning) => learning.path ?? `${learning.category}/${learning.type}/${learning.sessionId}`).join("\n")}${learnings.length ? "\n" : ""}`;
  }
  throw new Error(LEARNING_COMMAND_HELP.learning.usage);
}

export async function runOpinionCli(args: string[]): Promise<string> {
  const { homes: options, local } = readHomes(args);
  const action = local[0];
  if (action === "add") {
    const statement = local[1];
    if (!statement) throw new Error(ADD_USAGE);
    const { category } = readKnownFlags({ ...ADD_FLAGS, ...HOME_FLAGS }, args);
    const opinion = await addOpinion(statement, category, options);
    return `added opinion: ${opinion.statement} (${opinion.category}, ${opinion.confidence.toFixed(2)})\n`;
  }
  if (action === "evidence") {
    const statement = local[1];
    if (!statement) throw new Error(`Usage: soma opinion evidence <statement> ${EVIDENCE_CHOICE} <description>`);
    const given = readKnownFlags({ ...EVIDENCE_FLAGS, ...HOME_FLAGS }, args);
    const type = EVIDENCE_TYPES.find((candidate) => given[candidate] !== undefined);
    const description = type && given[type];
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
    if (!statement) throw new Error(SHOW_USAGE);
    const opinion = await showOpinion(statement, options);
    if (!opinion) throw new Error(`Opinion not found: ${statement}`);
    return JSON.stringify(opinion, null, 2) + "\n";
  }
  throw new Error(LEARNING_COMMAND_HELP.opinion.usage);
}

export async function runMetricsCli(args: string[]): Promise<string> {
  const { homes: options } = readHomes(args);
  const { shell, single } = readKnownFlags(METRICS_FLAGS, args);
  const counts = await getSomaCounts(options);
  if (single !== undefined) {
    const key = single as keyof typeof counts;
    if (!(key in counts)) throw new Error(`Unknown metric: ${key}`);
    return `${counts[key]}\n`;
  }
  if (shell) return formatCountsShell(counts);
  return JSON.stringify(counts) + "\n";
}

export async function runSessionCli(args: string[]): Promise<string> {
  const { homes: options, local } = readHomes(args);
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
  throw new Error(LEARNING_COMMAND_HELP.session.usage);
}
