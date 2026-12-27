import { homedir } from "node:os";
import { mkdir, readFile, rm, stat, writeFile } from "node:fs/promises";
import { dirname, join, relative, resolve } from "node:path";
import { assertPublicSafeInstallTarget, installSubstrateHomeProjection, type ClaudeCodeInstallOptions, pruneLegacyVsaSkill, installBundledSkillsIntoHome, installVsaSkillProjection, isUnderOrEqual, reconcileOwnedDir, isGuardedRuntimeSubstrate, prepareRuntimeSource, type RuntimeArtifactTarget, stageRuntimeArtifacts, SomaInstallExecution, type ImplementedUninstallSpec, type LifecycleProjectionSpec, type SubstrateInstallSpec, type UninstallContext, allInstallSpecs, defaultSubstrateHome, installSpecWithHooksFor, loadOfficialSkillFiles, projectSkills, scanRegistrySkills, type InstalledSkill, type SomaInstallOptions, type SomaInstallResult, type UninstallableSkillReport } from "../../substrates/index";
import { type InstallSubstrate } from "../../policy/types";
import { buildSomaStartupContext, runSomaLifecycleAlgorithmUpdated } from "../lifecycle/lifecycle";
import { SOMA_MEMORY_CATEGORIES } from "../../memory/memory-readmes";
import { defaultSomaRepoPath, somaHomeFromEnv } from "../../core/index";
import { bootstrapSomaHome } from "./home-bootstrap";
import { loadSomaHome } from "../../home/index";
import { createPaths } from "../../core/index";
import { loadActiveVsaForBundle } from "../../vsa/index";
import { loadMemoryIndexForProjection, rebuildOutdatedMemoryIndex } from "../../memory/memory-index";
import { isEnoent } from "../../core/index";
import type { SubstrateId } from "../../core/types";
import type { SomaInstallPlan } from "./types";
import type {
  ProjectionInput,
} from "../../home/types";

const SOMA_BOOTSTRAP_FILES = [
  "profile/assistant.md",
  "profile/principal.md",
  "profile/purpose.md",
  "profile/communication.md",
  "policy/README.md",
  "skills/README.md",
  "projections/README.md",
] as const;

// #88 / DD-2: canonical PAI v5.0.0 memory taxonomy. The per-category list
// + README content live in `memory-readmes.ts` so install planner, soma-home
// bootstrap, and tests share one source of truth. 17 substrate-neutral +
// 2 PAI-bound = 19 categories.
// Projection directories derive from the install-spec registry so a newly
// registered substrate can never be missing from the install plan.
const SOMA_BOOTSTRAP_DIRECTORIES = [
  ...SOMA_MEMORY_CATEGORIES.map((category) => `memory/${category}`),
  ...allInstallSpecs().map((spec) => `projections/${spec.substrate}`),
];

function resolveInstallHomes(substrate: InstallSubstrate, options: SomaInstallOptions): { somaHome: string; substrateHome: string } {
  const homeDir = options.homeDir;
  const defaultHome = defaultSubstrateHome(substrate);
  // The plan shows `~` for the default home; SOMA_HOME is shown as the resolved path the install will use.
  const somaHome = options.somaHome ?? somaHomeFromEnv() ?? `${homeDir ?? "~"}/.soma`;
  const defaultRoot = defaultHome === "." ? (homeDir ?? "~") : `${homeDir ?? "~"}/${defaultHome}`;
  const substrateHome = options.substrateHome ?? defaultRoot;

  return {
    somaHome,
    substrateHome,
  };
}

// soma#73 pre-flight is shared with the codex adapter — see
// `src/core/bun-probe.ts` for the discovery + remediation logic.
import { requireBunInPath } from "../../core/index";

export function planSomaInstall(
  substrate: InstallSubstrate,
  options: SomaInstallOptions = {},
): SomaInstallPlan {
  const spec = installSpecWithHooksFor(substrate);
  const homes = resolveInstallHomes(substrate, options);
  const workspaceFiles = options.workspace === true ? spec.workspaceProjection?.files : undefined;
  const substrateFiles = workspaceFiles ?? [...spec.homeFiles, ...(spec.optionalHomeFiles?.(options) ?? [])];

  return {
    substrate,
    apply: false,
    somaHome: homes.somaHome,
    substrateHome: homes.substrateHome,
    somaDirectories: SOMA_BOOTSTRAP_DIRECTORIES.map((path) => `${homes.somaHome}/${path}`),
    somaFiles: SOMA_BOOTSTRAP_FILES.map((path) => `${homes.somaHome}/${path}`),
    substrateFiles: substrateFiles.map((path) => `${homes.substrateHome}/${path}`),
  };
}

// Deprecated per-substrate planners. Every substrate now dispatches through the
// generic `planSomaInstall`, so a new adapter needs no entry here. Retained only
// for existing callers; use `planSomaInstall(substrate, options)` instead.
export function planSomaForCodexInstall(options: SomaInstallOptions = {}): SomaInstallPlan {
  return planSomaInstall("codex", options);
}

export function planSomaForPiDevInstall(options: SomaInstallOptions = {}): SomaInstallPlan {
  return planSomaInstall("pi-dev", options);
}

export function planSomaForClaudeCodeInstall(options: ClaudeCodeInstallOptions = {}): SomaInstallPlan {
  return planSomaInstall("claude-code", options);
}

export function planSomaForCursorInstall(options: SomaInstallOptions = {}): SomaInstallPlan {
  return planSomaInstall("cursor", options);
}

export function planSomaForGrokInstall(options: SomaInstallOptions = {}): SomaInstallPlan {
  return planSomaInstall("grok", options);
}

export function planSomaForAnthropicCoworkInstall(options: SomaInstallOptions = {}): SomaInstallPlan {
  return planSomaInstall("anthropic-cowork", options);
}

export function planSomaForDshInstall(options: SomaInstallOptions = {}): SomaInstallPlan {
  return planSomaInstall("dsh", options);
}

export function planSomaForAntigravityInstall(options: SomaInstallOptions = {}): SomaInstallPlan {
  return planSomaInstall("antigravity", options);
}

/** @internal Prepare the bundled skill inventory and refresh the install context. */
export async function prepareSomaInstallSkillContext(
  execution: SomaInstallExecution,
  somaHome: Awaited<ReturnType<typeof bootstrapSomaHome>>,
  options: SomaInstallOptions = {},
  somaRepoPath = options.somaRepoPath ?? defaultSomaRepoPath(),
): Promise<{ projectionContext: ProjectionInput; bundledSkillNames: string[] | undefined }> {
  let projectionContext = somaHome.context;
  // Repo-bundled skill dir names — set from installBundledSkillsIntoHome below
  // (non-codeOnly only) and reused to scope the portable-skill loop, avoiding a
  // second `src/skills` scan. Stays undefined under codeOnly (no home copy).
  let bundledSkillNames: string[] | undefined;
  if (options.codeOnly !== true) {
    // soma#329 MIGRATION SHIM (removable once all homes are reprojected past the
    // ISA→VSA rename): prune the renamed-away "ISA" skill from the SOURCE home
    // BEFORE the VSA baseline is (re)written and BEFORE loadSomaHome enumerates
    // skills below. `loadSomaSkills` projects EVERY dir under <somaHome>/skills, so a
    // stale ISA here would re-propagate to every substrate on each install. Cheap +
    // idempotent (a no-op readdir+gate once ISA is gone). Provenance-gated
    // (frontmatter name: ISA + identity marker) — a user "ISA" skill is preserved.
    await execution.run("prune-legacy-vsa-skill", () => pruneLegacyVsaSkill(createPaths(somaHome.somaHome).skills()));
    // Install VSA skill into Soma home (canonical baseline) so other
    // tooling reading <somaHome>/skills/VSA continues to work.
    await execution.run("install-soma-home-vsa-skill", () => installVsaSkillProjection({
      homeDir: options.homeDir,
      somaHome: somaHome.somaHome,
      somaRepoPath,
    }));
    // Copy the repo-bundled skills (src/skills/* except VSA — the-algorithm,
    // Memory) into <somaHome>/skills so they enter the Soma catalog (SKILLS.md)
    // and profile.skills, and therefore project to every substrate through the
    // generic portable-skill loop. VSA is excluded here (its dedicated
    // installer above owns its baseline). Placed before the loadSomaHome reload
    // below so install #1 already lists + projects them. Idempotent + byte-for-
    // byte from the repo source; user-added files under a skill dir survive.
    bundledSkillNames = (await execution.run("install-bundled-skills", () => installBundledSkillsIntoHome({
      homeDir: options.homeDir,
      somaHome: somaHome.somaHome,
      somaRepoPath,
    }))).names;
    // bootstrapSomaHome captured its context snapshot BEFORE the VSA skill
    // baseline above existed, so its skill list is empty on a first install.
    // Re-read the Soma home now that <somaHome>/skills/VSA is on disk: without
    // this, the first install projects a skills.md that reads "No Soma skills
    // were declared." and only the second install converges. Reloading makes
    // the very first projection already list the VSA skill — install #1 is
    // correct and byte-identical to every re-run.
    projectionContext = await execution.run("reload-soma-home-context", () => loadSomaHome(somaHome.somaHome));
  }
  return { projectionContext, bundledSkillNames };
}

/**
 * Install (or reproject) one substrate. Dispatch is through the adapter-owned
 * install spec and its native projection, so a new substrate needs no entry in
 * this module.
 */
export async function installSoma(
  substrate: InstallSubstrate,
  options: SomaInstallOptions = {},
): Promise<SomaInstallResult> {
  const execution = new SomaInstallExecution(substrate);
  const spec = installSpecWithHooksFor(substrate);
  // A public-safe projection targets a workspace, named by `substrateHome` (the
  // CLI's `--workspace` sets it). Over the default home it would replace the
  // principal's own install with the scrubbed one. Checked before any write.
  if (options.publicSafe === true) {
    assertPublicSafeInstallTarget(options.substrateHome, resolve(options.homeDir ?? homedir()), spec);
  }
  // soma#73 pre-flight: every soma substrate hook now runs under Bun
  // (#!/usr/bin/env bun shebang). The adopter rejects loud + early
  // when bun is missing rather than producing a half-broken install
  // that fails at hook fire time. Always probes `which bun` — sage
  // r1 caught a bypass that trusted `process.versions.bun`, which
  // doesn't prove anything about the hook's later spawn environment.
  await execution.run("require-bun", () => {
    requireBunInPath();
  });
  const codeOnly = options.codeOnly === true;
  const workspaceOverlay = options.workspace === true && spec.workspaceProjection !== undefined;
  // Public-safe (plan slice S12) writes only the scrubbed projection: every
  // later step reads or links the private home (startup context, hooks bound
  // to the local runtime, registry skill symlinks).
  const publicSafe = options.publicSafe === true;
  const homeBoundSteps = !workspaceOverlay && !publicSafe;
  const somaHome = await execution.run("bootstrap-soma-home", () => bootstrapSomaHome({
    homeDir: options.homeDir,
    somaHome: options.somaHome,
    includeSkills: !codeOnly,
  }));
  execution.record({ somaHome });
  const somaRepoPath = options.somaRepoPath ?? defaultSomaRepoPath();
  // The runtime source is somaRepoPath unless a test stages a stub (node #914);
  // bundled skills below always read somaRepoPath.
  const runtimeSourceRoot = options.runtimeSourceRoot ?? somaRepoPath;
  // Arc's PATH shim uses the separately activated CLI snapshot for graph writes;
  // stage it for every substrate so a Pi.dev-only install has the same gate.
  // Guarded substrates execute only the immutable artifact, never this editable
  // checkout. Both targets activate one artifact, prepared and verified once (node #929).
  const guarded = isGuardedRuntimeSubstrate(substrate);
  const targets: RuntimeArtifactTarget[] = guarded ? ["cli", substrate] : ["cli"];
  const staged = await execution.run("stage-runtime-artifacts", async () => stageRuntimeArtifacts({
    somaHome: somaHome.somaHome,
    targets,
    source: await prepareRuntimeSource(runtimeSourceRoot),
  }));
  // Results follow `targets`' order.
  const cliRuntime = staged[targets.indexOf("cli")];
  const guardedRuntime = guarded ? staged[targets.indexOf(substrate)] : undefined;
  execution.record({ runtimeArtifact: guardedRuntime ?? cliRuntime });
  const runtimeRepoPath = guardedRuntime?.path ?? somaRepoPath;
  const { projectionContext, bundledSkillNames } = await prepareSomaInstallSkillContext(execution, somaHome, options, somaRepoPath);
  const projectionOptions = {
    homeDir: options.homeDir,
    somaHome: options.somaHome,
    substrateHome: options.substrateHome,
    somaRepoPath: runtimeRepoPath,
    codeOnly,
    workspace: workspaceOverlay,
    publicSafe,
    officialSkills: publicSafe ? await loadOfficialSkillFiles(somaRepoPath) : undefined,
  };
  // Per-substrate skill projection (#37 AC-3). Each substrate gets the
  // versioned VSA skill under its native skills dir, with independent
  // baseline tracking via `skillDestinationDir`. AC-5: drift detection
  // inherits installVsaSkill's local-edits-preserved contract.
  const resolvedHomeDir = resolve(options.homeDir ?? homedir());
  const substrateRoot = resolve(options.substrateHome ?? join(resolvedHomeDir, spec.defaultHome));
  await execution.run("validate-substrate", () => spec.validator?.(substrateRoot));
  if (!codeOnly && !workspaceOverlay) {
    await execution.run("prepare-substrate-vsa-skill", () => spec.vsaSkillProjection.prepare?.(substrateRoot));
    await execution.run("install-substrate-vsa-skill", () => installVsaSkillProjection({
      homeDir: options.homeDir,
      somaHome: somaHome.somaHome,
      somaRepoPath,
      skillDestinationDir: spec.vsaSkillProjection.destinationDir(substrateRoot),
      skillNameOverride: spec.vsaSkillProjection.skillNameOverride,
      projectionSubstrate: substrate,
    }));
  }
  // Populate the projection input with the active VSA so each substrate writes its
  // `active-vsa.md` file (#37 AC-1/AC-2), and with the memory index (M4) so
  // memory-aware substrates project their always-loaded memory file. Both are
  // soft: absent source → the file is simply omitted.
  const contextWithActiveVsa: ProjectionInput = await execution.run("build-projection-input", async () => {
    // An upgrade must not project rows that the current format leaves out; some substrates have no session hook that would.
    await rebuildOutdatedMemoryIndex({ somaHome: somaHome.somaHome });
    const memoryIndexContent = await loadMemoryIndexForProjection({ somaHome: somaHome.somaHome });
    return {
      ...projectionContext,
      activeVsa: (await loadActiveVsaForBundle({ somaHome: somaHome.somaHome })) ?? undefined,
      memory: memoryIndexContent !== undefined ? { indexContent: memoryIndexContent } : undefined,
    // The repo-bundled skills (src/skills/*) copied into the home above scope
    // the portable-skill loop: only these project as invocable dirs, so a
    // 100-skill migrated home projects the bundle, not everything, and never
    // collides with the `--skills` selective symlink flow. Captured from the
    // home-copy step above (undefined under codeOnly — no copy, profile.skills
    // is empty, so this list is inert).
      bundledSkillNames,
    };
  });
  let substrateHome = await execution.run("write-home-projection", () => installSubstrateHomeProjection(substrate, contextWithActiveVsa, projectionOptions));
  execution.record({ substrateHome });
  await execution.run("remove-obsolete-home-files", () => removeObsoleteHomeFiles(spec, substrateHome.rootDir));
  const postProjectionFiles = !homeBoundSteps
    ? []
    : await execution.run("run-post-projection", () => runPostProjectionSteps(spec, {
        homeDir: options.homeDir,
        somaHome: somaHome.somaHome,
        somaRepoPath: projectionOptions.somaRepoPath,
        substrateHome: substrateHome.rootDir,
        options,
      }));
  substrateHome = { ...substrateHome, files: [...substrateHome.files, ...postProjectionFiles] };
  execution.record({ substrateHome });
  const lifecycleSpec = homeBoundSteps ? spec.lifecycleProjection : undefined;
  const lifecycleFiles = lifecycleSpec
    ? await execution.run("install-lifecycle-projection", () => installLifecycleProjection(lifecycleSpec, substrateHome.rootDir, {
        homeDir: options.homeDir,
        somaHome: somaHome.somaHome,
        somaRepoPath: projectionOptions.somaRepoPath,
        substrate,
      }))
    : [];

  const allProjectedFiles = [...substrateHome.files, ...lifecycleFiles];
  substrateHome = { ...substrateHome, files: allProjectedFiles };
  execution.record({ substrateHome });
  await execution.run("reconcile-owned-subtrees", () => reconcileOwnedSubtrees(spec, substrateHome.rootDir, allProjectedFiles, codeOnly));

  // soma#638: link the curated registry into the substrate's loader. This lives
  // in the install layer, not the CLI, because for a `loader` substrate the
  // loader IS discovery — a programmatic install that skipped this produced a
  // home with no discoverable skills at all, since the catalog is gone too.
  //
  // Runs AFTER reconcileOwnedSubtrees on purpose: the reconcile prunes an owned
  // subtree to the projected FILE set, and a symlink is not in that set, so
  // linking first would have the reconcile delete what install just created.
  // (Only relevant if a `loader` substrate ever has its loader inside an owned
  // subtree — ordering keeps that from being a silent trap.)
  // A workspace overlay links only skills the principal named: the registry links
  // carry private skill names and an absolute home path into the repository.
  const selectedSkills = options.skills ?? [];
  const { projectedSkills, unprojectableSkills } = codeOnly || publicSafe || (workspaceOverlay && selectedSkills.length === 0)
    ? { projectedSkills: [], unprojectableSkills: [] }
    : await execution.run("project-registry-skills", () => projectRegistrySkills(spec, {
        substrate,
        substrateRoot,
        somaHome: somaHome.somaHome,
        homeDir: options.homeDir,
        selected: selectedSkills,
      }));
  execution.record({ projectedSkills, unprojectableSkills });

  return execution.result();
}

/**
 * Link the Soma skill registry into one substrate's loader.
 *
 * Only a `loader` substrate takes the whole registry: its own loader is how
 * skills are discovered, so anything missing from it is unreachable. A `catalog`
 * substrate's projected catalog already advertises the registry, so its loader
 * stays opt-in via `--skills`.
 */
async function projectRegistrySkills(
  spec: SubstrateInstallSpec,
  context: {
    substrate: InstallSubstrate;
    substrateRoot: string;
    somaHome: string;
    homeDir?: string;
    selected: string[];
  },
): Promise<{ projectedSkills: InstalledSkill[]; unprojectableSkills: UninstallableSkillReport[] }> {
  const wholeRegistry = context.selected.length === 0;
  if (wholeRegistry && spec.skillsDiscovery !== "loader") {
    return { projectedSkills: [], unprojectableSkills: [] };
  }

  // An explicit selection is taken at face value: the principal named these
  // dirs, so a name that does not resolve should surface as a projection error
  // rather than be silently dropped by a scan that skips what it cannot read.
  const scan = wholeRegistry ? await scanRegistrySkills(context.somaHome) : undefined;
  // The scan already read every SKILL.md to resolve its slot name — pass those
  // through rather than have linkSkill re-derive them, which read the whole
  // registry twice per install.
  const skillDirs: (string | { dir: string; name: string })[] = scan
    ? scan.skills
    : context.selected.map((name) => join(context.somaHome, "skills", name));
  if (skillDirs.length === 0) {
    return { projectedSkills: [], unprojectableSkills: scan?.unprojectable ?? [] };
  }

  const { skills } = await projectSkills({
    skillDirs,
    substrates: [context.substrate],
    homeDir: context.homeDir,
    somaHome: context.somaHome,
    substrateHome: context.substrateRoot,
  });
  return {
    projectedSkills: skills.map((result) => {
      const loader = result.links.find((link) => link.scope === "substrate");
      return {
        skill: result.skill,
        path: loader?.path ?? result.skillDir,
        status: loader?.status ?? "linked",
      };
    }),
    unprojectableSkills: scan?.unprojectable ?? [],
  };
}

// soma#329: prune files this substrate used to manage but no longer writes
// (e.g. a renamed projection like TELOS.md → PURPOSE.md). Without this, a
// substrate that auto-loads its rules dir would keep loading the stale,
// frozen copy alongside the new one on every upgrade.
async function removeObsoleteHomeFiles(spec: SubstrateInstallSpec, substrateRoot: string): Promise<void> {
  for (const relativePath of spec.obsoleteHomeFiles ?? []) {
    const path = resolve(substrateRoot, relativePath);
    const marker = spec.obsoleteHomeFileMarkers?.[relativePath];
    if (marker !== undefined && !(await fileContains(path, marker))) continue;
    await rm(path, { recursive: true, force: true });
  }
}

async function fileContains(path: string, text: string): Promise<boolean> {
  try {
    return (await readFile(path, "utf8")).includes(text);
  } catch (error) {
    if (isEnoent(error)) return false;
    throw error;
  }
}

// Reconcile each Soma-owned subtree to exactly the projected file set, so a
// renamed/recased/removed projection leaves no orphan — identically on
// case-sensitive and case-insensitive filesystems. Runs after ALL projection
// (home + post + lifecycle) so the desired set is complete.
//
// These owned subtrees can be Soma private/protected roots (e.g. memories/soma,
// agent/soma). That is intentional: this runs as part of Soma's OWN authorized
// projection — the same trust level that just WROTE every file here and that the
// pre-existing obsoleteHomeFiles step already deletes under. policy-path-guard
// governs agent-issued destructive Bash commands, not Soma's own install fs ops.
async function reconcileOwnedSubtrees(
  spec: SubstrateInstallSpec,
  substrateRoot: string,
  projectedFiles: readonly string[],
  codeOnly = false,
): Promise<void> {
  // Resolve against substrateRoot (not cwd) so a relative projected path can't
  // silently fall outside an owned subtree and empty its desired set.
  const projectedAbs = new Set(projectedFiles.map((file) => resolve(substrateRoot, file)));
  // The VSA skill is installed by its own edit-preserving installer; where its
  // destination nests under an owned subtree (cursor), exclude it from reconcile.
  // (Named "excluded", not "protected", to avoid the locked protected-root term.)
  const excludedDirs = [resolve(spec.vsaSkillProjection.destinationDir(substrateRoot))];
  // `--code-only` neither writes nor removes a skill projection.
  const isSkippedSkillFile = (path: string): boolean => codeOnly && spec.homeProjection.isSkillProjectionPath(path);
  for (const path of spec.conditionalFiles ?? []) {
    const abs = resolve(substrateRoot, path);
    if (!projectedAbs.has(abs) && !isSkippedSkillFile(path)) await rm(abs, { force: true });
  }
  for (const subtree of spec.ownedSubtrees ?? []) {
    const root = resolve(substrateRoot, subtree);
    const desiredRel = [...projectedAbs]
      .filter((abs) => isUnderOrEqual(abs, root))
      .map((abs) => relative(root, abs));
    // Safety: an empty desired set means projection produced nothing for this
    // owned subtree (a projection bug) — skip rather than prune the whole subtree.
    if (desiredRel.length === 0) continue;
    const excludeRelPrefixes = excludedDirs
      .filter((dir) => isUnderOrEqual(dir, root))
      .map((dir) => relative(root, dir))
      // An "" prefix (protected dir == root) would exclude every file and prune
      // nothing — drop it so reconcile never silently no-ops the whole subtree.
      .filter((prefix) => prefix !== "");
    await reconcileOwnedDir(root, desiredRel, {
      excludeRelPrefixes,
      isExcluded: (_rel, abs) => isSkippedSkillFile(relative(substrateRoot, abs).replaceAll("\\", "/")),
    });
  }
}

async function runPostProjectionSteps(
  spec: SubstrateInstallSpec,
  context: { homeDir?: string; somaHome: string; somaRepoPath: string; substrateHome: string; options?: unknown },
): Promise<string[]> {
  const files: string[] = [];
  for (const step of spec.postProjection ?? []) {
    files.push(...(await step.run(context)));
  }
  return files;
}

async function writeProjectionFile(root: string, relativePath: string, content: string): Promise<string> {
  const path = join(root, relativePath);

  await mkdir(dirname(path), { recursive: true });
  await writeFile(path, `${content.trimEnd()}\n`, "utf8");

  return path;
}

async function installLifecycleProjection(
  lifecycle: LifecycleProjectionSpec,
  substrateHome: string,
  options: { homeDir?: string; somaHome: string; somaRepoPath: string; substrate: SubstrateId },
): Promise<string[]> {
  await runSomaLifecycleAlgorithmUpdated(options);
  const startup = await buildSomaStartupContext(options);
  const files = [await writeProjectionFile(substrateHome, lifecycle.startupContextPath, startup.context)];

  if (lifecycle.somaRepoPathPath) {
    files.push(await writeProjectionFile(substrateHome, lifecycle.somaRepoPathPath, options.somaRepoPath));
  }

  return files;
}

// Deprecated per-substrate installers. Dispatch is generic (`installSoma`), so
// a new adapter needs no entry here; these stay only for existing callers.
export function installSomaForCodex(options: SomaInstallOptions = {}): Promise<SomaInstallResult> {
  return installSoma("codex", options);
}

export function installSomaForPiDev(options: SomaInstallOptions = {}): Promise<SomaInstallResult> {
  return installSoma("pi-dev", options);
}

/**
 * Claude Code substrate installer (#29). Bootstraps Soma home,
 * installs the VSA skill into `~/.claude/skills/VSA/`, and writes the
 * full projection skeleton at `~/.claude/rules/soma/` (auto-discovered
 * by Claude Code, per the soma#64 pivot away from `@`-imports).
 * It also installs Soma-owned lifecycle/writeback hooks and patches
 * `~/.claude/settings.json` idempotently. CLAUDE.md composition remains
 * intentionally out of scope.
 */
export function installSomaForClaudeCode(options: ClaudeCodeInstallOptions = {}): Promise<SomaInstallResult> {
  return installSoma("claude-code", options);
}

export function installSomaForCursor(options: SomaInstallOptions = {}): Promise<SomaInstallResult> {
  return installSoma("cursor", options);
}

/**
 * Install Soma's projection into a Grok home (`~/.grok`).
 *
 * Precondition (Windows): the bun path and the grok home must be expressible
 * as a whitespace-free path, because Grok spawns the hook bare-exec as a
 * space-joined argv (a space would split it into bogus tokens and fail open).
 * Spaced paths (`C:\Program Files\…\bun.exe`, a profile with a space)
 * are accepted when the volume can supply an 8.3 short name (auto-resolved);
 * if 8.3 generation is disabled, install fails loudly rather than emit a
 * silently-broken hook command. `soma export grok` shares this constraint.
 */
export function installSomaForGrok(options: SomaInstallOptions = {}): Promise<SomaInstallResult> {
  return installSoma("grok", options);
}

export function installSomaForAnthropicCowork(options: SomaInstallOptions = {}): Promise<SomaInstallResult> {
  return installSoma("anthropic-cowork", options);
}

export function installSomaForDsh(options: SomaInstallOptions = {}): Promise<SomaInstallResult> {
  return installSoma("dsh", options);
}

export function installSomaForAntigravity(options: SomaInstallOptions = {}): Promise<SomaInstallResult> {
  return installSoma("antigravity", options);
}

export interface ImplementedUninstallOptions { homeDir?: string; somaHome?: string; substrateHome?: string }
export interface ImplementedUninstallResult<S extends InstallSubstrate = InstallSubstrate> {
  substrate: S;
  substrateHome: string;
  removed: string[];
}

export type UninstallClaudeCodeOptions = ImplementedUninstallOptions;
export type UninstallClaudeCodeResult = ImplementedUninstallResult<"claude-code">;
export type UninstallCursorOptions = ImplementedUninstallOptions;
export type UninstallCursorResult = ImplementedUninstallResult<"cursor">;
export type UninstallGrokOptions = ImplementedUninstallOptions;
export type UninstallGrokResult = ImplementedUninstallResult<"grok">;
export type UninstallAntigravityOptions = ImplementedUninstallOptions;
export type UninstallAntigravityResult = ImplementedUninstallResult<"antigravity">;
export type UninstallAnthropicCoworkOptions = ImplementedUninstallOptions;
export type UninstallAnthropicCoworkResult = ImplementedUninstallResult<"anthropic-cowork">;

async function removeExistingTargets(
  targets: readonly string[],
  shouldRemove: (target: string) => boolean | Promise<boolean> = () => true,
): Promise<string[]> {
  const removed: string[] = [];
  for (const target of targets) {
    try {
      await stat(target);
    } catch (error) {
      if (isEnoent(error)) continue;
      throw error;
    }
    if (!(await shouldRemove(target))) continue;
    try {
      await rm(target, { recursive: true, force: true });
      removed.push(target);
    } catch (error) {
      if (isEnoent(error)) continue;
      throw error;
    }
  }
  return removed;
}

async function runImplementedUninstall(
  spec: ImplementedUninstallSpec,
  context: UninstallContext,
): Promise<string[]> {
  const targets = spec.remove.map((target) => resolve(context.substrateHome, target));
  const removed = await removeExistingTargets(targets, async (target) => spec.shouldRemove?.(target, context) ?? true);
  removed.push(...(await spec.postRemove?.(context) ?? []));
  return removed;
}

/**
 * Uninstall Soma's projection from a substrate home, dispatching on the
 * adapter-owned uninstall spec. A reserved spec refuses: its projection stays
 * on disk, so returning an empty `removed` would read as "nothing was ever
 * installed".
 */
export async function uninstallSoma<S extends InstallSubstrate>(
  substrate: S,
  options: ImplementedUninstallOptions = {},
): Promise<ImplementedUninstallResult<S>> {
  const resolvedHomeDir = resolve(options.homeDir ?? homedir());
  const substrateHome = resolve(options.substrateHome ?? join(resolvedHomeDir, defaultSubstrateHome(substrate)));
  const spec = installSpecWithHooksFor(substrate).uninstall;
  if (spec.kind === "reserved") {
    throw new Error(`soma uninstall ${substrate} is not yet implemented. ${spec.reason}`);
  }
  const removed = await runImplementedUninstall(spec, { homeDir: options.homeDir, somaHome: options.somaHome, substrateHome });
  return { substrate, substrateHome, removed };
}

// Deprecated per-substrate uninstallers; dispatch is generic (`uninstallSoma`).
export function uninstallSomaForClaudeCode(
  options: UninstallClaudeCodeOptions = {},
): Promise<UninstallClaudeCodeResult> {
  return uninstallSoma("claude-code", options);
}

export function uninstallSomaForCursor(
  options: UninstallCursorOptions = {},
): Promise<UninstallCursorResult> {
  return uninstallSoma("cursor", options);
}

export function uninstallSomaForGrok(
  options: UninstallGrokOptions = {},
): Promise<UninstallGrokResult> {
  return uninstallSoma("grok", options);
}

export function uninstallSomaForAntigravity(
  options: UninstallAntigravityOptions = {},
): Promise<UninstallAntigravityResult> {
  return uninstallSoma("antigravity", options);
}

export function uninstallSomaForAnthropicCowork(
  options: UninstallAnthropicCoworkOptions = {},
): Promise<UninstallAnthropicCoworkResult> {
  return uninstallSoma("anthropic-cowork", options);
}
