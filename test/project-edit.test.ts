import { afterEach, beforeEach, expect, test } from "bun:test";
import { spawnSync } from "node:child_process";
import { linkSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, realpathSync, rmSync, statSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { parse } from "yaml";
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
  const created = issue(create);
  expect(created.status).toBe("applied");
  expect(created.receipt).toEqual({ requestId: create.requestId, previousRevision: empty.revision,
    revision: created.revision, projectId: row.id, appliedAt: expect.any(String) });
  expect(statSync(file).mode & 0o777).toBe(0o600);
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
  const first = issue(request(initial.revision, child));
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
