import { mkdir, mkdtemp, readFile, rm, stat, utimes, writeFile } from "node:fs/promises";
import * as fs from "node:fs/promises";
import { dirname, join, sep } from "node:path";
import { tmpdir } from "node:os";
import { expect, spyOn, test } from "bun:test";
import { bootstrapSomaHome } from "../../src/flows/onboarding/home-bootstrap";
import { loadSomaHome } from "../../src/home/index";
import * as home from "../../src/home/index";
import { reprojectSubstrateMemoryProjection } from "../../src/flows/lifecycle/memory-projection-reproject";
import { runSomaLifecycleSessionStart } from "../../src/flows/lifecycle/lifecycle";
import { serializeMemoryNote, type SomaMemoryNote } from "../../src/memory/index";
import { somaMemoryEventsPath } from "../../src/events/index";
import { memoryIndexPath } from "../../src/memory/index";
import { memoryNotePath, type WritableType } from "../../src/memory/index";

async function readEvents(somaHome: string): Promise<Record<string, unknown>[]> {
  const raw = await readFile(somaMemoryEventsPath(somaHome), "utf8").catch(() => "");
  return raw
    .split("\n")
    .filter((line) => line.trim())
    .map((line) => JSON.parse(line) as Record<string, unknown>);
}

async function withTempHome<T>(fn: (homeDir: string) => Promise<T>): Promise<T> {
  const homeDir = await mkdtemp(join(tmpdir(), "soma-memory-reproject-"));
  try {
    return await fn(homeDir);
  } finally {
    await rm(homeDir, { recursive: true, force: true });
  }
}

function note(overrides: Partial<SomaMemoryNote> & { id: string; body: string }): SomaMemoryNote {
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
    ...overrides,
  };
}

async function seed(somaHome: string, n: SomaMemoryNote): Promise<void> {
  const path = memoryNotePath(somaHome, n.type as WritableType, n.id);
  await mkdir(dirname(path), { recursive: true });
  await writeFile(path, serializeMemoryNote(n), "utf8");
}

const FAR_PAST = new Date("2020-01-01T00:00:00.000Z");

/** Narrow a nullable `projected` path to `string`, failing loudly if absent. */
function expectProjected(projected: string | null): string {
  if (projected === null) throw new Error("expected reprojectSubstrateMemoryProjection to project a file");
  return projected;
}

test("reprojectSubstrateMemoryProjection skips loading skills", async () => {
  await withTempHome(async (homeDir) => {
    const { somaHome } = await bootstrapSomaHome({ homeDir });
    await seed(somaHome, note({ id: "fact", body: "the gateway retries thrice", trust: "principal" }));
    const skillRoot = join(somaHome, "skills", "reprojection-read-guard");
    const referencesRoot = join(skillRoot, "references");
    const guidePath = join(referencesRoot, "guide.md");
    await mkdir(referencesRoot, { recursive: true });
    await writeFile(join(skillRoot, "SKILL.md"), "---\nname: reprojection-read-guard\ndescription: Skill read guard fixture\n---\n");
    await writeFile(guidePath, "Skill reference content\n");

    const reads = spyOn(fs, "readFile");
    const walks = spyOn(fs, "readdir");
    const loadHome = home.loadSomaHome;
    const loadedInputs: Awaited<ReturnType<typeof loadSomaHome>>[] = [];
    const homeLoads = spyOn(home, "loadSomaHome").mockImplementation(async (...args) => {
      const input = await loadHome(...args);
      loadedInputs.push(input);
      return input;
    });
    const referenceReads = () => reads.mock.calls
      .map(([path]) => path)
      .filter((path) => typeof path === "string" && path.startsWith(`${referencesRoot}${sep}`));
    const skillWalks = () => walks.mock.calls
      .map(([path]) => path)
      .filter((path) => typeof path === "string" && (path === skillRoot || path.startsWith(`${skillRoot}${sep}`)));
    try {
      const input = await loadSomaHome(somaHome);
      expect(input.profile.skills.find((skill) => skill.name === "reprojection-read-guard")?.files).toHaveLength(2);
      expect(referenceReads()).toContain(guidePath);
      expect(skillWalks()).toContain(skillRoot);
      reads.mockClear();
      walks.mockClear();
      loadedInputs.length = 0;

      const result = await reprojectSubstrateMemoryProjection({ substrate: "codex", homeDir });

      expect(referenceReads()).toEqual([]);
      expect(skillWalks()).toEqual([]);
      expect(loadedInputs.map((input) => input.profile.skills)).toEqual([[]]);
      expect(result.projected).toBe(join(homeDir, ".codex", "memories", "soma", "memory-index.md"));
      expect(await readFile(expectProjected(result.projected), "utf8")).toContain("fact —");
    } finally {
      homeLoads.mockRestore();
      walks.mockRestore();
      reads.mockRestore();
    }
  });
});

test("reprojectSubstrateMemoryProjection writes only the memory bundle file, not CONTEXT/PURPOSE/SKILLS", async () => {
  await withTempHome(async (homeDir) => {
    const { somaHome } = await bootstrapSomaHome({ homeDir });
    await seed(somaHome, note({ id: "fact", body: "the gateway retries thrice", trust: "principal" }));

    const result = await reprojectSubstrateMemoryProjection({ substrate: "claude-code", homeDir });

    expect(result.reindexed).toBe(true); // missing-index → first rebuild
    expect(result.projected).toBe(join(homeDir, ".claude", "rules", "soma", "MEMORY.md"));
    const content = await readFile(expectProjected(result.projected), "utf8");
    expect(content).toContain("fact —");

    // Sibling projection files were never written by a reproject — CONTEXT.md /
    // PURPOSE.md / SKILLS.md are install/reproject-owned, not reproject-owned.
    await expect(stat(join(homeDir, ".claude", "rules", "soma", "CONTEXT.md"))).rejects.toThrow();
    await expect(stat(join(homeDir, ".claude", "rules", "soma", "PURPOSE.md"))).rejects.toThrow();
    await expect(stat(join(homeDir, ".claude", "rules", "soma", "SKILLS.md"))).rejects.toThrow();
  });
});

test("reprojectSubstrateMemoryProjection appends one memory.projection event with the note count", async () => {
  await withTempHome(async (homeDir) => {
    const { somaHome } = await bootstrapSomaHome({ homeDir });
    await seed(somaHome, note({ id: "fact-a", body: "the gateway retries thrice", trust: "principal" }));
    await seed(somaHome, note({ id: "fact-b", body: "the cache evicts on write", trust: "principal" }));

    await reprojectSubstrateMemoryProjection({ substrate: "claude-code", homeDir });

    const projections = (await readEvents(somaHome)).filter((e) => e.kind === "memory.projection");
    expect(projections).toHaveLength(1); // ONE event per projection, not per note
    expect(projections[0]).toMatchObject({ substrate: "claude-code" });
    expect((projections[0].metadata as { noteCount: number }).noteCount).toBe(2);
  });
});

test("reprojectSubstrateMemoryProjection is idempotent — an unchanged reproject does not rewrite MEMORY.md", async () => {
  await withTempHome(async (homeDir) => {
    const { somaHome } = await bootstrapSomaHome({ homeDir });
    await seed(somaHome, note({ id: "fact", body: "the gateway retries thrice", trust: "principal" }));

    const first = await reprojectSubstrateMemoryProjection({ substrate: "claude-code", homeDir });
    const target = expectProjected(first.projected);

    // Backdate the projected file, then reproject again with NOTHING changed: the
    // index is up to date AND the rendered content is identical, so the write is
    // skipped and the mtime does not move (a truly idle SessionStart is disk-free).
    await utimes(target, FAR_PAST, FAR_PAST);
    const second = await reprojectSubstrateMemoryProjection({ substrate: "claude-code", homeDir });

    expect(second.reindexed).toBe(false); // no note newer than the index
    expect(second.projected).toBe(target); // still projected
    expect((await stat(target)).mtimeMs).toBe(FAR_PAST.getTime()); // NOT rewritten
  });
});

test("reprojectSubstrateMemoryProjection picks up a new note across a simulated rebuild", async () => {
  await withTempHome(async (homeDir) => {
    const { somaHome } = await bootstrapSomaHome({ homeDir });

    const first = await reprojectSubstrateMemoryProjection({ substrate: "claude-code", homeDir });
    expect(first.reindexed).toBe(true); // missing-index → rebuild (empty-corpus placeholder)
    const firstContent = await readFile(expectProjected(first.projected), "utf8");
    expect(firstContent).toContain("No notes have earned an index line yet");

    // Force the just-built index stale relative to a NEW note about to land —
    // deterministic regardless of real mtime resolution (see memory-index.test.ts).
    await utimes(memoryIndexPath(somaHome), FAR_PAST, FAR_PAST);
    await seed(somaHome, note({ id: "new-fact", body: "newly learned", trust: "principal" }));

    const second = await reprojectSubstrateMemoryProjection({ substrate: "claude-code", homeDir });

    expect(second.reindexed).toBe(true);
    const secondContent = await readFile(expectProjected(second.projected), "utf8");
    expect(secondContent).toContain("new-fact —");
  });
});

test("reprojectSubstrateMemoryProjection no-ops when the index is up to date but empty", async () => {
  await withTempHome(async (homeDir) => {
    const { somaHome } = await bootstrapSomaHome({ homeDir });
    // Present (so reindex has nothing to rebuild — no notes exist, so it can
    // never look stale) but whitespace-only: loadMemoryIndexForProjection
    // treats that as "no memory file to project", per M4.
    await mkdir(dirname(memoryIndexPath(somaHome)), { recursive: true });
    await writeFile(memoryIndexPath(somaHome), "   \n", "utf8");

    const result = await reprojectSubstrateMemoryProjection({ substrate: "claude-code", homeDir });

    expect(result).toEqual({ reindexed: false, projected: null });
  });
});

test("reprojectSubstrateMemoryProjection no-ops (but still reindexes) for a SubstrateId with no install spec", async () => {
  await withTempHome(async (homeDir) => {
    await bootstrapSomaHome({ homeDir });
    // "custom"/"cortex" are valid SubstrateId values but have no install spec —
    // no default home, no home-projection builder — so there is nothing to
    // project, even though the index itself can still be (re)built.
    const result = await reprojectSubstrateMemoryProjection({ substrate: "custom", homeDir });
    expect(result.reindexed).toBe(true);
    expect(result.projected).toBeNull();
  });
});

test("a codex session start reprojects codex's own memory file and leaves claude-code's untouched", async () => {
  await withTempHome(async (homeDir) => {
    const { somaHome } = await bootstrapSomaHome({ homeDir });
    await seed(somaHome, note({ id: "fact", body: "the gateway retries thrice", trust: "principal" }));

    // Pre-existing claude-code memory file with a sentinel — a codex session
    // start must leave it byte-for-byte unchanged (memory reproject is scoped to
    // the ACTIVE substrate, so it must not write another substrate's file).
    const claudeMemory = join(homeDir, ".claude", "rules", "soma", "MEMORY.md");
    await mkdir(dirname(claudeMemory), { recursive: true });
    const sentinel = "SENTINEL — claude-code owned\n";
    await writeFile(claudeMemory, sentinel, "utf8");

    // Exercise the ACTUAL session-start handler the codex hook drives — its
    // hook (codex-hook-entry.mjs) just spawns `soma lifecycle session-start
    // --substrate codex`, i.e. this function — so codex rides the same
    // substrate-neutral reproject to its OWN path (the verbatim index).
    await runSomaLifecycleSessionStart({ substrate: "codex", homeDir });

    const codexMemory = join(homeDir, ".codex", "memories", "soma", "memory-index.md");
    expect(await readFile(codexMemory, "utf8")).toContain("fact —");
    // The pre-existing claude-code file is untouched — not just "absent".
    expect(await readFile(claudeMemory, "utf8")).toBe(sentinel);
  });
});

test("reprojectSubstrateMemoryProjection no-ops for registered substrates with no memory file (cursor/grok/pi-dev)", async () => {
  await withTempHome(async (homeDir) => {
    const { somaHome } = await bootstrapSomaHome({ homeDir });
    await seed(somaHome, note({ id: "fact", body: "x", trust: "principal" }));
    // These HAVE an install spec (unlike "custom") but project no memory file,
    // so the content match finds nothing → projected null (the index itself is
    // still (re)built, so reindexing is unaffected).
    for (const substrate of ["cursor", "grok", "pi-dev"] as const) {
      const result = await reprojectSubstrateMemoryProjection({ substrate, homeDir });
      expect(result.projected).toBeNull();
    }
  });
});
