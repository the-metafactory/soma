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
import { ReplicaGit, blobOid, replicaRefs, type ObjectFormat, type ReplicaRefs, type TreeEntry } from "./git";
import { scanLocal, type LocalScan, type RefusedPath } from "./local";
import {
  EVENTS_REPLICA_DIR,
  REPLICATION_PRIVATE_SCOPES,
  REPLICATION_SCOPES,
  WORK_STATE_LOCK,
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

const LOCK_TIMEOUT_MS = 60_000;
const MALFORMED_REPORT_LIMIT = 50;
const SUPPORTED_MODES = new Set(["100644", "100755"]);

interface Context {
  somaHome: string;
  config: ReplicaConfig;
  git: ReplicaGit;
  format: ObjectFormat;
  active: ReplicationScope[];
  refs: ReplicaRefs;
}

interface LocalEntry extends TreeEntry {
  scope: ReplicationScope;
  content: Buffer;
}

interface LocalState {
  entries: Map<string, LocalEntry>;
  scan: LocalScan;
  locallyRefused: Set<string>;
  eventRows: Map<string, EventRow>;
  malformed: MalformedEventRow[];
  malformedTotal: number;
}

interface Trees {
  baseCommit?: string;
  remoteCommit?: string;
  base: Map<string, TreeEntry>;
  remote: Map<string, TreeEntry>;
  refusedRemote: RefusedPath[];
}

/** One comparable value per side: mode and blob, so a mode-only change is a change. */
function versionOf(entry: { mode: string; oid: string } | undefined): string | undefined {
  return entry === undefined ? undefined : `${entry.mode} ${entry.oid}`;
}

function comparePaths(left: string, right: string): number {
  return left < right ? -1 : left > right ? 1 : 0;
}

function homePath(somaHome: string, path: string): string {
  return join(somaHome, ...path.split("/"));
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
  return {
    somaHome,
    config,
    git,
    format: git.objectFormat(),
    active: activeScopes(config),
    refs: replicaRefs(config.remote, config.branch),
  };
}

async function withReplicaLock<T>(context: Context, action: () => Promise<T>): Promise<T> {
  return withDirectoryLock(join(context.git.gitDir, "soma-replica.lock"), { timeout: LOCK_TIMEOUT_MS, reclaimOwnerlessAfter: LOCK_TIMEOUT_MS }, action);
}

/** Every work-state writer, the work registry included, serializes on this one lock. */
async function withWorkStateLock<T>(context: Context, action: () => Promise<T>): Promise<T> {
  await mkdir(join(context.somaHome, "memory", "STATE"), { recursive: true });
  return withDirectoryLock(homePath(context.somaHome, WORK_STATE_LOCK), { timeout: LOCK_TIMEOUT_MS, reclaimOwnerlessAfter: LOCK_TIMEOUT_MS }, action);
}

async function readLocalState(context: Context, countHeldBack: boolean): Promise<LocalState> {
  const scan = await scanLocal(context.somaHome, context.active, REPLICATION_SCOPES, countHeldBack);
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
  return { entries, scan, locallyRefused: new Set(scan.refused.map((entry) => entry.path)), eventRows, malformed, malformedTotal };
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
  return path.toLowerCase().startsWith(`${EVENTS_REPLICA_DIR.toLowerCase()}/`);
}

function trees(context: Context, remoteCommitOverride?: string): Trees {
  const baseCommit = context.git.resolveRef(context.refs.base);
  const remoteCommit = remoteCommitOverride ?? context.git.resolveRef(context.refs.remote);
  const base = admitTree(context.git.listTree(baseCommit), context.active).admitted;
  const { admitted: remote, refused: refusedRemote } = admitTree(context.git.listTree(remoteCommit), context.active);
  return { baseCommit, remoteCommit, base, remote, refusedRemote };
}

function changedPaths(left: ReadonlyMap<string, TreeEntry>, right: ReadonlyMap<string, TreeEntry>, ignore: ReadonlySet<string> = new Set()): string[] {
  const paths = new Set([...left.keys(), ...right.keys()]);
  return [...paths].filter((path) => !ignore.has(path) && versionOf(left.get(path)) !== versionOf(right.get(path))).sort(comparePaths);
}

function conflictsPath(somaHome: string): string {
  return homePath(somaHome, REPLICATION_CONFLICTS_FILE);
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

function resolutionFor(resolutions: readonly ReplicaResolution[], path: string, remote: TreeEntry | undefined): ReplicaResolution | undefined {
  const remoteVersion = versionOf(remote) ?? null;
  return resolutions.find((entry) => entry.path === path && entry.remoteVersion === remoteVersion);
}

interface PullPlan {
  steps: ReplicaPullStep[];
  conflicts: ReplicaConflict[];
  incomingEvents: EventRow[];
  malformedRemote: MalformedEventRow[];
}

function planPull(context: Context, trees: Trees, local: LocalState, resolutions: readonly ReplicaResolution[]): PullPlan {
  const { base, remote } = trees;
  const steps: ReplicaPullStep[] = [];
  const conflicts: ReplicaConflict[] = [];
  const paths = new Set([...base.keys(), ...remote.keys(), ...local.entries.keys()]);
  for (const path of [...paths].sort(comparePaths)) {
    if (isEventPath(path) || local.locallyRefused.has(path)) continue;
    const scope = scopeForPath(path);
    if (scope === undefined || !context.active.includes(scope)) continue;
    const b = versionOf(base.get(path));
    const l = versionOf(local.entries.get(path));
    const r = versionOf(remote.get(path));
    if (l === r || r === b) continue;
    if (isKeyedWorkStateFile(path)) {
      steps.push({ path, scope, action: "merge-keys" });
    } else if (l === b) {
      steps.push({ path, scope, action: r === undefined ? "delete" : "write" });
    } else if (resolutionFor(resolutions, path, remote.get(path)) !== undefined) {
      steps.push({ path, scope, action: "kept-local" });
    } else {
      steps.push({ path, scope, action: "conflict" });
      conflicts.push({ path, scope, kind: "durable-file" });
    }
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

/** Creates missing parent directories, refusing any parent that is a symlink or not a directory, and a target that is not a regular file. */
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
  const absolute = homePath(somaHome, path);
  await writeFileAtomic(absolute, content);
  await chmod(absolute, mode === "100755" ? 0o755 : 0o644);
  return true;
}

/**
 * Makes the home file match a remote entry, or removes it when the remote has
 * none. Work-state files change only under the work registry's lock. Returns
 * false when a parent or the target is not a plain directory or file.
 */
async function applyRemoteEntry(context: Context, path: string, entry: TreeEntry | undefined): Promise<boolean> {
  const apply = async (): Promise<boolean> => {
    if (entry !== undefined) return writeHomeFile(context.somaHome, path, context.git.readBlob(entry.oid), entry.mode);
    if (!(await ensureSafeParents(context.somaHome, path))) return false;
    await rm(homePath(context.somaHome, path), { force: true });
    return true;
  };
  return scopeForPath(path) === "work-state" ? withWorkStateLock(context, apply) : apply();
}

async function readText(path: string): Promise<string | undefined> {
  try {
    return await readFile(path, "utf8");
  } catch (error) {
    if (isEnoent(error)) return undefined;
    throw error;
  }
}

/** Key-merges one work-state file against the local file as it is under the lock. */
async function mergeWorkStateFile(
  context: Context,
  path: string,
  base: TreeEntry | undefined,
  remote: TreeEntry | undefined,
  prefer: KeyedMergePreference | undefined,
): Promise<{ conflictingKeys: string[]; unsafe: boolean }> {
  const absolute = homePath(context.somaHome, path);
  return withWorkStateLock(context, async () => {
    const local = await readText(absolute);
    const result = mergeKeyedWorkState(path, {
      base: base === undefined ? undefined : context.git.readBlob(base.oid).toString("utf8"),
      local,
      remote: remote === undefined ? undefined : context.git.readBlob(remote.oid).toString("utf8"),
    }, prefer);
    if (result.merged === undefined) return { conflictingKeys: result.conflictingKeys, unsafe: false };
    if (result.merged === local) return { conflictingKeys: [], unsafe: false };
    const ok = await writeHomeFile(context.somaHome, path, Buffer.from(result.merged, "utf8"), "100644");
    return { conflictingKeys: [], unsafe: !ok };
  });
}

async function buildStatus(context: Context, local: LocalState, current: Trees): Promise<ReplicaStatus> {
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
    baseCommit: current.baseCommit ?? null,
    remoteCommit: current.remoteCommit ?? null,
    localChanges: changedPaths(current.base, local.entries, local.locallyRefused),
    pendingRemote: current.remoteCommit === undefined || current.remoteCommit === current.baseCommit ? [] : changedPaths(current.base, current.remote),
    refused: local.scan.refused,
    refusedRemote: current.refusedRemote,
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
  return config;
}

/** Offline: compares the home with the last exchanged tree and the last fetched remote. Writes nothing. */
export async function replicaStatus(options: ReplicaOptions = {}): Promise<ReplicaStatus> {
  const context = await openContext(options);
  return buildStatus(context, await readLocalState(context, true), trees(context));
}

/** Fetches, then reports what pull and push would do without applying either. */
export async function replicaPlan(options: ReplicaOptions = {}): Promise<ReplicaPlan> {
  const context = await openContext(options);
  return withReplicaLock(context, async () => {
    context.git.fetch(context.config.remote, context.config.branch, context.refs.remote);
    const local = await readLocalState(context, true);
    const current = trees(context);
    const status = await buildStatus(context, local, current);
    const report = await readConflictReport(context.somaHome);
    const upToDate = current.remoteCommit === undefined || current.remoteCommit === current.baseCommit;
    const pull = upToDate
      ? { steps: [], conflicts: [], incomingEvents: [], malformedRemote: [] }
      : planPull(context, current, local, report?.resolutions ?? []);
    return {
      ...status,
      conflicts: upToDate ? status.conflicts : pull.conflicts,
      pull: pull.steps,
      eventsToAppend: new Set(pull.incomingEvents.map((row) => row.id)).size,
      pushBlocked: pushBlocker(current.baseCommit, current.remoteCommit, status.conflicts),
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
  const remoteCommit = context.git.fetch(context.config.remote, context.config.branch, context.refs.remote);
  const baseCommit = context.git.resolveRef(context.refs.base);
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
  result.snapshotId = (await createSomaSnapshot({ somaHome: context.somaHome, name: "replicate-pull", trigger: "replicate" })).id;

  const local = await readLocalState(context, false);
  const current = trees(context, remoteCommit);
  result.refusedRemote = current.refusedRemote;
  const resolutions = previous?.resolutions ?? [];
  const plan = planPull(context, current, local, resolutions);
  const conflicts = [...plan.conflicts];

  for (const step of plan.steps) {
    if (step.action === "conflict") continue;
    if (step.action === "kept-local") {
      result.applied.push(step);
      continue;
    }
    const remoteEntry = current.remote.get(step.path);
    if (step.action === "merge-keys") {
      const prefer = resolutionFor(resolutions, step.path, remoteEntry) === undefined ? undefined : "local";
      const merged = await mergeWorkStateFile(context, step.path, current.base.get(step.path), remoteEntry, prefer);
      if (merged.unsafe) conflicts.push({ path: step.path, scope: step.scope, kind: "unsafe-write" });
      else if (merged.conflictingKeys.length > 0) conflicts.push({ path: step.path, scope: step.scope, kind: "work-state-keys", keys: merged.conflictingKeys });
      else result.applied.push(step);
      continue;
    }
    if (await applyRemoteEntry(context, step.path, remoteEntry)) result.applied.push(step);
    else conflicts.push({ path: step.path, scope: step.scope, kind: "unsafe-write" });
  }

  if (plan.incomingEvents.length > 0) {
    result.eventsAppended = await appendMissingEvents(createPaths(context.somaHome).events(), new Set(local.eventRows.keys()), plan.incomingEvents);
  }
  result.malformedEventsTotal = local.malformedTotal + plan.malformedRemote.length;
  result.conflicts = conflicts;

  await writeConflictReport(context.somaHome, {
    version: 1,
    generatedAt: new Date().toISOString(),
    replicaId: context.config.replicaId,
    remoteCommit,
    conflicts,
    // Resolutions last until the base advances past the version they override.
    resolutions: conflicts.length === 0 ? [] : resolutions.filter((entry) => resolutionFor([entry], entry.path, current.remote.get(entry.path)) !== undefined),
    malformedEvents: [...local.malformed, ...plan.malformedRemote].slice(0, MALFORMED_REPORT_LIMIT),
    malformedEventsTotal: result.malformedEventsTotal,
  });
  if (conflicts.length === 0) context.git.updateRef(context.refs.base, remoteCommit);
  return result;
}

export async function replicaPush(options: ReplicaOptions = {}): Promise<ReplicaPushResult> {
  const context = await openContext(options);
  return withReplicaLock(context, () => pushLocked(context));
}

async function pushLocked(context: Context): Promise<ReplicaPushResult> {
  const remoteCommit = context.git.fetch(context.config.remote, context.config.branch, context.refs.remote);
  const baseCommit = context.git.resolveRef(context.refs.base);
  const report = await readConflictReport(context.somaHome);
  const blocked = pushBlocker(baseCommit, remoteCommit, report?.conflicts ?? []);
  if (blocked !== null) throw new ReplicaRefusedError(`soma replicate push refused: ${blocked}.`);

  const snapshotId = (await createSomaSnapshot({ somaHome: context.somaHome, name: "replicate-push", trigger: "replicate" })).id;
  const local = await readLocalState(context, false);
  const parentTree = context.git.listTree(remoteCommit);
  const owned = admitTree(parentTree, context.active).admitted;
  const outgoing = new Map<string, TreeEntry>(local.entries);
  for (const entry of parentTree.values()) {
    // A path this replica does not replicate (another replica's opt-in or
    // private scope, a refused mode, a locally refused file) passes through.
    if (!outgoing.has(entry.path) && (!owned.has(entry.path) || local.locallyRefused.has(entry.path))) outgoing.set(entry.path, entry);
  }
  const changed = changedPaths(parentTree, outgoing);
  if (changed.length === 0) {
    return { somaHome: context.somaHome, commit: remoteCommit ?? null, snapshotId, changedPaths: [], upToDate: true };
  }
  const newBlobs = changed.flatMap((path) => {
    const entry = local.entries.get(path);
    return entry === undefined ? [] : [entry];
  });
  const stored = context.git.existingObjects(newBlobs.map((entry) => entry.oid));
  for (const entry of newBlobs) {
    if (!stored.has(entry.oid)) context.git.writeBlob(entry.content);
  }
  const tree = await context.git.writeTree([...outgoing.values()].sort((left, right) => comparePaths(left.path, right.path)));
  const message = [
    `soma replicate: push from replica ${context.config.replicaId}`,
    "",
    `replica-id: ${context.config.replicaId}`,
    `scopes: ${context.active.join(", ")}`,
    `created-at: ${new Date().toISOString()}`,
  ].join("\n");
  const commit = context.git.commitTree(tree, remoteCommit, message);
  context.git.push(context.config.remote, context.config.branch, commit);
  context.git.updateRef(context.refs.base, commit);
  context.git.updateRef(context.refs.remote, commit);
  return { somaHome: context.somaHome, commit, snapshotId, changedPaths: changed, upToDate: false };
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
 * Settles reported conflicts for one side, against the remote revision the
 * report was made from. `remote` takes that version (key-merged for
 * work-state files); `local` keeps this home's file and records the remote
 * version it overrides, so the next pull keeps local only while the remote
 * still holds that version.
 */
export async function replicaResolve(options: ReplicaResolveOptions): Promise<{ resolved: string[]; remaining: ReplicaConflict[] }> {
  const context = await openContext(options);
  return withReplicaLock(context, async () => {
    const report = await readConflictReport(context.somaHome);
    if (report === undefined || report.conflicts.length === 0) return { resolved: [], remaining: [] };
    if (report.remoteCommit === null) throw new Error(`${REPLICATION_CONFLICTS_FILE} names no remote revision: run 'soma replicate pull' again.`);
    const targets = options.all ? report.conflicts : report.conflicts.filter((conflict) => options.paths.includes(conflict.path));
    const unknown = options.all ? [] : options.paths.filter((path) => !report.conflicts.some((conflict) => conflict.path === path));
    if (unknown.length > 0) throw new Error(`Not a reported conflict: ${unknown.join(", ")}`);
    const reported = trees(context, report.remoteCommit);
    const resolutions = report.resolutions.filter((entry) => !targets.some((conflict) => conflict.path === entry.path));
    for (const conflict of targets) {
      const remoteEntry = reported.remote.get(conflict.path);
      if (options.keep === "local") {
        resolutions.push({ path: conflict.path, remoteVersion: versionOf(remoteEntry) ?? null });
        continue;
      }
      if (isKeyedWorkStateFile(conflict.path)) {
        const merged = await mergeWorkStateFile(context, conflict.path, reported.base.get(conflict.path), remoteEntry, "remote");
        if (merged.unsafe) throw new Error(`Refusing to write ${conflict.path}: a parent directory is a symlink or not a directory.`);
      } else if (!(await applyRemoteEntry(context, conflict.path, remoteEntry))) {
        throw new Error(`Refusing to write ${conflict.path}: a parent directory is a symlink or not a directory.`);
      }
    }
    const resolvedPaths = new Set(targets.map((conflict) => conflict.path));
    const remaining = report.conflicts.filter((conflict) => !resolvedPaths.has(conflict.path));
    await writeConflictReport(context.somaHome, { ...report, generatedAt: new Date().toISOString(), conflicts: remaining, resolutions });
    return { resolved: [...resolvedPaths].sort(comparePaths), remaining };
  });
}

/** A refusal the principal must act on: the CLI exits non-zero with this message. */
export class ReplicaRefusedError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "ReplicaRefusedError";
  }
}
