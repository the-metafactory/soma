#!/usr/bin/env bun
// Soma lifecycle and fail-closed policy enforcement hook for Antigravity.
//
// SECURITY INVARIANT: Antigravity's PreToolUse and PreInvocation handlers are
// FAIL-CLOSED for policy enforcement. Every error path — missing/corrupt
// config, malformed JSON, worker load failure, timeout, or unexpected output —
// denies the tool call or terminates invocation 0 cleanly with exit 0.
import { spawnSync } from "node:child_process";
import { randomUUID } from "node:crypto";
import { mkdirSync, readFileSync, renameSync, statSync, unlinkSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, isAbsolute, join } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { normalizeAntigravityToolCall } from "./soma-policy-normalize.mjs";

const GUARD_TIMEOUT_MS = 25_000;
const CLASSIFY_TIMEOUT_MS = 3_000;
const LIFECYCLE_TIMEOUT_MS = 25_000;
const MAX_STARTUP_CONTEXT_CHARS = 8_000;
const GUARD_UNAVAILABLE = "Soma policy guard UNAVAILABLE (fail-closed — this is not a policy denial)";

function hookDir() {
  return dirname(fileURLToPath(import.meta.url));
}

function errorMessage(error) {
  return error instanceof Error ? error.message : String(error);
}

function isUsablePath(value) {
  return typeof value === "string" && value.trim().length > 0;
}

function isPlainObject(value) {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

function isAbsentError(error) {
  return error !== null && typeof error === "object" && "code" in error && (error.code === "ENOENT" || error.code === "ENOTDIR");
}

function readConfig() {
  try {
    const parsed = JSON.parse(readFileSync(join(hookDir(), "soma-lifecycle.config.json"), "utf8"));
    if (!isPlainObject(parsed)) {
      return { error: `config is ${Array.isArray(parsed) ? "an array" : parsed === null ? "null" : typeof parsed}, not an object` };
    }
    return parsed;
  } catch (error) {
    return { error: errorMessage(error) };
  }
}

function isValidConfig(config) {
  return !config.error && isUsablePath(config.somaHome) && isUsablePath(config.trustedSomaRepo);
}

function readHookInput() {
  try {
    const raw = readFileSync(0, "utf8");
    if (raw.trim().length === 0) return { __somaParseError: "empty hook input" };
    const parsed = JSON.parse(raw);
    if (!isPlainObject(parsed)) return { __somaParseError: "hook input must be a JSON object" };
    return parsed;
  } catch (error) {
    return { __somaParseError: errorMessage(error) };
  }
}

function emitAndExit(payload) {
  console.log(JSON.stringify(payload));
  process.exit(0);
}

function unavailable(detail) {
  return `${GUARD_UNAVAILABLE}: ${detail}`;
}

function runWorker(workerPath, message, trustedSomaRepo, timeoutMs) {
  return new Promise((resolve) => {
    let hookCwd;
    let worker;
    let timer;
    let settled = false;
    const settle = (outcome) => {
      if (settled) return;
      let result = outcome;
      settled = true;
      clearTimeout(timer);
      if (worker !== undefined) worker.terminate();
      try {
        if (hookCwd !== undefined) process.chdir(hookCwd);
      } catch (error) {
        // A throw here would escape the awaiting handler and exit without a deny.
        if (!isAbsentError(error)) result = { error: `failed to restore the working directory: ${errorMessage(error)}` };
      }
      resolve(result);
    };
    try {
      hookCwd = process.cwd();
      process.chdir(trustedSomaRepo);
      timer = setTimeout(() => settle({ error: `timed out after ${timeoutMs} ms` }), timeoutMs);
      worker = new Worker(workerPath);
      worker.onmessage = (event) => settle(event.data);
      worker.onerror = (event) => settle({ error: event.message || "worker failed to load" });
      worker.addEventListener("close", () => settle({ error: "worker exited without a response" }));
      worker.postMessage(message);
    } catch (error) {
      settle({ error: errorMessage(error) });
    }
  });
}

function parseInspection(output) {
  let inspection;
  try {
    inspection = JSON.parse(output);
  } catch (error) {
    throw new Error(`returned invalid JSON (${errorMessage(error)}): ${output || "empty output"}`, { cause: error });
  }
  if (!isPlainObject(inspection) || typeof inspection.decision !== "string") {
    throw new Error(`returned unexpected structure: ${output || "empty output"}`);
  }
  return inspection;
}

function parseJsonSafe(raw) {
  try {
    return JSON.parse(raw);
  } catch (error) {
    void error;
    return undefined;
  }
}

// The file the trusted repo's own `scripts.soma` names, as `bun <file>` (the rule
// Codex has since #1498). A script with options would name another file first, and
// a relative repo would name a folder below the hook's own directory.
function resolveSomaEntrypoint(repo) {
  // Windows calls `\soma` absolute, but it names a folder of whichever drive the session is on.
  const anchored = process.platform !== "win32" || /^(?:[a-z]:|\\)\\/i.test(join(repo));
  if (!isAbsolute(repo) || !anchored) throw new Error(`the repo path "${repo}" is not absolute`);
  const script = JSON.parse(readFileSync(join(repo, "package.json"), "utf8"))?.scripts?.soma;
  const file = typeof script === "string" ? /^bun (?!-)(\S+\.[cm]?[jt]s)$/.exec(script)?.[1] : undefined;
  if (!file) throw new Error(`${repo} declares no \`bun <file>\` soma script`);
  return join(repo, file);
}

function trustedEntrypoint(config) {
  try {
    return resolveSomaEntrypoint(config.trustedSomaRepo);
  } catch (error) {
    throw new Error(`trusted soma repo unusable: ${errorMessage(error)}`, { cause: error });
  }
}

function runSomaLifecycle(config, event, extraArgs) {
  const entrypoint = trustedEntrypoint(config);
  const bunBin = isUsablePath(config.bunPath) ? config.bunPath : process.execPath;
  const homeDir = isUsablePath(config.homeDir) ? config.homeDir : homedir();
  const args = [
    entrypoint,
    "lifecycle",
    event,
    "--substrate",
    "antigravity",
    "--soma-home",
    config.somaHome,
    "--home-dir",
    homeDir,
    "--work-registry-lock-timeout-ms",
    "1000",
    ...extraArgs,
  ];
  return spawnSync(bunBin, args, {
    cwd: config.trustedSomaRepo,
    encoding: "utf8",
    timeout: LIFECYCLE_TIMEOUT_MS,
  });
}

function extractBoundedStartupContext(stdout) {
  if (typeof stdout !== "string") return "";
  const marker = "# Soma Startup Context";
  const index = stdout.indexOf(marker);
  if (index === -1) return "";
  const context = stdout.slice(index).trim();
  if (context.length <= MAX_STARTUP_CONTEXT_CHARS) return context;
  return `${context.slice(0, MAX_STARTUP_CONTEXT_CHARS).trimEnd()}\n... (truncated)`;
}

// The projected memory file is shared by every directory, so it holds no project rows.
function projectMemory(config, cwd) {
  if (!isUsablePath(cwd)) return "";
  const bunBin = isUsablePath(config.bunPath) ? config.bunPath : process.execPath;
  const run = spawnSync(bunBin, [trustedEntrypoint(config), "memory", "project-index", "--cwd", cwd, "--soma-home", config.somaHome], {
    cwd: config.trustedSomaRepo,
    encoding: "utf8",
    timeout: 5_000,
  });
  if (run.status === 0) {
    if (run.stderr.trim().length > 0) process.stderr.write(`${run.stderr.trim()}\n`);
    return run.stdout.trim();
  }
  process.stderr.write(`Soma project memory unavailable: ${run.error?.message ?? (run.stderr.trim() || `exit status ${run.status ?? run.signal}`)}\n`);
  return "";
}

function renderModeContext(classification) {
  if (!isPlainObject(classification) || classification.source !== "explicit" || typeof classification.effort !== "string") {
    return "";
  }
  const reason = typeof classification.reason === "string" && classification.reason.length > 0
    ? classification.reason
    : "No classifier reason returned.";
  return [
    `Soma MODE: ALGORITHM ${classification.effort} (explicit).`,
    `Classifier reason: ${reason}`,
    `Use the Algorithm rendering contract for ${classification.effort} work.`,
  ].join("\n");
}

function renderCardHint(config, classification) {
  const card = classification?.card;
  if (typeof card !== "string" || !/^[a-z][a-z-]*$/.test(card)) return "";
  if (!isUsablePath(config.somaHome)) return "";
  const path = join(config.somaHome, "skills", "playbooks", "references", `${card}.md`);
  try {
    if (!statSync(path).isFile()) return "";
  } catch (error) {
    if (isAbsentError(error)) return "";
    throw error;
  }
  return `Playbook hint: ${card}. If the task fits, read ${path}; it states what the work must satisfy.`;
}

function nudgeStorePath(artifactDirectoryPath) {
  return join(artifactDirectoryPath, "scratch", ".soma_nudges.json");
}

function readNudgeStore(path) {
  try {
    const parsed = JSON.parse(readFileSync(path, "utf8"));
    return isPlainObject(parsed) ? parsed : {};
  } catch (error) {
    if (isAbsentError(error) || error instanceof SyntaxError) return {};
    throw error;
  }
}

function writeNudgeStoreAtomic(path, store) {
  mkdirSync(dirname(path), { recursive: true });
  const tempPath = `${path}.${process.pid}.${randomUUID()}.tmp`;
  writeFileSync(tempPath, `${JSON.stringify(store)}\n`, "utf8");
  renameSync(tempPath, path);
}

function appendBufferedNudges(artifactDirectoryPath, conversationId, lines) {
  if (!isUsablePath(artifactDirectoryPath) || !isUsablePath(conversationId) || lines.length === 0) return;
  const path = nudgeStorePath(artifactDirectoryPath);
  const store = readNudgeStore(path);
  const existing = Array.isArray(store[conversationId])
    ? store[conversationId].filter((line) => typeof line === "string" && line.length > 0)
    : [];
  const merged = [...new Set([...existing, ...lines])];
  if (merged.length === 0) return;
  store[conversationId] = merged;
  writeNudgeStoreAtomic(path, store);
}

/** Every line an installed nudge rule can produce. */
function knownNudgeLines(somaHome) {
  const rules = JSON.parse(readFileSync(join(somaHome, "runtime", "tool-nudges.json"), "utf8"));
  if (!Array.isArray(rules)) throw new Error("Soma tool nudge rules must be an array");
  return new Set(
    rules
      .filter((rule) => isPlainObject(rule) && typeof rule.text === "string" && typeof rule.file === "string")
      .map((rule) => rule.text.replaceAll("{path}", join(somaHome, rule.file))),
  );
}

/** The store sits where the model can write, so only lines an installed rule produces are returned. */
function drainBufferedNudges(somaHome, artifactDirectoryPath, conversationId) {
  if (!isUsablePath(artifactDirectoryPath) || !isUsablePath(conversationId)) return "";
  const path = nudgeStorePath(artifactDirectoryPath);
  const store = readNudgeStore(path);
  const pending = Array.isArray(store[conversationId])
    ? store[conversationId].filter((line) => typeof line === "string" && line.length > 0)
    : [];
  if (!Object.hasOwn(store, conversationId)) return "";
  const remaining = Object.fromEntries(Object.entries(store).filter(([key]) => key !== conversationId));
  if (Object.keys(remaining).length === 0) {
    try {
      unlinkSync(path);
    } catch (error) {
      if (!isAbsentError(error)) throw error;
    }
  } else {
    writeNudgeStoreAtomic(path, remaining);
  }
  if (pending.length === 0) return "";
  const known = knownNudgeLines(somaHome);
  return pending.filter((line) => known.has(line)).join("\n");
}

async function handlePreToolUse(config, input) {
  const denyUnavailable = (detail) => emitAndExit({ decision: "deny", reason: unavailable(detail) });
  try {
    if (!isValidConfig(config)) {
      denyUnavailable(`invalid config (${config.error || "missing or empty fields"}).`);
      return;
    }
    if (input.__somaParseError) {
      denyUnavailable(`${input.__somaParseError}.`);
      return;
    }
    // The guard worker comes from this repo too, so a repo that fails the rule may not answer.
    trustedEntrypoint(config);
    const normalized = normalizeAntigravityToolCall(input.toolCall);
    const cwd = isUsablePath(input.cwd) ? input.cwd : undefined;
    const args = [
      "policy",
      "guard",
      "--soma-home",
      config.somaHome,
      "--substrate",
      "antigravity",
      "--tool-name",
      normalized.toolName,
      "--tool-input-env",
      "SOMA_RUNTIME_POLICY_TOOL_INPUT",
      "--record",
      "deny",
      "--json",
    ];
    if (cwd !== undefined) args.push("--cwd", cwd);
    const env = { SOMA_RUNTIME_POLICY_TOOL_INPUT: JSON.stringify(normalized.toolInput) };
    // The read-the-VSA stage keys its receipt on the session (vsa-read-gate.ts).
    if (isUsablePath(input.conversationId)) env.SOMA_SESSION_ID = input.conversationId;

    const result = await runWorker(
      join(config.trustedSomaRepo, "src", "cli", "policy-worker.ts"),
      { args, env },
      config.trustedSomaRepo,
      GUARD_TIMEOUT_MS,
    );
    if (result?.error !== undefined) {
      denyUnavailable(`runtime policy inspection failed: ${result.error || "unknown error"}.`);
      return;
    }
    const inspection = parseInspection(result?.output || "");
    if (inspection.decision === "allow" || inspection.decision === "alert") {
      emitAndExit({ decision: "allow", ...(inspection.warning ? { reason: inspection.warning } : {}) });
      return;
    }
    if (inspection.decision === "deny") {
      emitAndExit({ decision: "deny", reason: inspection.reason || "Soma runtime policy deny." });
      return;
    }
    if (inspection.decision === "ask") {
      emitAndExit({ decision: "force_ask", reason: inspection.reason || "Soma policy requires principal confirmation." });
      return;
    }
    denyUnavailable(`unexpected policy decision: ${inspection.decision}.`);
  } catch (error) {
    denyUnavailable(`guard failed unexpectedly: ${errorMessage(error)}.`);
  }
}

async function handlePreInvocation(config, input) {
  const terminateWithError = (message) =>
    emitAndExit({
      injectSteps: [{ errorMessage: { userMessage: message } }],
      terminationBehavior: "terminate",
    });

  if (input.__somaParseError) {
    terminateWithError(unavailable(`${input.__somaParseError}.`));
    return;
  }

  if (!Number.isInteger(input.invocationNum) || input.invocationNum < 0) {
    terminateWithError(unavailable("missing or invalid invocationNum."));
    return;
  }

  if (input.invocationNum === 0) {
    try {
      if (!isValidConfig(config)) {
        terminateWithError(unavailable(`invalid config (${config.error || "missing or empty fields"}).`));
        return;
      }
      if (typeof input.lastUserInput !== "string") {
        terminateWithError(unavailable("missing or invalid lastUserInput."));
        return;
      }
      trustedEntrypoint(config);
      const prompt = input.lastUserInput;
      const guardResult = await runWorker(
        join(config.trustedSomaRepo, "src", "cli", "policy-worker.ts"),
        {
          args: [
            "policy",
            "inspect",
            "--soma-home",
            config.somaHome,
            "--substrate",
            "antigravity",
            "--surface",
            "prompt",
            "--prompt-env",
            "SOMA_RUNTIME_POLICY_PROMPT",
            "--record",
            "deny",
            "--json",
          ],
          env: { SOMA_RUNTIME_POLICY_PROMPT: prompt },
        },
        config.trustedSomaRepo,
        GUARD_TIMEOUT_MS,
      );
      if (guardResult?.error !== undefined) {
        terminateWithError(unavailable(`runtime policy inspection failed: ${guardResult.error || "unknown error"}.`));
        return;
      }
      const inspection = parseInspection(guardResult?.output || "");
      if (inspection.decision === "deny" || inspection.decision === "ask") {
        terminateWithError(inspection.reason || `Soma runtime policy ${inspection.decision}.`);
        return;
      }
      if (inspection.decision !== "allow" && inspection.decision !== "alert") {
        terminateWithError(unavailable(`unexpected policy decision: ${inspection.decision}.`));
        return;
      }

      if (prompt.trim().length === 0) {
        emitAndExit({});
        return;
      }

      const classifyArgs = [
        "algorithm",
        "classify",
        "--prompt",
        prompt,
        "--json",
        "--record",
        "--substrate",
        "antigravity",
        "--soma-home",
        config.somaHome,
      ];
      if (isUsablePath(input.conversationId)) classifyArgs.push("--session", input.conversationId);

      const classifyResult = await runWorker(
        join(config.trustedSomaRepo, "src", "cli", "mode-classifier-worker.ts"),
        { args: classifyArgs },
        config.trustedSomaRepo,
        CLASSIFY_TIMEOUT_MS,
      );
      if (classifyResult?.error !== undefined) {
        emitAndExit({});
        return;
      }
      const classification = parseJsonSafe(classifyResult?.output || "");
      if (!isPlainObject(classification)) {
        emitAndExit({});
        return;
      }
      const message = [renderModeContext(classification), renderCardHint(config, classification)]
        .filter((part) => part.length > 0)
        .join("\n");
      emitAndExit(message.length > 0 ? { injectSteps: [{ systemMessage: { systemMessage: message } }] } : {});
      return;
    } catch (error) {
      terminateWithError(unavailable(`prompt guard failed unexpectedly: ${errorMessage(error)}.`));
      return;
    }
  }

  if (isValidConfig(config)) {
    try {
      const nudgesText = drainBufferedNudges(config.somaHome, input.artifactDirectoryPath, input.conversationId);
      if (nudgesText.length > 0) {
        emitAndExit({ injectSteps: [{ systemMessage: { systemMessage: nudgesText } }] });
        return;
      }
    } catch (error) {
      process.stderr.write(`Soma nudge drain failed: ${errorMessage(error)}\n`);
    }
  }

  emitAndExit({});
}

async function handlePostToolUse(config, input) {
  try {
    if (!input.__somaParseError && isValidConfig(config) && isPlainObject(input.toolCall)) {
      const normalized = normalizeAntigravityToolCall(input.toolCall);
      const { toolNudgeLines } = await import(pathToFileURL(join(config.somaHome, "runtime", "tool-nudges.mjs")).href);
      if (typeof toolNudgeLines === "function") {
        const lines = toolNudgeLines(config.somaHome, normalized.toolName, normalized.toolInput);
        if (Array.isArray(lines) && lines.length > 0) {
          appendBufferedNudges(input.artifactDirectoryPath, input.conversationId, lines);
        }
      }
    }
  } catch (error) {
    if (!isAbsentError(error)) {
      process.stderr.write(`Soma tool nudge failed: ${errorMessage(error)}\n`);
    }
  }
  emitAndExit({});
}

function handleSessionStart(config, input) {
  try {
    if (!input.__somaParseError && isValidConfig(config)) {
      const extraArgs = [];
      if (isUsablePath(input.conversationId)) extraArgs.push("--session-id", input.conversationId);
      if (isUsablePath(input.cwd)) extraArgs.push("--cwd", input.cwd);
      const result = runSomaLifecycle(config, "session-start", extraArgs);
      if (result && result.status === 0) {
        const context = [extractBoundedStartupContext(result.stdout), projectMemory(config, input.cwd)].filter((part) => part.length > 0).join("\n\n");
        if (context.length > 0) {
          emitAndExit({ injectSteps: [{ systemMessage: { systemMessage: context } }] });
          return;
        }
      }
    }
  } catch (error) {
    process.stderr.write(`Soma session-start failed: ${errorMessage(error)}\n`);
  }
  emitAndExit({});
}

function handleStop(config, input) {
  try {
    const shouldEnd =
      !input.__somaParseError &&
      input.terminationReason === "NO_TOOL_CALL" &&
      input.fullyIdle === true &&
      input.continuationActive !== true;
    if (shouldEnd && isValidConfig(config)) {
      const extraArgs = [];
      if (isUsablePath(input.conversationId)) extraArgs.push("--session-id", input.conversationId);
      if (isUsablePath(input.cwd)) extraArgs.push("--cwd", input.cwd);
      if (isUsablePath(input.transcriptPath)) extraArgs.push("--transcript", input.transcriptPath);
      runSomaLifecycle(config, "session-end", extraArgs);
    }
  } catch (error) {
    process.stderr.write(`Soma session-end failed: ${errorMessage(error)}\n`);
  }
  emitAndExit({ decision: "allow" });
}

export async function handleAntigravityHook(eventArg = process.argv[2], input = readHookInput(), config = readConfig()) {
  const event = eventArg || (typeof input.hookEventName === "string" ? input.hookEventName : "");
  switch (event) {
    case "PreToolUse":
      await handlePreToolUse(config, input);
      return;
    case "PreInvocation":
      await handlePreInvocation(config, input);
      return;
    case "PostToolUse":
      await handlePostToolUse(config, input);
      return;
    case "SessionStart":
      handleSessionStart(config, input);
      return;
    case "Stop":
      handleStop(config, input);
      return;
    default:
      emitAndExit({});
  }
}

if (import.meta.main) {
  await handleAntigravityHook();
}
