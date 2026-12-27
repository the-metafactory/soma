/**
 * Notes with a project load only in that project. The projected memory file is
 * shared by every directory, so the rows reach a session through its
 * session-start hook, which knows the directory.
 */
import { spawnSync } from "node:child_process";
import { mkdir, mkdtemp, readdir, readFile, rm, utimes, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { expect, test } from "bun:test";
import { parseMemoryArgs } from "../src/cli/memory";
import { loadProjectMemory, memoryIndexPath, memoryNotePath, rebuildMemoryIndex, RECALL_TRIGGER_MAX, renderMemoryIndex, reindexMemoryIfStale, serializeMemoryNote, type SomaMemoryNote } from "../src/memory/index";
import { installSomaForDsh } from "../src/flows/onboarding/index";
import { ANTIGRAVITY_DEFAULT_HOME } from "../src/policy/private-roots";
import { ANTIGRAVITY_HOOK_ENTRY_PATH } from "../src/substrates/adapters/antigravity/projection-constants";
import { installSomaForAntigravity, installSomaForClaudeCode, installSomaForCodex, sharingStagedRuntime } from "./fixtures/shared-runtime";

const installDsh = sharingStagedRuntime(installSomaForDsh);

const NOW = new Date("2026-07-11T10:00:00.000Z");

function note(overrides: Partial<SomaMemoryNote> & { id: string }): SomaMemoryNote {
  return {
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
    body: "body",
    ...overrides,
  };
}

async function seed(somaHome: string, value: SomaMemoryNote): Promise<void> {
  const path = memoryNotePath(somaHome, "semantic", value.id);
  await mkdir(dirname(path), { recursive: true });
  await writeFile(path, serializeMemoryNote(value), "utf8");
}

async function withTempDir<T>(run: (root: string) => Promise<T>): Promise<T> {
  const root = await mkdtemp(join(tmpdir(), "soma-project-memory-"));
  try {
    return await run(root);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
}

test("a note with a project leaves the global index, which counts it in a footer", () => {
  const { content, admitted, rendered, scoped } = renderMemoryIndex(
    [note({ id: "everywhere" }), note({ id: "in-game", project: "game" }), note({ id: "in-game-2", project: "game" })],
    NOW,
  );
  expect(content).toContain("- everywhere — ");
  expect(content).not.toContain("- in-game");
  expect(content).toContain("2 more note(s) load only in their project (game 2)");
  expect({ admitted, rendered, scoped }).toEqual({ admitted: 1, rendered: 1, scoped: 2 });
});

test("the footer stays short however many projects there are, and the global rows keep their place", () => {
  const scoped = Array.from({ length: 2_000 }, (_, i) => note({ id: `n${i}`, project: `project-${i}-${"ü".repeat(90)}` }));
  const big = [note({ id: "b1", project: "zebra" }), note({ id: "b2", project: "zebra" })];
  const { content, rendered } = renderMemoryIndex([note({ id: "everywhere" }), ...scoped, ...big], NOW);
  const footer = content.split("\n").find((line) => line.includes("load only in their project")) ?? "";
  expect(rendered).toBe(1);
  expect(footer).toStartWith("_2002 more note(s) load only in their project (zebra 2, project-0-");
  const omitted = Number(/and (\d+) more project\(s\)/.exec(footer)?.[1]);
  expect(omitted + footer.split(", ").length - 1).toBe(2_001);
  expect(Buffer.byteLength(footer)).toBeLessThan(700);
});

/** An index as Soma wrote it before project notes left it, newer than every note. */
async function seedOldIndex(somaHome: string): Promise<void> {
  await seed(somaHome, note({ id: "in-game", project: "game" }));
  const path = memoryIndexPath(somaHome);
  await writeFile(path, "# Soma Memory Index\n\n## Semantic\n- in-game — body · principal, verified 1d ago\n", "utf8");
  const later = new Date(Date.now() + 86_400_000);
  await utimes(path, later, later);
}

test("a session start replaces an index from before this format, though no note is newer, and then leaves it alone", async () => {
  await withTempDir(async (somaHome) => {
    await seedOldIndex(somaHome);
    expect(await reindexMemoryIfStale({ somaHome, now: NOW })).toEqual({ rebuilt: true, reason: "rebuilt" });
    expect(await readFile(memoryIndexPath(somaHome), "utf8")).not.toContain("- in-game");
    expect(await reindexMemoryIfStale({ somaHome, now: NOW })).toEqual({ rebuilt: false, reason: "up-to-date" });
  });
});

test("an install on a substrate without a session hook does not project the project rows of an old index", async () => {
  await withTempDir(async (homeDir) => {
    const { somaHome } = await installDsh({ homeDir });
    await seedOldIndex(somaHome.somaHome);
    await installDsh({ homeDir });
    const projected = await readFile(join(homeDir, ".dsh/skills/soma/memory-index.md"), "utf8");
    expect(projected).toContain("1 more note(s) load only in their project (game 1)");
    expect(projected).not.toContain("- in-game");
  });
});

test("a project gets the rows of its own admitted notes, from any folder of its repository", async () => {
  await withTempDir(async (root) => {
    const somaHome = join(root, "home");
    await seed(somaHome, note({ id: "everywhere" }));
    await seed(somaHome, note({ id: "in-game", hook: "Before a capture", project: "game" }));
    await seed(somaHome, note({ id: "unvouched", project: "game", trust: "quarantined" }));
    await seed(somaHome, note({ id: "in-shop", project: "shop" }));
    for (const dir of ["game/.git", "game/src/deep", "other/.git", "plain"]) await mkdir(join(root, dir), { recursive: true });

    const rows = await loadProjectMemory({ somaHome, cwd: join(root, "game/src/deep"), now: NOW });
    expect(rows).toStartWith("# Soma Project Memory: game\n");
    expect(rows).toContain("- in-game — Before a capture · principal");
    expect(rows).not.toMatch(/everywhere|unvouched|in-shop|load only/);
    expect(await loadProjectMemory({ somaHome, cwd: join(root, "other"), now: NOW })).toBeUndefined();
    expect(await loadProjectMemory({ somaHome, cwd: join(root, "plain"), now: NOW })).toBeUndefined();
  });
});

test("an index built while a note was unreadable is rebuilt until every note can be read", async () => {
  await withTempDir(async (somaHome) => {
    await seed(somaHome, note({ id: "good" }));
    const broken = memoryNotePath(somaHome, "semantic", "later");
    await writeFile(broken, "no frontmatter", "utf8");
    expect((await rebuildMemoryIndex({ somaHome, now: NOW })).unreadable).toHaveLength(1);
    await seed(somaHome, note({ id: "later" }));
    const old = new Date(0);
    for (const path of [broken, dirname(broken), memoryNotePath(somaHome, "semantic", "good")]) await utimes(path, old, old);

    expect((await reindexMemoryIfStale({ somaHome, now: NOW })).rebuilt).toBe(true);
    expect(await readFile(join(somaHome, "memory/INDEX.md"), "utf8")).toContain("- later");
    expect((await reindexMemoryIfStale({ somaHome, now: NOW })).rebuilt).toBe(false);
  });
});

const HOOKS = [
  { substrate: "claude-code", install: installSomaForClaudeCode, hook: ".claude/hooks/soma/soma-claude-code-hook.mjs", event: "session-start" },
  { substrate: "codex", install: installSomaForCodex, hook: ".codex/hooks/soma-lifecycle.mjs", event: "session-start" },
  { substrate: "antigravity", install: installSomaForAntigravity, hook: join(ANTIGRAVITY_DEFAULT_HOME, ANTIGRAVITY_HOOK_ENTRY_PATH), event: "SessionStart" },
] as const;

function startHook(homeDir: string, { hook, event }: (typeof HOOKS)[number], cwd: string): { stdout: string; stderr: string } {
  const { status, stdout, stderr } = spawnSync(process.execPath, [join(homeDir, hook), event], {
    input: JSON.stringify({ cwd }),
    // An SDK session of Claude Code starts no lifecycle process, and still gets its project's rows.
    env: { ...process.env, HOME: homeDir, CLAUDE_CODE_ENTRYPOINT: "sdk-cli" },
    encoding: "utf8",
  });
  expect(status).toBe(0);
  return { stdout, stderr };
}

for (const target of HOOKS) {
  const { substrate, install } = target;
  test(`the installed ${substrate} session-start hook adds the rows in the project and none elsewhere`, async () => {
    await withTempDir(async (homeDir) => {
      const { somaHome } = await install({ homeDir });
      await seed(somaHome.somaHome, note({ id: "in-game", hook: "Before a capture", project: "game" }));
      for (const dir of ["game/.git", "shop/.git"]) await mkdir(join(homeDir, dir), { recursive: true });
      const start = (dir: string): string => startHook(homeDir, target, join(homeDir, dir)).stdout;

      expect(start("game")).toContain("- in-game — Before a capture");
      expect(start("shop")).not.toContain("in-game");
    });
  });
}

for (const target of HOOKS) {
  const { substrate, install } = target;
  test(`the installed ${substrate} session-start hook names an unreadable note on stderr and still adds the other rows`, async () => {
    await withTempDir(async (homeDir) => {
      const { somaHome } = await install({ homeDir });
      await seed(somaHome.somaHome, note({ id: "in-game", hook: "Before a capture", project: "game" }));
      await writeFile(memoryNotePath(somaHome.somaHome, "semantic", "broken"), "no frontmatter", "utf8");
      await mkdir(join(homeDir, "game/.git"), { recursive: true });
      const { stdout, stderr } = startHook(homeDir, target, join(homeDir, "game"));
      expect(stdout).toContain("- in-game — Before a capture");
      expect(stderr).toMatch(/Soma project memory may be incomplete: 1 note path\(s\) could not be read, first .*broken\.md/);
    });
  });
}

for (const target of HOOKS) {
  const { substrate, install, hook } = target;
  for (const [failure, reaction, reported] of [["fails", "echo boom >&2; exit 3", "boom"], ["hangs", "exec sleep 20", "ETIMEDOUT"]] as const) {
    test(`the installed ${substrate} session-start hook says on stderr that the project read ${failure}, and starts the session`, async () => {
      await withTempDir(async (homeDir) => {
        await install({ homeDir });
        const hookDir = dirname(join(homeDir, hook));
        const bun = join(homeDir, "bun.sh");
        await writeFile(bun, `#!/bin/sh\ncase " $* " in *" project-index "*) ${reaction};; esac\nexec '${process.execPath}' "$@"\n`, { mode: 0o755 });
        for (const name of (await readdir(hookDir)).filter((file) => file.endsWith(".config.json"))) {
          const path = join(hookDir, name);
          await writeFile(path, JSON.stringify({ ...(JSON.parse(await readFile(path, "utf8")) as Record<string, unknown>), bunPath: bun }));
        }
        const { stderr } = startHook(homeDir, target, homeDir);
        expect(stderr).toMatch(new RegExp(`Soma project memory unavailable: .*${reported}`));
      });
    });
  }
}

test("a trigger that is too long ends after a clause, or after a word when it has no clause", () => {
  const row = (hook: string): string => /— (.*) · principal/.exec(renderMemoryIndex([note({ id: "n", hook })], NOW).content)?.[1] ?? "";
  const clause = "first situation that calls for it";
  expect(row(`${clause}, ${clause}, ${clause}, then a last clause that does not fit`)).toBe(`${clause}, ${clause}, ${clause}`);
  expect(row("word ".repeat(40).trim())).toBe("word ".repeat(24).trim());
  expect(row("x".repeat(RECALL_TRIGGER_MAX))).toHaveLength(RECALL_TRIGGER_MAX);
});

test("soma memory write refuses a recall trigger that an index row would cut", () => {
  const write = (trigger: string) => () =>
    parseMemoryArgs(["memory", "write", "--trigger", "principal-correction", "--principal-authority", "--id", "n", "--type", "semantic", "--body", "x", "--recall-trigger", trigger]);
  expect(write("x".repeat(RECALL_TRIGGER_MAX))).not.toThrow();
  expect(write("x".repeat(RECALL_TRIGGER_MAX + 1))).toThrow("--recall-trigger is 121 characters; an index row shows 120");
});
