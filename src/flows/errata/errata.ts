import { constants } from "node:fs";
import { mkdir, mkdtemp, open, readFile, readdir, rename, rm, writeFile, type FileHandle } from "node:fs/promises";
import { tmpdir } from "node:os";
import { createHash, randomUUID } from "node:crypto";
import { basename, dirname, join, normalize, relative, isAbsolute, resolve } from "node:path";
import { listAlgorithmRuns } from "../../algorithm/algorithm-store";
import { redactSomaFeedbackText } from "../lifecycle/feedback";
import type { SomaMemoryEvent } from "../../events/index";
import type {
  ErrataAnswerKind, ErrataCloseVerification, ErrataCluster, ErrataClusterEvent, ErrataClusterKey, ErrataEvalLink, ErrataEvent, ErrataInput,
  ErrataPassedBy, ErrataRecord,
} from "./types";
import type { AlgorithmRun } from "../../algorithm/types";
import { parseTelemetryEventLine, somaMemoryEventsPath, streamEventLines } from "../../events/index";
import { hashJudgmentInput, isEnoent, readJudgments, recordJudgment, type JudgmentRecord } from "../../core/index";
import { loadSomaConfig } from "../../home/index";
import { GITHUB_DOTCOM, parseRemoteUrl } from "../../graph/work-graph-ref";
import { parseProposal, proposalFrontMatterSchema } from "../../graph/proposal-file";
import { runCommand, type CommandOutcome, type CommandRequest } from "../../graph/work-graph-probes";
import { type ProposalKind } from "../../core/index";
import { serializeMemoryNote, toNoteIdSlug } from "../../memory/memory-note";
import type { SomaMemoryNote } from "../../memory/types";
import {
  classifyErrataMemoryRuleWithClaude, classifyErrataProposalWithClaude, classifyErrataThemeWithClaude, classifyErrataWithClaude,
  validateErrataMemoryRule, validateErrataProposal, validateErrataTheme, validateErrataVerdict,
  type ErrataMemoryRuleInput, type ErrataMemoryRuleVerdict, type ErrataProposalInput, type ErrataProposalVerdict, type ErrataThemeInput, type ErrataThemeVerdict, type ErrataTriageVerdict,
} from "./errata-classifier";
import { publishRunFinished, type RunFinishedInput, type RunFinishedResult, type RunLedgerDeps } from "../goals/run-ledger";
import { localDate } from "../goals/workdays";

function stringField(data: Record<string, unknown>, key: string, allowEmpty = false): string {
  const value = data[key];
  if (typeof value !== "string" || (!allowEmpty && value.trim() === "")) throw new Error(`Invalid Errata ${key}.`);
  return value;
}

function timestampField(data: Record<string, unknown>, key: string): string {
  const value = stringField(data, key);
  if (!/^\d{4}-\d{2}-\d{2}T/.test(value) || !Number.isFinite(Date.parse(value))) throw new Error(`Invalid Errata ${key}.`);
  return value;
}

function idField(data: Record<string, unknown>): string {
  const id = stringField(data, "id");
  if (!/^E[1-9]\d*$/.test(id) || !Number.isSafeInteger(Number(id.slice(1)))) throw new Error("Invalid Errata id.");
  return id;
}

function parsePassedBy(raw: unknown): ErrataPassedBy {
  const pass = object(raw);
  if (pass.kind === "algorithm-verify") return { kind: pass.kind, runId: stringField(pass, "runId"), criterionId: stringField(pass, "criterionId") };
  if (pass.kind === "close-receipt") return { kind: pass.kind, repo: stringField(pass, "repo"), nodeId: stringField(pass, "nodeId"), receiptCommentId: stringField(pass, "receiptCommentId") };
  throw new Error("Invalid Errata passedBy.");
}

function absolutePathField(data: Record<string, unknown>, key: string): string {
  const value = stringField(data, key);
  if (!isAbsolute(value)) throw new Error(`Invalid Errata ${key}.`);
  return value;
}

function exitCodeField(data: Record<string, unknown>, key: string): number {
  const value = data[key];
  if (typeof value !== "number" || !Number.isSafeInteger(value)) throw new Error(`Invalid Errata ${key}.`);
  return value;
}

function parseVerification(raw: unknown): ErrataCloseVerification {
  const data = object(raw);
  const digest = stringField(data, "digest");
  if (!/^[a-f0-9]{64}$/u.test(digest)) throw new Error("Invalid Errata verification digest.");
  return { digest, rejectedExitCode: exitCodeField(data, "rejectedExitCode"), fixedExitCode: exitCodeField(data, "fixedExitCode") };
}

function parseClusterKey(raw: unknown): ErrataClusterKey {
  const key = object(raw);
  if (key.kind === "check") return { kind: key.kind, passedBy: parsePassedBy(key.passedBy) };
  if (key.kind === "artifact") return { kind: key.kind, path: stringField(key, "path") };
  if (key.kind === "theme") return { kind: key.kind, label: stringField(key, "label") };
  throw new Error("Invalid Errata cluster key.");
}

function clusterIdField(data: Record<string, unknown>): string {
  const id = stringField(data, "clusterId");
  if (!/^EC[1-9]\d*$/.test(id) || !Number.isSafeInteger(Number(id.slice(2)))) throw new Error("Invalid Errata cluster id.");
  return id;
}

function parseInput(raw: unknown): ErrataInput {
  const data = object(raw);
  const passedBy = data.passedBy === null ? null : parsePassedBy(data.passedBy);
  if (!Array.isArray(data.artifacts)) throw new Error("Invalid Errata artifacts.");
  const artifacts = (data.artifacts as unknown[]).map((path) => {
    if (typeof path !== "string" || !path.trim()) throw new Error("Invalid Errata artifact path.");
    return path;
  });
  return {
    sessionId: stringField(data, "sessionId"), rejectedTurnUuid: stringField(data, "rejectedTurnUuid"),
    rejectedAt: timestampField(data, "rejectedAt"), complaintAt: timestampField(data, "complaintAt"),
    complaint: stringField(data, "complaint", true), artifacts, passedBy,
  };
}

function isAnswerKind(kind: unknown): kind is ErrataAnswerKind {
  return kind === "expired" || kind === "dismissed" || kind === "resolved";
}

function isAnswerEvent(event: ErrataEvent): event is Extract<ErrataClusterEvent, { kind: ErrataAnswerKind }> {
  return isAnswerKind(event.kind);
}

function isClusterEventKind(kind: unknown): kind is ErrataClusterEvent["kind"] {
  return kind === "proposed" || kind === "memory-proposed" || kind === "unroutable" || kind === "node-closed" || isAnswerKind(kind);
}

function isClusterEvent(event: ErrataEvent): event is ErrataClusterEvent {
  return isClusterEventKind(event.kind);
}

/** The ref's own alphabet, one path segment: what `soma graph file-proposal` can resolve. */
function proposalRefField(data: Record<string, unknown>): string {
  const ref = stringField(data, "ref");
  if (!/^[A-Za-z0-9][A-Za-z0-9._-]*$/u.test(ref)) throw new Error("Invalid Errata proposal ref.");
  return ref;
}

/**
 * A cluster event after clustering: the `proposed`, `memory-proposed` and `unroutable` mints
 * triage appends (node #852, node #1283), and the answers the answer reader appends from Vigil's resolution record.
 * A record this function cannot read fails the ledger read rather than going unnoticed.
 */
function parseClusterEvent(data: Record<string, unknown>): ErrataClusterEvent | undefined {
  const kind = data.kind;
  if (!isClusterEventKind(kind)) return undefined;
  const clusterId = clusterIdField(data);
  const at = timestampField(data, "at");
  if (kind === "unroutable") {
    let repo: string | null = null;
    if (data.repo !== null) {
      const parsed = proposalFrontMatterSchema.shape.landing.safeParse(data.repo);
      if (!parsed.success) throw new Error("Invalid Errata unroutable repo.");
      repo = parsed.data;
    }
    return { kind, clusterId, repo, at };
  }
  const ref = proposalRefField(data);
  if (isAnswerKind(kind) || kind === "node-closed") {
    const nodeRef = data.nodeRef;
    if (nodeRef !== undefined && typeof nodeRef !== "string") throw new Error(`Invalid Errata ${kind} nodeRef.`);
    return { kind, clusterId, ref, ...(typeof nodeRef === "string" ? { nodeRef } : {}), at };
  }
  const generation = data.generation;
  if (typeof generation !== "number" || !Number.isSafeInteger(generation) || generation < 1) throw new Error("Invalid Errata proposal generation.");
  if (kind === "memory-proposed") {
    const payloadHash = stringField(data, "payloadHash");
    if (!/^[a-f0-9]{64}$/u.test(payloadHash)) throw new Error("Invalid Errata memory proposal payload hash.");
    return { kind, clusterId, ref, generation, payloadHash, at };
  }
  const landing = proposalFrontMatterSchema.shape.landing.parse(data.landing);
  const proposalKind = proposalFrontMatterSchema.shape.proposal_kind.safeParse(data.proposalKind);
  if (!proposalKind.success) {
    throw new Error("Invalid Errata proposal kind.");
  }
  return { kind: "proposed", clusterId, ref, generation, landing, proposalKind: proposalKind.data, at };
}

function parseEvent(raw: unknown): ErrataEvent {
  const data = object(raw);
  if (data.kind === "dropped") return { kind: data.kind, id: idField(data), at: timestampField(data, "at") };
  if (data.kind === "clustered") {
    return { kind: data.kind, id: idField(data), clusterId: clusterIdField(data), key: parseClusterKey(data.key), at: timestampField(data, "at") };
  }
  if (data.kind === "eval-linked") {
    return {
      kind: data.kind, id: idField(data), linkId: stringField(data, "linkId"), check: stringField(data, "check"), cwd: absolutePathField(data, "cwd"),
      rejectedFixture: absolutePathField(data, "rejectedFixture"), fixedFixture: absolutePathField(data, "fixedFixture"), at: timestampField(data, "at"),
    };
  }
  if (data.kind === "closed") {
    const at = timestampField(data, "at");
    if (data.verification === undefined) return { kind: data.kind, id: idField(data), at };
    return { kind: data.kind, id: idField(data), at, verification: parseVerification(data.verification) };
  }
  const cluster = parseClusterEvent(data);
  if (cluster !== undefined) return cluster;
  if (data.kind !== "created") throw new Error("Invalid Errata event kind.");
  const record = object(data.record);
  if (record.status !== "active") throw new Error("Errata creation must be active.");
  return { kind: data.kind, record: { ...parseInput(record), id: idField(record), status: record.status, createdAt: timestampField(record, "createdAt") } };
}

/** Private append-only state, never a public run-ledger envelope. */
export function errataLedgerPath(somaHome: string): string {
  return join(somaHome, "memory", "STATE", "errata", "ledger.jsonl");
}

async function withLedgerLock<T>(somaHome: string, action: () => Promise<T>, name = ".lock"): Promise<T> {
  const dir = join(somaHome, "memory", "STATE", "errata");
  await mkdir(dir, { recursive: true, mode: 0o700 });
  const lock = join(dir, name);
  const deadline = Date.now() + 10_000;
  for (;;) {
    try { await mkdir(lock, { mode: 0o700 }); break; }
    catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "EEXIST") throw error;
      // Never steal a lock: even a paused writer must retain its allocation.
      if (Date.now() >= deadline) throw new Error(`Errata ledger is locked: ${lock}`, { cause: error });
      await new Promise((resolve) => setTimeout(resolve, 20));
    }
  }
  try { return await action(); }
  finally { await rm(lock, { recursive: true }); }
}

async function readEvents(somaHome: string): Promise<ErrataEvent[]> {
  let text: string;
  try { text = await readFile(errataLedgerPath(somaHome), "utf8"); }
  catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return [];
    throw error;
  }
  // Refuse a corrupt/torn ledger instead of risking reuse of an allocated id.
  if (text !== "" && !text.endsWith("\n")) throw new Error("Incomplete Errata ledger event.");
  return text.split("\n").filter(Boolean).map((line) => parseEvent(JSON.parse(line)));
}

interface FoldedCluster { id: string; key: ErrataClusterKey; memberIds: string[]; createdAt: string }
interface FoldedLedger { records: ErrataRecord[]; clusters: FoldedCluster[] }

/** ISC-9: the linked check fails on the rejected fixture and passes on the fixed one. */
const catchesTheMiss = (rejectedExitCode: number): boolean => rejectedExitCode !== 0;
const passesTheFix = (fixedExitCode: number): boolean => fixedExitCode === 0;

function foldLedger(events: readonly ErrataEvent[]): FoldedLedger {
  const records = new Map<string, ErrataRecord>();
  const clusters = new Map<string, FoldedCluster>();
  for (const event of events) {
    if (event.kind === "created") {
      if (records.has(event.record.id)) throw new Error(`Duplicate Errata id: ${event.record.id}`);
      records.set(event.record.id, event.record);
      continue;
    }
    // A mint or an answer speaks about its cluster and turns no Errata record.
    if (isClusterEvent(event)) continue;
    const record = records.get(event.id);
    if (!record) throw new Error(`Unknown Errata id in ledger: ${event.id}`);
    if (event.kind === "dropped") { records.set(event.id, { ...record, status: "dropped" }); continue; }
    if (event.kind === "eval-linked") {
      if (record.status !== "active") throw new Error(`Invalid Errata eval link in ledger: ${event.id} is ${record.status}`);
      const { check, cwd, rejectedFixture, fixedFixture, at, linkId } = event;
      records.set(event.id, { ...record, evalLink: { check, cwd, rejectedFixture, fixedFixture, linkedAt: at, linkId } });
      continue;
    }
    if (event.kind === "closed") {
      // Replay checks the closure's shape against the gate, not its authenticity: a hand-forged passing
      // verification replays. Accepted residual (D3): whoever can write this 0700 ledger can write anything.
      const gated = record.evalLink !== undefined || isRejectedAfterPassing(record);
      const proven = event.verification !== undefined && catchesTheMiss(event.verification.rejectedExitCode) && passesTheFix(event.verification.fixedExitCode);
      if (record.status !== "active" || (gated ? !(record.evalLink !== undefined && proven) : event.verification !== undefined)) {
        throw new Error(`Invalid Errata closure in ledger: ${event.id}`);
      }
      records.set(event.id, { ...record, status: "closed", closedAt: event.at, ...(event.verification === undefined ? {} : { verification: event.verification }) });
      continue;
    }
    if (record.clusterId !== undefined) throw new Error(`Errata already clustered: ${event.id}`);
    records.set(event.id, { ...record, clusterId: event.clusterId });
    const cluster = clusters.get(event.clusterId) ?? { id: event.clusterId, key: event.key, memberIds: [], createdAt: event.at };
    cluster.memberIds.push(event.id);
    clusters.set(event.clusterId, cluster);
  }
  return { records: [...records.values()], clusters: [...clusters.values()] };
}

function foldEvents(events: readonly ErrataEvent[]): ErrataRecord[] {
  return foldLedger(events).records;
}

/** Zurich calendar day as a day count, so "within 30 days" is counted in the principal's dates. */
function zurichDay(iso: string): number {
  return Date.parse(`${localDate("Europe/Zurich", new Date(iso))}T00:00:00Z`) / 86_400_000;
}

export const ERRATA_CLUSTER_WINDOW_DAYS = 30;

/** soma#785 Q16: ripe on one rejected pass, or on two or more Errata within 30 days. Dropped members never count. */
function isRipe(members: readonly ErrataRecord[]): boolean {
  if (members.some((record) => record.passedBy !== null)) return true;
  const days = members.map((record) => zurichDay(record.complaintAt)).sort((a, b) => a - b);
  return days.some((day, index) => index > 0 && day - days[index - 1] <= ERRATA_CLUSTER_WINDOW_DAYS);
}

/** Clusters with at least one active member; a cluster whose members were all dropped is not reported. */
function activeClusters(ledger: FoldedLedger): ErrataCluster[] {
  const records = new Map(ledger.records.map((record) => [record.id, record]));
  return ledger.clusters.flatMap((cluster) => {
    const members = cluster.memberIds.map((id) => records.get(id)).filter((record): record is ErrataRecord => record?.status === "active");
    if (members.length === 0) return [];
    return [{ id: cluster.id, key: cluster.key, errataIds: members.map((record) => record.id), status: isRipe(members) ? "ripe" : "open", createdAt: cluster.createdAt }];
  });
}

export async function readErrataClusters(somaHome: string): Promise<ErrataCluster[]> {
  return withLedgerLock(somaHome, async () => activeClusters(foldLedger(await readEvents(somaHome))));
}

async function writeEvent(somaHome: string, event: ErrataEvent): Promise<void> {
  const file = await open(errataLedgerPath(somaHome), "a", 0o600);
  try {
    await file.writeFile(`${JSON.stringify(event)}\n`, "utf8");
    await file.sync();
  } finally { await file.close(); }
}

export async function appendErrata(somaHome: string, input: ErrataInput): Promise<ErrataRecord> {
  // Parsing strips unknown fields; tool inputs and assistant content cannot leak through a spread.
  const data = parseInput(input);
  return withLedgerLock(somaHome, async () => {
    const records = foldEvents(await readEvents(somaHome));
    const number = records.reduce((max, record) => Math.max(max, Number(record.id.slice(1))), 0) + 1;
    if (!Number.isSafeInteger(number)) throw new Error("Errata id space exhausted.");
    const record: ErrataRecord = {
      ...data, complaint: redactSomaFeedbackText(data.complaint).slice(0, 2_000),
      id: `E${number}`, status: "active", createdAt: new Date().toISOString(),
    };
    await writeEvent(somaHome, { kind: "created", record });
    return record;
  });
}

export async function readErrata(somaHome: string, options: { all?: boolean } = {}): Promise<ErrataRecord[]> {
  return withLedgerLock(somaHome, async () =>
    foldEvents(await readEvents(somaHome)).filter((record) => options.all === true || record.status !== "dropped"));
}

export async function dropErrata(somaHome: string, id: string): Promise<void> {
  await withLedgerLock(somaHome, async () => {
    const record = foldEvents(await readEvents(somaHome)).find((record) => record.id === id);
    if (!record) throw new Error(`Unknown Errata id: ${id}`);
    if (record.status === "dropped") return;
    await writeEvent(somaHome, { kind: "dropped", id, at: new Date().toISOString() });
  });
}

/** "Rejected after passing" (ISC-9): a check passed the delivered output and the principal rejected it anyway. */
export const isRejectedAfterPassing = (record: Pick<ErrataRecord, "passedBy">): boolean => record.passedBy !== null;

/** `cwd` is where the check runs and relative fixtures resolve. */
export type ErrataEvalLinkInput = Pick<ErrataEvalLink, "check" | "rejectedFixture" | "fixedFixture" | "cwd">;

/**
 * Streamed SHA-256 of a regular fixture file, copied to `snapshot` when given so the check runs on
 * exactly the hashed bytes. A device or FIFO, which may never reach EOF, is refused.
 */
async function fixtureDigest(path: string, snapshot?: string): Promise<string> {
  const hash = createHash("sha256");
  try {
    const handle = await open(path, constants.O_RDONLY | constants.O_NONBLOCK);
    let copy: FileHandle | undefined;
    try {
      if (!(await handle.stat()).isFile()) throw new Error("not a regular file");
      if (snapshot !== undefined) copy = await open(snapshot, "wx", 0o600);
      for await (const chunk of handle.createReadStream({ autoClose: false })) {
        hash.update(chunk as Buffer);
        await copy?.writeFile(chunk as Buffer);
      }
    } finally {
      await copy?.close();
      await handle.close();
    }
  } catch (error) {
    throw new Error(`Cannot read Errata fixture: ${shown(path)}`, { cause: error });
  }
  return hash.digest("hex");
}

/** Both fixtures' digests; equal bytes cannot tell a miss from its fix, whatever their paths. */
async function distinctFixtureDigests(rejectedFixture: string, fixedFixture: string, snapshots: [string?, string?] = []): Promise<[string, string]> {
  const [rejected, fixed] = await Promise.all([fixtureDigest(rejectedFixture, snapshots[0]), fixtureDigest(fixedFixture, snapshots[1])]);
  if (rejected === fixed) throw new Error("Errata rejected and fixed fixtures must differ in content.");
  return [rejected, fixed];
}

/** Link the eval check that defends an Errata's fix; a later link replaces it until the record closes. */
export async function linkErrataEval(somaHome: string, id: string, input: ErrataEvalLinkInput): Promise<ErrataEvalLink> {
  if (!input.check.trim()) throw new Error("Errata eval check must be a non-empty command.");
  if (!isAbsolute(input.cwd)) throw new Error("Errata eval cwd must be absolute.");
  assertPrintableHome(somaHome);
  const rejectedFixture = resolve(input.cwd, input.rejectedFixture);
  const fixedFixture = resolve(input.cwd, input.fixedFixture);
  if (rejectedFixture === fixedFixture) throw new Error("Errata rejected and fixed fixtures must differ in content.");
  // Fail at link time on a fixture the close could not read or tell apart.
  await distinctFixtureDigests(rejectedFixture, fixedFixture);
  return withLedgerLock(somaHome, async () => {
    const record = foldEvents(await readEvents(somaHome)).find((record) => record.id === id);
    if (!record) throw new Error(`Unknown Errata id: ${id}`);
    if (record.status !== "active") throw new Error(`Errata ${id} is ${record.status}; only an active Errata takes an eval link.`);
    const at = new Date().toISOString();
    const linkId = randomUUID();
    await writeEvent(somaHome, { kind: "eval-linked", id, linkId, check: input.check, cwd: input.cwd, rejectedFixture, fixedFixture, at });
    return { check: input.check, cwd: input.cwd, rejectedFixture, fixedFixture, linkedAt: at, linkId };
  });
}

export interface ErrataCloseDeps {
  /** The {@link errataCheckApproval} token: a ledger is data, so no stored command runs unapproved. */
  approval?: string;
  runCommand?: (request: CommandRequest) => Promise<CommandOutcome>;
  timeoutSec?: number; // per check run; default ERRATA_CHECK_TIMEOUT_SEC
  env?: Readonly<Record<string, string | undefined>>;
}
export const ERRATA_CHECK_TIMEOUT_SEC = 300;

export type ErrataCloseResult = { id: string; status: "closed"; verification?: ErrataCloseVerification } | { id: string; status: "already-closed" };

/** 16 hex digits of SHA-256 over the ledger's home, the Errata and its link, `linkId` included: one token per link. */
export function errataCheckApproval(somaHome: string, id: string, link: ErrataEvalLink): string {
  const parts = [resolve(somaHome), id, link.linkId, link.check, link.cwd, link.rejectedFixture, link.fixedFixture];
  return createHash("sha256").update(JSON.stringify(parts)).digest("hex").slice(0, 16);
}

/** The close command that approves this link, naming its ledger so a copy cannot close another home's Errata. */
/** A control character in the home could redraw the terminal over the check the principal approves. */
function assertPrintableHome(somaHome: string): void {
  if (/\p{Cc}/u.test(resolve(somaHome))) throw new Error("Errata eval checks need a Soma home path without control characters.");
}

export function errataCloseCommand(somaHome: string, id: string, link: ErrataEvalLink): string {
  assertPrintableHome(somaHome);
  return `soma errata close ${id} --approve ${errataCheckApproval(somaHome, id, link)} --soma-home '${resolve(somaHome).replaceAll("'", "'\\''")}'`;
}

/** Ledger text as shown for approval: only printable ASCII other than backslash is shown as itself; all else is `\u{..}`. */
export const shown = (text: string) => text.replace(/[^\x20-\x5b\x5d-\x7e]/gu, (char) => `\\u{${(char.codePointAt(0) ?? 0).toString(16)}}`);

const approvalRequired = (somaHome: string, id: string, link: ErrataEvalLink) => new Error(`Errata ${id} closes by running its linked check:\n`
  + `  check: ${shown(link.check)}\n  cwd: ${shown(link.cwd)}\n  rejected fixture: ${shown(link.rejectedFixture)}\n  fixed fixture: ${shown(link.fixedFixture)}\n`
  + `Review it, then approve this exact check: ${errataCloseCommand(somaHome, id, link)}`);

const GROUP_REAP_DEADLINE_MS = 2_000;
const GROUP_REAP_POLL_MS = 5;

/**
 * Signals the check's whole process group; a group that has already exited is not an error.
 * Returns the `EPERM` of a refused kill: macOS gives it for a group whose members are all dead
 * but not yet reaped, and also for one with a live member this process may not signal.
 */
function killCheckGroup(proc: ReturnType<typeof Bun.spawn>): Error | undefined {
  if (process.platform === "win32") {
    // Windows has no process groups; taskkill /T ends the tree while the timed-out cmd still
    // roots it. Its exit status is not checked, since the tree may finish on its own meanwhile;
    // cmd itself is killed afterwards even when taskkill fails or cannot start, so the gate is
    // never held open; a launch error still surfaces and the close fails rather than passing.
    try {
      Bun.spawnSync(["taskkill", "/pid", String(proc.pid), "/T", "/F"], { stdout: "ignore", stderr: "ignore" });
    } finally {
      proc.kill("SIGKILL");
    }
    return undefined;
  }
  try {
    process.kill(-proc.pid, "SIGKILL");
  } catch (error) {
    if (!(error instanceof Error && "code" in error)) throw error;
    if (error.code === "EPERM") return error;
    if (error.code !== "ESRCH") throw error;
  }
  return undefined;
}

/** Kills the check's group, waiting for dead members to be reaped; a group still refused at the deadline throws. */
async function endCheckGroup(proc: ReturnType<typeof Bun.spawn>): Promise<void> {
  const deadline = Date.now() + GROUP_REAP_DEADLINE_MS;
  for (let refused = killCheckGroup(proc); refused !== undefined; refused = killCheckGroup(proc)) {
    if (Date.now() >= deadline) throw refused;
    await Bun.sleep(GROUP_REAP_POLL_MS);
  }
}

/**
 * The default runner for a linked check. The gate reads only the exit status, so output is
 * discarded, and the check runs in its own process group so the timeout ends every child.
 */
export async function runErrataCheck(request: CommandRequest): Promise<CommandOutcome> {
  const argv = process.platform === "win32" ? ["cmd", "/c", request.shell ?? ""] : ["/bin/sh", "-c", request.shell ?? ""];
  const proc = Bun.spawn(argv, {
    stdin: "ignore", stdout: "ignore", stderr: "ignore", detached: true,
    ...(request.cwd === undefined ? {} : { cwd: request.cwd }),
    ...(request.env === undefined ? {} : { env: request.env }),
  });
  const timeout: { fired: boolean } = { fired: false };
  const timer = setTimeout(() => {
    timeout.fired = true;
    // A refused kill here is settled by endCheckGroup below, once the shell has exited.
    killCheckGroup(proc);
  }, request.timeoutSec * 1_000);
  try {
    const exitCode = await proc.exited;
    return { exitCode: timeout.fired ? null : exitCode, stdout: "", stderr: "", timedOut: timeout.fired };
  } finally {
    clearTimeout(timer);
    // A child the check left running in the background must not outlive the gate. On POSIX the
    // group id stays reserved while any member lives; a Windows pid does not, so it is not reused.
    if (process.platform !== "win32") await endCheckGroup(proc);
  }
}

async function runLinkedCheck(link: ErrataEvalLink, fixture: string, deps: ErrataCloseDeps): Promise<number> {
  const env: Record<string, string> = {};
  for (const [key, value] of Object.entries(deps.env ?? process.env)) if (value !== undefined) env[key] = value;
  env.SOMA_ERRATA_FIXTURE = fixture;
  const outcome = await (deps.runCommand ?? runErrataCheck)({
    shell: link.check, cwd: link.cwd, env, timeoutSec: deps.timeoutSec ?? ERRATA_CHECK_TIMEOUT_SEC,
  });
  if (outcome.timedOut || outcome.exitCode === null) {
    throw new Error(`Errata eval check did not finish on ${shown(fixture)}; a timeout is neither a fail nor a pass.`);
  }
  return outcome.exitCode;
}

interface LinkedCheckResult { verification: ErrataCloseVerification; rejectedHash: string; fixedHash: string }

/** Runs the approved check on private snapshots taken while hashing, so the digest names the bytes it ran on. */
async function verifyLinkedCheck(id: string, link: ErrataEvalLink, deps: ErrataCloseDeps): Promise<LinkedCheckResult> {
  const snapshots = await mkdtemp(join(tmpdir(), "soma-errata-"));
  try {
    const rejected = join(snapshots, "rejected", basename(link.rejectedFixture));
    const fixed = join(snapshots, "fixed", basename(link.fixedFixture));
    await Promise.all([mkdir(dirname(rejected), { mode: 0o700 }), mkdir(dirname(fixed), { mode: 0o700 })]);
    const [rejectedHash, fixedHash] = await distinctFixtureDigests(link.rejectedFixture, link.fixedFixture, [rejected, fixed]);
    const rejectedExitCode = await runLinkedCheck(link, rejected, deps);
    if (!catchesTheMiss(rejectedExitCode)) throw new Error(`Errata ${id} stays open: the linked check passed on the rejected fixture, so it does not catch the miss.`);
    const fixedExitCode = await runLinkedCheck(link, fixed, deps);
    if (!passesTheFix(fixedExitCode)) throw new Error(`Errata ${id} stays open: the linked check failed on the fixed fixture (exit ${fixedExitCode}).`);
    if (await fixtureDigest(rejected) !== rejectedHash || await fixtureDigest(fixed) !== fixedHash) {
      throw new Error(`Errata ${id} stays open: a fixture snapshot changed while the check ran.`);
    }
    const digest = createHash("sha256").update(JSON.stringify({
      check: link.check, cwd: link.cwd,
      rejected: { path: link.rejectedFixture, sha256: rejectedHash, exitCode: rejectedExitCode },
      fixed: { path: link.fixedFixture, sha256: fixedHash, exitCode: fixedExitCode },
    })).digest("hex");
    return { verification: { digest, rejectedExitCode, fixedExitCode }, rejectedHash, fixedHash };
  } finally {
    await rm(snapshots, { recursive: true, force: true });
  }
}

/**
 * ISC-9: an Errata rejected after passing closes only when its approved linked check fails on
 * the rejected fixture and passes on the fixed one (docs/errata.md); checks run outside the lock.
 */
export async function closeErrata(somaHome: string, id: string, deps: ErrataCloseDeps = {}): Promise<ErrataCloseResult> {
  const record = (await readErrata(somaHome, { all: true })).find((record) => record.id === id);
  if (!record) throw new Error(`Unknown Errata id: ${id}`);
  if (record.status === "closed") return { id, status: "already-closed" };
  if (record.status === "dropped") throw new Error(`Errata ${id} is dropped; a dropped Errata does not close.`);
  const link = record.evalLink;
  if (link === undefined && isRejectedAfterPassing(record)) {
    throw new Error(`Errata ${id} was rejected after passing; link an eval check first: soma errata link-eval ${id} --check <command> --rejected-fixture <path> --fixed-fixture <path>`);
  }
  // An approval meant for a linked check must not close an Errata that has none, e.g. in another home.
  if (link === undefined && deps.approval !== undefined) throw new Error(`Errata ${id} has no linked check, so --approve approves nothing; nothing was closed.`);
  if (link !== undefined && deps.approval !== errataCheckApproval(somaHome, id, link)) throw approvalRequired(somaHome, id, link);
  const checked = link === undefined ? undefined : await verifyLinkedCheck(id, link, deps);
  const verification = checked?.verification;
  return withLedgerLock(somaHome, async () => {
    const current = foldEvents(await readEvents(somaHome)).find((record) => record.id === id);
    if (current?.status === "closed") return { id, status: "already-closed" as const };
    if (current?.status !== "active") throw new Error(`Errata ${id} is no longer active.`);
    if (JSON.stringify(current.evalLink) !== JSON.stringify(link)) throw new Error(`Errata ${id} eval link changed while its check ran; close again.`);
    // The digest names the linked paths, so they should still hold the bytes the check ran on. This
    // catches a change made while the check ran; no read is atomic against a writer the ledger
    // lock does not cover, and the recorded hashes always name the snapshot bytes that were run.
    const now = link === undefined || checked === undefined ? undefined
      : await Promise.all([fixtureDigest(link.rejectedFixture), fixtureDigest(link.fixedFixture)]);
    if (now !== undefined && (now[0] !== checked?.rejectedHash || now[1] !== checked.fixedHash)) {
      throw new Error(`Errata ${id} stays open: a linked fixture changed while the check ran.`);
    }
    await writeEvent(somaHome, { kind: "closed", id, at: new Date().toISOString(), ...(verification === undefined ? {} : { verification }) });
    return { id, status: "closed" as const, ...(verification === undefined ? {} : { verification }) };
  });
}

export interface ErrataCandidate {
  sessionId: string;
  transcriptPath: string;
  timestamp: string;
  /** Full complaint supplied locally by the triager, never an assistant output. */
  complaint: string;
}

export interface ErrataSessionWindow { sessionId: string; start: string; end: string }
export interface ErrataCloseReceipt {
  repo: string; nodeId: string; receiptCommentId: string; at: string;
  /** Files touched by the node's PR, resolved by the reader. */
  artifacts: string[];
}

export interface ErrataLinkDeps {
  candidate: ErrataCandidate;
  somaHome?: string;
  readTranscript?: (path: string) => Promise<string | null>;
  readRuns?: () => Promise<readonly Pick<AlgorithmRun, "id" | "sessionIds" | "verification">[]>;
  /**
   * Return only receipts attributable to this session, using its time window.
   * Return null if attribution cannot be established (e.g. overlapping sessions).
   * The caller must escalate that limitation; no new receipt key is invented here.
   */
  readCloseReceipts: (window: ErrataSessionWindow) => Promise<readonly ErrataCloseReceipt[] | null>;
}

export type ErrataLinkResult =
  | { status: "linked"; errata: ErrataInput; warnings: string[] }
  | { status: "unlinkable"; reason: "transcript-missing" | "transcript-invalid" | "rejected-turn-missing" };

function object(value: unknown): Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value) ? value as Record<string, unknown> : {};
}

function artifactPath(path: string, cwd?: string): string {
  const normalized = normalize(path);
  return cwd && isAbsolute(normalized) ? relative(cwd, normalized) : normalized.replace(/^\.\//, "");
}

function touchedFiles(entry: Record<string, unknown>): string[] {
  const content = object(entry.message).content;
  if (!Array.isArray(content)) return [];
  return content.flatMap((raw: unknown) => {
    const block = object(raw);
    if (block.type !== "tool_use" || !["Edit", "Write", "MultiEdit", "NotebookEdit"].includes(String(block.name))) return [];
    const input = object(block.input);
    const path = input.file_path ?? input.notebook_path;
    return typeof path === "string" ? [path] : [];
  });
}

function isPrompt(entry: Record<string, unknown>): boolean {
  if (entry.type !== "user") return false;
  const content = object(entry.message).content;
  return !Array.isArray(content) || !content.every((block: unknown) => object(block).type === "tool_result");
}

function lastIndex(entries: Record<string, unknown>[], predicate: (entry: Record<string, unknown>) => boolean): number {
  for (let index = entries.length - 1; index >= 0; index--) if (predicate(entries[index])) return index;
  return -1;
}

function evidenceNames(text: string, path: string): boolean {
  const escaped = path.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
  return new RegExp(`(^|[^\\w./-])${escaped}(?=$|[^\\w./-])`).test(text);
}

/** Read-only linker: the triager separately appends a linked result. Missing transcripts never write. */
export async function linkErrataCandidate(deps: ErrataLinkDeps): Promise<ErrataLinkResult> {
  const { candidate } = deps;
  let transcript: string | null;
  try { transcript = await (deps.readTranscript ?? ((path) => readFile(path, "utf8")))(candidate.transcriptPath); }
  catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return { status: "unlinkable", reason: "transcript-missing" };
    throw error;
  }
  if (transcript === null) return { status: "unlinkable", reason: "transcript-missing" };
  let entries: Record<string, unknown>[];
  try { entries = transcript.split("\n").filter((line) => line.trim()).map((line) => object(JSON.parse(line))); }
  catch { return { status: "unlinkable", reason: "transcript-invalid" }; }
  const complaintTime = Date.parse(candidate.timestamp);
  if (!candidate.sessionId || !Number.isFinite(complaintTime)) return { status: "unlinkable", reason: "transcript-invalid" };
  entries = entries.filter((entry) => entry.sessionId === undefined || entry.sessionId === candidate.sessionId);
  if (entries.some((entry) => entry.type === "assistant" &&
    (typeof entry.uuid !== "string" || !Number.isFinite(Date.parse(String(entry.timestamp)))))) {
    return { status: "unlinkable", reason: "transcript-invalid" };
  }
  const before = entries.filter((entry) => Date.parse(String(entry.timestamp)) < complaintTime)
    .sort((a, b) => Date.parse(String(a.timestamp)) - Date.parse(String(b.timestamp)));
  const rejectedIndex = lastIndex(before, (entry) => entry.type === "assistant");
  if (rejectedIndex < 0) return { status: "unlinkable", reason: "rejected-turn-missing" };
  const rejected = before[rejectedIndex];
  const rejectedAt = String(rejected.timestamp);
  const rejectedTime = Date.parse(rejectedAt);
  const cwd = typeof rejected.cwd === "string" ? rejected.cwd : undefined;
  // Claude streams one delivered response over several assistant/tool entries.
  // Include its tool calls since the last principal prompt, excluding tool-result users.
  const promptIndex = lastIndex(before.slice(0, rejectedIndex), isPrompt);
  const artifacts = [...new Set(before.slice(promptIndex + 1, rejectedIndex + 1)
    .flatMap(touchedFiles).map((path) => artifactPath(path, cwd)))];
  const passes: { at: number; passedBy: ErrataPassedBy }[] = [];
  const runs = await (deps.readRuns ?? (async () => (await listAlgorithmRuns({ somaHome: deps.somaHome })).map(({ run }) => run)))();
  for (const run of runs) {
    if (!run.sessionIds?.includes(candidate.sessionId)) continue;
    for (const entry of run.verification) {
      const at = Date.parse(entry.timestamp);
      if (entry.sessionId === candidate.sessionId && entry.outcome === "passed" && entry.criterionId && at < rejectedTime &&
        artifacts.some((path) => evidenceNames(entry.text, path) || (cwd && evidenceNames(entry.text, join(cwd, path))))) {
        passes.push({ at, passedBy: { kind: "algorithm-verify", runId: run.id, criterionId: entry.criterionId } });
      }
    }
  }
  const window = { sessionId: candidate.sessionId, start: String(before[0].timestamp), end: candidate.timestamp };
  const receipts = await deps.readCloseReceipts(window);
  for (const receipt of receipts ?? []) {
    const at = Date.parse(receipt.at);
    if (at >= Date.parse(window.start) && at < rejectedTime &&
      receipt.artifacts.some((path) => artifacts.includes(artifactPath(path, cwd)))) {
      passes.push({ at, passedBy: { kind: "close-receipt", repo: receipt.repo, nodeId: receipt.nodeId, receiptCommentId: receipt.receiptCommentId } });
    }
  }
  passes.sort((a, b) => b.at - a.at);
  return {
    status: "linked", warnings: receipts === null ? ["receipt-session-unattributable"] : [],
    errata: {
      sessionId: candidate.sessionId, rejectedTurnUuid: String(rejected.uuid), rejectedAt,
      complaintAt: candidate.timestamp, complaint: redactSomaFeedbackText(candidate.complaint).slice(0, 2_000),
      artifacts, passedBy: passes[0]?.passedBy ?? null,
    },
  };
}

export interface ErrataClusterDeps {
  somaHome: string;
  now?: () => Date;
  /** Ledger seam: read every event, append one. Defaults to the private file ledger under its lock. */
  readLedger?: () => Promise<readonly ErrataEvent[]>;
  appendEvent?: (event: ErrataEvent) => Promise<void>;
  classifyTheme?: (input: ErrataThemeInput) => Promise<ErrataThemeVerdict>;
  recordJudgment?: (record: JudgmentRecord) => Promise<boolean>;
}

export interface ErrataClusterResult {
  /** Errata assigned by this call. */
  clustered: number;
  clusters: ErrataCluster[];
}

function passedByKey(passedBy: ErrataPassedBy): string {
  return passedBy.kind === "algorithm-verify"
    ? `${passedBy.kind}:${passedBy.runId}:${passedBy.criterionId}`
    : `${passedBy.kind}:${passedBy.repo}:${passedBy.nodeId}:${passedBy.receiptCommentId}`;
}

const errataNumber = (id: string) => Number(id.slice(1));
const themeKey = (label: string) => label.trim().toLowerCase();

const clusterNumber = (id: string) => Number(id.slice(2));

interface ErrataAssignment { record: ErrataRecord; clusterId: string; key: ErrataClusterKey }

/**
 * One ledger snapshot with the deterministic keys applied (soma#785 Q15). Every pending
 * linked Errata joins its `passedBy` check cluster. Pending null-link Errata form connected
 * groups over shared artifact paths; a group any of whose paths a null-link member of an
 * existing cluster already holds joins the earliest such cluster, any other group of two or
 * more opens an `artifact` cluster, and a lone Errata nothing shares is left in `themed`.
 * A linked member's paths never key a cluster.
 */
function snapshotClusters(events: readonly ErrataEvent[], now: () => Date) {
  const ledger = foldLedger(events);
  const records = new Map(ledger.records.map((record) => [record.id, record]));
  let nextCluster = ledger.clusters.reduce((max, cluster) => Math.max(max, clusterNumber(cluster.id)), 0) + 1;
  const byCheck = new Map<string, string>();
  const byTheme = new Map<string, string>();
  // Null-link members' artifact paths, earliest cluster first.
  const byArtifact = new Map<string, string>();
  for (const cluster of ledger.clusters) {
    if (cluster.key.kind === "check") byCheck.set(passedByKey(cluster.key.passedBy), cluster.id);
    if (cluster.key.kind === "theme") byTheme.set(themeKey(cluster.key.label), cluster.id);
    for (const id of cluster.memberIds) {
      const member = records.get(id);
      // A closed member still keys its paths, so a later repeat joins the cluster it measures.
      if (member === undefined || member.status === "dropped" || member.passedBy !== null) continue;
      for (const path of member.artifacts) if (!byArtifact.has(path)) byArtifact.set(path, cluster.id);
    }
  }
  const assignments: ErrataAssignment[] = [];
  const newCluster = (key: ErrataClusterKey): string => {
    const id = `EC${nextCluster++}`;
    if (key.kind === "check") byCheck.set(passedByKey(key.passedBy), id);
    if (key.kind === "theme") byTheme.set(themeKey(key.label), id);
    ledger.clusters.push({ id, key, memberIds: [], createdAt: now().toISOString() });
    return id;
  };
  const assign = (record: ErrataRecord, clusterId: string): ErrataAssignment => {
    const cluster = ledger.clusters.find((cluster) => cluster.id === clusterId);
    if (!cluster) throw new Error(`Unknown Errata cluster: ${clusterId}`);
    const assignment = { record, clusterId, key: cluster.key };
    assignments.push(assignment);
    return assignment;
  };
  // A closed Errata still clusters, so the landed fix measurement counts its complaint;
  // it never makes its cluster ripe, which reads active members only.
  const pending = ledger.records.filter((record) => record.status !== "dropped" && record.clusterId === undefined)
    .sort((a, b) => errataNumber(a.id) - errataNumber(b.id));
  const unlinked: ErrataRecord[] = [];
  for (const record of pending) {
    if (record.passedBy === null) { unlinked.push(record); continue; }
    const key = passedByKey(record.passedBy);
    assign(record, byCheck.get(key) ?? newCluster({ kind: "check", passedBy: record.passedBy }));
  }
  // Connected groups over shared paths, so E1=[a], E2=[b], E3=[a,b] land in one cluster.
  const parent = new Map(unlinked.map((record) => [record.id, record.id]));
  const find = (id: string): string => {
    const root = parent.get(id) ?? id;
    return root === id ? id : find(root);
  };
  const union = (a: string, b: string) => { parent.set(find(a), find(b)); };
  const holders = new Map<string, string>();
  for (const record of unlinked) {
    for (const path of record.artifacts) {
      const holder = holders.get(path);
      if (holder === undefined) holders.set(path, record.id); else union(record.id, holder);
    }
  }
  const groups = new Map<string, ErrataRecord[]>();
  for (const record of unlinked) {
    const root = find(record.id);
    groups.set(root, [...groups.get(root) ?? [], record]);
  }
  const themed: ErrataRecord[] = [];
  for (const group of groups.values()) {
    const existing = group.flatMap((record) => record.artifacts.flatMap((path) => {
      const clusterId = byArtifact.get(path);
      return clusterId === undefined ? [] : [clusterId];
    })).sort((a, b) => clusterNumber(a) - clusterNumber(b)).at(0);
    if (existing !== undefined) { for (const record of group) assign(record, existing); continue; }
    const [first, ...rest] = group;
    if (rest.length === 0) { themed.push(first); continue; }
    // Keyed by the first path of the earliest member that another member shares.
    const path = first.artifacts.find((path) => rest.some((other) => other.artifacts.includes(path)));
    if (path === undefined) throw new Error(`Errata group ${first.id} has no shared artifact path`);
    const id = newCluster({ kind: "artifact", path });
    for (const record of group) assign(record, id);
  }
  return {
    assignments, themed,
    /** Theme labels in use, including those coined on this snapshot. */
    themeLabels: () => ledger.clusters.flatMap((cluster) => cluster.key.kind === "theme" ? [cluster.key.label] : []),
    assignTheme: (record: ErrataRecord, label: string) => assign(record, byTheme.get(themeKey(label)) ?? newCluster({ kind: "theme", label })),
  };
}

/**
 * Assign every active, unclustered Errata to a cluster (soma#785 Q15). Under the ledger
 * lock, the deterministic keys (check, then shared artifact path) are applied and written;
 * the Errata nothing shares are listed. The lock is released while every one of them is
 * judged for a theme, so readers never wait on a Claude call. Then, under the lock again,
 * the ledger is re-read: each verdict whose Errata is still unshared is recorded under
 * `errata-triage` and its `clustered` event appended; a verdict whose Errata was dropped or
 * keyed deterministically meanwhile is discarded. Ripeness is derived from the folded ledger,
 * never stored. Dropped Errata are never clustered.
 */
export async function clusterErrata(deps: ErrataClusterDeps): Promise<ErrataClusterResult> {
  const now = deps.now ?? (() => new Date());
  const read = deps.readLedger ?? (() => readEvents(deps.somaHome));
  const append = deps.appendEvent ?? ((event: ErrataEvent) => writeEvent(deps.somaHome, event));
  const writeJudgment = deps.recordJudgment ?? ((judgment: JudgmentRecord) => recordJudgment(deps.somaHome, judgment));
  const classify = deps.classifyTheme ?? classifyErrataThemeWithClaude;
  const commit = async (events: ErrataEvent[], assignment: ErrataAssignment) => {
    const event: ErrataEvent = { kind: "clustered", id: assignment.record.id, clusterId: assignment.clusterId, key: assignment.key, at: now().toISOString() };
    await append(event);
    events.push(event);
  };
  const first = await withLedgerLock(deps.somaHome, async () => {
    const events = [...await read()];
    const snapshot = snapshotClusters(events, now);
    for (const assignment of snapshot.assignments) await commit(events, assignment);
    return { events, written: snapshot.assignments.length, themed: snapshot.themed, themes: snapshot.themeLabels() };
  });
  if (first.themed.length === 0) return { clustered: first.written, clusters: activeClusters(foldLedger(first.events)) };

  // Every theme is judged before any theme write; a judge failure leaves the whole remainder for the next run.
  const themes = [...first.themes];
  const verdicts: { record: ErrataRecord; verdict: ErrataThemeVerdict; input: ErrataThemeInput; latencyMs: number }[] = [];
  for (const record of first.themed) {
    const input: ErrataThemeInput = { complaint: redactSomaFeedbackText(record.complaint), themes: [...themes] };
    const before = now().getTime();
    const verdict = await classify(input);
    validateErrataTheme(verdict, input);
    const label = verdict.theme.trim();
    if (!themes.some((theme) => themeKey(theme) === themeKey(label))) themes.push(label);
    verdicts.push({ record, verdict, input, latencyMs: Math.max(0, now().getTime() - before) });
  }

  return withLedgerLock(deps.somaHome, async () => {
    const events = [...await read()];
    const snapshot = snapshotClusters(events, now);
    let written = first.written;
    // Errata promoted meanwhile take a deterministic key now; a theme for them waits for the next run.
    for (const assignment of snapshot.assignments) { await commit(events, assignment); written++; }
    const unshared = new Set(snapshot.themed.map((record) => record.id));
    for (const { record, verdict, input, latencyMs } of verdicts) {
      if (!unshared.has(record.id)) continue;
      const assignment = snapshot.assignTheme(record, verdict.theme.trim());
      const recorded = await writeJudgment({
        v: 1, ts: now().toISOString(), caller: "errata-triage", backend: "claude-p", backendVersion: verdict.backendVersion,
        inputSha256: hashJudgmentInput(JSON.stringify(input)),
        decision: { verdict: "theme", theme: verdict.theme.trim(),
          reason: redactSomaFeedbackText(verdict.reason), errataId: record.id, clusterId: assignment.clusterId, status: "clustered" },
        latencyMs,
      });
      if (!recorded) throw new Error("Errata theme judgment could not be recorded.");
      await commit(events, assignment);
      written++;
    }
    return { clustered: written, clusters: activeClusters(foldLedger(events)) };
  });
}

// ---------------------------------------------------------------------------
// Proposals: a ripe cluster becomes a file the principal can answer (node #852)
// ---------------------------------------------------------------------------

/** Total budget for a cluster key's readable head and identity hash. */
export const ERRATA_CLUSTER_SLUG_MAX = 80;
const ERRATA_CLUSTER_SLUG_HASH = 16;
/** Transcript reads per cluster: a ripe cluster is small, and the draft needs only its shape. */
const ERRATA_PROPOSAL_TURN_MAX = 8;
/** Characters of one turn the draft may read. The delivered bytes themselves stay in the transcript. */
const ERRATA_PROPOSAL_EXCERPT_MAX = 1_200;
const ERRATA_PROPOSAL_PROMPT_MAX = 400;

function sha256Hex(text: string): string {
  return createHash("sha256").update(text).digest("hex");
}

/**
 * Ordered identity fields of a cluster key, independent of object property order. Their
 * joined spelling enters the draft prompt as `cluster`; their array keeps field boundaries.
 */
function clusterKeyParts(key: ErrataClusterKey): string[] {
  if (key.kind === "artifact") return [key.kind, key.path];
  if (key.kind === "theme") return [key.kind, key.label];
  const passedBy = key.passedBy;
  return passedBy.kind === "algorithm-verify"
    ? [key.kind, passedBy.kind, passedBy.runId, passedBy.criterionId]
    : [key.kind, passedBy.kind, passedBy.repo, passedBy.nodeId, passedBy.receiptCommentId];
}

function clusterKeySpelling(key: ErrataClusterKey): string {
  return clusterKeyParts(key).join("-");
}

export interface ErrataRateWindow {
  start: string;
  end: string;
  errata: number;
  candidates: number;
  rate: number | null;
}

type ErrataLandedVerdict =
  | { verdict: "lower" | "higher" | "unchanged"; reason: null }
  | { verdict: "insufficient-data"; reason: "too-few-errata" | "zero-denominator" };

export type ErrataLandedResult = {
  ref: string;
  clusterId: string;
  key: ErrataClusterKey;
  windowDays: number;
} & (
  | { verdict: "insufficient-data"; reason: "missing-node-closed"; landedAt: null; before: null; after: null }
  | (ErrataLandedVerdict & { landedAt: string; before: ErrataRateWindow; after: ErrataRateWindow })
);

function landedKey(key: ErrataClusterKey): string {
  return JSON.stringify(clusterKeyParts(key.kind === "theme" ? { ...key, label: themeKey(key.label) } : key));
}

function indexErrataLanded(events: readonly ErrataEvent[], feedbackEvents: readonly SomaMemoryEvent[]) {
  const ledger = foldLedger(events);
  const clusters = new Map(ledger.clusters.map((cluster) => [cluster.id, cluster]));
  const proposals = new Map<string, Extract<ErrataEvent, { kind: "proposed" }>>();
  const closures = new Map<string, Map<string, string>>();
  for (const event of events) {
    if (event.kind === "proposed" && !proposals.has(event.ref)) proposals.set(event.ref, event);
    if (event.kind === "node-closed") {
      const refs = closures.get(event.clusterId) ?? new Map<string, string>();
      if (!refs.has(event.ref)) refs.set(event.ref, event.at);
      closures.set(event.clusterId, refs);
    }
  }
  const complaints = new Map<string, number[]>();
  for (const record of ledger.records) {
    // A closed Errata was still a complaint in its window; only a veto removes it.
    if (record.status === "dropped" || record.clusterId === undefined) continue;
    const cluster = clusters.get(record.clusterId);
    if (cluster === undefined) continue;
    const key = landedKey(cluster.key);
    const times = complaints.get(key) ?? [];
    times.push(Date.parse(record.complaintAt));
    complaints.set(key, times);
  }
  for (const times of complaints.values()) times.sort((a, b) => a - b);
  const candidates = new Map<string, number>();
  for (const event of feedbackEvents) {
    if (event.kind !== "feedback.candidate" || event.metadata?.actor !== "interactive") continue;
    const at = Date.parse(event.timestamp);
    if (!Number.isFinite(at)) throw new Error(`Invalid feedback.candidate timestamp: ${event.id}`);
    candidates.set(event.id, at);
  }
  return { clusters, proposals, closures, complaints, candidates: [...candidates.values()].sort((a, b) => a - b) };
}

function countLandedWindow(times: readonly number[], start: number, end: number): number {
  const lowerBound = (target: number) => {
    let low = 0;
    let high = times.length;
    while (low < high) {
      const mid = low + Math.floor((high - low) / 2);
      if (times[mid] < target) low = mid + 1;
      else high = mid;
    }
    return low;
  };
  return lowerBound(end) - lowerBound(start);
}

function measureIndexedErrataLanded(index: ReturnType<typeof indexErrataLanded>, ref: string, windowDays: number): ErrataLandedResult {
  if (!Number.isSafeInteger(windowDays) || windowDays <= 0) throw new Error("Invalid Errata landed window days.");
  const proposal = index.proposals.get(ref);
  if (proposal === undefined) throw new Error(`Unknown Errata proposal: ${ref}`);
  const cluster = index.clusters.get(proposal.clusterId);
  if (cluster === undefined) throw new Error(`Unknown Errata proposal cluster: ${proposal.clusterId}`);
  const base = { ref, clusterId: cluster.id, key: cluster.key, windowDays };
  const closedAt = index.closures.get(cluster.id)?.get(ref);
  if (closedAt === undefined) return {
    ...base, verdict: "insufficient-data", reason: "missing-node-closed", landedAt: null, before: null, after: null,
  };
  const landing = Date.parse(closedAt);
  const duration = windowDays * 86_400_000;
  const complaints = index.complaints.get(landedKey(cluster.key)) ?? [];
  const window = (start: number, end: number): ErrataRateWindow => {
    const errata = countLandedWindow(complaints, start, end);
    const count = countLandedWindow(index.candidates, start, end);
    return { start: new Date(start).toISOString(), end: new Date(end).toISOString(), errata, candidates: count, rate: count === 0 ? null : errata / count };
  };
  const before = window(landing - duration, landing);
  const after = window(landing, landing + duration);
  const measured = { ...base, landedAt: new Date(landing).toISOString(), before, after };
  if (before.candidates === 0 || after.candidates === 0) return { ...measured, verdict: "insufficient-data", reason: "zero-denominator" };
  if (before.errata < 3 || after.errata < 3) return { ...measured, verdict: "insufficient-data", reason: "too-few-errata" };
  const difference = after.errata * before.candidates - before.errata * after.candidates;
  return { ...measured, verdict: difference < 0 ? "lower" : difference > 0 ? "higher" : "unchanged", reason: null };
}

/** Compare active Errata per interactive feedback candidate in disjoint landing windows. */
export function measureErrataLanded(input: {
  events: readonly ErrataEvent[];
  feedbackEvents: readonly SomaMemoryEvent[];
  ref: string;
  windowDays?: number;
}): ErrataLandedResult {
  return measureIndexedErrataLanded(indexErrataLanded(input.events, input.feedbackEvents), input.ref, input.windowDays ?? 14);
}

export async function readErrataLanded(somaHome: string, options: { ref?: string } = {}): Promise<ErrataLandedResult[]> {
  const events = await readEvents(somaHome);
  const refs = options.ref === undefined
    ? [...new Set(events.flatMap((event) => event.kind === "proposed" ? [event.ref] : []))]
    : [options.ref];
  if (refs.length === 0) return [];
  const feedbackEvents = await readFeedbackCandidates(somaHome, { strict: true });
  const index = indexErrataLanded(events, feedbackEvents);
  return refs.map((ref) => {
    const result = measureIndexedErrataLanded(index, ref, 14);
    if (options.ref !== undefined && result.reason === "missing-node-closed") throw new Error(`Errata proposal ${ref} is missing a node-closed event.`);
    return result;
  });
}

function passedBySpelling(passedBy: ErrataPassedBy | null): string | null {
  if (passedBy === null) return null;
  return passedBy.kind === "algorithm-verify"
    ? `algorithm-verify ${passedBy.runId} ${passedBy.criterionId}`
    : `close-receipt ${passedBy.repo} ${passedBy.nodeId}`;
}

/**
 * `errata-<cluster-key>`: the checkpoint id, and the middle of the proposal ref. Both
 * `soma graph file-proposal` grammars allow only `[A-Za-z0-9._-]`, so accented letters are
 * folded to their base and anything else becomes one `-`, with runs of separators collapsed
 * and the ends trimmed. Every slug includes a hash of the structured key: folding and even
 * joining fields can lose identity. The readable head is trimmed to fit the total budget.
 */
export function errataClusterSlug(key: ErrataClusterKey): string {
  const spelling = clusterKeySpelling(key);
  const folded = spelling.normalize("NFKD").replace(/\p{Mn}/gu, "");
  const slug = folded.replace(/[^\w.-]+/gu, "-").replace(/[-.]{2,}/gu, "-").replace(/^[-.]+|[-.]+$/gu, "");
  const hash = sha256Hex(JSON.stringify(clusterKeyParts(key))).slice(0, ERRATA_CLUSTER_SLUG_HASH);
  const head = slug.slice(0, ERRATA_CLUSTER_SLUG_MAX - ERRATA_CLUSTER_SLUG_HASH - 1).replace(/[-.]+$/gu, "");
  return head.length > 0 ? `${head}-${hash}` : hash;
}

function errataCheckpointId(key: ErrataClusterKey): string {
  return `errata-${errataClusterSlug(key)}`;
}

/** The envelope's form of a ref: myelin wants a `soma:` path relative to soma-home (soma#903 D2). */
export function proposalEnvelopeRef(ref: string): string {
  return `soma:proposals/${ref}.md`;
}

/** What triage still owes a cluster, read off the ledger rather than from stored state. */
interface ClusterProposalHistory {
  /** Proposals the cluster has already minted: the next one is generation `generations + 1`. */
  generations: number;
  /** The last mint — a proposal or an unroutable report — with its place in the ledger. */
  mint?: { kind: "proposed"; at: string; index: number } | { kind: "unroutable"; at: string; index: number; repo: string | null };
  /** An answer that came after that mint. */
  answered?: { kind: ErrataAnswerKind; at: string };
  /** When the cluster's newest member joined it. */
  joinedAt?: string;
}

function foldClusterHistory(events: readonly ErrataEvent[], cluster: ErrataCluster): ClusterProposalHistory {
  const members = new Set(cluster.errataIds);
  const history: ClusterProposalHistory = { generations: 0 };
  events.forEach((event, index) => {
    if (event.kind === "clustered") {
      if (event.clusterId === cluster.id && members.has(event.id)) history.joinedAt = event.at;
      return;
    }
    if (!isClusterEvent(event) || event.clusterId !== cluster.id) return;
    // A memory proposal waits for its answer exactly as a repo proposal does.
    if (event.kind === "proposed" || event.kind === "memory-proposed") {
      history.generations++;
      history.mint = { kind: "proposed", at: event.at, index };
      history.answered = undefined;
      return;
    }
    if (event.kind === "unroutable") {
      history.mint = { kind: event.kind, at: event.at, index, repo: event.repo };
      history.answered = undefined;
      return;
    }
    if (isAnswerEvent(event) && history.mint !== undefined && index > history.mint.index) history.answered = { kind: event.kind, at: event.at };
  });
  return history;
}

/**
 * What a ripe cluster is owed (soma#785 Q20, soma#903 D3). An unanswered proposal is still
 * open in Vigil, so nothing new is written for it even when more Errata join. A proposal an
 * answer closed stands until a newer Errata joins the cluster. An unroutable report also
 * stands until new evidence joins, unless its missing landing map has been registered, or
 * it named no repo: such a cluster is now owed a memory proposal (node #1283).
 */
function proposalDecision(history: ClusterProposalHistory, registry: Readonly<Record<string, number>>): { action: "mint"; generation: number } | { action: "wait" } {
  const mint = history.mint;
  if (mint === undefined) return { action: "mint", generation: 1 };
  if (mint.kind === "proposed" && history.answered === undefined) return { action: "wait" };
  if (mint.kind === "unroutable" && (mint.repo === null || Object.hasOwn(registry, mint.repo))) {
    return { action: "mint", generation: history.generations + 1 };
  }
  const since = Date.parse(history.answered?.at ?? mint.at);
  if (history.joinedAt === undefined || Date.parse(history.joinedAt) <= since) return { action: "wait" };
  return { action: "mint", generation: history.generations + 1 };
}

/** Redacted transcript evidence for the turn one Errata rejected. */
export interface ErrataTurnEvidence {
  sessionId: string;
  /** The working directory of the rejected turn, when the transcript names one. */
  cwd?: string;
  excerpt: string;
}

export interface ErrataProposalDeps {
  somaHome: string;
  cluster: ErrataCluster;
  /** Active members, in id order. Defaults to the ledger's records assigned to this cluster. */
  members?: readonly ErrataRecord[];
  /** Registered landing maps; defaults to `errata.landing` in soma's config (soma#903 D11). */
  landing?: Readonly<Record<string, number>>;
  now?: () => Date;
  readLedger?: () => Promise<readonly ErrataEvent[]>;
  appendEvent?: (event: ErrataEvent) => Promise<void>;
  /** Reads the rejected turn of one Errata. Defaults to the session's transcript. */
  readTurn?: (sessionId: string, rejectedTurnUuid: string) => Promise<ErrataTurnEvidence | null>;
  /** The `owner/repo` a working directory's `origin` remote points at. */
  resolveRepo?: (cwd: string) => Promise<string | undefined>;
  classify?: (input: ErrataProposalInput) => Promise<ErrataProposalVerdict>;
  /** Draft judge for a cluster that names no repository (node #1283). */
  classifyMemoryRule?: (input: ErrataMemoryRuleInput) => Promise<ErrataMemoryRuleVerdict>;
}

function ledgerReader(deps: Pick<ErrataProposalDeps, "somaHome" | "readLedger">): () => Promise<readonly ErrataEvent[]> {
  return deps.readLedger ?? (() => readEvents(deps.somaHome));
}

/** What proposing one cluster decided, before anything is written. */
export type ErrataProposalPlan =
  | { status: "propose"; ref: string; envelopeRef: string; path: string; content: string; generation: number; proposalKind: ProposalKind; event: ErrataEvent }
  | { status: "propose-memory"; ref: string; envelopeRef: string; path: string; content: string; generation: number; payloadHash: string; event: ErrataEvent }
  | { status: "unroutable"; repo: string; event: ErrataEvent }
  | { status: "waiting" };

export type ErrataProposalResult =
  | { status: "proposed"; ref: string; envelopeRef: string; path: string; generation: number; proposalKind: ProposalKind }
  | { status: "memory-proposed"; ref: string; envelopeRef: string; path: string; generation: number; payloadHash: string }
  | { status: "unroutable"; repo: string }
  | { status: "waiting" };

/** `errata.landing` as soma's config declares it, checked against the proposal front-matter grammar. */
export async function readErrataLandingRegistry(somaHome: string): Promise<Record<string, number>> {
  const registry = (await loadSomaConfig({ somaHome })).errata?.landing ?? {};
  for (const [repo, mapRoot] of Object.entries(registry)) {
    const row = proposalFrontMatterSchema.pick({ landing: true, map_root: true }).safeParse({ landing: repo, map_root: mapRoot });
    // A registry row is configuration: name the row, never its contents.
    if (!row.success) throw new Error(`Invalid errata.landing entry: ${repo}`);
  }
  return registry;
}

/** A turn's own words and tool calls, collapsed to one line and redacted like feedback. */
function turnExcerpt(entry: Record<string, unknown>, budget: number): string {
  const content = object(entry.message).content;
  const parts: string[] = [];
  if (typeof content === "string") parts.push(content);
  else if (Array.isArray(content)) {
    for (const raw of content) {
      const block = object(raw);
      if (block.type === "text" && typeof block.text === "string") parts.push(block.text);
      else if (block.type === "tool_use") {
        const input = object(block.input);
        const path = input.file_path ?? input.notebook_path ?? input.path;
        parts.push(typeof path === "string" ? `${String(block.name)} ${path}` : String(block.name));
      }
    }
  }
  return redactSomaFeedbackText(parts.join(" ")).replace(/\s+/gu, " ").trim().slice(0, budget);
}

/** The transcript a session's candidates named: capture keeps the path, the Errata keeps only the session. */
async function findTranscriptPath(somaHome: string, sessionId: string): Promise<string | undefined> {
  let found: { path: string; at: number } | undefined;
  for await (const line of streamEventLines(somaMemoryEventsPath(somaHome))) {
    const event = parseTelemetryEventLine(line);
    if (event?.kind !== "feedback.candidate") continue;
    const metadata = event.metadata ?? {};
    if (metadata.sessionId !== sessionId || typeof metadata.transcriptPath !== "string" || !metadata.transcriptPath.trim()) continue;
    const at = Date.parse(event.timestamp);
    if (found === undefined || at > found.at) found = { path: metadata.transcriptPath, at };
  }
  return found?.path;
}

function transcriptEntries(text: string): Record<string, unknown>[] {
  return text.split("\n").flatMap((line) => {
    if (!line.trim()) return [];
    try { return [object(JSON.parse(line))]; }
    catch (error) {
      // A transcript is a live file: a torn line is skipped, any other failure is real.
      if (error instanceof SyntaxError) return [];
      throw error;
    }
  });
}

function defaultReadTurn(somaHome: string): (sessionId: string, rejectedTurnUuid: string) => Promise<ErrataTurnEvidence | null> {
  const paths = new Map<string, string | null>();
  return async (sessionId, rejectedTurnUuid) => {
    if (!paths.has(sessionId)) paths.set(sessionId, (await findTranscriptPath(somaHome, sessionId)) ?? null);
    const path = paths.get(sessionId);
    if (path === null || path === undefined) return null;
    let text: string;
    try { text = await readFile(path, "utf8"); }
    catch (error) {
      if (isEnoent(error)) return null;
      throw error;
    }
    const entries = transcriptEntries(text).filter((entry) => entry.sessionId === undefined || entry.sessionId === sessionId);
    const index = entries.findIndex((entry) => entry.uuid === rejectedTurnUuid);
    if (index < 0) return null;
    const promptIndex = lastIndex(entries.slice(0, index), isPrompt);
    const excerpt = [
      ...(promptIndex >= 0 ? [`Principal asked: ${turnExcerpt(entries[promptIndex], ERRATA_PROPOSAL_PROMPT_MAX)}`] : []),
      `Delivered: ${turnExcerpt(entries[index], ERRATA_PROPOSAL_EXCERPT_MAX)}`,
    ].join("\n");
    const cwd = entries[index].cwd;
    return { sessionId, ...(typeof cwd === "string" && cwd.trim() ? { cwd } : {}), excerpt };
  };
}

/** Which repo a working directory belongs to. Only github.com answers in the `owner/repo` form the schema allows. */
async function defaultResolveRepo(cwd: string): Promise<string | undefined> {
  const outcome = await runCommand({ argv: ["git", "remote", "get-url", "origin"], timeoutSec: 30, cwd });
  if (outcome.exitCode !== 0) return undefined;
  const location = parseRemoteUrl(outcome.stdout.trim());
  return location === undefined ? undefined : location.host === GITHUB_DOTCOM ? location.path : undefined;
}

function proposalBody(verdict: ErrataProposalVerdict, cites: readonly string[]): string {
  const evidence = `Cites: ${cites.join(", ")}.`;
  return verdict.proposal_kind === "deterministic-check"
    ? [
      "## Deliverable", "", verdict.deliverable ?? "", "",
      "## Acceptance criteria", "", ...(verdict.criteria ?? []).map((criterion) => `- ${criterion}`), "",
      "## The miss", "", verdict.defect, "",
      "## The check that should have caught it", "", verdict.check ?? "", "",
      evidence,
    ].join("\n")
    : ["## Question", "", verdict.question ?? "", "", "## The miss", "", verdict.defect, "", evidence].join("\n");
}

/** A memory proposal's ref under `proposals/`: its own directory, so it is never read as a repo proposal. */
function memoryProposalRef(ref: string): string {
  return `memory/${ref}`;
}

/**
 * Draft the procedural memory note for a cluster that names no repository (node #1283). The
 * file's `landing` is not `owner/repo`, so `soma graph file-proposal` refuses it, and nothing
 * here writes under `memory/`. The note's exact bytes end the file, and `payload_hash` is
 * their SHA-256, so an approval can name exactly what would be written.
 */
async function planMemoryRule(
  deps: ErrataProposalDeps,
  input: ErrataMemoryRuleInput,
  members: readonly ErrataRecord[],
  generation: number,
  at: string,
): Promise<ErrataProposalPlan> {
  const verdict = await (deps.classifyMemoryRule ?? classifyErrataMemoryRuleWithClaude)(input);
  validateErrataMemoryRule(verdict, input);
  const title = verdict.title.trim();
  const rule = verdict.rule.trim();
  const recallWhen = verdict.recall_when.trim();
  const day = at.slice(0, 10);
  const note: SomaMemoryNote = {
    id: toNoteIdSlug(title, { fallback: "errata-rule" }),
    type: "procedural", created: day, last_verified: day, valid_until: null,
    provenance: "consolidation", trust: "assistant", source_of_truth: null, project: null,
    links: [], resurface_count: 0, hook: recallWhen,
    body: [`# ${title}`, "", rule, "", "## Recall When", "", recallWhen].join("\n"),
  };
  const payload = serializeMemoryNote(note);
  const fence = "~".repeat(Math.max(4, ...Array.from(payload.matchAll(/~+/g), (match) => match[0].length + 1)));
  const payloadHash = sha256Hex(payload);
  const checkpointId = errataCheckpointId(deps.cluster.key);
  const ref = `${checkpointId}-g${generation}`;
  const evidence = members.map((record) => ({ id: record.id, complaint_date: localDate("Europe/Zurich", new Date(record.complaintAt)) }));
  const frontMatter = Bun.YAML.stringify({
    landing: "memory",
    checkpoint: checkpointId,
    title,
    rule,
    recall_when: recallWhen,
    type: note.type,
    trust: note.trust,
    errata: evidence,
    payload_hash: payloadHash,
  }, null, 2).trimEnd();
  const content = [
    "---", frontMatter, "---", "",
    "## Evidence", "",
    ...evidence.map((row) => `- ${row.id}, complaint of ${row.complaint_date}`), "",
    "## Draft note", "",
    "Not applied. `payload_hash` is the SHA-256 of the lines between the fences, final newline included.", "",
    `${fence}markdown\n${payload}${fence}`, "",
  ].join("\n");
  const proposalPath = memoryProposalRef(ref);
  return {
    status: "propose-memory", ref, envelopeRef: proposalEnvelopeRef(proposalPath), generation, payloadHash,
    path: join(deps.somaHome, "proposals", `${proposalPath}.md`), content,
    event: { kind: "memory-proposed", clusterId: deps.cluster.id, ref, generation, payloadHash, at },
  };
}

/**
 * Read one ripe cluster and decide what it is owed, writing nothing (soma#785 Q22). The
 * landing repo comes from evidence before any model runs: a close receipt names its repo,
 * otherwise the rejected turn's working directory does. A repo `errata.landing` does not
 * register is reported rather than proposed, and costs no inference; a cluster that names no
 * repo at all is drafted as a memory rule instead (node #1283). A repo draft is validated
 * twice: as a verdict, and again as the file `soma graph file-proposal` will read.
 */
export async function planClusterProposal(deps: ErrataProposalDeps): Promise<ErrataProposalPlan> {
  const now = deps.now ?? (() => new Date());
  const events = [...(await ledgerReader(deps)())];
  const registry = deps.landing ?? await readErrataLandingRegistry(deps.somaHome);
  const decision = proposalDecision(foldClusterHistory(events, deps.cluster), registry);
  if (decision.action === "wait") return { status: "waiting" };

  const members = (deps.members ?? foldLedger(events).records
    .filter((record) => record.clusterId === deps.cluster.id && record.status === "active"))
    .slice().sort((a, b) => errataNumber(a.id) - errataNumber(b.id));
  if (members.length === 0) throw new Error(`Errata cluster ${deps.cluster.id} has no active member.`);

  const readTurn = deps.readTurn ?? defaultReadTurn(deps.somaHome);
  const resolveRepo = deps.resolveRepo ?? defaultResolveRepo;
  const turns = new Map<string, ErrataTurnEvidence | null>();
  const workingDirs = new Set<string>();
  let landing = members.flatMap((record) => record.passedBy?.kind === "close-receipt" ? [record.passedBy.repo] : []).at(0);
  for (const record of members.slice(0, ERRATA_PROPOSAL_TURN_MAX)) {
    if (turns.has(record.id)) continue;
    const turn = await readTurn(record.sessionId, record.rejectedTurnUuid);
    turns.set(record.id, turn);
    if (turn?.cwd === undefined) continue;
    workingDirs.add(turn.cwd);
    landing ??= await resolveRepo(turn.cwd);
  }

  const at = now().toISOString();
  const mapRoot = landing === undefined ? undefined : registry[landing];
  if (landing !== undefined && mapRoot === undefined) {
    return { status: "unroutable", repo: landing, event: { kind: "unroutable", clusterId: deps.cluster.id, repo: landing, at } };
  }

  const draftInput: ErrataMemoryRuleInput = {
    cluster: clusterKeySpelling(deps.cluster.key),
    members: members.map((record) => ({
      id: record.id,
      complaint: redactSomaFeedbackText(record.complaint),
      artifacts: record.artifacts,
      passedBy: passedBySpelling(record.passedBy),
    })),
    sessions: members.flatMap((record) => {
      const turn = turns.get(record.id);
      return turn ? [{ errataId: record.id, sessionId: record.sessionId, excerpt: turn.excerpt }] : [];
    }),
    // Reject known private roots as well as the local path forms the validator checks.
    privateStrings: [deps.somaHome, ...workingDirs],
  };
  if (landing === undefined) return planMemoryRule(deps, draftInput, members, decision.generation, at);

  const input: ErrataProposalInput = { ...draftInput, landing };
  const verdict = await (deps.classify ?? classifyErrataProposalWithClaude)(input);
  // The draft is untrusted content even through an injected classifier.
  validateErrataProposal(verdict, input);

  const checkpointId = errataCheckpointId(deps.cluster.key);
  const ref = `${checkpointId}-g${decision.generation}`;
  const cites = members.map((record) => record.id);
  const frontMatter = proposalFrontMatterSchema.safeParse({
    proposal_kind: verdict.proposal_kind,
    landing,
    map_root: mapRoot,
    title: verdict.title,
    checkpoint: checkpointId,
    cites,
  });
  if (!frontMatter.success) {
    const fields = frontMatter.error.issues.map((issue) => issue.path.join(".") || "front-matter").join(", ");
    throw new Error(`Errata proposal ${ref} fails the proposal schema: ${fields}`);
  }
  const content = `---\n${Bun.YAML.stringify(frontMatter.data).trimEnd()}\n---\n\n${proposalBody(verdict, cites)}\n`;
  // The parser `soma graph file-proposal` runs on approve: a file it would refuse is never written.
  parseProposal(ref, content);
  return {
    status: "propose", ref, envelopeRef: proposalEnvelopeRef(ref), generation: decision.generation, proposalKind: verdict.proposal_kind,
    path: join(deps.somaHome, "proposals", `${ref}.md`), content,
    event: { kind: "proposed", clusterId: deps.cluster.id, ref, generation: decision.generation, landing, proposalKind: verdict.proposal_kind, at },
  };
}

async function writeFileAtomic(path: string, content: string): Promise<void> {
  await mkdir(dirname(path), { recursive: true, mode: 0o700 });
  const temporary = `${path}.${randomUUID()}.tmp`;
  try {
    await writeFile(temporary, content, { flag: "wx", mode: 0o600 });
    await rename(temporary, path);
  } finally { await rm(temporary, { force: true }); }
}

/** The file first, then the event: a write that dies midway leaves the cluster unproposed, so the next run retries. */
export async function commitClusterProposal(
  plan: Exclude<ErrataProposalPlan, { status: "waiting" }>,
  deps: Pick<ErrataProposalDeps, "somaHome" | "appendEvent">,
): Promise<void> {
  const append = deps.appendEvent ?? ((event: ErrataEvent) => writeEvent(deps.somaHome, event));
  if (plan.status === "propose" || plan.status === "propose-memory") {
    await writeFileAtomic(plan.path, plan.content);
  }
  await append(plan.event);
}

/**
 * Propose one ripe cluster: draft it, write the file under `<soma-home>/proposals/`, and
 * append the mint to the ledger. Triage calls the plan and commit halves apart, so every
 * draft of a batch is judged before any of them is written, as themes are.
 */
export async function proposeFromCluster(deps: ErrataProposalDeps): Promise<ErrataProposalResult> {
  const plan = await planClusterProposal(deps);
  if (plan.status === "waiting") return plan;
  await commitClusterProposal(plan, deps);
  if (plan.status === "unroutable") return { status: "unroutable", repo: plan.repo };
  const { ref, envelopeRef, path, generation } = plan;
  return plan.status === "propose-memory"
    ? { status: "memory-proposed", ref, envelopeRef, path, generation, payloadHash: plan.payloadHash }
    : { status: "proposed", ref, envelopeRef, path, generation, proposalKind: plan.proposalKind };
}

/**
 * The waiting result for clusters whose landing repo is not registered (soma#903 D11, #842):
 * one private file naming each of them, carried as the run's `result_ref`.
 */
export function unroutableReportText(date: string, rows: { cluster: string; repo: string | null }[]): string {
  return [
    `# Errata proposals without a landing map — ${date}`,
    "",
    "These ripe Errata clusters were found without a landing map under `errata.landing` in",
    "`<soma-home>/config.yaml`, so no fix was proposed at that time. If the map is still",
    "missing, register the repo and its map root, or settle the check another way.",
    "",
    ...rows.map((row) => `- \`${row.cluster}\` — ${row.repo === null ? "the cluster's sessions name no repo." : `repo \`${row.repo}\` had no registered map.`}`),
    "",
  ].join("\n");
}

export interface ErrataProposalRun {
  /** Envelope refs of the proposals this run minted, in cluster order. */
  refs: string[];
  proposed: number;
  unroutable: number;
}

/** Three Claude subprocesses at most, including transcript and ledger reads for their plans. */
const ERRATA_PROPOSAL_CONCURRENCY = 3;

async function planClusterProposals(deps: Omit<ErrataProposalDeps, "cluster">, clusters: readonly ErrataCluster[]): Promise<ErrataProposalPlan[]> {
  const plans = new Array<ErrataProposalPlan>(clusters.length);
  let next = 0;
  let failure: { error: unknown } | undefined;
  await Promise.all(Array.from({ length: Math.min(ERRATA_PROPOSAL_CONCURRENCY, clusters.length) }, async () => {
    while (failure === undefined && next < clusters.length) {
      const index = next++;
      try { plans[index] = await planClusterProposal({ ...deps, cluster: clusters[index] }); }
      catch (error) { failure ??= { error }; }
    }
  }));
  // Settle every in-flight plan before releasing the triage lock on a refused draft.
  if (failure !== undefined) throw failure.error;
  return plans;
}

function deliveryDirectory(somaHome: string, kind: "proposal" | "unroutable"): string {
  return join(somaHome, "memory", "STATE", "errata", `${kind}-deliveries`);
}

async function deliveredIds(directory: string): Promise<Set<string>> {
  let delivered: string[];
  try { delivered = await readdir(directory); }
  catch (error) {
    if (!isEnoent(error)) throw error;
    delivered = [];
  }
  return new Set(delivered.filter((name) => name.endsWith(".delivered")).map((name) => name.slice(0, -".delivered".length)));
}

/** A committed mint is pending until delivery is acknowledged, independently of drafting. */
async function pendingProposalRefs(somaHome: string, events: readonly ErrataEvent[]): Promise<{ ref: string; envelopeRef: string }[]> {
  const acknowledged = await deliveredIds(deliveryDirectory(somaHome, "proposal"));
  for (const event of events) {
    if (isAnswerEvent(event)) acknowledged.add(event.ref);
  }
  return events.flatMap((event) => {
    if ((event.kind !== "proposed" && event.kind !== "memory-proposed") || acknowledged.has(event.ref)) return [];
    const path = event.kind === "memory-proposed" ? memoryProposalRef(event.ref) : event.ref;
    return [{ ref: event.ref, envelopeRef: proposalEnvelopeRef(path) }];
  });
}

async function acknowledgeDelivery(directory: string, ids: readonly string[]): Promise<void> {
  if (ids.length === 0) return;
  await mkdir(directory, { recursive: true, mode: 0o700 });
  for (const id of ids) {
    await writeFile(join(directory, `${id}.delivered`), "", { mode: 0o600 });
  }
}

/** Recover notices from their mints, even if the original run never wrote its summary. */
async function pendingUnroutableReport(somaHome: string, events: readonly ErrataEvent[], now: () => Date): Promise<{ ids: string[]; resultRef?: string }> {
  const acknowledged = await deliveredIds(deliveryDirectory(somaHome, "unroutable"));
  const lastMints = new Map<string, Extract<ErrataEvent, { kind: "proposed" | "memory-proposed" | "unroutable" }>>();
  // The ledger position distinguishes repeated notices even when their timestamps coincide.
  const pending = events.flatMap((event, index) => {
    if (event.kind === "proposed" || event.kind === "memory-proposed" || event.kind === "unroutable") lastMints.set(event.clusterId, event);
    if (event.kind !== "unroutable") return [];
    const id = sha256Hex(JSON.stringify([index, event.clusterId, event.repo, event.at]));
    return acknowledged.has(id) ? [] : [{ id, event }];
  });
  if (pending.length === 0) return { ids: [] };
  const ledger = foldLedger(events);
  const checkpoints = new Map(ledger.clusters.map((cluster) => [cluster.id, errataCheckpointId(cluster.key)]));
  const rows = new Map<string, { cluster: string; repo: string | null }>();
  const addRow = (clusterId: string, repo: string | null) => {
    const cluster = checkpoints.get(clusterId) ?? clusterId;
    rows.set(JSON.stringify([clusterId, repo]), { cluster, repo });
  };
  // Keep the daily summary useful by including clusters still waiting, as well as every
  // undelivered notice (which may have since gained a registered map or lost its members).
  for (const cluster of activeClusters(ledger)) {
    const mint = lastMints.get(cluster.id);
    if (mint?.kind === "unroutable") addRow(cluster.id, mint.repo);
  }
  for (const { event } of pending) addRow(event.clusterId, event.repo);
  const day = localDate("Europe/Zurich", now());
  const filename = `errata-unroutable-${day}.md`;
  const path = join(somaHome, "outputs", filename);
  await writeFileAtomic(path, unroutableReportText(day, [...rows.values()]));
  return { ids: pending.map(({ id }) => id), resultRef: `soma:outputs/${filename}` };
}

/**
 * Propose every ripe cluster of a triage run. Every cluster is planned before any file is
 * written, so one refused draft leaves the whole batch for the next run instead of half of
 * it on disk. Committed mints remain pending until the run's delivery step acknowledges
 * their proposal refs or unroutable summary.
 */
async function proposeRipeClusters(
  deps: Omit<ErrataProposalDeps, "cluster">,
  clusters: readonly ErrataCluster[],
): Promise<ErrataProposalRun> {
  const run: ErrataProposalRun = { refs: [], proposed: 0, unroutable: 0 };
  if (clusters.length === 0) return run;
  const plans = await planClusterProposals(deps, clusters);
  for (const plan of plans) {
    if (plan.status === "waiting") continue;
    await commitClusterProposal(plan, deps);
    if (plan.status === "unroutable") {
      run.unroutable++;
      continue;
    }
    run.proposed++;
    run.refs.push(plan.envelopeRef);
  }
  return run;
}

export interface ErrataTriageDeps extends RunLedgerDeps, Pick<ErrataProposalDeps, "landing" | "readTurn" | "resolveRepo" | "classifyMemoryRule"> {
  somaHome: string;
  now?: () => Date;
  readEvents?: () => Promise<readonly SomaMemoryEvent[]>;
  classify?: (redactedText: string) => Promise<ErrataTriageVerdict>;
  classifyTheme?: ErrataClusterDeps["classifyTheme"];
  link?: (candidate: ErrataCandidate) => Promise<ErrataLinkResult>;
  readCloseReceipts?: ErrataLinkDeps["readCloseReceipts"];
  append?: (input: ErrataInput) => Promise<ErrataRecord>;
  readJudgments?: () => Promise<{ records: JudgmentRecord[]; malformed: number }>;
  recordJudgment?: (record: JudgmentRecord) => Promise<boolean>;
  /** An injected publisher returning void acknowledges delivery; otherwise the funnel's status applies. */
  publishRun?: (input: RunFinishedInput) => Promise<RunFinishedResult> | Promise<void>;
  /** Draft judge for a ripe cluster; the other proposal seams are inherited from `ErrataProposalDeps`. */
  classifyProposal?: (input: ErrataProposalInput) => Promise<ErrataProposalVerdict>;
}

export interface ErrataTriageResult {
  outcome: "succeeded" | "failed";
  promoted: number;
  dropped: number;
  skipped: number;
  unlinkable: number;
  /** Errata assigned a cluster by this run, and ripe clusters after it (soma#785 Q15/Q16). */
  clustered: number;
  ripe: number;
  /** Proposal files this run minted, and ripe clusters it reported without a landing map (node #852). */
  proposed: number;
  unroutable: number;
  detailRef: string;
}

async function readFeedbackCandidates(somaHome: string, options: { strict?: boolean } = {}): Promise<SomaMemoryEvent[]> {
  const events: SomaMemoryEvent[] = [];
  // Include rotated segments; a narrow recent-events limit would silently lose candidates.
  for await (const line of streamEventLines(somaMemoryEventsPath(somaHome))) {
    const event = parseTelemetryEventLine(line);
    if (options.strict && line.trim() !== "" && event === undefined) throw new Error("Invalid feedback event ledger line.");
    if (event?.kind === "feedback.candidate") events.push(event);
  }
  return events;
}

/** One autonomous job. Classifier failure commits no verdicts, including explicit markers. */
export async function runErrataTriage(deps: ErrataTriageDeps): Promise<ErrataTriageResult> {
  const now = deps.now ?? (() => new Date());
  const startedAt = now().toISOString();
  const runId = randomUUID();
  const detailRef = join(deps.somaHome, "memory", "STATE", "errata", "triage-runs", `${runId}.json`);
  const result: ErrataTriageResult = { outcome: "succeeded", promoted: 0, dropped: 0, skipped: 0, unlinkable: 0, clustered: 0, ripe: 0, proposed: 0, unroutable: 0, detailRef };
  try {
    await withLedgerLock(deps.somaHome, async () => {
      const ledger = await (deps.readJudgments ?? (() => readJudgments(deps.somaHome, { caller: "errata-triage" })))();
      if (ledger.malformed !== 0) throw new Error("Errata judgment ledger is malformed.");
      const seen = new Set(ledger.records.filter((record) => record.caller === "errata-triage")
        .map((record) => record.decision.eventId));
      const staged: { event: SomaMemoryEvent; text: string; verdict: ErrataTriageVerdict; backend: string; latencyMs: number }[] = [];
      for (const event of await (deps.readEvents ?? (() => readFeedbackCandidates(deps.somaHome)))()) {
        if (event.kind !== "feedback.candidate" || seen.has(event.id)) continue;
        seen.add(event.id);
        const metadata = event.metadata ?? {};
        if (metadata.actor !== "interactive" || typeof metadata.redactedExcerpt !== "string" || !metadata.redactedExcerpt.trim()) {
          result.skipped++;
          continue;
        }
        const text = redactSomaFeedbackText(metadata.redactedExcerpt).trim();
        const explicit = text.startsWith("errata:");
        const before = now().getTime();
        const verdict = explicit
          ? { verdict: "promote" as const, reason: "Explicit Errata marker.", backendVersion: "1" }
          : await (deps.classify ?? classifyErrataWithClaude)(text);
        validateErrataVerdict(verdict);
        staged.push({ event, text, verdict, backend: explicit ? "explicit-marker" : "claude-p", latencyMs: Math.max(0, now().getTime() - before) });
      }
      for (const { event, text, verdict, backend, latencyMs } of staged) {
        let status: "promoted" | "dropped" | "unlinkable" = "dropped";
        let errataId: string | undefined;
        if (verdict.verdict === "promote") {
          const metadata = event.metadata ?? {};
          if (typeof metadata.sessionId !== "string" || !metadata.sessionId.trim()
            || typeof metadata.transcriptPath !== "string" || !metadata.transcriptPath.trim()) {
            status = "unlinkable";
          } else {
            const candidate = { sessionId: metadata.sessionId, transcriptPath: metadata.transcriptPath, timestamp: event.timestamp, complaint: text };
            const linked = await (deps.link ?? ((candidate) => linkErrataCandidate({
              candidate, somaHome: deps.somaHome,
              // A local batch cannot establish graph-receipt session attribution.
              readCloseReceipts: deps.readCloseReceipts ?? (() => Promise.resolve(null)),
            })))(candidate);
            if (linked.status === "unlinkable") status = "unlinkable";
            else {
              // Recover an append whose judgment write failed, without duplicating the rejection.
              const existing = deps.append ? undefined : (await readErrata(deps.somaHome, { all: true })).find((record) =>
                record.sessionId === linked.errata.sessionId && record.rejectedTurnUuid === linked.errata.rejectedTurnUuid
                && record.complaintAt === linked.errata.complaintAt && record.complaint === linked.errata.complaint);
              const record = existing ?? await (deps.append ?? ((input) => appendErrata(deps.somaHome, input)))(linked.errata);
              errataId = record.id;
              status = "promoted";
            }
          }
        }
        result[status === "promoted" ? "promoted" : status === "dropped" ? "dropped" : "unlinkable"]++;
        const recorded = await (deps.recordJudgment ?? ((record) => recordJudgment(deps.somaHome, record)))({
          v: 1, ts: now().toISOString(), caller: "errata-triage", substrate: event.substrate,
          inputSha256: hashJudgmentInput(text), backend, backendVersion: verdict.backendVersion,
          decision: { verdict: verdict.verdict, reason: redactSomaFeedbackText(verdict.reason), eventId: event.id, status,
            ...(errataId ? { errataId } : {}) },
          latencyMs,
        });
        if (!recorded) throw new Error("Errata judgment could not be recorded.");
      }
      // Clustering runs after every promotion of this batch so a pair promoted together shares a key without a judge.
      const clustered = await clusterErrata({ somaHome: deps.somaHome, now, classifyTheme: deps.classifyTheme, recordJudgment: deps.recordJudgment });
      result.clustered = clustered.clustered;
      const ripe = clustered.clusters.filter((cluster) => cluster.status === "ripe");
      result.ripe = ripe.length;
      if (ripe.length === 0) return;
      // Proposals follow clustering, so a cluster this batch made ripe is drafted in the same run.
      const proposals = await proposeRipeClusters({
        somaHome: deps.somaHome, now, landing: deps.landing ?? await readErrataLandingRegistry(deps.somaHome),
        readTurn: deps.readTurn, resolveRepo: deps.resolveRepo, classify: deps.classifyProposal,
        classifyMemoryRule: deps.classifyMemoryRule,
      }, ripe);
      result.proposed = proposals.proposed;
      result.unroutable = proposals.unroutable;
    }, ".triage-lock");
  } catch {
    // Neither subprocess output nor complaint text belongs in CLI logs or the run report.
    result.outcome = "failed";
  }
  const endedAt = now().toISOString();
  // Serialize summaries, pending snapshots and acknowledgments across overlapping jobs.
  // A failed batch/report keeps every committed mint pending for a later successful run.
  return withLedgerLock(deps.somaHome, async () => {
    let notices: { ids: string[]; resultRef?: string } = { ids: [] };
    let events: readonly ErrataEvent[] = [];
    if (result.outcome === "succeeded") {
      try {
        events = await readEvents(deps.somaHome);
        notices = await pendingUnroutableReport(deps.somaHome, events, now);
      }
      catch (error) {
        // Keep private filesystem details out of reports; the ledger retains every notice.
        if (!(error instanceof Error)) throw error;
        result.outcome = "failed";
      }
    }
    try {
      await mkdir(join(deps.somaHome, "memory", "STATE", "errata", "triage-runs"), { recursive: true, mode: 0o700 });
      await writeFile(detailRef, `${JSON.stringify({ ...result, runId, startedAt, endedAt })}\n`, { mode: 0o600 });
    } catch { result.outcome = "failed"; }
    const pendingRefs = result.outcome === "succeeded" ? await pendingProposalRefs(deps.somaHome, events) : [];
    const report: RunFinishedInput = {
      kind: "job", ref: "errata-triage", runId, startedAt, endedAt, outcome: result.outcome, detailRef,
      // myelin takes both fields only on a run that succeeded, so a failed run carries neither.
      ...(result.outcome === "succeeded" && notices.resultRef !== undefined ? { resultRef: notices.resultRef } : {}),
      ...(pendingRefs.length > 0 ? { proposalRefs: pendingRefs.map((pending) => pending.envelopeRef) } : {}),
    };
    const delivery = await (deps.publishRun ?? ((input) => publishRunFinished(input, {
      somaHome: deps.somaHome, substrate: "custom", env: deps.env, publish: deps.publishRunFinished,
    })))(report);
    if (delivery === undefined || delivery === "published" || delivery === "spooled") {
      await acknowledgeDelivery(deliveryDirectory(deps.somaHome, "proposal"), pendingRefs.map((pending) => pending.ref));
      if (report.resultRef !== undefined) await acknowledgeDelivery(deliveryDirectory(deps.somaHome, "unroutable"), notices.ids);
    }
    return result;
  }, ".proposal-delivery-lock");
}
