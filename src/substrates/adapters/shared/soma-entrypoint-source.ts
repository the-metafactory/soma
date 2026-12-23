/**
 * Source of `resolveSomaEntrypoint(repo)` for generated hooks and extensions.
 * The rendered code needs `readFileSync` and `join` in scope.
 *
 * It returns the file that the repo's own `scripts.soma` names, and throws when
 * there is none. `bun run soma` is no substitute: without such a script it runs
 * whatever `soma` is on PATH (#1498).
 */
export function renderSomaEntrypointResolver(language: "js" | "ts"): string {
  const [parameter, result] = language === "ts" ? ["repo: string", ": string"] : ["repo", ""];
  return [
    `function resolveSomaEntrypoint(${parameter})${result} {`,
    '\tconst script = JSON.parse(readFileSync(join(repo, "package.json"), "utf8"))?.scripts?.soma;',
    '\tconst file = typeof script === "string" ? script.split(/\\s+/).find((token) => /\\.[cm]?[jt]s$/.test(token)) : undefined;',
    "\tif (!file) throw new Error(`${repo} declares no soma script`);",
    "\treturn join(repo, file);",
    "}",
  ].join("\n");
}
