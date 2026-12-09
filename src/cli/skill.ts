import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { isEnoent } from "../core/index";
import {
  SKILL_VIOLATION_KINDS,
  SkillCheckError,
  baselineOf,
  checkSkills,
  compareWithBaseline,
  countByKind,
  type BaselineDrift,
  type SkillCheckBaseline,
  type SkillCheckReport,
  type SkillViolationKind,
} from "../skill-check/index";
import { SomaCliError } from "./errors";
import { readOption } from "./parse-utils";

export const SKILL_COMMAND_HELP = {
  usage: "Usage: soma skill check <dir> [--dead-paths] [--only <kind>] [--json] [--home-dir <path>] [--baseline <file> [--check | --write-baseline]]",
  subcommands: {
    check:
      "Usage: soma skill check <dir> [--dead-paths] [--only <kind>] [--json] [--home-dir <path>] [--baseline <file> [--check | --write-baseline]]\n" +
      `  kinds: ${SKILL_VIOLATION_KINDS.join(", ")}. See docs/skill-contract.md.`,
  },
};

export interface ParsedSkillArgs {
  command: "skill";
  action: "check";
  dir: string;
  options: {
    deadPaths: boolean;
    only?: SkillViolationKind;
    json: boolean;
    homeDir?: string;
    baseline?: string;
    check: boolean;
    writeBaseline: boolean;
  };
}

function isKind(value: string): value is SkillViolationKind {
  return (SKILL_VIOLATION_KINDS as readonly string[]).includes(value);
}

export function parseSkillArgs(args: string[]): ParsedSkillArgs {
  const [command, action, ...rest] = args;
  if (command !== "skill" || action !== "check") throw new Error(SKILL_COMMAND_HELP.usage);
  const options: ParsedSkillArgs["options"] = { deadPaths: false, json: false, check: false, writeBaseline: false };
  let dir: string | undefined;
  for (let index = 0; index < rest.length; index++) {
    const arg = rest[index];
    if (arg === "--dead-paths") options.deadPaths = true;
    else if (arg === "--json") options.json = true;
    else if (arg === "--check") options.check = true;
    else if (arg === "--write-baseline") options.writeBaseline = true;
    else if (arg === "--only") {
      const kind = readOption(rest, index, arg);
      if (!isKind(kind)) throw new Error(`Unknown kind for --only: ${kind}. Kinds: ${SKILL_VIOLATION_KINDS.join(", ")}.`);
      options.only = kind;
      index++;
    } else if (arg === "--home-dir" || arg === "--baseline") {
      options[arg === "--home-dir" ? "homeDir" : "baseline"] = readOption(rest, index, arg);
      index++;
    } else if (dir === undefined && !arg.startsWith("--")) dir = arg;
    else throw new Error(`Unexpected skill check argument: ${arg}.\n${SKILL_COMMAND_HELP.subcommands.check}`);
  }
  if (dir === undefined) throw new Error(SKILL_COMMAND_HELP.subcommands.check);
  if ((options.check || options.writeBaseline) && options.baseline === undefined) throw new Error("--check and --write-baseline need --baseline <file>.");
  if (options.check && options.writeBaseline) throw new Error("--check and --write-baseline cannot be combined.");
  return { command, action, dir, options };
}

function readBaseline(path: string): SkillCheckBaseline {
  try {
    return JSON.parse(readFileSync(path, "utf8")) as SkillCheckBaseline;
  } catch (error) {
    if (isEnoent(error)) throw new SomaCliError(`baseline not found: ${path}. Create it with --write-baseline.`, 2);
    throw new SomaCliError(`cannot read baseline ${path}: ${error instanceof Error ? error.message : String(error)}`, 2);
  }
}

/** Per-kind counts for the kinds this run looked for. */
export function renderCounts(report: SkillCheckReport): string[] {
  const counts = countByKind(report);
  const width = Math.max(...report.kinds.map((kind) => kind.length));
  return [
    `skill check: ${String(report.skills.length)} skills, ${String(report.violations.length)} violations`,
    ...report.kinds.map((kind) => `  ${kind.padEnd(width)}  ${String(counts[kind])}`),
  ];
}

function renderDrift(drift: BaselineDrift): string {
  return `${drift.skill} ${drift.kind}: ${String(drift.current)} (baseline ${String(drift.baseline)})`;
}

export function runSkillCli(parsed: ParsedSkillArgs, deps: { pathEnv?: string } = {}): Promise<string> {
  const { options } = parsed;
  let report: SkillCheckReport;
  try {
    report = checkSkills(parsed.dir, { deadPaths: options.deadPaths, only: options.only, homeDir: options.homeDir, pathEnv: deps.pathEnv });
  } catch (error) {
    if (error instanceof SkillCheckError) throw new SomaCliError(`skill check: ${error.message}`, 2);
    throw error;
  }
  const prefix = parsed.dir.replace(/\/+$/, "") || "/";
  const location = (file: string, line: number): string => `${prefix}/${file}:${String(line)}`;

  if (options.writeBaseline && options.baseline !== undefined) {
    if (existsSync(options.baseline)) {
      const findings = compareWithBaseline(report, readBaseline(options.baseline));
      if (findings.added.length > 0) {
        throw new SomaCliError(["the baseline may only shrink; these grew:", ...findings.added.map(renderDrift)].join("\n"), 1);
      }
    }
    writeFileSync(options.baseline, `${JSON.stringify(baselineOf(report), null, 2)}\n`);
    return Promise.resolve([...renderCounts(report), `wrote ${options.baseline}`].join("\n"));
  }

  if (options.check && options.baseline !== undefined) {
    const { added, stale } = compareWithBaseline(report, readBaseline(options.baseline));
    const addedKeys = new Set(added.map((drift) => JSON.stringify([drift.skill, drift.kind])));
    const lines = [
      ...report.violations
        .filter((violation) => addedKeys.has(JSON.stringify([violation.skill, violation.kind])))
        .map((violation) => `${location(violation.file, violation.line)}  ${violation.kind}  ${violation.detail}`),
      ...added.map((drift) => `new violation: ${renderDrift(drift)}`),
      ...stale.map((drift) => `stale baseline: ${renderDrift(drift)}; rerun with --write-baseline so the baseline shrinks`),
      ...renderCounts(report),
    ];
    if (added.length + stale.length > 0) throw new SomaCliError(lines.join("\n"), 1);
    return Promise.resolve([...lines, "no new violations (baselined)"].join("\n"));
  }

  if (options.json) {
    const text = JSON.stringify({ skills: report.skills.length, kinds: report.kinds, counts: countByKind(report), violations: report.violations }, null, 2);
    if (report.violations.length > 0) throw new SomaCliError(text, 1);
    return Promise.resolve(text);
  }
  const text = [
    ...report.violations.map((violation) => `${location(violation.file, violation.line)}  ${violation.kind}  ${violation.detail}`),
    ...renderCounts(report),
  ].join("\n");
  if (report.violations.length > 0) throw new SomaCliError(text, 1);
  return Promise.resolve(text);
}
