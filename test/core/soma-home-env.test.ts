import { afterEach, expect, test } from "bun:test";
import { existsSync } from "node:fs";
import { mkdir, mkdtemp, readdir, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { defaultSomaHome, somaHomeFromEnv } from "../../src/core/index";
import { evaluateSomaPolicy, somaPolicyPrivateMarkers } from "../../src/policy/policy";

const CLI = join(import.meta.dir, "../../src/cli.ts");
const roots: string[] = [];
const ACTIONABLE = ["--wording", "A test goal wording", "--sensor", "feed-check", "--mechanism", "A test mechanism", "--first-move", "A test first move"];
/** Built from parts so this file itself carries no home marker. */
const TILDE_HOME = ["~", ".soma"].join("/");

afterEach(async () => {
  delete process.env.SOMA_HOME;
  await Promise.all(roots.splice(0).map((root) => rm(root, { recursive: true, force: true })));
});

async function fixture() {
  const root = await mkdtemp(join(tmpdir(), "soma-home-env-"));
  roots.push(root);
  const fakeHome = join(root, "home");
  const envHome = join(root, "env-home");
  const flagHome = join(root, "flag-home");
  await mkdir(fakeHome, { recursive: true });
  return { root, fakeHome, envHome, flagHome };
}

function runGoalAdd(cwd: string, env: Record<string, string>, extra: string[] = []) {
  const result = Bun.spawnSync([process.execPath, CLI, "goal", "add", ...ACTIONABLE, ...extra], {
    cwd,
    env: { ...process.env, REFLEX_ACTIVATIONS_DIR: join(cwd, "activations"), ...env },
  });
  return { code: result.exitCode, out: result.stdout.toString(), err: result.stderr.toString() };
}

async function goalFiles(somaHome: string): Promise<string[]> {
  const dir = join(somaHome, "profile", "goals");
  return existsSync(dir) ? (await readdir(dir)).filter((name) => name.endsWith(".md")) : [];
}

test("the resolver takes the flag, then SOMA_HOME, then <homeDir>/.soma", () => {
  expect(defaultSomaHome({ somaHome: "/flag", homeDir: "/home" }, { SOMA_HOME: "/env" })).toBe(resolve("/flag"));
  expect(defaultSomaHome({ homeDir: "/home" }, { SOMA_HOME: "/env" })).toBe(resolve("/env"));
  expect(defaultSomaHome({ homeDir: "/home" }, {})).toBe(resolve("/home", ".soma"));
});

test("an empty SOMA_HOME counts as unset and a relative one resolves like the flag", () => {
  expect(somaHomeFromEnv({ SOMA_HOME: "" })).toBeUndefined();
  expect(defaultSomaHome({ homeDir: "/home" }, { SOMA_HOME: "" })).toBe(resolve("/home", ".soma"));
  expect(defaultSomaHome({}, { SOMA_HOME: "rel/home" })).toBe(defaultSomaHome({ somaHome: "rel/home" }, {}));
});

test("relative homes resolve against the invocation directory an arc shim declares, not the process directory", () => {
  const invoked = resolve(tmpdir());
  const env = { ARC_INVOCATION_CWD: invoked };
  expect(defaultSomaHome({}, { ...env, SOMA_HOME: "rel/home" })).toBe(join(invoked, "rel/home"));
  expect(defaultSomaHome({ somaHome: "rel/flag" }, env)).toBe(join(invoked, "rel/flag"));
});

test("a CLI write with SOMA_HOME and no flag lands in SOMA_HOME, not in HOME/.soma", async () => {
  const f = await fixture();
  const result = runGoalAdd(f.root, { HOME: f.fakeHome, SOMA_HOME: f.envHome });
  expect(result).toEqual({ code: 0, out: "G5\n", err: "" });
  expect(await goalFiles(f.envHome)).toEqual(["G5.md"]);
  expect(existsSync(join(f.fakeHome, ".soma"))).toBe(false);
});

test("a relative SOMA_HOME resolves against the working directory", async () => {
  const f = await fixture();
  const result = runGoalAdd(f.root, { HOME: f.fakeHome, SOMA_HOME: "env-home" });
  expect(result.code).toBe(0);
  expect(await goalFiles(f.envHome)).toEqual(["G5.md"]);
  expect(existsSync(join(f.fakeHome, ".soma"))).toBe(false);
});

test("under an arc shim, a relative SOMA_HOME lands in the caller's directory, not the process directory", async () => {
  const f = await fixture();
  const processDir = join(f.root, "install-tree");
  await mkdir(processDir);
  const result = runGoalAdd(processDir, { HOME: f.fakeHome, SOMA_HOME: "env-home", ARC_INVOCATION_CWD: f.root });
  expect(result.code).toBe(0);
  expect(await goalFiles(f.envHome)).toEqual(["G5.md"]);
  expect(existsSync(join(processDir, "env-home"))).toBe(false);
});

test("the --soma-home flag beats SOMA_HOME", async () => {
  const f = await fixture();
  const result = runGoalAdd(f.root, { HOME: f.fakeHome, SOMA_HOME: f.envHome }, ["--soma-home", f.flagHome]);
  expect(result).toEqual({ code: 0, out: "G5\n", err: "" });
  expect(await goalFiles(f.flagHome)).toEqual(["G5.md"]);
  expect(existsSync(f.envHome)).toBe(false);
  expect(existsSync(join(f.fakeHome, ".soma"))).toBe(false);
});

test("an empty SOMA_HOME falls back to HOME/.soma", async () => {
  const f = await fixture();
  const result = runGoalAdd(f.root, { HOME: f.fakeHome, SOMA_HOME: "" });
  expect(result.code).toBe(0);
  expect(await goalFiles(join(f.fakeHome, ".soma"))).toEqual(["G5.md"]);
});

test("the policy guard protects the SOMA_HOME home in use and keeps protecting <homeDir>/.soma", async () => {
  const f = await fixture();
  process.env.SOMA_HOME = f.envHome;
  const defaultHome = join(f.fakeHome, ".soma");
  const check = (action: "delete" | "modify", destinationPath: string) =>
    evaluateSomaPolicy({ action, destinationPath, homeDir: f.fakeHome, cwd: f.root }).decision;

  for (const home of [f.envHome, defaultHome]) {
    expect(check("modify", join(home, "profile", "purpose.md"))).toBe("deny");
    expect(check("delete", join(home, "memory", "note.md"))).toBe("deny");
    expect(check("modify", join(home, "memory", "note.md"))).toBe("allow");
  }
});

test("under SOMA_HOME, an explicit private root at <homeDir>/.soma keeps its whole-root protection", async () => {
  const f = await fixture();
  process.env.SOMA_HOME = f.envHome;
  const defaultHome = join(f.fakeHome, ".soma");
  const base = { homeDir: f.fakeHome, cwd: f.root, privateRoots: [defaultHome] };

  expect(evaluateSomaPolicy({ ...base, action: "modify", destinationPath: join(defaultHome, "memory", "note.md") }).decision).toBe("deny");
  expect(evaluateSomaPolicy({
    ...base,
    action: "write",
    destinationPath: join(f.root, "public", "out.md"),
    content: `see ${join(defaultHome, "skills", "x.md")}`,
  }).decision).toBe("deny");
});

test("under SOMA_HOME, a private source in <homeDir>/.soma still cannot be written to a public destination", async () => {
  const f = await fixture();
  process.env.SOMA_HOME = f.envHome;
  const defaultHome = join(f.fakeHome, ".soma");
  const publicFile = join(f.root, "public", "out.md");
  const write = (options: { sourcePath?: string; content?: string }) =>
    evaluateSomaPolicy({ action: "write", destinationPath: publicFile, homeDir: f.fakeHome, cwd: f.root, ...options }).decision;

  expect(write({ sourcePath: join(f.envHome, "profile", "purpose.md") })).toBe("deny");
  expect(write({ sourcePath: join(defaultHome, "profile", "purpose.md") })).toBe("deny");
  expect(write({ content: `see ${join(defaultHome, "memory", "x.md")}` })).toBe("deny");
  expect(write({ content: `install into ${TILDE_HOME}` })).toBe("allow");
  expect(somaPolicyPrivateMarkers(f.envHome, f.fakeHome)).toContain(`${TILDE_HOME}/profile`);
});
