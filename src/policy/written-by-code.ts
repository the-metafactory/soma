/**
 * The files that inline Python, JavaScript or Ruby code writes, where a writing
 * call names the path itself: `open("x", "w")`, or `p = "x"` and `open(p, "w")`.
 * A path that the code only mentions is no target, and one it builds is not known.
 */
import { basename } from "node:path";

const INTERPRETER = /^(?:python[\d.]*|node|bun|deno|ruby)$/u;
const CODE_FLAG = /^(?:-c|-e|-p|-pe|--eval|--print|eval)$/u;

/** Where the interpreter stands. `echo python3 -c '…'` only prints it. */
function interpreterIndex(tokens: readonly string[]): number {
  return /^(?:echo|printf)$/u.test(tokens.at(0) ?? "") ? -1 : tokens.findIndex((token) => INTERPRETER.test(basename(token)));
}

export function runsInterpreter(tokens: readonly string[]): boolean {
  return interpreterIndex(tokens) !== -1;
}

/** The code among the words of a command: `python3 -c '…'`, `bun -e '…'`. */
export function codeArguments(tokens: readonly string[]): string[] {
  const start = interpreterIndex(tokens);
  return start === -1 ? [] : tokens.slice(start).filter((_, index, words) => index > 0 && CODE_FLAG.test(words[index - 1]));
}

const LITERAL = String.raw`[rf]?["'\x60](?<literal>[^"'\x60\n]+)["'\x60]`;
const WRAPPED = String.raw`\s*(?:[\w.]*(?:expanduser|Path)\(\s*){0,2}`;
/** A path given as text or by the name of a variable. */
const PATH = String.raw`${WRAPPED}(?:${LITERAL}|(?<name>\w+))`;

/** An argument up to its comma. It may run over lines and hold calls of its own. */
const ARGUMENT = String.raw`(?:[^,()]|\((?:[^()]|\([^()]*\))*\))*,`;

const ASSIGNMENT = new RegExp(String.raw`\b(?<variable>\w+)\s*=${WRAPPED}${LITERAL}`, "gu");
const KEYWORDS = String.raw`(?:\s*\w+\s*=[^,()]*,)*`;
const WRITING_MODE = String.raw`${KEYWORDS}\s*(?:mode\s*=\s*)?["'][rbt]*[wax+]`;
const WRITING_CALLS = [
  String.raw`\bopen\((?:\s*file\s*=)?${PATH}[\s)]*,${WRITING_MODE}`,
  String.raw`\bopen\(${WRITING_MODE}[^,()]*,${KEYWORDS}\s*file\s*=${PATH}`,
  String.raw`(?<![\w.])${PATH}\)*(?:\.expanduser\(\))?\.(?:(?:write_text|write_bytes|unlink|touch|mkdir|rmdir|rename)\(|open\(${WRITING_MODE})`,
  String.raw`\b(?:writeFile|appendFile|createWriteStream|rm|rmdir|unlink|mkdir|truncate|chmod|rename)(?:Sync)?\(${PATH}`,
  String.raw`\b(?:Bun\.write|File\.write|os\.(?:remove|makedirs|replace|renames)|shutil\.(?:rmtree|move))\(${PATH}`,
  String.raw`\b(?:os\.(?:renames?|replace)|shutil\.(?:copy\w*|move)|(?:copyFile|rename)(?:Sync)?)\(${ARGUMENT}${PATH}`,
].map((source) => new RegExp(source, "gu"));

const PATH_METHODS = String.raw`(?:\.(?:expanduser|resolve|absolute)\(\))*`;
/** A `Path(…)` of Python, closed. Its `replace` moves the file; the one of a string only changes text. */
const PATH_OBJECTS = [LITERAL, String.raw`[\w.]*expanduser\(\s*${LITERAL}\s*\)`].map((path) => String.raw`(?<![\w.])(?:\w+\.)*Path\(\s*${path}\s*\)${PATH_METHODS}`);
const PATH_ASSIGNMENTS = PATH_OBJECTS.map((path) => new RegExp(String.raw`\b(?<variable>\w+)\s*=\s*${path}\s*(?=[;\n#]|$)`, "gu"));
const REPLACE_CALLS = [...PATH_OBJECTS, String.raw`(?<![\w.])(?<name>\w+)${PATH_METHODS}`].map((receiver) => new RegExp(String.raw`${receiver}\.replace\((?=(?:${PATH.replaceAll("?<", "?<to_")})?)`, "gu"));

/** A line that is a comment. The space tells it from a private method in JavaScript, `#save() {`. */
const COMMENT_LINE = /^[ \t]*(?:#|\/\/)[ \t].*$/gmu;

/** The texts each variable is set to, by its name. */
function assignedPaths(code: string, assignments: readonly RegExp[]): Map<string, string[]> {
  const paths = new Map<string, string[]>();
  for (const { groups } of assignments.flatMap((assignment) => [...code.matchAll(assignment)])) {
    if (!groups) continue;
    const known = paths.get(groups.variable);
    if (known) known.push(groups.literal);
    else paths.set(groups.variable, [groups.literal]);
  }
  return paths;
}

interface NamedPath {
  literal?: string;
  name?: string;
}

/** The paths given as text, and those of each variable once. */
function expand(found: readonly NamedPath[], assigned: ReadonlyMap<string, string[]>): string[] {
  const names = new Set(found.flatMap(({ name }) => name ?? []));
  return [...found.flatMap(({ literal }) => literal ?? []), ...[...names].flatMap((name) => assigned.get(name) ?? [])];
}

export function pathsWrittenByCode(text: string): string[] {
  const code = text.replace(COMMENT_LINE, "");
  const assigned = assignedPaths(code, [ASSIGNMENT]);
  const pathObjects = assignedPaths(code, PATH_ASSIGNMENTS);
  const calls = (patterns: readonly RegExp[]): Record<string, string | undefined>[] => patterns.flatMap((pattern) => [...code.matchAll(pattern)]).flatMap(({ groups }) => (groups ? [groups] : []));
  const moves = calls(REPLACE_CALLS).filter(({ literal, name }) => literal !== undefined || pathObjects.has(name ?? ""));
  const destinations = moves.map(({ to_literal, to_name }) => ({ literal: to_literal, name: to_name }));
  return [...expand(calls(WRITING_CALLS), assigned), ...expand(moves, pathObjects), ...expand(destinations, assigned)];
}
