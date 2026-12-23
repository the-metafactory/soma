/**
 * Composite tool-call policy guard — the full three-check PreToolUse decision
 * that codex runs hook-side, lifted into ONE portable core entry so every
 * substrate (claude-code, pi.dev, …) gets identical enforcement without
 * reimplementing extraction/decision logic in projected hook code.
 *
 * The checks, in order, fail-closed at the first block:
 *   1. Runtime-policy inspection — dangerous commands, outbound exfiltration,
 *      credential-path access (deny/ask → block).
 *   1b. Permissions table — push, merge, deploy, delete, send and .env edits
 *      against the principal's `policy/permissions.json` (deny/ask → block).
 *   2. Write-target private-context check — writes/edits/destructive shell ops
 *      that touch Soma private markers (deny → block).
 *   3. Inbound content scan — reads pulling content from an untrusted root are
 *      TOFU-scanned (anything but ALLOWED → block).
 *   4. Read-the-VSA gate — in a project with a `VSA.md`, a session's first file
 *      edit is denied until the session has read it (`vsa-read-gate.ts`).
 *
 * A call arrives with its substrate's own tool name and input. `tool-dialects.ts`
 * owns those names and keys; checks 1b to 4 read the facts taken from them here.
 *
 * Returns a single substrate-neutral decision; the hook layer maps it to each
 * substrate's deny/block shape.
 */
import { isAbsolute, resolve } from "node:path";
import { checkSomaPolicyBatch } from "./policy-audit";
import { somaPolicyPrivateMarkers } from "./policy";
import {
  extractEditPolicyTargets,
  extractMultiEditPolicyTargets,
  extractWritePolicyTargets,
  somaPolicyActionForToolAction,
  type SomaPolicyTargetConfig,
  type SomaPolicyToolInvocation,
  type SomaToolPolicyAction,
} from "./policy-targets";
import { createAdapterPolicyTargets, createShellPolicyExtractor, shouldCheckPolicyTarget } from "./shell-policy-core";
import { DEFAULT_PATH_PREFIXES, TOOL_DIALECTS } from "./tool-dialects";
import { defaultInboundContentSecurityConfig, scanInboundContent } from "./inbound-security";
import { somaMemoryPrivateRoots, somaProjectionPrivateRoots } from "./projection-private-roots";
import { inspectRuntimePolicy } from "./runtime-policy";
import { evaluatePermissionGate } from "./permissions";
import { SOMA_SESSION_ENV, evaluateVsaReadBeforeEditGate, vsaGateActorFromEnv, vsaGateCallFromToolInput } from "./vsa-read-gate";
import type { SubstrateId } from "../core/types";
import type { RuntimePolicyDecision, SomaPolicyAction, SomaPolicyBatchTarget } from "./types";

export interface ToolCallPolicyGuardOptions {
  substrate: SubstrateId;
  somaHome?: string;
  homeDir?: string;
  toolName: string;
  toolInput: Record<string, unknown>;
  rawToolInput?: unknown;
  cwd?: string;
  privateRoots?: string[];
  record?: "all" | "deny" | "none";
  timestamp?: string;
  /** Where the VSA gate reads `SOMA_SESSION_ID` and the ranger actor. Defaults to `process.env`. */
  env?: Readonly<Record<string, string | undefined>>;
}

// The guard's decision domain is exactly the runtime-policy decision domain
// (allow | deny | ask | alert). `alert` is advisory: it does not block, but it
// is surfaced so callers/telemetry never lose the signal. Only deny/ask block.
export type ToolCallPolicyGuardDecision = RuntimePolicyDecision;

export interface ToolCallPolicyGuardResult {
  decision: ToolCallPolicyGuardDecision;
  reason: string;
  stage: "cwd" | "runtime" | "permissions" | "write-target" | "inbound" | "vsa" | "none";
  /** A check that could not judge the call, for the caller to show. The decision stands. */
  warning?: string;
}

const extractShellTargets = createShellPolicyExtractor(DEFAULT_PATH_PREFIXES);

function stringInput(toolInput: Record<string, unknown>, ...keys: string[]): string {
  for (const key of keys) {
    const value = toolInput[key];
    if (typeof value === "string") return value;
  }
  return "";
}

function toolActionFor(normalizedToolName: string): SomaToolPolicyAction {
  switch (normalizedToolName) {
    case "read":
      return "read";
    case "write":
    case "notebookedit":
    case "edit":
    case "multiedit":
      // Only a `write` check looks at the text a call adds; `modify` guards the path alone.
      return "write";
    case "bash":
    case "shell":
      // The shell extractor leaves the action off a leak target, and only a
      // `write` check compares that target's source with its destination.
      return "write";
    default:
      // No other tool has a write target to check.
      return "modify";
  }
}

function buildInvocation(options: ToolCallPolicyGuardOptions, cwd: string, action: SomaToolPolicyAction): SomaPolicyToolInvocation {
  const filePath = stringInput(options.toolInput, "file_path", "notebook_path", "path");
  return {
    toolName: options.toolName,
    rawToolInput: options.rawToolInput ?? options.toolInput,
    toolInput: options.toolInput,
    cwd,
    filePath: filePath ? (isAbsolute(filePath) ? filePath : resolve(cwd, filePath)) : "",
    sourcePath: stringInput(options.toolInput, "source_path", "sourcePath") || undefined,
    command: stringInput(options.toolInput, "command", "cmd", "script"),
    // NotebookEdit carries its body under new_source; surface it as content so
    // the write extractor sees private markers added via a notebook cell.
    ...(action === "write" && !options.toolInput.content && options.toolInput.new_source
      ? { toolInput: { ...options.toolInput, content: options.toolInput.new_source } }
      : {}),
  };
}

function extractWriteTargets(config: SomaPolicyTargetConfig, normalizedToolName: string, invocation: SomaPolicyToolInvocation) {
  switch (normalizedToolName) {
    case "write":
    case "notebookedit":
      return extractWritePolicyTargets(config, invocation);
    case "edit":
      return extractEditPolicyTargets(config, invocation);
    case "multiedit":
      return extractMultiEditPolicyTargets(config, invocation);
    case "bash":
    case "shell":
      return extractShellTargets(config, invocation);
    default:
      return [];
  }
}

function isUnderUntrustedRoot(filePath: string, untrustedRoots: readonly string[]): boolean {
  if (!filePath) return false;
  const resolved = resolve(filePath);
  return untrustedRoots.some((root) => {
    const normalizedRoot = resolve(root);
    return resolved === normalizedRoot || resolved.startsWith(`${normalizedRoot}/`);
  });
}

/** One tool call in the terms the checks use, whatever its substrate calls the tool. */
interface ToolCallFacts {
  /** The action for a write target that names none of its own. */
  action: SomaPolicyAction;
  writeTargets: (config: SomaPolicyTargetConfig) => SomaPolicyBatchTarget[];
  /** The files the call reads from an untrusted root. */
  inboundPaths: (config: SomaPolicyTargetConfig) => string[];
  /** The files an edit names, when the permissions gate cannot tell from the raw input. */
  writePaths?: string[];
  vsa: { targetPaths: string[]; command?: string };
}

/** The facts of a call that uses Claude Code's tool names and input keys. */
function readCanonicalToolCall(options: ToolCallPolicyGuardOptions, cwd: string): ToolCallFacts {
  const toolName = options.toolName.toLowerCase();
  const action = toolActionFor(toolName);
  const invocation = buildInvocation(options, cwd, action);
  const { filePath, command } = invocation;

  return {
    action: somaPolicyActionForToolAction(action),
    writeTargets: (config) => extractWriteTargets(config, toolName, invocation),
    inboundPaths: (config) =>
      action === "read" && isUnderUntrustedRoot(filePath, config.inboundSecurity?.untrustedRoots ?? []) ? [filePath] : [],
    // A substrate with a dialect may name the path under a key this reading does not know.
    vsa: TOOL_DIALECTS[options.substrate] === undefined ? { targetPaths: filePath ? [filePath] : [], command } : vsaGateCallFromToolInput(options.toolInput),
  };
}

/** The patch text itself when the payload was a bare string, which hooks pass on as `{ raw }`. */
function patchInput({ rawToolInput, toolInput }: Pick<ToolCallPolicyGuardOptions, "rawToolInput" | "toolInput">): string | Record<string, unknown> {
  if (typeof rawToolInput === "string") return rawToolInput;
  const isWrappedString = typeof toolInput.raw === "string" && Object.keys(toolInput).length === 1;
  return isWrappedString ? (toolInput.raw as string) : toolInput;
}

/** Every file a patch touches, move destinations included, whichever input key carries it. */
function patchPaths(input: string | Record<string, unknown>): string[] {
  const texts = typeof input === "string" ? [input] : Object.values(input).filter((value) => typeof value === "string");
  return vsaGateCallFromToolInput({ patch: texts.join("\n") }).targetPaths;
}

/**
 * The files an edit names in its substrate's own dialect, or undefined when the
 * dialect names no such edit tool. An edit counts for every path it names: which
 * key the tool obeys is the substrate's choice.
 */
export function nativeWritePaths(
  options: Pick<ToolCallPolicyGuardOptions, "toolName" | "toolInput" | "rawToolInput"> & { substrate?: SubstrateId },
): string[] | undefined {
  const dialect = options.substrate === undefined ? undefined : TOOL_DIALECTS[options.substrate];
  if (dialect === undefined || !Object.hasOwn(dialect.targetExtractors, options.toolName)) return undefined;
  const kind = dialect.targetExtractors[options.toolName];
  if (kind === "shell") return undefined;
  if (kind === "apply-patch") return patchPaths(patchInput(options));
  const dialectPaths = dialect.keys.filePath.map((key) => options.toolInput[key]).filter((path) => typeof path === "string").filter((path) => path !== "");
  return [...new Set([...dialectPaths, ...vsaGateCallFromToolInput(options.toolInput).targetPaths])];
}

/** The name the checks know a tool by: they recognise a shell, a read and an edit by Claude Code's names. */
function checkedToolName({ substrate, toolName }: ToolCallPolicyGuardOptions): string {
  const dialect = TOOL_DIALECTS[substrate];
  if (dialect === undefined) return toolName;
  const kind = Object.hasOwn(dialect.targetExtractors, toolName) ? dialect.targetExtractors[toolName] : undefined;
  if (kind !== undefined) return kind === "shell" ? "Bash" : "Edit";
  return dialect.inboundTargetExtractors.includes(toolName) ? "Read" : toolName;
}

/**
 * The facts of a call in its substrate's own dialect, or undefined when the
 * dialect does not name the tool.
 */
function readNativeToolCall(options: ToolCallPolicyGuardOptions, cwd: string): ToolCallFacts | undefined {
  const dialect = TOOL_DIALECTS[options.substrate];
  if (dialect === undefined) return undefined;
  const kind = Object.hasOwn(dialect.targetExtractors, options.toolName) ? dialect.targetExtractors[options.toolName] : undefined;
  if (kind === undefined && !dialect.inboundTargetExtractors.includes(options.toolName)) return undefined;

  const { keys } = dialect;
  const input = kind === "apply-patch" ? patchInput(options) : options.toolInput;
  const payload = { [keys.toolName[0]]: options.toolName, [keys.toolInput[0]]: input, cwd };
  const extractors = createAdapterPolicyTargets(dialect);
  const facts = {
    action: "write" as const,
    writeTargets: (config: SomaPolicyTargetConfig) => extractors.extractWriteTargets(config, payload),
    inboundPaths: (config: SomaPolicyTargetConfig) =>
      extractors.extractInboundContentTargets(config, payload).map((target) => target.filePath),
  };

  const vsa = vsaGateCallFromToolInput(typeof input === "string" ? { patch: input } : input);
  const writePaths = nativeWritePaths(options);
  if (writePaths === undefined) return { ...facts, vsa };
  // The gate holds an edit whose target it cannot see, so a path found only under another key must not stand in for it.
  const targetPaths = vsa.targetPaths.length === 0 ? [] : [...vsa.targetPaths, ...writePaths];
  return { ...facts, writePaths, vsa: { targetPaths } };
}

/**
 * The private roots whose paths count as markers. A dialect substrate's own
 * projection is private too, which the write check already assumes; without it
 * here, text naming that projection would never reach the check.
 */
function markerRoots({ substrate, homeDir, privateRoots = [] }: ToolCallPolicyGuardOptions): string[] {
  if (TOOL_DIALECTS[substrate] === undefined) return privateRoots;
  const own = { homeDir, substrate };
  return [...privateRoots, ...somaProjectionPrivateRoots(own), ...somaMemoryPrivateRoots(own)];
}

/**
 * Run the full three-check guard. Resolves to the first blocking decision, or
 * `{ decision: "allow" }` when every check passes. Callers (hooks) decide how a
 * thrown error maps to fail-closed; this function only throws on genuine engine
 * faults so the hook can deny on them.
 */
export async function evaluateToolCallPolicyGuard(call: ToolCallPolicyGuardOptions): Promise<ToolCallPolicyGuardResult> {
  return evaluateResolvedToolCall({ ...call, toolInput: withOpenedPaths(call) });
}

/** The input with each path as the substrate's tool opens it, so every check reads the file the call reaches. */
function withOpenedPaths({ substrate, toolInput, homeDir }: ToolCallPolicyGuardOptions): Record<string, unknown> {
  const dialect = TOOL_DIALECTS[substrate];
  const toolPath = dialect?.toolPath;
  if (dialect === undefined || toolPath === undefined) return toolInput;
  const opened = { ...toolInput };
  for (const key of dialect.keys.filePath) {
    const written = opened[key];
    if (typeof written === "string") opened[key] = toolPath(written, homeDir);
  }
  return opened;
}

async function evaluateResolvedToolCall(options: ToolCallPolicyGuardOptions): Promise<ToolCallPolicyGuardResult> {
  const record = options.record ?? "deny";
  const toolName = checkedToolName(options);

  // 0. The tool call's working directory. Relative paths, `cd` segments and
  // grants all resolve against it, and soma's own cwd or ARC_INVOCATION_CWD is
  // not the session's, so a call that does not state one is refused.
  const cwd = options.cwd;
  if (cwd === undefined || !isAbsolute(cwd)) {
    return {
      decision: "deny",
      reason: `Soma policy guard refuses a tool call without an absolute working directory (got ${cwd === undefined ? "none" : JSON.stringify(cwd)}); the substrate must pass --cwd.`,
      stage: "cwd",
    };
  }

  // 1. Runtime-policy inspection.
  const runtime = await inspectRuntimePolicy({
    substrate: options.substrate,
    surface: "tool_call",
    somaHome: options.somaHome,
    homeDir: options.homeDir,
    toolCall: { toolName, input: options.toolInput },
    record,
    timestamp: options.timestamp,
  });
  if (runtime.decision === "deny" || runtime.decision === "ask") {
    return { decision: runtime.decision, reason: runtime.reason, stage: "runtime" };
  }
  // `alert` is advisory (does not block) but must not be silently lost: hold it
  // and surface it as the final decision if no later stage hard-blocks.
  const runtimeAlert = runtime.decision === "alert" ? runtime : undefined;

  const call = readNativeToolCall(options, cwd) ?? readCanonicalToolCall(options, cwd);

  // 1b. Permissions table. Absent table: only the table file itself is guarded.
  // An `ask` is held like an alert, so a later stage's deny still wins.
  const permissions = await evaluatePermissionGate({
    somaHome: runtime.somaHome,
    homeDir: options.homeDir,
    toolName,
    toolInput: options.toolInput,
    writePaths: call.writePaths,
    cwd,
  });
  if (permissions.decision === "deny") {
    return { decision: "deny", reason: permissions.reason, stage: "permissions" };
  }
  const permissionsAsk = permissions.decision === "ask" ? permissions : undefined;

  const markers = somaPolicyPrivateMarkers(runtime.somaHome, options.homeDir, markerRoots(options));
  const inbound = defaultInboundContentSecurityConfig({ somaHome: runtime.somaHome, homeDir: options.homeDir });
  const targetConfig: SomaPolicyTargetConfig = {
    somaHome: runtime.somaHome,
    policyMarkers: markers,
    inboundSecurity: { untrustedRoots: inbound.untrustedRoots },
  };

  // 2. Write-target private-context check.
  const writeTargets = call.writeTargets(targetConfig).filter((target) => shouldCheckPolicyTarget(targetConfig, target));
  if (writeTargets.length > 0) {
    const batch = await checkSomaPolicyBatch({
      homeDir: options.homeDir,
      somaHome: options.somaHome,
      substrate: options.substrate,
      cwd,
      action: call.action,
      record,
      privateRoots: options.privateRoots,
      timestamp: options.timestamp,
      targets: writeTargets,
    });
    if (batch.decision === "deny") {
      return { decision: "deny", reason: batch.reason, stage: "write-target" };
    }
  }

  // 3. Inbound content scan — reads that pull content from an untrusted root.
  for (const sourcePath of call.inboundPaths(targetConfig)) {
    const scan = await scanInboundContent({
      homeDir: options.homeDir,
      somaHome: options.somaHome,
      substrate: options.substrate,
      sourcePath,
      record,
      timestamp: options.timestamp,
    });
    if (scan.decision !== "ALLOWED") {
      return { decision: "deny", reason: `Soma inbound content ${scan.decision}: ${scan.reason}`, stage: "inbound" };
    }
  }

  // 4. Read-the-VSA gate, last so a read records its receipt only when nothing above blocked it.
  const env = options.env ?? process.env;
  const vsa = await evaluateVsaReadBeforeEditGate({
    somaHome: runtime.somaHome,
    sessionId: env[SOMA_SESSION_ENV],
    actor: vsaGateActorFromEnv(env),
    cwd,
    toolName,
    ...call.vsa,
    record: permissionsAsk === undefined,
  });
  if (vsa.decision === "deny") return { decision: "deny", reason: vsa.reason, stage: "vsa" };

  if (permissionsAsk) {
    return { decision: "ask", reason: permissionsAsk.reason, stage: "permissions" };
  }
  const warning = vsa.warning === undefined ? {} : { warning: vsa.warning };
  if (runtimeAlert) {
    return { decision: "alert", reason: runtimeAlert.reason, stage: "runtime", ...warning };
  }
  return { decision: "allow", reason: "No policy guard findings.", stage: "none", ...warning };
}
