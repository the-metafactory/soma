import { lstat, mkdir, readdir, readFile, readlink, rm, stat, symlink, writeFile } from "node:fs/promises";
import { homedir } from "node:os";
import { basename, dirname, isAbsolute, join, resolve } from "node:path";
import { renderSkills } from "./adapters/shared";
import { isSkillStub, renderSkillStub } from "./adapters/shared/skill-stub";
import { stripProvenance } from "./adapters/shared/provenance";
import { buildSubstrateHomeProjection } from "./home-projection";
import type { InstallSubstrate } from "../policy/types";
import { defaultSomaHome, pathExists } from "../core";
import { installSpecFor } from "./install-spec-registry";
import { writeProjection } from "./projection";
import { extractSkillFrontmatter, SKILL_MD } from "./skill-frontmatter";
import { loadSomaHome } from "../home";
import { VSA_SKILL_NAME } from "./vsa-skill-installer";
import type { SomaHomeProjectionOptions } from "./types";
import type { ProjectionInput } from "../home/types";

/**
 * soma#354 slice 1 — the projection primitive.
 *
 * Materialises an invocable skill directory into one or more substrate skill
 * loaders (e.g. `~/.claude/skills/<Name>`) and refreshes the Soma skill catalog
 * (`rules/soma/SKILLS.md`) so the skill is both loadable AND listed. This is the
 * primitive arc delegates to, so soma is the single projection truth (ADR 0002).
 * Arc calls it through `soma project-skill` (arc `src/lib/soma-projection.ts`).
 *
 * Skills are linked, not copied: `~/.soma/skills/<Name>` (the registry the
 * catalog scans) and each substrate loader point at the source dir, so edits to
 * the source propagate with no re-sync. Reconciliation is scoped to the single
 * `<name>` slot: a differently-named skill is never touched. At that exact name,
 * an existing symlink is replaced unconditionally (a link loses no data), while a
 * real directory — a hand-made copy or a same-named user skill — is preserved
 * unless `force` is set. So a same-named user *symlink* is replaced; only a
 * same-named real *directory* is protected without `force`.
 */

export interface ProjectSkillOptions {
  /** Path to the source skill directory (must contain a SKILL.md). */
  skillDir: string;
  /** Substrates to project into. */
  substrates: InstallSubstrate[];
  homeDir?: string;
  somaHome?: string;
  /** Only valid with a single substrate. */
  substrateHome?: string;
  /**
   * Replace a real (non-symlink) directory occupying the skill's slot. Off by
   * default: a symlink Soma owns is always replaced, but a real dir we did not
   * create (a hand-authored skill, or a same-named user skill) is left intact
   * unless this is set — guarding against silent data loss on name collision.
   */
  force?: boolean;
}

export interface UnprojectSkillOptions {
  /** Source skill dir, or a bare skill name. */
  skill: string;
  substrates: InstallSubstrate[];
  homeDir?: string;
  somaHome?: string;
  substrateHome?: string;
  /** Remove a real (non-symlink) directory at the slot; off by default. */
  force?: boolean;
}

/**
 * `stubbed` is the eager-loader counterpart of `linked` (soma#542): the slot was
 * created, but as a generated frontmatter-only dir rather than a symlink to the
 * body. `replaced`/`unchanged` carry the same meaning for both shapes.
 */
export type SkillLinkStatus =
  | "linked"
  | "stubbed"
  | "unchanged"
  | "replaced"
  | "removed"
  | "absent"
  | "preserved";

export interface SkillLink {
  scope: "registry" | "substrate";
  substrate?: InstallSubstrate;
  path: string;
  target?: string;
  status: SkillLinkStatus;
  /** Stored path replaced only to normalize its casing on a case-insensitive volume. */
  recasedFrom?: string;
}

/** The registry + per-substrate loader symlinks created for one skill (no catalog). */
export interface LinkedSkillResult {
  skill: string;
  skillDir: string;
  links: SkillLink[];
}

export interface SkillProjectionResult extends LinkedSkillResult {
  catalogFiles: { substrate: InstallSubstrate; path: string }[];
  /** Set by unprojectSkill: whether a Soma-created registry symlink was removed. */
  registryRemoved?: boolean;
}

export interface SkillProjectionPlan {
  skill: string;
  skillDir: string;
  links: {
    scope: "registry" | "substrate";
    substrate?: InstallSubstrate;
    path: string;
    target: string;
    /**
     * What apply will actually write at `path` (soma#542). The registry slot is
     * always a symlink; a substrate slot follows its adapter's `skillsLoading`.
     * Carried in the plan so a dry run cannot claim a link where apply writes a
     * stub.
     */
    kind: "symlink" | "stub";
    /** Stored path that apply will replace solely to normalize casing. */
    recasedFrom?: string;
  }[];
  catalogRefresh: InstallSubstrate[];
}

class SkillProjectionError extends Error {}

function resolveSomaHome(options: { homeDir?: string; somaHome?: string }): string {
  // An empty somaHome counts as unset here, as it always has.
  return defaultSomaHome({ homeDir: options.homeDir, somaHome: options.somaHome === "" ? undefined : options.somaHome });
}

function registrySkillsDir(somaHome: string): string {
  return join(somaHome, "skills");
}

/** Per-substrate invocable skill loader root — owned by the adapter spec (soma#356). */
function substrateSkillsRoot(substrate: InstallSubstrate, substrateHome: string): string {
  return installSpecFor(substrate).skillsLoaderDir(substrateHome);
}

/**
 * The filesystem slots a skill occupies: the soma registry entry and one loader
 * entry per substrate. Single source of these paths so plan and apply can never
 * drift on how a loader root or registry slot is computed.
 */
function skillSlots(
  name: string,
  somaHome: string,
  substrates: InstallSubstrate[],
  options: { homeDir?: string; substrateHome?: string },
): { registry: string; substrates: { substrate: InstallSubstrate; path: string }[] } {
  return {
    registry: join(registrySkillsDir(somaHome), name),
    substrates: substrates.map((substrate) => ({
      substrate,
      path: join(substrateSkillsRoot(substrate, resolveSubstrateHome(substrate, options)), name),
    })),
  };
}

function resolveSubstrateHome(
  substrate: InstallSubstrate,
  options: { homeDir?: string; substrateHome?: string },
): string {
  if (options.substrateHome) return resolve(options.substrateHome);
  const homeDir = resolve(options.homeDir ?? homedir());
  return resolve(homeDir, installSpecFor(substrate).defaultHome);
}

function assertSafeSkillName(name: string): void {
  if (name.length === 0 || name.includes("/") || name.includes("\\") || name === "." || name === "..") {
    throw new SkillProjectionError(`Unsafe skill name derived from frontmatter/dir: "${name}".`);
  }
}

/** Skill identity = frontmatter `name`, falling back to the dir basename. */
async function readSkillName(skillDir: string): Promise<string> {
  const skillMdPath = join(skillDir, "SKILL.md");
  let content: string;
  try {
    content = await readFile(skillMdPath, "utf8");
  } catch {
    throw new SkillProjectionError(`No SKILL.md found in skill dir: ${skillDir}`);
  }
  const match = /^name:\s*["']?(.+?)["']?\s*$/m.exec(content);
  const name = (match?.[1] ?? basename(skillDir)).trim();
  assertSafeSkillName(name);
  return name;
}

function assertSingleSubstrateForHome(options: { substrates: InstallSubstrate[]; substrateHome?: string }): void {
  if (options.substrateHome && options.substrates.length > 1) {
    throw new SkillProjectionError("--substrate-home is only valid with a single substrate.");
  }
}

/** @internal Returns the differently-cased stored name for a requested slot, if one exists. */
export function caseFoldedEntryName(entries: readonly string[], requestedName: string): string | undefined {
  const folded = requestedName.toLowerCase();
  return entries.find((entry) => entry !== requestedName && entry.toLowerCase() === folded);
}

/**
 * Return a stale casing only when both spellings address the same filesystem entry.
 * Case-sensitive filesystems can hold case-distinct siblings, which must stay distinct.
 */
/** @internal True only when two spelling lookups reach one directory entry. */
export function isSameFilesystemEntry(
  first: Pick<Awaited<ReturnType<typeof lstat>>, "dev" | "ino">,
  second: Pick<Awaited<ReturnType<typeof lstat>>, "dev" | "ino">,
): boolean {
  return first.dev === second.dev && first.ino === second.ino;
}

async function storedCaseVariant(linkPath: string, entry: Awaited<ReturnType<typeof lstat>>): Promise<string | undefined> {
  const parent = dirname(linkPath);
  const storedName = caseFoldedEntryName(await readdir(parent), basename(linkPath));
  if (storedName === undefined) return undefined;
  const storedPath = join(parent, storedName);
  const storedEntry = await lstat(storedPath);
  return isSameFilesystemEntry(storedEntry, entry) ? storedPath : undefined;
}

async function equalTargetStaleCaseVariant(linkPath: string, targetPath: string): Promise<string | undefined> {
  try {
    const entry = await lstat(linkPath);
    if (!entry.isSymbolicLink()) return undefined;
    const current = await readlink(linkPath);
    if (resolve(dirname(linkPath), current) !== resolve(targetPath)) return undefined;
    return await storedCaseVariant(linkPath, entry);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return undefined;
    throw error;
  }
}

interface SymlinkWriteResult {
  status: "linked" | "unchanged" | "replaced";
  recasedFrom?: string;
}

type StaleCaseVariantFinder = (linkPath: string, targetPath: string) => Promise<string | undefined>;

/** @internal Exported to exercise deterministic replacement without an APFS-only test. */
export async function ensureSymlink(
  linkPath: string,
  targetPath: string,
  force: boolean,
  findStaleCaseVariant: StaleCaseVariantFinder = equalTargetStaleCaseVariant,
): Promise<SymlinkWriteResult> {
  const target = resolve(targetPath);
  await mkdir(dirname(linkPath), { recursive: true });

  let existed = false;
  let recasedFrom: string | undefined;
  try {
    const stat = await lstat(linkPath);
    existed = true;
    if (stat.isSymbolicLink()) {
      const current = await readlink(linkPath);
      if (resolve(dirname(linkPath), current) === target) {
        recasedFrom = await findStaleCaseVariant(linkPath, target);
        if (recasedFrom === undefined) return { status: "unchanged" };
      }
      // Any symlink in the slot is replaced without a provenance check — including
      // a user-created one pointing elsewhere. This is intentional: project-skill
      // owns the `<skillsRoot>/<name>` slot, and replacing a link loses no data
      // (its target dir is untouched). Real directories ARE the data-loss risk and
      // are guarded below by `force`.
    } else if (!force) {
      // A real dir/file we did not create: a hand-authored skill, or a same-named
      // user skill. Refuse to delete it silently — that is the data-loss path.
      throw new SkillProjectionError(
        `Refusing to replace non-symlink path at ${linkPath} (not a Soma-created symlink). ` +
          `Pass force to overwrite it.`,
      );
    }
    // Scoped to this single named path — unrelated skills are never touched.
    await rm(linkPath, { recursive: true, force: true });
  } catch (error) {
    if (error instanceof SkillProjectionError) throw error;
    if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
  }

  await symlink(target, linkPath);
  return { status: existed ? "replaced" : "linked", recasedFrom };
}

/**
 * Materialise a skill into an EAGER substrate's loader slot as a generated
 * frontmatter-only stub instead of a symlink (soma#542).
 *
 * A symlink cannot be a partial view of its target, so an eager loader — one
 * that reads every projected SKILL.md at session start — would pull the whole
 * body into context. The stub carries the frontmatter (so the loader still lists
 * and routes the skill) plus a pointer to the body under the Soma registry.
 *
 * The data-loss guard matches {@link ensureSymlink}, one shape down: a stub IS a
 * real directory, so "not a symlink" can no longer stand in for "not ours".
 * Ownership is decided by the stub marker instead — a dir whose SKILL.md carries
 * it is a previous projection and is replaced; anything else is user data and
 * needs `force`.
 *
 * The pointer names the REGISTRY slot (`~/.soma/skills/<name>/SKILL.md`), not
 * `skillDir`. A skill may be projected from anywhere — an arc pack, a repo
 * checkout — and the substrate's own reader refuses paths outside the Soma home
 * (pi-dev's `soma_context action=source_file` guards on `SOMA_HOME`), so a
 * pointer at the raw source would be unresolvable by the very tool that has to
 * follow it. The registry symlink created in step 1 of `linkSkill` is what makes
 * that path valid.
 */
async function ensureSkillStub(
  stubDir: string,
  skillDir: string,
  registryDir: string,
  substrate: InstallSubstrate,
  force: boolean,
): Promise<"stubbed" | "unchanged" | "replaced"> {
  const bodyPath = join(registryDir, SKILL_MD);
  const frontmatter = extractSkillFrontmatter(await readFile(join(skillDir, SKILL_MD), "utf8"));
  if (frontmatter === undefined) {
    throw new SkillProjectionError(
      `Cannot stub ${skillDir} for ${substrate}: ${SKILL_MD} has no YAML frontmatter to project.`,
    );
  }
  const stub = renderSkillStub({ frontmatter, bodyPath, substrate });
  const stubPath = join(stubDir, SKILL_MD);

  let existed = false;
  try {
    const entry = await lstat(stubDir);
    existed = true;
    // A symlink in the slot is ours to replace, same rule as ensureSymlink — it
    // is what an on-demand projection of this same skill would have left here.
    if (!entry.isSymbolicLink()) {
      const current = await readFile(stubPath, "utf8").catch(() => undefined);
      if (current !== undefined && isSkillStub(current)) {
        // Ours. Byte-identical means the source frontmatter has not moved, so
        // reprojection is a no-op rather than a rewrite.
        if (current === stub) return "unchanged";
      } else if (!force) {
        throw new SkillProjectionError(
          `Refusing to replace non-stub path at ${stubDir} (not a Soma-generated skill stub). ` +
            `Pass force to overwrite it.`,
        );
      }
    }
    await rm(stubDir, { recursive: true, force: true });
  } catch (error) {
    if (error instanceof SkillProjectionError) throw error;
    if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
  }

  await mkdir(stubDir, { recursive: true });
  await writeFile(stubPath, stub, "utf8");
  return existed ? "replaced" : "stubbed";
}

/**
 * Find the catalog file (SKILLS.md) within a substrate bundle without hard-coding
 * its per-substrate path: it is the file whose content equals `renderSkills(input)`.
 * Header-tolerant so it still matches when an adapter wraps the file in a
 * soma#370 provenance header (claude-code does).
 */
function findCatalogFile(
  substrate: InstallSubstrate,
  input: ProjectionInput,
  options: SomaHomeProjectionOptions,
): { path: string; content: string } | undefined {
  const expected = renderSkills(input);
  const bundle = buildSubstrateHomeProjection(substrate, input, options).bundle;
  return bundle.files.find((file) => stripProvenance(file.content) === expected);
}

export async function projectSkill(options: ProjectSkillOptions): Promise<SkillProjectionResult> {
  assertSingleSubstrateForHome(options);
  const somaHome = resolveSomaHome(options);
  const linked = await linkSkill(resolve(options.skillDir), somaHome, options.substrates, options.force ?? false, options);

  // Refresh the catalog once — reload so the registry scan reflects the new skill,
  // then rewrite only the SKILLS.md file.
  const catalogFiles = await refreshSkillCatalogs(somaHome, options.substrates, options);

  return { ...linked, catalogFiles };
}

/**
 * Project multiple skills into the same substrate(s) and refresh the catalog
 * ONCE (soma#358). Used by `install --skills` so an N-skill install pays the
 * catalog-rebuild cost a single time instead of per skill.
 */
export async function projectSkills(options: {
  /** Source dirs to link. Pass {dir, name} when the slot name is already resolved. */
  skillDirs: (string | { dir: string; name: string })[];
  substrates: InstallSubstrate[];
  homeDir?: string;
  somaHome?: string;
  substrateHome?: string;
  force?: boolean;
}): Promise<{ skills: LinkedSkillResult[]; catalogFiles: { substrate: InstallSubstrate; path: string }[] }> {
  assertSingleSubstrateForHome(options);
  const somaHome = resolveSomaHome(options);
  const force = options.force ?? false;

  const skills: LinkedSkillResult[] = [];
  let catalogFiles: { substrate: InstallSubstrate; path: string }[];
  try {
    for (const entry of options.skillDirs) {
      const dir = typeof entry === "string" ? entry : entry.dir;
      const name = typeof entry === "string" ? undefined : entry.name;
      skills.push(await linkSkill(resolve(dir), somaHome, options.substrates, force, options, name));
    }
  } finally {
    // Refresh once, in a finally. linkSkill is all-or-nothing (it rolls back its
    // own partial links on failure), so on a mid-batch failure the registry holds
    // exactly the fully-linked skills — the refresh therefore catalogs only
    // invocable skills, never a registry-only entry, and never strands a stale
    // catalog from the skills that did link.
    catalogFiles = await refreshSkillCatalogs(somaHome, options.substrates, options);
  }
  return { skills, catalogFiles };
}

/**
 * Create the registry + per-substrate loader symlinks for one skill, WITHOUT
 * refreshing the catalog. Callers refresh the catalog once after linking one or
 * many skills (single-skill: projectSkill; batch: projectSkills).
 */
async function linkSkill(
  skillDir: string,
  somaHome: string,
  substrates: InstallSubstrate[],
  force: boolean,
  options: { homeDir?: string; substrateHome?: string },
  // Pre-resolved slot name. scanRegistrySkills already read every SKILL.md to
  // resolve it, so re-deriving here would read the whole registry a second time
  // on every install and reproject.
  resolvedName?: string,
): Promise<LinkedSkillResult> {
  const name = resolvedName ?? (await readSkillName(skillDir));
  const slots = skillSlots(name, somaHome, substrates, options);
  const links: SkillLink[] = [];
  // Paths this call created or replaced — rolled back if a later link fails, so a
  // skill is never left in the registry without all its loader links (which would
  // catalog a non-invocable skill). Skips "unchanged" links we did not alter.
  const created: string[] = [];

  try {
    // 1. Registry symlink in the soma home — the scan source the catalog reads.
    //    Skipped when the source already lives under the registry (authored in place).
    const sourceAlreadyInRegistry = dirname(skillDir) === resolve(registrySkillsDir(somaHome));
    if (!sourceAlreadyInRegistry) {
      const written = await ensureSymlink(slots.registry, skillDir, force);
      if (written.status !== "unchanged") created.push(slots.registry);
      links.push({ scope: "registry", path: slots.registry, target: skillDir, ...written });
    }

    // 2. Loader entry in each substrate. An on-demand loader gets a symlink to
    //    the body; an eager one gets a generated frontmatter-only stub, because
    //    linking there would put every body in context at session start
    //    (soma#542). Rollback below treats both shapes identically — the created
    //    path is removed either way.
    for (const { substrate, path } of slots.substrates) {
      const written =
        installSpecFor(substrate).skillsLoading === "eager"
          ? { status: await ensureSkillStub(path, skillDir, slots.registry, substrate, force) }
          : await ensureSymlink(path, skillDir, force);
      if (written.status !== "unchanged") created.push(path);
      links.push({ scope: "substrate", substrate, path, target: skillDir, ...written });
    }
  } catch (error) {
    // Best-effort rollback of this skill's partial links, then rethrow.
    for (const path of created.reverse()) {
      await rm(path, { recursive: true, force: true }).catch(() => undefined);
    }
    throw error;
  }

  return { skill: name, skillDir, links };
}

/**
 * Reload the soma home (so the registry scan reflects the current skill set) and
 * rewrite each substrate's SKILLS.md catalog in place. Shared by project and
 * unproject — a catalog-format change has a single site to track.
 */
async function refreshSkillCatalogs(
  somaHome: string,
  substrates: InstallSubstrate[],
  options: { homeDir?: string; substrateHome?: string },
): Promise<{ substrate: InstallSubstrate; path: string }[]> {
  const input = await loadSomaHome(somaHome);
  const catalogFiles: { substrate: InstallSubstrate; path: string }[] = [];
  for (const substrate of substrates) {
    // soma#638: a `loader` substrate projects no catalog — its own loader
    // advertises the skills we just linked — so there is nothing to refresh and
    // a missing catalog file is expected, not drift.
    if (installSpecFor(substrate).skillsDiscovery === "loader") continue;
    const substrateHome = resolveSubstrateHome(substrate, options);
    const projectionOptions: SomaHomeProjectionOptions = { homeDir: options.homeDir, somaHome, substrateHome };
    const catalog = findCatalogFile(substrate, input, projectionOptions);
    if (!catalog) {
      // Every adapter emits a file byte-equal to renderSkills(input), so a miss
      // means the projection format drifted — surface it rather than silently
      // skipping the catalog refresh.
      process.stderr.write(`Warning: no SKILLS catalog file found for substrate ${substrate}; catalog not refreshed.\n`);
      continue;
    }
    const written = await writeProjection({ substrate, instructions: "", files: [catalog] }, substrateHome);
    catalogFiles.push({ substrate, path: written.files[0] ?? join(substrateHome, catalog.path) });
  }
  return catalogFiles;
}

export async function planProjectSkill(options: ProjectSkillOptions): Promise<SkillProjectionPlan> {
  assertSingleSubstrateForHome(options);
  const skillDir = resolve(options.skillDir);
  const name = await readSkillName(skillDir);
  const somaHome = resolveSomaHome(options);

  const slots = skillSlots(name, somaHome, options.substrates, options);
  const links: SkillProjectionPlan["links"] = [];
  if (dirname(skillDir) !== resolve(registrySkillsDir(somaHome))) {
    links.push({
      scope: "registry",
      path: slots.registry,
      target: skillDir,
      kind: "symlink",
      recasedFrom: await equalTargetStaleCaseVariant(slots.registry, skillDir),
    });
  }
  for (const { substrate, path } of slots.substrates) {
    // Same branch apply takes in linkSkill, so plan and apply cannot disagree
    // on the shape written into a substrate slot.
    const kind = installSpecFor(substrate).skillsLoading === "eager" ? "stub" : "symlink";
    links.push({
      scope: "substrate",
      substrate,
      path,
      target: skillDir,
      kind,
      recasedFrom: kind === "symlink" ? await equalTargetStaleCaseVariant(path, skillDir) : undefined,
    });
  }

  return { skill: name, skillDir, links, catalogRefresh: [...options.substrates] };
}

/**
 * Resolve an unproject arg to a skill name. Only probe the filesystem when the
 * arg looks path-like — otherwise a bare name like "MyTool" run from a dir that
 * happens to contain a "MyTool/" subdir would be misread as that local dir. Uses
 * `stat` (not `lstat`) so a registry symlink-to-dir resolves to a skill name
 * rather than falling through to a slash-bearing path.
 */
async function resolveSkillArg(arg: string): Promise<{ name: string; skillDir: string }> {
  let name = arg;
  let skillDir = "";
  const looksLikePath = arg.includes("/") || arg.includes("\\") || arg.startsWith(".") || isAbsolute(arg);
  if (looksLikePath) {
    const candidate = resolve(arg);
    try {
      const st = await stat(candidate);
      if (st.isDirectory()) {
        name = await readSkillName(candidate);
        skillDir = candidate;
      }
    } catch {
      // Path-like but absent — fall back to treating it as a bare name.
    }
  }
  assertSafeSkillName(name);
  return { name, skillDir };
}

export async function planUnprojectSkill(options: UnprojectSkillOptions): Promise<SkillProjectionPlan> {
  assertSingleSubstrateForHome(options);
  const somaHome = resolveSomaHome(options);
  const { name, skillDir } = await resolveSkillArg(options.skill);
  const force = options.force ?? false;
  const slots = skillSlots(name, somaHome, options.substrates, options);

  const links: SkillProjectionPlan["links"] = [];
  for (const { substrate, path } of slots.substrates) {
    // `kind` describes the shape occupying the slot, which on unproject is the
    // shape this substrate projects (soma#542).
    const kind = installSpecFor(substrate).skillsLoading === "eager" ? "stub" : "symlink";
    links.push({ scope: "substrate", substrate, path, target: "", kind });
  }
  // List the registry only when it would actually be removed — a symlink Soma
  // owns, or (with --force) a real dir. An authored real dir left intact must
  // not appear as a removal.
  if (await registryWouldBeRemoved(slots.registry, force)) {
    links.push({ scope: "registry", path: slots.registry, target: "", kind: "symlink" });
  }

  return { skill: name, skillDir, links, catalogRefresh: [...options.substrates] };
}

/** True when unproject would remove the registry entry: a symlink, or a real dir under --force. */
async function registryWouldBeRemoved(registryDest: string, force: boolean): Promise<boolean> {
  try {
    const entry = await lstat(registryDest);
    return entry.isSymbolicLink() || force;
  } catch {
    return false;
  }
}

export async function unprojectSkill(options: UnprojectSkillOptions): Promise<SkillProjectionResult> {
  assertSingleSubstrateForHome(options);
  const somaHome = resolveSomaHome(options);
  const { name, skillDir } = await resolveSkillArg(options.skill);

  const force = options.force ?? false;
  const slots = skillSlots(name, somaHome, options.substrates, options);
  const links: SkillLink[] = [];

  // 1. Remove each substrate loader link.
  for (const { substrate, path } of slots.substrates) {
    const status = await removeLink(path, force);
    links.push({ scope: "substrate", substrate, path, status });
  }

  // 2. Remove the registry entry — a symlink Soma created always; a real
  //    authored dir (source of truth) only under --force, else preserved.
  let registryRemoved = false;
  try {
    const entry = await lstat(slots.registry);
    if (entry.isSymbolicLink() || force) {
      await rm(slots.registry, { recursive: true, force: true });
      registryRemoved = true;
      links.push({ scope: "registry", path: slots.registry, status: "removed" });
    } else {
      links.push({ scope: "registry", path: slots.registry, status: "preserved" });
    }
  } catch {
    links.push({ scope: "registry", path: slots.registry, status: "absent" });
  }

  // 3. Refresh the catalog — drops the skill only if the registry no longer has it.
  const catalogFiles = await refreshSkillCatalogs(somaHome, options.substrates, options);

  return { skill: name, skillDir, links, catalogFiles, registryRemoved };
}

async function removeLink(linkPath: string, force: boolean): Promise<"removed" | "absent"> {
  let stat;
  try {
    stat = await lstat(linkPath);
  } catch {
    return "absent";
  }
  if (!stat.isSymbolicLink() && !force) {
    // A real dir. On an eager substrate that is how Soma projects a skill, so
    // check the stub marker before refusing (soma#542) — otherwise unproject
    // would demand --force to remove a directory Soma itself just generated.
    const stub = await readFile(join(linkPath, SKILL_MD), "utf8").catch(() => undefined);
    if (stub === undefined || !isSkillStub(stub)) {
      // A real dir we did not create — don't recurse-delete it.
      throw new SkillProjectionError(
        `Refusing to remove non-symlink path at ${linkPath} (not a Soma-created symlink or stub). Pass force to override.`,
      );
    }
  }
  await rm(linkPath, { recursive: true, force: true });
  return "removed";
}

/** One registry entry the scan could not project, and why. */
export interface UnprojectableRegistrySkill {
  dir: string;
  reason: string;
}

export interface RegistrySkillScan {
  /** Projectable skills, with the loader slot name each will occupy. */
  skills: { dir: string; name: string }[];
  unprojectable: UnprojectableRegistrySkill[];
}

/**
 * soma#638 — every skill in the Soma registry, as a projectable source dir.
 *
 * `~/.soma/skills` is the canonical, curated set: what is in it is what the
 * principal wants a harness to be able to invoke. A substrate whose loader IS
 * its discovery mechanism ({@link SkillsDiscoveryMode} `loader`) therefore has
 * to hold all of it — a skill missing from the loader is not merely unlisted
 * there, it is unreachable, because no catalog exists to name it.
 *
 * Returns the resolved slot NAME beside each dir, because the two differ: the
 * loader slot is named from frontmatter, so a dir `foo` holding `name: Bar`
 * lands at `Bar`. A plan that printed the dir would promise a path the apply
 * does not create.
 *
 * A malformed entry is collected in `unprojectable` rather than thrown, so one
 * bad skill cannot abort the scan — and so the read-only plan, which merely
 * DESCRIBES the registry, cannot fail on account of its contents. Callers
 * surface the list; skipping silently would hide a curated skill that never
 * reaches the harness.
 *
 * VSA is excluded on BOTH keys — dir basename and frontmatter name — because it
 * has a dedicated drift-protected installer (ADR 0002) that owns its loader slot
 * as a real directory. Excluding on the basename alone let a dir called anything
 * with `name: VSA` inside resolve to that slot, where ensureSymlink refuses to
 * replace a non-symlink and the whole install aborts. projectableSkills guards
 * the same case with the same two keys.
 */
export async function scanRegistrySkills(somaHome: string): Promise<RegistrySkillScan> {
  const root = registrySkillsDir(resolve(somaHome));
  let entries;
  try {
    entries = await readdir(root, { withFileTypes: true });
  } catch {
    return { skills: [], unprojectable: [] };
  }
  const candidates = entries.filter(
    // Symlinks count: a registry slot filled by `project-skill` from an external
    // source dir is as canonical as one authored in place.
    (entry) => (entry.isDirectory() || entry.isSymbolicLink()) && entry.name !== VSA_SKILL_NAME,
  );
  type ScanRow =
    | { kind: "skip" }
    | { kind: "skill"; dir: string; name: string }
    | { kind: "unprojectable"; dir: string; reason: string };
  const scanned: ScanRow[] = await Promise.all(
    candidates.map(async (entry): Promise<ScanRow> => {
      const dir = join(root, entry.name);
      if (!(await pathExists(join(dir, SKILL_MD)))) {
        // A real dir without a SKILL.md is simply not a skill (notes, scratch) —
        // reporting it every install would be noise. A registry SYMLINK whose
        // target is gone is different: it was deliberately pointed somewhere, it
        // now resolves to nothing, and staying quiet leaves the principal with a
        // curated entry that never reaches the harness and no signal why.
        if (entry.isSymbolicLink() && !(await pathExists(dir))) {
          return { kind: "unprojectable", dir, reason: "registry symlink points at a missing target" };
        }
        return { kind: "skip" };
      }
      let name: string;
      try {
        name = await readSkillName(dir);
      } catch (error) {
        return { kind: "unprojectable", dir, reason: error instanceof Error ? error.message : String(error) };
      }
      if (name === VSA_SKILL_NAME) return { kind: "skip" };
      return { kind: "skill", dir, name };
    }),
  );
  const skills: { dir: string; name: string }[] = [];
  const unprojectable: UnprojectableRegistrySkill[] = [];
  // Two registry dirs can resolve to ONE loader slot (both declaring the same
  // frontmatter name). Linking both would silently leave whichever lost the race
  // out of the harness entirely — the exact failure the unprojectable list exists
  // to surface — so the first by dir order keeps the slot and the rest are
  // reported rather than quietly overwritten.
  const claimedBy = new Map<string, string>();
  for (const row of [...scanned].sort((a, b) => ("dir" in a ? a.dir : "").localeCompare("dir" in b ? b.dir : ""))) {
    if (row.kind === "unprojectable") {
      unprojectable.push({ dir: row.dir, reason: row.reason });
      continue;
    }
    if (row.kind !== "skill") continue;
    const winner = claimedBy.get(row.name);
    if (winner !== undefined) {
      unprojectable.push({
        dir: row.dir,
        reason: `loader slot "${row.name}" is already claimed by ${basename(winner)}`,
      });
      continue;
    }
    claimedBy.set(row.name, row.dir);
    skills.push({ dir: row.dir, name: row.name });
  }
  skills.sort((a, b) => a.name.localeCompare(b.name));
  unprojectable.sort((a, b) => a.dir.localeCompare(b.dir));
  return { skills, unprojectable };
}

