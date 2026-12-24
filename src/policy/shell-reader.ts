/** Reads the text of a shell command: its words, commands, heredocs and the commands nested in it. What a command may do is judged by the checks that call this. */
import { findCommandStart, RTK_SHELL_SUBCOMMAND } from "./command-runners";
import { FRAGMENT_PLACEHOLDER, skipCommandLeaders, splitShellFragments, type ShellFragment } from "./shell-fragments";

function cleanShellToken(token: string): string {
  // Bounded token cleanup for policy signals, not full shell syntax. This may
  // simplify process-substitution tokens; docs keep that outside guarantees.
  return token.replace(/^[<>"']+|[>"']+$/g, "");
}

interface TokenizeOptions {
  /**
   * Treat an unquoted newline as `;`: a script's next line is a new command, so
   * without it `cd x\ncat .env` has verb `cd`. Quoted strings still span lines,
   * so a multi-line commit message stays one argument. Line continuations join.
   */
  newlineAsSeparator?: boolean;
  /** Keep `<`, `>` and `>>` as tokens (cleanup strips them) so a redirect target can be told from an argument. */
  keepRedirects?: boolean;
}

/** What `commandTokens` returns for `&`. No command text holds a NUL, so a quoted `"&"` stays an argument. */
export const BACKGROUND_OPERATOR = "\0&";

export function tokenizeCommand(command: string, options: TokenizeOptions = {}): string[] {
  const source = options.newlineAsSeparator ? command.replace(/\\\n/gu, " ") : command;
  const pattern = new RegExp(String.raw`"([^"]*)"|'([^']*)'|&&|\|\||[|;<>]{1,2}${options.newlineAsSeparator ? String.raw`|\n` : ""}|[^\s|;<>]+`, "gu");
  return [...source.matchAll(pattern)]
    .map((match) => {
      if (match[0] === "\n") return ";";
      if (options.keepRedirects && /^(?:<|>|>>)$/u.test(match[0])) return match[0];
      return cleanShellToken(match[1] || match[2] || match[0]);
    })
    .filter(Boolean);
}

function isShellOperator(token: string): boolean {
  return token === "&&" || token === "||" || token === "|" || token === ";" || token === BACKGROUND_OPERATOR;
}

export interface ShellSegment {
  tokens: string[];
  operatorAfter?: string;
}

export function shellSegments(tokens: string[]): ShellSegment[] {
  const segments: ShellSegment[] = [];
  let current: string[] = [];
  for (const token of tokens) {
    if (isShellOperator(token)) {
      if (current.length > 0) segments.push({ tokens: current, operatorAfter: token });
      current = [];
    } else {
      current.push(token);
    }
  }
  if (current.length > 0) segments.push({ tokens: current });
  return segments;
}

export function shellCommandName(token: string | undefined): string {
  return (token ?? "").split("/").pop()?.toLowerCase() ?? "";
}

export function skipCommandPrefixes(tokens: readonly string[]): number {
  return findCommandStart(tokens).index;
}

/** For a check that allows more when it knows the command. No runner is looked through, and only a bare name counts: `./cat` and `X=dir/cat` can be any program. */
export function trustedCommandName(token: string | undefined): string {
  return /[=/]/u.test(token ?? "") ? "" : shellCommandName(token);
}

// A word runs on through its quoted parts (`x="a b"`). A quote that never closes is an ordinary character. `2>&1` and `&>file` start no command.
const COMMAND_TOKEN = /(?<descriptor>(?:\d+|\{[A-Za-z_]\w*\})(?=[<>]))|&&|\|\||;;|<<<|<<-?|<>|(?<!<\d*-\d*)>>?&?\||>>|[|;<>]|\n|(?<background>(?<!(?<!\\)(?:\\\\)*[<>])&(?![&>]))|(?:\\[\s\S]|\$?'(?:(?<=\$')(?:[^'\\]|\\[\s\S])*|(?<!\$')[^']*)'|"(?:[^"\\]|\\[\s\S])*"|[^\s|;<>&"'\\]|["'\\])+|&(?:(?:\d+-?|-)(?![^\s|;<>&]))?/gu;
// Temporary: the secret-read check still reads by the older pattern, which takes `>|` for a pipe, until #1525 moves it to `COMMAND_TOKEN`.
const SECRET_READ_TOKEN = /&&|\|\||[|;<>]{1,2}|\n|(?<background>(?<![<>])&(?![&>]))|(?:\\[\s\S]|\$?'(?:(?<=\$')(?:[^'\\]|\\[\s\S])*|(?<!\$')[^']*)'|"(?:[^"\\]|\\[\s\S])*"|[^\s|;<>&"'\\]|["'\\])+|&[^\s|;<>&]*/gu;
const QUOTED_PART = /\\([\s\S])|\$'((?:[^'\\]|\\[\s\S])*)'|'([^']*)'|"((?:[^"\\]|\\[\s\S])*)"/gu;

/** A word as the command receives it, without its quotes and escapes. */
function unquoteWord(word: string): string {
  return word.replace(QUOTED_PART, (_, escaped?: string, ansi?: string, single?: string, double?: string) =>
    escaped ?? single ?? ansi?.replace(/\\(['"\\])/gu, "$1") ?? double?.replace(/\\(["$`\\])/gu, "$1") ?? "");
}

/** The redirects among `commandTokens`. A quoted one is no token of its own, so these always redirect. */
export const REDIRECTS: ReadonlySet<string> = new Set([">", ">>", "<>", "<"]);

/**
 * The tokens the permissions gate judges a command by:
 * words without their quotes, redirects, and the operators that end a command
 * (a newline and `;;` as `;`). `>|` counts as `>`, and `<<` and `<<<` as `<`. The
 * descriptor in `2>` and the `&` of `&>file` and `>&file` are left out; `>&1`
 * keeps `&1`. The word after a redirect is its target, even an empty one.
 */
export function commandTokens(text: string): string[] {
  const joined = text.replace(/\\([\s\S])/gu, (pair, char: string) => (char === "\n" ? "" : pair));
  return [...joined.matchAll(COMMAND_TOKEN)]
    .filter((match) => match.groups?.descriptor === undefined && (match[0] !== "&" || match.groups?.background !== undefined))
    .map((match) => {
      if (match[0] === "\n" || match[0] === ";;") return ";";
      if (match.groups?.background !== undefined) return BACKGROUND_OPERATOR;
      if (REDIRECTS.has(match[0])) return match[0];
      if (/^[<>]/u.test(match[0])) return match[0].startsWith(">>") ? ">>" : match[0][0];
      return cleanShellToken(unquoteWord(match[0]));
    })
    .filter((token, index, all) => token !== "" || REDIRECTS.has(all[index - 1]));
}

/** The tokens the secret-read check judges a command by. Temporary, like `SECRET_READ_TOKEN` (#1525). */
function secretReadTokens(text: string): string[] {
  const joined = text.replace(/\\([\s\S])/gu, (pair, char: string) => (char === "\n" ? "" : pair));
  return [...joined.matchAll(SECRET_READ_TOKEN)]
    .map((match) => {
      if (match[0] === "\n" || match[0] === ";;") return ";";
      if (match.groups?.background !== undefined) return BACKGROUND_OPERATOR;
      if (/^(?:<|>|>>)$/u.test(match[0])) return match[0];
      return cleanShellToken(unquoteWord(match[0]));
    })
    .filter(Boolean);
}

/** Commands that run a string argument as shell code. */
const SHELL_STRING_RUNNERS = ["bash", "sh", "zsh", "dash", "ksh", "fish", "eval"] as const;
export const SHELL_STRING_RUNNER_SET: ReadonlySet<string> = new Set(SHELL_STRING_RUNNERS);

/** The text a segment hands to a shell: `bash -c '…'`, `eval …`, `rtk run '…'`, `rtk err …`, also through `rtk`. */
export function shellStringArgument(tokens: string[]): string | undefined {
  const [program, ...args] = tokens.slice(skipCommandPrefixes(tokens));
  const name = shellCommandName(program);
  if (name === "rtk") return RTK_SHELL_SUBCOMMAND.test(args[0] ?? "") ? args.slice(1).join(" ") : shellStringArgument(args);
  if (name === "eval") return args.join(" ");
  if (!SHELL_STRING_RUNNER_SET.has(name)) return undefined;
  const flag = args.findIndex((arg) => /^-[A-Za-z]*c$/u.test(arg));
  return flag === -1 ? undefined : args[flag + 1];
}

/**
 * Some part of the command runs a shell. A heredoc in a nested command may then
 * reach that shell (`bash <(cat <<EOF …)`, `x=$(cat <<EOF …); eval "$x"`), so
 * its body is not plain text.
 */
export function runsShell(command: string, isNested = false): boolean {
  const { outer, fragments } = splitShellFragments(stripDataHeredocBodies(command, isNested));
  if (fragments.some(({ text }) => runsShell(text, true))) return true;
  return shellSegments(secretReadTokens(outer)).some(({ tokens }) => {
    const words = skipCommandLeaders(tokens).tokens;
    const first = words.at(skipCommandPrefixes(words));
    if (first === "." || first === "source") return true;
    return words.some((word, index) => SHELL_STRING_RUNNER_SET.has(shellCommandName(word)) || (word === "rtk" && words.at(index + 1) === "run"));
  });
}

// A heredoc body is DATA fed to a command's stdin — but only when the consumer
// can be NAMED as a data sink. The classification is an allow-list of sinks, not
// a deny-list of interpreters: a deny-list has to be complete to be safe, and
// `ssh host <<EOF`, `docker exec -i c sh <<EOF`, `awk -f - <<EOF`,
// `/usr/bin/python3.11 <<EOF` and `psql <<EOF` all execute their bodies while
// looking nothing like `bash`. Forgetting a sink costs a false positive;
// forgetting an executor costs a missed egress. So an unrecognised consumer
// keeps its body scanned, and this list stays easy to extend on evidence.
const HEREDOC_DATA_SINKS = new Set([
  "cat",
  "tee",
  "gh",
  "glab",
  "git",
  "jq",
  "wc",
  "head",
  "tail",
  "sort",
  "uniq",
  "column",
  "fold",
  "pbcopy",
  "mail",
  "mailx",
]);

/** A heredoc redirect found on one line. */
interface HeredocOpener {
  index: number;
  delimiter: string;
  /** `<<-` strips leading TABS — only tabs, only for this form — from the terminator. */
  stripTabs: boolean;
  /**
   * `<<'EOF'` / `<<"EOF"` rather than `<<EOF`. Only a QUOTED delimiter makes the
   * body literal. With an unquoted one the shell expands it, so `$(printenv)` in
   * the body really runs — which is why an unquoted body is never treated as data.
   */
  quoted: boolean;
}

/** One shell operator found outside any quote span. */
interface LineOperator {
  /** Offset of its last character, so the next command starts right after it. */
  index: number;
  /** `|` alone. Only a pipe carries a heredoc body to another command. */
  isPipe: boolean;
  /** `&&` or `||`. */
  isAndOr: boolean;
}

/** What a single quote-aware pass over one line yields. */
interface LineScan {
  opener: HeredocOpener | null;
  operators: LineOperator[];
  /**
   * The line ends in an unquoted `\`, so the shell joins the NEXT line to this
   * command. Whatever follows could be `| bash`, and this pass sees lines one at
   * a time, so a continued line is never classified as data.
   */
  continued: boolean;
  /**
   * An unquoted `>(` or `<(`. Process substitution runs a command that can consume
   * the body — `cat <<'EOF' > >(bash)` — and it is not a pipeline stage, so the
   * operator walk below cannot see it.
   */
  processSubstitution: boolean;
}

/**
 * One quote-aware pass over a line, yielding everything the heredoc classifier
 * needs: the first genuine `<<` redirect, the unquoted operator offsets, and the
 * two shapes that make the line unsafe to classify at all.
 *
 * Every consumer must share this pass. Splitting on a bare `/[|;&]/` elsewhere is
 * what produced two fail-open defects and one false positive:
 * `gh issue create --title "map & chart" <<'EOF'` resolved its owner to `chart"`,
 * and `ssh host "echo hi ; cat -" <<'EOF'` resolved it to `cat` — a sink — so an
 * interpreter's body was blanked.
 *
 * Quoting follows bash: inside `'…'` nothing escapes and only `'` closes the span;
 * inside `"…"` a backslash escapes the next character; outside, a backslash
 * escapes the next character and both quote characters open a span.
 */
function scanLine(line: string): LineScan {
  const operators: LineOperator[] = [];
  let opener: HeredocOpener | null = null;
  let processSubstitution = false;
  let quote: '"' | "'" | null = null;
  let index = 0;

  for (; index < line.length; index += 1) {
    const char = line[index];

    if (quote === "'") {
      if (char === "'") quote = null;
      continue;
    }
    if (quote === '"') {
      if (char === "\\") index += 1;
      else if (char === '"') quote = null;
      continue;
    }
    if (char === "\\") {
      index += 1;
      continue;
    }
    if (char === '"' || char === "'") {
      quote = char;
      continue;
    }

    if ((char === ">" || char === "<") && line[index + 1] === "(") {
      processSubstitution = true;
      continue;
    }
    if (char === "|" || char === ";" || char === "&") {
      const doubled = line[index + 1] === char;
      if (doubled) index += 1;
      operators.push({ index, isPipe: char === "|" && !doubled, isAndOr: char !== ";" && doubled });
      continue;
    }
    if (char !== "<" || line[index + 1] !== "<") continue;
    if (line[index + 2] === "<") {
      index += 2; // here-string: no body, no terminator.
      continue;
    }
    if (opener) continue; // only the first redirect on a line is tracked; see below.
    const match = /^(-?)\s*(['"]?)([A-Za-z_][A-Za-z0-9_]*)\2/u.exec(line.slice(index + 2));
    if (!match) continue;
    opener = { index, delimiter: match[3], stripTabs: match[1] === "-", quoted: match[2] !== "" };
  }

  // An unterminated quote span means the line was mis-parsed; treat it as continued
  // so nothing on it is classified as data.
  const continued = quote !== null || /(?<!\\)\\$/u.test(line);
  return { opener, operators, continued, processSubstitution };
}

/**
 * First word of a pipeline stage, as a bare command name. Empty when the stage is
 * blank or starts with an assignment, which no allow-list contains.
 */
function stageCommandName(stage: string): string {
  return trustedCommandName(stage.trim().split(/\s+/u)[0]);
}

/**
 * True when this heredoc's body is inert data for every command that will see it.
 *
 * Each condition below was a live fail-open defect when it was missing:
 *
 * 1. **The line is fully parsed and self-contained.** A trailing `\` joins the next
 *    line (which may be `| bash`), an unclosed quote means the parse is unreliable,
 *    and `>(`/`<(` runs a command this walk cannot see.
 * 2. **The delimiter is quoted.** `<<EOF` makes the shell expand the body, so a
 *    `$(printenv)` inside it really runs. Only `<<'EOF'` / `<<"EOF"` is literal.
 * 3. **The owning command is a sink** — the stage between the last unquoted
 *    operator before the redirect and the redirect itself.
 * 4. **Every downstream pipe stage is a sink too.** `cat <<'EOF' | bash` has a sink
 *    for an owner and an interpreter for a consumer. Only pipes carry the body
 *    onward: `;`, `&&` and `||` begin a command that never sees it, and demanding
 *    sink-ness of those would refuse `cat <<'EOF' > f ; curl -d @f url`, which is
 *    the shape #540 is about.
 */
function heredocBodyIsData(line: string, scan: LineScan, opener: HeredocOpener): boolean {
  return opener.quoted && feedsDataSinks(line, scan, opener);
}

/** Every condition of `heredocBodyIsData` but the quoted delimiter: the shell expands such a body, and only data sinks read the result. */
function feedsDataSinks(line: string, scan: LineScan, opener: HeredocOpener): boolean {
  if (scan.continued || scan.processSubstitution) return false;

  const ownerStart = scan.operators.filter((op) => op.index < opener.index).pop();
  const ownerStage = line.slice(ownerStart ? ownerStart.index + 1 : 0, opener.index);
  if (!HEREDOC_DATA_SINKS.has(stageCommandName(ownerStage))) return false;

  const pipes = scan.operators.filter((op) => op.index > opener.index && op.isPipe);
  return pipes.every((pipe, position) => {
    const isLast = position + 1 === pipes.length;
    const stage = line.slice(pipe.index + 1, isLast ? line.length : pipes[position + 1].index);
    return HEREDOC_DATA_SINKS.has(stageCommandName(stage));
  });
}

function followsAndOr(scan: LineScan, opener: HeredocOpener): boolean {
  return scan.operators.filter(({ index }) => index < opener.index).at(-1)?.isAndOr ?? false;
}

/** Stands for a heredoc body. No command text holds a NUL. */
const BODY_MARK = "\0body";

/**
 * Whether the heredoc opened on `lines[at]` stands at the top level: not in a
 * quote, a nested command, another heredoc or a block, from where a shell
 * further out can run its body.
 */
function opensAtTopLevel(lines: readonly string[], at: number, opener: HeredocOpener): boolean {
  const length = lines.slice(at + 1).findIndex((line) => isHeredocTerminator(line, opener));
  const rest = length === -1 ? [] : lines.slice(at + 1 + length);
  const { fragments } = splitShellFragments([...lines.slice(0, at + 1), BODY_MARK, ...rest].join("\n"));
  const body = fragments.find(({ text, isBody }) => isBody && text.trimEnd() === BODY_MARK);
  return body !== undefined && shellSegments(commandTokens(body.before)).reduce((depth, { tokens }) => depth + skipCommandLeaders(tokens).blocks, 0) === 0;
}

/**
 * True when `line` terminates `open`.
 *
 * Bash accepts the delimiter only on a line of its own — unindented, with nothing
 * after it. `<<-` relaxes the leading part for tabs alone, never spaces. Accepting
 * a trimmed line instead ends the body early on `  EOF` or on `EOF   `, and the
 * prose after it re-enters command-position scanning — reintroducing the #540
 * false positive that this pass exists to remove. Only a trailing `\r` is
 * tolerated, for CRLF input.
 */
function isHeredocTerminator(line: string, open: HeredocOpener): boolean {
  const candidate = (open.stripTabs ? line.replace(/^\t+/u, "") : line).replace(/\r$/u, "");
  return candidate === open.delimiter;
}

/**
 * Blank the bodies of heredocs consumed by a known data sink, so prose fed to
 * `cat`/`gh`/`git` stops being read as command position (#540): an issue body
 * whose text wrapped onto a line beginning with "export" or "set" scored
 * `env-egress` at `critical`, and a markdown code span in a `git commit -F -`
 * message did the same through the backtick anchor.
 *
 * Everything else keeps its body, because an unrecognised consumer may execute it.
 * An unterminated heredoc on a data sink blanks to end of input — once a body is
 * open the shell consumes the remaining lines as body too.
 *
 * Runs on the ORIGINAL command, never a lowercased copy: heredoc delimiters are
 * case-sensitive, and comparing lowercased text let a body line `msg` terminate a
 * `<<'MSG'` heredoc, putting the prose after it back into command-position scanning.
 *
 * After `&&` or `||` only a heredoc at the top level counts as data. In a block
 * or a nested command (`isNested`) a shell further out may run the text:
 * `{ ls && cat <<'EOF' … } | sh`, `bash -c "$(ls && cat <<'EOF' … )"`.
 *
 * Only the FIRST redirect on a line is tracked. `cat <<'A' > /tmp/a <<'B'` leaves
 * the second body scanned, which costs a false positive and never a missed
 * command — the same direction every other unmodelled case here fails in.
 */
export function stripDataHeredocBodies(command: string, isNested = false): string {
  if (!command.includes("<<")) return command;
  const lines = command.split("\n");
  const out: string[] = [];
  let open: HeredocOpener | null = null;

  for (const [at, line] of lines.entries()) {
    if (open) {
      const terminates = isHeredocTerminator(line, open);
      out.push(terminates ? line : "");
      if (terminates) open = null;
      continue;
    }

    out.push(line);
    const scan = scanLine(line);
    const { opener } = scan;
    if (opener && heredocBodyIsData(line, scan, opener) && (!followsAndOr(scan, opener) || (!isNested && opensAtTopLevel(lines, at, opener)))) open = opener;
  }

  return out.join("\n");
}

export function escapeRegExp(value: string): string {
  return value.replace(/[.*+?^${}()|[\]\\]/gu, "\\$&");
}

/** A text the shell runs inside a command. */
export interface NestedCommand {
  text: string;
  /** A heredoc body that only data sinks read. What the shell expands in it is a nested command of its own. */
  isData: boolean;
}

/**
 * Whether a heredoc body, given the text before it, feeds data sinks only. A
 * second heredoc on the line, a reader after `&&` or `||`, or a nested command
 * from the body's reader on (`cat <<EOF > >(sh)`), counts as unknown.
 */
function bodyIsData({ before, isBody }: ShellFragment): boolean {
  if (!isBody) return false;
  const lineEnd = before.lastIndexOf("\n");
  const line = before.slice(before.lastIndexOf("\n", lineEnd - 1) + 1, lineEnd);
  const scan = scanLine(line);
  const { opener } = scan;
  if (opener === null || line.split("<<").length !== 2 || followsAndOr(scan, opener)) return false;
  const readerStart = scan.operators.filter(({ index }) => index < opener.index).at(-1)?.index ?? 0;
  return !line.includes(FRAGMENT_PLACEHOLDER, readerStart) && feedsDataSinks(line, scan, opener);
}

/** The fragments standing in each segment's words, by their place in `outer`. A quoted `$(…)` in the source is text, not a stand-in. */
function nestedBySegment(outer: string, segments: readonly ShellSegment[], fragments: readonly ShellFragment[], nested: readonly NestedCommand[]): NestedCommand[][] {
  const byPlace = new Map(fragments.map(({ before }, position) => [before.length, nested[position]]));
  const standIns = [...outer.matchAll(new RegExp(escapeRegExp(FRAGMENT_PLACEHOLDER), "gu"))].map(({ index }) => byPlace.get(index));
  let next = 0;
  return segments.map(({ tokens }) => standIns.slice(next, (next += tokens.join(" ").split(FRAGMENT_PLACEHOLDER).length - 1)).flatMap((inner) => inner ?? []));
}

interface ShellReadOptions {
  isNested: boolean;
  reachesShell?: boolean;
  tokenize?: (text: string) => string[];
  arrange?: (tokens: string[]) => string[];
}

/**
 * The commands of a shell text, without the reserved words before them, and the
 * texts the shell runs inside it: every `splitShellFragments` fragment,
 * `sh -c "…"`, `rtk run "…"`, `eval …`. A caller reads each of those the same way.
 *
 * `isNested` says the text comes from another command's `nested`. If its output
 * may also reach a shell, a quoted heredoc body fed to a data sink is read too.
 * `arrange` reorders each command's words.
 */
export function readShellCommand(command: string, { isNested, reachesShell = false, tokenize = secretReadTokens, arrange = (tokens) => tokens }: ShellReadOptions): { segments: (ShellSegment & { nested: NestedCommand[] })[]; nested: NestedCommand[] } {
  // Data-heredoc bodies are stdin, not arguments: `cat <<'EOF' > notes.md`
  // whose body mentions `.env` reads nothing (#540).
  const { outer, fragments } = splitShellFragments(isNested && reachesShell ? command : stripDataHeredocBodies(command, isNested));
  const read = shellSegments(tokenize(outer));
  const inFragments = fragments.map((fragment) => ({ text: fragment.text, isData: bodyIsData(fragment) }));
  const inWords = nestedBySegment(outer, read, fragments, inFragments);
  const shellStrings: NestedCommand[] = [];
  const segments = read.map((segment, index) => {
    const tokens = arrange(skipCommandLeaders(segment.tokens).tokens);
    const text = shellStringArgument(tokens);
    const own = text ? [{ text, isData: false }] : [];
    shellStrings.push(...own);
    return { ...segment, tokens, nested: [...inWords[index], ...own] };
  });
  return { segments, nested: [...inFragments, ...shellStrings] };
}
