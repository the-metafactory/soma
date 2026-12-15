import { expect, test } from "bun:test";
import { createAntigravityBackend, inference } from "../src/tools/index";

function textStream(text: string): ReadableStream<Uint8Array> {
  return new ReadableStream({
    start(controller) {
      if (text.length > 0) {
        controller.enqueue(new TextEncoder().encode(text));
      }
      controller.close();
    },
  });
}

test("Antigravity backend resolves effort levels and model overrides", () => {
  const defaultBackend = createAntigravityBackend();
  expect(defaultBackend.kind).toBe("antigravity");
  expect(defaultBackend.resolveEffort("fast", "inference")).toBe("low");
  expect(defaultBackend.resolveEffort("standard", "inference")).toBe("medium");
  expect(defaultBackend.resolveEffort("smart", "inference")).toBe("high");
  expect(defaultBackend.resolveEffort("fast", "advisor")).toBe("high");
  expect(defaultBackend.resolveModel("fast", "inference")).toBe("default");

  const mappedBackend = createAntigravityBackend({
    model: "fallback-model",
    models: {
      fast: "gemini-2.5-flash",
      standard: "gemini-2.5-pro",
      smart: "gemini-2.5-pro-deep",
    },
  });
  expect(mappedBackend.resolveModel("fast", "inference")).toBe("gemini-2.5-flash");
  expect(mappedBackend.resolveModel("standard", "inference")).toBe("gemini-2.5-pro");
  expect(mappedBackend.resolveModel("smart", "inference")).toBe("gemini-2.5-pro-deep");
  expect(mappedBackend.resolveModel("fast", "advisor")).toBe("gemini-2.5-pro-deep");

  const advisorOverride = createAntigravityBackend({
    models: { smart: "smart-m", advisor: "advisor-m" },
  });
  expect(advisorOverride.resolveModel("smart", "inference")).toBe("smart-m");
  expect(advisorOverride.resolveModel("fast", "advisor")).toBe("advisor-m");
});

test("Antigravity backend places flags before -p <prompt>, enforces env allowlist, and works through inference()", async () => {
  const launches: {
    command: string[];
    env?: Record<string, string | undefined>;
    stdin?: unknown;
  }[] = [];

  const spawn = ((command: string[], options: { env?: Record<string, string | undefined>; stdin?: unknown }) => {
    launches.push({ command, env: options.env, stdin: options.stdin });
    return {
      stdout: textStream('  {"ok":true}  \n'),
      stderr: textStream(""),
      exited: Promise.resolve(0),
      kill: () => {},
    };
  }) as unknown as typeof Bun.spawn;

  const backend = createAntigravityBackend({
    binary: "/usr/local/bin/agy",
    spawn,
    env: {
      PATH: "/usr/bin",
      HOME: "/tmp/home",
      ANTHROPIC_API_KEY: "secret",
      GEMINI_API_KEY: "secret",
      UNRELATED_SECRET: "nope",
    },
  });

  const result = await inference<{ ok: boolean }>("--effort looks-like-flag", {
    level: "fast",
    json: true,
    backend,
  });

  expect(result).toEqual({
    text: '{"ok":true}',
    json: { ok: true },
    backend: "antigravity",
    level: "fast",
    mode: "inference",
    model: "default",
  });
  expect(launches).toHaveLength(1);
  expect(launches[0]?.command).toEqual([
    "/usr/local/bin/agy",
    "--output-format",
    "text",
    "--disable-slash-commands",
    "--effort",
    "low",
    "--sandbox",
    "-p",
    "--effort looks-like-flag",
  ]);
  expect(launches[0]?.stdin).toBe("ignore");
  expect(launches[0]?.env).toEqual({
    PATH: "/usr/bin",
    HOME: "/tmp/home",
  });

  const modelBackend = createAntigravityBackend({
    spawn,
    models: { standard: "gemini-2.5-pro" },
  });
  await modelBackend.invoke("summarize", {
    level: "standard",
    mode: "inference",
    json: false,
    timeoutMs: 5_000,
  });
  expect(launches[1]?.command).toEqual([
    "agy",
    "--output-format",
    "text",
    "--disable-slash-commands",
    "--effort",
    "medium",
    "--model",
    "gemini-2.5-pro",
    "--sandbox",
    "-p",
    "summarize",
  ]);
});

test("Antigravity backend refuses privateCall fail-closed without spawning", async () => {
  let spawned = false;
  const spawn = (() => {
    spawned = true;
    throw new Error("should not spawn");
  }) as unknown as typeof Bun.spawn;

  const backend = createAntigravityBackend({ spawn, privateCall: true });
  await expect(
    backend.invoke("private prompt", {
      level: "smart",
      mode: "advisor",
      json: false,
      timeoutMs: 5_000,
    }),
  ).rejects.toThrow(/does not support privateCall.*--settings/i);
  expect(spawned).toBe(false);
});

test("Antigravity backend enforces timeout kill and non-zero exit error", async () => {
  let resolveExit: (code: number) => void = () => {};
  const exited = new Promise<number>((resolve) => {
    resolveExit = resolve;
  });
  let killed = false;

  const spawn = (() => ({
    stdout: textStream(""),
    stderr: textStream("timed out waiting for model"),
    exited,
    kill: () => {
      killed = true;
      resolveExit(143);
    },
  })) as unknown as typeof Bun.spawn;

  const backend = createAntigravityBackend({ spawn });
  await expect(
    backend.invoke("hello", {
      level: "smart",
      mode: "inference",
      json: false,
      timeoutMs: 1,
    }),
  ).rejects.toThrow("antigravity inference exited 143: timed out waiting for model");
  expect(killed).toBe(true);
});

test("Antigravity backend enforces stdout and stderr byte caps", async () => {
  let stdoutKilled = false;
  const oversizedStdoutSpawn = (() => ({
    stdout: textStream("a".repeat(2 * 1024 * 1024 + 1)),
    stderr: textStream(""),
    exited: Promise.resolve(0),
    kill: () => { stdoutKilled = true; },
  })) as unknown as typeof Bun.spawn;

  const stdoutBackend = createAntigravityBackend({ spawn: oversizedStdoutSpawn });
  await expect(
    stdoutBackend.invoke("hello", {
      level: "standard",
      mode: "inference",
      json: false,
      timeoutMs: 5_000,
    }),
  ).rejects.toThrow("antigravity inference stdout exceeded");
  expect(stdoutKilled).toBe(true);

  let stderrKilled = false;
  const oversizedStderrSpawn = (() => ({
    stdout: textStream(""),
    stderr: textStream("e".repeat(128 * 1024 + 1)),
    exited: Promise.resolve(0),
    kill: () => { stderrKilled = true; },
  })) as unknown as typeof Bun.spawn;

  const stderrBackend = createAntigravityBackend({ spawn: oversizedStderrSpawn });
  await expect(
    stderrBackend.invoke("hello", {
      level: "standard",
      mode: "inference",
      json: false,
      timeoutMs: 5_000,
    }),
  ).rejects.toThrow("antigravity inference stderr exceeded");
  expect(stderrKilled).toBe(true);
});
