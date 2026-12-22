import { readSync } from "node:fs";
import { captureSomaFeedback } from "../flows/lifecycle/index";
import { SOMA_FEEDBACK_ACTORS, SOMA_FEEDBACK_STDIN_MAX_BYTES } from "../events/index";
import type { SomaFeedbackActor } from "../events/index";
import type { SomaFeedbackCaptureOptions, SomaFeedbackCaptureResult } from "../flows/lifecycle/types";
import { HOME_FLAGS, flagError, flagTable, flagUsage, oneOfUsage, parseFlags, refuseUnknown } from "./flags";
import { parseSubstrate } from "./substrate";

export interface ParsedFeedbackArgs {
  command: "feedback";
  action: "capture";
  options: SomaFeedbackCaptureOptions;
  readTextFromStdin: boolean;
}

const TEXT_FLAGS = flagTable({ "--text": { value: "<text>", required: "by-caller" } });
const STDIN_FLAGS = flagTable({ "--stdin": { required: "by-caller" } });
const EXCERPT_FLAGS = flagTable({ "--store-excerpt": {}, "--no-excerpt": {} });
const EVENT_FLAGS = flagTable({
  "--substrate": { value: "<id>", parse: parseSubstrate },
  "--source": { value: "<source>" },
  "--timestamp": { value: "<iso>" },
  "--session-id": { value: "<id>" },
  "--transcript-path": { value: "<path>" },
  "--actor": { value: `<${SOMA_FEEDBACK_ACTORS.join("|")}>`, parse: parseFeedbackActor },
  ...HOME_FLAGS,
});

const CAPTURE_USAGE = `Usage: soma feedback capture (${flagUsage(TEXT_FLAGS)} | ${flagUsage(STDIN_FLAGS)}) ${oneOfUsage(EXCERPT_FLAGS)} ${flagUsage(EVENT_FLAGS)}`;

export const FEEDBACK_COMMAND_HELP: { usage: string; subcommands: Record<ParsedFeedbackArgs["action"], string> } = {
  usage: CAPTURE_USAGE,
  subcommands: { capture: CAPTURE_USAGE },
};

export function parseFeedbackArgs(args: string[]): ParsedFeedbackArgs {
  const [command, action, ...rest] = args;

  if (command !== "feedback" || action !== "capture") {
    throw new Error(CAPTURE_USAGE);
  }

  const { text, stdin, storeExcerpt, noExcerpt, ...options } = parseFlags(
    { ...TEXT_FLAGS, ...STDIN_FLAGS, ...EXCERPT_FLAGS, ...EVENT_FLAGS }, rest, flagError, refuseUnknown,
  );
  if (text === undefined && !stdin) {
    throw new Error("soma feedback capture is missing required option: --text or --stdin.");
  }
  if (text !== undefined && stdin) {
    throw new Error("soma feedback capture accepts either --text or --stdin, not both.");
  }

  return {
    command,
    action,
    options: {
      ...options,
      text: text ?? "",
      storeExcerpt: noExcerpt ? rest.lastIndexOf("--store-excerpt") > rest.lastIndexOf("--no-excerpt") : storeExcerpt,
    },
    readTextFromStdin: stdin,
  };
}

function parseFeedbackActor(value: string): SomaFeedbackActor {
  if ((SOMA_FEEDBACK_ACTORS as readonly string[]).includes(value)) return value as SomaFeedbackActor;
  throw new Error(`Unknown --actor value: ${value}. Expected one of: ${SOMA_FEEDBACK_ACTORS.join(", ")}.\n${CAPTURE_USAGE}`);
}

export async function runFeedbackCli(parsed: ParsedFeedbackArgs): Promise<string> {
  const options = parsed.readTextFromStdin ? { ...parsed.options, text: readLimitedFeedbackStdin() } : parsed.options;
  return formatFeedbackCaptureResult(await captureSomaFeedback(options));
}

function readLimitedFeedbackStdin(): string {
  const chunks: Buffer[] = [];
  let total = 0;

  for (;;) {
    const buffer = Buffer.alloc(Math.min(8192, SOMA_FEEDBACK_STDIN_MAX_BYTES + 1 - total));
    const bytesRead = readSync(0, buffer, 0, buffer.length, null);
    if (bytesRead === 0) break;
    total += bytesRead;
    if (total > SOMA_FEEDBACK_STDIN_MAX_BYTES) {
      throw new Error(`soma feedback capture --stdin exceeds ${SOMA_FEEDBACK_STDIN_MAX_BYTES} byte limit.`);
    }
    chunks.push(buffer.subarray(0, bytesRead));
  }

  return Buffer.concat(chunks).toString("utf8");
}

function formatFeedbackCaptureResult(result: SomaFeedbackCaptureResult): string {
  return [
    "Soma feedback capture",
    `captured: ${result.captured ? "yes" : "no"}`,
    `kind: ${result.classification.kind}`,
    `confidence: ${result.classification.confidence}`,
    `reason: ${result.classification.reason}`,
    result.event?.metadata?.excerptStored === true
      ? "warning: --store-excerpt persists a best-effort redacted excerpt; redaction is not a secret scanner."
      : undefined,
    result.event ? `event: ${result.event.id}` : undefined,
  ]
    .filter((line) => line !== undefined)
    .join("\n");
}
