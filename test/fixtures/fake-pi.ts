/** Runs a projected Pi.dev extension against a fake Pi in a subprocess. */
import { spawnSync } from "node:child_process";
import { chmod, readFile, writeFile } from "node:fs/promises";
import { delimiter, dirname, join, resolve } from "node:path";
import { isEnoent } from "../../src/core/index";

const repoRoot = resolve(import.meta.dir, "../..");

/** One interaction with the loaded extension: fire a handler, or execute a tool. */
export type FakePiCall = { event: string; payload?: unknown } | { tool: string; params: unknown };

/** A `bun` that appends its argv to a file instead of running anything. */
export interface RecordingBun {
  bunPath: string;
  recordPath: string;
}

export async function recordingBun(root: string): Promise<RecordingBun> {
  const recordPath = join(root, "bun-argv.jsonl");
  const script = join(root, "recorder.ts");
  await writeFile(script, `import { appendFileSync } from "node:fs";\nappendFileSync(${JSON.stringify(recordPath)}, JSON.stringify(process.argv.slice(2)) + "\\n");\n`);
  const bunPath = join(root, "bun");
  const quote = (value: string) => "'" + value.replaceAll("'", "'\\''") + "'";
  await writeFile(bunPath, `#!/bin/sh\nexec ${quote(process.execPath)} ${quote(script)} "$@"\n`);
  await chmod(bunPath, 0o755);
  return { bunPath, recordPath };
}

/** The argv of every recorded run, in order; empty when `bun` never ran. */
export async function recordedBunRuns(bun: RecordingBun): Promise<string[][]> {
  try {
    return (await readFile(bun.recordPath, "utf8")).trim().split("\n").map((line) => JSON.parse(line) as string[]);
  } catch (error) {
    if (isEnoent(error)) return [];
    throw error;
  }
}

/** Loads the extension, makes the calls in order and returns what each one returned. */
export function runPiExtension(options: {
  extensionPath: string;
  runtimeHome: string;
  bun: RecordingBun;
  cwd?: string;
  calls: FakePiCall[];
}): unknown[] {
  const runner = join(import.meta.dir, "pi-lifecycle-binding-runner.ts");
  const result = spawnSync(process.execPath, [runner, options.extensionPath, JSON.stringify(options.calls)], {
    cwd: options.cwd ?? repoRoot,
    encoding: "utf8",
    env: {
      ...process.env,
      HOME: options.runtimeHome,
      USERPROFILE: options.runtimeHome,
      BUN_RUNTIME_TRANSPILER_CACHE_PATH: "0",
      SOMA_REPO: repoRoot,
      PATH: `${dirname(options.bun.bunPath)}${delimiter}${process.env.PATH ?? ""}`,
    },
    timeout: 30_000,
    // Room for an uncapped result, so a size test fails on its own assertion.
    maxBuffer: 64 * 1024 * 1024,
  });
  if (result.status !== 0 || result.stderr !== "") {
    throw new Error(`The fake Pi run exited ${String(result.status)}: ${result.stderr}`);
  }
  return JSON.parse(result.stdout.trim().split("\n").at(-1) ?? "") as unknown[];
}
