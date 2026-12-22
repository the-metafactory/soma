import { afterEach, expect, test } from "bun:test";
import { mkdir, mkdtemp, readdir, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { validateExecutionRunFinished, type ExecutionRunFinishedEvent } from "@the-metafactory/myelin";
import { parseGoalArgs, runGoalCli } from "../src/cli/goal";
import { runSomaCli } from "../src/cli";
import { SomaCliError } from "../src/cli/errors";
import { dueWeek, runWeeklyOutputSensor, type WeeklyOutputSensorDeps } from "../src/flows/goals/goal-sense-weekly-output";
import { weeklyOutputKind, weeklyOutputParams } from "../src/flows/goals/goal-kinds/weekly-output";
import { goalKinds } from "../src/flows/goals/goal-kinds/registry";
import { buildRunFinishedEnvelope } from "../src/flows/goals/run-ledger";

const roots: string[] = [];
afterEach(async () => {
  await Promise.all(roots.splice(0).map((root) => rm(root, { recursive: true, force: true })));
});

const options = { goal: "G8", path: "outputs/G8-{week}.md", due_weekday: 5, due_time: "22:00", timezone: "Europe/Zurich" } as const;
// Friday 2026-12-11, 22:00 in Zurich (CET, UTC+1) is 21:00Z.
const AFTER_DUE = new Date("2026-12-11T21:00:00Z");

/** CLI tests inject no soma home, so the one from --soma-home is the one read. */
function cliDeps(deps: WeeklyOutputSensorDeps): Partial<WeeklyOutputSensorDeps> {
  const { somaHome: _home, ...rest } = deps;
  return rest;
}

async function fixture(now: Date = AFTER_DUE, files: string[] = []) {
  const root = await mkdtemp(join(tmpdir(), "soma-weekly-output-"));
  roots.push(root);
  const somaHome = join(root, ".soma");
  await mkdir(somaHome, { recursive: true });
  for (const file of files) {
    await mkdir(dirname(join(somaHome, file)), { recursive: true });
    await writeFile(join(somaHome, file), "proposal\n");
  }
  const events: ExecutionRunFinishedEvent[] = [];
  const stdout: string[] = [];
  const deps: WeeklyOutputSensorDeps = {
    somaHome, env: { SOMA_PRINCIPAL: "jc" },
    now: () => now, stdout: (line) => stdout.push(line),
    publish: (event) => { events.push(event); return Promise.resolve(); },
  };
  return { root, somaHome, events, stdout, deps };
}

test("the due week's file present is on-track and publishes an ID-only state", async () => {
  const h = await fixture(AFTER_DUE, ["outputs/G8-2026-12-07.md"]);
  expect(await runWeeklyOutputSensor(options, h.deps)).toMatchObject({ exitCode: 0, value: "on-track", week: "2026-12-07" });
  expect(h.events).toHaveLength(1);
  expect(h.events[0].input.payload).toMatchObject({
    producer: "soma", ran: { kind: "job", ref: "goal-sense/G8" }, serves: { goal: "G8" },
    outcome: "succeeded", state: { subject: "G8", value: "on-track" },
  });
  const envelope = await buildRunFinishedEnvelope(h.events[0]);
  expect(validateExecutionRunFinished(envelope)).toEqual({ valid: true, errors: [] });
  expect(JSON.stringify(envelope)).not.toContain(h.somaHome);
  expect(h.stdout).toEqual([expect.stringContaining("G8: on-track (outputs/G8-2026-12-07.md present for the week of 2026-12-07, due Friday 22:00 Europe/Zurich")]);
});

test("the due week's file missing is off-track, even when an older week's file exists", async () => {
  const h = await fixture(AFTER_DUE, ["outputs/G8-2026-11-30.md"]);
  expect(await runWeeklyOutputSensor(options, h.deps)).toMatchObject({ exitCode: 0, value: "off-track", week: "2026-12-07" });
  expect(h.events[0].input.payload).toMatchObject({ outcome: "succeeded", state: { subject: "G8", value: "off-track" } });
  expect(h.stdout[0]).toContain("G8: off-track (outputs/G8-2026-12-07.md missing");
});

test.each([
  // Friday 21:59:59 in Zurich: this week is not yet due, so last week is checked.
  { at: "2026-12-11T20:59:59.999Z", week: "2026-11-30" },
  // Friday 22:00 in Zurich: this week is due.
  { at: "2026-12-11T21:00:00Z", week: "2026-12-07" },
  // The weekend and the next Monday to Friday 21:59 still check the same week.
  { at: "2026-12-13T12:00:00Z", week: "2026-12-07" },
  { at: "2026-12-18T20:59:59Z", week: "2026-12-07" },
  // Autumn change (25 Oct): Friday 23 Oct 22:00 is 20:00Z (CEST), Friday 30 Oct 22:00 is 21:00Z (CET).
  { at: "2026-10-23T19:59:59Z", week: "2026-10-12" },
  { at: "2026-10-23T20:00:00Z", week: "2026-10-19" },
  { at: "2026-10-30T20:59:59Z", week: "2026-10-19" },
  { at: "2026-10-30T21:00:00Z", week: "2026-10-26" },
  // Spring change (29 Mar): Friday 3 Apr 22:00 is 20:00Z (CEST).
  { at: "2026-04-03T19:59:59Z", week: "2026-03-23" },
  { at: "2026-04-03T20:00:00Z", week: "2026-03-30" },
])("week boundary at $at checks the week of $week", async ({ at, week }) => {
  const now = new Date(at);
  expect(dueWeek(5, "22:00", "Europe/Zurich", now).week).toBe(week);
  const h = await fixture(now, [`outputs/G8-${week}.md`]);
  expect(await runWeeklyOutputSensor(options, h.deps)).toMatchObject({ exitCode: 0, value: "on-track", week });
});

test("a Sunday due day belongs to the week that started the Monday before", () => {
  expect(dueWeek(0, "18:00", "Europe/Zurich", new Date("2026-12-13T17:00:00Z")).week).toBe("2026-12-07");
  expect(dueWeek(0, "18:00", "Europe/Zurich", new Date("2026-12-13T16:59:59Z")).week).toBe("2026-11-30");
  expect(dueWeek(1, "06:00", "Europe/Zurich", new Date("2026-12-14T05:00:00Z")).week).toBe("2026-12-14");
});

test("the timezone moves the due instant", () => {
  // 22:00 in New York on Friday 11 Dec is 03:00Z on Saturday.
  expect(dueWeek(5, "22:00", "America/New_York", new Date("2026-12-12T02:59:59Z")).week).toBe("2026-11-30");
  expect(dueWeek(5, "22:00", "America/New_York", new Date("2026-12-12T03:00:00Z")).week).toBe("2026-12-07");
});

const traversals = [
  "../outputs/G8-{week}.md", "outputs/../../G8-{week}.md", "/tmp/G8-{week}.md", "outputs/./G8-{week}.md",
  "outputs/{week}/..", "outputs\\..\\G8-{week}.md", "~/G8-{week}.md", "outputs//G8-{week}.md",
  "outputs/G8.md", "outputs/{week}-{week}.md", "outputs/{weeks}.md", "",
];
test.each(traversals)("path template %j is refused before the clock, the file or the ledger", async (path) => {
  const h = await fixture();
  const result = await runWeeklyOutputSensor({ ...options, path }, {
    ...h.deps, now: () => { throw new Error("must refuse before starting a run"); },
  });
  expect(result).toMatchObject({ exitCode: 2 });
  expect(result.error).toContain("invalid path");
  expect(h.events).toEqual([]);
  try {
    parseGoalArgs(["goal", "sense", "weekly-output", "--goal", "G8", "--path", path, "--due-weekday", "5", "--due-time", "22:00"]);
    throw new Error("expected parse refusal");
  } catch (error) {
    expect(error).toBeInstanceOf(SomaCliError);
    expect((error as SomaCliError).exitCode).toBe(2);
  }
});

test.each([
  { name: "a directory symlink out of the soma home, file present", link: "outputs", file: true, reason: "resolves outside the soma home" },
  { name: "a directory symlink out of the soma home, file absent", link: "outputs", file: false, reason: "resolves outside the soma home" },
  { name: "a nested directory symlink out of the soma home, file absent", link: "outputs", file: false, path: "outputs/deep/G8-{week}.md", reason: "resolves outside the soma home" },
  { name: "a dangling file symlink out of the soma home", link: "outputs/G8-2026-12-07.md", file: false, reason: "is a dangling symlink" },
  { name: "a dangling directory symlink to a missing outside directory", link: "outputs", file: false, missingTarget: true, reason: "is a dangling symlink" },
])("$name fails without state and without quoting a path", async ({ link, file, path, missingTarget, reason }) => {
  const h = await fixture();
  const outside = join(h.root, "outside");
  if (missingTarget !== true) await mkdir(outside);
  if (file) await writeFile(join(outside, "G8-2026-12-07.md"), "elsewhere\n");
  if (link === "outputs") await symlink(outside, join(h.somaHome, "outputs"));
  else {
    await mkdir(join(h.somaHome, "outputs"));
    await symlink(join(outside, "G8-2026-12-07.md"), join(h.somaHome, link));
  }
  const result = await runWeeklyOutputSensor({ ...options, ...(path === undefined ? {} : { path }) }, h.deps);
  expect(result).toMatchObject({ exitCode: 1, error: `soma goal sense weekly-output: output read failed: output path ${reason}` });
  expect(result).not.toHaveProperty("value");
  expect(h.events[0].input.payload).toMatchObject({ outcome: "failed", serves: { goal: "G8" } });
  expect(h.events[0].input.payload).not.toHaveProperty("state");
  expect(h.stdout).toEqual([]);
});

test.each([
  { name: "a directory in the file's place", setup: (home: string) => mkdir(join(home, "outputs", "G8-2026-12-07.md"), { recursive: true }), reason: "output path is not a regular file" },
  { name: "a file in a parent directory's place", setup: (home: string) => writeFile(join(home, "outputs"), "not a directory"), reason: "ENOTDIR" },
])("$name fails without state", async ({ setup, reason }) => {
  const h = await fixture();
  await setup(h.somaHome);
  const result = await runWeeklyOutputSensor(options, h.deps);
  expect(result).toMatchObject({ exitCode: 1, error: `soma goal sense weekly-output: output read failed: ${reason}` });
  expect(h.events[0].input.payload.outcome).toBe("failed");
  expect(h.events[0].input.payload).not.toHaveProperty("state");
});

test.each([
  { due_weekday: 7 }, { due_weekday: -1 }, { due_weekday: 1.5 }, { due_time: "24:00" }, { due_time: "9:00" },
  { due_time: "22:00:00" }, { timezone: "Unknown/Zone" }, { goal: "private wording" },
])("invalid params %j are refused with exit 2", async (bad) => {
  const h = await fixture();
  expect(await runWeeklyOutputSensor({ ...options, ...bad }, h.deps)).toMatchObject({ exitCode: 2 });
  expect(h.events).toEqual([]);
});

test("CLI dispatch reads under --soma-home and keeps a failure's exit 1", async () => {
  const h = await fixture(AFTER_DUE, ["outputs/G8-2026-12-07.md"]);
  const flags = ["goal", "sense", "weekly-output", "--goal", "G8", "--path", "outputs/G8-{week}.md", "--due-weekday", "5", "--due-time", "22:00", "--timezone", "Europe/Zurich"];
  expect(await runGoalCli(parseGoalArgs([...flags, "--soma-home", h.somaHome]), { weeklyOutputSensor: cliDeps(h.deps) }))
    .toContain("G8: on-track (outputs/G8-2026-12-07.md present");
  const broken = await fixture();
  await mkdir(join(broken.somaHome, "outputs", "G8-2026-12-07.md"), { recursive: true });
  const error = await runGoalCli(parseGoalArgs([...flags, "--soma-home", broken.somaHome]), { weeklyOutputSensor: cliDeps(broken.deps) })
    .catch((failure: unknown) => failure);
  expect(error).toBeInstanceOf(SomaCliError);
  expect((error as SomaCliError).exitCode).toBe(1);
});

test("CLI without --timezone uses config.yaml's timezone", async () => {
  // 03:00Z Saturday is 22:00 Friday in New York, but 04:00 Saturday in Zurich.
  const h = await fixture(new Date("2026-12-12T02:30:00Z"), ["outputs/G8-2026-11-30.md"]);
  await writeFile(join(h.somaHome, "config.yaml"), "timezone: America/New_York\n");
  const flags = ["goal", "sense", "weekly-output", "--goal", "G8", "--path", "outputs/G8-{week}.md", "--due-weekday", "5", "--due-time", "22:00"];
  expect(await runGoalCli(parseGoalArgs([...flags, "--soma-home", h.somaHome]), { weeklyOutputSensor: cliDeps(h.deps) }))
    .toContain("present for the week of 2026-11-30, due Friday 22:00 America/New_York");
});

test("weekly-output kind owns strict public params, argv round trip, baseline, catalog and help", async () => {
  const { timezone: _zone, ...unzoned } = options;
  const params = weeklyOutputParams.parse(unzoned);
  expect(goalKinds["weekly-output"]).toBe(weeklyOutputKind);
  expect(weeklyOutputKind).toMatchObject({
    id: "weekly-output", role: "sensor", private: {}, target: "@jc/goal-sense-weekly-output",
    schedule: { schedule: "30 6 * * *", timezone: "Europe/Zurich" },
    command: ["soma", "goal", "sense", "weekly-output"],
  });
  expect(weeklyOutputKind.argv(params)).not.toContain("--timezone");
  expect(parseGoalArgs([...weeklyOutputKind.command.slice(1), ...weeklyOutputKind.argv(params)]).options.weeklyOutput).toEqual(params);
  expect(parseGoalArgs([...weeklyOutputKind.command.slice(1), ...weeklyOutputKind.argv(options)]).options.weeklyOutput).toEqual(options);
  expect(weeklyOutputKind.stateRule(params)).toBe("The outputs/G8-{week}.md file of the latest week whose due time (Friday 22:00 in the configured timezone) has passed exists: on-track; missing: off-track; failed read: no state.");
  for (const field of Object.keys(unzoned)) {
    expect(weeklyOutputParams.safeParse(Object.fromEntries(Object.entries(unzoned).filter(([key]) => key !== field))).success).toBe(false);
  }

  const present = await fixture(AFTER_DUE, ["outputs/G8-2026-12-07.md"]);
  expect(await weeklyOutputKind.baseline(params, { somaHome: present.somaHome, timezone: "Europe/Zurich", now: () => AFTER_DUE }))
    .toEqual({ state: "on-track", summary: "outputs/G8-2026-12-07.md present for the week of 2026-12-07 (Europe/Zurich)" });
  expect(await weeklyOutputKind.baseline(params, { somaHome: present.somaHome, timezone: "Europe/Zurich", now: () => new Date("2026-12-18T21:00:00Z") }))
    .toMatchObject({ state: "off-track" });
  expect(await readdir(join(present.somaHome, "outputs"))).toEqual(["G8-2026-12-07.md"]);
  await expect(weeklyOutputKind.baseline(params, { now: () => AFTER_DUE })).rejects.toThrow("soma home is not known");

  const catalog = JSON.parse(await runSomaCli(["goal", "kinds", "--json"]));
  expect(catalog.find((kind: { id: string }) => kind.id === "weekly-output")).toMatchObject({
    role: "sensor", private: {}, stateRule: weeklyOutputKind.stateRuleTemplate,
    params: { additionalProperties: false, required: ["goal", "path", "due_weekday", "due_time"] },
  });
  expect(await runSomaCli(["goal", "kinds"])).toContain("weekly-output\tsensor\t");
  expect(await runSomaCli(["goal", "sense", "--help"])).toContain("soma goal sense weekly-output --goal G<n> --path");
});
