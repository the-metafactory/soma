import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { join } from "node:path";
import { POLICY_COMMAND_HELP, POLICY_FLAGS, parsePolicyArgs } from "../src/cli/policy";

const ENV: Record<string, string> = {
  SOMA_TEST_EMPTY: "",
  SOMA_TEST_TEXT: "from the environment",
  SOMA_TEST_OBJECT: '{"command":"ls"}',
  SOMA_TEST_ARRAY: "[1]",
  SOMA_TEST_NULL: "null",
};

beforeEach(() => {
  Object.assign(process.env, ENV);
  delete process.env.SOMA_TEST_UNSET;
});
afterEach(() => {
  for (const name of Object.keys(ENV)) Reflect.deleteProperty(process.env, name);
});

const parse = (line: string, ...rest: string[]): unknown => parsePolicyArgs(["policy", ...line.split(" "), ...rest]);

function refusal(line: string, ...rest: string[]): string {
  try {
    parse(line, ...rest);
  } catch (error) {
    // Every refusal of this command exits 1.
    expect(error).not.toHaveProperty("exitCode");
    return error instanceof Error ? error.message : String(error);
  }
  return "accepted";
}

const HOMES = ["--home-dir", "--soma-home"];
const INBOUND = [...HOMES, "--substrate", "--path", "--source-uri", "--content", "--content-env", "--record"];

/** Every verb with the flags that take a value, written out so that a lost flag shows up here. */
const VALUE_FLAGS: Record<string, string[]> = {
  check: [
    ...HOMES, "--substrate", "--action", "--destination", "--source", "--content", "--content-env", "--record",
    "--protected-path", "--protected-path-name", "--private-root", "--targets-env",
  ],
  scan: INBOUND,
  promote: INBOUND,
  inspect: [
    ...HOMES, "--substrate", "--surface", "--prompt", "--prompt-env", "--tool-name", "--tool-input-env",
    "--permissions-cwd", "--permission-request-env", "--config-change-env", "--record",
  ],
  guard: [...HOMES, "--substrate", "--cwd", "--tool-name", "--tool-input-env", "--private-root", "--record"],
  probes: [...HOMES, "--repo"],
  permissions: HOMES,
  "permissions list": HOMES,
  "permissions check-behavior": HOMES,
  "grant push": [...HOMES, "--cwd", "--ttl", "--note"],
  revoke: [...HOMES, "--cwd"],
  "revoke push": [...HOMES, "--cwd"],
};

const USAGE = {
  check: "Usage: soma policy check --action <write|delete|modify> (--destination <path> | --targets-env <name>) [--content <text>|--content-env <name>] [--source <path>] [--protected-path <path> [--protected-path-name <name>]]... [--private-root <dir>]... [--substrate <id>] [--record <all|deny|none>] [--soma-home <dir>] [--home-dir <dir>] [--json]",
  scan: "Usage: soma policy scan [--path <path>] [--content <text>|--content-env <name>] [--source-uri <uri>] [--substrate <id>] [--record <all|deny|none>] [--soma-home <dir>] [--home-dir <dir>] [--json]. Needs --path, --content or --content-env.",
  promote: "Usage: soma policy promote --path <path> [--content <text>|--content-env <name>] [--source-uri <uri>] [--substrate <id>] [--record <all|deny|none>] [--soma-home <dir>] [--home-dir <dir>] [--json]",
  inspect: "Usage: soma policy inspect --surface <prompt|tool_call|permission_request|config_change|governance_event> [--prompt <text>|--prompt-env <name>] [--tool-name <name> --tool-input-env <name> [--permissions-cwd <dir>]] [--permission-request-env <name>] [--config-change-env <name>] [--substrate <id>] [--record <all|deny|none>] [--soma-home <dir>] [--home-dir <dir>] [--json]",
  guard: "Usage: soma policy guard --substrate <id> --tool-name <name> --tool-input-env <name> --cwd <dir> [--private-root <dir>]... [--record <all|deny|none>] [--soma-home <dir>] [--home-dir <dir>] [--json]",
  probes: "Usage: soma policy probes [--repo <forge>:<host>/<path>] [--soma-home <dir>] [--home-dir <dir>] [--json]",
  permissions: "Usage: soma policy permissions [list|check-behavior] [--soma-home <dir>] [--home-dir <dir>] [--json]",
  grant: "Usage: soma policy grant <push|push-trunk|merge|deploy|delete|send|spend|env-edit|principal-content|irreversible> [--cwd <dir>] [--ttl <minutes>m|<hours>h] [--note <text>] [--soma-home <dir>] [--home-dir <dir>] [--json]",
  revoke: "Usage: soma policy revoke [<action>] [--cwd <dir>] [--expired] [--soma-home <dir>] [--home-dir <dir>] [--json]",
};

/** Three verbs end their refusal of an unknown argument with their usage. */
const usageAfterUnknown = (verb: string): string => {
  const name = verb.split(" ")[0];
  return name === "permissions" || name === "grant" || name === "revoke" ? `\n${USAGE[name]}` : "";
};

test("usage", () => {
  expect(POLICY_COMMAND_HELP).toEqual({ usage: Object.values(USAGE).join("\n"), subcommands: USAGE });
  expect(refusal("")).toBe(POLICY_COMMAND_HELP.usage);
  expect(refusal("bogus --json")).toBe(POLICY_COMMAND_HELP.usage);
  expect(() => parsePolicyArgs(["policy"])).toThrow(POLICY_COMMAND_HELP.usage);
  expect(() => parsePolicyArgs(["other", "guard"])).toThrow(USAGE.check);
});

test("the usage of each verb names every flag in its table", () => {
  expect(Object.keys(POLICY_FLAGS).sort()).toEqual(Object.keys(USAGE).sort());
  for (const [verb, table] of Object.entries(POLICY_FLAGS)) {
    const named = new Set(POLICY_COMMAND_HELP.subcommands[verb as keyof typeof POLICY_FLAGS].match(/--[a-z-]+/gu));
    expect([verb, [...named].sort()]).toEqual([verb, Object.keys(table).sort()]);
  }
});

test("the tables hold the listed flags and no others", () => {
  for (const [line, valueFlags] of Object.entries(VALUE_FLAGS)) {
    const verb = line.split(" ")[0] as keyof typeof POLICY_FLAGS;
    const switches = verb === "revoke" ? ["--expired", "--json"] : ["--json"];
    expect([verb, Object.keys(POLICY_FLAGS[verb]).sort()]).toEqual([verb, [...valueFlags, ...switches].sort()]);
  }
});

test("a value that is absent, empty or itself a flag is refused on every verb", () => {
  for (const [verb, flags] of Object.entries(VALUE_FLAGS)) {
    for (const flag of flags) {
      for (const rest of [[], [""], ["--json"], ["--"]]) expect(refusal(verb, flag, ...rest)).toBe(`${flag} requires a value.`);
    }
  }
});

test("an unknown argument is refused, and the first fault wins", () => {
  for (const verb of Object.keys(VALUE_FLAGS)) {
    for (const argument of ["--bogus", "--soma-home=/s", "--", "-x", "stray", "", "toString"]) {
      expect(refusal(verb, "--json", argument, "--soma-home")).toBe(`Unknown option: ${argument}${usageAfterUnknown(verb)}`);
    }
    expect(refusal(verb, "--soma-home", "--", "--bogus")).toBe("--soma-home requires a value.");
  }
});

test("--substrate and --record name the known values and not the one given", () => {
  for (const verb of ["check", "scan", "promote", "inspect", "guard"]) {
    expect(refusal(verb, "--substrate", "private text")).toBe("--substrate must be one of codex, pi-dev, claude-code, cursor, grok, dsh, antigravity, cortex, custom, or anthropic-cowork.");
    expect(refusal(verb, "--record", "private text")).toBe("--record must be one of all, deny, or none.");
  }
});

describe("check", () => {
  test("reads each flag", () => {
    expect(parse("check --action delete --destination /d --source /s --content c --substrate dsh --record none --private-root /1 --private-root /2 --home-dir /h --soma-home /m --json")).toStrictEqual({
      command: "policy", action: "check", targetsEnv: undefined, json: true,
      options: { action: "delete", destinationPath: "/d", sourcePath: "/s", content: "c", substrate: "dsh", record: "none", privateRoots: ["/1", "/2"], homeDir: "/h", somaHome: "/m" },
    });
    expect(parse("check --action write --destination -d")).toStrictEqual({ command: "policy", action: "check", targetsEnv: undefined, json: false, options: { action: "write", destinationPath: "-d" } });
  });

  test("needs an action and a destination, unless --targets-env brings the destinations", () => {
    expect(refusal("check --json")).toBe("soma policy check is missing required option(s): --action, --destination.");
    expect(refusal("check --targets-env SOMA_TEST_UNSET")).toBe("soma policy check is missing required option(s): --action.");
    expect(refusal("check --action modify")).toBe("soma policy check is missing required option(s): --destination.");
    expect(refusal("check --action read")).toBe("--action must be one of write, delete, or modify.");
    expect(parse("check --action modify --targets-env SOMA_TEST_UNSET")).toStrictEqual({ command: "policy", action: "check", targetsEnv: "SOMA_TEST_UNSET", json: false, options: { action: "modify" } });
  });

  test("a protected path takes the name that follows it", () => {
    expect(parse("check --action write --destination /d --protected-path /a --protected-path /b --protected-path-name first --protected-path-name last")).toStrictEqual({
      command: "policy", action: "check", targetsEnv: undefined, json: false,
      options: { action: "write", destinationPath: "/d", protectedPaths: [{ path: "/a", description: "/a" }, { path: "/b", description: "last" }] },
    });
    expect(parse("check --action write --destination /d --protected-path /a --protected-path-name A --protected-path /b")).toMatchObject({
      options: { protectedPaths: [{ path: "/a", description: "A" }, { path: "/b", description: "/b" }] },
    });
    for (const next of ["--bogus", "--protected-path"]) {
      expect(refusal(`check --protected-path-name A ${next} /a`)).toBe("--protected-path-name requires a preceding --protected-path.");
    }
  });
});

test("the last of --content and --content-env wins", () => {
  for (const verb of ["check --action write --destination /d", "scan", "promote --path /p"]) {
    expect(parse(`${verb} --content typed --content-env SOMA_TEST_TEXT`)).toMatchObject({ options: { content: "from the environment" } });
    expect(parse(`${verb} --content-env SOMA_TEST_TEXT --content typed`)).toMatchObject({ options: { content: "typed" } });
    expect(parse(`${verb} --content typed --content-env SOMA_TEST_EMPTY`)).toMatchObject({ options: { content: "" } });
    expect(parse(`${verb} --content-env SOMA_TEST_TEXT --content a --content-env SOMA_TEST_EMPTY`)).toMatchObject({ options: { content: "" } });
    expect(refusal(`${verb} --content-env SOMA_TEST_UNSET --bogus`)).toBe("--content-env SOMA_TEST_UNSET is not set.");
  }
});

describe("scan and promote", () => {
  test("read each flag", () => {
    for (const action of ["scan", "promote"]) {
      expect(parse(`${action} --path /1 --path /p --source-uri u --content c --substrate dsh --record all --home-dir /h --soma-home /m --json`)).toStrictEqual({
        command: "policy", action, json: true,
        options: { sourcePath: "/p", sourceUri: "u", content: "c", substrate: "dsh", record: "all", homeDir: "/h", somaHome: "/m" },
      });
      expect(parse(`${action} --path /p`)).toStrictEqual({ command: "policy", action, json: false, options: { sourcePath: "/p" } });
    }
  });

  test("name what is missing", () => {
    expect(refusal("scan --source-uri u")).toBe("soma policy scan requires --path, --content, or --content-env.");
    expect(refusal("promote --content c")).toBe("soma policy promote is missing required option: --path.");
    expect(parse("scan --content-env SOMA_TEST_EMPTY")).toStrictEqual({ command: "policy", action: "scan", json: false, options: { content: "" } });
  });
});

describe("inspect", () => {
  test("reads each flag", () => {
    expect(parse("inspect --surface tool_call --prompt p --tool-name Bash --tool-input-env SOMA_TEST_OBJECT --permissions-cwd /c --permission-request-env SOMA_TEST_OBJECT --config-change-env SOMA_TEST_OBJECT --substrate codex --record deny --home-dir /h --soma-home /m --json")).toStrictEqual({
      command: "policy", action: "inspect", permissionsCwd: "/c", json: true,
      options: {
        surface: "tool_call", prompt: "p", toolCall: { toolName: "Bash", input: { command: "ls" } }, permissionRequest: { command: "ls" }, configChange: { command: "ls" },
        substrate: "codex", record: "deny", homeDir: "/h", somaHome: "/m",
      },
    });
    expect(parse("inspect --surface governance_event")).toStrictEqual({ command: "policy", action: "inspect", json: false, options: { surface: "governance_event" } });
  });

  test("keeps half a tool call that another surface does not need", () => {
    expect(parse("inspect --surface governance_event --tool-name Bash")).toStrictEqual({ command: "policy", action: "inspect", json: false, options: { surface: "governance_event", toolCall: { toolName: "Bash" } } });
    expect(parse("inspect --surface governance_event --tool-input-env SOMA_TEST_OBJECT")).toStrictEqual({ command: "policy", action: "inspect", json: false, options: { surface: "governance_event", toolCall: { toolName: "", input: { command: "ls" } } } });
  });

  test("the last of --prompt and --prompt-env wins", () => {
    expect(parse("inspect --surface prompt --prompt typed --prompt-env SOMA_TEST_EMPTY")).toMatchObject({ options: { prompt: "" } });
    expect(parse("inspect --surface prompt --prompt-env SOMA_TEST_TEXT --prompt typed")).toMatchObject({ options: { prompt: "typed" } });
    expect(refusal("inspect --prompt-env SOMA_TEST_UNSET")).toBe("--prompt-env SOMA_TEST_UNSET is not set.");
  });

  test("names what a surface needs", () => {
    expect(refusal("inspect --prompt p")).toBe("soma policy inspect is missing required option: --surface.");
    expect(refusal("inspect --surface private")).toBe("--surface must be one of prompt, tool_call, permission_request, config_change, or governance_event.");
    expect(refusal("inspect --surface prompt")).toBe("soma policy inspect --surface prompt requires --prompt or --prompt-env.");
    for (const given of ["", " --tool-name Bash", " --tool-input-env SOMA_TEST_OBJECT"]) {
      expect(refusal(`inspect --surface tool_call${given}`)).toBe("soma policy inspect --surface tool_call requires --tool-name and --tool-input-env.");
    }
    expect(refusal("inspect --surface config_change")).toBe("soma policy inspect --surface config_change requires --config-change-env.");
    expect(refusal("inspect --surface permission_request")).toBe("soma policy inspect --surface permission_request requires --permission-request-env.");
    expect(refusal("inspect --surface prompt --prompt p --permissions-cwd /c")).toBe("soma policy inspect --permissions-cwd applies only to --surface tool_call.");
  });
});

test("a variable that must hold a JSON object", () => {
  for (const [verb, flag, quotesFault] of [
    ["guard", "--tool-input-env", false], ["inspect", "--tool-input-env", false],
    ["inspect", "--config-change-env", true], ["inspect", "--permission-request-env", true],
  ] as const) {
    expect(refusal(verb, flag, "SOMA_TEST_UNSET", "--bogus")).toBe(`${flag} SOMA_TEST_UNSET is not set.`);
    for (const name of ["SOMA_TEST_ARRAY", "SOMA_TEST_NULL"]) expect(refusal(verb, flag, name)).toBe(`${flag} ${name} must contain a JSON object.`);
    const broken = refusal(verb, flag, "SOMA_TEST_TEXT");
    if (quotesFault) expect(broken).toStartWith(`${flag} SOMA_TEST_TEXT must contain a JSON object: `);
    else expect(broken).toBe(`${flag} SOMA_TEST_TEXT must contain a JSON object.`);
  }
});

describe("guard", () => {
  test("reads each flag", () => {
    expect(parse("guard --soma-home /m --home-dir /h --substrate codex --tool-name apply_patch --tool-input-env SOMA_TEST_OBJECT --cwd /c --private-root /1 --private-root /2 --record deny --json")).toStrictEqual({
      command: "policy", action: "guard", json: true,
      options: { somaHome: "/m", homeDir: "/h", substrate: "codex", toolName: "apply_patch", toolInput: { command: "ls" }, cwd: "/c", privateRoots: ["/1", "/2"], record: "deny" },
    });
  });

  test("a call without --cwd parses, because the guard itself denies it", () => {
    expect(parse("guard --substrate codex --tool-name A --tool-name B --tool-input-env SOMA_TEST_OBJECT")).toStrictEqual({
      command: "policy", action: "guard", json: false, options: { substrate: "codex", toolName: "B", toolInput: { command: "ls" }, privateRoots: [] },
    });
  });

  test("names the first missing option", () => {
    expect(refusal("guard --json")).toBe("soma policy guard is missing required option: --substrate.");
    expect(refusal("guard --substrate codex")).toBe("soma policy guard is missing required option: --tool-name.");
    expect(refusal("guard --substrate codex --tool-name A")).toBe("soma policy guard requires --tool-input-env.");
  });

  test("a refused call exits 1 with the reason on stderr and nothing on stdout", () => {
    for (const [args, reason] of [
      [["--bogus"], "Unknown option: --bogus"],
      [["--substrate", "codex", "--tool-name", ""], "--tool-name requires a value."],
      [["--substrate", "codex"], "soma policy guard is missing required option: --tool-name."],
    ] as const) {
      const result = Bun.spawnSync([process.execPath, "src/cli.ts", "policy", "guard", ...args], { cwd: join(import.meta.dir, ".."), stdout: "pipe", stderr: "pipe" });
      expect({ exitCode: result.exitCode, stdout: result.stdout.toString(), stderr: result.stderr.toString() }).toEqual({ exitCode: 1, stdout: "", stderr: `${reason}\n` });
    }
  });
});

test("probes", () => {
  expect(parse("probes")).toStrictEqual({ command: "policy", action: "probes", options: {}, json: false });
  expect(parse("probes --repo a --repo b --home-dir /h --soma-home /m --json")).toStrictEqual({ command: "policy", action: "probes", options: { repo: "b", homeDir: "/h", somaHome: "/m" }, json: true });
});

test("permissions takes a view as its first argument only", () => {
  expect(parse("permissions")).toStrictEqual({ command: "policy", action: "permissions", view: "report", options: {}, json: false });
  for (const view of ["list", "check-behavior"]) {
    expect(parse(`permissions ${view} --home-dir /h --soma-home /m --json`)).toStrictEqual({ command: "policy", action: "permissions", view, options: { homeDir: "/h", somaHome: "/m" }, json: true });
    expect(refusal(`permissions --json ${view}`)).toBe(`Unknown option: ${view}\n${USAGE.permissions}`);
  }
  expect(refusal("permissions report")).toBe(`Unknown option: report\n${USAGE.permissions}`);
});

// Parsing only: no test in this file runs either verb.
describe("grant and revoke", () => {
  test("grant reads each flag", () => {
    expect(parse("grant push --cwd /a/../c --ttl 2h --note n --home-dir /h --soma-home /m --json")).toStrictEqual({
      command: "policy", action: "grant", options: { grant: "push", cwd: "/c", ttlMs: 7_200_000, note: "n", homeDir: "/h", somaHome: "/m" }, json: true,
    });
    expect(parse("grant push")).toStrictEqual({ command: "policy", action: "grant", options: { grant: "push" }, json: false });
  });

  test("grant needs a known action first", () => {
    expect(refusal("grant")).toBe(`Missing action\n${USAGE.grant}`);
    for (const word of ["fly", "", "--json", "--cwd"]) expect(refusal("grant", word, "push")).toBe(`Unknown action: ${word}\n${USAGE.grant}`);
    expect(refusal("grant push --ttl 2d --bogus")).toBe('--ttl takes a positive number of minutes or hours, as in 30m or 2h (got "2d").');
  });

  test("revoke needs an action or --expired", () => {
    expect(parse("revoke push --cwd /c --home-dir /h --soma-home /m --json")).toStrictEqual({
      command: "policy", action: "revoke", options: { revoke: "push", cwd: "/c", expired: false, homeDir: "/h", somaHome: "/m" }, json: true,
    });
    expect(parse("revoke --expired")).toStrictEqual({ command: "policy", action: "revoke", options: { expired: true }, json: false });
    expect(parse("revoke push --expired")).toStrictEqual({ command: "policy", action: "revoke", options: { revoke: "push", expired: true }, json: false });
    for (const args of ["revoke", "revoke --json", "revoke --cwd /c"]) expect(refusal(args)).toBe(`Name an action to revoke, or pass --expired.\n${USAGE.revoke}`);
    for (const word of ["fly", "", "-x"]) expect(refusal("revoke", word, "--expired")).toBe(`Unknown action: ${word}\n${USAGE.revoke}`);
    expect(refusal("revoke --expired push")).toBe(`Unknown option: push\n${USAGE.revoke}`);
  });

  test("a relative --cwd resolves against the directory soma was invoked from", () => {
    const before = process.env.ARC_INVOCATION_CWD;
    process.env.ARC_INVOCATION_CWD = import.meta.dir;
    try {
      for (const verb of ["grant", "revoke"]) expect(parse(`${verb} push --cwd sub`)).toMatchObject({ options: { cwd: join(import.meta.dir, "sub") } });
    } finally {
      if (before === undefined) Reflect.deleteProperty(process.env, "ARC_INVOCATION_CWD");
      else process.env.ARC_INVOCATION_CWD = before;
    }
  });
});
