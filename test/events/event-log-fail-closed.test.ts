import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, test } from "bun:test";
import { eventIndexPath, recoverPendingEventRotation, streamEventLines } from "../../src/events/event-log";

/** A temp Soma state dir with an events path that does not exist yet. */
async function withStateDir(fn: (eventsPath: string, stateDir: string) => Promise<void>): Promise<void> {
  const dir = await mkdtemp(join(tmpdir(), "soma-event-log-fail-closed-"));
  try {
    const stateDir = join(dir, "memory", "STATE");
    await mkdir(stateDir, { recursive: true });
    await fn(join(stateDir, "events.jsonl"), stateDir);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
}

async function drain(eventsPath: string): Promise<string[]> {
  const lines: string[] = [];
  for await (const line of streamEventLines(eventsPath)) lines.push(line);
  return lines;
}

/** Run `action` and return the error it rejected with, or undefined when it resolved. */
async function failureOf(action: Promise<unknown>): Promise<Error | undefined> {
  try {
    await action;
    return undefined;
  } catch (error) {
    return error as Error;
  }
}

test("an absent pending-rotation marker is not an error", async () => {
  await withStateDir(async (eventsPath) => {
    await expect(recoverPendingEventRotation(eventsPath)).resolves.toBeUndefined();
  });
});

test("a corrupt pending-rotation marker fails closed and carries the parse error", async () => {
  await withStateDir(async (eventsPath, stateDir) => {
    await writeFile(join(stateDir, ".rotation-pending.json"), "{ not json", "utf8");
    const failure = await failureOf(recoverPendingEventRotation(eventsPath));
    expect(failure).toBeInstanceOf(Error);
    expect(failure?.message).toContain("Malformed pending event rotation");
    expect(failure?.cause).toBeInstanceOf(SyntaxError);
  });
});

test("an absent event log streams as an empty ledger", async () => {
  await withStateDir(async (eventsPath) => {
    expect(await drain(eventsPath)).toEqual([]);
  });
});

test("a corrupt segment index fails closed and carries the parse error", async () => {
  await withStateDir(async (eventsPath) => {
    await writeFile(eventIndexPath(eventsPath), "{ not json", "utf8");
    const failure = await failureOf(drain(eventsPath));
    expect(failure).toBeInstanceOf(Error);
    expect(failure?.message).toContain("Malformed event segment index");
    expect(failure?.cause).toBeInstanceOf(SyntaxError);
  });
});

test("a directory where the index file belongs fails closed instead of reading as no index", async () => {
  await withStateDir(async (eventsPath) => {
    await mkdir(eventIndexPath(eventsPath), { recursive: true });
    await expect(drain(eventsPath)).rejects.toMatchObject({ code: "EISDIR" });
  });
});
