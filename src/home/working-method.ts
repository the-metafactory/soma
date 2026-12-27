import { readdir, readFile } from "node:fs/promises";
import { join } from "node:path";
import type { SkillRoute, WorkingMethod } from "./types";

/**
 * The working method: the Algorithm's principles index, the playbook cards and
 * the skill triggers, projected as an always-loaded rules file so they bind in
 * every mode, not only inside an Algorithm run.
 *
 * This is pstack's poteto-mode shape: one line per entry is always in context,
 * and a principle, card or skill file is read only when its condition fires.
 * Each section names its folder once and lists bare names, because this file
 * loads in every session and a full path per row was most of its size.
 *
 * Source is the installed skills in the Soma home, not the bundled copy: the
 * folders must be ones a substrate can read. The principles come from the
 * index table in the-algorithm skill; the cards from the table in the SKILL.md
 * of the `playbooks` skill, which the soma-pstack pack installs, so a home
 * without the pack has no Playbooks section. The prose around both tables
 * stays in the skills.
 *
 * Triggers is poteto-mode's "Remaining triggers" list. A skill declares a
 * `route:` line in its frontmatter; a skill kept out of the skill catalog
 * (`disable-model-invocation`) is reached only this way. Only installed skills
 * that declare one are listed, so a pack ships its own rows. The routes stay
 * structured here: the public-safe filter drops private ones before
 * `workingMethodFile` renders the section.
 */

export const WORKING_METHOD_HEADING = "# Working Method";

export const PLAYBOOKS_SKILL = "playbooks";

/** An index's text, the file it came from and the directory that holds its entries. */
export interface SkillIndex {
  readonly source: string;
  readonly path: string;
  readonly entriesDir: string;
}

const FRONTMATTER = /^---\n([\s\S]*?)\n---/;
/** An index table row: a file below `references/`, then the condition that calls for it. */
const INDEX_ROW = /^\| `(references(?:\/[\w-]+)*)\/([\w-]+)\.md` \| (.+?) \|$/;
/** A table's separator line, then its body: every line up to the first blank one. */
const TABLE_BODY = /^(?=[^\n]*\|)(?=[^\n]*-)[ \t:|-]+\r?\n((?:[^\n]*\S[^\n]*\n?)*)/gm;
const ROUTE_KEY = /^route:\s*(.+?)\s*$/m;

/** The `route:` value of a SKILL.md frontmatter block, unquoted; `undefined` when absent. */
export function skillRoute(content: string): string | undefined {
  const block = FRONTMATTER.exec(content)?.[1];
  const value = block === undefined ? undefined : ROUTE_KEY.exec(block)?.[1];
  return value?.replace(/^"(.*)"$/, "$1");
}

/** One line per entry, and a pointer to the index when a table row is not an entry of `entriesDir`. */
function entries({ source, path, entriesDir }: SkillIndex): string[] {
  const folder = entriesDir.replaceAll("\\", "/");
  const tableRows = [...source.matchAll(TABLE_BODY)].flatMap(([, body]) => body.split(/\r?\n/).filter((line) => line !== ""));
  const rows = tableRows.flatMap((line) => {
    const match = INDEX_ROW.exec(line);
    return match !== null && folder.endsWith(`/${match[1]}`) ? [`- ${match[2]}: ${match[3]}`] : [];
  });
  const complete = rows.length > 0 && rows.length === tableRows.length;
  return complete ? rows : [...rows, `The full list is in \`${path}\`.`];
}

function principlesSection(index: SkillIndex): string[] {
  return [
    "",
    "## Principles",
    "",
    `When a condition below holds, read \`${index.entriesDir}/<name>.md\` before you apply it. Name only principles whose file you read this session, each next to the decision it changed. How they combine, and local additions: \`${index.path}\`.`,
    "",
    ...entries(index),
  ];
}

function playbooksSection(index: SkillIndex): string[] {
  return [
    "",
    "## Playbooks",
    "",
    `Before work that matches a card, read \`${index.entriesDir}/<name>.md\`: the card states what the work must satisfy. Its guards bind in every mode; report a guard you cannot meet, never skip it. Switch cards when the task changes shape. A one-line answer needs no card.`,
    "",
    ...entries(index),
  ];
}

export function renderWorkingMethod(
  sources: { principles?: SkillIndex; playbooks?: SkillIndex },
): string {
  const { principles, playbooks } = sources;
  return [
    WORKING_METHOD_HEADING,
    ...(principles === undefined ? [] : principlesSection(principles)),
    ...(playbooks === undefined ? [] : playbooksSection(playbooks)),
  ].join("\n");
}

/** ENOTDIR covers `<file>/SKILL.md` for a stray file in the skills directory. */
async function readOptional(path: string): Promise<string | undefined> {
  try {
    return await readFile(path, "utf8");
  } catch (error) {
    const { code } = error as NodeJS.ErrnoException;
    if (code === "ENOENT" || code === "ENOTDIR") return undefined;
    throw error;
  }
}

async function readIndex(path: string, entriesDir: string): Promise<SkillIndex | undefined> {
  const source = await readOptional(path);
  return source === undefined ? undefined : { source, path, entriesDir };
}

/** Every skill under `skillsDir` whose SKILL.md declares a `route:`, sorted by directory name. */
export async function readSkillRoutes(skillsDir: string): Promise<SkillRoute[]> {
  let names: string[];
  try {
    names = await readdir(skillsDir);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return [];
    throw error;
  }
  const routes = await Promise.all(names.sort().map(async (name) => {
    const content = await readOptional(join(skillsDir, name, "SKILL.md"));
    const route = content === undefined ? undefined : skillRoute(content);
    return route === undefined ? undefined : { name, route };
  }));
  return routes.filter((entry): entry is SkillRoute => entry !== undefined);
}

/**
 * Absent indexes → `undefined`: a home with neither the-algorithm nor the
 * playbooks skill installed projects no working method rather than one with
 * dead pointers. Any other read error propagates.
 */
export async function readWorkingMethod(referencesDir: string, skillsDir?: string): Promise<WorkingMethod | undefined> {
  const playbooksDir = skillsDir === undefined ? undefined : join(skillsDir, PLAYBOOKS_SKILL);
  const [principles, playbooks, routes] = await Promise.all([
    readIndex(join(referencesDir, "principles.md"), join(referencesDir, "principles")),
    playbooksDir === undefined ? undefined : readIndex(join(playbooksDir, "SKILL.md"), join(playbooksDir, "references")),
    skillsDir === undefined ? [] : readSkillRoutes(skillsDir),
  ]);
  if (principles === undefined && playbooks === undefined) return undefined;
  return {
    content: renderWorkingMethod({ principles, playbooks }),
    ...(skillsDir === undefined ? {} : { triggers: { skillsDir, routes } }),
  };
}
