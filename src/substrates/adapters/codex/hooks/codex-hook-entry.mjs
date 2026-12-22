import { pathToFileURL } from "node:url";
import { homedir } from "node:os";
import { spawnSync } from "node:child_process";
import { existsSync, readFileSync, readdirSync, writeFileSync } from "node:fs";
import { isAbsolute, join } from "node:path";
import { extractInboundContentTargets, extractWriteTargets, shouldCheckPolicyTarget } from "./codex-policy-hook.mjs";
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

function runSomaCommand(config, args, env = {}, timeout = 25_000) {
  return spawnSync(config.bunPath, args, {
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
  const args = ["run", "soma", "lifecycle", event, "--soma-home", config.somaHome, "--home-dir", config.homeDir ?? homedir(), "--substrate", "codex"];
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
  const args = ["run", "soma", "algorithm", "classify", "--prompt", prompt || "", "--json", "--record", "--substrate", "codex"];
  if (typeof config.somaHome === "string" && config.somaHome.length > 0) args.push("--soma-home", config.somaHome);
  if (typeof sessionId === "string" && sessionId.trim().length > 0) args.push("--session", sessionId);
  return runSomaCommand(config, args);
}

function runSomaPolicyCheck(config, targets, action = "write") {
  const args = [
    "run",
    "soma",
    "policy",
    "check",
    "--soma-home",
    config.somaHome,
    "--substrate",
    "codex",
    "--action",
    action,
    "--targets-env",
    "SOMA_POLICY_TARGETS",
    "--record",
    "deny",
    "--json",
  ];
  for (const privateRoot of config.privateRoots || []) {
    args.push("--private-root", privateRoot);
  }

  return runSomaCommand(config, args, { SOMA_POLICY_TARGETS: JSON.stringify(targets) });
}

function runSomaInboundContentScan(config, target) {
  return runSomaCommand(config, [
    "run",
    "soma",
    "policy",
    "scan",
    "--soma-home",
    config.somaHome,
    "--substrate",
    "codex",
    "--path",
    target.filePath,
    "--record",
    "deny",
    "--json",
  ]);
}

function runSomaRuntimePolicyInspect(config, surface, payload) {
  const args = [
    "run",
    "soma",
    "policy",
    "inspect",
    "--soma-home",
    config.somaHome,
    "--substrate",
    "codex",
    "--surface",
    surface,
    "--record",
    "deny",
    "--json",
  ];
  const env = {};
  if (surface === "prompt") {
    args.push("--prompt-env", "SOMA_RUNTIME_POLICY_PROMPT");
    env.SOMA_RUNTIME_POLICY_PROMPT = payload.prompt || "";
  } else if (surface === "tool_call") {
    args.push("--tool-name", payload.toolName || "");
    args.push("--tool-input-env", "SOMA_RUNTIME_POLICY_TOOL_INPUT");
    // The permissions table gate rides on this inspection, as it does in the Claude Code guard.
    // A cwd the payload carries goes through as is, so the CLI denies a relative one.
    args.push("--permissions-cwd", typeof payload.cwd === "string" ? payload.cwd : process.cwd());
    const input = payload.input && typeof payload.input === "object" && !Array.isArray(payload.input) ? payload.input : { raw: String(payload.input || "") };
    env.SOMA_RUNTIME_POLICY_TOOL_INPUT = JSON.stringify(input);
  }

  return runSomaCommand(config, args, env);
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

function handlePreToolUse(config, input) {
  if (input.__somaParseError) {
    denyPreToolUse(`Soma policy check failed closed: malformed hook input (${input.__somaParseError})`);
  }
  const runtimeResult = runSomaRuntimePolicyInspect(config, "tool_call", {
    toolName: input.tool_name || input.toolName,
    input: input.tool_input || input.toolInput || {},
    cwd: input.cwd,
  });
  const runtimeOutput = runtimeResult.stdout || runtimeResult.stderr || "";
  if (runtimeResult.status !== 0) {
    denyPreToolUse(`Soma runtime policy inspection failed closed: ${runtimeOutput || "unknown error"}`);
  }
  let runtimeInspection;
  try {
    runtimeInspection = parseRuntimePolicyResult(runtimeOutput, "Soma runtime policy inspection");
  } catch (error) {
    denyPreToolUse(error instanceof Error ? error.message : String(error));
    return;
  }
  if (shouldBlockRuntimePolicyDecision(runtimeInspection.decision)) {
    denyPreToolUse(runtimeInspection.reason || `Soma runtime policy ${runtimeInspection.decision}.`);
    return;
  }

  const inboundTargets = extractInboundContentTargets(config, input);
  for (const target of inboundTargets) {
    const result = runSomaInboundContentScan(config, target);
    const output = result.stdout || result.stderr || "";
    if (result.status !== 0) {
      denyPreToolUse(`Soma inbound content scan failed closed: ${output || "unknown error"}`);
    }
    let scan;
    try {
      scan = JSON.parse(output);
    } catch {
      denyPreToolUse(`Soma inbound content scan returned invalid JSON: ${output || "empty output"}`);
    }
    if (!scan || typeof scan !== "object" || typeof scan.decision !== "string") {
      denyPreToolUse(`Soma inbound content scan returned unexpected structure: ${output || "empty output"}`);
    }
    if (scan.decision === "BLOCKED" || scan.decision === "HUMAN_REVIEW") {
      denyPreToolUse(`Soma inbound content ${scan.decision}: ${scan.reason || "scan did not allow this content"}`);
    }
  }
  const targets = extractWriteTargets(config, input).filter((target) => shouldCheckPolicyTarget(config, target));
  if (targets.length > 0) {
    const result = runSomaPolicyCheck(config, targets);
    const output = result.stdout || result.stderr || "";
    if (result.status !== 0) {
      denyPreToolUse(`Soma policy check failed closed: ${output || "unknown error"}`);
    }
    let policy;
    try {
      policy = JSON.parse(output);
    } catch {
      denyPreToolUse(`Soma policy check returned invalid JSON: ${output || "empty output"}`);
    }
    if (policy.decision === "deny") {
      const reason = policy.reason || "Soma private context policy denied this write.";
      denyPreToolUse(reason);
    }
  }
  const vsaReason = vsaGateDenyReason(config, input);
  if (vsaReason) denyPreToolUse(vsaReason);
  emitAndExit({ continue: true });
}

// Read-the-VSA gate (core: src/policy/vsa-read-gate.ts). Last, so a read of
// VSA.md records its receipt only when every other check allowed it. Only a
// file edit or a call that names VSA.md can change the gate's answer, so other
// calls skip the spawn; the core decides the rest.
const VSA_GATE_EDIT_TOOLS = new Set(["Edit", "Write", "MultiEdit", "apply_patch"]);

function vsaGateDenyReason(config, input) {
  const sessionId = typeof input.session_id === "string" && input.session_id.trim().length > 0 ? input.session_id : undefined;
  if (!sessionId) return undefined;

  const toolName = input.tool_name || input.toolName || "";
  const toolInput = input.tool_input || input.toolInput || {};
  const serialized = JSON.stringify(toolInput);
  const mayChangeAnswer = VSA_GATE_EDIT_TOOLS.has(toolName) || serialized.includes("VSA.md");
  if (!mayChangeAnswer) return undefined;

  const cwd = typeof input.cwd === "string" && input.cwd.trim().length > 0 ? input.cwd : process.cwd();
  const args = [
    "run", "soma", "vsa", "gate",
    "--soma-home", config.somaHome,
    "--cwd", cwd,
    "--tool-name", toolName,
    "--tool-input-env", "SOMA_VSA_GATE_TOOL_INPUT",
    "--session-id", sessionId,
    "--json",
  ];
  const result = runSomaCommand(config, args, { SOMA_VSA_GATE_TOOL_INPUT: serialized });
  const output = result.stdout || result.stderr || "";
  if (result.status !== 0) return `Soma VSA gate failed closed: ${output || "unknown error"}`;

  let gate;
  try {
    gate = JSON.parse(output);
  } catch (error) {
    return `Soma VSA gate returned invalid JSON (${error instanceof Error ? error.message : String(error)}): ${output || "empty output"}`;
  }
  if (!gate || (gate.decision !== "allow" && gate.decision !== "deny")) return `Soma VSA gate returned unexpected structure: ${output}`;
  return gate.decision === "deny" ? gate.reason || "Soma VSA gate denied this edit." : undefined;
}

function handlePromptSubmit(config, input) {
  const runtimeResult = runSomaRuntimePolicyInspect(config, "prompt", { prompt: input.prompt });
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

export function runCodexHook(config, event = process.argv[2], input = readHookInput()) {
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
