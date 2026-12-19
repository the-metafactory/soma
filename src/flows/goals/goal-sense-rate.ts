import { Database } from "bun:sqlite";
import { randomUUID } from "node:crypto";
import { rateSensorParams, type RateParams, type RateSensorParams } from "./goal-kinds/rate";
import { resolveTimezone, workdayWindowStart } from "./workdays";
import type { GoalSenseValue } from "./goal-sense";
import {
  closedInWindow,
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

export type RateSensorOptions = Omit<RateSensorParams, "route"> & Partial<Pick<RateSensorParams, "route">>;

export interface RateSensorDeps {
  somaHome: string;
  env?: RunLedgerEnv;
  publish?: RunFinishedPublisher;
  now?: () => Date;
  runId?: () => string;
  stdout?: (line: string) => void;
}

export interface RateSensorResult {
  /** 0 measured, 1 source unreadable, 2 refused before opening the source. */
  exitCode: 0 | 1 | 2;
  value?: GoalSenseValue;
  count?: number;
  ledger?: RunFinishedResult;
  error?: string;
}

/** Read Ranger's journal without importing its store, migrating or creating it. */
export function countClosedEscalations(journalPath: string, route: RateParams["route"], start: Date, end: Date): number {
  const journal = new Database(journalPath, { readonly: true, create: false, strict: true });
  try {
    const rows = journal.query<{ closed_at: string }, [string]>(
      "SELECT closed_at FROM escalations WHERE status = 'closed' AND route = ? AND closed_at IS NOT NULL",
    ).iterate(route);
    let count = 0;
    for (const row of rows) {
      // Compare instants, not ISO strings: offsets need not match UTC spelling.
      const closedAt = Date.parse(row.closed_at);
      if (!Number.isFinite(closedAt)) throw new Error("escalation closed_at is not an ISO instant");
      if (closedAt >= start.getTime() && closedAt <= end.getTime()) count++;
    }
    return count;
  } finally {
    journal.close();
  }
}

/** Closures between start and end, inclusive. Ranger escalations filter by route; declared sources have no route. */
export function countClosedItems(source: GoalSensorSource, route: RateParams["route"], start: Date, end: Date): number {
  if (source.type === "ranger-escalations") return countClosedEscalations(source.path, route, start, end);
  if (source.type === "json") {
    return readJsonSourceItems(source.path).filter((item) =>
      item.status === "closed" && item.closed_at !== undefined && closedInWindow(item.closed_at, start, end)).length;
  }
  if (source.closed_at === undefined) throw new Error("source declares no closed_at query");
  const database = openReadOnlySource(source.path);
  try {
    const statement = database.query<Record<string, unknown>, []>(source.closed_at);
    // Check the columns, not a row: an empty result must not hide a misnamed column.
    if (!statement.columnNames.includes("closed_at")) throw new Error("closed_at query returned no closed_at column");
    let count = 0;
    for (const row of statement.iterate()) {
      if (row.closed_at !== null && closedInWindow(row.closed_at, start, end)) count++;
    }
    return count;
  } finally {
    database.close();
  }
}

/** Closed events against min; unavailable evidence fails without a goal state. */
export async function runRateSensor(
  options: RateSensorOptions,
  source: GoalSensorSource,
  deps: RateSensorDeps,
): Promise<RateSensorResult> {
  const parsed = rateSensorParams.safeParse(options);
  if (!parsed.success) {
    const fields = [...new Set(parsed.error.issues.map((issue) => issue.path[0] ?? "params"))];
    return { exitCode: 2, error: `soma goal sense rate: invalid ${fields.join(", ")}; ${sourceLabel(source)} not read` };
  }
  const p = parsed.data;
  const unsupported = unsupportedSourceReason(source, "rate");
  if (unsupported !== undefined) return { exitCode: 2, error: `soma goal sense rate: ${unsupported}; source not read` };
  const timezone = resolveTimezone(p.timezone);
  const now = deps.now ?? (() => new Date());
  const instant = now();
  const startedAt = instant.toISOString();
  let measured: { count: number; value: GoalSenseValue } | undefined;
  let error: string | undefined;
  try {
    const start = workdayWindowStart(p.window_workdays, timezone, instant);
    const count = countClosedItems(source, p.route, start, instant);
    measured = { count, value: count >= p.min ? "on-track" : "off-track" };
  } catch (failure) {
    error = `soma goal sense rate: ${sourceLabel(source)} read failed: ${sourceReadFailureReason(failure, source)}`;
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
  stdout(`${p.goal}: ${measured.value} (${measured.count} closed ${sourceItems(source, p.route)}, min ${p.min} in ${p.window_workdays} workdays (${timezone}); run ledger: ${ledger})`);
  return { exitCode: 0, ...measured, ledger };
}
