import {
  createSomaSnapshot,
  listSomaSnapshots,
  rollbackSomaSnapshot,
} from "../home/index";
import type {
  SomaSnapshotListOptions,
  SomaSnapshotOptions,
  SomaSnapshotRollbackOptions,
} from "../home/types";
import { HOME_FLAGS, flagError, flagTable, flagUsage, parseFlags, positiveInteger, refuseUnknown } from "./flags";

const SNAPSHOT_FLAGS = flagTable({ "--name": { value: "<name>" }, "--trigger": { value: "<trigger>" }, ...HOME_FLAGS });
const HISTORY_FLAGS = flagTable({ "--limit": { value: "<n>", parse: positiveInteger("--limit") }, ...HOME_FLAGS });

export const SNAPSHOT_USAGE = `Usage: soma snapshot ${flagUsage(SNAPSHOT_FLAGS)}`;
export const HISTORY_USAGE = `Usage: soma history ${flagUsage(HISTORY_FLAGS)}`;
export const ROLLBACK_USAGE = `Usage: soma rollback <snapshot> ${flagUsage(HOME_FLAGS)}`;

const SNAPSHOT_HISTORY_USAGE = HISTORY_USAGE.replace("soma history", "soma snapshot history");
const SNAPSHOT_ROLLBACK_USAGE = ROLLBACK_USAGE.replace("soma rollback", "soma snapshot rollback");

export const SNAPSHOT_COMMAND_HELP = {
  snapshot: { usage: `${SNAPSHOT_USAGE} | soma snapshot <history|rollback> ...`, subcommands: { history: SNAPSHOT_HISTORY_USAGE, rollback: SNAPSHOT_ROLLBACK_USAGE } },
  history: { usage: HISTORY_USAGE },
  rollback: { usage: ROLLBACK_USAGE },
} as const;

export interface ParsedSnapshotArgs {
  command: "snapshot";
  options: SomaSnapshotOptions;
}

export interface ParsedHistoryArgs {
  command: "history";
  options: SomaSnapshotListOptions;
}

export interface ParsedRollbackArgs {
  command: "rollback";
  options: SomaSnapshotRollbackOptions;
}

export type ParsedSnapshotCommandArgs = ParsedSnapshotArgs | ParsedHistoryArgs | ParsedRollbackArgs;

/**
 * `soma snapshot [create flags]`, `soma snapshot history` or `soma snapshot
 * rollback <snapshot>`. The top-level `history` and `rollback` stay as aliases.
 */
export function parseSnapshotCommandArgs(args: string[]): ParsedSnapshotCommandArgs {
  const [, subcommand, ...rest] = args;
  if (subcommand === "history") return parseHistoryArgs(["history", ...rest]);
  if (subcommand !== "rollback") return parseSnapshotArgs(args);
  try {
    return parseRollbackArgs(["rollback", ...rest]);
  } catch (error) {
    // Name the spelling the principal typed in the usage error, not the alias.
    if (error instanceof Error && error.message === ROLLBACK_USAGE) throw new Error(SNAPSHOT_ROLLBACK_USAGE, { cause: error });
    throw error;
  }
}

export function parseSnapshotArgs([, ...rest]: string[]): ParsedSnapshotArgs {
  return { command: "snapshot", options: parseFlags(SNAPSHOT_FLAGS, rest, flagError, refuseUnknown) };
}

export function parseHistoryArgs([, ...rest]: string[]): ParsedHistoryArgs {
  return { command: "history", options: parseFlags(HISTORY_FLAGS, rest, flagError, refuseUnknown) };
}

export function parseRollbackArgs([, snapshot, ...rest]: string[]): ParsedRollbackArgs {
  if (!snapshot || snapshot.startsWith("--")) throw new Error(ROLLBACK_USAGE);
  return { command: "rollback", options: { snapshot, ...parseFlags(HOME_FLAGS, rest, flagError, refuseUnknown) } };
}

export async function runSnapshotCli(parsed: ParsedSnapshotCommandArgs): Promise<string> {
  if (parsed.command === "snapshot") {
    const snapshot = await createSomaSnapshot(parsed.options);
    return [
      "soma snapshot — created",
      `id: ${snapshot.id}`,
      `name: ${snapshot.name}`,
      `trigger: ${snapshot.trigger}`,
      `somaHome: ${snapshot.somaHome}`,
      "",
    ].join("\n");
  }
  if (parsed.command === "history") {
    const entries = await listSomaSnapshots(parsed.options);
    if (entries.length === 0) {
      return "soma history — no snapshots found\n";
    }
    return [
      "soma history",
      "",
      ...entries.map((entry) => `${entry.id.slice(0, 12)}  ${entry.createdAt}  ${entry.name}`),
      "",
    ].join("\n");
  }
  const rollback = await rollbackSomaSnapshot(parsed.options);
  return [
    "soma rollback — restored",
    `id: ${rollback.id}`,
    `name: ${rollback.name}`,
    `somaHome: ${rollback.somaHome}`,
    "",
  ].join("\n");
}
