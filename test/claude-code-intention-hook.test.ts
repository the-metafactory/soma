import { expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { writeMemoryIntention } from "../src/memory/index";
import { diagnoseClaudeCodeInstallArtifactDrift } from "../src/substrates/adapters/claude-code/doctor";
import { SOMA_CLAUDE_INTENTION_RELATIVE_PATH, installClaudeCodeSomaHooks, removeClaudeCodeSomaHookFiles } from "../src/substrates/adapters/claude-code/hooks";

async function setup() {
  const home = mkdtempSync(join(tmpdir(), "soma-cc-intention-"));
  const substrateHome = join(home, ".claude");
  const somaHome = join(home, ".soma");
  mkdirSync(substrateHome, { recursive: true });
  await installClaudeCodeSomaHooks({ somaHome, somaRepoPath: process.cwd(), substrateHome, homeDir: home });
  const repo = join(home, "work", "soma");
  mkdirSync(join(repo, ".git"), { recursive: true });
  return { home, substrateHome, somaHome, repo };
}

function runHook(substrateHome: string, payload: unknown, env: Record<string, string | undefined> = {}) {
  const child = Bun.spawnSync([process.execPath, resolve(substrateHome, SOMA_CLAUDE_INTENTION_RELATIVE_PATH)], {
    stdin: new TextEncoder().encode(typeof payload === "string" ? payload : JSON.stringify(payload)),
    env: { ...process.env, CLAUDE_CODE_ENTRYPOINT: undefined, RANGER_JOURNAL_PATH: undefined, ...env } as unknown as Record<string, string>,
  });
  return { code: child.exitCode, out: JSON.parse(child.stdout.toString()) };
}

test("install registers the hook, doctor accepts it, uninstall removes it", async () => {
  const { substrateHome, home } = await setup();
  const settings = readFileSync(join(substrateHome, "settings.json"), "utf8");
  expect(settings).toContain("soma-intention.mjs");
  expect(await diagnoseClaudeCodeInstallArtifactDrift({ homeDir: home })).toEqual([]);
  writeFileSync(join(substrateHome, "settings.json"), settings.replaceAll("soma-intention.mjs", "gone.mjs"));
  expect((await diagnoseClaudeCodeInstallArtifactDrift({ homeDir: home })).map((finding) => finding.id)).toContain("claude-code-intention-hook-unregistered");
  writeFileSync(join(substrateHome, "settings.json"), settings);
  await removeClaudeCodeSomaHookFiles(substrateHome);
  expect(readFileSync(join(substrateHome, "settings.json"), "utf8")).not.toContain("soma-intention");
});

test("the installed script injects a matching intention once, then nothing", async () => {
  const { substrateHome, somaHome, repo } = await setup();
  await writeMemoryIntention({ somaHome, actor: "interactive", origin: "principal", project: "soma", triggers: ["station refactor"], body: "Ask about the docking timer" });
  const payload = { hook_event_name: "UserPromptSubmit", session_id: "sess-1", cwd: repo, prompt: "refactor the station code" };
  const first = runHook(substrateHome, payload);
  expect(first.code).toBe(0);
  expect(first.out.hookSpecificOutput.hookEventName).toBe("UserPromptSubmit");
  expect(first.out.hookSpecificOutput.additionalContext).toContain("Ask about the docking timer");
  expect(readFileSync(join(somaHome, "memory/INTENTIONS/fired.jsonl"), "utf8").trim().split("\n")).toHaveLength(1);
  expect(runHook(substrateHome, payload).out).toEqual({ continue: true });
});

test("the installed script stays silent for other projects, sdk actors, bad payloads and a malformed store", async () => {
  const { substrateHome, somaHome, repo, home } = await setup();
  await writeMemoryIntention({ somaHome, actor: "interactive", origin: "principal", project: "soma", triggers: ["station refactor"], body: "b" });
  const other = join(home, "work", "other");
  mkdirSync(join(other, ".git"), { recursive: true });
  const prompt = "station refactor";
  expect(runHook(substrateHome, { session_id: "s", cwd: other, prompt }).out).toEqual({ continue: true });
  expect(runHook(substrateHome, { session_id: "s", cwd: repo, prompt }, { CLAUDE_CODE_ENTRYPOINT: "sdk-cli" }).out).toEqual({ continue: true });
  expect(runHook(substrateHome, "not json")).toEqual({ code: 0, out: { continue: true } });
  writeFileSync(join(somaHome, "memory/INTENTIONS/live.json"), "{broken");
  expect(runHook(substrateHome, { session_id: "s", cwd: repo, prompt })).toEqual({ code: 0, out: { continue: true } });
});
