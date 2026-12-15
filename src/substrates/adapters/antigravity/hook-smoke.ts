/**
 * Post-install smoke of the frozen Antigravity hook command.
 *
 * Antigravity's PreToolUse hook platform is fail-open on launch failure, crash,
 * timeout, or malformed JSON. This module reads the exact registered `PreToolUse`
 * command from `plugins/soma/hooks.json`, spawns it from `plugins/soma/` cwd
 * with a benign `run_command` payload, and asserts exit 0 + `{"decision":"allow"}`.
 */
import { spawnSync } from "node:child_process";
import { readFile } from "node:fs/promises";
import { join } from "node:path";
import { ANTIGRAVITY_HOOKS_JSON_PATH } from "./projection-constants";

const ANTIGRAVITY_HOOK_SMOKE_TIMEOUT_MS = 30_000;

function smokeFailure(command: string, detail: string): Error {
  return new Error(
    [
      "soma install antigravity: the installed hook command failed its post-install smoke test.",
      "",
      `  command: ${command}`,
      `  failure: ${detail}`,
      "",
      "Antigravity's hook platform is fail-open: if this command cannot launch and allow a",
      "benign call, the live policy gate would be silently disabled. The install is",
      "NOT complete. Fix the cause (usually the bun interpreter path) and re-run",
      "`soma install antigravity --apply` or set SOMA_BUN_PATH to the absolute path of bun.",
    ].join("\n"),
  );
}

export async function readInstalledAntigravityPreToolUseCommand(substrateHome: string): Promise<string> {
  const registrationPath = join(substrateHome, ANTIGRAVITY_HOOKS_JSON_PATH);
  const content = await readFile(registrationPath, "utf8");
  const parsed = JSON.parse(content) as {
    soma?: { PreToolUse?: { hooks?: { command?: unknown }[] }[] };
    hooks?: { PreToolUse?: { hooks?: { command?: unknown }[] }[] };
  };
  const command =
    parsed.soma?.PreToolUse?.[0]?.hooks?.[0]?.command ??
    parsed.hooks?.PreToolUse?.[0]?.hooks?.[0]?.command;
  if (typeof command !== "string" || command.trim().length === 0) {
    throw smokeFailure(registrationPath, "no PreToolUse command found in plugins/soma/hooks.json");
  }
  return command;
}

export async function smokeTestInstalledAntigravityHookCommand(substrateHome: string): Promise<void> {
  const command = await readInstalledAntigravityPreToolUseCommand(substrateHome);
  const pluginDir = join(substrateHome, "plugins", "soma");

  const payload = JSON.stringify({
    hookEventName: "PreToolUse",
    conversationId: "soma-antigravity-install-smoke",
    cwd: substrateHome,
    toolCall: {
      name: "run_command",
      arguments: {
        CommandLine: "echo ok",
      },
    },
  });

  const tokens = command.split(" ");
  const directBareExec = tokens.length >= 3 && !/["'\\]/.test(command);
  const result = directBareExec
    ? spawnSync(tokens[0], tokens.slice(1), {
        cwd: pluginDir,
        input: payload,
        encoding: "utf8",
        timeout: ANTIGRAVITY_HOOK_SMOKE_TIMEOUT_MS,
        windowsHide: true,
      })
    : spawnSync(command, {
        cwd: pluginDir,
        input: payload,
        encoding: "utf8",
        shell: true,
        timeout: ANTIGRAVITY_HOOK_SMOKE_TIMEOUT_MS,
        windowsHide: true,
      });

  if (result.error) {
    throw smokeFailure(command, `spawn failed: ${String(result.error)}`);
  }
  // eslint-disable-next-line @typescript-eslint/no-unnecessary-condition -- spawnSync output is untyped at runtime and can be null
  const stdout = (result.stdout ?? "").trim();
  // eslint-disable-next-line @typescript-eslint/no-unnecessary-condition -- spawnSync output is untyped at runtime and can be null
  const stderr = (result.stderr ?? "").trim();
  if (result.status !== 0) {
    throw smokeFailure(
      command,
      `exit ${result.status}${stdout ? `; stdout: ${stdout}` : ""}${stderr ? `; stderr: ${stderr}` : ""}`,
    );
  }
  let decision: unknown;
  try {
    decision = (JSON.parse(stdout) as { decision?: unknown }).decision;
  } catch (error) {
    throw smokeFailure(
      command,
      `stdout is not valid JSON (${error instanceof Error ? error.message : String(error)}): ${stdout || "(empty)"}`,
    );
  }
  if (decision !== "allow") {
    throw smokeFailure(command, `expected {"decision":"allow"} for a benign probe, got: ${stdout}`);
  }
}
