import { INFERENCE_COMMAND_HELP, runInferenceCli } from "./tools/inference";
import { LEARNING_COMMAND_HELP, runLearningCli, runMetricsCli, runOpinionCli, runSessionCli } from "./tools/learning";
import { RELATIONSHIP_REFLECT_USAGE, runRelationshipCli } from "./tools/relationship";
import { WISDOM_COMMAND_HELP, runWisdomCli } from "./tools/wisdom";

export interface ParsedInferenceArgs {
  command: "inference";
  args: string[];
}

export interface ParsedRawToolArgs {
  command: "learning" | "opinion" | "metrics" | "session" | "relationship" | "wisdom";
  args: string[];
}

export type ParsedToolArgs = ParsedInferenceArgs | ParsedRawToolArgs;

export const TOOL_COMMANDS = ["inference", "learning", "opinion", "metrics", "session", "relationship", "wisdom"] as const;

export const TOOL_COMMAND_HELP: Record<ParsedToolArgs["command"], { usage: string; subcommands?: Record<string, string> }> = {
  inference: INFERENCE_COMMAND_HELP,
  ...LEARNING_COMMAND_HELP,
  relationship: {
    usage: RELATIONSHIP_REFLECT_USAGE,
    subcommands: {
      reflect: RELATIONSHIP_REFLECT_USAGE,
    },
  },
  wisdom: WISDOM_COMMAND_HELP,
};

const TOOL_RUNNERS: Record<ParsedToolArgs["command"], (args: string[]) => Promise<string> | string> = {
  inference: runInferenceCli,
  learning: runLearningCli,
  opinion: runOpinionCli,
  metrics: runMetricsCli,
  session: runSessionCli,
  relationship: runRelationshipCli,
  wisdom: runWisdomCli,
};

export function isToolCommand(command: string): command is ParsedToolArgs["command"] {
  return (TOOL_COMMANDS as readonly string[]).includes(command);
}

export function isParsedToolArgs(parsed: { command: string }): parsed is ParsedToolArgs {
  return isToolCommand(parsed.command);
}

export function parseToolArgs(args: string[]): ParsedToolArgs {
  const [command, ...rest] = args;
  if (!command || !isToolCommand(command)) {
    throw new Error("Usage: soma <tool> ...");
  }

  return { command, args: rest };
}

export async function runToolCli(parsed: ParsedToolArgs): Promise<string> {
  return TOOL_RUNNERS[parsed.command](parsed.args);
}
