import { z } from "zod";
import { resolveTimezone } from "../workdays";
import { ianaTimezone } from "./rate";
import type { GoalBaselineDeps, GoalBaseline, GoalKind } from "./types";

/** Replaced by the ISO date (YYYY-MM-DD) of the week's Monday. */
export const WEEK_PLACEHOLDER = "{week}";

const PATH_SEGMENT = /^[A-Za-z0-9._{}-]+$/;

/**
 * Relative to the soma home, `/`-separated, with exactly one `{week}` and no
 * `.` or `..` segment, so no template can name a file outside the soma home.
 */
function isContainedTemplate(template: string): boolean {
  if (template.split(WEEK_PLACEHOLDER).length !== 2) return false;
  if (/[{}]/.test(template.replace(WEEK_PLACEHOLDER, ""))) return false;
  return template.split("/").every((segment) => PATH_SEGMENT.test(segment) && segment !== "." && segment !== "..");
}

export const weeklyOutputParams = z.strictObject({
  goal: z.string().regex(/^G\d+$/),
  path: z.string().max(256).refine(isContainedTemplate,
    `A relative path inside the soma home with one ${WEEK_PLACEHOLDER} and no . or .. segment`),
  /** 0 is Sunday, as in cron. */
  due_weekday: z.number().int().min(0).max(6),
  /** Local 24-hour HH:MM. */
  due_time: z.string().regex(/^(?:[01]\d|2[0-3]):[0-5]\d$/),
  /** Unset resolves at run time: config.yaml's `timezone`, then the system zone, then UTC. */
  timezone: ianaTimezone.optional(),
});

export type WeeklyOutputParams = z.output<typeof weeklyOutputParams>;

/** The weekday's English name; 2026-01-04 is a Sunday. */
export function weekdayName(weekday: number): string {
  return new Date(Date.UTC(2026, 0, 4 + weekday)).toLocaleDateString("en", { weekday: "long", timeZone: "UTC" });
}

export const weeklyOutputKind = {
  id: "weekly-output",
  role: "sensor",
  description: "Check that the latest due week's output file exists under the soma home, for a job that writes one file per week.",
  params: weeklyOutputParams,
  private: {},
  schedule: { schedule: "30 6 * * *", timezone: "Europe/Zurich" },
  target: "@jc/goal-sense-weekly-output",
  command: ["soma", "goal", "sense", "weekly-output"],
  argv: (params: WeeklyOutputParams): string[] => {
    const p = weeklyOutputParams.parse(params);
    return ["--goal", p.goal, "--path", p.path, "--due-weekday", String(p.due_weekday), "--due-time", p.due_time,
      ...(p.timezone === undefined ? [] : ["--timezone", p.timezone])];
  },
  baseline: async (params: WeeklyOutputParams, deps: GoalBaselineDeps): Promise<GoalBaseline> => {
    const p = weeklyOutputParams.parse(params);
    if (deps.somaHome === undefined) throw new Error("The soma home is not known");
    const timezone = resolveTimezone(p.timezone, deps.timezone);
    const { checkWeeklyOutput } = await import("../goal-sense-weekly-output");
    const check = await checkWeeklyOutput(p, timezone, deps.somaHome, (deps.now ?? (() => new Date()))());
    return { state: check.present ? "on-track" : "off-track",
      summary: `${check.relativePath} ${check.present ? "present" : "missing"} for the week of ${check.week} (${timezone})` };
  },
  stateRuleTemplate: "The {path} file of the latest week whose due time ({due_weekday} {due_time} in {timezone}) has passed exists: on-track; missing: off-track; failed read: no state.",
  stateRule: (params: WeeklyOutputParams): string => {
    const p = weeklyOutputParams.parse(params);
    const zone = p.timezone ?? "the configured timezone";
    return `The ${p.path} file of the latest week whose due time (${weekdayName(p.due_weekday)} ${p.due_time} in ${zone}) has passed exists: on-track; missing: off-track; failed read: no state.`;
  },
} as const satisfies GoalKind<typeof weeklyOutputParams>;
