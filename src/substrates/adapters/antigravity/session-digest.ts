import { join } from "node:path";
import { digestText, registerSessionDigest, type DigestBuilder } from "../shared/session-digest";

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

function newDigest(): DigestBuilder {
  const state = newDigestState();
  return {
    addLine: (raw) => {
      collectDigestEntry(parseTranscriptLine(raw), state);
    },
    render: () => renderDigestBody(state),
  };
}

export function extractAntigravityDigestBodyFromTranscript(transcript: string): string | undefined {
  return digestText(transcript, newDigest());
}

export const writeAntigravitySessionDigestFromTranscript = registerSessionDigest({
  substrate: "antigravity",
  label: "Antigravity",
  provenance: "tool:antigravity-session-end",
  transcriptRoot: (homeDir) => join(homeDir, ".gemini", "antigravity-cli", "brain"),
  allowsFolders: () => true,
  missingTranscript: "refused",
  newDigest,
});
