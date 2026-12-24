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

function emitAndExit(payload) {
  console.log(JSON.stringify(payload));
  process.exit(0);
}

function reportHookFailure(error) {
  const detail = error instanceof Error ? error.message : String(error);
  if (event === "pre-tool-use") {
    emitAndExit({
      hookSpecificOutput: {
        hookEventName: "PreToolUse",
        permissionDecision: "deny",
        permissionDecisionReason: `Soma policy guard failed closed: ${detail}`,
      },
    });
  }
  // Codex reads no output from a SessionEnd hook; it reports a failed exit.
  if (event === "session-digest") {
    process.stderr.write(`Soma hook ${event} failed: ${detail}\n`);
    process.exit(1);
  }
  emitAndExit({ continue: true, systemMessage: `Soma hook ${event} failed: ${detail}` });
}

try {
  const { runCodexHook } = await import("./codex-hook-entry.mjs");
  await runCodexHook(join(here, "soma-lifecycle.config.json"), event);
} catch (error) {
  reportHookFailure(error);
}
