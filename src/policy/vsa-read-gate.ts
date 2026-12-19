/**
 * The read-the-VSA gate (VSA.md ISC-5 to ISC-7): in a project with a `VSA.md`,
 * a session's first file edit is denied until the session has read that file.
 * The rule lives here; Claude Code reaches it through the policy guard, Codex
 * and Grok through `soma vsa gate`, Pi.dev by importing this module. A read
 * leaves a receipt under `<soma-home>/memory/STATE/vsa-read/`, keyed by session
 * id and canonical path, so it outlives the hook process that saw it.
 */
import { createHash } from "node:crypto";
import { mkdir, realpath, rename, stat, writeFile } from "node:fs/promises";
import { dirname, isAbsolute, join, relative, resolve } from "node:path";
import { isEnoent } from "../core/index";

export const VSA_FILE_NAME = "VSA.md";
export const SOMA_SESSION_ENV = "SOMA_SESSION_ID";
/** Lowercased tool names that change a file. A shell is not one: the gate does not parse what a command writes. */
const MUTATING_TOOLS = ["edit", "write", "multiedit", "notebookedit", "strreplace", "apply_patch"] as const;
const SHELL_TOOLS = ["bash", "shell", "exec_command"] as const;
const SHELL_READERS = ["cat", "head", "tail", "sed", "less", "more", "bat", "nl", "awk", "grep", "rg"] as const;
const PATH_KEYS = ["file_path", "filePath", "notebook_path", "path"] as const;
const COMMAND_KEYS = ["command", "cmd", "input", "patch"] as const;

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

/** Ranger sets `RANGER_JOURNAL_PATH` in every worker session it spawns. */
export function vsaGateActorFromEnv(env: Readonly<Record<string, string | undefined>>): string | undefined {
  return env.RANGER_JOURNAL_PATH ? "ranger" : undefined;
}

/** The paths and command a raw tool input names; an `apply_patch` body names its files on `*** Update File:` lines. */
export function vsaGateCallFromToolInput(input: Readonly<Record<string, unknown>>): { targetPaths: string[]; command?: string } {
  const path = PATH_KEYS.map((key) => input[key]).find((value): value is string => typeof value === "string" && value.length > 0);
  const command = COMMAND_KEYS.map((key) => input[key]).find((value): value is string => typeof value === "string");
  const patched = [...(command ?? "").matchAll(/^\*\*\* (?:Add|Update|Delete) File: (.+)$/gm)].map((match) => match[1].trim());
  return { targetPaths: [...(path === undefined ? [] : [path]), ...patched], ...(command === undefined ? {} : { command }) };
}

async function exists(path: string): Promise<boolean> {
  try {
    await stat(path);
    return true;
  } catch (error) {
    if (isEnoent(error) || (error as { code?: unknown }).code === "ENOTDIR") return false;
    throw error;
  }
}

async function canonical(path: string, cwd: string): Promise<string> {
  const absolute = resolve(cwd, path);
  return (await exists(absolute)) ? realpath(absolute) : absolute;
}

/** The nearest `VSA.md` from `cwd` up to the git root; outside a repository only `cwd` itself. */
export async function findGoverningVsa(cwd: string): Promise<string | undefined> {
  let nearest: string | undefined;
  for (let dir = resolve(cwd); ; dir = dirname(dir)) {
    if (nearest === undefined && (await exists(join(dir, VSA_FILE_NAME)))) nearest = join(dir, VSA_FILE_NAME);
    if (await exists(join(dir, ".git"))) return nearest && realpath(nearest);
    if (dirname(dir) === dir) return nearest === join(resolve(cwd), VSA_FILE_NAME) ? realpath(nearest) : undefined;
  }
}

async function shellReads(command: string, cwd: string, vsaPath: string): Promise<boolean> {
  for (const segment of command.split(/[;&|\n]+/)) {
    const [verb, ...words] = segment.trim().split(/\s+/).map((word) => word.replace(/^['"]|['"]$/g, ""));
    if (!(SHELL_READERS as readonly string[]).includes(verb.split("/").pop() ?? "")) continue;
    for (const word of words) if (word.endsWith(VSA_FILE_NAME) && (await canonical(word, cwd)) === vsaPath) return true;
  }
  return false;
}

export function vsaReadReceiptPath(somaHome: string, sessionId: string, vsaPath: string): string {
  const key = createHash("sha256").update(`${sessionId}\0${vsaPath}`).digest("hex");
  return join(somaHome, "memory", "STATE", "vsa-read", `${key}.json`);
}

/**
 * Allows a ranger worker session, a call without a session id, a project
 * without a `VSA.md`, every read and every shell command; a read of the
 * governing `VSA.md` records the receipt. Denies a file edit inside the
 * project (or at paths it cannot see) until the receipt exists.
 */
export async function evaluateVsaReadBeforeEditGate(options: VsaReadGateOptions): Promise<VsaReadGateResult> {
  const sessionId = options.sessionId?.trim();
  const tool = options.toolName.toLowerCase();
  const mutating = (MUTATING_TOOLS as readonly string[]).includes(tool);
  if (options.actor === "ranger" || !sessionId) return { decision: "allow", reason: "No interactive session to hold to the VSA." };
  if (!mutating && tool !== "read" && !(SHELL_TOOLS as readonly string[]).includes(tool)) return { decision: "allow", reason: "Not an edit." };
  const vsaPath = await findGoverningVsa(options.cwd);
  if (vsaPath === undefined) return { decision: "allow", reason: `No ${VSA_FILE_NAME} governs this workspace.` };
  const receipt = vsaReadReceiptPath(options.somaHome, sessionId, vsaPath);
  const targets = await Promise.all(options.targetPaths.map((path) => canonical(path, options.cwd)));

  if (!mutating) {
    const reads = tool === "read" ? targets.includes(vsaPath) : await shellReads(options.command ?? "", options.cwd, vsaPath);
    if (reads && options.record !== false) {
      await mkdir(dirname(receipt), { recursive: true });
      await writeFile(`${receipt}.${process.pid}.tmp`, `${JSON.stringify({ sessionId, vsaPath, readAt: new Date().toISOString() })}\n`);
      await rename(`${receipt}.${process.pid}.tmp`, receipt);
    }
    return { decision: "allow", reason: reads ? `Read of ${vsaPath}.` : "The gate never blocks a read." };
  }
  const inside = (target: string) => !relative(dirname(vsaPath), target).startsWith("..") && !isAbsolute(relative(dirname(vsaPath), target));
  if ((targets.length > 0 && !targets.some(inside)) || (await exists(receipt))) return { decision: "allow", reason: "The VSA does not hold this edit back." };
  return {
    decision: "deny",
    reason: `Soma VSA gate: read ${vsaPath} before the first edit in this project; it states the ideal state its maintainers confirmed. A Read of ${VSA_FILE_NAME} in this session unlocks edits.`,
  };
}
