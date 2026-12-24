/**
 * The permissions table: one principal-authored file that says which risky
 * actions a session may take, and the gate in the policy guard that enforces
 * it. The ask-before list in `policy/behavior.md` stays as prose; this adds a
 * check in code on top of it (docs/permissions-table.md).
 *
 * Soma owns the catalog, the commands that count as each action. The principal
 * owns the table at `<soma-home>/policy/permissions.json`: a decision per
 * action, extra command patterns, and grants. An action missing from the table
 * is denied, "ask" needs a grant, "deny" is never granted.
 */
import { readFileSync, statSync } from "node:fs";
import { chmod, mkdir, readFile, rename, rm, rmdir, stat, writeFile } from "node:fs/promises";
import { homedir } from "node:os";
import { dirname, isAbsolute, join, resolve } from "node:path";
import { invocationCwd } from "../core/index";
import type { BehaviorPolicy } from "./behavior-policy";
import type { RuntimePolicyDecision } from "./types";
import { BACKGROUND_OPERATOR, commandTokens, REDIRECTS, runsShell, SHELL_STRING_RUNNER_SET, shellCommandName, shellSegments, shellStringArgument, skipCommandPrefixes, stripDataHeredocBodies, tokenizeCommand } from "./runtime-policy";
import { findCommandStart, launchedCommands } from "./command-runners";
import { skipCommandLeaders, splitShellFragments } from "./shell-fragments";

export const PERMISSIONS_TABLE_RELATIVE_PATH = "policy/permissions.json";

/** Every action the table can govern. Actions with no catalog entry are prose-only: the table records them, the guard cannot match them. */
export const PERMISSION_ACTIONS = ["push", "push-trunk", "merge", "deploy", "delete", "send", "spend", "env-edit", "principal-content", "irreversible"] as const;
export type PermissionAction = (typeof PERMISSION_ACTIONS)[number];

/**
 * Environment variables a substrate exports to the shells its in-substrate
 * assistant runs: Claude Code's CLAUDECODE and CLAUDE_CODE_SESSION_ID, Codex's
 * CODEX_THREAD_ID, Grok's GROK_SESSION_ID, pi's PI_SESSION_ID and the kernel's
 * neutral SOMA_SESSION_ID (see src/substrates/adapters/<substrate>/session-env.ts).
 * Any one set to a non-empty value marks the process as running inside a session.
 */
export const ASSISTANT_SESSION_MARKERS = ["CLAUDECODE", "CLAUDE_CODE_SESSION_ID", "CODEX_THREAD_ID", "GROK_SESSION_ID", "PI_SESSION_ID", "SOMA_SESSION_ID"] as const;
export type AssistantSessionMarker = (typeof ASSISTANT_SESSION_MARKERS)[number];

/** The first session marker set in `env`, or undefined when the process runs outside every known substrate session. */
export function assistantSessionMarker(env: Readonly<Record<string, string | undefined>>): AssistantSessionMarker | undefined {
  return ASSISTANT_SESSION_MARKERS.find((name) => (env[name] ?? "") !== "");
}

/** The runtime-policy decisions without the advisory `alert`: a table entry either lets the action run, needs a grant, or refuses it. */
export type PermissionDecision = Exclude<RuntimePolicyDecision, "alert">;
const PERMISSION_DECISION_KEYS: Record<PermissionDecision, true> = { allow: true, ask: true, deny: true };

export interface PermissionGrant {
  action: PermissionAction;
  /** The grant covers tool calls whose working directory is this path or below it. Absent: every directory. */
  cwd?: string;
  /** ISO timestamp after which the grant no longer applies. Absent: no expiry. */
  until?: string;
  note?: string;
}

export interface PermissionsTable {
  actions: Partial<Record<PermissionAction, PermissionDecision>>;
  /** Extra regexes, matched against each shell command segment, that count as the action. */
  patterns: Partial<Record<PermissionAction, string[]>>;
  grants: PermissionGrant[];
  /** What `soma ship merge` reads beyond the `merge` decision. */
  merge?: { reviewers: string[]; authors: string[] };
}

export type PermissionsTableLoad =
  | { status: "absent"; path: string }
  | { status: "invalid"; path: string; error: string }
  | { status: "ok"; path: string; table: PermissionsTable };

export interface PermissionMatch {
  action: PermissionAction | "permissions-table-edit" | "unknown-runner-option";
  detail: string;
  /** A raw forge merge (`gh pr merge`, `glab mr merge`). A loaded table refuses it whatever its grants say: `soma ship merge` is the agent's path to a merge. */
  rawMerge?: true;
  /** The shell segment the match came from, so a granted `push-trunk` can cover the `push` of the same segment. */
  segment?: number;
  /** The directory the matched command runs in; a grant's `cwd` is checked against it. Absent when the command can point itself elsewhere (`cd $X`, `--git-dir`, `GIT_DIR=`): then only a grant with no `cwd` covers it. */
  cwd?: string;
}

export interface PermissionGateResult {
  decision: PermissionDecision;
  reason: string;
  matches: PermissionMatch[];
}

export interface PermissionGateOptions {
  somaHome: string;
  homeDir?: string;
  toolName: string;
  toolInput: Record<string, unknown>;
  /**
   * The files the call edits, for a caller that knows the substrate's tools.
   * The call then counts as a write, whatever the tool is called.
   */
  writePaths?: readonly string[];
  cwd?: string;
  now?: Date;
}

function isPermissionAction(value: unknown): value is PermissionAction {
  return typeof value === "string" && (PERMISSION_ACTIONS as readonly string[]).includes(value);
}

function isPermissionDecision(value: unknown): value is PermissionDecision {
  return typeof value === "string" && Object.hasOwn(PERMISSION_DECISION_KEYS, value);
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function errorText(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

function isEnoent(error: unknown): boolean {
  return isRecord(error) && error.code === "ENOENT";
}

/** A list of logins, empty when the key is absent, undefined when it is anything else. */
function loginList(value: unknown): string[] | undefined {
  const list = value ?? [];
  return Array.isArray(list) && list.every((login): login is string => typeof login === "string" && login.trim() !== "") ? list : undefined;
}

/** Validate a parsed table. Returns the error text, or the table. Unknown actions are an error, so a typo cannot pass as an absent entry. */
export function parsePermissionsTable(raw: unknown): PermissionsTable | string {
  if (!isRecord(raw)) return "the table must be a JSON object";
  const actions: PermissionsTable["actions"] = {};
  if (!isRecord(raw.actions)) return "\"actions\" must be an object of action to allow, ask or deny";
  for (const [action, decision] of Object.entries(raw.actions)) {
    if (!isPermissionAction(action)) return "unknown action \"" + action + "\" in \"actions\"";
    if (!isPermissionDecision(decision)) return "action \"" + action + "\" needs allow, ask or deny";
    actions[action] = decision;
  }
  const patterns: PermissionsTable["patterns"] = {};
  if (raw.patterns !== undefined) {
    if (!isRecord(raw.patterns)) return "\"patterns\" must be an object of action to regex list";
    for (const [action, list] of Object.entries(raw.patterns)) {
      if (!isPermissionAction(action)) return "unknown action \"" + action + "\" in \"patterns\"";
      if (!Array.isArray(list) || !list.every((item) => typeof item === "string")) return "patterns for \"" + action + "\" must be a list of strings";
      for (const pattern of list) {
        try {
          new RegExp(pattern, "iu");
        } catch (error) {
          return "pattern \"" + pattern + "\" for \"" + action + "\" is not a valid regex: " + errorText(error);
        }
      }
      patterns[action] = list;
    }
  }
  const grants: PermissionGrant[] = [];
  if (raw.grants !== undefined) {
    if (!Array.isArray(raw.grants)) return "\"grants\" must be a list";
    for (const [index, grant] of raw.grants.entries()) {
      if (!isRecord(grant) || !isPermissionAction(grant.action)) return `grant ${index} needs a known "action"`;
      if (grant.cwd !== undefined && (typeof grant.cwd !== "string" || grant.cwd.trim() === "")) return `grant ${index} has an empty or non-string "cwd"`;
      if (grant.until !== undefined && (typeof grant.until !== "string" || Number.isNaN(Date.parse(grant.until)))) return `grant ${index} has an unparseable "until"`;
      grants.push({
        action: grant.action,
        ...(typeof grant.cwd === "string" ? { cwd: grant.cwd } : {}),
        ...(typeof grant.until === "string" ? { until: grant.until } : {}),
        ...(typeof grant.note === "string" ? { note: grant.note } : {}),
      });
    }
  }
  let merge: PermissionsTable["merge"];
  if (raw.merge !== undefined) {
    if (!isRecord(raw.merge)) return "\"merge\" must be an object";
    const reviewers = loginList(raw.merge.reviewers);
    const authors = loginList(raw.merge.authors);
    if (reviewers === undefined || authors === undefined) return "\"merge.reviewers\" and \"merge.authors\" must be lists of logins";
    merge = { reviewers, authors };
  }
  return { actions, patterns, grants, ...(merge === undefined ? {} : { merge }) };
}

export function permissionsTablePath(somaHome: string): string {
  return join(somaHome, PERMISSIONS_TABLE_RELATIVE_PATH);
}

export async function loadPermissionsTable(somaHome: string): Promise<PermissionsTableLoad> {
  const path = permissionsTablePath(somaHome);
  let text: string;
  try {
    text = await readFile(path, "utf8");
  } catch (error) {
    if (isEnoent(error)) return { status: "absent", path };
    return { status: "invalid", path, error: "unreadable: " + errorText(error) };
  }
  let raw: unknown;
  try {
    raw = JSON.parse(text);
  } catch (error) {
    return { status: "invalid", path, error: "not JSON: " + errorText(error) };
  }
  const parsed = parsePermissionsTable(raw);
  return typeof parsed === "string" ? { status: "invalid", path, error: parsed } : { status: "ok", path, table: parsed };
}

// ── Grants: the principal's terminal verbs ─────────────────────────────────

const TTL_UNIT_MS = { m: 60_000, h: 3_600_000 } as const;

/** Parse a `--ttl` of `<n>m` or `<n>h` into milliseconds. */
export function parseGrantTtl(text: string): number {
  const match = /^(\d+)([mh])$/u.exec(text.trim());
  const amount = match === null ? 0 : Number(match[1]);
  if (match === null || amount <= 0) throw new Error(`--ttl takes a positive number of minutes or hours, as in 30m or 2h (got "${text}").`);
  return amount * TTL_UNIT_MS[match[2] as keyof typeof TTL_UNIT_MS];
}

interface EditableTable {
  path: string;
  raw: Record<string, unknown>;
  table: PermissionsTable;
}

/** Read the table for a grant or revoke. Absent or invalid refuses: the verbs never create a table or write over a broken one. */
async function readTableForEdit(somaHome: string): Promise<EditableTable> {
  const path = permissionsTablePath(somaHome);
  let text: string;
  try {
    text = await readFile(path, "utf8");
  } catch (error) {
    if (isEnoent(error)) throw new Error(`No permissions table at ${path}. Write it by hand first (docs/permissions-table.md); a grant only lifts an action the table marks ask.`, { cause: error });
    throw error;
  }
  let raw: unknown;
  try {
    raw = JSON.parse(text);
  } catch (error) {
    throw new Error(`The permissions table at ${path} is not JSON (${errorText(error)}); fix it by hand first.`, { cause: error });
  }
  const parsed = parsePermissionsTable(raw);
  if (typeof parsed === "string" || !isRecord(raw)) throw new Error(`The permissions table at ${path} is invalid (${typeof parsed === "string" ? parsed : "not an object"}); fix it by hand first.`);
  return { path, raw, table: parsed };
}

/** Write the table through a temporary file and a rename, keeping the file's mode, so a reader never sees half a table. */
async function writeTableAtomically(path: string, raw: Record<string, unknown>): Promise<void> {
  const mode = (await stat(path)).mode & 0o777;
  const temp = `${path}.${process.pid}.${Date.now()}.tmp`;
  try {
    await writeFile(temp, JSON.stringify(raw, null, 2) + "\n", { encoding: "utf8", mode, flag: "wx" });
    await chmod(temp, mode);
    await rename(temp, path);
  } catch (error) {
    await rm(temp, { force: true });
    throw error;
  }
}

function grantRefusal(action: PermissionAction, decision: PermissionDecision | undefined): string {
  if (decision === "allow") return `"${action}" is allow in the table, so a grant changes nothing.`;
  if (decision === "deny") return `"${action}" is deny in the table, and deny is never granted. Change it to ask by hand first.`;
  return `"${action}" is not in the table, so it is denied whatever the grants say. Add it as ask by hand first.`;
}

/** Resolves once the principal proved presence for the edit `reason` names, else rejects with the verb's message (src/policy/principal-presence.ts). Called just before the write. */
export type ConfirmPrincipalPresence = (reason: string) => Promise<void>;

export interface PermissionGrantRequest {
  action: PermissionAction;
  confirmPrincipalPresence: ConfirmPrincipalPresence;
  /** An absolute directory; the grant covers tool calls in it or below it. Absent: every directory. */
  cwd?: string;
  ttlMs?: number;
  note?: string;
  now?: Date;
}

/** Append a grant to the table. Refuses unless the table is valid and marks the action ask. */
export async function grantPermission(somaHome: string, request: PermissionGrantRequest): Promise<{ path: string; grant: PermissionGrant }> {
  if (request.cwd !== undefined && !isAbsolute(request.cwd)) throw new Error(`A grant's cwd must be absolute (got "${request.cwd}").`);
  return withTableEditLock(somaHome, () => appendGrant(somaHome, request));
}

const TABLE_EDIT_LOCK_TIMEOUT_MS = 10_000;

/** Grant and revoke read, change and replace the whole table, so each holds this lock from the read to the rename: no edit is lost to a stale snapshot. */
async function withTableEditLock<T>(somaHome: string, edit: () => Promise<T>): Promise<T> {
  // Refuse an absent or broken table before taking the lock, whose directory sits beside the table; `edit` reads it again under the lock.
  await readTableForEdit(somaHome);
  const lockPath = `${permissionsTablePath(somaHome)}.lock`;
  const started = Date.now();
  // A plain mkdir lock: the shared lock module would pull ~190 lines into every closure that reads the table.
  for (;;) {
    try {
      await mkdir(lockPath);
      break;
    } catch (error) {
      if ((error as { code?: unknown }).code !== "EEXIST") throw error;
      if (Date.now() - started >= TABLE_EDIT_LOCK_TIMEOUT_MS) {
        throw new Error(`Another grant or revoke holds ${lockPath}, perhaps while it waits for Touch ID. If none is running, remove that directory and retry.`, { cause: error });
      }
      await new Promise((settle) => setTimeout(settle, 20));
    }
  }
  try {
    return await edit();
  } finally {
    await rmdir(lockPath);
  }
}

async function appendGrant(somaHome: string, request: PermissionGrantRequest): Promise<{ path: string; grant: PermissionGrant }> {
  const { path, raw, table } = await readTableForEdit(somaHome);
  const decision = table.actions[request.action];
  if (decision !== "ask") throw new Error(grantRefusal(request.action, decision));
  const ttl = request.ttlMs === undefined ? "no expiry" : `for ${request.ttlMs % 3_600_000 === 0 ? `${request.ttlMs / 3_600_000}h` : `${Math.round(request.ttlMs / 60_000)}m`}`;
  await request.confirmPrincipalPresence(`Soma: grant ${presenceTerms(request.action, request.cwd, ttl, request.note)}`);
  // The TTL runs from the confirmation, so a slow prompt does not shorten or expire the grant.
  const now = request.now ?? new Date();
  const grant: PermissionGrant = {
    action: request.action,
    ...(request.cwd === undefined ? {} : { cwd: request.cwd }),
    ...(request.ttlMs === undefined ? {} : { until: new Date(now.getTime() + request.ttlMs).toISOString() }),
    ...(request.note === undefined ? {} : { note: request.note }),
  };
  const grants: unknown[] = Array.isArray(raw.grants) ? raw.grants : [];
  await writeTableAtomically(path, { ...raw, grants: [...grants, grant] });
  return { path, grant };
}

export interface PermissionRevokeRequest {
  /** Absent: every action, which only `expired` allows. */
  action?: PermissionAction;
  /** Only grants whose cwd is this directory. */
  cwd?: string;
  /** Only grants whose `until` has passed. */
  expired?: boolean;
  homeDir?: string;
  now?: Date;
  confirmPrincipalPresence: ConfirmPrincipalPresence;
}

/** A grant for the presence prompt: the directory and note quoted and the expiry always stated, so no directory name can read as a duration. */
function presenceTerms(action: PermissionAction, cwd: string | undefined, expiry: string, note: string | undefined): string {
  return `${action} in ${cwd === undefined ? "any directory" : JSON.stringify(cwd)}, ${expiry}${note === undefined ? "" : `, note ${JSON.stringify(note)}`}`;
}

/** Remove the grants that match every given filter. Writes nothing when none matches. */
export async function revokePermissionGrants(somaHome: string, request: PermissionRevokeRequest): Promise<{ path: string; removed: PermissionGrant[]; kept: number }> {
  if (request.action === undefined && request.expired !== true) throw new Error("Name an action to revoke, or pass --expired to remove every expired grant.");
  return withTableEditLock(somaHome, () => removeGrants(somaHome, request));
}

async function removeGrants(somaHome: string, request: PermissionRevokeRequest): Promise<{ path: string; removed: PermissionGrant[]; kept: number }> {
  const { path, raw, table } = await readTableForEdit(somaHome);
  const now = (request.now ?? new Date()).getTime();
  const wantedCwd = request.cwd === undefined ? undefined : resolve(expandHome(request.cwd, request.homeDir));
  const matches = (grant: PermissionGrant): boolean =>
    (request.action === undefined || grant.action === request.action) &&
    (wantedCwd === undefined || (grant.cwd !== undefined && resolve(expandHome(grant.cwd, request.homeDir)) === wantedCwd)) &&
    (request.expired !== true || (grant.until !== undefined && Date.parse(grant.until) < now));
  const rawGrants: unknown[] = Array.isArray(raw.grants) ? raw.grants : [];
  const removed = table.grants.filter(matches);
  if (removed.length === 0) return { path, removed, kept: table.grants.length };
  const kept = rawGrants.filter((_grant, index) => !matches(table.grants[index]));
  const terms = removed.map((grant) => presenceTerms(grant.action, grant.cwd, grant.until === undefined ? "no expiry" : `until ${grant.until}`, grant.note));
  await request.confirmPrincipalPresence(`Soma: revoke ${terms.length === 1 ? terms[0] : `${terms.length} grants: ${terms.join("; ")}`}`);
  await writeTableAtomically(path, { ...raw, grants: kept });
  return { path, removed, kept: kept.length };
}

// ── Catalog: the commands Soma counts as each action ──────────────────────

type CommandRule = (verb: string, args: string[]) => boolean;

const DEPLOY_VERBS: Partial<Record<string, (args: string[]) => boolean>> = {
  wrangler: (args) => args.includes("deploy") || args.includes("publish"),
  vercel: (args) => args.includes("--prod") || args.includes("deploy"),
  netlify: (args) => args.includes("deploy"),
  fly: (args) => args.includes("deploy"),
  flyctl: (args) => args.includes("deploy"),
  firebase: (args) => args.includes("deploy"),
  npm: (args) => args[0] === "publish",
  pnpm: (args) => args[0] === "publish",
  yarn: (args) => args[0] === "publish" || (args[0] === "npm" && args[1] === "publish"),
  bun: (args) => args[0] === "publish",
  cargo: (args) => args[0] === "publish",
  kubectl: (args) => args[0] === "apply",
  helm: (args) => args[0] === "install" || args[0] === "upgrade",
  terraform: (args) => args[0] === "apply",
  tofu: (args) => args[0] === "apply",
};

const MAIL_VERBS = new Set(["mail", "mailx", "sendmail", "msmtp", "mutt", "neomutt"]);
const WEBHOOK_HOSTS = /^(?:https?:\/\/)?(?:hooks\.slack\.com|discord(?:app)?\.com\/api\/webhooks|api\.telegram\.org\/bot)/iu;

/** Every non-git rule except a raw merge (`isRawMerge`): the action, and when a segment's verb and arguments count as it. */
const CATALOG: readonly [PermissionAction, CommandRule][] = [
  ["delete", (verb, args) => (verb === "gh" || verb === "glab") && args.slice(0, 3).includes("delete")],
  ["send", (verb, args) => (verb === "gh" && (args[0] === "pr" || args[0] === "issue") && args[1] === "comment") || (verb === "glab" && args[1] === "note")],
  ["deploy", (verb, args) => DEPLOY_VERBS[verb]?.(args) === true],
  ["delete", (verb, args) => (verb === "terraform" || verb === "tofu") && args[0] === "destroy"],
  ["delete", (verb, args) => verb === "kubectl" && args[0] === "delete"],
  ["delete", (verb, args) => verb === "rm" && args.some((arg) => /^-[a-zA-Z]*[rR]/u.test(arg) || arg === "--recursive")],
  ["delete", (verb, args) => verb === "find" && args.includes("-delete")],
  ["send", (verb) => MAIL_VERBS.has(verb)],
  ["send", (_verb, args) => args.some((arg) => WEBHOOK_HOSTS.test(arg))],
];

const ENV_FILE = /(^|\/)\.env(\.(?!example$|sample$|template$|dist$)[^/]+)?$/u;
const WRITE_TOOLS = new Set(["write", "edit", "multiedit", "notebookedit"]);
const SHELL_TOOL = /\b(bash|shell|exec_command)\b/u;
const WRITE_REDIRECTS = new Set([...REDIRECTS].filter((redirect) => redirect !== "<"));

function isWriteCall(options: PermissionGateOptions): boolean {
  return options.writePaths !== undefined || WRITE_TOOLS.has(options.toolName.toLowerCase());
}

/** A command's own words: `commandTokens` without each redirect and its target, which the command never receives. */
function withoutRedirects(tokens: string[]): string[] {
  return tokens.filter((token, index) => !REDIRECTS.has(token) && !REDIRECTS.has(tokens[index - 1]));
}

/**
 * git's global options that sit between `git` and its subcommand, the
 * directory `-C` points it at, and whether `--git-dir` or `--work-tree` points
 * it at a repository the working directory does not name.
 */
function gitSubcommand(args: string[]): { index: number; dir?: string; elsewhere: boolean } {
  let index = 0;
  let dir: string | undefined;
  let elsewhere = false;
  while (index < args.length && args[index].startsWith("-")) {
    if (args[index] === "-C") dir = args[index + 1];
    if (/^--(?:git-dir|work-tree)(?:=|$)/u.test(args[index])) elsewhere = true;
    index += ["-C", "-c", "--git-dir", "--work-tree", "--namespace"].includes(args[index]) ? 2 : 1;
  }
  return { index, elsewhere, ...(dir === undefined ? {} : { dir }) };
}

const PACKAGE_RUNNERS = new Set(["npx", "bunx", "pnpx"]);
const FORGE_CLIS = new Set(["gh", "glab"]);

/** `gh` and `glab` take `-R`/`--repo` anywhere (`gh -R owner/repo pr merge`, `gh pr -R owner/repo merge`); drop it and its value so the catalog sees the subcommands. */
function dropForgeRepoFlag(args: string[]): string[] {
  const kept: string[] = [];
  for (let index = 0; index < args.length; index += 1) {
    if (args[index] === "-R" || args[index] === "--repo") index += 1;
    else if (!args[index].startsWith("--repo=") && !/^-R./u.test(args[index])) kept.push(args[index]);
  }
  return kept;
}

function isRawMerge(verb: string, args: string[]): boolean {
  return (verb === "gh" && args[0] === "pr" && args[1] === "merge") || (verb === "glab" && args[0] === "mr" && args[1] === "merge");
}

/** Resolve the verb a segment runs and its arguments, looking through runners (`sudo`, `rtk`) and package runners (`npx`, `pnpm dlx`). */
function segmentCommand(tokens: string[]): { verb: string; args: string[] } {
  let index = skipCommandPrefixes(tokens);
  if (shellCommandName(tokens[index]) === "rtk") index += 1;
  const name = shellCommandName(tokens[index]);
  if (PACKAGE_RUNNERS.has(name) || ((name === "pnpm" || name === "yarn") && tokens[index + 1] === "dlx")) {
    index += PACKAGE_RUNNERS.has(name) ? 1 : 2;
    while (index < tokens.length && tokens[index].startsWith("-")) index += 1;
  }
  const verb = shellCommandName(tokens[index]);
  const args = tokens.slice(index + 1);
  return { verb, args: FORGE_CLIS.has(verb) ? dropForgeRepoFlag(args) : args };
}

function gitMatches(args: string[]): { actions: PermissionAction[]; dir?: string; elsewhere: boolean; push?: string[] } {
  const { index, dir, elsewhere } = gitSubcommand(args);
  const subcommand = args[index];
  const rest = args.slice(index + 1);
  const actions: PermissionAction[] = [];
  if (subcommand === "push") {
    actions.push("push");
    if (rest.some((arg) => arg === "--delete" || arg === "-d" || /^\+?:[^/]/u.test(arg))) actions.push("delete");
  }
  if (subcommand === "branch" && rest.some((arg) => arg === "-d" || arg === "-D" || arg === "--delete")) actions.push("delete");
  if (subcommand === "clean" && rest.some((arg) => /^-[a-zA-Z]*f/u.test(arg) || arg === "--force")) actions.push("delete");
  return { actions, elsewhere, ...(dir === undefined ? {} : { dir }), ...(subcommand === "push" ? { push: rest } : {}) };
}

// ── Default-branch push: which branches a `git push` writes ─────────────────

const DEFAULT_BRANCHES = ["main", "master"];
const PUSH_VALUE_OPTIONS = new Set(["--repo", "-o", "--push-option", "--receive-pack", "--exec"]);
const PUSH_ALL_OPTIONS = new Set(["--all", "--mirror", "--branches"]);

/**
 * The remote a push names and the branches it writes, `HEAD` standing for the
 * current branch. Undefined when the arguments do not say: `--all`, a
 * wildcard, a run-time value, or no refspec at all, since such a push follows
 * `remote.<name>.push`, `push.default`, `remote.<name>.mirror` and the remote
 * a branch config picks, all config the agent can change.
 */
function pushTargets(rest: string[]): { remote: string; targets: string[] } | undefined {
  const positionals: string[] = [];
  for (let index = 0; index < rest.length; index += 1) {
    const arg = rest[index];
    if (PUSH_ALL_OPTIONS.has(arg)) return undefined;
    if (PUSH_VALUE_OPTIONS.has(arg)) index += 1;
    else if (arg === "--") {
      positionals.push(...rest.slice(index + 1));
      break;
    } else if (!arg.startsWith("-")) positionals.push(arg);
  }
  const [remote = "origin", ...refspecs] = positionals;
  if (refspecs.length === 0) return undefined;
  const targets: string[] = [];
  for (const refspec of refspecs) {
    if (refspec.startsWith("^")) continue;
    const spec = refspec.replace(/^\+/u, "");
    if (isDynamicPath(spec) || spec.includes("*") || spec === ":") return undefined;
    const colon = spec.indexOf(":");
    const dst = colon === -1 ? spec : spec.slice(colon + 1) || spec.slice(0, colon);
    targets.push(dst);
  }
  return { remote, targets };
}

/** A filesystem error (it carries a code): the path is absent or unreadable, which the default-branch check reads as unknown. */
function isFsError(error: unknown): boolean {
  return isRecord(error) && typeof error.code === "string";
}

function readText(path: string): string | undefined {
  try {
    return readFileSync(path, "utf8");
  } catch (error) {
    if (isFsError(error)) return undefined;
    throw error;
  }
}

/** The git directory and common directory for a working directory, found by walking up to a `.git` directory or `gitdir:` file. */
function findGitDirs(start: string): { gitDir: string; commonDir: string } | undefined {
  for (let dir = start; ; dir = dirname(dir)) {
    const dotGit = join(dir, ".git");
    let isDir: boolean | undefined;
    try {
      isDir = statSync(dotGit).isDirectory();
    } catch (error) {
      if (!isFsError(error)) throw error;
    }
    // Like git's discovery, a .git directory counts only when it looks like a repository (HEAD, objects/, refs/ or a commondir); a stub is skipped.
    if (isDir === true && isGitDirectory(dotGit)) return { gitDir: dotGit, commonDir: dotGit };
    if (isDir === false) {
      const pointer = /^gitdir:\s*(.+)$/mu.exec(readText(dotGit) ?? "")?.[1]?.trim();
      if (pointer === undefined) return undefined;
      const gitDir = resolve(dir, pointer);
      const common = readText(join(gitDir, "commondir"))?.trim();
      return { gitDir, commonDir: common ? resolve(gitDir, common) : gitDir };
    }
    if (dirname(dir) === dir) return undefined;
  }
}

function isDirectory(path: string): boolean {
  try {
    return statSync(path).isDirectory();
  } catch (error) {
    if (isFsError(error)) return false;
    throw error;
  }
}

function isGitDirectory(path: string): boolean {
  if (readText(join(path, "HEAD")) === undefined) return false;
  if (readText(join(path, "commondir")) !== undefined) return true;
  return isDirectory(join(path, "objects")) && isDirectory(join(path, "refs"));
}

function isReftable(commonDir: string): boolean {
  return isDirectory(join(commonDir, "reftable"));
}

function symbolicRef(text: string | undefined, prefix: string): string | undefined {
  const ref = /^ref:\s*(\S+)/u.exec(text ?? "")?.[1];
  return ref?.startsWith(prefix) ? ref.slice(prefix.length) : undefined;
}

/**
 * Whether a push writes the repo's default branch: `main`, `master` or the
 * branch `refs/remotes/<remote>/HEAD` names. Reads `.git` files only, no
 * subprocess and no network. A directory, repository or target it cannot
 * resolve counts as the default branch (fail closed): "unresolved".
 */
function pushesDefaultBranch(rest: string[], dir: string | undefined, headMayMove: boolean): "yes" | "no" | "unresolved" {
  const parsed = pushTargets(rest);
  if (parsed === undefined || dir === undefined) return "unresolved";
  const dirs = findGitDirs(dir);
  const defaults = new Set(DEFAULT_BRANCHES);
  const remote = /^[\w.-]+$/u.test(parsed.remote) ? parsed.remote : "origin";
  const remoteHead = dirs && symbolicRef(readText(join(dirs.commonDir, "refs", "remotes", remote, "HEAD")), `refs/remotes/${remote}/`);
  if (remoteHead !== undefined) defaults.add(remoteHead);
  const targets: string[] = [];
  for (const target of parsed.targets) {
    if (target !== "HEAD" && target !== "@") {
      // git resolves a destination through refs/<dst> before refs/heads/<dst>, so heads/main is main.
      const branch = /^(?:refs\/)?heads\/(.+)$/u.exec(target)?.[1];
      if (branch !== undefined) targets.push(branch);
      else if (!target.startsWith("refs/")) targets.push(target);
      continue;
    }
    // HEAD is read before the command runs: an earlier segment (`git checkout main &&`) may move it, and a reftable repo keeps a placeholder there.
    if (headMayMove || dirs === undefined || isReftable(dirs.commonDir)) return "unresolved";
    const current = symbolicRef(readText(join(dirs.gitDir, "HEAD")), "refs/heads/");
    if (current === undefined) return "unresolved";
    targets.push(current);
  }
  return targets.some((target) => defaults.has(target)) ? "yes" : "no";
}

interface ShellWriteTarget {
  path: string;
  /** A move or removal: the target also counts when it is a directory that holds the table. */
  removes: boolean;
}

/** The files one segment writes, moves or removes: redirects, `tee`, `cp`, `mv`, `install`, `ln`, `sed -i`, `perl -i`, `rm`, `truncate`, `sudoedit`. */
function shellWriteTargets(tokens: string[]): ShellWriteTarget[] {
  const targets: ShellWriteTarget[] = [];
  tokens.forEach((token, index) => {
    if (WRITE_REDIRECTS.has(token) && tokens[index + 1]) targets.push({ path: tokens[index + 1], removes: false });
  });
  const { verb, args } = segmentCommand(skipCommandLeaders(withoutRedirects(tokens)).tokens);
  const operands = args.filter((arg) => !arg.startsWith("-"));
  const add = (paths: string[], removes = false): void => {
    targets.push(...paths.map((path) => ({ path, removes })));
  };
  if (verb === "tee" || verb === "truncate" || verb === "sudoedit") add(operands);
  if (verb === "cp" || verb === "install" || verb === "ln") add(operands.slice(-1));
  if ((verb === "sed" || verb === "perl") && args.some((arg) => /^-[a-zA-Z]*i/u.test(arg))) add(operands);
  if (verb === "rm") add(operands, true);
  // An mv removes its sources and writes its destination.
  if (verb === "mv") {
    add(operands.slice(0, -1), true);
    add(operands.slice(-1));
  }
  return targets;
}

function expandHome(path: string, homeDir: string | undefined): string {
  const inHome = /^(?:~|\$HOME|\$\{HOME\})(?=\/|$)(.*)$/su.exec(path);
  return inHome === null ? path : join(homeDir ?? homedir(), inHome[1]);
}

function absolutePath(candidate: string, cwd: string, homeDir: string | undefined): string {
  const expanded = expandHome(candidate, homeDir);
  return resolve(isAbsolute(expanded) ? expanded : resolve(cwd, expanded));
}

function isWithin(path: string, root: string): boolean {
  return path === root || path.startsWith(root.endsWith("/") ? root : root + "/");
}

/** A path the shell expands at run time (`$X`, a backtick, `~user`), so its directory is unknown here. */
function isDynamicPath(path: string): boolean {
  return /[$\x60]/u.test(path) || /^~[^/]/u.test(path);
}

const GIT_LOCATION_ENV = /^GIT_(?:DIR|WORK_TREE)=/u;

/** The directory a git segment's grant is checked against, or undefined when git may run somewhere the guard cannot resolve. */
function gitGrantCwd(git: { dir?: string; elsewhere: boolean }, tokens: string[], grantCwd: string | undefined, homeDir: string | undefined): string | undefined {
  if (grantCwd === undefined || git.elsewhere) return undefined;
  if (tokens.slice(0, skipCommandPrefixes(tokens)).some((token) => GIT_LOCATION_ENV.test(token))) return undefined;
  if (git.dir === undefined) return grantCwd;
  return isDynamicPath(git.dir) ? undefined : absolutePath(git.dir, grantCwd, homeDir);
}

/** The target is the table, or (for a move or removal) a directory that holds it, or (for any write) the policy directory itself. */
function touchesTable(target: ShellWriteTarget, tablePath: string, cwd: string, homeDir: string | undefined): boolean {
  const path = absolutePath(target.path, cwd, homeDir);
  if (path === tablePath || path === dirname(tablePath)) return true;
  return target.removes && isWithin(tablePath, path);
}

const TABLE_WRITE_VERBS = new Set(["grant", "revoke"]);
const SOMA_ENTRYPOINT = /(?:^|\/)cli\.[cm]?[jt]s$/u;
const NESTED_SHELL_DEPTH = 4;

/** A token without the grouping the tokenizer leaves on it: `(soma`, `$(soma`, `x=$(soma`, a backtick, `{`, a closing `)`. */
function bareWord(token: string): string {
  return token.replace(/^.*(?:[(`]|(?:^|[^$])\{)/u, "").replace(/[)`};]+$/u, "");
}

/** The index of the next token after `start` that is not an option or an option's value. */
function skipOptions(tokens: string[], start: number): number {
  let index = start;
  while (index < tokens.length && tokens[index].startsWith("-")) {
    const takesValue = tokens[index].startsWith("--") && !tokens[index].includes("=");
    index += takesValue && index + 1 < tokens.length && !tokens[index + 1].startsWith("-") && bareWord(tokens[index + 1]) !== "policy" ? 2 : 1;
  }
  return index;
}

/** A word whose value the guard cannot know: it expands a variable, `"$@"` or `$*`. */
function isDynamicWord(word: string): boolean {
  return word.includes("$");
}

function isSomaWord(word: string): boolean {
  return shellCommandName(word) === "soma" || SOMA_ENTRYPOINT.test(word);
}

/**
 * From `tokens[index]`: `soma … policy … grant|revoke`; a soma call whose
 * subcommand or verb expands a variable or `"$@"` (`f() { soma "$@"; }`); or
 * `policy grant|revoke` after a variable (`$s policy grant`) or, when the
 * command is `indirect`, after any word (`f policy grant send`).
 */
function runsTableWriteVerb(tokens: string[], index: number, indirect: boolean): boolean {
  const word = bareWord(tokens[index]);
  if (word === "policy") {
    const standIn = indirect || isDynamicWord(bareWord(tokens[index - 1] ?? ""));
    return standIn && TABLE_WRITE_VERBS.has(bareWord(tokens[skipOptions(tokens, index + 1)] ?? ""));
  }
  if (!isSomaWord(word)) return false;
  const policy = wordsThroughOptions(tokens, index + 1);
  if (expandsUnknownWord(policy)) return true;
  const policyAt = policy.indexOf("policy");
  if (policyAt === -1) return false;
  const verb = wordsThroughOptions(tokens, index + 2 + policyAt);
  return expandsUnknownWord(verb) || verb.some((word) => TABLE_WRITE_VERBS.has(word));
}

const POSITIONAL_PARAMETER = /^\$(?:[@*\d]|\{[@*\d])/u;

/**
 * The subcommand or verb slot may hold a word the guard cannot know: a
 * function's `"$@"`, `$*` or `$1` anywhere in the run, or any variable in the
 * slot itself. A variable as an option's value (`--soma-home "$H"`) is not one.
 */
function expandsUnknownWord(run: string[]): boolean {
  return run.some((word) => POSITIONAL_PARAMETER.test(word)) || isDynamicWord(run[run.length - 1] ?? "");
}

/**
 * The words from `start` through the first one `skipOptions` lands on. A word
 * after an option is in the list either way, since the guard cannot tell a
 * flag (`--json grant`) from an option and its value (`--soma-home /x`).
 */
function wordsThroughOptions(tokens: string[], start: number): string[] {
  return tokens.slice(start, skipOptions(tokens, start) + 1).map(bareWord);
}

const FUNCTION_DEFINITION = /^[A-Za-z_][\w-]*\(\)/u;

/**
 * Whether the command may run a word other than its own command words: it runs
 * text as shell code (`bash -c`, `eval`, `… | sh`), passes words to `xargs`, or
 * defines a shell function or alias.
 */
function commandIsIndirect(tokens: string[]): boolean {
  return tokens.some((token, index) => {
    const name = shellCommandName(bareWord(token));
    return SHELL_STRING_RUNNER_SET.has(name) || name === "xargs" || name === "alias" || (token === "function" && index + 1 < tokens.length) || FUNCTION_DEFINITION.test(token);
  });
}

/**
 * The segment runs `soma policy grant` or `soma policy revoke`: directly,
 * through `rtk` or a package runner, as `bun run soma`, `arc run soma` or
 * `bun src/cli.ts`, with options before either word, in `( )`, `$( )` or
 * backticks, through a shell function or variable as `runsTableWriteVerb`
 * describes, or as text a shell runs (`bash -c '…'`, `eval '…'`, `printf '…' |
 * sh`, `… | xargs soma`) when the command is `indirect`. A quoted string in a
 * command that is not (a commit message) is one token, so it is not read as
 * the verb. A verb reached through an alias or function defined outside the
 * command, a script file or a word assembled from parts is not seen;
 * docs/permissions-table.md lists these.
 */
function invokesTableWriteVerb(tokens: string[], indirect: boolean, depth = 0): boolean {
  if (tokens.some((_token, index) => runsTableWriteVerb(tokens, index, indirect))) return true;
  if (indirect && tokens.some((token) => shellCommandName(bareWord(token)) === "xargs") && tokens.some((token) => isSomaWord(bareWord(token)))) return true;
  if (depth >= NESTED_SHELL_DEPTH) return false;
  return tokens.some(
    (token, index) =>
      /\s/u.test(token) &&
      (indirect || tokens[index - 1] === "-c") &&
      shellSegments(tokenizeCommand(token, { newlineAsSeparator: true })).some((segment) => invokesTableWriteVerb(segment.tokens, indirect, depth + 1)),
  );
}

/**
 * One piece of a command in the small shell grammar `maskGhRepoWords` reads:
 * blanks, a harmless redirect, the end of a simple command, or a word of plain
 * characters, closed quotes, `$NAME` and `${NAME}`. Substitutions, grouping,
 * `&`, comments, heredocs, other redirects and other escapes match nothing.
 * After `$` and one letter, the plain characters take the rest of a name: a
 * second way to match it makes the time grow exponentially.
 */
const SIMPLE_SHELL_PIECE =
  /(?:[ \t]|\\\n)+|[12]?>(?:&[12]| ?\/dev\/null)(?=[\s;|]|$)|(?<end>&&|\|\|?|;|\n)|(?<word>(?!#)(?:[\w./:=@%+,~*?[\]^#-]|\\\n|'[^']*'|"(?:[^"\\$\x60]|\\[^]|\$[A-Za-z_]|\$\{\w+\})*"|\$[A-Za-z_]|\$\{\w+\})+)/gy;
/** gh commands that take `--repo` and run none of their arguments; gh refuses an alias over a built-in command. */
const GH_REPO_TOPICS = new Set(["pr", "issue", "run", "release", "label", "workflow", "cache"]);
/** Commands that may share a line with a gh call whose repository word is ignored: none can redefine `gh` or run its arguments. */
const GH_COMPANIONS = new Set(["cd", "echo", "cat", "head", "tail", "grep", "jq", "wc"]);
/** `S=/tmp/x`: a literal without blanks, and not a search path, which could change what `gh` is. */
const PLAIN_ASSIGNMENT = /^(?!\w*path=)[a-z_]\w*=(["']?)[\w./:@%+,~-]*\1$/iu;
const GH_REPO_FLAGS = new Set(["-R", "--repo"]);
const GH_REPO_WORD = /^(?:--repo=)?(?:[\w.-]+\/)?\w[\w-]*\/[\w.-]+$/u;

interface ShellWord {
  text: string;
  index: number;
}

/** The plain repository words of a gh call, or undefined for a call the guard cannot judge. */
function ghRepoWords([program, ...rest]: ShellWord[]): ShellWord[] | undefined {
  if (program.text !== "gh") return undefined;
  const optionsEnd = rest.findIndex((word) => word.text === "--");
  const args = optionsEnd === -1 ? rest : rest.slice(0, optionsEnd);
  const repoWords = new Set(args.filter((word, index) => word.text.startsWith("--repo=") || GH_REPO_FLAGS.has(args[index - 1]?.text)));
  const topic = args.find((word) => !repoWords.has(word) && !GH_REPO_FLAGS.has(word.text));
  if (topic === undefined || !GH_REPO_TOPICS.has(topic.text)) return undefined;
  return [...repoWords].filter((word) => GH_REPO_WORD.test(word.text));
}

/**
 * The command with each plain `[HOST/]OWNER/REPO` that a gh call takes through
 * `-R`, `--repo` or `--repo=` replaced, so a repository called soma is not read
 * as the `soma` command (#1473). It reads the raw text, since the tokens no
 * longer show the quote or comment that can make the word after `-R` a command
 * of its own. A command with any part it cannot judge comes back unchanged.
 */
function maskGhRepoWords(command: string): string {
  const commands: ShellWord[][] = [[]];
  let end = 0;
  for (const piece of command.matchAll(SIMPLE_SHELL_PIECE)) {
    end = piece.index + piece[0].length;
    if (piece.groups?.end !== undefined) commands.push([]);
    if (piece.groups?.word !== undefined) commands[commands.length - 1].push({ text: piece[0], index: piece.index });
  }
  if (end !== command.length) return command;
  const repoWords: ShellWord[] = [];
  for (const words of commands) {
    if (words.every((word) => PLAIN_ASSIGNMENT.test(word.text)) || GH_COMPANIONS.has(words[0].text)) continue;
    const named = ghRepoWords(words);
    if (named === undefined) return command;
    repoWords.push(...named);
  }
  return repoWords.reduceRight((text, word) => text.slice(0, word.index) + "owner/repo" + text.slice(word.index + word.text.length), command);
}

interface CwdState {
  /** Resolves relative paths as well as the guard can. */
  pathCwd: string;
  /** The same in a shell without `chdir`: zsh knows it as `cd`, bash fails on it and stays. */
  pathCwdWithoutChdir: string;
  /** The directory a grant is checked against; undefined once the command may have moved somewhere unknown. */
  grantCwd: string | undefined;
}

const DIRECTORY_VERBS: ReadonlySet<string> = new Set(["cd", "chdir", "pushd", "popd"]);

/** The directories after a `cd`, `chdir`, `pushd` or `popd` segment, or undefined when the segment does not change directory. */
function nextCwd(verb: string, args: string[], state: CwdState, homeDir: string | undefined): CwdState | undefined {
  if (!DIRECTORY_VERBS.has(verb)) return undefined;
  const dest = args.find((arg) => !arg.startsWith("-") && !arg.startsWith("+"));
  let move: (from: string) => string;
  if ((verb === "cd" || verb === "chdir") && dest === undefined && !args.includes("-")) move = (from) => resolve(homeDir ?? from);
  else if (verb !== "popd" && dest !== undefined && !isDynamicPath(dest)) move = (from) => absolutePath(dest, from, homeDir);
  // `popd`, `cd -`, a bare or `+N` `pushd`, or a run-time path: the directory stack is not tracked.
  else return { ...state, grantCwd: undefined };
  const pathCwd = move(state.pathCwd);
  if (verb === "chdir") return { ...state, pathCwd, grantCwd: undefined };
  return { pathCwd, pathCwdWithoutChdir: move(state.pathCwdWithoutChdir), grantCwd: state.grantCwd === undefined ? undefined : pathCwd };
}

/**
 * Classify a tool call into the actions it takes, each with the directory it
 * runs in: the call's cwd, moved by a `cd` earlier in the command or by
 * `git -C`. No table read; the only I/O is reading `.git` files to tell
 * whether a `git push` writes the default branch.
 */
export function classifyPermissionActions(options: PermissionGateOptions, table?: PermissionsTable): PermissionMatch[] {
  const toolName = options.toolName.toLowerCase();
  const callCwd = resolve(options.cwd ?? invocationCwd());
  const tablePath = resolve(permissionsTablePath(options.somaHome));
  const matches: PermissionMatch[] = [];

  if (isWriteCall(options)) {
    const named = options.toolInput.file_path ?? options.toolInput.notebook_path ?? options.toolInput.path;
    for (const raw of new Set([named, ...(options.writePaths ?? [])])) {
      if (typeof raw !== "string" || raw === "") continue;
      const detail = `${options.toolName} ${raw}`;
      if (touchesTable({ path: raw, removes: false }, tablePath, callCwd, options.homeDir)) matches.push({ action: "permissions-table-edit", detail, cwd: callCwd });
      if (ENV_FILE.test(raw)) matches.push({ action: "env-edit", detail, cwd: callCwd });
    }
    return matches;
  }

  if (!SHELL_TOOL.test(toolName)) return matches;
  const command = options.toolInput.command ?? options.toolInput.cmd ?? options.toolInput.script;
  if (typeof command !== "string" || command.trim() === "") return matches;

  const run: ShellRun = { options, tablePath, table, matches, segments: 0 };
  classifyShellCommand(run, command, { pathCwd: callCwd, pathCwdWithoutChdir: callCwd, grantCwd: callCwd }, { isShellCode: true, indirect: false, nested: false, runsShell: runsShell(command), ranCommand: false, launches: 0 });
  return matches;
}

/** One tool call's shell command, shared by every fragment of it. */
interface ShellRun {
  options: PermissionGateOptions;
  tablePath: string;
  table: PermissionsTable | undefined;
  matches: PermissionMatch[];
  /** Segments read so far, so each has its own number. */
  segments: number;
}

interface ShellContext {
  /** A shell parses this very text; a heredoc body may be another language, and the text of an `eval` is only approximate. */
  isShellCode: boolean;
  /** The command around this one is `commandIsIndirect`. */
  indirect: boolean;
  /** This command stands inside another one. */
  nested: boolean;
  /** The whole tool call `runsShell`. */
  runsShell: boolean;
  /** A command other than a directory change ran before this one: it may have moved HEAD. */
  ranCommand: boolean;
  /** How many `xargs` and `find` calls started the command around this one, each inside the other. */
  launches: number;
}

interface PlacedSegment {
  /** The words as written, redirects included. */
  tokens: string[];
  /** The command's own words, from the first that is not a reserved word. */
  command: string[];
  verb: string;
  args: string[];
  /** The directories the segment runs in. */
  state: CwdState;
  /** The segment is a `cd`, `chdir`, `pushd` or `popd`. */
  moves: boolean;
}

/** Text that `eval` or a `${ …; }` runs in this shell and that changes its directory or git's, or may: it holds a value known only at run time. */
const MAY_CHANGE_DIRECTORY = /\b(?:cd|chdir|pushd|popd|GIT_DIR|GIT_WORK_TREE)\b|[$`]/u;

/** First words of a `cd` that every shell runs itself. zsh runs `command cd` as a program, which moves nothing. */
const SHELL_CD: ReadonlySet<string> = new Set(["cd", "pushd", "popd", "builtin"]);

/** A `cd` that `||` may skip, that a pipe runs in a subshell, or that stands in a block, may leave the shell where it was. */
function cdMayNotApply(operatorBefore: string | undefined, operatorAfter: string | undefined, inBlock: boolean): boolean {
  return inBlock || operatorBefore === "||" || operatorBefore === "|" || operatorAfter === "|";
}

/**
 * Each segment with the directories it runs in, and the directories after the
 * last one. The directory for grants is unknown after a `cd` that may not
 * apply; after `a && cd b` it is known only as far as the `&&` chain goes. So
 * it is after a `cd` in a list that ends in `&`: bash runs the whole list in a
 * subshell, zsh only its last command.
 */
function placeSegments(tokens: string[], start: CwdState, homeDir: string | undefined): { segments: PlacedSegment[]; end: CwdState } {
  const segments: PlacedSegment[] = [];
  let state = start;
  let listStart = start;
  let openBlocks = 0;
  let definesFunction = false;
  let operatorBefore: string | undefined;
  let movedInAndChain = false;
  for (const { tokens: written, operatorAfter } of shellSegments(tokens)) {
    const words = skipCommandLeaders(withoutRedirects(written));
    openBlocks = Math.max(0, openBlocks + words.blocks);
    definesFunction ||= words.definesFunction;
    const { verb, args } = segmentCommand(words.tokens);
    const moved = nextCwd(verb, args, state, homeDir);
    // Any GIT_DIR= or GIT_WORK_TREE= outside a command prefix (`export`, `declare -x`, a bare assignment) points this and every later git elsewhere.
    if (moved === undefined && setsGitLocation(words.tokens, verb)) state = { ...state, grantCwd: undefined };
    segments.push({ tokens: written, command: words.tokens, verb, args, state, moves: moved !== undefined });
    if (moved !== undefined) {
      state = cdMayNotApply(operatorBefore, operatorAfter, openBlocks > 0 || definesFunction || !SHELL_CD.has(words.tokens[0])) ? { ...moved, grantCwd: undefined } : moved;
      movedInAndChain ||= operatorBefore === "&&";
    } else if (verb === "eval" && MAY_CHANGE_DIRECTORY.test(args.join(" "))) {
      state = { ...state, grantCwd: undefined };
    }
    const chainEnds = operatorAfter !== undefined && operatorAfter !== "&&";
    if (chainEnds && movedInAndChain) state = { ...state, grantCwd: undefined };
    if (chainEnds) movedInAndChain = false;
    // Inside a block a `;` or `&` ends no list out here, and a `cd` there has already made the directory unknown.
    if (openBlocks === 0 && operatorAfter === BACKGROUND_OPERATOR) state = state.grantCwd === listStart.grantCwd ? listStart : { ...listStart, grantCwd: undefined };
    if (openBlocks === 0 && (operatorAfter === BACKGROUND_OPERATOR || operatorAfter === ";")) listStart = state;
    operatorBefore = operatorAfter;
  }
  return { segments, end: state };
}

function setsGitLocation(tokens: string[], verb: string): boolean {
  return tokens.slice(verb === "" ? 0 : skipCommandPrefixes(tokens)).some((token) => GIT_LOCATION_ENV.test(token));
}

/** Classify a command and, with the same rules, every command the shell runs inside it. */
function classifyShellCommand(run: ShellRun, command: string, callerState: CwdState, context: ShellContext): void {
  const { homeDir } = run.options;
  // A heredoc body fed to a data sink (`cat <<EOF > notes.md`) is text, not commands, unless a shell may read the command around it.
  const source = context.nested && context.runsShell ? command : stripDataHeredocBodies(command);
  const { code, outer, fragments } = splitShellFragments(source, context.isShellCode);
  const mayMoveShell = fragments.some(({ text, inShell }) => inShell && MAY_CHANGE_DIRECTORY.test(text));
  const start = mayMoveShell ? { ...callerState, grantCwd: undefined } : callerState;
  const indirect = context.indirect || commandIsIndirect(commandTokens(source));
  // This check reads words wherever they stand, so it sees the text with its fragments, and without them, where their quotes pair with nothing.
  // It has read the words of a launched command in the call around it, where a found name is no variable after `soma`.
  for (const { tokens } of (context.launches > 0 ? [] : [...new Set([code, outer])]).flatMap((text) => shellSegments(commandTokens(maskGhRepoWords(text))))) {
    // Also with the targets: `bash <<< '…'` runs the text.
    if ([withoutRedirects(tokens), tokens.filter((token) => !REDIRECTS.has(token))].some((words) => invokesTableWriteVerb(words, indirect))) run.matches.push({ action: "permissions-table-edit", detail: tokens.join(" ") });
  }
  const nestedContext = { indirect, nested: true, runsShell: context.runsShell, launches: context.launches };
  // Shells disagree on `<1-5>`, two redirects or a pattern, on `{a}>` and `12>`, a descriptor or a word, and on `>! file`, where `!` is a file to bash.
  const bash = outer.replace(/<(\d*-\d*)>/gu, "<$1 >");
  const bash3 = bash.replace(/(\{\w+\})(?=[<>])/gu, "$1 ");
  const zsh = outer.replace(/<(\d*-\d*)>/gu, "$1").replace(/(\d\d)(?=[<>])/gu, "$1 ").replace(/(>&?)!/gu, "$1");
  // In `bash <1-5>-c <<< '…'` the shell runs the here-string, so its text is also read as an argument (#1526 has the other here-strings).
  const hereString = /<\d*-\d*>/u.test(outer) && outer.includes("<<<") ? outer.replace(/<(\d*-\d*)>|<<</gu, " $1 ") : bash;
  for (const reading of new Set([bash, bash3, zsh, hereString])) {
    let { ranCommand } = context;
    for (const segment of placeSegments(commandTokens(reading), start, homeDir).segments) {
      run.segments += 1;
      const { unknownOption } = findCommandStart(segment.command);
      if (unknownOption !== undefined) run.matches.push({ action: "unknown-runner-option", detail: `${withoutValue(unknownOption)}, an option or assignment of a program that starts another one` });
      const { commands, tooMany } = launchedCommands(segment.command, context.launches);
      if (tooMany !== undefined) run.matches.push({ action: "unknown-runner-option", detail: tooMany });
      if (segment.moves) continue;
      classifySegment(run, segment, ranCommand);
      ranCommand = true;
      // Also with the targets: in `bash 2> -c <<< '…'` the shell runs the here-string.
      const nested = shellStringArgument(segment.command) ?? shellStringArgument(segment.tokens.filter((token) => !REDIRECTS.has(token)));
      if (nested) classifyShellCommand(run, nested, segment.state, { ...nestedContext, isShellCode: false, ranCommand });
      for (const { text, inFileDirectory } of commands) {
        classifyShellCommand(run, text, inFileDirectory ? { ...segment.state, grantCwd: undefined } : segment.state, { ...nestedContext, isShellCode: false, ranCommand, launches: context.launches + 1 });
      }
    }
  }
  for (const { text, before, isBody } of fragments) {
    classifyShellCommand(run, text, placeSegments(commandTokens(before), start, homeDir).end, { ...nestedContext, isShellCode: context.isShellCode && !isBody, ranCommand: context.ranCommand || /[^\s;&|{]/u.test(before) });
  }
}

function classifySegment(run: ShellRun, segment: PlacedSegment, ranCommand: boolean): void {
  const { matches, options, table } = run;
  const { command, verb, args, state } = segment;
  const { grantCwd } = state;
  const text = segment.tokens.join(" ");
  const at = (cwd: string | undefined): { cwd?: string } => (cwd === undefined ? {} : { cwd });
  if (verb === "git") {
    const git = gitMatches(args);
    const gitCwd = gitGrantCwd(git, command, grantCwd, options.homeDir);
    if (git.push !== undefined) {
      const trunk = pushesDefaultBranch(git.push, gitCwd, ranCommand);
      if (trunk === "yes") matches.push({ action: "push-trunk", detail: text, segment: run.segments, ...at(gitCwd) });
      if (trunk === "unresolved") matches.push({ action: "push-trunk", detail: text + " (target not resolved, counted as the default branch; name the branch, as in git push origin <branch>)", segment: run.segments });
    }
    matches.push(...git.actions.map((action) => ({ action, detail: text, segment: run.segments, ...at(gitCwd) })));
  }
  if (isRawMerge(verb, args)) matches.push({ action: "merge", detail: text, rawMerge: true, ...at(grantCwd) });
  for (const [action, rule] of CATALOG) if (rule(verb, args)) matches.push({ action, detail: text, ...at(grantCwd) });
  for (const target of shellWriteTargets(segment.tokens)) {
    if ([state.pathCwd, state.pathCwdWithoutChdir].some((cwd) => touchesTable(target, run.tablePath, cwd, options.homeDir))) matches.push({ action: "permissions-table-edit", detail: text, ...at(grantCwd) });
    if (ENV_FILE.test(target.path)) matches.push({ action: "env-edit", detail: text, ...at(grantCwd) });
  }
  for (const [action, list] of Object.entries(table?.patterns ?? {}) as [PermissionAction, string[]][]) {
    if (list.some((pattern) => new RegExp(pattern, "iu").test(text))) matches.push({ action, detail: text, ...at(grantCwd) });
  }
}

function grantCovers(grant: PermissionGrant, match: PermissionMatch, homeDir: string | undefined, now: Date): boolean {
  if (grant.action !== match.action) return false;
  if (grant.until !== undefined && Date.parse(grant.until) < now.getTime()) return false;
  if (grant.cwd === undefined) return true;
  return match.cwd !== undefined && isWithin(match.cwd, resolve(expandHome(grant.cwd, homeDir)));
}

const TABLE_EDIT_REASON =
  `Soma permissions table: no session may write, move or remove ${PERMISSIONS_TABLE_RELATIVE_PATH} or run \`soma policy grant\` or \`soma policy revoke\`; the principal runs those from a terminal outside the session, so no session can grant itself.`;

/** `--split-string=…`, `-S…`: the value can hold a secret, and the reason is shown and recorded. */
function withoutValue(option: string): string {
  return option.replace(/^(-[^-]|[^=]*=).+$/su, "$1…");
}

function unknownOptionReason(detail: string): string {
  return `Soma cannot tell which command runs behind ${detail}. Run the command without it.`;
}

function rawMergeReason(detail: string): string {
  return `Soma permissions table: a raw merge is refused while a table is loaded, whatever its grants say (${detail}). Merge with \`soma ship merge <pr-number>\`, which checks the grant, the review on the head and CI before it merges.`;
}

/**
 * The gate. No table: the gate is off, except that the table file itself is
 * protected and a runner option outside the list is refused. An invalid table: every action the catalog matches is denied
 * (fail closed). A valid table: a raw `gh pr merge` or `glab mr merge` is
 * denied whatever the grants say, and each other matched action takes its decision; "ask"
 * passes only under a grant that covers the directory the command runs in and
 * has not expired.
 */
export async function evaluatePermissionGate(options: PermissionGateOptions): Promise<PermissionGateResult> {
  const toolName = options.toolName.toLowerCase();
  if (!isWriteCall(options) && !SHELL_TOOL.test(toolName)) return { decision: "allow", reason: "No gated action.", matches: [] };

  const loaded = await loadPermissionsTable(options.somaHome);
  const matches = classifyPermissionActions(options, loaded.status === "ok" ? loaded.table : undefined);
  if (matches.length === 0) return { decision: "allow", reason: "No gated action.", matches };

  if (matches.some((match) => match.action === "permissions-table-edit")) return { decision: "deny", reason: TABLE_EDIT_REASON, matches };
  const unknownOption = matches.find((match) => match.action === "unknown-runner-option");
  if (unknownOption !== undefined) return { decision: "deny", reason: unknownOptionReason(unknownOption.detail), matches };
  if (loaded.status === "absent") return { decision: "allow", reason: `No permissions table at ${loaded.path}; the gate is off.`, matches };
  if (loaded.status === "invalid") {
    const actions = [...new Set(matches.map((match) => match.action))].join(", ");
    return {
      decision: "deny",
      reason: `Soma permissions table at ${loaded.path} is invalid (${loaded.error}), so the guard fails closed on ${actions}. The principal fixes the file by hand.`,
      matches,
    };
  }

  const rawMerge = matches.find((match) => match.rawMerge === true);
  if (rawMerge !== undefined) return { decision: "deny", reason: rawMergeReason(rawMerge.detail), matches };

  const now = options.now ?? new Date();
  const entries = matches.map((match) => ({ match, refusal: permissionRefusal(loaded.table, match, options.homeDir, now) }));
  // A push to the default branch that push-trunk lets through needs no separate push grant: push-trunk is the narrower permission.
  const trunkSegments = new Set(entries.filter(({ match, refusal }) => match.action === "push-trunk" && refusal === undefined).map(({ match }) => match.segment));
  const trunkCovers = (match: PermissionMatch): boolean => match.action === "push" && loaded.table.actions.push === "ask" && trunkSegments.has(match.segment);
  const refused = entries.flatMap(({ match, refusal }) => (refusal === undefined || trunkCovers(match) ? [] : [{ match, refusal }]));
  // A denial outranks an ask, so a denied action is reported even when another match only needs a grant.
  const first = refused.find((entry) => entry.refusal.decision === "deny") ?? refused.at(0);
  if (first !== undefined) {
    const { match, refusal } = first;
    return {
      decision: refusal.decision,
      reason: `Soma permissions table: ${match.action} ${refusal.why} (${match.detail}). Ask the principal; a grant goes in ${loaded.path}.`,
      matches,
    };
  }
  return { decision: "allow", reason: "Every gated action is allowed or granted.", matches };
}

/** Why a loaded table does not let this match run, or undefined when it does. */
export function permissionRefusal(
  table: PermissionsTable,
  match: Pick<PermissionMatch, "cwd"> & { action: PermissionMatch["action"] },
  homeDir: string | undefined,
  now: Date,
): { decision: "ask" | "deny"; why: string } | undefined {
  const action = match.action as PermissionAction;
  const decision = table.actions[action];
  if (decision === "allow") return undefined;
  if (decision === "ask" && table.grants.some((grant) => grantCovers(grant, { ...match, detail: "" }, homeDir, now))) return undefined;
  const why = decision === undefined ? "is not in the table, so it is denied" : decision === "deny" ? "is denied by the table" : `needs a grant and none covers ${match.cwd ?? "a directory the command picks at run time"}`;
  return { decision: decision === "ask" ? "ask" : "deny", why };
}

// ── Coverage: behavior.md's ask-before list against the table ─────────────

const BOUNDARY_KEYWORDS: readonly [RegExp, PermissionAction][] = [
  [/\.env\b/iu, "env-edit"],
  [/principal'?s? .*(?:writ|content)/iu, "principal-content"],
  [/irreversible/iu, "irreversible"],
  [/delet|remov/iu, "delete"],
  [/deploy|publish/iu, "deploy"],
  [/push\w*\b.*\b(?:main|master|trunk|default branch)\b/iu, "push-trunk"],
  [/push/iu, "push"],
  [/merg/iu, "merge"],
  [/money|spend|pay|purchas|buy/iu, "spend"],
  [/send|message|mail|post/iu, "send"],
];

export interface PermissionBoundaryItem {
  text: string;
  action?: PermissionAction;
  decision?: PermissionDecision;
  covered: boolean;
}

/**
 * Each item of every "Permission…" section of behavior.md, mapped to a table
 * action. An item is covered when its action is in the table as ask or deny.
 * An item no keyword maps is uncovered, so a new ask-before phrase fails the
 * check until the catalog learns it.
 */
export function permissionBoundaryCoverage(policy: BehaviorPolicy, table: PermissionsTable): PermissionBoundaryItem[] {
  const items: PermissionBoundaryItem[] = [];
  for (const section of policy.sections.filter((candidate) => /permission/iu.test(candidate.heading))) {
    for (const entry of section.entries) {
      const body = entry.text.replace(/^[^:]*\b(?:ask|deny|never)\b[^:]*:\s*/iu, "").replace(/\.$/u, "");
      for (const part of body.split(/[,;]|\s+or\s+(?=any\b)/u).map((piece) => piece.trim()).filter(Boolean)) {
        const action = BOUNDARY_KEYWORDS.find(([pattern]) => pattern.test(part))?.[1];
        const decision = action === undefined ? undefined : table.actions[action];
        items.push({ text: part, ...(action ? { action } : {}), ...(decision ? { decision } : {}), covered: decision === "ask" || decision === "deny" });
      }
    }
  }
  return items;
}