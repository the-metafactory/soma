/**
 * The read-the-VSA gate (VSA.md ISC-5 to ISC-7): in a project with a `VSA.md`,
 * a session's first file edit is denied until the session has read that file.
 *
 * The rule lives here. Claude Code reaches it through the policy guard, Codex
 * and Grok through `soma vsa gate`, and Pi.dev by importing this module.
 *
 * A read leaves a receipt under `<soma-home>/memory/STATE/vsa-read/`, keyed by
 * session id and canonical `VSA.md` path, so it outlives the hook process that
 * saw the read.
 */
import { createHash } from "node:crypto";
import { mkdir, realpath, rename, stat, writeFile } from "node:fs/promises";
import { dirname, isAbsolute, join, relative, resolve } from "node:path";
import { isEnoent } from "../core/index";

export const VSA_FILE_NAME = "VSA.md";
export const SOMA_SESSION_ENV = "SOMA_SESSION_ID";

/**
 * Lowercased names of the tools that change a file. A shell is not one: the
 * gate does not parse what a command writes, so a shell command is never denied.
 */
const MUTATING_TOOLS = ["edit", "write", "multiedit", "notebookedit", "strreplace", "apply_patch"] as const;
/** Lowercased names of the shell tools, whose commands may read `VSA.md`. */
const SHELL_TOOLS = ["bash", "shell", "exec_command"] as const;
/** Commands that print a file; one of them naming `VSA.md` counts as a read. */
const SHELL_READERS = ["cat", "head", "tail", "sed", "less", "more", "bat", "nl", "awk", "grep", "rg"] as const;
/** Tool-input keys that hold the target file path, in order of preference. */
const PATH_KEYS = ["file_path", "filePath", "notebook_path", "path"] as const;
/** Tool-input keys that hold a shell command or a patch body. */
const COMMAND_KEYS = ["command", "cmd", "input", "patch"] as const;

/** `apply_patch` names each file it touches on one of these header lines. */
const PATCH_FILE_HEADER = /^\*\*\* (?:Add|Update|Delete) File: (.+)$/gm;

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

/** The absolute path, with symlinks resolved when the file exists. */
async function canonical(path: string, cwd: string): Promise<string> {
  const absolute = resolve(cwd, path);
  return (await exists(absolute)) ? realpath(absolute) : absolute;
}

/**
 * The `VSA.md` that governs `cwd`: the nearest one walking up to the git root.
 * Outside a git repository only a `VSA.md` in `cwd` itself governs it, so a
 * stray file in a parent directory does not hold unrelated work.
 */
export async function findGoverningVsa(cwd: string): Promise<string | undefined> {
  const start = resolve(cwd);
  let nearest: string | undefined;

  for (let dir = start; ; dir = dirname(dir)) {
    const candidate = join(dir, VSA_FILE_NAME);
    if (nearest === undefined && (await exists(candidate))) nearest = candidate;

    const isGitRoot = await exists(join(dir, ".git"));
    if (isGitRoot) return nearest === undefined ? undefined : realpath(nearest);

    const isFilesystemRoot = dirname(dir) === dir;
    if (isFilesystemRoot) {
      if (nearest !== undefined && dirname(nearest) === start) return realpath(nearest);
      return undefined;
    }
  }
}

/** Whether any segment of `command` runs a file reader on the governing `VSA.md`. */
async function shellCommandReads(command: string, cwd: string, vsaPath: string): Promise<boolean> {
  for (const segment of command.split(/[;&|\n]+/)) {
    const words = segment.trim().split(/\s+/).map((word) => word.replace(/^['"]|['"]$/g, ""));
    const [verb, ...args] = words;
    const program = verb.split("/").pop() ?? "";
    if (!isOneOf(SHELL_READERS, program)) continue;

    for (const arg of args) {
      if (arg.endsWith(VSA_FILE_NAME) && (await canonical(arg, cwd)) === vsaPath) return true;
    }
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

function isInsideProject(vsaPath: string, target: string): boolean {
  const fromRoot = relative(dirname(vsaPath), target);
  return !fromRoot.startsWith("..") && !isAbsolute(fromRoot);
}

const allow = (reason: string): VsaReadGateResult => ({ decision: "allow", reason });

/**
 * Allows a ranger worker session, a call without a session id, a project
 * without a `VSA.md`, every read and every shell command; a read of the
 * governing `VSA.md` records the receipt. Denies a file edit inside the
 * project (or one whose target it cannot see) until the receipt exists.
 */
export async function evaluateVsaReadBeforeEditGate(options: VsaReadGateOptions): Promise<VsaReadGateResult> {
  const sessionId = options.sessionId?.trim();
  if (options.actor === "ranger" || !sessionId) return allow("No interactive session to hold to the VSA.");

  const tool = options.toolName.toLowerCase();
  const mutating = isOneOf(MUTATING_TOOLS, tool);
  const mayRead = tool === "read" || isOneOf(SHELL_TOOLS, tool);
  if (!mutating && !mayRead) return allow("Not an edit.");

  const vsaPath = await findGoverningVsa(options.cwd);
  if (vsaPath === undefined) return allow(`No ${VSA_FILE_NAME} governs this workspace.`);

  const receipt = vsaReadReceiptPath(options.somaHome, sessionId, vsaPath);
  const targets = await Promise.all(options.targetPaths.map((path) => canonical(path, options.cwd)));

  if (!mutating) {
    const readsVsa = tool === "read"
      ? targets.includes(vsaPath)
      : await shellCommandReads(options.command ?? "", options.cwd, vsaPath);
    if (!readsVsa) return allow("The gate never blocks a read.");
    if (options.record !== false) await recordVsaRead(receipt, sessionId, vsaPath);
    return allow(`Read of ${vsaPath}.`);
  }

  // An edit with known targets that all lie outside the project is not this VSA's business.
  const outsideProject = targets.length > 0 && !targets.some((target) => isInsideProject(vsaPath, target));
  if (outsideProject) return allow("The edit lies outside the project this VSA governs.");
  if (await exists(receipt)) return allow(`This session has read ${vsaPath}.`);

  return {
    decision: "deny",
    reason:
      `Soma VSA gate: read ${vsaPath} before the first edit in this project; it states the ideal state its maintainers confirmed. ` +
      `A Read of ${VSA_FILE_NAME} in this session unlocks edits.`,
  };
}
