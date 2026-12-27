/**
 * The typed shell-and-target policy core: one producer of policy targets for
 * every substrate. The tool-call guard runs it with the descriptor
 * `tool-dialects.ts` names for the call's substrate.
 *
 * The descriptor carries ONLY the adapter's relative path-prefix lists and its
 * tool-name / input-key mappings. Everything else is unconditional core
 * behavior that no descriptor can reach or disable:
 *
 *   - Windows-aware path matching (absolute-root detection, separator and case
 *     normalization, 8.3 short-name canonicalization) is the one true
 *     behavior. POSIX paths are unaffected; the normalization is a superset.
 *   - The fail-closed architecture — the unknown-verb-touching-private-path
 *     deny default, the no-silent-pass backstop, the read-only allowlist —
 *     lives here. An empty descriptor still denies through the absolute
 *     `config.policyMarkers` resolution path.
 *
 * The core never reads the process cwd (AGENTS.md): the hook payload names the
 * session directory, and the normalizer falls back to `.` — the hook process
 * directory — only when a payload omits `cwd`.
 */
import { existsSync, realpathSync } from "node:fs";
import { hostname } from "node:os";
import { dirname, isAbsolute, resolve } from "node:path";
import { hasSomaPolicyPrivateMarker } from "./policy-marker";
import { DESTRUCTIVE_COMMANDS } from "./policy-path-guard";
import type { SomaPolicyTargetConfig } from "./policy-targets";
import { readShellCommand, runsShell } from "./shell-reader";
import { skipCommandLeaders, splitShellFragments } from "./shell-fragments";
import type { SomaPolicyBatchTarget } from "./types";

/** One relative path prefix an adapter treats as private or protected. */
export interface AdapterPolicyPathPrefix {
  /** Posix relative prefix, no trailing slash — `.soma`, `.claude`, `.codex/memories`. */
  readonly path: string;
  /** Whether the exact bare token (no trailing path) matches too. */
  readonly bare: boolean;
}

/** The relative-prefix predicate matrix of one adapter. */
export interface ShellPolicyPathDescriptor {
  readonly privatePathPrefixes: readonly AdapterPolicyPathPrefix[];
  readonly protectedPathPrefixes: readonly AdapterPolicyPathPrefix[];
}

/** How one substrate tool's payload becomes policy targets. */
export const HOOK_TOOL_KINDS = ["write", "edit", "multi-edit", "apply-patch", "shell"] as const;

export type HookToolKind = (typeof HOOK_TOOL_KINDS)[number];

/** The payload key names one substrate uses, in its own order of preference. */
export interface AdapterPolicyToolKeys {
  /** Payload-level key carrying the tool name (`tool_name` on codex, `toolName` on grok). */
  readonly toolName: readonly string[];
  /** Payload-level key carrying the tool input: an object, or a patch string for `apply_patch`. */
  readonly toolInput: readonly string[];
  /** Input keys naming the destination path. */
  readonly filePath: readonly string[];
  /** Input keys naming the private source of a transfer. */
  readonly sourcePath: readonly string[];
  /** Input keys carrying written content. */
  readonly content: readonly string[];
  /** Input keys carrying an edit's replacement text. */
  readonly editContent: readonly string[];
  /** Input keys carrying a shell command. */
  readonly command: readonly string[];
}

/**
 * Everything an adapter may state about itself. The tool-name map and the key
 * lists are the whole surface: a tool the map does not name produces no
 * targets, and no value here turns off the fail-closed passes.
 */
export interface AdapterPolicyTargetDescriptor extends ShellPolicyPathDescriptor {
  /** Substrate tool name → the payload shape the hook extracts policy targets from. */
  readonly targetExtractors: Readonly<Record<string, HookToolKind | undefined>>;
  /** Substrate tool names whose payload is an inbound read of an untrusted root. */
  readonly inboundTargetExtractors: readonly string[];
  readonly keys: AdapterPolicyToolKeys;
  /** The file a tool opens for a path the model wrote, when it is not the path as written. */
  readonly toolPath?: (written: string, homeDir?: string) => string;
}

/** The config the substrate hook writes to `soma-lifecycle.config.json`. */
export interface ShellPolicyTargetConfig extends SomaPolicyTargetConfig {
  readonly privateRoots?: readonly string[];
}

/** One shell command and the directory it runs in. */
export interface ShellPolicyCommandContext {
  readonly command: string;
  readonly cwd: string;
}

export type ShellPolicyTargetExtractor = (
  config: ShellPolicyTargetConfig,
  context: ShellPolicyCommandContext,
) => SomaPolicyBatchTarget[];

/** The extractor set one adapter's shipped hook imports. */
export interface AdapterPolicyTargets {
  readonly extractShellTarget: ShellPolicyTargetExtractor;
  readonly extractWriteTargets: (config: ShellPolicyTargetConfig, input: Record<string, unknown>) => SomaPolicyBatchTarget[];
  readonly extractInboundContentTargets: (config: ShellPolicyTargetConfig, input: Record<string, unknown>) => SomaPolicyBatchTarget[];
  readonly shouldCheckPolicyTarget: (config: ShellPolicyTargetConfig, target: SomaPolicyBatchTarget) => boolean;
}

export function hasSomaPolicyMarker(config: ShellPolicyTargetConfig, content: string | undefined): boolean {
  return config.policyMarkers.some((marker) => hasSomaPolicyPrivateMarker(content, marker));
}

export function policyRelevantContent(config: ShellPolicyTargetConfig, content: string | undefined): string {
  if (!hasSomaPolicyMarker(config, content)) return "";
  return (content ?? "")
    .split("\n")
    .filter((line) => hasSomaPolicyMarker(config, line))
    .join("\n");
}

function hasPotentialPrivateSourceReference(config: ShellPolicyTargetConfig, content: string | undefined): boolean {
  if (!content) return false;
  if (hasSomaPolicyMarker(config, content)) return true;
  return config.policyMarkers.some((marker) => marker.startsWith("/") && content.includes(marker.slice(marker.lastIndexOf("/"))));
}

function normalizeSeparators(path: string): string {
  return path.replace(/\\/g, "/");
}

// pwsh accepts Windows 8.3 short-name components
// (`C:\Users\KYLELI~1\.soma\memory\WORK`, `C:\PROGRA~1\...`). They resolve to
// the same private file at runtime, but left literal they never prefix-match
// the long-form policy markers: zero targets, ALLOWED. Canonicalize BOTH the
// candidate path AND the marker root before comparing (isUnderRoot) so any mix
// of short and long forms folds to one shape; policy-path-guard.ts's own
// realScopePath already canonicalizes both sides, so the extractor's
// RECOGNITION must too or it never emits a target for the engine to deny.
//
// realpathSync only resolves an EXISTING path, so walk to the longest existing
// ancestor (`~/.soma` when `~/.soma/memory/WORK` is not yet created),
// canonicalize it (expands every 8.3 component), then re-append the remainder.
// The `~\d` guard keeps every ordinary long-form path on the untouched fast
// path — fs is never consulted, so non-Windows and long-only paths are
// byte-identical to before. Memoized because isUnderRoot is hot.
const SHORT_NAME_COMPONENT = /~\d/u;
const shortPathCanonCache = new Map<string, string | null>();

/** A path component that is gone rather than unreadable: ENOENT and ENOTDIR. */
function isMissingPathError(error: unknown): boolean {
  const code = typeof error === "object" && error !== null && "code" in error ? (error as { code?: unknown }).code : undefined;
  return code === "ENOENT" || code === "ENOTDIR";
}

/**
 * The long form of a path carrying an 8.3 short-name component, or null when
 * its ancestor exists but cannot be resolved. A missing ancestor (a racing
 * unlink) keeps the lexical spelling: nothing is left to read at that path.
 */
function canonicalizeShortPath(path: string): string | null {
  if (process.platform !== "win32") return path;
  if (!SHORT_NAME_COMPONENT.test(path)) return path;
  if (shortPathCanonCache.has(path)) return shortPathCanonCache.get(path) ?? null;

  let cursor = path;
  const suffix: string[] = [];
  while (!existsSync(cursor)) {
    const parent = dirname(cursor);
    if (parent === cursor) {
      shortPathCanonCache.set(path, path);
      return path;
    }
    suffix.unshift(cursor.slice(parent.length + 1));
    cursor = parent;
  }

  let result: string | null;
  try {
    const realCursor = realpathSync.native(cursor);
    result = suffix.length > 0 ? resolve(realCursor, ...suffix) : realCursor;
  } catch (error) {
    // The ancestor existed at the `existsSync` above, so a missing-path code
    // means it was removed under us and the lexical spelling is all that is
    // left. Any other code (a permission wall, a link loop) is a real fault:
    // returning the lexical path would make the compare below miss the private
    // root and silently allow the read, so the caller is told "unresolvable"
    // and keeps the gate closed.
    result = isMissingPathError(error) ? path : null;
  }
  shortPathCanonCache.set(path, result);
  return result;
}

function isUnderRootLiteral(path: string, root: string): boolean {
  let normalizedPath = normalizeSeparators(path);
  let normalizedRoot = normalizeSeparators(root).replace(/\/+$/u, "");
  // Windows filesystems are case-INSENSITIVE — `C:\Users\Kyle\.SOMA` and
  // `C:\Users\Kyle\.soma` are the same directory, and realpathSync.native
  // returns the on-disk casing, which may differ from a config marker's.
  if (process.platform === "win32") {
    normalizedPath = normalizedPath.toLowerCase();
    normalizedRoot = normalizedRoot.toLowerCase();
  }
  return normalizedPath === normalizedRoot || normalizedPath.startsWith(`${normalizedRoot}/`);
}

export function isUnderRoot(path: string, root: string): boolean {
  // Fast path: a literal (separator/case-normalized) compare with NO fs access.
  // It handles every case where both sides already use the same form — the
  // overwhelming majority, including all long-form production paths.
  if (isUnderRootLiteral(path, root)) return true;
  // Only pay the 8.3 canonicalization fs cost when the literal compare missed
  // AND a short-name component is present on either side.
  if (process.platform !== "win32") return false;
  if (!SHORT_NAME_COMPONENT.test(path) && !SHORT_NAME_COMPONENT.test(root)) return false;
  const realPath = canonicalizeShortPath(path);
  const realRoot = canonicalizeShortPath(root);
  // A side that could not be resolved has no long form to compare. Answering
  // "under the root" keeps the gate closed: an unresolvable short name must
  // not read as a distinct, allowed path.
  if (realPath === null || realRoot === null) return true;
  return isUnderRootLiteral(realPath, realRoot);
}

export function resolveToolPath(path: string, cwd: string): string {
  return isAbsolute(path) ? path : resolve(cwd, path);
}

function somaHomeParent(config: ShellPolicyTargetConfig): string {
  const home = normalizeSeparators(config.somaHome);
  if (home.endsWith("/.soma")) return config.somaHome.slice(0, -"/.soma".length);
  return process.env.HOME ?? process.env.USERPROFILE ?? "";
}

// pwsh's shell emits backslash separators and Windows home spellings by
// default. Normalize a token to forward slashes and fold the Windows home
// forms into the canonical `$HOME/` shape so every private-path check below
// fires on the spellings the model actually produces. `~\.soma\...` and
// `$HOME\.soma\...` evaded the policy without it.
//
// The fold list must cover every spelling pwsh resolves to the home dir:
// `${env:USERPROFILE}` (brace), `$env:HOMEPATH`, and the
// `$env:HOMEDRIVE$env:HOMEPATH` concatenation all resolve to the home dir at
// runtime; left unfolded they fell through to a literal relative path, matched
// no absolute marker, and let a private file egress with zero extractor
// targets. The `\{?…\}?` makes the braces optional so one rule covers
// `$env:X` and `${env:X}`; the `(?=\/|$)` lookahead keeps `$env:USERPROFILEX`
// from mis-folding.
function normalizeShellPathToken(token: string): string {
  const slashed = token.replace(/\\/gu, "/");
  return slashed
    // HOMEDRIVE+HOMEPATH concatenation first (most specific), bare or braced.
    .replace(/^\$\{?env:HOMEDRIVE\}?\$\{?env:HOMEPATH\}?(?=\/|$)/iu, "$HOME")
    // USERPROFILE / HOMEPATH / HOME, bare `$env:` or braced `${env:}`.
    .replace(/^\$\{?env:USERPROFILE\}?(?=\/|$)/iu, "$HOME")
    .replace(/^\$\{?env:HOMEPATH\}?(?=\/|$)/iu, "$HOME")
    .replace(/^\$\{?env:HOME\}?(?=\/|$)/iu, "$HOME")
    .replace(/^%USERPROFILE%(?=\/|$)/iu, "$HOME")
    .replace(/^%HOMEPATH%(?=\/|$)/iu, "$HOME");
}

function resolveShellPath(config: ShellPolicyTargetConfig, rawPath: string, cwd: string): string {
  const path = normalizeShellPathToken(rawPath);
  if (path.startsWith("~/.soma")) {
    return `${config.somaHome}${path.slice("~/.soma".length)}`;
  }

  const home = somaHomeParent(config);
  if (home && path.startsWith("$HOME/")) {
    return `${home}/${path.slice("$HOME/".length)}`;
  }
  if (home && path.startsWith("${HOME}/")) {
    return `${home}/${path.slice("${HOME}/".length)}`;
  }
  if (home && path.startsWith("~/")) {
    return `${home}/${path.slice(2)}`;
  }

  // Non-home forms: resolve the ORIGINAL token so absolute Windows paths
  // (`C:\...`) keep their native shape for the under-root checks.
  return resolveToolPath(rawPath, cwd);
}

function cleanShellToken(token: string): string {
  return token.replace(/^[<>"']+|[>"']+$/gu, "");
}

/**
 * Operators that may be glued to an adjacent token. `>` / `>>` are
 * within-statement redirects (recovered by redirectionTarget), and `<` stands
 * for every input redirect, so its operand is never read as a path argument;
 * `;` / `&&` / `||` / `|` are statement/pipeline separators that shellSegments
 * treats as segment boundaries. Kept verbatim as standalone tokens.
 */
const SHELL_OPERATORS = new Set(["&&", "||", ";", "|", ">>", ">", "<"]);

/**
 * An unquoted operator glued to a token must be split out so the structure is
 * recoverable instead of hidden inside one opaque token. `secret>public.txt`
 * tokenizes to [secret, >, public.txt]; `echo x;Copy-Item <priv> <pub>`
 * otherwise tokenizes `x;Copy-Item` as one token, collapses to a single
 * segment led by the read-only verb `echo`, and is skipped by every pass and
 * the fail-closed backstop. Quoted tokens never reach here, so a separator
 * inside a quoted path is preserved. A lone `&` (the pwsh call operator) is
 * intentionally not split.
 */
function splitOperatorToken(token: string): string[] {
  if (!token) return [token];
  // The capturing group keeps the operators as tokens; two-char operators
  // (`&&` / `||` / `>>`) precede their single-char forms so they win.
  return token.replace(/>\|/gu, ">").replace(/<+/gu, "<").split(/(&&|\|\||>>|;|\||>|<)/u).filter((piece) => piece !== "");
}

/** A capture group that did not participate reads as undefined, not empty. */
function captureGroup(match: RegExpExecArray, index: number): string | undefined {
  const group: unknown = match[index];
  return typeof group === "string" ? group : undefined;
}

function tokenizeShellCommand(command: string, newlineSeparates = false): string[] {
  const tokens: string[] = [];
  for (const match of command.matchAll(/"([^"]*)"|'([^']*)'|\n|[^\s]+/gu)) {
    if (match[0] === "\n") {
      if (newlineSeparates) tokens.push(";");
      continue;
    }
    const first = captureGroup(match, 1);
    const second = captureGroup(match, 2);
    const quoted = first !== undefined || second !== undefined;
    const raw = first ?? second ?? match[0];
    if (quoted) {
      const cleaned = cleanShellToken(raw);
      if (cleaned) tokens.push(cleaned);
      continue;
    }
    for (const piece of splitOperatorToken(raw)) {
      // Keep operators verbatim: cleanShellToken would strip a bare `>` to
      // empty, hiding the redirect/separator from the segmenter.
      if (SHELL_OPERATORS.has(piece)) {
        tokens.push(piece);
      } else {
        const cleaned = cleanShellToken(piece);
        if (cleaned) tokens.push(cleaned);
      }
    }
  }
  return tokens;
}

/**
 * Descriptor prefix matching. The predicate matrix is deliberately uneven, so
 * each entry carries its own bare-match semantics:
 *   - `bare: true` entries also match the exact bare token (no trailing path)
 *     — a bare `.soma` is private, a bare `.claude` is protected.
 *   - every entry matches `<path>/...` and the `./`-glued `./<path>/...`
 *     variant.
 * A bare `.grok/skills/soma` token historically matched only the PROTECTED
 * check, never the private one — the descriptor reproduces that with
 * `bare: false` on the private entry and `bare: true` on the protected one.
 * Mirrors isUnderRootLiteral: Windows filesystems are case-INSENSITIVE, so
 * `.SOMA` and `.soma` are the same directory and a case-variant spelling must
 * not slip the relative leg. POSIX stays exact-case — there `.SOMA` really is
 * a different path.
 */
function matchesRelativePathPrefix(token: string, entry: AdapterPolicyPathPrefix): boolean {
  const fold = process.platform === "win32";
  const candidate = fold ? token.toLowerCase() : token;
  const prefix = fold ? entry.path.toLowerCase() : entry.path;
  if (entry.bare && candidate === prefix) return true;
  return candidate.startsWith(`${prefix}/`) || candidate.startsWith(`./${prefix}/`);
}

/**
 * A private reference glued behind a non-path prefix (`@.soma/…`,
 * `@./.soma/…`, `@~/.soma/…`, `@$HOME/.soma/…`, `@%USERPROFILE%/.soma/…`,
 * `@${env:USERPROFILE}/.soma/…`) defeats both the per-token relative match
 * (the token starts with the glue char, not the anchor) and
 * `resolveShellPath`'s `^`-anchored home normalizers, so it resolved under no
 * root and ALLOWED. Strip a single LEADING run of non-path "glue" chars (`@`,
 * `"`, `'`, `(`, `=`, …) and re-run the SAME resolvers on the remainder —
 * closing every home-anchor spelling through normalizeShellPathToken instead
 * of re-encoding each one here. The kept set includes every char that can
 * BEGIN a path or home anchor (`$ % ~ . / \ -` and alnum), so a bare
 * `my.soma` is never turned into `.soma` — no over-block.
 */
function degluePrivateToken(token: string): string | null {
  const stripped = token.replace(/^[^A-Za-z0-9$%~./\\-]+/u, "");
  return stripped !== token && stripped.length > 0 ? stripped : null;
}

function absoluteProtectedRoots(config: ShellPolicyTargetConfig): string[] {
  return Array.from(new Set(config.policyMarkers.filter((marker) => isAbsolute(marker)).map((marker) => resolve(marker))));
}

function lastPathToken(tokens: readonly string[]): string | undefined {
  return [...tokens].reverse().find((token) => token.length > 0 && !token.startsWith("-") && token !== "--");
}

/** The tokens without redirects that write no file: `2>/dev/null`, `>/dev/null`, `2>&1`. */
function withoutDiscardedOutput(tokens: readonly string[]): string[] {
  const kept: string[] = [];
  for (let i = 0; i < tokens.length; i += 1) {
    const target = tokens[i + 1] ?? "";
    if ((tokens[i] === ">" || tokens[i] === ">>") && (target === "/dev/null" || /^&[12]$/u.test(target))) {
      if (/^[12&]$/u.test(kept.at(-1) ?? "")) kept.pop();
      i += 1;
    } else {
      kept.push(tokens[i]);
    }
  }
  return kept;
}

function redirectionTargets(tokens: readonly string[]): string[] {
  const operands = withoutDiscardedOutput(tokens);
  return operands.filter((_, index) => operands[index - 1] === ">" || operands[index - 1] === ">>");
}

function redirectionTarget(tokens: readonly string[]): string | undefined {
  return redirectionTargets(tokens)[0];
}

function isShellOperator(token: string): boolean {
  return token === "&&" || token === "||" || token === "|" || token === ";";
}

function shellSegments(tokens: readonly string[]): string[][] {
  return shellSegmentsWithOperators(tokens).map((segment) => segment.tokens);
}

function shellSegmentsWithOperators(tokens: readonly string[]): { tokens: string[]; operatorAfter?: string }[] {
  const segments: { tokens: string[]; operatorAfter?: string }[] = [];
  let current: string[] = [];
  for (const token of tokens) {
    if (isShellOperator(token)) {
      if (current.length > 0) segments.push({ tokens: current, operatorAfter: token });
      current = [];
    } else {
      current.push(token);
    }
  }
  if (current.length > 0) segments.push({ tokens: current, operatorAfter: undefined });
  return segments;
}

function shellCommandName(token: string | undefined): string {
  return normalizeSeparators(token ?? "").split("/").pop() ?? "";
}

function skipShellPrefixes(tokens: readonly string[]): number {
  let index = 0;
  while (index < tokens.length) {
    const token = tokens[index];
    if (/^[A-Za-z_][A-Za-z0-9_]*=.*$/u.test(token) || ["command", "exec", "time", "nice", "nohup"].includes(token)) {
      index += 1;
      continue;
    }
    if (token === "rtk") {
      index += tokens[index + 1] === "proxy" ? 2 : 1;
      continue;
    }
    if (token === "sudo") {
      index += 1;
      while (index < tokens.length && tokens[index].startsWith("-")) {
        const option = tokens[index];
        index += 1;
        if (
          [
            "-u",
            "--user",
            "-g",
            "--group",
            "-h",
            "--host",
            "-p",
            "--prompt",
            "-C",
            "--close-from",
            "-T",
            "--command-timeout",
          ].includes(option)
        ) {
          index += 1;
        }
      }
      continue;
    }
    if (token === "env") {
      index += 1;
      while (index < tokens.length && (tokens[index].startsWith("-") || /^[A-Za-z_][A-Za-z0-9_]*=.*$/u.test(tokens[index]))) {
        index += 1;
      }
      continue;
    }
    break;
  }
  return index;
}

function shellPathArguments(tokens: readonly string[], startIndex: number): string[] {
  const args: string[] = [];
  let parseFlags = true;
  for (let i = startIndex; i < tokens.length; i += 1) {
    const token = tokens[i];
    if (parseFlags && token === "--") {
      parseFlags = false;
      continue;
    }
    if (parseFlags && token.startsWith("-") && token.length > 1) {
      // PowerShell accepts colon-glued parameter values (`-Path:C:\x`,
      // `-Destination:pub`, and unambiguous abbreviations). Recover the value
      // as a candidate path arg instead of dropping the whole token. Valueless
      // switches (`-Recurse`, `-Force`) have no colon and are still skipped.
      const colon = token.indexOf(":");
      if (colon !== -1 && colon < token.length - 1) {
        args.push(token.slice(colon + 1));
      }
      continue;
    }
    if (token === ">" || token === ">>" || token === "<") {
      i += 1;
      continue;
    }
    args.push(token);
  }
  return args;
}

function findSearchRoots(tokens: readonly string[], startIndex: number): string[] {
  const roots: string[] = [];
  for (let i = startIndex; i < tokens.length; i += 1) {
    const token = tokens[i];
    if (token === "-H" || token === "-L" || token === "-P") continue;
    if (token === "(" || token === "!" || token.startsWith("-")) break;
    roots.push(token);
  }
  return roots.length > 0 ? roots : ["."];
}

function findNamePredicates(tokens: readonly string[]): string[] {
  const names: string[] = [];
  for (let i = 0; i < tokens.length; i += 1) {
    if (tokens[i] === "-name" || tokens[i] === "-iname") {
      const name = tokens[i + 1];
      if (name) names.push(name);
      i += 1;
    }
  }
  return names;
}

function findDeleteParentTargets(config: ShellPolicyTargetConfig, segment: readonly string[], commandIndex: number, cwd: string): string[] {
  const names = findNamePredicates(segment);
  const roots = absoluteProtectedRoots(config);
  const targets: string[] = [];

  for (const searchRoot of findSearchRoots(segment, commandIndex + 1)) {
    const resolvedSearchRoot = resolveShellPath(config, searchRoot, cwd);
    for (const root of roots) {
      if (root === resolvedSearchRoot || !isUnderRoot(root, resolvedSearchRoot)) continue;
      const normalizedRoot = normalizeSeparators(root);
      const basename = normalizedRoot.slice(normalizedRoot.lastIndexOf("/") + 1);
      if (names.length === 0 || names.includes(basename)) {
        targets.push(root);
      }
    }
  }

  return targets;
}

function shellPayload(tokens: readonly string[], commandIndex: number): string | undefined {
  const shellOptionsWithValues = new Set(["--command-timeout"]);
  for (let i = commandIndex + 1; i < tokens.length; i += 1) {
    const token = tokens[i];
    if (token === "-c" || token === "--command") return tokens[i + 1];
    if (shellOptionsWithValues.has(token)) {
      i += 1;
      continue;
    }
    if (token.startsWith("--")) continue;
    if (/^-[A-Za-z]+$/u.test(token) && token.includes("c")) return tokens[i + 1];
  }
  return undefined;
}

/** How many wrapped shells a pass unwraps before it treats the command as opaque. */
const MAX_NESTING_DEPTH = 4;

/** The tokens a `bash -c` / `eval` wrapper runs (none without a payload), or undefined for any other command. */
function nestedPosixTokens(segment: readonly string[], commandIndex: number, command: string): string[] | undefined {
  if (command === "eval") return segment.slice(commandIndex + 1);
  if (command !== "bash" && command !== "sh" && command !== "zsh") return undefined;
  return tokenizeShellCommand(shellPayload(segment, commandIndex) ?? "");
}

// --- PowerShell / cmd dialect coverage + fail-closed unknown verbs ---
//
// pwsh's shell tool emits PowerShell cmdlets, not POSIX verbs. The POSIX
// passes below stay byte-aligned with the claude-code/TS source; this pass
// adds the pwsh/cmd dialect AND — critically — inverts the default so that ANY
// verb the parser does not recognize, when it touches a private path, fails
// closed. Enumerating bad verbs is a catch-up game on the only enforcement
// layer Windows has; the read-only allowlist is the explicit, small trust
// boundary instead.

/** PowerShell is case-insensitive and verbs may carry a `.exe` suffix. */
function dialectVerb(token: string | undefined): string {
  return shellCommandName(token).toLowerCase().replace(/\.exe$/u, "");
}

/**
 * Read-only inspection verbs — the explicit allowlist. A segment whose command
 * is here never produces a target on its own, so legitimate listings and reads
 * of private paths stay allowed. Content egress via a PIPE from a read-only
 * reader is still caught by the piped pass.
 */
const DIALECT_READ_ONLY_COMMANDS = [
  // POSIX
  "ls",
  "cat",
  "bat",
  "head",
  "tail",
  "less",
  "more",
  "stat",
  "file",
  "wc",
  "grep",
  "rg",
  "egrep",
  "fgrep",
  "tree",
  "pwd",
  "echo",
  "printf",
  "realpath",
  "dirname",
  "basename",
  "test",
  "du",
  "df",
  "diff",
  "cmp",
  "od",
  "hexdump",
  // `rtk read`, and the shell builtin
  "read",
  // PowerShell cmdlets + aliases
  "get-childitem",
  "gci",
  "dir",
  "get-content",
  "gc",
  "type",
  "get-item",
  "gi",
  "get-itemproperty",
  "gp",
  "select-string",
  "sls",
  "measure-object",
  "measure",
  "format-table",
  "ft",
  "format-list",
  "fl",
  "format-wide",
  "out-string",
  "out-host",
  "write-output",
  "write-host",
  "resolve-path",
  "rvpa",
  "split-path",
  "test-path",
  "get-location",
  "gl",
  "select-object",
  "select",
  "where-object",
  "where",
  "foreach-object",
  "sort-object",
  "sort",
  "get-help",
  "get-command",
  "get-member",
  "compare-object",
] as const;

const READ_ONLY_VERBS: ReadonlySet<string> = new Set(DIALECT_READ_ONLY_COMMANDS);

/** `--libxo:encoder=…` of the BSD tools names a library to load. */
const LIBXO_OPTION = /^--li/u;
const PAGER_OPTION = /^(?:-[^-]*[oOktT]|--(?:l[oe]|L[OE]|t)|\+(?!\+?(?:\d*[gGF]?|\/[^\r\n^]*)$))/u;

/**
 * Per reader, the options of its GNU and BSD versions that write a file, start
 * a program or load code. Each pattern also takes the option inside a bundle
 * (`-uo`) and cut short (`--outp`), and refuses some harmless words that look
 * like one, such as an option's value.
 */
const ESCAPING_OPTIONS: Readonly<Record<string, RegExp>> = {
  bat: /^--(?:pager|lessopen)/u,
  df: LIBXO_OPTION,
  // GNU `-l` starts `pr`.
  diff: /^(?:-[^-]*l|--p)/u,
  du: LIBXO_OPTION,
  file: /^(?:-[^-]*[CzZ]|--(?:co|un))/u,
  less: PAGER_OPTION,
  ls: LIBXO_OPTION,
  more: PAGER_OPTION,
  rg: /^(?:--pre(?!-glob)|--hostname-bin|--search-zip|-[^-ABCEMTdefgjmrt]*z)/u,
  // `-T` puts copies of the input in a directory. PowerShell's `sort -Property` is harmless.
  sort: /^(?:-(?![pP]ro)[^-]*[oT]|--(?:[ot]|c(?!h)))/u,
  tree: /^(?:-[^-]*[oR]|--o)/u,
  wc: LIBXO_OPTION,
};

function hasEscapingOption(verb: string, args: readonly string[]): boolean {
  return Object.hasOwn(ESCAPING_OPTIONS, verb) && args.some((arg) => ESCAPING_OPTIONS[verb].test(arg));
}

/** POSIX verbs that delete their path arguments. */
const DELETE_VERBS: ReadonlySet<string> = new Set([...DESTRUCTIVE_COMMANDS, "unlink"]);

/** Verbs the POSIX passes already own, so the fail-closed-unknown branch skips them. */
const POSIX_HANDLED_VERBS: ReadonlySet<string> = new Set([
  ...DELETE_VERBS,
  "cp",
  "mv",
  "rsync",
  "tee",
  "find",
  "bash",
  "sh",
  "zsh",
  "eval",
  "scp",
  "sftp",
]);

/** `find` with `-delete`, or running anything but a reader on what it finds. */
function isDestructiveFind(segment: readonly string[]): boolean {
  return segment.some((token, index) => token === "-delete" || (/^-(?:exec|ok)(?:dir)?$/u.test(token) && !READ_ONLY_VERBS.has(dialectVerb(segment[index + 1]))));
}

/** pwsh + cmd transfer verbs (source path → destination). */
const TRANSFER_VERBS: ReadonlySet<string> = new Set([
  "copy-item",
  "copy",
  "cpi",
  "move-item",
  "move",
  "mi",
  "robocopy",
  "xcopy",
]);

/** pwsh destructive verbs (delete protected paths). */
const DESTRUCTIVE_VERBS: ReadonlySet<string> = new Set(["remove-item", "del", "erase", "rd", "ri", "clear-content", "clc"]);

/**
 * pwsh writing sinks — relevant as PIPE destinations (their source is stdin).
 * Recognized so they are neither treated as unknown nor as the non-piped
 * transfer shape; the piped pass turns a private source piped into one of
 * these into an egress target.
 */
const WRITE_SINK_VERBS: ReadonlySet<string> = new Set([
  "out-file",
  "set-content",
  "sc",
  "add-content",
  "ac",
  "tee-object",
  "export-csv",
  "export-clixml",
]);

function isPowerShellWriteSink(command: string | undefined): boolean {
  return WRITE_SINK_VERBS.has(dialectVerb(command));
}

/**
 * POSIX verbs whose final path argument is the write destination. Used by the
 * fail-closed backstop to tell "this private path is where the command writes"
 * from "this private path is what leaves": only the latter is an egress.
 */
const POSIX_DESTINATION_VERBS: ReadonlySet<string> = new Set(["cp", "mv", "rsync", "tee"]);

/**
 * Whether the shell passes a command's words on exactly as the tokenizer sees
 * them: plain words, whole-word quotes, `$HOME`, newlines, and the separators
 * the segmenter knows. Expansion, substitution, escapes, partial quotes,
 * comments, input redirects and a lone `&` can all add, hide or reorder
 * arguments. A quoted separator fails too: the tokenizer drops its quotes.
 */
function isLiteralShellCommand(command: string): boolean {
  const unquoted = command
    .replace(/\$HOME(?=\/)|\$\{HOME\}(?=\/)/gu, "")
    .replace(/(?<=^|\s)(?:"[^"`$\\]*"|'[^']*')(?=$|[\s;|])/gu, (word) => (/^[\s"';|&<>]*$/u.test(word) ? word : "quoted"))
    .replace(/[12]?>&[12](?=$|[\s;|])|&>(?=\s*\/dev\/null(?:$|[\s;|]))/gu, "");
  return !/[^\p{L}\p{M}\p{N}_\s./~:=+,@%>|;&-]|\r|(?<!&)&(?!&)/u.test(unquoted);
}

const PLAIN_ASSIGNMENT = /(?<=^|[;\n]|&&)[ \t]*([A-Za-z_]\w*)=("?)((?:\$HOME\/)?[\p{L}\p{N}_./~:@%+-]+)\2(?:[ \t]|\\\n)*(?=$|[;\n]|&&)/gu;

/**
 * The command with `NAME=path; … $NAME` written out, so every pass sees the
 * path the shell will use. Only a name assigned once, on its own, to a plain
 * path counts; a name that occurs anywhere else as a bare word (`read NAME`,
 * `for NAME in`) keeps its `$`, and so the command stays untrusted.
 */
function withAssignmentsExpanded(command: string): string {
  let expanded = command;
  for (const match of [...expanded.matchAll(PLAIN_ASSIGNMENT)]) {
    const [assignment, name, , value] = match;
    if ([...expanded.matchAll(new RegExp(`(?<![\\w$]|\\$\\{)${name}(?!\\w)`, "gu"))].length !== 1) continue;
    const start = expanded.indexOf(assignment);
    const uses = new RegExp(`\\$(?:${name}(?!\\w)|\\{${name}\\})`, "gu");
    const rest = expanded.slice(start + assignment.length).replace(uses, () => value);
    expanded = `${expanded.slice(0, start)} ${name}=${value}${rest}`;
  }
  return expanded;
}

/** The command with each continued line joined to the next, as the tokenizer here needs it. */
function withLinesJoined(command: string): string {
  return command.replace(/(?<!\\)\\\n/gu, " ");
}

/** How deep commands may stand inside each other. No real command comes near it, and each level is read again. */
const MAX_NESTED_COMMANDS = 32;

/**
 * The command and every command the shell runs inside it, each with the paths
 * assigned around it. Lines stay as written: a comment ends at its line, also
 * after a backslash. A quote or bracket that never closes runs to the end of the
 * text here; the permissions gate, which the guard runs first, refuses the call.
 * Nesting past `MAX_NESTED_COMMANDS` throws, so the guard refuses that call too.
 */
function commandWithNested(command: string): string[] {
  const reachesShell = runsShell(command);
  const commands: string[] = [];
  const visit = (text: string, depth: number): void => {
    if (depth > MAX_NESTED_COMMANDS) throw new Error("The command nests other commands too deeply to be judged.");
    commands.push(text);
    for (const inner of readShellCommand(withAssignmentsExpanded(text), { isNested: depth > 0, reachesShell }).nested) {
      if (reachesShell || !inner.isData) visit(inner.text, depth + 1);
    }
  };
  visit(command, 0);
  return commands;
}

/** A block's output leaves through what follows its end: `} > file`, `done < list | tee file`. */
const REDIRECTED_BLOCK = /(?:^|[\s;)])(?:\}|done|fi|esac)(?!\w)[^;\n]*?(?:>|\|(?!\|))/u;

/** Variables the shell or the programs it starts read on their own, so setting one is a use of its value. */
const SELF_READ_NAME = /^(?:HOME|PATH|CDPATH|PWD|OLDPWD|IFS|ENV|ZDOTDIR|BASH_\w*|GIT_\w*|\w+_(?:PATH|OPTIONS))$/iu;

/**
 * The tokens without the reserved words before each command (`then`, `do`, `a)`)
 * and without an assignment to a name that the text holds nowhere else. A
 * function keeps its head: what its body prints goes wherever the call sends it.
 */
function withoutLeaders(tokens: readonly string[], names: ReadonlyMap<string, number>): string[] {
  return shellSegmentsWithOperators(tokens).flatMap(({ tokens: segment, operatorAfter }) => {
    const { tokens: words, definesFunction } = skipCommandLeaders(segment);
    const unused = words.every((word) => {
      const name = /^([A-Za-z_]\w*)=[^$`(]*$/u.exec(word)?.[1];
      return name !== undefined && !SELF_READ_NAME.test(name) && names.get(name) === 1;
    });
    const kept = definesFunction ? segment : words;
    return [...(unused ? [] : kept), ...(operatorAfter === undefined ? [] : [operatorAfter])];
  });
}

/** How often each name stands in a text. */
function countNames(text: string): Map<string, number> {
  const names = new Map<string, number>();
  for (const [name] of text.matchAll(/\w+/gu)) names.set(name, (names.get(name) ?? 0) + 1);
  return names;
}

/**
 * An `ssh` command with its remote command in single quotes, not fed by a pipe
 * or a redirect: `ssh -o BatchMode=yes host 'ls ~/x'`. The quoted text runs on
 * the other host, so its paths name nothing here. Options stay in the text and
 * are checked like any other argument.
 */
const REMOTE_SSH_COMMAND = /(?<=^|[;\n]|&&)([ \t]*ssh(?:[ \t]+-[46AaCfGgKkMNnqsTtVvXxYy]+|[ \t]+-[BbcDEeFIiJLlmOopQRSWw][ \t]*[^\s'"]+)*[ \t]+[^\s'"|;&<>-][^\s'"|;&<>]*[ \t]+)'[^']*'(?=(?:[ \t]+[12]?>(?:&[12]|[ \t]*\/dev\/null))*[ \t]*(?:$|[;\n]|&&|\|\|))/gu;

/** `-o` settings that cannot change which machine ssh connects to or what runs here. */
const SAFE_SSH_SETTINGS = /^(?:BatchMode|ConnectTimeout|ConnectionAttempts|StrictHostKeyChecking|IdentitiesOnly|ServerAliveInterval|ServerAliveCountMax|LogLevel|UserKnownHostsFile)=/iu;

/** Whether ssh options leave the destination word as the machine it reaches: no jump host, config file or unlisted `-o`. */
function keepsDestination(options: readonly string[]): boolean {
  for (let i = 0; i < options.length; i += 1) {
    const option = options[i];
    if (/^-[JF]/u.test(option)) return false;
    if (option.startsWith("-o")) {
      const setting: string | undefined = option.length > 2 ? option.slice(2) : options.at((i += 1));
      if (!SAFE_SSH_SETTINGS.test(setting ?? "")) return false;
    }
  }
  return true;
}

/**
 * Whether an ssh destination is a plain host name of another machine. An
 * address in any spelling (octal, hex, IPv6, a bare number) can be this
 * machine, so only a name whose last label has a letter no number can carry
 * (outside a `0x` prefix) qualifies, and never `localhost` or this machine's own name.
 */
function isOtherNamedHost(destination: string): boolean {
  const host = destination
    .replace(/^ssh:\/\//iu, "")
    .replace(/^.*@/u, "")
    .replace(/:\d+$/u, "")
    .toLowerCase();
  const last = host.split(".").at(-1) ?? "";
  if (!/^[a-z0-9-]+(?:\.[a-z0-9-]+)*$/u.test(host) || last.startsWith("0x") || !/[g-z]/u.test(last)) return false;
  const self = hostname().toLowerCase();
  const short = (name: string): string => name.replace(/\.local$/u, "").split(".")[0];
  return !/^localhost(?:\.|$)/u.test(host) && host !== self && short(host) !== short(self);
}

function withRemoteCommandsHidden(command: string): string {
  return command.replace(REMOTE_SSH_COMMAND, (match, head: string) => {
    const words = head.trim().split(/\s+/u);
    const destination = words.at(-1) ?? "";
    return keepsDestination(words.slice(1, -1)) && isOtherNamedHost(destination) ? `${head}'remote-command'` : match;
  });
}

/** A bracket expression without the delimiter: BSD `sed` skips one in there and GNU `sed` ends the pattern at it. */
function sedBracket(delimiter: string): string {
  const member = String.raw`(?:\[:[a-z]+:\]|(?!${delimiter})[^\[\]\\\n])`;
  return String.raw`\[(?:\^|(?!\^))(?:\]|${member})${member}*\]`;
}

/** Where a `sed` script may act: a line number, the last line, or a pattern. */
const SED_ADDRESS = String.raw`(?:\d+|\$|\/(?:[^\/\\\n\[]|\\[^\n]|${sedBracket("/")})*\/)`;
/** `s/a/b/` with no flag but `g`, `I`, `p` and a count: the `w` flag writes a file and `e` runs the result. */
const SED_SUBSTITUTION = String.raw`s([/|#,])(?:(?!\1)[^\\\n\[]|\\[^\n]|${sedBracket(String.raw`\1`)})*\1(?:(?!\1)[^\\\n]|\\[^\n])*\1[gIip0-9]*`;
const SED_PRINT_COMMAND = new RegExp(`^\\s*(?:${SED_ADDRESS}(?:,${SED_ADDRESS})?)?\\s*(?:[pdq=]|${SED_SUBSTITUTION})\\s*$`, "u");

/** `sed` limited to printing, replacing, deleting or quitting: no `-i`, no script file, and no command that writes or executes. */
function isPrintOnlySed(args: readonly string[]): boolean {
  const scripts: string[] = [];
  let firstOperand: string | undefined;
  for (let i = 0; i < args.length; i += 1) {
    // BSD `sed` reads no option after the first operand: that operand is the script, and `-e` a file.
    if (firstOperand !== undefined && args[i].startsWith("-")) return false;
    if (/^-[nErsuz]*e$/u.test(args[i])) {
      scripts.push(args[i + 1] ?? "");
      i += 1;
    } else if (args[i].startsWith("-")) {
      if (!/^-[nErsuz]+$/u.test(args[i])) return false;
    } else {
      firstOperand ??= args[i];
    }
  }
  if (scripts.length === 0) scripts.push(firstOperand ?? "");
  return scripts.every((script) => script.split(";").every((command) => SED_PRINT_COMMAND.test(command)));
}

/** `uniq` without a second operand, which is the file it writes. BSD `uniq` takes every word after the first operand as one. */
function isPrintOnlyUniq(args: readonly string[]): boolean {
  const operand = args.findIndex((arg) => arg === "-" || arg === "--" || !arg.startsWith("-"));
  // After `--` a word that starts with a dash is an operand too.
  const first = args[operand] === "--" ? operand + 1 : operand;
  return operand === -1 || first >= args.length - 1;
}

/** `awk` with an inline program that has no redirect, pipe, command or network read. */
function isPrintOnlyAwk(args: readonly string[]): boolean {
  return args.every((arg) => (arg.startsWith("-") ? /^-[Fv]/u.test(arg) : !/[>|@]|system|getline/u.test(arg)));
}

/** `find` without an action that runs a command, deletes, or writes a file. */
function isListOnlyFind(args: readonly string[]): boolean {
  return !args.some((arg) => /^-(?:exec|ok|delete|rm|fprint|fls)/u.test(arg));
}

const GIT_READING_SUBCOMMANDS: ReadonlySet<string> = new Set([
  "blame",
  "cat-file",
  "check-ignore",
  "diff",
  "grep",
  "log",
  "ls-files",
  "ls-tree",
  "merge-base",
  "rev-list",
  "rev-parse",
  "shortlog",
  "show",
  "status",
]);

/**
 * `git` limited to subcommands that only print, without an option that writes a
 * file or starts a program. The configuration can still name one that `diff`,
 * `log` or `status` starts, so git is no proven reader.
 */
function isReadOnlyGit(args: readonly string[]): boolean {
  const start = args[0] === "-C" ? 2 : 0;
  const options = args.slice(start + 1);
  switch (args[start]) {
    case "branch":
      return options.every((arg) => /^(?:-[arv]+|--all|--list|--show-current)$/u.test(arg));
    case "remote":
      return options.every((arg) => arg === "-v");
    case "hash-object":
      // Without `--no-filters` git hands the file to the clean filter that its configuration names.
      return options.includes("--no-filters") && options.every((arg) => !arg.startsWith("-") || arg === "--no-filters");
    case "cat-file":
      return !options.some((arg) => /^--(?:t|fi)/u.test(arg));
    default:
      return GIT_READING_SUBCOMMANDS.has(args[start] ?? "") && !options.some((arg) => /^(?:-[A-Za-z0-9]*O|--ou|--op|--ext|--textc|--show-s(?!u))|%G/u.test(arg));
  }
}

/** `soma algorithm` and `soma memory` keep what they are told in the Soma home, unless an option names another place. */
function staysInSomaHome(args: readonly string[]): boolean {
  return (args[0] === "algorithm" || args[0] === "memory") && !args.some((arg) => /^--(?:out|sync|home-dir|[a-z]+-home)/u.test(arg));
}

/** Readers trusted only in a literal command that pipes into nothing but readers. */
const CONDITIONAL_READERS: Readonly<Record<string, (args: readonly string[]) => boolean>> = {
  cut: () => true,
  jq: () => true,
  md5: () => true,
  md5sum: () => true,
  nl: () => true,
  readlink: () => true,
  sha256sum: () => true,
  shasum: () => true,
  tr: () => true,
  git: isReadOnlyGit,
  soma: staysInSomaHome,
  uniq: isPrintOnlyUniq,
  sed: isPrintOnlySed,
  awk: isPrintOnlyAwk,
  gawk: isPrintOnlyAwk,
  mawk: isPrintOnlyAwk,
  nawk: isPrintOnlyAwk,
  find: isListOnlyFind,
};

/** Readers that stay readers whatever file names a pipe or `find` adds, once their written options pass `isPlainReader`. */
const PLAIN_READERS: ReadonlySet<string> = new Set([
  "basename", "cat", "cut", "dirname", "du", "egrep", "fgrep", "grep", "head", "ls", "md5", "md5sum", "nl",
  "readlink", "realpath", "sha256sum", "shasum", "stat", "tail", "wc",
]);

/** A plain reader, by its bare name, without an option that escapes. */
function isPlainReader([verb = "", ...args]: readonly string[]): boolean {
  return PLAIN_READERS.has(verb) && !hasEscapingOption(verb, args);
}

/** The command that `xargs` runs, after the plain options of `xargs` itself. */
function xargsRun(args: readonly string[]): readonly string[] {
  let index = 0;
  while (/^-(?:0|r|[nLP]\d*)$/u.test(args[index] ?? "")) index += /^-[nLP]$/u.test(args[index]) ? 2 : 1;
  return args.slice(index);
}

/** Flags that take no value in the GNU and the BSD version, so a `--` after them ends the options. */
const VALUELESS_FLAGS: Readonly<Record<string, RegExp>> = {
  du: /^-[acHhkLmPsx]+$/u,
  ls: /^-[1AaCcdFghHiklLnopqRrSstUux]+$/u,
  wc: /^-[cLlmw]+$/u,
};

/** Whether a word that `xargs` appends could be read as an option that escapes. */
function takesOptionsFromInput([name, ...args]: readonly string[]): boolean {
  const verb = dialectVerb(name);
  if (!Object.hasOwn(ESCAPING_OPTIONS, verb)) return false;
  const end = args.indexOf("--");
  return end === -1 || !Object.hasOwn(VALUELESS_FLAGS, verb) || !args.slice(0, end).every((arg) => VALUELESS_FLAGS[verb].test(arg));
}

/**
 * `xargs` handing what it reads to a plain reader. A word it reads can be an
 * option, so a reader with one that escapes needs a `--` that ends its options.
 */
function isReadingXargs(args: readonly string[]): boolean {
  const run = xargsRun(args);
  return isPlainReader(run) && !takesOptionsFromInput(run);
}

/** `find` that lists, or hands what it finds to a plain reader with `-exec … {} +`. */
function isReadingFind(args: readonly string[]): boolean {
  const kept: string[] = [];
  for (let i = 0; i < args.length; i += 1) {
    if (args[i] !== "-exec") {
      kept.push(args[i]);
      continue;
    }
    const end = args.findIndex((arg, index) => index > i && arg === "+" && args[index - 1] === "{}");
    const run = args.slice(i + 1, end);
    // Another action or a `;` before the `{} +` would end this command and start the next.
    if (end === -1 || !isPlainReader(run) || run.some((arg) => /^(?:-(?:exec|ok)|\\?;)/u.test(arg))) return false;
    i = end;
  }
  return isListOnlyFind(kept);
}

/**
 * `printf` that only prints. `-v` and `%n` set a variable such as PATH, and zsh
 * evaluates the argument of a number, with any command inside it. Zsh also reads
 * `\x25` as a percent sign, so only the plain escapes pass.
 */
function isPrintOnlyPrintf(args: readonly string[]): boolean {
  const [format = "", ...values] = args[0] === "--" ? args.slice(1) : args;
  if (args[0] !== "--" && format.startsWith("-")) return false;
  if (values.every((value) => /^\d+(?:\.\d+)?$/u.test(value))) return true;
  return !/%(?![-+ #\d.]*[sbcq])|\\(?![nrtabfv])/u.test(format.replaceAll("%%", ""));
}

/**
 * The commands a wholly reading command may hold, by the bare name the shell
 * looks up, once `hasEscapingOption` found nothing. A name is here only if no
 * argument that passes writes a file, starts a program or opens a connection.
 */
const PROVEN_READERS: Readonly<Record<string, (args: readonly string[]) => boolean>> = {
  ...Object.fromEntries([...PLAIN_READERS].map((verb) => [verb, () => true])),
  cd: (args) => args.length === 1,
  cmp: () => true,
  diff: () => true,
  echo: () => true,
  jq: () => true,
  printf: isPrintOnlyPrintf,
  pwd: () => true,
  tr: () => true,
  sort: () => true,
  uniq: isPrintOnlyUniq,
  sed: isPrintOnlySed,
  awk: isPrintOnlyAwk,
  find: isReadingFind,
  xargs: isReadingXargs,
};

/** A whole word in quotes, or a form only a wholly reading command may hold: `<` from a file, and `\(` `\)` `{}` of `find`. */
const READING_FORM = /(?<=^|\s)(?:'[^']*'|"(?:[^"`$\\]|\\[^"`$\\\n])*")(?=$|[\s;|])|(?<=\s)(?:\\[()]|\{\})(?=\s|$)|(?<=\s)<(?=[ \t]*[\p{L}\p{N}_./~$])/gu;

/**
 * The command without its reading forms, and without a backslash that the shell
 * keeps in double quotes. One pass, so that a quote pairs as in the shell.
 */
function withoutReadingForms(command: string): string {
  return command.replace(READING_FORM, (form) => (/^['"]/u.test(form) ? form.replaceAll("\\", "") : form === "<" ? " " : "x"));
}

/**
 * Whether every command of a text is a proven reader that keeps its output, so
 * that nothing in it can write or send what it reads. This asks more than
 * `isReadingSegment`, which judges one command among others: no variable, no
 * assignment, no runner in front, no path to the program, and no word unread.
 */
function onlyReads(command: string): boolean {
  const joined = withLinesJoined(command);
  // The shell splits words at three characters, JavaScript's \s at more. In `2 >` the 2 is an argument, which the tokens do not show.
  if (/[^\S \t\n]|\s[12][ \t]+>/u.test(joined) || !isLiteralShellCommand(withoutReadingForms(joined))) return false;
  const segments = shellSegments(tokenizeShellCommand(joined, true));
  return segments.length > 0 && segments.every((segment) => {
    const args: string[] = [];
    const words = withoutDiscardedOutput(segment.slice(1));
    for (let i = 0; i < words.length; i += 1) {
      if (words[i] === ">" || words[i] === ">>") return false;
      if (words[i] !== "<") args.push(words[i]);
      else if (/^\/dev\/(?:tcp|udp)\//u.test(words[(i += 1)] ?? "/dev/tcp/")) return false;
    }
    return Object.hasOwn(PROVEN_READERS, segment[0]) && !hasEscapingOption(segment[0], args) && PROVEN_READERS[segment[0]](args);
  });
}

/** An assignment in front of a command that names a program, a library or a place to write, and `env -S`, which holds a command. */
const ESCAPING_PREFIX = /^(?:(?:(?:DY)?LD_\w+|LESS\w*|\w*PAGER|BAT_\w+|PERL\w+|TMPDIR)=|-[^-]*S|--s)/u;

/** Whether a command of the read-only list can write, or start a program, by an option or by what stands in front of it. */
function escapesReading(segment: readonly string[]): boolean {
  const commandIndex = skipShellPrefixes(segment);
  const verb = dialectVerb(segment[commandIndex]);
  if (verb === "xargs") {
    const run = xargsRun(segment.slice(commandIndex + 1));
    return takesOptionsFromInput(run) || hasEscapingOption(dialectVerb(run[0]), run.slice(1));
  }
  if (!READ_ONLY_VERBS.has(verb)) return false;
  const named = (token: string): boolean => ESCAPING_PREFIX.test(token) || (token.includes("=") && SELF_READ_NAME.test(token.slice(0, token.indexOf("="))));
  return segment.slice(0, commandIndex).some(named) || hasEscapingOption(verb, segment.slice(commandIndex + 1));
}

function isReaderVerb(segment: readonly string[]): boolean {
  const verb = dialectVerb(segment[skipShellPrefixes(segment)]);
  return READ_ONLY_VERBS.has(verb) || Object.hasOwn(CONDITIONAL_READERS, verb);
}

const SCRIPT_RUNNERS: ReadonlySet<string> = new Set(["bun", "node", "bash", "sh", "zsh", "python", "python3"]);
const SCRIPT_FILE = /^[^-].*\.(?:[cm]?[jt]s|sh|bash|zsh|py)$/u;

/** `cp`/`mv` with `-t DIR` (alone, clustered or glued) or `--target-directory`, which GNU lets callers abbreviate. */
function namesTargetDirectory(verb: string, segment: readonly string[]): boolean {
  return (verb === "cp" || verb === "mv") && segment.some((token) => /^(?:-[A-Za-z]*t|--t)/u.test(token));
}

/** One command of a pipeline or list, with its verb located past `sudo`, `env` and assignments. */
interface ParsedShellSegment {
  readonly tokens: readonly string[];
  readonly commandIndex: number;
  readonly verb: string;
}

/** A transfer between resolved paths. Without a separate destination it is a change to the source, not a leak. */
function resolvedTransferTarget(filePath: string, sourcePath: string): SomaPolicyBatchTarget {
  return { ...(filePath === sourcePath ? { action: "modify" as const } : {}), filePath, sourcePath, content: "" };
}

function transferTarget(config: ShellPolicyTargetConfig, destination: string, source: string, cwd: string): SomaPolicyBatchTarget {
  return { filePath: resolveShellPath(config, destination, cwd), sourcePath: resolveShellPath(config, source, cwd), content: "" };
}

/** `cmd /c <...>`, `powershell -Command <...>`, `pwsh -c <...>` payloads. */
function dialectNestedPayloadTokens(segment: readonly string[], commandIndex: number, verb: string): string[] | undefined {
  if (verb === "cmd") {
    for (let i = commandIndex + 1; i < segment.length; i += 1) {
      const flag = segment[i].toLowerCase();
      if (flag === "/c" || flag === "/k") return segment.slice(i + 1);
    }
    return undefined;
  }
  if (verb === "powershell" || verb === "pwsh") {
    for (let i = commandIndex + 1; i < segment.length; i += 1) {
      const flag = segment[i].toLowerCase();
      // -Command / -c, prefix-abbreviated (PowerShell allows -Comm etc).
      if (flag === "-c" || (flag.length >= 2 && "-command".startsWith(flag))) {
        return tokenizeShellCommand(segment[i + 1] ?? "");
      }
    }
    return undefined;
  }
  return undefined;
}

/**
 * Build the shell-extraction entry point for one adapter from its path-prefix
 * descriptor. The fail-closed structure (unknown-verb deny, no-silent-pass
 * backstop, read-only allowlist) is core behavior the descriptor cannot reach:
 * absolute-marker resolution through `config.policyMarkers` runs regardless of
 * the prefix lists.
 */
export function createShellPolicyExtractor(descriptor: ShellPolicyPathDescriptor): ShellPolicyTargetExtractor {
  const privatePathPrefixes = descriptor.privatePathPrefixes;
  const protectedPathPrefixes = descriptor.protectedPathPrefixes;

  function hasPrivatePathReference(config: ShellPolicyTargetConfig, rawToken: string | undefined, cwd: string): boolean {
    if (!rawToken) return false;
    if (hasSomaPolicyMarker(config, rawToken)) return true;
    // Re-test the separator/home-normalized form so backslash-tilde
    // (`~\.soma\...`) and relative backslash (`.soma\...`) markers are caught
    // by the literal-prefix and policy-marker substring checks below.
    const token = normalizeShellPathToken(rawToken);
    if (token !== rawToken && hasSomaPolicyMarker(config, token)) return true;
    if (privatePathPrefixes.some((entry) => matchesRelativePathPrefix(token, entry))) return true;
    const resolved = resolveShellPath(config, rawToken, cwd);
    return config.policyMarkers.some((marker) => isAbsolute(marker) && isUnderRoot(resolved, resolve(marker)));
  }

  function isProtectedPathReference(config: ShellPolicyTargetConfig, rawToken: string | undefined, cwd: string): boolean {
    if (!rawToken) return false;
    if (hasPrivatePathReference(config, rawToken, cwd)) return true;
    const token = normalizeShellPathToken(rawToken);
    return protectedPathPrefixes.some((entry) => matchesRelativePathPrefix(token, entry));
  }

  function firstPrivatePathToken(config: ShellPolicyTargetConfig, tokens: readonly string[], cwd: string): string | undefined {
    return tokens.find((token) => hasPrivatePathReference(config, token, cwd));
  }

  function protectedPathTokens(config: ShellPolicyTargetConfig, tokens: readonly string[], cwd: string): string[] {
    return tokens.filter((token) => isProtectedPathReference(config, token, cwd));
  }

  function extractDestructiveShellTargets(config: ShellPolicyTargetConfig, tokens: readonly string[], cwd: string, depth = 0): SomaPolicyBatchTarget[] {
    const destructiveTargets: SomaPolicyBatchTarget[] = [];
    for (const segment of shellSegments(tokens)) {
      const commandIndex = skipShellPrefixes(segment);
      const command = shellCommandName(segment[commandIndex]);

      const nested = depth < MAX_NESTING_DEPTH ? nestedPosixTokens(segment, commandIndex, command) : undefined;
      if (nested) {
        destructiveTargets.push(...extractDestructiveShellTargets(config, nested, cwd, depth + 1));
        continue;
      }

      if (DELETE_VERBS.has(command)) {
        destructiveTargets.push(
          ...protectedPathTokens(config, shellPathArguments(segment, commandIndex + 1), cwd).map((token) => ({
            action: "delete" as const,
            filePath: resolveShellPath(config, token, cwd),
            content: "",
          })),
        );
      }
      if (command === "find" && isDestructiveFind(segment)) {
        destructiveTargets.push(
          ...[
            ...protectedPathTokens(config, shellPathArguments(segment, commandIndex + 1), cwd).map((token) => resolveShellPath(config, token, cwd)),
            ...findDeleteParentTargets(config, segment, commandIndex, cwd),
          ].map((path) => ({
            action: "delete" as const,
            filePath: path,
            content: "",
          })),
        );
      }
      if (command === "mv") {
        const args = shellPathArguments(segment, commandIndex + 1);
        const sourceArgs = args.length > 1 ? args.slice(0, -1) : args;
        destructiveTargets.push(
          ...protectedPathTokens(config, sourceArgs, cwd).map((token) => ({
            action: "modify" as const,
            filePath: resolveShellPath(config, token, cwd),
            content: "",
          })),
        );
      }
    }
    return destructiveTargets;
  }

  function extractPrivateShellTransferTargets(config: ShellPolicyTargetConfig, tokens: readonly string[], cwd: string, depth = 0): SomaPolicyBatchTarget[] {
    const transferTargets: SomaPolicyBatchTarget[] = [];
    for (const segment of shellSegments(tokens)) {
      const commandIndex = skipShellPrefixes(segment);
      const command = shellCommandName(segment[commandIndex]);

      const nested = depth < MAX_NESTING_DEPTH ? nestedPosixTokens(segment, commandIndex, command) : undefined;
      if (nested) {
        transferTargets.push(...extractPrivateShellTransferTargets(config, nested, cwd, depth + 1));
        continue;
      }

      const privateSource = firstPrivatePathToken(config, segment, cwd);
      if (!privateSource) continue;

      if (namesTargetDirectory(command, segment)) {
        // The directory can be glued, quoted or expanded, so it is not parsed:
        // the home directory stands in as a destination that is never private.
        transferTargets.push({
          filePath: somaHomeParent(config) || cwd,
          sourcePath: matchedPrivateMarkerSource(config, segment, cwd) ?? resolveShellPath(config, privateSource, cwd),
          content: "",
        });
        continue;
      }

      const redirectedDestination = command === "cp" || command === "mv" || command === "rsync" ? undefined : redirectionTarget(segment);
      if (redirectedDestination) {
        transferTargets.push(transferTarget(config, redirectedDestination, privateSource, cwd));
        continue;
      }

      if (POSIX_DESTINATION_VERBS.has(command)) {
        const destination = lastPathToken(shellPathArguments(withoutDiscardedOutput(segment), commandIndex + 1));
        if (destination && destination !== privateSource) transferTargets.push(transferTarget(config, destination, privateSource, cwd));
      }
    }
    return transferTargets;
  }

  /** `inherited` is the private source piped into the command that holds `tokens`; every command in there can read it. */
  function extractPipedPrivateShellTransferTargets(config: ShellPolicyTargetConfig, tokens: readonly string[], cwd: string, depth = 0, inherited?: string): SomaPolicyBatchTarget[] {
    const transferTargets: SomaPolicyBatchTarget[] = [];
    let pipedPrivateSource = inherited;

    for (const { tokens: segment, operatorAfter } of shellSegmentsWithOperators(tokens)) {
      const commandIndex = skipShellPrefixes(segment);
      const command = shellCommandName(segment[commandIndex]);

      if (pipedPrivateSource) {
        const source = pipedPrivateSource;
        transferTargets.push(...redirectionTargets(segment).map((destination) => transferTarget(config, destination, source, cwd)));
      }

      const nested = depth < MAX_NESTING_DEPTH ? nestedPosixTokens(segment, commandIndex, command) : undefined;
      if (nested) {
        transferTargets.push(...extractPipedPrivateShellTransferTargets(config, nested, cwd, depth + 1, pipedPrivateSource));
        pipedPrivateSource = operatorAfter === "|" ? pipedPrivateSource : inherited;
        continue;
      }

      // pwsh pipelines write through cmdlet sinks (Out-File, Set-Content,
      // Tee-Object, Export-*), not just POSIX `tee`. A private source piped
      // into any writing sink is an egress.
      if (pipedPrivateSource && (command === "tee" || isPowerShellWriteSink(command))) {
        const destination = lastPathToken(shellPathArguments(segment, commandIndex + 1));
        if (destination) transferTargets.push(transferTarget(config, destination, pipedPrivateSource, cwd));
      }

      // What it writes or starts is not parsed: the working directory stands in as the destination.
      if (pipedPrivateSource && escapesReading(segment)) transferTargets.push(transferTarget(config, cwd, pipedPrivateSource, cwd));

      const privateSource = firstPrivatePathToken(config, segment, cwd);
      if (operatorAfter === "|") {
        pipedPrivateSource = privateSource ?? pipedPrivateSource;
      } else {
        pipedPrivateSource = inherited;
      }
    }

    return transferTargets;
  }

  /**
   * The no-silent-pass invariant's resolution leg: the enforceable private root
   * a segment touches, or undefined. The per-form fixes above keep producing
   * precise source/destination pairs; this catches what they don't.
   */
  function matchedPrivateMarkerSource(config: ShellPolicyTargetConfig, segment: readonly string[], cwd: string): string | undefined {
    // Each token is expanded with a DEGLUED variant: the leading glue run
    // (`@`, quote, `(`, `=`, …) stripped, so a private reference glued behind a
    // non-path prefix re-enters the SAME resolvers below. A token can also
    // satisfy hasPrivatePathReference via an embedded marker SUBSTRING (a
    // marker glued inside an opaque `iex"..."` / `$(...)` token) yet resolve to
    // a path that is NOT under any root; emitting that path made the backstop
    // produce a sourcePath that fails the private-root test, so `policy check`
    // ALLOWED — a toothless deny. Every branch here requires a source that IS
    // a real private root (an absolute marker, or the somaHome private root),
    // so the deny is always enforceable.
    const candidates: string[] = [];
    for (const token of segment) {
      candidates.push(token);
      const deglued = degluePrivateToken(token);
      if (deglued !== null) candidates.push(deglued);
    }

    // 1. A candidate that RESOLVES under an absolute protected (marker) root —
    //    the most precise, enforceable source.
    const roots = absoluteProtectedRoots(config);
    const resolvableToken = candidates.find(
      (token) => hasPrivatePathReference(config, token, cwd) && roots.some((root) => isUnderRoot(resolveShellPath(config, token, cwd), root)),
    );
    if (resolvableToken) return resolveShellPath(config, resolvableToken, cwd);

    // 1b. A candidate that resolves under the somaHome PRIVATE root. This is
    //     the home-anchor leg: `~/.soma`, `$HOME/.soma`, `%USERPROFILE%/.soma`,
    //     `${env:USERPROFILE}/.soma`, and their `@`-glued forms all collapse
    //     through normalizeShellPathToken to a path under somaHome — a private
    //     scope root `policy check` honors regardless of policyMarkers (so this
    //     fires even with an empty marker set). The root is the enforceable
    //     source. One resolver-backed check closes every home-anchor spelling.
    const privateRoot = config.somaHome ? resolve(config.somaHome) : null;
    if (privateRoot) {
      const homeAnchored = candidates.find((token) => isUnderRoot(resolveShellPath(config, token, cwd), privateRoot));
      if (homeAnchored) return privateRoot;
    }

    // 2. No candidate resolves under a root, but the raw (separator-normalized)
    //    text still carries an absolute private marker as a substring.
    const text = normalizeSeparators(segment.join(" "));
    const marker = config.policyMarkers.find(
      (candidate) => isAbsolute(candidate) && text.includes(normalizeSeparators(candidate).replace(/\/+$/u, "")),
    );
    if (marker) return resolve(marker);

    // 3. A descriptor RELATIVE private prefix in the segment TEXT, at a
    //    token/path boundary. The full-text scan (not just per-token) is what
    //    catches a marker glued INSIDE an opaque alnum-led token that does not
    //    deglue — e.g. `iex"@.soma/x"`, where the `@` is a boundary in the
    //    joined text but the token starts `iex` so step 1/1b's per-token deglue
    //    leaves it intact. The optional `(?:\./|~/)?` anchor also covers the
    //    `@./.soma/`, `@~/.soma/` standalone forms. Boundary-gated and
    //    case-folded on win32 (mirroring matchesRelativePathPrefix), so a
    //    benign `my.somatic` and a nested `proj/.soma` (project-local, not the
    //    home root) do NOT match. Emits the prefix's somaHome-anchored root —
    //    a private scope root `policy check` honors regardless of
    //    policyMarkers.
    //
    // Note: an env-var home spelling embedded inside an opaque alnum-led token
    // (`iex"@$HOME/.soma/x"`) is reachable by neither the per-token deglue nor
    // this text scan; that residual is out of scope here and is not a valid
    // file-reading form.
    const home = somaHomeParent(config);
    if (home) {
      const fold = process.platform === "win32";
      const folded = fold ? text.toLowerCase() : text;
      // A boundary char is anything that cannot continue a path token.
      const boundary = "[^A-Za-z0-9._/~-]";
      // Optional home-relative anchor glued between the boundary and the
      // marker: `./` (cwd-relative) or `~/` (home-relative).
      const relAnchor = "(?:\\./|~/)?";
      for (const entry of privatePathPrefixes) {
        const prefix = fold ? entry.path.toLowerCase() : entry.path;
        const escaped = prefix.replace(/[.*+?^${}()|[\]\\]/gu, "\\$&");
        const prefixed = new RegExp(`(?:^|${boundary})${relAnchor}${escaped}/`, "u");
        const bare = entry.bare ? new RegExp(`(?:^|${boundary})${relAnchor}${escaped}(?:$|${boundary})`, "u") : undefined;
        if (prefixed.test(folded) || bare?.test(folded) === true) {
          return resolve(home, entry.path);
        }
      }
    }
    return undefined;
  }

  /**
   * Dialect pass: pwsh/cmd transfer + destructive verbs, nesting, and the
   * fail-closed-unknown backstop. Reuses the POSIX helpers; emits the same
   * target shapes the policy engine already denies.
   */
  function extractDialectShellTargets(config: ShellPolicyTargetConfig, tokens: readonly string[], cwd: string, readersTrusted: boolean, depth = 0): SomaPolicyBatchTarget[] {
    const targets: SomaPolicyBatchTarget[] = [];
    for (const segment of shellSegments(tokens)) {
      const commandIndex = skipShellPrefixes(segment);
      const verb = dialectVerb(segment[commandIndex]);

      // Nesting first: a wrapped command is parsed, not treated as one opaque
      // allowed token.
      if (depth < MAX_NESTING_DEPTH && (verb === "cmd" || verb === "powershell" || verb === "pwsh")) {
        const payload = dialectNestedPayloadTokens(segment, commandIndex, verb);
        if (payload) targets.push(...extractDialectShellTargets(config, payload, cwd, false, depth + 1));
        continue;
      }

      // Read-only allowlist and POSIX-owned verbs never fail closed here.
      if (POSIX_HANDLED_VERBS.has(verb) || isReadingSegment(config, segment, cwd, readersTrusted)) continue;
      if (readsFromSomaDirectory(config, tokens, segment, cwd, readersTrusted)) continue;

      const pathArgs = shellPathArguments(segment, commandIndex + 1);

      if (TRANSFER_VERBS.has(verb)) {
        const privateSource = firstPrivatePathToken(config, pathArgs, cwd);
        if (privateSource) {
          const destination = lastPathToken(pathArgs);
          const resolvedSource = resolveShellPath(config, privateSource, cwd);
          const resolvedDest = destination ? resolveShellPath(config, destination, cwd) : resolvedSource;
          targets.push(resolvedTransferTarget(resolvedDest, resolvedSource));
        }
        continue;
      }

      if (DESTRUCTIVE_VERBS.has(verb)) {
        targets.push(
          ...protectedPathTokens(config, pathArgs, cwd).map((token) => ({
            action: "delete" as const,
            filePath: resolveShellPath(config, token, cwd),
            content: "",
          })),
        );
        continue;
      }

      // Writing sinks are handled by the piped pass (their source is stdin);
      // recognized here so they are not misread as unknown.
      if (WRITE_SINK_VERBS.has(verb)) continue;

      // Fail-closed: an unrecognized verb that touches a private path must
      // produce a target so the policy check runs and denies. Same shape as
      // the transfer branch — a distinct destination keeps no explicit action
      // so the engine runs the private-source→public-dest leak check (a
      // per-target `action:"modify"` would instead ask "can I modify the public
      // dest?" and allow). Only when there is no separate destination do we
      // fall back to modify-of-private.
      const privateToken = firstPrivatePathToken(config, segment, cwd);
      if (privateToken) {
        // Resolve the source through the marker-aware backstop helper, not a
        // bare `resolveShellPath`: an opaque or glued token (`@<priv>`)
        // resolves to a toothless cwd-relative path that sits under NO private
        // root, so the emitted target was a no-op deny AND it preempted the
        // marker backstop below — a fail-open.
        const resolvedSource = matchedPrivateMarkerSource(config, segment, cwd) ?? resolveShellPath(config, privateToken, cwd);
        if (verb === "cd" || verb === "pushd") {
          // The commands after it use paths relative to the private directory,
          // which no pass resolves: the home directory stands in for wherever
          // they write.
          targets.push({ filePath: somaHomeParent(config) || cwd, sourcePath: resolvedSource, content: "", destinationAssumed: true });
          continue;
        }
        const destination =
          pathArgs.find((arg) => !hasPrivatePathReference(config, arg, cwd) && !isUnderRoot(resolveShellPath(config, arg, cwd), config.somaHome)) ??
          pathArgs.find((arg) => resolveShellPath(config, arg, cwd) !== resolvedSource);
        const resolvedDest = destination ? resolveShellPath(config, destination, cwd) : resolvedSource;
        targets.push({ ...resolvedTransferTarget(resolvedDest, resolvedSource), destinationAssumed: true });
      }
    }
    return targets;
  }

  /** Whether a token is `NAME=path` for a path in the skills directory, under a name the shell itself does not read. */
  function namesSkillPath(config: ShellPolicyTargetConfig, token: string, cwd: string): boolean {
    const separator = token.indexOf("=");
    const name = token.slice(0, Math.max(separator, 0));
    if (!/^[A-Za-z_]\w*$/u.test(name) || SELF_READ_NAME.test(name)) return false;
    return isUnderRoot(resolve(resolveShellPath(config, token.slice(separator + 1), cwd)), resolve(config.somaHome, "skills"));
  }

  /** Whether a segment only runs a script from the skills directory, with no private path among the script's arguments. */
  function runsSkillScript(config: ShellPolicyTargetConfig, command: string, args: readonly string[], cwd: string): boolean {
    const runner = SCRIPT_RUNNERS.has(dialectVerb(command));
    const scriptIndex = runner && args[0] === "run" ? 1 : 0;
    const script = runner ? (args.at(scriptIndex) ?? "") : command;
    if (runner ? !SCRIPT_FILE.test(script) : !script.includes("/")) return false;
    if (!isUnderRoot(resolve(resolveShellPath(config, script, cwd)), resolve(config.somaHome, "skills"))) return false;
    const pathArguments = (runner ? args.slice(scriptIndex + 1) : args).filter((arg) => /[./~$]/u.test(arg));
    return matchedPrivateMarkerSource(config, pathArguments, cwd) === undefined;
  }

  /** Whether a segment of a literal command only reads, or only runs a skill's own script. */
  function isReadingSegment(config: ShellPolicyTargetConfig, segment: readonly string[], cwd: string, readersTrusted: boolean): boolean {
    const commandIndex = skipShellPrefixes(segment);
    const verb = dialectVerb(segment[commandIndex]);
    if (READ_ONLY_VERBS.has(verb)) return !escapesReading(segment);
    const args = withoutDiscardedOutput(segment.slice(commandIndex + 1));
    if (!readersTrusted || args.some((arg) => arg === ">" || arg === ">>")) return false;
    if (Object.hasOwn(CONDITIONAL_READERS, verb)) return CONDITIONAL_READERS[verb](args);
    if (segment.every((token) => namesSkillPath(config, token, cwd))) return true;
    return runsSkillScript(config, segment[commandIndex] ?? "", args, cwd);
  }

  /**
   * Whether a literal command keeps what it reads on its own output: it
   * redirects nothing to a file (an `exec >file` would catch later reads), and
   * each pipe ends in a reader, or in a skill script with nothing private
   * before it.
   */
  function keepsOutput(config: ShellPolicyTargetConfig, tokens: readonly string[], cwd: string): boolean {
    if (redirectionTarget(tokens) !== undefined) return false;
    const segments = shellSegmentsWithOperators(tokens);
    return segments.every(({ tokens: segment }, index) => {
      if (index === 0 || segments[index - 1].operatorAfter !== "|") return true;
      if (!isReadingSegment(config, segment, cwd, true)) return false;
      if (isReaderVerb(segment)) return true;
      const upstream = segments.slice(0, index).flatMap((earlier) => earlier.tokens);
      return matchedPrivateMarkerSource(config, upstream, cwd) === undefined;
    });
  }

  /** The directory inside the Soma home a `cd` segment enters, or undefined for any other segment. */
  function enteredSomaDirectory(config: ShellPolicyTargetConfig, segment: readonly string[], cwd: string): string | undefined {
    const args = withoutDiscardedOutput(segment.slice(1));
    if (segment[0] !== "cd" || args.length !== 1) return undefined;
    const directory = resolve(resolveShellPath(config, args[0], cwd));
    return isUnderRoot(directory, resolve(config.somaHome)) ? directory : undefined;
  }

  /**
   * Whether a command enters one directory of the Soma home and from there only
   * reads or, inside the skills directory, runs that skill's scripts. Relative
   * paths after a `cd` are invisible to the other passes, so anything else, a
   * second `cd` included, keeps it denied.
   */
  function readsFromSomaDirectory(
    config: ShellPolicyTargetConfig,
    tokens: readonly string[],
    segment: readonly string[],
    cwd: string,
    readersTrusted: boolean,
  ): boolean {
    const directory = enteredSomaDirectory(config, segment, cwd);
    if (!readersTrusted || directory === undefined) return false;
    const others = shellSegments(tokens).filter((other) => other[0] !== "cd");
    const scriptsTrusted = isUnderRoot(directory, resolve(config.somaHome, "skills"));
    return (
      others.length === shellSegments(tokens).length - 1 &&
      others.every((other) => isReadingSegment(config, other, directory, readersTrusted) && (scriptsTrusted || isReaderVerb(other)))
    );
  }

  /**
   * Whether a segment's only private reference is the path it writes to
   * (`mv ./note ~/.codex/memories/note`), which is not an egress. True only when
   * the last argument is certainly the destination and nothing private remains
   * without it; any doubt leaves the segment to the fail-closed backstop.
   */
  function writesIntoPrivateRoot(config: ShellPolicyTargetConfig, { tokens: segment, commandIndex, verb }: ParsedShellSegment, cwd: string): boolean {
    const tokens = withoutDiscardedOutput(segment);
    if (!POSIX_DESTINATION_VERBS.has(verb) || namesTargetDirectory(verb, tokens)) return false;
    const destination = lastPathToken(tokens.slice(commandIndex + 1));
    if (destination === undefined) return false;
    const destinationIndex = tokens.lastIndexOf(destination);
    const rest = tokens.filter((_token, index) => index !== destinationIndex);
    return matchedPrivateMarkerSource(config, rest, cwd) === undefined;
  }

  /**
   * The no-silent-pass invariant's target leg: a segment that carries a
   * private-root marker but was classified by NO structured pass still produces
   * a fail-closed target, so `policy check` runs and denies. Read-only
   * inspection verbs and writing sinks are exempt, so legitimate inspection
   * and in-place writes stay allowed.
   */
  function extractFailClosedBackstopTargets(
    config: ShellPolicyTargetConfig,
    tokens: readonly string[],
    cwd: string,
    { literal, readersTrusted }: { literal: boolean; readersTrusted: boolean },
  ): SomaPolicyBatchTarget[] {
    const targets: SomaPolicyBatchTarget[] = [];
    for (const segment of shellSegments(tokens)) {
      if (segment.length === 0) continue;
      const commandIndex = skipShellPrefixes(segment);
      const verb = dialectVerb(segment[commandIndex]);
      if (WRITE_SINK_VERBS.has(verb) || isReadingSegment(config, segment, cwd, readersTrusted)) continue;
      const sourcePath = matchedPrivateMarkerSource(config, segment, cwd);
      if (!sourcePath) continue;
      if (literal && writesIntoPrivateRoot(config, { tokens: segment, commandIndex, verb }, cwd)) continue;
      if (readsFromSomaDirectory(config, tokens, segment, cwd, readersTrusted)) continue;
      // sourcePath is a private root; the working dir is the best-effort public
      // destination. A distinct destination keeps no explicit action so the
      // engine runs the private-source -> public-dest leak check.
      // A recognized write keeps its transfer reason even when its source was
      // only recovered here. This distinction changes reporting, not the target.
      const pathArgs = shellPathArguments(segment, commandIndex + 1);
      const namesDestination = redirectionTarget(segment) !== undefined
        || ((POSIX_DESTINATION_VERBS.has(verb) || TRANSFER_VERBS.has(verb)) && pathArgs.length > 1);
      targets.push({ ...resolvedTransferTarget(cwd, sourcePath), destinationAssumed: !namesDestination });
    }
    return targets;
  }

  /**
   * The targets of each command of a text that newlines and `&` separate. The
   * tokenizer reads such a text as one command unless it is literal. From a `cd`
   * into the Soma home on, the rest is one text, as its paths are relative.
   */
  function extractStatementTargets(config: ShellPolicyTargetConfig, { command, cwd }: ShellPolicyCommandContext): SomaPolicyBatchTarget[] {
    const written = splitShellFragments(command);
    if (written.statements.length < 2) return [];
    const expanded = withAssignmentsExpanded(written.code);
    const { code, statements } = splitShellFragments(expanded);
    const names = REDIRECTED_BLOCK.test(code) ? undefined : countNames(expanded);
    const entry = statements.findIndex((text) =>
      shellSegments(tokenizeShellCommand(text)).some((segment) => enteredSomaDirectory(config, skipCommandLeaders(segment).tokens, cwd) !== undefined));
    const texts = entry === -1 ? statements : [...statements.slice(0, entry), statements.slice(entry).join("\n")];
    return texts.flatMap((text) => extractCommandTargets(config, { command: text, cwd }, names));
  }

  /** The targets of one command, read without the commands nested in it. With `names`, counted in the text it is part of, reserved words are not read as commands. */
  function extractCommandTargets(config: ShellPolicyTargetConfig, context: ShellPolicyCommandContext, names?: ReadonlyMap<string, number>): SomaPolicyBatchTarget[] {
    const command = withRemoteCommandsHidden(withAssignmentsExpanded(withLinesJoined(context.command)));
    const literal = isLiteralShellCommand(command);
    const written = tokenizeShellCommand(command, literal);
    const tokens = names === undefined ? written : withoutLeaders(written, names);
    // A `GIT_*` variable can name a program that git runs.
    const readersTrusted = literal && !tokens.some((token) => /^GIT_\w*=/u.test(token)) && keepsOutput(config, tokens, context.cwd);
    const destructiveTargets = extractDestructiveShellTargets(config, tokens, context.cwd);
    const transferTargets = extractPrivateShellTransferTargets(config, tokens, context.cwd);
    const pipedTransferTargets = extractPipedPrivateShellTransferTargets(config, tokens, context.cwd);
    // pwsh/cmd dialect coverage + fail-closed unknown verbs.
    const dialectTargets = extractDialectShellTargets(config, tokens, context.cwd, readersTrusted);
    const structured = [...destructiveTargets, ...transferTargets, ...pipedTransferTargets, ...dialectTargets];
    if (structured.length > 0) return structured;
    // No structured pass produced a target — fail closed if a private marker is
    // nonetheless present in a non-read-only/non-sink segment.
    return extractFailClosedBackstopTargets(config, tokens, context.cwd, { literal, readersTrusted });
  }

  return function extractShellTarget(config: ShellPolicyTargetConfig, { command, cwd }: ShellPolicyCommandContext): SomaPolicyBatchTarget[] {
    if (onlyReads(command)) return [];
    return commandWithNested(command).flatMap((text) => [
      ...extractCommandTargets(config, { command: text, cwd }),
      ...extractStatementTargets(config, { command: text, cwd }),
    ]);
  };
}

// --- the tool-input layer ---

/** The invocation one hook payload normalizes to, plus what the keys said. */
interface NormalizedToolInvocation {
  readonly toolName: string;
  readonly rawToolInput: RawToolInput;
  readonly toolInput: Record<string, unknown>;
  readonly cwd: string;
  readonly filePath: string;
  readonly sourcePath?: string;
  readonly command: string;
}

/**
 * The raw tool input a payload carries: an object for most tools, the patch
 * text itself for `apply_patch`, or nothing when the payload names none. Values
 * of any other shape carry no target.
 */
type RawToolInput = string | Record<string, unknown> | undefined;

/** The first listed key whose value is present (not null, not undefined). */
function firstPayloadValue(input: Record<string, unknown>, keys: readonly string[]): RawToolInput {
  for (const key of keys) {
    const value = input[key];
    if (value === undefined || value === null) continue;
    if (typeof value === "string") return value;
    if (typeof value === "object" && !Array.isArray(value)) return value as Record<string, unknown>;
    return undefined;
  }
  return undefined;
}

/** The first listed key carrying a non-empty string. */
function firstStringAlias(source: Record<string, unknown>, keys: readonly string[], fallback?: string): string | undefined {
  for (const key of keys) {
    const value = source[key];
    if (typeof value === "string" && value.length > 0) return value;
  }
  return fallback;
}

function normalizeToolInvocation(descriptor: AdapterPolicyTargetDescriptor, input: Record<string, unknown>): NormalizedToolInvocation {
  const toolName = firstStringAlias(input, descriptor.keys.toolName, "") ?? "";
  const rawToolInput = firstPayloadValue(input, descriptor.keys.toolInput);
  const toolInput = typeof rawToolInput === "object" ? rawToolInput : {};
  // The hook payload names the session directory. A payload without one falls
  // back to `.` — the hook process directory, which is the directory a hook
  // runs in. The core never reads the process cwd itself.
  const cwd = firstStringAlias(input, ["cwd"], ".") ?? ".";
  const filePath = resolveToolPath(firstStringAlias(toolInput, descriptor.keys.filePath, cwd) ?? cwd, cwd);
  const rawSourcePath = firstStringAlias(toolInput, descriptor.keys.sourcePath);
  const command =
    typeof rawToolInput === "string"
      ? rawToolInput
      : firstStringAlias(toolInput, descriptor.keys.command, "") ?? "";

  return {
    toolName,
    rawToolInput,
    toolInput,
    cwd,
    filePath,
    sourcePath: rawSourcePath ? resolveToolPath(rawSourcePath, cwd) : undefined,
    command,
  };
}

function contentTarget(
  config: ShellPolicyTargetConfig,
  context: NormalizedToolInvocation,
  source: Record<string, unknown>,
  keys: readonly string[],
): SomaPolicyBatchTarget {
  return {
    filePath: context.filePath,
    sourcePath: context.sourcePath,
    content: policyRelevantContent(config, firstStringAlias(source, keys)),
  };
}

function extractWriteTarget(config: ShellPolicyTargetConfig, descriptor: AdapterPolicyTargetDescriptor, context: NormalizedToolInvocation): SomaPolicyBatchTarget[] {
  return [contentTarget(config, context, context.toolInput, descriptor.keys.content)];
}

function extractEditTarget(config: ShellPolicyTargetConfig, descriptor: AdapterPolicyTargetDescriptor, context: NormalizedToolInvocation): SomaPolicyBatchTarget[] {
  return [contentTarget(config, context, context.toolInput, descriptor.keys.editContent)];
}

function extractMultiEditTargets(config: ShellPolicyTargetConfig, descriptor: AdapterPolicyTargetDescriptor, context: NormalizedToolInvocation): SomaPolicyBatchTarget[] {
  const edits = Array.isArray(context.toolInput.edits) ? context.toolInput.edits : [];
  return edits.map((edit) => {
    const entry = edit !== null && typeof edit === "object" ? (edit as Record<string, unknown>) : {};
    return contentTarget(config, context, entry, descriptor.keys.editContent);
  });
}

function pushPatchTarget(config: ShellPolicyTargetConfig, targets: SomaPolicyBatchTarget[], target: PatchTarget | undefined): void {
  if (!target) return;
  targets.push({
    action: target.action,
    filePath: target.filePath,
    sourcePath: target.sourcePath,
    content: target.lines.filter((line) => hasSomaPolicyMarker(config, line)).join("\n"),
  });
}

interface PatchTarget {
  filePath: string;
  action?: "write" | "delete";
  sourcePath?: string;
  lines: string[];
}

function extractPatchTargets(config: ShellPolicyTargetConfig, patch: string, cwd: string): SomaPolicyBatchTarget[] {
  const targets: SomaPolicyBatchTarget[] = [];
  let current: PatchTarget | undefined;
  const pattern = /^\*\*\* (Add|Update|Delete) File: (.+)$/u;
  const movePattern = /^\*\*\* Move to: (.+)$/u;

  for (const line of patch.split("\n")) {
    const moveMatch = movePattern.exec(line);
    if (moveMatch) {
      if (current) {
        const originalFilePath = current.filePath;
        current.filePath = resolveToolPath(moveMatch[1].trim(), cwd);
        current.sourcePath = current.sourcePath ?? originalFilePath;
      } else {
        current = { filePath: resolveToolPath(moveMatch[1].trim(), cwd), sourcePath: config.somaHome, lines: [] };
      }
      continue;
    }

    const fileMatch = pattern.exec(line);
    if (fileMatch) {
      pushPatchTarget(config, targets, current);
      const operation = fileMatch[1];
      current = {
        filePath: resolveToolPath(fileMatch[2].trim(), cwd),
        action: operation === "Delete" ? "delete" : "write",
        lines: [],
      };
      continue;
    }

    if (current && line.startsWith("+") && !line.startsWith("+++")) {
      current.lines.push(line.slice(1));
    }
  }

  pushPatchTarget(config, targets, current);
  return targets;
}

function extractApplyPatchTargets(config: ShellPolicyTargetConfig, descriptor: AdapterPolicyTargetDescriptor, context: NormalizedToolInvocation): SomaPolicyBatchTarget[] {
  const content =
    typeof context.rawToolInput === "string"
      ? context.rawToolInput
      : firstStringAlias(context.toolInput, ["patch", ...descriptor.keys.command]) ?? JSON.stringify(context.toolInput);
  if (!hasPotentialPrivateSourceReference(config, content) && !content.includes("*** Move to:")) return [];
  const targets = extractPatchTargets(config, content, context.cwd);
  return targets.length > 0 ? targets : [{ filePath: context.cwd, content: policyRelevantContent(config, content) }];
}

function extractReadInboundContentTarget(config: ShellPolicyTargetConfig, context: NormalizedToolInvocation): SomaPolicyBatchTarget[] {
  const roots = config.inboundSecurity?.untrustedRoots ?? [];
  return roots.some((root) => isUnderRoot(resolve(context.filePath), resolve(root))) ? [{ filePath: context.filePath }] : [];
}

export function shouldCheckPolicyTarget(config: ShellPolicyTargetConfig, target: SomaPolicyBatchTarget): boolean {
  return target.action === "delete" || target.action === "modify" || Boolean(target.sourcePath) || hasSomaPolicyMarker(config, target.content);
}

/**
 * Build the extractor set for one adapter. The descriptor supplies the
 * adapter's path-prefix lists, its tool-name map and its payload key names —
 * nothing else reaches the core.
 */
export function createAdapterPolicyTargets(descriptor: AdapterPolicyTargetDescriptor): AdapterPolicyTargets {
  const extractShellTarget = createShellPolicyExtractor(descriptor);
  const writeKinds: Partial<Record<HookToolKind, (config: ShellPolicyTargetConfig, descriptor: AdapterPolicyTargetDescriptor, context: NormalizedToolInvocation) => SomaPolicyBatchTarget[]>> = {
    write: extractWriteTarget,
    edit: extractEditTarget,
    "multi-edit": extractMultiEditTargets,
    "apply-patch": extractApplyPatchTargets,
  };

  return {
    extractShellTarget,
    extractWriteTargets(config, input) {
      const context = normalizeToolInvocation(descriptor, input);
      const kind = descriptor.targetExtractors[context.toolName];
      if (kind === undefined) return [];
      if (kind === "shell") return extractShellTarget(config, { command: context.command, cwd: context.cwd });
      const extractor = writeKinds[kind];
      return extractor ? extractor(config, descriptor, context) : [];
    },
    extractInboundContentTargets(config, input) {
      const context = normalizeToolInvocation(descriptor, input);
      return descriptor.inboundTargetExtractors.includes(context.toolName) ? extractReadInboundContentTarget(config, context) : [];
    },
    shouldCheckPolicyTarget,
  };
}
