/**
 * #29 Claude Code adapter — full install + projection (per soma#64 pivot).
 * Minimal-correct scope: rules/soma/ skeleton + VSA skill projection +
 * lifecycle/writeback hooks + uninstaller.
 */
import { lstat, mkdir, mkdtemp, readdir, readFile, readlink, rm, stat, symlink, writeFile } from "node:fs/promises";
import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { expect, test } from "bun:test";
import { bootstrapSomaHome, planSomaForClaudeCodeInstall, uninstallSomaForClaudeCode } from "../src/flows/onboarding/index";
import { projectClaudeCodeHome } from "../src/substrates/index";
import { scaffoldVsa, setActiveVsa } from "../src/vsa/index";
import { unpatchClaudeCodeModeClassifierSettings } from "../src/substrates/adapters/claude-code/hooks";
import { installSpecFor } from "../src/substrates/install-spec-registry";
import type { SkillsDiscoveryMode } from "../src/substrates/install-spec";
import type { InstallSubstrate } from "../src/policy/types";
import { SOMA_SKILLS_HEADING } from "../src/substrates/adapters/shared/index";
import { writePortableSkillManifest } from "../src/substrates/adapters/shared/portable-skill-manifest";
import { stripProvenance } from "../src/substrates/adapters/shared/provenance";
import { datePrefixSlug } from "../src/core/index";
import { expectReprojectPrunesStaleTelos, portableProjectionInput } from "./fixtures";
import { STUB_RUNTIME_SOURCE } from "./fixtures/stub-runtime";
import { installSomaForClaudeCode, installSomaForCursor } from "./fixtures/shared-runtime";

async function withTempHome<T>(fn: (homeDir: string) => Promise<T>): Promise<T> {
  const homeDir = await mkdtemp(join(tmpdir(), "soma-29-"));
  try {
    return await fn(homeDir);
  } finally {
    await rm(homeDir, { recursive: true, force: true });
  }
}

function readJson<T>(path: string): Promise<T> {
  return readFile(path, "utf8").then((content) => JSON.parse(content) as T);
}

function countSomaHookCommands(settings: { hooks?: Record<string, unknown[]> }): number {
  return Object.values(settings.hooks ?? {}).flatMap((groups) =>
    groups.flatMap((group) => {
      if (!group || typeof group !== "object" || !("hooks" in group) || !Array.isArray(group.hooks)) return [];
      return group.hooks.filter((hook) =>
        hook &&
        typeof hook === "object" &&
        "command" in hook &&
        typeof hook.command === "string" &&
        hook.command.includes("hooks/soma/soma-claude-code-hook.mjs"),
      );
    }),
  ).length;
}

function countHookCommandsContaining(settings: { hooks?: Record<string, unknown[]> }, text: string): number {
  return Object.values(settings.hooks ?? {}).flatMap((groups) =>
    groups.flatMap((group) => {
      if (!group || typeof group !== "object" || !("hooks" in group) || !Array.isArray(group.hooks)) return [];
      return group.hooks.filter((hook) =>
        hook &&
        typeof hook === "object" &&
        "command" in hook &&
        typeof hook.command === "string" &&
        hook.command.includes(text),
      );
    }),
  ).length;
}

function runClaudeHook(homeDir: string, event: string, input: Record<string, unknown>): void {
  const hook = join(homeDir, ".claude/hooks/soma/soma-claude-code-hook.mjs");
  // The hook skips lifecycle under an SDK entrypoint (`CLAUDE_CODE_ENTRYPOINT=sdk-*`);
  // a suite run from a headless Claude session inherits one, so pin an
  // interactive entrypoint here.
  const env: Record<string, string | undefined> = { ...process.env, HOME: homeDir, CLAUDE_CODE_ENTRYPOINT: "cli" };
  const result = spawnSync(process.execPath, [hook, event], {
    cwd: process.cwd(),
    env,
    input: JSON.stringify(input),
    encoding: "utf8",
  });
  expect(result.status).toBe(0);
}

interface ClaudePromptHookOutput {
  continue?: boolean;
  hookSpecificOutput?: {
    hookEventName?: string;
    additionalContext?: string;
  };
}

function runClaudeModeClassifierHook(homeDir: string, input: Record<string, unknown>): ClaudePromptHookOutput {
  const hook = join(homeDir, ".claude/hooks/soma/soma-mode-classifier.mjs");
  const result = spawnSync(process.execPath, [hook], {
    cwd: process.cwd(),
    env: { ...process.env, HOME: homeDir },
    input: JSON.stringify(input),
    encoding: "utf8",
  });
  expect(result.status).toBe(0);
  return JSON.parse(result.stdout) as ClaudePromptHookOutput;
}

async function waitForEvents(homeDir: string, predicate: (events: ClaudeHookEvent[]) => boolean): Promise<ClaudeHookEvent[]> {
  const eventsPath = join(homeDir, ".soma/memory/STATE/events.jsonl");
  let events: ClaudeHookEvent[] = [];
  for (let attempt = 0; attempt < 80; attempt += 1) {
    const content = await readFile(eventsPath, "utf8").catch(() => "");
    events = content
      .trim()
      .split("\n")
      .filter((line) => line.length > 0)
      .map((line) => JSON.parse(line) as ClaudeHookEvent);
    if (predicate(events)) return events;
    await new Promise((resolve) => setTimeout(resolve, 50));
  }
  return events;
}

interface ClaudeHookEvent {
  substrate: string;
  kind: string;
  summary: string;
  artifactPaths?: string[];
  metadata?: Record<string, unknown>;
}

test("AC-1: projectClaudeCodeHome writes everything under rules/soma/", () => {
  const bundle = projectClaudeCodeHome(portableProjectionInput);
  for (const f of bundle.files) {
    expect(f.path.startsWith("rules/soma/")).toBe(true);
  }
  const expected = [
    "rules/soma/CONTEXT.md",
    "rules/soma/MEMORY_LAYOUT.md",
    // soma#638: no "rules/soma/SKILLS.md" — Claude Code discovers skills through
    // its own loader, so Soma projects no second catalog.
    "rules/soma/POLICY.md",
    "rules/soma/ACTIVE_VSA.md",
    "rules/soma/COMMUNICATION.md",
    "rules/soma/PRINCIPLES.md",
  ];
  expect(bundle.files.map((f) => f.path)).toEqual(expected);
});

test("AC-2: planSomaForClaudeCodeInstall lists every file written", () => {
  const plan = planSomaForClaudeCodeInstall({ homeDir: "/tmp/test-home" });
  expect(plan.substrate).toBe("claude-code");
  expect(plan.apply).toBe(false);
  expect(plan.substrateHome).toBe("/tmp/test-home/.claude");
  expect(plan.substrateFiles).toEqual([
    "/tmp/test-home/.claude/rules/soma/CONTEXT.md",
    "/tmp/test-home/.claude/rules/soma/MEMORY_LAYOUT.md",
    "/tmp/test-home/.claude/rules/soma/POLICY.md",
    "/tmp/test-home/.claude/rules/soma/ACTIVE_VSA.md",
    "/tmp/test-home/.claude/rules/soma/MEMORY.md",
    "/tmp/test-home/.claude/rules/soma/COMMUNICATION.md",
    "/tmp/test-home/.claude/rules/soma/PRINCIPLES.md",
    "/tmp/test-home/.claude/rules/soma/TASTE.md",
    "/tmp/test-home/.claude/hooks/soma/soma-claude-code-hook.mjs",
    "/tmp/test-home/.claude/hooks/soma/soma-claude-code-hook.config.json",
    "/tmp/test-home/.claude/settings.json",
    // soma#369: mode classifier + policy guard are default-on.
    "/tmp/test-home/.claude/hooks/soma/soma-mode-classifier.mjs",
    "/tmp/test-home/.claude/hooks/soma/soma-mode-classifier.config.json",
    "/tmp/test-home/.claude/hooks/soma/soma-policy-guard.mjs",
    "/tmp/test-home/.claude/hooks/soma/soma-policy-guard.config.json",
    // PreCompact handover hook is also default-on.
    "/tmp/test-home/.claude/hooks/soma/soma-precompact.mjs",
    "/tmp/test-home/.claude/hooks/soma/soma-precompact.config.json",
    // Intention hook is also default-on.
    "/tmp/test-home/.claude/hooks/soma/soma-intention.mjs",
    "/tmp/test-home/.claude/hooks/soma/soma-intention.config.json",
    // Feedback capture (2026-07-10 proxy-drift audit) is also default-on.
    "/tmp/test-home/.claude/hooks/soma/soma-feedback-capture.mjs",
    "/tmp/test-home/.claude/hooks/soma/soma-feedback-capture.config.json",
    // Status line is also default-on.
    "/tmp/test-home/.claude/hooks/soma/soma-statusline.sh",
  ]);
});

test("soma#369: mode classifier hook files are default-on in the Claude Code install plan, opt-out excludes them", () => {
  const defaultPlan = planSomaForClaudeCodeInstall({ homeDir: "/tmp/test-home" });
  expect(defaultPlan.substrateFiles).toContain("/tmp/test-home/.claude/hooks/soma/soma-mode-classifier.mjs");
  expect(defaultPlan.substrateFiles).toContain("/tmp/test-home/.claude/hooks/soma/soma-mode-classifier.config.json");

  const optedOut = planSomaForClaudeCodeInstall({ homeDir: "/tmp/test-home", modeClassifier: false });
  expect(optedOut.substrateFiles).not.toContain("/tmp/test-home/.claude/hooks/soma/soma-mode-classifier.mjs");
});

test("soma#369: a default install writes both the mode classifier and policy guard hooks and wires settings", async () => {
  await withTempHome(async (homeDir) => {
    await installSomaForClaudeCode({ runtimeSourceRoot: STUB_RUNTIME_SOURCE, homeDir });
    await stat(join(homeDir, ".claude/hooks/soma/soma-mode-classifier.mjs"));
    await stat(join(homeDir, ".claude/hooks/soma/soma-policy-guard.mjs"));
    const settings = await readJson<{ hooks: Record<string, unknown[]> }>(join(homeDir, ".claude/settings.json"));
    expect(JSON.stringify(settings)).toContain("soma-mode-classifier.mjs");
    expect(JSON.stringify(settings)).toContain("soma-policy-guard.mjs");
  });
});

test("soma#369: --no-mode-classifier / --no-policy-guard opts a default install back out", async () => {
  await withTempHome(async (homeDir) => {
    await installSomaForClaudeCode({ runtimeSourceRoot: STUB_RUNTIME_SOURCE, homeDir, modeClassifier: false, policyGuard: false });
    await expect(stat(join(homeDir, ".claude/hooks/soma/soma-mode-classifier.mjs"))).rejects.toThrow();
    await expect(stat(join(homeDir, ".claude/hooks/soma/soma-policy-guard.mjs"))).rejects.toThrow();
    const settings = await readJson<{ hooks: Record<string, unknown[]> }>(join(homeDir, ".claude/settings.json"));
    expect(JSON.stringify(settings)).not.toContain("soma-mode-classifier.mjs");
    expect(JSON.stringify(settings)).not.toContain("soma-policy-guard.mjs");
  });
});

test("AC-3: planSomaForClaudeCodeInstall does not write files (plan.apply === false)", async () => {
  await withTempHome(async (homeDir) => {
    planSomaForClaudeCodeInstall({ homeDir });
    // Nothing exists at the target path after planning.
    await expect(stat(join(homeDir, ".claude/rules/soma"))).rejects.toThrow();
  });
});

test("soma#329: reproject removes a stale rules/soma/TELOS.md left by a pre-rename install", async () => {
  await withTempHome(async (homeDir) => {
    await expectReprojectPrunesStaleTelos(
      join(homeDir, ".claude/rules/soma"),
      () => installSomaForClaudeCode({ runtimeSourceRoot: STUB_RUNTIME_SOURCE, homeDir }),
    );
  });
});

test("AC-4: installSomaForClaudeCode is idempotent (second install bytes-identical)", async () => {
  await withTempHome(async (homeDir) => {
    await installSomaForClaudeCode({ runtimeSourceRoot: STUB_RUNTIME_SOURCE, homeDir });
    const before = await readFile(join(homeDir, ".claude/rules/soma/CONTEXT.md"), "utf8");
    const settingsBefore = await readFile(join(homeDir, ".claude/settings.json"), "utf8");
    const principlesPath = join(homeDir, ".claude/rules/soma/PRINCIPLES.md");
    const principlesBefore = await readFile(principlesPath, "utf8");
    // Vanilla Soma ships no cards; the soma-pstack pack's `playbooks` skill does.
    expect(principlesBefore).not.toContain("## Playbooks");
    expect(principlesBefore).not.toContain("matches a playbook card");
    await installSomaForClaudeCode({ runtimeSourceRoot: STUB_RUNTIME_SOURCE, homeDir });
    const after = await readFile(join(homeDir, ".claude/rules/soma/CONTEXT.md"), "utf8");
    const settingsAfter = await readFile(join(homeDir, ".claude/settings.json"), "utf8");
    expect(after).toBe(before);
    expect(settingsAfter).toBe(settingsBefore);
    expect(await readFile(principlesPath, "utf8")).toBe(principlesBefore);
  });
});

test("issue #236: claude-code install wires Soma-owned hooks without overwriting user hooks", async () => {
  await withTempHome(async (homeDir) => {
    await mkdir(join(homeDir, ".claude"), { recursive: true });
    await writeFile(
      join(homeDir, ".claude/settings.json"),
      JSON.stringify({
        hooks: {
          SessionStart: [
            {
              description: "user hook",
              hooks: [{ type: "command", command: "echo user-start" }],
            },
          ],
        },
      }, null, 2),
      "utf8",
    );

    // Opt out of the soma#369 default-on fleet: this test targets the base
    // lifecycle hook wiring + user-hook preservation. Default-on fleet has its
    // own coverage below.
    await installSomaForClaudeCode({ runtimeSourceRoot: STUB_RUNTIME_SOURCE, homeDir, modeClassifier: false, policyGuard: false, preCompact: false, intention: false, feedbackCapture: false });
    await installSomaForClaudeCode({ runtimeSourceRoot: STUB_RUNTIME_SOURCE, homeDir, modeClassifier: false, policyGuard: false, preCompact: false, intention: false, feedbackCapture: false });

    const hookInfo = await stat(join(homeDir, ".claude/hooks/soma/soma-claude-code-hook.mjs"));
    expect((hookInfo.mode & 0o100) !== 0).toBe(true);
    const hookContent = await readFile(join(homeDir, ".claude/hooks/soma/soma-claude-code-hook.mjs"), "utf8");
    expect(hookContent).toContain('"src/cli.ts"');
    expect(hookContent).not.toContain('"run",\n    "soma"');
    expect(hookContent).toContain('child.on("error", onError)');
    expect(hookContent).toContain("flush-writeback-queue");
    const settings = await readJson<{ hooks: Record<string, unknown[]> }>(join(homeDir, ".claude/settings.json"));
    const config = await readJson<{ bunPath: string }>(join(homeDir, ".claude/hooks/soma/soma-claude-code-hook.config.json"));
    expect(JSON.stringify(settings)).toContain("echo user-start");
    expect(JSON.stringify(settings)).toContain(config.bunPath);
    expect(Object.keys(settings.hooks).sort()).toEqual(["PostToolUse", "SessionEnd", "SessionStart", "SubagentStart", "SubagentStop"]);
    expect(countSomaHookCommands(settings)).toBe(6);
    expect(JSON.stringify(settings)).not.toContain("soma-mode-classifier");
  });
});

test("issue #274: Claude Code mode classifier install disables PAI classifier and restores it on uninstall", async () => {
  await withTempHome(async (homeDir) => {
    await mkdir(join(homeDir, ".claude"), { recursive: true });
    const paiModeClassifierCommand = "bun ~/PAI/TOOLS/ModeClassifier.hook.ts";
    await writeFile(
      join(homeDir, ".claude/settings.json"),
      JSON.stringify({
        hooks: {
          UserPromptSubmit: [
            {
              description: "PAI ModeClassifier",
              hooks: [{ type: "command", command: paiModeClassifierCommand }],
            },
            {
              description: "user prompt hook",
              hooks: [{ type: "command", command: "echo user-prompt" }],
            },
          ],
        },
      }, null, 2),
      "utf8",
    );

    await installSomaForClaudeCode({ homeDir, modeClassifier: true });
    await installSomaForClaudeCode({ homeDir, modeClassifier: true });

    const hookInfo = await stat(join(homeDir, ".claude/hooks/soma/soma-mode-classifier.mjs"));
    expect((hookInfo.mode & 0o100) !== 0).toBe(true);
    const settings = await readJson<{ hooks: Record<string, unknown[]>; somaDisabledHooks?: Record<string, unknown[]> }>(join(homeDir, ".claude/settings.json"));
    expect(countHookCommandsContaining(settings, "soma-mode-classifier.mjs")).toBe(1);
    expect(JSON.stringify(settings.hooks)).toContain("echo user-prompt");
    expect(JSON.stringify(settings.hooks)).not.toContain("ModeClassifier.hook.ts");
    expect(JSON.stringify(settings.somaDisabledHooks)).toContain("ModeClassifier.hook.ts");

    const output = runClaudeModeClassifierHook(homeDir, { prompt: "/e3 Implement a multi-file migration for the adapter" });
    expect(output.continue).toBe(true);
    expect(output.hookSpecificOutput?.hookEventName).toBe("UserPromptSubmit");
    expect(output.hookSpecificOutput?.additionalContext).toContain("Soma MODE: ALGORITHM E3");
    expect(output.hookSpecificOutput?.additionalContext).not.toContain("Do not downshift");
    expect(runClaudeModeClassifierHook(homeDir, { prompt: "Implement a multi-file migration for the adapter" })).toEqual({ continue: true });

    const removed = await uninstallSomaForClaudeCode({ homeDir });
    expect(removed.removed).toContain(join(homeDir, ".claude/hooks/soma/soma-mode-classifier.mjs"));
    expect(removed.removed).toContain(join(homeDir, ".claude/hooks/soma/soma-mode-classifier.config.json"));
    await expect(stat(join(homeDir, ".claude/hooks/soma/soma-mode-classifier.mjs"))).rejects.toThrow();
    const after = await readJson<{ hooks: Record<string, unknown[]>; somaDisabledHooks?: unknown }>(join(homeDir, ".claude/settings.json"));
    expect(JSON.stringify(after.hooks)).toContain("ModeClassifier.hook.ts");
    expect(JSON.stringify(after.hooks)).toContain("echo user-prompt");
    expect(JSON.stringify(after.hooks)).not.toContain("soma-mode-classifier");
    expect(after.somaDisabledHooks).toBeUndefined();
  });
});

test("statusline feed: the mode classifier hook writes a per-session mode+effort state file", async () => {
  await withTempHome(async (homeDir) => {
    await installSomaForClaudeCode({ homeDir });

    const output = runClaudeModeClassifierHook(homeDir, {
      session_id: "feed-sess",
      prompt: "/e3 Implement a multi-file migration for the adapter",
    });
    // The classification output is unchanged (the feed is a pure side-write).
    expect(output.hookSpecificOutput?.additionalContext).toContain("Soma MODE: ALGORITHM E3");

    const statePath = join(homeDir, ".soma/memory/STATE/statusline-mode-feed-sess.json");
    const state = await readJson<{ mode: string; effort: string; updatedAt: string }>(statePath);
    expect(state.mode).toBe("algorithm");
    expect(state.effort).toBe("E3");
    expect(Number.isNaN(Date.parse(state.updatedAt))).toBe(false);
  });
});

test("judge ledger: the mode classifier hook records one hashed judgment per prompt", async () => {
  await withTempHome(async (homeDir) => {
    await installSomaForClaudeCode({ homeDir });
    const prompt = "/e3 Implement a multi-file migration for the adapter";

    const output = runClaudeModeClassifierHook(homeDir, { session_id: "ledger-sess", prompt });
    expect(output.hookSpecificOutput?.additionalContext).toContain("Soma MODE: ALGORITHM E3");

    const raw = await readFile(join(homeDir, ".soma/memory/STATE/judgments/ledger.jsonl"), "utf8");
    const lines = raw.trim().split("\n");
    expect(lines).toHaveLength(1);
    const record = JSON.parse(lines[0]) as Record<string, unknown>;
    expect(record).toMatchObject({
      caller: "mode-router",
      substrate: "claude-code",
      session: "ledger-sess",
      backend: "regex",
      decision: { mode: "algorithm", effort: "E3" },
      inputSha256: createHash("sha256").update(prompt).digest("hex"),
    });
    // The ledger holds a hash of the prompt, never the prompt.
    expect(raw).not.toContain("multi-file migration");
  });
});

test("statusline feed: a missing session_id writes no state file (hook still classifies)", async () => {
  await withTempHome(async (homeDir) => {
    await installSomaForClaudeCode({ homeDir });

    const output = runClaudeModeClassifierHook(homeDir, { prompt: "/e3 Implement a multi-file migration for the adapter" });
    expect(output.hookSpecificOutput?.additionalContext).toContain("Soma MODE: ALGORITHM E3");

    // No session id → the feed writes no statusline-mode-*.json (STATE itself
    // may exist from other install/lifecycle machinery).
    const stateDir = join(homeDir, ".soma/memory/STATE");
    const entries = await readdir(stateDir).catch(() => [] as string[]);
    expect(entries.some((name) => name.startsWith("statusline-mode-"))).toBe(false);
  });
});

test("statusline feed: a traversal session_id is sanitized to a single basename inside STATE", async () => {
  await withTempHome(async (homeDir) => {
    await installSomaForClaudeCode({ homeDir });

    runClaudeModeClassifierHook(homeDir, {
      session_id: "../../../../tmp/evil",
      prompt: "/e3 Implement a multi-file migration for the adapter",
    });

    // The write stayed inside STATE as one sanitized file — no traversal, and
    // nothing landed at the ../.. targets outside STATE.
    const stateDir = join(homeDir, ".soma/memory/STATE");
    const entries = (await readFile(join(stateDir, "statusline-mode-..-..-..-..-tmp-evil.json"), "utf8"));
    expect(JSON.parse(entries).mode).toBe("algorithm");
    await expect(stat(join(homeDir, ".soma/memory/tmp/evil"))).rejects.toThrow();
  });
});

test("issue #274: mode classifier uninstall ignores empty disabled PAI hook groups", async () => {
  await withTempHome(async (homeDir) => {
    const substrateHome = join(homeDir, ".claude");
    await mkdir(substrateHome, { recursive: true });
    const settingsPath = join(substrateHome, "settings.json");
    await writeFile(
      settingsPath,
      JSON.stringify({ somaDisabledHooks: { paiModeClassifier: [{ description: "empty", hooks: [] }] } }, null, 2),
      "utf8",
    );

    const before = await readFile(settingsPath, "utf8");
    const changed = await unpatchClaudeCodeModeClassifierSettings(substrateHome, process.execPath);
    const after = await readJson<{ somaDisabledHooks?: unknown }>(settingsPath);

    expect(changed).toEqual([settingsPath]);
    expect(await readFile(settingsPath, "utf8")).not.toBe(before);
    expect(after.somaDisabledHooks).toBeUndefined();
  });
});

test("issue #274: mode classifier uninstall restores only missing PAI hook commands", async () => {
  await withTempHome(async (homeDir) => {
    const substrateHome = join(homeDir, ".claude");
    await mkdir(substrateHome, { recursive: true });
    const existingCommand = "bun ~/PAI/TOOLS/ModeClassifier.hook.ts";
    const missingCommand = "node ~/PAI/TOOLS/ModeClassifier.hook.mjs";
    const settingsPath = join(substrateHome, "settings.json");
    await writeFile(
      settingsPath,
      JSON.stringify({
        hooks: {
          UserPromptSubmit: [{ description: "already restored", hooks: [{ type: "command", command: existingCommand }] }],
        },
        somaDisabledHooks: {
          paiModeClassifier: [{ description: "PAI ModeClassifier", hooks: [{ type: "command", command: existingCommand }, { type: "command", command: missingCommand }] }],
        },
      }, null, 2),
      "utf8",
    );

    await unpatchClaudeCodeModeClassifierSettings(substrateHome, process.execPath);

    const after = await readJson<{ hooks: Record<string, unknown[]>; somaDisabledHooks?: unknown }>(settingsPath);
    expect(countHookCommandsContaining(after, "ModeClassifier.hook.ts")).toBe(1);
    expect(countHookCommandsContaining(after, "ModeClassifier.hook.mjs")).toBe(1);
    expect(after.somaDisabledHooks).toBeUndefined();
  });
});

test("issue #274: mode classifier install disables quoted PAI mjs classifier commands", async () => {
  await withTempHome(async (homeDir) => {
    await mkdir(join(homeDir, ".claude"), { recursive: true });
    const paiModeClassifierCommand = 'bun "/workspace/PAI/TOOLS/ModeClassifier.hook.mjs"';
    await writeFile(
      join(homeDir, ".claude/settings.json"),
      JSON.stringify({
        hooks: {
          UserPromptSubmit: [{ description: "PAI ModeClassifier", hooks: [{ type: "command", command: paiModeClassifierCommand }] }],
        },
      }, null, 2),
      "utf8",
    );

    await installSomaForClaudeCode({ runtimeSourceRoot: STUB_RUNTIME_SOURCE, homeDir, modeClassifier: true });

    const settings = await readJson<{ hooks: Record<string, unknown[]>; somaDisabledHooks?: Record<string, unknown[]> }>(join(homeDir, ".claude/settings.json"));
    expect(JSON.stringify(settings.hooks)).not.toContain("ModeClassifier.hook.mjs");
    expect(JSON.stringify(settings.somaDisabledHooks)).toContain("ModeClassifier.hook.mjs");
  });
});

test("issue #274: mode classifier hook fails open when config is missing", async () => {
  await withTempHome(async (homeDir) => {
    await installSomaForClaudeCode({ homeDir, modeClassifier: true });
    await rm(join(homeDir, ".claude/hooks/soma/soma-mode-classifier.config.json"));

    const output = runClaudeModeClassifierHook(homeDir, { prompt: "hello" });

    expect(output.continue).toBe(true);
    expect(output.hookSpecificOutput?.hookEventName).toBe("UserPromptSubmit");
    expect(output.hookSpecificOutput?.additionalContext).toContain("Soma mode classifier unavailable");
  });
});

test("issue #236: installed Claude hook appends lifecycle and metadata-only writeback events", async () => {
  await withTempHome(async (homeDir) => {
    await installSomaForClaudeCode({ homeDir });

    runClaudeHook(homeDir, "session-start", { session_id: "claude-session-1" });
    // This test is about capture + redaction, not sampling. The tool writeback
    // is now 1-in-10 sampled by a hash of the call identity, so the path is
    // chosen to land in the emit bucket (fnv1a32(key) % 10 === 0) — otherwise a
    // legitimately-sampled-out event would make this assertion flaky.
    runClaudeHook(homeDir, "writeback-tool", {
      session_id: "claude-session-1",
      hook_event_name: "PostToolUse",
      cwd: "/workspace/example",
      tool_name: "Write",
      tool_input: { file_path: "/workspace/example/result-7.md", content: "private transcript content must not be mirrored" },
    });
    runClaudeHook(homeDir, "session-end", { session_id: "claude-session-1" });

    const events = await waitForEvents(homeDir, (items) =>
      ["lifecycle.session_start", "writeback.claude_code.tool", "lifecycle.session_end"].every((kind) =>
        items.some((event) => event.kind === kind),
      ),
    );
    expect(events.some((event) => event.substrate === "claude-code" && event.kind === "lifecycle.session_start")).toBe(true);
    expect(events.some((event) => event.substrate === "claude-code" && event.kind === "lifecycle.session_end")).toBe(true);
    const toolEvent = events.find((event) => event.kind === "writeback.claude_code.tool");
    expect(toolEvent).toBeDefined();
    expect(toolEvent?.artifactPaths).toEqual(["/workspace/example/result-7.md"]);
    expect(toolEvent?.metadata).toMatchObject({
      sessionId: "claude-session-1",
      source: "PostToolUse",
      toolName: "Write",
    });
    expect(JSON.stringify(toolEvent)).not.toContain("private transcript content");
  });
});

test("audit §3: per-tool writeback events are 1-in-10 hash-sampled (most calls drop, some keep)", async () => {
  await withTempHome(async (homeDir) => {
    await installSomaForClaudeCode({ homeDir });

    // 30 distinct tool writebacks. The sampler keeps a call when
    // fnv1a32(sessionId|source|tool|paths) % 10 === 0, so for this fixed input
    // set exactly file-4/17/22 land — 3 of 30. The assertions pin the invariant
    // (well under the input count, and not silenced to zero), not the exact 3,
    // so they read as "sampling reduces volume" rather than a magic number.
    const TOTAL = 30;
    for (let i = 0; i < TOTAL; i += 1) {
      runClaudeHook(homeDir, "writeback-tool", {
        session_id: "sample-session",
        hook_event_name: "PostToolUse",
        cwd: "/workspace/example",
        tool_name: "Write",
        tool_input: { file_path: `/workspace/example/file-${i}.md`, content: "x" },
      });
    }

    const events = await waitForEvents(homeDir, (items) =>
      items.some((event) => event.kind === "writeback.claude_code.tool"),
    );
    const emitted = events.filter((event) => event.kind === "writeback.claude_code.tool").length;
    expect(emitted).toBeGreaterThan(0); // capture not silenced
    expect(emitted).toBeLessThan(TOTAL / 3); // sampled well below the raw call count
  });
  // This checks sampling across 30 process launches; hook latency is measured separately.
}, 60_000); // Match the repo budget for thirty real hook subprocesses on a loaded host.

test("AC-5: CLAUDE.md left untouched (pivot dropped @-import composition)", async () => {
  await withTempHome(async (homeDir) => {
    await mkdir(join(homeDir, ".claude"), { recursive: true });
    const distinctive = "# my hand-written CLAUDE.md\n\nUntouched by Soma.\n";
    await writeFile(join(homeDir, ".claude/CLAUDE.md"), distinctive, "utf8");
    await installSomaForClaudeCode({ runtimeSourceRoot: STUB_RUNTIME_SOURCE, homeDir });
    const after = await readFile(join(homeDir, ".claude/CLAUDE.md"), "utf8");
    expect(after).toBe(distinctive);
  });
});

test("AC-10: uninstallSomaForClaudeCode removes only Soma-owned projection and hook entries", async () => {
  await withTempHome(async (homeDir) => {
    // User-owned sibling file that must survive uninstall.
    await mkdir(join(homeDir, ".claude/rules/user-rule"), { recursive: true });
    await writeFile(join(homeDir, ".claude/rules/user-rule/note.md"), "user note", "utf8");
    await mkdir(join(homeDir, ".claude/skills/UserSkill"), { recursive: true });
    await writeFile(join(homeDir, ".claude/skills/UserSkill/SKILL.md"), "user skill", "utf8");
    await mkdir(join(homeDir, ".claude/hooks/user"), { recursive: true });
    await writeFile(join(homeDir, ".claude/hooks/user/hook.mjs"), "user hook", "utf8");
    await mkdir(join(homeDir, ".claude"), { recursive: true });
    await writeFile(
      join(homeDir, ".claude/settings.json"),
      JSON.stringify({
        hooks: {
          PostToolUse: [
            {
              description: "user-owned empty group",
              hooks: [],
            },
          ],
        },
      }, null, 2),
      "utf8",
    );

    await installSomaForClaudeCode({ runtimeSourceRoot: STUB_RUNTIME_SOURCE, homeDir });
    const result = await uninstallSomaForClaudeCode({ homeDir });

    expect(result.removed).toContain(join(homeDir, ".claude/rules/soma"));
    expect(result.removed).toContain(join(homeDir, ".claude/skills/VSA"));
    expect(result.removed).toContain(join(homeDir, ".claude/hooks/soma/soma-claude-code-hook.mjs"));
    expect(result.removed).toContain(join(homeDir, ".claude/hooks/soma/soma-claude-code-hook.config.json"));
    await expect(stat(join(homeDir, ".claude/rules/soma"))).rejects.toThrow();
    await expect(stat(join(homeDir, ".claude/skills/VSA"))).rejects.toThrow();
    await expect(stat(join(homeDir, ".claude/hooks/soma/soma-claude-code-hook.mjs"))).rejects.toThrow();
    // User-owned siblings survive.
    expect(await readFile(join(homeDir, ".claude/rules/user-rule/note.md"), "utf8")).toBe("user note");
    expect(await readFile(join(homeDir, ".claude/skills/UserSkill/SKILL.md"), "utf8")).toBe("user skill");
    expect(await readFile(join(homeDir, ".claude/hooks/user/hook.mjs"), "utf8")).toBe("user hook");
    const settings = await readJson<Record<string, unknown>>(join(homeDir, ".claude/settings.json"));
    expect(JSON.stringify(settings)).not.toContain("soma-claude-code-hook");
    expect(settings).toMatchObject({
      hooks: {
        PostToolUse: [{ description: "user-owned empty group", hooks: [] }],
      },
    });
  });
});

test("issue #236: uninstall removes settings entries using the installed Bun path", async () => {
  await withTempHome(async (homeDir) => {
    await installSomaForClaudeCode({ runtimeSourceRoot: STUB_RUNTIME_SOURCE, homeDir });
    const configPath = join(homeDir, ".claude/hooks/soma/soma-claude-code-hook.config.json");
    const settingsPath = join(homeDir, ".claude/settings.json");
    const config = await readJson<{ bunPath: string }>(configPath);
    const oldBunPath = "/tmp/soma-test-old-bun";
    await writeFile(configPath, `${JSON.stringify({ ...config, bunPath: oldBunPath }, null, 2)}\n`, "utf8");
    // Rewrite the frozen bun path inside settings.json as decoded JSON
    // string values, not raw file text: a raw replaceAll silently no-ops
    // when the resolved path is a native Windows path (C:\...), whose
    // backslashes are JSON-escaped on disk.
    const settings = await readJson<unknown>(settingsPath);
    const rewritten = JSON.stringify(
      settings,
      (_key, value) => (typeof value === "string" ? value.replaceAll(config.bunPath, oldBunPath) : value),
      2,
    );
    await writeFile(settingsPath, `${rewritten}\n`, "utf8");

    await uninstallSomaForClaudeCode({ homeDir });

    const after = await readFile(settingsPath, "utf8");
    expect(after).not.toContain("soma-claude-code-hook");
  });
});

test("uninstallSomaForClaudeCode rethrows non-ENOENT errors (sage r1)", async () => {
  await withTempHome(async (homeDir) => {
    await installSomaForClaudeCode({ runtimeSourceRoot: STUB_RUNTIME_SOURCE, homeDir });
    // Make rules/soma read-only AND remove write+execute on the parent
    // so rm cannot recurse into it. On a Bun/Posix runtime this surfaces
    // a non-ENOENT error from rm (EACCES). Uninstall must NOT silently
    // report success.
    const { chmod } = await import("node:fs/promises");
    const parent = join(homeDir, ".claude/rules");
    await chmod(parent, 0o500);
    try {
      await expect(uninstallSomaForClaudeCode({ homeDir })).rejects.toThrow();
    } finally {
      await chmod(parent, 0o700);
    }
  });
});

test("uninstallSomaForClaudeCode is idempotent (second run = no-op, removed=[])", async () => {
  await withTempHome(async (homeDir) => {
    await installSomaForClaudeCode({ runtimeSourceRoot: STUB_RUNTIME_SOURCE, homeDir });
    await uninstallSomaForClaudeCode({ homeDir });
    const second = await uninstallSomaForClaudeCode({ homeDir });
    expect(second.removed).toEqual([]);
  });
});

test("AC-11: active VSA refreshed on install when one is set", async () => {
  await withTempHome(async (homeDir) => {
    await bootstrapSomaHome({ homeDir });
    await scaffoldVsa({ homeDir, slug: "demo", goal: "G", effort: "E1" });
    await setActiveVsa("demo", { homeDir });
    await installSomaForClaudeCode({ runtimeSourceRoot: STUB_RUNTIME_SOURCE, homeDir });
    const vsaContent = await readFile(join(homeDir, ".claude/rules/soma/ACTIVE_VSA.md"), "utf8");
    // serializeVsa drops the slug (filename is the slug) but keeps task + Goal.
    expect(vsaContent).toContain("task: G");
    expect(vsaContent).toContain("## Goal");
  });
});

test("active-VSA file is omitted from skeleton when no active VSA set", async () => {
  await withTempHome(async (homeDir) => {
    await bootstrapSomaHome({ homeDir });
    // No setActiveVsa called → installer must skip the ACTIVE_VSA file.
    await installSomaForClaudeCode({ runtimeSourceRoot: STUB_RUNTIME_SOURCE, homeDir });
    await expect(stat(join(homeDir, ".claude/rules/soma/ACTIVE_VSA.md"))).rejects.toThrow();
  });
});

// soma#1204: Claude Code loads every file under rules/soma/ each session, so a
// fact projected twice is read twice. CONTEXT.md is the one copy of the purpose.
const DROPPED_IN_1204 = ["README.md", "PROFILE.md", "PURPOSE.md"];

test("soma#1204: the purpose text appears in exactly one projected rules file", () => {
  const files = projectClaudeCodeHome(portableProjectionInput).files.filter((f) => f.path.startsWith("rules/soma/"));
  const { mission, missions, principles, commitments } = portableProjectionInput.profile.purpose;
  const facts = [mission, ...missions, ...principles, ...commitments].filter((fact): fact is string => Boolean(fact));
  expect(facts.length).toBeGreaterThan(0);
  for (const fact of facts) {
    const holders = files.filter((f) => f.content.includes(fact)).map((f) => f.path);
    expect(holders, fact).toEqual(["rules/soma/CONTEXT.md"]);
  }
});

test("soma#1204: no projected rules file is only a pointer or a maintenance note", () => {
  const paths = projectClaudeCodeHome(portableProjectionInput).files.map((f) => f.path);
  for (const dropped of DROPPED_IN_1204) {
    expect(paths).not.toContain(`rules/soma/${dropped}`);
  }
});

test("soma#1204: a home with no purpose record still projects", () => {
  const input = {
    ...portableProjectionInput,
    profile: {
      ...portableProjectionInput.profile,
      purpose: { missions: [], goals: [], principles: [], commitments: [] },
    },
  };
  const context = projectClaudeCodeHome(input).files.find((f) => f.path === "rules/soma/CONTEXT.md");
  expect(context?.content).toContain("Mission: None declared");
});

test("soma#1204: reinstalling over an older home removes README, PROFILE and PURPOSE", async () => {
  await withTempHome(async (homeDir) => {
    const rulesDir = join(homeDir, ".claude/rules/soma");
    await installSomaForClaudeCode({ runtimeSourceRoot: STUB_RUNTIME_SOURCE, homeDir });
    for (const legacy of DROPPED_IN_1204) {
      await writeFile(join(rulesDir, legacy), "left by an install before #1204\n", "utf8");
    }
    await installSomaForClaudeCode({ runtimeSourceRoot: STUB_RUNTIME_SOURCE, homeDir });
    for (const legacy of DROPPED_IN_1204) {
      await expect(stat(join(rulesDir, legacy))).rejects.toThrow();
    }
    await stat(join(rulesDir, "CONTEXT.md"));
  });
});

async function waitForRunFile(homeDir: string, slug: string): Promise<boolean> {
  const runPath = join(homeDir, ".soma/memory/WORK/algorithm-runs", `${slug}.json`);
  for (let attempt = 0; attempt < 80; attempt += 1) {
    const exists = await stat(runPath).then(() => true, () => false);
    if (exists) return true;
    await Bun.sleep(50);
  }
  return false;
}

test("hook bridge: editing a shared Soma VSA file via writeback-tool mirrors it into a soma Algorithm run", async () => {
  await withTempHome(async (homeDir) => {
    await installSomaForClaudeCode({ homeDir });

    const slug = "hook-bridge-demo";
    const vsaDir = join(homeDir, ".soma/memory/WORK", slug);
    const vsaPath = join(vsaDir, "VSA.md");
    await mkdir(vsaDir, { recursive: true });
    await writeFile(
      vsaPath,
      [
        "---",
        "task: Hook bridge demo",
        `slug: ${slug}`,
        "effort: E2",
        "phase: think",
        "progress: 0/1",
        "mode: ALGORITHM",
        "started: 2026-05-29",
        "updated: 2026-05-29",
        "---",
        "",
        "## Goal",
        "",
        "Mirror this VSA into a soma run.",
        "",
        "## Criteria",
        "",
        "- [ ] ISC-1: the run exists",
        "",
      ].join("\n"),
      "utf8",
    );

    const expectedSlug = datePrefixSlug(slug);
    runClaudeHook(homeDir, "writeback-tool", {
      session_id: "claude-session-hook-bridge",
      hook_event_name: "PostToolUse",
      cwd: vsaDir,
      tool_name: "Write",
      tool_input: { file_path: vsaPath, content: "..." },
    });

    expect(await waitForRunFile(homeDir, expectedSlug)).toBe(true);
    const run = await readJson<{ id: string; substrate: string }>(
      join(homeDir, ".soma/memory/WORK/algorithm-runs", `${expectedSlug}.json`),
    );
    expect(run.id).toBe(expectedSlug);
    expect(run.substrate).toBe("claude-code");
  });
});

test("hook bridge: a non-VSA file edit does not create any soma Algorithm run", async () => {
  await withTempHome(async (homeDir) => {
    await installSomaForClaudeCode({ homeDir });

    runClaudeHook(homeDir, "writeback-tool", {
      session_id: "claude-session-no-isa",
      hook_event_name: "PostToolUse",
      cwd: join(homeDir, "workspace"),
      tool_name: "Write",
      tool_input: { file_path: join(homeDir, "workspace/notes.md"), content: "not an VSA" },
    });

    // Give the detached path a beat; then assert the runs dir has nothing.
    await new Promise((resolve) => setTimeout(resolve, 300));
    const runsDir = join(homeDir, ".soma/memory/WORK/algorithm-runs");
    const exists = await stat(runsDir).then(() => true, () => false);
    if (exists) {
      const { readdir } = await import("node:fs/promises");
      const entries = await readdir(runsDir);
      expect(entries.filter((e) => e.endsWith(".json"))).toEqual([]);
    }
  });
});

// ---------------------------------------------------------------------------
// soma#638 — skills canonical in ~/.soma, discovery per harness
// ---------------------------------------------------------------------------

test("soma#638: every substrate declares a skill-discovery mode, and only a loader substrate skips its catalog", () => {
  // Pinned deliberately. Flipping a substrate to "loader" is a claim about that
  // harness's own discovery, and silently dropping its catalog would lose
  // routing signal — so the mode is asserted, not inferred.
  const expected: Record<InstallSubstrate, SkillsDiscoveryMode> = {
    "claude-code": "loader",
    cursor: "catalog",
    codex: "catalog",
    grok: "catalog",
    "pi-dev": "catalog",
    dsh: "loader",
    antigravity: "loader",
    "anthropic-cowork": "catalog",
  };
  for (const [substrate, mode] of Object.entries(expected) as [InstallSubstrate, SkillsDiscoveryMode][]) {
    expect(installSpecFor(substrate).skillsDiscovery).toBe(mode);
  }
});

test("soma#638: a loader substrate's home projection emits no skill catalog", () => {
  const bundle = projectClaudeCodeHome(portableProjectionInput);
  expect(bundle.files.some((f) => f.path === "rules/soma/SKILLS.md")).toBe(false);
  // ...and nothing else silently became the catalog under a different name.
  expect(bundle.files.some((f) => stripProvenance(f.content).startsWith(SOMA_SKILLS_HEADING))).toBe(false);
});

test("soma#638: reinstall reconciles away a SKILLS.md left by an older install", async () => {
  await withTempHome(async (homeDir) => {
    await installSomaForClaudeCode({ runtimeSourceRoot: STUB_RUNTIME_SOURCE, homeDir });
    const stale = join(homeDir, ".claude", "rules", "soma", "SKILLS.md");
    await writeFile(stale, "# Soma Skills\n\nleft by an older soma\n", "utf8");
    await expect(stat(stale)).resolves.toBeDefined();

    // rules/soma is an owned subtree: reconcile removes anything Soma no longer
    // projects, so --apply does not merely skip the catalog, it cleans it up.
    await installSomaForClaudeCode({ runtimeSourceRoot: STUB_RUNTIME_SOURCE, homeDir });
    await expect(stat(stale)).rejects.toThrow();
  });
});

test("soma#638: the library install projects the registry, not just the CLI", async () => {
  await withTempHome(async (homeDir) => {
    const dir = join(homeDir, ".soma", "skills", "Lib");
    await mkdir(dir, { recursive: true });
    await writeFile(join(dir, "SKILL.md"), `---\nname: Lib\n---\n# lib\n`, "utf8");

    // Sage caught this: the projection lived in src/cli/, so a programmatic
    // install emitted neither the catalog (removed for a loader substrate) nor
    // any loader symlink — a home with no discoverable skills at all.
    const result = await installSomaForClaudeCode({ runtimeSourceRoot: STUB_RUNTIME_SOURCE, homeDir });

    expect(result.projectedSkills.map((skill) => skill.skill)).toContain("Lib");
    expect((await stat(join(homeDir, ".claude", "skills", "Lib", "SKILL.md"))).isFile()).toBe(true);
  });
});

test("#652: install replaces a migrated manifest slot and continues projecting later skills", async () => {
  await withTempHome(async (homeDir) => {
    const somaHome = join(homeDir, ".soma");
    const substrateHome = join(homeDir, ".claude");
    await bootstrapSomaHome({ homeDir });

    const migratedContent = "---\nname: Migrated\n---\n# migrated\n";
    const laterContent = "---\nname: Later\n---\n# later\n";
    const migratedRegistry = join(somaHome, "skills", "Migrated");
    const laterRegistry = join(somaHome, "skills", "Later");
    await mkdir(migratedRegistry, { recursive: true });
    await mkdir(laterRegistry, { recursive: true });
    await writeFile(join(migratedRegistry, "SKILL.md"), migratedContent, "utf8");
    await writeFile(join(laterRegistry, "SKILL.md"), laterContent, "utf8");

    const migratedSlot = join(substrateHome, "skills", "Migrated");
    await mkdir(join(substrateHome, "skills"), { recursive: true });
    await symlink(migratedRegistry, migratedSlot);
    await writePortableSkillManifest({
      somaHome,
      substrate: "claude-code",
      substrateHome,
      files: [{ path: "skills/Migrated/SKILL.md", content: migratedContent }],
    });

    const result = await installSomaForClaudeCode({ runtimeSourceRoot: STUB_RUNTIME_SOURCE, homeDir });
    const laterSlot = join(substrateHome, "skills", "Later");

    expect((await lstat(migratedSlot)).isSymbolicLink()).toBe(true);
    expect((await lstat(laterSlot)).isSymbolicLink()).toBe(true);
    expect(await readlink(migratedSlot)).toBe(migratedRegistry);
    expect(await readlink(laterSlot)).toBe(laterRegistry);
    expect(result.projectedSkills.map((skill) => skill.skill)).toContain("Later");
    expect(await readFile(join(migratedRegistry, "SKILL.md"), "utf8")).toBe(migratedContent);
  });
});

test("soma#638: a catalog substrate's library install links nothing and reports nothing", async () => {
  await withTempHome(async (homeDir) => {
    const dir = join(homeDir, ".soma", "skills", "Lib");
    await mkdir(dir, { recursive: true });
    await writeFile(join(dir, "SKILL.md"), `---\nname: Lib\n---\n# lib\n`, "utf8");

    const result = await installSomaForCursor({ runtimeSourceRoot: STUB_RUNTIME_SOURCE, homeDir });

    expect(result.projectedSkills).toEqual([]);
    await expect(stat(join(homeDir, ".cursor", "rules", "soma", "skills", "Lib"))).rejects.toThrow();
  });
});


test("mode classifier routes task notices and ranger escalations natively", async () => {
  await withTempHome(async (homeDir) => {
    await installSomaForClaudeCode({ homeDir });
    for (const prompt of ["<task-notification><summary>Implement E1 adapter</summary></task-notification>", "Node #870 on jcfischer/seelite stopped and needs me (ranger's reason: E2 implement system)", ""]) {
      expect(runClaudeModeClassifierHook(homeDir, { hook_event_name: "UserPromptSubmit", prompt })).toEqual({ continue: true });
    }
    expect(runClaudeModeClassifierHook(homeDir, { hook_event_name: "Notification", message: "E1 implement adapter" })).toEqual({ continue: true });
  });
});

test("mode classifier adds a playbook hint only when prompt text names a card the home has", async () => {
  await withTempHome(async (homeDir) => {
    await installSomaForClaudeCode({ homeDir });
    const card = join(homeDir, ".soma/skills/playbooks/references/bug-fix.md");
    await mkdir(dirname(card), { recursive: true });
    await writeFile(card, "# Playbook: Bug fix\n", "utf8");

    const hint = runClaudeModeClassifierHook(homeDir, { prompt: "the login page is broken since yesterday" }).hookSpecificOutput?.additionalContext;
    expect(hint).toContain(`Playbook hint: bug-fix. If the task fits, read ${card}`);
    expect(hint).not.toMatch(/copy its steps|todo list/);
    expect(runClaudeModeClassifierHook(homeDir, { prompt: "good, implement these things" })).toEqual({ continue: true });

    await rm(card);
    expect(runClaudeModeClassifierHook(homeDir, { prompt: "the login page is broken since yesterday" })).toEqual({ continue: true });
  });
});
