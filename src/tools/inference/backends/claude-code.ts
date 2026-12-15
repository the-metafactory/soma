import type { InferenceBackend, InferenceLevel, InferenceMode, InferenceRequest } from "../types";
import { devNull } from "node:os";
import {
  allowedSubprocessEnv,
  MAX_INFERENCE_STDERR_BYTES,
  MAX_INFERENCE_STDOUT_BYTES,
  readStreamWithLimit,
} from "./subprocess";

const CLAUDE_MODEL_BY_LEVEL: Record<InferenceLevel, string> = {
  fast: "haiku",
  standard: "sonnet",
  smart: "opus",
};

export interface ClaudeCodeBackendOptions {
  binary?: string;
  spawn?: typeof Bun.spawn;
  env?: NodeJS.ProcessEnv;
  /** Private one-shot calls must not persist sessions or run local hooks/tools. */
  privateCall?: boolean;
}

function promptStream(prompt: string): ReadableStream<Uint8Array> {
  return new ReadableStream({
    start(controller) {
      controller.enqueue(new TextEncoder().encode(prompt));
      controller.close();
    },
  });
}

export class ClaudeCodeBackend implements InferenceBackend {
  readonly kind = "claude-code" as const;
  private readonly binary: string;
  private readonly spawn: typeof Bun.spawn;
  private readonly env: NodeJS.ProcessEnv;
  private readonly privateCall: boolean;

  constructor(options: ClaudeCodeBackendOptions = {}) {
    this.binary = options.binary ?? "claude";
    this.spawn = options.spawn ?? Bun.spawn;
    this.env = allowedSubprocessEnv(options.env, ["CLAUDE_CONFIG_DIR"]);
    this.privateCall = options.privateCall ?? false;
  }

  resolveModel(level: InferenceLevel, mode: InferenceMode): string {
    return mode === "advisor" ? CLAUDE_MODEL_BY_LEVEL.smart : CLAUDE_MODEL_BY_LEVEL[level];
  }

  async invoke(prompt: string, request: InferenceRequest): Promise<string> {
    const model = this.resolveModel(request.level, request.mode);
    const proc = this.spawn([
      this.binary,
      "-p",
      "--model",
      model,
      "--allowedTools",
      "",
      ...(this.privateCall ? [
        "--no-session-persistence", "--tools", "", "--disable-slash-commands",
        "--debug-file", devNull,
        "--setting-sources", "", "--settings", '{"disableAllHooks":true}',
        "--strict-mcp-config", "--mcp-config", '{"mcpServers":{}}',
        "--system-prompt", "Return only the requested JSON. Do not use tools or retain the input.",
      ] : []),
    ], {
      stdin: promptStream(prompt),
      stdout: "pipe",
      stderr: "pipe",
      env: this.privateCall ? {
        ...this.env, CLAUDE_CODE_DISABLE_AUTO_MEMORY: "1", DISABLE_TELEMETRY: "1", DISABLE_ERROR_REPORTING: "1",
        CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC: "1",
      } : this.env,
    });

    const killTimer = setTimeout(() => {
      proc.kill();
    }, request.timeoutMs);

    try {
      const stdoutText = readStreamWithLimit(proc.stdout, MAX_INFERENCE_STDOUT_BYTES, "stdout", "claude").catch((error: unknown) => {
        proc.kill();
        throw error;
      });
      const stderrText = readStreamWithLimit(proc.stderr, MAX_INFERENCE_STDERR_BYTES, "stderr", "claude").catch((error: unknown) => {
        proc.kill();
        throw error;
      });
      const [stdout, stderr, exitCode] = await Promise.all([
        stdoutText,
        stderrText,
        proc.exited,
      ]);

      if (exitCode !== 0) {
        throw new Error(`claude inference exited ${exitCode}: ${stderr.slice(-512).trim()}`);
      }

      return stdout.trim();
    } finally {
      clearTimeout(killTimer);
    }
  }
}

export function createClaudeCodeBackend(options: ClaudeCodeBackendOptions = {}): ClaudeCodeBackend {
  return new ClaudeCodeBackend(options);
}
