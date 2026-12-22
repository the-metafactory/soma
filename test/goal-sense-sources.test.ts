import { Database } from "bun:sqlite";
import { afterEach, expect, test } from "bun:test";
import { mkdir, mkdtemp, readFile, readdir, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { ExecutionRunFinishedEvent } from "@the-metafactory/myelin";
import { parseGoalArgs, runGoalCli } from "../src/cli/goal";
import { SomaCliError } from "../src/cli/errors";
import { loadSomaConfig } from "../src/home/index";
import { goalKinds } from "../src/flows/goals/goal-kinds/registry";

const roots: string[] = [];
afterEach(async () => {
  await Promise.all(roots.splice(0).map((root) => rm(root, { recursive: true, force: true })));
});

const NOW = new Date("2026-10-14T10:00:00Z"); // Wednesday.
const PRIVATE = "Private ticket title";

async function home(config: string) {
  const root = await mkdtemp(join(tmpdir(), "soma-goal-sources-"));
  roots.push(root);
  const somaHome = join(root, ".soma");
  const data = join(root, "data");
  await mkdir(somaHome, { recursive: true });
  await mkdir(data, { recursive: true });
  await writeFile(join(somaHome, "config.yaml"), config.replaceAll("<data>", data));
  const events: ExecutionRunFinishedEvent[] = [];
  const deps = {
    somaHome, env: { SOMA_PRINCIPAL: "principal" }, now: () => NOW,
    publish: (event: ExecutionRunFinishedEvent) => { events.push(event); return Promise.resolve(); },
  };
  return { root, somaHome, data, events, deps };
}

async function tickets(path: string) {
  const db = new Database(path, { create: true });
  try {
    db.run("CREATE TABLE tickets (state TEXT, resolved_at TEXT, title TEXT)");
    const insert = db.prepare("INSERT INTO tickets VALUES (?, ?, ?)");
    insert.run("open", null, PRIVATE);
    insert.run("open", null, PRIVATE);
    insert.run("open", null, PRIVATE);
    insert.run("done", "2026-10-13T09:00:00Z", PRIVATE);
    insert.run("done", "2026-09-01T09:00:00Z", PRIVATE);
  } finally { db.close(); }
}

const SQLITE = `goals:
  sources:
    tickets:
      type: sqlite
      path: <data>/tickets.sqlite
      open_count: "SELECT COUNT(*) AS count FROM tickets WHERE state = 'open'"
      closed_at: "SELECT resolved_at AS closed_at FROM tickets WHERE state = 'done'"
`;

const queue = (root: string, ...extra: string[]) =>
  parseGoalArgs(["goal", "sense", "queue", "--goal", "G9", "--max", "2", "--home-dir", root, ...extra]);
const rate = (root: string, ...extra: string[]) =>
  parseGoalArgs(["goal", "sense", "rate", "--goal", "G9", "--min", "1", "--window-workdays", "3", "--timezone", "UTC", "--home-dir", root, ...extra]);

async function refusal(run: Promise<string>): Promise<SomaCliError> {
  const error = await run.catch((failure: unknown) => failure);
  expect(error).toBeInstanceOf(SomaCliError);
  return error as SomaCliError;
}

test("a declared SQLite source measures queue and rate read-only, without leaking rows", async () => {
  const h = await home(SQLITE);
  const path = join(h.data, "tickets.sqlite");
  await tickets(path);
  const before = await readFile(path);
  const outputs = [
    await runGoalCli(queue(h.root, "--source", "tickets"), { queueSensor: h.deps }),
    await runGoalCli(rate(h.root, "--source", "tickets"), { rateSensor: h.deps }),
  ];
  expect(outputs[0]).toStartWith("G9: off-track (3 open source items, max 2; run ledger:");
  expect(outputs[1]).toStartWith("G9: on-track (1 closed source items, min 1 in 3 workdays (UTC); run ledger:");
  // The declared name can describe private work; it never reaches output or the ledger.
  for (const text of [...outputs, JSON.stringify(h.events)]) expect(text).not.toContain("tickets");
  expect(h.events.map((event) => event.input.payload.state)).toEqual([
    { subject: "G9", value: "off-track" }, { subject: "G9", value: "on-track" },
  ]);
  expect(JSON.stringify(h.events)).not.toContain(PRIVATE);
  expect(JSON.stringify(h.events)).not.toContain(path);
  expect(await readFile(path)).toEqual(before);
  expect(await readdir(h.data)).toEqual(["tickets.sqlite"]);
});

test("a declared query that writes fails as a read, and the source is unchanged", async () => {
  const h = await home(`goals:
  sources:
    tickets:
      type: sqlite
      path: <data>/tickets.sqlite
      open_count: "DELETE FROM tickets RETURNING 1 AS count"
`);
  const path = join(h.data, "tickets.sqlite");
  await tickets(path);
  const before = await readFile(path);
  const error = await refusal(runGoalCli(queue(h.root, "--source", "tickets"), { queueSensor: h.deps }));
  expect(error.exitCode).toBe(1);
  expect(error.message).toContain("soma goal sense queue: source read failed");
  expect(error.message).not.toContain(path);
  expect(h.events[0].input.payload).toMatchObject({ outcome: "failed" });
  expect(h.events[0].input.payload).not.toHaveProperty("state");
  expect(await readFile(path)).toEqual(before);
});

test("an open_count query that returns more than one row fails the read instead of taking the first", async () => {
  const h = await home(`goals:
  sources:
    tickets:
      type: sqlite
      path: <data>/tickets.sqlite
      open_count: "SELECT COUNT(*) AS count FROM tickets GROUP BY state ORDER BY count"
`);
  await tickets(join(h.data, "tickets.sqlite"));
  const error = await refusal(runGoalCli(queue(h.root, "--source", "tickets"), { queueSensor: h.deps }));
  expect(error.exitCode).toBe(1);
  expect(error.message).toContain("source read failed");
  expect(h.events[0].input.payload).not.toHaveProperty("state");
});

test("a SQLite error reports its code, not the query's table or column names", async () => {
  const h = await home(`goals:
  sources:
    tickets:
      type: sqlite
      path: <data>/tickets.sqlite
      open_count: "SELECT COUNT(*) AS count FROM private_payroll_cases"
      closed_at: "SELECT resolved_at AS closed_at FROM private_payroll_cases"
`);
  await tickets(join(h.data, "tickets.sqlite"));
  for (const run of [
    () => runGoalCli(queue(h.root, "--source", "tickets"), { queueSensor: h.deps }),
    () => runGoalCli(rate(h.root, "--source", "tickets"), { rateSensor: h.deps }),
  ]) {
    const error = await refusal(run());
    expect(error.exitCode).toBe(1);
    expect(error.message).toEndWith("source read failed: query failed (SQLITE_ERROR)");
    expect(error.message).not.toContain("private_payroll_cases");
  }
});

test("a closed_at query without a closed_at column fails even when it returns no rows", async () => {
  const h = await home(`goals:
  sources:
    tickets:
      type: sqlite
      path: <data>/tickets.sqlite
      closed_at: "SELECT resolved_at FROM tickets WHERE 0"
`);
  await tickets(join(h.data, "tickets.sqlite"));
  const error = await refusal(runGoalCli(rate(h.root, "--source", "tickets"), { rateSensor: h.deps }));
  expect(error.exitCode).toBe(1);
  expect(error.message).toContain("closed_at query returned no closed_at column");
  expect(h.events[0].input.payload).not.toHaveProperty("state");
});

test("a closed_at without an explicit zone fails the read instead of taking the machine's zone", async () => {
  const h = await home(`goals:
  sources:
    inbox:
      type: json
      path: <data>/inbox.json
`);
  await writeFile(join(h.data, "inbox.json"), JSON.stringify([{ status: "closed", closed_at: "2026-10-13T09:00:00" }]));
  const error = await refusal(runGoalCli(rate(h.root, "--source", "inbox"), { rateSensor: h.deps }));
  expect(error.exitCode).toBe(1);
  expect(error.message).toContain("closed_at is not an ISO instant");
  expect(h.events[0].input.payload).not.toHaveProperty("state");
});

test("goal propose measures a queue baseline against the relocated ranger-escalations journal", async () => {
  const h = await home(`goals:
  sources:
    ranger-escalations:
      type: ranger-escalations
      path: ~/elsewhere/state.sqlite
`);
  await mkdir(join(h.root, "elsewhere"));
  const db = new Database(join(h.root, "elsewhere", "state.sqlite"), { create: true });
  try {
    db.run("CREATE TABLE escalations (status TEXT, route TEXT, closed_at TEXT)");
    db.run("INSERT INTO escalations VALUES ('open', 'escalate-hitl', NULL)");
    db.run("INSERT INTO escalations VALUES ('open', 'escalate-hitl', NULL)");
  } finally { db.close(); }
  const reply = {
    outcome: "fit", supports: ["M0"], drop: "Review whether this remains useful", rationale: "The catalog fits",
    sensor: { kind: "queue", params: { goal: "G0", source: "ranger-escalations", max: 3 } }, mechanisms: [], overlaps: [],
  };
  const backend = {
    kind: "anthropic-api" as const, resolveModel: () => "fixture", invoke: () => Promise.resolve(JSON.stringify(reply)),
  };
  const output = await runGoalCli(parseGoalArgs([
    "goal", "propose", "--wording", "A private fixture outcome", "--soma-home", h.somaHome, "--home-dir", h.root,
  ]), { propose: {
    somaHome: h.somaHome, wording: "A private fixture outcome", backend, baselineReaders: {}, clock: () => NOW,
    registry: goalKinds, resources: [], missions: ["M0 — Create useful things"], goals: [],
  } });
  expect(output).toContain("2 open escalate-hitl escalations, max 3");
});

test("a declared JSON source counts open and closed items and never echoes unparseable contents", async () => {
  const h = await home(`goals:
  sources:
    inbox:
      type: json
      path: <data>/inbox.json
`);
  const path = join(h.data, "inbox.json");
  await writeFile(path, JSON.stringify([
    { status: "open", title: PRIVATE }, { status: "open" }, { status: "waiting" },
    { status: "closed", closed_at: "2026-10-12T08:00:00+02:00" },
    { status: "closed", closed_at: "2026-10-01T08:00:00Z" }, { status: "closed", closed_at: null },
  ]));
  expect(await runGoalCli(queue(h.root, "--source", "inbox"), { queueSensor: h.deps }))
    .toStartWith("G9: on-track (2 open source items, max 2;");
  expect(await runGoalCli(rate(h.root, "--source", "inbox"), { rateSensor: h.deps }))
    .toStartWith("G9: on-track (1 closed source items, min 1 in 3 workdays (UTC);");

  await writeFile(path, `{ "secret": ${JSON.stringify(PRIVATE)}, broken`);
  const error = await refusal(runGoalCli(queue(h.root, "--source", "inbox"), { queueSensor: h.deps }));
  expect(error.exitCode).toBe(1);
  expect(error.message).toContain("source is not valid JSON");
  expect(error.message).not.toContain(PRIVATE);
});

test("unknown sources, a sensor query the source lacks, and --route on a routeless source refuse with exit 2 before any read", async () => {
  const h = await home(`goals:
  sources:
    inbox:
      type: json
      path: <data>/absent.json
    counts:
      type: sqlite
      path: <data>/absent.sqlite
      open_count: "SELECT 1 AS count"
`);
  for (const [run, message] of [
    [() => runGoalCli(queue(h.root, "--source", "private-name"), { queueSensor: h.deps }), "unknown --source"],
    [() => runGoalCli(queue(h.root, "--source", "inbox", "--route", "provisioning"), { queueSensor: h.deps }), "--route applies only"],
    [() => runGoalCli(rate(h.root, "--source", "counts"), { rateSensor: h.deps }), "declares no closed_at query"],
  ] as const) {
    const error = await refusal(run());
    expect(error.exitCode).toBe(2);
    expect(error.message).toContain(message);
    expect(error.message).not.toContain("private-name");
    expect(error.message).not.toContain("counts");
  }
  expect(h.events).toEqual([]);
  expect(await readdir(h.data)).toEqual([]);
});

test("config.yaml may move the ranger-escalations preset, and ~/ expands against --home-dir", async () => {
  const h = await home(`goals:
  sources:
    ranger-escalations:
      type: ranger-escalations
      path: ~/elsewhere/state.sqlite
`);
  await mkdir(join(h.root, "elsewhere"));
  const db = new Database(join(h.root, "elsewhere", "state.sqlite"), { create: true });
  try {
    db.run("CREATE TABLE escalations (status TEXT, route TEXT, closed_at TEXT)");
    db.run("INSERT INTO escalations VALUES ('open', 'provisioning', NULL)");
  } finally { db.close(); }
  expect(await runGoalCli(queue(h.root, "--source", "ranger-escalations", "--route", "provisioning"), { queueSensor: h.deps }))
    .toStartWith("G9: on-track (1 open provisioning escalations, max 2;");
});

test.each([
  ["a relative path", "goals:\n  sources:\n    secret-name:\n      type: json\n      path: secret-marker/s.json\n", "goals.sources.<name>.path"],
  ["a parent segment", "goals:\n  sources:\n    secret-name:\n      type: json\n      path: /srv/../secret-marker/s.json\n", "goals.sources.<name>.path"],
  ["a SQLite source without queries", "goals:\n  sources:\n    secret-name:\n      type: sqlite\n      path: /srv/secret-marker/s.sqlite\n", "goals.sources.<name>"],
  ["an unknown type", "goals:\n  sources:\n    secret-name:\n      type: http\n      path: /srv/secret-marker/s\n", "goals.sources.<name>.type"],
  ["an uppercase name", "goals:\n  sources:\n    Secret-name:\n      type: json\n      path: /srv/secret-marker/s.json\n", "goals.sources"],
  ["an unknown key", "goals:\n  sources:\n    secret-name:\n      type: json\n      path: /srv/secret-marker/s.json\n      query: x\n", "goals.sources.<name>"],
  ["the preset name with another type", "goals:\n  sources:\n    ranger-escalations:\n      type: json\n      path: /srv/secret-marker/s.json\n", "goals.sources.<name>.type"],
])("config.yaml refuses %s without echoing values", async (_label, config, field) => {
  const h = await home(config);
  const error = await loadSomaConfig({ somaHome: h.somaHome }).catch((failure: unknown) => failure);
  expect(error).toBeInstanceOf(Error);
  expect((error as Error).message).toContain(field);
  expect((error as Error).message).not.toContain("secret-marker");
  expect((error as Error).message.toLowerCase()).not.toContain("secret-name");
});
