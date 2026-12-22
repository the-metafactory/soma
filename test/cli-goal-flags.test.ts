import { describe, expect, test } from "bun:test";
import { SomaCliError } from "../src/cli/errors";
import { GOAL_COMMAND_HELP, parseGoalArgs } from "../src/cli/goal";

const HOMES = "[--home-dir <dir>] [--soma-home <dir>]";
const ACTIVATIONS = "(REFLEX_ACTIVATIONS_DIR overrides goals.activations_dir in <soma-home>/config.yaml; default: ~/.config/reflex/personal-activations)";
const GOAL_USAGE = `Usage: soma goal <add|activate|set-status|list|catalog|projects|project-edit|project|sense|outline|announce|kinds|sweep|propose> ... ${HOMES} ${ACTIVATIONS}`;

/** Written out, not derived, so a change to how usage is built shows up here. */
const USAGE = {
  propose: `Usage: soma goal propose --wording <text> [--hint <text>] [--param <key=value>]... [--json] ${HOMES}`,
  add: `Usage: soma goal add (--accept <hash> | --wording <text> --sensor <activation-id> --mechanism <text> --first-move <text> [--supports M<n>]... [--review-by YYYY-MM-DD]) ${HOMES}`,
  activate: `Usage: soma goal activate G<n> ${HOMES} ${ACTIVATIONS}`,
  "set-status": `Usage: soma goal set-status G<n> <paused|achieved|dropped|draft> ${HOMES}`,
  "project-edit": "Usage: soma goal project-edit --wording --soma-home <canonical-absolute-directory> (private JSON on stdin)",
  project: `Usage: soma goal project set --id P<id> [--title <text>] [--lifecycle <draft|active|paused|completed|archived>] [--parent P<id>] [--add-goal G<n>]... [--upgrade] --confirm ${HOMES}  (a new project needs --title and --lifecycle; --title - reads the title from stdin, out of shell history and process listings; --upgrade rewrites a version-1 projects.yaml as version 2)`,
  projects: "Usage: soma goal projects --wording --soma-home <canonical-absolute-directory> (private JSON)",
  catalog: "Usage: soma goal catalog --wording --soma-home <canonical-absolute-directory> (private JSON)",
  list: `Usage: soma goal list [--wording] ${HOMES}`,
  kinds: `Usage: soma goal kinds [--json] ${HOMES}`,
  sweep: `Usage: soma goal sweep [--timezone <iana>] ${HOMES} ${ACTIVATIONS} (SOMA_PRINCIPAL unset: print checks without publishing)`,
  sense: [
    `Usage: soma goal sense feed --goal G<n> --url <https-url> [--window-days 7] [--min 1] [--link-match <substring>] ${HOMES}`,
    `       soma goal sense queue --goal G<n> --source ranger-escalations --max <n> [--route escalate-hitl|provisioning] ${HOMES}`,
    `       soma goal sense rate --goal G<n> --source ranger-escalations --min <n> --window-workdays <n> [--timezone <iana>] [--route escalate-hitl|provisioning] ${HOMES}`,
    `       soma goal sense active-item-limit --goal G<n> --max <n> [--snapshot-weekday <0-6>] ${HOMES} (SOMA_PRINCIPAL unset: nothing is published)`,
    `       soma goal sense weekly-output --goal G<n> --path <relative-path-with-{week}> --due-weekday <0-6> --due-time <HH:MM> [--timezone <iana>] ${HOMES}`,
    "       queue and rate --source also accepts a goals.sources name from <soma-home>/config.yaml; rate and weekly-output --timezone default to its timezone key, then the system zone; weekly-output's --path is relative to the soma home and {week} is the due week's Monday (YYYY-MM-DD)",
  ].join("\n"),
  outline: `Usage: soma goal outline --goal G<n> --tana-tag <tag> --drafts-dir <dir> [--days 7] [--slot-minutes <n>] ${HOMES} (SOMA_PRINCIPAL unset: nothing is published)`,
  announce: `Usage: soma goal announce --goal G<n> --url <https-url> --channels <a,b,...> ${HOMES} (drafts only; SOMA_PRINCIPAL unset: no ledger publication)`,
};

test("goal usage text", () => {
  expect(GOAL_COMMAND_HELP.usage).toBe(GOAL_USAGE);
  expect(GOAL_COMMAND_HELP.subcommands).toEqual(USAGE);
});

const SECRET = "private-goal-wording";
const ADD = ["add", "--wording", "w", "--sensor", "s", "--mechanism", "m", "--first-move", "f"];
const PROJECT = ["project", "set", "--id", "P1", "--confirm"];
const ANNOUNCE = ["announce", "--goal", "G5", "--url", "https://example.org/a", "--channels", "linkedin"];
const OUTLINE = ["outline", "--goal", "G5", "--tana-tag", "t", "--drafts-dir", "d"];
const FEED = ["sense", "feed", "--goal", "G5", "--url", "https://example.org/a"];
const QUEUE = ["sense", "queue", "--goal", "G5", "--source", "ranger-escalations", "--max", "2"];
const RATE = ["sense", "rate", "--goal", "G5", "--source", "ranger-escalations", "--min", "1", "--window-workdays", "3"];
const WEEKLY = ["sense", "weekly-output", "--goal", "G5", "--path", "a/{week}.md", "--due-weekday", "5", "--due-time", "22:00"];
const ACTIVE = ["sense", "active-item-limit", "--goal", "G5", "--max", "2"];

interface Refusal { code: number; message: string }
type RefusedCase = [args: string[], expected: Refusal];

/** Most verbs report `soma goal <verb>: <reason>. <usage>` with exit 2. */
const usageError = (command: string, reason: string, usage: string): Refusal => ({ code: 2, message: `soma goal ${command}: ${reason}. ${usage}` });
/** The older verbs exit 1, with no usage text on a missing value. */
const plain = (message: string): Refusal => ({ code: 1, message });

const REFUSED: RefusedCase[] = [
  [[], plain(GOAL_USAGE)],
  [[SECRET], plain(GOAL_USAGE)],
  ...(["list", "kinds", "sweep"] as const).flatMap((verb): RefusedCase[] => [
    [[verb, `--${SECRET}`], plain(`Unsupported argument for goal ${verb}. ${GOAL_USAGE}`)],
    [[verb, SECRET], plain(`Unsupported argument for goal ${verb}. ${GOAL_USAGE}`)],
    [[verb, "--home-dir"], plain("--home-dir requires a value.")],
    [[verb, "--soma-home", "--home-dir"], plain("--soma-home requires a value.")],
  ]),
  [["list", "--json"], plain(`Unsupported argument for goal list. ${GOAL_USAGE}`)],
  [["sweep", "--timezone"], plain("--timezone requires a value.")],
  [["sweep", "--timezone", SECRET, "--unknown"], usageError("sweep", "invalid --timezone", USAGE.sweep)],
  [["activate"], plain("Goal id must match G<n>")],
  [["activate", "--soma-home", "/x", "G5"], plain("Goal id must match G<n>")],
  [["activate", "G5", SECRET], plain(`Unsupported argument for goal activate. ${GOAL_USAGE}`)],
  [["activate", "G5", "--soma-home"], plain("--soma-home requires a value.")],
  [["set-status", SECRET, "paused"], plain("Goal id must match G<n>")],
  [["set-status", "G5", SECRET], plain("set-status accepts paused, achieved, dropped or draft; use activate to become active")],
  [["set-status", "G5", "paused", SECRET], plain(`Unsupported argument for goal set-status. ${GOAL_USAGE}`)],
  [["add"], plain("goal add requires --wording")],
  [["add", "--wording", "--sensor"], plain("--wording requires a value.")],
  [["add", "--supports"], plain("--supports requires a value.")],
  [["add", "--sensor", "s"], plain("goal add requires --wording")],
  [["add", "--wording", SECRET, "--sensor", "--mechanism", " ", "--first-move", "f"], usageError("add", "Missing Sensor (--sensor), Mechanism (--mechanism)", USAGE.add)],
  [[...ADD, "--sensor"], usageError("add", "Missing Sensor (--sensor)", USAGE.add)],
  [[...ADD, `--${SECRET}`], plain(`Unsupported argument for goal add. ${GOAL_USAGE}`)],
  [["add", "--accept"], usageError("add", "--accept requires a value", USAGE.add)],
  [["add", "--accept", SECRET], usageError("add", "--accept requires a SHA-256 hex digest", USAGE.add)],
  [["add", "--accept", "a".repeat(64), "--accept", SECRET], usageError("add", "--accept may only be supplied once", USAGE.add)],
  [["add", "--accept", "a".repeat(64), "--wording", SECRET], usageError("add", "--accept cannot be combined with goal fields or unsupported arguments", USAGE.add)],
  [["add", "--accept", "a".repeat(64), "--soma-home"], usageError("add", "--soma-home requires a value", USAGE.add)],
  ...([
    ["project", PROJECT, "--title", USAGE.project], ["propose", ["propose", "--wording", "w"], "--hint", USAGE.propose],
    ["announce", ANNOUNCE, "--url", USAGE.announce], ["outline", OUTLINE, "--tana-tag", USAGE.outline],
    ["sense feed", FEED, "--url", USAGE.sense], ["sense queue", QUEUE, "--source", USAGE.sense],
    ["sense rate", RATE, "--timezone", USAGE.sense], ["sense weekly-output", WEEKLY, "--path", USAGE.sense],
  ] as const).flatMap(([command, valid, flag, usage]): RefusedCase[] => [
    [[...valid, `--${SECRET}`], usageError(command, "unsupported argument", usage)],
    [[...valid, SECRET], usageError(command, "unsupported argument", usage)],
    [[...valid, "constructor"], usageError(command, "unsupported argument", usage)],
    [[...valid, flag], usageError(command, `${flag} requires a value`, usage)],
    [[...valid, flag, ""], usageError(command, `${flag} requires a value`, usage)],
    [[...valid, flag, "--home-dir"], usageError(command, `${flag} requires a value`, usage)],
    [[...valid, "--soma-home"], usageError(command, "--soma-home requires a value", usage)],
  ]),
  [["project", SECRET], usageError("project", "the only subcommand is set", USAGE.project)],
  [["project", "set", "--confirm"], usageError("project", "--id is required", USAGE.project)],
  [["project", "set", "--id", "P1"], usageError("project", "--confirm is required to write projects.yaml", USAGE.project)],
  [["propose"], usageError("propose", "--wording is required", USAGE.propose)],
  [["propose", "--wording", " "], usageError("propose", "--wording is required", USAGE.propose)],
  [["propose", "--param", SECRET, "--unknown"], usageError("propose", "--param requires key=value", USAGE.propose)],
  [["announce"], usageError("announce", "--goal is required", USAGE.announce)],
  [["announce", "--goal", "G5"], usageError("announce", "--url is required", USAGE.announce)],
  [ANNOUNCE.slice(0, 5), usageError("announce", "--channels is required", USAGE.announce)],
  [["outline", "--goal", SECRET, "--days", "x"], usageError("outline", "--tana-tag is required", USAGE.outline)],
  [[...OUTLINE, "--drafts-dir", " "], usageError("outline", "--drafts-dir is required", USAGE.outline)],
  [[...OUTLINE, "--goal", SECRET], usageError("outline", "--goal must match G<n>", USAGE.outline)],
  [[...OUTLINE, "--days", SECRET], usageError("outline", "--days must be a positive integer", USAGE.outline)],
  [[...OUTLINE, "--slot-minutes", "0"], usageError("outline", "--slot-minutes must be a positive integer", USAGE.outline)],
  [["sense"], usageError("sense feed", "unsupported sensor kind", USAGE.sense)],
  [["sense", SECRET], usageError("sense feed", "unsupported sensor kind", USAGE.sense)],
  [["sense", "feed"], usageError("sense feed", "--goal is required", USAGE.sense)],
  [["sense", "feed", "--goal", "G5"], usageError("sense feed", "--url is required", USAGE.sense)],
  [["sense", "queue"], usageError("sense queue", "invalid or missing --goal, --source, --max", USAGE.sense)],
  [["sense", "rate", "--min", SECRET], usageError("sense rate", "invalid or missing --goal, --source, --min, --window-workdays", USAGE.sense)],
  [["sense", "weekly-output"], usageError("sense weekly-output", "invalid or missing --goal, --path, --due-weekday, --due-time", USAGE.sense)],
  ...[[`--${SECRET}`], ["--max"], ["--max", "--goal"], ["--max", SECRET], ["--snapshot-weekday", "9"]].map((extra): RefusedCase =>
    [[...ACTIVE, ...extra], usageError("sense active-item-limit", "invalid arguments", USAGE.sense)]),
  ...(["catalog", "projects", "project-edit"] as const).flatMap((verb) => [
    [], ["--wording"], ["--soma-home", "/x"], ["--wording", "--soma-home"], ["--wording", "--soma-home", "x"], ["--wording", "--soma-home", "/"],
    ["--wording", "--soma-home", "/x/"], ["--wording", "--wording", "--soma-home", "/x"], ["--wording", "--soma-home", "/x", "--soma-home", "/x"],
    ["--wording", "--soma-home", "/x", "--home-dir", "/x"], ["--wording", "--soma-home", "/x", SECRET],
  ].map((rest): RefusedCase => [[verb, ...rest], { code: 2, message: USAGE[verb] }])),
];

function refusal(args: string[]): Refusal {
  try {
    parseGoalArgs(["goal", ...args]);
  } catch (error) {
    if (!(error instanceof Error)) throw error;
    return { code: error instanceof SomaCliError ? error.exitCode : 1, message: error.message };
  }
  throw new Error(`accepted: ${args.join(" ")}`);
}

describe("goal refuses", () => {
  test.each(REFUSED.map(([args, expected]) => ({ line: args.join(" "), args, expected })))("goal $line", ({ args, expected }) => {
    const actual = refusal(args);
    expect(actual).toEqual(expected);
    expect(actual.message).not.toContain(SECRET);
  });
});

const BASE = { add: { wording: "", supports: [] }, includeWording: false };
const HOME_ARGS = ["--home-dir", "/h", "--soma-home", "/s"];
const HOME_OPTIONS = { homeDir: "/h", somaHome: "/s" };

const ACCEPTED: [args: string[], options: object][] = [
  [["list"], {}],
  [["list", "--wording"], { includeWording: true }],
  [["kinds", "--json"], { json: true }],
  [["sweep", "--timezone", "UTC"], { timezone: "UTC" }],
  [["activate", "G5"], { id: "G5" }],
  [["set-status", "G5", "paused"], { id: "G5", status: "paused" }],
  [[...ADD, "--supports", "M1", "--supports", "M2", "--review-by", "2026-12-31", "--wording", "last wins"],
    { add: { wording: "last wins", sensor: "s", mechanism: "m", firstMove: "f", supports: ["M1", "M2"], reviewBy: "2026-12-31" } }],
  [["add", "--accept", "a".repeat(64)], { acceptHash: "a".repeat(64) }],
  [[...PROJECT, "--title", "-", "--add-goal", "G1", "--add-goal", "G2", "--parent", "P2", "--lifecycle", "active", "--upgrade"],
    { projectSet: { id: "P1", title: "-", addGoals: ["G1", "G2"], parent: "P2", lifecycle: "active", upgrade: true } }],
  [PROJECT, { projectSet: { id: "P1", addGoals: [], upgrade: false } }],
  [["propose", "--wording", "w", "--hint", "h", "--param", "a=1", "--param", "a=2", "--param", "b=c=d", "--json"],
    { json: true, propose: { wording: "w", hint: "h", params: { a: "2", b: "c=d" } } }],
  [ANNOUNCE, { announce: { goal: "G5", url: "https://example.org/a", channels: ["linkedin"] } }],
  [OUTLINE, { outline: { goal: "G5", tanaTag: "t", draftsDir: "d", days: 7 } }],
  [[...OUTLINE, "--days", "3", "--slot-minutes", "60"], { outline: { goal: "G5", tanaTag: "t", draftsDir: "d", days: 3, slotMinutes: 60 } }],
  [FEED, { feed: { goal: "G5", url: "https://example.org/a", windowDays: 7, min: 1 } }],
  [[...FEED, "--window-days", "x", "--min", "2", "--link-match", "m"], { feed: { goal: "G5", url: "https://example.org/a", windowDays: NaN, min: 2, linkMatch: "m" } }],
  [QUEUE, { queue: { goal: "G5", source: "ranger-escalations", max: 2, route: undefined } }],
  [[...QUEUE, "--route", "provisioning"], { queue: { goal: "G5", source: "ranger-escalations", max: 2, route: "provisioning" } }],
  [[...RATE, "--timezone", "UTC"], { rate: { goal: "G5", source: "ranger-escalations", min: 1, window_workdays: 3, timezone: "UTC", route: undefined } }],
  [WEEKLY, { weeklyOutput: { goal: "G5", path: "a/{week}.md", due_weekday: 5, due_time: "22:00" } }],
  [ACTIVE, { activeItems: { goal: "G5", max: 2, snapshot_weekday: 1 } }],
];

describe("goal accepts", () => {
  test.each(ACCEPTED.map(([args, options]) => ({ line: args.join(" "), args, options })))("goal $line", ({ args, options }) => {
    const [action] = args;
    expect(parseGoalArgs(["goal", ...args])).toEqual({ command: "goal", action, options: { ...BASE, ...options } } as never);
    expect(parseGoalArgs(["goal", ...args, ...HOME_ARGS])).toEqual({ command: "goal", action, options: { ...BASE, ...HOME_OPTIONS, ...options } } as never);
  });

  test.each(["catalog", "projects", "project-edit"])("goal %s takes its two flags in either order", (action) => {
    const parsed = { command: "goal", action, options: { ...BASE, includeWording: true, somaHome: "/x" } };
    expect(parseGoalArgs(["goal", action, "--wording", "--soma-home", "/x"])).toEqual(parsed as never);
    expect(parseGoalArgs(["goal", action, "--soma-home", "/x", "--wording"])).toEqual(parsed as never);
  });
});
