import { lstatSync, readlinkSync } from "node:fs";
import { homedir } from "node:os";
import { basename, dirname, isAbsolute, join, parse, relative, resolve, sep } from "node:path";
import { parseDocument } from "yaml";
import { invocationCwd, isEnoent } from "../core";
import { bundledSkillNames, readBundledSkill } from "./bundled-skill-source";
import type { GoalRecord } from "../goal-records";
import type { ProjectionInput, SomaMemoryLayout, SomaSkill, WorkingMethod } from "../home/types";

/**
 * Public-safe projection (plan slice S12): the working method, communication
 * contract, behavioral policy, project VSA and public skills, with no private
 * Identity, Purpose wording or Memory. Cloud, CI and devcontainer sessions get
 * Soma's method without the principal's home.
 *
 * Two halves. {@link scrubProjectionInputForPublicSafe} removes private content
 * from the input before any adapter sees it. {@link assertPublicSafeProjection}
 * scans every byte the adapter then emits against markers taken from the
 * UNSCRUBBED input, so a field the scrubber forgot fails the projection
 * instead of shipping.
 */

/**
 * Stands in for the principal's home directory in public-safe output. A plain
 * absolute path, not `$HOME`: hook commands must stay bare-exec safe, and a
 * neutral path names no account on this machine.
 */
export const PUBLIC_SAFE_HOME = "/home/principal";

/** Stands in for the machine-local Soma home in public-safe output. */
export const PUBLIC_SAFE_SOMA_HOME = `${PUBLIC_SAFE_HOME}/.soma`;

/** Stands in for the Soma checkout or staged runtime in public-safe output. */
export const PUBLIC_SAFE_SOMA_REPO = "/opt/soma";

/** The bun hook commands name in public-safe output: whichever `bun` the session's PATH resolves. */
export const PUBLIC_SAFE_BUN = "bun";

/** Frontmatter `visibility:` value that opts a principal-authored skill in. */
export const PUBLIC_SKILL_VISIBILITY = "public";

const NEUTRAL_ASSISTANT = { name: "soma", displayName: "Soma" } as const;
const NEUTRAL_PRINCIPAL = { name: "principal", preferredName: "Principal" } as const;
const WITHHELD_GOAL_WORDING = "Goal served by the active VSA; its wording stays in the Soma home.";

/** Shortest single-value marker; shorter values collide with ordinary words. */
const MIN_MARKER_LENGTH = 3;
/**
 * Shortest identity name that counts as a marker. A name or preferred name is
 * often two letters (`JC`, `Li`); the whole-token, case-sensitive match keeps
 * it from hitting longer words.
 */
const MIN_NAME_MARKER_LENGTH = 2;
/** Shortest line of a multi-line private body that counts as a marker; shorter lines are headings and list stubs. */
const MIN_LINE_MARKER_LENGTH = 16;

export interface PublicSafeContext {
  /** The resolved Soma home the input was loaded from. */
  somaHome: string;
  /** The principal's home directory; its path is machine-local. */
  homeDir?: string;
  /**
   * The skills shipped in the Soma repository (`src/skills/*`), by directory
   * name, with the repository's files ({@link loadOfficialSkillFiles}).
   * Omitted → no repo-bundled skill is public.
   */
  officialSkills?: OfficialSkillFiles;
}

/** Repo-bundled skill files by skill directory name. */
export type OfficialSkillFiles = ReadonlyMap<string, readonly { path: string; content: string }[]>;

/** Read the repo-bundled skills as text, the source a public-safe projection trusts for them. */
export async function loadOfficialSkillFiles(somaRepoPath?: string): Promise<OfficialSkillFiles> {
  const names = await bundledSkillNames(somaRepoPath);
  const skills = await Promise.all(names.map(async (name) => {
    const files = (await readBundledSkill(name, somaRepoPath)) ?? [];
    return [name, files.map((file) => ({ path: file.path, content: file.content.toString() }))] as const;
  }));
  return new Map(skills);
}

export interface PublicSafeMarker {
  /** Names the compartment, never the value: the refusal must not leak what it caught. */
  label: string;
  value: string;
}

export interface PublicSafeFinding {
  path: string;
  label: string;
}

export class PublicSafeProjectionError extends Error {
  readonly findings: readonly PublicSafeFinding[];

  /** Each finding's `path` is already redacted: a path that itself carried a marker is never printed. */
  constructor(findings: readonly PublicSafeFinding[]) {
    const lines = findings.map((finding) => `- ${finding.path}: ${finding.label}`);
    super(["Public-safe projection refused: private content reached the output.", ...lines].join("\n"));
    this.name = "PublicSafeProjectionError";
    this.findings = findings;
  }
}

// The closing `---` must fill its line: `---notes: x` is a YAML key, not the end of the block.
const FRONTMATTER = /^---\r?\n([\s\S]*?)\r?\n---[ \t]*(?:\r?\n|$)/;

function skillDirName(skill: SomaSkill): string {
  return basename(skill.path);
}

/** A YAML mapping, or `undefined` when the text does not parse cleanly to one. */
function yamlMapping(text: string): Record<string, unknown> | undefined {
  const document = parseDocument(text);
  if (document.errors.length > 0) return undefined;
  const value: unknown = document.toJS();
  return typeof value === "object" && value !== null && !Array.isArray(value) ? (value as Record<string, unknown>) : undefined;
}

/** What a skill's frontmatter says about its visibility; a block that does not parse cleanly says `private`. */
type DeclaredVisibility = "public" | "private" | "undeclared";

function declaredVisibility(skill: SomaSkill): DeclaredVisibility {
  const content = skill.files?.find((file) => file.path === "SKILL.md")?.content;
  if (content === undefined || !/^\uFEFF?---/.test(content)) return "undeclared";
  // An opened frontmatter block that never closes is malformed, not absent.
  const block = FRONTMATTER.exec(content.replace(/^\uFEFF/, ""))?.[1];
  const frontmatter = block === undefined ? undefined : yamlMapping(block);
  if (frontmatter === undefined) return "private";
  if (!("visibility" in frontmatter)) return "undeclared";
  return frontmatter.visibility === PUBLIC_SKILL_VISIBILITY ? "public" : "private";
}

function optional<T>(read: () => T): T | undefined {
  try {
    return read();
  } catch (error) {
    const { code } = error as NodeJS.ErrnoException;
    if (isEnoent(error) || code === "ENOTDIR") return undefined;
    throw error;
  }
}

function isWithin(root: string, path: string): boolean {
  const rel = relative(root, path);
  // `..cache` is a child directory; only a `..` segment leaves the root.
  return rel !== ".." && !rel.startsWith(`..${sep}`) && !isAbsolute(rel);
}

/** More links than this in one path is a loop. */
const MAX_LINK_HOPS = 40;

/** This platform's separators: on POSIX a backslash is an ordinary filename character. */
const SEPARATORS = sep === "/" ? /\/+/ : /[\\/]+/;

/** The components below the path's root (`/` or a drive), without `.`, in reverse order for popping. */
function reversedSegments(path: string): string[] {
  return path.slice(parse(path).root.length).split(SEPARATORS).filter((segment) => segment !== "" && segment !== ".").reverse();
}

/**
 * The path with every symbolic link resolved, walked one component at a time
 * the way the filesystem does: a link is followed before any `..` after it is
 * applied, a dangling link resolves to where it points, and the part of the
 * path that does not exist yet is kept as written.
 */
export function canonicalPath(path: string): string {
  const absolute = isAbsolute(path) ? path : `${invocationCwd()}${sep}${path}`;
  // A stack: the next component is on top.
  const pending = reversedSegments(absolute);
  let current = parse(absolute).root;
  let hops = 0;
  for (let segment = pending.pop(); segment !== undefined; segment = pending.pop()) {
    if (segment === "..") {
      current = dirname(current);
      continue;
    }
    const next = join(current, segment);
    const target = optional(() => (lstatSync(next).isSymbolicLink() ? readlinkSync(next) : undefined));
    if (target === undefined) {
      current = next;
      continue;
    }
    hops += 1;
    if (hops > MAX_LINK_HOPS) throw new Error(`Too many symbolic links resolving ${path}.`);
    // `current` holds no link, so a relative target starts from it as it stands.
    if (isAbsolute(target)) current = parse(target).root;
    pending.push(...reversedSegments(target));
  }
  return current;
}

/**
 * The install-spec fields {@link assertPublicSafeInstallTarget} reads, declared
 * here so this module's closure does not take in install-spec.ts. It needs the
 * full spec, facts and hooks: `optionalHomeFiles` is a hook, so a facts-only
 * spec would leave the optional files out of the fence. `homeProjection`, a
 * hook every full spec carries, is required so a facts-only spec does not fit.
 */
export interface PublicSafeTargetFacts {
  readonly defaultHome: string;
  readonly homeFiles: readonly string[];
  readonly obsoleteHomeFiles?: readonly string[];
  readonly ownedSubtrees?: readonly string[];
  readonly conditionalFiles?: readonly string[];
  skillsLoaderDir(substrateHome: string): string;
  readonly vsaSkillProjection: { destinationDir(substrateHome: string): string };
  readonly homeProjection: object;
  optionalHomeFiles?(options: unknown): readonly string[];
}

/**
 * Install options with every option on: each key reads `true`, so an adapter's
 * `optionalHomeFiles` names every file any install could write, whether it
 * gates a file on `options.x === true` or on `options.x !== false`.
 */
const EVERY_OPTION_ON: unknown = new Proxy({}, { get: () => true });

/** Every path an install writes, removes or reconciles under `substrateHome`, as the spec declares them. */
function declaredInstallPaths(substrateHome: string, spec: PublicSafeTargetFacts): string[] {
  const relativePaths = [
    ...spec.homeFiles,
    ...(spec.optionalHomeFiles?.(EVERY_OPTION_ON) ?? []),
    ...(spec.obsoleteHomeFiles ?? []),
    ...(spec.ownedSubtrees ?? []),
    ...(spec.conditionalFiles ?? []),
  ];
  return [
    ...relativePaths.map((path) => join(substrateHome, path)),
    spec.skillsLoaderDir(substrateHome),
    spec.vsaSkillProjection.destinationDir(substrateHome),
  ];
}

/**
 * Refuse a public-safe install that would write into the principal's home
 * install, however a symbolic link spells the path: the scrubbed projection
 * would overwrite the principal's own.
 *
 * The check resolves the target and every path the spec declares under it, so
 * a link inside the workspace (`<workspace>/.cursor` → `~/.cursor`) is refused
 * like a link at its root. The fence is every path the spec declares under the
 * home install, resolved the same way, so a home path that links elsewhere
 * (`~/.codex/skills` → `/shared/skills`) fences where it lands. A substrate
 * whose home install is a directory of its own also fences that whole
 * directory. One whose home install is the home directory itself (Cursor,
 * `defaultHome: "."`) does not, so any other directory under home, such as
 * `~/work/project`, is a workspace.
 *
 * Containment counts both ways for the declared paths: a workspace directory
 * that is reconciled or pruned must not hold a home path either
 * (`~/.codex/memories/soma` → `<workspace>/memories/soma/old`).
 *
 * Residual: the check runs before the writes, so a link created between the
 * check and a write, or a write to a path the spec does not declare, is not
 * covered.
 */
export function assertPublicSafeInstallTarget(substrateHome: string | undefined, homeDir: string, spec: PublicSafeTargetFacts): void {
  if (substrateHome === undefined) throw publicSafeTargetRefusal();
  const homeInstall = resolve(homeDir, spec.defaultHome);
  const canonicalHomeInstall = canonicalPath(homeInstall);
  const fenced = declaredInstallPaths(homeInstall, spec).map((path) => canonicalPath(path));
  if (canonicalHomeInstall !== canonicalPath(homeDir)) fenced.push(canonicalHomeInstall);
  const target = canonicalPath(substrateHome);
  const declared = declaredInstallPaths(substrateHome, spec).map((path) => canonicalPath(path));
  const overlapsHome = (path: string): boolean => fenced.some((home) => isWithin(home, path) || isWithin(path, home));
  if (target === canonicalHomeInstall || fenced.some((home) => isWithin(home, target)) || declared.some(overlapsHome)) {
    throw publicSafeTargetRefusal();
  }
}

function publicSafeTargetRefusal(): Error {
  return new Error("publicSafe requires a workspace substrateHome: a public-safe projection never replaces the home install.");
}

/**
 * The version of a skill a public-safe projection may carry, or `undefined`.
 *
 * The skill's own `visibility:` decides first: `public` keeps the home copy,
 * any other value, or frontmatter that does not parse, drops it. Without a
 * declaration, only a skill shipped in the Soma repository is kept, and it
 * projects the repository's files, never the home copy, so a principal's
 * edits and overlays stay home.
 *
 * A pack skill that declares nothing is dropped, however official its pack
 * looks: a pack's `arc-manifest.yaml` is written by whoever holds the
 * checkout, so its name and author prove nothing about where the skill was
 * published (#1443). Packs stay out until a provenance record exists that the
 * checkout cannot forge.
 */
export function publicSkillVersion(skill: SomaSkill, context: PublicSafeContext): SomaSkill | undefined {
  const visibility = declaredVisibility(skill);
  if (visibility !== "undeclared") return visibility === "public" ? skill : undefined;
  const official = context.officialSkills?.get(skillDirName(skill));
  return official === undefined ? undefined : { ...skill, files: [...official] };
}

/**
 * A `*.local*` file or a `*-local/` / `*.local/` directory is the principal's
 * own overlay on a shipped skill (`principles.local.md`,
 * `capabilities.local.md`), so it is private even inside a public skill.
 */
function isLocalOverlayFile(path: string): boolean {
  return path.split(/[\\/]/).some((segment, index, segments) =>
    segment.includes(".local") ||(index < segments.length - 1 && segment.endsWith("-local")));
}

/** The machine-local homes: the one the caller names and the process's own. */
function machineHomes(context: PublicSafeContext): string[] {
  const homes = new Set([context.homeDir, homedir()].flatMap((home) => (home === undefined ? [] : [resolve(home)])));
  return [...homes].filter((home) => home !== "/");
}

/** Rewrites this machine's home paths to the public-safe placeholders, longest path first. */
type PathNeutralizer = (text: string) => string;

function pathNeutralizer(context: PublicSafeContext): PathNeutralizer {
  const pairs: [string, string][] = [
    [resolve(context.somaHome), PUBLIC_SAFE_SOMA_HOME],
    ...machineHomes(context).map((home): [string, string] => [home, PUBLIC_SAFE_HOME]),
  ];
  pairs.sort((a, b) => b[0].length - a[0].length);
  return (text) => pairs.reduce((out, [from, to]) => out.replaceAll(from, to), text);
}

function neutralSkill(skill: SomaSkill, neutral: PathNeutralizer): SomaSkill {
  const files = skill.files
    ?.filter((file) => !isLocalOverlayFile(file.path))
    .map((file) => ({ path: file.path, content: neutral(file.content) }));
  return {
    ...skill,
    path: neutral(skill.path),
    description: neutral(skill.description),
    ...(files === undefined ? {} : { files }),
  };
}

function neutralMemoryLayout(): SomaMemoryLayout {
  const root = `${PUBLIC_SAFE_SOMA_HOME}/memory`;
  return {
    root,
    work: `${root}/WORK`,
    knowledge: `${root}/KNOWLEDGE`,
    learning: `${root}/LEARNING`,
    relationship: `${root}/RELATIONSHIP`,
    state: `${root}/STATE`,
  };
}

function servedGoals(input: ProjectionInput): GoalRecord[] {
  const served = input.activeVsa?.frontmatter.serves;
  if (served === undefined) return [];
  return (input.profile.purpose.goals ?? [])
    .filter((goal) => goal.id === served)
    .map((goal) => ({ id: goal.id, status: goal.status, supports: [], wording: WITHHELD_GOAL_WORDING, body: "" }));
}

const TRIGGER_ROW = /^\| `([^`]+)` \|/;

/**
 * Keep the working method's rules, drop Triggers rows of skills the public-safe
 * projection does not carry, and replace this machine's paths in every pointer.
 */
function neutralWorkingMethod(
  workingMethod: WorkingMethod,
  somaHome: string,
  keptSkillDirs: ReadonlySet<string>,
  neutral: PathNeutralizer,
): WorkingMethod {
  const skillsRoot = `${somaHome}/skills/`;
  const lines = workingMethod.content.split("\n").filter((line) => {
    const path = TRIGGER_ROW.exec(line)?.[1];
    if (path?.startsWith(skillsRoot) !== true) return true;
    return keptSkillDirs.has(path.slice(skillsRoot.length).split("/")[0]);
  });
  return { content: neutral(lines.join("\n")) };
}

/**
 * Strip private Identity, Purpose and Memory content from a projection input.
 *
 * Kept: the behavioral policy, the communication contract (verbatim), the working method,
 * the active project VSA, and public skills ({@link publicSkillVersion}). Replaced
 * with neutral values: the assistant and principal identities, the memory
 * layout, and this machine's home paths wherever kept text names them.
 * Removed: missions, principles, commitments, the memory index, and every goal
 * except the one the active VSA serves, which keeps only its ID.
 */
export function scrubProjectionInputForPublicSafe(input: ProjectionInput, context: PublicSafeContext): ProjectionInput {
  const somaHome = resolve(context.somaHome);
  const neutral = pathNeutralizer(context);
  const skills = input.profile.skills
    .flatMap((skill) => publicSkillVersion(skill, context) ?? [])
    .map((skill) => neutralSkill(skill, neutral));
  const keptSkillDirs = new Set(skills.map(skillDirName));
  const { workingMethod, communication } = input.profile;
  const goals = servedGoals(input);

  return {
    profile: {
      assistant: { ...NEUTRAL_ASSISTANT, traits: {} },
      principal: { ...NEUTRAL_PRINCIPAL, profile: {} },
      purpose: { missions: [], principles: [], commitments: [], ...(goals.length === 0 ? {} : { goals }) },
      memory: neutralMemoryLayout(),
      skills,
      // Projected verbatim, as everywhere else; the output guard refuses it if it names private values.
      ...(communication === undefined ? {} : { communication }),
      ...(workingMethod === undefined ? {} : { workingMethod: neutralWorkingMethod(workingMethod, somaHome, keptSkillDirs, neutral) }),
    },
    ...(input.activeVsa === undefined ? {} : { activeVsa: input.activeVsa }),
    ...(input.prompt === undefined ? {} : { prompt: input.prompt }),
    ...(input.behavior === undefined ? {} : { behavior: input.behavior }),
    bundledSkillNames: [...keptSkillDirs],
  };
}

function profileValues(profile: Record<string, unknown> | undefined): string[] {
  return Object.values(profile ?? {}).filter((value): value is string => typeof value === "string");
}

function pushMarkers(markers: PublicSafeMarker[], label: string, values: readonly (string | undefined)[], minLength = MIN_MARKER_LENGTH): void {
  for (const value of values) {
    const trimmed = value?.trim();
    if (trimmed !== undefined && trimmed.length >= minLength) markers.push({ label, value: trimmed });
  }
}

/**
 * Every private value the unscrubbed input carries, labelled by compartment.
 * Neutral defaults (`soma`, `principal`) are excluded: public text names them.
 */
export function publicSafePrivateMarkers(input: ProjectionInput, context: PublicSafeContext): PublicSafeMarker[] {
  const { assistant, principal, purpose } = input.profile;
  const markers: PublicSafeMarker[] = [];
  const neutralNames = new Set<string>([...Object.values(NEUTRAL_ASSISTANT), ...Object.values(NEUTRAL_PRINCIPAL)]);
  const named = (values: readonly (string | undefined)[]) => values.filter((value) => value !== undefined && !neutralNames.has(value));
  const bodyLines = (text: string) => text.split("\n").map((line) => line.replace(/^[\s#>*-]+/, ""));

  pushMarkers(markers, "Soma home path", [resolve(context.somaHome)]);
  pushMarkers(markers, "home directory path", machineHomes(context));
  pushMarkers(markers, "assistant identity", named([assistant.name, assistant.displayName]), MIN_NAME_MARKER_LENGTH);
  pushMarkers(markers, "assistant identity", named([assistant.voiceId]));
  pushMarkers(markers, "principal identity", named([principal.name, principal.preferredName]), MIN_NAME_MARKER_LENGTH);
  pushMarkers(markers, "principal profile", profileValues(principal.profile));
  pushMarkers(markers, "purpose mission", [purpose.mission, ...purpose.missions]);
  pushMarkers(markers, "purpose principle", purpose.principles);
  pushMarkers(markers, "purpose commitment", purpose.commitments);
  pushMarkers(markers, "goal wording", (purpose.goals ?? []).map((goal) => goal.wording));
  pushMarkers(markers, "goal wording", (purpose.goals ?? []).flatMap((goal) => bodyLines(goal.body)), MIN_LINE_MARKER_LENGTH);
  pushMarkers(markers, "memory index", bodyLines(input.memory?.indexContent ?? ""), MIN_LINE_MARKER_LENGTH);
  return markers;
}

const WORD_CHAR = String.raw`[\p{L}\p{N}_]`;
const REDACTED = "<redacted>";

function escapeRegExp(value: string): string {
  return value.replace(/[.*+?^${}()|[\]\\]/g, String.raw`\$&`);
}

/** Every marker in one pattern, so each file is scanned once however many markers there are. */
interface MarkerMatcher {
  pattern: RegExp;
  labelOf: ReadonlyMap<string, string>;
}

/**
 * Whole-token match: `/home/p` must not hit `/home/principal`, and a short name
 * must not hit a longer word that contains it. Punctuation is a boundary, so a
 * name at the end of a sentence still matches. Longest marker first, so a
 * shorter one inside it cannot shadow it.
 */
function markerMatcher(markers: readonly PublicSafeMarker[]): MarkerMatcher | undefined {
  const labelOf = new Map<string, string>();
  for (const marker of markers) if (!labelOf.has(marker.value)) labelOf.set(marker.value, marker.label);
  if (labelOf.size === 0) return undefined;
  const alternatives = [...labelOf.keys()].sort((a, b) => b.length - a.length).map(escapeRegExp).join("|");
  return { pattern: new RegExp(`(?<!${WORD_CHAR})(?:${alternatives})(?!${WORD_CHAR})`, "gu"), labelOf };
}

function addMatchedLabels(matcher: MarkerMatcher, text: string, labels: Set<string>): void {
  for (const match of text.matchAll(matcher.pattern)) labels.add(matcher.labelOf.get(match[0]) ?? "private value");
}

/**
 * Fail closed when any emitted file carries a private marker. Run on the built
 * projection, before anything is written. A path that itself carries a marker
 * is reported redacted, so the refusal never prints what it caught.
 */
export function assertPublicSafeProjection(
  files: readonly { path: string; content: string }[],
  markers: readonly PublicSafeMarker[],
): void {
  const matcher = markerMatcher(markers);
  if (matcher === undefined) return;
  const findings: PublicSafeFinding[] = [];
  for (const file of files) {
    const labels = new Set<string>();
    addMatchedLabels(matcher, file.path, labels);
    addMatchedLabels(matcher, file.content, labels);
    const path = file.path.replace(matcher.pattern, REDACTED);
    for (const label of labels) findings.push({ path, label });
  }
  if (findings.length > 0) throw new PublicSafeProjectionError(findings);
}
