#!/usr/bin/env bun
// Soma runtime-policy enforcement guard for Claude Code.
//
// SECURITY INVARIANT: this hook is FAIL-CLOSED for tool calls. Every error path
// here — missing config, worker failure, malformed output — denies the tool
// call. A broken enforcement path must never silently allow an un-inspected
// action. A prompt that is refused or could not be inspected only warns: the
// principal decided that on 2026-12-24 (#1540), because the rules also flag text
// about security. What the prompt leads to is still checked at each tool call.
//
// It delegates the actual decision to the portable engine via the
// `soma policy inspect` CLI (substrate-parameterized), so the rules stay in
// one place and never drift per substrate.
import { readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

function hookDir() {
  return dirname(fileURLToPath(import.meta.url));
}

function readConfig() {
  try {
    const parsed = JSON.parse(readFileSync(join(hookDir(), "soma-policy-guard.config.json"), "utf8"));
    if (parsed === null || typeof parsed !== "object" || Array.isArray(parsed)) {
      return { error: `config is ${Array.isArray(parsed) ? "an array" : parsed === null ? "null" : typeof parsed}, not an object` };
    }
    return parsed;
  } catch (error) {
    return { error: error instanceof Error ? error.message : String(error) };
  }
}

function readHookInput() {
  try {
    const raw = readFileSync(0, "utf8");
    if (raw.trim().length === 0) return { __somaParseError: "empty hook input" };
    const parsed = JSON.parse(raw);
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
      return { __somaParseError: "hook input must be a JSON object" };
    }
    return parsed;
  } catch (error) {
    return { __somaParseError: error instanceof Error ? error.message : String(error) };
  }
}

function promptFromInput(input) {
  for (const key of ["prompt", "userPrompt", "message"]) {
    if (typeof input[key] === "string") return input[key];
  }
  return undefined;
}

function emitAndExit(payload) {
  console.log(JSON.stringify(payload));
  process.exit(0);
}

function denyPreToolUse(reason) {
  emitAndExit({
    hookSpecificOutput: {
      hookEventName: "PreToolUse",
      permissionDecision: "deny",
      permissionDecisionReason: reason,
    },
  });
}

function sendPromptOn(systemMessage) {
  emitAndExit({ continue: true, systemMessage });
}

const RECOVERY = "Recover with: soma install claude-code --apply, or soma runtime rollback --substrate claude-code.";

// "A rule fired" and "the guard could not run" are different operator problems:
// only the second has a recovery, and only the first is a judgement about the
// action. An operator reading the reply must be able to tell them apart without
// re-deriving it from the error text. soma#640.
const TOOL_CALL_REPLIES = {
  refused: denyPreToolUse,
  unavailable: (detail) => denyPreToolUse(`Soma policy guard UNAVAILABLE (fail-closed — this is not a policy denial): ${detail} ${RECOVERY}`),
};
const PROMPT_REPLIES = {
  refused: (reason) => sendPromptOn(`Soma's policy flagged this prompt and sent it on: ${reason}`),
  unavailable: (detail) => sendPromptOn(`Soma could not inspect this prompt and sent it on: ${detail} ${RECOVERY}`),
};

// The portable engine knows no tool's defaults: a search with no output_mode
// is inspected as printing lines. Claude Code's Grep defaults to listing file
// names, so the adapter states that default before inspection (soma#716).
function withClaudeToolDefaults(toolName, input) {
  if (toolName === "Grep" && typeof input.output_mode !== "string") return { ...input, output_mode: "files_with_matches" };
  return input;
}

// Grep is on the matcher only for secret-read, which only fires on content
// output. A Grep that lists files or counts can never be denied, so it skips
// the cold `bun` spawn: Grep is a high-frequency tool. This assumes no other
// core rule inspects Grep; the test "only secret-read inspects Grep" in
// runtime-policy-secret-read.test.ts pins it. A rule that breaks the
// assumption must narrow or remove this shortcut.
function grepListsOnly(input) {
  const toolName = input.tool_name || input.toolName;
  const toolInput = input.tool_input || input.toolInput || {};
  if (toolName !== "Grep" || !toolInput || typeof toolInput !== "object" || Array.isArray(toolInput)) return false;
  return withClaudeToolDefaults(toolName, toolInput).output_mode !== "content";
}

// The policy runs in a worker of this process, not a second `bun`: that cold
// start cost about 100 ms on every tool call. The timer stays on this thread,
// so a worker that hangs, even in a synchronous loop, still gets a reply.
const INSPECT_TIMEOUT_MS = 25000;

// Prompt surface → runtime-policy inspection (prompt injection, etc.).
// Tool-call surface → the composite `policy guard` (runtime inspect +
// write-target private-context check + inbound content scan) so Claude Code
// reaches full codex three-check parity from one call.
function runInspect(config, surface, payload) {
  const env = {};
  let args;
  if (surface === "prompt") {
    env.SOMA_RUNTIME_POLICY_PROMPT = payload.prompt;
    args = [
      "policy", "inspect",
      "--soma-home", config.somaHome,
      "--substrate", "claude-code",
      "--surface", "prompt",
      "--prompt-env", "SOMA_RUNTIME_POLICY_PROMPT",
      "--record", "deny", "--json",
    ];
  } else {
    const input = payload.input && typeof payload.input === "object" && !Array.isArray(payload.input) ? payload.input : { raw: String(payload.input ?? "") };
    env.SOMA_RUNTIME_POLICY_TOOL_INPUT = JSON.stringify(withClaudeToolDefaults(payload.toolName, input));
    // The read-the-VSA stage keys its receipt on the session (vsa-read-gate.ts).
    if (payload.sessionId) env.SOMA_SESSION_ID = payload.sessionId;
    args = [
      "policy", "guard",
      "--soma-home", config.somaHome,
      "--substrate", "claude-code",
      "--tool-name", payload.toolName || "",
      "--tool-input-env", "SOMA_RUNTIME_POLICY_TOOL_INPUT",
      "--record", "deny", "--json",
    ];
    if (payload.cwd) args.push("--cwd", payload.cwd);
  }
  process.chdir(config.trustedSomaRepo);
  return new Promise((resolve) => {
    const worker = new Worker(join(config.trustedSomaRepo, "src", "cli", "policy-worker.ts"));
    const settle = (result) => {
      clearTimeout(timer);
      worker.terminate();
      resolve(result);
    };
    const timer = setTimeout(() => settle({ error: `timed out after ${INSPECT_TIMEOUT_MS} ms` }), INSPECT_TIMEOUT_MS);
    worker.onmessage = (event) => settle(event.data);
    worker.onerror = (event) => settle({ error: event.message || "worker failed to load" });
    worker.addEventListener("close", () => settle({ error: "worker exited without a decision" }));
    worker.postMessage({ args, env });
  });
}

function parseInspection(output) {
  let inspection;
  try {
    inspection = JSON.parse(output);
  } catch {
    throw new Error(`returned invalid JSON: ${output || "empty output"}`);
  }
  if (!inspection || typeof inspection !== "object" || typeof inspection.decision !== "string") {
    throw new Error(`returned unexpected structure: ${output || "empty output"}`);
  }
  return inspection;
}

// Soma's substrate-neutral "ask principal" decision has no portable Claude
// Code PreToolUse shape, so it projects to a denial with an approval reason —
// the conservative choice for an enforcement gate.
function shouldBlock(decision) {
  return decision === "deny" || decision === "ask";
}

function isUsablePath(value) {
  return typeof value === "string" && value.trim().length > 0;
}

async function guard(input, isPrompt, reply) {
  const config = readConfig();
  if (config.error || !isUsablePath(config.bunPath) || !isUsablePath(config.trustedSomaRepo) || !isUsablePath(config.somaHome)) {
    reply.unavailable(`invalid config (${config.error || "missing or empty fields"}).`);
    return;
  }
  if (input.__somaParseError) {
    reply.unavailable(`${input.__somaParseError}.`);
    return;
  }
  const prompt = promptFromInput(input);
  if (isPrompt && prompt === undefined) {
    reply.unavailable("the hook input carries no prompt text.");
    return;
  }
  if (!isPrompt && grepListsOnly(input)) {
    emitAndExit({ continue: true });
    return;
  }

  const result = await (isPrompt
    ? runInspect(config, "prompt", { prompt })
    : runInspect(config, "tool_call", {
        toolName: input.tool_name || input.toolName,
        input: input.tool_input || input.toolInput || {},
        cwd: typeof input.cwd === "string" && input.cwd.trim().length > 0 ? input.cwd : undefined,
        sessionId: typeof input.session_id === "string" && input.session_id.trim().length > 0 ? input.session_id : undefined,
      }));

  if (result.error !== undefined) {
    reply.unavailable(`runtime policy inspection failed: ${result.error || "unknown error"}.`);
    return;
  }
  const output = result.output || "";
  let inspection;
  try {
    inspection = parseInspection(output);
  } catch (error) {
    reply.unavailable(`runtime policy inspection ${error instanceof Error ? error.message : String(error)}.`);
    return;
  }
  if (shouldBlock(inspection.decision)) {
    reply.refused(inspection.reason || `Soma runtime policy ${inspection.decision}.`);
    return;
  }

  emitAndExit({ continue: true, ...(inspection.warning ? { systemMessage: inspection.warning } : {}) });
}

/**
 * Answer ANY unexpected throw as a guard failure, not just the paths enumerated above.
 * Two exceptions were found by review after the fact — a config parsing to
 * `null`, and a `bunPath` of `""` that passes a typeof check and then throws
 * inside spawn. Both crashed the guard, which is the one outcome worse than
 * denying: an operator sees a stack trace where a decision belongs. Enumerating
 * throw sites is a losing game, so the surface is chosen first and every
 * remaining path lands on it.
 */
async function main() {
  const input = readHookInput();
  // Any other event is answered as a tool call, so an unreadable payload denies.
  const isPrompt = input.hook_event_name === "UserPromptSubmit";
  const reply = isPrompt ? PROMPT_REPLIES : TOOL_CALL_REPLIES;
  try {
    await guard(input, isPrompt, reply);
  } catch (error) {
    reply.unavailable(`guard failed unexpectedly: ${error instanceof Error ? error.message : String(error)}.`);
  }
}

await main();
