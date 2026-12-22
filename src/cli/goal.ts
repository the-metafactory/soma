import { spawnSync } from "node:child_process";
import { readSync } from "node:fs";
import { randomUUID } from "node:crypto";
import { homedir } from "node:os";
import { isAbsolute, join, resolve } from "node:path";
import type { ZodType } from "zod";
import {
  activateGoalRecord, addGoalRecord, listGoalRecords, missingActionableGoalFields, missingActionableGoalFieldsMessage, setGoalStatus,
  type ActionableGoalField, type AddGoalOptions, type InactiveGoalStatus,
} from "../goal-records";
import {
  activeItemLimitPublicParams,
  announceRefusal,
  FEED_SENSOR_DEFAULTS,
  isProposalHash,
  queueSensorParams,
  rateSensorParams,
  resolveGoalSensorSource,
  weeklyOutputParams,
  resolveTimezone,
  runActiveItemLimitSensor,
  runFeedSensor,
  runGoalAnnounce,
  runGoalOutline,
  runGoalSweep,
  runQueueSensor,
  runRateSensor,
} from "../flows/goals/index";
import {
  type ActiveItemLimitOptions,
  type ActiveItemSensorDeps,
  type FeedSensorDeps,
  type FeedSensorOptions,
  type GoalAcceptDeps,
  type GoalAnnounceDeps,
  type GoalAnnounceOptions,
  type GoalOutlineDeps,
  type GoalOutlineOptions,
  type GoalProposeDeps,
  type GoalProposeOptions,
  type GoalSensorSource,
  type GoalSweepDeps,
  type QueueSensorDeps,
  type QueueSensorOptions,
  type RateSensorDeps,
  type RateSensorOptions,
  type WeeklyOutputParams,
  type WeeklyOutputSensorDeps,
} from "../flows/goals/index";
import { defaultSomaHome, type SomaPathsOptions } from "../core/index";
import { loadSomaConfig } from "../home/index";
import { SomaCliError } from "./errors";
import { FlagFault, HOME_FLAGS, flagTable, flagUsage, parseFlags, usageErrors } from "./flags";

const GOAL_ACTIONS = ["add", "activate", "set-status", "list", "catalog", "projects", "project-edit", "project", "sense", "outline", "announce", "kinds", "sweep", "propose"] as const;
type GoalAction = typeof GOAL_ACTIONS[number];

/** `soma goal project set`: one project row, written through the `project-edit` engine. */
export interface ProjectSetOptions {
  id: string;
  title?: string;
  lifecycle?: string;
  parent?: string;
  addGoals: string[];
  upgrade: boolean;
}

export interface ParsedGoalArgs {
  command: "goal";
  action: GoalAction;
  options: SomaPathsOptions & {
    id?: string;
    status?: InactiveGoalStatus;
    /** `goal sweep --timezone`; unset falls back to config.yaml, then the system zone. */
    timezone?: string;
    add: AddGoalOptions;
    includeWording: boolean;
    json?: boolean;
    feed?: FeedSensorOptions;
    queue?: QueueSensorOptions;
    rate?: RateSensorOptions;
    weeklyOutput?: WeeklyOutputParams;
    activeItems?: ActiveItemLimitOptions;
    outline?: GoalOutlineOptions;
    announce?: GoalAnnounceOptions;
    propose?: GoalProposeOptions;
    acceptHash?: string;
    projectSet?: ProjectSetOptions;
  };
}

const ACTIVATIONS_DIRECTORY_HELP = "(REFLEX_ACTIVATIONS_DIR overrides goals.activations_dir in <soma-home>/config.yaml; default: ~/.config/reflex/personal-activations)";

/** A blank value leaves the flag unset, so a required flag is reported as missing. */
const nonBlank = (value: string) => value.trim() ? value : undefined;

const ACCEPT_FLAGS = flagTable({ "--accept": { value: "<hash>", required: true, once: true, parse: proposalHash } });
/** ISC-8: a direct add reports these together, with a valueless flag counted as missing. */
const ACTIONABLE_FLAGS = flagTable({
  "--sensor": { value: "<activation-id>", required: "by-caller", emptyWhenMissing: true },
  "--mechanism": { value: "<text>", required: "by-caller", emptyWhenMissing: true },
  "--first-move": { value: "<text>", required: "by-caller", emptyWhenMissing: true },
}) satisfies Record<ActionableGoalField["flag"], unknown>;
const ADD_FLAGS = flagTable({
  "--wording": { value: "<text>", required: "by-caller" },
  ...ACTIONABLE_FLAGS,
  "--supports": { value: "M<n>", repeat: true },
  "--review-by": { value: "YYYY-MM-DD" },
});
const LIST_FLAGS = flagTable({ "--wording": {}, ...HOME_FLAGS });
const KINDS_FLAGS = flagTable({ "--json": {}, ...HOME_FLAGS });
const SWEEP_FLAGS = flagTable({ "--timezone": { value: "<iana>", parse: knownTimezone }, ...HOME_FLAGS });
/** The private-JSON verbs take exactly these two flags. */
const PRIVATE_JSON_FLAGS = flagTable({
  "--wording": { required: true, once: true },
  "--soma-home": { value: "<canonical-absolute-directory>", required: true, once: true, parse: canonicalDirectory },
});
const PROJECT_SET_FLAGS = flagTable({
  "--id": { value: "P<id>", required: true },
  "--title": { value: "<text>" },
  "--lifecycle": { value: "<draft|active|paused|completed|archived>" },
  "--parent": { value: "P<id>" },
  "--add-goal": { value: "G<n>", repeat: true },
  "--upgrade": {},
  "--confirm": { required: "by-caller" },
  ...HOME_FLAGS,
});
const PROPOSE_FLAGS = flagTable({
  "--wording": { value: "<text>", required: true, parse: nonBlank },
  "--hint": { value: "<text>" },
  "--param": { value: "<key=value>", repeat: true, parse: keyValue },
  "--json": {},
  ...HOME_FLAGS,
});
const ANNOUNCE_FLAGS = flagTable({
  "--goal": { value: "G<n>", required: true },
  "--url": { value: "<https-url>", required: true },
  "--channels": { value: "<a,b,...>", required: true, parse: channelList },
  ...HOME_FLAGS,
});
const OUTLINE_FLAGS = flagTable({
  "--goal": { value: "G<n>", required: true, parse: nonBlank },
  "--tana-tag": { value: "<tag>", required: true, parse: nonBlank },
  "--drafts-dir": { value: "<dir>", required: true, parse: nonBlank },
  "--days": { value: "7", parse: Number },
  "--slot-minutes": { value: "<n>", parse: Number },
  ...HOME_FLAGS,
});
const FEED_FLAGS = flagTable({
  "--goal": { value: "G<n>", required: true },
  "--url": { value: "<https-url>", required: true },
  // The sensor refuses anything that is not a positive integer.
  "--window-days": { value: String(FEED_SENSOR_DEFAULTS.windowDays), parse: Number },
  "--min": { value: String(FEED_SENSOR_DEFAULTS.min), parse: Number },
  "--link-match": { value: "<substring>" },
  ...HOME_FLAGS,
});
// The other sensors' params schemas report what is missing.
const QUEUE_FLAGS = flagTable({
  "--goal": { value: "G<n>", required: "by-caller" },
  "--source": { value: "ranger-escalations", required: "by-caller" },
  "--max": { value: "<n>", required: "by-caller", parse: Number },
  "--route": { value: "escalate-hitl|provisioning" },
  ...HOME_FLAGS,
});
const RATE_FLAGS = flagTable({
  "--goal": { value: "G<n>", required: "by-caller" },
  "--source": { value: "ranger-escalations", required: "by-caller" },
  "--min": { value: "<n>", required: "by-caller", parse: Number },
  "--window-workdays": { value: "<n>", required: "by-caller", parse: Number },
  "--timezone": { value: "<iana>" },
  "--route": { value: "escalate-hitl|provisioning" },
  ...HOME_FLAGS,
});
const ACTIVE_ITEM_LIMIT_FLAGS = flagTable({
  "--goal": { value: "G<n>", required: "by-caller" },
  "--max": { value: "<n>", required: "by-caller", parse: Number },
  "--snapshot-weekday": { value: "<0-6>", parse: Number },
  ...HOME_FLAGS,
});
const WEEKLY_OUTPUT_FLAGS = flagTable({
  "--goal": { value: "G<n>", required: "by-caller" },
  "--path": { value: "<relative-path-with-{week}>", required: "by-caller" },
  "--due-weekday": { value: "<0-6>", required: "by-caller", parse: Number },
  "--due-time": { value: "<HH:MM>", required: "by-caller" },
  "--timezone": { value: "<iana>" },
  ...HOME_FLAGS,
});

export const GOAL_COMMAND_HELP = {
  usage: `Usage: soma goal <${GOAL_ACTIONS.join("|")}> ... ${flagUsage(HOME_FLAGS)} ${ACTIVATIONS_DIRECTORY_HELP}`,
  subcommands: {
    propose: `Usage: soma goal propose ${flagUsage(PROPOSE_FLAGS)}`,
    add: `Usage: soma goal add (${flagUsage(ACCEPT_FLAGS)} | ${flagUsage(ADD_FLAGS)}) ${flagUsage(HOME_FLAGS)}`,
    activate: `Usage: soma goal activate G<n> ${flagUsage(HOME_FLAGS)} ${ACTIVATIONS_DIRECTORY_HELP}`,
    "set-status": `Usage: soma goal set-status G<n> <paused|achieved|dropped|draft> ${flagUsage(HOME_FLAGS)}`,
    "project-edit": `Usage: soma goal project-edit ${flagUsage(PRIVATE_JSON_FLAGS)} (private JSON on stdin)`,
    project: `Usage: soma goal project set ${flagUsage(PROJECT_SET_FLAGS)}  (a new project needs --title and --lifecycle; --title - reads the title from stdin, out of shell history and process listings; --upgrade rewrites a version-1 projects.yaml as version 2)`,
    projects: `Usage: soma goal projects ${flagUsage(PRIVATE_JSON_FLAGS)} (private JSON)`,
    catalog: `Usage: soma goal catalog ${flagUsage(PRIVATE_JSON_FLAGS)} (private JSON)`,
    list: `Usage: soma goal list ${flagUsage(LIST_FLAGS)}`,
    kinds: `Usage: soma goal kinds ${flagUsage(KINDS_FLAGS)}`,
    sweep: `Usage: soma goal sweep ${flagUsage(SWEEP_FLAGS)} ${ACTIVATIONS_DIRECTORY_HELP} (SOMA_PRINCIPAL unset: print checks without publishing)`,
    sense: [
      `Usage: soma goal sense feed ${flagUsage(FEED_FLAGS)}`,
      `soma goal sense queue ${flagUsage(QUEUE_FLAGS)}`,
      `soma goal sense rate ${flagUsage(RATE_FLAGS)}`,
      `soma goal sense active-item-limit ${flagUsage(ACTIVE_ITEM_LIMIT_FLAGS)} (SOMA_PRINCIPAL unset: nothing is published)`,
      `soma goal sense weekly-output ${flagUsage(WEEKLY_OUTPUT_FLAGS)}`,
      "queue and rate --source also accepts a goals.sources name from <soma-home>/config.yaml; rate and weekly-output --timezone default to its timezone key, then the system zone; weekly-output's --path is relative to the soma home and {week} is the due week's Monday (YYYY-MM-DD)",
    ].join("\n       "),
    outline: `Usage: soma goal outline ${flagUsage(OUTLINE_FLAGS)} (SOMA_PRINCIPAL unset: nothing is published)`,
    announce: `Usage: soma goal announce ${flagUsage(ANNOUNCE_FLAGS)} (drafts only; SOMA_PRINCIPAL unset: no ledger publication)`,
  },
};

function proposalHash(value: string): string {
  if (!isProposalHash(value)) throw new FlagFault("invalid", "--accept requires a SHA-256 hex digest");
  return value;
}

function knownTimezone(value: string): string {
  if (!rateSensorParams.shape.timezone.safeParse(value).success) throw new FlagFault("invalid", "invalid --timezone");
  return value;
}

function canonicalDirectory(value: string): string | undefined {
  return isAbsolute(value) && resolve(value) === value && value !== "/" && !value.includes("\0") ? value : undefined;
}

function keyValue(value: string): [key: string, value: string] {
  const equal = value.indexOf("=");
  if (equal < 1 || equal === value.length - 1 || !/^[a-z][a-z0-9_.-]*$/.test(value.slice(0, equal))) {
    throw new FlagFault("invalid", "--param requires key=value");
  }
  return [value.slice(0, equal), value.slice(equal + 1)];
}

function channelList(value: string): string[] {
  return [...new Set(value.split(",").map((channel) => channel.trim()))];
}

type GoalOptions = ParsedGoalArgs["options"];

/** The verbs that predate exit 2 for usage errors: an unknown argument or a missing value exits 1. */
function olderUsageErrors(action: "add" | "activate" | "set-status" | "list" | "kinds" | "sweep"): (fault: FlagFault) => Error {
  const standard = usageErrors(`soma goal ${action}`, GOAL_COMMAND_HELP.subcommands[action]);
  return (fault) => {
    if (fault.kind === "unknown") return new Error(`Unsupported argument for goal ${action}. ${GOAL_COMMAND_HELP.usage}`);
    if (fault.kind === "missing-value") return new Error(`${fault.message}.`);
    return standard(fault);
  };
}

function parseAddArgs(rest: string[]): Partial<GoalOptions> {
  if (rest.includes("--accept")) {
    const usage = usageErrors("soma goal add", GOAL_COMMAND_HELP.subcommands.add);
    const { accept, ...homes } = parseFlags({ ...ACCEPT_FLAGS, ...HOME_FLAGS }, rest, (fault) =>
      usage(fault.kind === "unknown" ? "--accept cannot be combined with goal fields or unsupported arguments" : fault));
    return { ...homes, acceptHash: accept };
  }
  const report = olderUsageErrors("add");
  const { homeDir, somaHome, wording, ...fields } = parseFlags({ ...ADD_FLAGS, ...HOME_FLAGS }, rest, report);
  if (!wording) throw new Error("goal add requires --wording");
  // ISC-8: a goal says how it is measured, what moves it and what happens next.
  const missing = missingActionableGoalFields(fields);
  if (missing.length > 0) throw report(new FlagFault("required", missingActionableGoalFieldsMessage(missing)));
  return { homeDir, somaHome, add: { ...fields, wording } };
}

function goalId(id: string | undefined): string {
  if (!id || !/^G\d+$/.test(id)) throw new Error("Goal id must match G<n>");
  return id;
}

function parseSetStatusArgs([id, status, ...rest]: string[]): Partial<GoalOptions> {
  const checkedId = goalId(id);
  if (status !== "paused" && status !== "achieved" && status !== "dropped" && status !== "draft") {
    throw new Error("set-status accepts paused, achieved, dropped or draft; use activate to become active");
  }
  return { ...parseFlags(HOME_FLAGS, rest, olderUsageErrors("set-status")), id: checkedId, status };
}

function parsePrivateJsonArgs(action: "catalog" | "projects" | "project-edit", rest: string[]): Partial<GoalOptions> {
  const { somaHome } = parseFlags(PRIVATE_JSON_FLAGS, rest, () => new SomaCliError(GOAL_COMMAND_HELP.subcommands[action], 2));
  return { somaHome, includeWording: true };
}

function parseProjectSetArgs([subcommand, ...rest]: string[]): Partial<GoalOptions> {
  const usage = usageErrors("soma goal project", GOAL_COMMAND_HELP.subcommands.project);
  if (subcommand !== "set") throw usage("the only subcommand is set");
  const { homeDir, somaHome, confirm, addGoal, ...set } = parseFlags(PROJECT_SET_FLAGS, rest, usage);
  // The JSON contract carries `confirmed: true`; the terminal spelling is --confirm.
  if (!confirm) throw usage("--confirm is required to write projects.yaml");
  return { homeDir, somaHome, projectSet: { ...set, addGoals: addGoal } };
}

function parseProposeArgs(rest: string[]): Partial<GoalOptions> {
  const { homeDir, somaHome, json, param, ...propose } = parseFlags(PROPOSE_FLAGS, rest, usageErrors("soma goal propose", GOAL_COMMAND_HELP.subcommands.propose));
  const params: Record<string, string> = Object.create(null) as Record<string, string>;
  for (const [key, value] of param) params[key] = value;
  return { homeDir, somaHome, json, propose: { ...propose, params } };
}

function parseAnnounceArgs(rest: string[]): Partial<GoalOptions> {
  const usage = usageErrors("soma goal announce", GOAL_COMMAND_HELP.subcommands.announce);
  const { homeDir, somaHome, ...announce } = parseFlags(ANNOUNCE_FLAGS, rest, usage);
  const refused = announceRefusal(announce);
  if (refused) throw usage(refused);
  return { homeDir, somaHome, announce };
}

function parseOutlineArgs(rest: string[]): Partial<GoalOptions> {
  const usage = usageErrors("soma goal outline", GOAL_COMMAND_HELP.subcommands.outline);
  const { homeDir, somaHome, days = 7, ...outline } = parseFlags(OUTLINE_FLAGS, rest, usage);
  const { goal, slotMinutes } = outline;
  if (!/^G\d+$/.test(goal)) throw usage("--goal must match G<n>");
  if (!Number.isSafeInteger(days) || days < 1) throw usage("--days must be a positive integer");
  if (slotMinutes !== undefined && (!Number.isSafeInteger(slotMinutes) || slotMinutes < 1)) {
    throw usage("--slot-minutes must be a positive integer");
  }
  return { homeDir, somaHome, outline: { ...outline, days } };
}

/** Check a sensor's flags against its params schema; a refusal names the flags, never their values. */
function sensorParams<Params>(schema: ZodType<Params>, input: Record<string, unknown>, usage: (reason: string) => Error): Params {
  const parsed = schema.safeParse(input);
  if (parsed.success) return parsed.data;
  const fields = [...new Set(parsed.error.issues.map((issue) => issue.path[0] ?? "params"))];
  throw usage(`invalid or missing ${fields.map((field) => `--${String(field).replaceAll("_", "-")}`).join(", ")}`);
}

/** Usage errors exit 2, like the sensors' own refusals. */
function parseSenseArgs([kind, ...rest]: string[]): Partial<GoalOptions> {
  const usageFor = (sensor: string) => usageErrors(`soma goal sense ${sensor}`, GOAL_COMMAND_HELP.subcommands.sense);
  switch (kind) {
    case "feed": {
      const { homeDir, somaHome, ...feed } = parseFlags(FEED_FLAGS, rest, usageFor(kind));
      return { homeDir, somaHome, feed: { ...FEED_SENSOR_DEFAULTS, ...feed } };
    }
    case "queue": {
      const usage = usageFor(kind);
      const { homeDir, somaHome, ...input } = parseFlags(QUEUE_FLAGS, rest, usage);
      const queue = sensorParams(queueSensorParams, input, usage);
      // Keep an omitted --route unset, so a declared source without routes can refuse an explicit one.
      return { homeDir, somaHome, queue: input.route === undefined ? { ...queue, route: undefined } : queue };
    }
    case "rate": {
      const usage = usageFor(kind);
      const { homeDir, somaHome, windowWorkdays, ...input } = parseFlags(RATE_FLAGS, rest, usage);
      const rate = sensorParams(rateSensorParams, { ...input, window_workdays: windowWorkdays }, usage);
      return { homeDir, somaHome, rate: input.route === undefined ? { ...rate, route: undefined } : rate };
    }
    case "weekly-output": {
      const usage = usageFor(kind);
      const { homeDir, somaHome, dueWeekday, dueTime, ...input } = parseFlags(WEEKLY_OUTPUT_FLAGS, rest, usage);
      return { homeDir, somaHome, weeklyOutput: sensorParams(weeklyOutputParams, { ...input, due_weekday: dueWeekday, due_time: dueTime }, usage) };
    }
    case "active-item-limit": {
      const usage = () => usageFor(kind)("invalid arguments");
      const { homeDir, somaHome, snapshotWeekday, ...input } = parseFlags(ACTIVE_ITEM_LIMIT_FLAGS, rest, usage);
      return { homeDir, somaHome, activeItems: sensorParams(activeItemLimitPublicParams, { ...input, snapshot_weekday: snapshotWeekday }, usage) };
    }
    default:
      throw usageFor("feed")("unsupported sensor kind");
  }
}

const PARSE_ACTION: Record<GoalAction, (rest: string[]) => Partial<GoalOptions>> = {
  add: parseAddArgs,
  activate: ([id, ...rest]) => ({ id: goalId(id), ...parseFlags(HOME_FLAGS, rest, olderUsageErrors("activate")) }),
  "set-status": parseSetStatusArgs,
  list: (rest) => {
    const { wording, ...homes } = parseFlags(LIST_FLAGS, rest, olderUsageErrors("list"));
    return { ...homes, includeWording: wording };
  },
  catalog: (rest) => parsePrivateJsonArgs("catalog", rest),
  projects: (rest) => parsePrivateJsonArgs("projects", rest),
  "project-edit": (rest) => parsePrivateJsonArgs("project-edit", rest),
  project: parseProjectSetArgs,
  sense: parseSenseArgs,
  outline: parseOutlineArgs,
  announce: parseAnnounceArgs,
  kinds: (rest) => parseFlags(KINDS_FLAGS, rest, olderUsageErrors("kinds")),
  sweep: (rest) => parseFlags(SWEEP_FLAGS, rest, olderUsageErrors("sweep")),
  propose: parseProposeArgs,
};

function isGoalAction(action: string | undefined): action is GoalAction {
  return (GOAL_ACTIONS as readonly (string | undefined)[]).includes(action);
}

export function parseGoalArgs(args: string[]): ParsedGoalArgs {
  const [command, action, ...rest] = args;
  if (command !== "goal" || !isGoalAction(action)) throw new Error(GOAL_COMMAND_HELP.usage);
  return { command, action, options: { add: { wording: "", supports: [] }, includeWording: false, ...PARSE_ACTION[action](rest) } };
}

export async function runGoalCli(
  parsed: ParsedGoalArgs,
  dependencies: { activationsDir?: string; env?: Readonly<Record<string, string | undefined>>; feedSensor?: Partial<FeedSensorDeps>; activeItemSensor?: Partial<ActiveItemSensorDeps>; rateSensor?: Partial<RateSensorDeps>; queueSensor?: Partial<QueueSensorDeps>; weeklyOutputSensor?: Partial<WeeklyOutputSensorDeps>; outline?: Partial<GoalOutlineDeps>; announce?: Partial<GoalAnnounceDeps>; sweep?: Partial<GoalSweepDeps>; propose?: Partial<GoalProposeDeps>; accept?: GoalAcceptDeps } = {},
): Promise<string> {
  const { action, options } = parsed;
  if (action === "catalog" || action === "projects" || action === "project-edit") {
    if (!options.includeWording || !options.somaHome) throw new SomaCliError(GOAL_COMMAND_HELP.subcommands[action], 2);
    if (action === "project-edit") {
      const { editProjects } = await import("./project-edit");
      return editProjects(options.somaHome);
    }
    if (action === "projects") {
      const { projectCatalog } = await import("./project-catalog");
      return projectCatalog(options.somaHome);
    }
    const { goalCatalog } = await import("./goal-catalog");
    return goalCatalog(options.somaHome);
  }
  const goalsDir = join(defaultSomaHome(options), "profile", "goals");
  switch (action) {
    case "project": {
      if (!options.projectSet) throw new SomaCliError(GOAL_COMMAND_HELP.subcommands.project, 2);
      return setProject(defaultSomaHome(options), options.projectSet);
    }
    case "propose": {
      if (!options.propose) throw new SomaCliError(GOAL_COMMAND_HELP.subcommands.propose, 2);
      const { proposeGoal, formatGoalProposal, formatGoalProposalJson } = await import("../flows/goals/index");
      const config = await loadSomaConfig(options);
      // Baselines read the journal the scheduled sensor will read, relocated or not.
      const journal = resolveGoalSensorSource("ranger-escalations", { homeDir: options.homeDir, sources: config.goals?.sources });
      const result = await proposeGoal({
        ...dependencies.propose, ...options.propose, somaHome: defaultSomaHome(options),
        baselineDeps: {
          homeDir: options.homeDir, somaHome: defaultSomaHome(options), journalPath: journal?.path, timezone: config.timezone,
          ...dependencies.propose?.baselineDeps,
        },
      });
      const output = options.json ? formatGoalProposalJson(result) : formatGoalProposal(result);
      if (result.outcome === "validation_failed") throw new SomaCliError(output, 1);
      return output;
    }
    case "sweep": {
      const lines: string[] = [];
      const result = await runGoalSweep({
        somaHome: defaultSomaHome(options), env: dependencies.env,
        timezone: resolveTimezone(options.timezone, options.timezone === undefined ? (await loadSomaConfig(options)).timezone : undefined),
        activationsDir: dependencies.activationsDir ?? (dependencies.env ?? process.env).REFLEX_ACTIVATIONS_DIR
          ?? await goalActivationsDir(options),
        ...dependencies.sweep, stdout: (line) => lines.push(line),
      });
      if (result.exitCode !== 0) {
        // Preserve the unaffected checks on stdout even if another check failed.
        console.log(lines.join("\n"));
        throw new SomaCliError("soma goal sweep: one or more checks or publications failed", result.exitCode);
      }
      return lines.join("\n");
    }
    case "announce": {
      if (!options.announce) throw new SomaCliError(GOAL_COMMAND_HELP.subcommands.announce, 2);
      const lines: string[] = [];
      const result = await runGoalAnnounce({
        ...options.announce, somaHome: defaultSomaHome(options), env: dependencies.env,
        ...dependencies.announce, stdout: (line) => lines.push(line),
        stderr: dependencies.announce?.stderr ?? (() => undefined),
      });
      if (result.exitCode !== 0) throw new SomaCliError(result.error ?? "soma goal announce failed", result.exitCode);
      return lines.join("\n");
    }
    case "outline": {
      if (!options.outline) throw new SomaCliError(GOAL_COMMAND_HELP.subcommands.outline, 2);
      const lines: string[] = [];
      const result = await runGoalOutline({
        ...options.outline, somaHome: defaultSomaHome(options), env: dependencies.env,
        ...dependencies.outline, stdout: (line) => lines.push(line),
        // The executable CLI reports SomaCliError to stderr once.
        stderr: dependencies.outline?.stderr ?? (() => undefined),
      });
      if (result.exitCode !== 0) throw new SomaCliError(result.error ?? "soma goal outline failed", result.exitCode);
      return lines.join("\n");
    }
    case "kinds": {
      // Keep catalog/Zod loading off the other goal commands' startup path.
      const { listGoalKinds } = await import("../flows/goals/index");
      const kinds = listGoalKinds();
      return options.json ? JSON.stringify(kinds, null, 2)
        : kinds.map((kind) => `${kind.id}\t${kind.role}\t${kind.description}`).join("\n");
    }
    case "sense": {
      if (options.activeItems) {
        const lines: string[] = [];
        const result = await runActiveItemLimitSensor(options.activeItems, {
          somaHome: defaultSomaHome(options), ...dependencies.activeItemSensor, stdout: (line) => lines.push(line),
        });
        if (result.exitCode !== 0) throw new SomaCliError(result.error ?? "soma goal sense active-item-limit failed", result.exitCode);
        return lines.join("\n");
      }
      if (options.rate) {
        const lines: string[] = [];
        const config = await loadSomaConfig(options);
        const source = goalSensorSource("rate", options.rate.source, options.rate.route, config, options);
        const timezone = resolveTimezone(options.rate.timezone, config.timezone);
        const result = await runRateSensor({ ...options.rate, timezone }, source, {
          somaHome: defaultSomaHome(options),
          ...dependencies.rateSensor,
          stdout: (line) => lines.push(line),
        });
        if (result.exitCode !== 0) throw new SomaCliError(result.error ?? "soma goal sense rate failed", result.exitCode);
        return lines.join("\n");
      }
      if (options.weeklyOutput) {
        const lines: string[] = [];
        const { runWeeklyOutputSensor } = await import("../flows/goals/index");
        const timezone = resolveTimezone(options.weeklyOutput.timezone, (await loadSomaConfig(options)).timezone);
        const result = await runWeeklyOutputSensor({ ...options.weeklyOutput, timezone }, {
          somaHome: defaultSomaHome(options),
          ...dependencies.weeklyOutputSensor,
          stdout: (line) => lines.push(line),
        });
        if (result.exitCode !== 0) throw new SomaCliError(result.error ?? "soma goal sense weekly-output failed", result.exitCode);
        return lines.join("\n");
      }
      if (options.queue) {
        const lines: string[] = [];
        const config = await loadSomaConfig(options);
        const source = goalSensorSource("queue", options.queue.source, options.queue.route, config, options);
        const result = await runQueueSensor(options.queue, source, {
          somaHome: defaultSomaHome(options),
          ...dependencies.queueSensor,
          stdout: (line) => lines.push(line),
        });
        if (result.exitCode !== 0) throw new SomaCliError(result.error ?? "soma goal sense queue failed", result.exitCode);
        return lines.join("\n");
      }
      if (!options.feed) throw new SomaCliError(GOAL_COMMAND_HELP.subcommands.sense, 2);
      const lines: string[] = [];
      const result = await runFeedSensor(options.feed, {
        somaHome: defaultSomaHome(options),
        ...dependencies.feedSensor,
        stdout: (line) => lines.push(line),
      });
      if (result.exitCode !== 0) throw new SomaCliError(result.error ?? "soma goal sense feed failed", result.exitCode);
      return lines.join("\n");
    }
    case "add": {
      if (options.acceptHash !== undefined) {
        const { acceptGoalProposal } = await import("../flows/goals/index");
        const result = await acceptGoalProposal(goalsDir, options.acceptHash, dependencies.accept);
        return [result.goalId, ...result.activationIds].join("\n");
      }
      return addGoalRecord(goalsDir, options.add);
    }
    case "activate": {
      if (!options.id) throw new Error("Goal id must match G<n>");
      const activationIds = await activateGoalRecord(goalsDir, options.id, dependencies.activationsDir
        ?? (dependencies.env ?? process.env).REFLEX_ACTIVATIONS_DIR ?? await goalActivationsDir(options));
      return [
        ...(activationIds.length === 0 ? [] : [
          `Installed activations: ${activationIds.join(", ")}`,
          "Warning: the first reading may send a text.",
        ]),
        `${options.id}: active`,
      ].join("\n");
    }
    case "set-status":
      if (!options.id) throw new Error("Goal id must match G<n>");
      if (!options.status) throw new Error("Goal status is required");
      await setGoalStatus(goalsDir, options.id, options.status);
      return `${options.id}: ${options.status}`;
    case "list":
      return (await listGoalRecords(goalsDir)).map((goal) =>
        `${goal.id}\t${goal.status}\tsupports: [${goal.supports.join(", ")}]\tsensor: ${goal.sensor ?? "-"}`
        + (options.includeWording ? `\t${goal.wording}` : ""),
      ).join("\n");
  }
}

interface ProjectEditResponse {
  status: string;
  revision?: string;
  projects?: ({ id: string; effectiveGoals?: string[] } & Record<string, unknown>)[];
  requiresUpgrade?: number;
}

/**
 * Send one request to `soma goal project-edit` over its JSON stdin contract, so
 * the terminal flags share its lock, revision check and receipt with no copy.
 */
function callProjectEdit(somaHome: string, request: unknown): ProjectEditResponse {
  const result = spawnSync(process.execPath, [join(import.meta.dir, "..", "cli.ts"), "goal", "project-edit", "--wording", "--soma-home", somaHome], {
    input: JSON.stringify(request), encoding: "utf8",
  });
  if (result.error) throw new SomaCliError(`soma goal project set: the project-edit engine did not run: ${result.error.message}`, 1);
  if (result.status !== 0) throw new SomaCliError(`soma goal project set: ${result.stderr.trim() || "the project-edit engine failed"}`, 1);
  return JSON.parse(result.stdout) as ProjectEditResponse;
}

const PROJECT_EDIT_FAILURES: Partial<Record<string, string>> = {
  conflict: "conflict: projects.yaml changed between the read and the write; run the command again",
  invalid: "invalid: the project graph refused this row (an unknown parent or goal, or a cycle)",
  unavailable: "unavailable: projects.yaml could not be read or written",
};

/** The project-edit engine refuses a request over 256 KiB, so a longer title could never be written. */
const MAX_STDIN_TITLE_BYTES = 256 * 1024;

function readTitleFromStdin(id: string): string {
  const bytes = Buffer.alloc(MAX_STDIN_TITLE_BYTES + 1);
  let size = 0;
  while (size < bytes.length) {
    const count = readSync(0, bytes, size, bytes.length - size, null);
    if (count === 0) break;
    size += count;
  }
  if (size === bytes.length) throw new SomaCliError(`soma goal project set ${id}: the title on stdin is longer than ${MAX_STDIN_TITLE_BYTES} bytes`, 2);
  return bytes.subarray(0, size).toString("utf8").replace(/\r?\n$/, "");
}

async function setProject(somaHome: string, set: ProjectSetOptions): Promise<string> {
  const failed = (status: string, code: 1 | 2 = 1) => new SomaCliError(`soma goal project set ${set.id}: ${status}`, code);
  const title = set.title === "-" ? readTitleFromStdin(set.id) : set.title;
  const current = callProjectEdit(somaHome, { version: 1, op: "read" });
  if ((current.status !== "missing" && current.status !== "ready") || current.revision === undefined) {
    throw failed(PROJECT_EDIT_FAILURES[current.status] ?? current.status);
  }
  if (current.requiresUpgrade === 1 && !set.upgrade) {
    throw failed("projects.yaml is version 1; pass --upgrade to rewrite it as version 2", 2);
  }
  const existing = current.projects?.find((row) => row.id === set.id);
  if (existing === undefined && (title === undefined || set.lifecycle === undefined)) {
    throw failed("a new project needs --title and --lifecycle", 2);
  }
  const { effectiveGoals: _effective, ...base } = existing ?? { id: set.id, parent: null, contributesTo: [], addGoals: [], excludeGoals: [] };
  const project = {
    ...base,
    ...(title === undefined ? {} : { title }),
    ...(set.lifecycle === undefined ? {} : { lifecycle: set.lifecycle }),
    ...(set.parent === undefined ? {} : { parent: set.parent }),
    addGoals: [...new Set([...(base.addGoals as string[]), ...set.addGoals])].sort(),
  };
  const { editableProject } = await import("./project-catalog");
  const checked = editableProject.safeParse(project);
  if (!checked.success) {
    const fields = [...new Set(checked.error.issues.map((issue) => String(issue.path[0] ?? "project")))];
    throw failed(`invalid ${fields.join(", ")}`, 2);
  }
  const written = callProjectEdit(somaHome, {
    version: 1, requestId: randomUUID(), expectedRevision: current.revision, confirmed: true, project,
    ...(current.requiresUpgrade === 1 ? { upgradeFrom: 1 } : {}),
  });
  if (written.status !== "applied" || written.revision === undefined) throw failed(PROJECT_EDIT_FAILURES[written.status] ?? written.status);
  return `${set.id}: ${existing === undefined ? "created" : "updated"} (revision ${written.revision})`;
}

/** Unknown names and a --route on a source without routes are refused before any read, with exit 2. */
function goalSensorSource(
  sensor: "queue" | "rate",
  name: string,
  route: string | undefined,
  config: Awaited<ReturnType<typeof loadSomaConfig>>,
  options: SomaPathsOptions,
): GoalSensorSource {
  const source = resolveGoalSensorSource(name, { homeDir: options.homeDir, sources: config.goals?.sources });
  // Do not echo the name: a source name can describe private work.
  if (source === undefined) {
    throw new SomaCliError(`soma goal sense ${sensor}: unknown --source; declare it under goals.sources in <soma-home>/config.yaml`, 2);
  }
  if (route !== undefined && source.type !== "ranger-escalations") {
    throw new SomaCliError(`soma goal sense ${sensor}: --route applies only to ranger-escalations sources`, 2);
  }
  return source;
}

async function goalActivationsDir(options: SomaPathsOptions): Promise<string> {
  const homeDir = options.homeDir ?? homedir();
  const configured = (await loadSomaConfig(options)).goals?.activations_dir;
  if (configured === undefined) return join(homeDir, ".config", "reflex", "personal-activations");
  if (configured === "~") return resolve(homeDir);
  if (configured.startsWith("~/")) return resolve(homeDir, configured.slice(2));
  return resolve(defaultSomaHome(options), configured);
}
