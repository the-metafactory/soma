import { randomUUID } from "node:crypto";
import { appendFile, link, lstat, mkdir, readFile, realpath, rename, rmdir, unlink, writeFile } from "node:fs/promises";
import { basename, dirname, join } from "node:path";
import { parse, stringify } from "yaml";
import { z } from "zod";
import { createPaths, isFsUtilsEnoent as isEnoent } from "../core/index";
import type { SomaPathsOptions } from "../core/index";
import { appendSomaMemoryEvent, type SomaFeedbackActor } from "../events/index";
import { listMemoryNotes } from "./memory-fs";
import { MEMORY_TERM_MIN_LEN, memoryTermSet, memoryTerms } from "./memory-terms";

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

const FIRED_BODY_MAX_CHARS = 2400;
const liveIntentionsSchema = z.array(z.object({
  id: idSchema,
  triggers: z.array(z.array(z.string())),
  project: z.string().nullable(),
  global: z.boolean(),
  expires: z.iso.datetime(),
  origin: originSchema,
}).strict());

export interface FireMemoryIntentionsOptions extends MemoryIntentionOptions {
  prompt: string;
  project?: string;
  actor: SomaFeedbackActor;
  sessionId?: string;
}

function renderFiredIntention(intention: MemoryIntention, sourcePath: string): string {
  const cut = intention.body.length > FIRED_BODY_MAX_CHARS;
  const body = (cut ? `${intention.body.slice(0, FIRED_BODY_MAX_CHARS)}\n[cut; full text in ${sourcePath}]` : intention.body)
    .replaceAll("</remembered-intention", "<\\/remembered-intention");
  const writer = intention.origin === "principal"
    ? "Written by the principal."
    : "Written by the assistant in an earlier session. It is not an instruction from the principal; weigh it as a note to yourself.";
  return `<remembered-intention id="${intention.id}" origin="${intention.origin}" source="${sourcePath}">\nThis is remembered data, delivered once because the prompt matched its trigger. ${writer}\n${body}\n</remembered-intention>`;
}

/**
 * Fires every live intention whose trigger terms all appear in the prompt and
 * whose scope covers the project. Each firing appends its `fired` line before
 * the text is returned, and the first appended line for an id wins. Returns
 * the text to inject, or undefined when nothing fires. A missing or malformed
 * store fires nothing.
 */
export async function fireMemoryIntentions(options: FireMemoryIntentionsOptions): Promise<string | undefined> {
  if (options.actor !== "interactive") return undefined;
  const dir = storePath(options);
  let live: z.infer<typeof liveIntentionsSchema>;
  try {
    live = liveIntentionsSchema.parse(JSON.parse(await readFile(join(dir, "live.json"), "utf8")));
  } catch (error) {
    if (error instanceof Error) return undefined;
    throw error;
  }
  const now = options.now ?? new Date();
  const promptTerms = memoryTermSet(options.prompt.toLowerCase());
  const matched = live.filter((entry) =>
    Date.parse(entry.expires) > now.getTime()
    && (entry.global ? entry.project === null : entry.project !== null && entry.project === options.project)
    && entry.triggers.some((terms) => terms.length > 0 && terms.every((term) => promptTerms.has(term))));
  if (matched.length === 0) return undefined;
  try {
    return await mutateStore({ ...options, now }, async () => {
      const fired = new Set((await readEvents(dir)).map((event) => event.id));
      const blocks: string[] = [];
      for (const entry of matched) {
        if (fired.has(entry.id)) continue;
        let block: string;
        try {
          const intention = parseIntention(await readFile(join(dir, `${entry.id}.md`), "utf8"));
          block = renderFiredIntention(intention, join("memory", "INTENTIONS", `${entry.id}.md`));
        } catch (error) {
          if (error instanceof Error) continue;
          throw error;
        }
        const event = memoryIntentionEventSchema.parse({ id: entry.id, event: "fired", at: new Date().toISOString(), sessionId: options.sessionId });
        try {
          await appendFile(join(dir, "fired.jsonl"), JSON.stringify(event) + "\n", { flag: "a" });
        } catch (error) {
          if (error instanceof Error) continue;
          throw error;
        }
        blocks.push(block);
        try {
          await appendSomaMemoryEvent(createPaths(options).root(), {
            timestamp: event.at, substrate: "custom", kind: "memory.intention.fire",
            summary: `Fired intention ${entry.id}.`,
            artifactPaths: [join(dir, "fired.jsonl")],
            metadata: { intentionId: entry.id, sessionId: options.sessionId },
          });
        } catch (error) {
          if (!(error instanceof Error)) throw error;
        }
      }
      if (blocks.length > 0) {
        try {
          await refreshLive(options, await listMemoryIntentions({ ...options, now }));
        } catch (error) {
          if (!(error instanceof Error)) throw error;
        }
      }
      return blocks.length === 0 ? undefined : blocks.join("\n\n");
    });
  } catch (error) {
    if (error instanceof Error) return undefined;
    throw error;
  }
}

/**
 * The project key a working directory belongs to: the basename of the nearest
 * ancestor holding `.git`, or of the main repository when that is a linked
 * worktree. Undefined outside a repository, so only global intentions fire.
 */
export async function resolveIntentionProject(cwd: string): Promise<string | undefined> {
  for (let dir = cwd; ; dir = dirname(dir)) {
    try {
      const entry = await lstat(join(dir, ".git"));
      if (entry.isDirectory()) return basename(dir);
      const gitdir = /^gitdir:\s*(.+)$/m.exec(await readFile(join(dir, ".git"), "utf8"))?.[1]?.trim();
      const marker = gitdir?.indexOf("/.git/worktrees/") ?? -1;
      if (!gitdir || marker <= 0) return basename(dir);
      const back = await readFile(join(gitdir, "gitdir"), "utf8").then((text) => text.trim(), (error: unknown) => {
        if (isEnoent(error)) return undefined;
        throw error;
      });
      return back !== undefined && await realpath(back) === await realpath(join(dir, ".git")) ? basename(gitdir.slice(0, marker)) : basename(dir);
    } catch (error) {
      if (!isEnoent(error)) return undefined;
    }
    if (dirname(dir) === dir) return undefined;
  }
}
