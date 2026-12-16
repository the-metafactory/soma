import { expect, test } from "bun:test";
import { mkdtemp, readdir, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  AntigravityExecutor,
  ExecutorRegistry,
  outputFromText,
  registerAntigravityExecutor,
  REQUIRED_EXECUTION_CONFORMANCE_SCENARIOS,
  runExecutionConformance,
  runSubstrateExecution,
  type AntigravityCommandResult,
  type ExecutionConformanceScenario,
} from "../src/execution/index";
import { abortOnListen, expectConformancePassed } from "./execution/conformance-support";

function result(exitCode: number, stdout: string, stderr = ""): AntigravityCommandResult {
  return { exitCode, stdout: outputFromText(stdout), stderr };
}

function finalResult(fields: Record<string, unknown> = {}): string {
  return `${JSON.stringify({ event: "result", result: { status: "SUCCESS", response: "OK", ...fields } })}\n`;
}

function runner(
  run: (
    args: string[],
    options?: { cwd?: string; input?: string; signal?: AbortSignal },
  ) => Promise<AntigravityCommandResult>,
) {
  return {
    run: async (args: string[], options?: { cwd?: string; input?: string; signal?: AbortSignal }) => {
      if (args.includes("--version")) return result(0, "agy 1.5.31");
      if (args.includes("--help")) {
        // agy 1.5.31 prints its help to stderr.
        return result(0, "", "Usage: agy [options]\n  -p, --print <prompt>  --output-format <format> (text, json, stream-json)  --sandbox  --print-timeout <duration>");
      }
      return run(args, options);
    },
  };
}

function promptArgFrom(args: string[]): string | undefined {
  const index = args.indexOf("-p");
  return index === -1 ? undefined : args[index + 1];
}

test("Antigravity executor probes capabilities, enforces flag ordering before -p, and bounds stream output", async () => {
  const capturedCalls: { args: string[]; cwd?: string }[] = [];
  const executor = new AntigravityExecutor({
    runner: runner(async (args, options) => {
      capturedCalls.push({ args, cwd: options?.cwd });
      return result(0, Array.from({ length: 80 }, (_, i) => JSON.stringify({ event: "step_update", seq: i })).join("\n") + `\n${finalResult()}`);
    }),
  });

  const capabilities = await executor.probe();
  expect(capabilities).toMatchObject({
    substrate: "antigravity",
    available: true,
    substrateVersion: "agy 1.5.31",
    executorVersion: "soma-antigravity-e1",
    streaming: true,
    cancellation: "best-effort",
    approvals: "native",
    sandbox: "native",
    artifactReporting: false,
  });
  expect(capabilities.limitations.some((line) => line.includes("64 records x 16 KiB"))).toBe(true);
  expect(capabilities.limitations.some((line) => line.includes("auto-denies"))).toBe(true);

  const prepared = await executor.prepare({
    taskId: "bounded",
    substrate: "antigravity",
    prompt: "--dangerously-ignore-looks-like-flag",
    cwd: "/tmp",
    projectionFingerprint: "p",
    requiredCapabilities: [],
    timeoutMs: 30_000,
  });
  expect(prepared.executionId.startsWith("antigravity-bounded-")).toBe(true);

  const events = [];
  for await (const event of executor.execute(prepared)) events.push(event);

  expect(capturedCalls).toHaveLength(1);
  const args = capturedCalls[0]?.args ?? [];
  expect(args).toEqual([
    "agy",
    "--output-format",
    "stream-json",
    "--sandbox",
    "--print-timeout",
    "30s",
    "-p",
    "--dangerously-ignore-looks-like-flag",
  ]);
  expect(args.indexOf("-p")).toBe(args.length - 2);
  expect(args).not.toContain("--dangerously-skip-permissions");
  expect(capturedCalls[0]?.cwd).toBe("/tmp");
  expect(events.at(-2)).toMatchObject({
    kind: "execution.progress",
    summary: "Antigravity output was truncated after 64 stream records.",
  });
  expect(events.at(-1)).toMatchObject({ kind: "execution.completed" });
});

test("Antigravity executor probe handles runner failure, missing flags, and prepare rejection", async () => {
  const failingRunner = new AntigravityExecutor({
    runner: {
      run: async () => {
        throw new Error("ENOENT agy");
      },
    },
  });
  const failedProbe = await failingRunner.probe();
  expect(failedProbe).toMatchObject({
    substrate: "antigravity",
    available: false,
    executorVersion: "soma-antigravity-e1",
  });
  expect(failedProbe.limitations[0]).toContain("ENOENT agy");

  const missingSandbox = new AntigravityExecutor({
    runner: {
      run: async (args) => {
        if (args.includes("--version")) return result(0, "1.5.31");
        if (args.includes("--help")) return result(0, "-p, --print --output-format stream-json");
        return result(0, "");
      },
    },
  });
  for (const help of [
    "-p, --print --output-format stream-json --sandbox",
    "--print --print-timeout --output-format stream-json --sandbox",
  ]) {
    const missingFlag = new AntigravityExecutor({
      runner: { run: async (args) => result(0, args.includes("--version") ? "1.5.31" : help) },
    });
    expect(await missingFlag.probe()).toMatchObject({ available: false });
  }
  expect(await missingSandbox.probe()).toMatchObject({ available: false });
  await expect(missingSandbox.prepare({
    taskId: "unavail",
    substrate: "antigravity",
    prompt: "hello",
    cwd: "/tmp",
    projectionFingerprint: "p",
    requiredCapabilities: [],
  })).rejects.toMatchObject({ code: "substrate-unavailable" });
});

test("Antigravity executor maps --print-timeout, handles non-zero exit, and never passes --dangerously-skip-permissions", async () => {
  const seenArgs: string[][] = [];
  const executor = new AntigravityExecutor({
    runner: runner(async (args) => {
      seenArgs.push(args);
      if (promptArgFrom(args) === "fail") {
        return result(2, '{"event":"result","status":"ERROR"}\nnot-json\n');
      }
      return result(0, `${"x".repeat(17_000)}\n${finalResult()}`);
    }),
  });

  const noTimeout = await executor.prepare({
    taskId: "no-timeout",
    substrate: "antigravity",
    prompt: "ok",
    cwd: "/tmp",
    projectionFingerprint: "p",
    requiredCapabilities: [],
  });
  const noTimeoutEvents = [];
  for await (const event of executor.execute(noTimeout)) noTimeoutEvents.push(event);
  expect(seenArgs[0]).toEqual(["agy", "--output-format", "stream-json", "--sandbox", "-p", "ok"]);
  expect(seenArgs[0]).not.toContain("--print-timeout");
  expect(seenArgs[0]).not.toContain("--dangerously-skip-permissions");
  expect(noTimeoutEvents.some((e) => e.kind === "execution.progress" && e.summary.includes("oversized"))).toBe(true);

  const subSecond = await executor.prepare({
    taskId: "subsecond",
    substrate: "antigravity",
    prompt: "fail",
    cwd: "/tmp",
    projectionFingerprint: "p",
    requiredCapabilities: [],
    timeoutMs: 1500,
  });
  const failEvents = [];
  for await (const event of executor.execute(subSecond)) failEvents.push(event);
  expect(seenArgs[1]).toEqual([
    "agy",
    "--output-format",
    "stream-json",
    "--sandbox",
    "--print-timeout",
    "2s",
    "-p",
    "fail",
  ]);
  expect(failEvents.some((e) => e.kind === "execution.progress" && e.summary.includes("non-JSON"))).toBe(true);
  expect(failEvents.at(-1)).toMatchObject({ kind: "execution.failed", code: "substrate-exit" });
});

/** A failed tool step as agy 1.5.31 streams it; a hook denial appears nowhere in the final result. */
function failedToolStep(message: string, content = "note"): string {
  return `${JSON.stringify({
    event: "step_update",
    step_update: {
      step_index: 3,
      state: "ERROR",
      step_type: "tool",
      tool_name: "write_file",
      tool_info: { name: "write_file", parameters: { Path: "/tmp/note.txt", Content: content }, error: { type: "TOOL_ERROR", message } },
    },
  })}\n`;
}

test("Antigravity executor completes only on a successful final result, not on exit 0", async () => {
  const hookDenial = "tool call denied by pre-tool hook: Private Soma context cannot be written to public destination /tmp/note.txt.";
  const quotedDenial = `${JSON.stringify({ event: "step_update", step_update: { state: "ACTIVE", step_type: "agent_response", text_delta: hookDenial } })}\n`;
  const cases: { stdout: string; expected: Record<string, unknown> }[] = [
    { stdout: finalResult(), expected: { kind: "execution.completed" } },
    { stdout: finalResult({ denied_actions: [] }), expected: { kind: "execution.completed" } },
    { stdout: finalResult({ response: "y".repeat(40_000) }), expected: { kind: "execution.completed" } },
    { stdout: finalResult({ denied_actions: [{ tool_name: "write_to_file" }] }), expected: { kind: "execution.failed", code: "policy-denied" } },
    { stdout: failedToolStep(hookDenial) + finalResult(), expected: { kind: "execution.failed", code: "policy-denied" } },
    { stdout: failedToolStep(hookDenial, "y".repeat(40_000)) + finalResult(), expected: { kind: "execution.failed", code: "policy-denied" } },
    { stdout: failedToolStep(hookDenial, "y".repeat(1024 * 1024)) + finalResult(), expected: { kind: "execution.failed", code: "malformed-output" } },
    { stdout: failedToolStep("file not found", "y".repeat(1024 * 1024)) + finalResult({ finished_reason: "print_timeout" }), expected: { kind: "execution.failed", code: "timeout" } },
    { stdout: failedToolStep("file not found") + finalResult(), expected: { kind: "execution.completed" } },
    { stdout: quotedDenial + finalResult(), expected: { kind: "execution.completed" } },
    { stdout: finalResult({ status: "ERROR", error: "quota" }), expected: { kind: "execution.failed", code: "substrate-exit" } },
    { stdout: finalResult({ finished_reason: "print_timeout" }), expected: { kind: "execution.failed", code: "timeout" } },
    { stdout: finalResult({ finished_reason: "interrupted" }), expected: { kind: "execution.failed", code: "substrate-exit" } },
    { stdout: '{"event":"step_update"}\n', expected: { kind: "execution.failed", code: "malformed-output" } },
    { stdout: '{"event":"result"}\n', expected: { kind: "execution.failed", code: "malformed-output" } },
    { stdout: "", expected: { kind: "execution.failed", code: "malformed-output" } },
  ];
  for (const { stdout, expected } of cases) {
    const executor = new AntigravityExecutor({
      // Split mid-record: a real runner does not align chunks with lines.
      runner: runner(async () => ({
        exitCode: 0,
        stderr: "",
        stdout: (async function* () {
          yield stdout.slice(0, 25);
          yield stdout.slice(25);
        })(),
      })),
    });
    const prepared = await executor.prepare({
      taskId: "final",
      substrate: "antigravity",
      prompt: "x",
      cwd: "/tmp",
      projectionFingerprint: "p",
      requiredCapabilities: [],
    });
    const events = [];
    for await (const event of executor.execute(prepared)) events.push(event);
    expect(events.at(-1), stdout.slice(0, 120)).toMatchObject(expected);
  }
});

test("Antigravity cancellation and timeout abort injected runners and clean temporary state", async () => {
  let start!: () => void;
  const active = new Promise<void>((resolve) => { start = resolve; });
  let aborted = false;
  const executor = new AntigravityExecutor({
    runner: runner(async (_args, options) => {
      start();
      return await new Promise((_, reject) => options?.signal?.addEventListener("abort", () => {
        aborted = true;
        reject(new Error("aborted"));
      }, { once: true }));
    }),
  });

  const prepared = await executor.prepare({
    taskId: "cancel",
    substrate: "antigravity",
    prompt: "x",
    cwd: "/tmp",
    projectionFingerprint: "p",
    requiredCapabilities: [],
  });
  const iterator = executor.execute(prepared)[Symbol.asyncIterator]();
  await iterator.next();
  const terminal = iterator.next();
  await active;
  await executor.cancel(prepared.executionId);
  expect((await terminal).value).toMatchObject({ kind: "execution.cancelled" });
  expect(aborted).toBe(true);

  const temporaryRoot = await mkdtemp(join(tmpdir(), "soma-antigravity-executor-test-"));
  try {
    const timed = new AntigravityExecutor({
      temporaryRoot,
      runner: runner(async (_args, options) => await new Promise((_, reject) => options?.signal?.addEventListener("abort", () => reject(new Error("timeout")), { once: true }))),
    });
    const run = await runSubstrateExecution(
      timed,
      {
        taskId: "timeout",
        substrate: "antigravity",
        prompt: "x",
        cwd: "/tmp",
        projectionFingerprint: "p",
        requiredCapabilities: [],
        timeoutMs: 20,
      },
      { authorizedWorkspaceRoot: "/tmp" },
    );
    await Bun.sleep(0);
    expect(run.result).toMatchObject({ status: "failed", summary: "Execution timed out." });
    expect(await readdir(temporaryRoot)).toEqual([]);
  } finally {
    await rm(temporaryRoot, { recursive: true, force: true });
  }
});

test("Antigravity registers and passes shared runner-backed conformance fixtures", async () => {
  const controller = new AbortController();
  let runnerAborted = false;
  const observedArgs: string[][] = [];
  const executor = new AntigravityExecutor({
    runner: runner(async (args, options) => {
      observedArgs.push(args);
      const prompt = promptArgFrom(args);
      if (prompt === "cancel") {
        return await abortOnListen({
          controller,
          signal: options?.signal,
          onAbort: () => { runnerAborted = true; },
        });
      }
      return prompt === "deny" ? result(0, finalResult({ denied_actions: [{ tool_name: "run_command" }] })) : result(0, finalResult());
    }),
  });
  const registry = new ExecutorRegistry();
  registerAntigravityExecutor(registry, executor);
  expect(registry.resolve("antigravity")).toMatchObject({ status: "ready", executor });

  const scenarios = REQUIRED_EXECUTION_CONFORMANCE_SCENARIOS.map((id): ExecutionConformanceScenario => {
    const prompt = id === "policy-denial" ? "deny" : id === "cancellation" ? "cancel" : id;
    return {
      id,
      request: {
        taskId: id,
        substrate: "antigravity",
        prompt,
        cwd: "/tmp",
        projectionFingerprint: "p",
        requiredCapabilities: [],
      },
      expectedStatus: id === "policy-denial" ? "failed" : id === "cancellation" ? "cancelled" : "completed",
      expectedPromptTerms: [prompt],
      signal: id === "cancellation" ? controller.signal : undefined,
      expectedEventKinds: id === "cancellation" ? ["execution.started", "execution.cancelled"] : undefined,
    };
  });
  const report = await runExecutionConformance(executor, scenarios);
  expectConformancePassed(report);
  expect(runnerAborted).toBe(true);
  for (const args of observedArgs) {
    expect(args).not.toContain("--dangerously-skip-permissions");
    expect(args.indexOf("-p")).toBe(args.length - 2);
  }
});
