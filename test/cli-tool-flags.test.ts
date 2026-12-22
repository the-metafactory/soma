import { mkdtemp, readFile, rm, stat, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { runSomaCli } from "../src/cli";
import { TOOL_COMMAND_HELP } from "../src/cli/tools";
import { parseInferenceCliArgs } from "../src/cli/tools/inference";

const HOMES = "[--home-dir <dir>] [--soma-home <dir>]";

test("tool usage text", () => {
  /** Written out, not derived, so a change to how usage is built shows up here. */
  expect(TOOL_COMMAND_HELP).toEqual({
    inference: {
      usage: `Usage: soma inference [--level <fast|standard|smart>] [--mode <inference|advisor>] [--backend <auto|claude-code|anthropic-api>] [--allow-network] [--json] [--timeout <ms>] [--auto-state] ${HOMES} [prompt...]`,
    },
    learning: {
      usage: "Usage: soma learning <synthesize|capture-failure|harvest> ...",
      subcommands: {
        synthesize: `Usage: soma learning synthesize [--week|--month|--all] [--dry-run] ${HOMES}`,
        "capture-failure": `Usage: soma learning capture-failure <transcript-path> <rating> <summary> [detailed-context] [--allow-remote-inference] ${HOMES}`,
        harvest: `Usage: soma learning harvest [--recent <n>|--all|--session <id>] [--session-dir <dir>] [--dry-run] ${HOMES} (default: work registry; --session-dir: raw transcript JSONL)`,
      },
    },
    opinion: {
      usage: "Usage: soma opinion <add|evidence|list|show> ...",
      subcommands: {
        add: `Usage: soma opinion add <statement> [--category <communication|technical|relationship|work_style>] ${HOMES}`,
        evidence: `Usage: soma opinion evidence <statement> (--supporting|--counter|--confirmation|--contradiction) <description> ${HOMES}`,
        list: `Usage: soma opinion list ${HOMES}`,
        show: `Usage: soma opinion show <statement> ${HOMES}`,
      },
    },
    metrics: { usage: `Usage: soma metrics [--shell] [--single <key>] ${HOMES}` },
    session: { usage: "Usage: soma session <create|decision|work|blocker|next|handoff|resume|list|complete> ..." },
    relationship: {
      usage: `Usage: soma relationship reflect [--opinions-only|--milestones-only] [--dry-run] ${HOMES}`,
      subcommands: { reflect: `Usage: soma relationship reflect [--opinions-only|--milestones-only] [--dry-run] ${HOMES}` },
    },
    wisdom: {
      usage: "Usage: soma wisdom <classify|list|update|synthesize|health> ...",
      subcommands: {
        classify: `Usage: soma wisdom classify <text> ${HOMES}`,
        list: `Usage: soma wisdom list ${HOMES}`,
        update: `Usage: soma wisdom update --domain <domain> --type <principle|contextual-rule|prediction|anti-pattern|evolution> --observation <text> ${HOMES}`,
        synthesize: `Usage: soma wisdom synthesize [--dry-run] [--threshold <0..1>] ${HOMES}`,
        health: `Usage: soma wisdom health [--dry-run] [--threshold <0..1>] ${HOMES}`,
      },
    },
  });
});

/** Each refusal is a plain Error, so the CLI exits 1. */
async function refusal(args: string[]): Promise<string> {
  try {
    await runSomaCli(args);
  } catch (error) {
    expect(error).not.toHaveProperty("exitCode");
    return error instanceof Error ? error.message : String(error);
  }
  return "accepted";
}

const HOME_READERS = [
  ["learning", "synthesize", "--dry-run"], ["learning", "harvest", "--dry-run"], ["learning", "capture-failure", "t", "1", "s"],
  ["opinion", "add", "S"], ["opinion", "evidence", "S", "--counter", "d"], ["opinion", "list"], ["opinion", "show", "S"],
  ["metrics"], ["session", "create", "p"], ["session", "list"], ["relationship", "reflect", "--dry-run"],
  ["wisdom", "classify", "t"], ["wisdom", "list"], ["wisdom", "update"], ["wisdom", "synthesize", "--dry-run"],
];

test("a home flag whose value is absent, empty or itself a flag is refused", async () => {
  for (const reader of HOME_READERS) {
    for (const flag of ["--home-dir", "--soma-home"]) {
      for (const rest of [[], [""], ["--json"], ["--home-dir", "/nonexistent"]]) {
        expect(await refusal([...reader, flag, ...rest])).toBe(`${flag} requires a value.`);
      }
    }
  }
});

test("a value flag whose value is absent, empty or itself a flag is refused", async () => {
  const readers: [string[], string[]][] = [
    [["learning", "harvest"], ["--recent", "--session", "--session-dir"]],
    [["opinion", "add", "S"], ["--category"]],
    [["opinion", "evidence", "S"], ["--supporting", "--counter", "--confirmation", "--contradiction"]],
    [["metrics"], ["--single"]],
    [["wisdom", "synthesize"], ["--threshold"]],
    [["wisdom", "health"], ["--threshold"]],
    [["wisdom", "update"], ["--domain", "--type"]],
  ];
  for (const [reader, flags] of readers) {
    for (const flag of flags) {
      for (const rest of [[], [""], ["--other"]]) {
        expect(await refusal([...reader, "--home-dir", "/nonexistent", flag, ...rest])).toBe(`${flag} requires a value.`);
      }
    }
  }
  for (const rest of [[], ["--domain"], ["--home-dir", "/nonexistent"]]) {
    expect(await refusal(["wisdom", "update", "--observation", ...rest])).toBe("--observation requires a value.");
  }
});

test("a value flag is checked wherever it stands", async () => {
  const homes = ["--home-dir", "/nonexistent"];
  const missing: [string[], string][] = [
    // A home flag is not the value, and the word after it is not either.
    [["learning", "harvest", "--recent", ...homes, "5"], "--recent"],
    [["learning", "harvest", "--session", ...homes, "id"], "--session"],
    [["learning", "harvest", "--session-dir", ...homes, "dir"], "--session-dir"],
    [["opinion", "add", "S", "--category", ...homes, "technical"], "--category"],
    [["opinion", "evidence", "S", "--counter", ...homes, "private text"], "--counter"],
    [["metrics", "--single", ...homes, "events"], "--single"],
    [["wisdom", "health", "--threshold", ...homes, "0.5"], "--threshold"],
    // Also when another occurrence or another flag already has a value.
    [["learning", "harvest", "--recent", "nope", "--session", ...homes], "--session"],
    [["opinion", "add", "S", "--category", "technical", "--category", ...homes], "--category"],
    [["opinion", "evidence", "S", "--supporting", "d", "--counter", ...homes], "--counter"],
    [["wisdom", "synthesize", "--threshold", "0.5", "--threshold", ...homes], "--threshold"],
    [["wisdom", "update", ...homes, "--domain", "d", "--type", "principle", "--observation", ""], "--observation"],
    [["wisdom", "update", ...homes, "--domain", "d", "--type", "principle", "--observation", "", "private text"], "--observation"],
  ];
  for (const [args, flag] of missing) expect(await refusal(args)).toBe(`${flag} requires a value.`);
});

test("missing or unknown actions and arguments answer with their usage", async () => {
  const usages: [string[], string][] = [
    [["learning"], "Usage: soma learning <synthesize|capture-failure|harvest> ..."],
    [["learning", "--all", "harvest"], "Usage: soma learning <synthesize|capture-failure|harvest> ..."],
    [["learning", "capture-failure", "t", "--allow-remote-inference", "1"], "Usage: soma learning capture-failure <transcript-path> <rating> <summary> [detailed-context] [--allow-remote-inference]"],
    [["opinion", "private text"], "Usage: soma opinion <add|evidence|list|show> ..."],
    [["opinion", "add"], "Usage: soma opinion add <statement> [--category <communication|technical|relationship|work_style>]"],
    [["opinion", "evidence"], "Usage: soma opinion evidence <statement> --supporting|--counter|--confirmation|--contradiction <description>"],
    [["opinion", "evidence", "private text"], "Opinion evidence requires --supporting, --counter, --confirmation, or --contradiction."],
    [["opinion", "show"], "Usage: soma opinion show <statement>"],
    [["session", "decision", "p"], "Usage: soma session <create|decision|work|blocker|next|handoff|resume|list|complete> ..."],
    [["relationship", "--dry-run", "reflect"], `Usage: soma relationship reflect [--opinions-only|--milestones-only] [--dry-run] ${HOMES}`],
    [["wisdom", "private text"], "Usage: soma wisdom <classify|list|update|synthesize|health> ..."],
    [["wisdom", "update", "--domain", "d"], "Usage: soma wisdom update --domain <domain> --type <principle|contextual-rule|prediction|anti-pattern|evolution> --observation <text>"],
  ];
  for (const [args, usage] of usages) expect(await refusal(args)).toBe(usage);
});

test("other refusals keep their own message, and the first fault wins", async () => {
  expect(await refusal(["learning", "harvest", "--recent", "-1"])).toBe("--recent must be a non-negative finite number.");
  expect(await refusal(["wisdom", "health", "--threshold", "2"])).toBe("--threshold must be a number between 0 and 1.");
  expect(await refusal(["wisdom", "update", "--domain", "d", "stray", "--type"])).toBe("Unknown wisdom update argument: stray");
  expect(await refusal(["wisdom", "update", "--domain", "d", "--type", "principle", "--observation", "one", "", "private text"])).toBe("Unknown wisdom update argument: ");
  expect(await refusal(["relationship", "reflect", "--opinions-only", "--milestones-only", "--home-dir"])).toBe("--opinions-only and --milestones-only cannot be combined.");
});

describe("tools accept", () => {
  let homeDir: string;
  let homes: string[];
  const run = (...args: string[]) => runSomaCli([...args, ...homes]);

  beforeEach(async () => {
    homeDir = await mkdtemp(join(tmpdir(), "soma-cli-tool-flags-"));
    homes = ["--home-dir", homeDir];
  });
  afterEach(() => rm(homeDir, { recursive: true, force: true }));

  test("home flags before the action, the last one given, and --soma-home over --home-dir", async () => {
    const somaHome = join(homeDir, "elsewhere");
    const added = await runSomaCli(["opinion", "--soma-home", "/nonexistent", "add", "--home-dir", "/nonexistent", "S", "--soma-home", somaHome]);
    expect(added).toBe("added opinion: S (relationship, 0.50)\n");
    expect(await runSomaCli(["opinion", "--soma-home", somaHome, "list"])).toBe("0.50 relationship S\n");
  });

  test("arguments a verb does not use", async () => {
    const extra = ["stray", "-x", "--bogus", "--shell", "--threshold"];
    expect(await run("opinion", "list", ...extra)).toBe("");
    expect(await run("wisdom", "list", ...extra)).toBe("");
    expect(await run("metrics", "stray", "--bogus")).toBe(await run("metrics"));
    expect(await run("learning", "harvest", ...extra)).toBe("soma learning harvest - 0 learning(s)\n");
    expect(await run("relationship", "reflect", ...extra, "--dry-run")).toEndWith("dry-run: no writes\n");
  });

  test("a statement or session text that looks like a flag", async () => {
    expect(await run("opinion", "add", "--category", "technical")).toBe("added opinion: --category (technical, 0.50)\n");
    expect(await run("session", "create", "p", "--shell", "goal")).toBe("created session: p\n");
    expect(await run("session", "decision", "p", "--single")).toBe("recorded decision: p\n");
    const resumed = await run("session", "resume", "p");
    for (const text of ["--shell", "goal", "--single"]) expect(resumed).toContain(text);
  });

  test("the first evidence flag in usage order, wherever it stands", async () => {
    await run("opinion", "add", "S");
    await run("opinion", "evidence", "S", "--contradiction", "a", "--supporting", "b");
    const shown = JSON.parse(await run("opinion", "show", "S")) as { evidence: { type: string; description: string }[] };
    expect(shown.evidence).toMatchObject([{ type: "supporting", description: "b" }]);
  });

  test("--month over --all, and a dry run that writes nothing", async () => {
    expect(await run("learning", "synthesize", "--all", "--month", "--week", "--dry-run")).toStartWith("soma learning synthesize - Monthly\n");
    await expect(stat(join(homeDir, ".soma"))).rejects.toThrow("ENOENT");
  });

  test("--allow-remote-inference anywhere among the capture-failure arguments", async () => {
    const transcript = join(homeDir, "t.jsonl");
    await writeFile(transcript, "", "utf8");
    // A high rating is skipped before any inference.
    expect(await run("learning", "capture-failure", "--allow-remote-inference", transcript, "9", "--bogus")).toBe("failure capture skipped\n");
  });

  test("--single over --shell", async () => {
    expect(await run("metrics", "--shell", "--single", "events")).toBe("0\n");
    expect(await refusal(["metrics", "--single", "nope", ...homes])).toBe("Unknown metric: nope");
  });

  test("an observation of many words, also around a home flag, and the last of each repeated flag", async () => {
    const output = await runSomaCli([
      "wisdom", "update", "--observation", "dropped", "--domain", "first", "--domain", "second", "--type", "principle",
      "--observation", "one", "two", "--home-dir", homeDir, "three",
    ]);
    expect(output).toStartWith("created wisdom frame: second (1 observations)\n");
    const frame = await readFile(output.split("\n")[1], "utf8");
    expect(frame).toContain("one two three");
    expect(frame).not.toContain("dropped");
  });

  test("the last value of a repeated flag", async () => {
    expect(await run("opinion", "add", "S", "--category", "technical", "--category", "work_style")).toBe("added opinion: S (work_style, 0.50)\n");
    await run("opinion", "evidence", "S", "--counter", "a", "--counter", "b");
    expect(await run("opinion", "show", "S")).toContain('"description": "b"');
    expect(await run("metrics", "--single", "nope", "--single", "events")).toBe("0\n");
    expect(await refusal(["learning", "harvest", "--recent", "1", "--recent", "nope", ...homes])).toBe("--recent must be a non-negative finite number.");
    expect(await refusal(["wisdom", "health", "--threshold", "0.5", "--threshold", "2", ...homes])).toBe("--threshold must be a number between 0 and 1.");
  });

  test("--threshold and --dry-run", async () => {
    expect(await run("wisdom", "synthesize", "--threshold", "0.5", "--dry-run")).toBe("wisdom synthesize: 0 cross-frame principle(s), 0 frame(s)\n");
    expect(await run("wisdom", "health")).toContain("\nhealth: ");
  });
});

/** Parsing only: nothing here reaches a backend. */
describe("inference parsing", () => {
  test("every flag, with the prompt words around them", () => {
    expect(parseInferenceCliArgs([
      "one", "--level", "smart", "--mode", "advisor", "two", "--backend", "auto", "--allow-network", "--json", "--timeout", "5",
      "--auto-state", "--home-dir", "/h", "--soma-home", "/s", "-x", "--level", "fast",
    ])).toEqual({
      prompt: "one two -x", level: "fast", mode: "advisor", backendKind: "auto", allowNetwork: true, json: true, timeoutMs: 5,
      autoState: true, homeDir: "/h", somaHome: "/s",
    });
  });

  test("refusals, the first fault first", () => {
    const refused: [string[], string][] = [
      ...["--level", "--mode", "--timeout", "--home-dir", "--soma-home", "--backend"].flatMap((flag) =>
        [[], [""], ["--json"]].map((rest): [string[], string] => [["private text", flag, ...rest], `${flag} requires a value.`])),
      [["--level", "private text"], "--level must be one of fast, standard, or smart."],
      [["--mode", "private text"], "--mode must be one of inference or advisor."],
      [["--backend", "private text"], "--backend must be one of auto, claude-code, or anthropic-api."],
      ...["0", "-1", "1.5", "5s"].map((value): [string[], string] => [["--timeout", value], "--timeout must be a positive integer number of milliseconds."]),
      [["--level", "nope", "--bogus"], "--level must be one of fast, standard, or smart."],
      [["private text", "--bogus", "--level"], "Unknown option: --bogus"],
    ];
    for (const [args, message] of refused) expect(() => parseInferenceCliArgs(args)).toThrow(new Error(message));
  });
});
