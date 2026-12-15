import { expect, test } from "bun:test";
import { mkdtemp, readFile, readdir, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { extractDigestBodyFromTranscript, writeSessionDigestFromTranscript } from "../src/substrates/adapters/claude-code/session-digest";

function user(content: unknown, extra: object = {}): object {
  return { type: "user", cwd: "/work/project", message: { role: "user", content }, ...extra };
}

function assistant(content: unknown, extra: object = {}): object {
  return { type: "assistant", cwd: "/work/project", message: { role: "assistant", content }, ...extra };
}

function tool(name: string, input: unknown): object {
  return assistant([{ type: "tool_use", name, input }]);
}

function jsonl(...entries: object[]): string {
  return entries.map((entry) => JSON.stringify(entry)).join("\n");
}

const OUTCOME = jsonl(
  user("Add the login endpoint"),
  tool("Edit", { file_path: "/work/project/src/login.ts", old_string: "old", new_string: "new" }),
  tool("Write", { file_path: "/work/project/test/login.test.ts", content: "test" }),
  tool("Edit", { file_path: "/work/project/src/login.ts" }),
  user("Run the tests"),
  tool("Bash", { command: "bun test" }),
  assistant([{ type: "text", text: "Tests passed.\nThe endpoint is ready." }]),
);

test("fallback extracts intent, unique file paths, final state and tool rollup without sampled prompts", () => {
  expect(extractDigestBodyFromTranscript(OUTCOME)).toBe([
    '- intent: "Add the login endpoint"',
    '- touched: "src/login.ts", "test/login.test.ts"',
    '- final: prompt="Run the tests"; assistant="Tests passed."',
    '- tools: Edit×2, Bash×1, Write×1',
  ].join("\n"));
});

const NOISE = [
  user("<command-name>/clear</command-name>"),
  user("<command-message>memory</command-message>"),
  user("<command-name>/clear</command-name><command-message>clear</command-message><command-args></command-args>"),
  user("<command-name>/memory</command-name><command-message>memory</command-message><command-args>show notes</command-args>"),
  user("<local-command-caveat>Do not use this</local-command-caveat>"),
  user("<system-reminder>runtime context</system-reminder>"),
  user("<task-notification>background task finished #900</task-notification>"),
  user([{ type: "text", text: "<bash-input>git commit; gh pr create #901</bash-input>" }]),
  user("<bash-stdout>output #902</bash-stdout>"),
  user("<bash-stderr>error</bash-stderr>"),
  user("<user-prompt-submit-hook>hook</user-prompt-submit-hook>"),
  user("Caveat: local output"),
  user([{ type: "tool_result", content: "#903 /work/project/external.ts" }]),
  user([{ type: "tool_result", content: "x" }, { type: "text", text: "not a principal prompt" }]),
  user("sidechain prompt", { isSidechain: true }),
  user("metadata prompt", { isMeta: true }),
];

test.each(["", "show notes"])("full slash-command records yield no prompt (args: %s)", (args) => {
  expect(extractDigestBodyFromTranscript(jsonl(user(
    `<command-name>/memory</command-name><command-message>memory</command-message><command-args>${args}</command-args>`,
  )))).toBeUndefined();
});

test("command, notification and Bash wrappers never become intent or final text", () => {
  const body = extractDigestBodyFromTranscript(jsonl(...NOISE, user("Compare the approaches"), ...NOISE))!;
  expect(body).toBe([
    '- intent: "Compare the approaches"',
    '- final: prompt="Compare the approaches"; assistant="(no assistant text)"',
    '- tools: none',
  ].join("\n"));
  expect(body).not.toContain("<task-notification>");
  expect(body).not.toContain("<bash-input>");
});

test.each([true, false])("mixed text blocks preserve genuine prompts and exclude wrappers (noise first: %s)", (noiseFirst) => {
  const genuine = { type: "text", text: "Explain the design" };
  const noise = { type: "text", text: "<task-notification>background task done</task-notification>" };
  const reminder = { type: "text", text: "<system-reminder>runtime context</system-reminder>" };
  const parts = noiseFirst ? [reminder, noise, genuine] : [genuine, noise, reminder];
  const body = extractDigestBodyFromTranscript(jsonl(user(parts)))!;
  expect(body).toContain('- intent: "Explain the design"');
  expect(body).toContain('prompt="Explain the design"');
  expect(body).not.toContain("<task-notification>");
  expect(body).not.toContain("runtime context");
});

test("runtime wrappers sharing a string with genuine text are removed without dropping the prompt", () => {
  const body = extractDigestBodyFromTranscript(jsonl(user(
    "<system-reminder>runtime context</system-reminder>Explain the design\n<task-notification>done</task-notification><bash-input>echo x</bash-input>",
  )))!;
  expect(body).toContain('- intent: "Explain the design"');
  expect(body).not.toContain("<task-notification>");
  expect(body).not.toContain("<bash-input>");
  expect(body).not.toContain("runtime context");
});

test.each(["bash-stdout", "bash-stderr", "tool-result", "tool_result", "command-name", "command-message", "command-args", "user-prompt-submit-hook"])(
  "enclosed %s wrappers are removed from mixed prompt text",
  (tag) => {
    const body = extractDigestBodyFromTranscript(jsonl(user(`Explain the design <${tag}>runtime noise #900</${tag}>`)))!;
    expect(body).toContain('- intent: "Explain the design"');
    expect(body).not.toContain("runtime noise");
    expect(body).not.toContain(tag);
  },
);

const RESEARCH = jsonl(
  user([{ type: "text", text: "How does login work?" }]),
  tool("Read", { file_path: "/work/project/src/login.ts" }),
  user("Explain the tradeoffs"),
  assistant("The simpler approach is sufficient.\nFurther details follow."),
);

test("research-only sessions retain intent and final without touched", () => {
  const body = extractDigestBodyFromTranscript(RESEARCH)!;
  expect(body).toBe([
    '- intent: "How does login work?"',
    '- final: prompt="Explain the tradeoffs"; assistant="The simpler approach is sufficient."',
    '- tools: Read×1',
  ].join("\n"));
});

test.each([false, true])("an unanswered final prompt never inherits earlier assistant text (tool follows: %s)", (toolFollows) => {
  const body = extractDigestBodyFromTranscript(jsonl(
    user("Run the tests"),
    assistant("Tests passed."),
    user("Run the migration"),
    ...(toolFollows ? [tool("Bash", { command: "bun run migrate" })] : []),
  ))!;
  expect(body).toContain('- final: prompt="Run the migration"; assistant="(no assistant text)"');
  expect(body).not.toContain("Tests passed.");
});

test("wrapper-only messages and tool results do not clear the final assistant text", () => {
  const body = extractDigestBodyFromTranscript(jsonl(
    user("Run the tests"),
    assistant("Tests passed."),
    ...NOISE,
  ))!;
  expect(body).toContain('- final: prompt="Run the tests"; assistant="Tests passed."');
});

test("wrapper-only sessions return undefined even when assistant tools ran", () => {
  expect(extractDigestBodyFromTranscript(jsonl(...NOISE, tool("Write", { file_path: "/work/project/a.ts" })))).toBeUndefined();
  expect(extractDigestBodyFromTranscript("\ninvalid JSON\nnull\n[]\n42\n")).toBeUndefined();
});

test("touched includes refs and create/commit pointers from tool inputs only", () => {
  const body = extractDigestBodyFromTranscript(jsonl(
    user("Check the change"),
    tool("Bash", { command: 'gh pr create --title "Node #1274 in team/soma#1269"' }),
    tool("Bash", { command: 'git commit -m "Implement node #1274"' }),
    user([{ type: "tool_result", content: "https://github.com/team/soma/pull/999 #999 deadbeef" }]),
  ))!;
  const touched = body.split("\n").find((line) => line.startsWith("- touched:"))!;
  expect(touched).toContain('"#1274"');
  expect(touched).toContain('"team/soma#1269"');
  expect(touched).toContain('"gh pr create"');
  expect(touched).toContain('"git commit"');
  expect(body).not.toContain("#999");
  expect(body).not.toContain("deadbeef");
});

test("refs in nested tool arguments are retained while result-only refs are excluded", () => {
  const body = extractDigestBodyFromTranscript(jsonl(
    user("Discuss the issue"),
    tool("Read", { file_path: "/work/project/guide.md", metadata: { refs: ["team/repo#42", "#43"] } }),
    user([{ type: "tool_result", content: "#44" }]),
  ))!;
  expect(body).toContain('- touched: "team/repo#42", "#43"');
  expect(body).not.toContain("#44");
});

test("Write content and Edit replacements never supply touched refs", () => {
  const body = extractDigestBodyFromTranscript(jsonl(
    user("Update the styles and changelog"),
    tool("Write", { file_path: "/work/project/style.css", content: "body { color: #333; background: #000000; } /* team/repo#42 */" }),
    tool("Edit", { file_path: "/work/project/changes.md", old_string: "See #43", new_string: "See team/repo#44" }),
    tool("Write", { file_path: "/work/project/later.ts", content: "" }),
    tool("Bash", { command: "gh pr view #45" }),
  ))!;
  expect(body).toContain('- touched: "style.css", "changes.md", "later.ts", "#45"');
  for (const ref of ["#333", "#000000", "team/repo#42", "#43", "team/repo#44"]) expect(body).not.toContain(ref);
});

test("notebook edits retain their relative path without refs from cell source", () => {
  const body = extractDigestBodyFromTranscript(jsonl(
    user("Update the notebook"),
    tool("NotebookEdit", { notebook_path: "/work/project/analysis.ipynb", new_source: "#123 is a comment" }),
  ))!;
  expect(body).toContain('- touched: "analysis.ipynb"');
  expect(body).not.toContain("#123");
  expect(body).toContain('- tools: NotebookEdit×1');
});

test("paths under cwd are relative, sibling and external paths stay absolute", () => {
  const body = extractDigestBodyFromTranscript(jsonl(
    user("Edit the files"),
    tool("Write", { file_path: "./a.ts" }),
    tool("Edit", { file_path: "/work/project/a.ts" }),
    tool("Write", { file_path: "/work/project-other/b.ts" }),
    tool("Write", { file_path: "../c.ts" }),
  ))!;
  expect(body).toContain('- touched: "a.ts", "/work/project-other/b.ts", "/work/c.ts"');
});

test("each tool uses its transcript cwd and missing cwd never uses the extractor directory", () => {
  const body = extractDigestBodyFromTranscript(jsonl(
    user("Edit the files", { cwd: undefined }),
    assistant([{ type: "tool_use", name: "Edit", input: { file_path: "/elsewhere/a.ts" } }], { cwd: undefined }),
    assistant([{ type: "tool_use", name: "Write", input: { file_path: "/other/b.ts" } }], { cwd: "/other" }),
  ))!;
  expect(body).toContain('- touched: "/elsewhere/a.ts", "b.ts"');
});

test("touched limits the item count and reports omitted items", () => {
  const body = extractDigestBodyFromTranscript(jsonl(
    user("Edit the files"),
    ...Array.from({ length: 13 }, (_, i) => tool("Write", { file_path: `/work/project/f${i}` })),
  ))!;
  const line = body.split("\n").find((line) => line.startsWith("- touched:"))!;
  expect(line).toContain('"f9", +3 more');
  expect(line).not.toContain('"f10"');
});

test("all lines stay within 120 characters, preserving both final excerpts and omitted counts", () => {
  const body = extractDigestBodyFromTranscript(jsonl(
    user('initial "intent" '.repeat(30)),
    ...Array.from({ length: 12 }, (_, i) => tool("Edit", { file_path: `/work/project/${"long".repeat(60)}${i}` })),
    user('last "prompt" '.repeat(30)),
    assistant('last "answer" '.repeat(30) + "\nnot the first line"),
  ))!;
  for (const line of body.split("\n")) expect(line.length).toBeLessThanOrEqual(120);
  expect(body).toContain("+11 more");
  expect(body).toContain('prompt="last');
  expect(body).toContain('assistant="last');
  expect(body).not.toContain("not the first line");
});

test("many prompts retain only intent and final, and malformed or sidechain entries do not replace them", () => {
  const body = extractDigestBodyFromTranscript(jsonl(
    ...Array.from({ length: 30 }, (_, i) => user(`prompt ${i}`)),
    assistant([{ type: "text", text: "Final answer\nsecond line" }, { type: "text", text: "later block" }]),
    assistant("sidechain answer", { isSidechain: true }),
  ) + "\n{broken\n")!;
  expect(body).toContain('- intent: "prompt 0"');
  expect(body).toContain('- final: prompt="prompt 29"; assistant="Final answer"');
  expect(body).not.toContain('"prompt 15"');
  expect(body).not.toContain("principal prompt:");
  expect(body).not.toContain("more prompts");
});

test("fallback writes research outcome through core, but writes nothing for wrapper-only transcript", async () => {
  const root = await mkdtemp(join(tmpdir(), "soma-claude-digest-"));
  const somaHome = join(root, "home");
  const transcriptPath = join(root, "transcript.jsonl");
  try {
    await writeFile(transcriptPath, jsonl(...NOISE));
    const skipped = await writeSessionDigestFromTranscript({ somaHome, sessionId: "noise", transcriptPath, transcriptRoot: root });
    expect(skipped.outcome).toBe("skipped");
    expect(skipped.digest).toBeUndefined();
    expect(await readdir(root)).toEqual(["transcript.jsonl"]);

    await writeFile(transcriptPath, RESEARCH);
    const written = await writeSessionDigestFromTranscript({ somaHome, sessionId: "research", transcriptPath, transcriptRoot: root });
    expect(written.outcome).toBe("written");
    const note = await readFile(written.digest!.path, "utf8");
    expect(note).toContain("hook: session-end");
    expect(note).toContain("tool:claude-session-end");
    expect(note).toContain('- intent: "How does login work?"');
    expect(note).not.toContain("touched:");
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});
