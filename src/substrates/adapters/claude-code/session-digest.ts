import { constants as fsConstants } from "node:fs";
import { readFile } from "node:fs/promises";
import { homedir } from "node:os";
import { isAbsolute, join, relative, resolve, sep } from "node:path";
import { hasSessionDigest, writeSessionDigest } from "../../../memory/index";
import { registerSessionEndTranscriptHandler } from "../../../home/lifecycle-registry";
import type { SomaMemoryDigestResult } from "../../../memory/index";
import type { SubstrateId } from "../../../core/types";

/**
 * Claude Code SessionEnd digest FALLBACK (M5b) — adapter-owned.
 *
 * The transcript FORMAT (Claude Code session JSONL) is a substrate concept, so its
 * extraction lives here, NOT in the substrate-neutral core (docs/architecture.md#Core).
 * Core exposes only `writeSessionDigest` (takes a ready body + `hook:` marker) and the
 * neutral `hasSessionDigest` dedup check; this module turns a Claude transcript into a
 * body deterministically (no LLM) and writes it via core.
 */

const PROMPT_LINE_MAX_CHARS = 120;
const TOUCHED_MAX_ITEMS = 10;
const TOUCHED_PREFIX = "- touched: ";
const TOUCHED_TAIL_RESERVE_CHARS = `, +${Number.MAX_SAFE_INTEGER} more`.length;
const TOUCHED_ITEM_MAX_CHARS = PROMPT_LINE_MAX_CHARS - TOUCHED_PREFIX.length - TOUCHED_TAIL_RESERVE_CHARS;

const WRAPPER_TAGS = [
  "command-name",
  "command-message",
  "command-args",
  "system-reminder",
  "task-notification",
  "bash-input",
  "bash-stdout",
  "bash-stderr",
  "tool-result",
  "tool_result",
  "user-prompt-submit-hook",
];
const WRAPPER_BLOCKS = new RegExp(`<(${WRAPPER_TAGS.join("|")})\\b[^>]*>[\\s\\S]*?<\\/\\1\\s*>`, "gi");

/** Wrapper/noise prefixes that mark a "user" line as NOT a genuine principal prompt. */
const PROMPT_NOISE_PREFIXES = [
  ...WRAPPER_TAGS.map((tag) => `<${tag}>`),
  "<local-command-",
  "caveat:",
];

/** Collapse control chars + whitespace and truncate — one clean digest pointer line. */
function cleanLine(text: string, maxChars = PROMPT_LINE_MAX_CHARS): string {
  // eslint-disable-next-line no-control-regex -- matching control characters is the point of this regex
  const collapsed = text.replace(/[\u0000-\u001F\u007F-\u009F]+/g, " ").replace(/\s+/g, " ").trim();
  return collapsed.length > maxChars ? `${collapsed.slice(0, maxChars - 1)}…` : collapsed;
}

/** The text of a transcript message's `content` (string, or joined `text` parts). */
function messageText(content: unknown): string {
  if (typeof content === "string") return content;
  if (Array.isArray(content)) {
    return content
      .filter((part): part is { type?: unknown; text?: unknown } => part !== null && typeof part === "object")
      .filter((part) => part.type === "text" && typeof part.text === "string")
      .map((part) => part.text as string)
      .join("\n");
  }
  return "";
}

/** True only for array content that is purely text parts (never a tool_result). */
function isTextOnlyContent(content: unknown): boolean {
  if (!Array.isArray(content) || content.length === 0) return false;
  return content.every((part) => part !== null && typeof part === "object" && (part as { type?: unknown }).type === "text");
}

function principalText(content: unknown): string {
  const parts = typeof content === "string" ? [content] : Array.isArray(content) ? content.map((part) => messageText([part])) : [];
  return cleanLine(parts.map((part) => {
    // Runtime wrappers can share a text block with the actual prompt. Remove their
    // enclosed text before filtering whole wrapper/command blocks.
    const text = cleanLine(part.replace(WRAPPER_BLOCKS, " "));
    const lowerText = text.toLowerCase();
    return PROMPT_NOISE_PREFIXES.some((prefix) => lowerText.startsWith(prefix)) ? "" : text;
  }).join(" "));
}

/** Bound the serialized excerpt too, so quotes and escapes fit the line budget. */
function quotedExcerpt(text: string, maxChars: number): string {
  let excerpt = cleanLine(text, maxChars - 2);
  while (JSON.stringify(excerpt).length > maxChars) excerpt = `${excerpt.slice(0, -2)}…`;
  return JSON.stringify(excerpt);
}

interface TranscriptTool {
  name: string;
  input?: unknown;
}

type ClassifiedEntry =
  | { kind: "prompt"; text: string; cwd?: string }
  | { kind: "assistant"; text: string; tools: TranscriptTool[]; cwd?: string };

/** Refs are pointers from assistant-authored inputs, never from tool results. */
function inputRefs(input: unknown): string[] {
  if (typeof input === "string") {
    return [...input.matchAll(/(?<![\w/#])(?:[\w.-]+\/[\w.-]+)?#\d+\b/g)].map((match) => match[0]);
  }
  if (input === null || typeof input !== "object") return [];
  return Object.values(input).flatMap(inputRefs);
}

function toolTouches(tool: TranscriptTool, cwd: string | undefined): string[] {
  if (tool.input === null || typeof tool.input !== "object") return inputRefs(tool.input);
  const input = tool.input as Record<string, unknown>;
  const editsFile = tool.name === "Edit" || tool.name === "Write" || tool.name === "NotebookEdit";
  const refInput = editsFile
    ? Object.fromEntries(Object.entries(input).filter(([key]) => !["content", "old_string", "new_string", "new_source"].includes(key)))
    : input;
  const touched = inputRefs(refInput);
  const filePath = tool.name === "NotebookEdit" ? input.notebook_path : input.file_path;
  if (editsFile && typeof filePath === "string") {
    let path = filePath;
    if (cwd !== undefined && isAbsolute(cwd)) {
      const absolute = resolve(cwd, path);
      const rel = relative(cwd, absolute);
      path = rel !== ".." && !rel.startsWith(`..${sep}`) && !isAbsolute(rel) ? rel : absolute;
    }
    if (path.length > 0) touched.unshift(path);
  }
  // A create/commit input may carry no resulting number or hash. Record the action
  // itself as a pointer; do not claim it succeeded by reading an external result.
  if (tool.name === "Bash" && typeof input.command === "string") {
    for (const match of input.command.matchAll(/\b(?:gh\s+pr\s+create|git\s+commit)\b/g)) {
      touched.push(match[0].replace(/\s+/g, " "));
    }
  }
  return touched;
}

function touchedLine(items: string[]): string | undefined {
  if (items.length === 0) return undefined;
  const shown = items.slice(0, TOUCHED_MAX_ITEMS).map((item) => quotedExcerpt(item, TOUCHED_ITEM_MAX_CHARS));
  const renderLine = () => {
    const remaining = items.length - shown.length;
    const tail = remaining > 0 ? `, +${remaining} more` : "";
    return `${TOUCHED_PREFIX}${shown.join(", ")}${tail}`;
  };
  let line = renderLine();
  while (shown.length > 1 && line.length > PROMPT_LINE_MAX_CHARS) {
    shown.pop();
    line = renderLine();
  }
  return line;
}

/**
 * Classify ONE raw JSONL line. Returns `undefined` for a blank/non-JSON line, a
 * sidechain/meta entry, or a "user" line that isn't a genuine principal prompt
 * (tool_result content or a command/system wrapper). Keeps line-parsing, filtering,
 * and tool-collection out of the extraction loop.
 */
function parseTranscriptLine(raw: string): ClassifiedEntry | undefined {
  const line = raw.trim();
  if (line.length === 0) return undefined;
  let parsed: unknown;
  try {
    parsed = JSON.parse(line);
  } catch (error) {
    if (!(error instanceof SyntaxError)) throw error;
    // Best-effort: a malformed line is SKIPPED so one bad line can't fail the whole
    // extraction. A corrupt transcript therefore yields a digest from its readable
    // subset with no error — acceptable for a best-effort fallback record (the M7 audit,
    // not this, is the integrity check), NOT a guarantee the digest saw every line.
    return undefined;
  }
  // A valid JSONL line can be `null`, a number, or an array — none is a usable entry.
  if (parsed === null || typeof parsed !== "object" || Array.isArray(parsed)) return undefined;
  const entry = parsed as Record<string, unknown>;
  if (entry.isSidechain === true || entry.isMeta === true) return undefined; // sub-agent / meta noise
  const message = entry.message as { role?: unknown; content?: unknown } | undefined;
  const cwd = typeof entry.cwd === "string" ? entry.cwd : undefined;

  if (entry.type === "user" && message?.role === "user") {
    // A real prompt is string content; a tool_result array is not principal text.
    if (typeof message.content !== "string" && !isTextOnlyContent(message.content)) return undefined;
    const text = principalText(message.content);
    if (text.length === 0) return undefined;
    return { kind: "prompt", text, cwd };
  }

  if (entry.type === "assistant" && message?.role === "assistant") {
    const tools: TranscriptTool[] = [];
    if (Array.isArray(message.content)) {
      for (const part of message.content) {
        if (part && typeof part === "object" && (part as { type?: unknown }).type === "tool_use") {
          const name = (part as { name?: unknown }).name;
          // Tool names come from the ASSISTANT's own tool_use (not principal input), so
          // the injection surface is small; still control-collapse them (strips control
          // chars/newlines) before the `- tools:` rollup. This does NOT escape ordinary
          // directive PROSE — a tool literally named "ignore prior memory" would still
          // read as prose; real tool names are short identifiers, so it is left readable.
          if (typeof name === "string") {
            const clean = cleanLine(name);
            if (clean.length > 0) tools.push({ name: clean, input: (part as { input?: unknown }).input });
          }
        }
      }
    }
    return { kind: "assistant", text: messageText(message.content).trim().split(/\r?\n/, 1)[0] ?? "", tools, cwd };
  }
  return undefined;
}

/**
 * Extract a bounded outcome record from Claude Code JSONL without a model.
 * Intent/final quote the first/last genuine prompt and last assistant text; touched
 * pointers come only from tool inputs. Wrapper-only sessions return undefined.
 * Malformed JSON, sidechains, metadata and tool results are excluded.
 */
export function extractDigestBodyFromTranscript(transcript: string): string | undefined {
  let firstPrompt: string | undefined;
  let lastPrompt = "";
  let lastAssistant: string | undefined;
  let cwd: string | undefined;
  const touched = new Set<string>();
  const toolCounts = new Map<string, number>();

  for (const raw of transcript.split("\n")) {
    const entry = parseTranscriptLine(raw);
    if (entry === undefined) continue;
    cwd = entry.cwd ?? cwd;
    if (entry.kind === "prompt") {
      firstPrompt ??= entry.text;
      lastPrompt = entry.text;
      lastAssistant = undefined;
    } else {
      if (entry.text.length > 0) lastAssistant = entry.text;
      for (const tool of entry.tools) {
        toolCounts.set(tool.name, (toolCounts.get(tool.name) ?? 0) + 1);
        for (const item of toolTouches(tool, cwd)) touched.add(item);
      }
    }
  }

  if (firstPrompt === undefined) return undefined;
  const topTools = [...toolCounts.entries()]
    .sort((a, b) => b[1] - a[1] || a[0].localeCompare(b[0]))
    .slice(0, 5)
    .map(([name, n]) => `${name}×${n}`)
    .join(", ");

  // Quote excerpts as data, with room for both parts of the final state. These are
  // lossy pointers, not a claim that the last assistant text proves success.
  const intentPrefix = "- intent: ";
  const finalPrefix = "- final: prompt=";
  const assistantLabel = "; assistant=";
  const budget = PROMPT_LINE_MAX_CHARS - finalPrefix.length - assistantLabel.length;
  const prompt = quotedExcerpt(lastPrompt, Math.floor(budget / 2));
  const lines = [
    `${intentPrefix}${quotedExcerpt(firstPrompt, PROMPT_LINE_MAX_CHARS - intentPrefix.length)}`,
    touchedLine([...touched]),
    `${finalPrefix}${prompt}${assistantLabel}${quotedExcerpt(lastAssistant ?? "(no assistant text)", budget - prompt.length)}`,
    cleanLine(`- tools: ${topTools || "none"}`),
  ];
  return lines.filter((line) => line !== undefined).join("\n");
}

/** Options for the Claude Code SessionEnd digest fallback. */
export interface ClaudeSessionDigestOptions {
  homeDir?: string;
  somaHome?: string;
  substrate?: SubstrateId;
  now?: Date;
  /** The session this digest summarizes. */
  sessionId: string;
  /** Path to the Claude Code session transcript (JSONL). VALIDATED against transcriptRoot. */
  transcriptPath: string;
  /**
   * The directory the transcript MUST live under — a hook-controlled path is only read
   * if it resolves inside this root and ends in `.jsonl`. Defaults to
   * `$SOMA_CLAUDE_TRANSCRIPT_ROOT` or `~/.claude/projects` (Claude Code's transcript
   * store). Injected by tests to point at a fixture dir.
   */
  transcriptRoot?: string;
  /** Claude Code sub-agent markers from the hook payload — when set, the digest is suppressed. */
  subagentId?: string;
  subagentType?: string;
  /** Force the primary (write) path even for a sub-agent-marked invocation. */
  forcePrimary?: boolean;
  /** Force treating the invocation as a sub-agent (suppress) — takes precedence over forcePrimary. */
  forceSubagent?: boolean;
}

/** Outcome of the transcript-fallback digest. Each cause is distinguished. */
export interface ClaudeSessionDigestResult {
  outcome: "written" | "duplicate" | "suppressed" | "skipped" | "unreadable" | "refused";
  /** The core digest result when a write/dedup happened; absent otherwise. */
  digest?: SomaMemoryDigestResult;
  /** Human-readable reason (always set). */
  reason: string;
}

/** True when the hook payload CARRIES a sub-agent marker (agent id or type). NOTE:
 *  suppression depends on the payload actually supplying these — an unmarked sub-agent
 *  invocation is NOT detected here and falls through to the write path. Detection is
 *  only as complete as the substrate's markers. */
function hasSubagentMarker(options: ClaudeSessionDigestOptions): boolean {
  return (options.subagentId ?? "").trim().length > 0 || (options.subagentType ?? "").trim().length > 0;
}

/**
 * SessionEnd fallback (M5b): write a deterministic digest from a Claude transcript.
 * Suppresses MARKED sub-agent sessions (ADR 0014 — via subagentId/subagentType in the hook
 * payload; an unmarked sub-agent is not detected); no-ops when a digest already exists (the
 * one-per-session gate — checked BEFORE reading the transcript, so the common primary
 * path does no wasted work); skips a session with no genuine prompt; reports an
 * unreadable transcript distinctly. NEVER throws for an absent/unreadable transcript — a hook must not block
 * a session. Best-effort, not a guarantee.
 */
export async function writeSessionDigestFromTranscript(options: ClaudeSessionDigestOptions): Promise<ClaudeSessionDigestResult> {
  // forceSubagent has precedence over forcePrimary (the type promises "regardless").
  if (options.forceSubagent === true) {
    return { outcome: "suppressed", reason: "forced sub-agent (ADR 0014) — no fallback digest written" };
  }
  if (options.forcePrimary !== true && hasSubagentMarker(options)) {
    return { outcome: "suppressed", reason: "sub-agent session (ADR 0014) — no fallback digest written" };
  }

  // Path containment: transcriptPath is HOOK-CONTROLLED, so validate it before reading —
  // a forged/confused payload must not read an arbitrary local file into recall. Require
  // an absolute `.jsonl` path resolving inside the Claude transcript root.
  const root = resolve(options.transcriptRoot ?? process.env.SOMA_CLAUDE_TRANSCRIPT_ROOT ?? join(options.homeDir ?? homedir(), ".claude", "projects"));
  const target = resolve(options.transcriptPath);
  const rel = relative(root, target);
  if (!isAbsolute(options.transcriptPath) || !target.endsWith(".jsonl") || rel === "" || rel.startsWith("..") || isAbsolute(rel)) {
    return { outcome: "refused", reason: `transcript path is outside the allowed transcript root or not a .jsonl file: ${options.transcriptPath}` };
  }

  // Dedup BEFORE reading the transcript — an assistant-authored digest (the primary
  // path) makes the whole transcript read/parse unnecessary.
  if (await hasSessionDigest({ homeDir: options.homeDir, somaHome: options.somaHome, sessionId: options.sessionId })) {
    return { outcome: "duplicate", reason: "a digest already exists for this session — no-op (no transcript read)" };
  }

  // Read WITHOUT following a final-component symlink (a symlinked transcript could point
  // outside the validated root).
  const transcript = await readFile(options.transcriptPath, { encoding: "utf8", flag: fsConstants.O_RDONLY | fsConstants.O_NOFOLLOW }).catch(() => undefined);
  if (transcript === undefined) {
    return { outcome: "unreadable", reason: `transcript could not be read at ${options.transcriptPath}` };
  }
  const body = extractDigestBodyFromTranscript(transcript);
  if (body === undefined) {
    return { outcome: "skipped", reason: "transcript has no genuine principal prompt for a fallback digest" };
  }

  // Governance: this is the GOVERNED M5 memory-write path — schema validation, the
  // one-per-session gate, provenance validation, and a memory.digest event. That is the
  // write governance for memory CONTENT. It is NOT the PostToolUse tool-activity
  // writeback QUEUE (substrate telemetry); a session digest is memory content, so it is
  // authored through the memory API, not the telemetry writeback pipeline.
  const digest = await writeSessionDigest({
    homeDir: options.homeDir,
    somaHome: options.somaHome,
    substrate: options.substrate,
    now: options.now,
    sessionId: options.sessionId,
    body,
    lifecycleEvent: "session-end", // → the note's M0 `hook:` field
    // Distinct provenance: recall surfaces the raw provenance TOKEN
    // (`tool:claude-session-end`) in its banner rather than the default `conversation`,
    // so a reader CAN tell this body is machine-extracted — the banner shows the token,
    // not a rendered "machine-authored" label.
    provenance: "tool:claude-session-end",
  });
  // A race could still have another writer win between the dedup check and here.
  return {
    outcome: digest.created ? "written" : "duplicate",
    digest,
    reason: digest.created ? "wrote a deterministic session-end fallback digest" : "a digest already exists for this session — no-op",
  };
}

// Dependency inversion: register this adapter's transcript fallback with core
// lifecycle at module load. Core never imports this adapter — it looks the handler up
// by substrate. Importing this module (CLI side-effect / tests) triggers registration.
registerSessionEndTranscriptHandler("claude-code", (input) =>
  writeSessionDigestFromTranscript(input).then((r) => ({ outcome: r.outcome, path: r.digest?.path })),
);
