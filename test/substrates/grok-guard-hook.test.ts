/**
 * Grok's PreToolUse hook as a translator around one `soma policy guard` call
 * (#1460, step 3). A stub soma repo stands in for the CLI, so these rows pin
 * what the hook sends and what it makes of each answer. The real decisions are
 * covered by `grok-hook.test.ts` and `test/policy/tool-dialect-hook-parity.test.ts`.
 *
 * Grok allows a call whose hook fails, so every failure must end in a printed deny.
 */
import { realpathSync } from "node:fs";
import { cp, mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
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
  output: { decision?: string; reason?: string; hookSpecificOutput?: { hookEventName: string; additionalContext: string } };
  calls: GuardCall[];
}

interface HookSetup {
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
  const config = { ...(JSON.parse(await readFile(configPath, "utf8")) as Record<string, unknown>), trustedSomaRepo: repo };
  if (setup.rawConfig === null) await rm(configPath);
  else await writeFile(configPath, setup.rawConfig ?? JSON.stringify(setup.config?.(config) ?? config));

  const env: Record<string, string | undefined> = { ...process.env, HOME: homeDir, USERPROFILE: homeDir, ...setup.env };
  if (setup.env?.GROK_SESSION_ID === undefined) delete env.GROK_SESSION_ID;
  if (setup.env?.SOMA_SESSION_ID === undefined) delete env.SOMA_SESSION_ID;
  const hook = Bun.spawn([process.execPath, join(hooks, "soma-lifecycle.mjs"), "pre-tool-use"], {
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
    expect([fromGrok.calls[0].sessionId, inherited.calls[0].sessionId]).toEqual([SESSION, null]);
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
      expect(output.reason).toContain("tool name");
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
