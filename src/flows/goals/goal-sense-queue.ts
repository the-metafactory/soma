import { Database } from "bun:sqlite";
import { randomUUID } from "node:crypto";
import { queueSensorParams, type QueueParams, type QueueSensorParams } from "./goal-kinds/queue";
import type { GoalSenseValue } from "./goal-sense";
import {
  openReadOnlySource,
  readJsonSourceItems,
  sourceItems,
  sourceLabel,
  sourceReadFailureReason,
  unsupportedSourceReason,
  type GoalSensorSource,
} from "./goal-sources";
import {
  publishRunFinished,
  type RunFinishedPublisher,
  type RunFinishedResult,
  type RunLedgerEnv,
} from "./run-ledger";

export type QueueSensorOptions = Omit<QueueSensorParams, "route"> & { route?: QueueParams["route"] };

export interface QueueSensorDeps {
  somaHome: string;
  env?: RunLedgerEnv;
  publish?: RunFinishedPublisher;
  now?: () => Date;
  runId?: () => string;
  stdout?: (line: string) => void;
}

export interface QueueSensorResult {
  /** 0 measured, 1 source unreadable, 2 refused before opening the source. */
  exitCode: 0 | 1 | 2;
  value?: GoalSenseValue;
  count?: number;
  ledger?: RunFinishedResult;
  error?: string;
}

/** Read Ranger's journal without importing its store, migrating or creating it. */
export function countOpenEscalations(journalPath: string, route: QueueParams["route"]): number {
  const journal = new Database(journalPath, { readonly: true, create: false, strict: true });
  try {
    const row = journal.query<{ count: number }, [string]>(
      "SELECT COUNT(*) AS count FROM escalations WHERE status = 'open' AND route = ?",
    ).get(route);
    if (row === null) throw new Error("escalation count was not returned");
    return row.count;
  } finally {
    journal.close();
  }
}

/** Open items now. Ranger escalations filter by route; declared sources have no route. */
export function countOpenItems(source: GoalSensorSource, route: QueueParams["route"]): number {
  if (source.type === "ranger-escalations") return countOpenEscalations(source.path, route);
  if (source.type === "json") return readJsonSourceItems(source.path).filter((item) => item.status === "open").length;
  if (source.open_count === undefined) throw new Error("source declares no open_count query");
  const database = openReadOnlySource(source.path);
  try {
    let row: { count?: unknown } | undefined;
    // Stop at the second row: a malformed query need not be read to its end.
    for (const next of database.query<{ count?: unknown }, []>(source.open_count).iterate()) {
      if (row !== undefined) throw new Error("open_count did not return exactly one row");
      row = next;
    }
    if (row === undefined) throw new Error("open_count did not return exactly one row");
    if (typeof row.count !== "number" || !Number.isSafeInteger(row.count) || row.count < 0) {
      throw new Error("open_count did not return a nonnegative integer count column");
    }
    return row.count;
  } finally {
    database.close();
  }
}

/** A queue level against max; unavailable evidence fails without a goal state. */
export async function runQueueSensor(
  options: QueueSensorOptions,
  source: GoalSensorSource,
  deps: QueueSensorDeps,
): Promise<QueueSensorResult> {
  const parsed = queueSensorParams.safeParse(options);
  if (!parsed.success) {
    const fields = [...new Set(parsed.error.issues.map((issue) => issue.path[0] ?? "params"))];
    return { exitCode: 2, error: `soma goal sense queue: invalid ${fields.join(", ")}; ${sourceLabel(source)} not read` };
  }
  const p = parsed.data;
  const unsupported = unsupportedSourceReason(source, "queue");
  if (unsupported !== undefined) return { exitCode: 2, error: `soma goal sense queue: ${unsupported}; source not read` };
  const now = deps.now ?? (() => new Date());
  const startedAt = now().toISOString();
  let measured: { count: number; value: GoalSenseValue } | undefined;
  let error: string | undefined;
  try {
    const count = countOpenItems(source, p.route);
    measured = { count, value: count <= p.max ? "on-track" : "off-track" };
  } catch (failure) {
    error = `soma goal sense queue: ${sourceLabel(source)} read failed: ${sourceReadFailureReason(failure, source)}`;
  }
  const ledger = await publishRunFinished({
    kind: "job",
    ref: `goal-sense/${p.goal}`,
    runId: deps.runId?.() ?? randomUUID(),
    outcome: measured === undefined ? "failed" : "succeeded",
    startedAt,
    endedAt: now().toISOString(),
    serves: { goal: p.goal },
    ...(measured === undefined ? {} : { state: { subject: p.goal, value: measured.value } }),
  }, { somaHome: deps.somaHome, substrate: "custom", env: deps.env, publish: deps.publish });

  if (measured === undefined) return { exitCode: 1, ledger, error };
  const stdout = deps.stdout ?? ((line: string) => process.stdout.write(`${line}\n`));
  stdout(`${p.goal}: ${measured.value} (${measured.count} open ${sourceItems(source, p.route)}, max ${p.max}; run ledger: ${ledger})`);
  return { exitCode: 0, ...measured, ledger };
}
