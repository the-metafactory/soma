import { randomUUID } from "node:crypto";
import { appendFile, link, lstat, mkdir, readFile, rename, rmdir, unlink, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { parse, stringify } from "yaml";
import { z } from "zod";
import { createPaths, isFsUtilsEnoent as isEnoent } from "../core/index";
import type { SomaPathsOptions } from "../core/index";
import { appendSomaMemoryEvent, type SomaFeedbackActor } from "../events/index";
import { listMemoryNotes } from "./memory-fs";
import { MEMORY_TERM_MIN_LEN, memoryTerms } from "./memory-terms";

export const ASSISTANT_INTENTION_CAP = 10;
const DAY_MS = 24 * 60 * 60 * 1000;
const originSchema = z.enum(["principal", "assistant"]);
const idSchema = z.uuid();
const triggerSchema = z.string().trim().min(1).refine((phrase) => memoryTerms(phrase).length > 0, {
  message: `Each trigger needs a term at least MEMORY_TERM_MIN_LEN (${MEMORY_TERM_MIN_LEN}) characters long.`,
});

const intentionFieldsSchema = z.object({
  id: idSchema,
  triggers: z.array(triggerSchema).min(1).max(5),
  project: z.string().trim().min(1).nullable(),
  global: z.boolean(),
  created: z.iso.datetime(),
  expires: z.iso.datetime(),
  origin: originSchema,
  body: z.string().trim().min(1),
}).strict();

export const memoryIntentionSchema = intentionFieldsSchema.refine((intention) => intention.global ? intention.project === null : intention.project !== null, {
  message: "An intention needs exactly one scope: --project or --global.",
});

export const memoryIntentionEventSchema = z.object({
  id: idSchema,
  event: z.enum(["fired", "cancelled"]),
  at: z.iso.datetime(),
  sessionId: z.string().min(1).optional(),
}).strict();

export type MemoryIntention = z.infer<typeof memoryIntentionSchema>;
export type MemoryIntentionEvent = z.infer<typeof memoryIntentionEventSchema>;
export type MemoryIntentionOrigin = MemoryIntention["origin"];
export type MemoryIntentionState = "live" | "expired" | MemoryIntentionEvent["event"];
export type ListedMemoryIntention = MemoryIntention & { state: MemoryIntentionState };
export type LiveMemoryIntention = Pick<MemoryIntention, "id" | "project" | "global" | "expires" | "origin"> & { triggers: string[][] };

export interface MemoryIntentionOptions extends SomaPathsOptions {
  now?: Date;
}

export interface WriteMemoryIntentionOptions extends MemoryIntentionOptions {
  triggers: string[];
  body: string;
  origin: MemoryIntentionOrigin;
  project?: string;
  global?: boolean;
  expires?: string;
  actor: SomaFeedbackActor;
}

export interface ListMemoryIntentionsOptions extends MemoryIntentionOptions {
  all?: boolean;
}

export interface CancelMemoryIntentionOptions extends MemoryIntentionOptions {
  id: string;
  sessionId?: string;
}

function storePath(options: SomaPathsOptions): string {
  return createPaths(options).resolve("memory", "INTENTIONS");
}

async function assertDirectory(path: string): Promise<boolean> {
  try {
    const entry = await lstat(path);
    if (!entry.isDirectory() || entry.isSymbolicLink()) throw new Error(`Intention store needs a real directory: ${path}`);
    return true;
  } catch (error) {
    if (isEnoent(error)) return false;
    throw error;
  }
}

async function assertStore(options: SomaPathsOptions): Promise<boolean> {
  const paths = createPaths(options);
  if (!await assertDirectory(paths.memory())) return false;
  return assertDirectory(storePath(options));
}

async function readEvents(dir: string): Promise<MemoryIntentionEvent[]> {
  let text: string;
  try {
    text = await readFile(join(dir, "fired.jsonl"), "utf8");
  } catch (error) {
    if (isEnoent(error)) return [];
    throw error;
  }
  return text.split("\n").filter((line) => line.trim()).map((line) => memoryIntentionEventSchema.parse(JSON.parse(line)));
}

function parseIntention(text: string): MemoryIntention {
  if (!text.startsWith("---\n")) throw new Error("Intention is missing frontmatter.");
  const end = text.indexOf("\n---\n", 4);
  if (end === -1) throw new Error("Intention frontmatter is not closed.");
  const metadata: unknown = parse(text.slice(4, end));
  const fields = intentionFieldsSchema.omit({ body: true }).parse(metadata);
  return memoryIntentionSchema.parse({ ...fields, body: text.slice(end + 5).trim() });
}

export async function listMemoryIntentions(options: ListMemoryIntentionsOptions = {}): Promise<ListedMemoryIntention[]> {
  if (!await assertStore(options)) return [];
  const dir = storePath(options);
  const states = new Map<string, MemoryIntentionEvent["event"]>();
  for (const entry of await readEvents(dir)) {
    if (!states.has(entry.id)) states.set(entry.id, entry.event);
  }
  const now = (options.now ?? new Date()).getTime();
  const intentions = await Promise.all((await listMemoryNotes(dir, { onSymlink: "throw" })).map(async (path): Promise<ListedMemoryIntention> => {
    const intention = parseIntention(await readFile(path, "utf8"));
    if (path !== join(dir, `${intention.id}.md`)) throw new Error(`Intention id does not match its path: ${path}`);
    const state = states.get(intention.id) ?? (Date.parse(intention.expires) <= now ? "expired" : "live");
    return { ...intention, state };
  }));
  return options.all ? intentions : intentions.filter((intention) => intention.state === "live");
}

async function writeViaTemp(temp: string, text: string, commit: (temp: string) => Promise<void>): Promise<void> {
  try {
    await writeFile(temp, text, { flag: "wx" });
    await commit(temp);
  } finally {
    await unlink(temp).catch((error: unknown) => { if (!isEnoent(error)) throw error; });
  }
}

async function refreshLive(options: MemoryIntentionOptions, intentions: readonly MemoryIntention[]): Promise<void> {
  const live: LiveMemoryIntention[] = intentions.map((intention) => ({
    id: intention.id,
    triggers: intention.triggers.map(memoryTerms),
    project: intention.project,
    global: intention.global,
    expires: intention.expires,
    origin: intention.origin,
  }));
  const dir = storePath(options);
  const temp = join(dir, `.live-${randomUUID()}.tmp`);
  await writeViaTemp(temp, JSON.stringify(live) + "\n", (path) => rename(path, join(dir, "live.json")));
}

async function mutateStore<T>(options: MemoryIntentionOptions, work: () => Promise<T>): Promise<T> {
  const paths = createPaths(options);
  await assertStore(options);
  await mkdir(paths.memory(), { recursive: true });
  await mkdir(storePath(options), { recursive: true });
  const lock = join(storePath(options), ".mutation-lock");
  const deadline = Date.now() + 5000;
  for (;;) {
    try {
      await mkdir(lock);
      break;
    } catch (error) {
      if (!(error instanceof Error && "code" in error && error.code === "EEXIST")) throw error;
      if (Date.now() >= deadline) throw new Error(`Intention store is busy: ${lock}. If a writer crashed, remove its abandoned lock before retrying.`, { cause: error });
      await Bun.sleep(10);
    }
  }
  try {
    return await work();
  } finally {
    await rmdir(lock);
  }
}

function resolveExpiry(origin: MemoryIntentionOrigin, now: Date, requested?: string): string {
  const defaultExpiry = new Date(now.getTime() + (origin === "assistant" ? 30 : 90) * DAY_MS);
  if (requested === undefined) return defaultExpiry.toISOString();
  if (!/^\d{4}-\d{2}-\d{2}$/.test(requested) || !Number.isFinite(Date.parse(requested)) || new Date(requested).toISOString().slice(0, 10) !== requested) {
    throw new Error("--expires must be a real YYYY-MM-DD date.");
  }
  const expires = new Date(requested).toISOString();
  if (Date.parse(expires) <= now.getTime()) throw new Error("--expires must be in the future.");
  if (origin === "assistant" && Date.parse(expires) > defaultExpiry.getTime()) throw new Error("Assistant intentions may only shorten their 30-day expiry.");
  return expires;
}

export async function writeMemoryIntention(options: WriteMemoryIntentionOptions): Promise<MemoryIntention> {
  if (options.actor !== "interactive") throw new Error(`Intention writes require an interactive actor; actor ${options.actor} is refused.`);
  const origin = originSchema.parse(options.origin);
  if (origin === "assistant" && options.global) throw new Error("Assistant intentions cannot be global; use --project.");
  const now = options.now ?? new Date();
  const expires = resolveExpiry(origin, now, options.expires);
  const intention = memoryIntentionSchema.parse({
    id: randomUUID(), triggers: options.triggers, body: options.body, origin,
    project: options.project ?? null, global: options.global ?? false,
    created: now.toISOString(), expires,
  });
  return mutateStore({ ...options, now }, async () => {
    const live = await listMemoryIntentions({ ...options, now });
    if (origin === "assistant" && live.filter((entry) => entry.origin === "assistant").length >= ASSISTANT_INTENTION_CAP) {
      throw new Error(`Assistant live-intention cap is ${ASSISTANT_INTENTION_CAP}; cancel one before writing another.`);
    }
    const { body, ...metadata } = intention;
    const dir = storePath(options);
    const temp = join(dir, `.${intention.id}.tmp`);
    const path = join(dir, `${intention.id}.md`);
    await writeViaTemp(temp, `---\n${stringify(metadata)}---\n\n${body}\n`, (source) => link(source, path));
    await refreshLive(options, [...live, intention]);
    await appendSomaMemoryEvent(createPaths(options).root(), {
      timestamp: now.toISOString(), substrate: "custom", kind: "memory.intention.write",
      summary: `Wrote intention ${intention.id}.`,
      artifactPaths: [path, join(dir, "live.json")],
      metadata: { intentionId: intention.id, origin },
    });
    return intention;
  });
}

export async function cancelMemoryIntention(options: CancelMemoryIntentionOptions): Promise<{ id: string; cancelled: boolean }> {
  const id = idSchema.parse(options.id);
  const now = options.now ?? new Date();
  const event = memoryIntentionEventSchema.parse({ id, event: "cancelled", at: now.toISOString(), sessionId: options.sessionId });
  if (!await assertStore(options)) throw new Error(`Unknown intention: ${id}`);
  return mutateStore({ ...options, now }, async () => {
    const intentions = await listMemoryIntentions({ ...options, now, all: true });
    const intention = intentions.find((entry) => entry.id === id);
    if (!intention) throw new Error(`Unknown intention: ${id}`);
    const cancelled = intention.state === "live";
    if (cancelled) await appendFile(join(storePath(options), "fired.jsonl"), JSON.stringify(event) + "\n", { flag: "a" });
    await refreshLive(options, intentions.filter((entry) => entry.state === "live" && entry.id !== id));
    if (cancelled) await appendSomaMemoryEvent(createPaths(options).root(), {
      timestamp: now.toISOString(), substrate: "custom", kind: "memory.intention.cancel",
      summary: `Cancelled intention ${id}.`,
      artifactPaths: [join(storePath(options), "fired.jsonl"), join(storePath(options), "live.json")],
      metadata: { intentionId: id, sessionId: options.sessionId },
    });
    return { id, cancelled };
  });
}
