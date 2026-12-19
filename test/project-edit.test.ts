import { afterEach, beforeEach, expect, test } from "bun:test";
import { spawnSync } from "node:child_process";
import { linkSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, realpathSync, rmSync, statSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { parse } from "yaml";
import { projectDocumentV1 } from "../src/cli/project-catalog";
import { parseGoalArgs } from "../src/cli/goal";

const local = test.skipIf(!["darwin", "linux"].includes(process.platform) || !["arm64", "x64"].includes(process.arch));
const row = { id: "P1", title: "Sample", lifecycle: "active", parent: null, contributesTo: [], addGoals: [], excludeGoals: [] };
const read = { version: 1, op: "read" };
const invalid = { version: 1, status: "invalid" };
const conflict = { version: 1, status: "conflict" };
const unavailable = { version: 1, status: "unavailable" };
let root: string;
let home: string;
let profile: string;
let file: string;
let goals: string;

beforeEach(() => {
  root = realpathSync(mkdtempSync(join(tmpdir(), "soma-project-edit-")));
  home = join(root, "home");
  profile = join(home, "profile");
  file = join(profile, "projects.yaml");
  goals = join(profile, "goals");
  mkdirSync(goals, { recursive: true });
});
afterEach(() => rmSync(root, { recursive: true, force: true }));

function issue(payload: unknown, directory = home) {
  const result = spawnSync(process.execPath, ["src/cli.ts", "goal", "project-edit", "--wording", "--soma-home", directory], {
    input: typeof payload === "string" ? payload : JSON.stringify(payload), encoding: "utf8",
  });
  expect(result.stderr).toBe("");
  expect(result.status).toBe(0);
  return JSON.parse(result.stdout);
}

function request(expectedRevision: string, project: object = row) {
  return { version: 1, requestId: crypto.randomUUID(), expectedRevision, confirmed: true, project };
}

test("project-edit rejects missing opt-in and paths supplied as arguments", () => {
  for (const args of [[], ["--wording"], ["--soma-home", home], ["--wording", "--soma-home", "."],
    ["--wording", "--soma-home", home, "--file", file]]) {
    expect(() => parseGoalArgs(["goal", "project-edit", ...args])).toThrow("Usage: soma goal project-edit");
  }
});

local("first edit creates a private project file, archives and replays without rolling back the latest state", () => {
  const empty = issue(read);
  expect(empty).toEqual({ version: 1, status: "missing", revision: expect.stringMatching(/^[a-f\d]{64}$/), projects: [] });
  expect(readdirSync(profile)).toEqual(["goals"]);
  const create = request(empty.revision);
  expect(issue({ ...create, upgradeFrom: 1 })).toEqual(invalid);
  const created = issue(create);
  expect(created.status).toBe("applied");
  expect(created.receipt).toEqual({ requestId: create.requestId, previousRevision: empty.revision,
    revision: created.revision, projectId: row.id, appliedAt: expect.any(String) });
  expect(statSync(file).mode & 0o777).toBe(0o600);
  expect(parse(readFileSync(file, "utf8")).version).toBe(2);
  const archived = issue(request(created.revision, { ...row, lifecycle: "archived" }));
  expect(archived.status).toBe("applied");
  const original = readFileSync(file, "utf8");
  expect(issue(create)).toEqual({ version: 1, status: "replayed", revision: archived.revision,
    projects: archived.projects, receipt: created.receipt });
  expect(archived.projects[0].lifecycle).toBe("archived");
  expect(issue({ ...create, project: { ...row, title: "Other" } })).toEqual(conflict);
  expect(issue(request(created.revision))).toEqual(conflict);
  expect(readFileSync(file, "utf8")).toBe(original);
  expect(parse(original).receipts).toHaveLength(2);
});

local("approved reparent preserves goals, comments and attribution, with single-source overrides and weighted preferences", () => {
  const goal = join(goals, "G1.md");
  const text = "---\nid: G1\nstatus: draft\nsupports: []\n---\nPRIVATE\n";
  writeFileSync(goal, text);
  writeFileSync(file, "# Keep this\nversion: 1\nprojects:\n- {id: P1, title: Parent, lifecycle: active, addGoals: [G1]}\n- {id: P2, title: Other, lifecycle: active}\n");
  const initial = issue(read);
  const child = { ...row, id: "P3", parent: "P1", contributesTo: ["P2"], mode: "weighted", weights: { P1: 2, P2: 1 }, directWeight: 2 };
  expect(initial.requiresUpgrade).toBe(1);
  const first = issue({ ...request(initial.revision, child), upgradeFrom: 1 });
  expect(first.projects[2]).toEqual({ ...child, effectiveGoals: ["G1"] });
  const edit = request(first.revision, { ...child, parent: "P2", contributesTo: ["P1"] });
  const result = issue(edit);
  expect(result.projects[2]).toEqual({ ...edit.project, effectiveGoals: [] });
  expect(issue(edit)).toEqual({ ...result, status: "replayed" });
  expect(readFileSync(goal, "utf8")).toBe(text);
  expect(readFileSync(file, "utf8")).toContain("# Keep this");
  expect(issue(read).revision).toBe(result.revision);
  const snapshot = readFileSync(file, "utf8");
  expect(issue(request(result.revision, { ...row, contributesTo: ["P3"] }))).toEqual(invalid);
  expect(readFileSync(file, "utf8")).toBe(snapshot);
  const listing = spawnSync(process.execPath, ["src/cli.ts", "goal", "projects", "--wording", "--soma-home", home], { encoding: "utf8" });
  expect(JSON.parse(listing.stdout)).toEqual({ version: 1, coverage: { projects: "ready" }, projects: result.projects });
  expect(JSON.stringify(result)).not.toContain("PRIVATE");
});

local("request schema, graph validation, confirmation, duplicate keys and size limits fail before writes", () => {
  const create = request(issue(read).revision);
  for (const payload of [
    { ...create, confirmed: false }, { ...create, confirmed: undefined }, { ...create, op: "delete" },
    { ...create, path: file }, { ...create, requestId: "invalid" }, { ...create, expectedRevision: "invalid" },
    JSON.stringify(create).replace('"confirmed":true', '"confirmed":false,"confirmed":true'),
    "{", " ".repeat(256 * 1024) + JSON.stringify(create),
    ...[{ parent: undefined }, { parent: "P1" }, { contributesTo: ["P2"] }, { addGoals: ["G1"] },
      { weights: { P2: 2 } }, { directWeight: -1 }, { mode: "invalid" }, { effectiveGoals: [] }]
      .map(fields => ({ ...create, project: { ...row, ...fields } })),
  ]) {
    expect(issue(payload)).toEqual(invalid);
  }
  expect(readdirSync(profile)).toEqual(["goals"]);
});

local("goal availability and identity invalidate submissions, and redirected or incomplete sources never permit writes", () => {
  const create = request(issue(read).revision);
  writeFileSync(join(goals, "G1.md"), "---\nid: G1\nstatus: draft\nsupports: []\n---\nPRIVATE\n");
  expect(issue(create)).toEqual(conflict);
  const fresh = request(issue(read).revision);
  const alias = join(root, "alias");
  symlinkSync(home, alias);
  expect(issue(fresh, alias)).toEqual(unavailable);
  const other = join(root, "external");
  writeFileSync(other, "version: 1\nprojects: []\n");
  symlinkSync(other, file);
  expect(issue(fresh)).toEqual(unavailable);
  rmSync(file);
  linkSync(other, file);
  expect(issue(fresh)).toEqual(unavailable);
  rmSync(file);
  expect(readFileSync(other, "utf8")).toBe("version: 1\nprojects: []\n");
  writeFileSync(file, "version: 9\nprojects: []\n");
  expect(issue(fresh)).toEqual(unavailable);
  expect(readFileSync(file, "utf8")).toBe("version: 9\nprojects: []\n");
  rmSync(file);
  rmSync(goals, { recursive: true });
  expect(issue(read)).toEqual(unavailable);
  expect(issue(fresh)).toEqual(unavailable);
  expect(readdirSync(profile)).toEqual([]);
});

local("edits bind the original profile and respect competing writers without leaving staging data", async () => {
  const create = request(issue(read).revision);
  const other = join(root, "second");
  mkdirSync(join(other, "profile", "goals"), { recursive: true });
  expect(issue(create, other)).toEqual(conflict);
  const { withExclusiveLock } = await import("../src/core/dir-lock");
  await withExclusiveLock(profile, () => {
    expect(issue(create)).toEqual(unavailable);
    return Promise.resolve();
  });
  expect(readdirSync(profile)).toEqual(["goals"]);
  expect(issue(create).status).toBe("applied");
  expect(readdirSync(profile).sort()).toEqual(["goals", "projects.yaml"]);
});

local("changing an earlier or latest receipt revision blocks reads, replay and pending edits", () => {
  const create = request(issue(read).revision);
  const first = issue(create);
  const update = request(first.revision, { ...row, title: "Revised" });
  const current = issue(update);
  const pending = request(current.revision, { ...row, title: "Pending" });
  const original = readFileSync(file, "utf8");
  for (const index of [0, 1]) {
    const data = parse(original);
    data.receipts[index].revision = "f".repeat(64);
    const altered = JSON.stringify(data);
    writeFileSync(file, altered);
    expect(issue(read)).toEqual(unavailable);
    expect(issue(index ? update : create)).toEqual(unavailable);
    expect(issue(pending)).toEqual(unavailable);
    expect(readFileSync(file, "utf8")).toEqual(altered);
  }
});


local("v1 profiles upgrade only with explicit consent and the v1 schema rejects v2", () => {
  const prior = "version: 1\nprojects: []\n";
  writeFileSync(file, prior);
  expect(projectDocumentV1.safeParse(parse(prior)).success).toBe(true);
  const listing = issue(read);
  expect(listing.requiresUpgrade).toEqual(1);
  const change = request(listing.revision);
  expect(issue(change)).toEqual(invalid);
  const approved = { ...change, upgradeFrom: 1 };
  expect(issue({ ...approved, confirmed: false })).toEqual(invalid);
  expect(readFileSync(file, "utf8")).toEqual(prior);
  const result = issue(approved);
  expect(result.status).toEqual("applied");
  expect(issue(approved)).toEqual({ ...result, status: "replayed" });
  expect(issue(read).requiresUpgrade).toBeUndefined();
  const saved = parse(readFileSync(file, "utf8"));
  expect(saved.version).toBe(2);
  expect(projectDocumentV1.safeParse(saved).success).toBe(false);
  expect(saved.receiptHead).toBe(result.revision);
  expect(saved.receipts).toHaveLength(1);
  expect(issue({ ...request(result.revision), upgradeFrom: 1 })).toEqual(invalid);
  writeFileSync(file, JSON.stringify({ ...saved, version: 1 }));
  expect(issue(read)).toEqual(unavailable);
  writeFileSync(file, JSON.stringify({ version: 1, projects: [{ ...row, mode: "weighted" }] }));
  expect(issue(read)).toEqual(unavailable);
});

local("a missing receipt tail cannot make an identical edit apply twice", () => {
  const first = issue(request(issue(read).revision));
  const duplicate = request(first.revision);
  expect(issue(duplicate).status).toBe("applied");
  const shortened = parse(readFileSync(file, "utf8"));
  shortened.receipts.pop();
  const text = JSON.stringify(shortened);
  writeFileSync(file, text);
  expect(issue(duplicate)).toEqual(unavailable);
  expect(readFileSync(file, "utf8")).toBe(text);
});

function setProject(...args: string[]) {
  return spawnSync(process.execPath, ["src/cli.ts", "goal", "project", "set", ...args, "--soma-home", home], { encoding: "utf8" });
}

test("goal project set requires --confirm and --id before it reads anything", () => {
  expect(() => parseGoalArgs(["goal", "project", "set", "--id", "P1", "--title", "Sample", "--lifecycle", "active"])).toThrow("--confirm is required");
  expect(() => parseGoalArgs(["goal", "project", "set", "--title", "Sample", "--confirm"])).toThrow("--id is required");
  expect(() => parseGoalArgs(["goal", "project", "delete", "--id", "P1", "--confirm"])).toThrow("the only subcommand is set");
  expect(() => parseGoalArgs(["goal", "project", "set", "--id", "P1", "--file", file, "--confirm"])).toThrow("unsupported argument");
});

local("goal project set writes through the project-edit engine with one receipt per change", () => {
  writeFileSync(join(goals, "G1.md"), "---\nid: G1\nstatus: draft\nsupports: []\n---\nPRIVATE\n");
  const missingFields = setProject("--id", "P1", "--confirm");
  expect(missingFields.status).toBe(2);
  expect(missingFields.stderr).toContain("a new project needs --title and --lifecycle");
  expect(readdirSync(profile)).toEqual(["goals"]);

  const created = setProject("--id", "P1", "--title", "Parent", "--lifecycle", "active", "--add-goal", "G1", "--confirm");
  expect(created.stderr).toBe("");
  expect(created.stdout).toMatch(/^P1: created \(revision [a-f\d]{64}\)\n$/);
  expect(setProject("--id", "P2", "--title", "Child", "--lifecycle", "draft", "--parent", "P1", "--confirm").status).toBe(0);
  const updated = setProject("--id", "P1", "--lifecycle", "paused", "--confirm");
  expect(updated.stdout).toMatch(/^P1: updated \(revision [a-f\d]{64}\)\n$/);
  expect(statSync(file).mode & 0o777).toBe(0o600);

  const listing = issue(read);
  expect(listing.revision).toBe(/[a-f\d]{64}/.exec(updated.stdout)?.[0]);
  expect(listing.projects).toEqual([
    { ...row, title: "Parent", lifecycle: "paused", addGoals: ["G1"], effectiveGoals: ["G1"] },
    { ...row, id: "P2", title: "Child", lifecycle: "draft", parent: "P1", effectiveGoals: ["G1"] },
  ]);
  expect(parse(readFileSync(file, "utf8")).receipts).toHaveLength(3);

  const snapshot = readFileSync(file, "utf8");
  for (const [args, message] of [
    [["--id", "P3", "--title", "Other", "--lifecycle", "bogus"], "invalid lifecycle"],
    [["--id", "P3", "--title", "Other", "--lifecycle", "active", "--parent", "P9"], "the project graph refused this row"],
  ] as const) {
    const refused = setProject(...args, "--confirm");
    expect(refused.status).not.toBe(0);
    expect(refused.stderr).toContain(message);
    expect(refused.stderr).not.toContain("Other");
  }
  expect(readFileSync(file, "utf8")).toBe(snapshot);
});

local("goal project set upgrades a version-1 projects.yaml only with --upgrade", () => {
  const prior = "version: 1\nprojects: []\n";
  writeFileSync(file, prior);
  const refused = setProject("--id", "P1", "--title", "Sample", "--lifecycle", "active", "--confirm");
  expect(refused.status).toBe(2);
  expect(refused.stderr).toContain("pass --upgrade");
  expect(readFileSync(file, "utf8")).toBe(prior);
  expect(setProject("--id", "P1", "--title", "Sample", "--lifecycle", "active", "--upgrade", "--confirm").status).toBe(0);
  expect(parse(readFileSync(file, "utf8")).version).toBe(2);
});

local("goal project set --title - reads the title from stdin", () => {
  const result = spawnSync(process.execPath, ["src/cli.ts", "goal", "project", "set", "--id", "P1", "--title", "-", "--lifecycle", "active", "--confirm", "--soma-home", home], {
    input: "From stdin\n", encoding: "utf8",
  });
  expect(result.stderr).toBe("");
  expect(result.status).toBe(0);
  expect(issue(read).projects[0].title).toBe("From stdin");
});

local("goal project set --title - refuses a title past the engine's request limit before it reads projects.yaml", () => {
  const result = spawnSync(process.execPath, ["src/cli.ts", "goal", "project", "set", "--id", "P1", "--title", "-", "--lifecycle", "active", "--confirm", "--soma-home", home], {
    input: "x".repeat(256 * 1024 + 1), encoding: "utf8",
  });
  expect(result.status).toBe(2);
  expect(result.stderr).toContain("the title on stdin is longer than 262144 bytes");
  expect(readdirSync(profile)).toEqual(["goals"]);
});
