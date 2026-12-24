// @ts-check
// What Codex decides about its hooks. The steps they share with other substrates
// are in `soma-hook-steps.mjs`; `soma-lifecycle.mjs` loads both.
import { existsSync, readdirSync } from "node:fs";
import { homedir } from "node:os";
import { isAbsolute, join } from "node:path";
import { pathToFileURL } from "node:url";

/**
 * Tests set `sessionDigestTimeoutMs`, so a loaded host does not decide their outcome.
 * @typedef {import("../../shared/soma-hook-steps.mjs").HookConfig & { sessionDigestTimeoutMs?: number }} CodexHookConfig
 * @typedef {import("../../shared/soma-hook-steps.mjs").HookAdapter<CodexHookConfig>} CodexHookAdapter
 * @typedef {import("../../shared/soma-hook-steps.mjs").HookPayload} HookPayload
 */

const ROLLOUT_NAME = /^rollout-\d{4}-\d{2}-\d{2}T\d{2}-\d{2}-\d{2}-(.+)\.jsonl$/;

// Codex stops a SessionEnd hook after 3 s, together with its children. Giving up
// before that leaves time to say why.
const SESSION_DIGEST_TIMEOUT_MS = 2_500;
const SESSION_END_WORK_REGISTRY_LOCK_TIMEOUT_MS = 1_000;

/** @param {string} folder @param {RegExp} name */
function subdirectories(folder, name) {
  return readdirSync(folder, { withFileTypes: true })
    .filter((entry) => entry.isDirectory() && name.test(entry.name))
    .map((entry) => join(folder, entry.name))
    .sort()
    .reverse();
}

/** @param {string} root @param {string} sessionId */
function findSessionTranscript(root, sessionId) {
  if (!existsSync(root)) return undefined;
  const direct = readdirSync(root, { withFileTypes: true }).find((entry) => entry.isFile() && entry.name === `${sessionId}.jsonl`);
  if (direct) return join(root, direct.name);
  for (const year of subdirectories(root, /^\d{4}$/)) {
    for (const month of subdirectories(year, /^\d{2}$/)) {
      for (const day of subdirectories(month, /^\d{2}$/)) {
        const match = readdirSync(day, { withFileTypes: true })
          .filter((entry) => entry.isFile() && ROLLOUT_NAME.exec(entry.name)?.[1] === sessionId)
          .map((entry) => entry.name)
          .sort()
          .at(-1);
        if (match) return join(day, match);
      }
    }
  }
  return undefined;
}

// The hook only locates a transcript. `soma lifecycle session-digest` decides
// whether the path may be read (codex/session-digest.ts), so the rule has one
// owner. The home here must stay the one passed as `--home-dir`.
/** @param {CodexHookConfig} config @param {HookPayload} input @param {string} sessionId */
function resolveSessionTranscript(config, input, sessionId) {
  const explicit = input.transcript_path ?? input.transcriptPath;
  if (typeof explicit === "string" && explicit.trim().length > 0) return isAbsolute(explicit) ? explicit : undefined;
  try {
    return findSessionTranscript(join(config.homeDir ?? homedir(), ".codex", "sessions"), sessionId);
  } catch (error) {
    process.stderr.write(`Soma could not search the Codex sessions: ${error instanceof Error ? error.message : String(error)}\n`);
    return undefined;
  }
}

/** @param {HookPayload} input */
function sessionId(input) {
  return typeof input.session_id === "string" ? input.session_id : "";
}

/** @type {Omit<CodexHookAdapter, "deny" | "refusePrompt" | "captureFeedback">} */
export const codexHook = {
  substrate: "codex",
  toolNameKeys: ["tool_name", "toolName"],
  toolInputKeys: ["tool_input", "toolInput"],
  guardLists: ["privateRoots"],
  recordsClassification: true,
  algorithmSkillPath: "~/.codex/skills/the-algorithm/SKILL.md",
  sessionId,
  startupContextPath: () => `${process.env.HOME}/.codex/memories/soma/startup-context.md`,
  allow: (warning) => ({ stdout: { continue: true, ...(warning ? { systemMessage: warning } : {}) } }),

  // A patch may arrive as bare text, which the guard knows as `{ raw }`. Any other
  // input that is not an object is refused: the guard would find no target in it.
  toolInput(toolName, native) {
    if (typeof native === "string" && toolName === "apply_patch") return { raw: native };
    if (typeof native !== "object" || native === null || Array.isArray(native)) throw new Error(`the input of ${toolName} is not a JSON object`);
    if (toolName === "apply_patch" && "raw" in native) throw new Error("a patch object may not pose as patch text under `raw`");
    return native;
  },

  lifecycleArgs(event, input, config) {
    const args = ["--cwd", typeof input.cwd === "string" && input.cwd.trim().length > 0 ? input.cwd : process.cwd()];
    const session = sessionId(input);
    if (session.trim().length === 0) return args;
    if (event === "session-end") args.push("--work-registry-lock-timeout-ms", String(SESSION_END_WORK_REGISTRY_LOCK_TIMEOUT_MS));
    const transcript = event === "session-digest" ? resolveSessionTranscript(config, input, session) : undefined;
    return transcript ? [...args, "--transcript", transcript] : args;
  },

  extraEvents: {
    // Codex reads no output from a SessionEnd hook; it reports a failed exit.
    "session-digest"({ config, runLifecycle }) {
      const { failure } = runLifecycle("session-digest", config.sessionDigestTimeoutMs ?? SESSION_DIGEST_TIMEOUT_MS);
      if (failure !== undefined) return { stderr: `Soma session digest failed (${failure})\n`, exitCode: 1 };
      return { stdout: { continue: true, systemMessage: "Soma lifecycle session-digest handled." } };
    },

    async "post-tool-use"({ config, input }) {
      const nudges = pathToFileURL(join(config.somaHome, "runtime/tool-nudges.mjs")).href;
      try {
        const { postToolUseNudgeOutput } = await import(nudges);
        const output = postToolUseNudgeOutput(config.somaHome, input.tool_name ?? input.toolName, input.tool_input ?? input.toolInput);
        return output ? { stdout: JSON.parse(output) } : {};
      } catch (error) {
        return { stderr: `Soma tool nudge failed: ${error instanceof Error ? error.message : String(error)}\n` };
      }
    },
  },
};
