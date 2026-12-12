import { afterEach, beforeEach, expect, test } from "bun:test";
import { linkSync, mkdirSync, mkdtempSync, realpathSync, renameSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { runSomaCli } from "../src/cli";
import { parseGoalArgs } from "../src/cli/goal";
import { goalCatalog } from "../src/cli/goal-catalog";

let root: string;
let home: string;
let profile: string;
let goals: string;
let purpose: string;
const absent = { missions: "unavailable", goals: "unavailable" };
const ready = { missions: "ready", goals: "ready" };
const local = test.skipIf(!["darwin", "linux"].includes(process.platform) || !["arm64", "x64"].includes(process.arch));

beforeEach(() => {
  root = realpathSync(mkdtempSync(join(tmpdir(), "soma-Catalog-")));
  home = join(root, "parent/home");
  profile = join(home, "profile");
  goals = join(profile, "goals");
  purpose = join(profile, "purpose.md");
  mkdirSync(goals, { recursive: true });
  writeFileSync(purpose, "## Missions\n");
});
afterEach(() => rmSync(root, { recursive: true, force: true }));

async function catalog(path = home) {
  return JSON.parse(await runSomaCli(["goal", "catalog", "--wording", "--soma-home", path]));
}

test("both flags are mandatory and ambient or ambiguous homes are refused", () => {
  for (const args of [
    [], ["--wording"], ["--soma-home", home], ["--wording", "--home-dir", home],
    ["--wording", "--soma-home", "."], ["--wording", "--soma-home", home + "/.."],
    ["--wording", "--soma-home", home, "--wording"],
  ]) {
    expect(() => parseGoalArgs(["goal", "catalog", ...args])).toThrow("Usage:");
  }
});

test("unsupported systems cannot fall back to path-based reads", async () => {
  expect(JSON.parse(await goalCatalog(home, "win32"))).toEqual({ version: 1, coverage: absent, records: [], links: [] });
});

local("the wire format exposes only native titles, lifecycle and resolvable links", async () => {
  writeFileSync(purpose, "## Goals\n- M9: Legacy\n## Missions\n- M1: Same\n- M2: Same\n## Principles\n- PRIVATE\n");
  writeFileSync(join(goals, "G5.md"), "---\nid: G5\nstatus: paused\nsensor: PRIVATE\nsupports: [M1, M1, M3]\n---\n\n# Same\nPRIVATE\n");
  expect(await catalog()).toEqual({
    version: 1, coverage: ready,
    records: [
      { id: "M1", title: "Same", lifecycle: "unknown", kind: "mission", source: "soma" },
      { id: "M2", title: "Same", lifecycle: "unknown", kind: "mission", source: "soma" },
      { id: "G5", title: "Same", lifecycle: "paused", kind: "goal", source: "soma" },
    ],
    links: [{ from: "G5", to: "M1" }],
  });
});

local("authorized empty, missing, and legacy sources remain distinct", async () => {
  expect(await catalog()).toEqual({ version: 1, coverage: ready, records: [], links: [] });
  rmSync(purpose);
  expect((await catalog()).coverage).toEqual({ ...ready, missions: "unavailable" });
  writeFileSync(join(profile, "telos.md"), "## Goals\n- M1: Legacy");
  rmSync(goals, { recursive: true });
  expect(await catalog()).toMatchObject({ coverage: { ...ready, goals: "unavailable" }, records: [{ title: "Legacy" }] });
});

local("one malformed mission invalidates the entire collection and no goal", async () => {
  writeFileSync(join(goals, "G5.md"), "---\nid: G5\nstatus: draft\nsupports: [M1]\n---\nVisible");
  for (const bullet of ["* Missing code", "+ M2: Other", "- No code", "- M1: Duplicate", "- M2:", "## Missions", "1. Other"]) {
    writeFileSync(purpose, "## Missions\n- M1: PRIVATE\n" + bullet);
    expect(await catalog()).toMatchObject({
      coverage: { ...ready, missions: "unavailable" }, records: [{ id: "G5" }], links: [],
    });
  }
});

local("missing wording, duplicate fields, wrong IDs and invalid supports never yield partial goals", async () => {
  writeFileSync(join(goals, "G5.md"), "---\nid: G5\nstatus: active\n---\nPRIVATE");
  for (const content of ["", "---\nid: G6\nstatus: draft\n---", ...[
    "id: G7", "id: G6\nid: G6", "id: G6\nsupports: [bad]", "id: G6\nsensor: [secret]",
  ].map(fields => `---\n${fields}\nstatus: active\n---\nPRIVATE`)]) {
    writeFileSync(join(goals, "G6.md"), content);
    expect(await catalog()).toEqual({ version: 1, coverage: { ...ready, goals: "unavailable" }, records: [], links: [] });
  }
});

local("oversized, hard-linked and symlinked files refuse wording and legacy fallback", async () => {
  writeFileSync(join(profile, "telos.md"), "## Goals\n- M1: PRIVATE");
  writeFileSync(purpose, "## Missions\n- M1: " + "x".repeat(1024 * 1024));
  expect((await catalog()).coverage.missions).toBe("unavailable");
  const outside = join(root, "outside");
  writeFileSync(outside, "## Missions\n- M1: PRIVATE");
  for (const link of [linkSync, symlinkSync]) {
    rmSync(purpose);
    link(outside, purpose);
    expect((await catalog()).coverage.missions).toBe("unavailable");
  }
  symlinkSync(outside, join(goals, "G5.md"));
  expect((await catalog()).coverage).toEqual(absent);
});

local("symlinks at every directory depth fail closed", async () => {
  for (const path of [join(root, "parent"), home, profile, goals]) {
    renameSync(path, path + "-other");
    symlinkSync(path + "-other", path);
    expect((await catalog()).coverage).toEqual(path === goals ? { ...ready, goals: "unavailable" } : absent);
    rmSync(path);
    renameSync(path + "-other", path);
  }
});

local("renaming an ancestor during lookup cannot redirect a pinned read or release stale output", async () => {
  const { withCatalogProfile } = await import("../src/cli/catalog-directory");
  const parent = join(root, "parent");
  let observed = "";
  const result = withCatalogProfile(home, async directory => {
    renameSync(parent, parent + "-old");
    mkdirSync(profile, { recursive: true });
    writeFileSync(purpose, "## Missions\n- M1: PRIVATE");
    observed = directory.read("purpose.md");
    return Promise.resolve(observed);
  });
  await expect(result).rejects.toThrow("changed");
  expect(observed).toBe("## Missions\n");
});

local("case aliases cannot select stale legacy wording or change the authorized home", async () => {
  writeFileSync(join(profile, "telos.md"), "## Goals\n- M1: PRIVATE");
  renameSync(purpose, join(profile, "Purpose.md"));
  expect((await catalog()).coverage.missions).toBe("unavailable");
  expect((await catalog(home.toLowerCase())).coverage).toEqual(absent);
});

local("oversized responses affect only their source and native dash separators are stripped", async () => {
  writeFileSync(purpose, "## Missions\n- M0 — Title");
  writeFileSync(join(goals, "G5.md"), "---\nid: G5\nstatus: active\n---\n" + "x".repeat(600000));
  expect(await catalog()).toMatchObject({ coverage: { ...ready, goals: "unavailable" }, records: [{ title: "Title" }] });
  rmSync(join(goals, "G5.md"));
  writeFileSync(purpose, "## Missions\n- M0 — " + "x".repeat(600000));
  expect((await catalog()).coverage).toEqual({ ...ready, missions: "unavailable" });
});

local("a malformed mission code cannot resolve a support by its numeric prefix", async () => {
  writeFileSync(purpose, "## Missions\n- M1.2: Example");
  writeFileSync(join(goals, "G5.md"), "---\nid: G5\nstatus: draft\nsupports: [M1]\n---\nVisible");
  expect(await catalog()).toEqual({
    version: 1, coverage: { ...ready, missions: "unavailable" },
    records: [{ id: "G5", title: "Visible", lifecycle: "draft", kind: "goal", source: "soma" }],
    links: [],
  });
});

local("potential links count against the goal budget even when missions are missing", async () => {
  const codes = Array.from({ length: 20 }, (_, index) => `M${index}`);
  const file = join(goals, "G5.md");
  const title = "x".repeat(524000);
  writeFileSync(file, "---\nid: G5\nstatus: draft\n---\n" + title);
  expect((await catalog()).coverage).toEqual(ready);

  writeFileSync(file, `---\nid: G5\nstatus: draft\nsupports: [${codes.join(", ")}]\n---\n${title}`);
  writeFileSync(purpose, "## Missions\n" + codes.map(code => `- ${code}: Title`).join("\n"));
  expect((await catalog()).coverage).toEqual({ ...ready, goals: "unavailable" });
  rmSync(purpose);
  expect((await catalog()).coverage).toEqual(absent);
});
