import { randomUUID } from "node:crypto";
import { z } from "zod";
import {
  boundedJsonlSummaries,
  collectProbeOutput,
  MAX_EXECUTION_OUTPUT_RECORD_LENGTH,
  MAX_EXECUTION_OUTPUT_RECORDS,
  type CommandOutput,
} from "./command-output";
import { REQUIRED_EXECUTION_CONFORMANCE_SCENARIOS } from "./conformance";
import { RequestScopedExecutionLifecycle } from "./request-lifecycle";
import type { RegisteredSubstrateExecutor } from "./registry";
import type {
  CancelOptions,
  ExecuteOptions,
  ExecutionCapabilities,
  ExecutionProbeOptions,
  PrepareOptions,
  PreparedExecution,
  SomaExecutionEvent,
  SomaExecutionRequest,
  SubstrateExecutor,
} from "./types";

export interface AntigravityCommandResult {
  exitCode: number;
  stdout: CommandOutput;
  stderr: string;
}

export interface AntigravityCommandRunner {
  run(
    args: string[],
    options?: { cwd?: string; input?: string; signal?: AbortSignal },
  ): Promise<AntigravityCommandResult>;
}

export interface AntigravityExecutorOptions {
  runner: AntigravityCommandRunner;
  /** Parent directory for request-scoped state; injectable only for deterministic tests. */
  temporaryRoot?: string;
}

const MAX_STREAM_RECORDS = MAX_EXECUTION_OUTPUT_RECORDS;
const MAX_STREAM_RECORD_LENGTH = MAX_EXECUTION_OUTPUT_RECORD_LENGTH;
const EXECUTOR_VERSION = "soma-antigravity-e1";
const REQUIRED_HELP_TERMS = ["-p", "--print", "--print-timeout", "--output-format", "stream-json", "--sandbox"];
/** The final record carries the whole response, so its cap is larger than a progress record's. */
const MAX_FINAL_RECORD_LENGTH = 1024 * 1024;

type RunFailure = Pick<Extract<SomaExecutionEvent, { kind: "execution.failed" }>, "code" | "summary" | "retryable">;

const finalRecord = z.object({
  event: z.literal("result"),
  result: z.object({
    status: z.string(),
    finished_reason: z.string().optional(),
    denied_actions: z.array(z.unknown()).nullish(),
  }),
});
type FinalResult = z.infer<typeof finalRecord>["result"];

/** A tool call blocked by a `PreToolUse` hook; agy 1.5.31 leaves these out of `denied_actions`. */
const hookDenialRecord = z.object({
  event: z.literal("step_update"),
  step_update: z.object({
    step_type: z.literal("tool"),
    state: z.literal("ERROR"),
    tool_info: z.object({ error: z.object({ message: z.string().startsWith("tool call denied by pre-tool hook:") }) }),
  }),
});

/** Passes `agy` stdout through unchanged, keeping its last `result` record, whether a hook denied a tool call and whether a record was too large to check. */
class RunOutcomeTap {
  result: FinalResult | undefined;
  hookDenied = false;
  skippedRecord = false;

  async *read(output: CommandOutput): CommandOutput {
    let line = "";
    for await (const chunk of output) {
      const parts = chunk.split("\n");
      for (const [index, part] of parts.entries()) {
        if (index > 0) {
          this.inspect(line);
          line = "";
        }
        // One character past the cap marks the record as oversized.
        line += part.slice(0, MAX_FINAL_RECORD_LENGTH + 1 - line.length);
      }
      yield chunk;
    }
    this.inspect(line);
  }

  private inspect(line: string): void {
    if (line.length > MAX_FINAL_RECORD_LENGTH) {
      this.skippedRecord = true;
      return;
    }
    if (!(line.includes('"result"') || line.includes('"ERROR"'))) return;
    let parsed: unknown;
    try {
      parsed = JSON.parse(line);
    } catch (error) {
      if (error instanceof SyntaxError) return;
      throw error;
    }
    const record = finalRecord.safeParse(parsed);
    if (record.success) this.result = record.data.result;
    else if (hookDenialRecord.safeParse(parsed).success) this.hookDenied = true;
  }
}

/**
 * Why a run that exited 0 did not complete. `agy` treats a refused tool call
 * and an expired `--print-timeout` as a normal exit. It reports a refused
 * permission and the timeout in the final record (`denied_actions`,
 * `finished_reason`), and a hook denial only as a failed tool step. A record
 * too large to check could be such a denial, so it fails the run too.
 */
function runFailure({ result, hookDenied, skippedRecord }: RunOutcomeTap): RunFailure | undefined {
  if (result === undefined) {
    return { code: "malformed-output", summary: "Antigravity exited without a readable final result.", retryable: false };
  }
  if (hookDenied || (result.denied_actions ?? []).length > 0) {
    return { code: "policy-denied", summary: "Antigravity refused one or more tool actions.", retryable: false };
  }
  if (skippedRecord) {
    return { code: "malformed-output", summary: "Antigravity emitted a record too large to check for refused actions.", retryable: false };
  }
  if (result.finished_reason === "print_timeout") {
    return { code: "timeout", summary: "Antigravity reached its print timeout.", retryable: true };
  }
  if (result.status !== "SUCCESS" || result.finished_reason !== undefined) {
    return { code: "substrate-exit", summary: "Antigravity did not finish successfully.", retryable: false };
  }
  return undefined;
}

function printTimeoutSeconds(timeoutMs: number | undefined): number | undefined {
  if (timeoutMs === undefined || !Number.isFinite(timeoutMs) || timeoutMs <= 0) {
    return undefined;
  }
  return Math.max(1, Math.ceil(timeoutMs / 1000));
}

/** Antigravity-specific executor; only uses flags confirmed by `agy --help`. */
export class AntigravityExecutor implements SubstrateExecutor {
  readonly substrate = "antigravity" as const;
  private readonly lifecycle = new RequestScopedExecutionLifecycle();

  constructor(private readonly options: AntigravityExecutorOptions) {}

  async probe(options?: ExecutionProbeOptions): Promise<ExecutionCapabilities> {
    const runnerOptions = { cwd: options?.cwd, signal: options?.signal };
    let version: AntigravityCommandResult;
    let help: AntigravityCommandResult;
    try {
      [version, help] = await Promise.all([
        this.options.runner.run(["agy", "--version"], runnerOptions),
        this.options.runner.run(["agy", "--help"], runnerOptions),
      ]);
    } catch (error: unknown) {
      const detail = error instanceof Error ? error.message : String(error);
      return {
        substrate: "antigravity",
        available: false,
        executorVersion: EXECUTOR_VERSION,
        supportedCapabilities: [],
        streaming: true,
        cancellation: "best-effort",
        approvals: "native",
        sandbox: "native",
        sessionLifecycle: [],
        artifactReporting: false,
        limitations: [`Antigravity capability probe failed: ${detail}`],
      };
    }

    const [versionOutput, helpOutput] = await Promise.all([
      collectProbeOutput(version.stdout),
      collectProbeOutput(help.stdout),
    ]);
    // agy 1.5.31 prints --help to stderr.
    const helpTerms = new Set(`${helpOutput} ${help.stderr}`.split(/[\s,()]+/));
    const available =
      version.exitCode === 0
      && help.exitCode === 0
      && REQUIRED_HELP_TERMS.every((term) => helpTerms.has(term));

    return {
      substrate: "antigravity",
      available,
      substrateVersion: versionOutput.trim() || undefined,
      executorVersion: EXECUTOR_VERSION,
      supportedCapabilities: [],
      streaming: true,
      cancellation: "best-effort",
      approvals: "native",
      sandbox: "native",
      sessionLifecycle: [],
      artifactReporting: false,
      limitations: available
        ? [
            "Stream JSON is reduced from a bounded chunked stream (64 records x 16 KiB); artifact parsing is deferred until a versioned stream-json contract is pinned.",
            "Headless agy -p auto-denies write and command tools without explicit allow rules.",
          ]
        : ["Antigravity noninteractive stream-json flags are unavailable."],
    };
  }

  async prepare(request: SomaExecutionRequest, options?: PrepareOptions): Promise<PreparedExecution> {
    const capabilities =
      options?.capabilitySnapshot ?? await this.probe({ cwd: request.cwd, signal: options?.signal });
    if (!capabilities.available) {
      throw Object.assign(new Error("Antigravity is unavailable."), {
        code: "substrate-unavailable",
        summary: "Antigravity is unavailable.",
        retryable: true,
      });
    }
    const executionId = `antigravity-${request.taskId}-${randomUUID()}`;
    return this.lifecycle.prepare(
      executionId,
      request,
      capabilities,
      this.options.temporaryRoot,
      "soma-antigravity-execution-",
    );
  }

  async *execute(prepared: PreparedExecution, options?: ExecuteOptions): AsyncIterable<SomaExecutionEvent> {
    yield { kind: "execution.started", executionId: prepared.executionId, timestamp: new Date().toISOString() };
    const invocation = this.lifecycle.begin(prepared.executionId, options);
    let result: AntigravityCommandResult;
    try {
      if (invocation.cancelled()) {
        yield cancelled(prepared.executionId);
        return;
      }
      const timeoutSeconds = printTimeoutSeconds(prepared.request.timeoutMs);
      // `-p` consumes the immediately following token as the prompt, so flags must precede `-p`.
      const args = [
        "agy",
        "--output-format",
        "stream-json",
        "--sandbox",
        ...(timeoutSeconds !== undefined ? ["--print-timeout", `${timeoutSeconds}s`] : []),
        "-p",
        prepared.request.prompt,
      ];
      result = await this.options.runner.run(args, {
        cwd: prepared.request.cwd,
        signal: invocation.signal,
      });
    } catch (error: unknown) {
      if (invocation.cancelled()) {
        yield cancelled(prepared.executionId);
        return;
      }
      throw error;
    } finally {
      await invocation.finish();
    }
    if (invocation.cancelled()) {
      yield cancelled(prepared.executionId);
      return;
    }
    const tap = new RunOutcomeTap();
    for await (const summary of streamProgressSummaries(tap.read(result.stdout))) {
      yield { kind: "execution.progress", executionId: prepared.executionId, timestamp: new Date().toISOString(), summary };
    }
    const failure: RunFailure | undefined = result.exitCode !== 0
      ? { code: "substrate-exit", summary: "Antigravity exited unsuccessfully.", retryable: false }
      : runFailure(tap);
    if (failure !== undefined) {
      yield { kind: "execution.failed", executionId: prepared.executionId, timestamp: new Date().toISOString(), ...failure };
    } else {
      yield {
        kind: "execution.completed",
        executionId: prepared.executionId,
        timestamp: new Date().toISOString(),
        summary: "Antigravity execution completed.",
      };
    }
  }

  async cancel(executionId: string, options?: CancelOptions): Promise<void> {
    await this.lifecycle.cancel(executionId, options);
  }
}

function cancelled(executionId: string): SomaExecutionEvent {
  return {
    kind: "execution.cancelled",
    executionId,
    timestamp: new Date().toISOString(),
    summary: "Antigravity execution cancelled.",
  };
}

function streamProgressSummaries(stdout: CommandOutput): AsyncIterable<string> {
  return boundedJsonlSummaries(stdout, {
    maxRecords: MAX_STREAM_RECORDS,
    maxRecordLength: MAX_STREAM_RECORD_LENGTH,
    eventPrefix: "Antigravity event",
    oversizedSummary: "Antigravity emitted an oversized stream record.",
    malformedSummary: "Antigravity emitted non-JSON output.",
    truncatedSummary: `Antigravity output was truncated after ${MAX_STREAM_RECORDS} stream records.`,
  });
}

export function registerAntigravityExecutor(
  registry: { register(entry: RegisteredSubstrateExecutor): void },
  executor: AntigravityExecutor,
): void {
  registry.register({ executor, conformanceScenarios: REQUIRED_EXECUTION_CONFORMANCE_SCENARIOS });
}
