import { skillsLoaderUnder, vsaSkillUnder, type InstallSpecFacts } from "../../install-spec";
import { GROK_DEFAULT_HOME, grokProjectionPrivateRoots } from "../../../policy/private-roots";
import { GROK_LIFECYCLE_CONFIG_PATH, GROK_SOMA_REPO_POINTER_PATH, GROK_STARTUP_CONTEXT_PATH } from "./projection-constants";

/**
 * Static file set emitted by `projectGrokHome`, relative to `~/.grok` —
 * the grok-install sync test asserts this list against the projection.
 * Dynamic entries (the active-VSA file, portable skill files) are NOT
 * listed, mirroring `CODEX_HOME_FILES`.
 */
export const GROK_STATIC_PROJECTION_FILES = [
  "skills/soma/SKILL.md",
  "skills/soma/context.md",
  "skills/soma/memory-layout.md",
  "skills/soma/skills.md",
  "skills/soma/policy.md",
  // Conditional: omitted when the home has no `profile/communication.md`.
  "skills/soma/communication.md",
  // Conditional: omitted when the home has no installed the-algorithm skill.
  "skills/soma/principles.md",
  "hooks/soma-lifecycle.json",
  "hooks/soma-lifecycle.mjs",
  GROK_LIFECYCLE_CONFIG_PATH,
  "hooks/grok-hook-entry.mjs",
  "hooks/soma-hook-steps.mjs",
  "hooks/soma-feedback-capture.mjs",
  "skills/the-algorithm/SKILL.md",
  // native Grok subagent surfaces (shared dirs, like hooks/).
  "personas/soma.toml",
  "roles/soma-algorithm.toml",
  "agents/soma-explore.md",
] as const;

/**
 * Hook files earlier versions projected, each with the string that marks it as
 * Soma's. An install removes them after it writes the current files; an uninstall
 * removes them too.
 */
export const GROK_RETIRED_HOOK_FILE_MARKERS: Record<string, string> = {
  "hooks/grok-policy-targets.mjs": "extractWriteTargets",
  "hooks/shell-policy-core.mjs": "soma:grok:shell-policy-core",
  "hooks/policy-marker.mjs": "hasSomaPolicyPrivateMarker",
  "hooks/grok-hook-verbs.mjs": "GROK_PRE_TOOL_USE_VERB",
};

export const GROK_RETIRED_HOOK_FILES: readonly string[] = Object.keys(GROK_RETIRED_HOOK_FILE_MARKERS);

/** The taste index copy. `skills/soma` is not an owned subtree here, so install removes this file by name once the index is gone. */
export const GROK_TASTE_PATH = "skills/soma/taste.md";

/** Written by the shared lifecycle-projection step, not the bundle. */
export const GROK_LIFECYCLE_FILES = [GROK_STARTUP_CONTEXT_PATH, GROK_SOMA_REPO_POINTER_PATH] as const;

/** User-owned files install patches (marker-guarded), never overwrites. */
export const GROK_PATCH_TARGETS = ["AGENTS.md", "config.toml"] as const;

/**
 * Everything `soma install grok` writes or patches, relative to
 * `~/.grok` — the install plan derives `substrateFiles` from this list,
 * so it is the union of the three sub-lists above (dry-run == apply).
 */
export const GROK_HOME_FILES = [...GROK_STATIC_PROJECTION_FILES, ...GROK_LIFECYCLE_FILES, ...GROK_PATCH_TARGETS] as const;

/**
 * Skill directories the static projection owns under `~/.grok/skills/`,
 * derived from `GROK_HOME_FILES` so uninstall (and the doctor's
 * discovery checks) can never drift from what install writes.
 */
export const GROK_PROJECTED_SKILL_NAMES = GROK_HOME_FILES
  .map((file) => /^skills\/([^/]+)\/SKILL\.md$/.exec(file)?.[1])
  .filter((name): name is string => name !== undefined);

export const grokInstallFacts: InstallSpecFacts<"grok"> = {
  substrate: "grok",
  defaultHome: GROK_DEFAULT_HOME,
  homeFiles: GROK_HOME_FILES,
  obsoleteHomeFiles: GROK_RETIRED_HOOK_FILES,
  obsoleteHomeFileMarkers: GROK_RETIRED_HOOK_FILE_MARKERS,
  conditionalFiles: [GROK_TASTE_PATH],
  skillsLoaderDir: skillsLoaderUnder(),
  skillsLoading: "on-demand",
  skillsDiscovery: "catalog",
  vsaSkillProjection: {
    // Lands the versioned VSA skill at `~/.grok/skills/VSA` (same shape
    // as Codex's `vsaSkillUnder()` → `~/.codex/skills/VSA`).
    destinationDir: vsaSkillUnder(),
  },
  lifecycleProjection: {
    startupContextPath: GROK_STARTUP_CONTEXT_PATH,
    somaRepoPathPath: GROK_SOMA_REPO_POINTER_PATH,
  },
  privateRoots: {
    projection: grokProjectionPrivateRoots,
  },
};
