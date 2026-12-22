import { advisor, inference } from "../../tools/inference/index";
import { createAutoInferenceBackend } from "../../tools/index";
import { createAnthropicApiBackend } from "../../tools/index";
import { createClaudeCodeBackend } from "../../tools/index";
import { FlagFault, HOME_FLAGS, flagTable, flagUsage, parseFlags } from "../flags";
import { flagError } from "./tool-flags";
import type { InferenceBackend, InferenceLevel, InferenceMode, InferenceOptions } from "../../tools/inference/index";

type InferenceCliBackendKind = "auto" | "claude-code" | "anthropic-api";

export interface InferenceCliOptions extends InferenceOptions {
  prompt?: string;
  autoState?: boolean;
  allowNetwork?: boolean;
  backendKind?: InferenceCliBackendKind;
}

export interface InferenceCliDeps {
  backend?: InferenceBackend;
  readStdin?: () => string | Promise<string>;
}

const LEVELS = new Set(["fast", "standard", "smart"]);

function parseLevel(value: string): InferenceLevel {
  if (LEVELS.has(value)) {
    return value as InferenceLevel;
  }
  throw new FlagFault("invalid", "--level must be one of fast, standard, or smart");
}

function parseMode(value: string): InferenceMode {
  if (value === "advisor") {
    return "advisor";
  }
  if (value === "inference") {
    return "inference";
  }
  throw new FlagFault("invalid", "--mode must be one of inference or advisor");
}

function parseBackend(value: string): InferenceCliBackendKind {
  if (value === "auto" || value === "claude-code" || value === "anthropic-api") {
    return value;
  }
  throw new FlagFault("invalid", "--backend must be one of auto, claude-code, or anthropic-api");
}

function parseTimeout(value: string): number {
  const milliseconds = Number(value);
  if (!Number.isInteger(milliseconds) || milliseconds <= 0) {
    throw new FlagFault("invalid", "--timeout must be a positive integer number of milliseconds");
  }
  return milliseconds;
}

const INFERENCE_FLAGS = flagTable({
  "--level": { value: "<fast|standard|smart>", parse: parseLevel },
  "--mode": { value: "<inference|advisor>", parse: parseMode },
  "--backend": { value: "<auto|claude-code|anthropic-api>", parse: parseBackend },
  "--allow-network": {},
  "--json": {},
  "--timeout": { value: "<ms>", parse: parseTimeout },
  "--auto-state": {},
  ...HOME_FLAGS,
});

export const INFERENCE_COMMAND_HELP = { usage: `Usage: soma inference ${flagUsage(INFERENCE_FLAGS)} [prompt...]` };

export function parseInferenceCliArgs(args: string[]): InferenceCliOptions {
  const promptParts: string[] = [];
  const { backend, timeout, ...options } = parseFlags(INFERENCE_FLAGS, args, flagError, (argument) => {
    if (argument.startsWith("--")) throw new Error(`Unknown option: ${argument}`);
    promptParts.push(argument);
  });
  return { ...options, backendKind: backend, timeoutMs: timeout, prompt: promptParts.join(" ").trim() };
}

async function readNodeStdin(): Promise<string> {
  return new Response(Bun.stdin.stream()).text();
}

async function resolveCliBackend(options: InferenceCliOptions, deps: InferenceCliDeps): Promise<InferenceBackend> {
  if (deps.backend) {
    return deps.backend;
  }
  if (options.backend) {
    return options.backend;
  }

  switch (options.backendKind ?? "auto") {
    case "claude-code":
      return createClaudeCodeBackend();
    case "anthropic-api":
      if (options.mode === "advisor" && options.autoState === true && options.allowNetwork !== true) {
        throw new Error("Advisor auto-state requires Claude Code or explicit network opt-in via --allow-network.");
      }
      return createAnthropicApiBackend();
    case "auto":
      return createAutoInferenceBackend({
        allowNetwork: options.allowNetwork === true,
        includesAutoState: options.mode === "advisor" && options.autoState === true,
      });
  }
}

export async function runInferenceCli(args: string[], deps: InferenceCliDeps = {}): Promise<string> {
  const options = parseInferenceCliArgs(args);
  const prompt = options.prompt && options.prompt.length > 0
    ? options.prompt
    : (options.mode === "advisor" && options.autoState ? "" : (await (deps.readStdin ?? readNodeStdin)()).trim());
  if (!prompt && !(options.mode === "advisor" && options.autoState)) {
    throw new Error("soma inference requires a prompt argument or stdin input.");
  }

  const common = {
    ...options,
    backend: await resolveCliBackend(options, deps),
  };
  const result = options.mode === "advisor"
    ? await advisor(prompt, common)
    : await inference(prompt, common);

  if (options.json) {
    return `${JSON.stringify(result.json, null, 2)}\n`;
  }

  return `${result.text}\n`;
}
