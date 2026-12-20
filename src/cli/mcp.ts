import { stat } from "node:fs/promises";
import type { Readable, Writable } from "node:stream";
import { defaultSomaHome, isEnoent } from "../core/index";
import type { SubstrateId } from "../core/types";
import { serveMcp } from "../mcp/index";
import { readOption } from "./parse-utils";
import { parseSubstrate } from "./substrate";

const SERVE_USAGE = "Usage: soma mcp serve [--soma-home <dir>] [--home-dir <dir>] [--substrate <id>]";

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
  const parsed: ParsedMcpArgs = { command, action, substrate: "custom" };
  for (let index = 0; index < rest.length; index += 2) {
    const flag = rest[index];
    if (flag !== "--soma-home" && flag !== "--home-dir" && flag !== "--substrate") throw new Error(`Unknown option: ${flag}\n${SERVE_USAGE}`);
    const value = readOption(rest, index, flag);
    if (flag === "--soma-home") parsed.somaHome = value;
    else if (flag === "--home-dir") parsed.homeDir = value;
    else parsed.substrate = parseSubstrate(value);
  }
  return parsed;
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
