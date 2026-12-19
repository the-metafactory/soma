import { appendEventBatch, parseTelemetryEventLine, streamEventRecords } from "../events/index";
import { EVENTS_REPLICA_DIR } from "./scopes";

/**
 * The logical event stream (closed segments, then the live tail) as a
 * replication tree stores it: one JSONL file per month of event timestamp,
 * union by event id. Months keep each push's changed blob small, and the
 * order inside a file is deterministic on every replica:
 *
 * 1. events with a parseable timestamp, by timestamp, ties by event id;
 * 2. events whose timestamp does not parse, in source order, in `undated.jsonl`.
 */
export interface EventRow {
  id: string;
  line: string;
  time: number;
}

export interface MalformedEventRow {
  source: string;
  line: number;
}

const UNDATED = "undated";
const MALFORMED_REPORT_LIMIT = 50;

function monthOf(row: EventRow): string {
  if (Number.isNaN(row.time)) return UNDATED;
  return new Date(row.time).toISOString().slice(0, 7);
}

export function eventReplicaPath(month: string): string {
  return `${EVENTS_REPLICA_DIR}/${month}.jsonl`;
}

export function compareEvents(left: EventRow, right: EventRow): number {
  if (left.time !== right.time) return left.time - right.time;
  return left.id < right.id ? -1 : left.id > right.id ? 1 : 0;
}

/** Groups rows into month files in the deterministic order. */
export function eventReplicaFiles(rows: Iterable<EventRow>): Map<string, string> {
  const months = new Map<string, EventRow[]>();
  for (const row of rows) {
    const month = monthOf(row);
    const bucket = months.get(month) ?? [];
    bucket.push(row);
    months.set(month, bucket);
  }
  const files = new Map<string, string>();
  for (const [month, bucket] of [...months.entries()].sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0))) {
    if (month !== UNDATED) bucket.sort(compareEvents);
    files.set(eventReplicaPath(month), `${bucket.map((row) => row.line).join("\n")}\n`);
  }
  return files;
}

function toRow(line: string): EventRow | undefined {
  const event = parseTelemetryEventLine(line);
  if (event === undefined) return undefined;
  return { id: event.id, line, time: Date.parse(event.timestamp) };
}

/** Reads the local logical stream: the first valid event per id wins, malformed rows are reported by location. */
export async function readLocalEvents(eventsPath: string): Promise<{ rows: Map<string, EventRow>; malformed: MalformedEventRow[]; malformedTotal: number }> {
  const rows = new Map<string, EventRow>();
  const malformed: MalformedEventRow[] = [];
  let malformedTotal = 0;
  for await (const record of streamEventRecords(eventsPath)) {
    if (record.line.trim() === "") continue;
    const row = toRow(record.line);
    if (row === undefined) {
      malformedTotal += 1;
      if (malformed.length < MALFORMED_REPORT_LIMIT) malformed.push({ source: record.path, line: record.lineNumber });
      continue;
    }
    if (!rows.has(row.id)) rows.set(row.id, row);
  }
  return { rows, malformed, malformedTotal };
}

/** Parses a month file from the remote tree. Malformed remote rows are reported, never appended. */
export function parseReplicaEvents(source: string, content: string): { rows: EventRow[]; malformed: MalformedEventRow[] } {
  const rows: EventRow[] = [];
  const malformed: MalformedEventRow[] = [];
  content.split("\n").forEach((line, index) => {
    if (line.trim() === "") return;
    const row = toRow(line);
    if (row === undefined) malformed.push({ source, line: index + 1 });
    else rows.push(row);
  });
  return { rows, malformed };
}

/** Appends remote events this home has not seen, in the deterministic order; returns how many it added. */
export async function appendMissingEvents(eventsPath: string, known: ReadonlySet<string>, incoming: readonly EventRow[]): Promise<number> {
  const added = new Map<string, EventRow>();
  for (const row of incoming) {
    if (!known.has(row.id) && !added.has(row.id)) added.set(row.id, row);
  }
  if (added.size === 0) return 0;
  const ordered = [...added.values()].sort((left, right) => {
    const leftDated = !Number.isNaN(left.time);
    const rightDated = !Number.isNaN(right.time);
    if (leftDated !== rightDated) return leftDated ? -1 : 1;
    return leftDated ? compareEvents(left, right) : 0;
  });
  await appendEventBatch(eventsPath, Buffer.from(`${ordered.map((row) => row.line).join("\n")}\n`, "utf8"));
  return added.size;
}
