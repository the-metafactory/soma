import { skillsLoaderUnder, type InstallSpecFacts } from "../../install-spec";
import { ANTHROPIC_COWORK_DEFAULT_HOME, anthropicCoworkProjectionPrivateRoots } from "../../../policy/private-roots";
import { resolve } from "node:path";

export const ANTHROPIC_COWORK_ENTRYPOINT_PATH = "SOMA.md";
export const ANTHROPIC_COWORK_README_PATH = "soma/README.md";
export const ANTHROPIC_COWORK_INSTRUCTIONS_PATH = "soma/instructions.md";
export const ANTHROPIC_COWORK_PROFILE_PATH = "soma/profile.md";
export const ANTHROPIC_COWORK_PURPOSE_PATH = "soma/purpose.md";
export const ANTHROPIC_COWORK_SKILLS_PATH = "soma/skills.md";
export const ANTHROPIC_COWORK_POLICY_PATH = "soma/policy.md";
export const ANTHROPIC_COWORK_COMMUNICATION_PATH = "soma/communication.md";
export const ANTHROPIC_COWORK_PRINCIPLES_PATH = "soma/principles.md";
export const ANTHROPIC_COWORK_TASTE_PATH = "soma/taste.md";
export const ANTHROPIC_COWORK_MEMORY_SNAPSHOT_PATH = "soma/memory-snapshot.md";
export const ANTHROPIC_COWORK_CAPTURE_README_PATH = "capture/README.md";
export const ANTHROPIC_COWORK_SKILLS_ROOT_PATH = "skills";

/**
 * The marker-guarded files the projection always writes, in projection order.
 * `../anthropic-cowork.ts` holds one renderer and marker per path and builds its
 * descriptors from this list, so the two cannot drift.
 */
export const ANTHROPIC_COWORK_STATIC_HOME_FILE_PATHS = [
  ANTHROPIC_COWORK_ENTRYPOINT_PATH,
  ANTHROPIC_COWORK_README_PATH,
  ANTHROPIC_COWORK_INSTRUCTIONS_PATH,
  ANTHROPIC_COWORK_PROFILE_PATH,
  ANTHROPIC_COWORK_PURPOSE_PATH,
  ANTHROPIC_COWORK_SKILLS_PATH,
  ANTHROPIC_COWORK_POLICY_PATH,
  ANTHROPIC_COWORK_MEMORY_SNAPSHOT_PATH,
  ANTHROPIC_COWORK_CAPTURE_README_PATH,
] as const;

export const ANTHROPIC_COWORK_HOME_FILE_PATHS: readonly string[] = [
  ...ANTHROPIC_COWORK_STATIC_HOME_FILE_PATHS,
  // Conditional and verbatim, so it has no marker-guarded static descriptor —
  // but the planner must still list it, or install writes a file the plan never
  // declared. Omitted at projection time when the home has no contract.
  ANTHROPIC_COWORK_COMMUNICATION_PATH,
  // Same shape: omitted when the home has no installed the-algorithm skill.
  ANTHROPIC_COWORK_PRINCIPLES_PATH,
];

export const anthropicCoworkInstallFacts: InstallSpecFacts<"anthropic-cowork"> = {
  substrate: "anthropic-cowork",
  defaultHome: ANTHROPIC_COWORK_DEFAULT_HOME,
  homeFiles: ANTHROPIC_COWORK_HOME_FILE_PATHS,
  // `soma/` can sit in a folder the principal chose, so it is not an owned subtree.
  conditionalFiles: [ANTHROPIC_COWORK_TASTE_PATH],
  skillsLoaderDir: skillsLoaderUnder(ANTHROPIC_COWORK_SKILLS_ROOT_PATH),
  skillsLoading: "on-demand",
  skillsDiscovery: "catalog",
  vsaSkillProjection: {
    destinationDir: (substrateHome) => resolve(substrateHome, "skills", "VSA"),
  },
  privateRoots: {
    projection: anthropicCoworkProjectionPrivateRoots,
  },
};
