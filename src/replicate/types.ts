import type { MalformedEventRow } from "./events";
import type { RefusedPath } from "./local";
import type { ReplicationScope, ReplicationScopeDefault } from "./scopes";

export type { RefusedPath };

/** `refused-local`: the remote changed a path this home refuses (a symlink, or a file under a symlinked directory). */
export const REPLICA_CONFLICT_KINDS = ["durable-file", "work-state-keys", "unsafe-write", "refused-local"] as const;
export type ReplicaConflictKind = (typeof REPLICA_CONFLICT_KINDS)[number];

export interface ReplicaConflict {
  path: string;
  scope: ReplicationScope;
  kind: ReplicaConflictKind;
  /** For `work-state-keys`: the keys both sides changed, capped. */
  keys?: string[];
}

/** "Keep local" for a conflicting path, valid only while the remote still holds this version (`<mode> <blob id>`, or `null` for deleted). */
export interface ReplicaResolution {
  path: string;
  remoteVersion: string | null;
}

/** `memory/STATE/replication-conflicts.json`: paths and keys only, never file contents. */
export interface ReplicaConflictReport {
  version: 1;
  generatedAt: string;
  replicaId: string;
  /** The destination (remote and branch) the report was made against; a report for another destination is stale. */
  destination: string;
  remoteCommit: string | null;
  conflicts: ReplicaConflict[];
  resolutions: ReplicaResolution[];
  malformedEvents: MalformedEventRow[];
  malformedEventsTotal: number;
}

export const REPLICA_PULL_ACTIONS = ["write", "delete", "merge-keys", "conflict", "kept-local"] as const;
export type ReplicaPullAction = (typeof REPLICA_PULL_ACTIONS)[number];

export interface ReplicaPullStep {
  path: string;
  scope: ReplicationScope;
  action: ReplicaPullAction;
}

export interface ReplicaScopeStatus {
  scope: ReplicationScope;
  default: ReplicationScopeDefault;
  active: boolean;
  /** Files of an inactive scope that stay on this machine. */
  heldBack: number;
}

export interface ReplicaOptions {
  homeDir?: string;
  somaHome?: string;
}

export interface ReplicaInitOptions extends ReplicaOptions {
  remote: string;
  branch?: string;
  enable?: ReplicationScope[];
  allowPrivate?: ReplicationScope[];
}

export interface ReplicaResolveOptions extends ReplicaOptions {
  paths: string[];
  all: boolean;
  keep: "local" | "remote";
}

export interface ReplicaStatus {
  somaHome: string;
  replicaId: string;
  remote: string;
  branch: string;
  scopes: ReplicaScopeStatus[];
  baseCommit: string | null;
  remoteCommit: string | null;
  /** Eligible paths whose local content differs from the last exchanged tree. */
  localChanges: string[];
  /** Paths the last fetched remote changed since the last exchange. */
  pendingRemote: string[];
  refused: RefusedPath[];
  /** Remote paths this replica will not apply (disabled scope, secret guard, unsafe path or mode). */
  refusedRemote: RefusedPath[];
  conflicts: ReplicaConflict[];
}

export interface ReplicaPlan extends ReplicaStatus {
  pull: ReplicaPullStep[];
  eventsToAppend: number;
  /** Why push would refuse, or `null` when it would proceed. */
  pushBlocked: string | null;
}

export interface ReplicaPullResult {
  somaHome: string;
  remoteCommit: string | null;
  snapshotId: string | null;
  applied: ReplicaPullStep[];
  conflicts: ReplicaConflict[];
  refusedRemote: RefusedPath[];
  eventsAppended: number;
  malformedEventsTotal: number;
  upToDate: boolean;
}

export interface ReplicaPushResult {
  somaHome: string;
  commit: string | null;
  snapshotId: string | null;
  changedPaths: string[];
  upToDate: boolean;
}
