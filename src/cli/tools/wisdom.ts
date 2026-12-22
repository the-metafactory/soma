import { classifyDomains, listFrames, normalizeSimilarityThreshold, synthesizeWisdom, updateFrame } from "../../tools/wisdom/index";
import type { WisdomObservationType } from "../../tools/wisdom/index";
import { HOME_FLAGS, flagError, flagTable, flagUsage, parseFlags } from "../flags";
import { readHomes, readKnownFlags } from "./tool-flags";

const UPDATE_FLAGS = flagTable({
  "--domain": { value: "<domain>", required: "by-caller" },
  "--type": {
    value: "<principle|contextual-rule|prediction|anti-pattern|evolution>",
    required: "by-caller",
    parse: (value) => value as WisdomObservationType,
  },
  "--observation": { value: "<text>", required: "by-caller" },
});
const SYNTHESIZE_FLAGS = flagTable({ "--dry-run": {}, "--threshold": { value: "<0..1>", parse: Number }, ...HOME_FLAGS });

const HOMES = flagUsage(HOME_FLAGS);
const UPDATE_USAGE = `Usage: soma wisdom update ${flagUsage(UPDATE_FLAGS)}`;

export const WISDOM_COMMAND_HELP = {
  usage: "Usage: soma wisdom <classify|list|update|synthesize|health> ...",
  subcommands: {
    classify: `Usage: soma wisdom classify <text> ${HOMES}`,
    list: `Usage: soma wisdom list ${HOMES}`,
    update: `${UPDATE_USAGE} ${HOMES}`,
    synthesize: `Usage: soma wisdom synthesize ${flagUsage(SYNTHESIZE_FLAGS)}`,
    health: `Usage: soma wisdom health ${flagUsage(SYNTHESIZE_FLAGS)}`,
  },
};

/** `--observation` takes every word up to the next flag, and a home flag between the words does not end it. */
function joinObservation(args: string[]): string[] {
  const joined: string[] = [];
  let observation: number | undefined;
  for (let index = 0; index < args.length; index += 1) {
    const arg = args[index];
    if (Object.hasOwn(HOME_FLAGS, arg)) {
      index += 1;
      joined.push(arg, args[index]);
    } else if (arg.startsWith("--")) {
      joined.push(arg);
      observation = arg === "--observation" ? joined.length : undefined;
    } else if (arg && observation !== undefined && joined[observation]) {
      joined[observation] += ` ${arg}`;
    } else {
      joined.push(arg);
    }
  }
  return joined;
}

function parseUpdateArgs(args: string[]): { domain: string; type: WisdomObservationType; observation: string } {
  let actionRead = false;
  const { domain, type, observation } = parseFlags({ ...UPDATE_FLAGS, ...HOME_FLAGS }, joinObservation(args), flagError, (argument) => {
    if (actionRead) throw new Error(`Unknown wisdom update argument: ${argument}`);
    actionRead = true;
  });
  if (!domain || !type || !observation) throw new Error(UPDATE_USAGE);
  return { domain, type, observation };
}

export async function runWisdomCli(args: string[]): Promise<string> {
  const { homes: options, local } = readHomes(args);
  const action = local[0];

  if (action === "classify") {
    const text = local.slice(1).join(" ");
    const classifications = await classifyDomains(text, options);
    return JSON.stringify(classifications, null, 2) + "\n";
  }

  if (action === "list") {
    const frames = await listFrames(options);
    return frames.map((frame) => `${frame.domain}\t${frame.observationCount}\t${frame.path}`).join("\n") + (frames.length ? "\n" : "");
  }

  if (action === "update") {
    const parsed = parseUpdateArgs(args);
    const result = await updateFrame({
      ...options,
      ...parsed,
    });
    return `${result.created ? "created" : "updated"} wisdom frame: ${result.domain} (${result.observationCount} observations)\n${result.path}\n`;
  }

  if (action === "synthesize" || action === "health") {
    const { dryRun, threshold } = readKnownFlags(SYNTHESIZE_FLAGS, args);
    const result = await synthesizeWisdom({
      ...options,
      dryRun,
      healthOnly: action === "health",
      similarityThreshold: normalizeSimilarityThreshold(threshold, "--threshold"),
    });
    return [
      `wisdom ${action}: ${result.principles.length} cross-frame principle(s), ${result.health.length} frame(s)`,
      result.principlesPath ? `principles: ${result.principlesPath}` : "",
      result.healthPath ? `health: ${result.healthPath}` : "",
    ].filter(Boolean).join("\n") + "\n";
  }

  throw new Error(WISDOM_COMMAND_HELP.usage);
}
