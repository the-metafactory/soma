import { expect, test } from "bun:test";
import { GRAPH_COMMAND_HELP, GRAPH_FLAGS, parseGraphArgs } from "../src/cli/graph";

type GraphVerb = keyof typeof GRAPH_COMMAND_HELP.subcommands;

const OUTPUT = "[--json] [--calls]";
const STORE = `[--repo <forge>:<host>/<path>] ${OUTPUT}`;
const READS = "[--read-repo <forge>:<host>/<path>]... [--read-namespace <gitlab>:<host>/<path>]...";
const SCOPED_STORE = `[--repo <forge>:<host>/<path>] ${READS} ${OUTPUT}`;
const SPEC_USAGE = "--title <text> --autonomy <auto|propose|approve> --checkpoint <id>";
const NODE_USAGE = "[--kind <k>] [--label <name>]... [--body <text>|--body-file <path>] [--probe <json>]... [--budget-tokens <n>] [--budget-invocations <n>] [--budget-minutes <n>]";

/** Written out, not derived, so a change to how usage is built shows up here. The prose after the flags is left out. */
const USAGE: Record<GraphVerb, string> = {
  maps: `--root <forge>:<host>/<path>#<iid>... ${READS} ${OUTPUT} — takes 1 to 100 roots, and at least one --read-repo or --read-namespace`,
  list: `[--repo <forge>:<host>/<path>] [--root <id>] [--state open|closed|all] [--limit <n>] [--cursor <opaque>] ${READS} ${OUTPUT} — one bounded page`,
  frontier: `<root> ${SCOPED_STORE}`,
  node: `<id> [--section <name,...>]... ${SCOPED_STORE}`,
  edit: `<id> ([--title <text>] [--body-file <path>] | [--spawn-children-per-node <n>] [--spawn-open-nodes <n>] | --spawn-budget none) ${STORE} — needs at least one change`,
  claim: `<id> [--identity <login>] ${STORE}`,
  release: `<id> [--identity <login>] ${STORE} — identity-bound`,
  abandon: `<id> --reason-file <path> [--identity <login>] ${STORE} — close a node`,
  add: `<root> ${SPEC_USAGE} ${NODE_USAGE} [--blocked-by <ref>]... [--over-budget <reason>] [--isc <ISC-n>... | --isc-none <reason>] [--once <marker> [--dry-run]] ${STORE} — a --kind build body`,
  link: `<id> [--blocked-by <ref>]... [--parent <id>] ${STORE} — needs --blocked-by, --parent or both`,
  chart: `${SPEC_USAGE} [--serves G<n>] [--home-project <group/project>] [--spawn-children-per-node <n>] [--spawn-open-nodes <n>] ${NODE_USAGE} [--once <marker> [--dry-run]] ${STORE} — GitLab requires --home-project`,
  close: `<id> (--resolution-file <path> | --proposal-comment <id> | --propose (--body <text>|--body-file <path>)) [--gist <one line>] [--ci <checkRunId>@<headSha>] [--checkpoint <id>] [--evidence <json>]... [--identity <login>] [--dry-run [--run-probes]] ${STORE} — --resolution-file may`,
  audit: `<root> [--scope build-brief-not-ready] ${SCOPED_STORE} [--verbose] — scoped audits`,
  decisions: `<root> [--write] ${SCOPED_STORE} — --write takes neither`,
  rule: `<id> (--text <ruling>|--text-file <path>) ${STORE} — append`,
  "file-proposal": `<proposal_ref> ${OUTPUT} — file the node`,
};

test("graph usage text", () => {
  for (const [verb, usage] of Object.entries(USAGE)) {
    expect(GRAPH_COMMAND_HELP.subcommands[verb as GraphVerb]).toStartWith(`Usage: soma graph ${verb} ${usage}`);
  }
  expect(Object.keys(USAGE)).toEqual(Object.keys(GRAPH_COMMAND_HELP.subcommands));
  expect(GRAPH_COMMAND_HELP.usage).toBe(`Usage: soma graph <${Object.keys(USAGE).join("|")}> ...`);
});

const SHARED = ["--repo", "o/r", "--json", "--calls"];
const SHARED_OPTIONS = { repo: "o/r", json: true, calls: true };
const ALLOWED = { forge: "github", host: "github.com", path: "o/r" } as const;
const NAMESPACE = { forge: "gitlab", host: "gitlab.example.com", path: "acme" } as const;
const SCOPED = [...SHARED, "--read-repo", "github:github.com/o/r", "--read-namespace", "gitlab:gitlab.example.com/acme"];
const READ_SCOPE = { repositories: [ALLOWED], namespaces: [NAMESPACE] };
const SCOPED_OPTIONS = { ...SHARED_OPTIONS, readScope: READ_SCOPE };
const SPEC = ["--title", "t", "--autonomy", "auto", "--checkpoint", "cp"];
const SPEC_OPTIONS = { title: "t", autonomy: "auto", checkpointId: "cp" };
const NODE = [
  ...SPEC, "--kind", "task", "--label", "a", "--label", "b", "--body", "x", "--body-file", "/b", "--home-project", "g/p",
  "--probe", '{"type":"command"}', "--probe", "null", "--budget-tokens", "1", "--budget-invocations", "2", "--budget-minutes", "3",
  "--once", " m ", "--dry-run",
];
const NODE_SPEC = {
  ...SPEC_OPTIONS, kind: "task", labels: ["a", "b"], body: "x", bodyFile: "/b", storeData: { homeProject: "g/p" },
  probes: [{ type: "command" }, null], budget: { tokens: 1, agentInvocations: 2, wallClockMin: 3 },
};
const ONCE = { once: { marker: "m", label: "a" }, dryRun: true };

/** Each verb with the flags it takes, and what they become. */
const COMPLETE: { verb: GraphVerb; positional?: string[]; flags: string[]; options: Record<string, unknown> }[] = [
  {
    verb: "maps",
    positional: [],
    flags: ["--root", "github:github.com/o/r#1", "--root", "github:github.com/o/r#2", "--root", "github:github.com/o/r#1", ...SCOPED.slice(2)],
    options: { roots: ["github:github.com/o/r#1", "github:github.com/o/r#2"], json: true, calls: true, readScope: READ_SCOPE },
  },
  { verb: "list", positional: [], flags: ["--root", "7", "--state", "all", "--limit", "9", "--cursor", " c", ...SCOPED], options: { root: "7", state: "all", limit: 9, cursor: " c", ...SCOPED_OPTIONS } },
  { verb: "frontier", flags: SCOPED, options: SCOPED_OPTIONS },
  { verb: "node", flags: ["--section", "A, B", "--section", "B,C", ...SCOPED], options: { sections: ["A", "B", "C"], ...SCOPED_OPTIONS } },
  { verb: "edit", flags: ["--title", " t", "--body-file", "/b", ...SHARED], options: { title: " t", bodyFile: "/b", ...SHARED_OPTIONS } },
  { verb: "edit", flags: ["--spawn-open-nodes", "4", "--spawn-children-per-node", "3", ...SHARED], options: { spawnBudget: { childrenPerNode: 3, openNodes: 4 }, ...SHARED_OPTIONS } },
  { verb: "edit", flags: ["--spawn-budget", "none", ...SHARED], options: { spawnBudget: null, ...SHARED_OPTIONS } },
  { verb: "claim", flags: ["--identity", "i", ...SHARED], options: { identity: "i", ...SHARED_OPTIONS } },
  { verb: "release", flags: ["--identity", "i", ...SHARED], options: { identity: "i", ...SHARED_OPTIONS } },
  { verb: "abandon", flags: ["--reason-file", "/r", "--identity", "i", ...SHARED], options: { reasonFile: "/r", identity: "i", ...SHARED_OPTIONS } },
  {
    verb: "add",
    flags: [...NODE, "--blocked-by", "1", "--blocked-by", "o/r#2", "--over-budget", " why ", "--isc", "ISC-1", "--isc", " ISC-2.1", "--isc", "ISC-1", ...SHARED],
    options: { spec: NODE_SPEC, ...ONCE, blockedBy: ["1", "o/r#2"], overBudget: "why", isc: { ids: ["ISC-1", "ISC-2.1"] }, ...SHARED_OPTIONS },
  },
  { verb: "add", flags: [...SPEC, "--isc-none", " no \n criterion ", ...SHARED], options: { spec: SPEC_OPTIONS, blockedBy: [], isc: { none: "no criterion" }, ...SHARED_OPTIONS } },
  { verb: "link", flags: ["--blocked-by", "1", "--blocked-by", "2", "--parent", "3", ...SHARED], options: { blockedBy: ["1", "2"], parent: "3", ...SHARED_OPTIONS } },
  {
    verb: "chart",
    positional: [],
    flags: [...NODE, "--serves", "G5", "--spawn-children-per-node", "3", "--spawn-open-nodes", "4", ...SHARED],
    options: { spec: { ...NODE_SPEC, serves: "G5", spawnBudget: { childrenPerNode: 3, openNodes: 4 } }, ...ONCE, ...SHARED_OPTIONS },
  },
  {
    verb: "close",
    flags: [
      "--resolution-file", "/r", "--gist", " g ", "--ci", "a@1@sha", "--proposal-comment", "5", "--checkpoint", "cp", "--identity", "i", "--dry-run", "--run-probes",
      "--evidence", '{"kind":"tested","summary":"s","pointer":"p"}', "--evidence", '{"kind":"judged","summary":"s","other":1}', ...SHARED,
    ],
    options: {
      resolutionFile: "/r", gist: "g", ci: { checkRunId: "a@1", headSha: "sha" }, proposalComment: "5", checkpointId: "cp", identity: "i", dryRun: true, runProbes: true,
      evidence: [{ kind: "tested", summary: "s", pointer: "p" }, { kind: "judged", summary: "s" }], ...SHARED_OPTIONS,
    },
  },
  { verb: "close", flags: ["--propose", "--body", "x", "--body-file", "/b", ...SHARED], options: { propose: true, body: "x", bodyFile: "/b", evidence: [], ...SHARED_OPTIONS } },
  { verb: "audit", flags: ["--scope", "build-brief-not-ready", "--verbose", ...SCOPED], options: { scope: "build-brief-not-ready", verbose: true, ...SCOPED_OPTIONS } },
  { verb: "decisions", flags: ["--write", ...SHARED], options: { write: true, ...SHARED_OPTIONS } },
  { verb: "decisions", flags: SCOPED, options: SCOPED_OPTIONS },
  { verb: "rule", flags: ["--text", "x", ...SHARED], options: { text: "x", ...SHARED_OPTIONS } },
  { verb: "rule", flags: ["--text-file", "/t", ...SHARED], options: { textFile: "/t", ...SHARED_OPTIONS } },
  { verb: "file-proposal", flags: ["--json", "--calls"], options: { json: true, calls: true } },
];

/** An unset switch may be absent or false; both read the same to the command. */
function withoutUnset(value: object): object {
  return Object.fromEntries(Object.entries(value).filter(([, entry]) => entry !== undefined && entry !== false));
}

/** Each refusal is a plain Error, so the CLI exits 1. */
function refusal(...args: string[]): string {
  try {
    parseGraphArgs(["graph", ...args]);
  } catch (error) {
    expect(error).not.toHaveProperty("exitCode");
    return error instanceof Error ? error.message : String(error);
  }
  return "accepted";
}

const isFlag = (argument: string | undefined): boolean => argument === undefined || argument.startsWith("--");

test("every graph verb has its flags pinned", () => {
  expect([...new Set(COMPLETE.map(({ verb }) => verb))]).toEqual(Object.keys(GRAPH_COMMAND_HELP.subcommands) as GraphVerb[]);
});

for (const { verb, positional = ["7"], flags, options } of COMPLETE) {
  const valueFlags = [...new Set(flags.filter((flag, index) => isFlag(flag) && !isFlag(flags[index + 1])))];
  const name = `graph ${verb} ${flags[0]}`;

  test(`${name}: reads every flag`, () => {
    const parsed = parseGraphArgs(["graph", verb, ...positional, ...flags]);
    expect(parsed).toMatchObject({ command: "graph", action: verb, ...(positional.length === 0 ? {} : { target: "7" }) });
    expect(withoutUnset(parsed.options)).toEqual(options);
  });

  test(`${name}: refuses a value that is absent, empty or itself a flag`, () => {
    for (const flag of valueFlags) {
      for (const rest of [[], [""], ["--json"], ["--"]]) expect(refusal(verb, ...positional, flag, ...rest)).toBe(`${flag} requires a value.`);
    }
  });

  test(`${name}: refuses an unknown argument`, () => {
    for (const argument of ["stray", "", "-x", "--", "--bogus", "--json=true", "--help", "toString"]) {
      expect(refusal(verb, ...positional, "--json", argument, "--repo")).toBe(`Unknown option: ${argument}`);
    }
  });
}

test("the last of a repeated flag wins, and a value may begin with one dash", () => {
  expect(parseGraphArgs(["graph", "claim", "7", "--identity", "a", "--identity", "-b", "--repo", "x", "--repo", "-"]).options).toMatchObject({ identity: "-b", repo: "-" });
  expect(parseGraphArgs(["graph", "add", "7", ...SPEC, "--isc-none", "a", "--isc-none", "b", "--title", "-t"]).options).toMatchObject({ isc: { none: "b" }, spec: { title: "-t" } });
  expect(parseGraphArgs(["graph", "list", "--state", "all", "--state", "closed", "--limit", "5", "--limit", "6"]).options).toMatchObject({ state: "closed", limit: 6 });
});

test("list defaults to open nodes, 50 a page", () => {
  expect(withoutUnset(parseGraphArgs(["graph", "list"]).options)).toEqual({ state: "open", limit: 50 });
});

test("a node target is trimmed; an absent, blank or flag-like one is refused with the verb's usage", () => {
  expect(parseGraphArgs(["graph", "node", " 7 "])).toMatchObject({ target: "7" });
  for (const verb of Object.keys(GRAPH_COMMAND_HELP.subcommands) as GraphVerb[]) {
    if (verb === "maps" || verb === "list" || verb === "chart") continue;
    for (const target of [[], [""], [" "], ["--json"], ["--"]]) expect(refusal(verb, ...target)).toBe(GRAPH_COMMAND_HELP.subcommands[verb]);
  }
  for (const args of [[], ["bogus"], ["--json"]]) expect(refusal(...args)).toBe(GRAPH_COMMAND_HELP.usage);
});

test("a value of the wrong shape is refused", () => {
  const refused: [args: string[], message: string][] = [
    ...["--budget-tokens", "--budget-invocations", "--budget-minutes"].flatMap((flag) =>
      ["0", "-1", "1.5", "1e3", "01", " 1", "x"].map((value): [string[], string] => [["add", "7", flag, value], `${flag} must be a positive integer.`])),
    [["edit", "7", "--spawn-open-nodes", "0"], "--spawn-open-nodes must be a positive integer."],
    [["chart", "--spawn-children-per-node", "x"], "--spawn-children-per-node must be a positive integer."],
    [["chart", "--serves", "5"], "--serves must match G<n> (^G\\d+$)"],
    [["edit", "7", "--title", " "], "--title must not be empty."],
    [["edit", "7", "--body-file", " "], "--body-file must not be empty."],
    [["edit", "7", "--spawn-budget", "off"], "--spawn-budget takes only none; set caps with --spawn-children-per-node and --spawn-open-nodes."],
    [["abandon", "7", "--reason-file", " "], "--reason-file must not be empty."],
    [["node", "7", "--section", "a,,b"], "--section needs non-empty section names."],
    [["audit", "7", "--scope", "typo"], "Unknown audit scope: typo. Expected build-brief-not-ready."],
    [["list", "--state", "merged"], '--state must be one of open, closed, all, not "merged".'],
    [["list", "--limit", "101"], "--limit must be 100 or fewer; a page nobody can hold is not a page."],
    [["list", "--cursor", " "], "--cursor must not be empty; pass the previous page's next verbatim."],
    [["add", "7", "--probe", "{"], "--probe must be valid JSON."],
    [["add", "7", "--once", "a\nb"], "--once must be one line of 1-300 characters."],
    [["add", "7", "--isc", "C1"], '--isc must match ISC-<n> or ISC-<n>.<m>, got "C1".'],
    [["add", "7", "--isc-none", " "], "--isc-none needs a non-empty reason."],
    [["add", "7", "--over-budget", " "], "--over-budget needs a non-empty reason."],
    [["close", "7", "--ci", "@sha"], "--ci must be <checkRunId>@<headSha>"],
    [["close", "7", "--ci", "run@"], "--ci must be <checkRunId>@<headSha>"],
    [["close", "7", "--gist", "a\nb"], "--gist must be one non-empty line — it is the map index's entry, not the resolution."],
    [["close", "7", "--evidence", "x"], "--evidence must be valid JSON."],
    [["close", "7", "--evidence", '{"kind":"tested","summary":" "}'], '--evidence "summary" must be a non-empty string.'],
    [["node", "7", "--read-namespace", "github:github.com/o/r"], "Read namespaces require GitLab refs"],
  ];
  for (const [args, message] of refused) expect(refusal(...args)).toBe(message);
});

test("a flag that belongs to another verb is refused before its value is read", () => {
  const rootOnly = "serves belongs on the root only (D10); use soma graph chart --serves G<n>";
  const caps = "spawnBudget belongs on the map root only; set it with soma graph chart or soma graph edit <root>.";
  for (const value of [[], ["1"]]) {
    expect(refusal("add", "7", "--serves", ...value)).toBe(rootOnly);
    expect(refusal("link", "7", "--serves", ...value)).toBe(rootOnly);
    expect(refusal("add", "7", "--spawn-children-per-node", ...value)).toBe(caps);
    expect(refusal("add", "7", "--spawn-open-nodes", ...value)).toBe(caps);
    expect(refusal("chart", "--isc", ...value)).toBe("--isc belongs on soma graph add: a map root cites no criterion.");
    expect(refusal("chart", "--isc-none", ...value)).toBe("--isc-none belongs on soma graph add: a map root cites no criterion.");
    expect(refusal("chart", "--over-budget", ...value)).toBe("soma graph chart has no parent, so --over-budget does not apply.");
    expect(refusal("chart", "--blocked-by", ...value)).toBe("soma graph chart does not support --blocked-by");
  }
  for (const verb of ["edit", "claim", "release", "abandon", "add", "link", "close", "rule", "file-proposal"]) {
    expect(refusal(verb, "7", "--read-repo", "github:github.com/o/r")).toBe("Unknown option: --read-repo");
  }
  expect(refusal("maps", "--repo", "o/r")).toBe("Unknown option: --repo");
});

test("the checks after the flags are read", () => {
  const { edit, abandon, maps, rule } = GRAPH_COMMAND_HELP.subcommands;
  const root = ["--root", "github:github.com/o/r#1"];
  const read = ["--read-repo", "github:github.com/o/r"];
  const refused: [args: string[], message: string][] = [
    [["maps", ...root], maps],
    [["maps", ...read], maps],
    [["maps", ...read, ...Array.from({ length: 101 }, () => root).flat()], maps],
    [["edit", "7", "--json"], edit],
    [["edit", "7", "--spawn-budget", "none", "--spawn-open-nodes", "3"], "--spawn-budget none cannot be combined with a spawn cap."],
    [["edit", "7", "--spawn-open-nodes", "3", "--spawn-budget", "none", "--title", "t"], "--spawn-budget none cannot be combined with a spawn cap."],
    [["edit", "7", "--spawn-budget", "none", "--title", "t"], "soma graph edit changes the spawn budget or the content, not both in one call."],
    [["abandon", "7"], abandon],
    [["add", "7", "--isc", "ISC-1", "--isc-none", "r", "--once", "m"], "Pass --isc or --isc-none, not both."],
    [["add", "7", "--once", "m"], "soma graph add --once needs a --label: the first label scopes the marker lookup."],
    [["add", "7", "--dry-run", "--label", "l"], "soma graph add --dry-run needs --once: a dry run only reports the node already filed under that marker."],
    [["add", "7", "--dry-run", "--once", "m"], "soma graph add is missing required option: --title."],
    [["chart", "--dry-run", "--once", "m"], "soma graph chart --once needs a --label: the first label scopes the marker lookup."],
    [["add", "7", "--title", "t", "--checkpoint", "c"], "soma graph add is missing required option: --autonomy."],
    [["chart"], "soma graph add is missing required option: --title."],
    [["chart", "--title", "t", "--autonomy", "auto"], "soma graph add is missing required option: --checkpoint. A node without one can never close, and no verb attaches one later."],
    [["link", "7"], "soma graph link is missing required option: --blocked-by or --parent."],
    [["close", "7", "--propose"], "soma graph close --propose needs --body or --body-file."],
    [["close", "7", "--propose", "--body", "x", "--dry-run"], "soma graph close --propose cannot be combined with --dry-run: proposing posts a comment, which is a write."],
    [["close", "7", "--run-probes"], "soma graph close --run-probes needs --dry-run: a close always runs its probes; the flag makes a dry run run them too."],
    [["close", "7", "--propose", "--body", "x", "--resolution-file", "/r"], "soma graph close --propose cannot be combined with --resolution-file: the proposal body is the resolution."],
    [["rule", "7"], `soma graph rule needs exactly one of --text or --text-file.\n${rule}`],
    [["rule", "7", "--text", "a", "--text-file", "b"], `soma graph rule needs exactly one of --text or --text-file.\n${rule}`],
    [["decisions", "7", "--write", ...read], "Scoped graph reads cannot write decisions"],
  ];
  for (const [args, message] of refused) expect(refusal(...args)).toBe(message);
});

test("usage names every flag its verb reads, except add --home-project", () => {
  const unnamed = Object.entries(GRAPH_FLAGS).flatMap(([verb, table]) => {
    const usage = GRAPH_COMMAND_HELP.subcommands[verb as keyof typeof GRAPH_FLAGS];
    return Object.keys(table).filter((flag) => !new RegExp(`${flag}(?![\\w-])`, "u").test(usage)).map((flag) => `${verb} ${flag}`);
  });
  expect(unnamed).toEqual(["add --home-project"]);
});
