/**
 * The commands a shell runs inside another command: `$( )`, backticks,
 * `<( )`, `>( )` and `( )`. The tokenizer in `runtime-policy.ts` keeps a quoted
 * string as one token, so a command inside `"$( )"` is not a segment there.
 *
 * Only the outermost fragments are returned; the caller reads each fragment the
 * same way. A fragment that never closes runs to the end of the text.
 */
export interface ShellFragment {
  text: string;
  /** Where the fragment starts in the source. */
  offset: number;
}

/** Reserved words that may stand before a command, and the ones after which it runs only sometimes. */
const CONDITIONAL_WORDS: readonly string[] = ["if", "then", "elif", "else", "while", "until", "do"];
const COMMAND_LEADERS = new Set(["{", "!", ...CONDITIONAL_WORDS]);

export function skipCommandLeaders(tokens: string[]): { tokens: string[]; conditional: boolean } {
  let start = 0;
  while (COMMAND_LEADERS.has(tokens[start])) start += 1;
  return { tokens: tokens.slice(start), conditional: tokens.slice(0, start).some((token) => CONDITIONAL_WORDS.includes(token)) };
}

interface Heredoc {
  delimiter: string;
  stripTabs: boolean;
  /** A quoted delimiter: the shell expands nothing in the body. */
  literal: boolean;
}

const HEREDOC_OPENER = /<<(-?)[ \t]*(?:\\([A-Za-z_]\w*)|(['"]?)([A-Za-z_]\w*)\3)/y;
/** What may stand before a `(` that opens a subshell, or a `#` that opens a comment. */
const COMMAND_BREAK = /[\s;&|()]/u;

export function nestedShellFragments(source: string): ShellFragment[] {
  const found: ShellFragment[] = [];
  scanCommands(source, 0, source.length, false, found);
  return found;
}

/** Read shell code up to `end`, or past the `)` that closes it. Returns the next index. */
function scanCommands(source: string, start: number, end: number, closes: boolean, found?: ShellFragment[]): number {
  const heredocs: Heredoc[] = [];
  let index = start;
  while (index < end) {
    const char = source[index];
    const startsWord = index === start || COMMAND_BREAK.test(source[index - 1]);
    if (char === "\\") index += 2;
    else if (char === "'") index = skipSingleQuotes(source, index, end);
    else if (char === '"') index = scanExpansions(source, index + 1, end, true, found);
    else if (isExpansion(source, index)) index = readExpansion(source, index, end, found);
    else if ((char === "<" || char === ">") && source[index + 1] === "(") index = readParenthesis(source, index + 1, end, found);
    else if (char === "(") index = startsWord ? readParenthesis(source, index, end, found) : scanCommands(source, index + 1, end, true, found);
    else if (char === ")" && closes) return index + 1;
    else if (char === "#" && startsWord) index = lineEnd(source, index, end);
    else if (source.startsWith("<<<", index)) index += 3;
    else if (source.startsWith("<<", index)) index = readHeredocOpener(source, index, heredocs);
    else if (char === "\n") index = readHeredocBodies(source, index + 1, end, heredocs.splice(0), found);
    else index += 1;
  }
  return end;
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
  return source[index] === "`" ? readBackticks(source, index, end, found) : readParenthesis(source, index + 1, end, found);
}

function readParenthesis(source: string, open: number, end: number, found?: ShellFragment[]): number {
  const next = scanCommands(source, open + 1, end, true);
  found?.push({ text: source.slice(open + 1, source[next - 1] === ")" ? next - 1 : next), offset: open + 1 });
  return next;
}

function readBackticks(source: string, open: number, end: number, found?: ShellFragment[]): number {
  let close = open + 1;
  while (close < end && source[close] !== "`") close += source[close] === "\\" ? 2 : 1;
  found?.push({ text: source.slice(open + 1, Math.min(close, end)).replace(/\\([$\\`])/gu, "$1"), offset: open + 1 });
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
  const escaped = match.at(2);
  heredocs.push({ delimiter: escaped ?? match[4], stripTabs: match[1] === "-", literal: escaped !== undefined || match[3] !== "" });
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
