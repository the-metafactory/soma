/**
 * The commands a shell runs inside another command: `$( )`, backticks,
 * `<( )`, `>( )`, `( )` and heredoc bodies. The tokenizer in
 * `runtime-policy.ts` keeps a quoted string as one token, so a command inside
 * `"$( )"` is not a segment there.
 *
 * Only the outermost ones are returned; the caller reads each the same way. One
 * that never closes runs to the end of the text.
 */
interface ShellSpan {
  /** The span in the source, the delimiters included. */
  start: number;
  end: number;
  /** The commands inside; a comment and a `${name}` have none of their own. */
  commands?: string;
  /** What stands for the span in the command around it. */
  standIn: string;
  /** The commands run in the shell itself, not a subshell, so a `cd` in them moves it: `${ …; }`. */
  inShell?: boolean;
  /** The commands are a heredoc body, which need not be shell code. */
  isBody?: boolean;
  /** A newline or a lone `&` between two commands. */
  separates?: boolean;
  /** The line that ends a heredoc, which is no command. */
  endsBody?: boolean;
}

/** Stands for a nested command in the command around it: one word whose value is unknown. */
export const FRAGMENT_PLACEHOLDER = "$(…)";

export interface ShellFragment {
  text: string;
  before: string;
  inShell: boolean;
  isBody: boolean;
}

/**
 * `code` is the command without its comments and heredoc bodies. In `outer` one
 * word also stands for each fragment, so what a subshell does, such as a `cd`,
 * is not read as part of the command around it. `before` is the part of `outer`
 * ahead of the fragment. `statements` is `code` without the lines that end a
 * heredoc, cut at each newline and each lone `&` that ends a command.
 *
 * With `mustClose`, a quote or bracket that never closes throws: the shell
 * cannot run such a command, or it was read wrongly here.
 */
export function splitShellFragments(source: string, mustClose = false): { code: string; outer: string; fragments: ShellFragment[]; statements: string[] } {
  let code = "";
  const statements: string[] = [];
  let statement = "";
  let outer = "";
  let end = 0;
  const fragments: ShellFragment[] = [];
  const spans: ShellSpan[] = [];
  const read = new ShellReader(source).commands(0, source.length, undefined, spans);
  if (mustClose && read > source.length) throw new Error("A quote or bracket in the command never closes, so the command cannot be judged.");
  for (const { start, end: next, commands, standIn, inShell = false, isBody = false, separates = false, endsBody = false } of spans) {
    const between = source.slice(end, start);
    if (commands !== undefined) fragments.push({ text: commands, before: outer + between, inShell, isBody });
    const written = between + (standIn === FRAGMENT_PLACEHOLDER ? source.slice(start, next) : standIn);
    code += written;
    if (!endsBody) statement += written;
    outer += between + standIn;
    end = next;
    // A line that ends in `|`, `&&` or `||` goes on in the next one.
    if (separates && !/(?:^|[^\\])[|&]$/u.test(statement.slice(0, -1).trimEnd().slice(-2))) {
      statements.push(statement.slice(0, -1));
      statement = "";
    }
  }
  statements.push(statement + source.slice(end));
  return { code: code + source.slice(end), outer: outer + source.slice(end), fragments, statements: statements.filter((text) => text.trim() !== "") };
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

/** `time` is a reserved word with no option but `-p`. With any other it is the program, which `findCommand` knows. */
function reservedWordLength(tokens: string[], index: number): number {
  if (tokens[index] !== "time") return COMMAND_LEADERS.includes(tokens[index]) ? 1 : 0;
  const length = tokens.at(index + 1) === "-p" ? 2 : 1;
  return tokens.at(index + length)?.startsWith("-") ? 0 : length;
}

function isCommandLeader(word: string, previous: string | undefined): boolean {
  return COMMAND_LEADERS.includes(word) || (word === "-p" && previous === "time");
}

interface Heredoc {
  delimiter: string;
  stripTabs: boolean;
  /** A quoted delimiter: the shell expands nothing in the body. */
  literal: boolean;
}

const HEREDOC_OPENER = /<<(?<dash>-?)[ \t]*(?:(?<quote>['"])(?<quoted>[^\n]*?)\k<quote>|(?<escape>\\?)(?<word>[^\s;&|<>()'"\\`\d][^\s;&|<>()'"\\`]*))/y;

/** The shell drops a backslash and the newline after it, also in the middle of a word or an operator. */
const LINE_CONTINUATION = "\\\n";
const WORD = /(?:\\\n|[^\s;&|()<>])+/y;
const COMMAND_SUBSTITUTION = /\$(?:\\\n)*\(/y;
const SHELL_SUBSTITUTION = /\$\{(?:\\\n)*[\s|]/y;
const PROCESS_SUBSTITUTION = /[<>](?:\\\n)*\(/y;
const ARM_END = /;(?:\\\n)*[;&]/y;
/** `&` that does not start `&&` or `&>`. */
const BACKGROUND = /&(?!(?:\\\n)*[&>])/y;
const FUNCTION_PARENTHESES = /\([ \t]*\)/y;

/**
 * Where the reader stands, as far as `case` needs it: the `)` after a pattern
 * closes nothing, and `case` and `esac` are reserved only where a command or a
 * pattern may start. Another reserved word may follow the end of a block
 * (`fi }`).
 */
class CasePosition {
  openCases = 0;
  pattern = false;
  commandStart = true;
  private inTest = false;
  private previous: string | undefined;
  private awaits: "subject" | "in" | "function name" | undefined;

  word(word: string): void {
    const { awaits, commandStart, previous } = this;
    this.previous = word;
    this.awaits = undefined;
    this.commandStart = false;
    if (awaits === "subject") this.awaits = "in";
    else if (awaits === "function name") this.commandStart = true;
    else if (awaits === "in") {
      this.pattern = word === "in";
      if (this.pattern) this.openCases += 1;
    } else if (this.inTest) {
      this.inTest = word !== "]]";
      this.commandStart = !this.inTest;
    } else if (word === "esac" && this.openCases > 0 && (commandStart || this.pattern)) {
      this.openCases -= 1;
      this.pattern = false;
      this.commandStart = true;
    } else if (commandStart && !this.pattern) {
      if (word === "case") this.awaits = "subject";
      else if (word === "function") this.awaits = "function name";
      else if (word === "[[") this.inTest = true;
      else this.commandStart = isCommandLeader(word, previous) || BLOCK_CLOSERS.includes(word);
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

/** What a reader has found, or undefined while it only looks for where something ends. */
type Found = ShellSpan[] | undefined;

interface ExpansionContext {
  /** What ends the text; undefined for a heredoc body. */
  closer: '"' | "}" | undefined;
  /** Double quotes or a heredoc body stand around it. */
  inQuotes: boolean;
  /** Single quotes quote here, rather than being plain characters. */
  singleQuotes: boolean;
}

/**
 * Finds the nested commands of a text. Each reading method takes where to start
 * and where the text ends, and returns the next index,
 * which is past the end when a closer is missing.
 */
class ShellReader {
  /** By the index of a `${` in quotes: whether single quotes quote in it, and where it ends. */
  private readonly braces = new Map<number, { singleQuotes: boolean; next: number }>();

  constructor(private readonly source: string) {}

  /** Read shell code up to `end`, or past the `)` or `}` that closes it. Returns `end + 1` when that or anything in it never closes. */
  commands(start: number, end: number, closer: ")" | "}" | undefined, found: Found): number {
    const { source } = this;
    const heredocs: Heredoc[] = [];
    const position = new CasePosition();
    let index = start;
    let inWord = false;
    let openGroups = 0;
    // The index after the last operator character, so that an `&` there belongs to `&&`, `|&`, `>&`, `<&` or `;&`.
    let operatorEnd = -1;
    while (index < end) {
      if (source.startsWith(LINE_CONTINUATION, index)) {
        if (operatorEnd === index) operatorEnd += 2;
        index += 2;
        continue;
      }
      const char = source[index];
      const startsWord = !inWord;
      if (closer === "}" && startsWord && position.commandStart) {
        if (char === "}" && openGroups === 0) return index + 1;
        if (char === "}") openGroups -= 1;
        if (this.match(WORD, index) === "{") openGroups += 1;
      }
      const word = startsWord ? this.match(WORD, index)?.replaceAll(LINE_CONTINUATION, "") : undefined;
      if (word !== undefined && !word.startsWith("#")) position.word(word);
      inWord = !/[\s;&|()<>]/u.test(char);
      const processSubstitution = this.match(PROCESS_SUBSTITUTION, index);
      const afterExpansion = this.expansion(index, end, false, found);
      if (afterExpansion !== undefined) index = afterExpansion;
      else if (char === "'") index = this.singleQuoted(index, end);
      else if (char === '"') index = this.expansions(index + 1, end, IN_DOUBLE_QUOTES, found);
      else if (processSubstitution !== undefined) {
        index = this.parenthesis(index, index + processSubstitution.length - 1, end, found);
        inWord = true;
      } else if (char === "(" && position.pattern) index += 1;
      else if (char === ")" && position.pattern) {
        position.endPattern();
        index += 1;
      } else if (char === "(") {
        const isFunction = this.match(FUNCTION_PARENTHESES, index) !== undefined;
        index = startsWord ? this.parenthesis(index, index, end, found) : this.commands(index + 1, end, ")", found);
        // A reserved word may follow a subshell: `{ (ls) }`.
        if (isFunction || startsWord) position.startCommand();
      } else if (char === ")" && closer === ")") return index + 1;
      else if (char === "#" && startsWord) {
        const next = this.lineEnd(index, end);
        found?.push({ start: index, end: next, standIn: "" });
        index = next;
        inWord = false;
      } else if (char === "<" || char === ">") {
        position.redirect();
        if (source.startsWith("<<<", index)) index += 3;
        else if (source.startsWith("<<", index)) index = this.heredocOpener(index, heredocs);
        else operatorEnd = index += 1;
      } else {
        if (this.match(ARM_END, index) !== undefined) position.endArm();
        if (";&|\n".includes(char)) position.startCommand();
        const separates = char === "\n" || (operatorEnd !== index && this.match(BACKGROUND, index) !== undefined);
        if (closer === undefined && separates) found?.push({ start: index, end: index + 1, standIn: char, separates });
        if (";&|".includes(char)) operatorEnd = index + 1;
        index = char === "\n" ? this.heredocBodies(index + 1, end, heredocs.splice(0), found) : index + 1;
      }
    }
    if (closer !== undefined && position.openCases > 0) throw new Error("A `case` inside a nested command does not end, so the command cannot be judged.");
    return closer === undefined && index <= end ? end : end + 1;
  }

  /** Read text in which the shell only expands. Returns `end + 1` when its closer is missing. */
  private expansions(start: number, end: number, context: ExpansionContext, found: Found): number {
    const { closer, inQuotes, singleQuotes } = context;
    let index = start;
    while (index < end) {
      const char = this.source[index];
      const afterExpansion = this.expansion(index, end, inQuotes, found);
      if (afterExpansion !== undefined) index = afterExpansion;
      else if (char === closer) return index + 1;
      else if (char === '"' && closer === "}") index = this.expansions(index + 1, end, IN_DOUBLE_QUOTES, found);
      else if (char === "'" && singleQuotes) index = this.singleQuoted(index, end);
      else index += 1;
    }
    return closer === undefined ? end : end + 1;
  }

  /** The index after an escaped character, a `${ }`, a `$( )` or backticks, or undefined when none starts here. */
  private expansion(index: number, end: number, inQuotes: boolean, found: Found): number | undefined {
    const { source } = this;
    if (source[index] === "\\") return Math.min(index + 2, end);
    if (source[index] === "`") return this.backticks(index, end, found);
    if (source[index] !== "$") return undefined;
    const inShell = this.match(SHELL_SUBSTITUTION, index);
    if (inShell !== undefined) return this.shellSubstitution(index, index + inShell.length, end, found);
    if (source[index + 1] === "{") return this.parameter(index, end, inQuotes, found);
    const opener = this.match(COMMAND_SUBSTITUTION, index);
    return opener === undefined ? undefined : this.parenthesis(index, index + opener.length - 1, end, found);
  }

  /** Read a `${ }`. One with quotes or separators in it stands in the outer command without them, so they pair with nothing there. */
  private parameter(start: number, end: number, inQuotes: boolean, found: Found): number {
    const quoted = inQuotes ? this.quotedBraces(start, end) : undefined;
    if (quoted !== undefined && found === undefined) return quoted.next;
    const nested: Found = found && [];
    const next = this.expansions(start + 2, end, { closer: "}", inQuotes, singleQuotes: quoted?.singleQuotes ?? true }, nested);
    if (found === undefined || nested === undefined) return next;
    const last = Math.min(next, end);
    const standIn = replaceSpans(this.source, start, last, nested).replace(/["'\\\s;&|<>()]/gu, "");
    if (standIn.length < last - start || nested.length > 0) found.push({ start, end: last, standIn }, ...withoutPlace(nested, last));
    return next;
  }

  /**
   * In a `${ }` inside double quotes, single quotes quote in bash and are plain
   * characters in zsh. A reading in which the `${ }` never closes is one that
   * shell cannot run.
   */
  private quotedBraces(start: number, end: number): { singleQuotes: boolean; next: number } {
    const known = this.braces.get(start);
    if (known !== undefined) return known;
    const [plain, quoting] = [false, true].map((singleQuotes) => this.expansions(start + 2, end, { closer: "}", inQuotes: true, singleQuotes }, undefined));
    if (plain !== quoting && plain <= end && quoting <= end) {
      throw new Error("bash and zsh read a single quote inside \"${ }\" differently, so the command cannot be judged. Write it without the single quote.");
    }
    const reading = plain > end && quoting <= end ? { singleQuotes: true, next: quoting } : { singleQuotes: false, next: plain };
    this.braces.set(start, reading);
    return reading;
  }

  private parenthesis(start: number, open: number, end: number, found: Found): number {
    const next = this.commands(open + 1, end, ")", undefined);
    const commands = this.source.slice(open + 1, Math.min(next - 1, end));
    // The `()` of a function definition holds no command.
    if (commands.trim() !== "") found?.push({ start, end: Math.min(next, end), commands, standIn: FRAGMENT_PLACEHOLDER });
    return next;
  }

  /** Read a `${ …; }` or `${| …; }`, whose commands bash 5.3 runs in the shell itself. */
  private shellSubstitution(start: number, body: number, end: number, found: Found): number {
    const next = this.commands(body, end, "}", undefined);
    const commands = this.source.slice(body, Math.min(next - 1, end));
    found?.push({ start, end: Math.min(next, end), commands, standIn: FRAGMENT_PLACEHOLDER, inShell: true });
    return next;
  }

  private backticks(open: number, end: number, found: Found): number {
    const { source } = this;
    let close = open + 1;
    while (close < end && source[close] !== "`") close += source[close] === "\\" ? 2 : 1;
    const commands = source.slice(open + 1, Math.min(close, end)).replace(/\\([$\\`])/gu, "$1");
    found?.push({ start: open, end: Math.min(close + 1, end), commands, standIn: FRAGMENT_PLACEHOLDER });
    return Math.min(close, end) + 1;
  }

  private singleQuoted(open: number, end: number): number {
    const { source } = this;
    if (source[open - 1] !== "$") {
      const close = source.indexOf("'", open + 1);
      return close === -1 || close >= end ? end + 1 : close + 1;
    }
    let index = open + 1;
    while (index < end && source[index] !== "'") index += source[index] === "\\" ? 2 : 1;
    return Math.min(index, end) + 1;
  }

  private heredocOpener(index: number, heredocs: Heredoc[]): number {
    HEREDOC_OPENER.lastIndex = index;
    const match = HEREDOC_OPENER.exec(this.source);
    if (match === null) return index + 2;
    const { dash, quoted, escape, word } = match.groups as Record<string, string | undefined>;
    heredocs.push({ delimiter: quoted ?? word ?? "", stripTabs: dash === "-", literal: quoted !== undefined || escape === "\\" });
    return index + match[0].length;
  }

  /**
   * Read the bodies of the heredocs a line opened. A body still in the source
   * feeds a command that may run it (`stripDataHeredocBodies` blanks the
   * others), so it is shell code of its own. The shell also runs the
   * substitutions in an unquoted body, whatever quotes stand around them.
   */
  private heredocBodies(start: number, end: number, heredocs: readonly Heredoc[], found: Found): number {
    let index = start;
    for (const heredoc of heredocs) {
      const bodyStart = index;
      const { bodyEnd, next } = this.heredocEnd(bodyStart, end, heredoc);
      index = next;
      if (found === undefined) continue;
      if (bodyStart !== bodyEnd) {
        const nested: ShellSpan[] = [];
        if (!heredoc.literal) this.expansions(bodyStart, bodyEnd, IN_HEREDOC, nested);
        found.push({ start: bodyStart, end: bodyEnd, commands: replaceSpans(this.source, bodyStart, bodyEnd, nested), standIn: "", isBody: true }, ...withoutPlace(nested, bodyEnd));
      }
      if (next > bodyEnd) found.push({ start: bodyEnd, end: next, standIn: this.source.slice(bodyEnd, next), endsBody: true });
    }
    return index;
  }

  private heredocEnd(start: number, end: number, { delimiter, stripTabs }: Heredoc): { bodyEnd: number; next: number } {
    let index = start;
    while (index < end) {
      const lineEnd = this.lineEnd(index, end);
      const line = this.source.slice(index, lineEnd).replace(/\r$/u, "");
      const next = Math.min(lineEnd + 1, end);
      if ((stripTabs ? line.replace(/^\t+/u, "") : line) === delimiter) return { bodyEnd: index, next };
      index = next;
    }
    return { bodyEnd: end, next: end };
  }

  private lineEnd(index: number, end: number): number {
    const newline = this.source.indexOf("\n", index);
    return newline === -1 ? end : Math.min(newline, end);
  }

  private match(pattern: RegExp, index: number): string | undefined {
    pattern.lastIndex = index;
    return pattern.exec(this.source)?.[0];
  }
}

const IN_DOUBLE_QUOTES: ExpansionContext = { closer: '"', inQuotes: true, singleQuotes: false };
const IN_HEREDOC: ExpansionContext = { closer: undefined, inQuotes: true, singleQuotes: false };

/** The text from `start` to `end` with each span's stand-in in its place. */
function replaceSpans(source: string, start: number, end: number, spans: readonly ShellSpan[]): string {
  let text = "";
  let copied = start;
  for (const span of spans) {
    text += source.slice(copied, span.start) + span.standIn;
    copied = span.end;
  }
  return text + source.slice(copied, end);
}

/** The commands of spans whose text is already replaced, at the index after it. */
function withoutPlace(spans: readonly ShellSpan[], index: number): ShellSpan[] {
  return spans.filter(({ commands }) => commands !== undefined).map(({ commands, inShell }) => ({ start: index, end: index, commands, standIn: "", inShell }));
}
