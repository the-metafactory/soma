import { mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { runSomaCli } from "../src/cli";
import { ALGORITHM_ACTIONS, ALGORITHM_COMMAND_HELP, parseAlgorithmArgs, type AlgorithmCliAction } from "../src/cli/algorithm";
import type { AlgorithmRun } from "../src/algorithm/types";
import { getCriteria } from "../src/vsa/index";

const HOMES = "[--home-dir <dir>] [--soma-home <dir>]";

/** Written out, not derived, so a change to how usage is built shows up here. The prose after the flags is left out. */
const USAGE: Record<AlgorithmCliAction, string> = {
  new: `--prompt <text> --intent <text> --current-state <text> --goal <text> --criterion <id:text>... [--anti-criterion <id:text>]... [--effort <E1|E2|E3|E4|E5>] [--id <run-id>] [--substrate <id>] ${HOMES}`,
  classify: `--prompt <text> [--json] [--record [--session <id>] [--substrate <id>] ${HOMES}]`,
  list: HOMES,
  show: `--id <run-id> [--render] ${HOMES}. --render`,
  capabilities: `(--list [--json] | --id <run-id> --capability <name>... [--phase <phase>] [--reason <text>]) [--substrate <id>] ${HOMES}. --list`,
  invoke: `--id <run-id> --capability <name> --evidence <text> [--substrate <id>] ${HOMES}`,
  "remove-capability": `--id <run-id> --capability <name> --reason <text> [--substrate <id>] ${HOMES}`,
  plan: `--id <run-id> --step <id:criteria:text>... [--substrate <id>] ${HOMES}`,
  observe: `--id <run-id> --claim <text> --evidence <text> [--evidence-kind <specified|probed|tested>] [--substrate <id>] ${HOMES} (kind`,
  decision: `--id <run-id> --text <text> [--substrate <id>] ${HOMES}`,
  change: `--id <run-id> --text <text> [--substrate <id>] ${HOMES}`,
  ref: `--id <run-id> --code <F1> --text <text> [--label <what it labels>] [--substrate <id>] ${HOMES}. Records`,
  resolve: `--id <run-id> --code <F1> --verdict <kept|rejected|answered|done|dropped> [--note <text>] [--substrate <id>] ${HOMES}`,
  step: `--id <run-id> --step-id <id> (--status <open|done|blocked> [--evidence <text>] | (--node <node-id> | --sync) [--repo <forge>:<host>/<path>]) [--substrate <id>] ${HOMES}. --node`,
  verify: `--id <run-id> --criterion-id <id> --status <passed|failed|dropped|deferred-probe> --evidence <text> [--evidence-kind <specified|probed|tested>] [--substrate <id>] ${HOMES}`,
  learn: `--id <run-id> --text <text> [--substrate <id>] ${HOMES}`,
  reflect: `--id <run-id> [--missed-early-step <text>] [--missed-verify-or-parallel <text>] [--highest-value-move <text>] [--satisfaction <0-10>] [--within-budget|--over-budget] [--substrate <id>] ${HOMES} (at least`,
  reflections: `[--id <run-id>] [--digest] [--pai-source <jsonl-path>] ${HOMES} (--id`,
  batch: `--id <run-id> (--op <kind:...> | --ops-json <json>)... [--substrate <id>] ${HOMES}\nVerify:`,
  advance: `--id <run-id> [--substrate <id>] ${HOMES}`,
  resume: `--id <run-id> --until-phase <phase> [--substrate <id>] ${HOMES}`,
  "sync-from-isa": `--isa <path> --substrate <id> [--promote-on-complete] [--principal-authority] [--lesson <text>] [--applies-when <text>] [--evidence <pointer>]... ${HOMES}. --promote`,
};

test("algorithm usage text", () => {
  for (const action of ALGORITHM_ACTIONS) {
    expect(ALGORITHM_COMMAND_HELP.subcommands[action]).toStartWith(`Usage: soma algorithm ${action} ${USAGE[action]}`);
  }
  expect(ALGORITHM_COMMAND_HELP.usage).toBe(`Usage: soma algorithm <${ALGORITHM_ACTIONS.join("|")}> ...`);
});

function refusal(...args: string[]): string {
  try {
    parseAlgorithmArgs(["algorithm", ...args]);
  } catch (error) {
    expect(error).not.toHaveProperty("exitCode");
    return error instanceof Error ? error.message : String(error);
  }
  return "accepted";
}

/** Read on every verb, also where a verb has no use for them. */
const TEXT_FLAGS = [
  "--home-dir", "--soma-home", "--id", "--prompt", "--intent", "--current-state", "--goal", "--capability", "--reason", "--text", "--claim",
  "--step-id", "--criterion-id", "--evidence", "--session", "--isa", "--missed-early-step", "--missed-verify-or-parallel",
  "--highest-value-move", "--pai-source",
];
const PARSED_FLAGS = [
  "--effort", "--criterion", "--anti-criterion", "--phase", "--until-phase", "--substrate", "--step", "--evidence-kind", "--satisfaction",
];
const SWITCHES = [
  "--list", "--render", "--json", "--record", "--promote-on-complete", "--principal-authority", "--within-budget", "--over-budget", "--digest",
];
const VERB_ONLY: Record<string, AlgorithmCliAction[]> = {
  "--node": ["step"], "--sync": ["step"], "--repo": ["step"], "--status": ["step", "verify"], "--code": ["ref", "resolve"],
  "--label": ["ref"], "--verdict": ["resolve"], "--note": ["resolve"], "--lesson": ["sync-from-isa"], "--applies-when": ["sync-from-isa"],
};

test("a value that is absent, empty or itself a flag is refused on every verb", () => {
  for (const action of ALGORITHM_ACTIONS) {
    for (const rest of [[], [""], ["--json"], ["--"]]) {
      for (const flag of [...TEXT_FLAGS, ...PARSED_FLAGS]) expect(refusal(action, flag, ...rest)).toBe(`${flag} requires a value.`);
      const prefix = action === "batch" ? "Algorithm batch refused; no ops recorded. " : "";
      for (const flag of ["--op", "--ops-json"]) expect(refusal(action, flag, ...rest)).toBe(`${prefix}${flag} requires a value.`);
    }
  }
});

test("the first fault wins, and an unknown argument is one", () => {
  for (const action of ALGORITHM_ACTIONS) {
    for (const argument of ["stray", "", "-x", "--", "--bogus", "--id=r"]) {
      expect(refusal(action, "--json", argument, "--effort", "E9")).toBe(`Unknown option: ${argument}`);
    }
    expect(refusal(action, "--effort", "E9", "stray")).toBe("--effort must be one of E1, E2, E3, E4, or E5.");
  }
});

test("a flag that belongs to other verbs is refused before its value is read", () => {
  for (const action of ALGORITHM_ACTIONS) {
    for (const [flag, verbs] of Object.entries(VERB_ONLY)) {
      if (!verbs.includes(action)) expect(refusal(action, flag)).toBe(`${flag} is only valid for ${verbs.join(" or ")}.`);
    }
  }
});

test("a verb ignores the shared flags it has no use for, and a value may begin with one dash", () => {
  for (const action of ALGORITHM_ACTIONS.filter((candidate) => candidate !== "new" && candidate !== "sync-from-isa")) {
    expect(refusal(action, ...SWITCHES, ...TEXT_FLAGS.flatMap((flag) => [flag, "-v"]))).toBe("accepted");
  }
});

test("a value of the wrong shape is refused on every verb", () => {
  const phases = "observe, think, plan, build, execute, verify, learn, complete";
  const refused: [flag: string, value: string, message: string][] = [
    ["--criterion", "private text", "--criterion requires id:text."],
    ["--anti-criterion", "private text", "--criterion requires id:text."],
    ["--step", "P1:C1", "--step requires id:criterion[,criterion]:text."],
    ["--phase", "private text", `--phase must be one of ${phases}.`],
    ["--until-phase", "private text", `--until-phase must be one of ${phases}.`],
    ["--substrate", "private text", "--substrate must be one of codex, pi-dev, claude-code, cursor, grok, dsh, antigravity, cortex, custom, or anthropic-cowork."],
    ["--evidence-kind", "private text", "--evidence-kind must be one of specified, probed, or tested."],
    ["--satisfaction", "-1", "--satisfaction must be an integer between 0 and 10."],
    ["--satisfaction", "11", "--satisfaction must be an integer between 0 and 10."],
    ["--satisfaction", "x", "--satisfaction must be an integer between 0 and 10."],
  ];
  for (const action of ALGORITHM_ACTIONS) {
    for (const [flag, value, message] of refused) expect(refusal(action, flag, value)).toBe(message);
  }
  expect(refusal("step", "--status", "passed")).toBe("--status must be one of open, done, or blocked.");
  expect(refusal("verify", "--status", "done")).toBe("--status must be one of passed, failed, dropped, or deferred-probe.");
  expect(refusal("resolve", "--verdict", "maybe")).toBe("--verdict must be one of kept|rejected|answered|done|dropped, got: maybe");
  expect(refusal("list", "--op", "decision:")).toBe("--op decision requires text.");
  expect(refusal("list", "--effort", "E6")).toBe("--effort must be one of E1, E2, E3, E4, or E5.");
  expect(refusal("batch", "--op", "decision:")).toBe("Algorithm batch refused; no ops recorded. --op decision requires text.");
  expect(refusal("batch", "--ops-json", "{}")).toBe("Algorithm batch refused; no ops recorded. --ops-json must be a JSON array.");
});

test("the checks after the flags are read", () => {
  expect(refusal()).toBe(ALGORITHM_COMMAND_HELP.usage);
  expect(refusal("private text")).toBe(ALGORITHM_COMMAND_HELP.usage);
  expect(refusal("new")).toBe("soma algorithm new is missing required option(s): --prompt, --intent, --current-state, --goal, --criterion.");
  expect(refusal("new", "--prompt", "p", "--goal", "g", "--criterion", "anti-1:x")).toBe("soma algorithm new is missing required option(s): --intent, --current-state, --criterion.");
  expect(refusal("sync-from-isa", "--evidence", "e", "--applies-when", "w", "--lesson", "l")).toBe("--lesson requires --promote-on-complete.");
  expect(refusal("sync-from-isa", "--evidence", "e", "--applies-when", "w")).toBe("--applies-when requires --promote-on-complete.");
  expect(refusal("sync-from-isa", "--evidence", "e")).toBe("--evidence requires --promote-on-complete.");
  expect(refusal("sync-from-isa", "--evidence", "e", "--promote-on-complete")).toBe("accepted");
});

describe("on a run", () => {
  let homeDir: string;
  const run = (action: AlgorithmCliAction, ...args: string[]) => runSomaCli(["algorithm", action, ...args, "--home-dir", homeDir, "--id", "r"]);
  async function stored(): Promise<AlgorithmRun> {
    return JSON.parse(await readFile(join(homeDir, ".soma/memory/WORK/algorithm-runs/r.json"), "utf8")) as AlgorithmRun;
  }

  beforeEach(async () => {
    homeDir = await mkdtemp(join(tmpdir(), "soma-cli-algorithm-flags-"));
    await run(
      "new", "--prompt", "dropped", "--prompt", "-p", "--intent", "i", "--current-state", "s", "--goal", "g", "--effort", "E1", "--effort", "E2",
      "--criterion", "C1:-dash: and colon", "--criterion", "anti-1:a", "--anti-criterion", "x:b", "--criterion", "ANTI:c", "--criterion", "C2:second",
    );
  });
  afterEach(() => rm(homeDir, { recursive: true, force: true }));

  test("new keeps criteria and anti-criteria in the order given, and the last of each other flag", async () => {
    const created = await stored();
    expect(created).toMatchObject({ prompt: "-p", effort: "E2" });
    expect(getCriteria(created.vsa).map(({ id, text }) => [id, text])).toEqual([["C1", "-dash: and colon"], ["C2", "second"]]);
    expect(created.antiCriteria.map(({ id, text }) => [id, text])).toEqual([["anti-1", "a"], ["x", "b"], ["ANTI", "c"]]);
  });

  test("batch applies --op and --ops-json in the order given", async () => {
    const json = (...codes: string[]) => JSON.stringify(codes.map((code) => ({ kind: "ref", code, text: "t" })));
    await run("batch", "--op", "ref:F1:t", "--ops-json", json("F2", "F3"), "--op", "ref:F4:t", "--ops-json", json("F5"));
    expect((await stored()).references?.map(({ code }) => code)).toEqual(["F1", "F2", "F3", "F4", "F5"]);
  });

  test("reflect takes the last of --within-budget and --over-budget", async () => {
    const signal = ["--highest-value-move", "m"];
    await run("reflect", ...signal, "--satisfaction", "7", "--within-budget", "--over-budget");
    await run("reflect", ...signal, "--over-budget", "--within-budget");
    await run("reflect", ...signal);
    const reflections = (await stored()).metaReflection;
    expect(reflections.map(({ withinBudget }) => withinBudget)).toEqual([false, true, undefined]);
    expect(reflections[0]?.satisfaction).toBe(7);
  });

  test("ref and resolve keep text that begins with a dash", async () => {
    await run("ref", "--code", "D1", "--text", "-t", "--label", "-l");
    await run("resolve", "--code", "D1", "--verdict", " KEPT ", "--note", "-n");
    expect(await run("show")).toContain("- [kept] D1 (-l): -t | -n");
  });

  test("plan takes every --step", async () => {
    await expect(run("plan", "--step", "P1:C1:one", "--step", "P2:C1,C2:two: more")).resolves.toContain("P2: two: more (C1,C2)");
  });
});
