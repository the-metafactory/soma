import { mkdir, mkdtemp, readFile, rm, unlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { expect, test } from "bun:test";
import { MemoryNoteError, parseMemoryNote, serializeMemoryNote } from "../../src/memory/memory-note";
import { mergeAndCloseAssistantPair } from "../../src/memory/memory-write";
import type { SomaMemoryNote } from "../../src/memory/types";

const NOW = new Date("2026-07-04T10:00:00.000Z");

async function withTempSoma<T>(fn: (somaHome: string) => Promise<T>): Promise<T> {
  const dir = await mkdtemp(join(tmpdir(), "soma-merge-fail-closed-"));
  try {
    return await fn(join(dir, ".soma"));
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
}

/** An assistant-trust note eligible for the #428 auto-merge, at memory/semantic/<id>.md. */
function assistantNote(id: string, body: string): SomaMemoryNote {
  return {
    id,
    type: "semantic",
    body,
    created: "2026-07-01",
    last_verified: "2026-07-01",
    valid_until: null,
    provenance: "consolidation",
    trust: "assistant",
    source_of_truth: null,
    project: null,
    links: [],
    resurface_count: 0,
  };
}

async function writeNote(somaHome: string, id: string, note: SomaMemoryNote): Promise<string> {
  const path = join(somaHome, "memory", "semantic", `${id}.md`);
  await mkdir(dirname(path), { recursive: true });
  await writeFile(path, serializeMemoryNote(note), "utf8");
  return path;
}

test("a pair member that vanished since planning is a planned skip, not a failure", async () => {
  await withTempSoma(async (somaHome) => {
    await writeNote(somaHome, "a", assistantNote("a", "gateway retries thrice before dead lettering"));
    const dropPath = await writeNote(somaHome, "b", assistantNote("b", "gateway retries thrice before dead lettering now"));
    await unlink(dropPath); // closed or removed by another process between plan and apply

    await expect(mergeAndCloseAssistantPair(somaHome, NOW, "claude-code", "a", "b")).resolves.toBeUndefined();
  });
});

test("a pair member that exists but cannot be parsed is a fault, not a skip", async () => {
  await withTempSoma(async (somaHome) => {
    const keepPath = await writeNote(somaHome, "a", assistantNote("a", "gateway retries thrice before dead lettering"));
    const dropPath = await writeNote(somaHome, "b", assistantNote("b", "gateway retries thrice before dead lettering now"));
    // Present on disk, unparseable: this is not "the note is gone", so the merge
    // must fail loudly instead of reporting the pair as already skipped.
    await writeFile(dropPath, "this is not a valid note frontmatter", "utf8");

    await expect(mergeAndCloseAssistantPair(somaHome, NOW, "claude-code", "a", "b")).rejects.toThrow(MemoryNoteError);

    // The keep note is untouched: the fault did not leave a half-applied merge.
    const kept = parseMemoryNote(await readFile(keepPath, "utf8"));
    expect(kept.body).not.toContain("**Update");
    expect(kept.links).toEqual([]);
  });
});
