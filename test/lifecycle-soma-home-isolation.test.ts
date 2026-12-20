import { spawnSync } from "node:child_process";
import { chmod, mkdir, mkdtemp, readdir, readFile, rm, stat, symlink, writeFile } from "node:fs/promises";
import { homedir, tmpdir } from "node:os";
import { dirname, join, relative, resolve } from "node:path";
import { expect, test } from "bun:test";
import { bootstrapSomaHome } from "../src/flows/onboarding/index";
import { serializeMemoryNote, type SomaMemoryNote } from "../src/memory/index";
import type { SomaHomeProjection } from "../src/substrates/types";
import { runSomaLifecycleSessionEnd, resolveLifecycleHomeDir, SCRATCH_SUBSTRATE_HOME_DIRNAME } from "../src/flows/lifecycle/lifecycle";
import { registerSessionEndTranscriptHandler } from "../src/home/index";
import { memoryNotePath, type WritableType } from "../src/memory/index";
import { resolveInstalledLifecycleHomeDir } from "../src/substrates/adapters/shared/lifecycle-home-binding";
import { buildCodexHomeProjection, buildGrokHomeProjection, buildPiDevHomeProjection } from "../src/substrates/home-projection";
import { portableProjectionInput } from "./fixtures";
import { defaultSubstrateHome } from "../src/substrates/install-spec-registry";
import { CODEX_LIFECYCLE_CONFIG_PATH } from "../src/substrates/adapters/codex/projection-constants";
import { GROK_LIFECYCLE_CONFIG_PATH } from "../src/substrates/adapters/grok/projection-constants";
import { PI_DEV_ALGORITHM_EXTENSION_PATH, PI_DEV_HOME_EXTENSION_PATH } from "../src/substrates/adapters/pi-dev/projection-constants";
import { SOMA_CLAUDE_HOOK_CONFIG_RELATIVE_PATH, renderClaudeCodeStatusLineScript } from "../src/substrates/adapters/claude-code/hooks";

// node #614: `--soma-home <scratch>` reads as "this invocation is sandboxed", but
// substrate homes used to resolve against `os.homedir()` regardless, so a
// scratch lifecycle run overwrote the operator's live projection. These tests run
// the real CLI in a subprocess with HOME pointed at a fake home, so the "real
// home" is observable without touching the operator's.

const repoRoot = resolve(import.meta.dir, "..");

async function withTempRoot<T>(fn: (root: string) => Promise<T>): Promise<T> {
  const root = await mkdtemp(join(tmpdir(), "soma-lifecycle-isolation-"));
  try {
    return await fn(root);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
}

async function listFiles(dir: string): Promise<string[]> {
  const entries = await readdir(dir, { recursive: true, withFileTypes: true });
  return entries.filter((entry) => !entry.isDirectory()).map((entry) => join(entry.parentPath, entry.name));
}

async function writeLegacyClaudeBinding(home: string, somaHome: string): Promise<string> {
  const configPath = join(home, defaultSubstrateHome("claude-code"), SOMA_CLAUDE_HOOK_CONFIG_RELATIVE_PATH);
  await mkdir(dirname(configPath), { recursive: true });
  await writeFile(configPath, JSON.stringify({ somaHome }));
  return configPath;
}

// A non-empty memory index is what makes session-start project a substrate
// file at all — with an empty one the reproject no-ops and isolation is untested.
async function seedScratchSomaHome(somaHome: string): Promise<void> {
  await bootstrapSomaHome({ somaHome });
  const n: SomaMemoryNote = {
    id: "isolation-fact",
    type: "semantic",
    created: "2026-07-01",
    last_verified: "2026-07-01",
    valid_until: null,
    provenance: "conversation",
    trust: "principal",
    source_of_truth: null,
    project: null,
    links: [],
    resurface_count: 0,
    body: "the gateway retries thrice",
  };
  const path = memoryNotePath(somaHome, n.type as WritableType, n.id);
  await mkdir(dirname(path), { recursive: true });
  await writeFile(path, serializeMemoryNote(n), "utf8");
}

function runLifecycle(fakeHome: string, args: string[], event = "session-start", somaHomeEnv?: string) {
  // Bun's own transpiler cache lives under HOME; it is not Soma's write, so keep
  // it out of the fake home rather than filter it from the assertions.
  const env: Record<string, string | undefined> = { ...process.env, HOME: fakeHome, BUN_RUNTIME_TRANSPILER_CACHE_PATH: "0" };
  delete env.SOMA_HOME;
  if (somaHomeEnv !== undefined) env.SOMA_HOME = somaHomeEnv;
  delete env.SOMA_CLAUDE_TRANSCRIPT_ROOT;
  delete env.SOMA_MEMORY_FORCE_SUBAGENT;
  delete env.SOMA_MEMORY_FORCE_PRIMARY;
  const result = spawnSync(process.execPath, ["src/cli.ts", "lifecycle", event, "--substrate", "claude-code", ...args], {
    cwd: repoRoot,
    encoding: "utf8",
    env,
    timeout: 60_000,
  });
  if (result.status !== 0) throw new Error(`soma lifecycle exited ${result.status}: ${result.stderr}`);
  return result;
}

test.each(["absolute", "relative"])("lifecycle session-start with %s scratch --soma-home writes nothing outside it", async (pathKind) => {
  await withTempRoot(async (root) => {
    const fakeHome = join(root, "home");
    const scratch = join(root, "scratch-soma");
    await mkdir(fakeHome, { recursive: true });
    await seedScratchSomaHome(scratch);

    runLifecycle(fakeHome, ["--soma-home", pathKind === "relative" ? relative(repoRoot, scratch) : scratch]);

    expect(await listFiles(fakeHome)).toEqual([]);
    for (const file of await listFiles(root)) {
      expect(relative(scratch, file).startsWith("..")).toBe(false);
    }
    // The projection still happened — just inside the scratch tree.
    const projected = join(scratch, SCRATCH_SUBSTRATE_HOME_DIRNAME, ".claude", "rules", "soma", "MEMORY.md");
    expect((await stat(projected)).isFile()).toBe(true);
  });
}, 120_000);

test("lifecycle session-start with a scratch SOMA_HOME and no flag writes nothing outside it", async () => {
  await withTempRoot(async (root) => {
    const fakeHome = join(root, "home");
    const scratch = join(root, "scratch-soma");
    await mkdir(fakeHome, { recursive: true });
    await seedScratchSomaHome(scratch);

    runLifecycle(fakeHome, [], "session-start", scratch);

    expect(await listFiles(fakeHome)).toEqual([]);
    for (const file of await listFiles(root)) {
      expect(relative(scratch, file).startsWith("..")).toBe(false);
    }
    const projected = join(scratch, SCRATCH_SUBSTRATE_HOME_DIRNAME, ".claude", "rules", "soma", "MEMORY.md");
    expect((await stat(projected)).isFile()).toBe(true);
  });
}, 120_000);

test("scratch lifecycle repairs only scratch statuslines and preserves existing live projection bytes and modes", async () => {
  await withTempRoot(async (root) => {
    const fakeHome = join(root, "home");
    const scratch = join(root, "scratch-soma");
    await seedScratchSomaHome(scratch);
    const outsideMemory = join(fakeHome, ".claude", "rules", "soma", "MEMORY.md");
    const outsideScript = join(fakeHome, ".claude", "hooks", "soma", "soma-statusline.sh");
    const scratchScript = join(scratch, SCRATCH_SUBSTRATE_HOME_DIRNAME, ".claude", "hooks", "soma", "soma-statusline.sh");
    for (const file of [outsideMemory, outsideScript, scratchScript]) {
      await mkdir(dirname(file), { recursive: true });
      await writeFile(file, file === scratchScript ? renderClaudeCodeStatusLineScript(scratch) : "preserve live projection\n");
      await chmod(file, 0o644);
    }
    const outsideBefore = await Promise.all([outsideMemory, outsideScript].map(async (path) => ({
      path,
      content: await readFile(path, "utf8"),
      mode: (await stat(path)).mode,
    })));

    runLifecycle(fakeHome, ["--soma-home", scratch]);

    expect((await listFiles(fakeHome)).sort()).toEqual([outsideMemory, outsideScript].sort());
    for (const before of outsideBefore) {
      expect(await readFile(before.path, "utf8")).toBe(before.content);
      expect((await stat(before.path)).mode).toBe(before.mode);
    }
    // A repair really ran, so routing the repair provider to the live home would
    // fail both the scratch-mode assertion and the unchanged-live-mode assertion.
    expect((await stat(scratchScript)).mode & 0o111).toBe(0o111);
    const events = await readFile(join(scratch, "memory", "STATE", "events.jsonl"), "utf8");
    expect(events).toContain("lifecycle.session_start.projection-repair");
    expect(events).not.toContain("lifecycle.session_start.projection-repair-failed");
  });
}, 120_000);

test.each(["implicit", "explicit"])("lifecycle with the %s default soma home still projects into the real substrate home (live hook contract)", async (pathKind) => {
  await withTempRoot(async (root) => {
    const fakeHome = join(root, "home");
    const somaHome = join(fakeHome, ".soma");
    await seedScratchSomaHome(somaHome);

    // A legacy installation explicitly binds the live substrate to this source.
    await writeLegacyClaudeBinding(fakeHome, somaHome);
    runLifecycle(fakeHome, pathKind === "explicit" ? ["--soma-home", somaHome] : []);

    const projected = join(fakeHome, ".claude", "rules", "soma", "MEMORY.md");
    expect((await stat(projected)).isFile()).toBe(true);
    await expect(stat(join(somaHome, SCRATCH_SUBSTRATE_HOME_DIRNAME))).rejects.toThrow();
  });
}, 120_000);

test("an explicit --home-dir wins over the derived scratch substrate home", async () => {
  await withTempRoot(async (root) => {
    const fakeHome = join(root, "home");
    const target = join(root, "target-home");
    const scratch = join(root, "scratch-soma");
    await mkdir(fakeHome, { recursive: true });
    await seedScratchSomaHome(scratch);

    runLifecycle(fakeHome, ["--soma-home", scratch, "--home-dir", target]);

    expect(await listFiles(fakeHome)).toEqual([]);
    const projected = join(target, ".claude", "rules", "soma", "MEMORY.md");
    expect((await stat(projected)).isFile()).toBe(true);
  });
}, 120_000);

test("resolveLifecycleHomeDir derives for every explicit soma home without a home dir", () => {
  expect(resolveLifecycleHomeDir({})).toBeUndefined();
  expect(resolveLifecycleHomeDir({ somaHome: join(homedir(), ".soma") })).toBe(join(homedir(), ".soma", SCRATCH_SUBSTRATE_HOME_DIRNAME));
  expect(resolveLifecycleHomeDir({ homeDir: "/x" })).toBe("/x");
  expect(resolveLifecycleHomeDir({ somaHome: "/scratch/soma", homeDir: "/x" })).toBe("/x");
  expect(resolveLifecycleHomeDir({ somaHome: "/scratch/soma" })).toBe(join("/scratch/soma", SCRATCH_SUBSTRATE_HOME_DIRNAME));
});


test.each(["source", "symlink"])("legacy custom live installation keeps projecting with its %s Soma path", async (kind) => {
  await withTempRoot(async (root) => {
    const fakeHome = join(root, "home");
    const somaHome = join(root, "custom-live-soma");
    await seedScratchSomaHome(somaHome);
    const alias = join(root, "alias-soma");
    await symlink(somaHome, alias, "dir");
    await writeLegacyClaudeBinding(fakeHome, somaHome);
    runLifecycle(fakeHome, ["--soma-home", kind === "symlink" ? alias : somaHome]);
    expect((await stat(join(fakeHome, ".claude/rules/soma/MEMORY.md"))).isFile()).toBe(true);
    await expect(stat(join(somaHome, SCRATCH_SUBSTRATE_HOME_DIRNAME))).rejects.toThrow();
  });
}, 120_000);

test("a live installation bound to another source cannot authorize scratch writes outside it", async () => {
  await withTempRoot(async (root) => {
    const fakeHome = join(root, "home");
    const live = join(root, "live-soma");
    const scratch = join(root, "scratch-soma");
    await seedScratchSomaHome(live);
    await seedScratchSomaHome(scratch);
    const configPath = await writeLegacyClaudeBinding(fakeHome, live);
    const config = JSON.stringify({ somaHome: live });
    // A copy of live metadata inside scratch is not a binding from the substrate.
    await mkdir(join(scratch, "projections"), { recursive: true });
    await writeFile(join(scratch, "projections", "live-binding.json"), config);
    runLifecycle(fakeHome, ["--soma-home", scratch]);
    expect(await listFiles(fakeHome)).toEqual([configPath]);
    expect(await readFile(configPath, "utf8")).toBe(config);
    expect((await stat(join(scratch, SCRATCH_SUBSTRATE_HOME_DIRNAME, ".claude/rules/soma/MEMORY.md"))).isFile()).toBe(true);
  });
}, 120_000);

test("session-end with a scratch transcript and session id leaves the live home empty", async () => {
  await withTempRoot(async (root) => {
    const fakeHome = join(root, "home");
    const scratch = join(root, "scratch-soma");
    await mkdir(fakeHome, { recursive: true });
    await seedScratchSomaHome(scratch);
    const transcript = join(scratch, SCRATCH_SUBSTRATE_HOME_DIRNAME, ".claude/projects/project/session.jsonl");
    await mkdir(dirname(transcript), { recursive: true });
    const turns = [
      ["user", "Check the scratch lifecycle isolation behavior."],
      ["assistant", "I checked the home resolver and projection paths."],
      ["user", "Add regression coverage for the session end handler."],
      ["assistant", "The tests verify transcript routing and isolation."],
      ["user", "Run the checks and record the results."],
      ["assistant", "The scratch home contains all generated artifacts."],
      ["user", "Confirm that no live projection was changed."],
      ["user", "Include the session transcript in the check."],
      ["user", "Keep the generated digest inside scratch."],
    ];
    await writeFile(transcript, turns.map(([role, content]) => JSON.stringify({ type: role, message: { role, content } })).join("\n"));
    runLifecycle(fakeHome, ["--soma-home", scratch, "--session-id", "scratch-session", "--transcript", transcript], "session-end");
    expect(await listFiles(fakeHome)).toEqual([]);
    for (const file of await listFiles(root)) expect(relative(scratch, file).startsWith("..")).toBe(false);
    expect(await readFile(join(scratch, "memory/STATE/events.jsonl"), "utf8")).toContain("digest: written");
  });
}, 120_000);

test("session-end passes the derived home to a registered transcript handler", async () => {
  await withTempRoot(async (root) => {
    const scratch = join(root, "scratch-soma");
    await seedScratchSomaHome(scratch);
    let receivedHome: string | undefined;
    const restore = registerSessionEndTranscriptHandler("custom", async (input) => {
      receivedHome = input.homeDir;
      return { outcome: "skipped" };
    });
    try {
      await runSomaLifecycleSessionEnd({ somaHome: scratch, substrate: "custom", sessionId: "scratch-handler", transcriptPath: join(scratch, "session.jsonl") });
      expect(receivedHome).toBe(join(scratch, SCRATCH_SUBSTRATE_HOME_DIRNAME));
    } finally {
      restore();
    }
  });
});


test.each([
  ["claude-code", SOMA_CLAUDE_HOOK_CONFIG_RELATIVE_PATH],
  ["codex", CODEX_LIFECYCLE_CONFIG_PATH],
  ["grok", GROK_LIFECYCLE_CONFIG_PATH],
  ["pi-dev", PI_DEV_HOME_EXTENSION_PATH],
] as const)("legacy %s bindings accept aliases and reject copied or invalid sources", async (substrate, bindingPath) => {
  await withTempRoot(async (root) => {
    const liveHome = join(root, "home");
    const source = join(root, 'live "Soma"');
    const scratch = join(root, "scratch");
    const alias = join(root, "alias");
    await mkdir(source);
    await mkdir(scratch);
    await symlink(source, alias, "dir");
    const binding = join(liveHome, defaultSubstrateHome(substrate), bindingPath);
    await mkdir(dirname(binding), { recursive: true });
    const raw = substrate === "pi-dev"
      ? buildPiDevHomeProjection(portableProjectionInput, { homeDir: liveHome, somaHome: source }).bundle.files.find((file) => file.path === PI_DEV_HOME_EXTENSION_PATH)!.content
      : JSON.stringify({ somaHome: source });
    await writeFile(binding, raw);
    expect(await resolveInstalledLifecycleHomeDir({ somaHome: source, substrate }, liveHome)).toBe(liveHome);
    expect(await resolveInstalledLifecycleHomeDir({ somaHome: alias, substrate }, liveHome)).toBe(liveHome);
    expect(await resolveInstalledLifecycleHomeDir({ somaHome: scratch, substrate }, liveHome)).toBeUndefined();
    expect(await resolveInstalledLifecycleHomeDir({ somaHome: source, substrate, homeDir: scratch }, liveHome)).toBe(scratch);
    await writeFile(binding, "invalid binding");
    expect(await resolveInstalledLifecycleHomeDir({ somaHome: source, substrate }, liveHome)).toBeUndefined();
    await rm(binding);
    expect(await resolveInstalledLifecycleHomeDir({ somaHome: source, substrate }, liveHome)).toBeUndefined();
  });
});

async function materializeProjection(projection: SomaHomeProjection, substrateHome: string): Promise<void> {
  for (const file of projection.bundle.files) {
    const path = join(substrateHome, file.path);
    await mkdir(dirname(path), { recursive: true });
    await writeFile(path, file.content);
  }
}

function hookRuntimeEnv(runtimeHome: string) {
  return { ...process.env, HOME: runtimeHome, USERPROFILE: runtimeHome, BUN_RUNTIME_TRANSPILER_CACHE_PATH: "0" };
}

async function lifecycleRecorder(root: string): Promise<{ bunPath: string; recordPath: string }> {
  const recordPath = join(root, "lifecycle-argv.jsonl");
  const script = join(root, "recorder.ts");
  await writeFile(script, `import { appendFileSync } from "node:fs";\nappendFileSync(${JSON.stringify(recordPath)}, JSON.stringify(process.argv.slice(2)) + "\\n");\n`);
  const bunPath = join(root, "bun");
  const quote = (value: string) => "'" + value.replaceAll("'", "'\\''") + "'";
  await writeFile(bunPath, `#!/bin/sh\nexec ${quote(process.execPath)} ${quote(script)} "$@"\n`);
  await chmod(bunPath, 0o755);
  return { bunPath, recordPath };
}

async function assertRecordedLifecycle(recordPath: string, event: string, substrate: string, somaHome: string, homeDir: string) {
  const records = (await readFile(recordPath, "utf8")).trim().split("\n").map((line) => JSON.parse(line) as string[]);
  expect(records).toHaveLength(1);
  const args = records[0];
  expect(args[args.indexOf("lifecycle") + 1]).toBe(event);
  for (const [flag, value] of [["--soma-home", somaHome], ["--home-dir", homeDir], ["--substrate", substrate]] as const) {
    expect(args.filter((arg) => arg === flag)).toHaveLength(1);
    expect(args[args.indexOf(flag) + 1]).toBe(value);
  }
}

for (const event of ["session-start", "session-end"] as const) {
  test.each([
    ["codex", buildCodexHomeProjection, CODEX_LIFECYCLE_CONFIG_PATH],
    ["grok", buildGrokHomeProjection, GROK_LIFECYCLE_CONFIG_PATH],
  ] as const)(`%s installed ${event} hook emits both bound homes despite a different runtime HOME`, async (substrate, build, configPath) => {
    await withTempRoot(async (root) => {
      const homeDir = join(root, "installation-home");
      const runtimeHome = join(root, "runtime-home");
      const somaHome = join(root, "custom-soma-source");
      await mkdir(runtimeHome);
      const projection = build(portableProjectionInput, { homeDir, somaHome, somaRepoPath: repoRoot });
      const substrateHome = join(homeDir, defaultSubstrateHome(substrate));
      await materializeProjection(projection, substrateHome);
      const configFile = join(substrateHome, configPath);
      const config = JSON.parse(await readFile(configFile, "utf8"));
      expect(config).toMatchObject({ somaHome, homeDir });
      const { bunPath, recordPath } = await lifecycleRecorder(root);
      await writeFile(configFile, JSON.stringify({ ...config, bunPath }));

      const result = spawnSync(process.execPath, [join(substrateHome, "hooks/soma-lifecycle.mjs"), event], {
        cwd: repoRoot,
        input: JSON.stringify({ session_id: "home-binding-test", cwd: root }),
        encoding: "utf8",
        env: hookRuntimeEnv(runtimeHome),
        timeout: 30_000,
      });
      expect({ status: result.status, stderr: result.stderr }).toEqual({ status: 0, stderr: "" });
      const output = JSON.parse(result.stdout);
      expect(output.continue).toBe(true);
      expect(output.systemMessage ?? "").not.toContain("fell back");
      expect(output.systemMessage ?? "").not.toContain("failed");
      await assertRecordedLifecycle(recordPath, event, substrate, somaHome, homeDir);
      expect(await listFiles(runtimeHome)).toEqual([]);
    });
  }, 30_000);
}

test.each([
  [PI_DEV_HOME_EXTENSION_PATH, "session_shutdown", "session-end"],
  [PI_DEV_ALGORITHM_EXTENSION_PATH, "message_end", "algorithm-observed"],
] as const)("pi-dev %s executes its lifecycle handler with both installation homes", async (extensionPath, event, lifecycleEvent) => {
  await withTempRoot(async (root) => {
    const homeDir = join(root, "installation-home");
    const runtimeHome = join(root, "runtime-home");
    const somaHome = join(root, "custom-soma-source");
    await mkdir(runtimeHome);
    const projection = buildPiDevHomeProjection(portableProjectionInput, { homeDir, somaHome });
    const substrateHome = join(homeDir, defaultSubstrateHome("pi-dev"));
    await materializeProjection(projection, substrateHome);
    const { bunPath, recordPath } = await lifecycleRecorder(root);
    const result = spawnSync(process.execPath, [
      join(import.meta.dir, "fixtures/pi-lifecycle-binding-runner.ts"), join(substrateHome, extensionPath), event,
    ], {
      cwd: repoRoot,
      encoding: "utf8",
      env: { ...hookRuntimeEnv(runtimeHome), SOMA_REPO: repoRoot, PATH: `${dirname(bunPath)}:${process.env.PATH ?? ""}` },
      timeout: 30_000,
    });
    expect({ status: result.status, stderr: result.stderr }).toEqual({ status: 0, stderr: "" });
    await assertRecordedLifecycle(recordPath, lifecycleEvent, "pi-dev", somaHome, homeDir);
    expect(await listFiles(runtimeHome)).toEqual([]);
  });
}, 30_000);

test("the default Soma path without an installed binding is isolated too", async () => {
  await withTempRoot(async (root) => {
    const fakeHome = join(root, "home");
    const scratch = join(fakeHome, ".soma");
    await seedScratchSomaHome(scratch);
    runLifecycle(fakeHome, ["--soma-home", scratch]);
    for (const file of await listFiles(root)) expect(relative(scratch, file).startsWith("..")).toBe(false);
    expect((await stat(join(scratch, SCRATCH_SUBSTRATE_HOME_DIRNAME, ".claude/rules/soma/MEMORY.md"))).isFile()).toBe(true);
  });
}, 120_000);

// Arbitrary install-time --home-dir values are not available to an old hook's
// subprocess. Do not guess a destination from copied Soma-side metadata.
test("a relocated legacy installation reports isolation and requires an explicit destination", async () => {
  await withTempRoot(async (root) => {
    const fakeHome = join(root, "os-home");
    const relocatedHome = join(root, "relocated-home");
    const somaHome = join(root, "live-soma");
    await mkdir(fakeHome);
    await seedScratchSomaHome(somaHome);
    const configPath = await writeLegacyClaudeBinding(relocatedHome, somaHome);
    const config = JSON.stringify({ somaHome });
    const memoryPath = join(relocatedHome, ".claude/rules/soma/MEMORY.md");
    await mkdir(dirname(memoryPath), { recursive: true });
    await writeFile(memoryPath, "previous live projection\n");

    const isolated = runLifecycle(fakeHome, ["--soma-home", somaHome]);
    expect(isolated.stderr).toContain("Soma lifecycle: no matching installed home binding");
    expect(isolated.stderr).toContain("--home-dir");
    expect(isolated.stderr).toContain("reproject");
    expect(isolated.stdout).toContain("substrate destination: isolated");
    expect(await readFile(memoryPath, "utf8")).toBe("previous live projection\n");
    expect(await readFile(configPath, "utf8")).toBe(config);
    expect(await listFiles(fakeHome)).toEqual([]);
    expect((await stat(join(somaHome, SCRATCH_SUBSTRATE_HOME_DIRNAME, ".claude/rules/soma/MEMORY.md"))).isFile()).toBe(true);

    const explicit = runLifecycle(fakeHome, ["--soma-home", somaHome, "--home-dir", relocatedHome]);
    expect(explicit.stderr).not.toContain("no matching installed home binding");
    expect(await readFile(memoryPath, "utf8")).toContain("isolation-fact");
    expect(await listFiles(fakeHome)).toEqual([]);
  });
}, 120_000);

test("disposing a temporary transcript handler restores the previous registration", async () => {
  await withTempRoot(async (root) => {
    const scratch = join(root, "soma");
    await seedScratchSomaHome(scratch);
    const calls: string[] = [];
    const restoreOriginal = registerSessionEndTranscriptHandler("custom", async () => {
      calls.push("previous");
      return { outcome: "skipped" };
    });
    const restorePrevious = registerSessionEndTranscriptHandler("custom", async () => {
      calls.push("temporary");
      return { outcome: "skipped" };
    });
    const options = { somaHome: scratch, substrate: "custom" as const, sessionId: "restore-handler", transcriptPath: join(scratch, "session.jsonl") };
    try {
      await runSomaLifecycleSessionEnd(options);
      restorePrevious();
      await runSomaLifecycleSessionEnd(options);
      expect(calls).toEqual(["temporary", "previous"]);
    } finally {
      restorePrevious();
      restoreOriginal();
    }
  });
});
