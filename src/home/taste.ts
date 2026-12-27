import { readFile } from "node:fs/promises";
import { join } from "node:path";
import { isEnoent } from "../core/index";
import type { TasteIndex } from "./types";

/**
 * The taste index (`profile/taste/index.md`): what the principal likes and
 * what good looks like, in a few lines that project into every substrate. The detail
 * sits in sibling files the index names, opened when the work touches them.
 *
 * A backticked `taste/<file>` pointer in the index becomes an absolute path
 * into the Soma home, because the projected copy lives in a substrate home
 * where the relative path resolves to nothing. Everything else is verbatim.
 */
export function renderTasteIndex(source: string, tasteDir: string): string {
  return source.replaceAll("`taste/", () => `\`${tasteDir}/`);
}

/**
 * No index means `undefined`: `soma init` creates none, and a home without the
 * folder projects nothing. Any other read error propagates.
 */
export async function readTasteIndex(profileDir: string): Promise<TasteIndex | undefined> {
  const tasteDir = join(profileDir, "taste");
  try {
    return { content: renderTasteIndex(await readFile(join(tasteDir, "index.md"), "utf8"), tasteDir) };
  } catch (error) {
    if (isEnoent(error)) return undefined;
    throw error;
  }
}
