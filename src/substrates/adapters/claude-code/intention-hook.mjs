#!/usr/bin/env bun
/**
 * Soma intention hook (Claude Code, UserPromptSubmit).
 *
 * When a principal prompt matches a live one-shot intention, the CLI fires it
 * (fired line first) and this hook injects the intention as additionalContext.
 * A prompt that matches nothing, a missing store and any error all end in a
 * plain `{ continue: true }`: the hook never blocks a prompt.
 */
import { spawnSync } from "node:child_process";
import { readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

function emit(payload) {
  console.log(JSON.stringify(payload));
  process.exit(0);
}

function nonEmptyString(value) {
  return typeof value === "string" && value.trim().length > 0 ? value : undefined;
}

function main() {
  try {
    const config = JSON.parse(readFileSync(join(dirname(fileURLToPath(import.meta.url)), "soma-intention.config.json"), "utf8"));
    if (typeof config.bunPath !== "string" || typeof config.trustedSomaRepo !== "string" || typeof config.somaHome !== "string") emit({ continue: true });
    const input = JSON.parse(readFileSync(0, "utf8"));
    const prompt = nonEmptyString(input?.prompt);
    if (!prompt) emit({ continue: true });
    // Hot path: this runs on every prompt. Pay the CLI start only when a live intention exists.
    const live = JSON.parse(readFileSync(join(config.somaHome, "memory/INTENTIONS/live.json"), "utf8"));
    if (!Array.isArray(live) || !live.some((entry) => Date.parse(entry?.expires) > Date.now())) emit({ continue: true });
    const args = ["src/cli.ts", "memory", "fire-intentions", "--soma-home", config.somaHome];
    const sessionId = nonEmptyString(input.session_id);
    if (sessionId) args.push("--session", sessionId);
    const cwd = nonEmptyString(input.cwd);
    if (cwd) args.push("--cwd", cwd);
    const result = spawnSync(config.bunPath, args, { cwd: config.trustedSomaRepo, encoding: "utf8", timeout: 8000, env: process.env, input: prompt });
    const text = result.status === 0 && typeof result.stdout === "string" ? result.stdout.trim() : "";
    if (text.length === 0) emit({ continue: true });
    emit({ continue: true, hookSpecificOutput: { hookEventName: "UserPromptSubmit", additionalContext: text } });
  } catch (error) {
    // Fail-open: a missing store, bad payload or failed spawn must not block the prompt.
    if (error instanceof Error) emit({ continue: true });
    throw error;
  }
}

main();
