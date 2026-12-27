#!/usr/bin/env bun
/* eslint-disable no-undef -- The handler table placeholder is replaced before installation. */
import { homedir } from "node:os";
import { spawn, spawnSync } from "node:child_process";
import { readFileSync, renameSync, statSync, unlinkSync, writeFileSync } from "node:fs";
import { appendFile } from "node:fs/promises";
import { dirname, join } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { pathToFileURL, fileURLToPath } from "node:url";

const FLUSH_EVENT = "flush-writeback-queue";
const HOOK_EVENT_HANDLERS = __SOMA_CLAUDE_HOOK_EVENT_HANDLERS__;
const MAX_FLUSH_RETRIES = 5;
const STALE_FLUSH_LOCK_MS = 5 * 60 * 1000;

function hookDir() {
  return dirname(fileURLToPath(import.meta.url));
}

function readConfig() {
  return JSON.parse(readFileSync(join(hookDir(), "soma-claude-code-hook.config.json"), "utf8"));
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

function isErrorCode(error, code) {
  return error && typeof error === "object" && error.code === code;
}

function removeIfExists(path) {
  try {
    unlinkSync(path);
  } catch {
    return undefined;
  }
}

function ignoreSpawnError() {
  return undefined;
}

function spawnDetached(command, args, cwd, env = {}, onError = ignoreSpawnError) {
  const child = spawn(command, args, {
    cwd,
    detached: true,
    stdio: "ignore",
    env: { ...process.env, ...env },
  });
  child.on("error", onError);
  child.unref();
}

function runSomaDetached(config, args, env = {}) {
  spawnDetached(config.bunPath, args, config.trustedSomaRepo, env);
}

function runSomaBlocking(config, args) {
  return spawnSync(config.bunPath, args, {
    cwd: config.trustedSomaRepo,
    stdio: "ignore",
    env: process.env,
  });
}

function runHookDetached(config, args, onError = ignoreSpawnError) {
  spawnDetached(config.bunPath, [fileURLToPath(import.meta.url), ...args], config.trustedSomaRepo, {}, onError);
}

function sessionId(input) {
  return typeof input.session_id === "string" && input.session_id.trim().length > 0 ? input.session_id : undefined;
}

// A short work-registry lock wait for both lifecycle events. The default is 30 s,
// and a detached lifecycle process holds its whole footprint while it waits: a
// burst of sessions (27 `claude -p` runs from one parallel sage review) queued 54
// processes on the lock at 1.3–1.9 GB each and exhausted the host. The Codex
// adapter's session-end already uses 1 s; a writeback that loses the race is
// logged as `registry-write-failed`, which is the right failure for a burst.
const CLAUDE_LIFECYCLE_WORK_REGISTRY_LOCK_TIMEOUT_MS = 1_000;

// SDK-driven runs (`claude -p` and the TypeScript/Python SDKs) are tool
// invocations, not sessions a person resumes, and they arrive in bursts. Claude
// Code names them in `CLAUDE_CODE_ENTRYPOINT` (`sdk-cli`, `sdk-ts`, `sdk-py`).
function isSdkEntrypoint(env = process.env) {
  const entrypoint = typeof env.CLAUDE_CODE_ENTRYPOINT === "string" ? env.CLAUDE_CODE_ENTRYPOINT : "";
  return entrypoint.startsWith("sdk-");
}

function lifecycle(config, event, input) {
  if (isSdkEntrypoint()) return;
  const args = [
    "src/cli.ts", "lifecycle", event, "--soma-home", config.somaHome, "--home-dir", config.homeDir ?? homedir(), "--substrate", "claude-code",
    "--work-registry-lock-timeout-ms", String(CLAUDE_LIFECYCLE_WORK_REGISTRY_LOCK_TIMEOUT_MS),
  ];
  const id = sessionId(input);
  if (id) args.push("--session-id", id);
  const cwd = typeof input.cwd === "string" && input.cwd.trim().length > 0 ? input.cwd : undefined;
  if (cwd) args.push("--cwd", cwd);
  // M5b: on SessionEnd, forward the transcript path + sub-agent markers so the
  // lifecycle handler can attempt the deterministic digest FALLBACK (dispatched to the
  // Claude Code transcript adapter — `soma memory digest` itself stays neutral/body-only).
  // Assistant-authored digests come from the wrap-up rule, not here.
  if (event === "session-end") {
    const transcriptPath =
      typeof input.transcript_path === "string" && input.transcript_path.trim().length > 0 ? input.transcript_path : undefined;
    if (transcriptPath) args.push("--transcript", transcriptPath);
    // Claude Code's payload keys are `agent_id`/`agent_type`; Soma's flags are the
    // qualified `--subagent-*` (bare `agent` is banned in Soma surfaces).
    if (typeof input.agent_id === "string" && input.agent_id.trim().length > 0) args.push("--subagent-id", input.agent_id);
    if (typeof input.agent_type === "string" && input.agent_type.trim().length > 0) args.push("--subagent-type", input.agent_type);
  }
  runSomaDetached(config, args);
}

const PROJECT_MEMORY_TIMEOUT_MS = 5_000;

// The projected memory file is one file for every directory, so it holds global
// notes only. This hook knows the session's directory and adds the rows of its
// project. It waits for the call, because the reply is what carries the rows.
function projectMemory(config, input) {
  const cwd = typeof input.cwd === "string" && input.cwd.trim().length > 0 ? input.cwd : process.cwd();
  const run = spawnSync(config.bunPath, ["src/cli.ts", "memory", "project-index", "--cwd", cwd, "--soma-home", config.somaHome], {
    cwd: config.trustedSomaRepo,
    encoding: "utf8",
    timeout: PROJECT_MEMORY_TIMEOUT_MS,
  });
  if (run.status !== 0) {
    console.error(`Soma project memory unavailable: ${run.error?.message ?? (run.stderr.trim() || `exit status ${run.status ?? run.signal}`)}`);
    return;
  }
  if (run.stderr.trim().length > 0) console.error(run.stderr.trim());
  const additionalContext = run.stdout.trim();
  if (additionalContext.length > 0) console.log(JSON.stringify({ hookSpecificOutput: { hookEventName: "SessionStart", additionalContext } }));
}

function metadata(input, source) {
  return {
    sessionId: sessionId(input),
    source,
    hookEventName: typeof input.hook_event_name === "string" ? input.hook_event_name : undefined,
    cwd: typeof input.cwd === "string" ? input.cwd : undefined,
    toolName: typeof input.tool_name === "string" ? input.tool_name : undefined,
    agentType: typeof input.agent_type === "string" ? input.agent_type : undefined,
    agentId: typeof input.agent_id === "string" ? input.agent_id : undefined,
  };
}

function artifactPaths(input) {
  const toolInput = input && typeof input.tool_input === "object" && !Array.isArray(input.tool_input) ? input.tool_input : {};
  const paths = [];
  for (const key of ["file_path", "path", "notebook_path"]) {
    if (typeof toolInput[key] === "string") paths.push(toolInput[key]);
  }
  if (Array.isArray(toolInput.edits)) {
    for (const edit of toolInput.edits) {
      if (edit && typeof edit === "object" && typeof edit.file_path === "string") paths.push(edit.file_path);
    }
  }
  return Array.from(new Set(paths));
}

function writebackQueuePath() {
  return join(hookDir(), "soma-claude-code-writeback-queue.jsonl");
}

// 2026-07-10 proxy-drift audit §3: ~89% of 52k events (per-tool writeback +
// session bookkeeping) have no automated reader, so the hook's append cost on
// every tool call buys nothing. The high-volume `writeback.claude_code.tool`
// event is sampled 1-in-N; session start/end and subagent events are left
// unsampled (low-volume and consumed). See docs/harness-objective-function.md.
const WRITEBACK_TOOL_SAMPLE_RATE = 10;

// FNV-1a 32-bit — a cheap, well-distributed, dependency-free string hash. Used
// only to bucket a tool call for sampling, never for anything security-bearing.
function fnv1a32(str) {
  let hash = 0x811c9dc5;
  for (let i = 0; i < str.length; i++) {
    hash ^= str.charCodeAt(i);
    hash = Math.imul(hash, 0x01000193);
  }
  return hash >>> 0;
}

// A per-call sampling key. Identity (session/source/tool/paths) alone is NOT
// enough — successive edits to the SAME file in a session would then share one
// key and one keep/drop decision, so a whole high-volume edit stream would be
// entirely kept or entirely dropped rather than 1-in-N sampled (Sage review,
// PR #455). tool_input carries the per-call payload (Edit's old/new strings,
// Write's body, MultiEdit's edits), which differs between successive edits — so
// a BOUNDED signature of it (length + head + tail, to avoid hashing a whole
// large file) makes each distinct call hash independently. Byte-identical calls
// still collide, which is fine — they carry no new information.
// A bounded per-call signature of the tool payload. It reads a few candidate
// string fields directly and contributes only each one's LENGTH plus a 128-char
// head — never the whole body. This is what gives successive edits of one file
// distinct sampling decisions (their content differs) WITHOUT JSON.stringify-ing
// a multi-megabyte Write and scanning it end to end (Sage review, PR #455): the
// cost stays O(number of fields), not O(payload size).
function toolPayloadSignature(toolInput) {
  if (!toolInput || typeof toolInput !== "object") return "";
  const parts = [];
  for (const key of ["content", "new_string", "old_string", "new_source", "command"]) {
    const value = toolInput[key];
    if (typeof value === "string") parts.push(`${key}=${value.length}:${value.slice(0, 128)}`);
  }
  if (Array.isArray(toolInput.edits) && toolInput.edits.length > 0) {
    const first = toolInput.edits[0];
    const head = first && typeof first.new_string === "string" ? first.new_string.slice(0, 128) : "";
    parts.push(`edits=${toolInput.edits.length}:${head}`);
  }
  return parts.join("|");
}

function toolCallSampleKey(input, source) {
  const sessionId = input && typeof input.session_id === "string" ? input.session_id : "";
  const toolName = input && typeof input.tool_name === "string" ? input.tool_name : "";
  const signature = input ? toolPayloadSignature(input.tool_input) : "";
  return `${sessionId}|${source}|${toolName}|${artifactPaths(input).join(",")}|${signature}`;
}

// Stateless 1-in-N sampler for the high-volume `writeback.claude_code.tool`
// event (Sage review, PR #455): the earlier version read+wrote a counter file on
// EVERY tool call — two blocking FS ops even for the ~90% of calls it then
// dropped. This derives the keep/drop decision from a hash of the call itself
// (see toolCallSampleKey), so a skipped call touches no disk at all, there is no
// shared counter to race across parallel hook processes, and each distinct call
// is sampled independently. Deterministic and replayable (same call → same
// decision), which is why it is a hash and not Math.random. The rate is
// statistical (~1/N over distinct calls), not an exact stride.
function shouldSampleToolWriteback(input, source) {
  return fnv1a32(toolCallSampleKey(input, source)) % WRITEBACK_TOOL_SAMPLE_RATE === 0;
}

// Match shared Soma VSA files, legacy PAI VSA files during migration, OR a
// project-root `VSA.md`. Anything else is ignored so the sync bridge only fires
// on real VSA edits.
function isVsaPath(path) {
  if (typeof path !== "string" || path.length === 0) return false;
  const normalized = path.replaceAll("\\", "/");
  if (!normalized.endsWith("/VSA.md") && normalized !== "VSA.md") return false;
  if (/\/\.soma\/memory\/WORK\/[^/]+\/VSA\.md$/.test(normalized)) return true;
  if (/\/MEMORY\/WORK\/[^/]+\/VSA\.md$/.test(normalized)) return true;
  // Otherwise any `VSA.md` basename (project-root OR nested, e.g. src/VSA.md).
  // Broader than the MEMORY/WORK case by design: false positives are harmless
  // because sync-from-isa runs parseVsa, which validates slug + criteria and
  // no-ops on anything that isn't a real VSA.
  return /(^|\/)VSA\.md$/.test(normalized);
}

// Fire-and-forget mirror of any edited VSA file into a soma Algorithm run.
// Detached + failure-isolated: must never block or break the telemetry
// writeback. The sync CLI itself is idempotent and exits 0 on bad input.
function syncVsaPaths(config, input) {
  try {
    for (const path of artifactPaths(input)) {
      if (!isVsaPath(path)) continue;
      runSomaDetached(config, [
        "src/cli.ts",
        "algorithm",
        "sync-from-isa",
        "--isa",
        path,
        "--substrate",
        "claude-code",
        "--soma-home",
        config.somaHome,
      ]);
    }
  } catch {
    // Never propagate — the writeback path owns the hook's success.
  }
}

function acquireFlushLock(path) {
  removeStaleFlushLock(path);
  try {
    writeFileSync(path, JSON.stringify({ pid: process.pid, createdAt: new Date().toISOString() }), { encoding: "utf8", flag: "wx" });
    return true;
  } catch (error) {
    if (isErrorCode(error, "EEXIST")) return false;
    throw error;
  }
}

function removeStaleFlushLock(path) {
  try {
    if (Date.now() - statSync(path).mtimeMs > STALE_FLUSH_LOCK_MS) removeIfExists(path);
  } catch (error) {
    if (!isErrorCode(error, "ENOENT")) throw error;
  }
}

function scheduleWritebackFlush(config) {
  const lockPath = `${writebackQueuePath()}.lock`;
  if (!acquireFlushLock(lockPath)) {
    writeFileSync(`${writebackQueuePath()}.followup`, "1", "utf8");
    return;
  }
  try {
    runHookDetached(config, [FLUSH_EVENT], () => {
      removeIfExists(lockPath);
    });
  } catch (error) {
    removeIfExists(lockPath);
    throw error;
  }
}

function consumeFlushFollowup(queuePath) {
  try {
    unlinkSync(`${queuePath}.followup`);
    return true;
  } catch {
    return false;
  }
}

function queueHasEntries(queuePath) {
  try {
    return statSync(queuePath).size > 0;
  } catch {
    return false;
  }
}

function retryAttemptsPath(queuePath) {
  return `${queuePath}.attempts`;
}

function retryCheckpointPath(queuePath) {
  return `${queuePath}.checkpoint`;
}

function readRetryAttempts(queuePath) {
  try {
    const value = Number.parseInt(readFileSync(retryAttemptsPath(queuePath), "utf8"), 10);
    return Number.isFinite(value) && value > 0 ? value : 0;
  } catch {
    return 0;
  }
}

function recordFlushFailure(queuePath) {
  const attempts = readRetryAttempts(queuePath) + 1;
  writeFileSync(retryAttemptsPath(queuePath), `${attempts}`, "utf8");
  return attempts;
}

function clearFlushFailures(queuePath) {
  removeIfExists(retryAttemptsPath(queuePath));
}

function clearRetryCheckpoint(queuePath) {
  removeIfExists(retryCheckpointPath(queuePath));
}

function retryDelayMs(attempts) {
  if (attempts <= 0) return 250;
  return Math.min(5000, 250 * 2 ** Math.min(attempts - 1, 4));
}

function claimQueuedWritebacks(queuePath, retryPath) {
  if (queueHasEntries(retryPath)) return true;
  return claimFreshQueuedWritebacks(queuePath, retryPath);
}

function claimFreshQueuedWritebacks(queuePath, retryPath) {
  removeIfExists(retryPath);
  clearRetryCheckpoint(queuePath);
  try {
    renameSync(queuePath, retryPath);
    return true;
  } catch (error) {
    if (isErrorCode(error, "ENOENT")) return false;
    throw error;
  }
}

function deadLetterQueuedWritebacks(queuePath, retryPath) {
  if (!queueHasEntries(retryPath)) {
    removeIfExists(retryPath);
    clearFlushFailures(queuePath);
    clearRetryCheckpoint(queuePath);
    return false;
  }
  try {
    renameSync(retryPath, `${retryPath}.failed.${Date.now()}.${process.pid}`);
  } catch (error) {
    if (isErrorCode(error, "ENOENT")) return false;
    throw error;
  }
  clearFlushFailures(queuePath);
  clearRetryCheckpoint(queuePath);
  return true;
}

function shouldRescheduleFlush(queuePath, retryPath, flushFailed, failureAttempts) {
  if (flushFailed) {
    if (failureAttempts < MAX_FLUSH_RETRIES) return queueHasEntries(retryPath);
    deadLetterQueuedWritebacks(queuePath, retryPath);
    return consumeFlushFollowup(queuePath) || queueHasEntries(queuePath);
  }
  return consumeFlushFollowup(queuePath) || queueHasEntries(queuePath) || queueHasEntries(retryPath);
}

async function flushWritebackQueue(config) {
  const queuePath = writebackQueuePath();
  const lockPath = `${queuePath}.lock`;
  const retryPath = `${queuePath}.retry`;
  let result = { flushFailed: false, failureAttempts: 0 };
  try {
    result = await runFlushAttempt(config, { queuePath, retryPath });
  } finally {
    removeIfExists(lockPath);
    const reschedule = shouldRescheduleFlush(queuePath, retryPath, result.flushFailed, result.failureAttempts);
    if (reschedule) scheduleWritebackFlush(config);
  }
}

async function runFlushAttempt(config, paths) {
  let flushFailed = false;
  let failureAttempts = 0;
  await delay(retryDelayMs(readRetryAttempts(paths.queuePath)));
  if (!claimQueuedWritebacks(paths.queuePath, paths.retryPath)) return { flushFailed, failureAttempts };
  try {
    flushFailed = true;
    const result = runSomaBlocking(config, ["src/cli.ts", "writeback", "events", "--soma-home", config.somaHome, "--queue-file", paths.retryPath, "--checkpoint-file", retryCheckpointPath(paths.queuePath), "--substrate", "claude-code"]);
    flushFailed = Boolean(result.error || result.status !== 0);
  } finally {
    if (flushFailed) failureAttempts = recordFlushFailure(paths.queuePath);
    else clearFlushFailures(paths.queuePath);
  }
  return { flushFailed, failureAttempts };
}

async function writeback(config, input, kind, summary, source) {
  // Hook bridge: on tool-edit writebacks, mirror any edited VSA file into a soma
  // Algorithm run so the run is resumable on other substrates. This is
  // FUNCTIONAL, not telemetry — it runs on every PostToolUse edit BEFORE (and
  // independent of) the sampling gate below, so sampling never drops a VSA sync.
  if (source === "PostToolUse") syncVsaPaths(config, input);

  // Sample the high-volume per-tool writeback event (see WRITEBACK_TOOL_SAMPLE_RATE).
  if (kind === "writeback.claude_code.tool" && !shouldSampleToolWriteback(input, source)) return;

  const artifacts = artifactPaths(input);
  const event = {
    substrate: "claude-code",
    kind,
    summary,
    artifactPaths: artifacts.length > 0 ? artifacts : undefined,
    metadata: metadata(input, source),
  };
  await appendFile(writebackQueuePath(), `${JSON.stringify(event)}\n`, "utf8");
  scheduleWritebackFlush(config);
}

async function nudge(config, input) {
  const { postToolUseNudgeOutput } = await import(pathToFileURL(join(config.somaHome, "runtime/tool-nudges.mjs")).href);
  const output = postToolUseNudgeOutput(config.somaHome, input.tool_name, input.tool_input, input.tool_response);
  if (output) console.log(output);
}

async function main() {
  const config = readConfig();
  const event = process.argv[2];
  if (event === FLUSH_EVENT) {
    await flushWritebackQueue(config);
    return;
  }
  const input = readHookInput();
  const handler = HOOK_EVENT_HANDLERS[event];
  if (!handler) return;
  if (handler.kind === "lifecycle") {
    lifecycle(config, handler.lifecycleEvent, input);
    if (handler.lifecycleEvent === "session-start") projectMemory(config, input);
  }
  else if (handler.kind === "writeback") await writeback(config, input, handler.eventKind, handler.eventSummary, handler.source);
  else if (handler.kind === "nudge") await nudge(config, input);
}

main().catch(() => {
  // Fail soft: Soma observability must never block normal Claude Code use.
});
