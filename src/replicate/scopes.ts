/**
 * DD-11 scope eligibility: which Soma home paths may enter a replication tree.
 *
 * A path is replicated only when it lies in an enabled scope, passes the
 * secret guard and is not machine-local runtime state. Scopes in
 * `REPLICATION_PRIVATE_SCOPES` additionally need an allow rule naming the
 * scope and the configured remote.
 */
export const REPLICATION_DEFAULT_SCOPES = [
  "identity",
  "purpose",
  "skills",
  "policy",
  "isa",
  "state-events",
  "work-state",
] as const;

export const REPLICATION_OPT_IN_SCOPES = [
  "learning",
  "knowledge",
  "semantic",
  "procedural",
] as const;

export const REPLICATION_PRIVATE_SCOPES = [
  "relationship",
  "raw",
  "security",
  "runtime",
] as const;

export const REPLICATION_SCOPES = [...REPLICATION_DEFAULT_SCOPES, ...REPLICATION_OPT_IN_SCOPES, ...REPLICATION_PRIVATE_SCOPES] as const;

export type ReplicationScope = (typeof REPLICATION_SCOPES)[number];

export const REPLICATION_SCOPE_DEFAULTS = ["eligible", "opt-in", "off"] as const;
export type ReplicationScopeDefault = (typeof REPLICATION_SCOPE_DEFAULTS)[number];

export function scopeDefault(scope: ReplicationScope): ReplicationScopeDefault {
  if ((REPLICATION_DEFAULT_SCOPES as readonly ReplicationScope[]).includes(scope)) return "eligible";
  if ((REPLICATION_OPT_IN_SCOPES as readonly ReplicationScope[]).includes(scope)) return "opt-in";
  return "off";
}

export function isReplicationScope(value: string): value is ReplicationScope {
  return (REPLICATION_SCOPES as readonly string[]).includes(value);
}

/** The home-relative directory each file scope walks. `state-events` is generated, not walked. */
export const SCOPE_ROOTS: Readonly<Record<Exclude<ReplicationScope, "state-events" | "work-state">, readonly string[]>> = {
  identity: ["identity", "profile"],
  purpose: ["profile/purpose.md", "profile/telos.md", "profile/goals"],
  skills: ["skills"],
  policy: ["policy"],
  isa: ["vsa", "isa"],
  learning: ["memory/LEARNING"],
  knowledge: ["memory/KNOWLEDGE"],
  semantic: ["memory/semantic"],
  procedural: ["memory/procedural"],
  relationship: ["memory/RELATIONSHIP"],
  raw: ["memory/RAW"],
  security: ["memory/SECURITY"],
  runtime: ["runtime"],
};

/** Session-keyed work-state files merged by key (DD-5, DD-6). */
export const WORK_STATE_KEYED_FILES = ["memory/STATE/work.json", "memory/STATE/session-names.json"] as const;
const CURRENT_WORK_POINTER = /^memory\/STATE\/current-work-[A-Za-z0-9._-]+\.json$/u;

/** The lock every work-state writer takes: the work registry holds it for `work.json`, `session-names.json` and pointers alike. */
export const WORK_STATE_LOCK = "memory/STATE/work.json.lock";

/** Where the merged logical event stream lives inside a replication tree, one file per month. */
export const EVENTS_REPLICA_DIR = "memory/STATE/events-replica";

const PURPOSE_PATHS = SCOPE_ROOTS.purpose;

/**
 * Snapshot safety ignores, applied to every path segment. Every guard is
 * case-insensitive: on a case-insensitive file system
 * `policy/Permissions.json` is the same file as `policy/permissions.json`.
 */
const SECRET_SEGMENT_PATTERNS: readonly RegExp[] = [
  /^\.env$/iu,
  /^\.env\..*/iu,
  /\.(pem|key|p12|pfx|crt|cert|token)$/iu,
  /^id_(rsa|ed25519|ecdsa|dsa)(\.pub)?$/iu,
  /^\.(ssh|aws|azure|config|secrets|tokens|gnupg)$/iu,
  /^(secrets|tokens)$/iu,
  /^credentials(\..*)?$/iu,
];

/**
 * Machine-local state inside an otherwise eligible scope. `policy/permissions.json`
 * holds this machine's grants: a remote must never widen what this machine allows.
 */
const MACHINE_LOCAL_PATHS: readonly RegExp[] = [
  /^policy\/permissions\.json$/iu,
  /\.bak(-[^/]*)?$/iu,
  /\.(tmp|lock|swp)$/iu,
  /(^|\/)\.DS_Store$/iu,
  /(^|\/)[^/]+\.lock\//iu,
];

export const REPLICATION_REFUSALS = ["secret", "machine-local", "unsafe-path", "symlink", "scope-disabled", "unsupported-mode"] as const;
export type ReplicationRefusal = (typeof REPLICATION_REFUSALS)[number];

/** A home-relative POSIX path with no empty, `.` or `..` segment and no `.git` segment. */
export function isSafeReplicaPath(path: string): boolean {
  if (path.length === 0 || path.startsWith("/") || path.includes("\\") || path.includes("\0")) return false;
  return path.split("/").every((segment) => segment !== "" && segment !== "." && segment !== ".." && segment.toLowerCase() !== ".git");
}

export function refusalFor(path: string): ReplicationRefusal | undefined {
  if (!isSafeReplicaPath(path)) return "unsafe-path";
  if (path.split("/").some((segment) => SECRET_SEGMENT_PATTERNS.some((pattern) => pattern.test(segment)))) return "secret";
  if (MACHINE_LOCAL_PATHS.some((pattern) => pattern.test(path))) return "machine-local";
  return undefined;
}

function underRoot(path: string, root: string): boolean {
  return path === root || path.startsWith(`${root}/`);
}

/**
 * The scope a home-relative path belongs to, or `undefined` when no scope
 * claims it. Scope roots match their canonical spelling only: `MEMORY/semantic`
 * would be a second store no reader of the lowercase `memory/` root sees, so
 * it belongs to no scope and is refused. The guards in `refusalFor` still
 * ignore case.
 */
export function scopeForPath(path: string): ReplicationScope | undefined {
  if (underRoot(path, EVENTS_REPLICA_DIR)) return "state-events";
  if (isKeyedWorkStateFile(path) || CURRENT_WORK_POINTER.test(path)) return "work-state";
  if (PURPOSE_PATHS.some((root) => underRoot(path, root))) return "purpose";
  for (const [scope, roots] of Object.entries(SCOPE_ROOTS) as [ReplicationScope, readonly string[]][]) {
    if (scope === "purpose") continue;
    if (roots.some((root) => underRoot(path, root))) return scope;
  }
  return undefined;
}

export function isKeyedWorkStateFile(path: string): boolean {
  return (WORK_STATE_KEYED_FILES as readonly string[]).includes(path);
}
