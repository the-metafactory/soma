import { skillsLoaderUnder, vsaSkillUnder, type InstallSpecFacts } from "../../install-spec";
import { vsaSiblingPrunePrepare } from "../../legacy-skill-prune";
import { CODEX_DEFAULT_HOME, codexMemoryPrivateRoots, codexProjectionPrivateRoots } from "../../../policy/private-roots";
import { CODEX_LIFECYCLE_CONFIG_PATH } from "./projection-constants";

export const CODEX_HOME_FILES = [
  "rules/soma.rules",
  "hooks.json",
  "hooks/soma-lifecycle.mjs",
  CODEX_LIFECYCLE_CONFIG_PATH,
  "hooks/codex-hook-entry.mjs",
  "hooks/soma-hook-steps.mjs",
  "hooks/soma-feedback-capture.mjs",
  "skills/soma/SKILL.md",
  "skills/the-algorithm/SKILL.md",
  "memories/soma/context.md",
  "memories/soma/profile.md",
  "memories/soma/startup-context.md",
  "memories/soma/lifecycle.md",
  "memories/soma/memory-layout.md",
  "memories/soma/pai-imports.md",
  "memories/soma/skills.md",
  "memories/soma/policy.md",
  // Conditional: omitted when the home has no `profile/communication.md`.
  "memories/soma/communication.md",
  // Conditional: omitted when the home has no installed the-algorithm skill.
  "memories/soma/principles.md",
  "memories/soma/soma-repo.txt",
  "AGENTS.md",
  "config.toml",
] as const;

/** Hook files earlier versions projected, before `soma policy guard` took over their checks (soma#1460), each with the string that marks it as Soma's. */
const CODEX_RETIRED_HOOK_FILE_MARKERS: Record<string, string> = {
  "hooks/codex-policy-hook.mjs": "codex-policy-targets",
  "hooks/codex-policy-targets.mjs": "extractWriteTargets",
  "hooks/policy-marker.mjs": "hasSomaPolicyPrivateMarker",
};

export const codexInstallFacts: InstallSpecFacts<"codex"> = {
  substrate: "codex",
  defaultHome: CODEX_DEFAULT_HOME,
  homeFiles: CODEX_HOME_FILES,
  obsoleteHomeFiles: Object.keys(CODEX_RETIRED_HOOK_FILE_MARKERS),
  obsoleteHomeFileMarkers: CODEX_RETIRED_HOOK_FILE_MARKERS,
  // Owned (Soma-exclusive) dir — see ownedSubtrees JSDoc. (hooks/ + skills/ are shared.)
  ownedSubtrees: ["memories/soma"],
  skillsLoaderDir: skillsLoaderUnder(),
  skillsLoading: "on-demand",
  skillsDiscovery: "catalog",
  vsaSkillProjection: {
    destinationDir: vsaSkillUnder(),
    // soma#329: before reprojecting VSA, prune a sibling renamed-away "ISA" skill
    // from <home>/skills (provenance-gated to Soma's published ISA identity — a
    // user skill lacking that identity is preserved; see pruneLegacyVsaSkill doc).
    prepare: vsaSiblingPrunePrepare(),
  },
  lifecycleProjection: {
    startupContextPath: "memories/soma/startup-context.md",
    somaRepoPathPath: "memories/soma/soma-repo.txt",
  },
  privateRoots: {
    projection: codexProjectionPrivateRoots,
    memory: codexMemoryPrivateRoots,
  },
};
