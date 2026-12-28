/**
 * The files that inline Python, JavaScript or Ruby code writes, where a writing
 * call names the path itself: `open("x", "w")`, or `p = "x"` and `open(p, "w")`.
 * A path that the code only mentions is no target, and one it builds is not known.
 */
import { basename } from "node:path";

const INTERPRETER = /^(?:python[\d.]*|node|bun|deno|ruby)$/u;
const CODE_FLAG = /^(?:-c|-e|-p|-pe|--eval|--print|eval)$/u;

export function runsInterpreter(tokens: readonly string[]): boolean {
  return tokens.some((token) => INTERPRETER.test(basename(token)));
}

/** The code among the words of a command: `python3 -c '…'`, `bun -e '…'`. */
export function codeArguments(tokens: readonly string[]): string[] {
  const start = tokens.findIndex((token) => INTERPRETER.test(basename(token)));
  return start === -1 ? [] : tokens.slice(start).filter((_, index, words) => index > 0 && CODE_FLAG.test(words[index - 1]));
}

const LITERAL = String.raw`[rf]?["'\x60](?<literal>[^"'\x60\n]+)["'\x60]`;
const WRAPPED = String.raw`\s*(?:[\w.]*(?:expanduser|Path)\(\s*){0,2}`;
/** A path given as text or by the name of a variable. */
const PATH = String.raw`${WRAPPED}(?:${LITERAL}|(?<name>\w+))`;

/** An argument up to its comma. It may run over lines and hold calls of its own. */
const ARGUMENT = String.raw`(?:[^,()]|\((?:[^()]|\([^()]*\))*\))*,`;

const ASSIGNMENT = new RegExp(String.raw`(?<variable>\w+)\s*=${WRAPPED}${LITERAL}`, "gu");
const WRITING_MODE = String.raw`\s*(?:mode\s*=\s*)?["'][rbt]*[wax+]`;
const WRITING_CALLS = [
  String.raw`\bopen\(${PATH}[\s)]*,${WRITING_MODE}`,
  String.raw`(?<![\w.])${PATH}\)*(?:\.expanduser\(\))?\.(?:(?:write_text|write_bytes|unlink|touch|mkdir|rmdir)\(|open\(${WRITING_MODE})`,
  String.raw`\b(?:writeFile|appendFile|createWriteStream|rm|rmdir|unlink|mkdir|truncate|chmod|rename)(?:Sync)?\(${PATH}`,
  String.raw`\b(?:Bun\.write|File\.write|os\.(?:remove|makedirs|replace)|shutil\.(?:rmtree|move))\(${PATH}`,
  String.raw`\b(?:os\.(?:rename|replace)|shutil\.(?:copy\w*|move)|(?:copyFile|rename)(?:Sync)?)\(${ARGUMENT}${PATH}`,
].map((source) => new RegExp(source, "gu"));

/** A line that is a comment. The space tells it from a private method in JavaScript, `#save() {`. */
const COMMENT_LINE = /^[ \t]*(?:#|\/\/)[ \t].*$/gmu;

export function pathsWrittenByCode(text: string): string[] {
  const code = text.replace(COMMENT_LINE, "");
  const assignments = [...code.matchAll(ASSIGNMENT)];
  return WRITING_CALLS.flatMap((call) => [...code.matchAll(call)]).flatMap(({ groups }) =>
    [groups, ...assignments.filter((assignment) => assignment.groups?.variable === groups?.name).map((assignment) => assignment.groups)].flatMap((found) => found?.literal ?? []));
}
