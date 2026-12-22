import { stat } from "node:fs/promises";
import type { Readable, Writable } from "node:stream";
import { defaultSomaHome, isEnoent } from "../core/index";
import type { SubstrateId } from "../core/types";
import { serveMcp } from "../mcp/index";
import { HOME_FLAGS, flagError, flagTable, flagUsage, parseFlags } from "./flags";
import { parseSubstrate } from "./substrate";

export const MCP_SERVE_FLAGS = flagTable({
  "--soma-home": HOME_FLAGS["--soma-home"],
  "--home-dir": HOME_FLAGS["--home-dir"],
  "--substrate": { value: "<id>", parse: parseSubstrate },
});
const SERVE_USAGE = `Usage: soma mcp serve ${flagUsage(MCP_SERVE_FLAGS)}`;

export const MCP_COMMAND_HELP = {
  usage: SERVE_USAGE,
  subcommands: {
    serve: `${SERVE_USAGE}\n  Serve read-only Soma tools to an MCP client over stdio (docs/mcp-server.md).`,
  },
};

export interface ParsedMcpArgs {
  command: "mcp";
  action: "serve";
  homeDir?: string;
  somaHome?: string;
  substrate: SubstrateId;
}

export function parseMcpArgs(args: string[]): ParsedMcpArgs {
  const [command, action, ...rest] = args;
  if (command !== "mcp" || action !== "serve") throw new Error(SERVE_USAGE);
  const options = parseFlags(MCP_SERVE_FLAGS, rest, flagError, (argument) => { throw new Error(`Unknown option: ${argument}\n${SERVE_USAGE}`); });
  return { command, action, substrate: "custom", ...options };
}

export async function runMcpCli(
  parsed: ParsedMcpArgs,
  io: { input: Readable; output: Writable } = { input: process.stdin, output: process.stdout },
): Promise<string> {
  const somaHome = defaultSomaHome(parsed);
  let isDirectory: boolean;
  try {
    isDirectory = (await stat(somaHome)).isDirectory();
  } catch (error) {
    if (!isEnoent(error)) throw error;
    isDirectory = false;
  }
  if (!isDirectory) throw new Error(`Soma home not found: ${somaHome}`);
  await serveMcp({ somaHome, substrate: parsed.substrate, ...io });
  return "";
}
