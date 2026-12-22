/** What every session-digest fallback holds to, whichever substrate wrote the transcript (#1461). */
import { mkdir, mkdtemp, readFile, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { parseMemoryNote, writeSessionDigest } from "../../src/memory/index";
import { writeAntigravitySessionDigestFromTranscript } from "../../src/substrates/adapters/antigravity/session-digest";
import { writeSessionDigestFromTranscript } from "../../src/substrates/adapters/claude-code/session-digest";
import { writeCodexSessionDigestFromTranscript } from "../../src/substrates/adapters/codex/session-digest";

const NOW = new Date("2026-12-22T10:00:00.000Z");
const PROMPTS = [1, 2, 3, 4, 5, 6, 7];

function jsonl(entries: object[]): string {
  return entries.map((entry) => `${JSON.stringify(entry)}\n`).join("");
}

const MESSAGES = jsonl([
  ...PROMPTS.map((n) => ({ type: "user", message: { role: "user", content: `prompt ${n}` } })),
  { type: "assistant", message: { role: "assistant", content: [{ type: "text", text: "all done" }, { type: "tool_use", name: "Read", input: {} }] } },
]);
const PROMPT_LINES = PROMPTS.map((n) => `- principal prompt: "prompt ${n}"`);

const SUBSTRATES = [
  {
    name: "claude-code",
    write: writeSessionDigestFromTranscript,
    root: [".claude", "projects"],
    nested: ["-work-app"],
    transcript: MESSAGES,
    provenance: "tool:claude-session-end",
    body: ['- intent: "prompt 1"', '- final: prompt="prompt 7"; assistant="all done"', "- tools: Read×1"],
    missing: "unreadable" as const,
  },
  {
    name: "codex",
    write: writeCodexSessionDigestFromTranscript,
    root: [".codex", "sessions"],
    nested: ["2026", "12", "22"],
    transcript: MESSAGES,
    provenance: "tool:codex-session-end",
    body: ["- session: 7 principal prompts, 1 assistant turns, 1 tool calls", ...PROMPT_LINES, "- tools: Readx1"],
    missing: "refused" as const,
  },
  {
    name: "antigravity",
    write: writeAntigravitySessionDigestFromTranscript,
    root: [".gemini", "antigravity-cli", "brain"],
    nested: ["conversation", ".system_generated", "logs"],
    transcript: jsonl([
      ...PROMPTS.map((n) => ({ source: "USER", type: "USER_INPUT", content: `prompt ${n}` })),
      { source: "MODEL", type: "PLANNER_RESPONSE", tool_calls: [{ name: "view_file" }] },
    ]),
    provenance: "tool:antigravity-session-end",
    body: ["- session: 7 principal prompts, 1 assistant turns, 1 tool calls", ...PROMPT_LINES, "- tools: view_filex1"],
    missing: "refused" as const,
  },
];

let homeDir = "";
let somaHome = "";

beforeEach(async () => {
  homeDir = await mkdtemp(join(tmpdir(), "soma-digest-contract-"));
  somaHome = join(homeDir, ".soma");
});

afterEach(async () => {
  await rm(homeDir, { recursive: true, force: true });
});

describe.each(SUBSTRATES)("$name session digest", ({ write, root, nested, transcript, provenance, body, missing }) => {
  const rootDir = () => join(homeDir, ...root);
  const run = (transcriptPath: string, extra: object = {}) => write({ homeDir, somaHome, now: NOW, sessionId: "s1", transcriptPath, ...extra });

  async function put(path: string): Promise<string> {
    await mkdir(dirname(path), { recursive: true });
    await writeFile(path, transcript, "utf8");
    return path;
  }

  test("writes the substrate's body once, at every depth its layout uses", async () => {
    const first = await run(await put(join(rootDir(), ...nested, "t.jsonl")));
    expect(first.outcome).toBe("written");
    const note = parseMemoryNote(await readFile(first.digest!.path, "utf8"));
    expect([note.provenance, note.hook, note.body.trim().split("\n")]).toEqual([provenance, "session-end", [...body]]);

    expect((await run(join(rootDir(), ...nested, "t.jsonl"))).outcome).toBe("duplicate");
    expect((await run(await put(join(rootDir(), "direct.jsonl")), { sessionId: "s2" })).outcome).toBe("written");
  });

  test("keeps a digest the assistant wrote", async () => {
    await writeSessionDigest({ somaHome, now: NOW, sessionId: "s1", body: PROMPTS.concat(8).map((n) => `- line ${n}`).join("\n") });
    expect((await run(await put(join(rootDir(), ...nested, "t.jsonl")))).outcome).toBe("duplicate");
  });

  test("suppresses a sub-agent session unless the primary path is forced", async () => {
    const path = await put(join(rootDir(), ...nested, "t.jsonl"));
    expect((await run(path, { subagentId: "a" })).outcome).toBe("suppressed");
    expect((await run(path, { subagentType: "worker" })).outcome).toBe("suppressed");
    expect((await run(path, { forcePrimary: true, forceSubagent: true })).outcome).toBe("suppressed");
    expect((await run(path, { subagentId: "a", forcePrimary: true })).outcome).toBe("written");
  });

  test("refuses a path outside the root, a relative path and a file that is not .jsonl", async () => {
    await put(join(rootDir(), "t.jsonl"));
    expect((await run(await put(join(homeDir, "outside.jsonl")))).outcome).toBe("refused");
    expect((await run(`${rootDir()}/../outside.jsonl`)).outcome).toBe("refused");
    expect((await run(await put(`${rootDir()}-sibling/t.jsonl`))).outcome).toBe("refused");
    expect((await run("t.jsonl")).outcome).toBe("refused");
    expect((await run(await put(join(rootDir(), ...nested, "t.json")))).outcome).toBe("refused");
  });

  test("reports a transcript that does not exist", async () => {
    expect((await run(join(rootDir(), ...nested, "absent.jsonl"))).outcome).toBe(missing);
  });

  test("refuses every symlink below the root", async () => {
    const path = join(rootDir(), ...nested, "t.jsonl");
    const outside = await put(join(homeDir, "outside", "t.jsonl"));

    await mkdir(dirname(path), { recursive: true });
    await symlink(outside, path);
    expect((await run(path)).outcome).toBe("refused");

    await rm(dirname(path), { recursive: true });
    await symlink(dirname(outside), dirname(path));
    expect((await run(path)).outcome).toBe("refused");

    await rm(dirname(path));
    await put(join(rootDir(), "store", "t.jsonl"));
    await symlink(join(rootDir(), "store"), dirname(path));
    expect((await run(path)).outcome).toBe("refused");
  });

  test("reads the path it checked, not the one a symlink and `..` lead to", async () => {
    await mkdir(join(homeDir, "outside", "deep"), { recursive: true });
    await put(join(homeDir, "outside", "t.jsonl"));
    await mkdir(rootDir(), { recursive: true });
    await symlink(join(homeDir, "outside", "deep"), join(rootDir(), "link"));
    await writeFile(join(rootDir(), "t.jsonl"), "", "utf8");
    expect((await run(`${rootDir()}/link/../t.jsonl`)).outcome).toBe("skipped");
  });

  test("refuses a directory named like a transcript", async () => {
    await mkdir(join(rootDir(), ...nested, "t.jsonl"), { recursive: true });
    expect((await run(join(rootDir(), ...nested, "t.jsonl"))).outcome).toBe("refused");
  });

  test("reads through a root that is itself a symlink", async () => {
    const store = join(homeDir, "store");
    await put(join(store, ...nested, "t.jsonl"));
    await mkdir(dirname(rootDir()), { recursive: true });
    await symlink(store, rootDir());
    expect((await run(join(rootDir(), ...nested, "t.jsonl"))).outcome).toBe("written");
  });
});
