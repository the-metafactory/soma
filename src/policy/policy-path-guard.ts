import { existsSync, realpathSync } from "node:fs";
import { homedir } from "node:os";
import { basename, dirname, isAbsolute, join, normalize, resolve } from "node:path";
import { isInsidePath } from "../core/index";
import { RTK_SHELL_SUBCOMMAND } from "./command-runners";
import { FRAGMENT_PLACEHOLDER, skipCommandLeaders } from "./shell-fragments";
import { BACKGROUND_OPERATOR, commandTokens, readShellCommand, REDIRECTS, runsShell, shellSegments, shellStringArgument, skipCommandPrefixes, type NestedCommand } from "./shell-reader";
import type { SomaProtectedPath } from "./types";
import { checkCombinations, isFlag, writtenArguments, type Word } from "./written-arguments";

// ── Default Protected Paths ──
// Paths that should never be destructively modified or deleted by an LLM tool.
// These are Soma's opinionated defaults; operators can override or extend via
// `protectedPaths` in SomaPolicyCheckOptions.

/**
 * Subpaths under `~/.soma` where `modify` is permitted. Exported so the
 * policy.ts root-protection wrapper and the Pi.dev path-guard extension
 * renderer share a single source of truth. Delete remains blocked everywhere
 * under the Soma home (allowedSubpaths is modify-only). See #79.
 */
// soma#329 slice 3: the VSA storage dir moved `isa/` → `vsa/`. Both are allowed
// so a pre-rename home (still on `isa/`, dual-read until the upgrade migration
// renames it) and a migrated home both keep their Verification subtree writable.
export const SOMA_HOME_ALLOWED_MODIFY_SUBPATHS: readonly string[] = Object.freeze(["vsa", "isa", "memory"]);

/**
 * Subpaths under `~/.claude` where `modify` is permitted (working memory and
 * legacy PAI memory layouts). See #79.
 */
export const CLAUDE_HOME_ALLOWED_MODIFY_SUBPATHS: readonly string[] = Object.freeze(["memory", "memories", "PAI/MEMORY"]);

/**
 * Subpaths under `~/.pi` where `modify` is permitted (agent working memory).
 * See #79.
 */
export const PI_HOME_ALLOWED_MODIFY_SUBPATHS: readonly string[] = Object.freeze(["agent/memory"]);

export const SOMA_DEFAULT_PROTECTED_PATHS: readonly SomaProtectedPath[] = Object.freeze([
  // ~/.soma is the Soma portable home. Modify-guarded by default to keep the
  // profile and other private roots safe, but VSA + memory subtrees are the
  // assistant's working surface and must remain writable. Delete remains
  // blocked everywhere under ~/.soma.
  { path: "~/.soma", description: "Soma portable assistant home", allowedSubpaths: [...SOMA_HOME_ALLOWED_MODIFY_SUBPATHS] },
  // Claude Code / PAI home — same shape: protect the root, allow legitimate
  // memory writes (memory/, memories/, PAI/MEMORY/).
  { path: "~/.claude", description: "Claude Code / PAI home", allowedSubpaths: [...CLAUDE_HOME_ALLOWED_MODIFY_SUBPATHS] },
  // Pi.dev home — only the agent's memory subtree is a known write target.
  { path: "~/.pi", description: "Pi.dev home", allowedSubpaths: [...PI_HOME_ALLOWED_MODIFY_SUBPATHS] },
  { path: "~/.config/cortex", description: "Cortex operator config" },
  { path: "~/.config/metafactory", description: "Metafactory ecosystem config" },
  { path: "~/.config/k", description: "kai-launcher config" },
].map((protectedPath) => Object.freeze(protectedPath)));

// ── Destructive Bash Command Detection ──

export const DESTRUCTIVE_COMMANDS = new Set(["rm", "rmdir", "trash", "trash-put", "gtrash"]);

export const DESTRUCTIVE_MOVE_COMMANDS = new Set(["mv"]);

const DESTRUCTIVE_WRITE_COMMANDS = new Set(["cp", "dd", "tee"]);

/** Runners that start a command in their arguments, besides `rtk` and those `skipCommandPrefixes` knows: `bunx trash x`. */
const PROGRAM_RUNNERS = new Set(["npx", "bunx"]);
const SCRIPT_RUNNERS = new Set([...PROGRAM_RUNNERS, "bun", "node"]);

const XARGS_COMMANDS = new Set(["xargs"]);

function expandHomeVariables(path: string): string {
  const home = homedir();
  return path
    .replace(/^\$\{HOME\}(?=\/|$)/, home)
    .replace(/^\$HOME(?=\/|$)/, home);
}

export function expandTilde(path: string): string {
  const expandedEnv = expandHomeVariables(path);
  if (expandedEnv !== path) return expandedEnv;
  if (path === "~") return homedir();
  if (path.startsWith("~/")) return join(homedir(), path.slice(2));
  return path;
}

export function resolvePath(token: string, cwd: string): string {
  const expanded = expandTilde(token);
  return resolve(isAbsolute(expanded) ? expanded : join(cwd, expanded));
}

function findProtectedPath(resolvedPath: string, protectedPaths: readonly SomaProtectedPath[], action: "delete" | "modify", realScopeCache: Map<string, string>, protectedRootCache: Map<string, string>): SomaProtectedPath | undefined {
  const realResolvedPath = realScopePath(resolvedPath, realScopeCache);
  for (const pp of protectedPaths) {
    if (action === "delete" && pp.guardDelete === false) continue;
    if (action === "modify" && pp.guardModify === false) continue;

    const protectedRoot = realProtectedRoot(resolve(expandTilde(pp.path)), realScopeCache, protectedRootCache);
    if (!isInsidePath(realResolvedPath, protectedRoot)) continue;

    // allowedSubpaths only relaxes `modify` (writes/edits). Destructive
    // operations against any descendant of a protected root remain blocked
    // regardless of subpath — `rm -rf ~/.soma/memory` should still fail.
    // Unsafe subpath values (absolute, tilde-prefixed, or `..`-traversing)
    // are silently dropped to prevent escape from the protected root.
    if (action === "modify" && pp.allowedSubpaths && pp.allowedSubpaths.length > 0) {
      const insideAllowed = pp.allowedSubpaths.filter(isSafeAllowedSubpath).some((subpath) => {
        const allowedRoot = realProtectedRoot(resolve(protectedRoot, subpath), realScopeCache, protectedRootCache);
        // Defense in depth: re-verify the resolved allowed root stays inside
        // the protected root even after symlink resolution.
        if (!isInsidePath(allowedRoot, protectedRoot)) return false;
        return isInsidePath(realResolvedPath, allowedRoot);
      });
      if (insideAllowed) continue;
    }

    return pp;
  }

  return undefined;
}

/**
 * Return true iff `subpath` is a safe relative descendant of a protected
 * root: not absolute, no tilde expansion, no `..` traversal after
 * normalization, and non-empty. Defends `allowedSubpaths` (a public option)
 * against operators or callers passing values that would escape the
 * protected root and silently allow all modifies inside it.
 */
function isSafeAllowedSubpath(subpath: string): boolean {
  if (typeof subpath !== "string" || subpath.length === 0) return false;
  if (isAbsolute(subpath)) return false;
  if (subpath.startsWith("~")) return false;
  const normalized = normalize(subpath).replace(/\/+$/, "");
  if (normalized === "" || normalized === "." || normalized === "..") return false;
  if (normalized.startsWith("..")) return false;
  return true;
}

function realProtectedRoot(path: string, realScopeCache: Map<string, string>, protectedRootCache: Map<string, string>): string {
  const cached = protectedRootCache.get(path);
  if (cached) return cached;
  const realPath = realScopePath(path, realScopeCache);
  protectedRootCache.set(path, realPath);
  return realPath;
}

function realScopePath(path: string, realScopeCache: Map<string, string>): string {
  const cached = realScopeCache.get(path);
  if (cached) return cached;

  let cursor = path;
  const suffix: string[] = [];

  while (!existsSync(cursor)) {
    const parent = dirname(cursor);
    if (parent === cursor) return path;
    suffix.unshift(cursor.slice(parent.length + 1));
    cursor = parent;
  }

  try {
    const realCursor = realpathSync(cursor);
    const realPath = suffix.length > 0 ? resolve(realCursor, ...suffix) : realCursor;
    realScopeCache.set(path, realPath);
    return realPath;
  } catch {
    return path;
  }
}

export interface SomaBashCommandParseResult {
  command: string;
  targetPaths: string[];
}

interface CommandLine {
  /** The command and its arguments. */
  words: Word[];
  /** The files its redirects write. */
  writes: string[];
}

function withoutRunners(tokens: string[], runners: ReadonlySet<string>): string[] {
  const start = skipCommandPrefixes(tokens);
  const isRunner = runners.has(tokens[start]) || (tokens[start] === "rtk" && !RTK_SHELL_SUBCOMMAND.test(tokens.at(start + 1) ?? ""));
  return isRunner ? withoutRunners(tokens.filter((_, index) => index !== start), runners) : tokens;
}

function argumentsIn({ text }: NestedCommand): string[] {
  const { segments } = readShellCommand(text, { isNested: true, tokenize: commandTokens });
  return segments.flatMap(({ tokens, nested }) => {
    const { words } = commandLine(tokens, nested);
    return words.slice(1).filter(({ token }) => !isFlag(token)).flatMap(({ paths }) => paths);
  });
}

/** One or two plain words after `basename`: no option, no glob, nothing the shell expands except a leading `~/`. */
const PLAIN_BASENAME = /^[ \t]*basename[ \t]+(["']?)((?:~\/)?[\w./@%+:,][\w./@%+:,-]*)\1(?:[ \t]+(["']?)([\w./@%+:,][\w./@%+:,-]*)\3)?[ \t]*$/u;

/** What `basename PATH [SUFFIX]` prints, or undefined when the text is anything more than that in plain words. `~` and `..` names count as not known. */
function printedBasename(text: string): string | undefined {
  const match = PLAIN_BASENAME.exec(text);
  if (match === null) return undefined;
  const path = match[2].replace(/\/+$/u, "") || "/";
  const name = path === "/" ? path : path.slice(path.lastIndexOf("/") + 1);
  if (name === "~" || name.startsWith("..")) return undefined;
  const suffix = match.at(4) ?? "";
  return name !== suffix && name.endsWith(suffix) ? name.slice(0, name.length - suffix.length) : name;
}

/** Puts each known name where its `$(…)` stands. The arguments of every other `$(…)` count as paths of the word. */
function readWord(token: string, inner: readonly NestedCommand[]): Word {
  const [start, ...rest] = token.split(FRAGMENT_PLACEHOLDER);
  const names = rest.map((_, index) => (index < inner.length ? printedBasename(inner[index].text) : undefined));
  const word = start + rest.map((text, index) => (names[index] ?? FRAGMENT_PLACEHOLDER) + text).join("");
  return { token: word, paths: [word, ...inner.filter((_, index) => names[index] === undefined).flatMap(argumentsIn)] };
}

/** `nested` holds the text of each `$(…)` in the tokens, in their order. */
function commandLine(tokens: readonly string[], nested: readonly NestedCommand[]): CommandLine {
  const inner = [...nested];
  const words: Word[] = [];
  const writes: string[] = [];
  let redirect: string | undefined;
  for (const token of tokens) {
    const word = readWord(token, inner.splice(0, token.split(FRAGMENT_PLACEHOLDER).length - 1));
    if (redirect !== undefined) {
      if (redirect !== "<") writes.push(...word.paths);
      redirect = undefined;
    } else if (REDIRECTS.has(token)) {
      redirect = token;
    } else {
      words.push(word);
    }
  }
  return { words: words.slice(skipCommandPrefixes(words.map(({ token }) => token))), writes };
}

function resolveGlobPath(token: string, cwd: string): string {
  if (!token.includes("*")) return resolvePath(token, cwd);
  const base = token.replace(/\/\*.*$/, "");
  return base ? resolvePath(base, cwd) : cwd;
}

const VALUE_TAKING_FLAGS = new Set(["-t", "--target-directory", "-S", "--suffix", "--trash-dir"]);

function targetDirectoryArg(args: readonly Word[]): string[] | undefined {
  for (const [index, { token, paths }] of args.entries()) {
    if (token === "-t" || token === "--target-directory") return args.at(index + 1)?.paths;
    if (token.startsWith("--target-directory=")) return [token.slice("--target-directory=".length), ...paths.slice(1)];
  }
  return undefined;
}

function pathArguments(args: readonly Word[]): Word[] {
  const paths: Word[] = [];
  let parseFlags = true;
  for (let i = 0; i < args.length; i++) {
    const { token } = args[i];
    if (parseFlags && token === "--") {
      parseFlags = false;
      continue;
    }
    if (parseFlags && isFlag(token)) {
      if (VALUE_TAKING_FLAGS.has(token)) i++;
      continue;
    }
    paths.push(args[i]);
  }
  return paths;
}

function isDestructive(name: string): boolean {
  return DESTRUCTIVE_COMMANDS.has(name) || DESTRUCTIVE_MOVE_COMMANDS.has(name) || DESTRUCTIVE_WRITE_COMMANDS.has(name);
}

/** The paths a command deletes, moves or writes by its arguments. */
function argumentTargets([command, ...args]: readonly Word[], cwd: string): string[] {
  const name = basename(command.token);
  if (XARGS_COMMANDS.has(name)) {
    const start = args.findIndex(({ token }) => isDestructive(basename(token)));
    return start === -1 ? [] : argumentTargets(args.slice(start), cwd);
  }
  if (name === "find") {
    if (!args.some(({ token }) => token === "-delete" || token === "-exec")) return [];
    const paths = args.filter(({ token }) => token !== "-H" && token !== "-L" && token !== "-P");
    const firstFlag = paths.findIndex(({ token }) => isFlag(token));
    return paths.slice(0, firstFlag).flatMap((word) => word.paths).map((path) => resolvePath(path, cwd));
  }
  const written = writtenArguments(name, args);
  if (written !== undefined) return written.map((path) => resolvePath(path, cwd));
  if (!isDestructive(name)) return [];
  if (name === "dd") return args.filter(({ token }) => token.startsWith("of=")).flatMap(({ token, paths }) => [token.slice("of=".length), ...paths.slice(1)]).map((path) => resolvePath(path, cwd));

  const paths = pathArguments(args);
  if (DESTRUCTIVE_COMMANDS.has(name)) return paths.flatMap((word) => word.paths).map((path) => resolveGlobPath(path, cwd));
  const copied = name === "cp" ? targetDirectoryArg(args) ?? paths.slice(-1).flatMap((word) => word.paths) : paths.flatMap((word) => word.paths);
  return copied.map((path) => resolvePath(path, cwd));
}

/** The `&1` of `2>&1`, which names no file. */
const DESCRIPTOR = /^&(?:\d+-?|-)$/u;

/** A folder the shell may stand in, or undefined when the text does not say which. */
type Folder = string | undefined;

/** The folder the system reads `path` as: each link is followed before the `..` behind it. `cd -P` leads there. */
function physicalFolder(path: string): string {
  return path.split("/").reduce((at, part) => {
    const next = join(at, part);
    return existsSync(next) ? realpathSync(next) : next;
  }, "/");
}

/** The folders the shell may stand in after a command that succeeds. One is undefined when the text does not say: `cd "$D"`, `cd -`, `popd`. */
function foldersAfter([command, ...args]: readonly Word[], folder: Folder): Folder[] {
  if (command.token === "popd") return [undefined];
  if (command.token !== "cd" && command.token !== "pushd") return [folder];
  const operands = args.filter(({ token }) => !/^-(?:-|[LP]+)$/u.test(token));
  if (operands.length === 0 && command.token === "cd") return [homedir()];
  if (operands.length !== 1) return [undefined];
  const entered = expandTilde(operands[0].token);
  if (/^[-+~]|[$`*?[{]/u.test(entered)) return [undefined];
  if (folder === undefined && !isAbsolute(entered)) return [undefined];
  const path = isAbsolute(entered) ? entered : `${folder}/${entered}`;
  // The last of `-L` and `-P` holds.
  const isPhysical = args.filter((word) => !operands.includes(word)).map(({ token }) => token).join("").replaceAll("-", "").endsWith("P");
  if (isPhysical) return [physicalFolder(path)];
  const logical = resolve(path);
  if (!path.includes("..") || existsSync(logical)) return [logical];
  // Without a folder of that name, the shell tries the physical one.
  const physical = physicalFolder(path);
  return existsSync(physical) ? [logical, physical] : [logical];
}

/** In how many folders a command may stand. Each `cd a` that may fail can double them. More throws, so the guard refuses the call. */
const MAX_FOLDERS = 64;

/** How deep commands may stand inside each other. Deeper throws, so the guard refuses the call. */
const MAX_NESTED_COMMANDS = 32;

/** The command makes a script: `cat <<'E' > x.sh … chmod +x x.sh`. */
const WRITES_SCRIPT = /^#!.*sh\b|\bchmod\b/mu;

/** `bun` reads a `.sh` file as shell. A script behind the first one is an argument. */
function runsShellWithBun(tokens: readonly string[]): boolean {
  const start = tokens.findIndex((token) => basename(token) === "bun");
  return start !== -1 && tokens.slice(start).find((token) => /\.(?:sh|[cm]?[jt]sx?)$/u.test(token))?.endsWith(".sh") === true;
}

export function parseBashDestructivePaths(command: string, cwd: string): SomaBashCommandParseResult {
  if (runsShell(command) || WRITES_SCRIPT.test(command)) return parsePaths(command, cwd, true).result;
  const { result, runsScript } = parsePaths(command, cwd, false);
  return runsScript ? parsePaths(command, cwd, true).result : result;
}

/** What the shell starts itself. In `bun x.ts` that is `bun`, which reads `x.ts` as JavaScript. */
function startedPrograms(tokens: string[]): string[] {
  return commandLine(withoutRunners(tokens, PROGRAM_RUNNERS), []).words.slice(0, 1).map(({ token }) => basename(token));
}

/** With `reachesShell`, a shell or a script in the command may run any heredoc's text. */
function parsePaths(command: string, cwd: string, reachesShell: boolean): { result: SomaBashCommandParseResult; runsScript: boolean } {
  const names: string[] = [];
  const commands: string[][] = [];
  const arrange = (tokens: string[]): string[] => {
    commands.push(tokens);
    return withoutRunners(tokens, SCRIPT_RUNNERS);
  };
  const targetPaths = new Set<string>();
  const realPaths = new Map<string, string>();
  const physicalFolders = new Map<string, string>();
  /** The shell keeps the name of a link it entered, but the system reads `../x` from the folder the link names. Both count where they differ. */
  const targetsIn = (folder: string, targetsFrom: (folder: string) => string[]): string[] => {
    const named = targetsFrom(folder);
    if (named.length === 0) return named;
    const physical = physicalFolders.get(folder) ?? physicalFolder(folder);
    physicalFolders.set(folder, physical);
    if (physical === folder) return named;
    return [...named, ...targetsFrom(physical).filter((path, index) => realScopePath(path, realPaths) !== realScopePath(named[index], realPaths))];
  };
  let combinations = 0;
  /** Counts what `given` arguments write in each folder. A path beyond one for each argument is a combination. */
  const addTargets = (folders: ReadonlySet<Folder>, given: number, targetsFrom: (folder: string) => string[]): void => {
    let found = 0;
    for (const folder of folders) {
      const targets = targetsIn(folder ?? cwd, targetsFrom);
      found += targets.length;
      checkCombinations(combinations + found - given);
      for (const path of targets) targetPaths.add(path);
    }
    combinations += Math.max(0, found - given);
  };
  const seen = new Set<string>();
  /** `start` holds the folders the text may run in. Where one is not known, relative paths count from `cwd`. */
  const visit = (text: string, start: ReadonlySet<Folder>, depth: number): void => {
    if (depth > MAX_NESTED_COMMANDS) throw new Error("The command nests other commands too deeply to be judged.");
    const place = [...start, text].join("\0");
    if (seen.has(place)) return;
    seen.add(place);
    // The reader drops the reserved words before each command, and the `!` with them.
    let isNegated: boolean[] = [];
    const tokenize = (outer: string): string[] => {
      const tokens = commandTokens(outer);
      isNegated = shellSegments(tokens).map(({ tokens: words }) => words.slice(0, words.length - skipCommandLeaders(words).tokens.length).includes("!"));
      return tokens;
    };
    const { segments, nested } = readShellCommand(text, { isNested: depth > 0 || reachesShell, reachesShell, tokenize, arrange });
    const payloads: { text: string; folders: ReadonlySet<Folder> }[] = [];
    const foldersOf = new Map<NestedCommand, ReadonlySet<Folder>>();
    // A `cd` may fail. What `&&` joins to it runs only in the folder it enters, and anything behind that in either.
    let folders = start;
    let possible = start;
    let beforeList = start;
    let entered = start;
    for (const [index, segment] of segments.entries()) {
      const { words, writes } = commandLine(segment.tokens, segment.nested);
      for (const inner of segment.nested) foldersOf.set(inner, folders);
      const args = words.flatMap(({ paths }) => paths);
      const payload = shellStringArgument(args);
      if (payload !== undefined) {
        // `bash -c 'rm "$1"' _ x` hands `x` to the payload. In `nested` it stands without its arguments.
        payloads.push({ text: args.includes(payload) ? args.slice(args.indexOf(payload)).join(" ") : payload, folders });
      } else if (words.length > 0) {
        names.push(basename(words[0].token));
        addTargets(folders, args.length, (folder) => argumentTargets(words, folder));
      }
      // The `&1` of `2>&1` stays a target: the execute-phase check of `soma-algorithm` still counts it (#1537).
      addTargets(folders, writes.length, (folder) => writes.map((path) => resolvePath(path, DESCRIPTOR.test(path) ? cwd : folder)));
      // Each part of a pipe runs in a subshell, and so does a list that ends in `&`.
      if (segment.operatorAfter === "|") continue;
      // Behind `||` a command may be skipped. The last part of a pipe runs in the shell itself in zsh, and in a subshell in bash.
      // Behind `! cd a &&` the `cd` has failed.
      const kept = isNegated[index] || (index > 0 && /^\|\|?$/u.test(segments[index - 1].operatorAfter ?? "")) ? folders : [];
      if (words.length > 0) folders = new Set([...kept, ...[...folders].flatMap((folder) => foldersAfter(words, folder))]);
      possible = new Set([...possible, ...folders]);
      entered = new Set([...entered, ...folders]);
      if (entered.size > MAX_FOLDERS) throw new Error("The command changes its folder too often to be judged.");
      if (segment.operatorAfter === "&&") continue;
      if (segment.operatorAfter === BACKGROUND_OPERATOR) possible = beforeList;
      if (segment.operatorAfter !== "||") beforeList = possible;
      folders = possible;
    }
    for (const [index, inner] of nested.entries()) {
      if (inner.isData && !reachesShell) continue;
      // The commands inside a heredoc's text follow it in `nested`.
      let next = index;
      const filled = inner.text.replaceAll(FRAGMENT_PLACEHOLDER, (placeholder) => (nested.at(++next) ? `$(${nested[next].text})` : placeholder));
      // A heredoc's text belongs to no segment, so it counts in every folder the command enters.
      const runsIn = foldersOf.get(inner) ?? entered;
      payloads.push({ text: inner.text, folders: runsIn }, { text: filled, folders: runsIn });
    }
    for (const payload of payloads) visit(payload.text, payload.folders, depth + 1);
  };
  visit(command, new Set([cwd]), 0);
  // `cat <<'E' > x … ./x` runs the text too, when `x` was executable before.
  const written = new Set([...targetPaths].map((path) => basename(path)));
  return {
    result: { command: names.at(0) ?? "", targetPaths: [...targetPaths] },
    runsScript: commands.some((tokens) => runsShellWithBun(tokens) || startedPrograms(tokens).some((name) => written.has(name))),
  };
}

export interface SomaPathGuardOptions {
  targetPaths: string[];
  cwd: string;
  protectedPaths?: readonly SomaProtectedPath[];
  action: "delete" | "modify";
}

export interface SomaPathGuardResult {
  blocked: boolean;
  matchedPaths: string[];
  matchedDescriptions: string[];
}

export function evaluatePathGuard(options: SomaPathGuardOptions): SomaPathGuardResult {
  const protectedPaths = options.protectedPaths ?? SOMA_DEFAULT_PROTECTED_PATHS;
  const realScopeCache = new Map<string, string>();
  const protectedRootCache = new Map<string, string>();
  const matchedPaths: string[] = [];
  const matchedDescriptions: string[] = [];

  for (const target of options.targetPaths) {
    const resolvedTarget = resolvePath(target, options.cwd);
    const match = findProtectedPath(resolvedTarget, protectedPaths, options.action, realScopeCache, protectedRootCache);
    if (match) {
      matchedPaths.push(resolvedTarget);
      matchedDescriptions.push(match.description ? `${match.path} (${match.description})` : match.path);
    }
  }

  return {
    blocked: matchedPaths.length > 0,
    matchedPaths,
    matchedDescriptions,
  };
}
