import { lstat, mkdir, readdir, readFile, rm, stat } from "node:fs/promises";
import { join, relative } from "node:path";
import { createPaths, isEnoent, pathExists } from "../core/index";
import { withDirectoryLock } from "../core/portable-directory-lock";
import { eventArchiveDir } from "../events/index";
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
  /** Scopes the base was exchanged with: a scope enabled since then has no shared history yet. */
  synced: Set<ReplicationScope>;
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
  await assertStateTreeIsLocal(somaHome);
  const git = new ReplicaGit(somaHome);
  const refs = replicaRefs(config.remote, config.branch);
  return {
    somaHome,
    config,
    git,
    format: git.objectFormat(),
    active: activeScopes(config),
    refs,
    synced: git.resolveRef(refs.base) === undefined ? new Set() : await readSyncedScopes(git, refs),
  };
}

/**
 * The event stream and the conflict report live under `memory/STATE`. A
 * symlink on that path, or in the event archive, would read another tree's
 * events into this replica and write the report outside this home, so
 * replication refuses to run until it is a plain directory again.
 */
async function assertStateTreeIsLocal(somaHome: string): Promise<void> {
  const events = createPaths(somaHome).events();
  const archive = eventArchiveDir(events);
  const directories = [join(somaHome, "memory"), join(somaHome, "memory", "STATE"), archive];
  const refuse = (path: string): never => {
    throw new ReplicaRefusedError(`${relative(somaHome, path)} is a symlink or not a plain directory or file: home replication reads and writes memory/STATE only inside this home.`);
  };
  /** True when the path is absent, a plain directory, or (with `fileAllowed`) a regular file. */
  const isLocal = async (path: string, fileAllowed: boolean): Promise<boolean> => {
    try {
      const info = await lstat(path);
      return info.isDirectory() || (fileAllowed && info.isFile());
    } catch (error) {
      if (isEnoent(error)) return true;
      throw error;
    }
  };
  for (const directory of directories) {
    if (!(await isLocal(directory, false))) refuse(directory);
  }
  const files = [events];
  if (await pathExists(archive)) files.push(...(await readdir(archive)).map((name) => join(archive, name)));
  for (const file of files) {
    if (!(await isLocal(file, true))) refuse(file);
  }
}

function replicatedScopesPath(git: ReplicaGit, refs: ReplicaRefs): string {
  return join(git.gitDir, "soma-replica", `${refs.key}.json`);
}

async function readSyncedScopes(git: ReplicaGit, refs: ReplicaRefs): Promise<Set<ReplicationScope>> {
  const raw = await readText(replicatedScopesPath(git, refs));
  if (raw === undefined) return new Set();
  const value = JSON.parse(raw) as { replicatedScopes?: unknown } | null;
  const scopes = Array.isArray(value?.replicatedScopes) ? value.replicatedScopes : [];
  return new Set(scopes.filter((scope): scope is ReplicationScope => typeof scope === "string" && (REPLICATION_SCOPES as readonly string[]).includes(scope)));
}

/** Records the scopes a base advance covered; a scope off at that moment must be pulled fresh before it is pushed. */
async function advanceBase(context: Context, commit: string): Promise<void> {
  await mkdir(join(context.git.gitDir, "soma-replica"), { recursive: true });
  await writeFileAtomic(replicatedScopesPath(context.git, context.refs), `${JSON.stringify({ replicatedScopes: context.active }, null, 2)}\n`);
  context.git.updateRef(context.refs.base, commit);
  context.synced = new Set(context.active);
}

function unsyncedScopes(context: Context): ReplicationScope[] {
  return context.active.filter((scope) => !context.synced.has(scope));
}

/** Nothing to pull: no remote branch, or the base is the remote and covers every active scope. */
function isPullUpToDate(context: Context, baseCommit: string | undefined, remoteCommit: string | undefined): boolean {
  return remoteCommit === undefined || (remoteCommit === baseCommit && unsyncedScopes(context).length === 0);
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

/** True when `path` or one of its ancestor directories is in `paths`. */
function isAtOrUnder(paths: ReadonlySet<string>, path: string): boolean {
  if (paths.has(path)) return true;
  const segments = path.split("/");
  for (let depth = 1; depth < segments.length; depth += 1) {
    if (paths.has(segments.slice(0, depth).join("/"))) return true;
  }
  return false;
}

/** True for a refused path and for anything beneath a refused directory, such as a symlinked `profile/`. */
function isLocallyRefused(local: LocalState, path: string): boolean {
  return isAtOrUnder(local.locallyRefused, path);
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

/**
 * The conflict report for the configured destination. A report made against
 * another remote or branch is stale: `stale` is true and its conflicts do not
 * apply here.
 */
async function readConflictReport(context: Context): Promise<{ report?: ReplicaConflictReport; stale: boolean }> {
  const raw = await readText(conflictsPath(context.somaHome));
  if (raw === undefined) return { stale: false };
  const value = JSON.parse(raw) as Partial<ReplicaConflictReport> | null;
  if (value?.version !== 1 || !Array.isArray(value.conflicts) || !Array.isArray(value.resolutions)) {
    throw new Error(`${REPLICATION_CONFLICTS_FILE} is not a version 1 conflict report.`);
  }
  if (value.destination !== context.refs.key) return { stale: true };
  return { report: value as ReplicaConflictReport, stale: false };
}

async function writeConflictReport(context: Context, report: Omit<ReplicaConflictReport, "version" | "destination" | "replicaId" | "generatedAt">): Promise<void> {
  await mkdir(join(context.somaHome, "memory", "STATE"), { recursive: true });
  const full: ReplicaConflictReport = {
    version: 1,
    generatedAt: new Date().toISOString(),
    replicaId: context.config.replicaId,
    destination: context.refs.key,
    ...report,
  };
  await writeFileAtomic(conflictsPath(context.somaHome), `${JSON.stringify(full, null, 2)}\n`);
}

function resolutionFor(resolutions: readonly ReplicaResolution[], path: string, remote: TreeEntry | undefined): ReplicaResolution | undefined {
  const remoteVersion = versionOf(remote) ?? null;
  return resolutions.find((entry) => entry.path === path && entry.remoteVersion === remoteVersion);
}

interface PullPlan {
  steps: ReplicaPullStep[];
  conflicts: ReplicaConflict[];
  incomingEvents: EventRow[];
  /** A capped sample of malformed remote rows; `malformedRemoteTotal` counts them all. */
  malformedRemote: MalformedEventRow[];
  malformedRemoteTotal: number;
}

/**
 * The base as it applies to a path: a scope enabled after the last base
 * advance has no shared history, so its paths compare against nothing and a
 * difference between the sides is a conflict, not a deletion.
 */
function baseFor(context: Context, base: ReadonlyMap<string, TreeEntry>, path: string, scope: ReplicationScope): TreeEntry | undefined {
  return context.synced.has(scope) ? base.get(path) : undefined;
}

function planPull(context: Context, trees: Trees, local: LocalState, resolutions: readonly ReplicaResolution[]): PullPlan {
  const { base, remote } = trees;
  const steps: ReplicaPullStep[] = [];
  const conflicts: ReplicaConflict[] = [];
  // A path the remote holds in a form this home refuses (a symlink, a
  // submodule), and every path beneath it, is reported as refused; reading
  // it as absent would delete the local files.
  const refusedRemote = new Set(trees.refusedRemote.map((entry) => entry.path));
  const paths = new Set([...base.keys(), ...remote.keys(), ...local.entries.keys()]);
  for (const path of [...paths].sort(comparePaths)) {
    const scope = scopeForPath(path);
    if (scope === undefined || scope === "state-events" || !context.active.includes(scope) || isAtOrUnder(refusedRemote, path)) continue;
    const b = versionOf(baseFor(context, base, path, scope));
    const r = versionOf(remote.get(path));
    if (isLocallyRefused(local, path)) {
      // A remote change this home cannot apply must not pass silently: the
      // base would advance past it and a later push would undo it.
      if (r === b) continue;
      if (resolutionFor(resolutions, path, remote.get(path)) !== undefined) {
        steps.push({ path, scope, action: "kept-local" });
      } else {
        steps.push({ path, scope, action: "conflict" });
        conflicts.push({ path, scope, kind: "refused-local" });
      }
      continue;
    }
    const l = versionOf(local.entries.get(path));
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
  let malformedRemoteTotal = 0;
  if (context.active.includes("state-events")) {
    const changedMonths = [...remote.values()].filter((entry) =>
      scopeForPath(entry.path) === "state-events" && baseFor(context, base, entry.path, "state-events")?.oid !== entry.oid);
    const blobs = context.git.readBlobs(changedMonths.map((entry) => entry.oid));
    for (const entry of changedMonths) {
      const parsed = parseReplicaEvents(`remote:${entry.path}`, (blobs.get(entry.oid) ?? Buffer.alloc(0)).toString("utf8"));
      // One push per row, not a spread: a month can hold more rows than a call takes arguments.
      for (const row of parsed.rows) {
        if (!local.eventRows.has(row.id)) incomingEvents.push(row);
      }
      malformedRemoteTotal += parsed.malformed.length;
      for (const row of parsed.malformed) {
        if (malformedRemote.length >= MALFORMED_REPORT_LIMIT) break;
        malformedRemote.push(row);
      }
    }
  }
  return { steps, conflicts, incomingEvents, malformedRemote, malformedRemoteTotal };
}

/**
 * The keyed merges a pull would run, evaluated without writing: plan must
 * name the session keys both sides changed, as the pull that follows will.
 */
async function previewKeyConflicts(context: Context, trees: Trees, steps: readonly ReplicaPullStep[], resolutions: readonly ReplicaResolution[]): Promise<ReplicaConflict[]> {
  const conflicts: ReplicaConflict[] = [];
  for (const step of steps) {
    if (step.action !== "merge-keys") continue;
    const base = baseFor(context, trees.base, step.path, step.scope);
    const remote = trees.remote.get(step.path);
    const prefer = resolutionFor(resolutions, step.path, remote) === undefined ? undefined : "local";
    const result = evaluateKeyMerge(context, step.path, base, remote, await readText(homePath(context.somaHome, step.path)), prefer);
    if (result.conflictingKeys.length > 0) conflicts.push({ path: step.path, scope: step.scope, kind: "work-state-keys", keys: result.conflictingKeys });
  }
  return conflicts;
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

/**
 * Permission bits for a replicated file: an existing file keeps its own bits
 * and only gains or loses execute where it can read; a new file is owner-only.
 */
function permissionsFor(existing: number | undefined, mode: string): number {
  const current = existing ?? 0o600;
  return mode === "100755" ? current | ((current & 0o444) >> 2) : current & ~0o111;
}

async function writeHomeFile(somaHome: string, path: string, content: Uint8Array, mode: string): Promise<boolean> {
  if (!(await ensureSafeParents(somaHome, path))) return false;
  const absolute = homePath(somaHome, path);
  const existing = await stat(absolute).then(
    (info) => info.mode & 0o777,
    (error: unknown) => {
      if (isEnoent(error)) return undefined;
      throw error;
    },
  );
  await writeFileAtomic(absolute, content, permissionsFor(existing, mode));
  return true;
}

/**
 * Makes the home file match a remote entry, or removes it when the remote has
 * none. Work-state files change only under the work registry's lock. Returns
 * false when a parent or the target is not a plain directory or file.
 */
async function applyRemoteEntry(context: Context, path: string, entry: TreeEntry | undefined, blob?: Buffer): Promise<boolean> {
  const apply = async (): Promise<boolean> => {
    if (entry !== undefined) return writeHomeFile(context.somaHome, path, blob ?? context.git.readBlob(entry.oid), entry.mode);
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

/** The one keyed-merge evaluation plan and pull share; the caller supplies the local text it read. */
function evaluateKeyMerge(
  context: Context,
  path: string,
  base: TreeEntry | undefined,
  remote: TreeEntry | undefined,
  local: string | undefined,
  prefer: KeyedMergePreference | undefined,
): ReturnType<typeof mergeKeyedWorkState> {
  return mergeKeyedWorkState(path, {
    base: base === undefined ? undefined : context.git.readBlob(base.oid).toString("utf8"),
    local,
    remote: remote === undefined ? undefined : context.git.readBlob(remote.oid).toString("utf8"),
  }, prefer);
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
    const result = evaluateKeyMerge(context, path, base, remote, local, prefer);
    if (result.merged === undefined) return { conflictingKeys: result.conflictingKeys, unsafe: false };
    if (result.merged === local) return { conflictingKeys: [], unsafe: false };
    const ok = await writeHomeFile(context.somaHome, path, Buffer.from(result.merged, "utf8"), "100644");
    return { conflictingKeys: [], unsafe: !ok };
  });
}

async function buildStatus(context: Context, local: LocalState, current: Trees): Promise<ReplicaStatus> {
  const { report } = await readConflictReport(context);
  const refusedRemote = new Set(current.refusedRemote.map((entry) => entry.path));
  const refused = [...local.entries.keys(), ...current.base.keys()].filter((path) => isLocallyRefused(local, path) || isAtOrUnder(refusedRemote, path));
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
    localChanges: changedPaths(current.base, local.entries, new Set(refused)),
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
    const { report } = await readConflictReport(context);
    const upToDate = isPullUpToDate(context, current.baseCommit, current.remoteCommit);
    const resolutions = report?.resolutions ?? [];
    const pull: PullPlan = upToDate
      ? { steps: [], conflicts: [], incomingEvents: [], malformedRemote: [], malformedRemoteTotal: 0 }
      : planPull(context, current, local, resolutions);
    const keyConflicts = upToDate ? [] : await previewKeyConflicts(context, current, pull.steps, resolutions);
    return {
      ...status,
      conflicts: upToDate ? status.conflicts : [...pull.conflicts, ...keyConflicts].sort((left, right) => comparePaths(left.path, right.path)),
      pull: pull.steps,
      eventsToAppend: new Set(pull.incomingEvents.map((row) => row.id)).size,
      pushBlocked: pushBlocker(context, current.baseCommit, current.remoteCommit, status.conflicts),
    };
  });
}

function pushBlocker(context: Context, baseCommit: string | undefined, remoteCommit: string | undefined, conflicts: readonly ReplicaConflict[]): string | null {
  if (remoteCommit !== undefined && remoteCommit !== baseCommit) {
    return "the remote has changes this home has not pulled: run 'soma replicate pull' first";
  }
  const unsynced = unsyncedScopes(context);
  if (remoteCommit !== undefined && unsynced.length > 0) {
    return `scope(s) ${unsynced.join(", ")} were enabled since the last exchange: run 'soma replicate pull' first`;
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
  const { report: previous } = await readConflictReport(context);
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
  if (remoteCommit === undefined || isPullUpToDate(context, baseCommit, remoteCommit)) {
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
  const incoming = context.git.readBlobs(plan.steps.flatMap((step) => {
    const entry = step.action === "write" ? current.remote.get(step.path) : undefined;
    return entry === undefined ? [] : [entry.oid];
  }));

  for (const step of plan.steps) {
    if (step.action === "conflict") continue;
    if (step.action === "kept-local") {
      result.applied.push(step);
      continue;
    }
    const remoteEntry = current.remote.get(step.path);
    if (step.action === "merge-keys") {
      const prefer = resolutionFor(resolutions, step.path, remoteEntry) === undefined ? undefined : "local";
      const merged = await mergeWorkStateFile(context, step.path, baseFor(context, current.base, step.path, step.scope), remoteEntry, prefer);
      if (merged.unsafe) conflicts.push({ path: step.path, scope: step.scope, kind: "unsafe-write" });
      else if (merged.conflictingKeys.length > 0) conflicts.push({ path: step.path, scope: step.scope, kind: "work-state-keys", keys: merged.conflictingKeys });
      else result.applied.push(step);
      continue;
    }
    const blob = remoteEntry === undefined ? undefined : incoming.get(remoteEntry.oid);
    if (await applyRemoteEntry(context, step.path, remoteEntry, blob)) result.applied.push(step);
    else conflicts.push({ path: step.path, scope: step.scope, kind: "unsafe-write" });
  }

  if (plan.incomingEvents.length > 0) {
    result.eventsAppended = await appendMissingEvents(createPaths(context.somaHome).events(), new Set(local.eventRows.keys()), plan.incomingEvents);
  }
  result.malformedEventsTotal = local.malformedTotal + plan.malformedRemoteTotal;
  result.conflicts = conflicts;

  await writeConflictReport(context, {
    remoteCommit,
    conflicts,
    // Resolutions last until the base advances past the version they override.
    resolutions: conflicts.length === 0 ? [] : resolutions.filter((entry) => resolutionFor([entry], entry.path, current.remote.get(entry.path)) !== undefined),
    malformedEvents: [...local.malformed, ...plan.malformedRemote].slice(0, MALFORMED_REPORT_LIMIT),
    malformedEventsTotal: result.malformedEventsTotal,
  });
  if (conflicts.length === 0) await advanceBase(context, remoteCommit);
  return result;
}

export async function replicaPush(options: ReplicaOptions = {}): Promise<ReplicaPushResult> {
  const context = await openContext(options);
  return withReplicaLock(context, () => pushLocked(context));
}

async function pushLocked(context: Context): Promise<ReplicaPushResult> {
  const remoteCommit = context.git.fetch(context.config.remote, context.config.branch, context.refs.remote);
  const baseCommit = context.git.resolveRef(context.refs.base);
  const { report } = await readConflictReport(context);
  const blocked = pushBlocker(context, baseCommit, remoteCommit, report?.conflicts ?? []);
  if (blocked !== null) throw new ReplicaRefusedError(`soma replicate push refused: ${blocked}.`);
  // An allow rule binds a private scope to the configured remote; a git URL
  // rewrite would send the push somewhere the rule never named.
  const privateActive = context.active.filter((scope) => (REPLICATION_PRIVATE_SCOPES as readonly ReplicationScope[]).includes(scope));
  const rewrites = privateActive.length === 0 ? 0 : context.git.urlRewriteCount(context.config.remote);
  if (rewrites > 0) {
    throw new ReplicaRefusedError(
      `soma replicate push refused: ${rewrites} git url.<base>.insteadOf/pushInsteadOf rule(s) rewrite the replication remote, and private scope(s) ${privateActive.join(", ")} replicate only to the remote their allow rule names. Remove the rewrite or the private scope.`,
    );
  }

  const snapshotId = (await createSomaSnapshot({ somaHome: context.somaHome, name: "replicate-push", trigger: "replicate" })).id;
  const local = await readLocalState(context, false);
  const parentTree = context.git.listTree(remoteCommit);
  const owned = admitTree(parentTree, context.active).admitted;
  keepPublishedEvents(context, local, owned);
  // A path this replica does not replicate (another replica's opt-in or
  // private scope, a refused mode) passes through, even over local files at
  // or beneath it; so does a file at or under a locally refused path.
  const passThrough = new Set([...parentTree.keys()].filter((path) => !owned.has(path)));
  const outgoing = new Map<string, TreeEntry>([...local.entries].filter(([path]) => !isAtOrUnder(passThrough, path)));
  for (const entry of parentTree.values()) {
    if (passThrough.has(entry.path) || (isLocallyRefused(local, entry.path) && !outgoing.has(entry.path))) outgoing.set(entry.path, entry);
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
  context.git.updateRef(context.refs.remote, commit);
  await advanceBase(context, commit);
  return { somaHome: context.somaHome, commit, snapshotId, changedPaths: changed, upToDate: false };
}

/**
 * The event stream is an append-only union: a push never drops an event the
 * remote already holds. When this home's log lost or truncated events since
 * the last exchange, the remote's rows join the local ones before the month
 * files are rebuilt. The local log itself is not changed here.
 */
function keepPublishedEvents(context: Context, local: LocalState, owned: ReadonlyMap<string, TreeEntry>): void {
  if (!context.active.includes("state-events")) return;
  // A month whose local file is the published blob holds no event the local log lacks.
  const months = [...owned.values()].filter((entry) => scopeForPath(entry.path) === "state-events" && local.entries.get(entry.path)?.oid !== entry.oid);
  if (months.length === 0) return;
  const blobs = context.git.readBlobs(months.map((entry) => entry.oid));
  let union: Map<string, EventRow> | undefined;
  for (const entry of months) {
    for (const row of parseReplicaEvents(`remote:${entry.path}`, (blobs.get(entry.oid) ?? Buffer.alloc(0)).toString("utf8")).rows) {
      if ((union ?? local.eventRows).has(row.id)) continue;
      union ??= new Map(local.eventRows);
      union.set(row.id, row);
    }
  }
  if (union === undefined) return;
  for (const [path, entry] of local.entries) {
    if (entry.scope === "state-events") local.entries.delete(path);
  }
  for (const [path, text] of eventReplicaFiles(union.values())) {
    const content = Buffer.from(text, "utf8");
    local.entries.set(path, { path, scope: "state-events", mode: "100644", oid: blobOid(content, context.format), content });
  }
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
    const { report, stale } = await readConflictReport(context);
    if (stale) throw new ReplicaRefusedError(`${REPLICATION_CONFLICTS_FILE} was made for another remote or branch: run 'soma replicate pull' first.`);
    if (report === undefined || report.conflicts.length === 0) return { resolved: [], remaining: [] };
    if (report.remoteCommit === null) throw new Error(`${REPLICATION_CONFLICTS_FILE} names no remote revision: run 'soma replicate pull' again.`);
    const targets = options.all ? report.conflicts : report.conflicts.filter((conflict) => options.paths.includes(conflict.path));
    const unknown = options.all ? [] : options.paths.filter((path) => !report.conflicts.some((conflict) => conflict.path === path));
    if (unknown.length > 0) throw new Error(`Not a reported conflict: ${unknown.join(", ")}`);
    const reported = trees(context, report.remoteCommit);
    const refusedRemote = new Set(reported.refusedRemote.map((entry) => entry.path));
    for (const conflict of targets) {
      const scope = scopeForPath(conflict.path);
      if (scope === undefined || !context.active.includes(scope) || refusalFor(conflict.path) !== undefined || refusedRemote.has(conflict.path)) {
        throw new ReplicaRefusedError(`${conflict.path} is no longer replicated by this home: run 'soma replicate pull' to refresh the report.`);
      }
    }
    const resolutions = report.resolutions.filter((entry) => !targets.some((conflict) => conflict.path === entry.path));
    // One batched read for every remote blob a plain file takes; keyed merges read their own.
    const blobs = options.keep === "local" ? new Map<string, Buffer>() : context.git.readBlobs(targets.flatMap((conflict) => {
      const entry = isKeyedWorkStateFile(conflict.path) ? undefined : reported.remote.get(conflict.path);
      return entry === undefined ? [] : [entry.oid];
    }));
    for (const conflict of targets) {
      const remoteEntry = reported.remote.get(conflict.path);
      if (options.keep === "local") {
        resolutions.push({ path: conflict.path, remoteVersion: versionOf(remoteEntry) ?? null });
        continue;
      }
      if (isKeyedWorkStateFile(conflict.path)) {
        const merged = await mergeWorkStateFile(context, conflict.path, baseFor(context, reported.base, conflict.path, "work-state"), remoteEntry, "remote");
        if (merged.unsafe) throw new Error(`Refusing to write ${conflict.path}: a parent directory is a symlink or not a directory.`);
      } else if (!(await applyRemoteEntry(context, conflict.path, remoteEntry, remoteEntry === undefined ? undefined : blobs.get(remoteEntry.oid)))) {
        throw new Error(`Refusing to write ${conflict.path}: a parent directory is a symlink or not a directory.`);
      }
    }
    const resolvedPaths = new Set(targets.map((conflict) => conflict.path));
    const remaining = report.conflicts.filter((conflict) => !resolvedPaths.has(conflict.path));
    await writeConflictReport(context, {
      remoteCommit: report.remoteCommit,
      conflicts: remaining,
      resolutions,
      malformedEvents: report.malformedEvents,
      malformedEventsTotal: report.malformedEventsTotal,
    });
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
