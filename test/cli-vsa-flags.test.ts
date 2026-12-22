import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { runSomaCli } from "../src/cli";
import { VSA_SUBCOMMAND_HELP, runVsaCli } from "../src/cli/vsa";
import { scaffoldVsa, vsaPath } from "../src/vsa/index";

const HOMES = "[--home-dir <dir>] [--soma-home <dir>]";

test("vsa usage text", async () => {
  /** Written out, not derived, so a change to how usage is built shows up here. */
  expect(VSA_SUBCOMMAND_HELP).toEqual({
    list: `Usage: soma vsa list [--phase <phase>] [--active-only] ${HOMES}`,
    show: `Usage: soma vsa show <slug> ${HOMES}`,
    active: `Usage: soma vsa active [--json] ${HOMES}`,
    use: `Usage: soma vsa use <slug> [--dry-run] ${HOMES}`,
    scaffold: "Usage: soma vsa scaffold --slug <name> --effort <E1|E2|E3|E4|E5> --goal <text> [--force] [--dry-run]",
    check: `Usage: soma vsa check <slug> ${HOMES} | soma vsa check --project <repo-dir|VSA.md>`,
    append: "Usage: soma vsa append <slug> decision --text <text> | changelog --conjectured <text> --refuted-by <text> --learned <text> --criterion-now <text> | verification --criterion <id> --probe <type> --evidence <text> [--phase <phase>] [--dry-run]",
    reconcile: "Usage: soma vsa reconcile <slug> <feature-vsa-path> [--on-conflict <error|prefer-master|prefer-feature>] [--dry-run] [--json]",
    archive: `Usage: soma vsa archive <slug> [--dry-run] ${HOMES}`,
    skill: `Usage: soma vsa skill upgrade [--dry-run] ${HOMES}`,
    gate: `Usage: soma vsa gate --cwd <dir> --tool-name <name> --tool-input-env <name> [--session-id <id>] ${HOMES} [--json]`,
  });
  expect((await runVsaCli(["help"])).text).toEndWith("\nCommon options:\n  --home-dir <path>     Override $HOME\n  --soma-home <path>    Override ~/.soma\n");
});

/** Each verb with the arguments that come before its flags. */
const VERBS = [
  ["list"], ["show", "demo"], ["active"], ["use", "demo"], ["scaffold"], ["check", "demo"], ["append", "demo", "decision"],
  ["reconcile", "demo", "feature.md"], ["archive", "demo"], ["skill", "upgrade", "--dry-run"], ["gate"],
];
/** Every verb reads every one of these, also the ones it does not use. */
const VALUE_FLAGS = [
  "--home-dir", "--soma-home", "--slug", "--effort", "--goal", "--phase", "--on-conflict", "--cwd", "--tool-name", "--tool-input-env",
  "--session-id", "--text", "--conjectured", "--refuted-by", "--learned", "--criterion-now", "--criterion", "--probe", "--evidence",
];

describe.each(VERBS.map((verb) => ({ name: verb[0], verb })))("vsa $name refuses", ({ verb }) => {
  test("an unknown flag, with exit 2", async () => {
    for (const flag of ["--bogus", "--phase=build", "--project", "--"]) {
      expect(await runVsaCli([...verb, flag])).toEqual({ exitCode: 2, text: `Error: Unknown flag: '${flag}'.\n` });
    }
    expect(await runVsaCli([...verb, "stray", "--bogus", "--home-dir"])).toEqual({ exitCode: 2, text: "Error: Unknown flag: '--bogus'.\n" });
  });

  test("a value flag whose value is absent, empty or itself a flag, with exit 1", async () => {
    for (const flag of VALUE_FLAGS) {
      for (const rest of [[], [""], ["--json"], ["--bogus"], ["--home-dir", "/nonexistent"]]) {
        expect(await runVsaCli([...verb, flag, ...rest])).toEqual({ exitCode: 1, text: `Error: ${flag} requires a value.\n` });
      }
    }
  });
});

test("the verbs that take a slug want it before any flag", async () => {
  for (const verb of ["show", "use", "check", "append", "reconcile", "archive"]) {
    const refused = { exitCode: 1, text: `soma vsa ${verb} requires <slug>.\n` } as const;
    expect(await runVsaCli([verb])).toEqual(refused);
    expect(await runVsaCli([verb, "--json", "demo"])).toEqual(refused);
  }
});

test("check --project refuses a missing target with its usage", async () => {
  const refused = { exitCode: 1, text: `${VSA_SUBCOMMAND_HELP.check}\n` } as const;
  expect(await runVsaCli(["check", "--project"])).toEqual(refused);
  expect(await runVsaCli(["check", "--project", "--json"])).toEqual(refused);
  expect(await runVsaCli(["check", "--project", ""])).toEqual(refused);
});

test("soma isa, the deprecated spelling, refuses a flag as a value like soma vsa", async () => {
  for (const command of ["vsa", "isa"]) {
    await expect(runSomaCli([command, "list", "--home-dir", "--json"])).rejects.toMatchObject({ exitCode: 1, message: "Error: --home-dir requires a value.\n" });
  }
});

describe("vsa accepts", () => {
  let homeDir: string;
  let homes: string[];

  beforeAll(async () => {
    homeDir = await mkdtemp(join(tmpdir(), "soma-cli-vsa-flags-"));
    homes = ["--home-dir", homeDir];
    await scaffoldVsa({ homeDir, slug: "demo", goal: "G", effort: "E1" });
  });
  afterAll(() => rm(homeDir, { recursive: true, force: true }));

  test("flags of other verbs, and arguments it does not use", async () => {
    const extra = ["stray", "-x", "--slug", "z", "--effort", "E9", "--json", "--force", "--active-only"];
    expect(await runVsaCli(["check", "demo", ...extra, ...homes])).toEqual(await runVsaCli(["check", "demo", ...homes]));
    expect((await runVsaCli(["use", "demo", ...extra, "--dry-run", ...homes])).text).toBe("[dry-run] Would set active VSA: (none) → demo\n");
  });

  test("an entry kind after the flags, and the last value of a repeated flag", async () => {
    const result = await runVsaCli(["append", "demo", "--text", "first", "--home-dir", "/nonexistent", ...homes, "decision", "changelog", "--text", "second", "--dry-run"]);
    expect(result.exitCode).toBe(0);
    expect(result.text).toStartWith("[dry-run] Would append to decisions");
    expect(result.text).toEndWith("second\n");
  });

  test("--soma-home over --home-dir", async () => {
    const result = await runVsaCli(["show", "demo", "--home-dir", "/nonexistent", "--soma-home", join(homeDir, ".soma")]);
    expect(result).toEqual({ exitCode: 0, text: await readFile(vsaPath(join(homeDir, ".soma"), "demo"), "utf8") });
  });

  test("an --on-conflict policy", async () => {
    const feature = join(homeDir, "feature.md");
    await writeFile(feature, await readFile(vsaPath(join(homeDir, ".soma"), "demo"), "utf8"), "utf8");
    const result = await runVsaCli(["reconcile", "demo", feature, "--on-conflict", "prefer-master", "--dry-run", ...homes]);
    expect(result.exitCode).toBe(0);
    expect(result.text).toContain("(policy prefer-master)");
  });
});
