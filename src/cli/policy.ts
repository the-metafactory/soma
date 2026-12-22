// Hot path (node #794): every import here names its defining module, never the
// ../index barrel — `soma policy inspect|guard` runs on each hook event, and the
// barrel drags in ~200 modules Bun cannot tree-shake.
import { checkSomaPolicy, checkSomaPolicyBatch } from "../policy/policy-audit";
import { promoteInboundContent, scanInboundContent } from "../policy/inbound-security";
import { inspectRuntimePolicy, RUNTIME_POLICY_SURFACES } from "../policy/runtime-policy";
import { evaluateToolCallPolicyGuard, nativeWritePaths, type ToolCallPolicyGuardOptions } from "../policy/tool-policy-guard";
import {
  assistantSessionMarker,
  evaluatePermissionGate,
  grantPermission,
  loadPermissionsTable,
  parseGrantTtl,
  PERMISSION_ACTIONS,
  permissionBoundaryCoverage,
  revokePermissionGrants,
  type ConfirmPrincipalPresence,
  type PermissionAction,
  type PermissionBoundaryItem,
  type PermissionGrant,
  type PermissionsTableLoad,
} from "../policy/permissions";
import { parseBehaviorPolicy } from "../policy/behavior-policy";
import { createPaths, invocationCwd } from "../core/index";
import { isAbsolute, resolve } from "node:path";
import { SomaCliError } from "./errors";
import { readFile } from "node:fs/promises";
import type { InboundContentScanOptions, RuntimePolicyConfigChange, RuntimePolicyInspectOptions, RuntimePolicyPermissionRequest, RuntimePolicySurface, SomaPolicyBatchTarget, SomaPolicyCheckOptions, SomaPolicyCheckResult } from "../policy/types";
// Type-only: the policy-guard worker loads this file on every tool call, and
// only `policy probes` needs the work-graph code, so it imports it on use (#1448).
import type { DeclaredCommand, ProbeRegistry } from "../graph/index";
import { readOption } from "./parse-utils";
import { parseSubstrate } from "./substrate";

export interface ParsedPolicyCheckArgs {
  command: "policy";
  action: "check";
  options: SomaPolicyCheckOptions;
  targetsEnv?: string;
  json: boolean;
}

export interface ParsedPolicyScanArgs {
  command: "policy";
  action: "scan";
  options: InboundContentScanOptions;
  json: boolean;
}

export interface ParsedPolicyPromoteArgs {
  command: "policy";
  action: "promote";
  options: InboundContentScanOptions & { sourcePath: string };
  json: boolean;
}

export interface ParsedPolicyInspectArgs {
  command: "policy";
  action: "inspect";
  options: RuntimePolicyInspectOptions;
  /** A tool_call inspection also runs the permissions table gate for a call in this directory. Codex and Grok hooks installed before they called `soma policy guard` still ask this way. */
  permissionsCwd?: string;
  json: boolean;
}

export interface ParsedPolicyGuardArgs {
  command: "policy";
  action: "guard";
  options: ToolCallPolicyGuardOptions;
  json: boolean;
}

export interface ParsedPolicyProbesArgs {
  command: "policy";
  action: "probes";
  options: { repo?: string; homeDir?: string; somaHome?: string };
  json: boolean;
}

/** `report` is the bare `soma policy permissions`: the table and the behavior.md check together. */
export const POLICY_PERMISSIONS_VIEWS = ["report", "list", "check-behavior"] as const;
export type PolicyPermissionsView = (typeof POLICY_PERMISSIONS_VIEWS)[number];

export interface ParsedPolicyPermissionsArgs {
  command: "policy";
  action: "permissions";
  view: PolicyPermissionsView;
  options: { homeDir?: string; somaHome?: string };
  json: boolean;
}

export interface ParsedPolicyGrantArgs {
  command: "policy";
  action: "grant";
  options: { homeDir?: string; somaHome?: string; grant: PermissionAction; cwd?: string; ttlMs?: number; note?: string };
  json: boolean;
}

export interface ParsedPolicyRevokeArgs {
  command: "policy";
  action: "revoke";
  options: { homeDir?: string; somaHome?: string; revoke?: PermissionAction; cwd?: string; expired: boolean };
  json: boolean;
}

export type ParsedPolicyArgs =
  | ParsedPolicyPermissionsArgs
  | ParsedPolicyGrantArgs
  | ParsedPolicyRevokeArgs
  | ParsedPolicyCheckArgs
  | ParsedPolicyScanArgs
  | ParsedPolicyPromoteArgs
  | ParsedPolicyInspectArgs
  | ParsedPolicyGuardArgs
  | ParsedPolicyProbesArgs;

const POLICY_CHECK_USAGE =
  "Usage: soma policy check --action write --destination <path> [--content <text>|--content-env <name>] [--source <path>] [--substrate <id>] [--record <all|deny|none>] [--json]";
const POLICY_SCAN_USAGE =
  "Usage: soma policy scan (--path <path>|--content <text>|--content-env <name>) [--source-uri <uri>] [--substrate <id>] [--record <all|deny|none>] [--json]";
const POLICY_PROMOTE_USAGE =
  "Usage: soma policy promote --path <path> [--source-uri <uri>] [--substrate <id>] [--record <all|deny|none>] [--json]";
const POLICY_INSPECT_USAGE =
  "Usage: soma policy inspect --surface <prompt|tool_call|permission_request|config_change|governance_event> [--prompt <text>|--prompt-env <name>] [--tool-name <name> --tool-input-env <name> [--permissions-cwd <dir>]] [--permission-request-env <name>] [--config-change-env <name>] [--substrate <id>] [--record <all|deny|none>] [--json]";
const POLICY_GUARD_USAGE =
  "Usage: soma policy guard --substrate <id> --tool-name <name> --tool-input-env <name> --cwd <dir> [--soma-home <dir>] [--home-dir <dir>] [--private-root <dir>]… [--record <all|deny|none>] [--json]";
const POLICY_PROBES_USAGE =
  "Usage: soma policy probes [--repo <forge>:<host>/<path>] [--soma-home <dir>] [--home-dir <dir>] [--json]";

export const POLICY_PERMISSIONS_USAGE = "Usage: soma policy permissions [list|check-behavior] [--soma-home <dir>] [--home-dir <dir>] [--json]";
const POLICY_GRANT_USAGE = `Usage: soma policy grant <${PERMISSION_ACTIONS.join("|")}> [--cwd <dir>] [--ttl <minutes>m|<hours>h] [--note <text>] [--soma-home <dir>] [--home-dir <dir>] [--json]`;
const POLICY_REVOKE_USAGE = "Usage: soma policy revoke [<action>] [--cwd <dir>] [--expired] [--soma-home <dir>] [--home-dir <dir>] [--json]";

export const POLICY_COMMAND_HELP: { usage: string; subcommands: Record<ParsedPolicyArgs["action"], string> } = {
  usage: [POLICY_CHECK_USAGE, POLICY_SCAN_USAGE, POLICY_PROMOTE_USAGE, POLICY_INSPECT_USAGE, POLICY_GUARD_USAGE, POLICY_PROBES_USAGE, POLICY_PERMISSIONS_USAGE, POLICY_GRANT_USAGE, POLICY_REVOKE_USAGE].join("\n"),
  subcommands: {
    check: POLICY_CHECK_USAGE,
    scan: POLICY_SCAN_USAGE,
    promote: POLICY_PROMOTE_USAGE,
    inspect: POLICY_INSPECT_USAGE,
    guard: POLICY_GUARD_USAGE,
    probes: POLICY_PROBES_USAGE,
    permissions: POLICY_PERMISSIONS_USAGE,
    grant: POLICY_GRANT_USAGE,
    revoke: POLICY_REVOKE_USAGE,
  },
};

export function parsePolicyArgs(args: string[]): ParsedPolicyArgs {
  const [command, action, ...rest] = args;

  if (command !== "policy") {
    throw new Error(POLICY_COMMAND_HELP.subcommands.check);
  }

  if (action === "scan") return parsePolicyScanArgs(command, action, rest);
  if (action === "promote") return parsePolicyPromoteArgs(command, action, rest);
  if (action === "inspect") return parsePolicyInspectArgs(command, action, rest);
  if (action === "guard") return parsePolicyGuardArgs(command, action, rest);
  if (action === "probes") return parsePolicyProbesArgs(command, action, rest);
  if (action === "permissions") return parsePolicyPermissionsArgs(command, action, rest);
  if (action === "grant") return parsePolicyGrantArgs(command, action, rest);
  if (action === "revoke") return parsePolicyRevokeArgs(command, action, rest);
  if (action !== "check") throw new Error(POLICY_COMMAND_HELP.usage);

  const options: Partial<SomaPolicyCheckOptions> = {};
  let json = false;
  let targetsEnv = "";

  for (let index = 0; index < rest.length; index += 1) {
    const arg = rest[index];

    switch (arg) {
      case "--home-dir":
        options.homeDir = readOption(rest, index, arg);
        index += 1;
        break;
      case "--soma-home":
        options.somaHome = readOption(rest, index, arg);
        index += 1;
        break;
      case "--substrate":
        options.substrate = parseSubstrate(readOption(rest, index, arg));
        index += 1;
        break;
      case "--action": {
        const value = readOption(rest, index, arg);
        if (value !== "write" && value !== "delete" && value !== "modify") throw new Error("--action must be one of write, delete, or modify.");
        options.action = value;
        index += 1;
        break;
      }
      case "--destination":
        options.destinationPath = readOption(rest, index, arg);
        index += 1;
        break;
      case "--source":
        options.sourcePath = readOption(rest, index, arg);
        index += 1;
        break;
      case "--content":
        options.content = readOption(rest, index, arg);
        index += 1;
        break;
      case "--content-env": {
        const envName = readOption(rest, index, arg);
        const envContent = process.env[envName];
        if (envContent === undefined) {
          throw new Error(`--content-env ${envName} is not set.`);
        }
        options.content = envContent;
        index += 1;
        break;
      }
      case "--record": {
        const value = readOption(rest, index, arg);
        if (value !== "all" && value !== "deny" && value !== "none") {
          throw new Error("--record must be one of all, deny, or none.");
        }
        options.record = value;
        index += 1;
        break;
      }
      case "--protected-path": {
        const protectedPath = readOption(rest, index, arg);
        (options.protectedPaths ??= []).push({ path: protectedPath, description: protectedPath });
        index += 1;
        break;
      }
      case "--protected-path-name": {
        const name = readOption(rest, index, arg);
        if (!options.protectedPaths || options.protectedPaths.length === 0) {
          throw new Error("--protected-path-name requires a preceding --protected-path.");
        }
        options.protectedPaths[options.protectedPaths.length - 1].description = name;
        index += 1;
        break;
      }
      case "--private-root": {
        (options.privateRoots ??= []).push(readOption(rest, index, arg));
        index += 1;
        break;
      }
      case "--json":
        json = true;
        break;
      case "--targets-env":
        targetsEnv = readOption(rest, index, arg);
        index += 1;
        break;
      default:
        throw new Error(`Unknown option: ${arg}`);
    }
  }

  const missing: string[] = [];
  if (!options.action) missing.push("--action");
  if (!options.destinationPath && !targetsEnv) missing.push("--destination");
  if (missing.length > 0) {
    throw new Error(`soma policy ${action} is missing required option(s): ${missing.join(", ")}.`);
  }

  return {
    command,
    action,
    options: options as SomaPolicyCheckOptions,
    targetsEnv: targetsEnv || undefined,
    json,
  };
}

function parsePolicyGuardArgs(command: "policy", action: "guard", rest: string[]): ParsedPolicyGuardArgs {
  const options: Partial<ToolCallPolicyGuardOptions> = { privateRoots: [] };
  let json = false;

  for (let index = 0; index < rest.length; index += 1) {
    const arg = rest[index];
    switch (arg) {
      case "--home-dir":
        options.homeDir = readOption(rest, index, arg);
        index += 1;
        break;
      case "--soma-home":
        options.somaHome = readOption(rest, index, arg);
        index += 1;
        break;
      case "--substrate":
        options.substrate = parseSubstrate(readOption(rest, index, arg));
        index += 1;
        break;
      case "--cwd":
        options.cwd = readOption(rest, index, arg);
        index += 1;
        break;
      case "--tool-name":
        options.toolName = readOption(rest, index, arg);
        index += 1;
        break;
      case "--tool-input-env": {
        const envName = readOption(rest, index, arg);
        const envInput = process.env[envName];
        if (envInput === undefined) throw new Error(`--tool-input-env ${envName} is not set.`);
        let input: unknown;
        try {
          input = JSON.parse(envInput);
        } catch {
          throw new Error(`--tool-input-env ${envName} must contain a JSON object.`);
        }
        if (!input || typeof input !== "object" || Array.isArray(input)) {
          throw new Error(`--tool-input-env ${envName} must contain a JSON object.`);
        }
        options.toolInput = input as Record<string, unknown>;
        index += 1;
        break;
      }
      case "--private-root":
        options.privateRoots = [...(options.privateRoots ?? []), readOption(rest, index, arg)];
        index += 1;
        break;
      case "--record": {
        const value = readOption(rest, index, arg);
        if (value !== "all" && value !== "deny" && value !== "none") {
          throw new Error("--record must be one of all, deny, or none.");
        }
        options.record = value;
        index += 1;
        break;
      }
      case "--json":
        json = true;
        break;
      default:
        throw new Error(`Unknown option: ${arg}`);
    }
  }

  if (!options.substrate) throw new Error("soma policy guard is missing required option: --substrate.");
  if (!options.toolName) throw new Error("soma policy guard is missing required option: --tool-name.");
  if (!options.toolInput) throw new Error("soma policy guard requires --tool-input-env.");

  return { command, action, options: options as ToolCallPolicyGuardOptions, json };
}

function isPermissionsView(value: string | undefined): value is PolicyPermissionsView {
  return (POLICY_PERMISSIONS_VIEWS as readonly (string | undefined)[]).includes(value);
}

function parsePolicyPermissionsArgs(command: "policy", action: "permissions", args: string[]): ParsedPolicyPermissionsArgs {
  const view: PolicyPermissionsView = args[0] !== "report" && isPermissionsView(args[0]) ? args[0] : "report";
  const rest = view === "report" ? args : args.slice(1);
  const options: ParsedPolicyPermissionsArgs["options"] = {};
  let json = false;
  for (let index = 0; index < rest.length; index += 1) {
    const arg = rest[index];
    if (arg === "--json") json = true;
    else if (arg === "--home-dir") options.homeDir = readOption(rest, index++, arg);
    else if (arg === "--soma-home") options.somaHome = readOption(rest, index++, arg);
    else throw new Error(`Unknown option: ${arg}\n${POLICY_PERMISSIONS_USAGE}`);
  }
  return { command, action, view, options, json };
}

function parsePermissionActionArg(value: string | undefined, usage: string): PermissionAction {
  const known = PERMISSION_ACTIONS as readonly string[];
  if (value === undefined || !known.includes(value)) throw new Error(`${value === undefined ? "Missing action" : `Unknown action: ${value}`}\n${usage}`);
  return value as PermissionAction;
}

/** A `--cwd` value as the absolute directory a grant names, resolved against the directory soma was invoked from. */
function grantDirectory(value: string): string {
  return isAbsolute(value) ? resolve(value) : resolve(invocationCwd(), value);
}

function parsePolicyGrantArgs(command: "policy", action: "grant", args: string[]): ParsedPolicyGrantArgs {
  const options: ParsedPolicyGrantArgs["options"] = { grant: parsePermissionActionArg(args[0], POLICY_GRANT_USAGE) };
  let json = false;
  for (let index = 1; index < args.length; index += 1) {
    const arg = args[index];
    if (arg === "--json") json = true;
    else if (arg === "--home-dir") options.homeDir = readOption(args, index++, arg);
    else if (arg === "--soma-home") options.somaHome = readOption(args, index++, arg);
    else if (arg === "--cwd") options.cwd = grantDirectory(readOption(args, index++, arg));
    else if (arg === "--ttl") options.ttlMs = parseGrantTtl(readOption(args, index++, arg));
    else if (arg === "--note") options.note = readOption(args, index++, arg);
    else throw new Error(`Unknown option: ${arg}\n${POLICY_GRANT_USAGE}`);
  }
  return { command, action, options, json };
}

function parsePolicyRevokeArgs(command: "policy", action: "revoke", args: string[]): ParsedPolicyRevokeArgs {
  const named = args.length > 0 && !args[0].startsWith("--");
  const options: ParsedPolicyRevokeArgs["options"] = { expired: false, ...(named ? { revoke: parsePermissionActionArg(args[0], POLICY_REVOKE_USAGE) } : {}) };
  let json = false;
  for (let index = named ? 1 : 0; index < args.length; index += 1) {
    const arg = args[index];
    if (arg === "--json") json = true;
    else if (arg === "--expired") options.expired = true;
    else if (arg === "--home-dir") options.homeDir = readOption(args, index++, arg);
    else if (arg === "--soma-home") options.somaHome = readOption(args, index++, arg);
    else if (arg === "--cwd") options.cwd = grantDirectory(readOption(args, index++, arg));
    else throw new Error(`Unknown option: ${arg}\n${POLICY_REVOKE_USAGE}`);
  }
  if (options.revoke === undefined && !options.expired) throw new Error(`Name an action to revoke, or pass --expired.\n${POLICY_REVOKE_USAGE}`);
  return { command, action, options, json };
}

function parsePolicyProbesArgs(command: "policy", action: "probes", rest: string[]): ParsedPolicyProbesArgs {
  const options: ParsedPolicyProbesArgs["options"] = {};
  let json = false;

  for (let index = 0; index < rest.length; index += 1) {
    const arg = rest[index];
    switch (arg) {
      case "--repo":
        options.repo = readOption(rest, index, arg);
        index += 1;
        break;
      case "--home-dir":
        options.homeDir = readOption(rest, index, arg);
        index += 1;
        break;
      case "--soma-home":
        options.somaHome = readOption(rest, index, arg);
        index += 1;
        break;
      case "--json":
        json = true;
        break;
      default:
        throw new Error(`Unknown option: ${arg}`);
    }
  }

  return { command, action, options, json };
}

/** `confirmPrincipalPresence` is a test seam, so tests show no real prompt; the CLI never passes one, and no flag, variable or file replaces it. */
export async function runPolicyCli(parsed: ParsedPolicyArgs, env: Readonly<Record<string, string | undefined>> = process.env, confirmPrincipalPresence: ConfirmPrincipalPresence = confirmPrincipalPresenceOnMac): Promise<string> {
  if (parsed.action === "permissions") return runPolicyPermissions(parsed);

  if (parsed.action === "probes") {
    const { describeDeclaredCommand, loadProbeRegistry, probeRegistryKey, resolveGraphRepo } = await import("../graph/index");
    const repo = probeRegistryKey(await resolveGraphRepo(parsed.options.repo));
    const registry = await loadProbeRegistry({
      repo,
      ...(parsed.options.homeDir === undefined ? {} : { homeDir: parsed.options.homeDir }),
      ...(parsed.options.somaHome === undefined ? {} : { somaHome: parsed.options.somaHome }),
    });
    return parsed.json ? `${JSON.stringify(registry, null, 2)}\n` : formatProbeRegistry(registry, describeDeclaredCommand);
  }

  if (parsed.action === "guard") {
    const result = await evaluateToolCallPolicyGuard(parsed.options);
    return parsed.json ? `${JSON.stringify(result, null, 2)}\n` : `${result.decision}: ${result.reason}\n`;
  }

  if (parsed.action === "grant" || parsed.action === "revoke") refuseInsideSession(parsed.action, env);
  if (parsed.action === "grant") return runPolicyGrant(parsed, confirmPrincipalPresence);
  if (parsed.action === "revoke") return runPolicyRevoke(parsed, confirmPrincipalPresence);

  if (parsed.action === "inspect") {
    const result = await withPermissionGate(await inspectRuntimePolicy(parsed.options), parsed);
    return parsed.json ? `${JSON.stringify(result, null, 2)}\n` : formatRuntimePolicyInspectResult(result);
  }

  if (parsed.action === "scan") {
    const result = await scanInboundContent(parsed.options);
    return parsed.json ? `${JSON.stringify(result, null, 2)}\n` : formatInboundScanResult(result);
  }

  if (parsed.action === "promote") {
    const result = await promoteInboundContent(parsed.options);
    return parsed.json
      ? `${JSON.stringify(result, null, 2)}\n`
      : [`Soma inbound content promotion`, `decision: ${result.scan.decision}`, `contentRef: sha256:${result.contentRef.hash}`, `sourcePath: ${result.sourcePath}`].join("\n");
  }

  if (parsed.targetsEnv) {
    const targets = readPolicyTargetsEnv(parsed.targetsEnv);
    const result = await checkSomaPolicyBatch({
      homeDir: parsed.options.homeDir,
      somaHome: parsed.options.somaHome,
      substrate: parsed.options.substrate,
      action: parsed.options.action,
      record: parsed.options.record,
      timestamp: parsed.options.timestamp,
      privateRoots: parsed.options.privateRoots,
      protectedPaths: parsed.options.protectedPaths,
      targets,
    });

    return parsed.json ? `${JSON.stringify(result, null, 2)}\n` : `${result.decision}: ${result.reason}\n`;
  }

  const result = await checkSomaPolicy(parsed.options);
  return parsed.json ? `${JSON.stringify(result, null, 2)}\n` : formatPolicyCheckResult(result);
}

type RuntimeInspection = Awaited<ReturnType<typeof inspectRuntimePolicy>>;

/**
 * Fold the permissions table gate into a tool_call inspection. No current hook
 * asks for it: Codex and Grok hooks installed before they called `soma policy
 * guard` do. A runtime deny or ask stands; otherwise a gate deny or ask replaces
 * the decision.
 */
async function withPermissionGate(result: RuntimeInspection, parsed: ParsedPolicyInspectArgs): Promise<RuntimeInspection> {
  const cwd = parsed.permissionsCwd;
  const toolCall = parsed.options.toolCall;
  if (cwd === undefined || toolCall === undefined || result.decision === "deny" || result.decision === "ask") return result;
  if (!isAbsolute(cwd)) {
    return { ...result, decision: "deny", reason: `Soma permissions table refuses a tool call without an absolute working directory (got ${JSON.stringify(cwd)}).` };
  }
  const toolInput = toolCall.input ?? {};
  const gate = await evaluatePermissionGate({
    somaHome: result.somaHome,
    ...(parsed.options.homeDir === undefined ? {} : { homeDir: parsed.options.homeDir }),
    toolName: toolCall.toolName,
    toolInput,
    writePaths: nativeWritePaths({ substrate: parsed.options.substrate, toolName: toolCall.toolName, toolInput }),
    cwd,
  });
  return gate.decision === "allow" ? result : { ...result, decision: gate.decision, reason: gate.reason };
}

/**
 * Report the permissions table and check behavior.md's permission boundaries
 * against it. `list` prints the table alone and exits 1 only when it is
 * invalid; `check-behavior` and the bare report exit 1 when the table is absent
 * or invalid, when behavior.md lists no permission boundary, or when an
 * ask-before item is not in the table as ask or deny.
 */
async function runPolicyPermissions(parsed: ParsedPolicyPermissionsArgs): Promise<string> {
  const paths = createPaths(parsed.options);
  const loaded = await loadPermissionsTable(paths.root());
  if (parsed.view === "list") {
    const report = parsed.json ? `${JSON.stringify({ ok: loaded.status !== "invalid", table: loaded }, null, 2)}\n` : formatPermissionsTable(loaded).join("\n") + "\n";
    if (loaded.status === "invalid") throw new SomaCliError(report.trimEnd(), 1);
    return report;
  }
  const behaviorPath = paths.resolve("policy", "behavior.md");
  const behavior = parseBehaviorPolicy(await readBehaviorPolicy(behaviorPath));
  const coverage = loaded.status === "ok" ? permissionBoundaryCoverage(behavior, loaded.table) : [];
  const ok = loaded.status === "ok" && coverage.length > 0 && coverage.every((item) => item.covered);
  const report = parsed.json
    ? `${JSON.stringify({ ok, table: loaded, behaviorPath, coverage }, null, 2)}\n`
    : formatPermissionsReport(loaded, behaviorPath, coverage, ok, parsed.view === "report");
  if (!ok) throw new SomaCliError(report.trimEnd(), 1);
  return report;
}

/**
 * Refuse a table edit when the process carries a substrate's session marker.
 * The policy guard already denies the verb in a tool call; this is the second
 * check, for a call the guard cannot see. It reads only the environment, so a
 * script that clears the markers gets past it, and the presence check stops it (#1435).
 */
function refuseInsideSession(action: "grant" | "revoke", env: Readonly<Record<string, string | undefined>>): void {
  const marker = assistantSessionMarker(env);
  if (marker === undefined) return;
  throw new SomaCliError(`soma policy ${action} refuses to run inside an in-substrate assistant session (${marker} is set). The principal runs it from their own terminal, outside every substrate session.`, 1);
}

// Touch ID or the login password; loaded only when a grant or revoke is about to write, never on the guard's start-up path.
const confirmPrincipalPresenceOnMac: ConfirmPrincipalPresence = async (reason) => (await import("../policy/principal-presence")).confirmPrincipalPresence(reason);

/**
 * Add a grant. The policy guard denies this verb inside every substrate's tool
 * calls, so only the principal, from a terminal outside the session, runs it.
 */
async function runPolicyGrant(parsed: ParsedPolicyGrantArgs, confirmPrincipalPresence: ConfirmPrincipalPresence): Promise<string> {
  const { grant: action, cwd, ttlMs, note } = parsed.options;
  const result = await grantPermission(createPaths(parsed.options).root(), {
    action,
    confirmPrincipalPresence,
    ...(cwd === undefined ? {} : { cwd }),
    ...(ttlMs === undefined ? {} : { ttlMs }),
    ...(note === undefined ? {} : { note }),
  });
  return parsed.json ? `${JSON.stringify(result, null, 2)}\n` : `Granted ${formatGrant(result.grant)}.\npath: ${result.path}\n`;
}

/** Remove grants. Exits 1 when an action was named and no grant matched, so a mistyped directory does not read as a revoke. */
async function runPolicyRevoke(parsed: ParsedPolicyRevokeArgs, confirmPrincipalPresence: ConfirmPrincipalPresence): Promise<string> {
  const { revoke: action, cwd, expired } = parsed.options;
  const result = await revokePermissionGrants(createPaths(parsed.options).root(), {
    confirmPrincipalPresence,
    ...(action === undefined ? {} : { action }),
    ...(cwd === undefined ? {} : { cwd }),
    expired,
    ...(parsed.options.homeDir === undefined ? {} : { homeDir: parsed.options.homeDir }),
  });
  const report = parsed.json
    ? `${JSON.stringify(result, null, 2)}\n`
    : [result.removed.length === 0 ? "No grant matched; the table is unchanged." : `Revoked ${result.removed.length}:`, ...result.removed.map((grant) => `- ${formatGrant(grant)}`), `Grants left: ${result.kept}`, `path: ${result.path}`].join("\n") + "\n";
  if (result.removed.length === 0 && action !== undefined) throw new SomaCliError(report.trimEnd(), 1);
  return report;
}

function formatGrant(grant: PermissionGrant): string {
  return `${grant.action} in ${grant.cwd ?? "any directory"}${grant.until ? ` until ${grant.until}` : ""}${grant.note ? ` (${grant.note})` : ""}`;
}

async function readBehaviorPolicy(path: string): Promise<string> {
  try {
    return await readFile(path, "utf8");
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return "";
    throw error;
  }
}

function formatMergeLogins(logins: readonly string[]): string {
  return logins.length === 0 ? "none, so every merge through the verb is refused" : logins.join(", ");
}

function formatPermissionsTable(loaded: PermissionsTableLoad): string[] {
  const lines = ["Soma permissions table", `path: ${loaded.path}`];
  if (loaded.status === "absent") return [...lines, "status: absent; the gate is off and only the table file is guarded."];
  if (loaded.status === "invalid") return [...lines, `status: invalid (${loaded.error}); the guard denies every gated action.`];
  return [
    ...lines,
    "status: loaded",
    "",
    "Actions:",
    ...Object.entries(loaded.table.actions).map(([action, decision]) => `- ${action}: ${decision}`),
    `Grants: ${loaded.table.grants.length === 0 ? "none" : ""}`,
    ...loaded.table.grants.map((grant) => `- ${formatGrant(grant)}`),
    `Merge reviewers (soma ship merge): ${formatMergeLogins(loaded.table.merge?.reviewers ?? [])}`,
    `Merge authors (soma ship merge): ${formatMergeLogins(loaded.table.merge?.authors ?? [])}`,
  ];
}

function formatPermissionsReport(loaded: PermissionsTableLoad, behaviorPath: string, coverage: PermissionBoundaryItem[], ok: boolean, withTable: boolean): string {
  const table = formatPermissionsTable(loaded);
  if (loaded.status !== "ok") return table.join("\n") + "\n";
  return [
    ...(withTable ? [...table, ""] : ["Soma permissions table coverage", `path: ${loaded.path}`, ""]),
    `Permission boundaries in ${behaviorPath}:`,
    ...(coverage.length === 0 ? ["- none found: no Permission section, or no behavior.md, so there is nothing to check the table against"] : coverage.map((item) => `- ${item.covered ? "ok" : "MISSING"}: ${item.text} -> ${item.action ?? "no action"} (${item.decision ?? "not in table"})`)),
    "",
    ok ? "Every permission boundary is in the table as ask or deny." : "Add each MISSING item to the table's actions as ask or deny by hand; `soma policy grant` writes grants only.",
  ].join("\n") + "\n";
}

/**
 * The registry is read-only from the CLI on purpose. Adding an entry is a
 * *loosening* mutation on the gate itself (§4), so it stays identity-bound and
 * fail-closed: the adopter edits the document. A `soma policy probes --allow`
 * would hand the agent a verb for widening the list that constrains it.
 */
function formatProbeRegistry(registry: ProbeRegistry, describeDeclaredCommand: (entry: DeclaredCommand) => string): string {
  const header = [
    "Soma probe registry (DD-16 Amendment A)",
    `repo: ${registry.repo}`,
    `path: ${registry.path}`,
  ];

  if (registry.status === "absent") {
    return [
      ...header,
      "status: absent",
      "",
      "Every `command` and `url` probe refuses on this machine until the document exists.",
      "`git-ref-exists`, `git-merged-into` and `artifact-exists` are ungated and keep working.",
    ].join("\n");
  }

  if (registry.status === "invalid") {
    return [...header, "status: invalid", `reason: it ${registry.reason}`, "", "Every `command` and `url` probe refuses until the document parses."].join("\n");
  }

  return [
    ...header,
    "status: loaded",
    "",
    "Declared commands:",
    ...(registry.commands.length > 0
      ? registry.commands.map((entry) => `- \`${describeDeclaredCommand(entry)}\` in ${entry.cwd}`)
      : ["- none — every `command` probe refuses"]),
    "",
    "Declared url hosts:",
    ...(registry.urlHosts.length > 0 ? registry.urlHosts.map((host) => `- ${host}`) : ["- none — every `url` probe refuses"]),
    "",
    "Adding an entry is a loosening mutation (§4) — edit the document yourself; soma ships no verb that writes it.",
  ].join("\n");
}

function formatPolicyCheckResult(result: SomaPolicyCheckResult): string {
  return [
    "Soma policy check",
    `decision: ${result.decision}`,
    `reason: ${result.reason}`,
    `somaHome: ${result.somaHome}`,
    result.event ? `event: ${result.event.id}` : undefined,
    "",
    "Findings:",
    ...(result.findings.length > 0 ? result.findings.map((finding) => `- ${finding.kind}: ${finding.detail}`) : ["- none"]),
  ]
    .filter((line): line is string => line !== undefined)
    .join("\n");
}

function parseInboundPolicyOptions(rest: string[], requirePath: boolean): { options: InboundContentScanOptions; json: boolean } {
  const options: Partial<InboundContentScanOptions> = {};
  let json = false;

  for (let index = 0; index < rest.length; index += 1) {
    const arg = rest[index];

    switch (arg) {
      case "--home-dir":
        options.homeDir = readOption(rest, index, arg);
        index += 1;
        break;
      case "--soma-home":
        options.somaHome = readOption(rest, index, arg);
        index += 1;
        break;
      case "--substrate":
        options.substrate = parseSubstrate(readOption(rest, index, arg));
        index += 1;
        break;
      case "--path":
        options.sourcePath = readOption(rest, index, arg);
        index += 1;
        break;
      case "--source-uri":
        options.sourceUri = readOption(rest, index, arg);
        index += 1;
        break;
      case "--content":
        options.content = readOption(rest, index, arg);
        index += 1;
        break;
      case "--content-env": {
        const envName = readOption(rest, index, arg);
        const envContent = process.env[envName];
        if (envContent === undefined) {
          throw new Error(`--content-env ${envName} is not set.`);
        }
        options.content = envContent;
        index += 1;
        break;
      }
      case "--record": {
        const value = readOption(rest, index, arg);
        if (value !== "all" && value !== "deny" && value !== "none") {
          throw new Error("--record must be one of all, deny, or none.");
        }
        options.record = value;
        index += 1;
        break;
      }
      case "--json":
        json = true;
        break;
      default:
        throw new Error(`Unknown option: ${arg}`);
    }
  }

  if (requirePath && !options.sourcePath) {
    throw new Error("soma policy promote is missing required option: --path.");
  }
  if (!requirePath && !options.sourcePath && options.content === undefined) {
    throw new Error("soma policy scan requires --path, --content, or --content-env.");
  }

  return { options, json };
}

function parsePolicyScanArgs(command: "policy", action: "scan", rest: string[]): ParsedPolicyScanArgs {
  const parsed = parseInboundPolicyOptions(rest, false);
  return { command, action, ...parsed };
}

function parsePolicyPromoteArgs(command: "policy", action: "promote", rest: string[]): ParsedPolicyPromoteArgs {
  const parsed = parseInboundPolicyOptions(rest, true);
  return { command, action, options: parsed.options as InboundContentScanOptions & { sourcePath: string }, json: parsed.json };
}

function parsePolicyInspectArgs(command: "policy", action: "inspect", rest: string[]): ParsedPolicyInspectArgs {
  const options: Partial<RuntimePolicyInspectOptions> = {};
  let json = false;
  let permissionsCwd: string | undefined;

  for (let index = 0; index < rest.length; index += 1) {
    const arg = rest[index];

    switch (arg) {
      case "--permissions-cwd":
        permissionsCwd = readOption(rest, index, arg);
        index += 1;
        break;
      case "--home-dir":
        options.homeDir = readOption(rest, index, arg);
        index += 1;
        break;
      case "--soma-home":
        options.somaHome = readOption(rest, index, arg);
        index += 1;
        break;
      case "--substrate":
        options.substrate = parseSubstrate(readOption(rest, index, arg));
        index += 1;
        break;
      case "--surface": {
        const surface = readOption(rest, index, arg);
        if (!RUNTIME_POLICY_SURFACES.includes(surface as RuntimePolicySurface)) {
          throw new Error("--surface must be one of prompt, tool_call, permission_request, config_change, or governance_event.");
        }
        options.surface = surface as RuntimePolicySurface;
        index += 1;
        break;
      }
      case "--prompt":
        options.prompt = readOption(rest, index, arg);
        index += 1;
        break;
      case "--prompt-env": {
        const envName = readOption(rest, index, arg);
        const envPrompt = process.env[envName];
        if (envPrompt === undefined) {
          throw new Error(`--prompt-env ${envName} is not set.`);
        }
        options.prompt = envPrompt;
        index += 1;
        break;
      }
      case "--tool-name":
        options.toolCall = { ...(options.toolCall ?? { toolName: "" }), toolName: readOption(rest, index, arg) };
        index += 1;
        break;
      case "--tool-input-env": {
        const envName = readOption(rest, index, arg);
        const envInput = process.env[envName];
        if (envInput === undefined) {
          throw new Error(`--tool-input-env ${envName} is not set.`);
        }
        let input: unknown;
        try {
          input = JSON.parse(envInput);
        } catch {
          throw new Error(`--tool-input-env ${envName} must contain a JSON object.`);
        }
        if (!input || typeof input !== "object" || Array.isArray(input)) {
          throw new Error(`--tool-input-env ${envName} must contain a JSON object.`);
        }
        options.toolCall = { ...(options.toolCall ?? { toolName: "" }), input: input as Record<string, unknown> };
        index += 1;
        break;
      }
      case "--config-change-env": {
        const envName = readOption(rest, index, arg);
        const envInput = process.env[envName];
        if (envInput === undefined) {
          throw new Error(`--config-change-env ${envName} is not set.`);
        }
        let input: unknown;
        try {
          input = JSON.parse(envInput);
        } catch (err: unknown) {
          const detail = err instanceof Error ? err.message : String(err);
          throw new Error(`--config-change-env ${envName} must contain a JSON object: ${detail}`, { cause: err });
        }
        if (!input || typeof input !== "object" || Array.isArray(input)) {
          throw new Error(`--config-change-env ${envName} must contain a JSON object.`);
        }
        options.configChange = input as RuntimePolicyConfigChange;
        index += 1;
        break;
      }
      case "--permission-request-env": {
        const envName = readOption(rest, index, arg);
        const envInput = process.env[envName];
        if (envInput === undefined) {
          throw new Error(`--permission-request-env ${envName} is not set.`);
        }
        let input: unknown;
        try {
          input = JSON.parse(envInput);
        } catch (err: unknown) {
          const detail = err instanceof Error ? err.message : String(err);
          throw new Error(`--permission-request-env ${envName} must contain a JSON object: ${detail}`, { cause: err });
        }
        if (!input || typeof input !== "object" || Array.isArray(input)) {
          throw new Error(`--permission-request-env ${envName} must contain a JSON object.`);
        }
        options.permissionRequest = input as RuntimePolicyPermissionRequest;
        index += 1;
        break;
      }
      case "--record": {
        const value = readOption(rest, index, arg);
        if (value !== "all" && value !== "deny" && value !== "none") {
          throw new Error("--record must be one of all, deny, or none.");
        }
        options.record = value;
        index += 1;
        break;
      }
      case "--json":
        json = true;
        break;
      default:
        throw new Error(`Unknown option: ${arg}`);
    }
  }

  if (!options.surface) {
    throw new Error("soma policy inspect is missing required option: --surface.");
  }
  if (options.surface === "prompt" && options.prompt === undefined) {
    throw new Error("soma policy inspect --surface prompt requires --prompt or --prompt-env.");
  }
  if (options.surface === "tool_call" && (!options.toolCall?.toolName || !options.toolCall.input)) {
    throw new Error("soma policy inspect --surface tool_call requires --tool-name and --tool-input-env.");
  }
  if (options.surface === "config_change" && !options.configChange) {
    throw new Error("soma policy inspect --surface config_change requires --config-change-env.");
  }
  if (options.surface === "permission_request" && !options.permissionRequest) {
    throw new Error("soma policy inspect --surface permission_request requires --permission-request-env.");
  }
  if (permissionsCwd !== undefined && options.surface !== "tool_call") {
    throw new Error("soma policy inspect --permissions-cwd applies only to --surface tool_call.");
  }

  return { command, action, options: options as RuntimePolicyInspectOptions, ...(permissionsCwd === undefined ? {} : { permissionsCwd }), json };
}

function formatInboundScanResult(result: Awaited<ReturnType<typeof scanInboundContent>>): string {
  return [
    "Soma inbound content scan",
    `decision: ${result.decision}`,
    `reason: ${result.reason}`,
    `scanner: ${result.scanner}`,
    `contentRef: sha256:${result.contentHash}`,
    `somaHome: ${result.somaHome}`,
    result.audit?.event ? `event: ${result.audit.event.id}` : undefined,
    result.audit?.tracePath ? `trace: ${result.audit.tracePath}` : undefined,
    "",
    "Findings:",
    ...(result.findings.length > 0 ? result.findings.map((finding) => `- ${finding.kind}: ${finding.detail}`) : ["- none"]),
  ]
    .filter((line): line is string => line !== undefined)
    .join("\n");
}

function formatRuntimePolicyInspectResult(result: Awaited<ReturnType<typeof inspectRuntimePolicy>>): string {
  return [
    "Soma runtime policy inspection",
    `surface: ${result.surface}`,
    `decision: ${result.decision}`,
    `reason: ${result.reason}`,
    `somaHome: ${result.somaHome}`,
    result.audit?.event ? `event: ${result.audit.event.id}` : undefined,
    result.audit?.tracePath ? `trace: ${result.audit.tracePath}` : undefined,
    "",
    "Findings:",
    ...(result.findings.length > 0 ? result.findings.map((finding) => `- ${finding.severity} ${finding.kind}: ${finding.detail}`) : ["- none"]),
  ]
    .filter((line): line is string => line !== undefined)
    .join("\n");
}

function readPolicyTargetsEnv(envName: string): SomaPolicyBatchTarget[] {
  const envContent = process.env[envName];
  if (envContent === undefined) {
    throw new Error(`--targets-env ${envName} is not set.`);
  }

  let targets: unknown;
  try {
    targets = JSON.parse(envContent);
  } catch {
    throw new Error(`--targets-env ${envName} must contain valid JSON targets.`);
  }

  if (
    !Array.isArray(targets) ||
    targets.some(
      (target) =>
        !target ||
        typeof target !== "object" ||
        typeof (target as SomaPolicyBatchTarget).filePath !== "string" ||
        ((target as SomaPolicyBatchTarget).action !== undefined &&
          (typeof (target as SomaPolicyBatchTarget).action !== "string" ||
            !["write", "delete", "modify"].includes((target as SomaPolicyBatchTarget).action ?? ""))) ||
        ((target as SomaPolicyBatchTarget).content !== undefined && typeof (target as SomaPolicyBatchTarget).content !== "string") ||
        ((target as SomaPolicyBatchTarget).sourcePath !== undefined && typeof (target as SomaPolicyBatchTarget).sourcePath !== "string"),
    )
  ) {
    throw new Error(
      `--targets-env ${envName} must contain an array of targets with string filePath values and optional string content/sourcePath values. Optional action must be one of write, delete, or modify.`,
    );
  }

  return targets as SomaPolicyBatchTarget[];
}
