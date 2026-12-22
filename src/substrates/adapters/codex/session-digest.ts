import { join } from "node:path";
import { digestText, registerSessionDigest, type DigestBuilder } from "../shared/session-digest";

const FALLBACK_MIN_PROMPTS = 6;
const FALLBACK_MAX_PROMPT_LINES = 13;
const FALLBACK_HEAD_PROMPTS = Math.ceil((FALLBACK_MAX_PROMPT_LINES - 1) / 2);
const FALLBACK_TAIL_PROMPTS = FALLBACK_MAX_PROMPT_LINES - FALLBACK_HEAD_PROMPTS;
const FALLBACK_TAIL_WITH_ELISION = FALLBACK_MAX_PROMPT_LINES - 1 - FALLBACK_HEAD_PROMPTS;
const PROMPT_LINE_MAX_CHARS = 120;

/** Codex files a transcript under `sessions/YYYY/MM/DD/`. */
const DATED_FOLDERS = /^\d{4}\/\d{2}\/\d{2}$/;

const PROMPT_NOISE_PREFIXES = [
  "<command-name>",
  "<command-message>",
  "<local-command-",
  "<system-reminder>",
  "<user-prompt-submit-hook>",
  "caveat:",
  // The principal's answers, wrapped in JSON that repeats the assistant's questions.
  "<send_user_message_question_reply",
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

type ClassifiedEntry = { kind: "prompt"; text: string } | { kind: "assistant"; tools: string[] } | { kind: "tools"; tools: string[] };
interface DigestState {
  /** From the first `session_meta`: a sub-agent's file can repeat its parent's below its own. */
  session?: { principalThread?: string };
  promptCount: number;
  promptHead: string[];
  promptTail: string[];
  toolCounts: Map<string, number>;
  assistantTurns: number;
}

function roleOf(entry: Record<string, unknown>, message: Record<string, unknown> | undefined): string | undefined {
  const role = message?.role ?? entry.role ?? entry.type;
  return typeof role === "string" ? role : undefined;
}

function contentOf(entry: Record<string, unknown>, message: Record<string, unknown> | undefined): unknown {
  return message?.content ?? entry.content ?? entry.text;
}

function collectToolNames(value: unknown, out: string[]): void {
  if (Array.isArray(value)) {
    for (const item of value) collectToolNames(item, out);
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
  collectToolNames(object.content, out);
  collectToolNames(object.tool_calls, out);
}

function promptEntry(content: unknown): ClassifiedEntry | undefined {
  const text = cleanLine(messageText(content));
  if (text.length === 0) return undefined;
  const lower = text.toLowerCase();
  if (PROMPT_NOISE_PREFIXES.some((prefix) => lower.startsWith(prefix))) return undefined;
  return { kind: "prompt", text };
}

/** The thread whose user messages are the principal's; none for a sub-agent. */
function principalThread(meta: Record<string, unknown>): string | undefined {
  const isSubagent = objectValue(meta.source)?.subagent !== undefined;
  return !isSubagent && typeof meta.id === "string" ? meta.id : undefined;
}

/**
 * A rollout line, `{timestamp, type, payload}`. Codex records a message or a
 * call both as a `response_item` and as an `item_completed` event, so each is
 * read from one of the two: prompts from the events, because user-role response
 * items also carry injected context; the rest from the response items, because
 * one call can complete several items.
 */
function parseRolloutLine(type: unknown, payload: Record<string, unknown>, state: DigestState): ClassifiedEntry | undefined {
  if (type === "session_meta") {
    state.session ??= { principalThread: principalThread(payload) };
    return undefined;
  }
  if (type === "event_msg" && payload.type === "item_completed") {
    const item = objectValue(payload.item);
    const thread = state.session?.principalThread;
    // A `/review` prompt is a UserMessage too, on the review's own thread.
    if (item?.type !== "UserMessage" || thread === undefined || payload.thread_id !== thread) return undefined;
    return promptEntry(item.content);
  }
  if (type !== "response_item") return undefined;
  if (payload.type === "message" && payload.role === "assistant") return { kind: "assistant", tools: [] };
  if ((payload.type === "function_call" || payload.type === "custom_tool_call") && typeof payload.name === "string") {
    return { kind: "tools", tools: [cleanLine(payload.name)] };
  }
  return undefined;
}

function parseTranscriptLine(raw: string, state: DigestState): ClassifiedEntry | undefined {
  const line = raw.trim();
  if (line.length === 0) return undefined;
  let parsed: unknown;
  try {
    parsed = JSON.parse(line);
  } catch {
    return undefined;
  }
  const entry = objectValue(parsed);
  if (entry === undefined || entry.isSidechain === true || entry.isMeta === true) return undefined;
  const payload = objectValue(entry.payload);
  if (payload !== undefined) return parseRolloutLine(entry.type, payload, state);
  const message = objectValue(entry.message);
  const role = roleOf(entry, message);

  if (role === "user") {
    const content = contentOf(entry, message);
    if (typeof content !== "string" && !isTextOnlyContent(content)) return undefined;
    return promptEntry(content);
  }

  if (role === "assistant") {
    const tools: string[] = [];
    collectToolNames(contentOf(entry, message), tools);
    collectToolNames(entry.tool_calls, tools);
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
  if (entry.kind === "assistant") state.assistantTurns += 1;
  for (const name of entry.tools) state.toolCounts.set(name, (state.toolCounts.get(name) ?? 0) + 1);
}

function newDigest(): DigestBuilder {
  const state = newDigestState();
  return {
    addLine: (raw) => {
      collectDigestEntry(parseTranscriptLine(raw, state), state);
    },
    render: () => renderDigestBody(state),
  };
}

export function extractCodexDigestBodyFromTranscript(transcript: string): string | undefined {
  return digestText(transcript, newDigest());
}

export const writeCodexSessionDigestFromTranscript = registerSessionDigest({
  substrate: "codex",
  label: "Codex",
  provenance: "tool:codex-session-end",
  transcriptRoot: (homeDir) => join(homeDir, ".codex", "sessions"),
  allowsFolders: (folders) => folders.length === 0 || DATED_FOLDERS.test(folders.join("/")),
  missingTranscript: "refused",
  newDigest,
});
