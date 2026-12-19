import { readFile } from "node:fs/promises";
import { homedir } from "node:os";
import { basename, join, resolve } from "node:path";
import { isFsUtilsEnoent as isEnoent } from "../../../core/index";
import { ANTIGRAVITY_DEFAULT_HOME, antigravityProjectionPrivateRoots } from "../../../policy/private-roots";
import { skillsLoaderUnder, vsaSkillUnder, type SubstrateInstallSpec } from "../../install-spec";
import type { ProjectionInput } from "../../../home/types";
import type { Projection } from "../../types";
import { removeProjectedSkillLinks } from "../../projected-skill-links";
import { installToolNudges } from "../shared/tool-nudges";
import { isAntigravitySkillProjectionPath, projectAntigravity, projectAntigravityHome } from "./adapter";
import { smokeTestInstalledAntigravityHookCommand } from "./hook-smoke";
import {
  ANTIGRAVITY_HOOK_ENTRY_PATH,
  ANTIGRAVITY_HOOKS_JSON_PATH,
  ANTIGRAVITY_LIFECYCLE_CONFIG_PATH,
  ANTIGRAVITY_POLICY_NORMALIZE_PATH,
  ANTIGRAVITY_SOMA_REPO_POINTER_PATH,
  ANTIGRAVITY_STARTUP_CONTEXT_PATH,
} from "./projection-constants";

/** Written by a `--workspace` install, relative to `<cwd>/.agents`; the home projection writes them too. */
export const ANTIGRAVITY_WORKSPACE_FILES = [
  "plugins/soma/plugin.json",
  "plugins/soma/rules/AGENTS.md",
  "plugins/soma/skills/soma/SKILL.md",
  "plugins/soma/skills/soma/memory-layout.md",
  "plugins/soma/skills/soma/policy.md",
  "plugins/soma/skills/soma/communication.md",
  "plugins/soma/skills/soma/principles.md",
] as const;

export const ANTIGRAVITY_STATIC_PROJECTION_FILES = [
  ...ANTIGRAVITY_WORKSPACE_FILES,
  "plugins/soma/skills/soma/lifecycle.md",
  ANTIGRAVITY_HOOKS_JSON_PATH,
  ANTIGRAVITY_HOOK_ENTRY_PATH,
  ANTIGRAVITY_POLICY_NORMALIZE_PATH,
  ANTIGRAVITY_LIFECYCLE_CONFIG_PATH,
] as const;

export const ANTIGRAVITY_LIFECYCLE_FILES = [
  ANTIGRAVITY_STARTUP_CONTEXT_PATH,
  ANTIGRAVITY_SOMA_REPO_POINTER_PATH,
] as const;

export const ANTIGRAVITY_HOME_FILES = [
  ...ANTIGRAVITY_STATIC_PROJECTION_FILES,
  ...ANTIGRAVITY_LIFECYCLE_FILES,
] as const;

async function isSomaAntigravityPluginDir(target: string): Promise<boolean> {
  try {
    const raw = await readFile(join(target, "plugin.json"), "utf8");
    const parsed = JSON.parse(raw) as unknown;
    return typeof parsed === "object" && parsed !== null && (parsed as { name?: unknown }).name === "soma";
  } catch (error) {
    if (isEnoent(error) || error instanceof SyntaxError) return false;
    throw error;
  }
}

async function isSomaVsaSkillDir(target: string): Promise<boolean> {
  try {
    const content = await readFile(join(target, "SKILL.md"), "utf8");
    return content.includes("Ideal State Artifact");
  } catch (error) {
    if (isEnoent(error)) return false;
    throw error;
  }
}

async function shouldRemoveAntigravityTarget(target: string): Promise<boolean> {
  const dirName = basename(target);
  if (dirName === "soma") return isSomaAntigravityPluginDir(target);
  if (dirName === "VSA") return isSomaVsaSkillDir(target);
  return false;
}

const WORKSPACE_ROOT = ".agents/";

function buildWorkspaceOverlay(input: ProjectionInput): Projection {
  const projection = projectAntigravity(input);
  return {
    ...projection,
    files: projection.files.map((file) => ({ ...file, path: file.path.slice(WORKSPACE_ROOT.length) })),
  };
}

export const antigravityInstallSpec: SubstrateInstallSpec<"antigravity"> = {
  substrate: "antigravity",
  defaultHome: ANTIGRAVITY_DEFAULT_HOME,
  homeFiles: ANTIGRAVITY_HOME_FILES,
  homeProjection: {
    build: (input, context) => projectAntigravityHome(input, context.somaHome, context.homeDir, context.somaRepoPath, context.bunPath),
    isSkillProjectionPath: isAntigravitySkillProjectionPath,
  },
  workspaceProjection: {
    files: ANTIGRAVITY_WORKSPACE_FILES,
    build: buildWorkspaceOverlay,
  },
  ownedSubtrees: ["plugins/soma"],
  skillsLoaderDir: skillsLoaderUnder(),
  skillsLoading: "on-demand",
  skillsDiscovery: "loader",
  vsaSkillProjection: {
    destinationDir: vsaSkillUnder(),
  },
  lifecycleProjection: {
    startupContextPath: ANTIGRAVITY_STARTUP_CONTEXT_PATH,
    somaRepoPathPath: ANTIGRAVITY_SOMA_REPO_POINTER_PATH,
  },
  postProjection: [
    { name: "tool-nudges", run: installToolNudges },
    {
      name: "antigravity-hook-smoke",
      run: async ({ substrateHome }) => {
        await smokeTestInstalledAntigravityHookCommand(substrateHome);
        return [];
      },
    },
  ],
  privateRoots: {
    projection: antigravityProjectionPrivateRoots,
  },
  uninstall: {
    kind: "implemented",
    remove: ["plugins/soma", "skills/VSA"],
    shouldRemove: (target) => shouldRemoveAntigravityTarget(target),
    postRemove: async ({ homeDir, somaHome, substrateHome }) => {
      const resolvedSomaHome = somaHome ?? resolve(homeDir ?? homedir(), ".soma");
      return removeProjectedSkillLinks({
        loaderDir: skillsLoaderUnder()(substrateHome),
        somaHome: resolvedSomaHome,
      });
    },
  },
};
