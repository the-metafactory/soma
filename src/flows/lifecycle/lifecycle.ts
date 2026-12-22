import { execFile } from "node:child_process";
import type { Dirent } from "node:fs";
import { mkdir, readdir, readFile, stat, writeFile } from "node:fs/promises";
import { homedir } from "node:os";
import { dirname, join } from "node:path";
import { promisify } from "node:util";
import { listAlgorithmRunSummaries, listIndexedAlgorithmRunSummaries, readAlgorithmRunById, writeAlgorithmRun } from "../../algorithm/algorithm-store";
import { defaultSomaHome, isEnoent, somaHomeFromEnv } from "../../core/index";
import { appendAlgorithmProvenance } from "../../algorithm/algorithm-provenance";
import { buildLearningReadback } from "./learning-readback";
import { appendSomaMemoryEvent } from "../../events/index";
import { reprojectSubstrateMemoryProjection } from "./memory-projection-reproject";
import { repairProjectedArtifacts } from "../../substrates/projection-self-repair";
import type { SomaLifecycleOptions } from "../../substrates/types";
import { getProjectionRepairProvider, getSessionEndTranscriptHandler } from "../../home/lifecycle-registry";
import { loadSomaProfile, normalizeSomaWorkRegistryArtifacts, upsertSomaCurrentWorkPointer } from "../../home/index";
import { SECTION_NAME_MAP, getCriteria, getGoal } from "../../vsa/index";
import { getRunPhase } from "../../algorithm/algorithm-lifecycle";
import {
  applyVsaUpdate,
  checkCompleteness,
  getActiveVsa,
  readVsa,
  type VsaUpdateEntry,
} from "../../vsa/index";
import type { SubstrateId } from "../../core/types";
import type { AlgorithmWorkIndex, VsaUpdatePayload, SomaLifecycleResult, SomaStartupContext } from "./types";
import type { AlgorithmRun, AlgorithmRunSummary } from "../../algorithm/types";
import type { VerificationStateArtifact } from "../../vsa/index";

const execFileAsync = promisify(execFile);

export function resolveSomaHome(options: SomaLifecycleOptions = {}): string {
  return defaultSomaHome(options);
}

/** Where a scratch soma home's substrate writes land when no home dir is pinned. */
export const SCRATCH_SUBSTRATE_HOME_DIRNAME = ".substrate-home";

/**
 * Explicit Soma homes keep substrate writes inside themselves unless a caller
 * also pins homeDir. The CLI supplies that binding for installed legacy hooks;
 * new hooks pass it explicitly. No path spelling implies a live installation.
 */
export function resolveLifecycleHomeDir(options: SomaLifecycleOptions = {}): string | undefined {
  if (options.homeDir !== undefined) return options.homeDir;
  // SOMA_HOME names a home as explicitly as the flag, so it isolates substrate writes the same way.
  if (options.somaHome === undefined && somaHomeFromEnv() === undefined) return undefined;
  return join(defaultSomaHome({ somaHome: options.somaHome }), SCRATCH_SUBSTRATE_HOME_DIRNAME);
}

function substrate(options: SomaLifecycleOptions): SubstrateId {
  return options.substrate ?? "custom";
}

export interface DeriveSessionNameInput {
  sessionId: string;
  activeVsaSlug?: string;
  activeVsaGoal?: string;
  cwd?: string;
  gitBranch?: string;
}

export interface DerivedSessionName {
  slug: string;
  sessionName: string;
  task?: string;
}

const UNINTERESTING_BRANCHES = new Set(["", "main", "master", "head", "trunk", "develop"]);

function lastPathSegment(value: string): string {
  const segments = value.split(/[/\\]+/u).filter((segment) => segment.length > 0);
  return segments[segments.length - 1] ?? "";
}

/**
 * Choose a human-meaningful session name, preferring (1) the active VSA slug
 * so sessions align with the goal-derived `memory/WORK/{slug}` names, then
 * (2) the working directory basename plus a non-default git branch, and
 * finally (3) the legacy `session <uuid>` fallback. Pure: git/VSA lookups
 * happen in the caller and are passed in.
 *
 * Names are not unique keys: concurrent sessions sharing a long-lived
 * project VSA (or the same cwd) derive the same slug. `upsertSomaWorkRegistry`
 * resolves the collision — the first session keeps the clean slug and later
 * ones get a `-<sessionId>` suffix via `uniqueSessionSlug` — so the name
 * groups by project/repo while each session keeps its own entry (keyed by
 * `sessionUUID`).
 */
export function deriveSessionName(input: DeriveSessionNameInput): DerivedSessionName {
  const vsaSlug = input.activeVsaSlug?.trim();
  if (vsaSlug !== undefined && vsaSlug.length > 0) {
    const goal = input.activeVsaGoal?.trim();
    return {
      slug: vsaSlug,
      sessionName: vsaSlug,
      ...(goal !== undefined && goal.length > 0 ? { task: goal } : {}),
    };
  }

  const base = input.cwd === undefined ? "" : lastPathSegment(input.cwd.trim());
  if (base.length > 0) {
    const branch = input.gitBranch?.trim();
    const useBranch = branch !== undefined && branch.length > 0 && !UNINTERESTING_BRANCHES.has(branch.toLowerCase());
    const name = useBranch ? `${base}/${branch}` : base;
    return { slug: name, sessionName: name };
  }

  return {
    slug: `session ${input.sessionId}`,
    sessionName: `session ${input.sessionId}`,
    task: `Session ${input.sessionId}`,
  };
}

/** A lifecycle note for the event summary: empty when there is nothing to report. */
function lifecycleNote(failure: string | undefined): string {
  return failure === undefined ? "" : ` | ${failure}`;
}

/**
 * A short description of a failure for a lifecycle note: the errno code when
 * there is one (it carries the meaning without a machine path), else the capped
 * message.
 */
function failureSummary(error: unknown): string {
  const code = error instanceof Error && "code" in error ? error.code : undefined;
  if (typeof code === "string" && code !== "") return code;
  const message = error instanceof Error ? error.message : String(error);
  return message.length > 120 ? `${message.slice(0, 120)}…` : message;
}

/**
 * The ordinary "no branch here" outcomes of the git probe: `git` is not on PATH
 * (ENOENT), git itself refused (a numeric exit status: not a repository, no
 * commits yet), or the probe hit its timeout (killed).
 */
function isGitProbeNonAnswer(error: unknown): boolean {
  if (isEnoent(error)) return true;
  const code = error instanceof Error && "code" in error ? error.code : undefined;
  const killed = error instanceof Error && "killed" in error && error.killed === true;
  return typeof code === "number" || killed;
}

/**
 * Best-effort git branch detection for `cwd`. A non-answer yields undefined. A
 * probe that could not run at all is reported rather than hidden — the session
 * name still falls back, because the branch is decoration, not a decision.
 */
async function detectGitBranch(cwd: string | undefined): Promise<string | undefined> {
  if (cwd === undefined || cwd.trim().length === 0) return undefined;
  try {
    const { stdout } = await execFileAsync("git", ["-C", cwd, "rev-parse", "--abbrev-ref", "HEAD"], {
      timeout: 1000,
      windowsHide: true,
    });
    const branch = stdout.trim();
    return branch.length > 0 && branch !== "HEAD" ? branch : undefined;
  } catch (error) {
    if (!isGitProbeNonAnswer(error)) {
      console.warn(`Soma lifecycle: the git branch probe could not run, so the session name has no branch: ${failureSummary(error)}`);
    }
    return undefined;
  }
}

async function resolveSessionName(
  options: SomaLifecycleOptions,
  active: { slug: string; isa: VerificationStateArtifact } | null,
): Promise<DerivedSessionName> {
  const sessionId = options.sessionId ?? "";
  const gitBranch = active === null ? options.gitBranch ?? (await detectGitBranch(options.cwd)) : undefined;
  return deriveSessionName({
    sessionId,
    activeVsaSlug: active?.slug,
    activeVsaGoal: active === null ? undefined : getGoal(active.isa) ?? undefined,
    cwd: options.cwd,
    gitBranch,
  });
}

/**
 * Recent markdown notes from `root`, newest first. A tree that does not exist yet
 * is the ordinary "no notes" case. Any other failure leaves that section unread,
 * and the section says so instead of reading as an empty one.
 */
async function readRecentMarkdown(root: string, limit: number, label: string): Promise<string[]> {
  let entries: Dirent[];
  try {
    entries = await readdir(root, { withFileTypes: true });
  } catch (error) {
    if (isEnoent(error)) return [];
    return [`(unreadable: ${label} could not be listed — ${failureSummary(error)}; this is not an empty section)`];
  }
  const files = await Promise.all(
    entries
      .filter((entry) => entry.isFile() && entry.name.endsWith(".md"))
      .map(async (entry) => {
        const path = join(root, entry.name);
        const content = await readFile(path, "utf8");
        const title = content
          .split("\n")
          .find((line) => line.startsWith("# "))
          ?.slice(2)
          .trim();

        return {
          path,
          title: title === "" || title === undefined ? entry.name : title,
        };
      }),
  );

  return files
    .sort((a, b) => b.path.localeCompare(a.path))
    .slice(0, limit)
    .map((file) => `${file.title} (${file.path})`);
}

function renderRunSummary(summary: AlgorithmRunSummary): string {
  return `- ${summary.id}: ${summary.phase.toUpperCase()} ${summary.progress} ${summary.effort} - ${summary.goal}`;
}

function renderStartupContext(input: {
  assistantName: string;
  principalName: string;
  mission?: string;
  activeRuns: AlgorithmRunSummary[];
  recentLearnings: string[];
  relationshipNotes: string[];
}): string {
  return [
    "# Soma Startup Context",
    "",
    `Assistant: ${input.assistantName}`,
    `Principal: ${input.principalName}`,
    input.mission ? `Mission: ${input.mission}` : undefined,
    "",
    "## Active Algorithm Runs",
    input.activeRuns.length > 0 ? input.activeRuns.map(renderRunSummary).join("\n") : "No active Algorithm runs.",
    "",
    "## Recent Learning",
    input.recentLearnings.length > 0 ? input.recentLearnings.map((item) => `- ${item}`).join("\n") : "No recent learning artifacts.",
    "",
    "## Relationship Notes",
    input.relationshipNotes.length > 0 ? input.relationshipNotes.map((item) => `- ${item}`).join("\n") : "No recent relationship notes.",
    "",
    "## Operating Contract",
    "- Use active Algorithm runs as the work-state source of truth.",
    "- Create or update Algorithm runs for substantial work.",
    "- Preserve verification evidence before declaring criteria complete.",
    "- Write durable observations through Soma memory, not substrate-local scratch files.",
  ]
    .filter((line): line is string => line !== undefined)
    .join("\n");
}

export async function buildSomaStartupContext(options: SomaLifecycleOptions = {}): Promise<SomaStartupContext> {
  const somaHome = resolveSomaHome(options);
  const timestamp = options.timestamp ?? new Date().toISOString();
  const profile = await loadSomaProfile(somaHome);
  const summaries = await listIndexedAlgorithmRunSummaries({ somaHome });
  const activeRuns = summaries.filter((run) => run.phase !== "complete").slice(0, 8);
  const recentLearnings = await readRecentMarkdown(join(somaHome, "memory/LEARNING"), 8, "memory/LEARNING");
  const relationshipNotes = await readRecentMarkdown(join(somaHome, "memory/RELATIONSHIP"), 8, "memory/RELATIONSHIP");
  const context = renderStartupContext({
    assistantName: profile.assistant.displayName ?? profile.assistant.name,
    principalName: profile.principal.preferredName ?? profile.principal.name,
    mission: profile.purpose.mission,
    activeRuns,
    recentLearnings,
    relationshipNotes,
  });

  return {
    somaHome,
    timestamp,
    substrate: substrate(options),
    sessionId: options.sessionId,
    context,
    activeRuns,
    recentLearnings,
    relationshipNotes,
  };
}

export async function writeAlgorithmWorkIndex(options: SomaLifecycleOptions = {}): Promise<{ path: string; activePath: string; index: AlgorithmWorkIndex }> {
  const somaHome = resolveSomaHome(options);
  const timestamp = options.timestamp ?? new Date().toISOString();
  const scanStartedAt = new Date().toISOString();
  const runs = await listIndexedAlgorithmRunSummaries({ somaHome });
  const index: AlgorithmWorkIndex = {
    updatedAt: timestamp,
    scanStartedAt,
    runs,
  };
  const path = join(somaHome, "memory/STATE/algorithm-work-index.json");
  const activePath = join(somaHome, "memory/STATE/active-algorithm-run.json");

  await mkdir(dirname(path), { recursive: true });
  await writeFile(path, `${JSON.stringify(index, null, 2)}\n`, "utf8");
  await writeFile(activePath, `${JSON.stringify(runs.find((run) => run.phase !== "complete") ?? null, null, 2)}\n`, "utf8");

  return { path, activePath, index };
}

function completedLearningContent(run: AlgorithmRun, timestamp: string): string {
  return [
    `# Algorithm Learning: ${run.id}`,
    "",
    `Captured: ${timestamp}`,
    `Run: ${run.id}`,
    `Goal: ${getGoal(run.vsa) ?? ""}`,
    `Effort: ${run.effort}`,
    "",
    `## ${SECTION_NAME_MAP.criteria}`,
    ...getCriteria(run.vsa).map((criterion) => `- [${criterion.status === "passed" ? "x" : " "}] ${criterion.id}: ${criterion.text}`),
    "",
    "## Verification",
    ...(run.verification.length > 0 ? run.verification.map((entry) => `- ${entry.timestamp} ${entry.text}`) : ["No verification entries recorded."]),
    "",
    "## Learning",
    ...(run.learning.length > 0 ? run.learning.map((entry) => `- ${entry.timestamp} ${entry.text}`) : ["No learning entries recorded."]),
    "",
    "## Meta-Reflection",
    ...(run.metaReflection.length > 0 ? run.metaReflection.flatMap(renderMetaReflectionLines) : ["No meta-reflection recorded."]),
  ].join("\n");
}

function renderMetaReflectionLines(reflection: AlgorithmRun["metaReflection"][number]): string[] {
  const { currentStateFloor, learnGateClean, completeness } = reflection.gatesFired;
  const lines = [
    `- ${reflection.timestamp} [${reflection.phase}] gates: currentStateFloor=${currentStateFloor}, learnGateClean=${learnGateClean}, completeness=${completeness}`,
  ];
  const { missedEarlyStep, missedVerifyOrParallel, highestValueMove } = reflection.smarterRun;
  if (missedEarlyStep) lines.push(`  - missed-early-step: ${missedEarlyStep}`);
  if (missedVerifyOrParallel) lines.push(`  - missed-verify-or-parallel: ${missedVerifyOrParallel}`);
  if (highestValueMove) lines.push(`  - highest-value-move: ${highestValueMove}`);
  return lines;
}

export async function captureCompletedAlgorithmLearnings(options: SomaLifecycleOptions = {}): Promise<string[]> {
  const summaries = await listIndexedAlgorithmRunSummaries({ somaHome: resolveSomaHome(options) });
  return captureCompletedLearningsFromSummaries(summaries, options);
}

async function readCapturedLearningNames(learningDir: string): Promise<Set<string>> {
  try {
    const entries = await readdir(learningDir, { withFileTypes: true });
    const captured = new Set(entries.filter((entry) => entry.isFile()).map((entry) => entry.name));
    for (const entry of entries.filter((entry) => entry.isSymbolicLink())) {
      try {
        await stat(join(learningDir, entry.name));
        captured.add(entry.name);
      } catch (error) {
        if (!isEnoent(error)) throw error;
      }
    }
    return captured;
  } catch (error) {
    if (!isEnoent(error)) throw error;
    return new Set();
  }
}

async function captureCompletedLearningsFromSummaries(summaries: AlgorithmRunSummary[], options: SomaLifecycleOptions): Promise<string[]> {
  const somaHome = resolveSomaHome(options);
  const timestamp = options.timestamp ?? new Date().toISOString();
  const learningDir = join(somaHome, "memory/LEARNING/ALGORITHM");
  const captured = await readCapturedLearningNames(learningDir);
  const written: string[] = [];

  for (const summary of summaries) {
    if (summary.phase !== "complete" || captured.has(`${summary.id}.md`)) continue;
    const { run } = await readAlgorithmRunById(summary.id, { somaHome });
    if (getRunPhase(run) !== "complete") continue;

    const path = join(learningDir, `${run.id}.md`);
    await mkdir(dirname(path), { recursive: true });
    await writeFile(path, `${completedLearningContent(run, timestamp)}\n`, "utf8");
    written.push(path);
  }

  return written;
}

interface ActiveVsaLoad {
  active: { slug: string; isa: VerificationStateArtifact } | null;
  /** Set when an active slug is recorded but its VSA could not be read. */
  failure?: string;
}

async function loadActiveVsaForLifecycle(somaHome: string): Promise<ActiveVsaLoad> {
  const state = await getActiveVsa({ somaHome });
  if (state?.activeSlug == null) return { active: null };
  try {
    const isa = await readVsa(state.activeSlug, { somaHome });
    return { active: { slug: state.activeSlug, isa } };
  } catch (error) {
    // The pointer outliving its file (ENOENT) is the ordinary "no active VSA"
    // case. A VSA that exists but cannot be read or parsed is NOT that fact:
    // lifecycle still runs without it (#38 — never halt), and the degradation is
    // named in the lifecycle record instead of reading as "no VSA is active".
    if (isEnoent(error)) return { active: null };
    return {
      active: null,
      failure: `active VSA ${state.activeSlug} could not be read (${failureSummary(error)})`,
    };
  }
}

/** Metadata of the `lifecycle.session_start` record: what the session opened with. */
function sessionStartMetadata(
  startup: SomaStartupContext,
  activeLoad: ActiveVsaLoad,
  learningReadbackChars: number,
): Record<string, unknown> {
  return {
    sessionId: startup.sessionId,
    activeRuns: startup.activeRuns.map((run) => run.id),
    activeVsaSlug: activeLoad.active?.slug ?? null,
    activeVsaFailure: activeLoad.failure ?? null,
    // Observability only — records the digest SIZE, not its content, and writes
    // no new artifact (this event.jsonl append happens at session start
    // regardless). 0 when the readback was a clean no-op.
    learningReadbackChars,
  };
}

export async function runSomaLifecycleSessionStart(options: SomaLifecycleOptions = {}): Promise<SomaLifecycleResult> {
  const startup = await buildSomaStartupContext(options);
  const homeDir = resolveLifecycleHomeDir(options);
  const activeLoad = await loadActiveVsaForLifecycle(startup.somaHome);
  const active = activeLoad.active;
  const activeNote = active === null ? "" : ` | active VSA: ${active.slug} (${active.isa.frontmatter.phase})`;
  const activeFailureNote = lifecycleNote(activeLoad.failure);
  const eventsPath = join(startup.somaHome, "memory/STATE/events.jsonl");
  let registryFiles: string[] = [];
  if (startup.sessionId !== undefined) {
    const name = await resolveSessionName({ ...options, sessionId: startup.sessionId }, active);
    try {
      registryFiles = (
        await upsertSomaCurrentWorkPointer({
          somaHome: startup.somaHome,
          sessionId: startup.sessionId,
          slug: name.slug,
          sessionName: name.sessionName,
          substrate: startup.substrate,
          ...(name.task !== undefined ? { task: name.task } : {}),
          phase: "native",
          progress: "0/1",
          status: "active",
          timestamp: startup.timestamp,
          ...(options.cwd !== undefined ? { signals: { cwd: options.cwd } } : {}),
          artifacts: {
            events: eventsPath,
          },
          learningSources: {
            events: eventsPath,
          },
          ...(options.workRegistryLockTimeoutMs !== undefined
            ? { workRegistryLockTimeoutMs: options.workRegistryLockTimeoutMs }
            : {}),
        })
      ).files;
    } catch (error: unknown) {
      await appendSomaMemoryEvent(startup.somaHome, {
        substrate: startup.substrate,
        kind: "lifecycle.session_start.registry-write-failed",
        summary: "Session started; shared work registry writeback failed.",
        timestamp: startup.timestamp,
        metadata: {
          sessionId: startup.sessionId,
          substrate: startup.substrate,
          error: lifecycleErrorMessage(error, startup.somaHome, homeDir),
        },
      });
    }
  }
  // #440-follow-up (M8): keep the projected substrate memory file current at
  // session start. This stays on the right side of CONTEXT.md's lifecycle
  // boundary (`reproject` = Soma-triggered on source change; `load` = the
  // substrate's read at session start): it is Soma's OWN hook — not the
  // substrate's load — reprojecting because the shared memory source may have
  // drifted in another substrate since last projection. Cross-substrate writes
  // have no eager cross-process signal, so that drift is detected lazily at the
  // session boundary, just before load reads the projection. Rebuild
  // memory/INDEX.md only if stale, then re-project just that one file.
  // Detached/soft like the registry writeback above: a failure here must never
  // block a session starting.
  let memoryProjectedFile: string | undefined;
  try {
    const memoryReproject = await reprojectSubstrateMemoryProjection({
      substrate: startup.substrate,
      homeDir,
      somaHome: startup.somaHome,
    });
    memoryProjectedFile = memoryReproject.projected ?? undefined;
  } catch (error: unknown) {
    await appendSomaMemoryEvent(startup.somaHome, {
      substrate: startup.substrate,
      kind: "lifecycle.session_start.memory-reproject-failed",
      summary: "Session started; memory index reproject/projection failed.",
      timestamp: startup.timestamp,
      metadata: {
        sessionId: startup.sessionId,
        substrate: startup.substrate,
        error: lifecycleErrorMessage(error, startup.somaHome, homeDir),
      },
    });
  }

  // #460: deterministic projection self-repair — best-effort, non-blocking, and
  // dependency-inverted (looked up by substrate; core imports no adapter). All of
  // it, including failure reporting, is guarded inside the helper so it can never
  // halt session start. See repairProjectionAtSessionStart.
  const projectionRepairFiles = await repairProjectionAtSessionStart(startup, homeDir);

  // #458: deterministic session-start learning readback. It READS soma's own
  // LEARNING/wisdom/ratings/reflection trees (all substrate-neutral, under
  // somaHome) and assembles a bounded, freshness-windowed digest — mutating
  // nothing. buildLearningReadback is itself fail-open (returns "" on any error),
  // so it never halts session start and needs no dependency-inverted provider (its
  // sources are core, not adapter-owned). When the trees are empty it returns "",
  // and we inject nothing (clean no-op). The digest rides the SAME SessionStart
  // context channel as the startup context: it is appended to `context` (the
  // lifecycle return, which this file's tests assert). WHETHER a given substrate
  // then surfaces that context to the model is the substrate hook's concern, not
  // this core path — and it is NOT uniform: the claude-code SessionStart hook
  // currently runs the lifecycle detached and discards stdout, so it does not
  // surface this live yet (a pre-existing gap, tracked as a follow-up — see the PR).
  const learningReadback = await buildLearningReadback({
    somaHome: startup.somaHome,
    now: new Date(startup.timestamp),
  });
  const context = learningReadback.length > 0 ? `${startup.context}\n\n${learningReadback}` : startup.context;

  await appendSomaMemoryEvent(startup.somaHome, {
    substrate: startup.substrate,
    kind: "lifecycle.session_start",
    summary: `Session started${startup.sessionId ? `: ${startup.sessionId}` : ""}${activeNote}${activeFailureNote}`,
    timestamp: startup.timestamp,
    metadata: sessionStartMetadata(startup, activeLoad, learningReadback.length),
  });

  return {
    event: "session_start",
    somaHome: startup.somaHome,
    timestamp: startup.timestamp,
    files: Array.from(new Set([...registryFiles, eventsPath, ...(memoryProjectedFile ? [memoryProjectedFile] : []), ...projectionRepairFiles])),
    context,
    activeVsa: active === null ? null : { slug: active.slug, phase: active.isa.frontmatter.phase },
  };
}

/**
 * Append decisions / changelog / verification entries to the active
 * VSA (or the explicit slug in the payload).
 *
 * Sage round-1 architecture fix: writeback gate is satisfied first by
 * emitting the full payload as a `lifecycle.vsa_updated` event in
 * `~/.soma/memory/STATE/events.jsonl` — every VSA mutation has a
 * corresponding append-only audit record. The authoritative VSA write
 * then goes through the trusted Soma-side `applyVsaUpdate` writer,
 * which does a single read + validate-all + single write so a
 * malformed later entry cannot leave partial state on disk.
 *
 * No-op when no active VSA is set AND no slug in payload — Layer 7
 * never halts session work for a missing VSA (per #38 spec).
 */
export async function runSomaLifecycleVsaUpdated(
  payload: VsaUpdatePayload,
  options: SomaLifecycleOptions = {},
): Promise<SomaLifecycleResult> {
  const somaHome = resolveSomaHome(options);
  const timestamp = options.timestamp ?? new Date().toISOString();
  const activeState = await getActiveVsa({ somaHome });
  const activeSlug = activeState?.activeSlug ?? null;
  const slug = payload.slug ?? activeSlug;
  if (slug === null) {
    await appendSomaMemoryEvent(somaHome, {
      substrate: substrate(options),
      kind: "lifecycle.vsa_updated.no_active",
      summary: "vsa_updated event received but no active VSA set; no writes made.",
      timestamp,
    });
    return {
      event: "vsa_updated",
      somaHome,
      timestamp,
      files: [join(somaHome, "memory/STATE/events.jsonl")],
      writes: [],
    };
  }

  // Sage round-2 Security: explicit payload.slug is only honored when
  // it matches the currently-active slug OR when there is no active
  // slug (caller is electing a target with no contention). Mismatches
  // are refused so a model-controlled lifecycle payload cannot quietly
  // mutate a non-active VSA.
  if (payload.slug !== undefined && activeSlug !== null && payload.slug !== activeSlug) {
    await appendSomaMemoryEvent(somaHome, {
      substrate: substrate(options),
      kind: "lifecycle.vsa_updated.refused_scope",
      summary: `vsa_updated payload.slug='${payload.slug}' does not match active slug '${activeSlug}'; refused.`,
      timestamp,
      metadata: { payloadSlug: payload.slug, activeSlug },
    });
    throw new Error(
      `runSomaLifecycleVsaUpdated: payload.slug '${payload.slug}' does not match active slug '${activeSlug}'. Use 'setActiveVsa' to switch active first.`,
    );
  }

  const entries = buildVsaUpdateEntries(payload);

  // Validate the full payload BEFORE emitting the writeback event or
  // touching the VSA. Sage round 1: partial mutation must not occur on
  // a malformed later entry.
  for (const entry of entries) {
    if (entry.text.trim().length === 0) {
      throw new Error(`runSomaLifecycleVsaUpdated refused empty text in ${entry.section} entry.`);
    }
  }

  // Empty payload — emit a distinct no-op event and short-circuit so
  // events.jsonl never claims a write that didn't happen (Sage round-3
  // CodeQuality).
  if (entries.length === 0) {
    await emitVsaUpdateEvent(somaHome, options, {
      kind: "lifecycle.vsa_updated.noop",
      summary: `vsa_updated invoked for VSA ${slug} with no entries; no write.`,
      timestamp,
      slug,
      payload,
    });
    return {
      event: "vsa_updated",
      somaHome,
      timestamp,
      files: [join(somaHome, "memory/STATE/events.jsonl")],
      writes: [],
    };
  }

  // Sage round-2 CodeQuality: perform the authoritative write FIRST,
  // then emit the success event. If applyVsaUpdate throws (e.g.
  // missing slug, filesystem error) we emit a failure event instead so
  // events.jsonl never contains a success record for a mutation that
  // did not happen.
  let writeResult: { path: string; changed: boolean };
  try {
    writeResult = await applyVsaUpdate(slug, entries, { somaHome, timestamp });
  } catch (error: unknown) {
    const message = error instanceof Error ? error.message : String(error);
    await emitVsaUpdateEvent(somaHome, options, {
      kind: "lifecycle.vsa_updated.failed",
      summary: `vsa_updated write failed for VSA ${slug}: ${message}`,
      timestamp,
      slug,
      payload,
      extra: { error: message },
    });
    throw error;
  }

  await emitVsaUpdateEvent(somaHome, options, {
    kind: "lifecycle.vsa_updated",
    summary: `Appended ${entries.length} entr(ies) to VSA ${slug}.`,
    timestamp,
    slug,
    payload,
    artifactPaths: writeResult.path ? [writeResult.path] : [],
  });

  const writes = writeResult.path ? [writeResult.path] : [];
  return {
    event: "vsa_updated",
    somaHome,
    timestamp,
    files: Array.from(new Set([...writes, join(somaHome, "memory/STATE/events.jsonl")])),
    writes,
  };
}

function buildVsaUpdateEntries(payload: VsaUpdatePayload): VsaUpdateEntry[] {
  return [
    ...(payload.decisions ?? []).map((e) => ({ section: "decisions" as const, ...e })),
    ...(payload.changelogEntries ?? []).map((e) => ({ section: "changelog" as const, ...e })),
    ...(payload.verificationEntries ?? []).map((e) => ({ section: "verification" as const, ...e })),
  ];
}

function vsaUpdateMetadata(slug: string, payload: VsaUpdatePayload, extra?: Record<string, unknown>): Record<string, unknown> {
  return {
    slug,
    decisions: payload.decisions ?? [],
    changelogEntries: payload.changelogEntries ?? [],
    verificationEntries: payload.verificationEntries ?? [],
    ...(extra ?? {}),
  };
}

interface EmitVsaUpdateEventOptions {
  kind: "lifecycle.vsa_updated" | "lifecycle.vsa_updated.failed" | "lifecycle.vsa_updated.noop";
  summary: string;
  timestamp: string;
  slug: string;
  payload: VsaUpdatePayload;
  artifactPaths?: string[];
  extra?: Record<string, unknown>;
}

async function emitVsaUpdateEvent(
  somaHome: string,
  options: SomaLifecycleOptions,
  ev: EmitVsaUpdateEventOptions,
): Promise<void> {
  await appendSomaMemoryEvent(somaHome, {
    substrate: substrate(options),
    kind: ev.kind,
    summary: ev.summary,
    timestamp: ev.timestamp,
    metadata: vsaUpdateMetadata(ev.slug, ev.payload, ev.extra),
    artifactPaths: ev.artifactPaths,
  });
}

export async function runSomaLifecycleAlgorithmUpdated(options: SomaLifecycleOptions = {}): Promise<SomaLifecycleResult> {
  const somaHome = resolveSomaHome(options);
  const timestamp = options.timestamp ?? new Date().toISOString();
  const index = await writeAlgorithmWorkIndex({ ...options, somaHome, timestamp });
  await appendSomaMemoryEvent(somaHome, {
    substrate: substrate(options),
    kind: "lifecycle.algorithm_updated",
    summary: `Algorithm work index updated with ${index.index.runs.length} run(s).`,
    timestamp,
    artifactPaths: [index.path, index.activePath],
  });

  return {
    event: "algorithm_updated",
    somaHome,
    timestamp,
    files: [index.path, index.activePath, join(somaHome, "memory/STATE/events.jsonl")],
  };
}

async function recordAlgorithmObservation(options: SomaLifecycleOptions & { somaHome: string; timestamp: string; runId: string }): Promise<string | undefined> {
  const observedBy = substrate(options);
  if (observedBy === "custom") return undefined;

  const { run } = await readAlgorithmRunById(options.runId, { somaHome: options.somaHome });

  const observed = appendAlgorithmProvenance(run, {
    operation: "run.observed",
    substrate: observedBy,
    phase: getRunPhase(run),
    timestamp: options.timestamp,
    detail: "Lifecycle algorithm-observed observed the active shared run.",
  });

  return (await writeAlgorithmRun({ ...observed, updatedAt: options.timestamp }, { somaHome: options.somaHome })).path;
}

export async function runSomaLifecycleAlgorithmObserved(options: SomaLifecycleOptions = {}): Promise<SomaLifecycleResult> {
  const somaHome = resolveSomaHome(options);
  const timestamp = options.timestamp ?? new Date().toISOString();
  const active = (await listAlgorithmRunSummaries({ somaHome })).find((run) => run.phase !== "complete");
  const observedRunPath = active
    ? await recordAlgorithmObservation({ ...options, somaHome, timestamp, runId: active.id })
    : undefined;
  const index = await writeAlgorithmWorkIndex({ ...options, somaHome, timestamp });
  const artifactPaths = [index.path, index.activePath, ...(observedRunPath ? [observedRunPath] : [])];
  await appendSomaMemoryEvent(somaHome, {
    substrate: substrate(options),
    kind: "lifecycle.algorithm_observed",
    summary: observedRunPath === undefined ? "No active Algorithm run observed." : "Active Algorithm run observed by substrate.",
    timestamp,
    artifactPaths,
  });

  return {
    event: "algorithm_observed",
    somaHome,
    timestamp,
    files: [...artifactPaths, join(somaHome, "memory/STATE/events.jsonl")],
  };
}

async function writeSessionEndWorkRegistry(input: {
  somaHome: string;
  options: SomaLifecycleOptions;
  active: { slug: string; isa: VerificationStateArtifact } | null;
  timestamp: string;
  algorithmWorkIndexPath: string;
  activeAlgorithmRunPath: string;
  learningFiles: string[];
}): Promise<string[]> {
  if (input.options.sessionId === undefined) return [];

  const artifacts = buildSessionEndRegistryArtifacts({
    somaHome: input.somaHome,
    algorithmWorkIndexPath: input.algorithmWorkIndexPath,
    activeAlgorithmRunPath: input.activeAlgorithmRunPath,
    learningFiles: input.learningFiles,
  });
  const name = await resolveSessionName({ ...input.options, sessionId: input.options.sessionId }, input.active);
  let registryWrite: Awaited<ReturnType<typeof upsertSomaCurrentWorkPointer>>;
  try {
    registryWrite = await upsertSomaCurrentWorkPointer({
      somaHome: input.somaHome,
      sessionId: input.options.sessionId,
      slug: name.slug,
      sessionName: name.sessionName,
      substrate: substrate(input.options),
      ...(name.task !== undefined ? { task: name.task } : {}),
      phase: "complete",
      progress: "1/1",
      status: "complete",
      timestamp: input.timestamp,
      ...(input.options.workRegistryLockTimeoutMs !== undefined
        ? { workRegistryLockTimeoutMs: input.options.workRegistryLockTimeoutMs }
        : {}),
      ...(input.options.cwd !== undefined ? { signals: { cwd: input.options.cwd } } : {}),
      artifacts,
      learningSources: {
        events: join(input.somaHome, "memory/STATE/events.jsonl"),
        results: input.learningFiles,
      },
    });
  } catch (error: unknown) {
    await appendSomaMemoryEvent(input.somaHome, {
      substrate: substrate(input.options),
      kind: "lifecycle.session_end.registry-write-failed",
      summary: "Session ended; shared work registry writeback failed.",
      timestamp: input.timestamp,
      metadata: {
        sessionId: input.options.sessionId,
        substrate: substrate(input.options),
        error: lifecycleErrorMessage(error, input.somaHome),
      },
    });
    return [];
  }

  return registryWrite.files;
}

export function buildSessionEndRegistryArtifacts(input: {
  somaHome: string;
  algorithmWorkIndexPath: string;
  activeAlgorithmRunPath: string;
  learningFiles: string[];
}): Record<string, string> {
  const rawArtifacts: Record<string, string> = {
    algorithmWorkIndex: input.algorithmWorkIndexPath,
    activeAlgorithmRun: input.activeAlgorithmRunPath,
  };

  for (const [index, file] of input.learningFiles.entries()) {
    rawArtifacts[`learning${index + 1}`] = file;
  }

  return normalizeSomaWorkRegistryArtifacts({ somaHome: input.somaHome }, rawArtifacts);
}

function lifecycleErrorMessage(error: unknown, somaHome: string, homeDir?: string): string {
  const message = error instanceof Error ? error.message : String(error);
  // A filesystem error from the memory-reproject write path can name a substrate
  // home (e.g. claude-code's ~/.claude), which derives from the home dir, not from
  // somaHome. Scrub somaHome first (most specific), then the RESOLVED home dir —
  // the caller's `homeDir` if given, else the OS home — so a custom somaHome that
  // is NOT under the real home cannot leak a substrate path. `dirname(somaHome)`
  // is also covered so the default ~/.soma layout stays scrubbed regardless.
  const resolvedHome = homeDir ?? homedir();
  let scrubbed = message.replaceAll(somaHome, "<soma-home>");
  for (const dir of new Set([resolvedHome, dirname(somaHome)])) {
    scrubbed = scrubbed.replaceAll(dir, "<home-dir>");
  }
  return scrubbed.slice(0, 300);
}

function normalizeLifecycleArtifactPaths(somaHome: string, artifactPaths: string[]): string[] {
  const artifacts = Object.fromEntries(artifactPaths.map((artifactPath, index) => [`artifact${index + 1}`, artifactPath]));
  return Object.values(normalizeSomaWorkRegistryArtifacts({ somaHome }, artifacts));
}

/**
 * The #460 projection self-repair step, extracted from runSomaLifecycleSessionStart.
 * Best-effort and non-blocking: look up the substrate's repair provider
 * (dependency-inverted; core imports no adapter), repair, and return the healed
 * file list. EVERY event write — including the failure report — is guarded, so a
 * throwing append can never halt session start.
 */
async function repairProjectionAtSessionStart(
  startup: SomaStartupContext,
  homeDir: string | undefined,
): Promise<string[]> {
  const repairProvider = getProjectionRepairProvider(startup.substrate);
  if (!repairProvider) return [];
  try {
    const { substrateHome, artifacts } = repairProvider({ homeDir, somaHome: startup.somaHome });
    const repair = await repairProjectedArtifacts({ substrateHome, artifacts });
    if (repair.healed.length > 0 || repair.drifted.length > 0 || repair.skipped.length > 0) {
      await appendSomaMemoryEvent(startup.somaHome, {
        substrate: startup.substrate,
        kind: "lifecycle.session_start.projection-repair",
        summary:
          `Projection self-repair: ${repair.healed.length} exec-bit restored, ` +
          `${repair.drifted.length} drifted, ${repair.skipped.length} refused.`,
        timestamp: startup.timestamp,
        metadata: {
          sessionId: startup.sessionId,
          substrate: startup.substrate,
          healed: repair.healed,
          drifted: repair.drifted,
          skipped: repair.skipped,
        },
      });
    }
    return repair.healed;
  } catch (error: unknown) {
    // Report the failure — but GUARD the report itself. If the event write throws,
    // swallow it: even failure reporting must never halt session start.
    try {
      await appendSomaMemoryEvent(startup.somaHome, {
        substrate: startup.substrate,
        kind: "lifecycle.session_start.projection-repair-failed",
        summary: "Session started; projection self-repair failed.",
        timestamp: startup.timestamp,
        metadata: {
          sessionId: startup.sessionId,
          substrate: startup.substrate,
          error: lifecycleErrorMessage(error, startup.somaHome, homeDir),
        },
      });
    } catch (reportError) {
      // Even failure reporting must never halt session start — but the reporting
      // failure itself is named on stderr instead of disappearing, so a
      // projection failure that could not be recorded is still visible.
      console.warn(`Soma lifecycle: the projection-repair failure could not be recorded: ${failureSummary(reportError)}`);
    }
    return [];
  }
}

/**
 * The deterministic digest fallback. A substrate registers its transcript
 * handler (registerSessionEndTranscriptHandler), so core imports no adapter and
 * knows no transcript format. A handler failure becomes the outcome: it must
 * never fail the session end, and never read as "no digest was needed".
 */
async function runTranscriptDigest(
  options: SomaLifecycleOptions,
  { homeDir, somaHome, timestamp }: { homeDir: string | undefined; somaHome: string; timestamp: string },
): Promise<{ outcome: string; path?: string } | undefined> {
  const transcriptHandler = getSessionEndTranscriptHandler(substrate(options));
  if (!options.transcriptPath || !options.sessionId || !transcriptHandler) return undefined;
  try {
    return await transcriptHandler({
      homeDir,
      somaHome,
      now: new Date(timestamp),
      substrate: substrate(options),
      sessionId: options.sessionId,
      transcriptPath: options.transcriptPath,
      subagentId: options.subagentId,
      subagentType: options.subagentType,
      forcePrimary: process.env.SOMA_MEMORY_FORCE_PRIMARY === "1",
      forceSubagent: process.env.SOMA_MEMORY_FORCE_SUBAGENT === "1",
    });
  } catch (error) {
    return { outcome: `failed (${failureSummary(error)})` };
  }
}

/** Why no digest was attempted. */
function digestNotAttempted(options: SomaLifecycleOptions): string {
  if (!options.sessionId) return "no session id";
  if (!options.transcriptPath) return "no transcript";
  return `no transcript handler for ${substrate(options)}`;
}

/**
 * Only the digest part of session end, for a substrate whose session-end hook
 * has too little time for the rest: Codex stops a `SessionEnd` hook after 3 s.
 */
export async function runSomaLifecycleSessionDigest(options: SomaLifecycleOptions = {}): Promise<SomaLifecycleResult> {
  const somaHome = resolveSomaHome(options);
  const timestamp = options.timestamp ?? new Date().toISOString();
  const digest = await runTranscriptDigest(options, { homeDir: resolveLifecycleHomeDir(options), somaHome, timestamp });
  await appendSomaMemoryEvent(somaHome, {
    substrate: substrate(options),
    kind: "lifecycle.session_digest",
    summary: `Session digest: ${digest?.outcome ?? digestNotAttempted(options)}`,
    timestamp,
    metadata: { sessionId: options.sessionId, substrate: substrate(options) },
  });
  return {
    event: "session_digest",
    somaHome,
    timestamp,
    files: [join(somaHome, "memory/STATE/events.jsonl"), ...(digest?.path === undefined ? [] : [digest.path])],
  };
}

export async function runSomaLifecycleSessionEnd(options: SomaLifecycleOptions = {}): Promise<SomaLifecycleResult> {
  const somaHome = resolveSomaHome(options);
  const homeDir = resolveLifecycleHomeDir(options);
  const timestamp = options.timestamp ?? new Date().toISOString();
  const index = await writeAlgorithmWorkIndex({ ...options, somaHome, timestamp });
  const learningFiles = await captureCompletedLearningsFromSummaries(index.index.runs, { ...options, somaHome, timestamp });
  const activeLoad = await loadActiveVsaForLifecycle(somaHome);
  const activeForName = activeLoad.active;
  const activeFailureNote = lifecycleNote(activeLoad.failure);
  const registryFiles = await writeSessionEndWorkRegistry({
    somaHome,
    options,
    active: activeForName,
    timestamp,
    algorithmWorkIndexPath: index.path,
    activeAlgorithmRunPath: index.activePath,
    learningFiles,
  });

  // #38 AC-4: If an active VSA is set, run checkCompleteness and emit a
  // warning event when tier gate is unmet. NEVER blocks session end.
  const active = await getActiveVsa({ somaHome });
  let tierGateNote = "";
  if (active?.activeSlug != null) {
    try {
      const report = await checkCompleteness(active.activeSlug, { somaHome });
      if (!report.passed) {
        await appendSomaMemoryEvent(somaHome, {
          substrate: substrate(options),
          kind: "lifecycle.tier-gate-unmet",
          summary: `Tier gate unmet for active VSA ${active.activeSlug} at ${report.tier}: ${report.gaps.length} gap(s).`,
          timestamp,
          metadata: {
            slug: active.activeSlug,
            tier: report.tier,
            gaps: report.gaps,
          },
        });
        tierGateNote = ` | tier-gate-unmet: ${active.activeSlug} (${report.gaps.length} gap(s))`;
      }
    } catch (error) {
      // checkCompleteness can fail if the VSA file was removed or is unreadable;
      // session end stays non-blocking, but the session_end record names the fact
      // that the gate could not be checked rather than reading as a clean end.
      tierGateNote = ` | tier-gate-check-failed: ${active.activeSlug} (${failureSummary(error)})`;
    }
  }

  const digest = await runTranscriptDigest(options, { homeDir, somaHome, timestamp });

  await appendSomaMemoryEvent(somaHome, {
    substrate: substrate(options),
    kind: "lifecycle.session_end",
    summary: `Session ended; captured ${learningFiles.length} Algorithm learning artifact(s).${activeFailureNote}${tierGateNote}${digest === undefined ? "" : ` | digest: ${digest.outcome}`}`,
    timestamp,
    artifactPaths: normalizeLifecycleArtifactPaths(somaHome, [index.path, index.activePath, ...learningFiles, ...registryFiles]),
    metadata: {
      sessionId: options.sessionId,
      substrate: substrate(options),
    },
  });

  const files = [index.path, index.activePath, ...learningFiles, ...registryFiles, join(somaHome, "memory/STATE/events.jsonl")];
  if (digest?.path) files.push(digest.path); // the SessionEnd fallback digest, when written
  return {
    event: "session_end",
    somaHome,
    timestamp,
    files: Array.from(new Set(files)),
  };
}
