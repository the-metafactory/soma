import { describe, expect, spyOn, test } from "bun:test";
import { join } from "node:path";
import { ERRATA_COMMAND_HELP, ERRATA_FLAGS, parseErrataArgs } from "../src/cli/errata";
import { HOME_FLAGS, type FlagTable } from "../src/cli/flags";
import { MCP_COMMAND_HELP, MCP_SERVE_FLAGS, parseMcpArgs } from "../src/cli/mcp";
import { MIGRATE_CLAUDE_SKILLS_FLAGS, MIGRATE_COMMAND_HELP, parseMigrateArgs } from "../src/cli/migrate";
import { ONBOARDING_COMMAND_HELP, ONBOARDING_FLAGS, parseAdoptArgs, parseDoctorArgs, parseInitArgs } from "../src/cli/onboarding";
import { ROUTER_COMMAND_HELP, ROUTER_FLAGS, parseRouterArgs } from "../src/cli/router";
import { SKILL_CHECK_FLAGS, SKILL_COMMAND_HELP, parseSkillArgs } from "../src/cli/skill";
import { PROJECT_SKILL_COMMAND_HELP, SKILL_PROJECTION_FLAGS, UNPROJECT_SKILL_COMMAND_HELP, parseProjectSkillArgs, parseUnprojectSkillArgs } from "../src/cli/skill-projection-cli";
import { STATUS_COMMAND_HELP, parseStatusArgs } from "../src/cli/status";
import {
  SUBSTRATE_LIFECYCLE_COMMAND_HELP, SUBSTRATE_LIFECYCLE_FLAGS, parseDaemonArgs, parseExportArgs, parseInstallArgs, parseReprojectCommandArgs, parseUninstallArgs, parseUpgradeArgs,
} from "../src/cli/substrate-lifecycle";
import { invocationCwd } from "../src/core/index";

const PARSERS: Record<string, (args: string[]) => unknown> = {
  adopt: parseAdoptArgs,
  daemon: parseDaemonArgs,
  doctor: parseDoctorArgs,
  errata: parseErrataArgs,
  export: parseExportArgs,
  init: parseInitArgs,
  install: parseInstallArgs,
  mcp: parseMcpArgs,
  migrate: parseMigrateArgs,
  "project-skill": parseProjectSkillArgs,
  reproject: parseReprojectCommandArgs,
  router: parseRouterArgs,
  skill: parseSkillArgs,
  status: parseStatusArgs,
  uninstall: parseUninstallArgs,
  "unproject-skill": parseUnprojectSkillArgs,
  upgrade: parseUpgradeArgs,
};

const parse = (line: string, ...rest: string[]): unknown => {
  const args = [...line.split(" "), ...rest];
  return PARSERS[args[0]](args);
};

function refusal(line: string, ...rest: string[]): string {
  try {
    parse(line, ...rest);
  } catch (error) {
    // Every refusal of these commands exits 1.
    expect(error).not.toHaveProperty("exitCode");
    return error instanceof Error ? error.message : String(error);
  }
  return "accepted";
}

/** toStrictEqual, so an absent switch must stay absent instead of turning into false. */
const expectOptions = (line: string, options: object): void => {
  expect((parse(line) as { options: unknown }).options).toStrictEqual(options);
};

const HOMES = ["--home-dir", "--soma-home"];
const TARGET_HOMES = [...HOMES, "--substrate-home"];

/** Every verb with the flags that take a value, written out so that a lost flag shows up here. */
const VALUE_FLAGS: Record<string, string[]> = {
  "adopt claude": TARGET_HOMES,
  doctor: [...HOMES, "--substrate"],
  "errata list": [...HOMES, "--session"],
  "errata drop E1": HOMES,
  "errata triage": HOMES,
  "errata landed --all": HOMES,
  "errata link-eval E1": [...HOMES, "--check", "--rejected-fixture", "--fixed-fixture"],
  "errata close E1": [...HOMES, "--approve"],
  "export codex": [...HOMES, "--out"],
  init: [...HOMES, "--substrate"],
  "install codex": [...TARGET_HOMES, "--skills"],
  "mcp serve": [...HOMES, "--substrate"],
  "migrate claude-skills": [...HOMES, "--from", "--smoke", "--rewrite-descriptions"],
  "project-skill dir": [...TARGET_HOMES, "--substrate"],
  "reproject codex": TARGET_HOMES,
  "reproject --all": HOMES,
  "router corpus": [...HOMES, "--projects-dir", "--out", "--sample", "--seed"],
  "router embed": ["--soma-home", "--corpus", "--host", "--model"],
  "router train": ["--soma-home", "--corpus", "--host", "--model", "--labels", "--axis", "--folds", "--out"],
  "skill check dir": ["--home-dir", "--baseline", "--only"],
  status: HOMES,
  "uninstall codex": TARGET_HOMES,
  "unproject-skill dir": [...TARGET_HOMES, "--substrate"],
  "upgrade codex": TARGET_HOMES,
};

/** How each verb names an argument it does not know. */
function unknownArgument(verb: string, argument: string): string {
  if (verb.startsWith("errata")) return `Unexpected Errata argument: ${argument}.`;
  if (verb.startsWith("skill check")) return `Unexpected skill check argument: ${argument}.`;
  if (verb === "reproject --all") return `Unknown option for reproject --all: ${argument}`;
  return `Unknown option: ${argument}`;
}

test("a value that is absent, empty or itself a flag is refused on every verb", () => {
  for (const [verb, flags] of Object.entries(VALUE_FLAGS)) {
    for (const flag of flags) {
      for (const rest of [[], [""], ["--bogus"], ["--"]]) expect(refusal(verb, flag, ...rest)).toBe(`${flag} requires a value.`);
    }
  }
});

test("an unknown argument is refused, and the first fault wins", () => {
  for (const [verb, flags] of Object.entries(VALUE_FLAGS)) {
    for (const argument of ["--bogus", "--soma-home=/s", "--", "--toString", ...(verb === "errata landed --all" ? [] : ["stray", "", "-x"])]) {
      expect(refusal(verb, argument, flags[0]).split("\n")[0]).toBe(unknownArgument(verb, argument));
      expect(refusal(verb, flags[0], "--", argument)).toBe(`${flags[0]} requires a value.`);
    }
  }
});

test("a flag of another command is refused, not ignored", () => {
  for (const verb of ["doctor", "export codex", "status", "mcp serve", "reproject codex", "upgrade codex", "uninstall codex", "reproject --all", "errata drop E1"]) {
    for (const flag of ["--dry-run", "--apply", "--uninstall", "--force"]) {
      expect(refusal(verb, flag).split("\n")[0]).toBe(unknownArgument(verb, flag));
    }
  }
  const foreign: Record<string, string[]> = {
    "adopt claude": ["--yes", "--workspace", "--substrate", "--force"],
    "errata close E1": ["--all", "--json", "--check"],
    "errata drop E1": ["--all", "--json", "--session"],
    "errata landed ref": ["--session"],
    "errata link-eval E1": ["--approve", "--json"],
    "errata list": ["--approve", "--check"],
    "errata triage": ["--all", "--json"],
    "export codex": ["--workspace", "--code-only", "--substrate-home"],
    init: ["--uninstall", "--substrate-home", "--workspace"],
    "install codex": ["--yes", "--uninstall", "--substrate", "--force"],
    "migrate claude-skills": ["--substrate-home", "--yes"],
    "project-skill dir": ["--workspace", "--yes"],
    "reproject codex": ["--public-safe", "--all", "--claude-md", "--skills"],
    "reproject --all": ["--workspace", "--substrate-home", "--all"],
    "router corpus": ["--corpus", "--host", "--labels"],
    "router embed": ["--home-dir", "--out", "--dry-run"],
    "router train": ["--home-dir", "--sample", "--projects-dir"],
    "skill check dir": ["--soma-home"],
    "uninstall codex": ["--code-only"],
  };
  for (const [verb, flags] of Object.entries(foreign)) {
    for (const flag of flags) expect(refusal(verb, flag, "x").split("\n")[0]).toBe(unknownArgument(verb, flag));
  }
});

test("home flags reach the options; the last value wins and may begin with one dash", () => {
  const names: Record<string, string> = { "--home-dir": "homeDir", "--soma-home": "somaHome", "--substrate-home": "substrateHome" };
  const required: Record<string, string[]> = {
    "router train": ["--labels", "l"],
    "migrate claude-skills": ["--from", "f"],
    "errata link-eval E1": ["--check", "c", "--rejected-fixture", "r", "--fixed-fixture", "f"],
  };
  for (const [verb, flags] of Object.entries(VALUE_FLAGS)) {
    const homes = flags.filter((flag) => TARGET_HOMES.includes(flag));
    const given = homes.flatMap((flag) => [flag, "/first", flag, `-last${flag}`]);
    const parsed = parse(verb, ...(Object.hasOwn(required, verb) ? required[verb] : []), ...given) as { options?: object };
    expect(parsed.options ?? parsed).toMatchObject(Object.fromEntries(homes.map((flag) => [names[flag], `-last${flag}`])));
  }
});

const SUBSTRATES = "codex|pi-dev|claude-code|cursor|grok|dsh|antigravity";
const ONBOARDING_SUBSTRATE_REFUSAL = "--substrate must be one of codex, pi-dev, claude-code, cursor, grok, dsh, antigravity, or anthropic-cowork.";

describe("init, doctor and adopt", () => {
  test("usage", () => {
    const adopt = "Usage: soma adopt claude [--dry-run] [--apply] [--uninstall] [--home-dir <dir>] [--soma-home <dir>] [--substrate-home <dir>]";
    expect(ONBOARDING_COMMAND_HELP).toEqual({
      init: { usage: `Usage: soma init [--dry-run] [--apply] [--home-dir <dir>] [--soma-home <dir>] [--substrate <${SUBSTRATES}>]` },
      doctor: { usage: `Usage: soma doctor [--home-dir <dir>] [--soma-home <dir>] [--substrate <${SUBSTRATES}>]` },
      adopt: { usage: adopt, subcommands: { claude: adopt } },
    });
    for (const args of ["adopt", "adopt codex", "adopt claude --help"]) expect(refusal(args)).toBe(adopt);
    expect(refusal("adopt claude --bogus --help")).toBe("Unknown option: --bogus");
  });

  test("init plans unless the last mode flag applies", () => {
    const warning = spyOn(process.stderr, "write").mockImplementation(() => true);
    try {
      expect(parse("init")).toStrictEqual({ command: "init", apply: false, options: {} });
      const modes: [string, boolean, number][] = [
        ["--dry-run", false, 0], ["--apply", true, 0], ["--yes", true, 1],
        ["--apply --dry-run", false, 0], ["--dry-run --apply", true, 0], ["--yes --dry-run", false, 1], ["--dry-run --yes --yes", true, 2],
      ];
      for (const [flags, apply, warnings] of modes) {
        warning.mockClear();
        expect(parse(`init --home-dir /h ${flags} --soma-home /s --substrate codex`)).toStrictEqual({
          command: "init", apply, options: { homeDir: "/h", somaHome: "/s", substrate: "codex" },
        });
        expect(warning.mock.calls).toEqual(Array.from({ length: warnings }, () => ["Warning: --yes is deprecated; use --apply.\n"]));
      }
      warning.mockClear();
      expect(refusal("init --bogus --yes")).toBe("Unknown option: --bogus");
      expect(warning).toHaveBeenCalledTimes(1);
    } finally {
      warning.mockRestore();
    }
  });

  test("init takes its mode flags out first, even from between a flag and its value", () => {
    expect(parse("init --home-dir --apply /h")).toStrictEqual({ command: "init", apply: true, options: { homeDir: "/h" } });
    expect(refusal("init --home-dir --apply")).toBe("--home-dir requires a value.");
  });

  test("--substrate is checked where it stands", () => {
    for (const verb of ["init", "doctor"]) {
      expect(refusal(verb, "--substrate", "private text", "--bogus")).toBe(ONBOARDING_SUBSTRATE_REFUSAL);
      expect(refusal(verb, "--substrate", "anthropic-cowork", "--bogus")).toContain("anthropic-cowork");
      expect(refusal(verb, "--substrate", "custom")).toBe(ONBOARDING_SUBSTRATE_REFUSAL);
    }
    expect(parse("doctor --substrate codex --substrate dsh")).toStrictEqual({ command: "doctor", options: { substrate: "dsh" } });
    expect(parse("doctor")).toStrictEqual({ command: "doctor", options: {} });
  });

  test("the last mode flag of adopt wins", () => {
    const mode = (flags: string) => (parse(`adopt claude${flags}`) as { mode: string }).mode;
    expect(parse("adopt claude")).toStrictEqual({ command: "adopt", substrate: "claude", mode: "plan", options: {} });
    expect(["", " --dry-run", " --apply", " --uninstall", " --uninstall --dry-run", " --apply --uninstall", " --uninstall --apply", " --apply --dry-run"].map(mode))
      .toEqual(["plan", "plan", "apply", "uninstall", "plan", "uninstall", "apply", "plan"]);
    expect(refusal("adopt claude --home-dir --apply /h")).toBe("--home-dir requires a value.");
  });
});

describe("migrate claude-skills", () => {
  const usage = "Usage: soma migrate claude-skills --from <skills-dir> [--dry-run] [--apply] [--status] [--home-dir <dir>] [--soma-home <dir>] [--include-claude-specific] [--smoke <codex|pi-dev|grok|all>]... [--rewrite-descriptions <claude|codex|pi|none|auto>] [--quiet] [--verbose]";

  test("usage", () => {
    expect(MIGRATE_COMMAND_HELP).toEqual({ usage, subcommands: { "claude-skills": usage } });
    for (const args of ["migrate", "migrate pai --apply", "migrate claude-skills", "migrate claude-skills --apply", "migrate claude-skills --status --dry-run"]) {
      expect(refusal(args)).toBe(usage);
    }
  });

  test("plans unless the last mode flag says otherwise", () => {
    const mode = (flags: string) => (parse(`migrate claude-skills --from f${flags}`) as { mode: string }).mode;
    expect(["", " --dry-run", " --apply", " --status", " --apply --dry-run", " --dry-run --apply", " --status --apply", " --apply --status"].map(mode))
      .toEqual(["plan", "plan", "apply", "status", "plan", "apply", "apply", "status"]);
    expect(parse("migrate claude-skills --status")).toStrictEqual({
      command: "migrate", source: "claude-skills", mode: "status", options: {}, quiet: false, verbose: false,
    });
  });

  test("values", () => {
    expect(parse("migrate claude-skills --from f --apply --home-dir /h --soma-home /s --include-claude-specific --smoke codex --smoke all --rewrite-descriptions pi --quiet --verbose")).toStrictEqual({
      command: "migrate", source: "claude-skills", mode: "apply", quiet: true, verbose: true,
      options: {
        from: "f", homeDir: "/h", somaHome: "/s", includeClaudeSpecific: true,
        smokeSubstrates: ["codex", "codex", "pi-dev", "grok"], rewriteDescriptionsAgent: "pi",
      },
    });
    expect(refusal("migrate claude-skills --smoke dsh --bogus")).toBe('Unknown --smoke substrate: "dsh". Allowed: codex, pi-dev, grok, all.');
    expect(refusal("migrate claude-skills --rewrite-descriptions gpt --rewrite-descriptions pi"))
      .toBe('Unknown --rewrite-descriptions agent: "gpt". Allowed: claude, codex, pi, none, auto.');
  });
});

describe("install, uninstall, reproject, upgrade, export and daemon", () => {
  const ALL_SUBSTRATES = [...SUBSTRATES.split("|"), "anthropic-cowork"];
  const HOME_USAGE = "[--home-dir <dir>] [--soma-home <dir>] [--substrate-home <dir>]";
  const INSTALL = `[--dry-run] [--apply] [--workspace [--public-safe]] [--code-only] [--no-mode-classifier] [--no-policy-guard] [--no-feedback-capture] [--claude-md] [--skills <name[,name…]>] ${HOME_USAGE}`;

  test("usage", () => {
    const each = (verb: string, flags: string) => Object.fromEntries(ALL_SUBSTRATES.map((substrate) => [substrate, `Usage: soma ${verb} ${substrate} ${flags}`]));
    const all = "Usage: soma reproject --all [--code-only] [--home-dir <dir>] [--soma-home <dir>]  (every substrate projected in its default home)";
    expect(SUBSTRATE_LIFECYCLE_COMMAND_HELP).toEqual({
      install: { usage: `Usage: soma install <${SUBSTRATES}|anthropic-cowork> ${INSTALL}`, subcommands: each("install", INSTALL) },
      uninstall: {
        usage: `Usage: soma uninstall <${SUBSTRATES}|anthropic-cowork> [--workspace] ${HOME_USAGE}`,
        subcommands: each("uninstall", `[--workspace] ${HOME_USAGE}`),
      },
      reproject: { usage: `Usage: soma reproject <${SUBSTRATES}> [--workspace] [--code-only] ${HOME_USAGE} | soma reproject --all`, subcommands: { "--all": all } },
      upgrade: { usage: `Usage: soma upgrade <${SUBSTRATES}> [--workspace] [--code-only] ${HOME_USAGE}` },
      export: { usage: `Usage: soma export <${SUBSTRATES}|anthropic-cowork> [--out <dir>] [--public-safe] [--home-dir <dir>] [--soma-home <dir>]` },
      daemon: { usage: "Usage: soma daemon  (not yet implemented - placeholder reserves the runtime mode)" },
    });
    for (const verb of ["install", "uninstall", "reproject", "upgrade", "export"] as const) {
      for (const rest of [[], ["bogus"], ["--home-dir", "/h", "codex"], [""]]) expect(refusal(verb, ...rest)).toBe(SUBSTRATE_LIFECYCLE_COMMAND_HELP[verb].usage);
    }
    for (const verb of ["reproject", "upgrade"] as const) expect(refusal(verb, "anthropic-cowork")).toBe(SUBSTRATE_LIFECYCLE_COMMAND_HELP[verb].usage);
    expect(refusal("reproject --all --bogus")).toBe(`Unknown option for reproject --all: --bogus\n${all}`);
    expect(refusal("daemon --bogus")).toBe(SUBSTRATE_LIFECYCLE_COMMAND_HELP.daemon.usage);
    expect(parse("daemon")).toStrictEqual({ command: "daemon" });
  });

  test("install plans unless the last mode flag is --apply", () => {
    for (const substrate of ALL_SUBSTRATES) {
      expect(parse(`install ${substrate}`)).toStrictEqual({ command: "install", substrate, apply: false, workspace: false, skills: [], options: {} });
    }
    const apply = (flags: string) => (parse(`install codex ${flags}`) as { apply: boolean }).apply;
    expect(["--dry-run", "--apply", "--apply --dry-run", "--dry-run --apply", "--apply --home-dir /h --dry-run"].map(apply)).toEqual([false, true, false, true, false]);
    expect(refusal("install codex --home-dir --apply /h")).toBe("--home-dir requires a value.");
  });

  test("a --no- hook flag beats its enable flag in either order", () => {
    for (const [name, option] of [["mode-classifier", "modeClassifier"], ["policy-guard", "policyGuard"], ["feedback-capture", "feedbackCapture"]]) {
      expectOptions(`install claude-code --${name}`, { [option]: true });
      for (const flags of [`--no-${name}`, `--${name} --no-${name}`, `--no-${name} --${name}`]) {
        expectOptions(`install claude-code ${flags}`, { [option]: false });
      }
      for (const flag of [`--${name}`, `--no-${name}`]) {
        expect(refusal(`install codex ${flag}`)).toBe(`--${name} / --no-${name} is only supported for claude-code installs.`);
      }
    }
    expectOptions("install claude-code --claude-md --code-only", { claudeMd: true, codeOnly: true });
    expect(refusal("install codex --claude-md")).toBe("--claude-md is only supported for claude-code installs.");
  });

  test("--skills is read before every other flag", () => {
    const skills = (...value: string[]) => (parse("install codex --apply --skills", ...value) as { skills: string[] }).skills;
    expect(skills("a, b,,c")).toEqual(["a", "b", "c"]);
    expect(refusal("install codex --bogus --skills ,")).toBe("--skills requires at least one skill name.");
    for (const name of ["a/b", "a\\b", "..", "."]) {
      expect(refusal("install codex --bogus --skills", `ok,${name}`)).toBe(`--skills takes skill names, not paths (got "${name}").`);
    }
    expect(parse("install codex --home-dir --skills a /h")).toStrictEqual({
      command: "install", substrate: "codex", apply: false, workspace: false, skills: ["a"], options: { homeDir: "/h" },
    });
    expect(refusal("install codex --skills a --skills b")).not.toBe("accepted");
  });

  test("--public-safe needs --workspace and excludes private content", () => {
    expect(refusal("install codex --public-safe")).toBe("--public-safe requires --workspace.");
    expect(refusal("install codex --public-safe --workspace --skills a")).toBe("--public-safe cannot be combined with --skills: registry links carry the private home path.");
    expect(refusal("install claude-code --public-safe --workspace --claude-md")).toBe("--public-safe cannot be combined with --claude-md.");
    expectOptions("install codex --public-safe --workspace --substrate-home /t", { publicSafe: true, substrateHome: "/t" });
  });

  test("--workspace picks the workspace home unless --substrate-home is given", () => {
    const homes: Record<string, string> = {
      codex: ".codex/soma", "claude-code": ".claude/soma", grok: ".grok/soma", dsh: ".dsh", antigravity: ".agents",
    };
    for (const [substrate, home] of Object.entries(homes)) {
      const overlay = substrate === "antigravity" ? { workspace: true } : {};
      for (const verb of ["install", "uninstall", "reproject", "upgrade"]) {
        expectOptions(`${verb} ${substrate} --workspace`, { substrateHome: join(invocationCwd(), home), ...overlay });
        expectOptions(`${verb} ${substrate} --substrate-home /t --workspace`, { substrateHome: "/t", ...overlay });
        expect(parse(`${verb} ${substrate} --workspace`)).toMatchObject({ workspace: true });
        expect(parse(`${verb} ${substrate}`)).toMatchObject({ workspace: false, options: {} });
      }
    }
  });

  test("values of the other verbs", () => {
    for (const verb of ["reproject", "upgrade"]) {
      expect(parse(`${verb} dsh --code-only --home-dir /h`)).toStrictEqual({ command: verb, substrate: "dsh", workspace: false, options: { codeOnly: true, homeDir: "/h" } });
    }
    expect(parse("uninstall anthropic-cowork --substrate-home /t")).toStrictEqual({
      command: "uninstall", substrate: "anthropic-cowork", workspace: false, options: { substrateHome: "/t" },
    });
    expect(parse("reproject --all")).toStrictEqual({ command: "reproject-all", options: {} });
    expect(parse("reproject --all --code-only --soma-home /s")).toStrictEqual({ command: "reproject-all", options: { codeOnly: true, somaHome: "/s" } });
    expect(parse("export dsh")).toStrictEqual({ command: "export", substrate: "dsh", out: undefined, options: {} });
    expect(parse("export dsh --out a --out b --public-safe --home-dir /h")).toStrictEqual({
      command: "export", substrate: "dsh", out: "b", options: { publicSafe: true, homeDir: "/h" },
    });
  });
});

describe("project-skill and unproject-skill", () => {
  const VERBS = [["project-skill", "skillDir"], ["unproject-skill", "skill"]] as const;

  test("usage", () => {
    const usage = (verb: string, target: string) =>
      `Usage: soma ${verb} ${target} [--substrate <id[,id…]>] [--dry-run] [--apply] [--force] [--home-dir <dir>] [--soma-home <dir>] [--substrate-home <dir>]  (--substrate defaults to claude-code; ${SUBSTRATES}|anthropic-cowork)`;
    expect(PROJECT_SKILL_COMMAND_HELP).toEqual({ usage: usage("project-skill", "<skill-dir>") });
    expect(UNPROJECT_SKILL_COMMAND_HELP).toEqual({ usage: usage("unproject-skill", "<skill-dir|name>") });
    for (const rest of [[], [""], ["--apply", "dir"]]) {
      expect(refusal("project-skill", ...rest)).toBe(PROJECT_SKILL_COMMAND_HELP.usage);
      expect(refusal("unproject-skill", ...rest)).toBe(UNPROJECT_SKILL_COMMAND_HELP.usage);
    }
  });

  test("plan for claude-code unless told otherwise", () => {
    for (const [command, key] of VERBS) {
      expect(parse(`${command} dir`)).toStrictEqual({ command, [key]: "dir", substrates: ["claude-code"], apply: false, options: {} });
      expect(parse(`${command} dir --force --dry-run --apply --substrate dsh --substrate codex,grok --substrate-home /t`)).toStrictEqual({
        command, [key]: "dir", substrates: ["codex", "grok"], apply: true, options: { force: true, substrateHome: "/t" },
      });
      expect(parse(`${command} dir --apply --dry-run`)).toMatchObject({ apply: false });
      expect(refusal(command, "dir", "--substrate", " , ")).toBe("--substrate requires at least one substrate id.");
      expect(refusal(command, "dir", "--substrate", "codex,nope", "--bogus"))
        .toBe('--substrate must be one of codex, pi-dev, claude-code, cursor, grok, dsh, antigravity, anthropic-cowork (got "nope").');
    }
  });
});

describe("skill check", () => {
  const KINDS = SKILL_COMMAND_HELP.subcommands.check.split("kinds: ")[1].split(".")[0];

  test("usage", () => {
    expect(SKILL_COMMAND_HELP).toEqual({
      usage: "Usage: soma skill <check|project|unproject> ...  (soma skill <verb> --help for its flags)",
      subcommands: {
        check: `Usage: soma skill check <dir> [--dead-paths] [--only <kind>] [--json] [--home-dir <path>] [--baseline <file> [--check | --write-baseline]]\n  kinds: ${KINDS}. See docs/skill-contract.md.`,
      },
    });
    for (const args of ["skill", "skill bogus"]) expect(refusal(args)).toBe(SKILL_COMMAND_HELP.usage);
    expect(refusal("skill check --json")).toBe(SKILL_COMMAND_HELP.subcommands.check);
    expect(refusal("skill check a b")).toBe(`Unexpected skill check argument: b.\n${SKILL_COMMAND_HELP.subcommands.check}`);
  });

  test("values", () => {
    expect(parse("skill check --json dir")).toStrictEqual({
      command: "skill", action: "check", dir: "dir", options: { deadPaths: false, json: true, check: false, writeBaseline: false },
    });
    const kind = KINDS.split(", ")[0];
    expectOptions(`skill check dir --dead-paths --only ${kind} --home-dir /h --baseline b --write-baseline`, {
      deadPaths: true, only: kind, json: false, homeDir: "/h", baseline: "b", check: false, writeBaseline: true,
    });
    expect(refusal("skill check --only nope --bogus")).toBe(`Unknown kind for --only: nope. Kinds: ${KINDS}.`);
    expect(refusal("skill check -x --check")).toBe("--check and --write-baseline need --baseline <file>.");
    expect(refusal("skill check d --write-baseline")).toBe("--check and --write-baseline need --baseline <file>.");
    expect(refusal("skill check d --check --write-baseline --baseline b")).toBe("--check and --write-baseline cannot be combined.");
  });
});

describe("errata", () => {
  const HOME_USAGE = "[--soma-home <path>] [--home-dir <path>]";

  test("usage", () => {
    expect(ERRATA_COMMAND_HELP).toEqual({
      usage: "Usage: soma errata <list|drop|triage|landed|link-eval|close> [--soma-home <path>]",
      subcommands: {
        list: `Usage: soma errata list [--session <id>] [--all] [--json] ${HOME_USAGE}`,
        drop: `Usage: soma errata drop E<n> ${HOME_USAGE}`,
        triage: `Usage: soma errata triage ${HOME_USAGE}`,
        landed: `Usage: soma errata landed <proposal-ref>|--all [--json] ${HOME_USAGE}`,
        "link-eval": `Usage: soma errata link-eval E<n> --check <command> --rejected-fixture <path> --fixed-fixture <path> ${HOME_USAGE} (the check runs in the current directory with SOMA_ERRATA_FIXTURE set to a fixture's path)`,
        close: `Usage: soma errata close E<n> [--approve <token>] ${HOME_USAGE} (an Errata rejected after passing closes only when its linked check fails on the rejected fixture and passes on the fixed one; a linked check runs only with the approval token for that exact check)`,
      },
    });
    for (const args of ["errata", "errata bogus"]) expect(refusal(args)).toBe(ERRATA_COMMAND_HELP.usage);
    expect(refusal("errata triage --bogus")).toBe(`Unexpected Errata argument: --bogus.\n${ERRATA_COMMAND_HELP.subcommands.triage}`);
  });

  test("drop, link-eval and close take one Errata id; landed takes one reference or --all", () => {
    for (const verb of ["drop", "link-eval", "close"] as const) {
      expect(refusal(`errata ${verb}`)).toBe(ERRATA_COMMAND_HELP.subcommands[verb]);
      for (const id of ["E0", "e1", "1", "E1 E2"]) expect(refusal(`errata ${verb} ${id}`)).toStartWith("Unexpected Errata argument: ");
    }
    for (const args of ["errata landed", "errata landed ref --all", "errata landed --json"]) expect(refusal(args)).toBe(ERRATA_COMMAND_HELP.subcommands.landed);
    for (const id of ["../x", "-x", ""]) expect(refusal("errata landed", id)).toStartWith(`Unexpected Errata argument: ${id}.`);
    expect(parse("errata landed --soma-home /s a.b-c_1 --json")).toStrictEqual({ command: "errata", action: "landed", id: "a.b-c_1", options: { somaHome: "/s", json: true } });
    expect(parse("errata drop --home-dir /h E12")).toStrictEqual({ command: "errata", action: "drop", id: "E12", options: { homeDir: "/h" } });
  });

  test("list values", () => {
    expect(parse("errata list")).toStrictEqual({ command: "errata", action: "list", id: undefined, options: {} });
    expectOptions("errata list --session a --session b --all --all --json", { session: "b", all: true, json: true });
  });

  test("link-eval needs its three flags once each", () => {
    const usage = ERRATA_COMMAND_HELP.subcommands["link-eval"];
    expect(refusal("errata link-eval E1 --rejected-fixture r --check", " ")).toBe(`soma errata link-eval requires --check, --fixed-fixture.\n${usage}`);
    for (const flag of ["--check", "--rejected-fixture", "--fixed-fixture"]) {
      expect(refusal(`errata link-eval E1 ${flag} a ${flag} b`)).toBe(`${flag} may only be supplied once.\n${usage}`);
    }
    expectOptions("errata link-eval --check c E1 --rejected-fixture r --fixed-fixture f", { check: "c", rejectedFixture: "r", fixedFixture: "f" });
  });

  test("close takes one approval", () => {
    expectOptions("errata close E1 --approve t", { approve: "t" });
    expect(refusal("errata close E1 --approve t --approve u")).not.toBe("accepted");
  });
});

describe("router", () => {
  const FLAGS = {
    corpus: "[--projects-dir <dir>] [--sample <n>] [--seed <text>] [--out <path>] [--dry-run] [--json] [--home-dir <dir>] [--soma-home <dir>]",
    embed: "[--corpus <path>] [--host <url>] [--model <name>] [--json] [--soma-home <dir>]",
    train: "--labels <path> [--axis mode|effort] [--folds <n>] [--corpus <path>] [--host <url>] [--model <name>] [--out <path>] [--dry-run] [--json] [--soma-home <dir>]",
  };

  test("usage", () => {
    expect(ROUTER_COMMAND_HELP.usage).toBe("Usage: soma router <corpus|embed|train> ...");
    for (const args of ["router", "router bogus"]) expect(refusal(args)).toBe(ROUTER_COMMAND_HELP.usage);
    for (const action of ["corpus", "embed", "train"] as const) {
      const usage = ROUTER_COMMAND_HELP.subcommands[action];
      expect(usage.split("\n")[0]).toBe(`Usage: soma router ${action} ${FLAGS[action]}`);
      expect(refusal(`router ${action} --bogus`)).toBe(`Unknown option: --bogus\n${usage}`);
    }
    expect(refusal("router train --dry-run")).toBe(`--labels is required.\n${ROUTER_COMMAND_HELP.subcommands.train}`);
  });

  test("values", () => {
    for (const action of ["corpus", "embed"]) expect(parse(`router ${action}`)).toStrictEqual({ command: "router", action, options: {} });
    expectOptions("router corpus --projects-dir p --sample 0 --seed s --out o --dry-run --json", { projectsDir: "p", sample: 0, seed: "s", out: "o", dryRun: true, json: true });
    expectOptions("router embed --corpus c --host h --model m --json", { corpus: "c", host: "h", model: "m", json: true });
    expectOptions("router train --labels l --axis effort --folds 2 --corpus c --host h --model m --out o --dry-run", {
      labels: "l", axis: "effort", folds: 2, corpus: "c", host: "h", model: "m", out: "o", dryRun: true,
    });
    expectOptions("router corpus --sample 1e2", { sample: 100 });
    for (const value of ["-1", "1.5", "x"]) expect(refusal("router corpus --sample", value)).toBe("--sample must be a non-negative integer.");
    for (const value of ["-1", "0", "1", "2.5", "x"]) expect(refusal("router train --folds", value)).toBe("--folds must be an integer of at least 2.");
    expect(refusal("router train --axis both --bogus")).toBe("--axis must be mode or effort.");
  });
});

describe("mcp and status", () => {
  test("usage", () => {
    const serve = "Usage: soma mcp serve [--soma-home <dir>] [--home-dir <dir>] [--substrate <id>]";
    expect(MCP_COMMAND_HELP).toEqual({
      usage: serve,
      subcommands: { serve: `${serve}\n  Serve read-only Soma tools to an MCP client over stdio (docs/mcp-server.md).` },
    });
    for (const args of ["mcp", "mcp bogus"]) expect(refusal(args)).toBe(serve);
    expect(refusal("mcp serve --bogus")).toBe(`Unknown option: --bogus\n${serve}`);
    const status = "Usage: soma status [--home-dir <dir>] [--soma-home <dir>]";
    expect(STATUS_COMMAND_HELP).toEqual({ usage: status });
    expect(refusal("status --bogus")).toBe(`Unknown option: --bogus\n${status}`);
  });

  test("values", () => {
    expect(parse("mcp serve")).toStrictEqual({ command: "mcp", action: "serve", substrate: "custom" });
    expect(parse("mcp serve --soma-home /s --home-dir /h --substrate codex")).toStrictEqual({ command: "mcp", action: "serve", somaHome: "/s", homeDir: "/h", substrate: "codex" });
    expect(refusal("mcp serve --substrate", "private text"))
      .toBe("--substrate must be one of codex, pi-dev, claude-code, cursor, grok, dsh, antigravity, cortex, custom, or anthropic-cowork.");
    expect(parse("status")).toStrictEqual({ command: "status", options: {} });
    expect(parse("status --home-dir /h --soma-home /s")).toStrictEqual({ command: "status", options: { homeDir: "/h", somaHome: "/s" } });
  });
});

/** Each verb of VALUE_FLAGS with its table and its usage text. */
const TABLES: Record<string, [FlagTable, string | undefined]> = {
  "adopt claude": [ONBOARDING_FLAGS.adopt, ONBOARDING_COMMAND_HELP.adopt.usage],
  doctor: [ONBOARDING_FLAGS.doctor, ONBOARDING_COMMAND_HELP.doctor.usage],
  "errata list": [ERRATA_FLAGS.list, ERRATA_COMMAND_HELP.subcommands.list],
  "errata drop E1": [ERRATA_FLAGS.drop, ERRATA_COMMAND_HELP.subcommands.drop],
  "errata triage": [ERRATA_FLAGS.triage, ERRATA_COMMAND_HELP.subcommands.triage],
  "errata landed --all": [ERRATA_FLAGS.landed, ERRATA_COMMAND_HELP.subcommands.landed],
  "errata link-eval E1": [ERRATA_FLAGS["link-eval"], ERRATA_COMMAND_HELP.subcommands["link-eval"]],
  "errata close E1": [ERRATA_FLAGS.close, ERRATA_COMMAND_HELP.subcommands.close],
  "export codex": [SUBSTRATE_LIFECYCLE_FLAGS.export, SUBSTRATE_LIFECYCLE_COMMAND_HELP.export.usage],
  init: [ONBOARDING_FLAGS.init, ONBOARDING_COMMAND_HELP.init.usage],
  "install codex": [SUBSTRATE_LIFECYCLE_FLAGS.install, SUBSTRATE_LIFECYCLE_COMMAND_HELP.install.usage],
  "mcp serve": [MCP_SERVE_FLAGS, MCP_COMMAND_HELP.usage],
  "migrate claude-skills": [MIGRATE_CLAUDE_SKILLS_FLAGS, MIGRATE_COMMAND_HELP.usage],
  "project-skill dir": [SKILL_PROJECTION_FLAGS, PROJECT_SKILL_COMMAND_HELP.usage],
  "reproject codex": [SUBSTRATE_LIFECYCLE_FLAGS.reproject, SUBSTRATE_LIFECYCLE_COMMAND_HELP.reproject.usage],
  "reproject --all": [SUBSTRATE_LIFECYCLE_FLAGS["reproject --all"], SUBSTRATE_LIFECYCLE_COMMAND_HELP.reproject.subcommands?.["--all"]],
  "router corpus": [ROUTER_FLAGS.corpus, ROUTER_COMMAND_HELP.subcommands.corpus],
  "router embed": [ROUTER_FLAGS.embed, ROUTER_COMMAND_HELP.subcommands.embed],
  "router train": [ROUTER_FLAGS.train, ROUTER_COMMAND_HELP.subcommands.train],
  "skill check dir": [SKILL_CHECK_FLAGS, SKILL_COMMAND_HELP.subcommands.check],
  status: [HOME_FLAGS, STATUS_COMMAND_HELP.usage],
  "uninstall codex": [SUBSTRATE_LIFECYCLE_FLAGS.uninstall, SUBSTRATE_LIFECYCLE_COMMAND_HELP.uninstall.usage],
  "unproject-skill dir": [SKILL_PROJECTION_FLAGS, UNPROJECT_SKILL_COMMAND_HELP.usage],
  "upgrade codex": [SUBSTRATE_LIFECYCLE_FLAGS.upgrade, SUBSTRATE_LIFECYCLE_COMMAND_HELP.upgrade.usage],
};

/** Accepted for old callers, and left out of the usage on purpose. */
const UNLISTED: Record<string, string[]> = {
  init: ["--yes"],
  "install codex": ["--feedback-capture", "--mode-classifier", "--policy-guard"],
};

test("usage names every flag its verb reads, except the kept old spellings", () => {
  expect(Object.keys(TABLES).sort()).toEqual(Object.keys(VALUE_FLAGS).sort());
  for (const [verb, [table, usage = ""]] of Object.entries(TABLES)) {
    // Split into words, so --policy-guard is not found inside --no-policy-guard.
    const named = new Set(usage.split("\n")[0].match(/--[a-z-]+/g));
    expect([verb, Object.keys(table).filter((flag) => !named.has(flag)).sort()]).toEqual([verb, Object.hasOwn(UNLISTED, verb) ? UNLISTED[verb] : []]);
    const valued = Object.entries(table).filter(([, spec]) => spec.value !== undefined).map(([flag]) => flag);
    expect([verb, valued.sort()]).toEqual([verb, [...VALUE_FLAGS[verb]].sort()]);
  }
});
