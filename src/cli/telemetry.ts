import { querySomaTelemetryEvents, summarizeSomaTelemetry } from "../events/index";
import type { SomaMemoryEvent, SomaTelemetryQueryOptions, SomaTelemetryQueryResult, SomaTelemetrySummary, SomaTelemetrySummaryOptions } from "../events/index";
import { HOME_FLAGS, flagError, flagTable, flagUsage, parseFlags, refuseUnknown } from "./flags";
import { parseSubstrate } from "./substrate";

export interface ParsedTelemetryListArgs {
  command: "telemetry";
  action: "list";
  options: SomaTelemetryQueryOptions & { json?: boolean };
}

export interface ParsedTelemetryStatsArgs {
  command: "telemetry" | "stats";
  action: "stats";
  options: SomaTelemetrySummaryOptions & { json?: boolean };
}

export type ParsedTelemetryArgs = ParsedTelemetryListArgs | ParsedTelemetryStatsArgs;

const STATS_FLAGS = flagTable({ "--json": {}, ...HOME_FLAGS });
const LIST_FLAGS = flagTable({
  "--limit": { value: "<n>", parse: parseLimit },
  "--substrate": { value: "<id>", parse: parseSubstrate },
  "--kind": { value: "<event-kind>" },
  ...STATS_FLAGS,
});

export const TELEMETRY_COMMAND_HELP: { usage: string; subcommands: Record<"list" | "stats", string> } = {
  usage: "Usage: soma telemetry <list|stats> ...",
  subcommands: {
    list: `Usage: soma telemetry list ${flagUsage(LIST_FLAGS)}`,
    stats: `Usage: soma telemetry stats ${flagUsage(STATS_FLAGS)}`,
  },
};

export const STATS_COMMAND_HELP: { usage: string } = {
  usage: `Usage: soma stats ${flagUsage(STATS_FLAGS)}`,
};

function parseLimit(value: string): number {
  const limit = Number(value);
  if (!/^\d+$/.test(value) || !Number.isSafeInteger(limit) || limit < 1) throw new Error("--limit must be a positive integer.");
  return limit;
}

export function parseTelemetryArgs(args: string[]): ParsedTelemetryArgs {
  const [command, action, ...rest] = args;

  if (command === "stats") {
    return { command, action: "stats", options: parseFlags(STATS_FLAGS, args.slice(1), flagError, refuseUnknown) };
  }
  if (command !== "telemetry" || (action !== "list" && action !== "stats")) {
    throw new Error(TELEMETRY_COMMAND_HELP.usage);
  }
  return action === "list"
    ? { command, action, options: parseFlags(LIST_FLAGS, rest, flagError, refuseUnknown) }
    : { command, action, options: parseFlags(STATS_FLAGS, rest, flagError, refuseUnknown) };
}

export async function runTelemetryCli(parsed: ParsedTelemetryArgs): Promise<string> {
  if (parsed.action === "list") {
    const result = await querySomaTelemetryEvents(parsed.options);
    return parsed.options.json === true ? `${JSON.stringify(result, null, 2)}\n` : formatTelemetryList(result);
  }

  const summary = await summarizeSomaTelemetry(parsed.options);
  return parsed.options.json === true ? `${JSON.stringify(summary, null, 2)}\n` : formatTelemetryStats(summary);
}

function formatTelemetryList(result: SomaTelemetryQueryResult): string {
  return [
    "Soma telemetry events",
    `somaHome: ${result.somaHome}`,
    `eventPath: ${result.eventPath}`,
    `totalEvents: ${result.totalEvents}`,
    `skippedMalformedLines: ${result.skippedMalformedLines}`,
    "",
    "Events:",
    ...(result.events.length > 0 ? result.events.map(formatEventLine) : ["- none"]),
  ].join("\n");
}

function formatEventLine(event: SomaMemoryEvent): string {
  return `- ${event.timestamp} ${event.substrate} ${event.kind} ${event.id} - ${event.summary}`;
}

function formatCountMap(record: Record<string, number> | Partial<Record<string, number>>): string[] {
  const entries = Object.entries(record).sort(([left], [right]) => left.localeCompare(right));
  return entries.length > 0 ? entries.map(([key, value]) => `- ${key}: ${value}`) : ["- none"];
}

function formatTelemetryStats(summary: SomaTelemetrySummary): string {
  return [
    "Soma telemetry stats",
    `somaHome: ${summary.somaHome}`,
    `eventPath: ${summary.eventPath}`,
    `totalEvents: ${summary.totalEvents}`,
    `skippedMalformedLines: ${summary.skippedMalformedLines}`,
    `firstTimestamp: ${summary.firstTimestamp ?? "n/a"}`,
    `lastTimestamp: ${summary.lastTimestamp ?? "n/a"}`,
    "",
    "Sessions:",
    `- started: ${summary.sessions.started}`,
    `- ended: ${summary.sessions.ended}`,
    `- completedWithDuration: ${summary.sessions.completedWithDuration}`,
    `- averageDurationMs: ${summary.sessions.averageDurationMs ?? "n/a"}`,
    ...formatSessionSubstrateStats(summary.sessions.bySubstrate),
    "",
    "Skills:",
    `- events: ${summary.skills.events}`,
    ...formatCountMap(summary.skills.byName).map((line) => `  ${line}`),
    "",
    "Substrates:",
    ...formatCountMap(summary.bySubstrate),
    "",
    "Kinds:",
    ...formatCountMap(summary.byKind),
    "",
    "Algorithm:",
    `- events: ${summary.algorithm.events}`,
    ...formatCountMap(summary.algorithm.byPhase).map((line) => `  ${line}`),
    "",
    "Writeback:",
    `- events: ${summary.writeback.events}`,
    `- failures: ${summary.writeback.failures}`,
  ].join("\n");
}

function formatSessionSubstrateStats(stats: SomaTelemetrySummary["sessions"]["bySubstrate"]): string[] {
  const entries = Object.entries(stats).sort(([left], [right]) => left.localeCompare(right));
  if (entries.length === 0) return ["- bySubstrate: none"];

  return [
    "- bySubstrate:",
    ...entries.map(([substrate, value]) =>
      `  - ${substrate}: started=${value.started} ended=${value.ended} completedWithDuration=${value.completedWithDuration} averageDurationMs=${value.averageDurationMs ?? "n/a"}`,
    ),
  ];
}
