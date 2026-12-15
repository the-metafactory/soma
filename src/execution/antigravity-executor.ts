import { randomUUID } from "node:crypto";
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
const REQUIRED_HELP_TERMS = ["-p", "--print", "--output-format", "stream-json", "--sandbox"];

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
    const available =
      version.exitCode === 0
      && help.exitCode === 0
      && REQUIRED_HELP_TERMS.every((term) => helpOutput.includes(term));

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
            "Stream JSON is reduced from a bounded chunked stream (64 records x 16 KiB); artifact and policy parsing are deferred until a versioned stream-json contract is pinned.",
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
    for await (const summary of streamProgressSummaries(result.stdout)) {
      yield { kind: "execution.progress", executionId: prepared.executionId, timestamp: new Date().toISOString(), summary };
    }
    if (result.exitCode !== 0) {
      yield {
        kind: "execution.failed",
        executionId: prepared.executionId,
        timestamp: new Date().toISOString(),
        code: "substrate-exit",
        summary: "Antigravity exited unsuccessfully.",
        retryable: false,
      };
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
