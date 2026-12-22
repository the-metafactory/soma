import { JUDGE_REGISTRY, labelJudgment, summarizeJudgments } from "../router/index";
import { judgeLedgerPath, readJudgmentLabels, readJudgments, type PrincipalJudgmentLabel } from "../core/index";
import { defaultSomaHome } from "../core/index";
import { HOME_FLAGS, flagError, flagTable, flagUsage, parseFlags } from "./flags";

type JudgeCliAction = "stats" | "registry" | "label";

export type ParsedJudgeArgs = {
  command: "judge";
  options: {
    homeDir?: string;
    somaHome?: string;
    caller?: string;
    since?: string;
    json?: boolean;
  };
} & ({ action: "stats" | "registry" } | { action: "label"; judgmentId: string; verdict: PrincipalJudgmentLabel["verdict"] });

const JSON_FLAGS = flagTable({ "--json": {} });
// `registry` reads the same flags as `stats` and has a use for --json only.
const STATS_FLAGS = flagTable({ "--caller": { value: "<id>" }, "--since": { value: "<YYYY-MM-DD>" }, ...JSON_FLAGS, ...HOME_FLAGS });
const RIGHT_FLAGS = flagTable({ "--right": { required: "by-caller" } });
const WRONG_FLAGS = flagTable({ "--wrong": { required: "by-caller" } });
const LABEL_FLAGS = flagTable({ ...JSON_FLAGS, ...HOME_FLAGS });

export const JUDGE_COMMAND_HELP: { usage: string; subcommands: Record<JudgeCliAction, string> } = {
  usage: "Usage: soma judge <stats|registry|label> ...",
  subcommands: {
    stats: `Usage: soma judge stats ${flagUsage(STATS_FLAGS)}`,
    registry: `Usage: soma judge registry ${flagUsage(JSON_FLAGS)}`,
    label: `Usage: soma judge label <judgment-id> (${flagUsage(RIGHT_FLAGS)} | ${flagUsage(WRONG_FLAGS)}) ${flagUsage(LABEL_FLAGS)} (requires SOMA_PRINCIPAL)`,
  },
};

function refuseWithUsage(action: JudgeCliAction): (argument: string) => never {
  return (argument) => { throw new Error(`Unknown option: ${argument}\n${JUDGE_COMMAND_HELP.subcommands[action]}`); };
}

function parseLabelArgs([judgmentId, ...args]: string[]): ParsedJudgeArgs {
  const usage = JUDGE_COMMAND_HELP.subcommands.label;
  if (!judgmentId || judgmentId.startsWith("--")) throw new Error(usage);
  const refuse = refuseWithUsage("label");
  const verdicts: PrincipalJudgmentLabel["verdict"][] = [];
  // A second verdict is refused where it stands, before a later argument can be quoted.
  const options = parseFlags(LABEL_FLAGS, args, flagError, (argument) => {
    if (argument !== "--right" && argument !== "--wrong") refuse(argument);
    if (verdicts.length > 0) throw new Error(usage);
    verdicts.push(argument === "--right" ? "right" : "wrong");
  });
  const verdict = verdicts.at(0);
  if (verdict === undefined) throw new Error(usage);
  return { command: "judge", action: "label", options, judgmentId, verdict };
}

export function parseJudgeArgs(args: string[]): ParsedJudgeArgs {
  const [command, action, ...rest] = args;

  if (command !== "judge" || (action !== "stats" && action !== "registry" && action !== "label")) {
    throw new Error(JUDGE_COMMAND_HELP.usage);
  }

  if (action === "label") return parseLabelArgs(rest);
  return { command, action, options: parseFlags(STATS_FLAGS, rest, flagError, refuseWithUsage(action)) };
}

export async function runJudgeCli(parsed: ParsedJudgeArgs): Promise<string> {
  const { options } = parsed;

  if (parsed.action === "label") {
    const label = await labelJudgment({ somaHome: defaultSomaHome(options), judgmentId: parsed.judgmentId, verdict: parsed.verdict });
    return options.json ? `${JSON.stringify(label, null, 2)}\n` : `Labeled ${label.judgmentId} ${label.verdict} by principal ${label.principal}`;
  }

  if (parsed.action === "registry") {
    if (options.json) return `${JSON.stringify(JUDGE_REGISTRY, null, 2)}\n`;
    return [
      "Soma judge registry",
      ...JUDGE_REGISTRY.map((caller) => {
        const measured = caller.measuredOn
          ? `measured ${caller.measuredOn.agreement} on ${caller.measuredOn.date} (${caller.measuredOn.backend} ${caller.measuredOn.backendVersion})`
          : "not measured";
        return `- ${caller.id}: ${caller.state}, ${measured} — ${caller.description}`;
      }),
    ].join("\n");
  }

  const somaHome = defaultSomaHome(options);
  const filter = { caller: options.caller, since: options.since };
  const { records, malformed } = await readJudgments(somaHome, filter);
  const { labels, malformed: malformedLabels } = await readJudgmentLabels(somaHome);
  const stats = summarizeJudgments(records, filter, labels);

  if (options.json) return `${JSON.stringify({ ledger: judgeLedgerPath(somaHome), malformed, malformedLabels, callers: stats, judgments: records }, null, 2)}\n`;

  const lines = ["Soma judge stats", `ledger: ${judgeLedgerPath(somaHome)}`];
  if (malformed > 0) lines.push(`malformed lines skipped: ${malformed}`);
  if (malformedLabels > 0) lines.push(`malformed labels skipped: ${malformedLabels}`);
  if (stats.length === 0) {
    lines.push("No judgments recorded.");
    return lines.join("\n");
  }

  for (const caller of stats) {
    lines.push("", `${caller.caller} (${caller.state}): ${caller.total} judgment(s), median ${caller.medianLatencyMs ?? "n/a"} ms`);
    lines.push(`  principal labels: ${caller.labeled} labeled, ${caller.right} right, ${caller.wrong} wrong; agreement: ${caller.agreement === null ? "n/a" : `${Math.round(caller.agreement * 100)}%`}`);
    for (const [key, values] of Object.entries(caller.decisions)) {
      const parts = Object.entries(values)
        .sort(([, left], [, right]) => right - left)
        .map(([value, count]) => `${value} ${count} (${Math.round((count / caller.total) * 100)}%)`);
      lines.push(`  ${key}: ${parts.join(", ")}`);
    }
  }

  return lines.join("\n");
}
