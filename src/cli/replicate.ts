import {
  REPLICATION_CONFLICTS_FILE,
  REPROJECT_REMINDER,
  ReplicaRefusedError,
  initReplica,
  isReplicationScope,
  replicaExchange,
  replicaPlan,
  replicaPull,
  replicaPush,
  replicaResolve,
  replicaStatus,
  type RefusedPath,
  type ReplicaConflict,
  type ReplicaOptions,
  type ReplicaPullResult,
  type ReplicaPushResult,
  type ReplicaStatus,
  type ReplicationScope,
} from "../replicate/index";
import { SomaCliError } from "./errors";
import { readOption } from "./parse-utils";

export const REPLICATE_ACTIONS = ["init", "status", "plan", "pull", "push", "exchange", "resolve"] as const;
export type ReplicateAction = (typeof REPLICATE_ACTIONS)[number];

const HOME_FLAGS = "[--home-dir <dir>] [--soma-home <dir>] [--json]";

export const REPLICATE_COMMAND_HELP = {
  usage: `Usage: soma replicate <${REPLICATE_ACTIONS.join("|")}> ${HOME_FLAGS}`,
  subcommands: {
    init: `Usage: soma replicate init --remote <git-url> [--branch <name>] [--enable <scope>]... [--allow-private <scope>]... ${HOME_FLAGS}`,
    status: `Usage: soma replicate status ${HOME_FLAGS}`,
    plan: `Usage: soma replicate plan ${HOME_FLAGS}`,
    pull: `Usage: soma replicate pull ${HOME_FLAGS}`,
    push: `Usage: soma replicate push ${HOME_FLAGS}`,
    exchange: `Usage: soma replicate exchange ${HOME_FLAGS}`,
    resolve: `Usage: soma replicate resolve (<path>... | --all) --keep <local|remote> ${HOME_FLAGS}`,
  } satisfies Record<ReplicateAction, string>,
};

export interface ParsedReplicateArgs {
  command: "replicate";
  action: ReplicateAction;
  options: ReplicaOptions;
  json: boolean;
  remote?: string;
  branch?: string;
  enable: ReplicationScope[];
  allowPrivate: ReplicationScope[];
  paths: string[];
  all: boolean;
  keep?: "local" | "remote";
}

function isAction(value: string | undefined): value is ReplicateAction {
  return value !== undefined && (REPLICATE_ACTIONS as readonly string[]).includes(value);
}

function readScope(args: string[], index: number, flag: string): ReplicationScope {
  const value = readOption(args, index, flag);
  if (!isReplicationScope(value)) throw new Error(`${flag}: unknown replication scope ${value}.`);
  return value;
}

export function parseReplicateArgs(args: string[]): ParsedReplicateArgs {
  const [command, action, ...rest] = args;
  if (command !== "replicate" || !isAction(action)) throw new Error(REPLICATE_COMMAND_HELP.usage);
  const parsed: ParsedReplicateArgs = { command, action, options: {}, json: false, enable: [], allowPrivate: [], paths: [], all: false };
  for (let index = 0; index < rest.length; index += 1) {
    const arg = rest[index] ?? "";
    switch (arg) {
      case "--home-dir":
        parsed.options.homeDir = readOption(rest, index, arg);
        index += 1;
        break;
      case "--soma-home":
        parsed.options.somaHome = readOption(rest, index, arg);
        index += 1;
        break;
      case "--json":
        parsed.json = true;
        break;
      case "--remote":
        if (action !== "init") throw new Error(`--remote belongs to 'soma replicate init'.`);
        parsed.remote = readOption(rest, index, arg);
        index += 1;
        break;
      case "--branch":
        if (action !== "init") throw new Error(`--branch belongs to 'soma replicate init'.`);
        parsed.branch = readOption(rest, index, arg);
        index += 1;
        break;
      case "--enable":
        if (action !== "init") throw new Error(`--enable belongs to 'soma replicate init'.`);
        parsed.enable.push(readScope(rest, index, arg));
        index += 1;
        break;
      case "--allow-private":
        if (action !== "init") throw new Error(`--allow-private belongs to 'soma replicate init'.`);
        parsed.allowPrivate.push(readScope(rest, index, arg));
        index += 1;
        break;
      case "--all":
        if (action !== "resolve") throw new Error(`--all belongs to 'soma replicate resolve'.`);
        parsed.all = true;
        break;
      case "--keep": {
        if (action !== "resolve") throw new Error(`--keep belongs to 'soma replicate resolve'.`);
        const keep = readOption(rest, index, arg);
        if (keep !== "local" && keep !== "remote") throw new Error("--keep takes local or remote.");
        parsed.keep = keep;
        index += 1;
        break;
      }
      default:
        if (action === "resolve" && !arg.startsWith("-")) {
          parsed.paths.push(arg);
          break;
        }
        throw new Error(`Unknown option: ${arg}\n${REPLICATE_COMMAND_HELP.subcommands[action]}`);
    }
  }
  if (action === "init" && parsed.remote === undefined) throw new Error(REPLICATE_COMMAND_HELP.subcommands.init);
  if (action === "resolve" && (parsed.keep === undefined || (parsed.paths.length === 0) === !parsed.all)) {
    throw new Error(REPLICATE_COMMAND_HELP.subcommands.resolve);
  }
  return parsed;
}

function short(commit: string | null): string {
  return commit === null ? "none" : commit.slice(0, 12);
}

function listSection(title: string, items: readonly string[], limit = 20): string[] {
  if (items.length === 0) return [`${title}: none`];
  const shown = items.slice(0, limit).map((item) => `  ${item}`);
  if (items.length > limit) shown.push(`  … and ${items.length - limit} more`);
  return [`${title} (${items.length}):`, ...shown];
}

function refusedLines(title: string, refused: readonly RefusedPath[]): string[] {
  return listSection(title, refused.map((entry) => `${entry.path} [${entry.reason}]`));
}

function conflictLines(conflicts: readonly ReplicaConflict[]): string[] {
  return listSection(
    "conflicts",
    conflicts.map((conflict) => `${conflict.path} [${conflict.kind}${conflict.keys === undefined ? "" : `: ${conflict.keys.join(", ")}`}]`),
  );
}

function renderStatus(status: ReplicaStatus): string[] {
  return [
    `somaHome: ${status.somaHome}`,
    `replica: ${status.replicaId}`,
    `remote: ${status.remote} (branch ${status.branch})`,
    `last exchanged: ${short(status.baseCommit)}; last fetched remote: ${short(status.remoteCommit)}`,
    "scopes:",
    ...status.scopes.map((scope) =>
      `  ${scope.scope.padEnd(13)} ${scope.active ? "on " : "off"} (${scope.default})${scope.heldBack > 0 ? `, ${scope.heldBack} file(s) held back` : ""}`),
    ...listSection("local changes", status.localChanges),
    ...listSection("pending remote changes", status.pendingRemote),
    ...refusedLines("refused local paths", status.refused),
    ...refusedLines("refused remote paths", status.refusedRemote),
    ...conflictLines(status.conflicts),
  ];
}

function renderPull(result: ReplicaPullResult): string[] {
  if (result.upToDate) {
    return [`soma replicate pull — up to date with ${short(result.remoteCommit)}`, ...conflictLines(result.conflicts)];
  }
  return [
    `soma replicate pull — ${result.conflicts.length === 0 ? "applied" : "applied with conflicts"} ${short(result.remoteCommit)}`,
    `snapshot: ${short(result.snapshotId)} (undo with 'soma rollback ${short(result.snapshotId)}')`,
    ...listSection("applied", result.applied.map((step) => `${step.action} ${step.path}`)),
    `events appended: ${result.eventsAppended}`,
    ...(result.malformedEventsTotal > 0 ? [`malformed event rows kept out: ${result.malformedEventsTotal} (see ${REPLICATION_CONFLICTS_FILE})`] : []),
    ...refusedLines("refused remote paths", result.refusedRemote),
    ...conflictLines(result.conflicts),
    REPROJECT_REMINDER,
  ];
}

function renderPush(result: ReplicaPushResult): string[] {
  if (result.upToDate) return [`soma replicate push — nothing to push; remote is at ${short(result.commit)}`];
  return [
    `soma replicate push — pushed ${short(result.commit)}`,
    `snapshot: ${short(result.snapshotId)}`,
    ...listSection("changed paths", result.changedPaths),
  ];
}

function conflictExit(text: string, conflicts: readonly ReplicaConflict[]): string {
  if (conflicts.length === 0) return text;
  throw new SomaCliError(
    `${text}\nRefusing last-writer-wins: settle each conflict with 'soma replicate resolve <path> --keep local|remote', then pull again.`,
    1,
  );
}

async function run(parsed: ParsedReplicateArgs): Promise<string> {
  const json = (value: unknown): string => JSON.stringify(value, null, 2);
  switch (parsed.action) {
    case "init": {
      const config = await initReplica({ ...parsed.options, remote: parsed.remote ?? "", branch: parsed.branch, enable: parsed.enable, allowPrivate: parsed.allowPrivate });
      if (parsed.json) return json(config);
      return [
        "soma replicate init — configured",
        `replica: ${config.replicaId}`,
        `remote: ${config.remote} (branch ${config.branch})`,
        `opted-in scopes: ${config.enabledScopes.length === 0 ? "none" : config.enabledScopes.join(", ")}`,
      ].join("\n");
    }
    case "status": {
      const status = await replicaStatus(parsed.options);
      return parsed.json ? json(status) : ["soma replicate status", ...renderStatus(status)].join("\n");
    }
    case "plan": {
      const plan = await replicaPlan(parsed.options);
      if (parsed.json) return json(plan);
      return [
        "soma replicate plan — nothing applied",
        ...renderStatus(plan),
        ...listSection("pull would", plan.pull.map((step) => `${step.action} ${step.path}`)),
        `pull would append events: ${plan.eventsToAppend}`,
        `push: ${plan.pushBlocked ?? "would publish the local changes"}`,
      ].join("\n");
    }
    case "pull": {
      const result = await replicaPull(parsed.options);
      return conflictExit(parsed.json ? json(result) : renderPull(result).join("\n"), result.conflicts);
    }
    case "push": {
      const result = await replicaPush(parsed.options);
      return parsed.json ? json(result) : renderPush(result).join("\n");
    }
    case "exchange": {
      const result = await replicaExchange(parsed.options);
      const text = parsed.json ? json(result) : [...renderPull(result.pull), ...(result.push === undefined ? [] : renderPush(result.push))].join("\n");
      return conflictExit(text, result.pull.conflicts);
    }
    case "resolve": {
      const result = await replicaResolve({ ...parsed.options, paths: parsed.paths, all: parsed.all, keep: parsed.keep ?? "local" });
      if (parsed.json) return json(result);
      return [
        `soma replicate resolve — kept ${parsed.keep} for ${result.resolved.length} path(s)`,
        ...result.resolved.map((path) => `  ${path}`),
        ...conflictLines(result.remaining),
        "Run 'soma replicate pull' to finish the exchange.",
      ].join("\n");
    }
  }
}

export async function runReplicateCli(parsed: ParsedReplicateArgs): Promise<string> {
  try {
    return await run(parsed);
  } catch (error) {
    if (error instanceof ReplicaRefusedError) throw new SomaCliError(error.message, 1);
    throw error;
  }
}
