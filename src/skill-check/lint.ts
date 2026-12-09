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

function commandsInShellLine(line: string, promptOnly: boolean): string[] {
  if (promptOnly && !/^\s*\$\s/.test(line)) return [];
  const body = line.replace(/^\s*\$\s+/, "");
  if (!body.trim() || body.trim().startsWith("#")) return [];
  const commands: string[] = [];
  for (const segment of body.split(/&&|\|\||;|\|/)) {
    const words = segment.trim().split(/\s+/).filter(Boolean);
    const first = words.find((word) => !/^[A-Za-z_][A-Za-z0-9_]*=/.test(word));
    if (!first || SHELL_WORDS.has(first) || PLACEHOLDER.test(first) || first.includes("/") || /^[-#"'(\\]/.test(first)) continue;
    if (!/^[a-z][\w.+-]*[\w+]$|^[a-z]$/.test(first)) continue;
    commands.push(first);
  }
  return commands;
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
  let fence: { char: string; length: number; shell: boolean; promptOnly: boolean } | null = null;
  let heredoc: string | null = null;
  let continued = false;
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
      heredoc = null;
      continued = false;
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
    const model = routeNotesLevel !== null ? null : MODEL_NAME.exec(line);
    if (model) report(index, "model-name", `model name "${model[0]}" outside a Route notes section`);
    if (!kinds.has("dead-path")) continue;
    const inShell = fence?.shell === true;
    for (const detail of deadPathsInLine(line, inShell, context)) report(index, "dead-path", detail);
    if (!inShell) continue;
    if (heredoc !== null) {
      if (line.trim() === heredoc) heredoc = null;
      continue;
    }
    if (!continued) {
      for (const command of commandsInShellLine(line, fence?.promptOnly === true)) {
        if (!onPath(command, context)) report(index, "dead-path", `command not on PATH: ${command}`);
      }
    }
    heredoc = /<<-?\s*['"]?(\w+)['"]?/.exec(line)?.[1] ?? null;
    continued = line.trimEnd().endsWith("\\");
  }
  return { violations, hasIdealResult };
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
    for (const path of skillMarkdownFiles(skillDir)) {
      const file = posix(relative(absoluteRoot, path));
      const isSkillFile = path === join(skillDir, "SKILL.md");
      // Links resolve from the real file: an installed skill is often a symlink into its pack repository.
      const scan = scanMarkdown(readText(path), isSkillFile, kindSet, { ...context, fileDir: dirname(realPath(path)) });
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
