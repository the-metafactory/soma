import { expect, test } from "bun:test";
import { runSomaCli } from "../src/cli";
import { MEMORY_COMMAND_HELP, parseMemoryArgs } from "../src/cli/memory";

const HOMES = "[--home-dir <dir>] [--soma-home <dir>]";

/** Written out, not derived, so a change to how usage is built shows up here. The prose after the flags is left out. */
const USAGE: Record<keyof typeof MEMORY_COMMAND_HELP.subcommands, string> = {
  intend: `--trigger <phrase>... --body <text> --origin <principal|assistant> (--project <key> | --global) [--expires <YYYY-MM-DD>] ${HOMES}. Interactive`,
  intentions: `[--all] ${HOMES}. Lists`,
  "cancel-intention": `<id> [--session <id>] ${HOMES}. Appends`,
  "fire-intentions": `[--session <id>] [--cwd <dir>] ${HOMES} < prompt. Reads`,
  search: `[query] [--query <text>] [--limit <n>] [--include-state] ${HOMES}`,
  recall: `<query> [--query <text>] [--limit <n>] [--include-legacy] ${HOMES}. Note-aware`,
  promote: `--from-run <run-id> --store <learning|knowledge|relationship|work> --title <text> --principal-authority --lesson <text> --applies-when <text> --evidence <pointer>... [--substrate <s>] ${HOMES}. --principal-authority is required`,
  write: `--trigger <principal-correction|import> --body <text> (create: --id <slug> --type <semantic|procedural> [--force|--upsert]) (--merge <id> | --supersede <id>) [--principal-authority] [--project <key>] [--source-of-truth <ref>] [--links a,b] [--recall-trigger <text>] [--review <text>] [--provenance <import|tool:name>] [--substrate <s>] ${HOMES}. Trust`,
  verify: `<id> [--id <id>] [--principal-authority] [--substrate <s>] ${HOMES}. Verifying`,
  used: `<id> [--id <id>] [--substrate <s>] ${HOMES}. #427`,
  reindex: `${HOMES}. Rebuild`,
  "project-index": `--cwd <dir> ${HOMES}. Print`,
  reproject: `[--substrate <s>] ${HOMES} [--substrate-home <dir>]. The SessionStart-style`,
  digest: `--session <id> --body <text> [--substrate <s>] ${HOMES}. Write`,
  action: `--slug <slug> --planned-action <text> --approval <proposed|approved|rejected|auto> [--outcome <text>] [--session <id>] [--substrate <s>] ${HOMES}. Log`,
  consolidate: `[--dry-run] [--gc-state] [--substrate <s>] ${HOMES}. Deterministic`,
  audit: `[--replication-stale-hours <n>] ${HOMES}. Deterministic`,
  report: `[--out <path>] ${HOMES}. Writes`,
  backfill: `[--from <dir>] [--type <semantic|procedural>] [--project <key>] [--dry-run] [--substrate <s>] ${HOMES}. Bulk-import`,
  quarantine: `list [--limit <n>] ${HOMES} | approve <id> --principal-authority [--body <text>] [--id <new-id>] [--substrate <s>] ${HOMES} | archive <id> [--substrate <s>] ${HOMES}. Triage`,
};

test("memory usage text", () => {
  for (const [verb, usage] of Object.entries(USAGE)) {
    expect(MEMORY_COMMAND_HELP.subcommands[verb as keyof typeof USAGE]).toStartWith(`Usage: soma memory ${verb} ${usage}`);
  }
  expect(Object.keys(USAGE)).toEqual(Object.keys(MEMORY_COMMAND_HELP.subcommands));
  expect(MEMORY_COMMAND_HELP.usage).toBe(`Usage: soma memory <${Object.keys(USAGE).join("|")}> ...`);
});

const HOME_ARGS = ["--home-dir", "/h", "--soma-home", "/s"];
const HOME_OPTIONS = { homeDir: "/h", somaHome: "/s" };
const SUBSTRATE_ARGS = [...HOME_ARGS, "--substrate", "codex"];
const SUBSTRATE_OPTIONS = { ...HOME_OPTIONS, substrate: "codex" };

/** Each verb with every flag it takes, and the options they become. */
const COMPLETE: { verb: string[]; flags: string[]; options: Record<string, unknown> }[] = [
  {
    verb: ["intend"],
    flags: ["--trigger", "a", "--trigger", "b", "--body", "x", "--origin", "principal", "--project", "p", "--global", "--expires", "2027-01-02", ...HOME_ARGS],
    options: { triggers: ["a", "b"], body: "x", origin: "principal", project: "p", global: true, expires: "2027-01-02", ...HOME_OPTIONS },
  },
  { verb: ["intentions"], flags: ["--all", ...HOME_ARGS], options: { all: true, ...HOME_OPTIONS } },
  { verb: ["cancel-intention", "i"], flags: ["--session", "s", ...HOME_ARGS], options: { id: "i", sessionId: "s", ...HOME_OPTIONS } },
  { verb: ["fire-intentions"], flags: ["--session", "s", "--cwd", "/c", ...HOME_ARGS], options: { sessionId: "s", cwd: "/c", ...HOME_OPTIONS } },
  { verb: ["search"], flags: ["--query", "q", "--limit", "5", "--include-state", ...HOME_ARGS], options: { query: "q", limit: 5, includeState: true, ...HOME_OPTIONS } },
  { verb: ["recall"], flags: ["--query", "q", "--limit", "5", "--include-legacy", ...HOME_ARGS], options: { query: "q", limit: 5, includeLegacy: true, ...HOME_OPTIONS } },
  {
    verb: ["promote"],
    flags: ["--from-run", "r", "--store", "work", "--title", "t", "--lesson", "l", "--applies-when", "w", "--evidence", "a", "--evidence", "b", "--principal-authority", ...SUBSTRATE_ARGS],
    options: { fromRun: "r", store: "work", title: "t", lesson: "l", appliesWhen: "w", evidence: ["a", "b"], principalAuthority: true, ...SUBSTRATE_OPTIONS },
  },
  {
    verb: ["write"],
    flags: [
      "--trigger", "import", "--body", "x", "--id", "i", "--type", "semantic", "--force", "--principal-authority", "--project", "p", "--source-of-truth", "r",
      "--links", " a, ,b,", "--recall-trigger", "t", "--review", "v", "--provenance", "tool:x", ...SUBSTRATE_ARGS,
    ],
    options: {
      mode: "create", trigger: "import", body: "x", id: "i", type: "semantic", force: true, upsert: false, principalAuthority: true, project: "p", sourceOfTruth: "r",
      links: ["a", "b"], hook: "t", review: "v", provenance: "tool:x", ...SUBSTRATE_OPTIONS,
    },
  },
  { verb: ["verify"], flags: ["--id", "i", "--principal-authority", ...SUBSTRATE_ARGS], options: { id: "i", principalAuthority: true, ...SUBSTRATE_OPTIONS } },
  { verb: ["used"], flags: ["--id", "i", ...SUBSTRATE_ARGS], options: { id: "i", ...SUBSTRATE_OPTIONS } },
  { verb: ["reindex"], flags: HOME_ARGS, options: HOME_OPTIONS },
  { verb: ["project-index"], flags: ["--cwd", "/d", ...HOME_ARGS], options: { cwd: "/d", ...HOME_OPTIONS } },
  { verb: ["reproject"], flags: ["--substrate-home", "/x", ...SUBSTRATE_ARGS], options: { substrateHome: "/x", ...SUBSTRATE_OPTIONS } },
  { verb: ["digest"], flags: ["--session", "s", "--body", "x", ...SUBSTRATE_ARGS], options: { sessionId: "s", body: "x", ...SUBSTRATE_OPTIONS } },
  {
    verb: ["action"],
    flags: ["--slug", "s", "--planned-action", "p", "--approval", "auto", "--outcome", "o", "--session", "i", ...SUBSTRATE_ARGS],
    options: { slug: "s", plannedAction: "p", approval: "auto", outcome: "o", sessionId: "i", ...SUBSTRATE_OPTIONS },
  },
  { verb: ["consolidate"], flags: ["--dry-run", "--gc-state", ...SUBSTRATE_ARGS], options: { dryRun: true, gcState: true, ...SUBSTRATE_OPTIONS } },
  { verb: ["audit"], flags: ["--replication-stale-hours", "6", ...HOME_ARGS], options: { replicationStaleHours: 6, ...HOME_OPTIONS } },
  { verb: ["report"], flags: ["--out", "o.html", ...HOME_ARGS], options: { out: "o.html", ...HOME_OPTIONS } },
  {
    verb: ["backfill"],
    flags: ["--from", "/f", "--type", "procedural", "--project", "p", "--dry-run", ...SUBSTRATE_ARGS],
    options: { from: "/f", type: "procedural", project: "p", dryRun: true, ...SUBSTRATE_OPTIONS },
  },
  { verb: ["quarantine", "list"], flags: ["--limit", "5", ...HOME_ARGS], options: { quarantineAction: "list", options: { limit: 5, ...HOME_OPTIONS } } },
  {
    verb: ["quarantine", "approve", "i"],
    flags: ["--principal-authority", "--body", "x", "--id", "n", ...SUBSTRATE_ARGS],
    options: { quarantineAction: "approve", options: { id: "i", principalAuthority: true, body: "x", newId: "n", ...SUBSTRATE_OPTIONS } },
  },
  { verb: ["quarantine", "archive", "i"], flags: SUBSTRATE_ARGS, options: { quarantineAction: "archive", options: { id: "i", ...SUBSTRATE_OPTIONS } } },
];

/** Each refusal is a plain Error, so the CLI exits 1. */
function refusal(args: string[]): string {
  try {
    parseMemoryArgs(["memory", ...args]);
  } catch (error) {
    expect(error).not.toHaveProperty("exitCode");
    return error instanceof Error ? error.message : String(error);
  }
  throw new Error(`not refused: ${args.join(" ")}`);
}

const SECRET = "--private wording";
const USAGE_VERBS = ["intend", "intentions", "cancel-intention", "fire-intentions", "audit", "report", "backfill"] as const;

for (const { verb, flags, options } of COMPLETE) {
  const name = verb.join(" ");
  const valueFlags = [...new Set(flags.filter((flag, index) => flag.startsWith("--") && flags[index + 1] !== undefined && !flags[index + 1].startsWith("--")))];

  test(`memory ${name} reads every flag it takes`, () => {
    expect(parseMemoryArgs(["memory", ...verb, ...flags])).toEqual({ command: "memory", action: verb[0], options } as never);
  });

  test(`memory ${name} refuses a value that is absent, empty or itself a flag`, () => {
    for (const flag of valueFlags) {
      for (const rest of [[], [""], ["--bogus"], ["--soma-home", "/s"], ["--"]]) {
        expect(refusal([...verb, flag, ...rest])).toBe(`${flag} requires a value.`);
      }
    }
  });

  test(`memory ${name} takes a value that starts with one dash, and the last of a repeated flag`, () => {
    expect(parseMemoryArgs(["memory", ...verb, ...flags, "--soma-home", "-", "--soma-home", "-x"])).toMatchObject({
      options: verb[0] === "quarantine" ? { options: { somaHome: "-x" } } : { somaHome: "-x" },
    });
  });

  test(`memory ${name} refuses an unknown argument`, () => {
    const usageVerb = USAGE_VERBS.find((known) => known === verb[0]);
    for (const argument of [SECRET, "--soma-home=/s", "--", "-h"]) {
      const quarantine = verb[0] === "quarantine" ? ` for soma memory ${name.replace(/ i$/, "")}` : "";
      expect(refusal([...verb, argument, "--home-dir"])).toBe(
        usageVerb ? MEMORY_COMMAND_HELP.subcommands[usageVerb] : `Unknown option${quarantine}: ${argument}`,
      );
    }
  });
}

test("the verbs that answer with their usage never quote a stray argument", () => {
  for (const verb of USAGE_VERBS) {
    const args = verb === "cancel-intention" ? [verb, "i", "private wording"] : [verb, "private wording"];
    expect(refusal(args)).toBe(MEMORY_COMMAND_HELP.subcommands[verb]);
  }
});

test("a refused value is not quoted", () => {
  for (const [args, message] of [
    [["intend", "--origin", "secret"], "--origin must be principal or assistant."],
    [["search", "--limit", "secret"], "--limit must be a positive integer."],
    [["quarantine", "list", "--limit", "1.5"], "--limit must be a positive integer."],
    [["audit", "--replication-stale-hours", "0"], "--replication-stale-hours must be a positive integer."],
    [["action", "--approval", "secret"], "--approval must be one of proposed, approved, rejected, auto."],
    [["promote", "--store", "secret"], "--store must be one of learning, knowledge, relationship, work."],
    [["write", "--trigger", "secret"], "--trigger must be principal-correction or import (consolidation is SDK-only)."],
    [["write", "--trigger", "consolidation"], "--trigger consolidation is an internal (M6) SDK path, not available on the public CLI."],
    [["write", "--type", "secret"], "--type must be semantic or procedural (episodic writes go through digest/action, M5)."],
    [["backfill", "--type", "secret"], MEMORY_COMMAND_HELP.subcommands.backfill],
  ] as const) {
    expect(refusal([...args])).toBe(message);
  }
  expect(refusal(["used", "i", "--substrate", "secret"])).toStartWith("--substrate must be one of ");
  expect(refusal(["write", "--trust", "principal"])).toStartWith("soma memory write has no --trust flag");
});

test("missing flags are reported together", () => {
  expect(refusal(["digest"])).toBe("soma memory digest is missing required option(s): --session, --body.");
  expect(refusal(["action"])).toBe("soma memory action is missing required option(s): --slug, --planned-action, --approval.");
  expect(refusal(["promote"])).toBe("soma memory promote is missing required option(s): --from-run, --store, --title.");
  expect(refusal(["write", "--trigger", "import", "--body", "x"])).toBe("soma memory create is missing required option(s): --id, --type.");
  expect(refusal(["write", "--trigger", "import", "--body", "x", "--supersede", "t"])).toBe("soma memory supersede is missing required option(s): --id, --type.");
  expect(refusal(["intend", "--trigger", "t", "--body", "x"])).toBe(MEMORY_COMMAND_HELP.subcommands.intend);
});

test("the verbs with one positional argument refuse a second", () => {
  for (const [args, message] of [
    [["search", "a", "b"], "soma memory search accepts only one positional query; unexpected argument: b"],
    [["recall", "", "b"], "soma memory recall accepts only one positional query; unexpected argument: b"],
    [["verify", "a", "b"], "soma memory verify accepts only one positional id; unexpected argument: b"],
    [["used", "a", "b"], "soma memory used accepts only one positional id; unexpected argument: b"],
    [["quarantine", "archive", "a", "b"], "soma memory quarantine archive accepts only one note id; unexpected argument: b"],
    [["quarantine", "list", "a"], "Unknown option for soma memory quarantine list: a"],
    [["quarantine", "list", "--substrate", "codex"], "Unknown option for soma memory quarantine list: --substrate"],
  ] as const) {
    expect(refusal([...args])).toBe(message);
  }
  expect(parseMemoryArgs(["memory", "search", "a", "--query", "b"])).toEqual({ command: "memory", action: "search", options: { query: "b" } });
});

test("search and recall refuse their include flag as the value of another flag", () => {
  expect(refusal(["search", "--query", "--include-state", "q"])).toBe("--query requires a value.");
  expect(refusal(["recall", "q", "--limit", "--include-legacy", "5"])).toBe("--limit requires a value.");
});

test("--help is help right after the verb and an unknown option anywhere else", async () => {
  await expect(runSomaCli(["memory", "recall", "--help"])).resolves.toBe(MEMORY_COMMAND_HELP.subcommands.recall);
  expect(refusal(["recall", "q", "--help"])).toBe("Unknown option: --help");
});
