/**
 * The zone for local dates: the explicit flag, then config.yaml's `timezone`,
 * then the system zone, then UTC. Callers validate the first two as IANA zones.
 */
export function resolveTimezone(explicit?: string, configured?: string): string {
  if (explicit !== undefined) return explicit;
  if (configured !== undefined) return configured;
  const system = new Intl.DateTimeFormat().resolvedOptions().timeZone;
  return typeof system === "string" && system.length > 0 ? system : "UTC";
}

function dateFormatter(timeZone: string, withTime = false): Intl.DateTimeFormat {
  return new Intl.DateTimeFormat("en-CA", {
    timeZone, calendar: "iso8601", numberingSystem: "latn",
    year: "numeric", month: "2-digit", day: "2-digit",
    ...(withTime ? { hourCycle: "h23", hour: "2-digit", minute: "2-digit", second: "2-digit" } as const : {}),
  });
}

function part(parts: Intl.DateTimeFormatPart[], type: Intl.DateTimeFormatPartTypes): string {
  const value = parts.find((item) => item.type === type)?.value;
  if (value === undefined) throw new RangeError(`Local date is missing ${type}`);
  return value;
}

function dateText(parts: Intl.DateTimeFormatPart[]): string {
  return `${part(parts, "year").padStart(4, "0")}-${part(parts, "month")}-${part(parts, "day")}`;
}

/** The instant's calendar date (YYYY-MM-DD) in an Intl-supported IANA timezone. */
export function localDate(timeZone: string, instant: Date): string {
  return dateText(dateFormatter(timeZone).formatToParts(instant));
}

/**
 * The instant of a local wall-clock time (HH:MM, 24-hour) on a calendar date.
 * Throws when a transition skips that time; on a repeated hour it returns the
 * instant the offset search settles on.
 */
export function localInstant(date: string, time: string, timeZone: string): Date {
  const formatter = dateFormatter(timeZone, true);
  const wall = Date.parse(`${date}T${time}:00Z`);
  if (!Number.isFinite(wall)) throw new RangeError("Local date or time is not valid");
  let candidate = wall;
  // Re-evaluate the offset at the candidate, since the UTC wall time can have a
  // different offset from the local wall time on a transition date.
  for (let attempt = 0; attempt < 4; attempt++) {
    const parts = formatter.formatToParts(new Date(candidate));
    const represented = Date.parse(`${dateText(parts)}T${part(parts, "hour")}:${part(parts, "minute")}:${part(parts, "second")}Z`);
    if (represented === wall) return new Date(candidate);
    candidate += wall - represented;
  }
  // Some IANA transitions skip the time entirely. Do not invent it.
  throw new RangeError(`Local ${time === "00:00" ? "midnight" : `time ${time}`} does not exist on ${date} in ${timeZone}`);
}

function localMidnight(date: string, timeZone: string): Date {
  return localInstant(date, "00:00", timeZone);
}

/**
 * Midnight on the Nth most recent Monday-Friday date, including the instant's
 * own date when it is a weekday. Holidays are ordinary weekdays. Throws for an
 * invalid count/timezone/instant, or if the target local midnight was skipped.
 */
export function workdayWindowStart(workdays: number, timeZone: string, instant: Date): Date {
  if (!Number.isSafeInteger(workdays) || workdays < 1) {
    throw new RangeError("Workdays must be a positive safe integer");
  }
  // This UTC Date represents a calendar date, not an instant in the timezone.
  const day = new Date(`${localDate(timeZone, instant)}T00:00:00Z`);
  const weekday = day.getUTCDay();
  if (weekday === 0) day.setUTCDate(day.getUTCDate() - 2);
  else if (weekday === 6) day.setUTCDate(day.getUTCDate() - 1);

  const remaining = workdays - 1;
  const weekdays = remaining % 5;
  const daysBack = Math.floor(remaining / 5) * 7 + weekdays + (weekdays >= day.getUTCDay() ? 2 : 0);
  day.setUTCDate(day.getUTCDate() - daysBack);
  return localMidnight(day.toISOString().slice(0, 10), timeZone);
}
