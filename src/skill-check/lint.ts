import { lstatSync, readdirSync, readFileSync, realpathSync, statSync } from "node:fs";
import { homedir } from "node:os";
import { delimiter, dirname, join, relative, resolve, sep } from "node:path";
import { isEnoent } from "../core/index";

/** The violation classes of the skill contract (docs/skill-contract.md). */
export const SKILL_VIOLATION_KINDS = ["method-section", "ceremony", "dead-path", "model-name", "missing-ideal-result"] as const;
export type SkillViolationKind = (typeof SKILL_VIOLATION_KINDS)[number];

export interface SkillViolation {
  /** Skill directory, posix path relative to the checked root ("." when the root is the skill). */
  skill: string;
  /** Markdown file, posix path relative to the checked root. */
  file: string;
  line: number;
  kind: SkillViolationKind;
  detail: string;
}

export interface SkillCheckOptions {
  /** Resolve named paths and shell commands; off by default because the result depends on the machine. */
  deadPaths?: boolean;
  /** Report one kind only. `dead-path` turns dead-path detection on. */
  only?: SkillViolationKind;
  /** What `~` expands to. Defaults to the OS home directory. */
  homeDir?: string;
  /** The PATH commands are looked up on. Defaults to the process PATH. */
  pathEnv?: string;
}

export interface SkillCheckReport {
  /** Skill directories, posix paths relative to the root, sorted. */
  skills: string[];
  violations: SkillViolation[];
  /** The kinds this run looked for; a baseline compares only these. */
  kinds: SkillViolationKind[];
}

/** A root or skill directory that cannot be read. The check never turns it into an empty pass. */
export class SkillCheckError extends Error {
  constructor(message: string, options?: { cause?: unknown }) {
    super(message, options);
    this.name = "SkillCheckError";
  }
}

function activeKinds(options: SkillCheckOptions): SkillViolationKind[] {
  if (options.only) return [options.only];
  return SKILL_VIOLATION_KINDS.filter((kind) => kind !== "dead-path" || options.deadPaths === true);
}

const SKIPPED_DIRS = new Set(["node_modules"]);

function describe(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

function statOrNull(path: string): ReturnType<typeof statSync> | null {
  try {
    return statSync(path);
  } catch (error) {
    if (isEnoent(error)) return null;
    throw new SkillCheckError(`cannot read ${path}: ${describe(error)}`, { cause: error });
  }
}

/** stat for a directory entry; a symlink whose target is gone fails instead of reading as absent. */
function statEntry(path: string): ReturnType<typeof statSync> | null {
  const stat = statOrNull(path);
  if (stat === null && lstatOrNull(path)?.isSymbolicLink() === true) throw new SkillCheckError(`broken symlink: ${path}`);
  return stat;
}

function lstatOrNull(path: string): ReturnType<typeof lstatSync> | null {
  try {
    return lstatSync(path);
  } catch (error) {
    if (isEnoent(error)) return null;
    throw new SkillCheckError(`cannot read ${path}: ${describe(error)}`, { cause: error });
  }
}

function readDir(path: string): string[] {
  try {
    return readdirSync(path).sort();
  } catch (error) {
    throw new SkillCheckError(`cannot read directory ${path}: ${describe(error)}`, { cause: error });
  }
}

function realPath(path: string): string {
  try {
    return realpathSync(path);
  } catch (error) {
    throw new SkillCheckError(`cannot read ${path}: ${describe(error)}`, { cause: error });
  }
}

function isSkillDir(dir: string): boolean {
  return statOrNull(join(dir, "SKILL.md"))?.isFile() === true;
}

/** Every directory under root that holds a SKILL.md, following symlinks once each. */
function findSkillDirs(root: string): string[] {
  const rootStat = statOrNull(root);
  if (!rootStat) throw new SkillCheckError(`skill directory not found: ${root}`);
  if (!rootStat.isDirectory()) throw new SkillCheckError(`not a directory: ${root}`);
  const found: string[] = [];
  const seen = new Set<string>();
  const visit = (dir: string): void => {
    const real = realPath(dir);
    if (seen.has(real)) return;
    seen.add(real);
    if (isSkillDir(dir)) found.push(dir);
    for (const name of readDir(dir)) {
      if (name.startsWith(".") || SKIPPED_DIRS.has(name)) continue;
      const child = join(dir, name);
      if (statEntry(child)?.isDirectory()) visit(child);
    }
  };
  visit(root);
  if (found.length === 0) throw new SkillCheckError(`no SKILL.md under ${root}`);
  return found;
}

/** Markdown files of one skill: everything under its directory except nested skills, dot-dirs and node_modules. */
function skillMarkdownFiles(skillDir: string): string[] {
  const files: string[] = [];
  const visit = (dir: string): void => {
    for (const name of readDir(dir)) {
      if (name.startsWith(".") || SKIPPED_DIRS.has(name)) continue;
      const path = join(dir, name);
      const stat = statEntry(path);
      if (!stat) continue;
      if (stat.isDirectory()) {
        if (!isSkillDir(path)) visit(path);
      } else if (stat.isFile() && name.toLowerCase().endsWith(".md")) {
        files.push(path);
      }
    }
  };
  visit(skillDir);
  return files;
}

function readText(path: string): string {
  try {
    return readFileSync(path, "utf8");
  } catch (error) {
    throw new SkillCheckError(`cannot read ${path}: ${describe(error)}`, { cause: error });
  }
}

/** Headings that name a procedure: the whole heading ("Steps", "Workflow: …"), or a numbered step or phase. */
const METHOD_HEADING = /^(?:(?:steps|procedure|process|execution order|instructions|workflow(?: steps)?)\s*(?:$|[:(—–-])|(?:step|phase)\s*\d+\b)/i;
/** The `(model: a, b)` qualifier of a Route notes heading; group 1 holds the names. */
const MODEL_CLAUSE_SOURCE = String.raw`\(\s*models?\s*:\s*([^)]*)\)`;
export const MODEL_CLAUSE = new RegExp(MODEL_CLAUSE_SOURCE, "i");
/** `Route notes` is a known route any model may take; `Route notes (model: a, b)` is written for the models it names. */
export const ROUTE_NOTES_HEADING = new RegExp(String.raw`^route notes(?:\s*${MODEL_CLAUSE_SOURCE})?$`, "i");
/** The playbook cards' name for a route before map #1194 merged it into Route notes. */
const RETIRED_ROUTE_HEADING = /^known routes?$/i;
const IDEAL_RESULT_HEADING = /^ideal result\b/i;
const EXECUTION_LOG_HEADING = /^execution[- ]log\b/i;
const TRIGGER_HEADING = /^(?:when to (?:use|invoke|trigger)|triggers?|use when)\b/i;
const DESCRIPTION_TRIGGER = /\buse (?:when|for|to)\b/i;
const WORKFLOW_BANNER = /^\s*(?:[>*-]\s*)?Running the \*\*[^*]+\*\* workflow\b/i;
const VOICE_CALL = /localhost:\d+\/notify\b/i;

/** Model names: a model choice belongs in Route notes that name it (map #1194, decision D1). */
const MODEL_NAME = new RegExp(
  [
    String.raw`\bclaude-(?:opus|sonnet|haiku|instant|\d)[\w.-]*`,
    String.raw`\b(?:opus|sonnet|haiku)(?:[ -]?\d+(?:\.\d+)?)?\b`,
    String.raw`\bgpt-?\d[\w.-]*`,
    String.raw`\bo[134]-(?:mini|pro)\b`,
    String.raw`\bgemini[- ]?(?:\d[\w.-]*|pro|flash|ultra)\b`,
    String.raw`\bllama[- ]?\d[\w.-]*`,
    String.raw`\b(?:qwen|mixtral|codestral|mistral)[\w.-]*`,
    String.raw`\bdeepseek-(?:v\d|r\d|coder|chat)[\w.-]*`,
    String.raw`\bkimi-k\d[\w.-]*`,
    String.raw`\bgrok-\d[\w.-]*`,
  ].join("|"),
  "i",
);

/**
 * A model name is data, and passes, unless the line uses it as a choice of model
 * (Q7 on map #1194). Data: a parameter or flag value (`model="haiku"`, `--model gpt-4`,
 * `-m gemini-3-pro`), part of a URL or path, or a name in a description. A choice:
 * a choice word earlier in the same clause, or a cell in a table column named Model or Tier.
 */
const MODEL_CHOICE_CUE =
  /\b(?:use[sd]?|using|run(?:s|ning)?|spawn(?:s|ing)?|launch(?:es)?|picks?|chooses?|selects?|switch(?:es)? to|prefers?|defaults?|fall ?back to|routes?|delegates?|invokes?|calls?|you are|act as)\b/gi;
/** A passive or past-tense description ("was run on", "is used by") reports, it does not choose. */
const PASSIVE_BEFORE = /\b(?:was|were|been|is|are|be)\s+$/i;
/** "model `haiku`", "**Model**: opus": the name labelled as the model to take. */
const MODEL_LABEL_BEFORE = /\bmodels?\b[\s*_:`"'=]*$/i;
/** "Analyze with Gemini 3 Pro": the tool the step runs on. */
const WITH_BEFORE = /\bwith\s+(?:claude\s+)?[*_`"']*$/i;
/** A URL or file path; a bare slash list ("opus/sonnet") is not one. */
function isPathToken(token: string): boolean {
  return token.includes("://") || /^[/~.]/.test(token) || /^[^/]*\.[a-z]{2,}\//i.test(token);
}
/** A clause ends at sentence punctuation or a table cell border. */
const CLAUSE_END = /[.;!?](?=\s|$)|\|/g;
const FLAG_BEFORE = /(?:^|[\s"'`(])--?[A-Za-z][\w-]*[ =]\s*["'`]?$/;
const ASSIGN_BEFORE = /=\s*["'`]?$/;
/** `key: value` in code, or `"key": value` anywhere. */
const CODE_KEY_BEFORE = /[\w"'`]\s*:\s*["'`]?$/;
const QUOTED_KEY_BEFORE = /["'`][\w-]+["'`]\s*:\s*["'`]?$/;
const MODEL_COLUMN = /\b(?:models?|tier)\b/i;

/** The cells of a markdown table row, outer pipes optional. */
function tableCells(line: string): string[] {
  return line.trim().replace(/^\|/, "").replace(/\|$/, "").split("|");
}

/** The columns of a table header row that name a model or tier. */
function modelColumnsOf(header: string): ReadonlySet<number> {
  return new Set(tableCells(header).flatMap((cell, column) => (MODEL_COLUMN.test(cell.replace(/[*_`]/g, "")) ? [column] : [])));
}

/** The 0-based cell of a table row that holds the character at offset. */
function tableColumnAt(line: string, offset: number): number {
  const before = line.slice(0, offset);
  return (before.match(/\|/g) ?? []).length - (before.trimStart().startsWith("|") ? 1 : 0);
}

function isTableSeparator(line: string): boolean {
  return /^\s*\|?\s*:?-{3,}:?\s*(?:\|\s*:?-{3,}:?\s*)*\|?\s*$/.test(line);
}

/**
 * The first model name the line uses as a choice of model; null when every name on it is data.
 * modelColumns is null outside a table, else the columns of the current table whose header names a model.
 */
function modelChoice(line: string, inCode: boolean, modelColumns: ReadonlySet<number> | null): string | null {
  for (const match of line.matchAll(new RegExp(MODEL_NAME.source, "gi"))) {
    const start = match.index;
    const before = line.slice(0, start);
    const token = /[^\s"'`(),<>[\]]*$/.exec(before)?.[0] ?? "";
    const tokenEnd = /^[^\s"'`(),<>[\]]*/.exec(line.slice(start))?.[0] ?? "";
    if (isPathToken(token + tokenEnd)) continue;
    const inInlineCode = ((before.match(/`/g) ?? []).length % 2) === 1;
    const code = inCode || inInlineCode;
    if (FLAG_BEFORE.test(before) || ASSIGN_BEFORE.test(before) || QUOTED_KEY_BEFORE.test(before)) continue;
    if (code && CODE_KEY_BEFORE.test(before)) continue;
    if (modelColumns?.has(tableColumnAt(line, start)) === true) return match[0];
    const clauseStart = Math.max(0, ...[...before.matchAll(CLAUSE_END)].map((end) => end.index + end[0].length));
    const clause = before.slice(clauseStart);
    if (MODEL_LABEL_BEFORE.test(clause) || WITH_BEFORE.test(clause)) return match[0];
    for (const cue of clause.matchAll(MODEL_CHOICE_CUE)) {
      if (!PASSIVE_BEFORE.test(clause.slice(0, cue.index))) return match[0];
    }
  }
  return null;
}

const SHELL_LANGS = new Set(["bash", "sh", "shell", "zsh", "console"]);
const SHELL_WORDS = new Set([
  ".", ":", "alias", "case", "cd", "do", "done", "echo", "elif", "else", "esac", "eval", "exec", "exit", "export", "false", "fi", "for",
  "function", "if", "local", "popd", "printf", "pushd", "read", "return", "set", "shift", "source", "test", "then", "trap", "true",
  "type", "ulimit", "umask", "unset", "until", "wait", "while", "[", "[[", "{", "}", "(", ")", "!", "time",
  // Code pasted into a shell fence.
  "await", "const", "import", "let", "var",
]);
/** Absolute paths outside these roots are URL routes (`/api/login`) or scratch files a command creates (`/tmp/…`). */
const FILESYSTEM_ROOTS = new Set(["Applications", "Library", "Users", "Volumes", "etc", "home", "opt", "usr"]);
const PLACEHOLDER = /[<>*${}[\]|?…]|\.\.\./;

export interface ParsedHeading {
  level: number;
  text: string;
}

export function headingOf(line: string): ParsedHeading | null {
  const match = /^ {0,3}(#{1,6})[ \t]+(.+?)\s*#*\s*$/.exec(line);
  if (!match) return null;
  const text = match[2].replace(/^[^\p{L}]+/u, "").trim();
  return { level: match[1].length, text };
}

export function frontmatterEnd(lines: string[]): number {
  if (lines[0]?.trim() !== "---") return 0;
  const end = lines.findIndex((line, index) => index > 0 && line.trim() === "---");
  return end === -1 ? 0 : end + 1;
}

function frontmatterDescription(lines: string[], end: number): string {
  const block = lines.slice(1, Math.max(1, end - 1));
  const start = block.findIndex((line) => line.startsWith("description:"));
  if (start === -1) return "";
  const rest = block.slice(start + 1);
  const continuation = rest.findIndex((line) => /^\S/.test(line));
  return [block[start], ...(continuation === -1 ? rest : rest.slice(0, continuation))].join(" ");
}

interface PathContext {
  fileDir: string;
  /** Commands the skill declares in its arc-manifest.yaml `depends_on.tools`; never reported. */
  declared: ReadonlySet<string>;
  homeDir: string;
  pathDirs: string[];
  /** Command → found on PATH, memoized for the run. */
  commands: Map<string, boolean>;
}

function resolveNamedPath(token: string, context: PathContext): string | null {
  if (token.startsWith("~/")) return join(context.homeDir, token.slice(2));
  if (token.startsWith("./") || token.startsWith("../")) return resolve(context.fileDir, token);
  const segments = token.split("/").filter(Boolean);
  if (token.startsWith("/") && segments.length >= 2 && FILESYSTEM_ROOTS.has(segments[0] ?? "")) return token;
  return null;
}

function pathExists(path: string): boolean {
  return statOrNull(path.replace(/[/\\]+$/, "") || sep) !== null;
}

function deadPathsInLine(line: string, inShell: boolean, context: PathContext): string[] {
  const dead: string[] = [];
  const candidates: string[] = [];
  for (const match of line.matchAll(/\]\(([^)\s]+)(?:\s+"[^"]*")?\)/g)) {
    const target = match[1].replace(/#.*$/, "");
    if (!target || /^[a-z][a-z0-9+.-]*:/i.test(target)) continue;
    if (PLACEHOLDER.test(target) || !/[./]/.test(target)) continue;
    const absolute = resolveNamedPath(target, context) ?? resolve(context.fileDir, target);
    if (!pathExists(absolute)) dead.push(`path does not resolve: ${target}`);
  }
  for (const match of line.matchAll(/`([^`\s]+)`/g)) candidates.push(match[1]);
  if (inShell) candidates.push(...line.split(/\s+/).filter((token) => /^(?:~\/|\/)/.test(token)));
  for (const raw of candidates) {
    const token = raw.replace(/^["']|["',;:]+$/g, "");
    // A relative path in code names a file of some other project or one a command creates; only links are skill-relative.
    if (PLACEHOLDER.test(token) || token.includes("://") || token.startsWith(".")) continue;
    const absolute = resolveNamedPath(token, context);
    if (absolute !== null && !pathExists(absolute)) dead.push(`path does not resolve: ${token}`);
  }
  return dead;
}

const ASSIGNMENT = /^[A-Za-z_][A-Za-z0-9_]*(?:\[[^\]]*\])?\+?=/;
const HEREDOC = /^<<-?[ \t]*(["']?)([\w.-]+)\1/;

function isCommandWord(word: string): boolean {
  if (SHELL_WORDS.has(word) || PLACEHOLDER.test(word) || word.includes("/")) return false;
  return /^[a-z][\w.+-]*[\w+]$|^[a-z]$/.test(word);
}

interface ShellFrame {
  kind: "shell";
  /** What ends this frame: `)` for `$(…)` and `<(…)`, a backtick for a backtick substitution, null for the fence itself. */
  close: ")" | "`" | null;
  /** Open subshell parentheses inside this frame. */
  depth: number;
  word: string;
  /** The word holds a quote or an expansion, so it is never a command name. */
  skip: boolean;
  wordLine: number;
  /** The next word is in command position. */
  expect: boolean;
  caseDepth: number;
  caseHeader: boolean;
  casePattern: boolean;
  /** The previous command word was `function`, so this word names a function. */
  functionHeader: boolean;
}
type Frame = ShellFrame | { kind: "sq" } | { kind: "dq" } | { kind: "brace"; depth: number } | { kind: "arith"; depth: number };

function shellFrame(close: ShellFrame["close"]): ShellFrame {
  return { kind: "shell", close, depth: 0, word: "", skip: false, wordLine: 0, expect: true, caseDepth: 0, caseHeader: false, casePattern: false, functionHeader: false };
}

interface ShellCommand {
  command: string;
  /** 0-based line index the command word starts on. */
  line: number;
}

/**
 * Reads the command names of a shell fence, line by line, keeping state across lines:
 * a quoted string or heredoc that spans lines is not read as commands, and `$(…)` or
 * backticks open a new command position. A heuristic, not a shell parser.
 */
class ShellCommandReader {
  private stack: Frame[] = [shellFrame(null)];
  private heredocs: string[] = [];
  private pendingHeredocs: string[] = [];
  private continued = false;
  private found: ShellCommand[] = [];
  private lineIndex = 0;

  /** `functions` collects the names of the shell functions the fence defines. Share it across the fences of a file. */
  constructor(private readonly functions: Set<string> = new Set()) {}

  /** No string, substitution, heredoc or line continuation is open. */
  get idle(): boolean {
    return this.stack.length === 1 && this.heredocs.length === 0 && !this.continued;
  }

  /** The command words of one line, function calls included; the caller filters those once the file is read. */
  read(line: string, lineIndex: number): ShellCommand[] {
    if (this.heredocs.length > 0) {
      if (line.trim() === this.heredocs[0]) this.heredocs.shift();
      return [];
    }
    this.found = [];
    this.lineIndex = lineIndex;
    this.continued = false;
    let i = 0;
    while (i < line.length) {
      const frame = this.stack[this.stack.length - 1];
      if (frame.kind === "sq") i = this.stepSingleQuoted(line, i);
      else if (frame.kind === "dq") i = this.stepDoubleQuoted(line, i);
      else if (frame.kind === "brace" || frame.kind === "arith") i = this.stepNested(frame, line, i);
      else if (frame.casePattern) i = this.stepCasePattern(frame, line, i);
      else i = this.stepShell(frame, line, i);
    }
    const top = this.stack[this.stack.length - 1];
    if (top.kind === "shell" && !this.endsInContinuation()) {
      if (top.casePattern) this.endPattern(top);
      else this.endWord(top);
      top.expect = true;
    }
    this.heredocs.push(...this.pendingHeredocs.splice(0));
    return this.found;
  }

  /** The line just read ended in a backslash outside quotes; the method keeps TypeScript from narrowing the field the step methods set. */
  private endsInContinuation(): boolean {
    return this.continued;
  }

  private stepSingleQuoted(line: string, i: number): number {
    if (line[i] === "'") this.stack.pop();
    return i + 1;
  }

  private stepDoubleQuoted(line: string, i: number): number {
    if (line[i] === "\\") return i + 2;
    if (line[i] === '"') {
      this.stack.pop();
      return i + 1;
    }
    return i + (this.openExpansion(line, i) || 1);
  }

  private stepNested(frame: { kind: "brace" | "arith"; depth: number }, line: string, i: number): number {
    const [open, shut] = frame.kind === "brace" ? ["{", "}"] : ["(", ")"];
    if (line[i] === open) frame.depth++;
    else if (line[i] === shut && --frame.depth === 0) this.stack.pop();
    return i + 1;
  }

  /** Between `in` or `;;` and `)` of a case statement: a pattern, or `esac`. */
  private stepCasePattern(frame: ShellFrame, line: string, i: number): number {
    const ch = line[i];
    if (/\s/.test(ch) || ch === ";") this.endPattern(frame);
    else if (ch === "'" || ch === '"') this.stack.push(ch === "'" ? { kind: "sq" } : { kind: "dq" });
    else if (ch === "|") frame.word = "";
    else if (ch === ")") {
      frame.word = "";
      frame.casePattern = false;
      frame.expect = true;
    } else if (ch !== "(" || frame.word !== "") frame.word += ch;
    return i + 1;
  }

  private stepShell(frame: ShellFrame, line: string, i: number): number {
    const ch = line[i];
    const next = line[i + 1] ?? "";
    if (/\s/.test(ch)) {
      this.endWord(frame);
      return i + 1;
    }
    if (ch === "\\") {
      if (i === line.length - 1) {
        this.continued = true;
        return line.length;
      }
      this.append(frame, ch + next);
      return i + 2;
    }
    if (ch === "'" || ch === '"') {
      this.append(frame, ch, true);
      this.stack.push(ch === "'" ? { kind: "sq" } : { kind: "dq" });
      return i + 1;
    }
    if (ch === "#" && frame.word === "") return line.length;
    if (ch === "`" && frame.close === "`") {
      this.endWord(frame);
      this.stack.pop();
      return i + 1;
    }
    const opened = this.openExpansion(line, i);
    if (opened > 0) {
      this.append(frame, line.slice(i, i + opened), true);
      return i + opened;
    }
    if (frame.word === "" && ((ch === "<" || ch === ">") && next === "(")) {
      this.append(frame, ch + next, true);
      this.stack.push(shellFrame(")"));
      return i + 2;
    }
    if (frame.word === "" && ch === "(" && next === "(") {
      this.stack.push({ kind: "arith", depth: 2 });
      return i + 2;
    }
    if (ch === "<" && next === "<" && line[i + 2] !== "<") {
      const heredoc = HEREDOC.exec(line.slice(i));
      if (heredoc) {
        this.pendingHeredocs.push(heredoc[2]);
        return i + heredoc[0].length;
      }
    }
    if (ch === "(") {
      if (frame.word !== "") this.append(frame, ch, true);
      else {
        frame.depth++;
        frame.expect = true;
      }
      return i + 1;
    }
    if (ch === ")") {
      if (frame.close === ")" && frame.depth === 0) {
        this.endWord(frame);
        this.stack.pop();
        return i + 1;
      }
      // A subshell closes after a command word; a stray `)` outside one follows a pattern, never a command.
      if (frame.depth === 0) frame.skip = true;
      this.endWord(frame);
      frame.depth = Math.max(0, frame.depth - 1);
      frame.expect = true;
      return i + 1;
    }
    if (ch === "&" && (next === ">" || /[<>]$/.test(frame.word))) {
      this.append(frame, ch);
      return i + 1;
    }
    if (ch === ";" || ch === "|" || ch === "&") {
      this.endWord(frame);
      frame.expect = true;
      if (ch === ";" && (next === ";" || next === "&") && frame.caseDepth > 0) {
        frame.casePattern = true;
        return i + (line[i + 2] === "&" ? 3 : 2);
      }
      return i + (next === ch || (ch === "|" && next === "&") ? 2 : 1);
    }
    this.append(frame, ch);
    return i + 1;
  }

  private append(frame: ShellFrame, text: string, skip = false): void {
    if (frame.word === "") frame.wordLine = this.lineIndex;
    frame.word += text;
    if (skip) frame.skip = true;
  }

  private endWord(frame: ShellFrame): void {
    const { word, skip } = frame;
    frame.word = "";
    frame.skip = false;
    if (word === "") return;
    if (frame.functionHeader) {
      frame.functionHeader = false;
      this.functions.add(word.replace(/\($/, ""));
      return;
    }
    if (frame.caseHeader) {
      if (word === "in") {
        frame.caseHeader = false;
        frame.casePattern = true;
      }
      return;
    }
    if (!frame.expect || ASSIGNMENT.test(word)) return;
    frame.expect = false;
    if (word === "case") {
      frame.caseDepth++;
      frame.caseHeader = true;
    } else if (word === "function") {
      frame.functionHeader = true;
    } else if (word.endsWith("(")) {
      this.functions.add(word.slice(0, -1));
    } else if (!skip && isCommandWord(word)) {
      this.found.push({ command: word, line: frame.wordLine });
    }
  }

  /** At `$(`, `$((`, `${` or a backtick, push its frame and return the characters it opened; otherwise 0. */
  private openExpansion(line: string, i: number): number {
    const ch = line[i];
    const next = line[i + 1] ?? "";
    if (ch === "`") {
      this.stack.push(shellFrame("`"));
      return 1;
    }
    if (ch !== "$") return 0;
    if (next === "(" && line[i + 2] === "(") {
      this.stack.push({ kind: "arith", depth: 2 });
      return 3;
    }
    if (next === "(") {
      this.stack.push(shellFrame(")"));
      return 2;
    }
    if (next === "{") {
      this.stack.push({ kind: "brace", depth: 1 });
      return 2;
    }
    return 0;
  }

  private endPattern(frame: ShellFrame): void {
    if (frame.word === "esac") {
      frame.casePattern = false;
      frame.caseDepth = Math.max(0, frame.caseDepth - 1);
      frame.expect = false;
    }
    frame.word = "";
  }
}

function onPath(command: string, context: PathContext): boolean {
  let found = context.commands.get(command);
  if (found === undefined) {
    found = context.pathDirs.some((dir) => statOrNull(join(dir, command))?.isFile() === true);
    context.commands.set(command, found);
  }
  return found;
}

interface FileScan {
  violations: Omit<SkillViolation, "skill" | "file">[];
  hasIdealResult: boolean;
}

function scanMarkdown(text: string, isSkillFile: boolean, kinds: ReadonlySet<SkillViolationKind>, context: PathContext): FileScan {
  const lines = text.split(/\r?\n/);
  const violations: FileScan["violations"] = [];
  const report = (index: number, kind: SkillViolationKind, detail: string): void => {
    if (kinds.has(kind)) violations.push({ line: index + 1, kind, detail });
  };
  const bodyStart = frontmatterEnd(lines);
  const describesTriggers = isSkillFile && DESCRIPTION_TRIGGER.test(frontmatterDescription(lines, bodyStart));
  let hasIdealResult = false;
  let routeNotesLevel: number | null = null;
  let modelColumns: ReadonlySet<number> | null = null;
  let fence: { char: string; length: number; shell: boolean; promptOnly: boolean } | null = null;
  const functions = new Set<string>();
  const commands: ShellCommand[] = [];
  let shell = new ShellCommandReader(functions);
  for (let index = bodyStart; index < lines.length; index++) {
    const line = lines[index];
    const marker = /^ {0,3}(`{3,}|~{3,})\s*([\w-]*)/.exec(line);
    if (fence) {
      if (marker?.[1].startsWith(fence.char) && marker[1].length >= fence.length && !line.trim().slice(marker[1].length).trim()) {
        fence = null;
        continue;
      }
    } else if (marker) {
      fence = { char: marker[1][0], length: marker[1].length, shell: SHELL_LANGS.has(marker[2].toLowerCase()), promptOnly: marker[2].toLowerCase() === "console" };
      shell = new ShellCommandReader(functions);
      continue;
    }
    if (!fence) {
      const heading = headingOf(line);
      if (heading) {
        if (routeNotesLevel !== null && heading.level <= routeNotesLevel) routeNotesLevel = null;
        if (ROUTE_NOTES_HEADING.test(heading.text)) routeNotesLevel = heading.level;
        if (IDEAL_RESULT_HEADING.test(heading.text)) hasIdealResult = true;
        if (routeNotesLevel === null && RETIRED_ROUTE_HEADING.test(heading.text)) {
          report(index, "method-section", `"${heading.text}" is the retired name of a Route notes section`);
        } else if (routeNotesLevel === null && METHOD_HEADING.test(heading.text)) {
          report(index, "method-section", `"${heading.text}" prescribes method outside a Route notes section`);
        }
        if (EXECUTION_LOG_HEADING.test(heading.text)) report(index, "ceremony", `execution-log block "${heading.text}"`);
        if (describesTriggers && TRIGGER_HEADING.test(heading.text)) {
          report(index, "ceremony", `trigger list "${heading.text}" repeats the description's trigger`);
        }
      }
      if (WORKFLOW_BANNER.test(line)) report(index, "ceremony", "workflow banner");
    }
    if (VOICE_CALL.test(line)) report(index, "ceremony", "voice notification call");
    // A table starts at a header row followed by a separator row and runs while lines hold a pipe.
    if (fence || !line.includes("|")) modelColumns = null;
    else if (!isTableSeparator(line) && isTableSeparator(lines[index + 1] ?? "")) {
      modelColumns = modelColumnsOf(line);
    }
    const model = routeNotesLevel !== null ? null : modelChoice(line, fence !== null, modelColumns);
    if (model) report(index, "model-name", `model name "${model}" chosen outside a Route notes section`);
    if (!kinds.has("dead-path")) continue;
    const inShell = fence?.shell === true;
    for (const detail of deadPathsInLine(line, inShell, context)) report(index, "dead-path", detail);
    if (!inShell) continue;
    let input = line;
    // In a console fence only a `$` line, and what it leaves open, is shell; the rest is program output.
    if (fence?.promptOnly === true && shell.idle) {
      if (!/^\s*\$\s/.test(line)) continue;
      input = line.replace(/^\s*\$\s+/, "");
    }
    commands.push(...shell.read(input, index));
  }
  // A function may be defined after a call to it, so calls are filtered once every fence is read.
  for (const { command, line } of commands) {
    if (!functions.has(command) && !context.declared.has(command) && !onPath(command, context)) report(line, "dead-path", `command not on PATH: ${command}`);
  }
  return { violations: violations.sort((a, b) => a.line - b.line), hasIdealResult };
}

/**
 * The arc manifest that speaks for a skill: the one next to its SKILL.md, or for a nested
 * sub-skill without its own, the nearest ancestor member's. The climb stops at the first
 * ancestor that is not a skill, so a pack-level manifest never declares for a member.
 */
function manifestFor(skillDir: string): string | null {
  for (let dir = skillDir; ; dir = dirname(dir)) {
    const path = join(dir, "arc-manifest.yaml");
    if (statOrNull(path) !== null) return path;
    const parent = dirname(dir);
    if (parent === dir || statOrNull(join(parent, "SKILL.md")) === null) return null;
  }
}

/**
 * The external commands a skill declares in its arc manifest (`depends_on.tools[].name`),
 * found by `manifestFor`. No manifest declares none; a manifest that cannot be
 * read or has a malformed `depends_on.tools` fails the check instead of reporting less.
 */
function declaredCommands(skillDir: string): Set<string> {
  const path = manifestFor(skillDir);
  if (path === null) return new Set();
  let manifest: unknown;
  try {
    manifest = Bun.YAML.parse(readText(path));
  } catch (error) {
    if (error instanceof SkillCheckError) throw error;
    throw new SkillCheckError(`cannot parse ${path}: ${describe(error)}`, { cause: error });
  }
  const dependsOn = isRecord(manifest) ? manifest.depends_on : undefined;
  const tools = isRecord(dependsOn) ? dependsOn.tools : undefined;
  if (tools === undefined || tools === null) return new Set();
  if (!Array.isArray(tools)) throw new SkillCheckError(`${path}: depends_on.tools must be a list`);
  return new Set(
    tools.map((tool: unknown) => {
      if (isRecord(tool) && typeof tool.name === "string" && tool.name.trim() !== "") return tool.name.trim();
      throw new SkillCheckError(`${path}: each depends_on.tools entry needs a name`);
    }),
  );
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function posix(path: string): string {
  return path.split(sep).join("/");
}

/** Lint every skill under root against the skill contract. Reads markdown only; never runs skill content. */
export function checkSkills(root: string, options: SkillCheckOptions = {}): SkillCheckReport {
  const kinds = activeKinds(options);
  const kindSet = new Set(kinds);
  const absoluteRoot = resolve(root);
  const context = {
    homeDir: options.homeDir ?? homedir(),
    pathDirs: (options.pathEnv ?? process.env.PATH ?? "").split(delimiter).filter(Boolean),
    commands: new Map<string, boolean>(),
  };
  const skills: string[] = [];
  const violations: SkillViolation[] = [];
  for (const skillDir of findSkillDirs(absoluteRoot)) {
    const skill = posix(relative(absoluteRoot, skillDir)) || ".";
    skills.push(skill);
    let hasIdealResult = false;
    const declared = kindSet.has("dead-path") ? declaredCommands(skillDir) : new Set<string>();
    for (const path of skillMarkdownFiles(skillDir)) {
      const file = posix(relative(absoluteRoot, path));
      const isSkillFile = path === join(skillDir, "SKILL.md");
      // Links resolve from the real file: an installed skill is often a symlink into its pack repository.
      const scan = scanMarkdown(readText(path), isSkillFile, kindSet, { ...context, declared, fileDir: dirname(realPath(path)) });
      if (isSkillFile) hasIdealResult = scan.hasIdealResult;
      violations.push(...scan.violations.map((violation) => ({ skill, file, ...violation })));
    }
    if (!hasIdealResult && kindSet.has("missing-ideal-result")) {
      violations.push({
        skill,
        file: posix(relative(absoluteRoot, join(skillDir, "SKILL.md"))),
        line: 1,
        kind: "missing-ideal-result",
        detail: "SKILL.md has no \"Ideal result\" section",
      });
    }
  }
  return { skills: skills.sort(), violations, kinds };
}

/** Violations per kind, every active kind present. */
export function countByKind(report: SkillCheckReport): Record<SkillViolationKind, number> {
  const counts = Object.fromEntries(SKILL_VIOLATION_KINDS.map((kind) => [kind, 0])) as Record<SkillViolationKind, number>;
  for (const violation of report.violations) counts[violation.kind]++;
  return counts;
}
