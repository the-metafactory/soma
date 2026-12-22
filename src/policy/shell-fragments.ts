/**
 * The commands a shell runs inside another command: `$( )`, backticks,
 * `<( )`, `>( )` and `( )`. The tokenizer in `runtime-policy.ts` keeps a quoted
 * string as one token, so a command inside `"$( )"` is not a segment there.
 *
 * Only the outermost fragments are returned; the caller reads each fragment the
 * same way. A fragment that never closes runs to the end of the text.
 */
interface ShellFragment {
  /** The commands inside, or undefined for a comment. */
  text: string | undefined;
  /** The span in the source, the delimiters included. */
  start: number;
  end: number;
  /** The span is a word, or part of one, of the command around it; a comment and a heredoc body are not. */
  isWord: boolean;
}

/** Stands for a fragment in the command around it: one word whose value is unknown. */
const FRAGMENT_PLACEHOLDER = "$(…)";

/**
 * `code` is the command without its comments and heredoc bodies. In `outer` one word also stands
 * for each fragment, so what a subshell does, such as a `cd`, is not read as
 * part of the command around it. `before` is the part of `outer` ahead of the
 * fragment.
 */
export function splitShellFragments(source: string): { code: string; outer: string; fragments: { text: string; before: string }[] } {
  let code = "";
  let outer = "";
  let end = 0;
  const fragments: { text: string; before: string }[] = [];
  for (const { text, start, end: next, isWord } of nestedShellFragments(source)) {
    code += source.slice(end, isWord ? next : start);
    outer += source.slice(end, start);
    end = next;
    if (text === undefined) continue;
    fragments.push({ text, before: outer });
    if (isWord) outer += FRAGMENT_PLACEHOLDER;
  }
  return { code: code + source.slice(end), outer: outer + source.slice(end), fragments };
}

/** Words that open a block, whose commands may be skipped or run in a subshell, and the words that close one. */
const BLOCK_OPENERS: readonly string[] = ["{", "if", "while", "until", "for", "select", "case", "coproc"];
const BLOCK_CLOSERS: readonly string[] = ["}", "fi", "done", "esac"];
/** Reserved words that may stand before a command. */
const COMMAND_LEADERS: readonly string[] = ["{", "!", "if", "then", "elif", "else", "while", "until", "do", "time", "coproc"];
const FUNCTION_HEAD = /^[A-Za-z_][\w-]*\(\)\{?$/u;
const CASE_PATTERN = /^\(?[^()]+\)$/u;

/** A segment without the reserved words, function head or `case` pattern before its command. */
export interface CommandWords {
  tokens: string[];
  /** Blocks the segment opens, less the ones it closes. */
  blocks: number;
  /** The segment starts a function body, which runs only when the function is called. */
  definesFunction: boolean;
}

export function skipCommandLeaders(tokens: string[]): CommandWords {
  let index = 0;
  let blocks = 0;
  let definesFunction = false;
  for (;;) {
    const word = tokens.at(index);
    if (word === undefined) break;
    if (BLOCK_OPENERS.includes(word)) blocks += 1;
    if (BLOCK_CLOSERS.includes(word)) blocks -= 1;
    const functionHead = functionHeadLength(tokens, index);
    if (functionHead > 0) definesFunction = true;
    const skipped = functionHead || casePatternLength(tokens, index) || reservedWordLength(tokens, index);
    if (skipped === 0) break;
    index += skipped;
  }
  return { tokens: tokens.slice(index), blocks, definesFunction };
}

function functionHeadLength(tokens: string[], index: number): number {
  if (tokens[index] === "function" || tokens.at(index + 1) === "()") return 2;
  return FUNCTION_HEAD.test(tokens[index]) ? 1 : 0;
}

function casePatternLength(tokens: string[], index: number): number {
  if (tokens[index] === "case" && tokens.at(index + 2) === "in") return 3;
  return CASE_PATTERN.test(tokens[index].replaceAll(FRAGMENT_PLACEHOLDER, "x")) ? 1 : 0;
}

function reservedWordLength(tokens: string[], index: number): number {
  if (tokens[index] === "time" && tokens.at(index + 1) === "-p") return 2;
  return COMMAND_LEADERS.includes(tokens[index]) ? 1 : 0;
}

interface Heredoc {
  delimiter: string;
  stripTabs: boolean;
  /** A quoted delimiter: the shell expands nothing in the body. */
  literal: boolean;
}

const HEREDOC_OPENER = /<<(?<dash>-?)[ \t]*(?:(?<quote>['"])(?<quoted>[^\n]*?)\k<quote>|(?<escape>\\?)(?<word>[^\s;&|<>()'"\\`\d][^\s;&|<>()'"\\`]*))/y;
function nestedShellFragments(source: string): ShellFragment[] {
  const found: ShellFragment[] = [];
  scanCommands(source, 0, source.length, false, found);
  return found;
}

/** The shell drops a backslash and the newline after it, also in the middle of a word or an operator. */
const LINE_CONTINUATION = "\\\n";
const WORD = /(?:\\\n|[^\s;&|()<>])+/y;
const COMMAND_SUBSTITUTION = /\$(?:\\\n)*\(/y;
const PROCESS_SUBSTITUTION = /[<>](?:\\\n)*\(/y;
const ARM_END = /;(?:\\\n)*[;&]/y;
const FUNCTION_PARENTHESES = /\([ \t]*\)/y;

/**
 * Where the reader stands, as far as `case` needs it: the `)` after a pattern
 * closes nothing, and `case` and `esac` are reserved only where a command or a
 * pattern may start.
 */
class CasePosition {
  openCases = 0;
  pattern = false;
  private commandStart = true;
  private awaits: "subject" | "in" | "function name" | undefined;

  word(word: string): void {
    const { awaits, commandStart } = this;
    this.awaits = undefined;
    this.commandStart = false;
    if (awaits === "subject") this.awaits = "in";
    else if (awaits === "function name") this.commandStart = true;
    else if (awaits === "in") {
      this.pattern = word === "in";
      if (this.pattern) this.openCases += 1;
    } else if (word === "esac" && this.openCases > 0 && (commandStart || this.pattern)) {
      this.openCases -= 1;
      this.pattern = false;
    } else if (commandStart && !this.pattern) {
      if (word === "case") this.awaits = "subject";
      else if (word === "function") this.awaits = "function name";
      else this.commandStart = word === "-p" || COMMAND_LEADERS.includes(word);
    }
  }

  /** A reserved word cannot follow a redirect. */
  redirect(): void {
    this.commandStart = false;
  }

  /** After `;`, `&`, `|`, a newline or the `()` of a function. */
  startCommand(): void {
    this.commandStart = true;
  }

  endArm(): void {
    this.pattern = this.openCases > 0;
  }

  endPattern(): void {
    this.pattern = false;
    this.commandStart = true;
  }
}

/** Read shell code up to `end`, or past the `)` that closes it. Returns the next index. */
function scanCommands(source: string, start: number, end: number, closes: boolean, found?: ShellFragment[]): number {
  const heredocs: Heredoc[] = [];
  const position = new CasePosition();
  let index = start;
  let inWord = false;
  while (index < end) {
    if (source.startsWith(LINE_CONTINUATION, index)) {
      index += 2;
      continue;
    }
    const char = source[index];
    const startsWord = !inWord;
    const word = startsWord ? matchAt(WORD, source, index)?.replaceAll(LINE_CONTINUATION, "") : undefined;
    if (word !== undefined && !word.startsWith("#")) position.word(word);
    inWord = !/[\s;&|()<>]/u.test(char);
    const processSubstitution = matchAt(PROCESS_SUBSTITUTION, source, index);
    const afterExpansion = readExpansionAt(source, index, end, false, found);
    if (afterExpansion !== undefined) index = afterExpansion;
    else if (char === "'") index = skipSingleQuotes(source, index, end);
    else if (char === '"') index = scanExpansions(source, index + 1, end, '"', true, found);
    else if (processSubstitution !== undefined) {
      index = readParenthesis(source, index, index + processSubstitution.length - 1, end, found);
      inWord = true;
    } else if (char === "(" && position.pattern) index += 1;
    else if (char === ")" && position.pattern) {
      position.endPattern();
      index += 1;
    } else if (char === "(") {
      const isFunction = matchAt(FUNCTION_PARENTHESES, source, index) !== undefined;
      index = startsWord ? readParenthesis(source, index, index, end, found) : scanCommands(source, index + 1, end, true, found);
      if (isFunction) position.startCommand();
    } else if (char === ")" && closes) return index + 1;
    else if (char === "#" && startsWord) {
      const next = lineEnd(source, index, end);
      found?.push({ text: undefined, start: index, end: next, isWord: false });
      index = next;
      inWord = false;
    } else if (char === "<" || char === ">") {
      position.redirect();
      if (source.startsWith("<<<", index)) index += 3;
      else index = source.startsWith("<<", index) ? readHeredocOpener(source, index, heredocs) : index + 1;
    } else {
      if (matchAt(ARM_END, source, index) !== undefined) position.endArm();
      if (";&|\n".includes(char)) position.startCommand();
      index = char === "\n" ? readHeredocBodies(source, index + 1, end, heredocs.splice(0), found) : index + 1;
    }
  }
  if (closes && position.openCases > 0) throw new Error("A `case` inside a nested command does not end, so the command cannot be judged.");
  return end;
}

function matchAt(pattern: RegExp, source: string, index: number): string | undefined {
  pattern.lastIndex = index;
  return pattern.exec(source)?.[0];
}

/**
 * Read text in which the shell only expands: a double-quoted string, a `${ }`
 * or an unquoted heredoc body. In a `${ }` outside double quotes, single quotes
 * quote; elsewhere they are plain characters.
 */
function scanExpansions(source: string, start: number, end: number, closer: '"' | "}" | undefined, inQuotes: boolean, found?: ShellFragment[]): number {
  let index = start;
  while (index < end) {
    const char = source[index];
    const afterExpansion = readExpansionAt(source, index, end, inQuotes, found);
    if (afterExpansion !== undefined) index = afterExpansion;
    else if (char === closer) return index + 1;
    else if (char === '"' && closer === "}") index = scanExpansions(source, index + 1, end, '"', true, found);
    else if (char === "'" && !inQuotes) index = skipSingleQuotes(source, index, end);
    else index += 1;
  }
  return end;
}

/** The index after an escaped character, a `${ }`, a `$( )` or backticks, or undefined when none starts here. */
function readExpansionAt(source: string, index: number, end: number, inQuotes: boolean, found?: ShellFragment[]): number | undefined {
  if (source[index] === "\\") return index + 2;
  if (source[index] === "`") return readBackticks(source, index, end, found);
  if (source[index] !== "$") return undefined;
  if (source[index + 1] === "{") return scanExpansions(source, index + 2, end, "}", inQuotes, found);
  const opener = matchAt(COMMAND_SUBSTITUTION, source, index);
  return opener === undefined ? undefined : readParenthesis(source, index, index + opener.length - 1, end, found);
}

function readParenthesis(source: string, start: number, open: number, end: number, found?: ShellFragment[]): number {
  const next = scanCommands(source, open + 1, end, true);
  const text = source.slice(open + 1, source[next - 1] === ")" ? next - 1 : next);
  // The `()` of a function definition holds no command.
  if (text.trim() !== "") found?.push({ text, start, end: next, isWord: true });
  return next;
}

function readBackticks(source: string, open: number, end: number, found?: ShellFragment[]): number {
  let close = open + 1;
  while (close < end && source[close] !== "`") close += source[close] === "\\" ? 2 : 1;
  found?.push({ text: source.slice(open + 1, Math.min(close, end)).replace(/\\([$\\`])/gu, "$1"), start: open, end: Math.min(close + 1, end), isWord: true });
  return close + 1;
}

function skipSingleQuotes(source: string, open: number, end: number): number {
  if (source[open - 1] !== "$") {
    const close = source.indexOf("'", open + 1);
    return close === -1 ? end : close + 1;
  }
  let index = open + 1;
  while (index < end && source[index] !== "'") index += source[index] === "\\" ? 2 : 1;
  return index + 1;
}

function lineEnd(source: string, index: number, end: number): number {
  const newline = source.indexOf("\n", index);
  return newline === -1 ? end : Math.min(newline, end);
}

function readHeredocOpener(source: string, index: number, heredocs: Heredoc[]): number {
  HEREDOC_OPENER.lastIndex = index;
  const match = HEREDOC_OPENER.exec(source);
  if (match === null) return index + 2;
  const { dash, quoted, escape, word } = match.groups as Record<string, string | undefined>;
  heredocs.push({ delimiter: quoted ?? word ?? "", stripTabs: dash === "-", literal: quoted !== undefined || escape === "\\" });
  return index + match[0].length;
}

/**
 * Read the bodies of the heredocs a line opened. A body still in the source
 * feeds a command that may run it (`stripDataHeredocBodies` blanks the others),
 * so it is shell code of its own. The shell also runs the substitutions in an
 * unquoted body, whatever quotes stand around them.
 */
function readHeredocBodies(source: string, start: number, end: number, heredocs: readonly Heredoc[], found?: ShellFragment[]): number {
  let index = start;
  for (const heredoc of heredocs) {
    const bodyStart = index;
    let bodyEnd = end;
    while (index < end) {
      const next = lineEnd(source, index, end);
      const line = source.slice(index, next).replace(/\r$/u, "");
      const isLast = (heredoc.stripTabs ? line.replace(/^\t+/u, "") : line) === heredoc.delimiter;
      if (isLast) bodyEnd = index;
      index = Math.min(next + 1, end);
      if (isLast) break;
    }
    if (found === undefined || bodyStart === bodyEnd) continue;
    const expansions: ShellFragment[] = [];
    if (!heredoc.literal) scanExpansions(source, bodyStart, bodyEnd, undefined, true, expansions);
    let text = "";
    let copied = bodyStart;
    for (const expansion of expansions) {
      text += source.slice(copied, expansion.start) + FRAGMENT_PLACEHOLDER;
      copied = expansion.end;
    }
    found.push({ text: text + source.slice(copied, bodyEnd), start: bodyStart, end: bodyEnd, isWord: false });
    found.push(...expansions.map((expansion) => ({ text: expansion.text, start: bodyEnd, end: bodyEnd, isWord: false })));
  }
  return index;
}
