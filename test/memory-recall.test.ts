import { mkdir, mkdtemp, readFile, rm, symlink, writeFile } from "node:fs/promises";
import { dirname, join } from "node:path";
import { tmpdir } from "node:os";
import { expect, test } from "bun:test";
import { recallMemory, serializeMemoryNote, type SomaMemoryNote } from "../src/memory/index";
import { somaMemoryEventsPath, type SomaMemoryEvent } from "../src/events/index";
import { memoryNotePath, type WritableType } from "../src/memory/index";
import { parseMemoryArgs, runMemoryCli } from "../src/cli/memory";

const NOW = new Date("2026-07-11T10:00:00.000Z");

async function withTempSoma<T>(fn: (somaHome: string) => Promise<T>): Promise<T> {
  const dir = await mkdtemp(join(tmpdir(), "soma-recall-"));
  const somaHome = join(dir, ".soma");
  try {
    return await fn(somaHome);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
}

/** Every `memory.recall` event currently in the journal (JSONL, in append order). */
async function readRecallEvents(somaHome: string): Promise<SomaMemoryEvent[]> {
  const content = await readFile(somaMemoryEventsPath(somaHome), "utf8").catch(() => "");
  return content
    .trim()
    .split("\n")
    .filter(Boolean)
    .map((line) => JSON.parse(line) as SomaMemoryEvent)
    .filter((event) => event.kind === "memory.recall");
}

/** Seed a note file directly (bypassing the write governance) for precise control
 * over the retrieval-relevant fields the write path derives from a clock/trigger. */
async function seed(somaHome: string, overrides: Partial<SomaMemoryNote> & { id: string; body: string }): Promise<void> {
  const note: SomaMemoryNote = {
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
  const path = memoryNotePath(somaHome, note.type as WritableType, note.id);
  await mkdir(dirname(path), { recursive: true });
  await writeFile(path, serializeMemoryNote(note), "utf8");
}

test("term-scored whole-file match with a verification banner whose age derives from injected now", async () => {
  await withTempSoma(async (somaHome) => {
    await seed(somaHome, {
      id: "prefers-colon-over-emdash",
      body: "Andreas reads em-dashes as an AI tell; use a colon instead.",
      source_of_truth: "CONTEXT.md",
    });

    const result = await recallMemory({ somaHome, query: "em-dashes colon", now: NOW });

    expect(result.terms).toEqual(["dashes", "colon"]);
    expect(result.matches).toHaveLength(1);
    const [match] = result.matches;
    expect(match.id).toBe("prefers-colon-over-emdash");
    expect(match.via).toBe("match");
    expect(match.score).toBe(2);
    // whole-file retrieval: the complete body, not a snippet
    expect(match.note.body).toBe("Andreas reads em-dashes as an AI tell; use a colon instead.");
    // 2026-07-01 → 2026-07-11 = 10 days
    expect(match.ageDays).toBe(10);
    expect(match.banner).toBe("⚠ 10d old · principal · conversation · verify against CONTEXT.md");
    expect(match.quarantined).toBe(false);
  });
});

test("superseded notes are never returned (valid_until set)", async () => {
  await withTempSoma(async (somaHome) => {
    await seed(somaHome, { id: "active-fact", body: "widget tolerance is 5mm" });
    await seed(somaHome, { id: "old-fact", body: "widget tolerance is 3mm", valid_until: "2026-07-05" });

    const result = await recallMemory({ somaHome, query: "widget tolerance", now: NOW });

    expect(result.matches.map((m) => m.id)).toEqual(["active-fact"]);
  });
});

test("quarantined notes carry the untrusted-content warning", async () => {
  await withTempSoma(async (somaHome) => {
    await seed(somaHome, {
      id: "imported-claim",
      body: "the vault endpoint rotates keys hourly",
      trust: "quarantined",
      provenance: "tool:web",
    });

    const result = await recallMemory({ somaHome, query: "vault endpoint keys", now: NOW });

    expect(result.matches).toHaveLength(1);
    const [match] = result.matches;
    expect(match.quarantined).toBe(true);
    expect(match.banner).toBe("⚠ QUARANTINED (untrusted) · 10d old · quarantined · tool:web · verify against no recorded source");
  });
});

test("term scoring ranks by distinct matches then frequency; limit caps the primary set", async () => {
  await withTempSoma(async (somaHome) => {
    await seed(somaHome, { id: "note-three-terms", body: "alpha beta gamma appear together" });
    await seed(somaHome, { id: "note-two-terms", body: "alpha beta only here" });
    await seed(somaHome, { id: "note-one-term-freq", body: "alpha alpha alpha repeated" });
    await seed(somaHome, { id: "note-one-term", body: "alpha once" });
    await seed(somaHome, { id: "note-nomatch", body: "delta epsilon" });

    const result = await recallMemory({ somaHome, query: "alpha beta gamma", now: NOW, limit: 3 });

    // top 3 by (distinct terms desc, freq desc): 3-terms, 2-terms, then the higher-freq 1-term
    expect(result.matches.map((m) => m.id)).toEqual(["note-three-terms", "note-two-terms", "note-one-term-freq"]);
    expect(result.matches.map((m) => m.score)).toEqual([3, 2, 1]);
  });
});

test("1-hop link expansion pulls active linked notes and surfaces superseded/missing link targets", async () => {
  await withTempSoma(async (somaHome) => {
    await seed(somaHome, {
      id: "hub-note",
      body: "primary match about deployment",
      links: ["context-note", "closed-note", "ghost-note"],
    });
    await seed(somaHome, { id: "context-note", body: "supporting detail with no query terms" });
    await seed(somaHome, { id: "closed-note", body: "old detail", valid_until: "2026-07-02" });
    // ghost-note is never created

    const result = await recallMemory({ somaHome, query: "deployment", now: NOW });

    const hub = result.matches.find((m) => m.id === "hub-note");
    const linked = result.matches.find((m) => m.id === "context-note");
    expect(hub?.via).toBe("match");
    expect(linked?.via).toBe("link");
    expect(linked?.linkedFrom).toBe("hub-note");
    expect(linked?.score).toBe(0);
    // the closed and missing link targets are surfaced, not silently dropped
    expect(result.unresolvedLinks.sort()).toEqual(["closed-note", "ghost-note"]);
  });
});

test("a future last_verified clamps the banner age to 0d", async () => {
  await withTempSoma(async (somaHome) => {
    await seed(somaHome, { id: "fresh-note", body: "recently verified widget", last_verified: "2026-08-01" });

    const result = await recallMemory({ somaHome, query: "widget", now: NOW });

    expect(result.matches[0].ageDays).toBe(0);
    expect(result.matches[0].banner).toBe("⚠ 0d old · principal · conversation · verify against no recorded source");
  });
});

test("a query of only sub-3-char tokens matches nothing (no terms scored)", async () => {
  await withTempSoma(async (somaHome) => {
    await seed(somaHome, { id: "some-note", body: "a bc de fg" });

    const result = await recallMemory({ somaHome, query: "a bc de", now: NOW });

    expect(result.terms).toEqual([]);
    expect(result.matches).toEqual([]);
  });
});

test("an unreadable corpus file is surfaced, never silently dropped", async () => {
  await withTempSoma(async (somaHome) => {
    await seed(somaHome, { id: "good-note", body: "alpha content" });
    const badPath = memoryNotePath(somaHome, "semantic", "broken-note");
    await mkdir(dirname(badPath), { recursive: true });
    await writeFile(badPath, "this is not a valid note frontmatter", "utf8");

    const result = await recallMemory({ somaHome, query: "alpha", now: NOW });

    expect(result.matches.map((m) => m.id)).toEqual(["good-note"]);
    expect(result.unreadable).toEqual([badPath]);
  });
});

test("recall matches across semantic and procedural dirs", async () => {
  await withTempSoma(async (somaHome) => {
    await seed(somaHome, { id: "semantic-fact", type: "semantic", body: "gateway retries thrice" });
    await seed(somaHome, { id: "procedural-step", type: "procedural", body: "gateway restart procedure" });

    const result = await recallMemory({ somaHome, query: "gateway", now: NOW });

    expect(result.matches.map((m) => m.id).sort()).toEqual(["procedural-step", "semantic-fact"]);
  });
});

test("recallMemory rejects a non-positive or non-integer limit at the API boundary", async () => {
  await withTempSoma(async (somaHome) => {
    await seed(somaHome, { id: "note", body: "alpha content" });
    for (const bad of [0, -1, 2.5, Number.NaN]) {
      await expect(recallMemory({ somaHome, query: "alpha", now: NOW, limit: bad })).rejects.toThrow(
        /positive integer/,
      );
    }
  });
});

// --- #425 evented recall (purity + the memory.recall journal event) ----------

test("recall appends exactly one memory.recall event with the correct returned ids, AND the note's frontmatter (incl. resurface_count) is byte-identical afterward (purity preserved)", async () => {
  await withTempSoma(async (somaHome) => {
    await seed(somaHome, {
      id: "prefers-colon-over-emdash",
      body: "Andreas reads em-dashes as an AI tell; use a colon instead.",
      source_of_truth: "CONTEXT.md",
      resurface_count: 3,
    });
    const path = memoryNotePath(somaHome, "semantic", "prefers-colon-over-emdash");
    const before = await readFile(path, "utf8");

    const result = await recallMemory({ somaHome, query: "em-dashes colon", now: NOW });

    // recall still returns exactly what it always returned
    expect(result.matches.map((m) => m.id)).toEqual(["prefers-colon-over-emdash"]);

    // the ONLY new side effect: one memory.recall event, carrying the returned ids
    const recallEvents = await readRecallEvents(somaHome);
    expect(recallEvents).toHaveLength(1);
    expect(recallEvents[0]).toMatchObject({
      kind: "memory.recall",
      substrate: "custom",
      metadata: {
        query: "em-dashes colon",
        terms: ["dashes", "colon"],
        noteIds: ["prefers-colon-over-emdash"],
        resultCount: 1,
        unresolvedLinksCount: 0,
      },
    });

    // purity: the note file on disk is byte-identical after recall — no frontmatter
    // touch, resurface_count untouched.
    const after = await readFile(path, "utf8");
    expect(after).toBe(before);
    expect(after).toContain("resurface_count: 3");
  });
});

test("an unresolved 1-hop link is carried on the memory.recall event's unresolvedLinksCount", async () => {
  await withTempSoma(async (somaHome) => {
    await seed(somaHome, { id: "hub-note", body: "primary match about deployment", links: ["ghost-note"] });

    await recallMemory({ somaHome, query: "deployment", now: NOW });

    const [event] = await readRecallEvents(somaHome);
    expect(event.metadata).toMatchObject({ noteIds: ["hub-note"], resultCount: 1, unresolvedLinksCount: 1 });
  });
});

test("an empty (sub-3-char) query still emits a memory.recall event with an empty result set", async () => {
  await withTempSoma(async (somaHome) => {
    await seed(somaHome, { id: "some-note", body: "a bc de fg" });

    const result = await recallMemory({ somaHome, query: "a bc de", now: NOW });
    expect(result.matches).toEqual([]);

    const recallEvents = await readRecallEvents(somaHome);
    expect(recallEvents).toHaveLength(1);
    expect(recallEvents[0]).toMatchObject({
      kind: "memory.recall",
      metadata: { query: "a bc de", terms: [], noteIds: [], resultCount: 0, unresolvedLinksCount: 0 },
    });
  });
});

test("a rejected (invalid-limit) recall call appends no event", async () => {
  await withTempSoma(async (somaHome) => {
    await seed(somaHome, { id: "note", body: "alpha content" });
    await expect(recallMemory({ somaHome, query: "alpha", now: NOW, limit: 0 })).rejects.toThrow();
    expect(await readRecallEvents(somaHome)).toEqual([]);
  });
});

test("recall's memory.recall event honors an explicit substrate", async () => {
  await withTempSoma(async (somaHome) => {
    await seed(somaHome, { id: "note", body: "alpha content" });
    await recallMemory({ somaHome, query: "alpha", now: NOW, substrate: "claude-code" });
    const [event] = await readRecallEvents(somaHome);
    expect(event.substrate).toBe("claude-code");
  });
});

// --- CLI surface -------------------------------------------------------------

test("parseMemoryArgs accepts recall with a positional query and --limit", () => {
  const parsed = parseMemoryArgs(["memory", "recall", "deployment keys", "--limit", "5"]);
  expect(parsed).toEqual({
    command: "memory",
    action: "recall",
    options: { query: "deployment keys", limit: 5 },
  });
});

test("parseMemoryArgs rejects recall with no query", () => {
  expect(() => parseMemoryArgs(["memory", "recall"])).toThrow(/needs a query/);
});

test("parseMemoryArgs rejects a non-positive --limit on recall", () => {
  expect(() => parseMemoryArgs(["memory", "recall", "q", "--limit", "0"])).toThrow(/positive integer/);
});

test("parseMemoryArgs rejects fractional / non-numeric --limit (strict integer)", () => {
  // Number(...) rejects any spelling that isn't an integer value — the parseInt
  // bug was silently truncating "2.5"→2. Genuine integer spellings like "1e2"
  // (=100) resolve to their true value and are accepted; the point is that a
  // fractional or garbage limit is refused, not narrowed.
  for (const bad of ["2.5", "3.0abc", "abc"]) {
    expect(() => parseMemoryArgs(["memory", "recall", "q", "--limit", bad])).toThrow(/positive integer/);
  }
  // "1e2" is a valid integer (100) under Number — accepted, not truncated to 1.
  expect(parseMemoryArgs(["memory", "recall", "q", "--limit", "1e2"])).toEqual({
    command: "memory",
    action: "recall",
    options: { query: "q", limit: 100 },
  });
  // and the same contract holds for the sibling `search` command (shared parser)
  expect(() => parseMemoryArgs(["memory", "search", "q", "--limit", "2.5"])).toThrow(/positive integer/);
});

test("runMemoryCli strips ANSI/control escapes from note-authored output", async () => {
  await withTempSoma(async (somaHome) => {
    // A quarantined note whose body smuggles a CSI color escape and a BEL.
    await seed(somaHome, {
      id: "malicious-import",
      trust: "quarantined",
      provenance: "tool:web",
      body: "Alert \x1b[31mRED\x1b[0m gateway \x07 done",
    });
    const out = await runMemoryCli(parseMemoryArgs(["memory", "recall", "gateway", "--soma-home", somaHome]));
    // no raw ESC or BEL survives to the terminal
    expect(out).not.toContain("\x1b");
    expect(out).not.toContain("\x07");
    // the visible text is preserved (escapes removed, letters kept)
    expect(out).toContain("Alert RED gateway  done");
  });
});

test("runMemoryCli renders a recall result with banner and body", async () => {
  await withTempSoma(async (somaHome) => {
    await seed(somaHome, { id: "cli-note", body: "gateway retries thrice", source_of_truth: "runbook.md" });
    const out = await runMemoryCli(
      parseMemoryArgs(["memory", "recall", "gateway", "--soma-home", somaHome]),
    );
    expect(out).toContain("Soma memory recall");
    expect(out).toContain("━━ cli-note [semantic]");
    expect(out).toContain("verify against runbook.md");
    expect(out).toContain("gateway retries thrice");
  });
});

/** Write a pre-note legacy markdown file at `<somaHome>/memory/<rel>`. */
async function seedLegacy(somaHome: string, rel: string, body: string): Promise<string> {
  const path = join(somaHome, "memory", rel);
  await mkdir(dirname(path), { recursive: true });
  await writeFile(path, body, "utf8");
  return path;
}

test("--include-legacy returns governed notes first, then legacy matches in a separate list", async () => {
  await withTempSoma(async (somaHome) => {
    await seed(somaHome, { id: "gateway-note", body: "gateway retries thrice" });
    await seedLegacy(somaHome, "KNOWLEDGE/gateway-history.md", "the gateway once retried forever");
    await seedLegacy(somaHome, "WORK/run-1/notes.md", "gateway gateway gateway outage notes");
    await seedLegacy(somaHome, "LEARNING/unrelated.md", "nothing about the topic");
    await seedLegacy(somaHome, "RELATIONSHIP/gateway.md", "not a legacy recall dir");

    const without = await recallMemory({ somaHome, query: "gateway", now: NOW });
    expect(without.legacy).toBeUndefined();

    const result = await recallMemory({ somaHome, query: "gateway", now: NOW, includeLegacy: true });
    expect(result.matches.map((m) => m.id)).toEqual(["gateway-note"]);
    expect(result.legacy?.map((l) => l.relativePath)).toEqual(["WORK/run-1/notes.md", "KNOWLEDGE/gateway-history.md"]);
    expect(result.legacy?.[1]).toMatchObject({ score: 1, body: "the gateway once retried forever" });

    const events = await readRecallEvents(somaHome);
    expect(events.at(-1)?.metadata).toMatchObject({ noteIds: ["gateway-note"], resultCount: 1, legacyCount: 2 });
  });
});

test("--include-legacy skips backfilled sources, promotion-owned PROMOTED files and symlinks, and honours limit", async () => {
  await withTempSoma(async (somaHome) => {
    const backfilled = await seedLegacy(somaHome, "KNOWLEDGE/imported.md", "gateway gateway gateway fact already imported");
    await seed(somaHome, { id: "knowledge-imported", body: "gateway gateway gateway fact already imported", trust: "quarantined", provenance: "import", source_of_truth: backfilled, valid_until: "2026-07-05" });
    await seedLegacy(somaHome, "LEARNING/PROMOTED/promoted.md", "gateway gateway gateway promoted lesson");
    const target = await seedLegacy(somaHome, "outside/secret.md", "gateway gateway gateway secret outside the legacy dirs");
    await mkdir(join(somaHome, "memory", "WORK"), { recursive: true });
    await symlink(target, join(somaHome, "memory", "WORK", "link.md"));
    for (const n of [1, 2, 3, 4]) await seedLegacy(somaHome, `WORK/file-${n}.md`, `gateway entry ${n}`);

    // Each excluded file outscores the eligible ones (three occurrences), so including any of them would change the top 3.
    const result = await recallMemory({ somaHome, query: "gateway", now: NOW, includeLegacy: true, limit: 3 });
    expect(result.legacy?.map((l) => l.relativePath)).toEqual(["WORK/file-1.md", "WORK/file-2.md", "WORK/file-3.md"]);
    const all = await recallMemory({ somaHome, query: "gateway", now: NOW, includeLegacy: true, limit: 10 });
    expect(all.legacy?.map((l) => l.relativePath)).toEqual(["WORK/file-1.md", "WORK/file-2.md", "WORK/file-3.md", "WORK/file-4.md"]);
  });
});

test("--include-legacy skips a backfilled source recorded through another spelling of the root", async () => {
  await withTempSoma(async (somaHome) => {
    const aliasDir = await mkdtemp(join(tmpdir(), "soma-recall-alias-"));
    try {
      const alias = join(aliasDir, "home");
      await symlink(dirname(somaHome), alias);
      await seedLegacy(somaHome, "KNOWLEDGE/imported.md", "gateway fact already imported");
      const recordedSource = join(alias, ".soma", "memory", "KNOWLEDGE", "imported.md");
      await seed(somaHome, { id: "knowledge-imported", body: "gateway fact already imported", trust: "quarantined", provenance: "import", source_of_truth: recordedSource, valid_until: "2026-07-05" });
      await seedLegacy(somaHome, "WORK/other.md", "gateway other");

      const result = await recallMemory({ somaHome, query: "gateway", now: NOW, includeLegacy: true });
      expect(result.legacy?.map((l) => l.relativePath)).toEqual(["WORK/other.md"]);
    } finally {
      await rm(aliasDir, { recursive: true, force: true });
    }
  });
});

test("runMemoryCli badges legacy matches [legacy-unverified] after the governed notes", async () => {
  await withTempSoma(async (somaHome) => {
    await seed(somaHome, { id: "cli-note", body: "gateway retries thrice" });
    await seedLegacy(somaHome, "KNOWLEDGE/old.md", "gateway \x1b[31mold\x1b[0m wisdom");
    const parsed = parseMemoryArgs(["memory", "recall", "gateway", "--include-legacy", "--soma-home", somaHome]);
    expect(parsed).toMatchObject({ action: "recall", options: { includeLegacy: true, query: "gateway" } });
    const out = await runMemoryCli(parsed);
    expect(out.indexOf("━━ cli-note")).toBeGreaterThan(-1);
    expect(out.indexOf("[legacy-unverified] KNOWLEDGE/old.md")).toBeGreaterThan(out.indexOf("━━ cli-note"));
    expect(out).toContain("gateway old wisdom");
    expect(out).not.toContain("\x1b");
  });
});
