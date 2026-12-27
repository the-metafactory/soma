#!/usr/bin/env bun
import { mkdirSync, readFileSync, statSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

function hookDir() {
  return dirname(fileURLToPath(import.meta.url));
}

function readConfig() {
  try {
    return JSON.parse(readFileSync(join(hookDir(), "soma-mode-classifier.config.json"), "utf8"));
  } catch (error) {
    return {
      error: error instanceof Error ? error.message : String(error),
    };
  }
}

function readHookInput() {
  try {
    const raw = readFileSync(0, "utf8");
    if (raw.trim().length === 0) return {};
    const parsed = JSON.parse(raw);
    return parsed && typeof parsed === "object" && !Array.isArray(parsed) ? parsed : {};
  } catch {
    return {};
  }
}

function promptFromInput(input) {
  for (const key of ["prompt", "userPrompt", "message", "input"]) {
    if (typeof input[key] === "string") return input[key];
  }
  return "";
}

// `--record` appends one `soma judge` ledger line (a prompt hash, never the
// prompt) so the classifier's decisions can be measured before a learned router
// replaces it. The CLI swallows a failed write, so it never changes the
// classification. A write that stalls delays it; past the timeout below this
// hook fails open, as it does for any classifier failure.
function classifyArgs(config, prompt, sessionId) {
  const args = ["algorithm", "classify", "--prompt", prompt || "", "--json", "--record", "--substrate", "claude-code"];
  if (typeof config.somaHome === "string" && config.somaHome.length > 0) args.push("--soma-home", config.somaHome);
  if (typeof sessionId === "string" && sessionId.length > 0) args.push("--session", sessionId);
  return args;
}

// The classifier runs in a worker of this process, not a second `bun`: that
// cold start cost about 100 ms on every prompt. The timer stays on this
// thread, so a worker that hangs, even in a synchronous loop, still fails open.
const CLASSIFY_TIMEOUT_MS = 3000;

// Resolves to `{ output }` or `{ error }`, never rejects. The CLI ran with the
// trusted repo as its cwd, so the worker does too; the hook's own cwd comes
// back once it settles, for the relative paths the hook resolves afterwards.
function runSomaClassification(config, prompt, sessionId) {
  return new Promise((resolve) => {
    let hookCwd;
    let worker;
    let timer;
    let settled = false;
    const settle = (result) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      worker?.terminate();
      try {
        if (hookCwd !== undefined) process.chdir(hookCwd);
      } catch (error) {
        // The hook's cwd went away mid-run; an installed config's paths are absolute.
        if (error?.code !== "ENOENT") throw error;
      }
      resolve(result);
    };
    try {
      hookCwd = process.cwd();
      process.chdir(config.trustedSomaRepo);
      timer = setTimeout(() => settle({ error: `timed out after ${CLASSIFY_TIMEOUT_MS} ms` }), CLASSIFY_TIMEOUT_MS);
      worker = new Worker(join(config.trustedSomaRepo, "src", "cli", "mode-classifier-worker.ts"));
      worker.onmessage = (event) => settle(event.data);
      worker.onerror = (event) => settle({ error: event.message || "worker failed to load" });
      worker.addEventListener("close", () => settle({ error: "worker exited without a classification" }));
      worker.postMessage({ args: classifyArgs(config, prompt, sessionId) });
    } catch (error) {
      settle({ error: error instanceof Error ? error.message : String(error) });
    }
  });
}

// soma statusline-mode-feed: this hook is the sole writer of the per-session
// mode+effort state the claude-code statusline reads. `classify` stays a pure,
// portable command — the substrate-specific write lives here, in the adapter.
// The filename convention (`statusline-mode-<safe-sid>.json`) and the session-id
// sanitization are shared, cross-language, with statusline.sh's read side and
// must stay in lockstep. Best-effort: a write failure must never break the
// classification this hook returns.
function writeStatuslineModeState(config, sessionId, classification) {
  if (typeof sessionId !== "string" || sessionId.length === 0) return;
  if (typeof config.somaHome !== "string" || config.somaHome.length === 0) return;
  try {
    // Sanitize the session id used as a filename segment — kept in lockstep
    // with statusline.sh's read-side guard (`^[A-Za-z0-9._-]+$`): for a safe id
    // this is the identity so the reader addresses exactly this file; an unsafe
    // id collapses to a single safe basename inside STATE (no traversal).
    const token = sessionId.replace(/[^A-Za-z0-9._-]+/g, "-");
    const path = join(config.somaHome, "memory", "STATE", `statusline-mode-${token}.json`);
    mkdirSync(dirname(path), { recursive: true });
    const payload = {
      mode: String(classification.mode || ""),
      effort: typeof classification.effort === "string" ? classification.effort : "",
      updatedAt: new Date().toISOString(),
    };
    writeFileSync(path, `${JSON.stringify(payload, null, 2)}\n`, "utf8");
  } catch {
    // best-effort — see comment above.
  }
}

function parseClassification(output) {
  try {
    return JSON.parse(output);
  } catch {
    return undefined;
  }
}

function truncateDetails(text, maxLength = 500) {
  if (!text || text.length <= maxLength) return text || "";
  return `${text.slice(0, maxLength)}...`;
}

// Only an effort the principal set (an explicit /e1 to /e5 token) reaches the
// model. Without one, process depth is the model's choice and this prints
// nothing; the classification still feeds the statusline and the judge ledger.
function renderModeContext(classification) {
  if (classification.source !== "explicit" || typeof classification.effort !== "string") return "";
  const reason = classification.reason || "No classifier reason returned.";
  return [
    `Soma MODE: ALGORITHM ${classification.effort} (explicit).`,
    `Classifier reason: ${reason}`,
    `Use the Algorithm rendering contract for ${classification.effort} work.`,
  ].join("\n");
}

// The classifier's playbook hint names a card only when prompt text names its
// shape. The line points at the card the soma-pstack `playbooks` skill
// installs; a card the home lacks, or a name that is not a plain slug, prints
// nothing.
function renderCardHint(config, classification) {
  const card = classification.card;
  if (typeof card !== "string" || !/^[a-z][a-z-]*$/.test(card)) return "";
  if (typeof config.somaHome !== "string" || config.somaHome.length === 0) return "";
  const path = join(config.somaHome, "skills", "playbooks", "references", `${card}.md`);
  try {
    if (!statSync(path).isFile()) return "";
  } catch (error) {
    if (error?.code === "ENOENT" || error?.code === "ENOTDIR") return "";
    throw error;
  }
  return `Playbook hint: ${card}. If the task fits, read ${path}; it states what the work must satisfy.`;
}

// A background subagent's report arrives as a prompt, long after the Agent call
// returned, so the delegation nudge for it belongs here. A missing or broken
// nudge runtime must not cost the prompt its classification.
async function renderReportNudge(config, prompt) {
  if (!prompt.trimStart().startsWith("<task-notification>")) return "";
  if (typeof config.somaHome !== "string" || config.somaHome.length === 0) return "";
  try {
    const { isSubagentReport, toolNudgeLines } = await import(pathToFileURL(join(config.somaHome, "runtime/tool-nudges.mjs")).href);
    return isSubagentReport(prompt) ? toolNudgeLines(config.somaHome, "Agent", {}).join("\n") : "";
  } catch (error) {
    console.error(`Soma subagent nudge failed: ${error instanceof Error ? error.message : String(error)}`);
    return "";
  }
}

function emitAndExit(payload) {
  console.log(JSON.stringify(payload));
  process.exit(0);
}

function emitFailOpen(reason) {
  emitAndExit({
    continue: true,
    hookSpecificOutput: {
      hookEventName: "UserPromptSubmit",
      additionalContext: `Soma mode classifier unavailable; continue natively unless this prompt clearly needs Algorithm. ${truncateDetails(reason)}`,
    },
  });
}

async function main() {
  const input = readHookInput();
  // Other lifecycle events contain tool output, not a principal prompt.
  if (typeof input.hook_event_name === "string" && input.hook_event_name !== "UserPromptSubmit") {
    emitAndExit({ continue: true });
  }
  const config = readConfig();
  if (config.error || typeof config.bunPath !== "string" || typeof config.trustedSomaRepo !== "string") {
    emitFailOpen(config.error || "Invalid mode classifier config.");
  }
  const sessionId = typeof input.session_id === "string" ? input.session_id : undefined;
  const prompt = promptFromInput(input);
  let classification;
  if (!prompt.trim()) {
    classification = { mode: "native", source: "auto", reason: "No user prompt; continue natively." };
  } else {
    const result = await runSomaClassification(config, prompt, sessionId);
    // The newline keeps the reason as the CLI's stderr line read before.
    if (result.error !== undefined) emitFailOpen(`${result.error}\n`);
    classification = parseClassification(result.output);
    if (classification === undefined) emitFailOpen("Classifier returned invalid JSON.");
  }
  // Feed the per-session statusline state (best-effort; never blocks output).
  writeStatuslineModeState(config, sessionId, classification);
  const additionalContext = [renderModeContext(classification), renderCardHint(config, classification), await renderReportNudge(config, prompt)].filter(Boolean).join("\n");
  if (!additionalContext) emitAndExit({ continue: true });
  emitAndExit({
    continue: true,
    hookSpecificOutput: { hookEventName: "UserPromptSubmit", additionalContext },
  });
}

await main();
