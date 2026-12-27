/**
 * Grok's PreToolUse hook as a translator around one `soma policy guard` call
 * (#1460, step 3). A stub soma repo stands in for the CLI, so these rows pin
 * what the hook sends and what it makes of each answer. The real decisions are
 * covered by `grok-hook.test.ts` and `test/policy/tool-dialect-hook-parity.test.ts`.
 *
 * Grok allows a call whose hook fails, so every failure must end in a printed deny.
 */
import { realpathSync } from "node:fs";
import { cp, mkdir, mkdtemp, readFile, rm, utimes, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { installSomaForGrok } from "../fixtures/shared-runtime";

const ROW_TIMEOUT_MS = 60_000;
const SESSION = "00000000-0000-7000-8000-000000000001";
const OTHER_SESSION = "00000000-0000-7000-8000-000000000002";
const ALLOW = `console.log(JSON.stringify({ decision: "allow", reason: "ok", stage: "none" }));`;
const HANG = `await new Promise(() => setInterval(() => undefined, 1000));`;

interface GuardCall {
  args: string[];
  toolInput: string | null;
  sessionId: string | null;
}

interface HookRun {
  status: number;
  output: {
    continue?: boolean;
    decision?: string;
    reason?: string;
    stopReason?: string;
    systemMessage?: string;
    hookSpecificOutput?: { hookEventName: string; additionalContext?: string; decision?: string; reason?: string };
  };
  calls: GuardCall[];
}

interface HookSetup {
  /** Defaults to `pre-tool-use`. */
  event?: string;
  /** Changes the case's folder before the hook runs. The folder is the hook's Grok home. */
  prepare?: (caseDir: string) => unknown;
  /** The body of the stub CLI, after it logged the call. */
  cli?: string;
  config?: (config: Record<string, unknown>) => unknown;
  /** The config file's text; `null` removes the file. */
  rawConfig?: string | null;
  stdin?: string;
  /** The stub repo's `scripts.soma`. */
  script?: unknown;
  env?: Record<string, string | undefined>;
}

const root = realpathSync.native(await mkdtemp(join(tmpdir(), "soma-grok-guard-")));
const homeDir = join(root, "home");
const installedHooks = join(homeDir, ".grok", "hooks");
let caseCount = 0;

beforeAll(async () => {
  await installSomaForGrok({ homeDir });
}, 240_000);

afterAll(async () => {
  await rm(root, { recursive: true, force: true });
});

async function runHook(payload: unknown, setup: HookSetup = {}): Promise<HookRun> {
  const caseDir = join(root, `case-${caseCount++}`);
  const hooks = join(caseDir, "hooks");
  const repo = join(caseDir, "repo");
  const log = join(caseDir, "calls.jsonl");
  await cp(installedHooks, hooks, { recursive: true });
  await mkdir(repo, { recursive: true });
  await mkdir(join(caseDir, "skills", "soma"), { recursive: true });
  await writeFile(log, "");
  await writeFile(join(repo, "package.json"), JSON.stringify({ scripts: { soma: "script" in setup ? setup.script : "bun cli.ts" } }));
  // Allows without logging a call, so a hook that starts it is caught by its answer.
  await writeFile(join(repo, "setup.ts"), `${ALLOW}\n`);
  const logCall = `
    import { appendFileSync } from "node:fs";
    const args = process.argv.slice(2);
    const inputEnv = args[args.indexOf("--tool-input-env") + 1];
    appendFileSync(${JSON.stringify(log)}, JSON.stringify({ args, toolInput: process.env[inputEnv] ?? null, sessionId: process.env.SOMA_SESSION_ID ?? null }) + "\\n");
  `;
  await writeFile(join(repo, "cli.ts"), `${logCall}\n${setup.cli ?? ALLOW}\n`);

  const configPath = join(hooks, "soma-lifecycle.config.json");
  const config = { ...(JSON.parse(await readFile(configPath, "utf8")) as Record<string, unknown>), trustedSomaRepo: repo, grokHome: caseDir };
  if (setup.rawConfig === null) await rm(configPath);
  else await writeFile(configPath, setup.rawConfig ?? JSON.stringify(setup.config?.(config) ?? config));

  await setup.prepare?.(caseDir);

  const env: Record<string, string | undefined> = { ...process.env, HOME: homeDir, USERPROFILE: homeDir, ...setup.env };
  if (setup.env?.GROK_SESSION_ID === undefined) delete env.GROK_SESSION_ID;
  if (setup.env?.SOMA_SESSION_ID === undefined) delete env.SOMA_SESSION_ID;
  const hook = Bun.spawn([process.execPath, join(hooks, "soma-lifecycle.mjs"), setup.event ?? "pre-tool-use"], {
    cwd: caseDir,
    env,
    stdin: new Blob([setup.stdin ?? JSON.stringify(payload)]),
    stdout: "pipe",
    stderr: "ignore",
  });
  const stdout = await new Response(hook.stdout).text();
  const status = await hook.exited;
  const lines = (await readFile(log, "utf8")).split("\n").filter((line) => line !== "");
  return { status, output: JSON.parse(stdout) as HookRun["output"], calls: lines.map((line) => JSON.parse(line) as GuardCall) };
}

const shellCall = (overrides: Record<string, unknown> = {}) => ({
  hookEventName: "pre_tool_use",
  sessionId: SESSION,
  toolName: "Shell",
  toolInput: { command: "ls" },
  cwd: homeDir,
  ...overrides,
});

function optionValues(args: readonly string[], name: string): string[] {
  return args.flatMap((arg, index) => (arg === name ? [args[index + 1]] : []));
}

async function expectDeny(payload: unknown, setup: HookSetup = {}): Promise<HookRun> {
  const run = await runHook(payload, setup);
  expect({ decision: run.output.decision, status: run.status }).toEqual({ decision: "deny", status: 2 });
  expect(run.output.reason?.length ?? 0).toBeGreaterThan(0);
  return run;
}

/** The reason of the block reply for a prompt. What Grok does with that reply is not tested (#1518). */
function blockReason(output: HookRun["output"]): string {
  const reason = output.stopReason ?? "";
  expect(output).toEqual({ continue: false, stopReason: reason, hookSpecificOutput: { hookEventName: "UserPromptSubmit", decision: "block", reason } });
  return reason;
}

describe("what the hook sends to the guard", () => {
  test("each matched tool costs one `policy guard` call that carries the payload", async () => {
    const toolInputs = {
      Shell: { command: "cat VSA.md" },
      Read: { path: "VSA.md" },
      Write: { path: "a.ts", contents: "x" },
      StrReplace: { path: "a.ts", old_string: "x", new_string: "y" },
    };
    const installed = JSON.parse(await readFile(join(installedHooks, "soma-lifecycle.config.json"), "utf8")) as { somaHome: string; privateRoots: string[] };
    const privateRoots = [...installed.privateRoots, join(homeDir, "extra-private")];

    for (const [toolName, toolInput] of Object.entries(toolInputs)) {
      const { output, status, calls } = await runHook(shellCall({ toolName, toolInput }), { config: (config) => ({ ...config, privateRoots }) });
      expect({ toolName, output, status, calls: calls.length }).toEqual({ toolName, output: { decision: "allow" }, status: 0, calls: 1 });
      const [{ args, sessionId, toolInput: sentInput }] = calls;
      expect(args.slice(0, 2)).toEqual(["policy", "guard"]);
      expect(optionValues(args, "--substrate")).toEqual(["grok"]);
      expect(optionValues(args, "--tool-name")).toEqual([toolName]);
      expect(optionValues(args, "--cwd")).toEqual([homeDir]);
      expect(optionValues(args, "--soma-home")).toEqual([installed.somaHome]);
      expect(optionValues(args, "--private-root")).toEqual(privateRoots);
      expect(optionValues(args, "--record")).toEqual(["deny"]);
      expect(JSON.parse(sentInput ?? "")).toEqual(toolInput);
      expect(sessionId).toBe(SESSION);
    }
  }, ROW_TIMEOUT_MS);

  test("snake_case payload keys are read too", async () => {
    const { calls } = await runHook({ session_id: SESSION, tool_name: "Read", tool_input: { path: "a" }, cwd: homeDir });
    expect(optionValues(calls[0].args, "--tool-name")).toEqual(["Read"]);
    expect(JSON.parse(calls[0].toolInput ?? "")).toEqual({ path: "a" });
    expect(calls[0].sessionId).toBe(SESSION);
  }, ROW_TIMEOUT_MS);

  test("the session id falls back to GROK_SESSION_ID, never to an inherited SOMA_SESSION_ID", async () => {
    const withoutSession = shellCall({ sessionId: undefined });
    const fromGrok = await runHook(withoutSession, { env: { GROK_SESSION_ID: SESSION, SOMA_SESSION_ID: OTHER_SESSION } });
    const inherited = await runHook(withoutSession, { env: { SOMA_SESSION_ID: OTHER_SESSION } });
    expect([fromGrok.calls[0].sessionId, inherited.calls[0].sessionId]).toEqual([SESSION, ""]);
  }, ROW_TIMEOUT_MS);

  test("a relative cwd is passed on as it is; a payload without one uses the hook's own", async () => {
    const relative = await runHook(shellCall({ cwd: "work/app" }));
    const absent = await runHook(shellCall({ cwd: undefined }));
    expect(optionValues(relative.calls[0].args, "--cwd")).toEqual(["work/app"]);
    expect(optionValues(absent.calls[0].args, "--cwd")[0]).toStartWith(root);
  }, ROW_TIMEOUT_MS);
});

describe("what the hook makes of the guard's answer", () => {
  const answer = (decision: unknown) => `console.log(JSON.stringify({ decision: ${JSON.stringify(decision)}, reason: "because" }));`;

  test("allow and alert let the call run", async () => {
    for (const decision of ["allow", "alert"]) {
      const { output, status } = await runHook(shellCall(), { cli: answer(decision) });
      expect({ output, status }).toEqual({ output: { decision: "allow" }, status: 0 });
    }
  }, ROW_TIMEOUT_MS);

  test("a warning goes to the model with the allow, and never softens a deny", async () => {
    const warned = (decision: string) => `console.log(JSON.stringify({ decision: "${decision}", reason: "because", warning: "gate is off" }));`;
    for (const decision of ["allow", "alert"]) {
      const { output, status } = await runHook(shellCall(), { cli: warned(decision) });
      expect({ output, status }).toEqual({
        output: { decision: "allow", hookSpecificOutput: { hookEventName: "PreToolUse", additionalContext: "gate is off" } },
        status: 0,
      });
    }
    expect((await expectDeny(shellCall(), { cli: warned("deny") })).output).toEqual({ decision: "deny", reason: "because" });
  }, ROW_TIMEOUT_MS);

  test("deny and ask block with the guard's reason", async () => {
    for (const decision of ["deny", "ask"]) {
      expect((await expectDeny(shellCall(), { cli: answer(decision) })).output.reason).toBe("because");
    }
  }, ROW_TIMEOUT_MS);

  const FAILURES: Record<string, string> = {
    "an unknown decision": answer("maybe"),
    "a decision that is not a string": answer(true),
    "no decision": `console.log("{}");`,
    "a JSON array": `console.log("[]");`,
    "text that is not JSON": `console.log("decision: allow");`,
    "no output": "",
    "an allow on stderr only": `console.error(JSON.stringify({ decision: "allow" }));`,
    "an allow with a non-zero exit": `${ALLOW} process.exit(3);`,
    "a throw": `throw new Error("engine fault");`,
    "a kill after an allow": `${ALLOW} process.kill(process.pid, "SIGKILL"); ${HANG}`,
  };
  for (const [name, cli] of Object.entries(FAILURES)) {
    test(`${name} is a deny`, async () => {
      expect((await expectDeny(shellCall(), { cli })).calls).toHaveLength(1);
    }, ROW_TIMEOUT_MS);
  }

  test("a guard that never exits is a deny, even after it printed an allow", async () => {
    const { output } = await expectDeny(shellCall(), { cli: `${ALLOW} ${HANG}` });
    expect(output.reason).toContain("ETIMEDOUT");
  }, 120_000);
});

describe("a hook that cannot ask the guard denies", () => {
  const SETUPS: Record<string, HookSetup> = {
    "a missing config": { rawConfig: null },
    "a config that is not JSON": { rawConfig: "{" },
    "an empty config": { rawConfig: "" },
    "a null config": { rawConfig: "null" },
    "a config without somaHome": { config: (config) => ({ ...config, somaHome: undefined }) },
    "a config without private roots": { config: (config) => ({ ...config, privateRoots: [] }) },
    "a config without policy markers": { config: (config) => ({ ...config, policyMarkers: [] }) },
    "a bun path that does not exist": { config: (config) => ({ ...config, bunPath: join(root, "no-bun") }) },
    "no bun path": { config: (config) => ({ ...config, bunPath: undefined }) },
    "a soma repo that does not exist": { config: (config) => ({ ...config, trustedSomaRepo: join(root, "no-repo") }) },
    "a soma repo relative to the session's directory": { config: (config) => ({ ...config, trustedSomaRepo: "repo" }) },
    "a soma script that names another file before its own": { script: "bun --preload setup.ts cli.ts" },
    "a soma script with arguments after its file": { script: "bun setup.ts --flag" },
    "a soma script for another runtime": { script: "node setup.ts" },
    "a soma script that is a list": { script: ["bun setup.ts"] },
    "no soma script": { script: undefined },
    "no soma repo": { config: (config) => ({ ...config, trustedSomaRepo: undefined }) },
    "empty stdin": { stdin: "" },
    "stdin that is not JSON": { stdin: "{" },
    "a JSON array on stdin": { stdin: "[]" },
    "a JSON null on stdin": { stdin: "null" },
    "a JSON string on stdin": { stdin: `"Shell"` },
  };
  for (const [name, setup] of Object.entries(SETUPS)) {
    test(name, async () => {
      expect((await expectDeny(shellCall(), setup)).calls).toHaveLength(0);
    }, ROW_TIMEOUT_MS);
  }

  test("a payload that names no tool", async () => {
    for (const toolName of [undefined, null, "", "  ", 7, { name: "Shell" }]) {
      const { calls, output } = await expectDeny(shellCall({ toolName }));
      expect(calls).toHaveLength(0);
      expect(output.reason).toContain("names no tool");
    }
  }, ROW_TIMEOUT_MS);

  test("a tool input that is not an object", async () => {
    for (const toolInput of ["ls", ["ls"], 7]) {
      const { calls, output } = await expectDeny(shellCall({ toolInput }));
      expect(calls).toHaveLength(0);
      expect(output.reason).toContain("tool input");
    }
  }, ROW_TIMEOUT_MS);
});

/** Exact replies: the substrate reads them, so a change to one is a decision and not a side effect. */
describe("what the other events print", () => {
  const print = (value: unknown) => `console.log(${JSON.stringify(typeof value === "string" ? value : JSON.stringify(value))});`;
  const FAIL = `console.error("boom"); process.exitCode = 3;`;
  /** One stub body per command: `policy inspect`, `algorithm classify`, `memory project-index` or `lifecycle`. */
  const commands = (bodies: { inspect?: string; classify?: string; lifecycle?: string; memory?: string }) => `
    if (args[1] === "inspect") { ${bodies.inspect ?? ALLOW} }
    else if (args[0] === "algorithm") { ${bodies.classify ?? print({ mode: "native" })} }
    else if (args[0] === "memory") { ${bodies.memory ?? ""} }
    else { ${bodies.lifecycle ?? ""} }
  `;
  const CONTEXT = "# Soma Startup Context\n\nAssistant: Ada\nPrincipal: Sam\n\n## Active Algorithm Runs\n- one\n";
  const SUMMARY = "Soma: Ada for Sam; 1 active run. Full context is in the projected startup-context.md.";
  const NO_SUMMARY = "Soma: startup context unavailable; read the projected Soma startup context when needed.";
  const contextFile = (caseDir: string) => join(caseDir, "skills", "soma", "startup-context.md");
  const withContext = (caseDir: string) => writeFile(contextFile(caseDir), CONTEXT);
  const PROMPT = { hookEventName: "user_prompt_submit", sessionId: SESSION, prompt: "build a thing", cwd: homeDir };

  /** Each case has a Soma home of its own, because session-start leaves a guard file in it. */
  async function printed(event: string, setup: HookSetup): Promise<HookRun> {
    const run = await runHook(PROMPT, { event, config: (config) => ({ ...config, somaHome: join(String(config.grokHome), "soma-home") }), ...setup });
    expect(run.status).toBe(0);
    return run;
  }

  test("session-start gives the summary, writes the context and runs once per session", async () => {
    let caseDir = "";
    const { output, calls } = await printed("session-start", {
      cli: commands({ lifecycle: print(`noise\n${CONTEXT}`), memory: print("# Soma Project Memory: app") }),
      prepare: (dir) => {
        caseDir = dir;
      },
    });
    expect(output).toEqual({ continue: true, hookSpecificOutput: { hookEventName: "SessionStart", additionalContext: `${SUMMARY}\n\n# Soma Project Memory: app` } });
    expect(await readFile(contextFile(caseDir), "utf8")).toBe(CONTEXT);
    expect(calls.map(({ args }) => args.slice(0, 2))).toEqual([["lifecycle", "session-start"], ["memory", "project-index"]]);
    expect(optionValues(calls[1].args, "--cwd")).toEqual([PROMPT.cwd]);
    expect([optionValues(calls[0].args, "--substrate"), optionValues(calls[0].args, "--session-id")]).toEqual([["grok"], [SESSION]]);

    const again = await printed("session-start", { config: (config) => ({ ...config, somaHome: join(caseDir, "soma-home") }) });
    expect(again.output).toEqual({ continue: true, systemMessage: `Soma session-start already handled for session ${SESSION}.` });
    expect(again.calls).toEqual([]);
  }, ROW_TIMEOUT_MS);

  test("a session guard older than a week no longer counts", async () => {
    const { output } = await printed("session-start", {
      cli: commands({ lifecycle: print(CONTEXT) }),
      prepare: async (caseDir) => {
        const guards = join(caseDir, "soma-home", "memory", "STATE", "grok-session-guards");
        await mkdir(guards, { recursive: true });
        await writeFile(join(guards, `${SESSION}.json`), "{}");
        await utimes(join(guards, `${SESSION}.json`), new Date(0), new Date(0));
      },
    });
    expect(output.hookSpecificOutput?.additionalContext).toBe(SUMMARY);
  }, ROW_TIMEOUT_MS);

  test("session-start falls back to the projected context when the lifecycle command fails", async () => {
    for (const [prepare, additionalContext] of [[withContext, SUMMARY], [undefined, NO_SUMMARY]] as const) {
      const { output } = await printed("session-start", { cli: FAIL, prepare });
      expect(output).toEqual({
        continue: true,
        systemMessage: "Soma lifecycle hook fell back to projected startup context.",
        hookSpecificOutput: { hookEventName: "SessionStart", additionalContext },
      });
    }
  }, ROW_TIMEOUT_MS);

  test("algorithm-updated and session-end report how the lifecycle command went", async () => {
    for (const event of ["algorithm-updated", "session-end"]) {
      const { output, calls } = await printed(event, {});
      expect(output).toEqual({ continue: true, systemMessage: `Soma lifecycle ${event} handled.` });
      expect(calls.map(({ args }) => args.slice(0, 2))).toEqual([["lifecycle", event]]);
      const failed = await printed(event, { cli: FAIL });
      expect(failed.output).toEqual({ continue: true, systemMessage: expect.stringContaining(`Soma lifecycle hook failed for ${event}`) });
    }
  }, ROW_TIMEOUT_MS);

  test("pre-compact records the observed Algorithm state", async () => {
    const { output, calls } = await printed("pre-compact", {});
    expect(output).toEqual({ continue: true, systemMessage: "Soma pre-compact persisted active Algorithm state." });
    expect(calls.map(({ args }) => args.slice(0, 2))).toEqual([["lifecycle", "algorithm-observed"]]);
    expect((await printed("pre-compact", { cli: FAIL })).output).toEqual({
      continue: true,
      systemMessage: "Soma pre-compact persist failed; active Algorithm state may be stale after compaction.",
    });
  }, ROW_TIMEOUT_MS);

  test("post-compact gives the projected summary without running soma", async () => {
    for (const [prepare, additionalContext] of [[withContext, SUMMARY], [undefined, NO_SUMMARY]] as const) {
      const { output, calls } = await printed("post-compact", { prepare });
      expect(output).toEqual({ continue: true, hookSpecificOutput: { hookEventName: "PostCompact", additionalContext } });
      expect(calls).toEqual([]);
    }
  }, ROW_TIMEOUT_MS);

  test("an event the hook does not know lets the session go on", async () => {
    expect((await printed("bogus", {})).output).toEqual({ continue: true });
  }, ROW_TIMEOUT_MS);

  test("a prompt gets a note only when it is classified as Algorithm work, and the classification is not recorded", async () => {
    const { output, calls } = await printed("prompt-submit", { cli: commands({ classify: print({ mode: "algorithm", effort: "E3", source: "rules" }) }) });
    expect(output).toEqual({
      continue: true,
      hookSpecificOutput: {
        hookEventName: "UserPromptSubmit",
        additionalContext: [
          "Soma: ALGORITHM E3 (rules). This prompt classified as ALGORITHM.",
          "Use the seven-phase rendering contract from `~/.grok/skills/the-algorithm/SKILL.md`.",
          "Emit each phase banner verbatim before producing that phase's content.",
        ].join("\n"),
      },
    });
    expect(calls.map(({ args }) => args.slice(0, 2))).toEqual([["policy", "inspect"], ["algorithm", "classify"]]);
    expect(calls[1].args).toEqual(["algorithm", "classify", "--prompt", PROMPT.prompt, "--json"]);
    expect((await printed("prompt-submit", { cli: commands({}) })).output).toEqual({ continue: true });
  }, ROW_TIMEOUT_MS);

  test("a failed classification lets the prompt go on with a note", async () => {
    expect((await printed("prompt-submit", { cli: commands({ classify: FAIL }) })).output).toEqual({
      continue: true,
      hookSpecificOutput: {
        hookEventName: "UserPromptSubmit",
        additionalContext: "Soma prompt classification failed; if this prompt is substantial, use the-algorithm manually. boom\n",
      },
    });
  }, ROW_TIMEOUT_MS);

  test("a refused prompt is answered with a block and reaches no other command", async () => {
    for (const decision of ["deny", "ask"]) {
      const { output, calls } = await printed("prompt-submit", { cli: commands({ inspect: print({ decision, reason: "because" }) }) });
      expect(blockReason(output)).toBe("because");
      expect(calls).toHaveLength(1);
    }
  }, ROW_TIMEOUT_MS);

  test("a prompt whose inspection fails is answered with a block", async () => {
    for (const inspect of [FAIL, print("text"), print({}), " "]) {
      const { output, calls } = await printed("prompt-submit", { cli: commands({ inspect }) });
      expect(blockReason(output)).toStartWith("Soma runtime policy inspection ");
      expect(calls).toHaveLength(1);
    }
  }, ROW_TIMEOUT_MS);
});

/** Grok runs a tool call whose hook crashes, so a file beside the hook that does not load must still end in a printed deny. */
describe("a file the hook loads", () => {
  const damaged = (name: string, content: string | null, event: string, setup: HookSetup = {}) =>
    runHook(shellCall({ prompt: "hello" }), {
      ...setup,
      event,
      prepare: (caseDir) => (content === null ? rm(join(caseDir, "hooks", name)) : writeFile(join(caseDir, "hooks", name), content)),
    });

  const DAMAGE: [string, string | null][] = [
    ["is missing", null],
    ["has a syntax error", "export const broken = ;\n"],
    ["throws while it loads", 'throw new Error("damaged");\n'],
    ["throws a value without text", "throw Object.create(null);\n"],
    ["is empty", ""],
    ["exports the wrong types", "export const answerHook = {}, grokHook = () => {}, runSomaFeedbackCapture = {};\n"],
    ["exports nulls", "export const answerHook = null, grokHook = null, runSomaFeedbackCapture = null;\n"],
  ];

  describe.each(["soma-hook-steps.mjs", "grok-hook-entry.mjs", "soma-feedback-capture.mjs"])("%s", (name) => {
    test.each(DAMAGE)("ends in a deny, a block or a message when it %s", async (_state, content) => {
      const call = await damaged(name, content, "pre-tool-use");
      expect({ ...call, output: { ...call.output, reason: "" } }).toEqual({ status: 2, output: { decision: "deny", reason: "" }, calls: [] });
      expect(call.output.reason).toStartWith("Soma policy guard failed closed: cannot load ");
      expect(call.output.reason).toContain(name);

      const prompt = await damaged(name, content, "prompt-submit");
      expect({ status: prompt.status, calls: prompt.calls }).toEqual({ status: 0, calls: [] });
      expect(blockReason(prompt.output)).toStartWith("Soma runtime policy inspection failed closed: cannot load ");

      const start = await damaged(name, content, "session-start");
      expect(start).toEqual({
        status: 0,
        output: { continue: true, systemMessage: expect.stringContaining("Soma hook session-start failed: cannot load ") },
        calls: [],
      });
    }, ROW_TIMEOUT_MS);
  });

  const steps = (answerHook: string) => `export const answerHook = ${answerHook};\n`;

  test.each([
    ["nothing", "() => undefined"],
    ["text", '() => "allow"'],
    ["an empty reply", "() => ({})"],
    ["an empty object to print", "() => ({ stdout: {} })"],
    ["the reply that lets other events go on", "() => ({ stdout: { continue: true } })"],
    ["a decision it does not know", '() => ({ stdout: { decision: "maybe" } })'],
    ["a deny the launcher did not make", '() => ({ stdout: { decision: "deny" } })'],
    ["the refusal of a prompt", '(adapter) => adapter.refusePrompt("no")'],
    ["an allow with a failed exit", '() => ({ stdout: { decision: "allow" }, exitCode: 1 })'],
    ["a reply that is no JSON", '() => ({ stdout: { decision: "allow", size: 1n } })'],
  ])("shared steps that return %s end in a deny", async (_name, answerHook) => {
    const { status, output } = await damaged("soma-hook-steps.mjs", steps(answerHook), "pre-tool-use");
    expect({ status, decision: output.decision }).toEqual({ status: 2, decision: "deny" });
    expect(output.reason).toStartWith("Soma policy guard failed closed: ");
  }, ROW_TIMEOUT_MS);

  test.each([
    ["nothing", "() => undefined"],
    ["an empty object to print", "() => ({ stdout: {} })"],
    ["the refusal of a tool call", '(adapter) => adapter.deny("no")'],
    ["a tool call's allow", '() => ({ stdout: { decision: "allow" } })'],
  ])("shared steps that return %s end in a block for a prompt", async (_name, answerHook) => {
    const { output } = await damaged("soma-hook-steps.mjs", steps(answerHook), "prompt-submit");
    expect(blockReason(output)).toStartWith("Soma runtime policy inspection failed closed: ");
  }, ROW_TIMEOUT_MS);
});

/** A check that did not happen may not count as passed. */
describe("what nobody could check", () => {
  test("a falsy tool input is refused, not judged as an empty one", async () => {
    for (const toolInput of ["", false, 0]) {
      const { calls, output } = await expectDeny(shellCall({ toolInput }));
      expect(calls).toHaveLength(0);
      expect(output.reason).toContain("tool input");
    }
    // A call without arguments is the guard's to judge.
    expect(JSON.parse((await runHook(shellCall({ toolInput: null }))).calls[0].toolInput ?? "")).toEqual({});
  }, ROW_TIMEOUT_MS);

  test("a prompt whose payload has no text to inspect is answered with a block", async () => {
    for (const stdin of ["{", "[]", "{}", JSON.stringify({ prompt: { text: "hello" } })]) {
      const { output, calls } = await runHook(undefined, { event: "prompt-submit", stdin });
      expect(blockReason(output)).toStartWith("Soma runtime policy inspection failed closed: ");
      expect(calls).toEqual([]);
    }
  }, ROW_TIMEOUT_MS);

  test("a prompt is answered with a block when the inspection's decision is unknown or comes on stderr only", async () => {
    for (const cli of [`console.log('{"decision":"maybe"}');`, `console.error('{"decision":"allow"}');`]) {
      const { output, calls } = await runHook({ prompt: "hello" }, { event: "prompt-submit", cli });
      expect(blockReason(output)).toStartWith("Soma runtime policy inspection failed closed: ");
      expect(calls).toHaveLength(1);
    }
  }, ROW_TIMEOUT_MS);

  test("a config nobody can read ends in a block for a prompt and a message for the other events", async () => {
    const prompt = await runHook({ prompt: "hello" }, { event: "prompt-submit", rawConfig: "{" });
    expect(blockReason(prompt.output)).toContain("soma-lifecycle.config.json");
    const end = await runHook({}, { event: "session-end", rawConfig: null });
    expect(end.output).toEqual({ continue: true, systemMessage: expect.stringContaining("soma-lifecycle.config.json") });
  }, ROW_TIMEOUT_MS);

  test("a refusal always carries text", async () => {
    for (const reason of [{}, 7, " \n", "\u0000"]) {
      const cli = `console.log(${JSON.stringify(JSON.stringify({ decision: "deny", reason }))});`;
      const texts = [(await expectDeny(shellCall(), { cli })).output.reason, blockReason((await runHook({ prompt: "hello" }, { event: "prompt-submit", cli })).output)];
      expect(texts).toEqual(Array(2).fill("Soma refused this and gave no readable reason."));
    }
    const half = `console.log(${JSON.stringify('{"decision":"deny","reason":"cut \\ud83d"}')});`;
    const reason = (await expectDeny(shellCall(), { cli: half })).output.reason ?? "";
    // Compared as a number: Bun's text matchers take half a pair for U+FFFD.
    expect(reason.charCodeAt(reason.length - 1)).toBe(0xfffd);
  }, ROW_TIMEOUT_MS);
});
