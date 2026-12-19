/**
 * Quarantine triage (`soma memory quarantine list|approve|archive`): backfilled
 * notes can be ranked, promoted to principal trust through the governed
 * supersede path, or closed, without editing note files by hand.
 */
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { dirname, join } from "node:path";
import { tmpdir } from "node:os";
import { expect, test } from "bun:test";
import {
  memoryIndexPath,
  memoryNotePath,
  parseMemoryNote,
  recallMemory,
  runMemoryBackfill,
  serializeMemoryNote,
  type SomaMemoryNote,
  type WritableType,
} from "../../src/memory/index";
import { appendSomaMemoryEvent, somaMemoryEventsPath, type SomaMemoryEvent } from "../../src/events/index";
import { createPaths } from "../../src/core/index";
import {
  approveQuarantinedNote,
  archiveQuarantinedNote,
  defaultApprovedNoteId,
  listQuarantinedNotes,
  parseMemoryArgs,
  runMemoryCli,
} from "../../src/cli/memory";

const NOW = new Date("2026-07-11T10:00:00.000Z");

async function withTempSoma<T>(fn: (somaHome: string) => Promise<T>): Promise<T> {
  const dir = await mkdtemp(join(tmpdir(), "soma-quarantine-"));
  const somaHome = join(dir, ".soma");
  try {
    return await fn(somaHome);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
}

async function seedNote(somaHome: string, overrides: Partial<SomaMemoryNote> & { id: string; body: string }): Promise<string> {
  const note: SomaMemoryNote = {
    type: "semantic",
    created: "2026-07-01",
    last_verified: "2026-07-01",
    valid_until: null,
    provenance: "import",
    trust: "quarantined",
    source_of_truth: null,
    project: null,
    links: [],
    resurface_count: 0,
    ...overrides,
  };
  const path = memoryNotePath(somaHome, note.type as WritableType, note.id);
  await mkdir(dirname(path), { recursive: true });
  await writeFile(path, serializeMemoryNote(note), "utf8");
  return path;
}

async function recordRecall(somaHome: string, noteIds: string[]): Promise<void> {
  await appendSomaMemoryEvent(somaHome, {
    timestamp: NOW.toISOString(),
    substrate: "custom",
    kind: "memory.recall",
    summary: "test recall",
    metadata: { query: "q", terms: ["q"], noteIds, resultCount: noteIds.length, unresolvedLinksCount: 0 },
  });
}

async function readEvents(somaHome: string): Promise<SomaMemoryEvent[]> {
  const content = await readFile(somaMemoryEventsPath(somaHome), "utf8");
  return content.trim().split("\n").filter(Boolean).map((line) => JSON.parse(line) as SomaMemoryEvent);
}

async function readNote(path: string): Promise<SomaMemoryNote> {
  return parseMemoryNote(await readFile(path, "utf8"));
}

test("list ranks active quarantined notes by recall hits, then recency, and leaves other tiers out", async () => {
  await withTempSoma(async (somaHome) => {
    await seedNote(somaHome, { id: "never-recalled-new", body: "fresh but unread", last_verified: "2026-07-09" });
    await seedNote(somaHome, { id: "never-recalled-old", body: "old and unread", last_verified: "2026-06-01" });
    await seedNote(somaHome, { id: "recalled-twice", body: "read twice", last_verified: "2026-05-01" });
    await seedNote(somaHome, { id: "recalled-once", body: "read once", last_verified: "2026-05-01" });
    await seedNote(somaHome, { id: "principal-note", body: "vouched", trust: "principal", provenance: "conversation" });
    await seedNote(somaHome, { id: "closed-quarantined", body: "closed", valid_until: "2026-07-02" });
    await recordRecall(somaHome, ["recalled-twice", "recalled-once", "principal-note"]);
    await recordRecall(somaHome, ["recalled-twice"]);

    const result = await listQuarantinedNotes({ somaHome });
    expect(result.total).toBe(4);
    expect(result.notes.map((note) => [note.id, note.recalled])).toEqual([
      ["recalled-twice", 2],
      ["recalled-once", 1],
      ["never-recalled-new", 0],
      ["never-recalled-old", 0],
    ]);

    const limited = await listQuarantinedNotes({ somaHome, limit: 1 });
    expect(limited.total).toBe(4);
    expect(limited.notes.map((note) => note.id)).toEqual(["recalled-twice"]);
    await expect(listQuarantinedNotes({ somaHome, limit: 0 })).rejects.toThrow(/positive integer/);
  });
});

test("approve supersedes a backfilled note with a principal-trust copy, journals it, and admits it to the INDEX", async () => {
  await withTempSoma(async (somaHome) => {
    const source = join(somaHome, "memory", "KNOWLEDGE", "deploy-keys.md");
    await mkdir(dirname(source), { recursive: true });
    await writeFile(source, "Deploy keys rotate every ninety days on the staging cluster.", "utf8");
    const backfill = await runMemoryBackfill({ somaHome, now: NOW });
    const quarantinedId = backfill.entries[0].noteId;
    expect(backfill.writtenCount).toBe(1);

    await expect(approveQuarantinedNote({ somaHome, id: quarantinedId, now: NOW })).rejects.toThrow(/--principal-authority/);

    const result = await approveQuarantinedNote({ somaHome, id: quarantinedId, principalAuthority: true, now: NOW });
    const approvedId = defaultApprovedNoteId(quarantinedId);
    expect(result.write.note).toMatchObject({ id: approvedId, trust: "principal", type: "semantic", source_of_truth: source });
    expect(result.write.note.body).toBe("Deploy keys rotate every ninety days on the staging cluster.");
    expect(result.write.note.links).toContain(quarantinedId);
    expect(result.write.supersededId).toBe(quarantinedId);

    const closed = await readNote(memoryNotePath(somaHome, "semantic", quarantinedId));
    expect(closed.valid_until).toBe("2026-07-11");
    expect(closed.trust).toBe("quarantined");

    const supersede = (await readEvents(somaHome)).filter((event) => event.kind === "memory.write.supersede");
    expect(supersede).toHaveLength(1);
    expect(supersede[0].metadata).toMatchObject({ id: approvedId, supersededId: quarantinedId, principalAuthority: true });

    const index = await readFile(memoryIndexPath(somaHome), "utf8");
    expect(index).toContain(approvedId);

    expect((await listQuarantinedNotes({ somaHome })).total).toBe(0);
    // A backfill rerun must not re-import the approved source: the closed note still exists.
    expect((await runMemoryBackfill({ somaHome, now: NOW })).writtenCount).toBe(0);
  });
});

test("a failed INDEX rebuild after approve reports the committed approval and the reindex recovery", async () => {
  await withTempSoma(async (somaHome) => {
    await seedNote(somaHome, { id: "index-blocked", body: "approved even though the INDEX cannot be written" });
    // A directory where INDEX.md belongs makes the rebuild fail after the supersede commits.
    await mkdir(memoryIndexPath(somaHome), { recursive: true });

    const parsed = parseMemoryArgs(["memory", "quarantine", "approve", "index-blocked", "--principal-authority", "--soma-home", somaHome]);
    const failure = await runMemoryCli(parsed).then(
      () => undefined,
      (error: unknown) => error,
    );
    expect(failure).toBeInstanceOf(Error);
    const message = (failure as Error).message;
    expect(message).toContain("id: index-blocked-approved");
    expect(message).toContain("index: rebuild FAILED");
    expect(message).toContain(`soma memory reindex --soma-home '${createPaths({ somaHome }).root()}'`);
    expect((await readNote(memoryNotePath(somaHome, "semantic", "index-blocked"))).valid_until).not.toBeNull();
    expect((await readNote(memoryNotePath(somaHome, "semantic", "index-blocked-approved"))).trust).toBe("principal");
  });
});

test("approve takes a revised body and an explicit replacement id", async () => {
  await withTempSoma(async (somaHome) => {
    await seedNote(somaHome, { id: "rough-import", type: "procedural", body: "rough legacy text", hook: "rough import" });
    const result = await approveQuarantinedNote({
      somaHome,
      id: "rough-import",
      newId: "clean-procedure",
      body: "The revised, principal-checked procedure.",
      principalAuthority: true,
      now: NOW,
    });
    expect(result.write.note).toMatchObject({
      id: "clean-procedure",
      type: "procedural",
      trust: "principal",
      hook: "rough import",
      body: "The revised, principal-checked procedure.",
    });
  });
});

test("approve and archive refuse notes that are not active and quarantined", async () => {
  await withTempSoma(async (somaHome) => {
    await seedNote(somaHome, { id: "assistant-note", body: "assistant", trust: "assistant", provenance: "consolidation" });
    await seedNote(somaHome, { id: "already-closed", body: "closed", valid_until: "2026-07-02" });
    for (const id of ["assistant-note", "already-closed"]) {
      await expect(approveQuarantinedNote({ somaHome, id, principalAuthority: true, now: NOW })).rejects.toThrow(/Cannot approve/);
      await expect(archiveQuarantinedNote({ somaHome, id, now: NOW })).rejects.toThrow(/Cannot archive/);
    }
    await expect(archiveQuarantinedNote({ somaHome, id: "missing-note", now: NOW })).rejects.toThrow(/not found/);
  });
});

test("archive closes the quarantined note in place, journals it, and hides it from recall", async () => {
  await withTempSoma(async (somaHome) => {
    const path = await seedNote(somaHome, { id: "stale-import", body: "obsolete gateway runbook" });
    expect((await recallMemory({ somaHome, query: "gateway", now: NOW })).matches.map((m) => m.id)).toEqual(["stale-import"]);

    const result = await archiveQuarantinedNote({ somaHome, id: "stale-import", now: NOW });
    expect(result.path).toBe(path);
    expect(result.note.valid_until).toBe("2026-07-11");
    const onDisk = await readNote(path);
    expect(onDisk).toMatchObject({ valid_until: "2026-07-11", trust: "quarantined", body: "obsolete gateway runbook" });

    const archived = (await readEvents(somaHome)).filter((event) => event.kind === "memory.quarantine.archive");
    expect(archived).toHaveLength(1);
    expect(archived[0].metadata).toMatchObject({ id: "stale-import" });

    expect((await recallMemory({ somaHome, query: "gateway", now: NOW })).matches).toEqual([]);
    expect((await listQuarantinedNotes({ somaHome })).total).toBe(0);
  });
});

test("the CLI parses quarantine subcommands and fails closed without --principal-authority", () => {
  expect(parseMemoryArgs(["memory", "quarantine", "list", "--limit", "5", "--soma-home", "/tmp/q"])).toEqual({
    command: "memory",
    action: "quarantine",
    options: { quarantineAction: "list", options: { homeDir: undefined, somaHome: "/tmp/q", limit: 5 } },
  });
  expect(parseMemoryArgs(["memory", "quarantine", "approve", "note-a", "--principal-authority", "--body", "new text", "--id", "note-b"])).toMatchObject({
    options: { quarantineAction: "approve", options: { id: "note-a", principalAuthority: true, body: "new text", newId: "note-b" } },
  });
  expect(parseMemoryArgs(["memory", "quarantine", "archive", "note-a"])).toMatchObject({
    options: { quarantineAction: "archive", options: { id: "note-a" } },
  });
  expect(() => parseMemoryArgs(["memory", "quarantine", "approve", "note-a"])).toThrow(/--principal-authority/);
  expect(() => parseMemoryArgs(["memory", "quarantine", "archive"])).toThrow(/needs the quarantined note id/);
  expect(() => parseMemoryArgs(["memory", "quarantine", "list", "--limit", "0"])).toThrow(/positive integer/);
  expect(() => parseMemoryArgs(["memory", "quarantine", "list", "extra"])).toThrow(/Unknown option/);
  expect(() => parseMemoryArgs(["memory", "quarantine", "archive", "note-a", "--principal-authority"])).toThrow(/Unknown option/);
  expect(() => parseMemoryArgs(["memory", "quarantine", "promote"])).toThrow(/Usage: soma memory quarantine/);
});

test("the CLI lists, approves and archives end to end", async () => {
  await withTempSoma(async (somaHome) => {
    await seedNote(somaHome, { id: "keep-me", body: "useful legacy fact", source_of_truth: "/legacy/keep.md" });
    await seedNote(somaHome, { id: "drop-me", body: "useless legacy fact" });

    const listed = await runMemoryCli(parseMemoryArgs(["memory", "quarantine", "list", "--soma-home", somaHome]));
    expect(listed).toContain("quarantined: 2 active note(s), showing 2");
    expect(listed).toContain("- drop-me [semantic] · recalled 0x");
    expect(listed).toContain("source: /legacy/keep.md");

    const approved = await runMemoryCli(
      parseMemoryArgs(["memory", "quarantine", "approve", "keep-me", "--principal-authority", "--soma-home", somaHome]),
    );
    expect(approved).toContain("Soma memory quarantine approve");
    expect(approved).toContain("id: keep-me-approved");
    expect(approved).toContain("trust: principal");
    expect(approved).toContain("superseded: keep-me");

    const archived = await runMemoryCli(parseMemoryArgs(["memory", "quarantine", "archive", "drop-me", "--soma-home", somaHome]));
    expect(archived).toContain("Soma memory quarantine archive");
    expect(archived).toContain("id: drop-me");

    const after = await runMemoryCli(parseMemoryArgs(["memory", "quarantine", "list", "--soma-home", somaHome]));
    expect(after).toContain("No quarantined notes.");
  });
});

test("defaultApprovedNoteId stays within the 64-character id cap", () => {
  expect(defaultApprovedNoteId("short")).toBe("short-approved");
  const long = `${"a".repeat(54)}-${"b".repeat(9)}`;
  const id = defaultApprovedNoteId(long);
  expect(id.length).toBeLessThanOrEqual(64);
  expect(id.endsWith("-approved")).toBe(true);
  expect(id).not.toContain("--");
});

test("defaultApprovedNoteId never returns the id it was given", () => {
  for (let length = 1; length <= 55; length++) {
    const approved = `${"c".repeat(length)}-approved`;
    const id = defaultApprovedNoteId(approved);
    expect(id).not.toBe(approved);
    expect(id.length).toBeLessThanOrEqual(64);
    expect(id).not.toContain("--");
  }
});
