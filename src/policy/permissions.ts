/**
 * The permissions table: one principal-authored file that says which risky
 * actions an agent may take, and the gate in the policy guard that enforces
 * it. The ask-before list in `policy/behavior.md` stays as prose; this adds a
 * check in code on top of it (docs/permissions-table.md).
 *
 * Soma owns the catalog, the commands that count as each action. The principal
 * owns the table at `<soma-home>/policy/permissions.json`: a decision per
 * action, extra command patterns, and grants. An action missing from the table
 * is denied, "ask" needs a grant, "deny" is never granted.
 */
import { readFile } from "node:fs/promises";
import { isAbsolute, join, resolve } from "node:path";
import type { BehaviorPolicy } from "./behavior-policy";
import type { RuntimePolicyDecision } from "./types";
import { shellCommandName, shellSegments, skipCommandPrefixes, stripDataHeredocBodies, tokenizeCommand } from "./runtime-policy";

export const PERMISSIONS_TABLE_RELATIVE_PATH = "policy/permissions.json";

/** Every action the table can govern. Actions with no catalog entry are prose-only: the table records them, the guard cannot match them. */
export const PERMISSION_ACTIONS = ["push", "merge", "deploy", "delete", "send", "spend", "env-edit", "principal-content", "irreversible"] as const;
export type PermissionAction = (typeof PERMISSION_ACTIONS)[number];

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
}

export type PermissionsTableLoad =
  | { status: "absent"; path: string }
  | { status: "invalid"; path: string; error: string }
  | { status: "ok"; path: string; table: PermissionsTable };

export interface PermissionMatch {
  action: PermissionAction | "permissions-table-edit";
  detail: string;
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

function isEnoent(error: unknown): boolean {
  return isRecord(error) && error.code === "ENOENT";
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
          return "pattern \"" + pattern + "\" for \"" + action + "\" is not a valid regex: " + (error instanceof Error ? error.message : String(error));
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
  return { actions, patterns, grants };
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
    return { status: "invalid", path, error: "unreadable: " + (error instanceof Error ? error.message : String(error)) };
  }
  let raw: unknown;
  try {
    raw = JSON.parse(text);
  } catch (error) {
    return { status: "invalid", path, error: "not JSON: " + (error instanceof Error ? error.message : String(error)) };
  }
  const parsed = parsePermissionsTable(raw);
  return typeof parsed === "string" ? { status: "invalid", path, error: parsed } : { status: "ok", path, table: parsed };
}

// ── Catalog: the commands Soma counts as each action ──────────────────────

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
const ENV_FILE = /(^|\/)\.env(\.(?!example$|sample$|template$|dist$)[^/]+)?$/u;
const WRITE_TOOLS = new Set(["write", "edit", "multiedit", "notebookedit"]);
const SHELL_TOOL = /\b(bash|shell|exec_command)\b/u;

/** git's global options that sit between `git` and its subcommand. */
function gitSubcommandIndex(args: string[]): number {
  let index = 0;
  while (index < args.length && args[index].startsWith("-")) {
    index += ["-C", "-c", "--git-dir", "--work-tree", "--namespace"].includes(args[index]) ? 2 : 1;
  }
  return index;
}

const PACKAGE_RUNNERS = new Set(["npx", "bunx", "pnpx"]);

/** Resolve the verb a segment runs and its arguments, looking through `rtk`, `rtk proxy` and package runners (`npx`, `pnpm dlx`). */
function segmentCommand(tokens: string[]): { verb: string; args: string[] } {
  let index = skipCommandPrefixes(tokens);
  if (shellCommandName(tokens[index]) === "rtk") index += tokens[index + 1] === "proxy" ? 2 : 1;
  const name = shellCommandName(tokens[index]);
  if (PACKAGE_RUNNERS.has(name) || ((name === "pnpm" || name === "yarn") && tokens[index + 1] === "dlx")) {
    index += PACKAGE_RUNNERS.has(name) ? 1 : 2;
    while (index < tokens.length && tokens[index].startsWith("-")) index += 1;
  }
  return { verb: shellCommandName(tokens[index]), args: tokens.slice(index + 1) };
}

function catalogMatches(tokens: string[]): PermissionMatch[] {
  const { verb, args } = segmentCommand(tokens);
  const text = [verb, ...args].join(" ");
  const matches: PermissionMatch[] = [];

  if (verb === "git") {
    const sub = gitSubcommandIndex(args);
    const subcommand = args[sub];
    const rest = args.slice(sub + 1);
    if (subcommand === "push") {
      matches.push({ action: "push", detail: text });
      if (rest.some((arg) => arg === "--delete" || arg === "-d" || /^\+?:[^/]/u.test(arg))) matches.push({ action: "delete", detail: text });
    }
    if (subcommand === "branch" && rest.some((arg) => arg === "-d" || arg === "-D" || arg === "--delete")) matches.push({ action: "delete", detail: text });
    if (subcommand === "clean" && rest.some((arg) => /^-[a-zA-Z]*f/u.test(arg) || arg === "--force")) matches.push({ action: "delete", detail: text });
  }
  if ((verb === "gh" && args[0] === "pr" && args[1] === "merge") || (verb === "glab" && args[0] === "mr" && args[1] === "merge")) {
    matches.push({ action: "merge", detail: text });
  }
  if ((verb === "gh" || verb === "glab") && args.slice(0, 3).includes("delete")) matches.push({ action: "delete", detail: text });
  if ((verb === "gh" && (args[0] === "pr" || args[0] === "issue") && args[1] === "comment") || (verb === "glab" && args[1] === "note")) {
    matches.push({ action: "send", detail: text });
  }
  if (DEPLOY_VERBS[verb]?.(args)) matches.push({ action: "deploy", detail: text });
  if ((verb === "terraform" || verb === "tofu") && args[0] === "destroy") matches.push({ action: "delete", detail: text });
  if (verb === "kubectl" && args[0] === "delete") matches.push({ action: "delete", detail: text });
  if (verb === "rm" && args.some((arg) => /^-[a-zA-Z]*[rR]/u.test(arg) || arg === "--recursive")) matches.push({ action: "delete", detail: text });
  if (verb === "find" && args.includes("-delete")) matches.push({ action: "delete", detail: text });
  if (MAIL_VERBS.has(verb)) matches.push({ action: "send", detail: text });
  if (args.some((arg) => WEBHOOK_HOSTS.test(arg))) matches.push({ action: "send", detail: text });
  return matches;
}

/** Output redirects and `tee` targets in one segment: the files it writes. */
function shellWriteTargets(tokens: string[]): string[] {
  const targets: string[] = [];
  tokens.forEach((token, index) => {
    if ((token === ">" || token === ">>") && tokens[index + 1]) targets.push(tokens[index + 1]);
  });
  const { verb, args } = segmentCommand(tokens.filter((token) => token !== ">" && token !== ">>"));
  if (verb === "tee" || verb === "cp" || verb === "mv" || verb === "install") targets.push(...args.filter((arg) => !arg.startsWith("-")).slice(verb === "tee" ? 0 : -1));
  if ((verb === "sed" || verb === "perl") && args.some((arg) => /^-[a-zA-Z]*i/u.test(arg))) targets.push(...args.filter((arg) => !arg.startsWith("-")));
  if (verb === "rm" || verb === "truncate" || verb === "ln") targets.push(...args.filter((arg) => !arg.startsWith("-")));
  return targets;
}

function expandHome(path: string, homeDir: string | undefined): string {
  if (homeDir && (path === "~" || path.startsWith("~/"))) return join(homeDir, path.slice(1));
  return path;
}

function resolvesTo(candidate: string, target: string, cwd: string, homeDir: string | undefined): boolean {
  const expanded = expandHome(candidate, homeDir);
  return resolve(isAbsolute(expanded) ? expanded : resolve(cwd, expanded)) === resolve(target);
}

/** Classify a tool call into the actions it takes. Pure: no table, no I/O. */
export function classifyPermissionActions(options: PermissionGateOptions, table?: PermissionsTable): PermissionMatch[] {
  const toolName = options.toolName.toLowerCase();
  const cwd = options.cwd ?? process.cwd();
  const tablePath = permissionsTablePath(options.somaHome);
  const matches: PermissionMatch[] = [];

  if (WRITE_TOOLS.has(toolName)) {
    const raw = options.toolInput.file_path ?? options.toolInput.notebook_path ?? options.toolInput.path;
    if (typeof raw === "string" && raw !== "") {
      if (resolvesTo(raw, tablePath, cwd, options.homeDir)) matches.push({ action: "permissions-table-edit", detail: options.toolName + " " + raw });
      if (ENV_FILE.test(raw)) matches.push({ action: "env-edit", detail: options.toolName + " " + raw });
    }
    return matches;
  }

  if (!SHELL_TOOL.test(toolName)) return matches;
  const command = options.toolInput.command ?? options.toolInput.cmd ?? options.toolInput.script;
  if (typeof command !== "string" || command.trim() === "") return matches;

  // A heredoc body fed to a data sink (`cat <<EOF > notes.md`) is text, not commands.
  for (const segment of shellSegments(tokenizeCommand(stripDataHeredocBodies(command), { newlineAsSeparator: true, keepRedirects: true }))) {
    matches.push(...catalogMatches(segment.tokens.filter((token) => token !== ">" && token !== ">>" && token !== "<")));
    for (const target of shellWriteTargets(segment.tokens)) {
      if (resolvesTo(target, tablePath, cwd, options.homeDir)) matches.push({ action: "permissions-table-edit", detail: segment.tokens.join(" ") });
      if (ENV_FILE.test(target)) matches.push({ action: "env-edit", detail: segment.tokens.join(" ") });
    }
    const text = segment.tokens.join(" ");
    for (const [action, list] of Object.entries(table?.patterns ?? {}) as [PermissionAction, string[]][]) {
      if (list.some((pattern) => new RegExp(pattern, "iu").test(text))) matches.push({ action, detail: text });
    }
  }
  return matches;
}

function grantCovers(grant: PermissionGrant, action: PermissionAction, options: PermissionGateOptions, now: Date): boolean {
  if (grant.action !== action) return false;
  if (grant.until !== undefined && Date.parse(grant.until) < now.getTime()) return false;
  if (grant.cwd === undefined) return true;
  const root = resolve(expandHome(grant.cwd, options.homeDir));
  const cwd = resolve(options.cwd ?? process.cwd());
  return cwd === root || cwd.startsWith(root + "/");
}

const TABLE_EDIT_REASON =
  "Soma permissions table: an agent may not write " + PERMISSIONS_TABLE_RELATIVE_PATH + "; the principal edits it by hand, so no session can grant itself.";

/**
 * The gate. No table: the gate is off and only the table file itself is
 * protected. An invalid table: every action the catalog matches is denied
 * (fail closed). A valid table: each matched action takes its decision; "ask"
 * passes only under a grant that covers the working directory and has not
 * expired.
 */
export async function evaluatePermissionGate(options: PermissionGateOptions): Promise<PermissionGateResult> {
  const loaded = await loadPermissionsTable(options.somaHome);
  const table = loaded.status === "ok" ? loaded.table : undefined;
  const matches = classifyPermissionActions(options, table);
  if (matches.length === 0) return { decision: "allow", reason: "No gated action.", matches };

  if (matches.some((match) => match.action === "permissions-table-edit")) return { decision: "deny", reason: TABLE_EDIT_REASON, matches };
  if (loaded.status === "absent") return { decision: "allow", reason: "No permissions table at " + loaded.path + "; the gate is off.", matches };
  if (loaded.status === "invalid") {
    return {
      decision: "deny",
      reason: "Soma permissions table at " + loaded.path + " is invalid (" + loaded.error + "), so the guard fails closed on " + matches.map((match) => match.action).join(", ") + ". The principal fixes the file by hand.",
      matches,
    };
  }

  const now = options.now ?? new Date();
  const actions = [...new Set(matches.map((match) => match.action as PermissionAction))];
  for (const action of actions) {
    const decision = loaded.table.actions[action];
    if (decision === "allow") continue;
    if (decision === "ask" && loaded.table.grants.some((grant) => grantCovers(grant, action, options, now))) continue;
    const why = decision === undefined ? "is not in the table, so it is denied" : decision === "deny" ? "is denied by the table" : "needs a grant and none covers this directory";
    return {
      decision: decision === "ask" ? "ask" : "deny",
      reason: "Soma permissions table: " + action + " " + why + " (" + (matches.find((match) => match.action === action)?.detail ?? action) + "). Ask the principal; a grant goes in " + loaded.path + ".",
      matches,
    };
  }
  return { decision: "allow", reason: "Every gated action is allowed or granted.", matches };
}

// ── Coverage: behavior.md's ask-before list against the table ─────────────

const BOUNDARY_KEYWORDS: readonly [RegExp, PermissionAction][] = [
  [/\.env\b/iu, "env-edit"],
  [/principal'?s? .*(?:writ|content)/iu, "principal-content"],
  [/irreversible/iu, "irreversible"],
  [/delet|remov/iu, "delete"],
  [/deploy|publish/iu, "deploy"],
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
