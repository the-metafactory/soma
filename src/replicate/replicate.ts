import { chmod, lstat, mkdir, readFile, rm } from "node:fs/promises";
import { join } from "node:path";
import { createPaths, isEnoent, pathExists } from "../core/index";
import { withDirectoryLock } from "../core/portable-directory-lock";
import { createSomaSnapshot } from "../home/index";
import {
  activeScopes,
  assertSafeBranch,
  assertSafeRemote,
  newReplicaId,
  readReplicaConfig,
  requireReplicaConfig,
  writeFileAtomic,
  writeReplicaConfig,
  type ReplicaConfig,
} from "./config";
import { appendMissingEvents, eventReplicaFiles, parseReplicaEvents, readLocalEvents, type EventRow, type MalformedEventRow } from "./events";
import { REPLICA_REFS, ReplicaGit, blobOid, type ObjectFormat, type TreeEntry } from "./git";
import { scanLocal, type LocalScan, type RefusedPath } from "./local";
import {
  EVENTS_REPLICA_DIR,
  REPLICATION_PRIVATE_SCOPES,
  REPLICATION_SCOPES,
  isKeyedWorkStateFile,
  refusalFor,
  scopeDefault,
  scopeForPath,
  type ReplicationScope,
} from "./scopes";
import type {
  ReplicaConflict,
  ReplicaConflictReport,
  ReplicaInitOptions,
  ReplicaOptions,
  ReplicaPlan,
  ReplicaPullResult,
  ReplicaPullStep,
  ReplicaPushResult,
  ReplicaResolution,
  ReplicaResolveOptions,
  ReplicaStatus,
} from "./types";
import { mergeKeyedWorkState, type KeyedMergePreference } from "./work-state";

export const REPLICATION_CONFLICTS_FILE = "memory/STATE/replication-conflicts.json";
export const REPROJECT_REMINDER =
  "Home replication does not refresh substrate projections: run `soma reproject --all` (or `soma reproject <substrate>`) when a projection should pick up the change.";

const REPLICATE_LOCK_TIMEOUT_MS = 60_000;
const SUPPORTED_MODES = new Set(["100644", "100755"]);

interface Context {
  somaHome: string;
  config: ReplicaConfig;
  git: ReplicaGit;
  format: ObjectFormat;
  active: ReplicationScope[];
}

interface LocalEntry {
  path: string;
  scope: ReplicationScope;
  mode: string;
  oid: string;
  content: Buffer;
}

interface LocalState {
  entries: Map<string, LocalEntry>;
  scan: LocalScan;
  eventRows: Map<string, EventRow>;
  malformed: MalformedEventRow[];
  malformedTotal: number;
}

function somaHomeOf(options: ReplicaOptions): string {
  return createPaths(options).root();
}

async function openContext(options: ReplicaOptions): Promise<Context> {
  const somaHome = somaHomeOf(options);
  const config = await requireReplicaConfig(somaHome);
  if (!(await pathExists(join(somaHome, ".git")))) {
    throw new Error(`${somaHome} has no git repository: run 'soma replicate init --remote <git-url>' again.`);
  }
  const git = new ReplicaGit(somaHome);
  return { somaHome, config, git, format: git.objectFormat(), active: activeScopes(config) };
}

async function withReplicaLock<T>(context: Context, action: () => Promise<T>): Promise<T> {
  return withDirectoryLock(join(context.git.gitDir, "soma-replica.lock"), { timeout: REPLICATE_LOCK_TIMEOUT_MS, reclaimOwnerlessAfter: REPLICATE_LOCK_TIMEOUT_MS }, action);
}

async function readLocalState(context: Context): Promise<LocalState> {
  const scan = await scanLocal(context.somaHome, context.active, REPLICATION_SCOPES);
  const entries = new Map<string, LocalEntry>();
  for (const file of scan.files.values()) {
    entries.set(file.path, { path: file.path, scope: file.scope, mode: file.mode, oid: blobOid(file.content, context.format), content: file.content });
  }
  let eventRows = new Map<string, EventRow>();
  let malformed: MalformedEventRow[] = [];
  let malformedTotal = 0;
  if (context.active.includes("state-events")) {
    ({ rows: eventRows, malformed, malformedTotal } = await readLocalEvents(createPaths(context.somaHome).events()));
    for (const [path, text] of eventReplicaFiles(eventRows.values())) {
      const content = Buffer.from(text, "utf8");
      entries.set(path, { path, scope: "state-events", mode: "100644", oid: blobOid(content, context.format), content });
    }
  }
  return { entries, scan, eventRows, malformed, malformedTotal };
}

/** Splits a tree into entries this replica may apply and entries it refuses, by reason. */
function admitTree(tree: Map<string, TreeEntry>, active: readonly ReplicationScope[]): { admitted: Map<string, TreeEntry>; refused: RefusedPath[] } {
  const admitted = new Map<string, TreeEntry>();
  const refused: RefusedPath[] = [];
  for (const entry of tree.values()) {
    const scope = scopeForPath(entry.path) ?? null;
    const guard = refusalFor(entry.path);
    if (guard !== undefined) refused.push({ path: entry.path, scope, reason: guard });
    else if (scope === null || !active.includes(scope)) refused.push({ path: entry.path, scope, reason: "scope-disabled" });
    else if (!SUPPORTED_MODES.has(entry.mode)) refused.push({ path: entry.path, scope, reason: "unsupported-mode" });
    else admitted.set(entry.path, entry);
  }
  return { admitted, refused };
}

function isEventPath(path: string): boolean {
  return path.startsWith(`${EVENTS_REPLICA_DIR}/`);
}

function conflictsPath(somaHome: string): string {
  return join(somaHome, ...REPLICATION_CONFLICTS_FILE.split("/"));
}

async function readConflictReport(somaHome: string): Promise<ReplicaConflictReport | undefined> {
  let raw: string;
  try {
    raw = await readFile(conflictsPath(somaHome), "utf8");
  } catch (error) {
    if (isEnoent(error)) return undefined;
    throw error;
  }
  const value = JSON.parse(raw) as Partial<ReplicaConflictReport> | null;
  if (value?.version !== 1 || !Array.isArray(value.conflicts) || !Array.isArray(value.resolutions)) {
    throw new Error(`${REPLICATION_CONFLICTS_FILE} is not a version 1 conflict report.`);
  }
  return value as ReplicaConflictReport;
}

async function writeConflictReport(somaHome: string, report: ReplicaConflictReport): Promise<void> {
  await mkdir(join(somaHome, "memory", "STATE"), { recursive: true });
  await writeFileAtomic(conflictsPath(somaHome), `${JSON.stringify(report, null, 2)}\n`);
}

function changedPaths(left: ReadonlyMap<string, { oid: string }>, right: ReadonlyMap<string, { oid: string }>): string[] {
  const paths = new Set([...left.keys(), ...right.keys()]);
  return [...paths].filter((path) => left.get(path)?.oid !== right.get(path)?.oid).sort();
}

interface PullPlan {
  steps: ReplicaPullStep[];
  conflicts: ReplicaConflict[];
  incomingEvents: EventRow[];
  malformedRemote: MalformedEventRow[];
}

function planPull(
  context: Context,
  base: Map<string, TreeEntry>,
  remote: Map<string, TreeEntry>,
  local: LocalState,
  resolutions: readonly ReplicaResolution[],
): PullPlan {
  const steps: ReplicaPullStep[] = [];
  const conflicts: ReplicaConflict[] = [];
  const locallyRefused = new Set(local.scan.refused.map((entry) => entry.path));
  const paths = new Set([...base.keys(), ...remote.keys(), ...local.entries.keys()]);
  for (const path of [...paths].sort()) {
    if (isEventPath(path) || locallyRefused.has(path)) continue;
    const scope = scopeForPath(path);
    if (scope === undefined || !context.active.includes(scope)) continue;
    const b = base.get(path)?.oid;
    const l = local.entries.get(path)?.oid;
    const r = remote.get(path)?.oid;
    if (l === r || r === b) continue;
    if (l === b) {
      steps.push({ path, scope, action: r === undefined ? "delete" : "write" });
      continue;
    }
    const resolved = resolutions.some((entry) => entry.path === path && entry.remoteOid === (r ?? null));
    if (isKeyedWorkStateFile(path)) {
      steps.push({ path, scope, action: "merge-keys" });
      continue;
    }
    if (resolved) {
      steps.push({ path, scope, action: "kept-local" });
      continue;
    }
    steps.push({ path, scope, action: "conflict" });
    conflicts.push({ path, scope, kind: "durable-file" });
  }
  const incomingEvents: EventRow[] = [];
  const malformedRemote: MalformedEventRow[] = [];
  if (context.active.includes("state-events")) {
    for (const entry of remote.values()) {
      if (!isEventPath(entry.path) || base.get(entry.path)?.oid === entry.oid) continue;
      const parsed = parseReplicaEvents(`remote:${entry.path}`, context.git.readBlob(entry.oid).toString("utf8"));
      incomingEvents.push(...parsed.rows.filter((row) => !local.eventRows.has(row.id)));
      malformedRemote.push(...parsed.malformed);
    }
  }
  return { steps, conflicts, incomingEvents, malformedRemote };
}

/** Creates missing parent directories, refusing any parent that is a symlink or not a directory. */
async function ensureSafeParents(somaHome: string, path: string): Promise<boolean> {
  const segments = path.split("/");
  let current = somaHome;
  for (const segment of segments.slice(0, -1)) {
    current = join(current, segment);
    try {
      const info = await lstat(current);
      if (info.isSymbolicLink() || !info.isDirectory()) return false;
    } catch (error) {
      if (!isEnoent(error)) throw error;
      await mkdir(current);
    }
  }
  try {
    const target = await lstat(join(somaHome, ...segments));
    return !target.isSymbolicLink() && target.isFile();
  } catch (error) {
    if (isEnoent(error)) return true;
    throw error;
  }
}

async function writeHomeFile(somaHome: string, path: string, content: Uint8Array, mode: string): Promise<boolean> {
  if (!(await ensureSafeParents(somaHome, path))) return false;
  const absolute = join(somaHome, ...path.split("/"));
  await writeFileAtomic(absolute, content);
  if (mode === "100755") await chmod(absolute, 0o755);
  return true;
}

async function readText(path: string): Promise<string | undefined> {
  try {
    return await readFile(path, "utf8");
  } catch (error) {
    if (isEnoent(error)) return undefined;
    throw error;
  }
}

/** Key-merges one work-state file under the lock its registry writer takes. */
async function mergeWorkStateFile(
  context: Context,
  path: string,
  base: TreeEntry | undefined,
  remote: TreeEntry | undefined,
  prefer: KeyedMergePreference | undefined,
): Promise<{ written: boolean; conflictingKeys: string[]; unsafe: boolean }> {
  const absolute = join(context.somaHome, ...path.split("/"));
  return withDirectoryLock(`${absolute}.lock`, { timeout: REPLICATE_LOCK_TIMEOUT_MS, reclaimOwnerlessAfter: REPLICATE_LOCK_TIMEOUT_MS }, async () => {
    const local = await readText(absolute);
    const result = mergeKeyedWorkState(path, {
      base: base === undefined ? undefined : context.git.readBlob(base.oid).toString("utf8"),
      local,
      remote: remote === undefined ? undefined : context.git.readBlob(remote.oid).toString("utf8"),
    }, prefer);
    if (result.merged === undefined) return { written: false, conflictingKeys: result.conflictingKeys, unsafe: false };
    if (result.merged === local) return { written: false, conflictingKeys: [], unsafe: false };
    const ok = await writeHomeFile(context.somaHome, path, Buffer.from(result.merged, "utf8"), "100644");
    return { written: ok, conflictingKeys: [], unsafe: !ok };
  });
}

function trees(context: Context): { baseCommit?: string; remoteCommit?: string; base: Map<string, TreeEntry>; remote: Map<string, TreeEntry>; refusedRemote: RefusedPath[] } {
  const baseCommit = context.git.resolveRef(REPLICA_REFS.base);
  const remoteCommit = context.git.resolveRef(REPLICA_REFS.remote);
  const base = admitTree(context.git.listTree(baseCommit), context.active).admitted;
  const { admitted: remote, refused: refusedRemote } = admitTree(context.git.listTree(remoteCommit), context.active);
  return { baseCommit, remoteCommit, base, remote, refusedRemote };
}

async function buildStatus(context: Context, local: LocalState): Promise<ReplicaStatus> {
  const { baseCommit, remoteCommit, base, remote, refusedRemote } = trees(context);
  const report = await readConflictReport(context.somaHome);
  return {
    somaHome: context.somaHome,
    replicaId: context.config.replicaId,
    remote: context.config.remote,
    branch: context.config.branch,
    scopes: REPLICATION_SCOPES.map((scope) => ({
      scope,
      default: scopeDefault(scope),
      active: context.active.includes(scope),
      heldBack: local.scan.heldBack[scope] ?? 0,
    })),
    baseCommit: baseCommit ?? null,
    remoteCommit: remoteCommit ?? null,
    localChanges: changedPaths(base, local.entries),
    pendingRemote: remoteCommit === undefined || remoteCommit === baseCommit ? [] : changedPaths(base, remote),
    refused: local.scan.refused,
    refusedRemote,
    conflicts: report?.conflicts ?? [],
  };
}

export async function initReplica(options: ReplicaInitOptions): Promise<ReplicaConfig> {
  const somaHome = somaHomeOf(options);
  assertSafeRemote(options.remote);
  const branch = options.branch ?? "main";
  assertSafeBranch(branch);
  const allowPrivate = [...new Set(options.allowPrivate ?? [])];
  for (const scope of allowPrivate) {
    if (!(REPLICATION_PRIVATE_SCOPES as readonly ReplicationScope[]).includes(scope)) {
      throw new Error(`--allow-private takes a private scope (${REPLICATION_PRIVATE_SCOPES.join(", ")}), not ${scope}.`);
    }
  }
  const enable = [...new Set(options.enable ?? [])];
  for (const scope of enable) {
    if (scopeDefault(scope) === "eligible") throw new Error(`Scope ${scope} replicates by default; --enable takes an opt-in scope.`);
    if (scopeDefault(scope) === "off" && !allowPrivate.includes(scope)) {
      throw new Error(`Scope ${scope} is private: name it with --allow-private ${scope} to replicate it to ${options.remote}.`);
    }
  }
  const existing = await readReplicaConfig(somaHome);
  const config: ReplicaConfig = {
    version: 1,
    replicaId: existing?.replicaId ?? newReplicaId(),
    remote: options.remote,
    branch,
    enabledScopes: [...new Set([...enable, ...allowPrivate])],
    allowPrivate: allowPrivate.map((scope) => ({ scope, remote: options.remote })),
  };
  if (!(await pathExists(join(somaHome, ".git")))) {
    await createSomaSnapshot({ somaHome, name: "replicate-init", trigger: "replicate" });
  }
  await writeReplicaConfig(somaHome, config);
  const git = new ReplicaGit(somaHome);
  if (existing !== undefined && (existing.remote !== config.remote || existing.branch !== config.branch)) {
    git.deleteRef(REPLICA_REFS.base);
    git.deleteRef(REPLICA_REFS.remote);
  }
  return config;
}

/** Offline: compares the home with the last exchanged tree and the last fetched remote. Writes nothing. */
export async function replicaStatus(options: ReplicaOptions = {}): Promise<ReplicaStatus> {
  const context = await openContext(options);
  return buildStatus(context, await readLocalState(context));
}

/** Fetches, then reports what pull and push would do without applying either. */
export async function replicaPlan(options: ReplicaOptions = {}): Promise<ReplicaPlan> {
  const context = await openContext(options);
  return withReplicaLock(context, async () => {
    context.git.fetch(context.config.remote, context.config.branch);
    const local = await readLocalState(context);
    const status = await buildStatus(context, local);
    const { base, remote, baseCommit, remoteCommit } = trees(context);
    const report = await readConflictReport(context.somaHome);
    const pull = remoteCommit === undefined || remoteCommit === baseCommit
      ? { steps: [], conflicts: [], incomingEvents: [], malformedRemote: [] }
      : planPull(context, base, remote, local, report?.resolutions ?? []);
    return {
      ...status,
      conflicts: remoteCommit === baseCommit ? status.conflicts : pull.conflicts,
      pull: pull.steps,
      eventsToAppend: new Set(pull.incomingEvents.map((row) => row.id)).size,
      pushBlocked: pushBlocker(baseCommit, remoteCommit, status.conflicts),
    };
  });
}

function pushBlocker(baseCommit: string | undefined, remoteCommit: string | undefined, conflicts: readonly ReplicaConflict[]): string | null {
  if (remoteCommit !== undefined && remoteCommit !== baseCommit) {
    return "the remote has changes this home has not pulled: run 'soma replicate pull' first";
  }
  if (conflicts.length > 0) {
    return `${conflicts.length} unresolved conflict(s) in ${REPLICATION_CONFLICTS_FILE}: resolve them with 'soma replicate resolve', then pull`;
  }
  return null;
}

export async function replicaPull(options: ReplicaOptions = {}): Promise<ReplicaPullResult> {
  const context = await openContext(options);
  return withReplicaLock(context, () => pullLocked(context));
}

async function pullLocked(context: Context): Promise<ReplicaPullResult> {
  const remoteCommit = context.git.fetch(context.config.remote, context.config.branch);
  const baseCommit = context.git.resolveRef(REPLICA_REFS.base);
  const previous = await readConflictReport(context.somaHome);
  const result: ReplicaPullResult = {
    somaHome: context.somaHome,
    remoteCommit: remoteCommit ?? null,
    snapshotId: null,
    applied: [],
    conflicts: [],
    refusedRemote: [],
    eventsAppended: 0,
    malformedEventsTotal: 0,
    upToDate: true,
  };
  if (remoteCommit === undefined || remoteCommit === baseCommit) {
    result.conflicts = previous?.conflicts ?? [];
    return result;
  }
  result.upToDate = false;
  const snapshot = await createSomaSnapshot({ somaHome: context.somaHome, name: "replicate-pull", trigger: "replicate" });
  result.snapshotId = snapshot.id;

  const local = await readLocalState(context);
  const { base, remote, refusedRemote } = trees(context);
  result.refusedRemote = refusedRemote;
  const resolutions = previous?.resolutions ?? [];
  const plan = planPull(context, base, remote, local, resolutions);
  const conflicts = [...plan.conflicts];

  for (const step of plan.steps) {
    if (step.action === "conflict" || step.action === "kept-local") {
      if (step.action === "kept-local") result.applied.push(step);
      continue;
    }
    if (step.action === "merge-keys") {
      const resolved = resolutions.find((entry) => entry.path === step.path && entry.remoteOid === (remote.get(step.path)?.oid ?? null));
      const merged = await mergeWorkStateFile(context, step.path, base.get(step.path), remote.get(step.path), resolved === undefined ? undefined : "local");
      if (merged.unsafe) conflicts.push({ path: step.path, scope: step.scope, kind: "unsafe-write" });
      else if (merged.conflictingKeys.length > 0) conflicts.push({ path: step.path, scope: step.scope, kind: "work-state-keys", keys: merged.conflictingKeys });
      else result.applied.push(step);
      continue;
    }
    if (step.action === "delete") {
      if (await ensureSafeParents(context.somaHome, step.path)) {
        await rm(join(context.somaHome, ...step.path.split("/")), { force: true });
        result.applied.push(step);
      } else {
        conflicts.push({ path: step.path, scope: step.scope, kind: "unsafe-write" });
      }
      continue;
    }
    const entry = remote.get(step.path);
    if (entry === undefined) continue;
    if (await writeHomeFile(context.somaHome, step.path, context.git.readBlob(entry.oid), entry.mode)) result.applied.push(step);
    else conflicts.push({ path: step.path, scope: step.scope, kind: "unsafe-write" });
  }

  if (plan.incomingEvents.length > 0) {
    result.eventsAppended = await appendMissingEvents(createPaths(context.somaHome).events(), new Set(local.eventRows.keys()), plan.incomingEvents);
  }
  const malformed = [...local.malformed, ...plan.malformedRemote];
  result.malformedEventsTotal = local.malformedTotal + plan.malformedRemote.length;
  result.conflicts = conflicts;

  const remoteOids = new Map([...remote.values()].map((entry) => [entry.path, entry.oid] as const));
  await writeConflictReport(context.somaHome, {
    version: 1,
    generatedAt: new Date().toISOString(),
    replicaId: context.config.replicaId,
    remoteCommit,
    conflicts,
    resolutions: conflicts.length === 0 ? [] : resolutions.filter((entry) => (remoteOids.get(entry.path) ?? null) === entry.remoteOid),
    malformedEvents: malformed.slice(0, 50),
    malformedEventsTotal: result.malformedEventsTotal,
  });
  if (conflicts.length === 0) context.git.updateRef(REPLICA_REFS.base, remoteCommit);
  return result;
}

export async function replicaPush(options: ReplicaOptions = {}): Promise<ReplicaPushResult> {
  const context = await openContext(options);
  return withReplicaLock(context, () => pushLocked(context));
}

async function pushLocked(context: Context): Promise<ReplicaPushResult> {
  const remoteCommit = context.git.fetch(context.config.remote, context.config.branch);
  const baseCommit = context.git.resolveRef(REPLICA_REFS.base);
  const report = await readConflictReport(context.somaHome);
  const blocked = pushBlocker(baseCommit, remoteCommit, report?.conflicts ?? []);
  if (blocked !== null) throw new ReplicaRefusedError(`soma replicate push refused: ${blocked}.`);

  const snapshot = await createSomaSnapshot({ somaHome: context.somaHome, name: "replicate-push", trigger: "replicate" });
  const local = await readLocalState(context);
  const entries: TreeEntry[] = [...local.entries.values()]
    .sort((left, right) => (left.path < right.path ? -1 : left.path > right.path ? 1 : 0))
    .map((entry) => ({ path: entry.path, mode: entry.mode, oid: context.git.writeBlob(entry.content) }));
  const tree = await context.git.writeTree(entries);
  const parent = remoteCommit ?? baseCommit;
  const changed = changedPaths(context.git.listTree(parent), new Map(entries.map((entry) => [entry.path, entry])));
  if (parent !== undefined && context.git.treeOf(parent) === tree) {
    return { somaHome: context.somaHome, commit: parent, snapshotId: snapshot.id, changedPaths: [], upToDate: true };
  }
  const message = [
    `soma replicate: push from replica ${context.config.replicaId}`,
    "",
    `replica-id: ${context.config.replicaId}`,
    `scopes: ${context.active.join(", ")}`,
    `created-at: ${new Date().toISOString()}`,
  ].join("\n");
  const commit = context.git.commitTree(tree, parent, message);
  context.git.push(context.config.remote, context.config.branch, commit);
  context.git.updateRef(REPLICA_REFS.base, commit);
  context.git.updateRef(REPLICA_REFS.remote, commit);
  return { somaHome: context.somaHome, commit, snapshotId: snapshot.id, changedPaths: changed, upToDate: false };
}

/** Pull, then push when the pull left no conflict. */
export async function replicaExchange(options: ReplicaOptions = {}): Promise<{ pull: ReplicaPullResult; push?: ReplicaPushResult }> {
  const context = await openContext(options);
  return withReplicaLock(context, async () => {
    const pull = await pullLocked(context);
    if (pull.conflicts.length > 0) return { pull };
    return { pull, push: await pushLocked(context) };
  });
}

/**
 * Settles reported conflicts for one side. `remote` takes the fetched remote
 * version (key-merged for work-state files); `local` keeps this home's file
 * and records the remote blob it overrides, so the next pull keeps local only
 * while the remote still holds that version.
 */
export async function replicaResolve(options: ReplicaResolveOptions): Promise<{ resolved: string[]; remaining: ReplicaConflict[] }> {
  const context = await openContext(options);
  return withReplicaLock(context, async () => {
    const report = await readConflictReport(context.somaHome);
    if (report === undefined || report.conflicts.length === 0) return { resolved: [], remaining: [] };
    const targets = options.all ? report.conflicts : report.conflicts.filter((conflict) => options.paths.includes(conflict.path));
    const unknown = options.all ? [] : options.paths.filter((path) => !report.conflicts.some((conflict) => conflict.path === path));
    if (unknown.length > 0) throw new Error(`Not a reported conflict: ${unknown.join(", ")}`);
    const { base, remote } = trees(context);
    const resolutions = [...report.resolutions];
    for (const conflict of targets) {
      const remoteEntry = remote.get(conflict.path);
      if (options.keep === "local") {
        resolutions.push({ path: conflict.path, remoteOid: remoteEntry?.oid ?? null });
        continue;
      }
      if (isKeyedWorkStateFile(conflict.path)) {
        await mergeWorkStateFile(context, conflict.path, base.get(conflict.path), remoteEntry, "remote");
      } else if (remoteEntry === undefined) {
        if (await ensureSafeParents(context.somaHome, conflict.path)) await rm(join(context.somaHome, ...conflict.path.split("/")), { force: true });
      } else if (!(await writeHomeFile(context.somaHome, conflict.path, context.git.readBlob(remoteEntry.oid), remoteEntry.mode))) {
        throw new Error(`Refusing to write ${conflict.path}: a parent directory is a symlink or not a directory.`);
      }
    }
    const resolvedPaths = new Set(targets.map((conflict) => conflict.path));
    const remaining = report.conflicts.filter((conflict) => !resolvedPaths.has(conflict.path));
    await writeConflictReport(context.somaHome, { ...report, generatedAt: new Date().toISOString(), conflicts: remaining, resolutions });
    return { resolved: [...resolvedPaths].sort(), remaining };
  });
}

/** A refusal the principal must act on: the CLI exits non-zero with this message. */
export class ReplicaRefusedError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "ReplicaRefusedError";
  }
}
