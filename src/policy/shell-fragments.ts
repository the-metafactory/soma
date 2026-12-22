/**
 * The commands a shell runs inside another command: `$( )`, backticks,
 * `<( )`, `>( )` and `( )`. The tokenizer in `runtime-policy.ts` keeps a quoted
 * string as one token, so a command inside `"$( )"` is not a segment there.
 *
 * Only the outermost fragments are returned; the caller reads each fragment the
 * same way. A fragment that never closes runs to the end of the text.
 */
interface ShellFragment {
  text: string;
  /** The span in the source, the delimiters included. */
  start: number;
  end: number;
}

/** Stands for a fragment in the command around it: one word whose value is unknown. */
const FRAGMENT_PLACEHOLDER = "$(…)";

/**
 * The command with each fragment replaced by one word, and the fragments, each
 * with the replaced text that comes before it. What a subshell does, such as a
 * `cd`, is then not read as part of the command around it.
 */
export function splitShellFragments(source: string): { outer: string; fragments: { text: string; before: string }[] } {
  let outer = "";
  let end = 0;
  const fragments = nestedShellFragments(source).map((fragment) => {
    outer += source.slice(end, fragment.start);
    const before = outer;
    outer += FRAGMENT_PLACEHOLDER;
    end = fragment.end;
    return { text: fragment.text, before };
  });
  return { outer: outer + source.slice(end), fragments };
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
    const functionHead = word === "function" || tokens.at(index + 1) === "()" ? 2 : FUNCTION_HEAD.test(word) ? 1 : 0;
    if (functionHead > 0) definesFunction = true;
    const casePattern = word === "case" && tokens[index + 2] === "in" ? 3 : CASE_PATTERN.test(word.replaceAll(FRAGMENT_PLACEHOLDER, "x")) ? 1 : 0;
    const skipped = functionHead || casePattern || (word === "time" && tokens.at(index + 1) === "-p" ? 2 : COMMAND_LEADERS.includes(word) ? 1 : 0);
    if (skipped === 0) break;
    index += skipped;
  }
  return { tokens: tokens.slice(index), blocks, definesFunction };
}

interface Heredoc {
  delimiter: string;
  stripTabs: boolean;
  /** A quoted delimiter: the shell expands nothing in the body. */
  literal: boolean;
}

const HEREDOC_OPENER = /<<(?<dash>-?)[ \t]*(?:(?<quote>['"])(?<quoted>[^\n]*?)\k<quote>|(?<escape>\\?)(?<word>[^\s;&|<>()'"\\`\d][^\s;&|<>()'"\\`]*))/y;
/** What may stand before a `(` that opens a subshell, or a `#` that opens a comment. */
const COMMAND_BREAK = /[\s;&|()]/u;

function nestedShellFragments(source: string): ShellFragment[] {
  const found: ShellFragment[] = [];
  scanCommands(source, 0, source.length, false, found);
  return found;
}

const WORD = /[^\s;&|()<>]+/y;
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
  while (index < end) {
    const char = source[index];
    const startsWord = index === start || COMMAND_BREAK.test(source[index - 1]);
    const word = startsWord ? matchAt(WORD, source, index) : undefined;
    if (word !== undefined && !word.startsWith("#")) position.word(word);
    if (char === "\\") index += 2;
    else if (char === "'") index = skipSingleQuotes(source, index, end);
    else if (char === '"') index = scanExpansions(source, index + 1, end, true, found);
    else if (isExpansion(source, index)) index = readExpansion(source, index, end, found);
    else if ((char === "<" || char === ">") && source[index + 1] === "(") index = readParenthesis(source, index, index + 1, end, found);
    else if (char === "(" && position.pattern) index += 1;
    else if (char === ")" && position.pattern) {
      position.endPattern();
      index += 1;
    } else if (char === "(") {
      const isFunction = matchAt(FUNCTION_PARENTHESES, source, index) !== undefined;
      index = startsWord ? readParenthesis(source, index, index, end, found) : scanCommands(source, index + 1, end, true, found);
      if (isFunction) position.startCommand();
    } else if (char === ")" && closes) return index + 1;
    else if (char === "#" && startsWord) index = lineEnd(source, index, end);
    else if (source.startsWith("<<<", index)) index += 3;
    else if (source.startsWith("<<", index)) index = readHeredocOpener(source, index, heredocs);
    else {
      if (source.startsWith(";;", index) || source.startsWith(";&", index)) position.endArm();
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

/** Read text in which the shell only expands: a double-quoted string or an unquoted heredoc body. */
function scanExpansions(source: string, start: number, end: number, quoteCloses: boolean, found?: ShellFragment[]): number {
  let index = start;
  while (index < end) {
    if (source[index] === "\\") index += 2;
    else if (source[index] === '"' && quoteCloses) return index + 1;
    else if (isExpansion(source, index)) index = readExpansion(source, index, end, found);
    else index += 1;
  }
  return end;
}

function isExpansion(source: string, index: number): boolean {
  return source[index] === "`" || source.startsWith("$(", index);
}

function readExpansion(source: string, index: number, end: number, found?: ShellFragment[]): number {
  return source[index] === "`" ? readBackticks(source, index, end, found) : readParenthesis(source, index, index + 1, end, found);
}

function readParenthesis(source: string, start: number, open: number, end: number, found?: ShellFragment[]): number {
  const next = scanCommands(source, open + 1, end, true);
  const text = source.slice(open + 1, source[next - 1] === ")" ? next - 1 : next);
  // The `()` of a function definition holds no command.
  if (text.trim() !== "") found?.push({ text, start, end: next });
  return next;
}

function readBackticks(source: string, open: number, end: number, found?: ShellFragment[]): number {
  let close = open + 1;
  while (close < end && source[close] !== "`") close += source[close] === "\\" ? 2 : 1;
  found?.push({ text: source.slice(open + 1, Math.min(close, end)).replace(/\\([$\\`])/gu, "$1"), start: open, end: Math.min(close + 1, end) });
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
 * Skip the bodies of the heredocs a line opened. A literal body still in the
 * source feeds a command that may run it (`stripDataHeredocBodies` blanks the
 * others), so it is read as shell code of its own.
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
    if (found === undefined) continue;
    if (heredoc.literal) scanCommands(source, bodyStart, bodyEnd, false, found);
    else scanExpansions(source, bodyStart, bodyEnd, false, found);
  }
  return index;
}
