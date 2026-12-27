import { projectedRulesFiles, skillsLoaderUnder, vsaSkillUnder, type InstallSpecFacts, type SkillsDiscoveryMode } from "../../install-spec";
import { vsaSiblingPrunePrepare } from "../../legacy-skill-prune";

/**
 * soma#638: Claude Code discovers skills through its own loader — the Skill tool
 * lists every `~/.claude/skills/<name>/SKILL.md` by name and description — so Soma
 * projects no second catalog. Declared beside CLAUDE_CODE_RULES_FILES, the other
 * constant the install spec reads back, so the projection and the install spec
 * cannot drift, and so this facts module imports no projection code.
 */
export const CLAUDE_CODE_SKILLS_DISCOVERY: SkillsDiscoveryMode = "loader";

/**
 * Single source of truth for the Claude Code rules/soma/ file set
 * (sage r1: planner + writer used to drift). The planner imports this
 * constant; the writer in `../claude-code.ts` assembles content for each path
 * via its accessor map. Adding a file = update the map AND this array.
 *
 * Each fact lands in one auto-loaded file (soma#1204). CONTEXT.md carries the
 * assistant core, purpose included, so there is no PURPOSE.md or PROFILE.md, and
 * the human maintenance note lives in docs/substrate-adapters.md, not here. A
 * home installed before #1204 loses those three files to the owned-subtree
 * reconcile, as TELOS.md did.
 */
export const CLAUDE_CODE_RULES_FILES = [
  "rules/soma/CONTEXT.md",
  "rules/soma/MEMORY_LAYOUT.md",
  "rules/soma/SKILLS.md",
  "rules/soma/POLICY.md",
  "rules/soma/ACTIVE_VSA.md",
  // Memory index (M4). Conditional like ACTIVE_VSA — omitted when memory is
  // disabled or no index exists — so it is declared here (for the planner /
  // doctor / owned-subtree reconcile) but excluded from the always-on builders
  // map and appended by memoryIndexBundleFile.
  "rules/soma/MEMORY.md",
  // Communication contract (Identity compartment). Conditional like
  // ACTIVE_VSA/MEMORY — omitted when the home has no
  // `profile/communication.md` — so it is declared here (for the planner /
  // doctor / owned-subtree reconcile) but excluded from the always-on builders
  // map and appended by communicationContractFile.
  "rules/soma/COMMUNICATION.md",
  // Working method (principles + playbooks). Conditional like COMMUNICATION:
  // omitted when the home has no installed the-algorithm skill.
  "rules/soma/PRINCIPLES.md",
  // Conditional: omitted when the home has no `profile/taste/index.md`.
  "rules/soma/TASTE.md",
] as const;

/**
 * The rules files this substrate actually WRITES, given its discovery mode
 * (soma#638). `CLAUDE_CODE_RULES_FILES` stays the full declared set — doctor and
 * the owned-subtree reconcile still need to know `rules/soma/SKILLS.md` is a
 * path Soma owns, so a catalog from an older install is cleaned up rather than
 * treated as a foreign file. The install PLAN, though, must promise only what
 * lands: declaring a file the projection never emits turns every greenfield
 * install into a "planned but never written" failure.
 */
export const CLAUDE_CODE_PROJECTED_RULES_FILES = projectedRulesFiles(
  CLAUDE_CODE_RULES_FILES,
  "rules/soma/SKILLS.md",
  CLAUDE_CODE_SKILLS_DISCOVERY,
);

/** The always-installed hook and its config; `./hooks` owns the optional ones. */
export const SOMA_CLAUDE_HOOK_RELATIVE_PATH = "hooks/soma/soma-claude-code-hook.mjs";
export const SOMA_CLAUDE_HOOK_CONFIG_RELATIVE_PATH = "hooks/soma/soma-claude-code-hook.config.json";

export const claudeCodeInstallFacts: InstallSpecFacts<"claude-code"> = {
  substrate: "claude-code",
  defaultHome: ".claude",
  homeFiles: [
    ...CLAUDE_CODE_PROJECTED_RULES_FILES,
    SOMA_CLAUDE_HOOK_RELATIVE_PATH,
    SOMA_CLAUDE_HOOK_CONFIG_RELATIVE_PATH,
    "settings.json",
  ],
  // Owned (Soma-exclusive) dirs — see ownedSubtrees JSDoc. Subsumes the former
  // obsoleteHomeFiles for TELOS.md/ACTIVE_ISA.md, which live under rules/soma.
  ownedSubtrees: ["rules/soma", "hooks/soma"],
  skillsLoaderDir: skillsLoaderUnder(),
  skillsLoading: "on-demand",
  skillsDiscovery: CLAUDE_CODE_SKILLS_DISCOVERY,
  vsaSkillProjection: {
    destinationDir: vsaSkillUnder(),
    // soma#329: before reprojecting VSA, prune a sibling renamed-away "ISA" skill
    // from <home>/skills (provenance-gated to Soma's published ISA identity — a
    // user skill lacking that identity is preserved; see pruneLegacyVsaSkill doc).
    prepare: vsaSiblingPrunePrepare(),
  },
};
