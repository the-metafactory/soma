/**
 * The entrypoint rule on Windows paths (#1506). The hooks are standalone files,
 * so each has its own copy of the rule, and the Grok hook runs on Windows, which
 * CI does not. Each row runs a copy's own source over Node's Windows or POSIX paths.
 */
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, posix, win32 } from "node:path";
import { afterAll, describe, expect, test } from "bun:test";
import { renderSomaEntrypointResolver } from "../../src/substrates/adapters/shared/soma-entrypoint-source";

const ADAPTERS = join(import.meta.dir, "../../src/substrates/adapters");

function resolverIn(asset: string): string {
  const source = /^function resolveSomaEntrypoint\(repo\) \{\n[\s\S]*?\n\}$/m.exec(readFileSync(join(ADAPTERS, asset), "utf8"))?.[0];
  if (source === undefined) throw new Error(`${asset} has no resolveSomaEntrypoint`);
  return source;
}

type PathModule = Pick<typeof posix, "isAbsolute" | "join">;
type Bind = (readFileSync: (path: string) => string, isAbsolute: PathModule["isAbsolute"], join: PathModule["join"], process: { platform: string }) => (repo: string) => string;

const dir = mkdtempSync(join(tmpdir(), "soma-entrypoint-rule-"));
afterAll(() => rmSync(dir, { recursive: true, force: true }));

async function load(name: string, source: string): Promise<[string, Bind]> {
  const file = join(dir, `${name}.mjs`);
  writeFileSync(file, `export function bind(readFileSync, isAbsolute, join, process) {\n${source}\nreturn resolveSomaEntrypoint;\n}\n`);
  return [name, ((await import(file)) as { bind: Bind }).bind];
}

const COPIES = await Promise.all([
  load("codex", resolverIn("codex/hooks/codex-hook-entry.mjs")),
  load("grok", resolverIn("grok/hooks/grok-hook-entry.mjs")),
  load("antigravity", resolverIn("antigravity/hooks/soma-hook-entry.mjs")),
  load("generated", renderSomaEntrypointResolver("js")),
]);

function resolveWith(bind: Bind, platform: PathModule, repo: string, soma: unknown): string {
  const manifest = platform.join(repo, "package.json");
  const read = (path: string): string => {
    if (path !== manifest) throw new Error(`unexpected read of ${path}`);
    return JSON.stringify({ scripts: { soma } });
  };
  return bind(read, platform.isAbsolute, platform.join, { platform: platform === win32 ? "win32" : "linux" })(repo);
}

describe.each(COPIES)("the %s copy", (_name, bind) => {
  test.each([
    [win32, "C:\\work\\soma repo", "C:\\work\\soma repo\\src\\cli.ts"],
    [win32, "C:/work/soma", "C:\\work\\soma\\src\\cli.ts"],
    [win32, "\\\\host\\share\\soma", "\\\\host\\share\\soma\\src\\cli.ts"],
    [win32, "//host/share/soma", "\\\\host\\share\\soma\\src\\cli.ts"],
    [posix, "/opt/soma repo", "/opt/soma repo/src/cli.ts"],
  ])("resolves `bun src/cli.ts` in an absolute repo (%#)", (platform, repo, expected) => {
    expect(resolveWith(bind, platform, repo, "bun src/cli.ts")).toBe(expected);
  });

  test.each([
    [win32, "soma"],
    [win32, "C:soma"],
    [win32, "\\soma"],
    [win32, "/soma"],
    [win32, "///soma"],
    [win32, "\\\\\\soma"],
    [win32, "/\\/soma"],
    [win32, "//"],
    [win32, "//host"],
    [win32, "\\\\host\\"],
    [posix, "soma"],
    [posix, "C:\\work\\soma"],
  ])("refuses a repo that is not absolute (%#)", (platform, repo) => {
    expect(() => resolveWith(bind, platform, repo, "bun src/cli.ts")).toThrow("is not absolute");
  });

  test.each([["bun --preload setup.ts src/cli.ts"], ["bun --preload=setup.ts"], ["bun src/cli.ts --flag"], ["bun  src/cli.ts"], ["node src/cli.ts"], ["src/cli.ts"], [["bun src/cli.ts"]], [undefined]])(
    "refuses the script %p",
    (soma) => {
      expect(() => resolveWith(bind, posix, "/opt/soma", soma)).toThrow("declares no `bun <file>` soma script");
    },
  );
});
