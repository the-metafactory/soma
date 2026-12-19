import { Database } from "bun:sqlite";
import { afterEach, expect, test } from "bun:test";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { ExecutionRunFinishedEvent } from "@the-metafactory/myelin";
import { parseGoalArgs, runGoalCli } from "../src/cli/goal";
import { SomaCliError } from "../src/cli/errors";
import { resolveTimezone } from "../src/flows/goals/workdays";
import { runGoalSweep, type GoalSweepDeps } from "../src/flows/goals/goal-sweep";
import { loadSomaConfig } from "../src/home/index";
import type { GoalRecord } from "../src/goal-records";

const roots: string[] = [];
afterEach(async () => {
  await Promise.all(roots.splice(0).map((root) => rm(root, { recursive: true, force: true })));
});

async function home(config?: string) {
  const root = await mkdtemp(join(tmpdir(), "soma-goal-timezone-"));
  roots.push(root);
  const somaHome = join(root, ".soma");
  await mkdir(somaHome, { recursive: true });
  if (config !== undefined) await writeFile(join(somaHome, "config.yaml"), config);
  return { root, somaHome };
}

test("timezone resolves flag, then config, then the system zone, then UTC", () => {
  expect(resolveTimezone("Asia/Tokyo", "America/New_York")).toBe("Asia/Tokyo");
  expect(resolveTimezone(undefined, "America/New_York")).toBe("America/New_York");
  // bun test pins the process zone to UTC; outside it this is the machine's IANA zone.
  expect(resolveTimezone()).toBe(Intl.DateTimeFormat().resolvedOptions().timeZone || "UTC");
});

test("config.yaml accepts an IANA timezone and refuses anything else without echoing it", async () => {
  const valid = await home("timezone: America/New_York\n");
  expect((await loadSomaConfig({ somaHome: valid.somaHome })).timezone).toBe("America/New_York");
  const invalid = await home("timezone: Private/Zone\n");
  const error = await loadSomaConfig({ somaHome: invalid.somaHome }).catch((failure: unknown) => failure);
  expect((error as Error).message).toContain("Invalid Soma config (timezone)");
  expect((error as Error).message).not.toContain("Private/Zone");
});

// Wednesday 2026-10-14 03:00 UTC is still Tuesday evening in New York.
const NOW = new Date("2026-10-14T03:00:00Z");

async function journalHome(config?: string) {
  const h = await home(config);
  const dir = join(h.root, ".config", "ranger");
  await mkdir(dir, { recursive: true });
  const db = new Database(join(dir, "state.sqlite"), { create: true });
  try {
    db.run("CREATE TABLE escalations (status TEXT, route TEXT, closed_at TEXT)");
    // Monday 00:30 in New York; Monday 04:30 UTC. A one-workday window opens
    // at Wednesday 00:00 UTC, or at Tuesday 00:00 in New York.
    db.run("INSERT INTO escalations VALUES ('closed', 'escalate-hitl', '2026-10-13T12:00:00Z')");
  } finally { db.close(); }
  const events: ExecutionRunFinishedEvent[] = [];
  const deps = {
    somaHome: h.somaHome, env: { SOMA_PRINCIPAL: "" }, now: () => NOW,
    publish: (event: ExecutionRunFinishedEvent) => { events.push(event); return Promise.resolve(); },
  };
  return { ...h, deps };
}

const rateFlags = (root: string, ...extra: string[]) => parseGoalArgs([
  "goal", "sense", "rate", "--goal", "G9", "--source", "ranger-escalations", "--min", "1", "--window-workdays", "1",
  "--home-dir", root, ...extra,
]);

test("goal sense rate uses config.yaml's timezone when --timezone is omitted", async () => {
  const h = await journalHome("timezone: America/New_York\n");
  expect(await runGoalCli(rateFlags(h.root), { rateSensor: h.deps }))
    .toContain("G9: on-track (1 closed escalate-hitl escalations, min 1 in 1 workdays (America/New_York)");
});

test("an explicit --timezone wins over config.yaml", async () => {
  const h = await journalHome("timezone: America/New_York\n");
  expect(await runGoalCli(rateFlags(h.root, "--timezone", "UTC"), { rateSensor: h.deps }))
    .toContain("G9: off-track (0 closed escalate-hitl escalations, min 1 in 1 workdays (UTC)");
});

test("without flag or config, goal sense rate falls back to the system zone", async () => {
  const h = await journalHome();
  expect(await runGoalCli(rateFlags(h.root), { rateSensor: h.deps }))
    .toContain(`workdays (${resolveTimezone()})`);
});

const goal: GoalRecord = {
  id: "G5", status: "active", supports: ["M0"], sensor: "check", reviewBy: "2026-10-13", wording: "fixture", body: "fixture",
};

function sweepDeps(somaHome: string, values: string[]): Partial<GoalSweepDeps> {
  return {
    goals: [goal], now: () => NOW, listVsas: async () => [], readBlueprints: async () => [{ id: "check" }],
    readRepos: async () => [], env: {}, publish: async () => undefined,
    stdout: (line) => values.push(line), stderr: () => undefined, activationsDir: join(somaHome, "activations"),
  };
}

test("goal sweep dates a review in the resolved zone", async () => {
  const h = await home();
  for (const [timezone, review] of [["America/New_York", "ok"], ["UTC", "regressed"]] as const) {
    const lines: string[] = [];
    await runGoalSweep({ somaHome: h.somaHome, activationsDir: "", ...sweepDeps(h.somaHome, lines), timezone });
    expect(lines).toContain(`G5.review\t${review}`);
  }
});

test("goal sweep reads config.yaml's timezone, and --timezone overrides it", async () => {
  const h = await home("timezone: America/New_York\n");
  const configured = await runGoalCli(parseGoalArgs(["goal", "sweep", "--soma-home", h.somaHome]), { sweep: sweepDeps(h.somaHome, []) });
  expect(configured.split("\n")).toContain("G5.review\tok");
  const flagged = await runGoalCli(parseGoalArgs(["goal", "sweep", "--timezone", "UTC", "--soma-home", h.somaHome]), { sweep: sweepDeps(h.somaHome, []) });
  expect(flagged.split("\n")).toContain("G5.review\tregressed");
});

test("goal sweep refuses an invalid --timezone with exit 2", () => {
  const error = (() => {
    try { return parseGoalArgs(["goal", "sweep", "--timezone", "Not/AZone"]); } catch (failure) { return failure; }
  })();
  expect(error).toBeInstanceOf(SomaCliError);
  expect((error as SomaCliError).exitCode).toBe(2);
});
