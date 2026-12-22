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
 *      TOFU-scanned (BLOCKED / HUMAN_REVIEW → block).
 *   4. Read-the-VSA gate — in a project with a `VSA.md`, a session's first file
 *      edit is denied until the session has read it (`vsa-read-gate.ts`).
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
import { createShellPolicyExtractor, shouldCheckPolicyTarget } from "./shell-policy-core";
import { defaultInboundContentSecurityConfig, scanInboundContent } from "./inbound-security";
import { inspectRuntimePolicy } from "./runtime-policy";
import { evaluatePermissionGate } from "./permissions";
import { SOMA_SESSION_ENV, evaluateVsaReadBeforeEditGate, vsaGateActorFromEnv } from "./vsa-read-gate";
import type { SubstrateId } from "../core/types";
import type { RuntimePolicyDecision } from "./types";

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
}

/** The relative paths the guard's callers treat as private or protected. */
const extractShellTargets = createShellPolicyExtractor({
  privatePathPrefixes: [
    { path: ".soma", bare: true },
    { path: ".codex/memories/soma", bare: false },
    { path: ".pi/agent/soma", bare: false },
  ],
  protectedPathPrefixes: [
    { path: ".codex/memories", bare: true },
    { path: ".claude", bare: true },
  ],
});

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

/**
 * Run the full three-check guard. Resolves to the first blocking decision, or
 * `{ decision: "allow" }` when every check passes. Callers (hooks) decide how a
 * thrown error maps to fail-closed; this function only throws on genuine engine
 * faults so the hook can deny on them.
 */
export async function evaluateToolCallPolicyGuard(options: ToolCallPolicyGuardOptions): Promise<ToolCallPolicyGuardResult> {
  const record = options.record ?? "deny";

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
    toolCall: { toolName: options.toolName, input: options.toolInput },
    record,
    timestamp: options.timestamp,
  });
  if (runtime.decision === "deny" || runtime.decision === "ask") {
    return { decision: runtime.decision, reason: runtime.reason, stage: "runtime" };
  }
  // `alert` is advisory (does not block) but must not be silently lost: hold it
  // and surface it as the final decision if no later stage hard-blocks.
  const runtimeAlert = runtime.decision === "alert" ? runtime : undefined;

  // 1b. Permissions table. Absent table: only the table file itself is guarded.
  // An `ask` is held like an alert, so a later stage's deny still wins.
  const permissions = await evaluatePermissionGate({
    somaHome: runtime.somaHome,
    homeDir: options.homeDir,
    toolName: options.toolName,
    toolInput: options.toolInput,
    cwd,
  });
  if (permissions.decision === "deny") {
    return { decision: "deny", reason: permissions.reason, stage: "permissions" };
  }
  const permissionsAsk = permissions.decision === "ask" ? permissions : undefined;

  const normalizedToolName = options.toolName.toLowerCase();
  const action = toolActionFor(normalizedToolName);
  const markers = somaPolicyPrivateMarkers(runtime.somaHome, options.homeDir, options.privateRoots ?? []);
  const inbound = defaultInboundContentSecurityConfig({ somaHome: runtime.somaHome, homeDir: options.homeDir });
  const targetConfig: SomaPolicyTargetConfig = {
    somaHome: runtime.somaHome,
    policyMarkers: markers,
    inboundSecurity: { untrustedRoots: inbound.untrustedRoots },
  };

  // 2. Write-target private-context check.
  const invocation = buildInvocation(options, cwd, action);
  const writeTargets = extractWriteTargets(targetConfig, normalizedToolName, invocation).filter((target) =>
    shouldCheckPolicyTarget(targetConfig, target),
  );
  if (writeTargets.length > 0) {
    const batch = await checkSomaPolicyBatch({
      homeDir: options.homeDir,
      somaHome: options.somaHome,
      substrate: options.substrate,
      cwd: invocation.cwd,
      action: somaPolicyActionForToolAction(action),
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
  if (action === "read" && isUnderUntrustedRoot(invocation.filePath, inbound.untrustedRoots)) {
    const scan = await scanInboundContent({
      homeDir: options.homeDir,
      somaHome: options.somaHome,
      substrate: options.substrate,
      sourcePath: invocation.filePath,
      record,
      timestamp: options.timestamp,
    });
    if (scan.decision === "BLOCKED" || scan.decision === "HUMAN_REVIEW") {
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
    toolName: options.toolName,
    targetPaths: invocation.filePath ? [invocation.filePath] : [],
    command: invocation.command,
    record: permissionsAsk === undefined,
  });
  if (vsa.decision === "deny") return { decision: "deny", reason: vsa.reason, stage: "vsa" };

  if (permissionsAsk) {
    return { decision: "ask", reason: permissionsAsk.reason, stage: "permissions" };
  }
  if (runtimeAlert) {
    return { decision: "alert", reason: runtimeAlert.reason, stage: "runtime" };
  }
  return { decision: "allow", reason: "No policy guard findings.", stage: "none" };
}
