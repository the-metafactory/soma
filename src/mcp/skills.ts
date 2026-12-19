import { readdir, type FileHandle } from "node:fs/promises";
import { join } from "node:path";
import { createPaths, isEnoent, runBoundedConcurrent } from "../core/index";
import { clip, McpToolError, openScopedFile, readScopedTextPage } from "./scope";

const SKILL_ENTRYPOINT = "SKILL.md";
/**
 * Discovery reads only this much of each SKILL.md, never the body. Frontmatter
 * longer than this still yields every field that starts inside the prefix.
 */
const FRONTMATTER_READ_BYTES = 8_192;

export interface SkillIndexEntry {
  /** The skill's directory name under `skills/`, the stable selector for `soma_skill_load`. */
  id: string;
  name: string;
  summary: string;
  tokenEstimate: number;
  entrypoint: typeof SKILL_ENTRYPOINT;
}

/** The start of a SKILL.md; `complete` when the read reached the end of the file. */
interface SkillHead {
  text: string;
  size: number;
  complete: boolean;
}

/**
 * A frontmatter scalar, including a folded (`>`) or literal (`|`) block. A
 * whole file with no closing `---` has no frontmatter; a truncated head may
 * close past the prefix, so its fields count.
 */
function frontmatterValue(head: SkillHead, key: string): string | undefined {
  const all = head.text.split(/\r?\n/);
  if (all[0] !== "---") return undefined;
  const close = all.indexOf("---", 1);
  if (close === -1 && head.complete) return undefined;
  const lines = all.slice(1, close === -1 ? undefined : close);
  const index = lines.findIndex((line) => line.startsWith(`${key}:`));
  if (index === -1) return undefined;
  const inline = lines[index].slice(key.length + 1).trim();
  if (!/^[>|][-+]?$/.test(inline)) return inline.replace(/^["']|["']$/g, "");
  const continuation: string[] = [];
  for (const line of lines.slice(index + 1)) {
    if (line.trim() === "") continue;
    if (!/^\s/.test(line)) break;
    continuation.push(line.trim());
  }
  return continuation.join(" ").trim();
}

/** The skill registry: frontmatter of each `skills/<id>/SKILL.md`, never a body. */
export async function readSkillIndex(somaHome: string): Promise<SkillIndexEntry[]> {
  const skillsRoot = createPaths(somaHome).skills();
  let entries;
  try {
    entries = await readdir(skillsRoot, { withFileTypes: true });
  } catch (error) {
    if (isEnoent(error)) return [];
    throw error;
  }
  const candidates = entries.filter((entry) => !entry.name.startsWith(".") && (entry.isDirectory() || entry.isSymbolicLink()));
  const heads = await runBoundedConcurrent(candidates, (entry) => readSkillHead(join(skillsRoot, entry.name)), 8);
  const skills: SkillIndexEntry[] = [];
  candidates.forEach((entry, index) => {
    const head = heads[index];
    if (head === undefined) return;
    skills.push({
      id: entry.name,
      name: clip(frontmatterValue(head, "name") ?? entry.name, 80),
      summary: clip(frontmatterValue(head, "description") ?? "", 280),
      tokenEstimate: Math.ceil(head.size / 4),
      entrypoint: SKILL_ENTRYPOINT,
    });
  });
  return skills.sort((left, right) => left.id.localeCompare(right.id));
}

/** The frontmatter-bearing head of a skill's SKILL.md and its size; undefined when the skill has no in-scope entrypoint. */
async function readSkillHead(skillDir: string): Promise<SkillHead | undefined> {
  let handle: FileHandle;
  try {
    handle = await openScopedFile(skillDir, SKILL_ENTRYPOINT);
  } catch (error) {
    if (error instanceof McpToolError) return undefined;
    throw error;
  }
  try {
    const buffer = Buffer.alloc(FRONTMATTER_READ_BYTES);
    const { bytesRead } = await handle.read(buffer, 0, buffer.length, 0);
    const size = (await handle.stat()).size;
    return { text: buffer.subarray(0, bytesRead).toString("utf8"), size, complete: bytesRead >= size };
  } finally {
    await handle.close();
  }
}

function routeTerms(text: string): Set<string> {
  return new Set(text.toLowerCase().split(/[^\p{L}\p{N}]+/u).filter((term) => term.length >= 3));
}

/** Rank skills for a task by shared terms: a name match counts three, a summary match one. */
export function routeSkills(skills: readonly SkillIndexEntry[], task: string): (SkillIndexEntry & { score: number })[] {
  const terms = routeTerms(task);
  return skills
    .map((skill) => {
      const nameTerms = routeTerms(`${skill.id} ${skill.name}`);
      const summaryTerms = routeTerms(skill.summary);
      let score = 0;
      for (const term of terms) score += (nameTerms.has(term) ? 3 : 0) + (summaryTerms.has(term) ? 1 : 0);
      return { ...skill, score };
    })
    .filter((skill) => skill.score > 0)
    .sort((left, right) => right.score - left.score || left.id.localeCompare(right.id));
}

export async function loadSkillFile(
  somaHome: string,
  selector: string,
  file: string | undefined,
  start: number,
): Promise<{ skill: string; file: string; totalChars: number; text: string; nextCursor?: string }> {
  const skills = await readSkillIndex(somaHome);
  const skill = skills.find((candidate) => candidate.id === selector) ?? skills.find((candidate) => candidate.name === selector);
  if (skill === undefined) throw new McpToolError(`Unknown skill: ${clip(selector, 80)}`);
  const relativeFile = file ?? SKILL_ENTRYPOINT;
  const page = await readScopedTextPage(join(createPaths(somaHome).skills(), skill.id), relativeFile, () => true, start);
  return { skill: skill.id, file: relativeFile, ...page };
}
