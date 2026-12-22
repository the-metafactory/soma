/**
 * The projected Codex Stop hook, run as Codex runs it, against synthetic
 * transcripts in Codex's on-disk layout:
 * `~/.codex/sessions/YYYY/MM/DD/rollout-<timestamp>-<id>.jsonl` (#1461).
 */
import { spawnSync } from "node:child_process";
import { existsSync } from "node:fs";
import { mkdir, mkdtemp, readdir, readFile, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { afterEach, beforeEach, expect, test } from "bun:test";
import { projectCodexHome } from "../../src/substrates/adapters/codex/adapter";
import { portableProjectionInput } from "../fixtures";
import { PRINCIPAL_ROLLOUT, prompts, rollout as rolloutText, sessionMeta } from "../fixtures/codex-rollout";

const REPO_ROOT = resolve(import.meta.dir, "..", "..");
const SESSION = "00000000-0000-7000-8000-000000000001";
const DAY = join("2026", "12", "22");
const TRANSCRIPT = Array.from({ length: 6 }, (_, index) =>
  `${JSON.stringify({ type: "user", message: { role: "user", content: `synthetic prompt ${index + 1}` } })}\n`,
).join("");

let root = "";
let homeDir = "";
let somaHome = "";
let sessions = "";

beforeEach(async () => {
  root = await mkdtemp(join(tmpdir(), "soma-codex-stop-"));
  homeDir = join(root, "home");
  somaHome = join(homeDir, ".soma");
  sessions = join(homeDir, ".codex", "sessions");
  await mkdir(sessions, { recursive: true });
  await projectHook();
});

afterEach(async () => {
  await rm(root, { recursive: true, force: true });
});

async function projectHook(): Promise<void> {
  const projection = projectCodexHome(portableProjectionInput, somaHome, homeDir, REPO_ROOT, process.execPath);
  for (const file of projection.files.filter(({ path }) => path === "hooks.json" || path.startsWith("hooks/"))) {
    const target = join(homeDir, ".codex", file.path);
    await mkdir(dirname(target), { recursive: true });
    await writeFile(target, file.content, "utf8");
  }
}

async function put(path: string, transcript = TRANSCRIPT): Promise<string> {
  await mkdir(dirname(path), { recursive: true });
  await writeFile(path, transcript, "utf8");
  return path;
}

function rollout(id: string): string {
  return `rollout-2026-12-22T10-00-00-${id}.jsonl`;
}

/** Runs the Stop hook and returns the digest note from the session_end event, if one was attempted. */
async function stop(input: Record<string, unknown>): Promise<string | undefined> {
  const env = { ...process.env, HOME: homeDir, USERPROFILE: homeDir };
  for (const name of ["SOMA_HOME", "SOMA_MEMORY_FORCE_PRIMARY", "SOMA_MEMORY_FORCE_SUBAGENT"]) Reflect.deleteProperty(env, name);
  const result = spawnSync(process.execPath, [join(homeDir, ".codex", "hooks", "soma-lifecycle.mjs"), "session-end"], {
    cwd: root,
    env,
    input: JSON.stringify({ cwd: root, ...input }),
    encoding: "utf8",
  });
  expect(JSON.parse(result.stdout)).toEqual({ continue: true, systemMessage: "Soma lifecycle session-end handled." });
  const events = await readFile(join(somaHome, "memory", "STATE", "events.jsonl"), "utf8");
  const ended = events.split("\n").filter((line) => line.includes("lifecycle.session_end"));
  return ended.at(-1)?.match(/digest: ([a-z]+)/)?.[1];
}

test("an explicit transcript path in the dated layout produces a digest", async () => {
  const transcript = await put(join(sessions, DAY, rollout(SESSION)));
  expect(await stop({ session_id: SESSION, transcript_path: transcript })).toBe("written");
}, 60_000);

test("a transcript in Codex's line format produces a digest", async () => {
  await put(join(sessions, DAY, rollout(SESSION)), PRINCIPAL_ROLLOUT);
  expect(await stop({ session_id: SESSION })).toBe("written");
}, 60_000);

test("a sub-agent transcript produces no digest", async () => {
  await put(join(sessions, DAY, rollout(SESSION)), rolloutText(sessionMeta({ subagent: { other: "guardian" } }), prompts(8)));
  expect(await stop({ session_id: SESSION })).toBe("skipped");
}, 60_000);

test("without a path the hook finds the dated transcript by session id", async () => {
  await put(join(sessions, "2026", "11", "30", rollout("another-session")));
  await put(join(sessions, DAY, rollout(SESSION)));
  expect(await stop({ session_id: SESSION })).toBe("written");
}, 60_000);

test("the lookup uses the home the digest module uses, wherever the Soma home is", async () => {
  somaHome = join(homeDir, "elsewhere", "soma");
  await projectHook();
  await put(join(sessions, DAY, rollout(SESSION)));
  expect(await stop({ session_id: SESSION })).toBe("written");
}, 60_000);

test.each([
  ["a suffix of another id", SESSION.slice(-12)],
  ["a pattern", ".*"],
  ["a glob", "*"],
  ["a longer id", `x-${SESSION}`],
  ["the id with part of its timestamp", `10-00-00-${SESSION}`],
  ["a path to the transcript", join(DAY, rollout(SESSION)).replace(/\.jsonl$/, "")],
  ["a path out of the root", "../outside"],
])("the lookup matches the whole session id: %s finds nothing", async (_name, sessionId) => {
  await put(join(sessions, DAY, rollout(SESSION)));
  await put(join(homeDir, ".codex", "outside.jsonl"));
  expect(await stop({ session_id: sessionId })).toBeUndefined();
}, 60_000);

test("the lookup follows no symlink", async () => {
  const outside = await put(join(homeDir, "outside", rollout(SESSION)));
  await mkdir(join(sessions, "2026", "12"), { recursive: true });
  await symlink(dirname(outside), join(sessions, DAY));
  expect(await stop({ session_id: SESSION })).toBeUndefined();

  await rm(join(sessions, DAY));
  await mkdir(join(sessions, DAY));
  await symlink(outside, join(sessions, DAY, rollout(SESSION)));
  expect(await stop({ session_id: SESSION })).toBeUndefined();
}, 60_000);

test("an explicit path outside the root produces no digest", async () => {
  const outside = await put(join(homeDir, "outside", rollout(SESSION)));
  expect(await stop({ session_id: SESSION, transcript_path: outside })).not.toBe("written");
}, 60_000);

interface HookRegistration {
  command: string;
  timeout: number;
}

async function registered(event: string): Promise<HookRegistration[]> {
  const { hooks } = JSON.parse(await readFile(join(homeDir, ".codex", "hooks.json"), "utf8")) as {
    hooks: Record<string, { hooks: HookRegistration[] }[] | undefined>;
  };
  return (hooks[event] ?? []).flatMap((group) => group.hooks);
}

/** Runs what hooks.json registers for a Codex event, with that event's payload. */
async function fire(event: "Stop" | "SessionEnd", transcript: string): Promise<void> {
  const env = { ...process.env, HOME: homeDir, USERPROFILE: homeDir };
  for (const name of ["SOMA_HOME", "SOMA_MEMORY_FORCE_PRIMARY", "SOMA_MEMORY_FORCE_SUBAGENT"]) Reflect.deleteProperty(env, name);
  for (const { command } of await registered(event)) {
    const result = spawnSync(process.execPath, [join(homeDir, ".codex", "hooks", "soma-lifecycle.mjs"), command.split(" ").at(-1) ?? ""], {
      cwd: root,
      env,
      input: JSON.stringify({ session_id: SESSION, transcript_path: transcript, cwd: root, hook_event_name: event }),
      encoding: "utf8",
    });
    expect(result.stderr).toBe("");
    expect(result.status).toBe(0);
  }
}

async function digests(): Promise<string[]> {
  const base = join(somaHome, "memory", "episodic", "sessions");
  if (!existsSync(base)) return [];
  const notes = (await readdir(base, { recursive: true })).filter((name) => name.endsWith(".md"));
  return Promise.all(notes.map((name) => readFile(join(base, name), "utf8")));
}

test("the one digest of a session covers the prompts after the sixth", async () => {
  const transcript = join(sessions, DAY, rollout(SESSION));
  for (const count of [6, 9]) {
    await put(transcript, rolloutText(sessionMeta(), prompts(count)));
    await fire("Stop", transcript);
  }
  await fire("SessionEnd", transcript);

  const notes = await digests();
  expect(notes).toHaveLength(1);
  expect(notes[0]).toContain("9 principal prompts");
  expect(notes[0]).toContain("synthetic prompt 9");
}, 60_000);
