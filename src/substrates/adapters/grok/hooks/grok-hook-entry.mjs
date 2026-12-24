// @ts-check
// What Grok decides about its hooks. The steps they share with other substrates
// are in `soma-hook-steps.mjs`; `soma-lifecycle.mjs` loads both.
//
// Seen on grok 0.2.38 (2026-06-10): payload keys are camelCase, `GROK_SESSION_ID`
// is set on every hook process, and the stdout of a passive hook is ignored. The
// context therefore reaches the model through the projected startup-context.md,
// which the `soma` skill points at.
import { mkdirSync, readdirSync, statSync, unlinkSync, writeFileSync } from "node:fs";
import { join } from "node:path";

/**
 * The hook takes its paths from the config: stock Windows sets no HOME.
 * @typedef {import("../../shared/soma-hook-steps.mjs").HookConfig & { grokHome: string, startupContextPath: string }} GrokHookConfig
 * @typedef {import("../../shared/soma-hook-steps.mjs").HookAdapter<GrokHookConfig>} GrokHookAdapter
 * @typedef {import("../../shared/soma-hook-steps.mjs").HookPayload} HookPayload
 */

const STALE_SESSION_GUARD_MS = 7 * 24 * 60 * 60 * 1000;

/** @param {HookPayload} input */
function sessionId(input) {
  const candidate = input.sessionId || input.session_id || process.env.GROK_SESSION_ID;
  return typeof candidate === "string" ? candidate : "";
}

/** @param {string} folder */
function pruneStaleSessionGuards(folder) {
  for (const name of readdirSync(folder)) {
    const path = join(folder, name);
    try {
      if (Date.now() - statSync(path).mtimeMs > STALE_SESSION_GUARD_MS) unlinkSync(path);
    } catch (error) {
      // Another session may hold or prune the same file; it waits for the next start.
      process.stderr.write(`Soma left the session guard ${path}: ${String(error)}\n`);
    }
  }
}

/**
 * Whether another process already ran session-start for this session: the first one
 * to write the guard file owns it. Any other error runs the start again, because a
 * second start is harmless and a skipped one loses the context.
 * @param {GrokHookConfig} config @param {string} session
 */
function sessionStartIsTaken(config, session) {
  try {
    const folder = join(config.somaHome, "memory", "STATE", "grok-session-guards");
    mkdirSync(folder, { recursive: true });
    pruneStaleSessionGuards(folder);
    const guard = JSON.stringify({ pid: process.pid, createdAt: new Date().toISOString() });
    writeFileSync(join(folder, `${session.replace(/[^A-Za-z0-9._-]/g, "_")}.json`), guard, { encoding: "utf8", flag: "wx" });
    return false;
  } catch (error) {
    return error instanceof Error && "code" in error && error.code === "EEXIST";
  }
}

/** @type {Omit<GrokHookAdapter, "deny" | "refusePrompt" | "captureFeedback">} */
export const grokHook = {
  substrate: "grok",
  toolNameKeys: ["toolName", "tool_name"],
  toolInputKeys: ["toolInput", "tool_input"],
  // The guard derives its own markers. An empty list still shows a damaged config.
  guardLists: ["policyMarkers", "privateRoots"],
  recordsClassification: false,
  algorithmSkillPath: "~/.grok/skills/the-algorithm/SKILL.md",
  sessionId,
  startupContextPath: (config) => join(config.grokHome, config.startupContextPath),
  lifecycleArgs: () => [],

  // `additionalContext` is the one field an allow can show: the model reads it
  // after the call ran (10-hooks.md, "Output (Blocking Hooks)"). It has no
  // `systemMessage`, and the stderr of a hook that allows is not shown.
  allow: (warning) => ({
    stdout: { decision: "allow", ...(warning ? { hookSpecificOutput: { hookEventName: "PreToolUse", additionalContext: warning } } : {}) },
  }),

  toolInput(_toolName, native) {
    if (typeof native !== "object" || native === null || Array.isArray(native)) throw new Error("the tool input is not a JSON object");
    return native;
  },

  skipLifecycle(event, input, config) {
    const session = sessionId(input);
    if (event !== "session-start" || session === "" || !sessionStartIsTaken(config, session)) return undefined;
    return { stdout: { continue: true, systemMessage: `Soma session-start already handled for session ${session}.` } };
  },

  extraEvents: {
    // Saves the active Algorithm state before the context is cut.
    "pre-compact"({ runLifecycle }) {
      const { failure } = runLifecycle("algorithm-observed");
      const systemMessage =
        failure === undefined
          ? "Soma pre-compact persisted active Algorithm state."
          : "Soma pre-compact persist failed; active Algorithm state may be stale after compaction.";
      return { stdout: { continue: true, systemMessage } };
    },

    // Only reads a file, so it works when the Soma repo is unusable.
    "post-compact": ({ startupSummary }) => ({
      stdout: { continue: true, hookSpecificOutput: { hookEventName: "PostCompact", additionalContext: startupSummary() } },
    }),
  },
};
