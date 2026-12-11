/**
 * soma is started through an arc launcher that `cd`s into soma's install tree,
 * so `process.cwd()` inside soma is not where the operator stood. The caller's
 * directory comes from `invocationCwd()` (src/core/path-utils.ts). `soma ship
 * merge` read `process.cwd()` and checked its grant against the install tree
 * (node #1337); this keeps the next verb from doing the same.
 */
import { readFile } from "node:fs/promises";
import { join } from "node:path";
import { expect, test } from "bun:test";

const SRC = join(import.meta.dir, "..", "..", "src");

/** Files that may read `process.cwd()`, each with the reason. */
const ALLOWED: Record<string, string> = {
  "core/path-utils.ts": "invocationCwd() itself: the fallback when no launcher declared a directory",
  "cli-launcher.ts": "spawns the CLI in soma's install tree on purpose, so bun reads soma's bunfig.toml and not the caller's",
  "substrates/adapters/pi-dev/adapter.ts": "a string of extension source that runs inside pi, whose cwd is the session's",
  "substrates/adapters/pi-dev/path-guard.ts": "a pi extension: runs inside pi, whose cwd is the session's",
  "substrates/adapters/pi-dev/extensions/policy-targets.ts": "a pi extension: runs inside pi, whose cwd is the session's",
  "substrates/adapters/pi-dev/extensions/soma-algorithm.ts": "a pi extension: runs inside pi, whose cwd is the session's",
  "substrates/adapters/codex/policy-targets.ts": "falls back only when the codex hook payload carries no cwd",
};

function codeLines(source: string): string[] {
  return source.split("\n").filter((line) => {
    const trimmed = line.trim();
    return !trimmed.startsWith("//") && !trimmed.startsWith("*") && !trimmed.startsWith("/*");
  });
}

test("only the allowlisted files under src/ read process.cwd(); everything else uses invocationCwd()", async () => {
  const offenders: string[] = [];
  for await (const path of new Bun.Glob("**/*.ts").scan({ cwd: SRC })) {
    if (path in ALLOWED) continue;
    const source = await readFile(join(SRC, path), "utf8");
    if (codeLines(source).some((line) => line.includes("process.cwd()"))) offenders.push(path);
  }
  expect(offenders).toEqual([]);
});

test("every allowlisted file still reads process.cwd(), so the list does not outlive its reason", async () => {
  const stale: string[] = [];
  for (const path of Object.keys(ALLOWED)) {
    const source = await readFile(join(SRC, path), "utf8");
    if (!codeLines(source).some((line) => line.includes("process.cwd()"))) stale.push(path);
  }
  expect(stale).toEqual([]);
});
