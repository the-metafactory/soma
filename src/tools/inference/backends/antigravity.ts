import type { InferenceBackend, InferenceLevel, InferenceMode, InferenceRequest } from "../types";
import {
  allowedSubprocessEnv,
  MAX_INFERENCE_STDERR_BYTES,
  MAX_INFERENCE_STDOUT_BYTES,
  readStreamWithLimit,
} from "./subprocess";

const ANTIGRAVITY_EFFORT_BY_LEVEL = {
  fast: "low",
  standard: "medium",
  smart: "high",
} as const;

export type AntigravityEffort = (typeof ANTIGRAVITY_EFFORT_BY_LEVEL)[InferenceLevel];

export interface AntigravityBackendOptions {
  binary?: string;
  spawn?: typeof Bun.spawn;
  env?: NodeJS.ProcessEnv;
  /** Single model override passed to `agy --model`. */
  model?: string;
  /** Per-level and advisor model overrides passed to `agy --model`. */
  models?: Partial<Record<InferenceLevel | "advisor", string>>;
  /**
   * Private one-shot calls require verified `agy -p --settings` isolation
   * (disabling tools, hooks, MCP servers, and transcript persistence).
   * Until verified, `privateCall: true` fails closed in `invoke()`.
   */
  privateCall?: boolean;
}

/**
 * Antigravity CLI (`agy -p`) backend for one-shot inference. `agy` takes the
 * prompt as an argument, so other local users can read it with `ps` while the
 * call runs; do not send sensitive context through this backend.
 */
export class AntigravityBackend implements InferenceBackend {
  readonly kind = "antigravity" as const;
  private readonly binary: string;
  private readonly spawn: typeof Bun.spawn;
  private readonly env: NodeJS.ProcessEnv;
  private readonly modelOverride?: string;
  private readonly modelMap?: Partial<Record<InferenceLevel | "advisor", string>>;
  private readonly privateCall: boolean;

  constructor(options: AntigravityBackendOptions = {}) {
    this.binary = options.binary ?? "agy";
    this.spawn = options.spawn ?? Bun.spawn;
    this.env = allowedSubprocessEnv(options.env);
    this.modelOverride = options.model;
    this.modelMap = options.models;
    this.privateCall = options.privateCall ?? false;
  }

  resolveEffort(level: InferenceLevel, mode: InferenceMode): AntigravityEffort {
    return mode === "advisor" ? ANTIGRAVITY_EFFORT_BY_LEVEL.smart : ANTIGRAVITY_EFFORT_BY_LEVEL[level];
  }

  private resolveConfiguredModel(level: InferenceLevel, mode: InferenceMode): string | undefined {
    const mapped = mode === "advisor"
      ? (this.modelMap?.advisor ?? this.modelMap?.smart)
      : this.modelMap?.[level];
    const resolved = mapped ?? this.modelOverride;
    return resolved && resolved.length > 0 ? resolved : undefined;
  }

  resolveModel(level: InferenceLevel, mode: InferenceMode): string {
    return this.resolveConfiguredModel(level, mode) ?? "default";
  }

  async invoke(prompt: string, request: InferenceRequest): Promise<string> {
    if (this.privateCall) {
      throw new Error(
        "AntigravityBackend does not support privateCall until `agy -p --settings` isolation (disabling tools, hooks, MCP servers, and transcript persistence) is empirically verified.",
      );
    }

    const effort = this.resolveEffort(request.level, request.mode);
    const model = this.resolveConfiguredModel(request.level, request.mode);

    // `-p` consumes the immediately following token as the prompt, so flags must precede `-p`.
    const proc = this.spawn([
      this.binary,
      "--output-format",
      "text",
      "--disable-slash-commands",
      "--effort",
      effort,
      ...(model ? ["--model", model] : []),
      "--sandbox",
      "-p",
      prompt,
    ], {
      stdin: "ignore",
      stdout: "pipe",
      stderr: "pipe",
      env: this.env,
    });

    const killTimer = setTimeout(() => {
      proc.kill();
    }, request.timeoutMs);

    try {
      const stdoutText = readStreamWithLimit(
        proc.stdout,
        MAX_INFERENCE_STDOUT_BYTES,
        "stdout",
        "antigravity",
      ).catch((error: unknown) => {
        proc.kill();
        throw error;
      });
      const stderrText = readStreamWithLimit(
        proc.stderr,
        MAX_INFERENCE_STDERR_BYTES,
        "stderr",
        "antigravity",
      ).catch((error: unknown) => {
        proc.kill();
        throw error;
      });
      const [stdout, stderr, exitCode] = await Promise.all([
        stdoutText,
        stderrText,
        proc.exited,
      ]);

      if (exitCode !== 0) {
        throw new Error(`antigravity inference exited ${exitCode}: ${stderr.slice(-512).trim()}`);
      }

      return stdout.trim();
    } finally {
      clearTimeout(killTimer);
    }
  }
}

export function createAntigravityBackend(options: AntigravityBackendOptions = {}): AntigravityBackend {
  return new AntigravityBackend(options);
}
