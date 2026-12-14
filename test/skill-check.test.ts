import { afterEach, describe, expect, test } from "bun:test";
import { chmodSync, cpSync, mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { runSomaCli } from "../src/cli";
import { SomaCliError } from "../src/cli/errors";
import { parseSkillArgs, runSkillCli } from "../src/cli/skill";
import { checkSkills, compareWithBaseline } from "../src/skill-check/index";
import { expectSomaCliError } from "./fixtures/cli-error";

const FIXTURES = resolve(import.meta.dir, "fixtures/skill-check");
const CONTRACT = join(FIXTURES, "contract");
const DEAD = join(FIXTURES, "dead");

const temps: string[] = [];
function tempDir(): string {
  const dir = mkdtempSync(join(tmpdir(), "soma-skill-check-"));
  temps.push(dir);
  return dir;
}
afterEach(() => {
  for (const dir of temps.splice(0)) {
    chmodSync(dir, 0o755);
    rmSync(dir, { recursive: true, force: true });
  }
});

async function failure(args: string[], deps: { pathEnv?: string } = {}): Promise<SomaCliError> {
  try {
    await runSkillCli(parseSkillArgs(args), deps);
  } catch (error) {
    if (error instanceof SomaCliError) return error;
    throw error;
  }
  throw new Error(`expected soma ${args.join(" ")} to exit non-zero`);
}

describe("soma skill check", () => {
  test("a skill holding only the five kinds passes, with a step list inside its Route notes", async () => {
    const out = await runSomaCli(["skill", "check", join(CONTRACT, "clean")]);
    expect(out).toContain("skill check: 1 skills, 0 violations");
    expect(out).toMatch(/method-section\s+0/);
    expect(out).toMatch(/model-name\s+0/);
  });

  test("a numbered step section outside Route notes exits non-zero and names the file and line", async () => {
    const error = await expectSomaCliError(["skill", "check", join(CONTRACT, "release")]);
    expect(error.exitCode).toBe(1);
    expect(error.message).toContain(`${join(CONTRACT, "release")}/SKILL.md:12  method-section  "Steps"`);
  });

  test("a skill with no ideal-result section is reported", async () => {
    const error = await expectSomaCliError(["skill", "check", join(CONTRACT, "no-ideal")]);
    expect(error.message).toContain("no-ideal/SKILL.md:1  missing-ideal-result");
  });

  test("a model chosen outside Route notes is reported; a model named as data or inside Route notes (model: …) is not", () => {
    const report = checkSkills(join(CONTRACT, "models"));
    expect(report.violations.map((violation) => [violation.line, violation.kind, violation.detail])).toEqual([
      [14, "model-name", 'model name "claude-opus-5-5" chosen outside a Route notes section'],
      [16, "model-name", 'model name "haiku" chosen outside a Route notes section'],
      [18, "model-name", 'model name "opus" chosen outside a Route notes section'],
      [22, "model-name", 'model name "sonnet" chosen outside a Route notes section'],
      [24, "model-name", 'model name "Gemini 3" chosen outside a Route notes section'],
      [28, "model-name", 'model name "opus" chosen outside a Route notes section'],
    ]);
  });

  test("Route notes with or without (model: …) holds steps; Known route and other Route notes headings do not", () => {
    const report = checkSkills(join(CONTRACT, "routes"));
    expect(report.violations.map((violation) => [violation.line, violation.kind, violation.detail])).toEqual([
      [25, "method-section", '"Known route" is the retired name of a Route notes section'],
      [31, "method-section", '"Steps" prescribes method outside a Route notes section'],
    ]);
  });

  test("ceremony: trigger list, workflow banner, voice call and execution log", () => {
    const report = checkSkills(join(CONTRACT, "ceremony"));
    expect(report.violations.map((violation) => violation.detail)).toEqual([
      'trigger list "When to use" repeats the description\'s trigger',
      "workflow banner",
      "voice notification call",
      'execution-log block "Execution Log"',
    ]);
  });

  test("a path or command that does not resolve is reported only with dead-path detection", async () => {
    const skill = join(DEAD, "paths");
    const pathEnv = join(DEAD, "bin");
    expect(await runSkillCli(parseSkillArgs(["skill", "check", skill]), { pathEnv })).toContain("0 violations");
    const error = await failure(["skill", "check", skill, "--dead-paths", "--home-dir", join(DEAD, "home")], { pathEnv });
    const reported = error.message.split("\n").filter((line) => /:\d+ {2}dead-path {2}/.test(line));
    expect(reported.map((line) => line.slice(line.indexOf("dead-path  ") + 11))).toEqual([
      "path does not resolve: references/missing.md",
      "path does not resolve: ~/absent/notes.md",
      "path does not resolve: /opt/nobody-skill-check/absent.md",
      "command not on PATH: absent-cli",
    ]);
  });

  test("a command substitution reports its command; a string or heredoc that spans lines and a call to a fence's own function are not commands", () => {
    const report = checkSkills(join(DEAD, "shell"), { only: "dead-path", pathEnv: join(DEAD, "bin") });
    expect(report.violations.map((violation) => [violation.line, violation.detail])).toEqual([
      [15, "command not on PATH: git"],
      [16, "command not on PATH: git"],
      [28, "command not on PATH: absent-cli"],
    ]);
  });

  test("commands a skill declares in its arc-manifest.yaml depends_on.tools are skipped for that skill only", () => {
    const report = checkSkills(join(DEAD, "declared"), { only: "dead-path", pathEnv: join(DEAD, "bin") });
    expect(report.violations.map((violation) => [violation.file, violation.line, violation.detail])).toEqual([
      ["other/SKILL.md", 15, "command not on PATH: nmap"],
      ["tools/SKILL.md", 16, "command not on PATH: absent-cli"],
    ]);
  });

  test("a nested sub-skill without its own manifest uses the nearest ancestor skill's depends_on.tools, never a pack-level manifest", () => {
    const report = checkSkills(join(DEAD, "nested"), { only: "dead-path", pathEnv: join(DEAD, "bin") });
    expect(report.violations.map((violation) => [violation.file, violation.line, violation.detail])).toEqual([
      ["orphan/SKILL.md", 15, "command not on PATH: absent-cli"],
      ["parent/Sub/SKILL.md", 16, "command not on PATH: absent-cli"],
    ]);
  });

  test("a malformed depends_on.tools fails the dead-path check instead of skipping less or more", () => {
    const root = tempDir();
    cpSync(join(DEAD, "declared", "tools"), root, { recursive: true });
    writeFileSync(join(root, "arc-manifest.yaml"), "depends_on:\n  tools: nmap\n");
    expect(() => checkSkills(root, { only: "dead-path", pathEnv: join(DEAD, "bin") })).toThrow("depends_on.tools must be a list");
    writeFileSync(join(root, "arc-manifest.yaml"), "depends_on:\n  tools:\n    - nmap\n");
    expect(() => checkSkills(root, { only: "dead-path", pathEnv: join(DEAD, "bin") })).toThrow("each depends_on.tools entry needs a name");
    expect(checkSkills(root, { only: "method-section" }).violations).toEqual([]);
  });

  test("--only reports one kind", () => {
    const report = checkSkills(CONTRACT, { only: "method-section" });
    expect(report.kinds).toEqual(["method-section"]);
    expect(new Set(report.violations.map((violation) => violation.kind))).toEqual(new Set(["method-section"]));
    expect(report.skills).toEqual(["ceremony", "clean", "models", "no-ideal", "release", "routes"]);
  });
});

describe("soma skill check baseline", () => {
  function setup(): { root: string; baseline: string } {
    const root = join(tempDir(), "skills");
    cpSync(CONTRACT, root, { recursive: true });
    const baseline = join(root, "..", "baseline.json");
    return { root, baseline };
  }

  test("one new violation fails --check; the existing ones are counted", async () => {
    const { root, baseline } = setup();
    expect(await runSomaCli(["skill", "check", root, "--baseline", baseline, "--write-baseline"])).toContain(`wrote ${baseline}`);
    expect(await runSomaCli(["skill", "check", root, "--baseline", baseline, "--check"])).toContain("no new violations (baselined)");

    const clean = join(root, "clean", "SKILL.md");
    writeFileSync(clean, `${readFileSync(clean, "utf8")}\n## Procedure\n\n1. Do it.\n`);
    const error = await expectSomaCliError(["skill", "check", root, "--baseline", baseline, "--check"]);
    expect(error.exitCode).toBe(1);
    expect(error.message).toContain("clean/SKILL.md:39  method-section");
    expect(error.message).toContain("new violation: clean method-section: 1 (baseline 0)");
  });

  test("one violation fewer fails --check until the baseline shrinks, and the baseline never grows", async () => {
    const { root, baseline } = setup();
    await runSomaCli(["skill", "check", root, "--baseline", baseline, "--write-baseline"]);
    const release = join(root, "release", "SKILL.md");
    const original = readFileSync(release, "utf8");
    writeFileSync(release, original.replace("## Steps", "## Release notes"));
    const stale = await expectSomaCliError(["skill", "check", root, "--baseline", baseline, "--check"]);
    expect(stale.message).toContain("stale baseline: release method-section: 0 (baseline 1)");

    await runSomaCli(["skill", "check", root, "--baseline", baseline, "--write-baseline"]);
    expect(JSON.parse(readFileSync(baseline, "utf8"))).not.toHaveProperty("release");

    writeFileSync(release, original);
    const grown = await expectSomaCliError(["skill", "check", root, "--baseline", baseline, "--write-baseline"]);
    expect(grown.message).toContain("the baseline may only shrink");
  });

  test("a narrowed --write-baseline keeps the counts of the kinds it did not check", async () => {
    const { root, baseline } = setup();
    await runSomaCli(["skill", "check", root, "--baseline", baseline, "--write-baseline"]);
    const before = readFileSync(baseline, "utf8");
    await runSomaCli(["skill", "check", root, "--only", "method-section", "--baseline", baseline, "--write-baseline"]);
    expect(readFileSync(baseline, "utf8")).toBe(before);
    expect(await runSomaCli(["skill", "check", root, "--baseline", baseline, "--check"])).toContain("no new violations (baselined)");
  });

  test("a baseline entry above the Git base's is reported as raised", () => {
    const report = checkSkills(join(CONTRACT, "release"));
    const findings = compareWithBaseline(report, { ".": { "method-section": 1 } }, {});
    expect(findings.raised).toEqual([{ skill: ".", kind: "method-section", baseline: 0, current: 1 }]);
  });
});

describe("soma skill check never passes an unreadable tree", () => {
  test("an unreadable skill directory fails with its path", async () => {
    if (process.getuid?.() === 0) return;
    const root = tempDir();
    cpSync(join(CONTRACT, "clean"), join(root, "clean"), { recursive: true });
    const locked = join(root, "locked");
    mkdirSync(locked);
    writeFileSync(join(locked, "SKILL.md"), "# locked\n");
    chmodSync(locked, 0o000);
    try {
      const error = await expectSomaCliError(["skill", "check", root]);
      expect(error.exitCode).toBe(2);
      expect(error.message).toContain(locked);
    } finally {
      chmodSync(locked, 0o755);
    }
  });

  test("a symlinked skill whose target is gone fails with its path", async () => {
    const root = tempDir();
    cpSync(join(CONTRACT, "clean"), join(root, "clean"), { recursive: true });
    symlinkSync(join(root, "gone"), join(root, "dangling"));
    const error = await expectSomaCliError(["skill", "check", root]);
    expect(error.exitCode).toBe(2);
    expect(error.message).toContain(`broken symlink: ${join(root, "dangling")}`);
  });

  test("a missing root and a root with no skill fail instead of passing empty", async () => {
    const empty = tempDir();
    const missing = await expectSomaCliError(["skill", "check", join(empty, "nope")]);
    expect(missing.exitCode).toBe(2);
    expect(missing.message).toContain(join(empty, "nope"));
    const none = await expectSomaCliError(["skill", "check", empty]);
    expect(none.exitCode).toBe(2);
    expect(none.message).toContain(`no SKILL.md under ${empty}`);
  });
});
