import { randomUUID } from "node:crypto";
import { chmod, readFile, rename, rm, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { isEnoent } from "../core/index";
import {
  REPLICATION_PRIVATE_SCOPES,
  REPLICATION_SCOPES,
  isReplicationScope,
  scopeDefault,
  type ReplicationScope,
} from "./scopes";

/** Machine-local replica identity. It sits at the home root, outside every scope, so it never replicates. */
export const REPLICA_CONFIG_FILE = ".soma-replica.json";

export interface ReplicaPrivateAllow {
  scope: ReplicationScope;
  remote: string;
}

export interface ReplicaConfig {
  version: 1;
  replicaId: string;
  remote: string;
  branch: string;
  /** Opt-in scopes turned on, plus private scopes the principal named. */
  enabledScopes: ReplicationScope[];
  /** A private scope replicates only while an allow rule names it and the configured remote. */
  allowPrivate: ReplicaPrivateAllow[];
}

export function replicaConfigPath(somaHome: string): string {
  return join(somaHome, REPLICA_CONFIG_FILE);
}

/** Refuses option-shaped remotes and git's `ext::` transport, which runs a command. */
export function assertSafeRemote(remote: string): void {
  if (remote.trim() === "" || remote.startsWith("-") || /^ext::/iu.test(remote) || /[\0\n\r]/u.test(remote)) {
    throw new Error(`Refusing replication remote ${JSON.stringify(remote)}: use a git URL or a local repository path.`);
  }
}

export function assertSafeBranch(branch: string): void {
  if (!/^[A-Za-z0-9][A-Za-z0-9._/-]*$/u.test(branch) || branch.includes("..") || branch.endsWith("/") || branch.endsWith(".lock")) {
    throw new Error(`Refusing replication branch ${JSON.stringify(branch)}.`);
  }
}

function isPrivateScope(scope: ReplicationScope): boolean {
  return (REPLICATION_PRIVATE_SCOPES as readonly ReplicationScope[]).includes(scope);
}

/** Every scope this replica replicates: defaults, enabled opt-ins, and private scopes allowed for this remote. */
export function activeScopes(config: ReplicaConfig): ReplicationScope[] {
  return REPLICATION_SCOPES.filter((scope) => {
    const fallback = scopeDefault(scope);
    if (fallback === "eligible") return true;
    if (!config.enabledScopes.includes(scope)) return false;
    if (!isPrivateScope(scope)) return true;
    return config.allowPrivate.some((rule) => rule.scope === scope && rule.remote === config.remote);
  });
}

function parseScopes(value: unknown, field: string): ReplicationScope[] {
  if (value === undefined) return [];
  if (!Array.isArray(value) || !value.every((entry): entry is string => typeof entry === "string" && isReplicationScope(entry))) {
    throw new Error(`${REPLICA_CONFIG_FILE}: ${field} must list replication scopes.`);
  }
  return [...new Set(value as ReplicationScope[])];
}

function parseAllow(value: unknown): ReplicaPrivateAllow[] {
  if (value === undefined) return [];
  if (!Array.isArray(value)) throw new Error(`${REPLICA_CONFIG_FILE}: allowPrivate must be a list.`);
  return value.map((entry: unknown) => {
    const rule = entry as Partial<Record<keyof ReplicaPrivateAllow, unknown>> | null;
    if (rule === null || typeof rule !== "object" || typeof rule.scope !== "string" || !isReplicationScope(rule.scope) || typeof rule.remote !== "string") {
      throw new Error(`${REPLICA_CONFIG_FILE}: each allowPrivate rule needs a scope and a remote.`);
    }
    return { scope: rule.scope, remote: rule.remote };
  });
}

export function parseReplicaConfig(raw: string): ReplicaConfig {
  const value = JSON.parse(raw) as Record<string, unknown> | null;
  if (value === null || typeof value !== "object" || value.version !== 1) {
    throw new Error(`${REPLICA_CONFIG_FILE}: unsupported or missing version.`);
  }
  const { replicaId, remote, branch } = value;
  if (typeof replicaId !== "string" || !/^[A-Za-z0-9-]+$/u.test(replicaId)) throw new Error(`${REPLICA_CONFIG_FILE}: replicaId is invalid.`);
  if (typeof remote !== "string") throw new Error(`${REPLICA_CONFIG_FILE}: remote is missing.`);
  if (typeof branch !== "string") throw new Error(`${REPLICA_CONFIG_FILE}: branch is missing.`);
  assertSafeRemote(remote);
  assertSafeBranch(branch);
  return {
    version: 1,
    replicaId,
    remote,
    branch,
    enabledScopes: parseScopes(value.enabledScopes, "enabledScopes"),
    allowPrivate: parseAllow(value.allowPrivate),
  };
}

export async function readReplicaConfig(somaHome: string): Promise<ReplicaConfig | undefined> {
  let raw: string;
  try {
    raw = await readFile(replicaConfigPath(somaHome), "utf8");
  } catch (error) {
    if (isEnoent(error)) return undefined;
    throw error;
  }
  return parseReplicaConfig(raw);
}

export async function requireReplicaConfig(somaHome: string): Promise<ReplicaConfig> {
  const config = await readReplicaConfig(somaHome);
  if (config === undefined) {
    throw new Error(`No replica is configured in ${somaHome}: run 'soma replicate init --remote <git-url>' first.`);
  }
  return config;
}

export async function writeReplicaConfig(somaHome: string, config: ReplicaConfig): Promise<void> {
  await writeFileAtomic(replicaConfigPath(somaHome), `${JSON.stringify(config, null, 2)}\n`);
}

/** Writes through a temporary sibling and a rename; `mode` applies from creation, so the content is never more readable than intended. */
export async function writeFileAtomic(path: string, content: string | Uint8Array, mode = 0o600): Promise<void> {
  const temporary = `${path}.${randomUUID()}.tmp`;
  try {
    await writeFile(temporary, content, { mode });
    await chmod(temporary, mode);
    await rename(temporary, path);
  } finally {
    await rm(temporary, { force: true });
  }
}

export function newReplicaId(): string {
  return randomUUID();
}
