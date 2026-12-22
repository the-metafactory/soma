import { resolveLifecycleHomeDir, runSomaLifecycleAlgorithmObserved, runSomaLifecycleAlgorithmUpdated, runSomaLifecycleSessionDigest, runSomaLifecycleSessionEnd, runSomaLifecycleSessionStart } from "../flows/lifecycle/index";
// The public entry registers SessionEnd transcript handlers and projection self-repair.
import { resolveInstalledLifecycleHomeDir, type SomaLifecycleOptions } from "../substrates/index";
import type { SomaLifecycleResult } from "../flows/lifecycle/types";
import { somaHomeFromEnv } from "../core/index";
import { HOME_FLAGS, flagError, flagTable, flagUsage, parseFlags, refuseUnknown } from "./flags";
import { parseSubstrate } from "./substrate";

export interface ParsedLifecycleArgs {
  command: "lifecycle";
  event: "session-start" | "algorithm-updated" | "algorithm-observed" | "session-end" | "session-digest";
  options: SomaLifecycleOptions;
}

const LIFECYCLE_FLAGS = flagTable({
  ...HOME_FLAGS,
  "--substrate": { value: "<id>", parse: parseSubstrate },
  "--session-id": { value: "<id>" },
  "--cwd": { value: "<dir>" },
  "--git-branch": { value: "<branch>" },
  "--work-registry-lock-timeout-ms": { value: "<ms>", parse: parseLockTimeout },
  "--transcript": { value: "<path>" },
  "--subagent-id": { value: "<id>" },
  "--subagent-type": { value: "<type>" },
});

const LIFECYCLE_USAGE =
  `Usage: soma lifecycle <session-start|algorithm-updated|algorithm-observed|session-end|session-digest> ${flagUsage(LIFECYCLE_FLAGS)}\n` +
  "  Only session-end and session-digest use --transcript, --subagent-id and --subagent-type.\n" +
  "  --home-dir resolves substrate homes (~/.claude, ~/.codex, ...). With an explicit --soma-home (or a non-empty SOMA_HOME) and no --home-dir, substrate writes land under <soma-home>/.substrate-home unless the live substrate installation is bound to that same Soma source. Legacy lookup only covers default substrate locations under the OS home. Relocated legacy installs require --home-dir or reprojection. Installed hooks pass --home-dir; pass it explicitly to select another destination.";

export const LIFECYCLE_COMMAND_HELP: { usage: string; subcommands: Record<ParsedLifecycleArgs["event"], string> } = {
  usage: LIFECYCLE_USAGE,
  subcommands: {
    "session-start": LIFECYCLE_USAGE,
    "algorithm-updated": LIFECYCLE_USAGE,
    "algorithm-observed": LIFECYCLE_USAGE,
    "session-end": LIFECYCLE_USAGE,
    "session-digest": LIFECYCLE_USAGE,
  },
};

function parseLockTimeout(value: string): number {
  const timeout = Number(value);
  if (!Number.isSafeInteger(timeout) || timeout <= 0) throw new Error("--work-registry-lock-timeout-ms must be a positive integer");
  return timeout;
}

export function parseLifecycleArgs(args: string[]): ParsedLifecycleArgs {
  const [command, event, ...rest] = args;

  if (command !== "lifecycle" || (event !== "session-start" && event !== "algorithm-updated" && event !== "algorithm-observed" && event !== "session-end" && event !== "session-digest")) {
    throw new Error(LIFECYCLE_COMMAND_HELP.usage);
  }

  const { transcript, ...options } = parseFlags(LIFECYCLE_FLAGS, rest, flagError, refuseUnknown);
  return { command, event, options: { ...options, transcriptPath: transcript } };
}

export async function runLifecycleCli(parsed: ParsedLifecycleArgs): Promise<string> {
  // SOMA_HOME counts as an explicit home here, so it gets the same isolated substrate destination as the flag.
  const envSomaHome = parsed.options.somaHome === undefined ? somaHomeFromEnv() : undefined;
  if (envSomaHome !== undefined) parsed = { ...parsed, options: { ...parsed.options, somaHome: envSomaHome } };
  const homeDir = await resolveInstalledLifecycleHomeDir(parsed.options);
  const isolatedHome = homeDir === undefined && parsed.options.somaHome !== undefined
    ? resolveLifecycleHomeDir(parsed.options)
    : undefined;
  if (isolatedHome !== undefined) {
    console.error("Soma lifecycle: no matching installed home binding at the default substrate location; using an isolated substrate destination. For a relocated legacy installation, pass --home-dir <installation-home> or reproject it with that destination pinned.");
  }
  const format = (result: SomaLifecycleResult): string => formatLifecycleResult(result, isolatedHome);
  parsed = { ...parsed, options: { ...parsed.options, ...(homeDir === undefined ? {} : { homeDir }) } };
  if (parsed.event === "session-start") {
    return format(await runSomaLifecycleSessionStart(parsed.options));
  }

  if (parsed.event === "algorithm-updated") {
    return format(await runSomaLifecycleAlgorithmUpdated(parsed.options));
  }

  if (parsed.event === "algorithm-observed") {
    return format(await runSomaLifecycleAlgorithmObserved(parsed.options));
  }

  if (parsed.event === "session-digest") {
    return format(await runSomaLifecycleSessionDigest(parsed.options));
  }

  return format(await runSomaLifecycleSessionEnd(parsed.options));
}

function formatLifecycleResult(result: SomaLifecycleResult, isolatedHome?: string): string {
  const lines = [
    "Soma lifecycle event handled",
    `event: ${result.event}`,
    `somaHome: ${result.somaHome}`,
    ...(isolatedHome === undefined ? [] : [`substrate destination: isolated (${isolatedHome})`]),
    `timestamp: ${result.timestamp}`,
    "",
    "Files:",
    ...result.files.map((path) => `- ${path}`),
  ];

  if (result.context) {
    lines.push("", result.context);
  }

  return lines.join("\n");
}
