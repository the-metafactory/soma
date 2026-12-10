import { afterEach, beforeEach, expect, test } from "bun:test";
import { appendFile, mkdtemp, readFile, readdir, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { memoryIntentionActor, parseMemoryArgs } from "../src/cli/memory";
import { writeMemoryIntention } from "../src/memory/index";

let homeDir: string;
let env: NodeJS.ProcessEnv;
const CLI = resolve(import.meta.dir, "../src/cli.ts");
const store = () => join(homeDir, ".soma", "memory", "INTENTIONS");

beforeEach(async () => {
  homeDir = await mkdtemp(join(tmpdir(), "soma-intentions-cli-"));
  env = { ...process.env, HOME: homeDir, SOMA_HOME: join(homeDir, ".soma") };
  delete env.RANGER_JOURNAL_PATH;
  delete env.CLAUDE_CODE_ENTRYPOINT;
});
afterEach(async () => { await rm(homeDir, { recursive: true, force: true }); });

async function cli(args: string[], actorEnv: NodeJS.ProcessEnv = env) {
  const child = Bun.spawn([process.execPath, CLI, "memory", ...args], { env: actorEnv, stdout: "pipe", stderr: "pipe" });
  const [code, stdout, stderr] = await Promise.all([child.exited, new Response(child.stdout).text(), new Response(child.stderr).text()]);
  return { code, stdout: stdout.trim(), stderr: stderr.trim() };
}

const writeArgs = ["intend", "--trigger", "station refactor", "--body", "Ask about the docking timer", "--origin", "principal", "--project", "soma"];
async function readId(): Promise<string> {
  const file = (await readdir(store())).find((name) => name.endsWith(".md"));
  if (!file) throw new Error("No intention was created.");
  return file.slice(0, -3);
}

test("disposable HOME live probe: write, list, cancel, and list all with state", async () => {
  const written = await cli(writeArgs);
  expect(written.code).toBe(0);
  const id = await readId();
  expect(written.stdout).toContain(id);
  const path = join(store(), `${id}.md`);
  const before = await readFile(path);
  const listed = await cli(["intentions"]);
  expect(listed.code).toBe(0);
  expect(listed.stdout).toContain(`${id} [live]`);
  const cancelled = await cli(["cancel-intention", id, "--session", "live-probe"]);
  expect(cancelled.code).toBe(0);
  expect(await readFile(path)).toEqual(before);
  expect((await cli(["intentions"])).stdout).toBe("No live intentions.");
  const all = await cli(["intentions", "--all"]);
  expect(all.code).toBe(0);
  expect(all.stdout).toContain(`${id} [cancelled]`);
  expect(JSON.parse(await readFile(join(store(), "fired.jsonl"), "utf8"))).toMatchObject({ id, event: "cancelled", sessionId: "live-probe" });
  expect(JSON.parse(await readFile(join(store(), "live.json"), "utf8"))).toEqual([]);
});

test("assistant writes print one announcement naming id, phrases, and cancellation command", async () => {
  const result = await cli(["intend", "--trigger", "station refactor", "--trigger", "docking timer", "--body", "Ask about it", "--origin", "assistant", "--project", "soma"]);
  expect(result.code).toBe(0);
  const id = await readId();
  expect(result.stdout.split("\n")).toHaveLength(1);
  expect(result.stdout).toContain(id);
  expect(result.stdout).toContain('"station refactor", "docking timer"');
  expect(result.stdout).toContain(`soma memory cancel-intention ${id}`);
});

test("empty listings distinguish all intentions from live intentions", async () => {
  expect((await cli(["intentions"])).stdout).toBe("No live intentions.");
  expect((await cli(["intentions", "--all"])).stdout).toBe("No intentions.");
});

test("CLI rejects automated and SDK actors without writing to HOME", async () => {
  for (const override of [{ RANGER_JOURNAL_PATH: "/tmp/journal", expected: "automated" }, { CLAUDE_CODE_ENTRYPOINT: "sdk-cli", expected: "sdk" }]) {
    const result = await cli(writeArgs, { ...env, ...override });
    expect(result.code).not.toBe(0);
    expect(result.stderr).toContain(`actor ${override.expected}`);
    expect(await readdir(homeDir)).not.toContain(".soma");
  }
});

test("CLI actor resolution follows the feedback capture precedence", () => {
  expect(memoryIntentionActor({})).toBe("interactive");
  expect(memoryIntentionActor({}, true)).toBe("sdk");
  expect(memoryIntentionActor({ CLAUDE_CODE_ENTRYPOINT: "sdk-ts" })).toBe("sdk");
  expect(memoryIntentionActor({ RANGER_JOURNAL_PATH: "journal", CLAUDE_CODE_ENTRYPOINT: "sdk-cli" }, true)).toBe("automated");
});

test("CLI validates trigger count and terms, assistant scope, body and explicit origin", async () => {
  const common = ["--body", "Ask about it", "--origin", "principal", "--project", "soma"];
  for (const args of [
    ["intend", ...common],
    ["intend", "--trigger", "a an xy", ...common],
    ["intend", ...Array.from({ length: 6 }, () => ["--trigger", "station"]).flat(), ...common],
    ["intend", "--trigger", "station", "--body", "text", "--origin", "assistant", "--global"],
    ["intend", "--trigger", "station", "--body", "text", "--origin", "assistant"],
    ["intend", "--trigger", "station", "--body", "text", "--origin", "import", "--project", "soma"],
    ["intend", "--trigger", "station", "--body", "text", "--project", "soma"],
    ["intend", "--trigger", "station", "--origin", "principal", "--project", "soma"],
  ]) {
    expect((await cli(args)).code).not.toBe(0);
    expect(await readdir(homeDir)).not.toContain(".soma");
  }
});

test("CLI cap rejection preserves files and still permits principal writes", async () => {
  const options = { somaHome: join(homeDir, ".soma"), actor: "interactive" as const, triggers: ["station"], body: "text", project: "soma", origin: "assistant" as const };
  for (let index = 0; index < 10; index += 1) await writeMemoryIntention(options);
  const before = await readdir(store());
  const rejected = await cli(writeArgs.map((arg) => arg === "principal" ? "assistant" : arg));
  expect(rejected.code).not.toBe(0);
  expect(rejected.stderr).toContain("cap is 10");
  expect(await readdir(store())).toEqual(before);
  expect((await cli(writeArgs)).code).toBe(0);
});

test("CLI --all reports live, fired, cancelled and expired entries", async () => {
  const options = { somaHome: join(homeDir, ".soma"), actor: "interactive" as const, triggers: ["station"], body: "text", project: "soma", origin: "principal" as const };
  const expired = await writeMemoryIntention({ ...options, now: new Date("2020-01-01T00:00:00Z") });
  const fired = await writeMemoryIntention(options);
  await appendFile(join(store(), "fired.jsonl"), JSON.stringify({ id: fired.id, event: "fired", at: new Date().toISOString() }) + "\n");
  const cancelled = await writeMemoryIntention(options);
  expect((await cli(["cancel-intention", cancelled.id])).code).toBe(0);
  const current = await writeMemoryIntention(options);
  const live = await cli(["intentions"]);
  expect(live.stdout).toContain(current.id);
  expect(live.stdout).not.toContain(expired.id);
  expect(live.stdout).not.toContain(fired.id);
  expect(live.stdout).not.toContain(cancelled.id);
  const all = await cli(["intentions", "--all"]);
  expect(all.stdout).toContain(`${expired.id} [expired]`);
  expect(all.stdout).toContain(`${fired.id} [fired]`);
  expect(all.stdout).toContain(`${cancelled.id} [cancelled]`);
  expect(all.stdout).toContain(`${current.id} [live]`);
});

test("CLI home overrides and --expires are parsed and unknown options refused", () => {
  expect(parseMemoryArgs(["memory", ...writeArgs, "--trigger", "second phrase", "--expires", "2027-02-03", "--soma-home", "/tmp/intention-home"])).toMatchObject({ action: "intend", options: { triggers: ["station refactor", "second phrase"], expires: "2027-02-03", somaHome: "/tmp/intention-home" } });
  expect(parseMemoryArgs(["memory", "intentions", "--all", "--home-dir", "/tmp/intention-home"])).toMatchObject({ action: "intentions", options: { all: true, homeDir: "/tmp/intention-home" } });
  for (const args of [["intentions", "--unknown"], ["cancel-intention"], ["cancel-intention", "one", "two"], ["intend", "--actor", "interactive"]]) {
    expect(() => parseMemoryArgs(["memory", ...args])).toThrow();
  }
});
