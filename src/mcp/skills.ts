import { readdir, readFile } from "node:fs/promises";
import { join } from "node:path";
import { createPaths, isEnoent } from "../core/index";
import { clip, McpToolError, pageText, resolveScopedFile } from "./scope";

const SKILL_ENTRYPOINT = "SKILL.md";

export interface SkillIndexEntry {
  /** The skill's directory name under `skills/`, the stable selector for `soma_skill_load`. */
  id: string;
  name: string;
  summary: string;
  tokenEstimate: number;
  entrypoint: typeof SKILL_ENTRYPOINT;
}

function isMissingFile(error: unknown): boolean {
  return isEnoent(error) || (typeof error === "object" && error !== null && "code" in error && error.code === "ENOTDIR");
}

/** A frontmatter scalar, including a folded (`>`) or literal (`|`) block. */
function frontmatterValue(content: string, key: string): string | undefined {
  const block = /^---\r?\n([\s\S]*?)\r?\n---/.exec(content)?.[1];
  if (block === undefined) return undefined;
  const lines = block.split(/\r?\n/);
  const index = lines.findIndex((line) => line.startsWith(`${key}:`));
  if (index === -1) return undefined;
  const inline = lines[index].slice(key.length + 1).trim();
  if (!/^[>|][-+]?$/.test(inline)) return inline.replace(/^["']|["']$/g, "");
  const continuation: string[] = [];
  for (const line of lines.slice(index + 1)) {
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
  const skills: SkillIndexEntry[] = [];
  for (const entry of entries) {
    if (entry.name.startsWith(".") || (!entry.isDirectory() && !entry.isSymbolicLink())) continue;
    let content: string;
    try {
      content = await readFile(join(skillsRoot, entry.name, SKILL_ENTRYPOINT), "utf8");
    } catch (error) {
      if (isMissingFile(error)) continue;
      throw error;
    }
    skills.push({
      id: entry.name,
      name: clip(frontmatterValue(content, "name") ?? entry.name, 80),
      summary: clip(frontmatterValue(content, "description") ?? "", 280),
      tokenEstimate: Math.ceil(Buffer.byteLength(content) / 4),
      entrypoint: SKILL_ENTRYPOINT,
    });
  }
  return skills.sort((left, right) => left.id.localeCompare(right.id));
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
  const path = await resolveScopedFile(join(createPaths(somaHome).skills(), skill.id), relativeFile);
  const content = await readFile(path, "utf8");
  if (content.includes("\0")) throw new McpToolError(`Not a text file: ${clip(relativeFile, 200)}`);
  return { skill: skill.id, file: relativeFile, totalChars: content.length, ...pageText(content, start) };
}
