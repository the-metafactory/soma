import { afterEach, beforeEach, expect, test } from "bun:test";
import { appendFile, mkdir, mkdtemp, readFile, readdir, rm, symlink, utimes, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { parse } from "yaml";
import { cancelMemoryIntention, listMemoryIntentions, writeMemoryIntention, type WriteMemoryIntentionOptions } from "../src/memory/index";
import { SOMA_FEEDBACK_ACTORS } from "../src/events/index";

const NOW = new Date("2026-12-10T12:00:00.000Z");
let somaHome: string;
let options: WriteMemoryIntentionOptions;
const store = () => join(somaHome, "memory", "INTENTIONS");
const live = async () => JSON.parse(await readFile(join(store(), "live.json"), "utf8"));

beforeEach(async () => {
  somaHome = await mkdtemp(join(tmpdir(), "soma-intentions-"));
  options = { somaHome, now: NOW, actor: "interactive", origin: "principal", project: "soma", triggers: ["station refactor"], body: "Ask about the docking timer" };
});
afterEach(async () => { await rm(somaHome, { recursive: true, force: true }); });

test("principal intention has immutable frontmatter, 90-day expiry and a body-free live entry", async () => {
  const intention = await writeMemoryIntention(options);
  const text = await readFile(join(store(), `${intention.id}.md`), "utf8");
  const metadata = parse(text.split("---\n")[1]);
  expect(metadata).toEqual({ id: intention.id, triggers: ["station refactor"], project: "soma", global: false, created: NOW.toISOString(), expires: "2027-03-10T12:00:00.000Z", origin: "principal" });
  expect(text).toContain("origin: principal\n");
  expect(text).toContain("Ask about the docking timer");
  expect(await live()).toEqual([{ id: intention.id, triggers: [["station", "refactor"]], project: "soma", global: false, expires: intention.expires, origin: "principal" }]);
  expect((await listMemoryIntentions({ somaHome, now: NOW }))[0]).toEqual({ ...intention, state: "live" });
});

test("assistant expiry is 30 days and may only be shortened", async () => {
  const intention = await writeMemoryIntention({ ...options, origin: "assistant" });
  expect(intention.expires).toBe("2027-01-09T12:00:00.000Z");
  const shorter = await writeMemoryIntention({ ...options, origin: "assistant", expires: "2026-12-20" });
  expect(shorter.expires).toBe("2026-12-20T00:00:00.000Z");
  const before = await readdir(store());
  await expect(writeMemoryIntention({ ...options, origin: "assistant", expires: "2027-01-10" })).rejects.toThrow("30-day");
  expect(await readdir(store())).toEqual(before);
});

test("principal may choose a longer expiry or global scope", async () => {
  const intention = await writeMemoryIntention({ ...options, project: undefined, global: true, expires: "2028-02-29" });
  expect(intention.project).toBeNull();
  expect(intention.global).toBe(true);
  expect(intention.expires).toBe("2028-02-29T00:00:00.000Z");
});

test("assistant global scope, missing project, and ambiguous scopes are refused without writes", async () => {
  for (const invalid of [
    { origin: "assistant", project: undefined, global: true },
    { origin: "assistant", project: undefined },
    { origin: "principal", global: true },
    { origin: "principal", project: " " },
  ] satisfies Partial<WriteMemoryIntentionOptions>[]) {
    await expect(writeMemoryIntention({ ...options, ...invalid })).rejects.toThrow();
    expect(await readdir(somaHome)).toEqual([]);
  }
});

test("noninteractive writers cannot persist anything", async () => {
  for (const actor of SOMA_FEEDBACK_ACTORS.filter((actor) => actor !== "interactive")) {
    await expect(writeMemoryIntention({ ...options, actor })).rejects.toThrow(`actor ${actor}`);
    expect(await readdir(somaHome)).toEqual([]);
  }
});

test("one to five phrases each require a memory term; invalid inputs write nothing", async () => {
  for (const triggers of [[], Array.from({ length: 6 }, () => "station"), ["a an xy!"], ["station", "!!!"]]) {
    await expect(writeMemoryIntention({ ...options, triggers })).rejects.toThrow();
    expect(await readdir(somaHome)).toEqual([]);
  }
  const intention = await writeMemoryIntention({ ...options, triggers: ["  STATION-refactor  ", "école docking", "one", "two", "three"] });
  expect((await live())[0].triggers).toEqual([["station", "refactor"], ["école", "docking"], ["one"], ["two"], ["three"]]);
  expect(intention.triggers[0]).toBe("STATION-refactor");
});

test("malformed dates, past expiry and empty body are refused without writes", async () => {
  for (const expires of ["2027-02-30", "2026-13-01", "tomorrow", "2026-12-09", "2026-12-10"]) {
    await expect(writeMemoryIntention({ ...options, expires })).rejects.toThrow();
  }
  await expect(writeMemoryIntention({ ...options, body: "  " })).rejects.toThrow();
  expect(await readdir(somaHome)).toEqual([]);
});

test("the cap counts live assistant intentions across projects and allows principal writes", async () => {
  const entries = [];
  for (let index = 0; index < 10; index += 1) entries.push(await writeMemoryIntention({ ...options, origin: "assistant", project: `project-${index}` }));
  const before = await readdir(store());
  await expect(writeMemoryIntention({ ...options, origin: "assistant" })).rejects.toThrow("cap is 10");
  expect(await readdir(store())).toEqual(before);
  await writeMemoryIntention(options);
  expect(await listMemoryIntentions({ somaHome, now: NOW })).toHaveLength(11);
  await cancelMemoryIntention({ somaHome, now: NOW, id: entries[0].id });
  await writeMemoryIntention({ ...options, origin: "assistant" });
  expect((await live()).filter((entry: { origin: string }) => entry.origin === "assistant")).toHaveLength(10);
});

test("concurrent writers cannot exceed the cap or lose live index entries", async () => {
  const results = await Promise.allSettled(Array.from({ length: 11 }, () => writeMemoryIntention({ ...options, origin: "assistant" })));
  expect(results.filter((result) => result.status === "fulfilled")).toHaveLength(10);
  const failed = results.find((result) => result.status === "rejected");
  expect(failed?.status === "rejected" && String(failed.reason)).toContain("cap is 10");
  expect(await live()).toHaveLength(10);
});

test("cancellation appends once, preserves intention bytes, and refreshes the index", async () => {
  const intention = await writeMemoryIntention(options);
  const path = join(store(), `${intention.id}.md`);
  const before = await readFile(path);
  const cancel = { somaHome, now: NOW, id: intention.id, sessionId: "session-one" };
  expect(await cancelMemoryIntention(cancel)).toEqual({ id: intention.id, cancelled: true });
  expect(await readFile(path)).toEqual(before);
  const log = await readFile(join(store(), "fired.jsonl"), "utf8");
  expect(JSON.parse(log)).toEqual({ id: intention.id, event: "cancelled", at: NOW.toISOString(), sessionId: "session-one" });
  expect(await live()).toEqual([]);
  expect(await cancelMemoryIntention(cancel)).toEqual({ id: intention.id, cancelled: false });
  expect(await readFile(join(store(), "fired.jsonl"), "utf8")).toBe(log);
});

test("writes and cancellations appear in the canonical telemetry stream without bodies", async () => {
  const intention = await writeMemoryIntention(options);
  await cancelMemoryIntention({ somaHome, now: NOW, id: intention.id, sessionId: "session-one" });
  await cancelMemoryIntention({ somaHome, now: NOW, id: intention.id });
  const text = await readFile(join(somaHome, "memory", "STATE", "events.jsonl"), "utf8");
  const events = text.trim().split("\n").map((line) => JSON.parse(line));
  expect(events).toHaveLength(2);
  expect(events[0]).toMatchObject({
    kind: "memory.intention.write", timestamp: NOW.toISOString(),
    metadata: { intentionId: intention.id, origin: "principal" },
    artifactPaths: [join(store(), `${intention.id}.md`), join(store(), "live.json")],
  });
  expect(events[1]).toMatchObject({
    kind: "memory.intention.cancel", timestamp: NOW.toISOString(),
    metadata: { intentionId: intention.id, sessionId: "session-one" },
    artifactPaths: [join(store(), "fired.jsonl"), join(store(), "live.json")],
  });
  expect(text).not.toContain(options.body);
});

test("listing is read-only, filters retired intentions, and honors the first log event", async () => {
  const current = await writeMemoryIntention(options);
  const fired = await writeMemoryIntention({ ...options, origin: "assistant" });
  const cancelled = await writeMemoryIntention(options);
  const expired = await writeMemoryIntention({ ...options, expires: "2026-12-11" });
  await appendFile(join(store(), "fired.jsonl"), JSON.stringify({ id: fired.id, event: "fired", at: NOW.toISOString() }) + "\n");
  await cancelMemoryIntention({ somaHome, id: cancelled.id, now: NOW });
  await appendFile(join(store(), "fired.jsonl"), JSON.stringify({ id: cancelled.id, event: "fired", at: NOW.toISOString() }) + "\n");
  const now = new Date("2026-12-11T00:00:00.000Z");
  const before = await readFile(join(store(), "live.json"), "utf8");
  expect((await listMemoryIntentions({ somaHome, now })).map((entry) => entry.id)).toEqual([current.id]);
  const all = await listMemoryIntentions({ somaHome, now, all: true });
  expect(new Map(all.map((entry) => [entry.id, entry.state]))).toEqual(new Map([[current.id, "live"], [fired.id, "fired"], [cancelled.id, "cancelled"], [expired.id, "expired"]]));
  expect(await readFile(join(store(), "live.json"), "utf8")).toBe(before);
});

test("listing an absent store does not create it and unknown or unsafe cancellation writes nothing", async () => {
  expect(await listMemoryIntentions({ somaHome })).toEqual([]);
  await expect(cancelMemoryIntention({ somaHome, id: "../outside" })).rejects.toThrow();
  await expect(cancelMemoryIntention({ somaHome, id: crypto.randomUUID() })).rejects.toThrow("Unknown intention");
  expect(await readdir(somaHome)).toEqual([]);
});

test("a corrupt retirement log fails closed instead of reviving intentions", async () => {
  await writeMemoryIntention(options);
  await writeFile(join(store(), "fired.jsonl"), "broken\n");
  await expect(listMemoryIntentions({ somaHome })).rejects.toThrow();
});


test("expired and fired assistant entries do not consume live capacity", async () => {
  for (let index = 0; index < 10; index += 1) await writeMemoryIntention({ ...options, origin: "assistant" });
  const now = new Date("2027-01-10T00:00:00.000Z");
  const fired = await writeMemoryIntention({ ...options, now, origin: "assistant" });
  await appendFile(join(store(), "fired.jsonl"), JSON.stringify({ id: fired.id, event: "fired", at: now.toISOString() }) + "\n");
  await writeMemoryIntention({ ...options, now, origin: "assistant" });
  expect(await listMemoryIntentions({ somaHome, now })).toHaveLength(1);
  expect(await live()).toHaveLength(1);
});

test("simultaneous cancellation attempts append one line", async () => {
  const intention = await writeMemoryIntention(options);
  const results = await Promise.all(Array.from({ length: 3 }, () => cancelMemoryIntention({ somaHome, now: NOW, id: intention.id })));
  expect(results.filter((entry) => entry.cancelled)).toHaveLength(1);
  expect((await readFile(join(store(), "fired.jsonl"), "utf8")).trim().split("\n")).toHaveLength(1);
  expect(await live()).toEqual([]);
});

test("a symlinked intention root is refused without following it", async () => {
  const outside = join(somaHome, "outside");
  await mkdir(outside);
  await mkdir(join(somaHome, "memory"));
  await symlink(outside, store());
  await expect(writeMemoryIntention(options)).rejects.toThrow("real directory");
  await expect(listMemoryIntentions({ somaHome })).rejects.toThrow("real directory");
  expect(await readdir(outside)).toEqual([]);
});

test("competing intention writers recover a dead writer's lock and preserve every entry", async () => {
  const lock = join(store(), ".mutation-lock");
  await mkdir(store(), { recursive: true });
  const child = Bun.spawn([process.execPath, "-e", `
    import { withDirectoryLock } from "./src/core/portable-directory-lock";
    await withDirectoryLock(process.argv[1], { timeout: 5000 }, async () => process.exit(17));
  `, lock], { stderr: "inherit" });
  expect(await child.exited).toBe(17);
  const stale = new Date(Date.now() - 60_000);
  await utimes(lock, stale, stale);
  const writers = Array.from({ length: 4 }, (_, i) => Bun.spawn([process.execPath, "-e", `
    import { writeMemoryIntention } from "./src/memory/index";
    const options = JSON.parse(process.argv[1]);
    await writeMemoryIntention({ ...options, now: new Date(options.now) });
  `, JSON.stringify({ ...options, body: `writer ${i}` })], { stderr: "inherit" }));
  expect(await Promise.all(writers.map(writer => writer.exited))).toEqual([0, 0, 0, 0]);
  const entries = await listMemoryIntentions({ somaHome, now: NOW });
  expect(entries.map(entry => entry.body).sort()).toEqual(["writer 0", "writer 1", "writer 2", "writer 3"]);
  expect((await live()).map((entry: { id: string }) => entry.id).sort()).toEqual(entries.map(entry => entry.id).sort());
}, 15_000);
