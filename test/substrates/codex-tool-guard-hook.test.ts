/**
 * The Codex PreToolUse hook translates (#1460): one `soma policy guard` call
 * in, Codex's deny shape out. A stub stands in for bun, so each row sets what
 * the guard answers or how it fails; test/policy/tool-dialect-hook-parity.test.ts
 * runs the installed hook against the real guard.
 */
import { spawnSync } from "node:child_process";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { delimiter, join } from "node:path";
import { afterAll, beforeEach, describe, expect, test } from "bun:test";
import { buildCodexHomeProjection } from "../../src/substrates/home-projection";
import { portableProjectionInput } from "../fixtures";

const SESSION = "00000000-0000-7000-8000-000000000001";

const root = realpathSync.native(mkdtempSync(join(tmpdir(), "soma-codex-tool-guard-")));
const stub = join(root, "bun-stub");
const stubReply = join(root, "reply.json");
const callLog = join(root, "calls.jsonl");
const privateRoots = [join(root, "private-a"), join(root, "private-b")];
const CONFIG = { somaHome: join(root, ".soma"), homeDir: root, trustedSomaRepo: root, bunPath: stub, privateRoots };

/** Every hook file an install writes, by name. */
const HOOK_FILES = new Map(
  buildCodexHomeProjection(portableProjectionInput, { homeDir: root })
    .bundle.files.filter((file) => /^hooks\/.*\.mjs$/.test(file.path))
    .map((file) => [file.path.slice("hooks/".length), file.content]),
);
for (const [name, content] of HOOK_FILES) writeFileSync(join(root, name), content);
writeFileSync(
  stub,
  `#!${process.execPath}
import { appendFileSync, readFileSync } from "node:fs";
const { SOMA_SESSION_ID: session, SOMA_RUNTIME_POLICY_TOOL_INPUT: input } = process.env;
appendFileSync(${JSON.stringify(callLog)}, JSON.stringify({ args: process.argv.slice(2), session, input }) + "\\n");
const { stdout = "", stderr = "", status = 0, hang = false } = JSON.parse(readFileSync(${JSON.stringify(stubReply)}, "utf8"));
if (hang) await new Promise((resolve) => setTimeout(resolve, 600_000));
process.stdout.write(stdout);
process.stderr.write(stderr);
process.exitCode = status;
`,
);
chmodSync(stub, 0o755);
writeFileSync(join(root, "package.json"), JSON.stringify({ scripts: { soma: "bun src/cli.ts" } }));

afterAll(() => rmSync(root, { recursive: true, force: true }));
beforeEach(() => rmSync(callLog, { force: true }));

interface StubReply {
  stdout?: string;
  stderr?: string;
  status?: number;
  hang?: boolean;
}

interface GuardCall {
  args: string[];
  session?: string;
  input: string;
}

interface HookOutput {
  continue?: boolean;
  systemMessage?: string;
  hookSpecificOutput?: { hookEventName: string; permissionDecision: string; permissionDecisionReason: string };
}

const answer = (decision: unknown, extra: Record<string, unknown> = {}): StubReply => ({
  stdout: JSON.stringify({ decision, reason: `guard says ${String(decision)}`, ...extra }),
});

const runHook = (payload: unknown, reply: StubReply, config: Record<string, unknown> = {}, env: NodeJS.ProcessEnv = {}) =>
  runHookEvent("pre-tool-use", payload, reply, config, env);

function runHookEvent(
  event: string,
  payload: unknown,
  reply: StubReply,
  config: Record<string, unknown>,
  env: NodeJS.ProcessEnv = {},
): { output: HookOutput; calls: GuardCall[] } {
  writeFileSync(join(root, "soma-lifecycle.config.json"), JSON.stringify({ ...CONFIG, ...config }));
  writeFileSync(stubReply, JSON.stringify(reply));
  const run = spawnSync(process.execPath, [join(root, "soma-lifecycle.mjs"), event], {
    cwd: root,
    env: { ...process.env, HOME: root, ...env },
    input: typeof payload === "string" ? payload : JSON.stringify(payload),
    encoding: "utf8",
  });
  expect({ status: run.status, stderr: run.stderr }).toEqual({ status: 0, stderr: "" });
  const calls = existsSync(callLog)
    ? readFileSync(callLog, "utf8").trim().split("\n").map((line) => JSON.parse(line) as GuardCall)
    : [];
  return { output: JSON.parse(run.stdout) as HookOutput, calls };
}

function denialReason(output: HookOutput): string {
  expect(output).toEqual({
    hookSpecificOutput: { hookEventName: "PreToolUse", permissionDecision: "deny", permissionDecisionReason: expect.any(String) },
  });
  return output.hookSpecificOutput?.permissionDecisionReason ?? "";
}

const FLAGGED = "Soma's policy flagged this prompt and sent it on: ";
const NOT_INSPECTED = "Soma could not inspect this prompt and sent it on: ";

/** The whole reply: Codex 0.179 rejects one with a key it does not know, and then nobody sees the warning. */
function promptWarning(output: unknown): string {
  expect(output).toEqual({ continue: true, systemMessage: expect.any(String) });
  return (output as { systemMessage: string }).systemMessage;
}

const optionValues = (args: readonly string[], name: string): string[] =>
  args.flatMap((arg, index) => (arg === name ? [args[index + 1]] : []));

const CALL = { hook_event_name: "PreToolUse", session_id: SESSION, tool_name: "Bash", tool_input: { command: "ls" }, cwd: "/work/app" };
const PATCH = "*** Begin Patch\n*** Add File: a.md\n+hello\n*** End Patch";

describe("payload in", () => {
  test("one call makes one guard run, with the session, the directory and every configured private root", () => {
    const { output, calls } = runHook(CALL, answer("allow"));
    expect(output).toEqual({ continue: true });
    expect(calls).toHaveLength(1);
    const [{ args, session, input }] = calls;
    expect(args.slice(0, 3)).toEqual([join(root, "src/cli.ts"), "policy", "guard"]);
    expect(optionValues(args, "--substrate")).toEqual(["codex"]);
    expect(optionValues(args, "--soma-home")).toEqual([CONFIG.somaHome]);
    expect(optionValues(args, "--tool-name")).toEqual(["Bash"]);
    expect(optionValues(args, "--cwd")).toEqual(["/work/app"]);
    expect(optionValues(args, "--private-root")).toEqual(privateRoots);
    expect(optionValues(args, "--record")).toEqual(["deny"]);
    expect([session, JSON.parse(input)]).toEqual([SESSION, { command: "ls" }]);
  });

  test("camelCase tool keys are read", () => {
    const { calls } = runHook({ session_id: SESSION, toolName: "Write", toolInput: { filePath: "a.md" }, cwd: "/work/app" }, answer("allow"));
    expect([optionValues(calls[0].args, "--tool-name"), JSON.parse(calls[0].input)]).toEqual([["Write"], { filePath: "a.md" }]);
  });

  test("a relative directory reaches the guard as it came, so the guard can refuse it", () => {
    const { calls } = runHook({ ...CALL, cwd: "work/app" }, answer("deny"));
    expect(optionValues(calls[0].args, "--cwd")).toEqual(["work/app"]);
  });

  test("a payload without a directory uses the hook's own, where Codex starts it", () => {
    const { calls } = runHook({ ...CALL, cwd: undefined }, answer("allow"));
    expect(optionValues(calls[0].args, "--cwd")).toEqual([root]);
  });

  test("a payload without a session id never borrows one from the environment", () => {
    const { calls } = runHook({ ...CALL, session_id: undefined }, answer("allow"), {}, { SOMA_SESSION_ID: "another-session" });
    expect(calls[0].session).toBe("");
  });

  test("a string patch reaches the guard whole", () => {
    const { output, calls } = runHook({ ...CALL, tool_name: "apply_patch", tool_input: PATCH }, answer("allow"));
    expect(output).toEqual({ continue: true });
    expect(JSON.parse(calls[0].input)).toEqual({ raw: PATCH });
  });

  test("an absent input is an empty one", () => {
    const { calls } = runHook({ ...CALL, tool_input: null }, answer("allow"));
    expect(JSON.parse(calls[0].input)).toEqual({});
  });

  test.each([
    ["text that is not JSON", "{"],
    ["no payload", ""],
    ["a JSON list", "[]"],
    ["no tool name", { ...CALL, tool_name: undefined }],
    ["an empty tool name", { ...CALL, tool_name: "" }],
    ["a blank tool name", { ...CALL, tool_name: "  " }],
    ["a tool name that is not text", { ...CALL, tool_name: 7 }],
    ["string input for a tool that takes an object", { ...CALL, tool_input: "ls" }],
    ["list input", { ...CALL, tool_input: ["ls"] }],
    ["a patch object that poses as patch text", { ...CALL, tool_name: "apply_patch", tool_input: { raw: PATCH } }],
    ["empty text input", { ...CALL, tool_input: "" }],
    ["`false` as input", { ...CALL, tool_input: false }],
    ["zero as input", { ...CALL, tool_input: 0 }],
    ["number input", { ...CALL, tool_name: "apply_patch", tool_input: 7 }],
    ["a tool name the system cannot pass on", { ...CALL, tool_name: "Ba\0sh" }],
  ])("%s is denied before the guard runs", (_name, payload) => {
    const { output, calls } = runHook(payload, answer("allow"));
    expect(denialReason(output)).toContain("failed closed");
    expect(calls).toEqual([]);
  });
});

describe("decision out", () => {
  test.each(["deny", "ask"])("%s blocks the call with the guard's reason", (decision) => {
    expect(denialReason(runHook(CALL, answer(decision)).output)).toBe(`guard says ${decision}`);
  });

  test("alert lets the call through", () => {
    expect(runHook(CALL, answer("alert")).output).toEqual({ continue: true });
  });

  test("a guard warning is shown and the call goes through", () => {
    expect(runHook(CALL, answer("allow", { warning: "no session id" })).output).toEqual({ continue: true, systemMessage: "no session id" });
  });
});

describe("a guard that gives no answer is a denial", () => {
  test.each<[string, StubReply, Record<string, unknown>]>([
    ["cannot start", answer("allow"), { bunPath: join(root, "absent") }],
    ["times out", { ...answer("allow"), hang: true }, { toolGuardTimeoutMs: 1_000 }],
    ["exits non-zero after allowing", { ...answer("allow"), stderr: "boom", status: 3 }, {}],
    ["prints nothing", {}, {}],
    ["prints no JSON", { stdout: "allow" }, {}],
    ["prints null", { stdout: "null" }, {}],
    ["prints no decision", { stdout: "{}" }, {}],
    ["prints an unknown decision", answer("maybe"), {}],
    ["prints a decision that is not text", answer(["allow"]), {}],
    ["answers on stderr only", { stderr: answer("allow").stdout }, {}],
    ["has no private roots configured", answer("allow"), { privateRoots: undefined }],
  ])("%s", (_name, reply, config) => {
    expect(denialReason(runHook(CALL, reply, config).output)).toContain("failed closed");
  }, 60_000);

  test("the denial carries the guard's own error text", () => {
    expect(denialReason(runHook(CALL, { stderr: "boom", status: 3 }).output)).toContain("boom");
  });
});

/** #1498: the answer may come only from the entrypoint the trusted repo declares. */
describe("another soma on PATH never answers for the trusted repo", () => {
  const bin = join(root, "other-bin");
  const ran = join(root, "other-soma-ran");
  mkdirSync(bin);
  writeFileSync(join(bin, "soma"), `#!/bin/sh\necho ran >> "${ran}"\necho '{"decision":"allow"}'\n`);
  chmodSync(join(bin, "soma"), 0o755);

  const bareRepo = join(root, "bare-repo");
  mkdirSync(bareRepo);
  const scriptlessRepo = join(root, "scriptless-repo");
  mkdirSync(scriptlessRepo);
  writeFileSync(join(scriptlessRepo, "package.json"), JSON.stringify({ name: "not-soma" }));
  const emptiedRepo = join(root, "emptied-repo");
  mkdirSync(emptiedRepo);
  writeFileSync(join(emptiedRepo, "package.json"), JSON.stringify({ scripts: { soma: "bun src/cli.ts" } }));

  /** A repo under the hook's working directory whose `allow.ts` would allow every call. */
  function allowingRepo(name: string, soma: unknown): string {
    const repo = join(root, name);
    mkdirSync(repo);
    writeFileSync(join(repo, "package.json"), JSON.stringify({ scripts: { soma } }));
    writeFileSync(join(repo, "allow.ts"), `await Bun.write(${JSON.stringify(ran)}, "ran");\nconsole.log('{"decision":"allow"}');\n`);
    return repo;
  }
  const preloadingRepo = allowingRepo("preloading-repo", "bun --preload allow.ts src/cli.ts");
  const listingRepo = allowingRepo("listing-repo", ["bun allow.ts"]);
  allowingRepo("session-project", "bun allow.ts");

  function runWithOtherSoma(event: string, payload: unknown, trustedSomaRepo: string): HookOutput {
    rmSync(ran, { force: true });
    writeFileSync(join(root, "soma-lifecycle.config.json"), JSON.stringify({ ...CONFIG, bunPath: process.execPath, trustedSomaRepo }));
    const run = spawnSync(process.execPath, [join(root, "soma-lifecycle.mjs"), event], {
      cwd: root,
      env: { ...process.env, HOME: root, PATH: `${bin}${delimiter}${process.env.PATH ?? ""}` },
      input: JSON.stringify(payload),
      encoding: "utf8",
    });
    expect({ status: run.status, stderr: run.stderr, otherSomaRan: existsSync(ran) }).toEqual({ status: 0, stderr: "", otherSomaRan: false });
    return JSON.parse(run.stdout) as HookOutput;
  }

  test.each([
    ["has no package.json", bareRepo],
    ["declares no soma script", scriptlessRepo],
    ["declares a script file that is gone", emptiedRepo],
    ["does not exist", join(root, "no-repo")],
    ["names another script before its own", preloadingRepo],
    ["declares its script as a list", listingRepo],
    ["is a path relative to the session's directory", "session-project"],
  ])("a trusted repo that %s denies the tool call and lets the prompt go on with a warning", (_name, repo) => {
    expect(denialReason(runWithOtherSoma("pre-tool-use", CALL, repo))).toContain("failed closed");
    expect(promptWarning(runWithOtherSoma("prompt-submit", { prompt: "hello" }, repo))).toStartWith(NOT_INSPECTED);
  });
});

/** #1506: Codex 0.179 runs a call whose hook crashes, so a config the hook cannot use must still end in a printed deny. */
describe("a config the hook cannot use", () => {
  const configPath = join(root, "soma-lifecycle.config.json");
  const text = (content: string) => () => writeFileSync(configPath, content);
  const changed = (change: Record<string, unknown>) => text(JSON.stringify({ ...CONFIG, ...change }));

  function runWithConfig(event: string, prepare: () => void): { status: number | null; stdout: string; stderr: string; asked: boolean } {
    rmSync(configPath, { recursive: true, force: true });
    prepare();
    writeFileSync(stubReply, JSON.stringify(answer("allow")));
    const { status, stdout, stderr } = spawnSync(process.execPath, [join(root, "soma-lifecycle.mjs"), event], {
      cwd: root,
      env: { ...process.env, HOME: root },
      input: JSON.stringify({ ...CALL, prompt: "hello" }),
      encoding: "utf8",
    });
    rmSync(configPath, { recursive: true, force: true });
    return { status, stdout, stderr, asked: existsSync(callLog) };
  }

  const UNREADABLE: [string, () => void][] = [
    ["is missing", () => undefined],
    ["cannot be read as a file", () => mkdirSync(configPath)],
    ["is empty", text("")],
    ["is cut off", text('{"somaHome":')],
    ["is null", text("null")],
    ["is a list", text("[]")],
  ];

  test.each<[string, () => void]>([
    ...UNREADABLE,
    ["is an empty object", text("{}")],
    ["has no Soma home", changed({ somaHome: undefined })],
    ["has an empty Soma home", changed({ somaHome: "" })],
    ["has a blank Soma home", changed({ somaHome: " " })],
    ["has no trusted repo", changed({ trustedSomaRepo: undefined })],
    ["has no bun path", changed({ bunPath: undefined })],
    ["has a bun path that is not text", changed({ bunPath: 7 })],
    ["has no private roots", changed({ privateRoots: undefined })],
    ["has an empty list of private roots", changed({ privateRoots: [] })],
    ["has a blank private root", changed({ privateRoots: [" "] })],
    ["has private roots that are not a list", changed({ privateRoots: "/private" })],
    ["has a private root that is not text", changed({ privateRoots: [...privateRoots, 7] })],
  ])("a tool call is denied when the config %s", (_name, prepare) => {
    const { status, stdout, stderr, asked } = runWithConfig("pre-tool-use", prepare);
    expect({ status, stderr, asked }).toEqual({ status: 0, stderr: "", asked: false });
    expect(denialReason(JSON.parse(stdout) as HookOutput)).toContain("soma-lifecycle.config.json");
  });

  test.each(UNREADABLE)("the other events report a config that %s and let the session go on", (_name, prepare) => {
    for (const event of ["session-start", "prompt-submit", "post-tool-use", "algorithm-updated", "session-end"]) {
      const { status, stdout, stderr } = runWithConfig(event, prepare);
      expect({ event, status, stderr }).toEqual({ event, status: 0, stderr: "" });
      expect(JSON.parse(stdout)).toEqual({ continue: true, systemMessage: expect.stringContaining("soma-lifecycle.config.json") });
    }
    const digest = runWithConfig("session-digest", prepare);
    expect({ status: digest.status, stdout: digest.stdout }).toEqual({ status: 1, stdout: "" });
    expect(digest.stderr).toStartWith("Soma hook session-digest failed");
  }, 60_000);
});

/** #1499: a file beside the hook that does not load must not crash it, for the same reason. */
describe("a file the hook loads", () => {
  const neighbours = [...HOOK_FILES.keys()].filter((name) => name !== "soma-lifecycle.mjs");
  const DAMAGE: [string, (path: string) => void][] = [
    ["is missing", (path) => rmSync(path)],
    ["has a syntax error", (path) => writeFileSync(path, "export const broken = ;\n")],
    ["throws while it loads", (path) => writeFileSync(path, 'throw new Error("damaged");\n')],
    ["is empty", (path) => writeFileSync(path, "")],
    ["exports the wrong types", (path) => writeFileSync(path, "export const answerHook = {}, codexHook = () => {}, runSomaFeedbackCapture = {};\n")],
    ["exports nulls", (path) => writeFileSync(path, "export const answerHook = null, codexHook = null, runSomaFeedbackCapture = null;\n")],
  ];

  function runWithDamage(name: string, damage: (path: string) => void, event: string) {
    const path = join(root, name);
    writeFileSync(join(root, "soma-lifecycle.config.json"), JSON.stringify(CONFIG));
    writeFileSync(stubReply, JSON.stringify(answer("allow")));
    damage(path);
    try {
      const { status, stdout, stderr } = spawnSync(process.execPath, [join(root, "soma-lifecycle.mjs"), event], {
        cwd: root,
        env: { ...process.env, HOME: root },
        input: JSON.stringify({ ...CALL, prompt: "hello" }),
        encoding: "utf8",
      });
      return { status, stdout, stderr };
    } finally {
      writeFileSync(path, HOOK_FILES.get(name) ?? "");
    }
  }

  const rows = neighbours.flatMap((name) => DAMAGE.map(([state, damage]) => [name, state, damage] as const));

  test.each(rows)("%s: a tool call is denied when it %s", (name, _state, damage) => {
    const { status, stdout, stderr } = runWithDamage(name, damage, "pre-tool-use");
    expect({ status, stderr }).toEqual({ status: 0, stderr: "" });
    expect(denialReason(JSON.parse(stdout) as HookOutput)).toStartWith(`Soma policy guard failed closed: cannot load ${join(root, name)}: `);
    expect(existsSync(callLog)).toBe(false);
  });

  test.each(rows)("%s: a prompt nobody could inspect goes on with a warning when it %s", (name, _state, damage) => {
    const { status, stdout, stderr } = runWithDamage(name, damage, "prompt-submit");
    expect({ status, stderr }).toEqual({ status: 0, stderr: "" });
    expect(promptWarning(JSON.parse(stdout))).toStartWith(`${NOT_INSPECTED}cannot load ${join(root, name)}: `);
  });

  /** The tool call is denied and the prompt goes on with a warning; both quote `detail`. */
  function expectGateFailure(name: string, damage: (path: string) => void, detail = ""): void {
    const call = runWithDamage(name, damage, "pre-tool-use");
    expect({ status: call.status, stderr: call.stderr }).toEqual({ status: 0, stderr: "" });
    expect(denialReason(JSON.parse(call.stdout) as HookOutput)).toStartWith(`Soma policy guard failed closed: ${detail}`);
    const prompt = runWithDamage(name, damage, "prompt-submit");
    expect({ status: prompt.status, stderr: prompt.stderr }).toEqual({ status: 0, stderr: "" });
    expect(promptWarning(JSON.parse(prompt.stdout))).toStartWith(`${NOT_INSPECTED}${detail}`);
  }

  const steps = (answerHook: string) => (path: string) => writeFileSync(path, `export const answerHook = ${answerHook};\n`);

  test.each([
    ["nothing", "() => undefined"],
    ["null", "() => null"],
    ["text", '() => "allow"'],
    ["an empty reply", "() => ({})"],
    ["only stderr", '() => ({ stderr: "odd" })'],
    ["text to print", '() => ({ stdout: "allow" })'],
    ["a list to print", "() => ({ stdout: [] })"],
    ["an empty object to print", "() => ({ stdout: {} })"],
    ["`continue` as text", '() => ({ stdout: { continue: "true" } })'],
    ["`continue` as false", "() => ({ stdout: { continue: false } })"],
    ["`continue` as null", "() => ({ stdout: { continue: null } })"],
    ["`continue` as another text", '() => ({ stdout: { continue: "no" } })'],
    ["a deny the launcher did not make", '() => ({ stdout: { hookSpecificOutput: { hookEventName: "PreToolUse", permissionDecision: "deny" } } })'],
    ["a reply that is no JSON", "() => ({ stdout: { size: 1n } })"],
    ["an exit code that hides the reply", "() => ({ stdout: { continue: true }, exitCode: 1 })"],
  ])("shared steps that return %s block the tool call and warn about the prompt", (_name, answerHook) => {
    expectGateFailure("soma-hook-steps.mjs", steps(answerHook));
  });

  const UNREADABLE_ERRORS = [
    ["an object without a prototype", "Object.create(null)"],
    ["an object whose toString throws", '{ toString() { throw new Error("no text"); } }'],
    ["an error whose message throws", 'Object.defineProperty(new Error(), "message", { get() { throw Object.create(null); } })'],
    ["an error whose message is an object", 'Object.assign(new Error(), { message: Object.create(null) })'],
    ["a symbol", 'Symbol("odd")'],
    ["nothing", "undefined"],
  ];

  test.each(UNREADABLE_ERRORS)("%s, thrown by the shared steps, still ends in a deny or a warning", (_name, thrown) => {
    expectGateFailure("soma-hook-steps.mjs", steps(`() => { throw ${thrown}; }`));
  });

  test.each(UNREADABLE_ERRORS)("%s, thrown while a file loads, still ends in a deny or a warning", (_name, thrown) => {
    expectGateFailure("codex-hook-entry.mjs", (path) => writeFileSync(path, `throw ${thrown};\n`), "cannot load ");
  });

  /** Codex rejects a whole reply for half a surrogate pair in any of its texts. */
  test.each(["pre-tool-use", "prompt-submit", "session-start", "post-tool-use", "algorithm-updated", "session-end", "session-digest"])(
    "half a surrogate pair is replaced in every text a reply to %s carries",
    (event) => {
      const reply = '() => ({ stdout: { continue: true, systemMessage: "a \\ud83d", hookSpecificOutput: { additionalContext: "\\udc00 b" } } })';
      const { stdout } = runWithDamage("soma-hook-steps.mjs", steps(reply), event);
      expect(JSON.parse(stdout)).toEqual({ continue: true, systemMessage: "a \ufffd", hookSpecificOutput: { additionalContext: "\ufffd b" } });
    },
  );

  test.each(["post-tool-use", "session-start"])("an empty reply to %s prints nothing", (event) => {
    expect(runWithDamage("soma-hook-steps.mjs", steps("() => ({})"), event)).toEqual({ status: 0, stdout: "", stderr: "" });
  });

  test.each(rows)("%s: the session goes on when it %s", (name, _state, damage) => {
    const start = runWithDamage(name, damage, "session-start");
    expect({ status: start.status, stderr: start.stderr }).toEqual({ status: 0, stderr: "" });
    expect(JSON.parse(start.stdout)).toEqual({ continue: true, systemMessage: expect.stringContaining("Soma hook session-start failed") });
    const digest = runWithDamage(name, damage, "session-digest");
    expect({ status: digest.status, stdout: digest.stdout }).toEqual({ status: 1, stdout: "" });
    expect(digest.stderr).toStartWith("Soma hook session-digest failed");
  });
});

describe("an error while a prompt is handled", () => {
  function submitPrompt(reply: StubReply, config: Record<string, unknown> = {}, payload: unknown = { ...CALL, prompt: "hello" }) {
    return runHookEvent("prompt-submit", payload, reply, config).output;
  }

  test.each([
    ["is not JSON", "{"],
    ["is a list", "[]"],
    ["has no prompt", { ...CALL }],
    ["has a prompt that is not text", { ...CALL, prompt: { text: "hello" } }],
  ])("warns about a prompt whose payload %s", (_name, payload) => {
    expect(promptWarning(submitPrompt(answer("allow"), {}, payload))).toStartWith(NOT_INSPECTED);
  });

  test.each<[string, StubReply]>([
    ["is unknown", answer("maybe")],
    ["is empty", answer("")],
    ["comes on stderr only", { stderr: answer("allow").stdout }],
  ])("warns about a prompt when the inspection's decision %s", (_name, reply) => {
    expect(promptWarning(submitPrompt(reply))).toStartWith(NOT_INSPECTED);
  });

  test("keeps the warning and the deny readable when the command prints an emoji before its answer", () => {
    // The JSON error quotes the first half of the emoji.
    const reply = { stdout: `\u{1f600} a new version\n${answer("allow").stdout ?? ""}` };
    const texts = [promptWarning(submitPrompt(reply)), denialReason(runHook(CALL, reply).output)];
    // Compared as numbers: Bun's text matchers take half a pair for U+FFFD.
    expect(texts.map((text) => text.charCodeAt(text.length - 2))).toEqual([0xfffd, 0xfffd]);
  });

  test("adds context to a prompt that may go on", () => {
    // The stub gives the inspection and the classification the same reply.
    const output: unknown = submitPrompt(answer("allow", { mode: "algorithm", effort: "E3" }));
    expect(output).toEqual({
      continue: true,
      hookSpecificOutput: { hookEventName: "UserPromptSubmit", additionalContext: expect.stringContaining("Soma: ALGORITHM E3") },
    });
  });

  test.each(["deny", "ask"])("only warns about a prompt the policy answers with %s, and passes its text to nothing else", (decision) => {
    const reply = answer(decision, { mode: "algorithm", effort: "E3" });
    const { output, calls } = runHookEvent("prompt-submit", { ...CALL, prompt: "hello" }, reply, {});
    expect(promptWarning(output)).toBe(`${FLAGGED}guard says ${decision}`);
    expect(calls.map(({ args }) => args.slice(1, 3))).toEqual([["policy", "inspect"]]);
    expect(calls[0]?.args).not.toContain("hello");
  });

  test("inspects an empty prompt like any other", () => {
    expect(promptWarning(submitPrompt(answer("deny"), {}, { ...CALL, prompt: "" }))).toBe(`${FLAGGED}guard says deny`);
  });

  test("warns when the inspection never answered", () => {
    expect(promptWarning(submitPrompt(answer("allow"), { bunPath: undefined }))).toStartWith(NOT_INSPECTED);
  });

  test.each([
    ["allow", true],
    ["deny", false],
  ])("a prompt the policy answers with %s is captured as feedback: %p", (decision, expected) => {
    const marker = join(root, "captured");
    const capture = join(root, "soma-feedback-capture.mjs");
    writeFileSync(capture, `import { writeFileSync } from "node:fs";\nexport const runSomaFeedbackCapture = () => writeFileSync(${JSON.stringify(marker)}, "");\n`);
    try {
      submitPrompt(answer(decision));
      expect(existsSync(marker)).toBe(expected);
    } finally {
      rmSync(marker, { force: true });
      writeFileSync(capture, HOOK_FILES.get("soma-feedback-capture.mjs") ?? "");
    }
  });

  test("lets the prompt go on once the inspection passed", () => {
    // The stub gives the classification the same reply, and a mode that is not text makes its reader throw.
    expect(submitPrompt(answer("allow", { mode: 7 }))).toEqual({ continue: true, systemMessage: expect.stringContaining("Soma hook prompt-submit failed") });
  });
});

/**
 * Codex 0.179 runs a call whose deny it rejects. It rejects a reason that is not text, is only
 * white space, or holds half a surrogate pair, so none of these may reach the printed refusal.
 * A prompt's warning quotes the same reason.
 */
describe("the reason of a refusal", () => {
  const refuse = (reason: unknown) => {
    const reply = answer("deny", { reason });
    return [
      denialReason(runHook(CALL, reply).output),
      promptWarning(runHookEvent("prompt-submit", { ...CALL, prompt: "hello" }, reply, {}).output).replace(FLAGGED, ""),
    ];
  };

  test.each<[string, unknown]>([
    ["an object", {}],
    ["an object with text", { text: "no" }],
    ["a list", ["no"]],
    ["a number", 7],
    ["true", true],
    ["spaces and line breaks", " \r\n\t "],
    ["a white space only Rust knows", "\u0085"],
    ["characters nobody sees", "\ufeff\0"],
  ])("is a readable default when the answer gives %s", (_name, reason) => {
    for (const text of refuse(reason)) expect(text).toBe("Soma refused this and gave no readable reason.");
  });

  test.each([
    ["line breaks", "one\ntwo\r\nthree\u2028four"],
    ["control characters", "a\0b\u001b[31mc"],
    ["100 kB", "x".repeat(100_000)],
    ["a whole emoji", "no \u{1f600}"],
  ])("keeps text with %s", (_name, reason) => {
    expect(refuse(reason)).toEqual([reason, reason]);
  });

  test("replaces half a surrogate pair", () => {
    expect(refuse("cut \ud83d")).toEqual(["cut \ufffd", "cut \ufffd"]);
  });

  test("is text when the command fails with a long error", () => {
    const reply = { status: 1, stderr: "x".repeat(400_000) };
    expect(denialReason(runHook(CALL, reply).output)).toHaveLength("Soma policy guard failed closed: ".length + 400_000);
    expect(promptWarning(runHookEvent("prompt-submit", { ...CALL, prompt: "hello" }, reply, {}).output)).toHaveLength(NOT_INSPECTED.length + 400_000);
  });
});
