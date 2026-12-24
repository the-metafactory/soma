#!/usr/bin/env bun
// Codex lifecycle hook entry (soma#73). Replaces the previous
// `renderCodexLifecycleHook` code-gen pattern.
//
// Runtime contract:
//   - shebang `bun` — every soma substrate hook runs under Bun
//   - colocated `soma-lifecycle.config.json` holds the install-time
//     config (somaHome, trustedSomaRepo, privateRoots)
//   - this file is shipped verbatim by `projectCodexHome`; no
//     install-time string templating
//   - it imports only Node built-ins up front. Codex runs a tool call whose hook
//     crashes, and a static import that fails crashes the hook before any code runs.
import { fileURLToPath } from "node:url";
import { dirname, join } from "node:path";

const here = dirname(fileURLToPath(import.meta.url));
const event = process.argv[2];

const denials = new Set();

// Codex runs a call whose deny it rejects, and it rejects a reason that is not text
// or is only white space.
function readable(reason) {
  return typeof reason === "string" && /[^\p{White_Space}\p{C}]/u.test(reason) ? reason : "Soma refused this and gave no readable reason.";
}

function deny(reason) {
  const reply = { stdout: { hookSpecificOutput: { hookEventName: "PreToolUse", permissionDecision: "deny", permissionDecisionReason: readable(reason) } } };
  denials.add(reply);
  return reply;
}

// The principal decided on 2026-12-24 that a refused prompt only warns (#544): the rule
// also flags text about security, such as a review prompt.
function refusePrompt(reason) {
  return { stdout: { continue: true, systemMessage: `Soma's policy flagged this prompt and sent it on: ${readable(reason)}` } };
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
  const [answerHook, codexHook, captureFeedback] = await Promise.all([
    load("soma-hook-steps.mjs", "answerHook", "function"),
    load("codex-hook-entry.mjs", "codexHook", "object"),
    load("soma-feedback-capture.mjs", "runSomaFeedbackCapture", "function"),
  ]);
  return answerHook({ ...codexHook, deny, refusePrompt, captureFeedback }, join(here, "soma-lifecycle.config.json"), event);
}

function failureReply(error) {
  const detail = errorText(error);
  if (event === "pre-tool-use") return deny(`Soma policy guard failed closed: ${detail}`);
  if (event === "prompt-submit") return { stdout: { continue: true, systemMessage: `Soma could not inspect this prompt and sent it on: ${detail}` } };
  // Codex reads no output from a SessionEnd hook; it reports a failed exit.
  if (event === "session-digest") return { stderr: `Soma hook ${event} failed: ${detail}\n`, exitCode: 1 };
  return { stdout: { continue: true, systemMessage: `Soma hook ${event} failed: ${detail}` } };
}

// Codex rejects a reply that holds half a surrogate pair in any of its texts.
function wellFormed(_key, value) {
  return typeof value === "string" ? value.toWellFormed() : value;
}

// Everything that can throw happens here, so a bad reply still ends in a deny or a warning.
function render(reply) {
  const { stdout, stderr = "", exitCode = 0 } = reply;
  const gate = event === "pre-tool-use" || event === "prompt-submit";
  // Codex lets the session go on after a reply it does not know or a failed exit.
  if (gate && !denials.has(reply) && (stdout?.continue !== true || exitCode !== 0)) throw new Error("the hook steps returned no usable reply");
  return { output: stdout ? JSON.stringify(stdout, wellFormed) : undefined, stderr: String(stderr), exitCode: Number(exitCode) };
}

const { output, stderr, exitCode } = await answer().then(render).catch((error) => render(failureReply(error)));
if (stderr) process.stderr.write(stderr);
if (output) console.log(output);
process.exit(exitCode);
