import { constants as fsConstants, createReadStream } from "node:fs";
import { lstat, open, realpath } from "node:fs/promises";
import { homedir } from "node:os";
import { isAbsolute, join, relative, resolve } from "node:path";
import { createInterface } from "node:readline";
import { isFsUtilsEnoent as isEnoent } from "../../../core/index";
import type { SubstrateId } from "../../../core/types";
import { registerSessionEndTranscriptHandler, type SessionEndDigestOutcome } from "../../../home/lifecycle-registry";
import { hasSessionDigest, writeSessionDigest } from "../../../memory/memory-episodic";
import type { SomaMemoryDigestResult } from "../../../memory/types";

const FALLBACK_MIN_PROMPTS = 6;
const FALLBACK_MAX_PROMPT_LINES = 13;
const FALLBACK_HEAD_PROMPTS = Math.ceil((FALLBACK_MAX_PROMPT_LINES - 1) / 2);
const FALLBACK_TAIL_PROMPTS = FALLBACK_MAX_PROMPT_LINES - FALLBACK_HEAD_PROMPTS;
const FALLBACK_TAIL_WITH_ELISION = FALLBACK_MAX_PROMPT_LINES - 1 - FALLBACK_HEAD_PROMPTS;
const PROMPT_LINE_MAX_CHARS = 120;

const PROMPT_NOISE_PREFIXES = [
  "<command-name>",
  "<command-message>",
  "<local-command-",
  "<system-reminder>",
  "<user-prompt-submit-hook>",
  "caveat:",
];

function cleanLine(text: string): string {
  // eslint-disable-next-line no-control-regex -- matching control characters is the point of this regex
  const collapsed = text.replace(/[\u0000-\u001F\u007F-\u009F]+/g, " ").replace(/\s+/g, " ").trim();
  return collapsed.length > PROMPT_LINE_MAX_CHARS ? `${collapsed.slice(0, PROMPT_LINE_MAX_CHARS - 1)}...` : collapsed;
}

function objectValue(value: unknown): Record<string, unknown> | undefined {
  return value !== null && typeof value === "object" && !Array.isArray(value) ? (value as Record<string, unknown>) : undefined;
}

function messageText(content: unknown): string {
  if (typeof content === "string") return content;
  if (!Array.isArray(content)) return "";
  return content
    .map((part) => {
      const object = objectValue(part);
      if (object?.type === "text" && typeof object.text === "string") return object.text;
      if (object?.type === "input_text" && typeof object.text === "string") return object.text;
      if (typeof object?.content === "string") return object.content;
      return "";
    })
    .filter((text) => text.length > 0)
    .join(" ");
}

function isTextOnlyContent(content: unknown): boolean {
  if (!Array.isArray(content) || content.length === 0) return false;
  return content.every((part) => {
    const object = objectValue(part);
    return object?.type === "text" || object?.type === "input_text";
  });
}

type ClassifiedEntry = { kind: "prompt"; text: string } | { kind: "assistant"; tools: string[] };

interface DigestState {
  promptCount: number;
  promptHead: string[];
  promptTail: string[];
  toolCounts: Map<string, number>;
  assistantTurns: number;
}

function collectToolCallsArray(value: unknown, out: string[]): void {
  if (!Array.isArray(value)) return;
  for (const item of value) {
    const object = objectValue(item);
    if (object === undefined) continue;
    const name = object.name ?? object.tool_name ?? object.function_name;
    if (typeof name === "string") {
      const clean = cleanLine(name);
      if (clean.length > 0) out.push(clean);
    }
  }
}

function collectToolNamesFromContent(value: unknown, out: string[]): void {
  if (Array.isArray(value)) {
    for (const item of value) collectToolNamesFromContent(item, out);
    return;
  }
  const object = objectValue(value);
  if (object === undefined) return;
  if (object.type === "tool_use" || object.type === "function_call" || object.type === "tool_call") {
    const name = object.name ?? object.tool_name ?? object.function_name;
    if (typeof name === "string") {
      const clean = cleanLine(name);
      if (clean.length > 0) out.push(clean);
    }
  }
  collectToolNamesFromContent(object.content, out);
  collectToolCallsArray(object.tool_calls ?? object.toolCalls, out);
}

function isPrincipalPromptEntry(entry: Record<string, unknown>, message: Record<string, unknown> | undefined): boolean {
  if (entry.source === "SYSTEM" || entry.type === "SYSTEM_MESSAGE") return false;
  return entry.source === "USER" || entry.type === "USER_INPUT" || message?.role === "user" || entry.role === "user";
}

function isAssistantEntry(entry: Record<string, unknown>, message: Record<string, unknown> | undefined): boolean {
  return (
    entry.source === "MODEL" ||
    entry.type === "PLANNER_RESPONSE" ||
    message?.role === "assistant" ||
    entry.role === "assistant"
  );
}

function parseTranscriptLine(raw: string): ClassifiedEntry | undefined {
  const line = raw.trim();
  if (line.length === 0) return undefined;
  let parsed: unknown;
  try {
    parsed = JSON.parse(line);
  } catch (error) {
    if (error instanceof SyntaxError) return undefined;
    throw error;
  }
  const entry = objectValue(parsed);
  if (entry === undefined || entry.isSidechain === true || entry.isMeta === true) return undefined;
  const message = objectValue(entry.message);

  if (isPrincipalPromptEntry(entry, message)) {
    const content = message?.content ?? entry.content ?? entry.text;
    if (typeof content !== "string" && !isTextOnlyContent(content)) return undefined;
    const text = cleanLine(messageText(content));
    if (text.length === 0) return undefined;
    const lower = text.toLowerCase();
    if (PROMPT_NOISE_PREFIXES.some((prefix) => lower.startsWith(prefix))) return undefined;
    return { kind: "prompt", text };
  }

  if (isAssistantEntry(entry, message)) {
    const tools: string[] = [];
    collectToolNamesFromContent(message?.content ?? entry.content, tools);
    collectToolCallsArray(entry.tool_calls ?? entry.toolCalls, tools);
    return { kind: "assistant", tools };
  }

  return undefined;
}

function newDigestState(): DigestState {
  return { promptCount: 0, promptHead: [], promptTail: [], toolCounts: new Map<string, number>(), assistantTurns: 0 };
}

function sampledPrompts(input: DigestState): string[] {
  if (input.promptCount <= FALLBACK_MAX_PROMPT_LINES) return [...input.promptHead, ...input.promptTail];
  const tail = input.promptTail.slice(-FALLBACK_TAIL_WITH_ELISION);
  const omitted = input.promptCount - input.promptHead.length - tail.length;
  return [...input.promptHead, `... (${omitted} more prompts) ...`, ...tail];
}

function renderDigestBody(input: DigestState): string | undefined {
  if (input.promptCount < FALLBACK_MIN_PROMPTS) return undefined;

  const shown = sampledPrompts(input);
  const totalTools = [...input.toolCounts.values()].reduce((sum, n) => sum + n, 0);
  const topTools = [...input.toolCounts.entries()]
    .sort((a, b) => b[1] - a[1] || a[0].localeCompare(b[0]))
    .slice(0, 5)
    .map(([name, n]) => `${name}x${n}`)
    .join(", ");

  return [
    `- session: ${input.promptCount} principal prompts, ${input.assistantTurns} assistant turns, ${totalTools} tool calls`,
    ...shown.map((prompt) => `- principal prompt: ${JSON.stringify(prompt)}`),
    `- tools: ${topTools.length > 0 ? topTools : "none"}`,
  ].join("\n");
}

function collectDigestEntry(entry: ClassifiedEntry | undefined, state: DigestState): void {
  if (entry === undefined) return;
  if (entry.kind === "prompt") {
    state.promptCount += 1;
    if (state.promptHead.length < FALLBACK_HEAD_PROMPTS) {
      state.promptHead.push(entry.text);
    } else {
      state.promptTail.push(entry.text);
      if (state.promptTail.length > FALLBACK_TAIL_PROMPTS) state.promptTail.shift();
    }
    return;
  }
  state.assistantTurns += 1;
  for (const name of entry.tools) state.toolCounts.set(name, (state.toolCounts.get(name) ?? 0) + 1);
}

export function extractAntigravityDigestBodyFromTranscript(transcript: string): string | undefined {
  const state = newDigestState();
  for (const raw of transcript.split("\n")) {
    collectDigestEntry(parseTranscriptLine(raw), state);
  }
  return renderDigestBody(state);
}

async function extractAntigravityDigestBodyFromTranscriptFile(transcriptPath: string): Promise<string | undefined> {
  const state = newDigestState();
  const handle = await open(transcriptPath, fsConstants.O_RDONLY | fsConstants.O_NOFOLLOW);
  try {
    const stream = createReadStream("", { fd: handle.fd, encoding: "utf8", autoClose: false });
    const lines = createInterface({ input: stream, crlfDelay: Infinity });
    for await (const raw of lines) {
      collectDigestEntry(parseTranscriptLine(raw), state);
    }
    return renderDigestBody(state);
  } finally {
    await handle.close();
  }
}

export interface AntigravitySessionDigestOptions {
  homeDir?: string;
  somaHome?: string;
  substrate?: SubstrateId;
  now?: Date;
  sessionId: string;
  transcriptPath: string;
  transcriptRoot?: string;
  subagentId?: string;
  subagentType?: string;
  forcePrimary?: boolean;
  forceSubagent?: boolean;
}

export interface AntigravitySessionDigestResult {
  outcome: SessionEndDigestOutcome;
  digest?: SomaMemoryDigestResult;
  reason: string;
}

function hasSubagentMarker(options: AntigravitySessionDigestOptions): boolean {
  return (options.subagentId ?? "").trim().length > 0 || (options.subagentType ?? "").trim().length > 0;
}

function isAbsentFsError(error: unknown): boolean {
  return isEnoent(error) || (error instanceof Error && "code" in error && error.code === "ENOTDIR");
}

async function realpathOrAbsent(path: string): Promise<string | undefined> {
  try {
    return await realpath(path);
  } catch (error) {
    if (isAbsentFsError(error)) return undefined;
    throw error;
  }
}

async function lstatOrAbsent(path: string) {
  try {
    return await lstat(path);
  } catch (error) {
    if (isAbsentFsError(error)) return undefined;
    throw error;
  }
}

async function isContainedRegularJsonl(options: AntigravitySessionDigestOptions): Promise<boolean> {
  if (!isAbsolute(options.transcriptPath) || !options.transcriptPath.endsWith(".jsonl")) return false;
  const root = resolve(options.transcriptRoot ?? join(options.homeDir ?? homedir(), ".gemini", "antigravity-cli", "brain"));
  const target = resolve(options.transcriptPath);
  const rel = relative(root, target);
  if (rel === "" || rel.startsWith("..") || isAbsolute(rel)) return false;

  const [rootReal, parentReal, targetStat] = await Promise.all([
    realpathOrAbsent(root),
    realpathOrAbsent(resolve(target, "..")),
    lstatOrAbsent(target),
  ]);
  if (rootReal === undefined || parentReal === undefined || targetStat === undefined || !targetStat.isFile() || targetStat.isSymbolicLink()) {
    return false;
  }
  const realRel = relative(rootReal, parentReal);
  return realRel === "" || (!realRel.startsWith("..") && !isAbsolute(realRel));
}

export async function writeAntigravitySessionDigestFromTranscript(
  options: AntigravitySessionDigestOptions,
): Promise<AntigravitySessionDigestResult> {
  if (options.forceSubagent === true) {
    return { outcome: "suppressed", reason: "forced Antigravity sub-agent — no fallback digest written" };
  }
  if (options.forcePrimary !== true && hasSubagentMarker(options)) {
    return { outcome: "suppressed", reason: "Antigravity sub-agent session — no fallback digest written" };
  }

  if (!(await isContainedRegularJsonl(options))) {
    return {
      outcome: "refused",
      reason: `transcript path is outside the allowed Antigravity transcript root or not a regular .jsonl file: ${options.transcriptPath}`,
    };
  }

  if (await hasSessionDigest({ homeDir: options.homeDir, somaHome: options.somaHome, sessionId: options.sessionId })) {
    return { outcome: "duplicate", reason: "a digest already exists for this session — no-op (no transcript read)" };
  }

  let body: string | undefined;
  try {
    body = await extractAntigravityDigestBodyFromTranscriptFile(options.transcriptPath);
  } catch (error) {
    const detail = error instanceof Error ? error.message : String(error);
    return { outcome: "unreadable", reason: `transcript could not be read at ${options.transcriptPath} (${detail})` };
  }
  if (body === undefined) {
    return { outcome: "skipped", reason: "transcript has too few principal prompts for a fallback digest" };
  }

  const digest = await writeSessionDigest({
    homeDir: options.homeDir,
    somaHome: options.somaHome,
    substrate: options.substrate ?? "antigravity",
    now: options.now,
    sessionId: options.sessionId,
    body,
    lifecycleEvent: "session-end",
    provenance: "tool:antigravity-session-end",
  });

  return {
    outcome: digest.created ? "written" : "duplicate",
    digest,
    reason: digest.created
      ? "wrote a deterministic Antigravity session-end fallback digest"
      : "a digest already exists for this session — no-op",
  };
}

registerSessionEndTranscriptHandler("antigravity", (input) =>
  writeAntigravitySessionDigestFromTranscript(input).then((result) => ({ outcome: result.outcome, path: result.digest?.path })),
);
