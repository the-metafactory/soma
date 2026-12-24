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

function deny(reason) {
  return { stdout: { hookSpecificOutput: { hookEventName: "PreToolUse", permissionDecision: "deny", permissionDecisionReason: reason } } };
}

function errorText(error) {
  return error instanceof Error ? error.message : String(error);
}

class LoadError extends Error {}

async function load(name, exported) {
  try {
    const value = (await import(`./${name}`))[exported];
    if (value === undefined) throw new Error(`it does not export ${exported}`);
    return value;
  } catch (error) {
    throw new LoadError(`cannot load ${join(here, name)}: ${errorText(error)}`, { cause: error });
  }
}

async function answer() {
  const [answerHook, codexHook, captureFeedback] = await Promise.all([
    load("soma-hook-steps.mjs", "answerHook"),
    load("codex-hook-entry.mjs", "codexHook"),
    load("soma-feedback-capture.mjs", "runSomaFeedbackCapture"),
  ]);
  return answerHook({ ...codexHook, deny, captureFeedback }, join(here, "soma-lifecycle.config.json"), event);
}

function failureReply(error) {
  const detail = errorText(error);
  if (event === "pre-tool-use") return deny(`Soma policy guard failed closed: ${detail}`);
  // Without its files the hook inspected nothing, so the prompt may not go on.
  if (event === "prompt-submit" && error instanceof LoadError) {
    const reason = `Soma runtime policy inspection failed closed: ${detail}`;
    return { stdout: { continue: false, stopReason: reason, hookSpecificOutput: { hookEventName: "UserPromptSubmit", decision: "block", reason } } };
  }
  // Codex reads no output from a SessionEnd hook; it reports a failed exit.
  if (event === "session-digest") return { stderr: `Soma hook ${event} failed: ${detail}\n`, exitCode: 1 };
  return { stdout: { continue: true, systemMessage: `Soma hook ${event} failed: ${detail}` } };
}

const { stdout, stderr, exitCode = 0 } = await answer().catch(failureReply);
if (stderr) process.stderr.write(stderr);
if (stdout) console.log(JSON.stringify(stdout));
process.exit(exitCode);
