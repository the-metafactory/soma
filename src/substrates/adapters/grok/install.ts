import { readFile } from "node:fs/promises";
import { basename, dirname, join } from "node:path";
import { defaultSomaHome, isEnoent } from "../../../core/index";
import { skillsLoaderUnder, type SubstrateInstallSpec } from "../../install-spec";
import { removeProjectedSkillLinks } from "../../projected-skill-links";
import { GROK_AGENT_MARKER, GROK_PERSONA_MARKER, GROK_ROLE_MARKER } from "./projection-constants";
import {
  configureGrokAgentsPointer,
  configureGrokConfigPatch,
  removeAgentsImportBlock,
  removeConfigPatchBlock,
} from "./config-patch";
import { smokeTestInstalledGrokHookCommand } from "./hook-smoke";
import { removeGrokPortableSkillProjection } from "./install-manifest";
import { grokReadsFailClosed, validateGrokInstallRuntime } from "./version";
import { isGrokSkillProjectionPath, projectGrokHome } from "./adapter";
import { reconcileGrokPortableSkillProjection, writeGrokInstallManifest } from "./install-manifest";
import { writeProjection } from "../../projection";
// The file sets are install facts declared in `./spec`; this module exports
// them unchanged so its own consumers keep working.
import { GROK_HOME_FILES, GROK_LIFECYCLE_FILES, GROK_PATCH_TARGETS, GROK_PROJECTED_SKILL_NAMES, GROK_RETIRED_HOOK_FILE_MARKERS, GROK_RETIRED_HOOK_FILES, GROK_STATIC_PROJECTION_FILES, grokInstallFacts } from "./spec";

export { GROK_HOME_FILES, GROK_LIFECYCLE_FILES, GROK_PATCH_TARGETS, GROK_PROJECTED_SKILL_NAMES, GROK_STATIC_PROJECTION_FILES };

/**
 * Soma-ownership markers for the removable directories: uninstall
 * deletes a directory only when its identifying file carries the marker
 * the Soma renderer writes, so a user directory that merely shares the
 * name survives. Marker sources: `renderGrokHomeSkill` (soma),
 * `renderAlgorithmRenderingContract` (the-algorithm), the versioned VSA
 * skill body (VSA), and `renderGrokRulesReadme` (the workspace rules
 * overlay).
 */
const GROK_SKILL_DIR_MARKERS: Record<string, { file: string; marker: string }> = {
  "soma": { file: "SKILL.md", marker: "This projection is generated from Soma." },
  "the-algorithm": { file: "SKILL.md", marker: "Soma Algorithm rendering contract" },
  "VSA": { file: "SKILL.md", marker: "Ideal State Artifact" },
  // The project-scoped rules overlay (written by workspace bundles, never
  // by the home projection) — removed so `soma uninstall grok --workspace`
  // round-trips, harmless at home scope where the dir does not exist.
  "rules-soma": { file: "README.md", marker: "# Soma Grok Projection" },
};

/**
 * Hook files live in the SHARED `~/.grok/hooks/` directory alongside any
 * user hooks, so uninstall removes the individual Soma files — never the
 * directory — and each removal is marker-guarded against a user file
 * that merely shares the name. Markers are strings the renderers always
 * emit into the respective file. Exported so the marker-validity
 * test can iterate the whole map against the rendered asset bytes.
 */
export const GROK_HOOK_FILE_MARKERS: Record<string, string> = {
  "soma-lifecycle.json": "soma-lifecycle.mjs",
  "soma-lifecycle.mjs": "soma-lifecycle.config.json",
  "soma-lifecycle.config.json": '"somaHome"',
  // Also in the file earlier versions wrote, so an uninstall removes that one too.
  "grok-hook-entry.mjs": "~/.grok/skills/the-algorithm/SKILL.md",
  "soma-hook-steps.mjs": "SOMA_RUNTIME_POLICY_TOOL_INPUT",
  "soma-feedback-capture.mjs": "runSomaFeedbackCapture",
};

/**
 * Native subagent surfaces live in SHARED dirs (`personas/`, `roles/`,
 * `agents/`) alongside any user-authored files, so uninstall removes the
 * individual marker-guarded Soma file and never the directory — the same
 * model as `hooks/`. Markers are strings the renderers always emit into
 * the respective file.
 */
const GROK_SUBAGENT_SURFACE_DIRS = new Set(["personas", "roles", "agents"]);
const GROK_SUBAGENT_FILE_MARKERS: Record<string, string> = {
  "soma.toml": GROK_PERSONA_MARKER,
  "soma-algorithm.toml": GROK_ROLE_MARKER,
  "soma-explore.md": GROK_AGENT_MARKER,
};

async function shouldRemoveGrokTarget(target: string): Promise<boolean> {
  try {
    const parent = basename(dirname(target));
    if (parent === "hooks") {
      const marker = GROK_HOOK_FILE_MARKERS[basename(target)] ?? GROK_RETIRED_HOOK_FILE_MARKERS[`hooks/${basename(target)}`];
      // eslint-disable-next-line @typescript-eslint/no-unnecessary-condition -- Record lookup by a runtime key: undefined is reachable
      return marker !== undefined && (await readFile(target, "utf8")).includes(marker);
    }
    if (GROK_SUBAGENT_SURFACE_DIRS.has(parent)) {
      const marker = GROK_SUBAGENT_FILE_MARKERS[basename(target)];
      // eslint-disable-next-line @typescript-eslint/no-unnecessary-condition -- Record lookup by a runtime key: undefined is reachable
      return marker !== undefined && (await readFile(target, "utf8")).includes(marker);
    }
    // `rules/` only ever holds the workspace `rules/soma` overlay, so a
    // parent of `rules` maps to the rules-soma marker. At HOME scope Soma
    // never writes `~/.grok/rules/` (only the workspace projection writes
    // `.grok/rules/soma/`), so a foreign `~/.grok/rules/<dir>` has no matching
    // README marker and is intentionally left untouched — the marker guard,
    // not the path, decides removal.
    const guard = GROK_SKILL_DIR_MARKERS[parent === "rules" ? "rules-soma" : basename(target)];
    // eslint-disable-next-line @typescript-eslint/no-unnecessary-condition -- Record lookup by a runtime key: undefined is reachable
    if (!guard) return false;
    return (await readFile(join(target, guard.file), "utf8")).includes(guard.marker);
  } catch (error) {
    if (isEnoent(error)) return false;
    throw error;
  }
}

/**
 * Portable Soma skills land under dynamic `skills/<name>/` paths the
 * static remove list cannot know. This predicate identifies them in a
 * projection bundle so install can record them in the install manifest.
 * Companion files of a portable `the-algorithm` skill
 * are excluded on purpose: that whole directory is statically removed,
 * marker-guarded on the rendering-contract SKILL.md.
 */
export function isGrokPortableSkillProjectionPath(path: string): boolean {
  const name = /^skills\/([^/]+)\//.exec(path)?.[1];
  return name !== undefined && name !== "VSA" && !(GROK_PROJECTED_SKILL_NAMES as readonly string[]).includes(name);
}

export const grokInstallSpec: SubstrateInstallSpec<"grok"> = {
  ...grokInstallFacts,
  homeProjection: {
    build: (input, context) => projectGrokHome(input, context.somaHome, {
      homeDir: context.homeDir,
      somaRepoPath: context.somaRepoPath,
      grokHome: context.substrateHome,
      bunPath: context.bunPath,
      readsFailClosed: grokReadsFailClosed(context.substrateHome),
    }),
    isSkillProjectionPath: isGrokSkillProjectionPath,
    write: async (projection, options) => {
      const portableFiles = projection.bundle.files.filter((file) => isGrokPortableSkillProjectionPath(file.path));
      const written = await writeProjection(projection.bundle, projection.substrateHome);
      if (options.codeOnly === true) return written;
      await reconcileGrokPortableSkillProjection({
        somaHome: projection.somaHome,
        substrateHome: projection.substrateHome,
        currentPaths: portableFiles.map((file) => file.path),
      });
      await writeGrokInstallManifest({
        somaHome: projection.somaHome,
        substrateHome: projection.substrateHome,
        files: portableFiles,
      });
      return written;
    },
  },
  // refuse to install against an unsupported Grok runtime —
  // the whole adapter is a set of version-pinned assumptions (doctor
  // inspect shape, hook event set, enumerated tool names). Reads
  // `~/.grok/version.json`; a missing manifest is an unversioned dev
  // runtime and does not block.
  validator: validateGrokInstallRuntime,
  postProjection: [
    {
      // Marker-guarded pointer block in the user-owned ~/.grok/AGENTS.md
      // (verified auto-loaded home surface).
      name: "grok-agents-pointer",
      run: async ({ substrateHome, somaHome }) => [await configureGrokAgentsPointer(substrateHome, somaHome)],
    },
    {
      // Marker-guarded block in the user-owned ~/.grok/config.toml.
      name: "grok-config",
      run: async ({ substrateHome, somaHome }) => [await configureGrokConfigPatch(substrateHome, somaHome)],
    },
    {
      // Prove the EXACT frozen hook command spawns and allows a benign
      // call before the install reports success — an unlaunchable command
      // is fail-open on grok, so success must mean the gate demonstrably
      // fires. Apply paths only: the dry-run plan never runs
      // post-projection steps.
      name: "grok-hook-smoke",
      run: async ({ substrateHome }) => {
        await smokeTestInstalledGrokHookCommand(substrateHome);
        return [];
      },
    },
  ],
  uninstall: {
    // Real marker-guarded round-trip — remove the Soma-owned directories,
    // unpatch only the Soma blocks from the user-owned
    // AGENTS.md/config.toml, preserve every foreign byte.
    // Portable skills imported from the Soma home project under dynamic
    // `skills/<name>/` paths are removed via the install manifest in
    // postRemove (the static `remove` list cannot name their dynamic
    // paths; the manifest records them at install time).
    kind: "implemented",
    remove: [
      ...GROK_PROJECTED_SKILL_NAMES.map((name) => `skills/${name}`),
      "skills/VSA",
      "rules/soma",
      // Individual hook files derived from the static projection list —
      // the shared hooks/ dir itself stays (it may hold user hooks).
      ...GROK_STATIC_PROJECTION_FILES.filter((file) => file.startsWith("hooks/")),
      ...GROK_RETIRED_HOOK_FILES,
      // native subagent surfaces in shared dirs — individual files,
      // marker-guarded; the personas/roles/agents dirs themselves stay.
      ...GROK_STATIC_PROJECTION_FILES.filter(
        (file) => file.startsWith("personas/") || file.startsWith("roles/") || file.startsWith("agents/"),
      ),
    ],
    shouldRemove: (target) => shouldRemoveGrokTarget(target),
    postRemove: async ({ homeDir, somaHome, substrateHome }) => {
      const resolvedSomaHome = defaultSomaHome({ homeDir, somaHome });
      const removed: string[] = [
        // Portable skills round-trip through the install manifest (the
        // static removals above cannot name their dynamic paths).
        ...(await removeGrokPortableSkillProjection({
          somaHome: resolvedSomaHome,
          substrateHome,
        })),
        // soma#638: `install grok --skills X` links the loader slot through the
        // projection primitive, which writes no manifest entry, so the symlink
        // outlived uninstall as an orphan. Pre-dates the wholesale-projection
        // work but is the same defect, and grok shares claude-code's shape: a
        // SHARED skills dir the static remove list cannot enumerate.
        ...(await removeProjectedSkillLinks({
          loaderDir: skillsLoaderUnder()(substrateHome),
          somaHome: resolvedSomaHome,
        })),
      ];
      for (const unpatch of [removeAgentsImportBlock, removeConfigPatchBlock]) {
        const path = await unpatch(substrateHome);
        if (path !== null) removed.push(path);
      }
      return removed;
    },
  },
};
