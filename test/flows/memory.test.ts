import { appendFile, mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { expect, test } from "bun:test";
import { appendSomaMemoryEvent, somaMemoryEventsPath, type SomaMemoryEvent } from "../../src/events/index";
import { bootstrapSomaHome } from "../../src/flows/home-bootstrap";
import { captureSomaFeedback, classifySomaFeedback } from "../../src/flows/feedback";
import { captureSomaResult, searchSomaResults } from "../../src/flows/result-capture";
import { createAlgorithmRun, readAlgorithmRunById, writeAlgorithmRun } from "../../src/algorithm/index";
import { promoteAlgorithmRunMemory } from "../../src/flows/memory-promotion";
import { rebuildMemoryIndex, searchSomaMemory } from "../../src/memory/index";
import { SOMA_RESULT_EVENT_KINDS, type SomaMemoryPromotionOptions } from "../../src/flows/types";
import { _promoteAlgorithmRunMemoryWithCallback, promotionNoteId } from "../../src/flows/memory-promotion";

async function withTempHome<T>(fn: (homeDir: string) => Promise<T>): Promise<T> {
  const homeDir = await mkdtemp(join(tmpdir(), "soma-memory-"));

  try {
    return await fn(homeDir);
  } finally {
    await rm(homeDir, { recursive: true, force: true });
  }
}

function parseEvents(content: string): SomaMemoryEvent[] {
  return content
    .trim()
    .split("\n")
    .filter(Boolean)
    .map((line) => JSON.parse(line) as SomaMemoryEvent);
}

// Shared verified-run fixture for promotion tests: a complete run with one
// passed criterion, satisfying `hasPromotionVerification` via the checked VSA
// criterion (no explicit `verification` entry needed). Override fields via
// `overrides`.
async function writeVerifiedRun(
  homeDir: string,
  id: string,
  overrides: { goal?: string; intent?: string; criterionText?: string } = {},
): Promise<void> {
  await writeAlgorithmRun(
    {
      ...createAlgorithmRun({
        id,
        prompt: "Promote this lesson",
        intent: overrides.intent ?? "Make a reusable memory note.",
        currentState: "Lesson is only in work state.",
        goal: overrides.goal ?? "Lesson is promoted into memory.",
        criteria: [{ id: "C1", text: overrides.criterionText ?? "Promotion file exists." }],
      }),
      vsa: {
        slug: id,
        frontmatter: {
          task: overrides.goal ?? "Promotion",
          effort: "E1",
          mode: "algorithm",
          phase: "complete",
          progress: "1/1",
          verified: true,
          updated: "2026-05-14T12:05:00.000Z",
        },
        sections: [
          { name: "Goal", content: overrides.goal ?? "Lesson is promoted into memory." },
          { name: "Criteria", content: `- [x] C1: ${overrides.criterionText ?? "Promotion file exists."} Evidence: present.` },
        ],
      },
      verification: [{ timestamp: "2026-05-14T12:05:00.000Z", phase: "verify", text: "present" }],
    },
    { homeDir },
  );
}

test("appends a substrate memory event to soma state JSONL", async () => {
  await withTempHome(async (homeDir) => {
    const { somaHome } = await bootstrapSomaHome({ homeDir });
    const event = await appendSomaMemoryEvent(somaHome, {
      substrate: "codex",
      kind: "verification",
      summary: "Codex projection installed.",
      artifactPaths: ["~/.codex/rules/soma.rules"],
      metadata: {
        tests: 23,
      },
    });

    expect(event.id).toStartWith("evt_");
    expect(event.timestamp).toContain("T");

    const events = parseEvents(await readFile(somaMemoryEventsPath(somaHome), "utf8"));
    expect(events).toHaveLength(1);
    expect(events[0]).toMatchObject({
      substrate: "codex",
      kind: "verification",
      summary: "Codex projection installed.",
      artifactPaths: ["~/.codex/rules/soma.rules"],
      metadata: {
        tests: 23,
      },
    });
  });
});

test("preserves caller supplied memory event id and timestamp", async () => {
  await withTempHome(async (homeDir) => {
    const { somaHome } = await bootstrapSomaHome({ homeDir });
    const event = await appendSomaMemoryEvent(somaHome, {
      id: "event-1",
      timestamp: "2026-05-14T12:00:00.000Z",
      substrate: "claude-code",
      kind: "learning",
      summary: "Claude Code produced a useful project overlay.",
    });

    expect(event).toMatchObject({
      id: "event-1",
      timestamp: "2026-05-14T12:00:00.000Z",
    });
  });
});

test("appends multiple memory events without overwriting previous events", async () => {
  await withTempHome(async (homeDir) => {
    const { somaHome } = await bootstrapSomaHome({ homeDir });

    await appendSomaMemoryEvent(somaHome, {
      substrate: "codex",
      kind: "work",
      summary: "First event.",
    });
    await appendSomaMemoryEvent(somaHome, {
      substrate: "pi-dev",
      kind: "work",
      summary: "Second event.",
    });

    const events = parseEvents(await readFile(somaMemoryEventsPath(somaHome), "utf8"));

    expect(events.map((event) => event.summary)).toEqual(["First event.", "Second event."]);
  });
});

test("rejects memory events missing required text fields", async () => {
  await withTempHome(async (homeDir) => {
    const { somaHome } = await bootstrapSomaHome({ homeDir });

    await expect(
      appendSomaMemoryEvent(somaHome, {
        substrate: "codex",
        kind: " ",
        summary: "Missing kind.",
      }),
    ).rejects.toThrow("kind must not be empty");
  });
});

test("classifies feedback prompts into candidate kinds", () => {
  expect(classifySomaFeedback("you missed the arc-manifest")).toMatchObject({
    kind: "missed-surface",
    confidence: "high",
  });
  expect(classifySomaFeedback("from now on, check arc manifests on version bumps")).toMatchObject({
    kind: "preference",
    confidence: "high",
  });
  expect(classifySomaFeedback("what should I do next?")).toMatchObject({
    kind: "none",
  });
  expect(classifySomaFeedback("you should add tests")).toMatchObject({
    kind: "none",
  });
  expect(classifySomaFeedback("what is wrong with this bug?")).toMatchObject({
    kind: "none",
  });
  expect(classifySomaFeedback("check this for me")).toMatchObject({
    kind: "none",
  });
  expect(classifySomaFeedback("make a nice UI")).toMatchObject({
    kind: "none",
  });
  expect(classifySomaFeedback("ordinary question about the repo")).toMatchObject({
    kind: "none",
  });
});

test("classifies the principal's failure reports and the errata marker as corrections", () => {
  for (const text of [
    "todays short didn't get uploaded (again)",
    "202 parked again",
    "I don't think the abacus timesheet job has run - I haven't received any mails",
    "i don't see ranger#346, #347 or #348 on the ranger dashboard",
    "the sync is still failing",
    "das ist falsch, du hast den Test vergessen",
    "errata: the close ran before the probe finished",
  ]) {
    expect(classifySomaFeedback(text).kind).toBe("correction");
  }
  for (const text of ["try again", "check again", "sage review again, merge when clean", "is the agent running again?"]) {
    expect(classifySomaFeedback(text).kind).toBe("none");
  }
});

test("captures actionable feedback as append-only candidate event", async () => {
  await withTempHome(async (homeDir) => {
    const { somaHome } = await bootstrapSomaHome({ homeDir });
    const result = await captureSomaFeedback({
      homeDir,
      substrate: "codex",
      source: "test",
      storeExcerpt: true,
      text: "you missed the arc-manifest",
    });

    expect(result).toMatchObject({
      captured: true,
      classification: {
        kind: "missed-surface",
      },
    });

    const events = parseEvents(await readFile(somaMemoryEventsPath(somaHome), "utf8"));
    expect(events[0]).toMatchObject({
      substrate: "codex",
      kind: "feedback.candidate",
      summary: "Feedback candidate captured: missed-surface.",
      metadata: {
        feedbackKind: "missed-surface",
        source: "test",
        promptStored: false,
        excerptStored: true,
        redactedExcerpt: "you missed the arc-manifest",
        excerptTruncated: false,
      },
    });
  });
});

test("feedback capture omits prompt-derived excerpts by default", async () => {
  await withTempHome(async (homeDir) => {
    const { somaHome } = await bootstrapSomaHome({ homeDir });
    await captureSomaFeedback({
      homeDir,
      substrate: "codex",
      source: "prompt-submit",
      text: "you missed this secret detail",
    });

    const events = await readFile(somaMemoryEventsPath(somaHome), "utf8");
    expect(events).toContain('"excerptStored":false');
    expect(events).not.toContain("secret detail");
    expect(events).not.toContain("redactedExcerpt");
  });
});

test("does not persist prompt text when capturing feedback", async () => {
  await withTempHome(async (homeDir) => {
    const { somaHome } = await bootstrapSomaHome({ homeDir });
    const githubToken = ["ghp", "1234567890abcdefghijklmnop"].join("_");
    const awsKey = ["AKIA", "1234567890ABCDEF"].join("");
    await captureSomaFeedback({
      homeDir,
      substrate: "codex",
      source: "test",
      storeExcerpt: true,
      text: `you missed this: api_key=test-key-value-123456789 ${githubToken} ${awsKey}`,
    });

    const events = await readFile(somaMemoryEventsPath(somaHome), "utf8");
    expect(events).toContain("promptStored");
    expect(events).toContain("[redacted]");
    expect(events).not.toContain("test-key-value-123456789");
    expect(events).not.toContain(githubToken);
    expect(events).not.toContain(awsKey);
  });
});

test("captures standalone feedback without bootstrapping profile files", async () => {
  await withTempHome(async (homeDir) => {
    const result = await captureSomaFeedback({
      homeDir,
      substrate: "codex",
      text: "you missed the standalone bootstrap path",
    });

    expect(result.captured).toBe(true);
    await expect(readFile(join(homeDir, ".soma/profile/assistant.md"), "utf8")).rejects.toThrow();
    await expect(readFile(join(homeDir, ".soma/memory/STATE/events.jsonl"), "utf8")).resolves.toContain("feedback.candidate");
  });
});

test("feedback capture records the v1 envelope fields, session and actor (node #846)", async () => {
  await withTempHome(async (homeDir) => {
    const { somaHome } = await bootstrapSomaHome({ homeDir });
    await captureSomaFeedback({
      homeDir,
      substrate: "claude-code",
      sessionId: "sess-1",
      transcriptPath: "/tmp/sess-1.jsonl",
      actor: "automated",
      text: "you missed the arc-manifest",
    });
    await captureSomaFeedback({ homeDir, substrate: "codex", sessionId: "", transcriptPath: "  ", text: "you missed the codex path" });

    const [withSession, withoutSession] = parseEvents(await readFile(somaMemoryEventsPath(somaHome), "utf8"));
    expect(withSession?.metadata).toMatchObject({
      schemaVersion: 1,
      substrate: "claude-code",
      sessionId: "sess-1",
      transcriptPath: "/tmp/sess-1.jsonl",
      actor: "automated",
    });
    expect(withoutSession?.metadata).toMatchObject({ schemaVersion: 1, substrate: "codex", actor: "interactive" });
    expect(withoutSession?.metadata).not.toHaveProperty("sessionId");
    expect(withoutSession?.metadata).not.toHaveProperty("transcriptPath");
  });
});

test("feedback capture drops machine-authored prompts (node #846)", async () => {
  await withTempHome(async (homeDir) => {
    await bootstrapSomaHome({ homeDir });
    for (const text of [
      "<task-notification>you missed the arc-manifest</task-notification>",
      "  <pasted_content id=\"x\">you missed it</pasted_content>",
      "<agent-message from=\"a1\">[Subagent hand-back] you missed the arc-manifest</agent-message>",
      "Another Claude session sent a message: <teammate-message teammate_id=\"t\">you missed it</teammate-message>",
      "Here is a note offered by a side agent: > Heads up · the probe didn't run",
      "This session is being continued from a previous conversation. The issue was the lock.",
    ]) {
      const result = await captureSomaFeedback({ homeDir, substrate: "claude-code", text });
      expect(result.captured).toBe(false);
      expect(result.classification.kind).toBe("none");
    }
  });
});

test("does not capture non-feedback prompts", async () => {
  await withTempHome(async (homeDir) => {
    await bootstrapSomaHome({ homeDir });
    const result = await captureSomaFeedback({
      homeDir,
      substrate: "codex",
      text: "what is the next useful thing to port?",
    });

    expect(result.captured).toBe(false);
    expect(result.event).toBeUndefined();
  });
});

test("captures Codex skill results as append-only result events without full output text", async () => {
  await withTempHome(async (homeDir) => {
    const { somaHome } = await bootstrapSomaHome({ homeDir });
    const result = await captureSomaResult({
      homeDir,
      substrate: "codex",
      source: "assistant-final",
      summary: "OfferPitch produced an offer draft for the current task.",
      skill: "OfferPitch",
      sessionId: "codex-session-1",
      artifactPaths: ["codex-sessions/session.jsonl"],
    });

    expect(result.event).toMatchObject({
      substrate: "codex",
      kind: "result.captured",
      summary: "OfferPitch produced an offer draft for the current task.",
      artifactPaths: ["codex-sessions/session.jsonl"],
      metadata: {
        skill: "OfferPitch",
        sessionId: "codex-session-1",
        source: "assistant-final",
        promptStored: false,
        resultStored: false,
        resultKind: "skill-output",
      },
    });

    const events = await readFile(somaMemoryEventsPath(somaHome), "utf8");
    expect(events).toContain("OfferPitch produced an offer draft");
    expect(events).not.toContain("Full generated pitch text");
  });
});

test("captures Pi.dev typed learning result events", async () => {
  await withTempHome(async (homeDir) => {
    await bootstrapSomaHome({ homeDir });
    const result = await captureSomaResult({
      homeDir,
      substrate: "pi-dev",
      source: "pai-tool",
      kind: "learning.signal",
      summary: "GetCounts appended a rating signal for the completed review.",
      artifactPaths: ["memory/LEARNING/SIGNALS/ratings.jsonl"],
    });

    expect(result.event).toMatchObject({
      substrate: "pi-dev",
      kind: "learning.signal",
      artifactPaths: ["memory/LEARNING/SIGNALS/ratings.jsonl"],
      metadata: {
        source: "pai-tool",
        promptStored: false,
        resultStored: false,
      },
    });
  });
});

test("rejects full-result shaped capture summaries", async () => {
  await withTempHome(async (homeDir) => {
    await bootstrapSomaHome({ homeDir });

    await expect(
      captureSomaResult({
        homeDir,
        substrate: "codex",
        source: "assistant-final",
        summary: `Short heading\nFull generated result body follows.`,
      }),
    ).rejects.toThrow("summary must be a single line");
    await expect(
      captureSomaResult({
        homeDir,
        substrate: "codex",
        source: "assistant-final",
        summary: "x".repeat(501),
      }),
    ).rejects.toThrow("500 characters or fewer");
  });
});

test("searches captured result events with event and artifact provenance", async () => {
  await withTempHome(async (homeDir) => {
    const { somaHome } = await bootstrapSomaHome({ homeDir });
    const capture = await captureSomaResult({
      homeDir,
      substrate: "codex",
      source: "assistant-final",
      summary: "CourseBuilder produced a backward design outline for crisis training.",
      skill: "CourseBuilder",
      artifactPaths: ["codex-sessions/coursebuilder.jsonl"],
    });

    const result = await searchSomaResults({
      homeDir,
      query: "CourseBuilder crisis training",
    });

    expect(result.matches[0]).toMatchObject({
      eventPath: somaMemoryEventsPath(somaHome),
      line: 1,
      eventId: capture.event.id,
      kind: "result.captured",
      artifactPaths: ["codex-sessions/coursebuilder.jsonl"],
    });
  });
});

test("result search skips malformed result-shaped events", async () => {
  await withTempHome(async (homeDir) => {
    const { somaHome } = await bootstrapSomaHome({ homeDir });
    await appendFile(
      somaMemoryEventsPath(somaHome),
      [
        JSON.stringify({ id: "bad-summary", kind: "result.captured", artifactPaths: ["bad.jsonl"] }),
        JSON.stringify({ kind: "result.captured", summary: "AI missing id" }),
        JSON.stringify({ id: "bad-artifacts", kind: "result.captured", summary: "AI malformed", artifactPaths: "bad.jsonl" }),
        "",
      ].join("\n"),
      "utf8",
    );

    const result = await searchSomaResults({ homeDir, query: "AI malformed" });

    expect(result.matches).toEqual([
      expect.objectContaining({
        eventId: "bad-artifacts",
        summary: "AI malformed",
        artifactPaths: [],
      }),
    ]);
  });
});

test("searches short result queries such as AI and Pi", async () => {
  await withTempHome(async (homeDir) => {
    await bootstrapSomaHome({ homeDir });
    await captureSomaResult({
      homeDir,
      substrate: "pi-dev",
      source: "pai-tool",
      summary: "Pi tool produced an AI signal.",
    });

    await expect(searchSomaResults({ homeDir, query: "AI" })).resolves.toMatchObject({
      matches: [expect.objectContaining({ summary: "Pi tool produced an AI signal." })],
    });
    await expect(searchSomaResults({ homeDir, query: "Pi" })).resolves.toMatchObject({
      matches: [expect.objectContaining({ summary: "Pi tool produced an AI signal." })],
    });
  });
});

test("rejects invalid result search limits at the API boundary", async () => {
  await withTempHome(async (homeDir) => {
    await bootstrapSomaHome({ homeDir });

    await expect(searchSomaResults({ homeDir, query: "AI", limit: 0 })).rejects.toThrow("positive safe integer");
    await expect(searchSomaResults({ homeDir, query: "AI", limit: -1 })).rejects.toThrow("positive safe integer");
    await expect(searchSomaResults({ homeDir, query: "AI", limit: 1.5 })).rejects.toThrow("positive safe integer");
  });
});

test("caps large result search limits at the API boundary", async () => {
  await withTempHome(async (homeDir) => {
    await bootstrapSomaHome({ homeDir });
    for (let index = 0; index < 105; index += 1) {
      await captureSomaResult({
        homeDir,
        substrate: "codex",
        source: "test",
        summary: `Repeated result ${index}`,
      });
    }

    const result = await searchSomaResults({ homeDir, query: "repeated", limit: 1000 });

    expect(result.matches).toHaveLength(100);
  });
});

test("defines migrated PAI tool event vocabulary", () => {
  expect(SOMA_RESULT_EVENT_KINDS).toEqual([
    "result.captured",
    "learning.signal",
    "learning.pattern",
    "learning.failure",
    "wisdom.frame-update",
    "wisdom.cross-frame",
    "relationship.reflection",
    "opinion.tracked",
  ]);
});

test("searches Soma memory and profile files with cited snippets", async () => {
  await withTempHome(async (homeDir) => {
    const { somaHome } = await bootstrapSomaHome({ homeDir });
    await mkdir(join(somaHome, "memory/KNOWLEDGE/consulting"), { recursive: true });
    await writeFile(
      join(somaHome, "memory/KNOWLEDGE/consulting/autonomy.md"),
      "# Autonomy Consulting\n\nClient sovereignty increases when consulting transfers agency instead of dependency.\n",
      "utf8",
    );

    const result = await searchSomaMemory({
      homeDir,
      query: "client sovereignty agency",
      limit: 3,
    });

    expect(result.matches[0]).toMatchObject({
      line: 3,
      score: 3,
    });
    expect(result.matches[0]?.path).toEndWith("memory/KNOWLEDGE/consulting/autonomy.md");
    expect(result.matches[0]?.snippet).toContain("Client sovereignty");
  });
});

/**
 * #453 — the reported symptom was that curated notes ranked below the raw
 * archive. The cause was that `memory/procedural` and `memory/semantic` were
 * not in the search whitelist at all, so no limit could reach them.
 */
test("searches the curated note stores, which the old root whitelist omitted entirely", async () => {
  await withTempHome(async (homeDir) => {
    const { somaHome } = await bootstrapSomaHome({ homeDir });
    await mkdir(join(somaHome, "memory/procedural"), { recursive: true });
    await writeFile(
      join(somaHome, "memory/procedural/skill-doctrine.md"),
      "# Doctrine\n\nQuokka telemetry drifts from the runtime registry.\n",
      "utf8",
    );

    const result = await searchSomaMemory({ homeDir, query: "quokka", limit: 50 });

    expect(result.matches.map((match) => match.path)).toContain(
      join(somaHome, "memory/procedural/skill-doctrine.md"),
    );
  });
});

test("a curated note outranks the raw archive it was distilled from, at equal term score", async () => {
  await withTempHome(async (homeDir) => {
    const { somaHome } = await bootstrapSomaHome({ homeDir });
    await mkdir(join(somaHome, "memory/procedural"), { recursive: true });
    await mkdir(join(somaHome, "memory/LEARNING/ALGORITHM"), { recursive: true });
    // Identical wording in both, so term score ties and only class can break it.
    // `LEARNING` sorts before `procedural`, which is what used to decide it.
    const line = "Quokka telemetry is preserved as contract metadata.\n";
    await writeFile(join(somaHome, "memory/procedural/note.md"), line, "utf8");
    await writeFile(join(somaHome, "memory/LEARNING/ALGORITHM/run.md"), line, "utf8");

    const result = await searchSomaMemory({ homeDir, query: "quokka", limit: 50 });

    expect(result.matches[0]?.sourceClass).toBe("note");
    expect(result.matches[0]?.path).toBe(join(somaHome, "memory/procedural/note.md"));
    expect(result.matches[1]?.sourceClass).toBe("archive");
  });
});

test("aged notes the maintenance pass retired do not come back through discovery", async () => {
  // docs/architecture.md §Memory: `consolidate` moves aged notes into
  // `memory/archive/` and "the move itself is the invalidation". Discovering
  // every directory would re-admit them as ordinary results.
  await withTempHome(async (homeDir) => {
    const { somaHome } = await bootstrapSomaHome({ homeDir });
    await mkdir(join(somaHome, "memory/archive/episodic"), { recursive: true });
    await writeFile(
      join(somaHome, "memory/archive/episodic/retired.md"),
      "Quokka appears in a note consolidate already retired.\n",
      "utf8",
    );

    const result = await searchSomaMemory({ homeDir, query: "quokka", limit: 50 });

    expect(result.matches.map((match) => match.path)).not.toContain(
      join(somaHome, "memory/archive/episodic/retired.md"),
    );
  });
});

test("private security traces are not ordinary search results", async () => {
  await withTempHome(async (homeDir) => {
    const { somaHome } = await bootstrapSomaHome({ homeDir });
    await mkdir(join(somaHome, "memory/SECURITY/inbound-content"), { recursive: true });
    await writeFile(
      join(somaHome, "memory/SECURITY/inbound-content/trace.md"),
      "Quokka appears in a private security trace.\n",
      "utf8",
    );

    const result = await searchSomaMemory({ homeDir, query: "quokka", limit: 50 });

    expect(result.matches.map((match) => match.path)).not.toContain(
      join(somaHome, "memory/SECURITY/inbound-content/trace.md"),
    );
  });
});

test("term score outranks source class — a fuller match wins from the archive", async () => {
  // Class breaks ties; it does not override relevance. Ranking class first put
  // a one-term note above a three-term archive hit.
  await withTempHome(async (homeDir) => {
    const { somaHome } = await bootstrapSomaHome({ homeDir });
    await mkdir(join(somaHome, "memory/procedural"), { recursive: true });
    await mkdir(join(somaHome, "memory/LEARNING"), { recursive: true });
    await writeFile(join(somaHome, "memory/procedural/thin.md"), "Quokka alone.\n", "utf8");
    await writeFile(
      join(somaHome, "memory/LEARNING/rich.md"),
      "Quokka wombat bandicoot together.\n",
      "utf8",
    );

    const result = await searchSomaMemory({
      homeDir,
      query: "quokka wombat bandicoot",
      limit: 10,
    });

    expect(result.matches[0]?.path).toBe(join(somaHome, "memory/LEARNING/rich.md"));
    expect(result.matches[0]?.score).toBe(3);
    expect(result.matches[1]?.path).toBe(join(somaHome, "memory/procedural/thin.md"));
  });
});

test("a file sitting directly in memory/ is reachable", async () => {
  await withTempHome(async (homeDir) => {
    const { somaHome } = await bootstrapSomaHome({ homeDir });
    await writeFile(join(somaHome, "memory/INDEX.md"), "Quokka index entry.\n", "utf8");

    const result = await searchSomaMemory({ homeDir, query: "quokka", limit: 50 });

    expect(result.matches.map((match) => match.path)).toContain(
      join(somaHome, "memory/INDEX.md"),
    );
  });
});

test("STATE is operational bookkeeping and stays out of search unless asked for", async () => {
  await withTempHome(async (homeDir) => {
    const { somaHome } = await bootstrapSomaHome({ homeDir });
    await mkdir(join(somaHome, "memory/STATE"), { recursive: true });
    await writeFile(
      join(somaHome, "memory/STATE/work-index.json"),
      '{"id": "quokka telemetry run"}\n',
      "utf8",
    );

    const statePath = join(somaHome, "memory/STATE/work-index.json");

    const excluded = await searchSomaMemory({ homeDir, query: "quokka", limit: 50 });
    expect(excluded.matches.map((match) => match.path)).not.toContain(statePath);

    const included = await searchSomaMemory({
      homeDir,
      query: "quokka",
      limit: 50,
      includeState: true,
    });
    const stateMatch = included.matches.find((match) => match.path === statePath);
    expect(stateMatch?.sourceClass).toBe("state");
  });
});

test("a memory directory nobody listed is still searched", async () => {
  // The whitelist failed silently every time the tree grew a store. Discovery
  // plus a named exclusion is what stops #453 recurring under a new name.
  await withTempHome(async (homeDir) => {
    const { somaHome } = await bootstrapSomaHome({ homeDir });
    await mkdir(join(somaHome, "memory/INVENTED"), { recursive: true });
    await writeFile(
      join(somaHome, "memory/INVENTED/thing.md"),
      "Quokka telemetry appears in a store added after the whitelist was written.\n",
      "utf8",
    );

    const result = await searchSomaMemory({ homeDir, query: "quokka", limit: 50 });

    const invented = result.matches.find((match) =>
      match.path === join(somaHome, "memory/INVENTED/thing.md"),
    );
    expect(invented).toBeDefined();
    expect(invented?.sourceClass).toBe("archive");
  });
});

test("search appends one observational memory.recall event (read-path instrumentation)", async () => {
  await withTempHome(async (homeDir) => {
    const { somaHome } = await bootstrapSomaHome({ homeDir });
    await mkdir(join(somaHome, "memory/KNOWLEDGE"), { recursive: true });
    await writeFile(join(somaHome, "memory/KNOWLEDGE/note.md"), "Client sovereignty rises with transferred agency.\n", "utf8");

    await searchSomaMemory({ homeDir, query: "client sovereignty", substrate: "claude-code" });

    const events = parseEvents(await readFile(somaMemoryEventsPath(somaHome), "utf8"));
    const recalls = events.filter((e) => e.kind === "memory.recall");
    expect(recalls).toHaveLength(1);
    expect(recalls[0].substrate).toBe("claude-code");
    expect((recalls[0].metadata as { via: string }).via).toBe("search"); // distinguishes grep from note-aware recall
  });
});

test("search with no searchable terms emits NO memory.recall event (nothing was consulted)", async () => {
  await withTempHome(async (homeDir) => {
    const { somaHome } = await bootstrapSomaHome({ homeDir });
    // All tokens are sub-3-char → zero terms → not a real consultation, so it
    // must not mint a read event that would inflate memory_loop_closure.
    const result = await searchSomaMemory({ homeDir, query: "an to of", substrate: "claude-code" });
    expect(result.matches).toEqual([]);
    const events = parseEvents(await readFile(somaMemoryEventsPath(somaHome), "utf8").catch(() => ""));
    expect(events.filter((e) => e.kind === "memory.recall")).toHaveLength(0);
  });
});

test("searches migrated PAI artifact roots without exposing root constants", async () => {
  await withTempHome(async (homeDir) => {
    const { somaHome } = await bootstrapSomaHome({ homeDir });
    await mkdir(join(somaHome, "memory/WISDOM/FRAMES"), { recursive: true });
    await mkdir(join(somaHome, "identity"), { recursive: true });
    await writeFile(join(somaHome, "memory/WISDOM/FRAMES/frame.md"), "Crystal clarity connects cross-frame synthesis.\n", "utf8");
    await writeFile(join(somaHome, "identity/opinions.md"), "Opinion confidence favors explicit provenance.\n", "utf8");

    await expect(searchSomaMemory({ homeDir, query: "crystal synthesis" })).resolves.toMatchObject({
      matches: [expect.objectContaining({ snippet: expect.stringContaining("Crystal clarity") })],
    });
    await expect(searchSomaMemory({ homeDir, query: "opinion provenance" })).resolves.toMatchObject({
      matches: [expect.objectContaining({ snippet: expect.stringContaining("Opinion confidence") })],
    });
  });
});

test("promotes an Algorithm run into durable Soma memory", async () => {
  await withTempHome(async (homeDir) => {
    const { somaHome } = await bootstrapSomaHome({ homeDir });
    await writeAlgorithmRun(
      {
        ...createAlgorithmRun({
          id: "consulting-lesson",
          prompt: "Find the consulting lesson",
          intent: "Capture a reusable consulting insight.",
          currentState: "Insight is inside a run.",
          goal: "Consulting lesson becomes durable memory.",
          criteria: [{ id: "C1", text: "Lesson is promoted." }],
        }),
        vsa: {
          slug: "consulting-lesson",
          frontmatter: {
            task: "Capture a reusable consulting insight.",
            effort: "E1",
            mode: "algorithm",
            phase: "complete",
            progress: "1/1",
            verified: true,
            updated: "2026-05-14T12:05:00.000Z",
          },
          sections: [
            { name: "Goal", content: "Consulting lesson becomes durable memory." },
            {
              name: "Criteria",
              content: "- [x] C1: Lesson is promoted.\n  Evidence: Promotion evidence is present.",
            },
          ],
        },
        verification: [{ timestamp: "2026-05-14T12:05:00.000Z", phase: "verify", text: "Promotion evidence is present." }],
        learning: [{ timestamp: "2026-05-14T12:00:00.000Z", phase: "learn", text: "Measure autonomy transfer, not dependency." }],
      },
      { homeDir },
    );

    const result = await promoteAlgorithmRunMemory({
      homeDir,
      fromRun: "consulting-lesson",
      store: "knowledge",
      substrate: "codex",
      title: "Consulting autonomy metric",
      lesson: "Measure autonomy transfer, not dependency.",
      evidence: ["C1", "docs/consulting.md"],
      appliesWhen: "Recall when designing AI consulting offers.",
      timestamp: "2026-05-14T12:30:00.000Z",
      principalAuthority: true,
    });
    const content = await readFile(result.path, "utf8");
    const events = parseEvents(await readFile(somaMemoryEventsPath(somaHome), "utf8"));
    const { run } = await readAlgorithmRunById("consulting-lesson", { homeDir });

    expect(result.path).toMatch(/memory\/KNOWLEDGE\/PROMOTED\/consulting-autonomy-metric-consulting-less[a-z-]*-[0-9a-f]{8}\.md$/);
    expect(content).toContain("Measure autonomy transfer, not dependency.");
    expect(content).toContain("Recall when designing AI consulting offers.");
    // The durable-note write (memory.write.create) now lands BEFORE the
    // memory.promotion event, so find the promotion event by kind, not index.
    const promotionEvent = events.find((e) => e.kind === "memory.promotion");
    expect(promotionEvent).toMatchObject({
      substrate: "codex",
      kind: "memory.promotion",
      summary: "Promoted Algorithm run consulting-lesson to knowledge: Consulting autonomy metric",
    });
    expect(run.provenance.at(-1)).toMatchObject({
      timestamp: "2026-05-14T12:30:00.000Z",
      operation: "memory.promote",
      substrate: "codex",
      detail: "knowledge",
    });

    // Promotion mints a principal-trust durable note that earns an INDEX line
    // immediately (closing the quarantined-promotion gap). The note points back
    // at the PROMOTED/ file as its source of truth.
    expect(result.noteId).toMatch(/^knowledge-consulting-autonomy-metric-consulting-less[a-z-]*-[0-9a-f]{8}$/);
    expect(result.notePath).toMatch(/memory\/semantic\/knowledge-consulting-autonomy-metric-consulting-less[a-z-]*-[0-9a-f]{8}\.md$/);
    const note = await readFile(result.notePath, "utf8");
    expect(note).toContain("trust: principal");
    expect(note).toContain("provenance: conversation");
    expect(note).toContain(`source_of_truth: ${result.path}`);
    for (const body of [content, note]) {
      expect(body).toContain("# Consulting autonomy metric");
      expect(body).toContain("Measure autonomy transfer, not dependency.");
      expect(body).toContain("## Recall When\n\nRecall when designing AI consulting offers.");
      expect(body).toContain("## Evidence\n\n- C1\n- docs/consulting.md");
      expect(body).toContain(`[consulting-lesson](${result.sourceRunPath})`);
      expect(body).not.toMatch(/## Source (Goal|Criteria|Decisions|Verification)/);
      expect(body).not.toContain("Consulting lesson becomes durable memory.");
      expect(body).not.toContain("Promotion evidence is present.");
    }
    const index = await rebuildMemoryIndex({ homeDir });
    expect(index.rendered).toBe(1);
    expect(index.admitted).toBe(1);
    expect(index.excluded).toBe(0);
  });
});

test("refuses to promote unverified Algorithm runs", async () => {
  await withTempHome(async (homeDir) => {
    await bootstrapSomaHome({ homeDir });
    await writeAlgorithmRun(
      createAlgorithmRun({
        id: "unverified-run",
        prompt: "Promote early",
        intent: "Attempt to promote draft work.",
        currentState: "No evidence exists.",
        goal: "Draft stays out of durable memory.",
        criteria: [{ id: "C1", text: "Verification exists." }],
      }),
      { homeDir },
    );

    await expect(
      promoteAlgorithmRunMemory({
        homeDir,
        fromRun: "unverified-run",
        store: "learning",
        title: "Draft lesson",
      } as SomaMemoryPromotionOptions),
    ).rejects.toThrow("has no verification evidence or passed criteria");
  });
});

test("sanitizes Algorithm run ids in promotion filenames", async () => {
  await withTempHome(async (homeDir) => {
    await bootstrapSomaHome({ homeDir });
    await writeAlgorithmRun(
      {
        ...createAlgorithmRun({
          id: "nested/run:id",
          prompt: "Promote nested run id",
          intent: "Keep promotion paths flat.",
          currentState: "Run id contains path-shaped characters.",
          goal: "Promotion filename is path-safe.",
          criteria: [{ id: "C1", text: "Filename is safe." }],
        }),
        vsa: {
          slug: "nested-run-id",
          frontmatter: {
            task: "Keep promotion paths flat.",
            effort: "E1",
            mode: "algorithm",
            phase: "complete",
            progress: "1/1",
            verified: true,
            updated: "2026-05-14T12:05:00.000Z",
          },
          sections: [
            { name: "Goal", content: "Promotion filename is path-safe." },
            { name: "Criteria", content: "- [x] C1: Filename is safe.\n  Evidence: Path is flat." },
          ],
        },
      },
      { homeDir },
    );

    const result = await promoteAlgorithmRunMemory({
      homeDir,
      fromRun: "nested/run:id",
      store: "learning",
      title: "Nested ID lesson",
      lesson: "Hash the full run identifier before normalizing it for file names.",
      appliesWhen: "Choosing file names for external identifiers.",
      evidence: ["C1"],
      principalAuthority: true,
    });

    expect(result.path).toMatch(/memory\/LEARNING\/PROMOTED\/nested-id-lesson-nested-run-id-[0-9a-f]{8}\.md$/);
  });
});

test("refuses to promote without --principal-authority even when verified", async () => {
  await withTempHome(async (homeDir) => {
    await bootstrapSomaHome({ homeDir });
    await writeVerifiedRun(homeDir, "verified-no-auth", {
      goal: "Promotion refuses without --principal-authority.",
      intent: "Authority gate fails closed.",
      criterionText: "Authority required.",
    });

    // Verified run, but no principalAuthority — must refuse (fail closed), not
    // silently downgrade. This makes the "deliberate escalation" claim honest
    // at the SDK surface, mirroring --principal-authority on `soma memory write`.
    // The cast is deliberate: the type now requires the field so omission is a
    // compile error for honest callers; this negative test deliberately passes
    // a malformed object to exercise the runtime refusal.
    await expect(
      promoteAlgorithmRunMemory({
        homeDir,
        fromRun: "verified-no-auth",
        store: "knowledge",
        title: "Should refuse",
      } as SomaMemoryPromotionOptions),
    ).rejects.toThrow("requires --principal-authority");
  });
});

test("promotion note id preserves the run id when the title is long", async () => {
  // Direct unit test of the id builder: two same-store promotions sharing a
  // long title must NOT collide — the run id must survive the 64-char cap.
  // (The full promote path is gated by the recall-first dedup check, which
  // would refuse two near-identical bodies; that is a separate feature, so
  // test the id logic directly rather than via two real promotions.)
  const longTitle =
    "Consulting lesson with a very long descriptive title that exceeds the sixty-four character id cap and would historically truncate the run id suffix away entirely";
  const a = promotionNoteId("knowledge", longTitle, "alpha-run");
  const b = promotionNoteId("knowledge", longTitle, "beta-run");
  expect(a).not.toBe(b);
  expect(a).toContain("alpha");
  expect(b).toContain("beta");
  expect(a.length).toBeLessThanOrEqual(64);
  expect(b.length).toBeLessThanOrEqual(64);
  // Two run ids that share a long leading prefix but differ late must still
  // disambiguate (a short sha256 prefix of the full run id is appended when
  // the slug exceeds the run budget — collision-resistant at personal-
  // assistant scale, not a cryptographic guarantee).
  const longA = promotionNoteId("knowledge", "Same title", "very-long-run-id-with-a-shared-prefix-AAAA");
  const longB = promotionNoteId("knowledge", "Same title", "very-long-run-id-with-a-shared-prefix-BBBB");
  expect(longA).not.toBe(longB);
  expect(longA.length).toBeLessThanOrEqual(64);
  expect(longB.length).toBeLessThanOrEqual(64);
  // A short title still keeps the run id and stays within cap.
  const short = promotionNoteId("learning", "Short lesson", "run-42");
  expect(short).toMatch(/^learning-short-lesson-run-42-[0-9a-f]{8}$/);
  // A run id that slugifies away entirely (e.g. "///") must still produce a
  // unique run component (a hash of the full run id), so two such ids do not
  // collide on a title-only id.
  const empty1 = promotionNoteId("knowledge", "Same title", "///");
  const empty2 = promotionNoteId("knowledge", "Same title", "!!!");
  expect(empty1).not.toBe(empty2);
  expect(empty1).toContain("run-");
});

test("promotion fires onDurable after the durable artifacts land, before bookkeeping", async () => {
  await withTempHome(async (homeDir) => {
    await bootstrapSomaHome({ homeDir });
    await writeVerifiedRun(homeDir, "durable-cb-run", {
      goal: "onDurable fires after note write, before event append.",
      intent: "Verify the durability callback fires.",
      criterionText: "Callback fired.",
    });

    let fired = false;
    const result = await _promoteAlgorithmRunMemoryWithCallback(
      {
        homeDir,
        fromRun: "durable-cb-run",
        store: "knowledge",
        title: "Durable callback",
        lesson: "Notify callers when both durable artifacts exist before appending bookkeeping events.",
        appliesWhen: "Handling failures after durable writes.",
        evidence: ["C1"],
        principalAuthority: true,
      },
      () => {
        fired = true;
      },
    );
    expect(fired).toBe(true);
    // The durable artifacts exist.
    const note = await readFile(result.notePath, "utf8");
    expect(note).toContain("trust: principal");
    const promoted = await readFile(result.path, "utf8");
    expect(promoted).toContain("Durable callback");
  });
});

async function memorySnapshot(homeDir: string): Promise<Record<string, string>> {
  const root = join(homeDir, ".soma", "memory");
  const files: Record<string, string> = {};
  for await (const path of new Bun.Glob("**/*").scan({ cwd: root, onlyFiles: true, dot: true })) {
    files[path] = await readFile(join(root, path), "utf8");
  }
  return files;
}

const PROMOTION_LESSONS = [
  {
    title: "Atomic file replacement",
    lesson: "Write replacement configuration into a temporary sibling file and rename it only after serialization succeeds, so interrupted updates preserve the last readable version.",
    appliesWhen: "Persisting settings while another process may read them.",
    evidence: ["src/config.ts:40"],
  },
  {
    title: "Parser boundary validation",
    lesson: "Validate incoming network messages against their schema before passing them into domain logic, so malformed payloads produce useful errors at the boundary that received them.",
    appliesWhen: "Accepting external websocket messages from unknown clients.",
    evidence: ["parser-contract.test.ts"],
  },
  {
    title: "Cancellation resource ownership",
    lesson: "The component that starts a child process must also own its cancellation cleanup and await termination, so aborted requests release descriptors and cannot leave subprocesses running.",
    appliesWhen: "Designing request cancellation around subprocess execution.",
    evidence: ["https://example.com/cancellation-evidence"],
  },
];

test("promotion cap counts three provenance entries across procedural and semantic stores", async () => {
  await withTempHome(async (homeDir) => {
    await bootstrapSomaHome({ homeDir });
    await writeVerifiedRun(homeDir, "bounded-run");
    for (const [index, lesson] of PROMOTION_LESSONS.entries()) {
      const result = await promoteAlgorithmRunMemory({
        homeDir, fromRun: "bounded-run", store: index === 0 ? "learning" : "knowledge",
        principalAuthority: true, ...lesson,
      });
      expect(result.notePath).toContain(index === 0 ? "/procedural/" : "/semantic/");
    }
    const { run } = await readAlgorithmRunById("bounded-run", { homeDir });
    expect(run.provenance.filter((entry) => entry.operation === "memory.promote")).toHaveLength(3);
    const before = await memorySnapshot(homeDir);
    for (const store of ["learning", "knowledge", "relationship", "work"] as const) {
      await expect(promoteAlgorithmRunMemory({
        homeDir, fromRun: "bounded-run", store, title: "Fourth refused",
        lesson: "Retry failed operations with a bounded delay.", appliesWhen: "Handling temporary outages.",
        evidence: ["C1"], principalAuthority: true,
      })).rejects.toThrow("bounded-run has reached the cap of 3");
      expect(await memorySnapshot(homeDir)).toEqual(before);
    }
  });
});

test("promotion rejects missing explicit fields, oversized lessons and the source goal without writes", async () => {
  await withTempHome(async (homeDir) => {
    await bootstrapSomaHome({ homeDir });
    await writeVerifiedRun(homeDir, "invalid-lesson");
    const { run } = await readAlgorithmRunById("invalid-lesson", { homeDir });
    await writeAlgorithmRun({
      ...run,
      learning: [{ timestamp: run.updatedAt, phase: "learn", text: "Do not use this implicit learning." }],
      decisions: [{ timestamp: run.updatedAt, phase: "think", text: "Do not use this implicit decision." }],
    }, { homeDir });
    const valid: SomaMemoryPromotionOptions = {
      homeDir, fromRun: "invalid-lesson", store: "learning", title: "Invalid lesson",
      lesson: "Validate serialized input before using it.", appliesWhen: "Reading external input.",
      evidence: ["C1"], principalAuthority: true,
    };
    const { lesson: _lesson, ...withoutLesson } = valid;
    const { appliesWhen: _trigger, ...withoutTrigger } = valid;
    const { evidence: _evidence, ...withoutEvidence } = valid;
    const cases = [
      { options: withoutLesson, error: "--lesson" },
      { options: withoutTrigger, error: "--applies-when" },
      { options: withoutEvidence, error: "--evidence" },
      { options: { ...valid, lesson: "   " }, error: "--lesson" },
      { options: { ...valid, appliesWhen: "   " }, error: "--applies-when" },
      { options: { ...valid, evidence: [] }, error: "--evidence" },
      { options: { ...valid, evidence: ["C1", "   "] }, error: "--evidence" },
      { options: { ...valid, lesson: "x".repeat(601) }, error: "600 characters" },
      { options: { ...valid, lesson: "  LESSON IS PROMOTED INTO MEMORY.  " }, error: "must differ from the goal" },
    ];
    const before = await memorySnapshot(homeDir);
    for (const { options, error } of cases) {
      await expect(Reflect.apply(promoteAlgorithmRunMemory, undefined, [options])).rejects.toThrow(error);
      expect(await memorySnapshot(homeDir)).toEqual(before);
    }
    const { runSomaCli } = await import("../../src/cli");
    const lessonOptions = [
      ["--lesson", valid.lesson], ["--applies-when", valid.appliesWhen], ["--evidence", "C1"],
    ];
    for (const [missingFlag] of lessonOptions) {
      await expect(runSomaCli([
        "memory", "promote", "--home-dir", homeDir, "--from-run", valid.fromRun,
        "--store", valid.store, "--title", valid.title, "--principal-authority",
        ...lessonOptions.filter(([flag]) => flag !== missingFlag).flat(),
      ])).rejects.toThrow(missingFlag);
      expect(await memorySnapshot(homeDir)).toEqual(before);
    }
  });
});

test("promotion measures the trimmed lesson and accepts the 600-character boundary", async () => {
  await withTempHome(async (homeDir) => {
    await bootstrapSomaHome({ homeDir });
    await writeVerifiedRun(homeDir, "lesson-boundary");
    const lesson = "x".repeat(600);
    const result = await promoteAlgorithmRunMemory({
      homeDir, fromRun: "lesson-boundary", store: "learning", title: "Boundary lesson",
      lesson: `  ${lesson}  `, appliesWhen: "  Boundary tests.  ", evidence: ["  SHA  "], principalAuthority: true,
    });
    expect(await readFile(result.path, "utf8")).toContain(`## Durable Lesson\n\n${lesson}\n\n## Recall When\n\nBoundary tests.\n\n## Evidence\n\n- SHA\n`);
  });
});
