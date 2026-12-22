import { createReadStream } from "node:fs";
import { readFile, rm, stat, writeFile } from "node:fs/promises";
import { createInterface } from "node:readline";
import { isEnoent } from "../core/index";
import { applySomaMemoryEventWritebacks, applySomaWriteback, type SomaWritebackResult } from "../flows/lifecycle/index";
import type { SomaMemoryEventInput } from "../events/index";
import { HOME_FLAGS, flagError, flagTable, flagUsage, parseFlags, refuseUnknown } from "./flags";
import { parseSubstrate } from "./substrate";

const WRITEBACK_QUEUE_BATCH_SIZE = 500;

interface ParsedWritebackEventArgs {
  command: "writeback";
  action: "event";
  options: {
    somaHome: string;
    substrate?: SomaMemoryEventInput["substrate"];
    timestamp?: string;
    event: Omit<SomaMemoryEventInput, "substrate" | "timestamp"> & {
      substrate?: SomaMemoryEventInput["substrate"];
      timestamp?: string;
    };
  };
}

interface ParsedWritebackEventsArgs {
  command: "writeback";
  action: "events";
  options: {
    somaHome: string;
    queueFile: string;
    checkpointFile?: string;
    substrate?: SomaMemoryEventInput["substrate"];
  };
}

export type ParsedWritebackArgs = ParsedWritebackEventArgs | ParsedWritebackEventsArgs;

const SOMA_HOME_FLAGS = flagTable({ "--soma-home": { ...HOME_FLAGS["--soma-home"], required: "by-caller" } });
const SUBSTRATE_FLAGS = flagTable({ "--substrate": { value: "<id>", parse: parseSubstrate } });
const EVENT_FLAGS = flagTable({
  ...SOMA_HOME_FLAGS,
  "--kind": { value: "<kind>", required: "by-caller" },
  "--summary": { value: "<text>", required: "by-caller" },
  ...SUBSTRATE_FLAGS,
  "--timestamp": { value: "<iso>" },
  "--metadata-env": { value: "<env>", parse: parseMetadataEnv },
  "--artifact-path": { value: "<path>", repeat: true },
});
const EVENTS_FLAGS = flagTable({
  ...SOMA_HOME_FLAGS,
  "--queue-file": { value: "<path>", required: "by-caller" },
  "--checkpoint-file": { value: "<path>" },
  ...SUBSTRATE_FLAGS,
});

export const WRITEBACK_COMMAND_HELP: { usage: string; subcommands: Record<ParsedWritebackArgs["action"], string> } = {
  usage: `Usage: soma writeback <event|events> ${flagUsage(SOMA_HOME_FLAGS)} ...`,
  subcommands: {
    event: `Usage: soma writeback event ${flagUsage(EVENT_FLAGS)}`,
    events: `Usage: soma writeback events ${flagUsage(EVENTS_FLAGS)}`,
  },
};

export function parseWritebackArgs(args: string[]): ParsedWritebackArgs {
  const [command, action, ...rest] = args;
  if (command !== "writeback") {
    throw new Error(WRITEBACK_COMMAND_HELP.usage);
  }
  if (action === "events") {
    return parseWritebackEventsArgs(command, action, rest);
  }
  if (action !== "event") {
    throw new Error(WRITEBACK_COMMAND_HELP.usage);
  }
  return parseWritebackEventArgs(command, action, rest);
}

function parseWritebackEventArgs(command: "writeback", action: "event", rest: string[]): ParsedWritebackEventArgs {
  const { somaHome, substrate, timestamp, kind, summary, metadataEnv: metadata, artifactPath } = parseFlags(EVENT_FLAGS, rest, flagError, refuseUnknown);
  if (somaHome === undefined) throw missingOption(action, "--soma-home");
  if (kind === undefined) throw missingOption(action, "--kind");
  if (summary === undefined) throw missingOption(action, "--summary");

  const event = { kind, summary, metadata, artifactPaths: artifactPath.length > 0 ? artifactPath : undefined };
  return { command, action, options: { somaHome, substrate, timestamp, event } };
}

function parseWritebackEventsArgs(command: "writeback", action: "events", rest: string[]): ParsedWritebackEventsArgs {
  const { somaHome, queueFile, ...options } = parseFlags(EVENTS_FLAGS, rest, flagError, refuseUnknown);
  if (somaHome === undefined) throw missingOption(action, "--soma-home");
  if (queueFile === undefined) throw missingOption(action, "--queue-file");
  return { command, action, options: { ...options, somaHome, queueFile } };
}

function missingOption(action: ParsedWritebackArgs["action"], flag: string): Error {
  return new Error(`soma writeback ${action} is missing required option: ${flag}.`);
}

function parseMetadataEnv(envName: string): Record<string, unknown> {
  const raw = process.env[envName];
  if (!raw) return {};
  const parsed: unknown = JSON.parse(raw);
  if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed)) {
    throw new Error(`Metadata env ${envName} must contain a JSON object.`);
  }
  return parsed as Record<string, unknown>;
}

export async function runWritebackCli(parsed: ParsedWritebackArgs): Promise<string> {
  if (parsed.action === "events") {
    return runWritebackEventsCli(parsed);
  }
  return formatWritebackResult(await applySomaWriteback({
    somaHome: parsed.options.somaHome,
    substrate: parsed.options.substrate,
    timestamp: parsed.options.timestamp,
    operation: {
      kind: "memory-event",
      event: parsed.options.event,
    },
  }));
}

async function runWritebackEventsCli(parsed: ParsedWritebackEventsArgs): Promise<string> {
  const queueFilePath = parsed.options.queueFile;
  const checkpointPath = parsed.options.checkpointFile ?? `${queueFilePath}.checkpoint`;
  const checkpoint = await readQueueCheckpoint(checkpointPath);
  const result = await drainQueuedEvents(parsed, { queueFilePath, checkpointPath, checkpoint });
  if (result.drained) await removeDrainedQueueFiles(queueFilePath, checkpointPath);
  return formatWritebackQueueResult(result.applied, result.writes);
}

async function drainQueuedEvents(
  parsed: ParsedWritebackEventsArgs,
  options: { queueFilePath: string; checkpointPath: string; checkpoint: number },
): Promise<{ applied: number; writes: string[]; drained: boolean }> {
  const writes = new Set<string>();
  let batch: ParsedWritebackEventArgs["options"]["event"][] = [];
  let eventIndex = 0;
  let applied = 0;
  let nextCheckpoint = options.checkpoint;

  const flushBatch = async (): Promise<void> => {
    if (batch.length === 0) return;
    const batchSize = batch.length;
    const result = await applyQueuedEventBatch(parsed, batch);
    result.writes.forEach((write) => writes.add(write));
    applied += batchSize;
    nextCheckpoint += batchSize;
    await writeQueueCheckpoint(options.checkpointPath, nextCheckpoint);
    batch = [];
  };

  for await (const line of readQueuedEventLines(options.queueFilePath)) {
    if (line.trim().length === 0) throw new Error("Queued writeback event line must not be blank.");
    if (eventIndex < options.checkpoint) {
      eventIndex += 1;
      continue;
    }
    const event = parseQueuedEvent(line, parsed.options.substrate);
    batch.push(event);
    eventIndex += 1;
    if (batch.length >= WRITEBACK_QUEUE_BATCH_SIZE) {
      await flushBatch();
    }
  }

  await flushBatch();
  return { applied, writes: Array.from(writes), drained: true };
}

async function removeDrainedQueueFiles(queueFilePath: string, checkpointPath: string): Promise<void> {
  await rm(queueFilePath, { force: true });
  await rm(checkpointPath, { force: true });
}

function applyQueuedEventBatch(
  parsed: ParsedWritebackEventsArgs,
  events: ParsedWritebackEventArgs["options"]["event"][],
): Promise<SomaWritebackResult> {
  return applySomaMemoryEventWritebacks({
    somaHome: parsed.options.somaHome,
    substrate: parsed.options.substrate,
    events,
  });
}

async function* readQueuedEventLines(path: string): AsyncGenerator<string> {
  const exists = await stat(path).then(
    () => true,
    (error: unknown) => {
      if (isEnoent(error)) return false;
      throw error;
    },
  );
  if (!exists) throw new Error(`Queued writeback file does not exist: ${path}`);

  const lines = createInterface({
    input: createReadStream(path, { encoding: "utf8" }),
    crlfDelay: Infinity,
  });
  for await (const line of lines) {
    yield line;
  }
}

async function readQueueCheckpoint(path: string): Promise<number> {
  const raw = await readFile(path, "utf8").catch((error: unknown) => {
    if (isEnoent(error)) return undefined;
    throw error;
  });
  if (raw === undefined) return 0;
  const value = Number.parseInt(raw, 10);
  return Number.isFinite(value) && value > 0 ? value : 0;
}

async function writeQueueCheckpoint(path: string, appliedEvents: number): Promise<void> {
  await writeFile(path, `${appliedEvents}`, "utf8");
}

function parseQueuedEvent(line: string, defaultSubstrate?: SomaMemoryEventInput["substrate"]): ParsedWritebackEventArgs["options"]["event"] {
  const parsed: unknown = JSON.parse(line);
  if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed)) {
    throw new Error("Queued writeback event must be a JSON object.");
  }
  const event = parsed as Record<string, unknown>;
  if (typeof event.kind !== "string" || event.kind.trim().length === 0) {
    throw new Error("Queued writeback event is missing required field: kind.");
  }
  if (typeof event.summary !== "string" || event.summary.trim().length === 0) {
    throw new Error("Queued writeback event is missing required field: summary.");
  }
  const substrate = typeof event.substrate === "string" ? parseSubstrate(event.substrate) : defaultSubstrate;
  const artifactPaths = Array.isArray(event.artifactPaths)
    ? event.artifactPaths.filter((path): path is string => typeof path === "string")
    : undefined;
  const metadata = typeof event.metadata === "object" && event.metadata !== null && !Array.isArray(event.metadata)
    ? event.metadata as Record<string, unknown>
    : undefined;
  return {
    kind: event.kind,
    summary: event.summary,
    substrate,
    timestamp: typeof event.timestamp === "string" ? event.timestamp : undefined,
    artifactPaths: artifactPaths && artifactPaths.length > 0 ? artifactPaths : undefined,
    metadata,
  };
}

function formatWritebackResult(result: SomaWritebackResult): string {
  return [
    "Soma writeback applied",
    `merge: ${result.merge}`,
    "",
    "Writes:",
    ...result.writes.map((path: string) => `- ${path}`),
  ].join("\n");
}

function formatWritebackQueueResult(count: number, writes: string[]): string {
  return [
    "Soma writeback queue applied",
    `events: ${count}`,
    "",
    "Writes:",
    ...writes.map((path: string) => `- ${path}`),
  ].join("\n");
}
