#!/usr/bin/env bun
// Grok lifecycle hook entry, shipped verbatim. The install-time facts are in
// soma-lifecycle.config.json beside it.
//
// Grok starts this file as `<bunPath> <absolute path> <event>`, without a shell:
// Windows ignores the shebang, which stays for manual runs on POSIX.
//
// It imports only Node built-ins up front. Grok runs a tool call whose hook crashes
// (unless the registration sets `failClosed`), and a static import that fails
// crashes the hook before any code runs.
import { fileURLToPath } from "node:url";
import { dirname, join } from "node:path";

const here = dirname(fileURLToPath(import.meta.url));
const event = process.argv[2];

/** The refusals made here, each with the event it answers. */
const refusals = new Map();

function refusal(refusedEvent, reply) {
  refusals.set(reply, refusedEvent);
  return reply;
}

function readable(reason) {
  return typeof reason === "string" && /[^\p{White_Space}\p{C}]/u.test(reason) ? reason : "Soma refused this and gave no readable reason.";
}

// Grok's hook guide (10-hooks.md): this reply denies, and so does exit code 2.
// The hook gives both.
function deny(reason) {
  return refusal("pre-tool-use", { stdout: { decision: "deny", reason: readable(reason) }, exitCode: 2 });
}

// Grok 0.2.38 ignored what this event prints; no Grok was tested with this reply (#1518).
// The inspection records its own denials.
function refusePrompt(reason) {
  const text = readable(reason);
  return refusal("prompt-submit", { stdout: { continue: false, stopReason: text, hookSpecificOutput: { hookEventName: "UserPromptSubmit", decision: "block", reason: text } } });
}

// A deny quotes this text, so it may not throw, whatever was thrown.
function errorText(error) {
  try {
    return String(error instanceof Error ? error.message : error);
  } catch (unreadable) {
    return `an error that cannot be shown (${typeof error}, ${typeof unreadable})`;
  }
}

async function load(name, exported, type) {
  try {
    const value = (await import(`./${name}`))[exported];
    if (!value || typeof value !== type) throw new Error(`it does not export ${exported}`);
    return value;
  } catch (error) {
    throw new Error(`cannot load ${join(here, name)}: ${errorText(error)}`, { cause: error });
  }
}

async function answer() {
  const [answerHook, grokHook, captureFeedback] = await Promise.all([
    load("soma-hook-steps.mjs", "answerHook", "function"),
    load("grok-hook-entry.mjs", "grokHook", "object"),
    load("soma-feedback-capture.mjs", "runSomaFeedbackCapture", "function"),
  ]);
  return answerHook({ ...grokHook, deny, refusePrompt, captureFeedback }, join(here, "soma-lifecycle.config.json"), event);
}

function failureReply(error) {
  const detail = errorText(error);
  if (event === "pre-tool-use") return deny(`Soma policy guard failed closed: ${detail}`);
  if (event === "prompt-submit") return refusePrompt(`Soma runtime policy inspection failed closed: ${detail}`);
  return { stdout: { continue: true, systemMessage: `Soma hook ${event} failed: ${detail}` } };
}

/** Whether the reply lets a tool call or a prompt go on. Other events may print anything. */
function passes({ stdout, exitCode = 0 }) {
  if (event === "pre-tool-use") return stdout?.decision === "allow" && exitCode === 0;
  if (event === "prompt-submit") return stdout?.continue === true && exitCode === 0;
  return true;
}

// JSON allows no half surrogate pair, which an emoji cut in two leaves behind.
function wellFormed(_key, value) {
  return typeof value === "string" ? value.toWellFormed() : value;
}

// Everything that can throw happens here, so a bad reply still ends in a refusal.
function render(reply) {
  if (refusals.get(reply) !== event && !passes(reply)) throw new Error("the hook steps returned no usable reply");
  const { stdout, exitCode = 0 } = reply;
  return { output: stdout ? JSON.stringify(stdout, wellFormed) : undefined, exitCode: Number(exitCode) };
}

const { output, exitCode } = await answer().then(render).catch((error) => render(failureReply(error)));
if (output) console.log(output);
process.exit(exitCode);
