import { realpathSync } from "node:fs";
import { homedir } from "node:os";
import { basename, resolve } from "node:path";
import { isEnoent } from "../core";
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

/** Name prefix of the official Soma pack repositories (`soma-pstack`); their skills are public by construction. */
export const OFFICIAL_SKILL_PREFIX = "soma-";

/** Frontmatter `visibility:` value that opts a principal-authored skill in. */
export const PUBLIC_SKILL_VISIBILITY = "public";

const NEUTRAL_ASSISTANT = { name: "soma", displayName: "Soma" } as const;
const NEUTRAL_PRINCIPAL = { name: "principal", preferredName: "Principal" } as const;
const WITHHELD_GOAL_WORDING = "Goal served by the active VSA; its wording stays in the Soma home.";

/** Shortest single-value marker; shorter values collide with ordinary words. */
const MIN_MARKER_LENGTH = 3;
/** Shortest line of a multi-line private body that counts as a marker; shorter lines are headings and list stubs. */
const MIN_LINE_MARKER_LENGTH = 16;

export interface PublicSafeContext {
  /** The resolved Soma home the input was loaded from. */
  somaHome: string;
  /** The principal's home directory; its path is machine-local. */
  homeDir?: string;
  /**
   * Skill directory names shipped with the Soma repository (`src/skills/*`).
   * Defaults to `input.bundledSkillNames`.
   */
  officialSkillNames?: readonly string[];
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

const FRONTMATTER = /^---\r?\n([\s\S]*?)\r?\n---/;
const VISIBILITY_KEY = /^visibility:\s*["']?([^"'\s]+)["']?\s*$/m;

function skillDirName(skill: SomaSkill): string {
  return basename(skill.path);
}

function skillVisibility(skill: SomaSkill): string | undefined {
  const content = skill.files?.find((file) => file.path === "SKILL.md")?.content;
  const block = content === undefined ? undefined : FRONTMATTER.exec(content)?.[1];
  return block === undefined ? undefined : VISIBILITY_KEY.exec(block)?.[1];
}

/** A skill directory inside a checkout of an official `soma-*` pack: `<…>/soma-<pack>/skills/<skill>`. */
const OFFICIAL_PACK_SKILL = new RegExp(String.raw`[\\/]${OFFICIAL_SKILL_PREFIX}[^\\/]+[\\/]skills[\\/][^\\/]+$`);

/** Where a skill directory really lives; pack skills reach the Soma home as symlinks. */
export function realSkillPath(path: string): string | undefined {
  try {
    return realpathSync(path);
  } catch (error) {
    if (isEnoent(error)) return undefined;
    throw error;
  }
}

/**
 * A skill is public when its own frontmatter says `visibility: public`, or,
 * when it declares no visibility, when its provenance is official: a skill
 * shipped in the Soma repository, or a directory that resolves into a `soma-*`
 * pack checkout. An explicit `visibility:` other than `public` always wins, and
 * a directory name alone proves nothing.
 */
export function isPublicSkill(
  skill: SomaSkill,
  officialSkillNames: readonly string[] = [],
  resolveSkillPath: (path: string) => string | undefined = realSkillPath,
): boolean {
  const visibility = skillVisibility(skill);
  if (visibility !== undefined) return visibility === PUBLIC_SKILL_VISIBILITY;
  if (officialSkillNames.includes(skillDirName(skill))) return true;
  const real = resolveSkillPath(skill.path);
  return real !== undefined && OFFICIAL_PACK_SKILL.test(real);
}

/**
 * A `*.local*` file or a `*-local/` / `*.local/` directory is the principal's
 * own overlay on a shipped skill (`principles.local.md`,
 * `capabilities.local.md`), so it is private even inside a public skill.
 */
function isLocalOverlayFile(path: string): boolean {
  return path.split(/[\\/]/).some((segment, index, segments) =>
    /\.local(\.|$)/.test(segment) || (index < segments.length - 1 && segment.endsWith("-local")));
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
 * the active project VSA, and public skills ({@link isPublicSkill}). Replaced
 * with neutral values: the assistant and principal identities, the memory
 * layout, and this machine's home paths wherever kept text names them.
 * Removed: missions, principles, commitments, the memory index, and every goal
 * except the one the active VSA serves, which keeps only its ID.
 */
export function scrubProjectionInputForPublicSafe(input: ProjectionInput, context: PublicSafeContext): ProjectionInput {
  const somaHome = resolve(context.somaHome);
  const neutral = pathNeutralizer(context);
  const official = context.officialSkillNames ?? input.bundledSkillNames ?? [];
  const skills = input.profile.skills
    .filter((skill) => isPublicSkill(skill, official))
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
  pushMarkers(markers, "assistant identity", named([assistant.name, assistant.displayName, assistant.voiceId]));
  pushMarkers(markers, "principal identity", named([principal.name, principal.preferredName]));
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

function matchedLabels(matcher: MarkerMatcher, text: string): string[] {
  return [...text.matchAll(matcher.pattern)].map((match) => matcher.labelOf.get(match[0]) ?? "private value");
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
    const labels = new Set([...matchedLabels(matcher, file.path), ...matchedLabels(matcher, file.content)]);
    const path = file.path.replace(matcher.pattern, REDACTED);
    for (const label of labels) findings.push({ path, label });
  }
  if (findings.length > 0) throw new PublicSafeProjectionError(findings);
}
