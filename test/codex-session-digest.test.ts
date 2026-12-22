import { mkdir, mkdtemp, readFile, rm, symlink, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { expect, test } from "bun:test";
import { parseMemoryNote } from "../src/memory/index";
import { runSomaLifecycleSessionEnd } from "../src/flows/lifecycle/index";
import { extractCodexDigestBodyFromTranscript, writeCodexSessionDigestFromTranscript } from "../src/substrates/adapters/codex/session-digest";
import { modelInput, PRINCIPAL_ROLLOUT, prompts, rollout, sessionMeta, userMessage } from "./fixtures/codex-rollout";

const NOW = new Date("2026-07-04T10:00:00.000Z");
const SESSION = "codex-session-1";

function transcript(lines: object[]): string {
  return `${lines.map((line) => JSON.stringify(line)).join("\n")}\n`;
}

function user(content: unknown, extra: object = {}): object {
  return { type: "user", message: { role: "user", content }, ...extra };
}

function assistantTool(name: string): object {
  return { type: "assistant", message: { role: "assistant", content: [{ type: "tool_use", name }] } };
}

const CODEX_TRANSCRIPT = transcript([
  user("inspect the Codex lifecycle hook"),
  assistantTool("Read"),
  user("<command-name>/clear</command-name>"),
  user([{ type: "tool_result", content: "not principal input" }]),
  user("wire session-end transcript args"),
  user("ignore sidechain", { isSidechain: true }),
  user("add the Codex transcript digest adapter"),
  assistantTool("Edit"),
  user("cover duplicate behavior"),
  user("cover path traversal"),
  user("update docs"),
]);

async function withTempSoma<T>(fn: (paths: { root: string; somaHome: string; transcriptRoot: string }) => Promise<T>): Promise<T> {
  const root = await mkdtemp(join(tmpdir(), "soma-codex-digest-"));
  try {
    const paths = { root, somaHome: join(root, ".soma"), transcriptRoot: join(root, ".codex", "sessions") };
    await mkdir(paths.transcriptRoot, { recursive: true });
    return await fn(paths);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
}

test("extractCodexDigestBodyFromTranscript extracts principal prompts and tool rollup", () => {
  const body = extractCodexDigestBodyFromTranscript(CODEX_TRANSCRIPT)!;
  const lines = body.split("\n");

  expect(lines).toHaveLength(8);
  expect(lines[0]).toContain("6 principal prompts");
  expect(body).toContain(`- principal prompt: "inspect the Codex lifecycle hook"`);
  expect(body).toContain("- tools: Editx1, Readx1");
  expect(body).not.toContain("/clear");
  expect(body).not.toContain("tool_result");
  expect(body).not.toContain("ignore sidechain");
});

test("a Codex rollout counts each prompt, assistant message and tool call once (#1461)", () => {
  expect(extractCodexDigestBodyFromTranscript(PRINCIPAL_ROLLOUT)?.split("\n")).toEqual([
    "- session: 6 principal prompts, 2 assistant turns, 3 tool calls",
    ...[1, 2, 3, 4, 5, 6].map((n) => `- principal prompt: "synthetic prompt ${n}"`),
    "- tools: execx2, request_user_input_asyncx1",
  ]);
});

const OTHER_THREAD = "00000000-0000-7000-8000-000000000002";
const QUESTION_REPLY = `<send_user_message_question_reply>${JSON.stringify([{ questionItemId: "q1", question: "synthetic question", answer: "yes" }])}</send_user_message_question_reply>`;

test.each([
  ["context that only the model sees", [modelInput("injected context without a marker")]],
  ["a wrapped reply that quotes the assistant's question", userMessage(QUESTION_REPLY)],
  ["the prompt of a review thread", userMessage("review the current changes", OTHER_THREAD)],
])("a Codex rollout does not count %s as a principal prompt", (_name, injected) => {
  expect(extractCodexDigestBodyFromTranscript(rollout(sessionMeta(), prompts(5), injected))).toBeUndefined();
  const body = extractCodexDigestBodyFromTranscript(rollout(sessionMeta(), prompts(6), injected));
  expect(body).toContain("6 principal prompts");
  expect(body?.match(/- principal prompt: /g)).toHaveLength(6);
});

test.each([
  ["a guardian review", [sessionMeta({ subagent: { other: "guardian" } }), ...prompts(8)]],
  ["a review", [sessionMeta({ subagent: "review" }), ...prompts(8)]],
  ["a spawned agent", [sessionMeta({ subagent: { thread_spawn: {} } }), ...prompts(8)]],
  [
    "a spawned agent that starts with its parent's history",
    [sessionMeta({ subagent: { thread_spawn: {} } }), sessionMeta("vscode", OTHER_THREAD), ...prompts(8, OTHER_THREAD), ...prompts(8)],
  ],
])("a Codex sub-agent rollout gives no digest: %s", (_name, lines) => {
  expect(extractCodexDigestBodyFromTranscript(rollout(lines))).toBeUndefined();
});

test("writeCodexSessionDigestFromTranscript writes once and duplicates no-op", async () => {
  await withTempSoma(async ({ somaHome, transcriptRoot }) => {
    const transcriptPath = join(transcriptRoot, `${SESSION}.jsonl`);
    await writeFile(transcriptPath, CODEX_TRANSCRIPT, "utf8");

    const first = await writeCodexSessionDigestFromTranscript({ somaHome, now: NOW, sessionId: SESSION, transcriptPath, transcriptRoot });
    const second = await writeCodexSessionDigestFromTranscript({ somaHome, now: NOW, sessionId: SESSION, transcriptPath, transcriptRoot });
    const onDisk = parseMemoryNote(await readFile(first.digest!.path, "utf8"));

    expect(first.outcome).toBe("written");
    expect(first.digest!.note.provenance).toBe("tool:codex-session-end");
    expect(first.digest!.note.hook).toBe("session-end");
    expect(second.outcome).toBe("duplicate");
    expect(second.digest).toBeUndefined();
    expect(onDisk.provenance).toBe("tool:codex-session-end");
  });
});

test("writeCodexSessionDigestFromTranscript skips short transcripts without error", async () => {
  await withTempSoma(async ({ somaHome, transcriptRoot }) => {
    const transcriptPath = join(transcriptRoot, "thin.jsonl");
    await writeFile(transcriptPath, transcript([user("one prompt"), assistantTool("Read")]), "utf8");

    const result = await writeCodexSessionDigestFromTranscript({ somaHome, now: NOW, sessionId: "thin", transcriptPath, transcriptRoot });

    expect(result.outcome).toBe("skipped");
  });
});

test("writeCodexSessionDigestFromTranscript refuses traversal and final symlinks", async () => {
  await withTempSoma(async ({ root, somaHome, transcriptRoot }) => {
    const outside = join(root, "outside.jsonl");
    const link = join(transcriptRoot, "link.jsonl");
    await writeFile(outside, CODEX_TRANSCRIPT, "utf8");
    await symlink(outside, link);

    const escaped = await writeCodexSessionDigestFromTranscript({ somaHome, now: NOW, sessionId: "escape", transcriptPath: outside, transcriptRoot });
    const linked = await writeCodexSessionDigestFromTranscript({ somaHome, now: NOW, sessionId: "link", transcriptPath: link, transcriptRoot });

    expect(escaped.outcome).toBe("refused");
    expect(linked.outcome).toBe("refused");
  });
});

test("writeCodexSessionDigestFromTranscript refuses nested transcript paths by default", async () => {
  await withTempSoma(async ({ somaHome, transcriptRoot }) => {
    const nestedRoot = join(transcriptRoot, "nested");
    const transcriptPath = join(nestedRoot, "nested.jsonl");
    await mkdir(nestedRoot, { recursive: true });
    await writeFile(transcriptPath, CODEX_TRANSCRIPT, "utf8");

    const result = await writeCodexSessionDigestFromTranscript({ somaHome, now: NOW, sessionId: "nested", transcriptPath, transcriptRoot });

    expect(result.outcome).toBe("refused");
  });
});

test("a transcript in Codex's dated layout produces a digest (#1461)", async () => {
  await withTempSoma(async ({ somaHome, transcriptRoot }) => {
    const day = join(transcriptRoot, "2026", "12", "22");
    const sessionId = "00000000-0000-7000-8000-000000000001";
    const transcriptPath = join(day, `rollout-2026-12-22T10-00-00-${sessionId}.jsonl`);
    await mkdir(day, { recursive: true });
    await writeFile(transcriptPath, CODEX_TRANSCRIPT, "utf8");

    const result = await writeCodexSessionDigestFromTranscript({ somaHome, now: NOW, sessionId, transcriptPath, transcriptRoot });

    expect(result.outcome).toBe("written");
  });
});

test.each([
  ["a month folder", ["2026", "12"]],
  ["a folder below the day", ["2026", "12", "22", "extra"]],
  ["three folders that are not a date", ["one", "two", "three"]],
])("only the dated layout may be nested: %s is refused", async (_name, folders) => {
  await withTempSoma(async ({ somaHome, transcriptRoot }) => {
    const folder = join(transcriptRoot, ...folders);
    const transcriptPath = join(folder, "rollout-2026-12-22T10-00-00-s.jsonl");
    await mkdir(folder, { recursive: true });
    await writeFile(transcriptPath, CODEX_TRANSCRIPT, "utf8");

    const result = await writeCodexSessionDigestFromTranscript({ somaHome, now: NOW, sessionId: "s", transcriptPath, transcriptRoot });

    expect(result.outcome).toBe("refused");
  });
});

test("lifecycle session-end registers Codex fallback and reports digest outcome", async () => {
  await withTempSoma(async ({ root, somaHome, transcriptRoot }) => {
    const transcriptPath = join(transcriptRoot, `${SESSION}.jsonl`);
    await writeFile(transcriptPath, CODEX_TRANSCRIPT, "utf8");

    const result = await runSomaLifecycleSessionEnd({
      homeDir: root,
      somaHome,
      substrate: "codex",
      sessionId: SESSION,
      transcriptPath,
      timestamp: NOW.toISOString(),
    });
    const events = await readFile(join(somaHome, "memory", "STATE", "events.jsonl"), "utf8");

    expect(result.files.some((file) => file.includes(join("memory", "episodic", "sessions")))).toBe(true);
    expect(events).toContain("digest: written");
  });
});
