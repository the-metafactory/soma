import { pathToFileURL } from "node:url";
import { homedir } from "node:os";
import { spawnSync } from "node:child_process";
import { existsSync, readFileSync, readdirSync, writeFileSync } from "node:fs";
import { isAbsolute, join } from "node:path";
// __SOMA_HOOK_MODULE_IMPORTS__

const ROLLOUT_NAME = /^rollout-\d{4}-\d{2}-\d{2}T\d{2}-\d{2}-\d{2}-(.+)\.jsonl$/;

// __SOMA_PROMPT_SUBMIT_EXTENSION_START__
function runSomaFeedbackCapture(config, prompt) {
  void config;
  void prompt;
}
// __SOMA_PROMPT_SUBMIT_EXTENSION_END__

function readHookInput() {
  try {
    const parsed = JSON.parse(readFileSync(0, "utf8"));
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
      return { __somaParseError: "hook input must be a JSON object" };
    }
    return parsed;
  } catch (error) {
    return { __somaParseError: error instanceof Error ? error.message : String(error) };
  }
}

// Codex stops a SessionEnd hook after 3 s, together with its children. Giving up
// before that leaves time to say why. Tests set `sessionDigestTimeoutMs` in the
// hook config, so a loaded host does not decide their outcome.
const SESSION_DIGEST_TIMEOUT_MS = 2_500;

// The file the trusted repo's own `scripts.soma` names, as `bun <file>`. `bun run
// soma` is no substitute: without such a script it runs whatever `soma` is on
// PATH (#1498). A relative repo would name a folder of the session's project.
function resolveSomaEntrypoint(repo) {
  const manifest = join(repo, "package.json");
  // Windows calls `\soma` absolute, but it names a folder of whichever drive the session is on.
  const anchored = process.platform !== "win32" || /^(?:[a-z]:|\\)\\/i.test(manifest);
  if (!isAbsolute(repo) || !anchored) throw new Error(`the repo path "${repo}" is not absolute`);
  const script = JSON.parse(readFileSync(manifest, "utf8"))?.scripts?.soma;
  const file = typeof script === "string" ? /^bun (?!-)(\S+\.[cm]?[jt]s)$/.exec(script)?.[1] : undefined;
  if (!file) throw new Error(`${repo} declares no \`bun <file>\` soma script`);
  return join(repo, file);
}

function runSomaCommand(config, args, env = {}, timeout = 25_000) {
  let entrypoint;
  try {
    entrypoint = resolveSomaEntrypoint(config.trustedSomaRepo);
  } catch (error) {
    return { status: 1, stdout: "", stderr: `trusted soma repo unusable: ${error instanceof Error ? error.message : String(error)}` };
  }
  return spawnSync(config.bunPath, [entrypoint, ...args], {
    cwd: config.trustedSomaRepo,
    encoding: "utf8",
    timeout,
    env: { ...process.env, ...env },
  });
}

function subdirectories(folder, name) {
  return readdirSync(folder, { withFileTypes: true })
    .filter((entry) => entry.isDirectory() && name.test(entry.name))
    .map((entry) => join(folder, entry.name))
    .sort()
    .reverse();
}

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

function runSomaLifecycle(config, event, input) {
  const CODEX_SESSION_END_WORK_REGISTRY_LOCK_TIMEOUT_MS = 1_000;
  const sessionId = typeof input.session_id === "string" && input.session_id.trim().length > 0 ? input.session_id : undefined;
  const args = ["lifecycle", event, "--soma-home", config.somaHome, "--home-dir", config.homeDir ?? homedir(), "--substrate", "codex"];
  if (sessionId) {
    args.push("--session-id", sessionId);
  }
  if (typeof input.cwd === "string" && input.cwd.trim().length > 0) {
    args.push("--cwd", input.cwd);
  } else if (typeof process.cwd() === "string" && process.cwd().trim().length > 0) {
    args.push("--cwd", process.cwd());
  }
  if (event === "session-end" && sessionId) {
    args.push("--work-registry-lock-timeout-ms", String(CODEX_SESSION_END_WORK_REGISTRY_LOCK_TIMEOUT_MS));
  }
  if (event === "session-digest" && sessionId) {
    const transcript = resolveSessionTranscript(config, input, sessionId);
    if (transcript) {
      args.push("--transcript", transcript);
    }
  }

  return runSomaCommand(config, args, {}, event === "session-digest" ? (config.sessionDigestTimeoutMs ?? SESSION_DIGEST_TIMEOUT_MS) : undefined);
}

function lifecycleFailureDetail(result) {
  if (typeof result?.error?.code === "string" && result.error.code.length > 0) {
    return `command error ${result.error.code}`;
  }
  if (typeof result?.status === "number") return `exit status ${result.status}`;
  if (typeof result?.signal === "string" && result.signal.length > 0) return `terminated by ${result.signal}`;
  return "unknown child failure";
}

// `--record` appends one `soma judge` ledger line (a prompt hash, never the
// prompt), as the Claude Code mode hook does. The CLI swallows a failed write,
// so it never changes the classification; a write that stalls delays it until
// the subprocess timeout, after which this hook reports the failure as usual.
function runSomaClassification(config, prompt, sessionId) {
  const args = ["algorithm", "classify", "--prompt", prompt || "", "--json", "--record", "--substrate", "codex"];
  if (typeof config.somaHome === "string" && config.somaHome.length > 0) args.push("--soma-home", config.somaHome);
  if (typeof sessionId === "string" && sessionId.trim().length > 0) args.push("--session", sessionId);
  return runSomaCommand(config, args);
}

function runSomaPromptInspection(config, prompt) {
  const args = [
    "policy",
    "inspect",
    "--soma-home",
    config.somaHome,
    "--substrate",
    "codex",
    "--surface",
    "prompt",
    "--record",
    "deny",
    "--json",
    "--prompt-env",
    "SOMA_RUNTIME_POLICY_PROMPT",
  ];
  return runSomaCommand(config, args, { SOMA_RUNTIME_POLICY_PROMPT: prompt || "" });
}

// Every check a tool call must pass runs in this one command
// (src/policy/tool-policy-guard.ts). Tests set `toolGuardTimeoutMs`.
function runSomaToolGuard(config, call) {
  const args = [
    "policy",
    "guard",
    "--soma-home",
    config.somaHome,
    "--substrate",
    "codex",
    "--tool-name",
    call.toolName,
    "--tool-input-env",
    "SOMA_RUNTIME_POLICY_TOOL_INPUT",
    "--cwd",
    call.cwd,
    ...config.privateRoots.flatMap((privateRoot) => ["--private-root", privateRoot]),
    "--record",
    "deny",
    "--json",
  ];
  const env = { SOMA_RUNTIME_POLICY_TOOL_INPUT: JSON.stringify(call.toolInput), SOMA_SESSION_ID: call.sessionId };
  return runSomaCommand(config, args, env, config.toolGuardTimeoutMs);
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

function denyPromptSubmit(reason) {
  emitAndExit({
    continue: false,
    stopReason: reason,
    hookSpecificOutput: {
      hookEventName: "UserPromptSubmit",
      decision: "block",
      reason,
    },
  });
}

function parseRuntimePolicyResult(output, failurePrefix) {
  let inspection;
  try {
    inspection = JSON.parse(output);
  } catch {
    throw new Error(`${failurePrefix} returned invalid JSON: ${output || "empty output"}`);
  }
  if (!inspection || typeof inspection !== "object" || typeof inspection.decision !== "string") {
    throw new Error(`${failurePrefix} returned unexpected structure: ${output || "empty output"}`);
  }
  return inspection;
}

function shouldBlockRuntimePolicyDecision(decision) {
  // Codex PreToolUse has no portable "ask principal" shape here, so Soma's
  // substrate-neutral ask decision projects to a denial with an approval reason.
  return decision === "deny" || decision === "ask";
}

function parseClassification(output) {
  try {
    return JSON.parse(output);
  } catch {
    // Fall through for older Soma CLIs that render key-value text.
  }

  const fields = {};
  for (const line of output.split("\n")) {
    const separator = line.indexOf(": ");
    if (separator === -1) continue;
    fields[line.slice(0, separator)] = line.slice(separator + 2).trim();
  }
  return fields;
}

function shouldPrimeAlgorithmRendering(classification) {
  const mode = (classification.mode || "").toLowerCase();
  return mode === "algorithm" && classification.effort && classification.effort !== "E1" && classification.effort !== "none";
}

function algorithmPromptHookOutput(classification) {
  const mode = (classification.mode || "algorithm").toUpperCase();
  const effort = classification.effort && classification.effort !== "none" ? classification.effort : "";
  const source = classification.source || "unknown";
  const label = effort ? `${mode} ${effort}` : mode;

  if (!shouldPrimeAlgorithmRendering(classification)) {
    return { continue: true };
  }

  return {
    continue: true,
    hookSpecificOutput: {
      hookEventName: "UserPromptSubmit",
      additionalContext: [
        `Soma: ${label} (${source}). This prompt classified as ALGORITHM.`,
        'Use the seven-phase rendering contract from `~/.codex/skills/the-algorithm/SKILL.md`.',
        "Emit each phase banner verbatim before producing that phase's content.",
      ].join("\n"),
    },
  };
}

function writeProjectedStartupContext(output) {
  const marker = "# Soma Startup Context";
  const index = output.indexOf(marker);
  if (index === -1) return undefined;
  const context = output.slice(index).trim();
  writeFileSync(`${process.env.HOME}/.codex/memories/soma/startup-context.md`, `${context}\n`, "utf8");
  return context;
}

function readProjectedStartupContext() {
  try {
    return readFileSync(`${process.env.HOME}/.codex/memories/soma/startup-context.md`, "utf8").trim();
  } catch {
    return undefined;
  }
}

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

// A patch may arrive as bare text, which the guard knows as `{ raw }`. Any other
// input that is not an object is refused: the guard would find no target in it.
function readToolInput(toolName, native) {
  if (typeof native === "string" && toolName === "apply_patch") return { raw: native };
  if (typeof native !== "object" || Array.isArray(native)) throw new Error(`the input of ${toolName} is not a JSON object`);
  if (toolName === "apply_patch" && "raw" in native) throw new Error("a patch object may not pose as patch text under `raw`");
  return native;
}

function readToolCall(input) {
  if (input.__somaParseError) throw new Error(`malformed hook input (${input.__somaParseError})`);
  const toolName = input.tool_name || input.toolName;
  if (typeof toolName !== "string" || toolName.trim().length === 0) throw new Error("the hook input names no tool");
  return {
    toolName,
    toolInput: readToolInput(toolName, input.tool_input || input.toolInput || {}),
    // A cwd the payload carries goes through as is, so the guard denies a relative one.
    cwd: typeof input.cwd === "string" ? input.cwd : process.cwd(),
    // Empty when the payload has none, so an inherited SOMA_SESSION_ID never stands in for it.
    sessionId: typeof input.session_id === "string" ? input.session_id : "",
  };
}

function readGuardAnswer(result) {
  if (result.error || result.status !== 0) {
    const output = [result.error?.message, result.stderr, result.stdout].filter(Boolean).join("\n");
    throw new Error(output || lifecycleFailureDetail(result));
  }
  const answer = JSON.parse(result.stdout);
  if (!["allow", "alert", "ask", "deny"].includes(answer?.decision)) throw new Error(`unexpected answer: ${result.stdout}`);
  return answer;
}

function handlePreToolUse(config, input) {
  let answer;
  try {
    answer = readGuardAnswer(runSomaToolGuard(config, readToolCall(input)));
  } catch (error) {
    denyPreToolUse(`Soma policy guard failed closed: ${error instanceof Error ? error.message : String(error)}`);
    return;
  }
  if (shouldBlockRuntimePolicyDecision(answer.decision)) {
    denyPreToolUse(answer.reason || `Soma policy guard ${answer.decision}.`);
    return;
  }
  emitAndExit({ continue: true, ...(answer.warning ? { systemMessage: answer.warning } : {}) });
}

function handlePromptSubmit(config, input) {
  const runtimeResult = runSomaPromptInspection(config, input.prompt);
  const runtimeOutput = runtimeResult.stdout || runtimeResult.stderr || "";
  if (runtimeResult.status !== 0) {
    denyPromptSubmit(`Soma runtime policy inspection failed closed: ${runtimeOutput || "unknown error"}`);
  }
  let runtimeInspection;
  try {
    runtimeInspection = parseRuntimePolicyResult(runtimeOutput, "Soma runtime policy inspection");
  } catch (error) {
    denyPromptSubmit(error instanceof Error ? error.message : String(error));
    return;
  }
  if (shouldBlockRuntimePolicyDecision(runtimeInspection.decision)) {
    denyPromptSubmit(runtimeInspection.reason || `Soma runtime policy ${runtimeInspection.decision}.`);
    return;
  }

  runSomaFeedbackCapture(config, input.prompt);
  const result = runSomaClassification(config, input.prompt, input.session_id);
  if (result.status !== 0) {
    emitAndExit({
      continue: true,
      hookSpecificOutput: {
        hookEventName: "UserPromptSubmit",
        additionalContext: `Soma prompt classification failed; if this prompt is substantial, use the-algorithm manually. ${result.stderr || result.stdout || ""}`,
      },
    });
  }
  emitAndExit(algorithmPromptHookOutput(parseClassification(result.stdout)));
}

function handleLifecycleEvent(config, event, input) {
  const result = runSomaLifecycle(config, event, input);

  // Codex reads no output from a SessionEnd hook; it reports a failed exit.
  if (event === "session-digest" && result.status !== 0) {
    process.stderr.write(`Soma session digest failed (${lifecycleFailureDetail(result)})\n`);
    process.exit(1);
  }

  if (result.status !== 0) {
    if (event === "session-start") {
      const context = readProjectedStartupContext();
      emitAndExit({
        continue: true,
        systemMessage: "Soma lifecycle hook fell back to projected startup context.",
        hookSpecificOutput: {
          hookEventName: "SessionStart",
          additionalContext: renderStartupContextSummary(context),
        },
      });
    }

    const eventLog = join(config.somaHome, "memory", "STATE", "events.jsonl");
    emitAndExit({
      continue: true,
      systemMessage: `Soma lifecycle hook failed for ${event} (${lifecycleFailureDetail(result)}); inspect ${eventLog} for Soma context.`,
    });
  }

  if (event === "session-start") {
    const context = writeProjectedStartupContext(result.stdout) || readProjectedStartupContext();
    emitAndExit({
      continue: true,
      hookSpecificOutput: {
        hookEventName: "SessionStart",
        additionalContext: renderStartupContextSummary(context || result.stdout),
      },
    });
  }

  emitAndExit({ continue: true, systemMessage: `Soma lifecycle ${event} handled.` });
}

function isNonEmptyString(value) {
  return typeof value === "string" && value.trim().length > 0;
}

function readHookConfig(path) {
  let config;
  try {
    config = JSON.parse(readFileSync(path, "utf8"));
  } catch (error) {
    throw new Error(`cannot read ${path}: ${error instanceof Error ? error.message : String(error)}`, { cause: error });
  }
  if (!config || typeof config !== "object" || Array.isArray(config)) throw new Error(`${path} is not a JSON object`);
  return config;
}

// Only a tool call needs every field: without its private roots the guard protects fewer folders.
function requireGuardConfig(config, path) {
  const missing = ["somaHome", "trustedSomaRepo", "bunPath"].filter((field) => !isNonEmptyString(config[field]));
  const { privateRoots } = config;
  if (!Array.isArray(privateRoots) || privateRoots.length === 0 || !privateRoots.every(isNonEmptyString)) missing.push("privateRoots");
  if (missing.length > 0) throw new Error(`${path} has no usable ${missing.join(", ")}`);
}

// Codex runs a tool call whose hook crashes, so an error on a tool call must end in a printed deny.
function reportHookFailure(event, error) {
  const detail = error instanceof Error ? error.message : String(error);
  if (event === "pre-tool-use") denyPreToolUse(`Soma policy guard failed closed: ${detail}`);
  // Codex reads no output from a SessionEnd hook; it reports a failed exit.
  if (event === "session-digest") {
    process.stderr.write(`Soma hook ${event} failed: ${detail}\n`);
    process.exit(1);
  }
  emitAndExit({ continue: true, systemMessage: `Soma hook ${event} failed: ${detail}` });
}

export function runCodexHook(configPath, event = process.argv[2]) {
  try {
    const config = readHookConfig(configPath);
    if (event === "pre-tool-use") requireGuardConfig(config, configPath);
    return dispatchCodexEvent(config, event, readHookInput());
  } catch (error) {
    return reportHookFailure(event, error);
  }
}

function dispatchCodexEvent(config, event, input) {
  if (event === "post-tool-use") {
    return import(pathToFileURL(join(config.somaHome, "runtime/tool-nudges.mjs")).href).then(({ postToolUseNudgeOutput }) => {
      const output = postToolUseNudgeOutput(config.somaHome, input.tool_name ?? input.toolName, input.tool_input ?? input.toolInput);
      if (output) console.log(output);
    }).catch((error) => {
      process.stderr.write(`Soma tool nudge failed: ${error instanceof Error ? error.message : String(error)}\n`);
    });
  }
  if (event === "pre-tool-use") {
    handlePreToolUse(config, input);
  } else if (event === "prompt-submit") {
    handlePromptSubmit(config, input);
  } else if (event === "session-start" || event === "algorithm-updated" || event === "session-end" || event === "session-digest") {
    handleLifecycleEvent(config, event, input);
  }

  console.log(JSON.stringify({ continue: true }));
}
