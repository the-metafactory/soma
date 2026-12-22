/**
 * The read-the-VSA gate (VSA.md ISC-5 to ISC-7): in a project with a `VSA.md`,
 * a session's first file edit is denied until the session has read that file.
 *
 * The rule lives here. The Claude Code, Codex and Grok hooks and the Pi.dev
 * extension reach it through the policy guard. `soma vsa gate` remains for Codex
 * and Grok hooks installed before they called the guard.
 *
 * A read leaves a receipt under `<soma-home>/memory/STATE/vsa-read/`, keyed by
 * session id and canonical `VSA.md` path, so it outlives the hook process that
 * saw the read.
 */
import { createHash } from "node:crypto";
import { mkdir, realpath, rename, stat, writeFile } from "node:fs/promises";
import { basename, dirname, isAbsolute, join, relative, resolve, sep } from "node:path";
import { isEnoent } from "../core/index";
import { shellSegments, tokenizeCommand } from "./runtime-policy";

export const VSA_FILE_NAME = "VSA.md";
export const SOMA_SESSION_ENV = "SOMA_SESSION_ID";

/**
 * Lowercased names of the tools that change a file. A shell is not one: the
 * gate does not parse what a command writes, so a shell command is never denied.
 */
const MUTATING_TOOLS = ["edit", "write", "multiedit", "notebookedit", "strreplace", "apply_patch"] as const;
/** Lowercased names of the shell tools, whose commands may read `VSA.md`. */
const SHELL_TOOLS = ["bash", "shell", "exec_command"] as const;
/**
 * Commands that print a file; one of them naming `VSA.md` counts as a read. A
 * search (`grep`, `rg`) is not one: it shows only the lines that match.
 */
const SHELL_READERS = ["cat", "head", "tail", "sed", "less", "more", "bat", "nl", "awk"] as const;
/** Readers whose first operand is a script, not a file. */
const SCRIPT_READERS: readonly string[] = ["sed", "awk"];
/** Tool-input keys that hold the target file path, in order of preference. */
const PATH_KEYS = ["file_path", "filePath", "notebook_path", "path", "target_file", "target_notebook"] as const;
/** Tool-input keys that hold a shell command or a patch body. */
const COMMAND_KEYS = ["command", "cmd", "input", "patch"] as const;

/** `apply_patch` names each file it touches, and each move destination, on one of these header lines. */
const PATCH_FILE_HEADER = /^\*\*\* (?:(?:Add|Update|Delete) File|Move to): (.+)$/gm;

export interface VsaReadGateOptions {
  somaHome: string;
  sessionId?: string;
  /** `ranger` for a ranger worker session; ranger's claim gate holds those to the VSA. */
  actor?: string;
  cwd: string;
  toolName: string;
  targetPaths: readonly string[];
  command?: string;
  /** False when a later check may still deny the read, so no receipt is written. */
  record?: boolean;
}

export interface VsaReadGateResult {
  decision: "allow" | "deny";
  reason: string;
  /** Set when a missing session id let through an edit the gate would have judged. */
  warning?: string;
}

function isOneOf(list: readonly string[], value: string): boolean {
  return list.includes(value);
}

/** Ranger sets `RANGER_JOURNAL_PATH` in every worker session it spawns. */
export function vsaGateActorFromEnv(env: Readonly<Record<string, string | undefined>>): string | undefined {
  return env.RANGER_JOURNAL_PATH ? "ranger" : undefined;
}

/** The target paths and the command a raw tool input names. */
export function vsaGateCallFromToolInput(input: Readonly<Record<string, unknown>>): { targetPaths: string[]; command?: string } {
  const path = PATH_KEYS.map((key) => input[key]).find((value): value is string => typeof value === "string" && value.length > 0);
  const command = COMMAND_KEYS.map((key) => input[key]).find((value): value is string => typeof value === "string");

  const targetPaths = path === undefined ? [] : [path];
  if (command !== undefined) {
    for (const match of command.matchAll(PATCH_FILE_HEADER)) targetPaths.push(match[1].trim());
  }
  return command === undefined ? { targetPaths } : { targetPaths, command };
}

async function exists(path: string): Promise<boolean> {
  try {
    await stat(path);
    return true;
  } catch (error) {
    // ENOTDIR: a parent component is a file, so the path cannot exist.
    if (isEnoent(error) || (error as { code?: unknown }).code === "ENOTDIR") return false;
    throw error;
  }
}

/**
 * The absolute path with symlinks resolved. A file that does not exist yet
 * resolves through its nearest existing ancestor, so a new file written
 * through a symlinked directory lands in the same tree as the project root.
 */
async function canonical(path: string, cwd: string): Promise<string> {
  const absolute = resolve(cwd, path);
  if (await exists(absolute)) return realpath(absolute);
  const parent = dirname(absolute);
  if (parent === absolute) return absolute;
  return join(await canonical(parent, cwd), basename(absolute));
}

export interface GoverningVsa {
  /** The canonical `VSA.md`, which keys the receipt and is what a read must reach. */
  vsaPath: string;
  /**
   * The canonical directory the `VSA.md` was found in. A symlinked `VSA.md`
   * may resolve elsewhere, so the project is where it was found, not where it points.
   */
  projectRoot: string;
}

async function governing(found: string): Promise<GoverningVsa> {
  const [vsaPath, projectRoot] = await Promise.all([realpath(found), realpath(dirname(found))]);
  return { vsaPath, projectRoot };
}

/**
 * The `VSA.md` that governs `cwd`: the nearest one walking up to the git root.
 * Outside a git repository only a `VSA.md` in `cwd` itself governs it, so a
 * stray file in a parent directory does not hold unrelated work.
 */
export async function findGoverningVsa(cwd: string): Promise<GoverningVsa | undefined> {
  const start = resolve(cwd);
  let nearest: string | undefined;

  for (let dir = start; ; dir = dirname(dir)) {
    const candidate = join(dir, VSA_FILE_NAME);
    if (nearest === undefined && (await exists(candidate))) nearest = candidate;

    const isGitRoot = await exists(join(dir, ".git"));
    if (isGitRoot) return nearest === undefined ? undefined : governing(nearest);

    const isFilesystemRoot = dirname(dir) === dir;
    if (isFilesystemRoot) {
      if (nearest !== undefined && dirname(nearest) === start) return governing(nearest);
      return undefined;
    }
  }
}

/**
 * Whether `command` starts by running a file reader on the governing `VSA.md`.
 * Only the first simple command counts: a later one may never run
 * (`false && cat VSA.md`), and the gate does not evaluate the shell.
 */
async function shellCommandReads(command: string, cwd: string, vsaPath: string): Promise<boolean> {
  // Quote-aware words of the first simple command, so `cat "other VSA.md"` names one file.
  const firstCommand = shellSegments(tokenizeCommand(command, { newlineAsSeparator: true }))[0]?.tokens ?? [];
  // A word starting with `#` opens a comment; the shell runs nothing after it.
  const commentAt = firstCommand.findIndex((word) => word.startsWith("#"));
  const words = commentAt === -1 ? firstCommand : firstCommand.slice(0, commentAt);
  const [verb = "", ...args] = words;
  const program = verb.split("/").pop() ?? "";
  if (!isOneOf(SHELL_READERS, program)) return false;

  // `sed -i` rewrites the file in place; that is an edit, not a read.
  const inPlace = args.some((arg) => /^-[a-zA-Z]*i/.test(arg) || arg.startsWith("--in-place"));
  if (program === "sed" && inPlace) return false;

  let operands = args.filter((arg) => !arg.startsWith("-"));
  if (SCRIPT_READERS.includes(program)) operands = operands.slice(1);

  for (const operand of operands) {
    if (operand.endsWith(VSA_FILE_NAME) && (await canonical(operand, cwd)) === vsaPath) return true;
  }
  return false;
}

/** Whether a Read tool call targets the governing `VSA.md`. */
async function readToolReadsVsa(targetPaths: readonly string[], cwd: string, vsaPath: string): Promise<boolean> {
  for (const path of targetPaths) {
    if ((await canonical(path, cwd)) === vsaPath) return true;
  }
  return false;
}

export function vsaReadReceiptPath(somaHome: string, sessionId: string, vsaPath: string): string {
  const key = createHash("sha256").update(`${sessionId}\0${vsaPath}`).digest("hex");
  return join(somaHome, "memory", "STATE", "vsa-read", `${key}.json`);
}

/** Writes the receipt through a temp file and a rename, so a reader never sees half of it. */
async function recordVsaRead(receipt: string, sessionId: string, vsaPath: string): Promise<void> {
  await mkdir(dirname(receipt), { recursive: true });
  const temp = `${receipt}.${process.pid}.tmp`;
  await writeFile(temp, `${JSON.stringify({ sessionId, vsaPath, readAt: new Date().toISOString() })}\n`);
  await rename(temp, receipt);
}

function isInsideProject(projectRoot: string, target: string): boolean {
  const fromRoot = relative(projectRoot, target);
  // `..config/x.ts` is inside; only a `..` path segment leaves the project.
  const leaves = fromRoot === ".." || fromRoot.startsWith(`..${sep}`);
  return !leaves && !isAbsolute(fromRoot);
}

const OUTSIDE_PROJECT = "The edit lies outside the project this VSA governs.";

/** Whether every target of an edit is known and lies outside the project. */
async function liesOutsideProject({ targetPaths, cwd }: VsaReadGateOptions, projectRoot: string): Promise<boolean> {
  const targets = await Promise.all(targetPaths.map((path) => canonical(path, cwd)));
  return targets.length > 0 && !targets.some((target) => isInsideProject(projectRoot, target));
}

const allow = (reason: string): VsaReadGateResult => ({ decision: "allow", reason });

/**
 * Allows a ranger worker session, a project without a `VSA.md`, every read and
 * every shell command; a read of the governing `VSA.md` records the receipt.
 * Denies a file edit inside the project (or one whose target it cannot see)
 * until the receipt exists; without a session id it allows that edit with a
 * warning.
 */
export async function evaluateVsaReadBeforeEditGate(options: VsaReadGateOptions): Promise<VsaReadGateResult> {
  const sessionId = options.sessionId?.trim();
  if (options.actor === "ranger") return allow("No interactive session to hold to the VSA.");

  const tool = options.toolName.toLowerCase();
  const mutating = isOneOf(MUTATING_TOOLS, tool);
  const mayRead = tool === "read" || isOneOf(SHELL_TOOLS, tool);
  if (!mutating && !mayRead) return allow("Not an edit.");

  // A read that never names VSA.md cannot earn a receipt; skip the directory walk.
  const namesVsa = [...options.targetPaths, options.command ?? ""].some((text) => text.includes(VSA_FILE_NAME));
  if (!mutating && (!namesVsa || !sessionId)) return allow("The gate never blocks a read.");

  const governs = await findGoverningVsa(options.cwd);
  if (governs === undefined) return allow(`No ${VSA_FILE_NAME} governs this workspace.`);
  const { vsaPath, projectRoot } = governs;

  if (!sessionId) {
    if (await liesOutsideProject(options, projectRoot)) return allow(OUTSIDE_PROJECT);
    const warning = `Soma VSA gate is off for this edit: the call carries no session id, so nothing shows whether ${vsaPath} was read.`;
    return { ...allow("No session to hold to the VSA."), warning };
  }

  const receipt = vsaReadReceiptPath(options.somaHome, sessionId, vsaPath);

  if (!mutating) {
    const readsVsa = tool === "read"
      ? await readToolReadsVsa(options.targetPaths, options.cwd, vsaPath)
      : await shellCommandReads(options.command ?? "", options.cwd, vsaPath);
    if (!readsVsa) return allow("The gate never blocks a read.");
    if (options.record === false) return allow(`Read of ${vsaPath}.`);
    try {
      await recordVsaRead(receipt, sessionId, vsaPath);
    } catch (error) {
      // The gate never blocks a read (ISC-7). Without a receipt, edits stay held.
      const message = error instanceof Error ? error.message : String(error);
      return allow(`Read of ${vsaPath}; its receipt was not saved (${message}), so edits stay held until a read is recorded.`);
    }
    return allow(`Read of ${vsaPath}.`);
  }

  if (await exists(receipt)) return allow(`This session has read ${vsaPath}.`);

  if (await liesOutsideProject(options, projectRoot)) return allow(OUTSIDE_PROJECT);

  return {
    decision: "deny",
    reason:
      `Soma VSA gate: read ${vsaPath} before the first edit in this project; it states the ideal state its maintainers confirmed. ` +
      `A Read of ${VSA_FILE_NAME} in this session unlocks edits.`,
  };
}
