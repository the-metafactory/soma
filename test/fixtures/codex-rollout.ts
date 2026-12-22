/**
 * Synthetic Codex rollouts in the shape Codex 0.166 to 0.179 writes: every line
 * is `{timestamp, type, payload}`. A message appears twice, as a `response_item`
 * (what the model sees, injected context included) and as an `item_completed`
 * event (what the thread shows).
 */
export type RolloutLine = Record<string, unknown>;

export const CODEX_THREAD = "00000000-0000-7000-8000-000000000001";
const TIMESTAMP = "2026-12-22T10:00:00.000Z";

function line(type: string, payload: object): RolloutLine {
  return { timestamp: TIMESTAMP, type, payload };
}

function item(threadId: string, value: object): RolloutLine {
  return line("event_msg", { type: "item_completed", thread_id: threadId, turn_id: "turn", item: value, started_at_ms: 1, completed_at_ms: 2 });
}

export function sessionMeta(source: unknown = "vscode", id = CODEX_THREAD): RolloutLine {
  return line("session_meta", { id, session_id: id, timestamp: TIMESTAMP, cwd: "/work/app", originator: "codex-tui", cli_version: "0.179.0", source });
}

/** User-role context the model sees. Codex injects some of it with no marker. */
export function modelInput(text: string): RolloutLine {
  return line("response_item", { type: "message", id: `msg-${text}`, role: "user", content: [{ type: "input_text", text }] });
}

export function userMessage(text: string, threadId = CODEX_THREAD): RolloutLine[] {
  return [
    modelInput(text),
    item(threadId, { type: "UserMessage", id: `user-${text}`, client_id: "client", content: [{ type: "text", text, text_elements: [] }] }),
  ];
}

export function assistantMessage(id: string): RolloutLine[] {
  return [
    item(CODEX_THREAD, { type: "AgentMessage", id, phase: "commentary", content: [{ type: "Text", text: "synthetic answer" }] }),
    line("response_item", { type: "message", id, role: "assistant", phase: "commentary", content: [{ type: "output_text", text: "synthetic answer" }] }),
  ];
}

/** One `exec` call; Codex reports each command it ran as an item of its own. */
export function execCall(id: string): RolloutLine[] {
  return [
    line("response_item", { type: "custom_tool_call", id: `ctc-${id}`, call_id: id, name: "exec", input: "synthetic", status: "completed" }),
    item(CODEX_THREAD, { type: "CommandExecution", id: `${id}-1`, command: ["true"], status: "completed" }),
    item(CODEX_THREAD, { type: "CommandExecution", id: `${id}-2`, command: ["true"], status: "completed" }),
    line("response_item", { type: "custom_tool_call_output", call_id: id, output: "synthetic" }),
  ];
}

/** A question to the principal: a function call that also shows as an agent message. */
export function questionCall(id: string): RolloutLine[] {
  return [
    line("response_item", { type: "function_call", id: `fc-${id}`, call_id: id, name: "request_user_input_async", arguments: "{}" }),
    item(CODEX_THREAD, { type: "AgentMessage", id, phase: "final_answer", delivery: "async", questions: [], content: [{ type: "Text", text: "synthetic question" }] }),
    line("response_item", { type: "function_call_output", call_id: id, output: "synthetic" }),
  ];
}

export function rollout(...lines: (RolloutLine | RolloutLine[])[]): string {
  return lines.flat().map((entry) => `${JSON.stringify(entry)}\n`).join("");
}

export function prompts(count: number, threadId = CODEX_THREAD): RolloutLine[] {
  return Array.from({ length: count }, (_, index) => userMessage(`synthetic prompt ${index + 1}`, threadId)).flat();
}

/** Six prompts, two assistant messages and three tool calls, with context injected around them. */
export const PRINCIPAL_ROLLOUT = rollout(
  sessionMeta(),
  modelInput("# AGENTS.md instructions for /work/app"),
  modelInput("<environment_context><cwd>/work/app</cwd></environment_context>"),
  prompts(6),
  modelInput("injected context without a marker"),
  assistantMessage("a1"),
  execCall("c1"),
  execCall("c2"),
  questionCall("q1"),
  assistantMessage("a2"),
);
