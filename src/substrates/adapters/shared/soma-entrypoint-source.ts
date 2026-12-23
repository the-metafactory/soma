/**
 * Source of `resolveSomaEntrypoint(repo)` for generated hooks and extensions.
 * The rendered code needs `readFileSync`, `isAbsolute` and `join` in scope.
 *
 * It returns the file that the repo's own `scripts.soma` names as `bun <file>`,
 * and throws when there is none. `bun run soma` is no substitute: without such a
 * script it runs whatever `soma` is on PATH (#1498). A relative repo is refused,
 * because it would name a folder of the session's project, and so is `\soma` on
 * Windows, which names a folder of whichever drive the session is on.
 */
export function renderSomaEntrypointResolver(language: "js" | "ts"): string {
  const [parameter, result] = language === "ts" ? ["repo: string", ": string"] : ["repo", ""];
  return [
    `function resolveSomaEntrypoint(${parameter})${result} {`,
    '\tconst manifest = join(repo, "package.json");',
    '\tconst anchored = process.platform !== "win32" || /^(?:[a-z]:|\\\\)\\\\/i.test(manifest);',
    '\tif (!isAbsolute(repo) || !anchored) throw new Error(`the repo path "${repo}" is not absolute`);',
    '\tconst script = JSON.parse(readFileSync(manifest, "utf8"))?.scripts?.soma;',
    '\tconst file = typeof script === "string" ? /^bun (?!-)(\\S+\\.[cm]?[jt]s)$/.exec(script)?.[1] : undefined;',
    "\tif (!file) throw new Error(`${repo} declares no \\`bun <file>\\` soma script`);",
    "\treturn join(repo, file);",
    "}",
  ].join("\n");
}
