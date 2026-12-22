import { randomUUID } from "node:crypto";
import { lstat, realpath, stat } from "node:fs/promises";
import { dirname, resolve } from "node:path";
import { isEnoent, isInsidePath } from "../../core/index";
import { WEEK_PLACEHOLDER, weekdayName, weeklyOutputParams, type WeeklyOutputParams } from "./goal-kinds/weekly-output";
import { localDate, localInstant, resolveTimezone } from "./workdays";
import type { GoalSenseValue } from "./goal-sense";
import {
  publishRunFinished,
  type RunFinishedPublisher,
  type RunFinishedResult,
  type RunLedgerEnv,
} from "./run-ledger";

export type WeeklyOutputOptions = WeeklyOutputParams;

export interface WeeklyOutputSensorDeps {
  somaHome: string;
  env?: RunLedgerEnv;
  publish?: RunFinishedPublisher;
  now?: () => Date;
  runId?: () => string;
  stdout?: (line: string) => void;
}

export interface WeeklyOutputSensorResult {
  /** 0 measured, 1 output unreadable, 2 refused before reading. */
  exitCode: 0 | 1 | 2;
  value?: GoalSenseValue;
  /** Monday's ISO date of the week that was checked. */
  week?: string;
  ledger?: RunFinishedResult;
  error?: string;
}

export interface WeeklyOutputCheck {
  week: string;
  due: Date;
  /** The template with the week filled in, relative to the soma home. */
  relativePath: string;
  present: boolean;
  /** The one place presence becomes a goal state: present on-track, absent off-track. */
  state: GoalSenseValue;
}

/** A refusal this module states itself, safe to quote: it names no absolute path. */
class WeeklyOutputReadError extends Error {}

function isoDate(day: Date): string {
  return day.toISOString().slice(0, 10);
}

/**
 * The latest week whose due weekday and time in the timezone is at or before
 * the instant, named by its Monday. A Sunday due date belongs to the week
 * that started six days earlier.
 */
export function dueWeek(dueWeekday: number, dueTime: string, timeZone: string, instant: Date): { week: string; due: Date } {
  // This UTC Date represents a calendar date, not an instant in the timezone.
  const day = new Date(`${localDate(timeZone, instant)}T00:00:00Z`);
  day.setUTCDate(day.getUTCDate() - ((day.getUTCDay() - dueWeekday + 7) % 7));
  let due = localInstant(isoDate(day), dueTime, timeZone);
  if (due.getTime() > instant.getTime()) {
    day.setUTCDate(day.getUTCDate() - 7);
    due = localInstant(isoDate(day), dueTime, timeZone);
  }
  day.setUTCDate(day.getUTCDate() - ((dueWeekday + 6) % 7));
  return { week: isoDate(day), due };
}

function assertInsideHome(realPath: string, realHome: string): void {
  if (!isInsidePath(realPath, realHome)) throw new WeeklyOutputReadError("output path resolves outside the soma home");
}

/**
 * An absent file is a measurement only when the place it would be stays in
 * the soma home: the nearest existing entry on the way up, the file itself
 * included, must resolve inside it, and no dangling symlink may stand on the
 * way.
 */
async function assertAbsenceInsideHome(home: string, target: string, realHome: string): Promise<void> {
  for (let entry = target; isInsidePath(entry, home); entry = dirname(entry)) {
    try {
      await lstat(entry);
    } catch (error) {
      if (isEnoent(error)) continue;
      throw error;
    }
    let real: string;
    try {
      real = await realpath(entry);
    } catch (error) {
      if (isEnoent(error)) throw new WeeklyOutputReadError("output path is a dangling symlink");
      throw error;
    }
    assertInsideHome(real, realHome);
    return;
  }
  throw new WeeklyOutputReadError("output path resolves outside the soma home");
}

/**
 * Whether the latest due week's file exists. Absent is a measurement; any
 * other failure, a path that leads out of the soma home or a non-file throws.
 */
export async function checkWeeklyOutput(
  params: Pick<WeeklyOutputParams, "path" | "due_weekday" | "due_time">,
  timeZone: string,
  somaHome: string,
  instant: Date,
): Promise<WeeklyOutputCheck> {
  const { week, due } = dueWeek(params.due_weekday, params.due_time, timeZone, instant);
  const relativePath = params.path.replace(WEEK_PLACEHOLDER, week);
  const home = resolve(somaHome);
  const target = resolve(home, relativePath);
  if (!isInsidePath(target, home) || target === home) {
    throw new WeeklyOutputReadError("output path resolves outside the soma home");
  }
  const realHome = await realpath(home);
  let realTarget: string;
  try {
    realTarget = await realpath(target);
  } catch (error) {
    if (!isEnoent(error)) throw error;
    await assertAbsenceInsideHome(home, target, realHome);
    return { week, due, relativePath, present: false, state: "off-track" };
  }
  assertInsideHome(realTarget, realHome);
  if (!(await stat(realTarget)).isFile()) throw new WeeklyOutputReadError("output path is not a regular file");
  return { week, due, relativePath, present: true, state: "on-track" };
}

/** Name the failure without quoting an absolute path. */
function readFailureReason(failure: unknown): string {
  if (failure instanceof WeeklyOutputReadError) return failure.message;
  if (failure instanceof RangeError) return failure.message;
  const code = failure instanceof Error && "code" in failure && typeof failure.code === "string" ? failure.code : undefined;
  return code ?? "unreadable";
}

/** The latest due week's file: present on-track, absent off-track, unreadable no state. */
export async function runWeeklyOutputSensor(
  options: WeeklyOutputOptions,
  deps: WeeklyOutputSensorDeps,
): Promise<WeeklyOutputSensorResult> {
  const parsed = weeklyOutputParams.safeParse(options);
  if (!parsed.success) {
    const fields = [...new Set(parsed.error.issues.map((issue) => issue.path[0] ?? "params"))];
    return { exitCode: 2, error: `soma goal sense weekly-output: invalid ${fields.join(", ")}; output not read` };
  }
  const p = parsed.data;
  const timezone = resolveTimezone(p.timezone);
  const now = deps.now ?? (() => new Date());
  const instant = now();
  const startedAt = instant.toISOString();
  let measured: { check: WeeklyOutputCheck; value: GoalSenseValue } | undefined;
  let error: string | undefined;
  try {
    const check = await checkWeeklyOutput(p, timezone, deps.somaHome, instant);
    measured = { check, value: check.state };
  } catch (failure) {
    error = `soma goal sense weekly-output: output read failed: ${readFailureReason(failure)}`;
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
  const { check, value } = measured;
  const stdout = deps.stdout ?? ((line: string) => process.stdout.write(`${line}\n`));
  stdout(`${p.goal}: ${value} (${check.relativePath} ${check.present ? "present" : "missing"} for the week of ${check.week}, due ${weekdayName(p.due_weekday)} ${p.due_time} ${timezone}; run ledger: ${ledger})`);
  return { exitCode: 0, value, week: check.week, ledger };
}
