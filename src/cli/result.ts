import { captureSomaResult, isSomaResultEventKind, searchSomaResults } from "../flows/lifecycle/index";
import { SOMA_RESULT_EVENT_KINDS, type SomaResultCaptureOptions, type SomaResultCaptureResult, type SomaResultEventKind, type SomaResultSearchOptions, type SomaResultSearchResult } from "../flows/lifecycle/types";
import { HOME_FLAGS, flagError, flagTable, flagUsage, parseFlags, refuseUnknown } from "./flags";
import { parseSubstrate } from "./substrate";

export interface ParsedResultCaptureArgs {
  command: "result";
  action: "capture";
  options: SomaResultCaptureOptions;
}

export interface ParsedResultSearchArgs {
  command: "result";
  action: "search";
  options: SomaResultSearchOptions;
}

export type ParsedResultArgs = ParsedResultCaptureArgs | ParsedResultSearchArgs;

const CAPTURE_FLAGS = flagTable({
  "--substrate": { value: "<id>", required: "by-caller", parse: parseSubstrate },
  "--source": { value: "<source>", required: "by-caller" },
  "--summary": { value: "<text>", required: "by-caller" },
  "--artifact-path": { value: "<path>", repeat: true },
  "--skill": { value: "<id>" },
  "--session-id": { value: "<id>" },
  "--kind": { value: "<kind>", parse: parseResultKind },
  ...HOME_FLAGS,
});
const SEARCH_FLAGS = flagTable({
  "--query": { value: "<text>", required: "by-caller" },
  "--limit": { value: "<n>", parse: parseLimit },
  ...HOME_FLAGS,
});

export const RESULT_COMMAND_HELP: { usage: string; subcommands: Record<ParsedResultArgs["action"], string> } = {
  usage: "Usage: soma result <capture|search> ...",
  subcommands: {
    capture: `Usage: soma result capture ${flagUsage(CAPTURE_FLAGS)}`,
    search: `Usage: soma result search ${flagUsage(SEARCH_FLAGS)}`,
  },
};

export function parseResultArgs(args: string[]): ParsedResultArgs {
  const [command, action, ...rest] = args;

  if (command !== "result" || (action !== "capture" && action !== "search")) {
    throw new Error(RESULT_COMMAND_HELP.usage);
  }

  return action === "capture"
    ? { command, action, options: parseResultCaptureArgs(rest) }
    : { command, action, options: parseResultSearchArgs(rest) };
}

function parseResultKind(value: string): SomaResultEventKind {
  if (isSomaResultEventKind(value)) {
    return value;
  }

  throw new Error(`Unsupported result kind '${value}'. Expected one of: ${SOMA_RESULT_EVENT_KINDS.join(", ")}.`);
}

function parseLimit(value: string): number {
  if (!/^[1-9]\d*$/.test(value)) throw new Error("--limit must be a positive integer.");
  return Number(value);
}

function parseResultCaptureArgs(args: string[]): SomaResultCaptureOptions {
  const { substrate, source, summary, artifactPath, ...options } = parseFlags(CAPTURE_FLAGS, args, flagError, refuseUnknown);

  if (substrate === undefined || source === undefined || summary === undefined) {
    const required = { "--substrate": substrate, "--source": source, "--summary": summary };
    const missing = Object.entries(required).filter(([, value]) => value === undefined).map(([flag]) => flag);
    throw new Error(`soma result capture is missing required option(s): ${missing.join(", ")}.`);
  }

  return { ...options, substrate, source, summary, artifactPaths: artifactPath.length > 0 ? artifactPath : undefined };
}

function parseResultSearchArgs(args: string[]): SomaResultSearchOptions {
  const { query, ...options } = parseFlags(SEARCH_FLAGS, args, flagError, refuseUnknown);
  if (query === undefined) throw new Error("soma result search is missing required option: --query.");
  return { ...options, query };
}

export async function runResultCli(parsed: ParsedResultArgs): Promise<string> {
  if (parsed.action === "capture") {
    return formatResultCaptureResult(await captureSomaResult(parsed.options));
  }

  return formatResultSearchResult(await searchSomaResults(parsed.options));
}

function formatResultCaptureResult(result: SomaResultCaptureResult): string {
  return [
    "Soma result capture",
    `event: ${result.event.id}`,
    `kind: ${result.event.kind}`,
    `somaHome: ${result.somaHome}`,
    result.event.artifactPaths && result.event.artifactPaths.length > 0
      ? `artifactPaths: ${result.event.artifactPaths.map((artifactPath) => sanitizeTerminalText(artifactPath)).join(", ")}`
      : undefined,
  ]
    .filter((line) => line !== undefined)
    .join("\n");
}

function sanitizeTerminalText(value: string): string {
  const escapePattern = new RegExp(`${String.fromCharCode(27)}\\[[0-?]*[ -/]*[@-~]`, "g");
  const controlPattern = new RegExp(`[${String.fromCharCode(0)}-${String.fromCharCode(31)}${String.fromCharCode(127)}]`, "g");
  return value.replace(escapePattern, "").replace(controlPattern, " ");
}

function formatResultSearchResult(result: SomaResultSearchResult): string {
  return [
    "Soma result search",
    `query: ${sanitizeTerminalText(result.query)}`,
    `somaHome: ${result.somaHome}`,
    "",
    "Matches:",
    ...(result.matches.length > 0
      ? result.matches.map((match) =>
          [
            match.eventPath.endsWith(".gz")
              ? `- ${match.eventPath} (decompressed line ${match.line})`
              : `- ${match.eventPath}:${match.line}`,
            `[event ${match.eventId}]`,
            `[kind ${match.kind}]`,
            `[score ${match.score}]`,
            sanitizeTerminalText(match.summary),
            match.artifactPaths.length > 0
              ? `(artifacts: ${match.artifactPaths.map((artifactPath) => sanitizeTerminalText(artifactPath)).join(", ")})`
              : "",
          ]
            .filter(Boolean)
            .join(" "),
        )
      : ["- none"]),
  ].join("\n");
}
