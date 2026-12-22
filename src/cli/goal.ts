import { spawnSync } from "node:child_process";
import { readSync } from "node:fs";
import { randomUUID } from "node:crypto";
import { homedir } from "node:os";
import { isAbsolute, join, resolve } from "node:path";
import {
  ACTIONABLE_GOAL_FIELDS, activateGoalRecord, addGoalRecord, listGoalRecords, missingActionableGoalFields, missingActionableGoalFieldsMessage, setGoalStatus,
  type AddGoalOptions, type InactiveGoalStatus,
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
import { readOption } from "./parse-utils";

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

export const GOAL_COMMAND_HELP = {
  usage: `Usage: soma goal <${GOAL_ACTIONS.join("|")}> ... [--home-dir <dir>] [--soma-home <dir>] ${ACTIVATIONS_DIRECTORY_HELP}`,
  subcommands: {
    propose: "Usage: soma goal propose --wording <text> [--hint <text>] [--param <key=value>]... [--json] [--home-dir <dir>] [--soma-home <dir>]",
    add: "Usage: soma goal add (--accept <hash> | --wording <text> --sensor <activation-id> --mechanism <text> --first-move <text> [--supports M<n>...] [--review-by YYYY-MM-DD]) [--home-dir <dir>] [--soma-home <dir>]",
    activate: `Usage: soma goal activate G<n> [--home-dir <dir>] [--soma-home <dir>] ${ACTIVATIONS_DIRECTORY_HELP}`,
    "set-status": "Usage: soma goal set-status G<n> <paused|achieved|dropped|draft> [--home-dir <dir>] [--soma-home <dir>]",
    "project-edit": "Usage: soma goal project-edit --wording --soma-home <canonical-absolute-directory> (private JSON on stdin)",
    project: "Usage: soma goal project set --id P<id> [--title <text>] [--lifecycle <draft|active|paused|completed|archived>] [--parent P<id>] [--add-goal G<n>]... [--upgrade] --confirm [--home-dir <dir>] [--soma-home <dir>]  (a new project needs --title and --lifecycle; --title - reads the title from stdin, out of shell history and process listings; --upgrade rewrites a version-1 projects.yaml as version 2)",
    projects: "Usage: soma goal projects --wording --soma-home <canonical-absolute-directory> (private JSON)",
    catalog: "Usage: soma goal catalog --wording --soma-home <canonical-absolute-directory> (private JSON)",
    list: "Usage: soma goal list [--wording] [--home-dir <dir>] [--soma-home <dir>]",
    kinds: "Usage: soma goal kinds [--json] [--home-dir <dir>] [--soma-home <dir>]",
    sweep: `Usage: soma goal sweep [--timezone <iana>] [--home-dir <dir>] [--soma-home <dir>] ${ACTIVATIONS_DIRECTORY_HELP} (SOMA_PRINCIPAL unset: print checks without publishing)`,
    sense: `Usage: soma goal sense feed --goal G<n> --url <https-url> [--window-days ${FEED_SENSOR_DEFAULTS.windowDays}] [--min ${FEED_SENSOR_DEFAULTS.min}] [--link-match <substring>] [--home-dir <dir>] [--soma-home <dir>]\n       soma goal sense queue --goal G<n> --source ranger-escalations --max <n> [--route escalate-hitl|provisioning] [--home-dir <dir>] [--soma-home <dir>]\n       soma goal sense rate --goal G<n> --source ranger-escalations --min <n> --window-workdays <n> [--timezone <iana>] [--route escalate-hitl|provisioning] [--home-dir <dir>] [--soma-home <dir>]\n       soma goal sense active-item-limit --goal G<n> --max <n> [--snapshot-weekday <0-6>] [--home-dir <dir>] [--soma-home <dir>] (SOMA_PRINCIPAL unset: nothing is published)\n       soma goal sense weekly-output --goal G<n> --path <relative-path-with-{week}> --due-weekday <0-6> --due-time <HH:MM> [--timezone <iana>] [--home-dir <dir>] [--soma-home <dir>]\n       queue and rate --source also accepts a goals.sources name from <soma-home>/config.yaml; rate and weekly-output --timezone default to its timezone key, then the system zone; weekly-output's --path is relative to the soma home and {week} is the due week's Monday (YYYY-MM-DD)`,
    outline: "Usage: soma goal outline --goal G<n> --tana-tag <tag> --drafts-dir <dir> [--days 7] [--slot-minutes <n>] [--home-dir <dir>] [--soma-home <dir>] (SOMA_PRINCIPAL unset: nothing is published)",
    announce: "Usage: soma goal announce --goal G<n> --url <https-url> --channels <a,b,...> [--home-dir <dir>] [--soma-home <dir>] (drafts only; SOMA_PRINCIPAL unset: no ledger publication)",
  },
};

function parseAcceptArgs(rest: string[], options: ParsedGoalArgs["options"]): void {
  const usage = (reason: string) => new SomaCliError(`soma goal add: ${reason}. ${GOAL_COMMAND_HELP.subcommands.add}`, 2);
  for (let index = 0; index < rest.length; index++) {
    const arg = rest[index];
    if (!["--accept", "--home-dir", "--soma-home"].includes(arg)) throw usage("--accept cannot be combined with goal fields or unsupported arguments");
    const value = rest[++index];
    if (!value || value.startsWith("--")) throw usage(`${arg} requires a value`);
    if (arg === "--accept") {
      if (options.acceptHash !== undefined) throw usage("--accept may only be supplied once");
      if (!isProposalHash(value)) throw usage("--accept requires a SHA-256 hex digest");
      options.acceptHash = value;
    }
    if (arg === "--home-dir") options.homeDir = value;
    if (arg === "--soma-home") options.somaHome = value;
  }
}

/** Usage errors exit 2. Never echo a value: a title is private wording. */
function parseProjectSetArgs(rest: string[], options: ParsedGoalArgs["options"]): void {
  const usage = (reason: string) => new SomaCliError(`soma goal project: ${reason}. ${GOAL_COMMAND_HELP.subcommands.project}`, 2);
  if (rest.shift() !== "set") throw usage("the only subcommand is set");
  const set: Partial<ProjectSetOptions> & { addGoals: string[]; upgrade: boolean } = { addGoals: [], upgrade: false };
  let confirmed = false;
  for (let index = 0; index < rest.length; index++) {
    const arg = rest[index];
    const value = () => {
      const next = rest[++index];
      if (!next || next.startsWith("--")) throw usage(`${arg} requires a value`);
      return next;
    };
    switch (arg) {
      case "--confirm": confirmed = true; break;
      case "--upgrade": set.upgrade = true; break;
      case "--id": set.id = value(); break;
      case "--title": set.title = value(); break;
      case "--lifecycle": set.lifecycle = value(); break;
      case "--parent": set.parent = value(); break;
      case "--add-goal": set.addGoals.push(value()); break;
      case "--home-dir": options.homeDir = value(); break;
      case "--soma-home": options.somaHome = value(); break;
      default: throw usage("unsupported argument");
    }
  }
  if (set.id === undefined) throw usage("--id is required");
  // The JSON contract carries `confirmed: true`; the terminal spelling is --confirm.
  if (!confirmed) throw usage("--confirm is required to write projects.yaml");
  options.projectSet = { ...set, id: set.id };
}

function parseProposeArgs(rest: string[], options: ParsedGoalArgs["options"]): void {
  const usage = (reason: string) => new SomaCliError(`soma goal propose: ${reason}. ${GOAL_COMMAND_HELP.subcommands.propose}`, 2);
  const propose: GoalProposeOptions = { wording: "" };
  const params: Record<string, string> = Object.create(null) as Record<string, string>;
  for (let index = 0; index < rest.length; index++) {
    const arg = rest[index];
    if (arg === "--json") { options.json = true; continue; }
    if (!["--wording", "--hint", "--param", "--home-dir", "--soma-home"].includes(arg)) throw usage("unsupported argument");
    const value = rest[++index];
    if (!value || value.startsWith("--")) throw usage(`${arg} requires a value`);
    if (arg === "--wording") propose.wording = value;
    if (arg === "--hint") propose.hint = value;
    if (arg === "--home-dir") options.homeDir = value;
    if (arg === "--soma-home") options.somaHome = value;
    if (arg === "--param") {
      const equal = value.indexOf("=");
      if (equal < 1 || equal === value.length - 1 || !/^[a-z][a-z0-9_.-]*$/.test(value.slice(0, equal))) throw usage("--param requires key=value");
      params[value.slice(0, equal)] = value.slice(equal + 1);
    }
  }
  if (!propose.wording.trim()) throw usage("--wording is required");
  options.propose = { ...propose, params };
}

function parseAnnounceArgs(rest: string[], options: ParsedGoalArgs["options"]): void {
  const usage = (reason: string) => new SomaCliError(`soma goal announce: ${reason}. ${GOAL_COMMAND_HELP.subcommands.announce}`, 2);
  const announce: Partial<GoalAnnounceOptions> = {};
  for (let index = 0; index < rest.length; index++) {
    const arg = rest[index];
    const value = rest[index + 1];
    if (!["--goal", "--url", "--channels", "--home-dir", "--soma-home"].includes(arg)) throw usage("unsupported argument");
    if (!value || value.startsWith("--")) throw usage(`${arg} requires a value`);
    index++;
    if (arg === "--goal") announce.goal = value;
    if (arg === "--url") announce.url = value;
    if (arg === "--channels") announce.channels = [...new Set(value.split(",").map((channel) => channel.trim()))];
    if (arg === "--home-dir") options.homeDir = value;
    if (arg === "--soma-home") options.somaHome = value;
  }
  if (!announce.goal) throw usage("--goal is required");
  if (!announce.url) throw usage("--url is required");
  if (!announce.channels) throw usage("--channels is required");
  const complete = announce as GoalAnnounceOptions;
  const refused = announceRefusal(complete);
  if (refused) throw usage(refused);
  options.announce = complete;
}

function parseOutlineArgs(rest: string[], options: ParsedGoalArgs["options"]): void {
  const usage = (reason: string) => new SomaCliError(`soma goal outline: ${reason}. ${GOAL_COMMAND_HELP.subcommands.outline}`, 2);
  const outline: Partial<GoalOutlineOptions> = { days: 7 };
  for (let index = 0; index < rest.length; index++) {
    const arg = rest[index];
    const value = rest[index + 1];
    if (!["--goal", "--tana-tag", "--drafts-dir", "--days", "--slot-minutes", "--home-dir", "--soma-home"].includes(arg)) {
      throw usage("unsupported argument");
    }
    if (!value || value.startsWith("--")) throw usage(`${arg} requires a value`);
    index++;
    if (arg === "--goal") outline.goal = value;
    if (arg === "--tana-tag") outline.tanaTag = value;
    if (arg === "--drafts-dir") outline.draftsDir = value;
    if (arg === "--days") outline.days = Number(value);
    if (arg === "--slot-minutes") outline.slotMinutes = Number(value);
    if (arg === "--home-dir") options.homeDir = value;
    if (arg === "--soma-home") options.somaHome = value;
  }
  const { goal, tanaTag, draftsDir, days = 7, slotMinutes } = outline;
  if (!goal?.trim()) throw usage("--goal is required");
  if (!tanaTag?.trim()) throw usage("--tana-tag is required");
  if (!draftsDir?.trim()) throw usage("--drafts-dir is required");
  if (!/^G\d+$/.test(goal)) throw usage("--goal must match G<n>");
  if (!Number.isSafeInteger(days) || days < 1) throw usage("--days must be a positive integer");
  if (slotMinutes !== undefined && (!Number.isSafeInteger(slotMinutes) || slotMinutes < 1)) {
    throw usage("--slot-minutes must be a positive integer");
  }
  options.outline = { goal, tanaTag, draftsDir, days, ...(slotMinutes === undefined ? {} : { slotMinutes }) };
}

/** Usage errors exit 2, like the sensor's own refusals. */
function parseQueueArgs(rest: string[], options: ParsedGoalArgs["options"]): void {
  const usage = (reason: string) => new SomaCliError(`soma goal sense queue: ${reason}. ${GOAL_COMMAND_HELP.subcommands.sense}`, 2);
  const queue: Record<string, unknown> = {};
  for (let index = 0; index < rest.length; index++) {
    const arg = rest[index];
    if (!["--goal", "--source", "--max", "--route", "--home-dir", "--soma-home"].includes(arg)) throw usage("unsupported argument");
    const value = rest[++index];
    if (!value || value.startsWith("--")) throw usage(`${arg} requires a value`);
    if (arg === "--home-dir") options.homeDir = value;
    else if (arg === "--soma-home") options.somaHome = value;
    else queue[arg.slice(2)] = arg === "--max" ? Number(value) : value;
  }
  const parsed = queueSensorParams.safeParse(queue);
  if (!parsed.success) {
    const fields = [...new Set(parsed.error.issues.map((issue) => issue.path[0] ?? "params"))];
    throw usage(`invalid or missing ${fields.map((field) => `--${String(field)}`).join(", ")}`);
  }
  // Keep an omitted --route unset, so a declared source without routes can refuse an explicit one.
  options.queue = "route" in queue ? parsed.data : { ...parsed.data, route: undefined };
}

/** Usage errors exit 2, like the sensor's own refusals. */
function parseRateArgs(rest: string[], options: ParsedGoalArgs["options"]): void {
  const usage = (reason: string) => new SomaCliError(`soma goal sense rate: ${reason}. ${GOAL_COMMAND_HELP.subcommands.sense}`, 2);
  const rate: Record<string, unknown> = {};
  for (let index = 0; index < rest.length; index++) {
    const arg = rest[index];
    if (!["--goal", "--source", "--min", "--window-workdays", "--timezone", "--route", "--home-dir", "--soma-home"].includes(arg)) throw usage("unsupported argument");
    const value = rest[++index];
    if (!value || value.startsWith("--")) throw usage(`${arg} requires a value`);
    if (arg === "--home-dir") options.homeDir = value;
    else if (arg === "--soma-home") options.somaHome = value;
    else rate[arg.slice(2).replaceAll("-", "_")] = arg === "--min" || arg === "--window-workdays" ? Number(value) : value;
  }
  const parsed = rateSensorParams.safeParse(rate);
  if (!parsed.success) {
    const fields = [...new Set(parsed.error.issues.map((issue) => issue.path[0] ?? "params"))];
    throw usage(`invalid or missing ${fields.map((field) => `--${String(field).replaceAll("_", "-")}`).join(", ")}`);
  }
  options.rate = "route" in rate ? parsed.data : { ...parsed.data, route: undefined };
}

/** Usage errors exit 2, like the sensor's own refusals. */
function parseWeeklyOutputArgs(rest: string[], options: ParsedGoalArgs["options"]): void {
  const usage = (reason: string) => new SomaCliError(`soma goal sense weekly-output: ${reason}. ${GOAL_COMMAND_HELP.subcommands.sense}`, 2);
  const input: Record<string, unknown> = {};
  for (let index = 0; index < rest.length; index++) {
    const arg = rest[index];
    if (!["--goal", "--path", "--due-weekday", "--due-time", "--timezone", "--home-dir", "--soma-home"].includes(arg)) throw usage("unsupported argument");
    const value = rest[++index];
    if (!value || value.startsWith("--")) throw usage(`${arg} requires a value`);
    if (arg === "--home-dir") options.homeDir = value;
    else if (arg === "--soma-home") options.somaHome = value;
    else input[arg.slice(2).replaceAll("-", "_")] = arg === "--due-weekday" ? Number(value) : value;
  }
  const parsed = weeklyOutputParams.safeParse(input);
  if (!parsed.success) {
    const fields = [...new Set(parsed.error.issues.map((issue) => issue.path[0] ?? "params"))];
    throw usage(`invalid or missing ${fields.map((field) => `--${String(field).replaceAll("_", "-")}`).join(", ")}`);
  }
  options.weeklyOutput = parsed.data;
}

function parseSenseArgs(rest: string[], options: ParsedGoalArgs["options"]): void {
  const usage = (reason: string) => new SomaCliError(`soma goal sense feed: ${reason}. ${GOAL_COMMAND_HELP.subcommands.sense}`, 2);
  const kind = rest.shift();
  if (kind === "active-item-limit") {
    const input: Record<string, unknown> = {};
    const invalid = () => new SomaCliError("soma goal sense active-item-limit: invalid arguments. " + GOAL_COMMAND_HELP.subcommands.sense, 2);
    for (let i = 0; i < rest.length; i++) {
      const arg = rest[i];
      if (!["--goal", "--max", "--snapshot-weekday", "--home-dir", "--soma-home"].includes(arg)) throw invalid();
      const value = rest[++i];
      if (!value || value.startsWith("--")) throw invalid();
      if (arg === "--home-dir") options.homeDir = value;
      else if (arg === "--soma-home") options.somaHome = value;
      else input[arg.slice(2).replaceAll("-", "_")] = arg === "--goal" ? value : Number(value);
    }
    const parsed = activeItemLimitPublicParams.safeParse(input);
    if (!parsed.success) throw invalid();
    options.activeItems = parsed.data;
    return;
  }
  if (kind === "rate") {
    parseRateArgs(rest, options);
    return;
  }
  if (kind === "queue") {
    parseQueueArgs(rest, options);
    return;
  }
  if (kind === "weekly-output") {
    parseWeeklyOutputArgs(rest, options);
    return;
  }
  if (kind !== "feed") throw usage("unsupported sensor kind");
  const feed: Partial<FeedSensorOptions> = { ...FEED_SENSOR_DEFAULTS };
  for (let index = 0; index < rest.length; index++) {
    const arg = rest[index];
    const value = rest[index + 1];
    if (!["--goal", "--url", "--window-days", "--min", "--link-match", "--home-dir", "--soma-home"].includes(arg)) {
      // Do not echo unknown arguments, as for the other goal verbs.
      throw usage("unsupported argument");
    }
    if (!value || value.startsWith("--")) throw usage(`${arg} requires a value`);
    index++;
    if (arg === "--goal") feed.goal = value;
    if (arg === "--url") feed.url = value;
    if (arg === "--link-match") feed.linkMatch = value;
    // The sensor refuses anything that is not a positive integer.
    if (arg === "--window-days") feed.windowDays = Number(value);
    if (arg === "--min") feed.min = Number(value);
    if (arg === "--home-dir") options.homeDir = value;
    if (arg === "--soma-home") options.somaHome = value;
  }
  if (feed.goal === undefined) throw usage("--goal is required");
  if (feed.url === undefined) throw usage("--url is required");
  options.feed = feed as FeedSensorOptions;
}

export function parseGoalArgs(args: string[]): ParsedGoalArgs {
  const [command, action, ...rest] = args;
  if (command !== "goal" || !(GOAL_ACTIONS as readonly string[]).includes(action)) {
    throw new Error(GOAL_COMMAND_HELP.usage);
  }
  const options: ParsedGoalArgs["options"] = { add: { wording: "", supports: [] }, includeWording: false };
  if (action === "catalog" || action === "projects" || action === "project-edit") {
    const home = rest[0] === "--wording" && rest[1] === "--soma-home" ? rest[2]
      : rest[0] === "--soma-home" && rest[2] === "--wording" ? rest[1] : undefined;
    if (rest.length !== 3 || !home || !isAbsolute(home) || resolve(home) !== home || home === "/" || home.includes("\0")) {
      throw new SomaCliError(GOAL_COMMAND_HELP.subcommands[action], 2);
    }
    return { command, action, options: { ...options, somaHome: home, includeWording: true } };
  }
  if (action === "add" && rest.includes("--accept")) {
    parseAcceptArgs(rest, options);
    return { command: "goal", action, options };
  }
  if (action === "propose") {
    parseProposeArgs(rest, options);
    return { command: "goal", action, options };
  }
  if (action === "project") {
    parseProjectSetArgs(rest, options);
    return { command: "goal", action, options };
  }
  if (action === "announce") {
    parseAnnounceArgs(rest, options);
    return { command: "goal", action, options };
  }
  if (action === "outline") {
    parseOutlineArgs(rest, options);
    return { command: "goal", action, options };
  }
  if (action === "sense") {
    parseSenseArgs(rest, options);
    return { command: "goal", action, options };
  }
  if (action === "activate" || action === "set-status") {
    options.id = rest.shift();
    if (!options.id || !/^G\d+$/.test(options.id)) throw new Error("Goal id must match G<n>");
  }
  if (action === "set-status") {
    const status = rest.shift();
    if (status !== "paused" && status !== "achieved" && status !== "dropped" && status !== "draft") {
      throw new Error("set-status accepts paused, achieved, dropped or draft; use activate to become active");
    }
    options.status = status;
  }
  for (let index = 0; index < rest.length; index++) {
    const arg = rest[index];
    const actionable = action === "add" ? ACTIONABLE_GOAL_FIELDS.find((field) => field.flag === arg) : undefined;
    if (arg === "--home-dir" || arg === "--soma-home") {
      const value = readOption(rest, index++, arg);
      if (arg === "--home-dir") options.homeDir = value;
      else options.somaHome = value;
    } else if (arg === "--wording" && action === "list") {
      options.includeWording = true;
    } else if (arg === "--json" && action === "kinds") {
      options.json = true;
    } else if (arg === "--timezone" && action === "sweep") {
      const value = readOption(rest, index++, arg);
      if (!rateSensorParams.shape.timezone.safeParse(value).success) {
        throw new SomaCliError(`soma goal sweep: invalid --timezone. ${GOAL_COMMAND_HELP.subcommands.sweep}`, 2);
      }
      options.timezone = value;
    } else if (actionable) {
      // An empty or absent value is a missing field: the ISC-8 check below names it and exits 2.
      const value = rest[index + 1];
      const present = index + 1 < rest.length && !value.startsWith("--");
      if (present) index++;
      options.add[actionable.key] = present ? value : "";
    } else if (action === "add" && ["--wording", "--supports", "--review-by"].includes(arg)) {
      const value = readOption(rest, index++, arg);
      if (arg === "--wording") options.add.wording = value;
      if (arg === "--supports") options.add.supports.push(value);
      if (arg === "--review-by") options.add.reviewBy = value;
    } else {
      // Do not echo unknown arguments: they can contain private goal wording.
      throw new Error(`Unsupported argument for goal ${action}. ${GOAL_COMMAND_HELP.usage}`);
    }
  }
  if (action === "add" && !options.add.wording) throw new Error("goal add requires --wording");
  if (action === "add") {
    // ISC-8: a goal says how it is measured, what moves it and what happens next.
    const missing = missingActionableGoalFields(options.add);
    if (missing.length > 0) {
      throw new SomaCliError(`soma goal add: ${missingActionableGoalFieldsMessage(missing)}. ${GOAL_COMMAND_HELP.subcommands.add}`, 2);
    }
  }
  return { command: "goal", action: action as GoalAction, options };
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
