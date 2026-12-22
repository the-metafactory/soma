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
  type ReplicaInitOptions,
  type ReplicaOptions,
  type ReplicaPullResult,
  type ReplicaPushResult,
  type ReplicaResolveOptions,
  type ReplicaStatus,
  type ReplicationScope,
} from "../replicate/index";
import { SomaCliError } from "./errors";
import { HOME_FLAGS, flagError, flagTable, flagUsage, parseFlags, type FlagFault } from "./flags";

export const REPLICATE_ACTIONS = ["init", "status", "plan", "pull", "push", "exchange", "resolve"] as const;
export type ReplicateAction = (typeof REPLICATE_ACTIONS)[number];

const COMMON_FLAGS = flagTable({ ...HOME_FLAGS, "--json": {} });
const INIT_FLAGS = flagTable({
  "--remote": { value: "<git-url>", required: true },
  "--branch": { value: "<name>" },
  "--enable": { value: "<scope>", repeat: true, parse: scopeOf("--enable") },
  "--allow-private": { value: "<scope>", repeat: true, parse: scopeOf("--allow-private") },
});
const ALL_FLAGS = flagTable({ "--all": { required: "by-caller" } });
const KEEP_FLAGS = flagTable({ "--keep": { value: "<local|remote>", required: true, parse: parseKeep } });
const RESOLVE_FLAGS = flagTable({ ...ALL_FLAGS, ...KEEP_FLAGS });

const COMMON_USAGE = flagUsage(COMMON_FLAGS);

export const REPLICATE_COMMAND_HELP = {
  usage: `Usage: soma replicate <${REPLICATE_ACTIONS.join("|")}> ${COMMON_USAGE}`,
  subcommands: {
    init: `Usage: soma replicate init ${flagUsage(INIT_FLAGS)} ${COMMON_USAGE}`,
    status: `Usage: soma replicate status ${COMMON_USAGE}`,
    plan: `Usage: soma replicate plan ${COMMON_USAGE}`,
    pull: `Usage: soma replicate pull ${COMMON_USAGE}`,
    push: `Usage: soma replicate push ${COMMON_USAGE}`,
    exchange: `Usage: soma replicate exchange ${COMMON_USAGE}`,
    resolve: `Usage: soma replicate resolve (<path>... | ${flagUsage(ALL_FLAGS)}) ${flagUsage(KEEP_FLAGS)} ${COMMON_USAGE}`,
  } satisfies Record<ReplicateAction, string>,
};

export type ParsedReplicateArgs = { command: "replicate"; json: boolean } & (
  | { action: "init"; options: ReplicaInitOptions }
  | { action: "resolve"; options: ReplicaResolveOptions }
  | { action: Exclude<ReplicateAction, "init" | "resolve">; options: ReplicaOptions }
);

function isAction(value: string | undefined): value is ReplicateAction {
  return value !== undefined && (REPLICATE_ACTIONS as readonly string[]).includes(value);
}

function scopeOf(flag: string): (value: string) => ReplicationScope {
  return (value) => {
    if (!isReplicationScope(value)) throw new Error(`${flag}: unknown replication scope ${value}.`);
    return value;
  };
}

function parseKeep(value: string): "local" | "remote" {
  if (value !== "local" && value !== "remote") throw new Error("--keep takes local or remote.");
  return value;
}

function refuseArgument(action: ReplicateAction, argument: string): never {
  if (Object.hasOwn(INIT_FLAGS, argument)) throw new Error(`${argument} belongs to 'soma replicate init'.`);
  if (Object.hasOwn(RESOLVE_FLAGS, argument)) throw new Error(`${argument} belongs to 'soma replicate resolve'.`);
  throw new Error(`Unknown option: ${argument}\n${REPLICATE_COMMAND_HELP.subcommands[action]}`);
}

export function parseReplicateArgs(args: string[]): ParsedReplicateArgs {
  const [command, action, ...rest] = args;
  if (command !== "replicate" || !isAction(action)) throw new Error(REPLICATE_COMMAND_HELP.usage);
  const usage = REPLICATE_COMMAND_HELP.subcommands[action];
  const report = (fault: FlagFault): Error => fault.kind === "required" ? new Error(usage) : flagError(fault);
  const refuse = (argument: string): never => refuseArgument(action, argument);

  if (action === "init") {
    const { json, ...options } = parseFlags({ ...INIT_FLAGS, ...COMMON_FLAGS }, rest, report, refuse);
    return { command, action, json, options };
  }
  if (action === "resolve") {
    const paths: string[] = [];
    const { json, ...options } = parseFlags({ ...RESOLVE_FLAGS, ...COMMON_FLAGS }, rest, report, (argument) => {
      if (argument.startsWith("-")) refuse(argument);
      paths.push(argument);
    });
    if ((paths.length === 0) === !options.all) throw new Error(usage);
    return { command, action, json, options: { ...options, paths } };
  }
  const { json, ...options } = parseFlags(COMMON_FLAGS, rest, report, refuse);
  return { command, action, json, options };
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
      const config = await initReplica(parsed.options);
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
      const result = await replicaResolve(parsed.options);
      if (parsed.json) return json(result);
      return [
        `soma replicate resolve — kept ${parsed.options.keep} for ${result.resolved.length} path(s)`,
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
