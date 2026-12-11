import { defaultSomaHome, invocationCwd } from "../core/index";
import { loadPermissionsTable } from "../policy/permissions";
import { githubShipForgeFor, shipMerge } from "../ship/index";

export interface ParsedShipArgs {
  command: "ship";
  action: "merge";
  number: number;
}

export const SHIP_COMMAND_HELP = {
  usage: "Usage: soma ship merge <pr-number>",
  subcommands: {
    merge: "Usage: soma ship merge <pr-number>",
  },
};

/**
 * No `--soma-home` and no repository argument, on purpose: a caller that could
 * name the permissions table could grant itself, and one that could name the
 * repository could spend a grant made for another directory.
 */
export function parseShipArgs(args: string[]): ParsedShipArgs {
  const [command, action, ...operands] = args;
  const number = /^#?([1-9]\d*)$/u.exec(operands.join(" "))?.[1];
  if (command !== "ship" || action !== "merge" || number === undefined) throw new Error(SHIP_COMMAND_HELP.usage);
  return { command, action, number: Number(number) };
}

export async function runShipCli(parsed: ParsedShipArgs): Promise<string> {
  const cwd = invocationCwd();
  const result = await shipMerge({
    number: parsed.number,
    cwd,
    table: await loadPermissionsTable(defaultSomaHome()),
    forge: () => githubShipForgeFor(cwd),
  });
  return `Merged ${result.repo}#${result.number} (head ${result.headSha}) into ${result.baseRef}: ${result.mergeSha}`;
}
