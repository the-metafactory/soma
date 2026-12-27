import { skillsLoaderUnder, vsaSkillUnder, type InstallSpecFacts } from "../../install-spec";

export const CURSOR_RULES_PATH = ".cursorrules";
export const CURSOR_CONTEXT_PATH = ".cursor/rules/soma/CONTEXT.md";
export const CURSOR_MEMORY_LAYOUT_PATH = ".cursor/rules/soma/MEMORY_LAYOUT.md";
export const CURSOR_SKILLS_PATH = ".cursor/rules/soma/SKILLS.md";
export const CURSOR_POLICY_PATH = ".cursor/rules/soma/POLICY.md";
export const CURSOR_COMMUNICATION_PATH = ".cursor/rules/soma/COMMUNICATION.md";
export const CURSOR_PRINCIPLES_PATH = ".cursor/rules/soma/PRINCIPLES.md";
export const CURSOR_TASTE_PATH = ".cursor/rules/soma/TASTE.md";
export const CURSOR_MCP_PATH = ".cursor/rules/soma/MCP.md";

// Each fact lands in one rules file (soma#1243). CONTEXT.md carries the
// assistant core, purpose included, so there is no PURPOSE.md or PROFILE.md, and
// the human maintenance note lives in docs/substrate-adapters.md. A home
// installed before #1243 loses those three files to the owned-subtree reconcile.
export const CURSOR_HOME_FILE_PATHS = [
  CURSOR_RULES_PATH,
  CURSOR_CONTEXT_PATH,
  CURSOR_MEMORY_LAYOUT_PATH,
  CURSOR_SKILLS_PATH,
  CURSOR_POLICY_PATH,
  // Conditional: omitted when the home has no `profile/communication.md`.
  // Declared for the planner / doctor / owned-subtree reconcile.
  CURSOR_COMMUNICATION_PATH,
  // Conditional: omitted when the home has no installed the-algorithm skill.
  CURSOR_PRINCIPLES_PATH,
  // Conditional: omitted when the home has no `profile/taste/index.md`.
  CURSOR_TASTE_PATH,
  CURSOR_MCP_PATH,
] as const;

export const cursorInstallFacts: InstallSpecFacts<"cursor"> = {
  substrate: "cursor",
  defaultHome: ".",
  homeFiles: CURSOR_HOME_FILE_PATHS,
  // Owned (Soma-exclusive) dir — see ownedSubtrees JSDoc. Subsumes the former
  // obsoleteHomeFiles for TELOS.md/ACTIVE_ISA.md under .cursor/rules/soma.
  ownedSubtrees: [".cursor/rules/soma"],
  skillsLoaderDir: skillsLoaderUnder(".cursor/rules/soma"),
  skillsLoading: "on-demand",
  skillsDiscovery: "catalog",
  vsaSkillProjection: {
    destinationDir: vsaSkillUnder(".cursor/rules/soma"),
  },
};
