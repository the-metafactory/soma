import { describe, expect, test } from "bun:test";
import { FEEDBACK_COMMAND_HELP, parseFeedbackArgs } from "../src/cli/feedback";
import { JUDGE_COMMAND_HELP, parseJudgeArgs } from "../src/cli/judge";
import { LIFECYCLE_COMMAND_HELP, parseLifecycleArgs } from "../src/cli/lifecycle";
import { PRECOMPACT_COMMAND_HELP, parsePreCompactArgs } from "../src/cli/precompact";
import { REPLICATE_COMMAND_HELP, parseReplicateArgs } from "../src/cli/replicate";
import { RESULT_COMMAND_HELP, parseResultArgs } from "../src/cli/result";
import { SNAPSHOT_COMMAND_HELP, parseHistoryArgs, parseRollbackArgs, parseSnapshotCommandArgs } from "../src/cli/snapshots";
import { STATS_COMMAND_HELP, TELEMETRY_COMMAND_HELP, parseTelemetryArgs } from "../src/cli/telemetry";
import { WRITEBACK_COMMAND_HELP, parseWritebackArgs } from "../src/cli/writeback";

type Parse = (args: string[]) => unknown;

const PARSERS: Record<string, Parse> = {
  feedback: parseFeedbackArgs,
  history: parseHistoryArgs,
  judge: parseJudgeArgs,
  lifecycle: parseLifecycleArgs,
  precompact: parsePreCompactArgs,
  replicate: parseReplicateArgs,
  result: parseResultArgs,
  rollback: parseRollbackArgs,
  snapshot: parseSnapshotCommandArgs,
  stats: parseTelemetryArgs,
  telemetry: parseTelemetryArgs,
  writeback: parseWritebackArgs,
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

const HOMES = ["--home-dir", "--soma-home"];
const JUDGE_STATS = [...HOMES, "--caller", "--since"];
const SESSION = [...HOMES, "--substrate", "--session-id", "--cwd"];
const LIFECYCLE = [...SESSION, "--git-branch", "--work-registry-lock-timeout-ms", "--transcript", "--subagent-id", "--subagent-type"];

/** Every verb with the flags that take a value, written out so that a lost flag shows up here. */
const VALUE_FLAGS: Record<string, string[]> = {
  "feedback capture": [...HOMES, "--substrate", "--text", "--source", "--timestamp", "--session-id", "--transcript-path", "--actor"],
  history: [...HOMES, "--limit"],
  "judge stats": JUDGE_STATS,
  "judge registry": JUDGE_STATS,
  "judge label known": HOMES,
  "lifecycle session-start": LIFECYCLE,
  "lifecycle algorithm-updated": LIFECYCLE,
  "lifecycle algorithm-observed": LIFECYCLE,
  "lifecycle session-end": LIFECYCLE,
  "lifecycle session-digest": LIFECYCLE,
  "precompact capture": SESSION,
  "precompact resurface": SESSION,
  "replicate init": [...HOMES, "--remote", "--branch", "--enable", "--allow-private"],
  "replicate status": HOMES,
  "replicate plan": HOMES,
  "replicate pull": HOMES,
  "replicate push": HOMES,
  "replicate exchange": HOMES,
  "replicate resolve": [...HOMES, "--keep"],
  "result capture": [...HOMES, "--substrate", "--source", "--summary", "--artifact-path", "--skill", "--session-id", "--kind"],
  "result search": [...HOMES, "--query", "--limit"],
  "rollback abc": HOMES,
  snapshot: [...HOMES, "--name", "--trigger"],
  "snapshot history": [...HOMES, "--limit"],
  "snapshot rollback abc": HOMES,
  stats: HOMES,
  "telemetry list": [...HOMES, "--substrate", "--kind", "--limit"],
  "telemetry stats": HOMES,
  "writeback event": ["--soma-home", "--substrate", "--timestamp", "--kind", "--summary", "--metadata-env", "--artifact-path"],
  "writeback events": ["--soma-home", "--substrate", "--queue-file", "--checkpoint-file"],
};

test("a value that is absent, empty or itself a flag is refused on every verb", () => {
  for (const [verb, flags] of Object.entries(VALUE_FLAGS)) {
    for (const flag of flags) {
      for (const rest of [[], [""], ["--json"], ["--"]]) expect(refusal(verb, flag, ...rest)).toBe(`${flag} requires a value.`);
    }
  }
});

test("an unknown argument is refused, and the first fault wins", () => {
  for (const verb of Object.keys(VALUE_FLAGS)) {
    for (const argument of ["--bogus", "--soma-home=/s", "--", "-x"]) {
      expect(refusal(verb, argument, "--soma-home").split("\n")[0]).toBe(`Unknown option: ${argument}`);
    }
    expect(refusal(verb, "--soma-home", "--", "--bogus")).toBe("--soma-home requires a value.");
    if (verb === "replicate resolve") continue;
    for (const argument of ["stray", "", "toString"]) {
      expect(refusal(verb, argument).split("\n")[0]).toBe(`Unknown option: ${argument}`);
    }
  }
});

test("the last value of a repeated flag wins, and a value may begin with one dash", () => {
  expect(parse("snapshot --name a --name -b --soma-home /1 --soma-home /2")).toEqual({ command: "snapshot", options: { name: "-b", somaHome: "/2" } });
  expect(parse("precompact capture --cwd /1 --cwd -2")).toEqual({ command: "precompact", action: "capture", options: { cwd: "-2" } });
});

const SUBSTRATE_REFUSAL = "--substrate must be one of codex, pi-dev, claude-code, cursor, grok, dsh, antigravity, cortex, custom, or anthropic-cowork.";

test("--substrate names the known substrates and not the value", () => {
  for (const verb of ["feedback capture", "lifecycle session-end", "precompact capture", "result capture", "telemetry list", "writeback event", "writeback events"]) {
    expect(refusal(verb, "--substrate", "private text")).toBe(SUBSTRATE_REFUSAL);
  }
});

test("each limit keeps the numbers it accepts", () => {
  for (const verb of ["history", "result search", "telemetry list"]) {
    for (const value of ["0", "-1", "1.5", "x"]) expect(refusal(verb, "--limit", value)).toBe("--limit must be a positive integer.");
  }
  expect(parse("history --limit 1e2")).toMatchObject({ options: { limit: 100 } });
  expect(refusal("result search --query q --limit 1e2")).toBe("--limit must be a positive integer.");
  expect(refusal("result search --query q --limit 07")).toBe("--limit must be a positive integer.");
  expect(parse("telemetry list --limit 07")).toMatchObject({ options: { limit: 7 } });
  expect(refusal("telemetry list --limit 9007199254740993")).toBe("--limit must be a positive integer.");
});

describe("feedback", () => {
  test("usage", () => {
    const usage = "Usage: soma feedback capture (--text <text> | --stdin) [--store-excerpt|--no-excerpt] [--substrate <id>] [--source <source>] [--timestamp <iso>] [--session-id <id>] [--transcript-path <path>] [--actor <interactive|sdk|automated>] [--home-dir <dir>] [--soma-home <dir>]";
    expect(FEEDBACK_COMMAND_HELP).toEqual({ usage, subcommands: { capture: usage } });
    expect(refusal("feedback")).toBe(usage);
    expect(refusal("feedback capture --actor robot")).toBe(`Unknown --actor value: robot. Expected one of: interactive, sdk, automated.\n${usage}`);
  });

  test("takes --text or --stdin", () => {
    expect(refusal("feedback capture")).toBe("soma feedback capture is missing required option: --text or --stdin.");
    expect(refusal("feedback capture --text a --stdin")).toBe("soma feedback capture accepts either --text or --stdin, not both.");
    expect(parse("feedback capture --text a")).toMatchObject({ readTextFromStdin: false, options: { text: "a" } });
    expect(parse("feedback capture --stdin --actor sdk --transcript-path /t --timestamp now --session-id s --source x --substrate dsh"))
      .toMatchObject({ readTextFromStdin: true, options: { text: "", actor: "sdk", transcriptPath: "/t", timestamp: "now", sessionId: "s", source: "x", substrate: "dsh" } });
  });

  test("the last excerpt flag wins", () => {
    expect(parse("feedback capture --stdin --store-excerpt --no-excerpt")).toMatchObject({ options: { storeExcerpt: false } });
    expect(parse("feedback capture --stdin --no-excerpt --store-excerpt")).toMatchObject({ options: { storeExcerpt: true } });
  });
});

describe("judge", () => {
  test("usage", () => {
    expect(JUDGE_COMMAND_HELP).toEqual({
      usage: "Usage: soma judge <stats|registry|label> ...",
      subcommands: {
        stats: "Usage: soma judge stats [--caller <id>] [--since <YYYY-MM-DD>] [--json] [--home-dir <dir>] [--soma-home <dir>]",
        registry: "Usage: soma judge registry [--json]",
        label: "Usage: soma judge label <judgment-id> (--right | --wrong) [--json] [--home-dir <dir>] [--soma-home <dir>] (requires SOMA_PRINCIPAL)",
      },
    });
    for (const args of ["judge", "judge bogus"]) expect(refusal(args)).toBe(JUDGE_COMMAND_HELP.usage);
    for (const verb of ["stats", "registry", "label"] as const) {
      expect(refusal(`judge ${verb} ${verb === "label" ? "known " : ""}--bogus`)).toBe(`Unknown option: --bogus\n${JUDGE_COMMAND_HELP.subcommands[verb]}`);
    }
  });

  test("a label takes an id and one verdict", () => {
    for (const args of ["", " --right", " known", " known --json", " known --right --wrong", " known --right --right", " known --wrong --wrong", " known --right --wrong private"]) {
      expect(refusal(`judge label${args}`)).toBe(JUDGE_COMMAND_HELP.subcommands.label);
    }
    expect(refusal("judge label", "", "--right")).toBe(JUDGE_COMMAND_HELP.subcommands.label);
    expect(parse("judge label known --right")).toMatchObject({ action: "label", judgmentId: "known", verdict: "right" });
  });

  test("registry reads the stats flags and has no use for them", () => {
    expect(parse("judge registry --caller c --since 2026-01-01 --home-dir /h --soma-home /s --json")).toMatchObject({ action: "registry", options: { json: true } });
  });
});

describe("lifecycle and precompact", () => {
  test("usage", () => {
    const lifecycle = LIFECYCLE_COMMAND_HELP.usage;
    expect(lifecycle).toStartWith("Usage: soma lifecycle <session-start|algorithm-updated|algorithm-observed|session-end|session-digest> [--home-dir <dir>] [--soma-home <dir>] [--substrate <id>] [--session-id <id>] [--cwd <dir>] [--git-branch <branch>] [--work-registry-lock-timeout-ms <ms>] [--transcript <path>] [--subagent-id <id>] [--subagent-type <type>]\n  Only session-end and session-digest use --transcript, --subagent-id and --subagent-type.\n  --home-dir resolves");
    expect(LIFECYCLE_COMMAND_HELP.subcommands).toEqual({
      "session-start": lifecycle, "algorithm-updated": lifecycle, "algorithm-observed": lifecycle, "session-end": lifecycle, "session-digest": lifecycle,
    });
    for (const args of ["lifecycle", "lifecycle bogus"]) expect(refusal(args)).toBe(lifecycle);

    const precompact = "Usage: soma precompact <capture|resurface> [--home-dir <dir>] [--soma-home <dir>] [--substrate <id>] [--session-id <id>] [--cwd <dir>]";
    expect(PRECOMPACT_COMMAND_HELP).toEqual({ usage: precompact, subcommands: { capture: precompact, resurface: precompact } });
    for (const args of ["precompact", "precompact bogus"]) expect(refusal(args)).toBe(precompact);
  });

  test("lifecycle keeps what the installed hooks pass", () => {
    expect(parse("lifecycle session-end --soma-home /s --home-dir /h --substrate claude-code --work-registry-lock-timeout-ms 1000 --session-id i --cwd /w --transcript /t --subagent-id a --subagent-type b --git-branch g")).toEqual({
      command: "lifecycle",
      event: "session-end",
      options: {
        somaHome: "/s", homeDir: "/h", substrate: "claude-code", workRegistryLockTimeoutMs: 1000, sessionId: "i", cwd: "/w",
        transcriptPath: "/t", subagentId: "a", subagentType: "b", gitBranch: "g",
      },
    });
    for (const value of ["0", "-1", "1.5", "x", "9007199254740993"]) {
      expect(refusal("lifecycle session-end --work-registry-lock-timeout-ms", value)).toBe("--work-registry-lock-timeout-ms must be a positive integer");
    }
  });
});

describe("replicate", () => {
  const COMMON = "[--home-dir <dir>] [--soma-home <dir>] [--json]";

  test("usage", () => {
    expect(REPLICATE_COMMAND_HELP).toEqual({
      usage: `Usage: soma replicate <init|status|plan|pull|push|exchange|resolve> ${COMMON}`,
      subcommands: {
        init: `Usage: soma replicate init --remote <git-url> [--branch <name>] [--enable <scope>]... [--allow-private <scope>]... ${COMMON}`,
        status: `Usage: soma replicate status ${COMMON}`,
        plan: `Usage: soma replicate plan ${COMMON}`,
        pull: `Usage: soma replicate pull ${COMMON}`,
        push: `Usage: soma replicate push ${COMMON}`,
        exchange: `Usage: soma replicate exchange ${COMMON}`,
        resolve: `Usage: soma replicate resolve (<path>... | --all) --keep <local|remote> ${COMMON}`,
      },
    });
    for (const args of ["replicate", "replicate bogus"]) expect(refusal(args)).toBe(REPLICATE_COMMAND_HELP.usage);
    expect(refusal("replicate pull --bogus")).toBe(`Unknown option: --bogus\n${REPLICATE_COMMAND_HELP.subcommands.pull}`);
  });

  test("a flag of another verb is refused before its value is read", () => {
    for (const verb of ["init", "status", "plan", "pull", "push", "exchange", "resolve"]) {
      for (const flag of ["--remote", "--branch", "--enable", "--allow-private"]) {
        if (verb !== "init") expect(refusal(`replicate ${verb} ${flag}`)).toBe(`${flag} belongs to 'soma replicate init'.`);
      }
      for (const flag of ["--all", "--keep"]) {
        if (verb !== "resolve") expect(refusal(`replicate ${verb} ${flag}`)).toBe(`${flag} belongs to 'soma replicate resolve'.`);
      }
    }
  });

  test("init needs a remote and known scopes", () => {
    expect(refusal("replicate init --branch b")).toBe(REPLICATE_COMMAND_HELP.subcommands.init);
    for (const flag of ["--enable", "--allow-private"]) expect(refusal(`replicate init ${flag} nope`)).toBe(`${flag}: unknown replication scope nope.`);
    expect(refusal("replicate init --remote r --enable semantic --allow-private raw --json")).toBe("accepted");
  });

  test("resolve takes paths or --all, and a side to keep", () => {
    for (const args of ["", " a", " --keep local", " a --all --keep local"]) {
      expect(refusal(`replicate resolve${args}`)).toBe(REPLICATE_COMMAND_HELP.subcommands.resolve);
    }
    expect(refusal("replicate resolve a --keep both")).toBe("--keep takes local or remote.");
    for (const args of ["a b --keep local", "--all --keep remote", "toString --keep local"]) expect(refusal(`replicate resolve ${args}`)).toBe("accepted");
  });
});

describe("result", () => {
  test("usage", () => {
    expect(RESULT_COMMAND_HELP).toEqual({
      usage: "Usage: soma result <capture|search> ...",
      subcommands: {
        capture: "Usage: soma result capture --substrate <id> --source <source> --summary <text> [--artifact-path <path>]... [--skill <id>] [--session-id <id>] [--kind <kind>] [--home-dir <dir>] [--soma-home <dir>]",
        search: "Usage: soma result search --query <text> [--limit <n>] [--home-dir <dir>] [--soma-home <dir>]",
      },
    });
    for (const args of ["result", "result bogus"]) expect(refusal(args)).toBe(RESULT_COMMAND_HELP.usage);
  });

  test("capture names every missing flag and collects the artifact paths", () => {
    expect(refusal("result capture")).toBe("soma result capture is missing required option(s): --substrate, --source, --summary.");
    expect(refusal("result capture --source s")).toBe("soma result capture is missing required option(s): --substrate, --summary.");
    expect(refusal("result capture --kind nope")).toStartWith("Unsupported result kind 'nope'. Expected one of: ");
    const required = "result capture --substrate codex --source s --summary t";
    expect(parse(required)).toEqual({ command: "result", action: "capture", options: { substrate: "codex", source: "s", summary: "t" } });
    expect(parse(`${required} --artifact-path b --artifact-path a`)).toMatchObject({ options: { artifactPaths: ["b", "a"] } });
  });

  test("search needs a query", () => {
    expect(refusal("result search --limit 2")).toBe("soma result search is missing required option: --query.");
    expect(parse("result search --query q --limit 2")).toEqual({ command: "result", action: "search", options: { query: "q", limit: 2 } });
  });
});

describe("snapshot, history and rollback", () => {
  const HOME_USAGE = "[--home-dir <dir>] [--soma-home <dir>]";

  test("usage", () => {
    expect(SNAPSHOT_COMMAND_HELP).toEqual({
      snapshot: {
        usage: `Usage: soma snapshot [--name <name>] [--trigger <trigger>] ${HOME_USAGE} | soma snapshot <history|rollback> ...`,
        subcommands: { history: `Usage: soma snapshot history [--limit <n>] ${HOME_USAGE}`, rollback: `Usage: soma snapshot rollback <snapshot> ${HOME_USAGE}` },
      },
      history: { usage: `Usage: soma history [--limit <n>] ${HOME_USAGE}` },
      rollback: { usage: `Usage: soma rollback <snapshot> ${HOME_USAGE}` },
    });
  });

  test("a rollback names its snapshot first, and a refusal uses the spelling that was typed", () => {
    for (const rest of [[], [""], ["--soma-home", "/s", "abc"]]) {
      expect(refusal("rollback", ...rest)).toBe(SNAPSHOT_COMMAND_HELP.rollback.usage);
      expect(refusal("snapshot rollback", ...rest)).toBe(SNAPSHOT_COMMAND_HELP.snapshot.subcommands.rollback);
    }
    expect(parse("snapshot rollback abc --home-dir /h")).toEqual({ command: "rollback", options: { snapshot: "abc", homeDir: "/h" } });
  });
});

describe("telemetry and stats", () => {
  test("usage", () => {
    const flags = "[--json] [--home-dir <dir>] [--soma-home <dir>]";
    expect(TELEMETRY_COMMAND_HELP).toEqual({
      usage: "Usage: soma telemetry <list|stats> ...",
      subcommands: {
        list: `Usage: soma telemetry list [--limit <n>] [--substrate <id>] [--kind <event-kind>] ${flags}`,
        stats: `Usage: soma telemetry stats ${flags}`,
      },
    });
    expect(STATS_COMMAND_HELP).toEqual({ usage: `Usage: soma stats ${flags}` });
    for (const args of ["telemetry", "telemetry bogus"]) expect(refusal(args)).toBe(TELEMETRY_COMMAND_HELP.usage);
  });

  test("values", () => {
    expect(parse("telemetry list --limit 3 --kind k --substrate dsh --json")).toMatchObject({ action: "list", options: { limit: 3, kind: "k", substrate: "dsh", json: true } });
    expect(parse("stats --json --soma-home /s")).toMatchObject({ command: "stats", action: "stats", options: { json: true, somaHome: "/s" } });
  });
});

describe("writeback", () => {
  test("usage", () => {
    expect(WRITEBACK_COMMAND_HELP).toEqual({
      usage: "Usage: soma writeback <event|events> --soma-home <dir> ...",
      subcommands: {
        event: "Usage: soma writeback event --soma-home <dir> --kind <kind> --summary <text> [--substrate <id>] [--timestamp <iso>] [--metadata-env <env>] [--artifact-path <path>]...",
        events: "Usage: soma writeback events --soma-home <dir> --queue-file <path> [--checkpoint-file <path>] [--substrate <id>]",
      },
    });
    for (const args of ["writeback", "writeback bogus"]) expect(refusal(args)).toBe(WRITEBACK_COMMAND_HELP.usage);
  });

  test("the first missing flag is named, in a fixed order", () => {
    const missing = (verb: string, flag: string) => `soma writeback ${verb} is missing required option: ${flag}.`;
    expect(refusal("writeback event --summary t")).toBe(missing("event", "--soma-home"));
    expect(refusal("writeback event --soma-home /s --summary t")).toBe(missing("event", "--kind"));
    expect(refusal("writeback event --soma-home /s --kind k")).toBe(missing("event", "--summary"));
    expect(refusal("writeback events --queue-file q")).toBe(missing("events", "--soma-home"));
    expect(refusal("writeback events --soma-home /s")).toBe(missing("events", "--queue-file"));
    expect(refusal("writeback events --home-dir /h")).toBe("Unknown option: --home-dir");
  });

  test("values", () => {
    expect(parse("writeback event --soma-home /s --kind k --summary t")).toEqual({
      command: "writeback", action: "event", options: { somaHome: "/s", event: { kind: "k", summary: "t" } },
    });
    expect(parse("writeback event --soma-home /s --kind k --summary t --metadata-env SOMA_TEST_UNSET_ENV --artifact-path b --artifact-path a --substrate codex --timestamp now")).toEqual({
      command: "writeback", action: "event",
      options: { somaHome: "/s", substrate: "codex", timestamp: "now", event: { kind: "k", summary: "t", metadata: {}, artifactPaths: ["b", "a"] } },
    });
    expect(parse("writeback events --soma-home /s --queue-file q --checkpoint-file c")).toEqual({
      command: "writeback", action: "events", options: { somaHome: "/s", queueFile: "q", checkpointFile: "c" },
    });
  });
});
