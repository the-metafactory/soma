import { installToolNudges } from "../shared/tool-nudges";
import { mkdir, readFile, writeFile } from "node:fs/promises";
import { dirname, join } from "node:path";
import { configureCodexInstall } from "./config";
import type { SubstrateInstallSpec } from "../../install-spec";
import { pathExists } from "../../../core/index";
import { isCodexSkillProjectionPath, projectCodexHome } from "./adapter";
// The home file set is an install fact declared in `./spec`; this module
// exports it unchanged so its own consumers keep working.
import { CODEX_HOME_FILES, codexInstallFacts } from "./spec";

export { CODEX_HOME_FILES };

export const CODEX_AGENTS_IMPORTS = ["@./memories/soma/context.md", "@./skills/the-algorithm/SKILL.md", "@./memories/soma/startup-context.md"] as const;

/**
 * The communication contract is conditional (no `profile/communication.md`, no
 * projected file), so it is not part of the unconditional import list: an `@`
 * line pointing at a file the projection omitted is exactly the unwired-file
 * case the contract guard exists to prevent. Codex discovers skills on demand,
 * so the `skills/soma/SKILL.md` pointer the contract guard checks only reaches
 * the model once that skill is loaded, and nothing codex always loads named the
 * contract: claude-code and cursor auto-load it from their rules dirs, pi-dev
 * gets it in the extension system prompt, and grok/dsh/anthropic-cowork at
 * least name the soma skill from their entrypoint. Codex named nothing.
 */
export const CODEX_AGENTS_CONTRACT_IMPORT = "@./memories/soma/communication.md";

/** The working method (principles and playbooks) is conditional the same way. */
export const CODEX_AGENTS_WORKING_METHOD_IMPORT = "@./memories/soma/principles.md";

/** The taste index is conditional the same way. */
export const CODEX_AGENTS_TASTE_IMPORT = "@./memories/soma/taste.md";

const CODEX_CONDITIONAL_IMPORTS = [
  { line: CODEX_AGENTS_CONTRACT_IMPORT, projectionPath: "memories/soma/communication.md" },
  { line: CODEX_AGENTS_WORKING_METHOD_IMPORT, projectionPath: "memories/soma/principles.md" },
  { line: CODEX_AGENTS_TASTE_IMPORT, projectionPath: "memories/soma/taste.md" },
] as const;

/** `isProjected` says whether a conditional file belongs to the projection; the default asks the disk. */
export async function configureCodexAgentsImport(codexHome: string, isProjected: (path: string) => Promise<boolean> = pathExists): Promise<string[]> {
  const path = join(codexHome, "AGENTS.md");
  const existing = await readFile(path, "utf8").catch(() => "");
  const present = await Promise.all(CODEX_CONDITIONAL_IMPORTS.map((entry) => isProjected(join(codexHome, entry.projectionPath))));
  const projected = CODEX_CONDITIONAL_IMPORTS.filter((_, index) => present[index]).map((entry) => entry.line);
  const stale = new Set<string>(CODEX_CONDITIONAL_IMPORTS.filter((_, index) => !present[index]).map((entry) => entry.line));
  const wanted = [...CODEX_AGENTS_IMPORTS, ...projected];
  // A later projection can omit a conditional file, in which case retaining
  // its import would leave AGENTS dangling.
  const withoutStale = stale.size === 0
    ? existing
    : existing.split("\n").filter((line) => !stale.has(line.trim())).join("\n");
  const existingLines = new Set(withoutStale.split("\n").map((line) => line.trim()));
  const missingImports = wanted.filter((line) => !existingLines.has(line));
  let updated = withoutStale;

  if (missingImports.length > 0) {
    const separator = updated.length === 0 || updated.endsWith("\n") ? "" : "\n";
    updated = `${updated}${separator}${missingImports.join("\n")}\n`;
  }
  if (updated !== existing) {
    await mkdir(dirname(path), { recursive: true });
    await writeFile(path, updated, "utf8");
  }

  return [path];
}

export const codexInstallSpec: SubstrateInstallSpec<"codex"> = {
  ...codexInstallFacts,
  homeProjection: {
    build: (input, context) => projectCodexHome(input, context.somaHome, context.homeDir, context.somaRepoPath, context.bunPath),
    isSkillProjectionPath: isCodexSkillProjectionPath,
  },
  postProjection: [
    { name: "tool-nudges", run: installToolNudges },
    {
      name: "codex-agents-import",
      run: async ({ substrateHome, projectedFiles }) => configureCodexAgentsImport(substrateHome, (path) => Promise.resolve(projectedFiles.includes(path))),
    },
    {
      name: "codex-config",
      run: async ({ substrateHome, somaHome }) => [await configureCodexInstall(substrateHome, somaHome)],
    },
  ],
  uninstall: {
    kind: "reserved",
    reason: "Codex uninstall is not implemented yet; projection removal needs a follow-up that preserves user-owned AGENTS.md and config.toml content.",
  },
};
