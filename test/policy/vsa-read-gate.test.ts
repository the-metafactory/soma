import { afterEach, describe, expect, test } from "bun:test";
import { spawnSync } from "node:child_process";
import { copyFileSync, mkdirSync, mkdtempSync, realpathSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { evaluateToolCallPolicyGuard } from "../../src/policy/tool-policy-guard";
import { evaluateVsaReadBeforeEditGate, vsaGateCallFromToolInput } from "../../src/policy/vsa-read-gate";
import { runVsaCli } from "../../src/cli/vsa";

const REPO_ROOT = resolve(import.meta.dir, "../..");
const cleanups: string[] = [];

afterEach(() => {
  for (const dir of cleanups.splice(0)) rmSync(dir, { recursive: true, force: true });
});

function tempDir(prefix: string): string {
  const dir = realpathSync(mkdtempSync(join(tmpdir(), prefix)));
  cleanups.push(dir);
  return dir;
}

/** A git project, with or without a `VSA.md`, and a separate soma home. */
function workspace(options: { vsa: boolean }): { repo: string; somaHome: string; vsa: string } {
  const repo = tempDir("soma-vsa-gate-repo-");
  mkdirSync(join(repo, ".git"));
  mkdirSync(join(repo, "src"));
  writeFileSync(join(repo, "src", "app.ts"), "export {};\n");
  if (options.vsa) writeFileSync(join(repo, "VSA.md"), "# VSA\n");
  return { repo, somaHome: tempDir("soma-vsa-gate-home-"), vsa: join(repo, "VSA.md") };
}

function guard(somaHome: string, cwd: string, toolName: string, toolInput: Record<string, unknown>, env: Record<string, string> = { SOMA_SESSION_ID: "session-a" }) {
  return evaluateToolCallPolicyGuard({ substrate: "claude-code", somaHome, homeDir: somaHome, cwd, toolName, toolInput, record: "none", env });
}

describe("the policy guard holds a session's first edit to a read of VSA.md", () => {
  test("an Edit before a Read of VSA.md is denied, and the reason names VSA.md (ISC-5)", async () => {
    const { repo, somaHome, vsa } = workspace({ vsa: true });
    const result = await guard(somaHome, repo, "Edit", { file_path: join(repo, "src", "app.ts"), old_string: "export", new_string: "export" });
    expect(result.decision).toBe("deny");
    expect(result.stage).toBe("vsa");
    expect(result.reason).toContain(vsa);
  });

  test("after a Read of VSA.md the same session's Edit and Write are allowed (ISC-6)", async () => {
    const { repo, somaHome } = workspace({ vsa: true });
    expect((await guard(somaHome, repo, "Read", { file_path: "VSA.md" })).decision).toBe("allow");
    expect((await guard(somaHome, repo, "Edit", { file_path: "src/app.ts", old_string: "a", new_string: "b" })).decision).toBe("allow");
    expect((await guard(somaHome, repo, "Write", { file_path: join(repo, "src", "new.ts"), content: "x" })).decision).toBe("allow");
  });

  test("a read receipt belongs to one session", async () => {
    const { repo, somaHome } = workspace({ vsa: true });
    await guard(somaHome, repo, "Read", { file_path: "VSA.md" });
    const other = await guard(somaHome, repo, "Write", { file_path: "src/new.ts", content: "x" }, { SOMA_SESSION_ID: "session-b" });
    expect(other.decision).toBe("deny");
  });

  test("a ranger worker session is never denied (ISC-6)", async () => {
    const { repo, somaHome } = workspace({ vsa: true });
    const env = { SOMA_SESSION_ID: "session-a", RANGER_JOURNAL_PATH: "/tmp/journal.jsonl" };
    expect((await guard(somaHome, repo, "Edit", { file_path: "src/app.ts", old_string: "a", new_string: "b" }, env)).decision).toBe("allow");
  });

  test("a repo without VSA.md never blocks an edit (ISC-7)", async () => {
    const { repo, somaHome } = workspace({ vsa: false });
    expect((await guard(somaHome, repo, "Write", { file_path: "src/new.ts", content: "x" })).decision).toBe("allow");
  });

  test("a read is never blocked, whatever it reads (ISC-7)", async () => {
    const { repo, somaHome } = workspace({ vsa: true });
    expect((await guard(somaHome, repo, "Read", { file_path: "src/app.ts" })).decision).toBe("allow");
    expect((await guard(somaHome, repo, "Bash", { command: "ls src" })).decision).toBe("allow");
  });

  test("a call without a session id is allowed", async () => {
    const { repo, somaHome } = workspace({ vsa: true });
    expect((await guard(somaHome, repo, "Write", { file_path: "src/new.ts", content: "x" }, {})).decision).toBe("allow");
  });

  test("an edit let through for want of a session id says so (#1460)", async () => {
    const { repo, somaHome, vsa } = workspace({ vsa: true });
    const edit = { file_path: "src/new.ts", content: "x" };
    for (const env of [{}, { SOMA_SESSION_ID: "" }, { SOMA_SESSION_ID: "  " }] as Record<string, string>[]) {
      const result = await guard(somaHome, repo, "Write", edit, env);
      expect(result.warning).toContain("no session id");
      expect(result.warning).toContain(vsa);
    }
  });

  test("a call the gate would not hold carries no warning", async () => {
    const governed = workspace({ vsa: true });
    const plain = workspace({ vsa: false });
    const edit = { file_path: "src/new.ts", content: "x" };
    const results = [
      await guard(governed.somaHome, governed.repo, "Read", { file_path: "VSA.md" }, {}),
      await guard(governed.somaHome, governed.repo, "Bash", { command: "ls" }, {}),
      await guard(governed.somaHome, governed.repo, "Write", edit, { RANGER_JOURNAL_PATH: "/tmp/journal.jsonl" }),
      await guard(plain.somaHome, plain.repo, "Write", edit, {}),
      await guard(governed.somaHome, governed.repo, "Write", { ...edit, file_path: join(plain.repo, "new.ts") }, {}),
    ];
    for (const result of results) expect(result).toEqual({ decision: "allow", reason: "No policy guard findings.", stage: "none" });
  });

  test.each<[string, string, Record<string, unknown>]>([
    ["a patch call that also names a project file", "apply_patch", { file_path: "src/app.ts", command: "*** Add File: /outside/a.md\n+x" }],
    ["a patch call whose first key names no file", "apply_patch", { command: "no patch", patch: "*** Add File: /outside/a.md\n+x" }],
    ["an edit tool outside the dialect that names two files", "NotebookEdit", { filePath: "src/app.ts", path: "/outside/a.ipynb" }],
  ])("Codex: %s is held like `soma vsa gate` holds it", async (_name, toolName, toolInput) => {
    const { repo, somaHome } = workspace({ vsa: true });
    const direct = await evaluateVsaReadBeforeEditGate({ somaHome, sessionId: "s", cwd: repo, toolName, ...vsaGateCallFromToolInput(toolInput) });
    const guarded = await evaluateToolCallPolicyGuard({ substrate: "codex", somaHome, homeDir: somaHome, cwd: repo, toolName, toolInput, record: "none", env: { SOMA_SESSION_ID: "s" } });
    expect([direct.decision, guarded.decision, guarded.stage]).toEqual(["deny", "deny", "vsa"]);
  });

  test("a shell read of VSA.md counts as reading it", async () => {
    const { repo, somaHome } = workspace({ vsa: true });
    await guard(somaHome, repo, "Bash", { command: "sed -n '1,80p' VSA.md" });
    expect((await guard(somaHome, repo, "Write", { file_path: "src/new.ts", content: "x" })).decision).toBe("allow");
  });

  test("an edit outside the project the VSA governs is allowed", async () => {
    const { repo, somaHome } = workspace({ vsa: true });
    const scratch = tempDir("soma-vsa-gate-scratch-");
    expect((await guard(somaHome, repo, "Write", { file_path: join(scratch, "notes.md"), content: "x" })).decision).toBe("allow");
  });

  test("a subdirectory working directory finds the VSA.md at the repository root", async () => {
    const { repo, somaHome } = workspace({ vsa: true });
    const result = await guard(somaHome, join(repo, "src"), "Write", { file_path: "new.ts", content: "x" });
    expect(result.decision).toBe("deny");
  });
});

describe("the core gate", () => {
  test("a read that another stage may still block records no receipt", async () => {
    const { repo, somaHome } = workspace({ vsa: true });
    const base = { somaHome, sessionId: "s", cwd: repo };
    const read = await evaluateVsaReadBeforeEditGate({ ...base, toolName: "Read", targetPaths: ["VSA.md"], record: false });
    expect(read.decision).toBe("allow");
    expect((await evaluateVsaReadBeforeEditGate({ ...base, toolName: "Edit", targetPaths: ["src/app.ts"] })).decision).toBe("deny");
  });

  test("apply_patch targets come from its file lines", () => {
    const patch = "*** Begin Patch\n*** Update File: src/app.ts\n@@\n-a\n+b\n*** End Patch\n";
    expect(vsaGateCallFromToolInput({ command: patch }).targetPaths).toEqual(["src/app.ts"]);
  });

  test("an apply_patch move names its destination, so a move into the project is held", async () => {
    const { repo, somaHome } = workspace({ vsa: true });
    const outside = tempDir("soma-vsa-gate-outside-");
    const patch = `*** Begin Patch\n*** Update File: ${join(outside, "a.ts")}\n*** Move to: ${join(repo, "src", "a.ts")}\n*** End Patch\n`;
    const call = vsaGateCallFromToolInput({ command: patch });
    expect(call.targetPaths).toEqual([join(outside, "a.ts"), join(repo, "src", "a.ts")]);
    const result = await evaluateVsaReadBeforeEditGate({ somaHome, sessionId: "s", cwd: repo, toolName: "apply_patch", ...call });
    expect(result.decision).toBe("deny");
  });

  test("a VSA.md symlinked to a shared file outside the repository still governs the repository", async () => {
    const repo = tempDir("soma-vsa-gate-repo-");
    mkdirSync(join(repo, ".git"));
    const shared = tempDir("soma-vsa-gate-shared-");
    writeFileSync(join(shared, "VSA.md"), "# VSA\n");
    symlinkSync(join(shared, "VSA.md"), join(repo, "VSA.md"));
    const base = { somaHome: tempDir("soma-vsa-gate-home-"), sessionId: "s", cwd: repo };
    const edit = { ...base, toolName: "Write", targetPaths: ["src/app.ts"] };
    expect((await evaluateVsaReadBeforeEditGate(edit)).decision).toBe("deny");
    await evaluateVsaReadBeforeEditGate({ ...base, toolName: "Read", targetPaths: ["VSA.md"] });
    expect((await evaluateVsaReadBeforeEditGate(edit)).decision).toBe("allow");
  });

  test("a new file written through a symlinked workspace is inside the project", async () => {
    const { repo, somaHome } = workspace({ vsa: true });
    const link = join(tempDir("soma-vsa-gate-link-"), "workspace");
    symlinkSync(repo, link);
    const result = await evaluateVsaReadBeforeEditGate({ somaHome, sessionId: "s", cwd: link, toolName: "Write", targetPaths: [join(link, "src", "new.ts")] });
    expect(result.decision).toBe("deny");
  });

  test("a receipt that cannot be saved still allows the read, and edits stay held", async () => {
    const { repo } = workspace({ vsa: true });
    const somaHome = tempDir("soma-vsa-gate-home-");
    writeFileSync(join(somaHome, "memory"), "a file where the receipt directory would go\n");
    const base = { somaHome, sessionId: "s", cwd: repo };
    const read = await evaluateVsaReadBeforeEditGate({ ...base, toolName: "Read", targetPaths: ["VSA.md"] });
    expect(read.decision).toBe("allow");
    expect(read.reason).toContain("not saved");
    expect((await evaluateVsaReadBeforeEditGate({ ...base, toolName: "Edit", targetPaths: ["src/app.ts"] })).decision).toBe("deny");
  });

  test("a project file whose name starts with two dots is inside the project", async () => {
    const { repo, somaHome } = workspace({ vsa: true });
    const result = await evaluateVsaReadBeforeEditGate({ somaHome, sessionId: "s", cwd: repo, toolName: "Write", targetPaths: ["..config/settings.ts"] });
    expect(result.decision).toBe("deny");
  });

  test.each([
    ["a search that only names VSA.md as its pattern", "rg 'VSA.md' src/app.ts"],
    ["a search of VSA.md", "grep Vision VSA.md"],
    ["a read that runs only if an earlier command succeeds", "false && cat VSA.md"],
    ["a read after another command", "ls; cat VSA.md"],
    ["a sed script that names VSA.md", "sed -n '/VSA.md/p' src/app.ts"],
    ["an in-place sed edit", "sed -i '' 's/a/b/' VSA.md"],
    ["a comment that names VSA.md", "cat /dev/null # VSA.md"],
    ["a quoted file name that ends in VSA.md", `cat "other VSA.md"`],
  ])("%s earns no receipt", async (_label, command) => {
    const { repo, somaHome } = workspace({ vsa: true });
    const base = { somaHome, sessionId: "s", cwd: repo };
    await evaluateVsaReadBeforeEditGate({ ...base, toolName: "Bash", targetPaths: [], command });
    expect((await evaluateVsaReadBeforeEditGate({ ...base, toolName: "Edit", targetPaths: ["src/app.ts"] })).decision).toBe("deny");
  });

  test("a reader that starts a pipeline earns the receipt", async () => {
    const { repo, somaHome } = workspace({ vsa: true });
    const base = { somaHome, sessionId: "s", cwd: repo };
    await evaluateVsaReadBeforeEditGate({ ...base, toolName: "Bash", targetPaths: [], command: "cat VSA.md | head -n 40" });
    expect((await evaluateVsaReadBeforeEditGate({ ...base, toolName: "Edit", targetPaths: ["src/app.ts"] })).decision).toBe("allow");
  });
});

describe("`soma vsa gate`, the shell-out of earlier Codex and Grok hooks", () => {
  async function gate(somaHome: string, cwd: string, toolName: string, toolInput: Record<string, unknown>) {
    process.env.SOMA_VSA_GATE_TEST_INPUT = JSON.stringify(toolInput);
    try {
      const run = await runVsaCli(["gate", "--soma-home", somaHome, "--cwd", cwd, "--tool-name", toolName, "--tool-input-env", "SOMA_VSA_GATE_TEST_INPUT", "--session-id", "codex-1", "--json"]);
      expect(run.exitCode).toBe(0);
      return JSON.parse(run.text) as { decision: string; reason: string };
    } finally {
      delete process.env.SOMA_VSA_GATE_TEST_INPUT;
    }
  }

  test("apply_patch is denied until a shell read of VSA.md, then allowed", async () => {
    const { repo, somaHome } = workspace({ vsa: true });
    const patch = { command: "*** Begin Patch\n*** Update File: src/app.ts\n*** End Patch\n" };
    const before = await gate(somaHome, repo, "apply_patch", patch);
    expect(before.decision).toBe("deny");
    expect(before.reason).toContain("VSA.md");
    expect((await gate(somaHome, repo, "exec_command", { cmd: "cat VSA.md" })).decision).toBe("allow");
    expect((await gate(somaHome, repo, "apply_patch", patch)).decision).toBe("allow");
  });

  test("a Grok StrReplace is denied until a Read of VSA.md", async () => {
    const { repo, somaHome } = workspace({ vsa: true });
    expect((await gate(somaHome, repo, "StrReplace", { path: "src/app.ts", new_string: "b" })).decision).toBe("deny");
    expect((await gate(somaHome, repo, "Read", { path: join(repo, "VSA.md") })).decision).toBe("allow");
    expect((await gate(somaHome, repo, "StrReplace", { path: "src/app.ts", new_string: "b" })).decision).toBe("allow");
  });

  test("a relative --cwd is refused", async () => {
    const run = await runVsaCli(["gate", "--cwd", "repo", "--tool-name", "Edit", "--tool-input-env", "X"]);
    expect(run.exitCode).toBe(2);
  });
});

describe("the Claude Code hook, run as Claude Code runs it", () => {
  function runHook(hookDir: string, payload: Record<string, unknown>): { permissionDecision?: string; permissionDecisionReason?: string; continue?: boolean } {
    const env: Record<string, string | undefined> = { ...process.env };
    delete env.RANGER_JOURNAL_PATH;
    delete env.SOMA_SESSION_ID;
    const run = spawnSync(process.execPath, [join(hookDir, "policy-guard-hook.mjs")], { input: JSON.stringify(payload), encoding: "utf8", env, timeout: 60000 });
    const output = JSON.parse(run.stdout) as { hookSpecificOutput?: { permissionDecision?: string; permissionDecisionReason?: string }; continue?: boolean };
    return { ...output.hookSpecificOutput, continue: output.continue };
  }

  test("Edit is denied before a Read of VSA.md and allowed after it", () => {
    const { repo, somaHome } = workspace({ vsa: true });
    const hookDir = tempDir("soma-vsa-gate-hook-");
    copyFileSync(join(REPO_ROOT, "src/substrates/adapters/claude-code/policy-guard-hook.mjs"), join(hookDir, "policy-guard-hook.mjs"));
    writeFileSync(join(hookDir, "soma-policy-guard.config.json"), JSON.stringify({ bunPath: process.execPath, trustedSomaRepo: REPO_ROOT, somaHome }));
    const call = (tool_name: string, tool_input: Record<string, unknown>) =>
      runHook(hookDir, { hook_event_name: "PreToolUse", session_id: "claude-1", cwd: repo, tool_name, tool_input });

    const denied = call("Edit", { file_path: join(repo, "src", "app.ts"), old_string: "export", new_string: "export" });
    expect(denied.permissionDecision).toBe("deny");
    expect(denied.permissionDecisionReason).toContain("VSA.md");
    expect(call("Read", { file_path: join(repo, "VSA.md") }).continue).toBe(true);
    expect(call("Edit", { file_path: join(repo, "src", "app.ts"), old_string: "export", new_string: "export" }).continue).toBe(true);
  }, 120000);
});

describe("the Antigravity hook, run as Antigravity runs it", () => {
  const HOOK_FILES = ["soma-hook-entry.mjs", "soma-policy-normalize.mjs"];

  test("an edit is denied before the conversation reads VSA.md and allowed after it (#1460)", () => {
    const { repo, somaHome } = workspace({ vsa: true });
    const hookDir = tempDir("soma-vsa-gate-agy-hook-");
    for (const file of HOOK_FILES) copyFileSync(join(REPO_ROOT, "src/substrates/adapters/antigravity/hooks", file), join(hookDir, file));
    writeFileSync(join(hookDir, "soma-lifecycle.config.json"), JSON.stringify({ trustedSomaRepo: REPO_ROOT, somaHome }));
    const env: Record<string, string | undefined> = { ...process.env };
    delete env.RANGER_JOURNAL_PATH;
    delete env.SOMA_SESSION_ID;
    const call = (conversationId: string, name: string, args: Record<string, unknown>) => {
      const input = JSON.stringify({ hookEventName: "PreToolUse", conversationId, cwd: repo, toolCall: { name, arguments: args } });
      const run = spawnSync(process.execPath, [join(hookDir, "soma-hook-entry.mjs"), "PreToolUse"], { input, encoding: "utf8", env, timeout: 60000 });
      return JSON.parse(run.stdout) as { decision: string; reason?: string };
    };
    const edit = { TargetFile: join(repo, "src", "app.ts"), TargetContent: "export", ReplacementContent: "export" };

    const denied = call("agy-1", "replace_file_content", edit);
    expect(denied.decision).toBe("deny");
    expect(denied.reason).toContain("Soma VSA gate");
    expect(call("agy-1", "view_file", { AbsolutePath: join(repo, "VSA.md") })).toEqual({ decision: "allow" });
    expect(call("agy-1", "replace_file_content", edit)).toEqual({ decision: "allow" });
    expect(call("agy-2", "replace_file_content", edit).decision).toBe("deny");
  }, 120000);
});
