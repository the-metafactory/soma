import { z } from "zod";
import { resolveTimezone, workdayWindowStart } from "../workdays";
import { goalSourceName, queueParams, rangerJournalPath } from "./queue";
import type { GoalBaselineDeps, GoalBaseline, GoalKind } from "./types";

export const ianaTimezone = z.string().refine((timezone) => {
  try {
    new Intl.DateTimeFormat("en", { timeZone: timezone });
    return true;
  } catch (error) {
    if (error instanceof RangeError) return false;
    throw error;
  }
}, "Unknown timezone");

export const rateParams = z.strictObject({
  goal: queueParams.shape.goal,
  source: queueParams.shape.source,
  min: z.number().int().nonnegative(),
  window_workdays: z.number().int().positive(),
  /** Unset resolves at run time: config.yaml's `timezone`, then the system zone, then UTC. */
  timezone: ianaTimezone.optional(),
  route: queueParams.shape.route,
});

export type RateParams = z.output<typeof rateParams>;

/** The command's params: `--source` also accepts a `goals.sources` name from config.yaml. */
export const rateSensorParams = rateParams.extend({ source: goalSourceName });
export type RateSensorParams = z.output<typeof rateSensorParams>;

export const rateKind = {
  id: "rate",
  role: "sensor",
  description: "Count Ranger escalations closed in a workday window against a minimum.",
  params: rateParams,
  private: {},
  schedule: { schedule: "30 6 * * *", timezone: "Europe/Zurich" },
  target: "@jc/goal-sense-rate",
  command: ["soma", "goal", "sense", "rate"],
  argv: (params: RateParams): string[] => {
    const p = rateParams.parse(params);
    return ["--goal", p.goal, "--source", p.source, "--min", String(p.min),
      "--window-workdays", String(p.window_workdays), ...(p.timezone === undefined ? [] : ["--timezone", p.timezone]),
      "--route", p.route];
  },
  baseline: async (params: RateParams, deps: GoalBaselineDeps): Promise<GoalBaseline> => {
    const p = rateParams.parse(params);
    const timezone = resolveTimezone(p.timezone, deps.timezone);
    const instant = (deps.now ?? (() => new Date()))();
    const start = workdayWindowStart(p.window_workdays, timezone, instant);
    const { countClosedEscalations } = await import("../goal-sense-rate");
    const count = countClosedEscalations(rangerJournalPath(deps), p.route, start, instant);
    return { state: count >= p.min ? "on-track" : "off-track",
      summary: `${count} closed ${p.route} escalations, min ${p.min} in ${p.window_workdays} workdays (${timezone})` };
  },
  stateRuleTemplate: "At least {min} closed {route} escalations in the last {window_workdays} workdays in {timezone}: on-track; fewer: off-track; failed journal read: no state.",
  stateRule: (params: RateParams): string => {
    const p = rateParams.parse(params);
    const zone = p.timezone ?? "the configured timezone";
    return `At least ${p.min} closed ${p.route} escalations in the last ${p.window_workdays} workdays in ${zone}: on-track; fewer: off-track; failed journal read: no state.`;
  },
} as const satisfies GoalKind<typeof rateParams>;
