import { skillsLoaderUnder, vsaSkillUnder, type InstallSpecFacts } from "../../install-spec";
import { ANTIGRAVITY_DEFAULT_HOME, antigravityProjectionPrivateRoots } from "../../../policy/private-roots";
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

export const antigravityInstallFacts: InstallSpecFacts<"antigravity"> = {
  substrate: "antigravity",
  defaultHome: ANTIGRAVITY_DEFAULT_HOME,
  homeFiles: ANTIGRAVITY_HOME_FILES,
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
  privateRoots: {
    projection: antigravityProjectionPrivateRoots,
  },
};
