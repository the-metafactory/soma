// @ts-check
// The steps every command hook takes around a `soma` call: read the config and
// the payload, ask the policy guard, inspect and classify a prompt, run a
// lifecycle event. An install writes this file beside the hook that uses it.
//
// An adapter (`HookAdapter`) supplies what its substrate decides: payload keys,
// reply shapes, paths and extra events. Nothing here names a substrate. The file
// runs under Bun and Node and imports only Node built-ins.
//
// A throw from `answerHook` is the hook's to report. On a tool call it must print
// a deny, because a substrate may run a call whose hook crashes. On a prompt it
// means that nothing inspected the prompt; the substrate decides what follows.
import { spawnSync } from "node:child_process";
import { readFileSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { isAbsolute, join } from "node:path";

/**
 * @typedef {Record<string, unknown>} HookPayload
 * @typedef {{ stdout?: object, stderr?: string, exitCode?: number }} HookReply
 * @typedef {{ stdout: string, failure?: string }} LifecycleRun
 * @typedef {{ status: number | null, stdout: string, stderr: string, signal?: string | null, error?: Error & { code?: string } }} SomaRun
 */
/**
 * What an install writes to the hook's config file. Tests set `toolGuardTimeoutMs`.
 * @typedef {object} HookConfig
 * @property {string} somaHome
 * @property {string} [homeDir]
 * @property {string} trustedSomaRepo
 * @property {string} bunPath
 * @property {string[]} privateRoots
 * @property {number} [toolGuardTimeoutMs]
 */
/**
 * @template {HookConfig} C
 * @typedef {object} HookEvent
 * @property {C} config
 * @property {HookPayload} input
 * @property {(command: string, timeoutMs?: number) => LifecycleRun} runLifecycle Runs `soma lifecycle <command>`.
 * @property {() => string} startupSummary What the projected startup context says, in one line.
 */
/**
 * @template {HookConfig} C
 * @typedef {object} HookAdapter
 * @property {string} substrate
 * @property {readonly string[]} toolNameKeys Payload keys; the first one that is set wins.
 * @property {readonly string[]} toolInputKeys
 * @property {readonly string[]} guardLists Config lists that a tool call needs filled.
 * @property {(input: HookPayload) => string} sessionId Empty when the payload has none.
 * @property {(toolName: string, native: unknown) => object} toolInput Throws on an input the guard cannot judge.
 * @property {(warning?: string) => HookReply} allow
 * @property {(reason: string) => HookReply} deny
 * @property {(reason: string) => HookReply} refusePrompt
 * @property {boolean} recordsClassification Whether a prompt's classification goes into the `soma judge` ledger.
 * @property {(config: C) => string} startupContextPath
 * @property {string} algorithmSkillPath
 * @property {(event: string, input: HookPayload, config: C) => string[]} lifecycleArgs
 * @property {(event: string, input: HookPayload, config: C) => HookReply | undefined} [skipLifecycle] The reply to an event that needs no run.
 * @property {(config: C, prompt: string) => void} captureFeedback
 * @property {Record<string, (event: HookEvent<C>) => HookReply | Promise<HookReply>>} extraEvents
 */

const DECISIONS = ["allow", "alert", "ask", "deny"];
const LIFECYCLE_EVENTS = ["session-start", "algorithm-updated", "session-end"];

/** @param {unknown} error */
function errorText(error) {
  return error instanceof Error ? error.message : String(error);
}

/** @param {unknown} value @returns {value is string} */
function isNonBlank(value) {
  return typeof value === "string" && value.trim().length > 0;
}

/** @returns {HookPayload} */
function readHookInput() {
  try {
    const parsed = JSON.parse(readFileSync(0, "utf8"));
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
      return { __somaParseError: "hook input must be a JSON object" };
    }
    return parsed;
  } catch (error) {
    return { __somaParseError: errorText(error) };
  }
}

/** @param {string} path @returns {Record<string, unknown>} */
function readHookConfig(path) {
  let config;
  try {
    config = JSON.parse(readFileSync(path, "utf8"));
  } catch (error) {
    throw new Error(`cannot read ${path}: ${errorText(error)}`, { cause: error });
  }
  if (!config || typeof config !== "object" || Array.isArray(config)) throw new Error(`${path} is not a JSON object`);
  return config;
}

/**
 * Only a tool call needs every field: without its private roots the guard protects fewer folders.
 * @param {Record<string, unknown>} config @param {string} path @param {readonly string[]} lists
 */
function requireGuardConfig(config, path, lists) {
  const missing = ["somaHome", "trustedSomaRepo", "bunPath"].filter((field) => !isNonBlank(config[field]));
  for (const field of lists) {
    const list = config[field];
    if (!Array.isArray(list) || list.length === 0 || !list.every(isNonBlank)) missing.push(field);
  }
  if (missing.length > 0) throw new Error(`${path} has no usable ${missing.join(", ")}`);
}

// The file the trusted repo's own `scripts.soma` names, as `bun <file>`. `bun run
// soma` is no substitute: without such a script it runs whatever `soma` is on
// PATH (#1498). A relative repo would name a folder of the session's project.
/** @param {string} repo */
function resolveSomaEntrypoint(repo) {
  // Windows calls `\soma` absolute, but it names a folder of whichever drive the session is on.
  const anchored = process.platform !== "win32" || /^(?:[a-z]:|\\)\\/i.test(join(repo));
  if (!isAbsolute(repo) || !anchored) throw new Error(`the repo path "${repo}" is not absolute`);
  const script = JSON.parse(readFileSync(join(repo, "package.json"), "utf8"))?.scripts?.soma;
  const file = typeof script === "string" ? /^bun (?!-)(\S+\.[cm]?[jt]s)$/.exec(script)?.[1] : undefined;
  if (!file) throw new Error(`${repo} declares no \`bun <file>\` soma script`);
  return join(repo, file);
}

/**
 * @param {HookConfig} config @param {string[]} args @param {Record<string, string>} [env] @param {number} [timeout]
 * @returns {SomaRun}
 */
function runSoma(config, args, env = {}, timeout = 25_000) {
  let entrypoint;
  try {
    entrypoint = resolveSomaEntrypoint(config.trustedSomaRepo);
  } catch (error) {
    return { status: 1, stdout: "", stderr: `trusted soma repo unusable: ${errorText(error)}` };
  }
  return spawnSync(config.bunPath, [entrypoint, ...args], {
    cwd: config.trustedSomaRepo,
    encoding: "utf8",
    timeout,
    env: { ...process.env, ...env },
  });
}

/** @param {SomaRun} run */
function runFailure(run) {
  if (run.error?.code) return `command error ${run.error.code}`;
  if (typeof run.status === "number") return `exit status ${run.status}`;
  return run.signal ? `terminated by ${run.signal}` : "unknown child failure";
}

/**
 * @template {HookConfig} C
 * @param {HookAdapter<C>} adapter @param {C} config @param {string} event @param {HookPayload} input @param {number} [timeoutMs]
 * @returns {LifecycleRun}
 */
function runLifecycle(adapter, config, event, input, timeoutMs) {
  const sessionId = adapter.sessionId(input);
  const args = ["lifecycle", event, "--soma-home", config.somaHome, "--home-dir", config.homeDir ?? homedir(), "--substrate", adapter.substrate];
  if (isNonBlank(sessionId)) args.push("--session-id", sessionId);
  const run = runSoma(config, [...args, ...adapter.lifecycleArgs(event, input, config)], {}, timeoutMs);
  return { stdout: run.stdout, failure: run.status === 0 ? undefined : runFailure(run) };
}

/** @param {HookPayload} input */
function requirePayload(input) {
  if (input.__somaParseError) throw new Error(`malformed hook input (${input.__somaParseError})`);
}

/** @param {HookPayload} input @param {readonly string[]} keys */
function firstSet(input, keys) {
  return keys.map((key) => input[key]).find((value) => value !== undefined && value !== null);
}

/**
 * The answer of a policy command. Throws when it gave none.
 * @param {SomaRun} run
 */
function readDecision(run) {
  if (run.error || run.status !== 0) {
    throw new Error([run.error?.message, run.stderr, run.stdout].filter(Boolean).join("\n") || runFailure(run));
  }
  const answer = JSON.parse(run.stdout);
  if (!DECISIONS.includes(answer?.decision)) throw new Error(`unexpected answer: ${run.stdout}`);
  return answer;
}

/**
 * Every check a tool call must pass runs in this one command (src/policy/tool-policy-guard.ts).
 * @template {HookConfig} C
 * @param {HookAdapter<C>} adapter @param {C} config @param {HookPayload} input
 */
function askPolicyGuard(adapter, config, input) {
  requirePayload(input);
  const toolName = firstSet(input, adapter.toolNameKeys);
  if (!isNonBlank(toolName)) throw new Error("the hook input names no tool");
  // A null or missing input is a call without arguments, which the guard still judges.
  const toolInput = adapter.toolInput(toolName, firstSet(input, adapter.toolInputKeys) ?? {});
  // A cwd the payload carries goes through as is, so the guard denies a relative one.
  const cwd = typeof input.cwd === "string" ? input.cwd : process.cwd();
  const args = ["policy", "guard", "--soma-home", config.somaHome, "--substrate", adapter.substrate];
  args.push("--tool-name", toolName, "--tool-input-env", "SOMA_RUNTIME_POLICY_TOOL_INPUT", "--cwd", cwd);
  for (const privateRoot of config.privateRoots) args.push("--private-root", privateRoot);
  args.push("--record", "deny", "--json");
  const env = {
    SOMA_RUNTIME_POLICY_TOOL_INPUT: JSON.stringify(toolInput),
    // Set even when empty, so an inherited SOMA_SESSION_ID never stands in for a missing one.
    SOMA_SESSION_ID: adapter.sessionId(input),
  };
  return readDecision(runSoma(config, args, env, config.toolGuardTimeoutMs));
}

/**
 * An ask is a denial that carries its approval reason: no hook has a portable way to ask the principal.
 * @param {string} decision
 */
function blocks(decision) {
  return decision === "deny" || decision === "ask";
}

/**
 * @template {HookConfig} C
 * @param {HookAdapter<C>} adapter @param {C} config @param {HookPayload} input
 */
function answerToolCall(adapter, config, input) {
  const { decision, reason, warning } = askPolicyGuard(adapter, config, input);
  return blocks(decision) ? adapter.deny(reason || `Soma policy guard ${decision}.`) : adapter.allow(warning);
}

/**
 * Why the policy refuses the prompt, or undefined when it does not.
 * @param {string} substrate @param {HookConfig} config @param {string} prompt
 * @returns {string | undefined}
 */
function promptDenyReason(substrate, config, prompt) {
  const args = ["policy", "inspect", "--soma-home", config.somaHome, "--substrate", substrate, "--surface", "prompt"];
  args.push("--record", "deny", "--json", "--prompt-env", "SOMA_RUNTIME_POLICY_PROMPT");
  const { decision, reason } = readDecision(runSoma(config, args, { SOMA_RUNTIME_POLICY_PROMPT: prompt }));
  return blocks(decision) ? reason || `Soma runtime policy ${decision}.` : undefined;
}

/** @param {string} output @returns {{ mode?: string, effort?: string, source?: string }} */
function parseClassification(output) {
  try {
    return JSON.parse(output);
  } catch (error) {
    // Older Soma CLIs print `key: value` lines.
    if (!(error instanceof SyntaxError)) throw error;
  }
  /** @type {Record<string, string>} */
  const fields = {};
  for (const line of output.split("\n")) {
    const separator = line.indexOf(": ");
    if (separator !== -1) fields[line.slice(0, separator)] = line.slice(separator + 2).trim();
  }
  return fields;
}

/** @param {string} hookEventName @param {string} additionalContext @returns {HookReply} */
function contextReply(hookEventName, additionalContext) {
  return { stdout: { continue: true, hookSpecificOutput: { hookEventName, additionalContext } } };
}

/**
 * @template {HookConfig} C
 * @param {HookAdapter<C>} adapter @param {C} config @param {HookPayload} input
 * @returns {HookReply}
 */
function answerPrompt(adapter, config, input) {
  requirePayload(input);
  const { prompt } = input;
  if (typeof prompt !== "string") throw new Error("the hook input carries no prompt text");
  const reason = promptDenyReason(adapter.substrate, config, prompt);
  if (reason !== undefined) return adapter.refusePrompt(reason);
  try {
    adapter.captureFeedback(config, prompt);
    return classifyPrompt(adapter, config, input, prompt);
  } catch (error) {
    return { stdout: { continue: true, systemMessage: `Soma hook prompt-submit failed: ${errorText(error)}` } };
  }
}

/**
 * @template {HookConfig} C
 * @param {HookAdapter<C>} adapter @param {C} config @param {HookPayload} input @param {string} prompt
 * @returns {HookReply}
 */
function classifyPrompt(adapter, config, input, prompt) {
  const args = ["algorithm", "classify", "--prompt", prompt, "--json"];
  if (adapter.recordsClassification) {
    // `--record` appends one `soma judge` ledger line (a prompt hash, never the
    // prompt). The CLI swallows a failed write, so it never changes the
    // classification; a write that stalls delays it until the timeout.
    args.push("--record", "--substrate", adapter.substrate);
    if (isNonBlank(config.somaHome)) args.push("--soma-home", config.somaHome);
    const sessionId = adapter.sessionId(input);
    if (isNonBlank(sessionId)) args.push("--session", sessionId);
  }
  const run = runSoma(config, args);
  if (run.status !== 0) {
    const advice = "Soma prompt classification failed; if this prompt is substantial, use the-algorithm manually.";
    return contextReply("UserPromptSubmit", `${advice} ${run.stderr || run.stdout || ""}`);
  }
  const classification = parseClassification(run.stdout);
  const isAlgorithm = (classification.mode || "").toLowerCase() === "algorithm";
  const { effort, source } = classification;
  if (!isAlgorithm || !effort || effort === "E1" || effort === "none") return { stdout: { continue: true } };
  return contextReply(
    "UserPromptSubmit",
    [
      `Soma: ALGORITHM ${effort} (${source || "unknown"}). This prompt classified as ALGORITHM.`,
      `Use the seven-phase rendering contract from \`${adapter.algorithmSkillPath}\`.`,
      "Emit each phase banner verbatim before producing that phase's content.",
    ].join("\n"),
  );
}

/** @param {string} path @param {string} output */
function writeStartupContext(path, output) {
  const index = output.indexOf("# Soma Startup Context");
  if (index === -1) return undefined;
  const context = output.slice(index).trim();
  writeFileSync(path, `${context}\n`, "utf8");
  return context;
}

/** @param {string} path */
function readStartupContext(path) {
  try {
    return readFileSync(path, "utf8").trim();
  } catch (error) {
    const code = error instanceof Error && "code" in error ? error.code : undefined;
    if (code === "ENOENT" || code === "ENOTDIR") return undefined;
    throw error;
  }
}

/** @param {string | undefined} context */
export function renderStartupContextSummary(context) {
  if (!context) return "Soma: startup context unavailable; read the projected Soma startup context when needed.";
  const assistant = context.match(/^Assistant:\s*(.+)$/m)?.[1]?.trim();
  const principal = context.match(/^Principal:\s*(.+)$/m)?.[1]?.trim();
  const activeRunsSection = context.match(/(?:^|\n)## Active Algorithm Runs\n(?<section>[\s\S]*?)(?=\n## |$)/)?.groups?.section ?? "";
  const activeRuns = [...activeRunsSection.matchAll(/^- [^\n]+$/gm)].length;
  const identity = assistant && principal ? `${assistant} for ${principal}` : assistant || "startup context";
  const runText = activeRuns === 1 ? "1 active run" : `${activeRuns} active runs`;
  return `Soma: ${identity}; ${runText}. Full context is in the projected startup-context.md.`;
}

/**
 * The session's summary, then the memory rows of the project it runs in. The
 * projected memory file is shared by every directory, so it holds no project rows.
 * @param {HookConfig} config @param {HookPayload} input @param {string} summary
 */
function withProjectMemory(config, input, summary) {
  const cwd = isNonBlank(input.cwd) ? input.cwd : process.cwd();
  const run = runSoma(config, ["memory", "project-index", "--cwd", cwd, "--soma-home", config.somaHome], {}, 5_000);
  if (run.status !== 0) {
    process.stderr.write(`Soma project memory unavailable: ${isNonBlank(run.stderr) ? run.stderr.trim() : runFailure(run)}\n`);
    return summary;
  }
  if (isNonBlank(run.stderr)) process.stderr.write(`${run.stderr.trim()}\n`);
  return isNonBlank(run.stdout) ? `${summary}\n\n${run.stdout.trim()}` : summary;
}

/**
 * @template {HookConfig} C
 * @param {HookAdapter<C>} adapter @param {C} config @param {string} event @param {HookPayload} input
 * @returns {HookReply}
 */
function answerLifecycle(adapter, config, event, input) {
  const skipped = adapter.skipLifecycle?.(event, input, config);
  if (skipped) return skipped;
  const { stdout, failure } = runLifecycle(adapter, config, event, input);
  if (event === "session-start") {
    const path = adapter.startupContextPath(config);
    if (failure === undefined) {
      const summary = renderStartupContextSummary(writeStartupContext(path, stdout) || readStartupContext(path) || stdout);
      return contextReply("SessionStart", withProjectMemory(config, input, summary));
    }
    const hookSpecificOutput = { hookEventName: "SessionStart", additionalContext: renderStartupContextSummary(readStartupContext(path)) };
    return { stdout: { continue: true, systemMessage: "Soma lifecycle hook fell back to projected startup context.", hookSpecificOutput } };
  }
  if (failure === undefined) return { stdout: { continue: true, systemMessage: `Soma lifecycle ${event} handled.` } };
  const eventLog = join(config.somaHome, "memory", "STATE", "events.jsonl");
  return { stdout: { continue: true, systemMessage: `Soma lifecycle hook failed for ${event} (${failure}); inspect ${eventLog} for Soma context.` } };
}

/**
 * Runs one hook event and returns what to print. An event nobody handles lets the session go on.
 * @template {HookConfig} C
 * @param {HookAdapter<C>} adapter @param {string} configPath @param {string} event
 * @returns {Promise<HookReply>}
 */
export async function answerHook(adapter, configPath, event) {
  const loaded = readHookConfig(configPath);
  if (event === "pre-tool-use") requireGuardConfig(loaded, configPath, adapter.guardLists);
  const config = /** @type {C} */ (/** @type {unknown} */ (loaded));
  const input = readHookInput();
  if (event === "pre-tool-use") return answerToolCall(adapter, config, input);
  if (event === "prompt-submit") return answerPrompt(adapter, config, input);
  if (LIFECYCLE_EVENTS.includes(event)) return answerLifecycle(adapter, config, event, input);
  if (Object.hasOwn(adapter.extraEvents, event)) {
    return adapter.extraEvents[event]({
      config,
      input,
      runLifecycle: (command, timeoutMs) => runLifecycle(adapter, config, command, input, timeoutMs),
      startupSummary: () => renderStartupContextSummary(readStartupContext(adapter.startupContextPath(config))),
    });
  }
  return { stdout: { continue: true } };
}
