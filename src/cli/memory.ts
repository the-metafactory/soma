import { cancelMemoryIntention, fireMemoryIntentions, listMemoryIntentions, resolveIntentionProject, writeMemoryIntention, type CancelMemoryIntentionOptions, type ListMemoryIntentionsOptions, type WriteMemoryIntentionOptions } from "../memory/index";
import { computeNoteRetrievalCounts } from "../memory/index";
import { MemoryNoteError, NOTE_ID_MAX_LEN } from "../memory/memory-note";
import { collectDurableNotes, loadNoteById, resolveMutationGovernance, writeNotesAtomically, type LoadedNote } from "../memory/memory-write";
import { createPaths } from "../core/index";
import type { SomaMemoryEvent } from "../events/index";
import { auditMemory, consolidateMemory, rebuildMemoryIndex, recallMemory, resurfaceMemoryNote, runMemoryBackfill, searchSomaMemory, verifyMemoryNote, writeMemoryAction, writeMemoryNote, writeMemoryReport, writeSessionDigest } from "../memory/index";
import { promoteAlgorithmRunMemory, reprojectSubstrateMemoryProjection, type ReprojectSubstrateMemoryProjectionResult } from "../flows/lifecycle/index";
import { WRITABLE_NOTE_TYPES, isWritableNoteType, sanitizeNoteText, SOMA_MEMORY_ACTION_APPROVALS } from "../memory/index";
import { SOMA_MEMORY_PROMOTION_STORES } from "../core/index";
import type { SomaMemoryPromotionOptions, SomaMemoryPromotionResult } from "../flows/lifecycle/types";
import type { SubstrateId } from "../core/types";
import type { SomaFeedbackActor } from "../events/index";
import type {
  SomaMemoryActionApproval,
  SomaMemoryActionOptions,
  SomaMemoryActionResult,
  SomaMemoryAuditOptions,
  SomaMemoryAuditResult,
  SomaMemoryBackfillOptions,
  SomaMemoryBackfillResult,
  SomaMemoryConsolidateOptions,
  SomaMemoryConsolidateResult,
  SomaMemoryDigestOptions,
  SomaMemoryDigestResult,
  SomaMemoryIndexResult,
  SomaMemoryNote,
  SomaMemoryNoteType,
  SomaMemoryRecallOptions,
  SomaMemoryRecallResult,
  SomaMemoryReportOptions,
  SomaMemoryResurfaceOptions,
  SomaMemoryResurfaceResult,
  SomaMemorySearchOptions,
  SomaMemorySearchResult,
  SomaMemoryVerifyOptions,
  SomaMemoryVerifyResult,
  SomaMemoryWriteOptions,
  SomaMemoryWriteResult,
  SomaMemoryWriteTrigger,
} from "../memory/index";
import type { SomaMemoryPromotionStore } from "../core/index";

/** Parsed `soma memory reindex` — home overrides only; rebuild uses the real clock. */
interface MemoryReindexOptions {
  homeDir?: string;
  somaHome?: string;
}

/** Parsed `soma memory reproject` — the SessionStart-style smart reindex + single-file substrate projection. */
interface MemoryReprojectOptions {
  homeDir?: string;
  somaHome?: string;
  substrate?: SubstrateId;
  substrateHome?: string;
}
import { readOption } from "./parse-utils";
import { parseSubstrate } from "./substrate";
import { SomaCliError } from "./errors";

export interface ParsedMemorySearchArgs {
  command: "memory";
  action: "search";
  options: SomaMemorySearchOptions;
}

export interface ParsedMemoryRecallArgs {
  command: "memory";
  action: "recall";
  options: SomaMemoryRecallOptions;
}

export interface ParsedMemoryPromoteArgs {
  command: "memory";
  action: "promote";
  options: SomaMemoryPromotionOptions;
}

export interface ParsedMemoryWriteArgs {
  command: "memory";
  action: "write";
  options: SomaMemoryWriteOptions;
}

export interface ParsedMemoryVerifyArgs {
  command: "memory";
  action: "verify";
  options: SomaMemoryVerifyOptions;
}

/** #427 — the low-friction "this recalled note helped" signal (`soma memory used <id>`). */
export interface ParsedMemoryUsedArgs {
  command: "memory";
  action: "used";
  options: SomaMemoryResurfaceOptions;
}

export interface ParsedMemoryReindexArgs {
  command: "memory";
  action: "reindex";
  options: MemoryReindexOptions;
}

export interface ParsedMemoryReprojectArgs {
  command: "memory";
  action: "reproject";
  options: MemoryReprojectOptions;
}

export interface ParsedMemoryDigestArgs {
  command: "memory";
  action: "digest";
  options: SomaMemoryDigestOptions;
}

export interface ParsedMemoryActionArgs {
  command: "memory";
  action: "action";
  options: SomaMemoryActionOptions;
}

export interface ParsedMemoryConsolidateArgs {
  command: "memory";
  action: "consolidate";
  options: SomaMemoryConsolidateOptions;
}

export interface ParsedMemoryAuditArgs {
  command: "memory";
  action: "audit";
  options: SomaMemoryAuditOptions;
}

type MemoryReportCliOptions = Omit<SomaMemoryReportOptions, "format">;

export interface ParsedMemoryBackfillArgs {
  command: "memory";
  action: "backfill";
  options: SomaMemoryBackfillOptions;
}

const QUARANTINE_ACTIONS = ["list", "approve", "archive"] as const;
type QuarantineAction = (typeof QUARANTINE_ACTIONS)[number];

/** Parsed `soma memory quarantine <list|approve|archive>`. */
export type MemoryQuarantineCliOptions =
  | { quarantineAction: "list"; options: SomaMemoryQuarantineListOptions }
  | { quarantineAction: "approve"; options: SomaMemoryQuarantineApproveOptions }
  | { quarantineAction: "archive"; options: SomaMemoryQuarantineArchiveOptions };

export interface ParsedMemoryQuarantineArgs {
  command: "memory";
  action: "quarantine";
  options: MemoryQuarantineCliOptions;
}

interface FireIntentionsCliOptions extends MemoryReindexOptions {
  sessionId?: string;
  cwd?: string;
}

type MemoryIntendCliOptions = Omit<WriteMemoryIntentionOptions, "actor">;

export type ParsedMemoryArgs =
  | { command: "memory"; action: "intend"; options: MemoryIntendCliOptions }
  | { command: "memory"; action: "intentions"; options: ListMemoryIntentionsOptions }
  | { command: "memory"; action: "cancel-intention"; options: CancelMemoryIntentionOptions }
  | { command: "memory"; action: "fire-intentions"; options: FireIntentionsCliOptions }
  | ParsedMemorySearchArgs
  | ParsedMemoryRecallArgs
  | ParsedMemoryPromoteArgs
  | ParsedMemoryWriteArgs
  | ParsedMemoryVerifyArgs
  | ParsedMemoryUsedArgs
  | ParsedMemoryReindexArgs
  | ParsedMemoryReprojectArgs
  | ParsedMemoryDigestArgs
  | ParsedMemoryActionArgs
  | ParsedMemoryConsolidateArgs
  | ParsedMemoryAuditArgs
  | { command: "memory"; action: "report"; options: MemoryReportCliOptions }
  | ParsedMemoryBackfillArgs
  | ParsedMemoryQuarantineArgs;

const MEMORY_ACTIONS = ["intend", "intentions", "cancel-intention", "fire-intentions", "search", "recall", "promote", "write", "verify", "used", "reindex", "reproject", "digest", "action", "consolidate", "audit", "report", "backfill", "quarantine"] as const;
type MemoryAction = (typeof MEMORY_ACTIONS)[number];

export const MEMORY_COMMAND_HELP: { usage: string; subcommands: Record<MemoryAction, string> } = {
  usage: "Usage: soma memory <intend|intentions|cancel-intention|fire-intentions|search|recall|promote|write|verify|used|reindex|reproject|digest|action|consolidate|audit|report|backfill|quarantine> ...",
  subcommands: {
    intend: "Usage: soma memory intend --trigger <phrase> [--trigger <phrase> ...] --body <text> --origin <principal|assistant> (--project <key> | --global) [--expires <YYYY-MM-DD>] [--home-dir <dir>] [--soma-home <dir>]. Interactive sessions only; assistant intentions expire within 30 days and have a cap of 10 live entries.",
    intentions: "Usage: soma memory intentions [--all] [--home-dir <dir>] [--soma-home <dir>]. Lists live intentions, or every intention with its state.",
    "cancel-intention": "Usage: soma memory cancel-intention <id> [--session <id>] [--home-dir <dir>] [--soma-home <dir>]. Appends cancellation without editing the intention file.",
    "fire-intentions": "Usage: soma memory fire-intentions [--session <id>] [--cwd <dir>] [--home-dir <dir>] [--soma-home <dir>] < prompt. Reads the prompt on stdin and prints the live intentions it matches, each fired once. Interactive sessions only.",
    search: "Usage: soma memory search [query] [--query <text>] [--limit <n>] [--home-dir <dir>] [--soma-home <dir>]",
    recall:
      "Usage: soma memory recall <query> [--query <text>] [--limit <n>] [--include-legacy] [--home-dir <dir>] [--soma-home <dir>]. " +
      "Note-aware retrieval over durable notes: term-scored whole-file matches (limit 3) + 1-hop links, " +
      "superseded notes excluded, each result carrying a verification banner. " +
      "--include-legacy also scores the pre-note markdown under memory/WORK, KNOWLEDGE and LEARNING and lists those matches " +
      "after the governed notes, each badged [legacy-unverified]; files already backfilled into a note are left out. " +
      "Use `soma memory search` for a line-level grep over the whole memory tree. Mutates no note (read-only); " +
      "appends one `memory.recall` journal event per call for the retrieval-quality audit probe (`soma memory audit`).",
    promote:
      "Usage: soma memory promote --from-run <run-id> --store <learning|knowledge|relationship|work> --title <text> " +
      "--principal-authority --lesson <text> --applies-when <text> --evidence <pointer> [--evidence <pointer> ...] [--substrate <s>] [--home-dir <dir>] [--soma-home <dir>]. " +
      "--principal-authority is required: promotion mints a principal-trust durable note, a deliberate, logged escalation " +
      "(same surface as `soma memory write --principal-authority`); omitting it refuses the promotion (fail-closed). " +
      "Each lesson is one claim of at most 600 characters with a recall trigger and evidence; at most 3 promotions per source run across all stores.",
    write:
      "Usage: soma memory write --trigger <principal-correction|import> --body <text> " +
      "(create: --id <slug> --type <semantic|procedural> [--force | --upsert]) " +
      "(--merge <id> | --supersede <id>) " +
      "[--principal-authority] [--project <key>] [--source-of-truth <ref>] [--links a,b] " +
      "[--recall-trigger <text>] [--review <text>] " +
      "[--provenance <import|tool:name>] [--substrate <s>] [--home-dir <dir>] [--soma-home <dir>]. " +
      "Trust is DERIVED from --trigger; there is no --trust flag. principal-correction requires " +
      "--principal-authority. (The consolidation trigger, which mints assistant trust, is an internal " +
      "M6 SDK path and is not accepted on the public CLI.) " +
      "--upsert (#428): on a recall-first-refusal collision, delta-merge into the BEST-scoring near-dup " +
      "(the existing --merge semantics, target chosen automatically) instead of refusing — an opt-in " +
      "resolution, not a silent auto-merge; governance is unchanged. Mutually exclusive with --force/--merge/--supersede.",
    verify:
      "Usage: soma memory verify <id> [--id <id>] [--principal-authority] [--substrate <s>] [--home-dir <dir>] [--soma-home <dir>]. " +
      "Verifying a principal-trust note requires --principal-authority (assistant-trust notes are an internal SDK path).",
    used:
      "Usage: soma memory used <id> [--id <id>] [--substrate <s>] [--home-dir <dir>] [--soma-home <dir>]. " +
      "#427 — the low-friction 'this recalled note helped' signal: performs the SAME bump verify does " +
      "(last_verified = today, resurface_count += 1), distinct from verify (an assertion the FACT still holds) " +
      "in that it asserts USEFULNESS observed and needs no authority flag. assistant-trust notes are bumped " +
      "freely (the whole point — verify's assistant path is an internal-only SDK capability, unreachable here); " +
      "principal-trust notes no-op (already always-admitted); quarantined notes are refused. " +
      "Emits a `memory.resurface` event, counted by `soma memory audit`'s verify-follows-recall probe.",
    reindex:
      "Usage: soma memory reindex [--home-dir <dir>] [--soma-home <dir>]. " +
      "Rebuild memory/INDEX.md from note frontmatter (earned-inclusion ladder, retention-score budget); " +
      "ages are computed against the current date, so 'verified Nd ago' advances day to day. Quarantined notes never appear.",
    reproject:
      "Usage: soma memory reproject [--substrate <id>] [--home-dir <dir>] [--soma-home <dir>] [--substrate-home <dir>]. " +
      "The SessionStart-style SMART reproject (M8): rebuild memory/INDEX.md ONLY if a note file is newer than it " +
      "(an idle tree never rebuilds — no age restamp, no churn), then re-project JUST the substrate's memory " +
      "bundle file (e.g. claude-code's rules/soma/MEMORY.md) — CONTEXT.md/PURPOSE.md/SKILLS.md etc. are left " +
      "untouched. --substrate defaults to claude-code; a substrate with no memory-projecting adapter no-ops.",
    digest:
      "Usage: soma memory digest --session <id> --body <text> [--substrate <s>] [--home-dir <dir>] [--soma-home <dir>]. " +
      "Write the ONE assistant-authored session digest (8–15 non-empty lines). A second digest for the same session no-ops with an event. " +
      "(The deterministic SessionEnd fallback is a Claude Code adapter concern — see `soma lifecycle session-end`.)",
    action:
      "Usage: soma memory action --slug <slug> --planned-action <text> --approval <proposed|approved|rejected|auto> " +
      "[--outcome <text>] [--session <id>] [--substrate <s>] [--home-dir <dir>] [--soma-home <dir>]. " +
      "Log one planned-action→approval→outcome entry (id YYYYMMDD-<slug>; collision refused).",
    consolidate:
      "Usage: soma memory consolidate [--dry-run] [--gc-state] [--substrate <s>] [--home-dir <dir>] [--soma-home <dir>]. " +
      "Deterministic maintenance: prune aged episodic → digest+archive, mark aged-unverified semantic review:stale, " +
      "list lexically-similar note pairs (near-duplicates for review; no semantic check), auto-merge the assistant-trust " +
      "subset of those pairs (#428 — delta-merge + close, never delete; principal-trust pairs always stay report-only), " +
      "rebuild INDEX. --gc-state additionally DELETES current-work state >7d (explicit override). " +
      "--dry-run prints the plan without touching anything.",
    audit:
      "Usage: soma memory audit [--replication-stale-hours <n>] [--home-dir <dir>] [--soma-home <dir>]. " +
      "Deterministic, read-only health check of the memory tree (no LLM): schema validity, INDEX freshness, " +
      "digest coverage, orphaned archive notes, event/note ratio, and (when the soma home is its own git clone) home replication. " +
      "EXITS NON-ZERO on any health-gating failure: an abnormal note root (root-integrity), a schema-invalid note, a stale INDEX, " +
      "or a stuck home-replication clone (rebase/merge in progress, detached HEAD, or an upstream ref not updated for " +
      "--replication-stale-hours, default 24).",
    report:
      "Usage: soma memory report [--out <path>] [--home-dir <dir>] [--soma-home <dir>]. " +
      "Writes one self-contained, read-only HTML page over the memory home: overview counts and audit probes, " +
      "durable notes, session and action digests, consolidate dry run and audit output. " +
      "Default output is soma-memory-report.html in the current directory, owner-readable only; " +
      "it holds note text, and a path inside the memory tree is refused. Never uploads or opens the file.",
    backfill:
      "Usage: soma memory backfill [--from <dir>] [--type <semantic|procedural>] [--project <key>] [--dry-run] [--home-dir <dir>] [--soma-home <dir>]. " +
      "Bulk-import legacy free-form markdown (default source: <somaHome>/memory category dirs) into schema-valid notes via the import trigger. " +
      "Every note lands at QUARANTINED trust (recall-discoverable with a ⚠ banner, excluded from INDEX until re-authored at higher trust); category dir → type is mapped (LEARNING→procedural, KNOWLEDGE→semantic) unless --type forces one. " +
      "Deterministic, idempotent (SHA manifest); --dry-run prints the plan without writing.",
    quarantine:
      "Usage: soma memory quarantine list [--limit <n>] | approve <id> --principal-authority [--body <text>] [--id <new-id>] | archive <id> " +
      "[--substrate <s>] [--home-dir <dir>] [--soma-home <dir>]. " +
      "Triage the quarantined notes backfill imports. list ranks active quarantined notes by recall hits, then recency (default 20). " +
      "approve supersedes the note with a principal-trust copy (default id <id>-approved; --body replaces the text) and rebuilds the INDEX; " +
      "it requires --principal-authority. archive closes the note (valid_until = today) without a replacement; the file stays. " +
      "Both refuse a note that is not active and quarantined.",
  },
};

function isMemoryAction(value: string): value is MemoryAction {
  return (MEMORY_ACTIONS as readonly string[]).includes(value);
}

export function parseMemoryArgs(args: string[]): ParsedMemoryArgs {
  const [command, action, ...rest] = args;

  if (command !== "memory" || !isMemoryAction(action)) {
    throw new Error(MEMORY_COMMAND_HELP.usage);
  }

  switch (action) {
    case "intend":
      return { command, action, options: parseMemoryIntendArgs(rest) };
    case "intentions":
      return { command, action, options: parseMemoryIntentionsArgs(rest) };
    case "cancel-intention":
      return { command, action, options: parseMemoryCancelIntentionArgs(rest) };
    case "fire-intentions":
      return { command, action, options: parseMemoryFireIntentionsArgs(rest) };
    case "search":
      return { command, action, options: parseMemorySearchArgs(rest) };
    case "recall":
      return { command, action, options: parseMemoryRecallArgs(rest) };
    case "promote":
      return { command, action, options: parseMemoryPromoteArgs(rest) };
    case "write":
      return { command, action, options: parseMemoryWriteArgs(rest) };
    case "verify":
      return { command, action, options: parseMemoryVerifyArgs(rest) };
    case "used":
      return { command, action, options: parseMemoryUsedArgs(rest) };
    case "reindex":
      return { command, action, options: parseMemoryReindexArgs(rest) };
    case "reproject":
      return { command, action, options: parseMemoryReprojectArgs(rest) };
    case "digest":
      return { command, action, options: parseMemoryDigestArgs(rest) };
    case "action":
      return { command, action, options: parseMemoryActionArgs(rest) };
    case "consolidate":
      return { command, action, options: parseMemoryConsolidateArgs(rest) };
    case "audit":
      return { command, action, options: parseMemoryAuditArgs(rest) };
    case "report":
      return { command, action, options: parseMemoryReportArgs(rest) };
    case "backfill":
      return { command, action, options: parseMemoryBackfillArgs(rest) };
    case "quarantine":
      return { command, action, options: parseMemoryQuarantineArgs(rest) };
  }
}

function isQuarantineAction(value: string | undefined): value is QuarantineAction {
  return (QUARANTINE_ACTIONS as readonly (string | undefined)[]).includes(value);
}

function parseMemoryQuarantineArgs(args: string[]): MemoryQuarantineCliOptions {
  const [quarantineAction, ...rest] = args;
  if (!isQuarantineAction(quarantineAction)) {
    throw new Error(MEMORY_COMMAND_HELP.subcommands.quarantine);
  }
  const shared: { homeDir?: string; somaHome?: string; substrate?: SubstrateId } = {};
  let limit: number | undefined;
  let principalAuthority = false;
  let body: string | undefined;
  let newId: string | undefined;
  let positionalId: string | undefined;

  for (let index = 0; index < rest.length; index += 1) {
    const arg = rest[index];
    const consumed = consumeSharedMemoryOption(rest, index, arg, shared);
    if (consumed > 0) {
      index += consumed;
      continue;
    }
    if (quarantineAction === "list" && arg === "--limit") {
      const value = Number(readOption(rest, index, arg));
      if (!Number.isInteger(value) || value < 1) throw new Error("--limit must be a positive integer.");
      limit = value;
      index += 1;
    } else if (quarantineAction === "approve" && arg === "--principal-authority") {
      principalAuthority = true;
    } else if (quarantineAction === "approve" && arg === "--body") {
      body = readOption(rest, index, arg);
      index += 1;
    } else if (quarantineAction === "approve" && arg === "--id") {
      newId = readOption(rest, index, arg);
      index += 1;
    } else if (arg.startsWith("-") || quarantineAction === "list") {
      throw new Error(`Unknown option for soma memory quarantine ${quarantineAction}: ${arg}`);
    } else if (positionalId !== undefined) {
      throw new Error(`soma memory quarantine ${quarantineAction} accepts only one note id; unexpected argument: ${arg}`);
    } else {
      positionalId = arg;
    }
  }

  if (quarantineAction === "list") {
    // list is read-only and appends no event, so a substrate tag would be inert.
    if (shared.substrate !== undefined) throw new Error("Unknown option for soma memory quarantine list: --substrate");
    return { quarantineAction, options: { homeDir: shared.homeDir, somaHome: shared.somaHome, ...(limit !== undefined ? { limit } : {}) } };
  }
  if (positionalId === undefined) {
    throw new Error(`soma memory quarantine ${quarantineAction} needs the quarantined note id as its argument.`);
  }
  if (quarantineAction === "archive") {
    return { quarantineAction, options: { ...shared, id: positionalId } };
  }
  // Fail closed at the parser too, so a missing flag is reported before any read.
  if (!principalAuthority) {
    throw new Error("soma memory quarantine approve mints a principal-trust note and requires --principal-authority.");
  }
  return {
    quarantineAction,
    options: {
      ...shared,
      id: positionalId,
      principalAuthority,
      ...(body !== undefined ? { body } : {}),
      ...(newId !== undefined ? { newId } : {}),
    },
  };
}

function consumeIntentionHomeOption(args: string[], index: number, options: MemoryReindexOptions): boolean {
  const arg = args[index];
  if (arg === "--home-dir") options.homeDir = readOption(args, index, arg);
  else if (arg === "--soma-home") options.somaHome = readOption(args, index, arg);
  else return false;
  return true;
}

function parseMemoryIntendArgs(args: string[]): MemoryIntendCliOptions {
  const options: Partial<MemoryIntendCliOptions> & { triggers: string[] } = { triggers: [] };
  for (let index = 0; index < args.length; index += 1) {
    if (consumeIntentionHomeOption(args, index, options)) { index += 1; continue; }
    const arg = args[index];
    switch (arg) {
      case "--trigger": options.triggers.push(readOption(args, index++, arg)); break;
      case "--body": options.body = readOption(args, index++, arg); break;
      case "--origin": {
        const origin = readOption(args, index++, arg);
        if (origin !== "principal" && origin !== "assistant") throw new Error("--origin must be principal or assistant.");
        options.origin = origin;
        break;
      }
      case "--project": options.project = readOption(args, index++, arg); break;
      case "--global": options.global = true; break;
      case "--expires": options.expires = readOption(args, index++, arg); break;
      default: throw new Error(MEMORY_COMMAND_HELP.subcommands.intend);
    }
  }
  const { body, origin } = options;
  if (body === undefined || origin === undefined) throw new Error(MEMORY_COMMAND_HELP.subcommands.intend);
  return { ...options, body, origin };
}

function parseMemoryIntentionsArgs(args: string[]): ListMemoryIntentionsOptions {
  const options: ListMemoryIntentionsOptions = {};
  for (let index = 0; index < args.length; index += 1) {
    if (consumeIntentionHomeOption(args, index, options)) { index += 1; continue; }
    if (args[index] === "--all") options.all = true;
    else throw new Error(MEMORY_COMMAND_HELP.subcommands.intentions);
  }
  return options;
}

function parseMemoryFireIntentionsArgs(args: string[]): FireIntentionsCliOptions {
  const options: FireIntentionsCliOptions = {};
  for (let index = 0; index < args.length; index += 1) {
    if (consumeIntentionHomeOption(args, index, options)) { index += 1; continue; }
    const arg = args[index];
    if (arg === "--session") options.sessionId = readOption(args, index++, arg);
    else if (arg === "--cwd") options.cwd = readOption(args, index++, arg);
    else throw new Error(MEMORY_COMMAND_HELP.subcommands["fire-intentions"]);
  }
  return options;
}

function parseMemoryCancelIntentionArgs(args: string[]): CancelMemoryIntentionOptions {
  const options: Partial<CancelMemoryIntentionOptions> = {};
  for (let index = 0; index < args.length; index += 1) {
    if (consumeIntentionHomeOption(args, index, options)) { index += 1; continue; }
    const arg = args[index];
    if (arg === "--session") options.sessionId = readOption(args, index++, arg);
    else if (!arg.startsWith("-") && options.id === undefined) options.id = arg;
    else throw new Error(MEMORY_COMMAND_HELP.subcommands["cancel-intention"]);
  }
  const { id } = options;
  if (!id) throw new Error(MEMORY_COMMAND_HELP.subcommands["cancel-intention"]);
  return { ...options, id };
}

function parseMemoryBackfillArgs(args: string[]): SomaMemoryBackfillOptions {
  const options: SomaMemoryBackfillOptions = {};
  for (let index = 0; index < args.length; index += 1) {
    const arg = args[index];
    switch (arg) {
      case "--home-dir":
        options.homeDir = readOption(args, index, arg);
        index += 1;
        break;
      case "--soma-home":
        options.somaHome = readOption(args, index, arg);
        index += 1;
        break;
      case "--substrate":
        options.substrate = parseSubstrate(readOption(args, index, arg));
        index += 1;
        break;
      case "--from":
        options.from = readOption(args, index, arg);
        index += 1;
        break;
      case "--type": {
        const value = readOption(args, index, arg);
        if (value !== "semantic" && value !== "procedural") {
          throw new Error(MEMORY_COMMAND_HELP.subcommands.backfill);
        }
        options.type = value;
        index += 1;
        break;
      }
      case "--project":
        options.project = readOption(args, index, arg);
        index += 1;
        break;
      case "--dry-run":
        options.dryRun = true;
        break;
      default:
        throw new Error(MEMORY_COMMAND_HELP.subcommands.backfill);
    }
  }
  return options;
}

function parseMemoryAuditArgs(args: string[]): SomaMemoryAuditOptions {
  // Audit takes ONLY home overrides — no --substrate (it has no substrate behavior;
  // accepting it as a no-op is confusing for a health gate).
  const options: SomaMemoryAuditOptions = {};
  for (let index = 0; index < args.length; index += 1) {
    const arg = args[index];
    if (arg === "--home-dir") {
      options.homeDir = readOption(args, index, arg);
      index += 1;
    } else if (arg === "--soma-home") {
      options.somaHome = readOption(args, index, arg);
      index += 1;
    } else if (arg === "--replication-stale-hours") {
      const value = Number(readOption(args, index, arg));
      if (!Number.isInteger(value) || value < 1) {
        throw new Error("--replication-stale-hours must be a positive integer.");
      }
      options.replicationStaleHours = value;
      index += 1;
    } else {
      throw new Error(MEMORY_COMMAND_HELP.subcommands.audit);
    }
  }
  return options;
}

function parseMemoryReportArgs(args: string[]): MemoryReportCliOptions {
  const options: MemoryReportCliOptions = {};
  for (let index = 0; index < args.length; index += 1) {
    if (consumeIntentionHomeOption(args, index, options)) { index += 1; continue; }
    const arg = args[index];
    if (arg === "--out") options.out = readOption(args, index++, arg);
    else throw new Error(MEMORY_COMMAND_HELP.subcommands.report);
  }
  return options;
}

function parseMemoryConsolidateArgs(args: string[]): SomaMemoryConsolidateOptions {
  const options: SomaMemoryConsolidateOptions = {};
  for (let index = 0; index < args.length; index += 1) {
    const arg = args[index];
    const consumed = consumeSharedMemoryOption(args, index, arg, options);
    if (consumed > 0) {
      index += consumed;
      continue;
    }
    switch (arg) {
      case "--dry-run":
        options.dryRun = true;
        break;
      case "--gc-state":
        options.gcState = true;
        break;
      default:
        throw new Error(`Unknown option: ${arg}`);
    }
  }
  return options;
}

/**
 * Consume a shared home/substrate option (`--home-dir`, `--soma-home`,
 * `--substrate`) into `options`. Returns the number of EXTRA argv entries consumed
 * (the option's value) — so the caller advances by exactly that, never over-skipping
 * a following option — or 0 if `arg` was not a shared option. All shared options
 * take a value today; returning the count keeps that from being a hidden assumption.
 */
function consumeSharedMemoryOption(
  args: string[],
  index: number,
  arg: string,
  options: { homeDir?: string; somaHome?: string; substrate?: SubstrateId },
): number {
  switch (arg) {
    case "--home-dir":
      options.homeDir = readOption(args, index, arg);
      return 1;
    case "--soma-home":
      options.somaHome = readOption(args, index, arg);
      return 1;
    case "--substrate":
      options.substrate = parseSubstrate(readOption(args, index, arg));
      return 1;
    default:
      return 0;
  }
}

function parseMemoryDigestArgs(args: string[]): SomaMemoryDigestOptions {
  const options: Partial<SomaMemoryDigestOptions> = {};
  for (let index = 0; index < args.length; index += 1) {
    const arg = args[index];
    const consumed = consumeSharedMemoryOption(args, index, arg, options);
    if (consumed > 0) {
      index += consumed;
      continue;
    }
    switch (arg) {
      case "--session":
        options.sessionId = readOption(args, index, arg);
        index += 1;
        break;
      case "--body":
        options.body = readOption(args, index, arg);
        index += 1;
        break;
      default:
        throw new Error(`Unknown option: ${arg}`);
    }
  }
  const missing: string[] = [];
  if (!options.sessionId) missing.push("--session");
  if (options.body === undefined) missing.push("--body");
  if (missing.length > 0) {
    throw new Error(`soma memory digest is missing required option(s): ${missing.join(", ")}.`);
  }
  return options as SomaMemoryDigestOptions;
}

function parseActionApproval(value: string): SomaMemoryActionApproval {
  if ((SOMA_MEMORY_ACTION_APPROVALS as readonly string[]).includes(value)) {
    return value as SomaMemoryActionApproval;
  }
  throw new Error(`--approval must be one of ${SOMA_MEMORY_ACTION_APPROVALS.join(", ")}.`);
}

function parseMemoryActionArgs(args: string[]): SomaMemoryActionOptions {
  const options: Partial<SomaMemoryActionOptions> = {};
  for (let index = 0; index < args.length; index += 1) {
    const arg = args[index];
    const consumed = consumeSharedMemoryOption(args, index, arg, options);
    if (consumed > 0) {
      index += consumed;
      continue;
    }
    switch (arg) {
      case "--slug":
        options.slug = readOption(args, index, arg);
        index += 1;
        break;
      case "--session":
        options.sessionId = readOption(args, index, arg);
        index += 1;
        break;
      case "--planned-action":
        options.plannedAction = readOption(args, index, arg);
        index += 1;
        break;
      case "--approval":
        options.approval = parseActionApproval(readOption(args, index, arg));
        index += 1;
        break;
      case "--outcome":
        options.outcome = readOption(args, index, arg);
        index += 1;
        break;
      default:
        throw new Error(`Unknown option: ${arg}`);
    }
  }
  const missing: string[] = [];
  if (!options.slug) missing.push("--slug");
  if (!options.plannedAction) missing.push("--planned-action");
  if (!options.approval) missing.push("--approval");
  if (missing.length > 0) {
    throw new Error(`soma memory action is missing required option(s): ${missing.join(", ")}.`);
  }
  return options as SomaMemoryActionOptions;
}

function parseMemoryReindexArgs(args: string[]): MemoryReindexOptions {
  const options: MemoryReindexOptions = {};
  for (let index = 0; index < args.length; index += 1) {
    const arg = args[index];
    switch (arg) {
      case "--home-dir":
        options.homeDir = readOption(args, index, arg);
        index += 1;
        break;
      case "--soma-home":
        options.somaHome = readOption(args, index, arg);
        index += 1;
        break;
      default:
        throw new Error(`Unknown option: ${arg}`);
    }
  }
  return options;
}

function parseMemoryReprojectArgs(args: string[]): MemoryReprojectOptions {
  const options: MemoryReprojectOptions = {};
  for (let index = 0; index < args.length; index += 1) {
    const arg = args[index];
    const consumed = consumeSharedMemoryOption(args, index, arg, options);
    if (consumed > 0) {
      index += consumed;
      continue;
    }
    switch (arg) {
      case "--substrate-home":
        options.substrateHome = readOption(args, index, arg);
        index += 1;
        break;
      default:
        throw new Error(`Unknown option: ${arg}`);
    }
  }
  return options;
}

/**
 * Parsed shape shared by the two query-style memory commands (`search`, `recall`):
 * both take a single query (positional or `--query`), an optional positive-integer
 * `--limit`, and the standard home overrides. One parser so a future flag change
 * can't drift the two apart (and so the `--limit` integer contract is enforced in
 * exactly one place).
 */
interface QueryCommandArgs {
  homeDir?: string;
  somaHome?: string;
  query: string;
  limit?: number;
}

function parseQueryCommandArgs(args: string[], commandLabel: string): QueryCommandArgs {
  const options: Partial<QueryCommandArgs> = {};
  let positionalQuery: string | undefined;

  for (let index = 0; index < args.length; index += 1) {
    const arg = args[index];

    switch (arg) {
      case "--home-dir":
        options.homeDir = readOption(args, index, arg);
        index += 1;
        break;
      case "--soma-home":
        options.somaHome = readOption(args, index, arg);
        index += 1;
        break;
      case "--query":
        options.query = readOption(args, index, arg);
        index += 1;
        break;
      case "--limit": {
        // Strict integer: Number.parseInt would silently accept "2.5"→2 and
        // "1e2"→1, contradicting the positive-integer contract the API also
        // enforces. Number(...) rejects any non-numeric-integer spelling.
        const raw = readOption(args, index, arg);
        const value = Number(raw);
        if (!Number.isInteger(value) || value < 1) {
          throw new Error("--limit must be a positive integer.");
        }
        options.limit = value;
        index += 1;
        break;
      }
      default:
        if (arg.startsWith("-")) {
          throw new Error(`Unknown option: ${arg}`);
        }
        if (positionalQuery !== undefined) {
          throw new Error(`soma memory ${commandLabel} accepts only one positional query; unexpected argument: ${arg}`);
        }
        positionalQuery = arg;
    }
  }

  options.query ??= positionalQuery;

  if (!options.query) {
    throw new Error(`soma memory ${commandLabel} needs a query; pass it as the first argument or --query <text>.`);
  }

  return options as QueryCommandArgs;
}

function parseMemorySearchArgs(args: string[]): SomaMemorySearchOptions {
  // Handled here rather than in `parseQueryCommandArgs`, which `recall` shares:
  // recall reads curated notes only, so a flag about the operational-state tree
  // would be inert there and inert flags read as supported ones.
  const includeState = args.includes("--include-state");
  const rest = args.filter((arg) => arg !== "--include-state");
  const options = parseQueryCommandArgs(rest, "search");
  return includeState ? { ...options, includeState: true } : options;
}

function parseMemoryRecallArgs(args: string[]): SomaMemoryRecallOptions {
  // Same split as search's --include-state: the flag means something only to recall.
  const includeLegacy = args.includes("--include-legacy");
  const options = parseQueryCommandArgs(args.filter((arg) => arg !== "--include-legacy"), "recall");
  return includeLegacy ? { ...options, includeLegacy: true } : options;
}

function parseMemoryPromoteArgs(args: string[]): SomaMemoryPromotionOptions {
  const options: Partial<SomaMemoryPromotionOptions> = {};

  for (let index = 0; index < args.length; index += 1) {
    const arg = args[index];

    switch (arg) {
      case "--home-dir":
        options.homeDir = readOption(args, index, arg);
        index += 1;
        break;
      case "--soma-home":
        options.somaHome = readOption(args, index, arg);
        index += 1;
        break;
      case "--substrate":
        options.substrate = parseSubstrate(readOption(args, index, arg));
        index += 1;
        break;
      case "--from-run":
        options.fromRun = readOption(args, index, arg);
        index += 1;
        break;
      case "--store":
        options.store = parseMemoryPromotionStore(readOption(args, index, arg));
        index += 1;
        break;
      case "--title":
        options.title = readOption(args, index, arg);
        index += 1;
        break;
      case "--lesson":
        options.lesson = readOption(args, index, arg);
        index += 1;
        break;
      case "--applies-when":
        options.appliesWhen = readOption(args, index, arg);
        index += 1;
        break;
      case "--evidence":
        (options.evidence ??= []).push(readOption(args, index, arg));
        index += 1;
        break;
      case "--principal-authority":
        options.principalAuthority = true;
        break;
      default:
        throw new Error(`Unknown option: ${arg}`);
    }
  }

  const missing: string[] = [];
  if (!options.fromRun) missing.push("--from-run");
  if (!options.store) missing.push("--store");
  if (!options.title) missing.push("--title");
  if (missing.length > 0) {
    throw new Error(`soma memory promote is missing required option(s): ${missing.join(", ")}.`);
  }

  return options as SomaMemoryPromotionOptions;
}

function parseMemoryPromotionStore(value: string): SomaMemoryPromotionStore {
  // Delegates to the canonical enumeration (types.ts) instead of re-listing the
  // store literals — the same array `paths.promoted()` maps to on-disk dirs.
  if ((SOMA_MEMORY_PROMOTION_STORES as readonly string[]).includes(value)) {
    return value as SomaMemoryPromotionStore;
  }

  throw new Error(`--store must be one of ${SOMA_MEMORY_PROMOTION_STORES.join(", ")}.`);
}

function parseWriteTrigger(value: string): SomaMemoryWriteTrigger {
  // `consolidation` is a valid SDK trigger but not a public-CLI one — it needs
  // consolidationAuthority, which is SDK-only. Reject it here with a clear parse
  // error instead of letting it fail later inside the writer.
  if (value === "consolidation") {
    throw new Error("--trigger consolidation is an internal (M6) SDK path, not available on the public CLI.");
  }
  if (value === "principal-correction" || value === "import") {
    return value;
  }
  throw new Error(`--trigger must be principal-correction or import (consolidation is SDK-only).`);
}

function parseWriteType(value: string): SomaMemoryNoteType {
  if (!isWritableNoteType(value)) {
    throw new Error(`--type must be ${WRITABLE_NOTE_TYPES.join(" or ")} (episodic writes go through digest/action, M5).`);
  }
  return value;
}

function parseMemoryWriteArgs(args: string[]): SomaMemoryWriteOptions {
  const options: Partial<SomaMemoryWriteOptions> = {};
  let mergeTarget: string | undefined;
  let supersedeTarget: string | undefined;

  for (let index = 0; index < args.length; index += 1) {
    const arg = args[index];

    switch (arg) {
      case "--home-dir":
        options.homeDir = readOption(args, index, arg);
        index += 1;
        break;
      case "--soma-home":
        options.somaHome = readOption(args, index, arg);
        index += 1;
        break;
      case "--substrate":
        options.substrate = parseSubstrate(readOption(args, index, arg));
        index += 1;
        break;
      case "--trigger":
        options.trigger = parseWriteTrigger(readOption(args, index, arg));
        index += 1;
        break;
      case "--id":
        options.id = readOption(args, index, arg);
        index += 1;
        break;
      case "--type":
        options.type = parseWriteType(readOption(args, index, arg));
        index += 1;
        break;
      case "--body":
        options.body = readOption(args, index, arg);
        index += 1;
        break;
      case "--project":
        options.project = readOption(args, index, arg);
        index += 1;
        break;
      case "--source-of-truth":
        options.sourceOfTruth = readOption(args, index, arg);
        index += 1;
        break;
      case "--links":
        options.links = readOption(args, index, arg)
          .split(",")
          .map((entry) => entry.trim())
          .filter((entry) => entry.length > 0);
        index += 1;
        break;
      case "--recall-trigger":
        // Maps to the note's `hook` frontmatter field (M0 schema). The
        // user-facing flag avoids the reserved `hook` term (CONTEXT.md).
        options.hook = readOption(args, index, arg);
        index += 1;
        break;
      case "--review":
        options.review = readOption(args, index, arg);
        index += 1;
        break;
      case "--provenance":
        options.provenance = readOption(args, index, arg);
        index += 1;
        break;
      case "--merge":
        mergeTarget = readOption(args, index, arg);
        index += 1;
        break;
      case "--supersede":
        supersedeTarget = readOption(args, index, arg);
        index += 1;
        break;
      case "--force":
        options.force = true;
        break;
      case "--upsert":
        options.upsert = true;
        break;
      case "--principal-authority":
        options.principalAuthority = true;
        break;
      case "--trust":
        throw new Error(
          "soma memory write has no --trust flag: trust is derived from --trigger " +
            "(principal-correction→principal, import→quarantined, consolidation→assistant).",
        );
      default:
        throw new Error(`Unknown option: ${arg}`);
    }
  }

  if (mergeTarget !== undefined && supersedeTarget !== undefined) {
    throw new Error("soma memory write accepts --merge or --supersede, not both.");
  }
  if (options.upsert === true && (mergeTarget !== undefined || supersedeTarget !== undefined)) {
    throw new Error("soma memory write --upsert only applies to a create-mode collision; it cannot be combined with --merge or --supersede.");
  }
  if (options.upsert === true && options.force === true) {
    throw new Error("soma memory write --upsert and --force are mutually exclusive (force skips the dedup scan entirely; upsert needs it to run).");
  }
  if (!options.trigger) {
    throw new Error("soma memory write needs --trigger <principal-correction|import>.");
  }
  if (options.body === undefined) {
    throw new Error("soma memory write needs --body <text>.");
  }

  if (mergeTarget !== undefined) {
    // merge edits an existing note in place — it takes neither a new id nor a
    // type. Reject them rather than silently ignoring (the target is --merge <id>).
    if (options.id !== undefined || options.type !== undefined) {
      throw new Error("soma memory write --merge takes neither --id nor --type; the target is --merge <id>.");
    }
    options.mode = "merge";
    options.targetId = mergeTarget;
  } else if (supersedeTarget !== undefined) {
    options.mode = "supersede";
    options.targetId = supersedeTarget;
  } else {
    options.mode = "create";
  }

  // create + supersede both mint a new note and need id + type.
  if (options.mode !== "merge") {
    const missing: string[] = [];
    if (!options.id) missing.push("--id");
    if (!options.type) missing.push("--type");
    if (missing.length > 0) {
      throw new Error(`soma memory ${options.mode} is missing required option(s): ${missing.join(", ")}.`);
    }
  }

  return options as SomaMemoryWriteOptions;
}

function parseMemoryVerifyArgs(args: string[]): SomaMemoryVerifyOptions {
  const options: Partial<SomaMemoryVerifyOptions> = {};
  let positionalId: string | undefined;

  for (let index = 0; index < args.length; index += 1) {
    const arg = args[index];

    switch (arg) {
      case "--home-dir":
        options.homeDir = readOption(args, index, arg);
        index += 1;
        break;
      case "--soma-home":
        options.somaHome = readOption(args, index, arg);
        index += 1;
        break;
      case "--substrate":
        options.substrate = parseSubstrate(readOption(args, index, arg));
        index += 1;
        break;
      case "--id":
        options.id = readOption(args, index, arg);
        index += 1;
        break;
      case "--principal-authority":
        options.principalAuthority = true;
        break;
      default:
        if (arg.startsWith("-")) {
          throw new Error(`Unknown option: ${arg}`);
        }
        if (positionalId !== undefined) {
          throw new Error(`soma memory verify accepts only one positional id; unexpected argument: ${arg}`);
        }
        positionalId = arg;
    }
  }

  // Reject a conflicting positional + --id rather than silently preferring one —
  // verify is a mutating command, so an ignored id must not slip through.
  if (options.id !== undefined && positionalId !== undefined && options.id !== positionalId) {
    throw new Error(`soma memory verify got two different ids ("${positionalId}" and --id "${options.id}"); pass only one.`);
  }
  options.id ??= positionalId;
  if (!options.id) {
    throw new Error("soma memory verify needs a note id; pass it as the first argument or --id <id>.");
  }

  return options as SomaMemoryVerifyOptions;
}

/**
 * #427 — `soma memory used <id>`. No `--principal-authority`/consolidation flag:
 * unlike verify, the "used" signal needs no per-call authority (see
 * `resurfaceMemoryNote`'s docstring in `memory-write.ts` for the trust-scoping).
 */
function parseMemoryUsedArgs(args: string[]): SomaMemoryResurfaceOptions {
  const options: Partial<SomaMemoryResurfaceOptions> = {};
  let positionalId: string | undefined;

  for (let index = 0; index < args.length; index += 1) {
    const arg = args[index];

    switch (arg) {
      case "--home-dir":
        options.homeDir = readOption(args, index, arg);
        index += 1;
        break;
      case "--soma-home":
        options.somaHome = readOption(args, index, arg);
        index += 1;
        break;
      case "--substrate":
        options.substrate = parseSubstrate(readOption(args, index, arg));
        index += 1;
        break;
      case "--id":
        options.id = readOption(args, index, arg);
        index += 1;
        break;
      default:
        if (arg.startsWith("-")) {
          throw new Error(`Unknown option: ${arg}`);
        }
        if (positionalId !== undefined) {
          throw new Error(`soma memory used accepts only one positional id; unexpected argument: ${arg}`);
        }
        positionalId = arg;
    }
  }

  // Reject a conflicting positional + --id rather than silently preferring one —
  // used is a mutating command, so an ignored id must not slip through.
  if (options.id !== undefined && positionalId !== undefined && options.id !== positionalId) {
    throw new Error(`soma memory used got two different ids ("${positionalId}" and --id "${options.id}"); pass only one.`);
  }
  options.id ??= positionalId;
  if (!options.id) {
    throw new Error("soma memory used needs a note id; pass it as the first argument or --id <id>.");
  }

  return options as SomaMemoryResurfaceOptions;
}

export function memoryIntentionActor(env: NodeJS.ProcessEnv = process.env, headless = false): SomaFeedbackActor {
  return env.RANGER_JOURNAL_PATH ? "automated"
    : headless || env.CLAUDE_CODE_ENTRYPOINT?.startsWith("sdk-") ? "sdk" : "interactive";
}

export async function runMemoryCli(parsed: ParsedMemoryArgs): Promise<string> {
  switch (parsed.action) {
    case "intend": {
      const intention = await writeMemoryIntention({ ...parsed.options, actor: memoryIntentionActor() });
      return `Remembered intention ${intention.id} (${intention.origin}) for ${intention.triggers.map((phrase) => JSON.stringify(phrase)).join(", ")}; cancel with: soma memory cancel-intention ${intention.id}`;
    }
    case "intentions": {
      const intentions = await listMemoryIntentions(parsed.options);
      return intentions.length === 0 ? (parsed.options.all ? "No intentions." : "No live intentions.") : intentions.map((entry) =>
        `${entry.id} [${entry.state}] (${entry.origin}, ${entry.global ? "global" : entry.project}, expires ${entry.expires}) ${entry.triggers.map((phrase) => JSON.stringify(phrase)).join(", ")}: ${JSON.stringify(entry.body)}`,
      ).join("\n");
    }
    case "fire-intentions": {
      const { cwd, ...options } = parsed.options;
      const project = cwd === undefined ? undefined : await resolveIntentionProject(cwd);
      return await fireMemoryIntentions({ ...options, prompt: await Bun.stdin.text(), project, actor: memoryIntentionActor() }) ?? "";
    }
    case "cancel-intention": {
      const result = await cancelMemoryIntention(parsed.options);
      return result.cancelled ? `Cancelled intention ${result.id}.` : `Intention ${result.id} is already retired.`;
    }
    case "promote":
      return formatMemoryPromotionResult(await promoteAlgorithmRunMemory(parsed.options));
    case "write":
      return formatMemoryWriteResult(await writeMemoryNote(parsed.options));
    case "verify":
      return formatMemoryVerifyResult(await verifyMemoryNote(parsed.options));
    case "used":
      return formatMemoryResurfaceResult(await resurfaceMemoryNote(parsed.options));
    case "search":
      return formatMemorySearchResult(await searchSomaMemory(parsed.options));
    case "recall":
      return formatMemoryRecallResult(await recallMemory(parsed.options));
    case "reindex":
      return formatMemoryReindexResult(await rebuildMemoryIndex(parsed.options));
    case "reproject":
      return formatMemoryReprojectResult(
        await reprojectSubstrateMemoryProjection({
          substrate: parsed.options.substrate ?? "claude-code",
          homeDir: parsed.options.homeDir,
          somaHome: parsed.options.somaHome,
          substrateHome: parsed.options.substrateHome,
        }),
      );
    case "digest":
      return formatMemoryDigestResult(await writeSessionDigest(parsed.options));
    case "action":
      return formatMemoryActionResult(await writeMemoryAction(parsed.options));
    case "consolidate":
      return formatMemoryConsolidateResult(await consolidateMemory(parsed.options));
    case "audit": {
      const audit = await auditMemory(parsed.options);
      const report = formatMemoryAuditResult(audit);
      // A deterministic gate: an unhealthy tree (abnormal root, schema-invalid note, stale INDEX, or stuck replication clone)
      // exits NON-ZERO so the audit can fail CI / a pre-consolidation check. The full
      // report is carried on the error so it is still shown.
      if (!audit.healthy) throw new SomaCliError(report, 1);
      return report;
    }
    case "report": {
      const report = await writeMemoryReport({
        ...parsed.options,
        format: { audit: formatMemoryAuditResult, consolidate: formatMemoryConsolidateResult },
      });
      return `Soma memory report: ${report.path}\n${report.durableNotes} durable note(s), ${report.digests} digest(s)`;
    }
    case "backfill": {
      const result = await runMemoryBackfill(parsed.options);
      const report = formatMemoryBackfillResult(result);
      // A non-dry-run with per-file write errors exits NON-ZERO so a scripted
      // backfill surfaces partial failure (the full account is on the error).
      if (!result.dryRun && result.errorCount > 0) throw new SomaCliError(report, 1);
      return report;
    }
    case "quarantine":
      return runMemoryQuarantineCli(parsed.options);
  }
}

async function runMemoryQuarantineCli(parsed: MemoryQuarantineCliOptions): Promise<string> {
  switch (parsed.quarantineAction) {
    case "list":
      return formatQuarantineListResult(await listQuarantinedNotes(parsed.options));
    case "approve":
      return formatQuarantineApproveResult(await approveQuarantinedNote(parsed.options));
    case "archive":
      return formatQuarantineArchiveResult(await archiveQuarantinedNote(parsed.options));
  }
}

/*
 * Quarantine triage: the principal's way to review backfilled notes and either
 * promote or retire them. `soma memory backfill` imports legacy markdown at
 * `quarantined` trust, and nothing short of a fresh principal-authored write
 * lifts a note out of it.
 *
 * - list ranks the active quarantined notes by how often recall returned them
 *   (the `memory.recall` journal), then by `last_verified`, then by id. Read-only.
 * - approve supersedes the quarantined note with a principal-trust copy through
 *   `writeMemoryNote` (mode `supersede`, trigger `principal-correction`), whose
 *   own governance demands `principalAuthority`, journals one
 *   `memory.write.supersede` event and rolls both files back if that write
 *   fails. The INDEX is rebuilt after the write commits so the new note is
 *   admitted at once; a failed rebuild is reported with the reindex recovery.
 * - archive closes the note (`valid_until` = today) with no replacement through
 *   the same atomic write + event primitive and journals a
 *   `memory.quarantine.archive` event. The file stays, so backfill's manifest
 *   still sees it and never re-imports it.
 *
 * approve and archive refuse any note that is not active and quarantined.
 *
 * This lives in the CLI module rather than under src/memory/ on purpose: it is
 * composed only from the memory component's public write, index and note
 * entries, and keeping it out of src/memory/ keeps the memory component's
 * import closure under its ceiling.
 */

export interface SomaMemoryQuarantineListOptions {
  homeDir?: string;
  somaHome?: string;
  /** Cap on listed notes. Default 20. */
  limit?: number;
}

/** One active quarantined note, as `soma memory quarantine list` ranks it. */
export interface SomaMemoryQuarantinedNote {
  id: string;
  type: SomaMemoryNoteType;
  path: string;
  /** Times a `memory.recall` event returned this id. */
  recalled: number;
  lastVerified: string;
  sourceOfTruth: string | null;
  hook: string | null;
}

export interface SomaMemoryQuarantineListResult {
  somaHome: string;
  /** Every active quarantined note, before `limit` applied. */
  total: number;
  /** Ranked by recall hits desc, then `last_verified` desc, then id asc. */
  notes: SomaMemoryQuarantinedNote[];
  /** Corpus files that could not be read or parsed. */
  unreadable: string[];
}

export interface SomaMemoryQuarantineApproveOptions {
  homeDir?: string;
  somaHome?: string;
  substrate?: SubstrateId;
  now?: Date;
  /** The quarantined note to approve. */
  id: string;
  /** Id of the principal-trust replacement. Default `<id>-approved`. */
  newId?: string;
  /** Revised body for the replacement. Default: the quarantined note's body, verbatim. */
  body?: string;
  /** Required: approval mints a principal-trust note. */
  principalAuthority?: boolean;
}

export interface SomaMemoryQuarantineApproveResult {
  /** The Soma home the approval wrote to; the reindex recovery must target it. */
  somaHome: string;
  /** The supersede write: the principal-trust replacement and the closed quarantined note's id. */
  write: SomaMemoryWriteResult;
  /** The INDEX rebuild that admits the replacement; null when it failed after the write committed. */
  index: SomaMemoryIndexResult | null;
  /** Why the INDEX rebuild failed; `soma memory reindex` recovers. */
  indexError?: string;
}

export interface SomaMemoryQuarantineArchiveOptions {
  homeDir?: string;
  somaHome?: string;
  substrate?: SubstrateId;
  now?: Date;
  /** The quarantined note to close without a replacement. */
  id: string;
}

export interface SomaMemoryQuarantineArchiveResult {
  somaHome: string;
  path: string;
  note: SomaMemoryNote;
  event: SomaMemoryEvent;
}

const DEFAULT_QUARANTINE_LIST_LIMIT = 20;
const APPROVED_ID_SUFFIX = "-approved";

/** Milliseconds of a `YYYY-MM-DD` date at UTC midnight. */
function isoDateMs(isoDate: string): number {
  return Date.parse(`${isoDate}T00:00:00.000Z`);
}

/** List active quarantined notes, most-recalled first. */
export async function listQuarantinedNotes(options: SomaMemoryQuarantineListOptions = {}): Promise<SomaMemoryQuarantineListResult> {
  const limit = options.limit ?? DEFAULT_QUARANTINE_LIST_LIMIT;
  if (!Number.isInteger(limit) || limit < 1) {
    throw new Error(`quarantine list limit must be a positive integer (got ${String(options.limit)}).`);
  }
  const somaHome = createPaths(options).root();
  const { notes, unreadable } = await collectDurableNotes(somaHome);
  const quarantined = notes.filter((scanned) => scanned.note.trust === "quarantined" && scanned.note.valid_until === null);
  const counts = quarantined.length > 0 ? await computeNoteRetrievalCounts(somaHome) : new Map<string, { recalled: number }>();

  const ranked: SomaMemoryQuarantinedNote[] = quarantined
    .map(({ note, path }) => ({
      id: note.id,
      type: note.type,
      path,
      recalled: counts.get(note.id)?.recalled ?? 0,
      lastVerified: note.last_verified,
      sourceOfTruth: note.source_of_truth,
      hook: note.hook ?? null,
    }))
    .sort(
      (a, b) =>
        b.recalled - a.recalled ||
        isoDateMs(b.lastVerified) - isoDateMs(a.lastVerified) ||
        a.id.localeCompare(b.id),
    );

  return { somaHome, total: ranked.length, notes: ranked.slice(0, limit), unreadable };
}

/**
 * The default replacement id: `<id>-approved`, trimmed so the whole id stays within the id length cap.
 * An id that already ends in `-approved` can trim back to itself; it gets `-approved-2`, which cannot equal an id ending in `-approved`.
 */
export function defaultApprovedNoteId(id: string): string {
  const candidate = withSuffix(id, APPROVED_ID_SUFFIX);
  return candidate === id ? withSuffix(id, `${APPROVED_ID_SUFFIX}-2`) : candidate;
}

function withSuffix(id: string, suffix: string): string {
  return `${id.slice(0, NOTE_ID_MAX_LEN - suffix.length).replace(/-+$/g, "")}${suffix}`;
}

/** Load `id` and refuse unless it is an active quarantined note. */
async function loadActiveQuarantined(somaHome: string, id: string, act: string): Promise<LoadedNote> {
  const loaded = await loadNoteById(somaHome, id);
  if (loaded.note.trust !== "quarantined") {
    throw new MemoryNoteError(`Cannot ${act} note ${id}: its trust is ${loaded.note.trust}, not quarantined.`, "id");
  }
  if (loaded.note.valid_until !== null) {
    throw new MemoryNoteError(`Cannot ${act} note ${id}: it is already closed (valid_until ${loaded.note.valid_until}).`, "id");
  }
  return loaded;
}

/**
 * Supersede a quarantined note with a principal-trust replacement. The
 * replacement keeps the note's type, project, source of truth, links and recall
 * trigger; its body is `options.body` when given, else the quarantined body.
 */
export async function approveQuarantinedNote(options: SomaMemoryQuarantineApproveOptions): Promise<SomaMemoryQuarantineApproveResult> {
  if (options.principalAuthority !== true) {
    throw new MemoryNoteError(
      `Approving a quarantined note mints a principal-trust note and requires --principal-authority.`,
      "principalAuthority",
    );
  }
  const somaHome = createPaths(options).root();
  const { note, type } = await loadActiveQuarantined(somaHome, options.id, "approve");

  const write = await writeMemoryNote({
    somaHome,
    substrate: options.substrate,
    now: options.now,
    mode: "supersede",
    trigger: "principal-correction",
    principalAuthority: true,
    targetId: note.id,
    id: options.newId ?? defaultApprovedNoteId(note.id),
    type,
    body: options.body ?? note.body,
    project: note.project,
    sourceOfTruth: note.source_of_truth,
    links: note.links,
    ...(note.hook !== undefined ? { hook: note.hook } : {}),
  });
  // The supersede above is committed. A failed rebuild must not read as a
  // failed approval (a retry would be refused: the original is now closed), so
  // it is reported with the reindex recovery instead of thrown.
  try {
    return { somaHome, write, index: await rebuildMemoryIndex({ somaHome }) };
  } catch (error) {
    return { somaHome, write, index: null, indexError: error instanceof Error ? error.message : String(error) };
  }
}

/** Close a quarantined note without a replacement. The file stays; recall stops returning it. */
export async function archiveQuarantinedNote(options: SomaMemoryQuarantineArchiveOptions): Promise<SomaMemoryQuarantineArchiveResult> {
  const somaHome = createPaths(options).root();
  const now = options.now ?? new Date();
  const { path, type, note, raw } = await loadActiveQuarantined(somaHome, options.id, "archive");
  // No incoming content, so this resolves the VERIFY shape: only the target's
  // own tier authority applies, and quarantined needs none.
  const governance = resolveMutationGovernance(undefined, note, {});
  const closed = { ...note, valid_until: now.toISOString().slice(0, 10) };
  const event = await writeNotesAtomically(
    somaHome,
    now,
    options.substrate,
    "memory.quarantine.archive",
    [{ path, flag: "w", note: closed, priorRaw: raw }],
    {
      summary: `Archived quarantined memory note ${note.id} (${type}); closed ${closed.valid_until}`,
      artifactPaths: [path],
      metadata: { id: note.id, type, ...governance.eventMeta },
    },
  );
  // No INDEX rebuild: the INDEX never admits a quarantined note, so closing one changes nothing there.
  return { somaHome, path, note: closed, event };
}

function formatQuarantineListResult(result: SomaMemoryQuarantineListResult): string {
  const lines = [
    "Soma memory quarantine list",
    `somaHome: ${sanitizeNoteText(result.somaHome)}`,
    `quarantined: ${result.total} active note(s), showing ${result.notes.length}`,
    "",
  ];
  if (result.notes.length === 0) lines.push("No quarantined notes.");
  for (const note of result.notes) {
    const hook = note.hook === null ? "" : ` · ${sanitizeNoteText(note.hook, { oneLine: true })}`;
    lines.push(`- ${sanitizeNoteText(note.id)} [${note.type}] · recalled ${note.recalled}x · verified ${note.lastVerified}${hook}`);
    if (note.sourceOfTruth !== null) lines.push(`  source: ${sanitizeNoteText(note.sourceOfTruth, { oneLine: true })}`);
  }
  if (result.unreadable.length > 0) {
    lines.push(`⚠ ${result.unreadable.length} corpus file(s) unreadable — the list may be incomplete.`);
  }
  return lines.join("\n");
}

function formatQuarantineApproveResult(result: SomaMemoryQuarantineApproveResult): string {
  const { write } = result;
  const lines = [
    "Soma memory quarantine approve",
    `id: ${write.note.id}`,
    `type: ${write.note.type}`,
    `trust: ${write.note.trust}`,
    `path: ${write.path}`,
    `superseded: ${write.supersededId} (valid_until set)`,
    `event: ${write.event.id}`,
  ];
  if (result.index !== null) return [...lines, `index: ${result.index.path} (${result.index.rendered} line(s))`].join("\n");
  const report = [
    ...lines,
    `index: rebuild FAILED (${sanitizeNoteText(result.indexError ?? "unknown error", { oneLine: true })})`,
    `The approval is committed; run \`soma memory reindex --soma-home '${result.somaHome.replaceAll("'", "'\\''")}'\` to admit the new note to the INDEX.`,
  ].join("\n");
  throw new SomaCliError(report, 1);
}

function formatQuarantineArchiveResult(result: SomaMemoryQuarantineArchiveResult): string {
  return [
    "Soma memory quarantine archive",
    `id: ${result.note.id}`,
    `valid_until: ${result.note.valid_until}`,
    `path: ${result.path}`,
    `event: ${result.event.id}`,
  ].join("\n");
}

function formatMemoryBackfillResult(result: SomaMemoryBackfillResult): string {
  if (result.dryRun) {
    const wouldImport = result.entries.filter((e) => e.status === undefined);
    const alreadyImported = result.entries.filter((e) => e.status === "skipped-manifest");
    const errored = result.entries.filter((e) => e.status === "error");
    const skipSummary = alreadyImported.length > 0 ? `, skip ${alreadyImported.length} already imported` : "";
    const lines = [
      `Soma memory backfill (dry-run — nothing changed) from ${result.from}`,
      `would import ${wouldImport.length} file(s)${skipSummary}:`,
      ...wouldImport.map((e) => `  ${e.relativePath} → ${e.type}/${e.noteId}.md (created ${e.created})`),
      ...alreadyImported.map((e) => `  [skip] ${e.relativePath} → ${e.type}/${e.noteId}.md (already imported)`),
      ...errored.map((e) => `  [error] ${e.relativePath}: ${e.detail ?? ""}`),
    ];
    if (result.entries.length === 0) lines.push("  (no eligible source files found)");
    return lines.join("\n");
  }
  const lines = [
    `Soma memory backfill from ${result.from}`,
    `written: ${result.writtenCount} · skipped (already imported): ${result.skippedManifestCount} · ` +
      `skipped (duplicate): ${result.skippedDuplicateCount} · errors: ${result.errorCount}`,
    `manifest: ${result.manifestPath}`,
  ];
  type BackfillEntry = SomaMemoryBackfillResult["entries"][number];
  const appendSection = (
    status: BackfillEntry["status"],
    heading: string,
    format: (e: BackfillEntry) => string,
  ): void => {
    const matched = result.entries.filter((e) => e.status === status);
    if (matched.length === 0) return;
    lines.push(heading);
    for (const e of matched) lines.push(format(e));
  };
  appendSection(
    "written",
    "imported (quarantined — recall-discoverable with a ⚠ banner; excluded from INDEX until re-authored at higher trust via principal-correction/supersede — verify alone does not elevate):",
    (e) => `  ${e.relativePath} → ${e.type}/${e.noteId}.md`,
  );
  appendSection("skipped-duplicate", "skipped as duplicates of existing notes:", (e) => `  ${e.relativePath}: ${e.detail ?? ""}`);
  appendSection("error", "errors:", (e) => `  ${e.relativePath}: ${e.detail ?? ""}`);
  return lines.join("\n");
}

function formatMemoryAuditResult(result: SomaMemoryAuditResult): string {
  const lines = [
    result.healthy ? "Soma memory audit: HEALTHY" : "Soma memory audit: UNHEALTHY",
    ...result.probes.map((p) => `  [${p.ok ? "ok" : "FAIL"}] ${p.name}: ${p.detail}`),
  ];
  if (result.invalidNotes.length > 0) {
    lines.push("schema-invalid notes:");
    for (const p of result.invalidNotes) lines.push(`  - ${p}`);
  }
  if (result.orphanedArchive.length > 0) {
    lines.push("archived notes missing from a digest:");
    for (const p of result.orphanedArchive) lines.push(`  - ${p}`);
  }
  return lines.join("\n");
}

function formatConsolidateIndexLine(result: SomaMemoryConsolidateResult, mutated: boolean): string {
  // INDEX is rebuilt only when something actually mutated (archive/stale/GC/auto-merge).
  if (!mutated) return `index: unchanged (no mutations${result.dryRun ? " planned" : ""})`;
  return result.dryRun ? `index: would rebuild ${result.indexPath}` : `index: rebuilt ${result.indexPath}`;
}

function formatMemoryConsolidateResult(result: SomaMemoryConsolidateResult): string {
  const indexLine = formatConsolidateIndexLine(result, result.mutated);
  const lines = [
    result.dryRun ? "Soma memory consolidate (dry-run — nothing changed)" : "Soma memory consolidate",
    `archived: ${result.archived.length} aged episodic note(s)`,
    ...result.archived.map((a) => `  - ${a.from} → ${a.to} (${a.reason})`),
    `digests: ${result.digestsWritten.length} monthly file(s)`,
    `marked review:stale: ${result.markedStale.length} semantic note(s)`,
    ...result.markedStale.map((p) => `  - ${p}`),
    `state GC'd: ${result.stateGced.length} current-work file(s)`,
    ...result.stateGced.map((p) => `  - ${p}`),
    `similar pairs listed: ${result.similarPairs.length} (lexical near-duplicates for review; no semantic check)`,
    ...result.similarPairs.map((c) => `  - ${c.a} ~ ${c.b} (jaccard ${c.score.toFixed(2)})`),
    `auto-merged (assistant-trust only, #428): ${result.autoMerged.length} pair(s)`,
    ...result.autoMerged.map((p) => `  - ${p.dropId} merged into ${p.keepId} and closed (jaccard ${p.score.toFixed(2)})`),
    indexLine,
  ];
  if (result.unreadable.length > 0) {
    lines.push(`⚠ ${result.unreadable.length} unreadable note file(s) — skipped, surface for the audit:`);
    for (const p of result.unreadable) lines.push(`  - ${p}`);
  }
  return lines.join("\n");
}

function formatMemoryDigestResult(result: SomaMemoryDigestResult): string {
  return [
    result.created ? "Soma memory digest written" : "Soma memory digest already exists (no-op)",
    `id: ${result.note.id}`,
    `path: ${result.path}`,
    `event: ${result.event.id}`,
  ].join("\n");
}

function formatMemoryActionResult(result: SomaMemoryActionResult): string {
  return [
    "Soma memory action logged",
    `id: ${result.note.id}`,
    `trust: ${result.note.trust}`,
    `path: ${result.path}`,
    `event: ${result.event.id}`,
  ].join("\n");
}

function formatMemoryReindexResult(result: SomaMemoryIndexResult): string {
  const lines = [
    "Soma memory reindex",
    `path: ${result.path}`,
    `rendered: ${result.rendered} line(s)`,
    `admitted: ${result.admitted} (earned a line)`,
    `shed: ${result.shed} (over budget)`,
    `excluded: ${result.excluded} (quarantined / superseded / not yet earned)`,
  ];
  if (result.unreadable.length > 0) {
    lines.push(`⚠ ${result.unreadable.length} corpus file(s) unreadable — index was partial:`);
    for (const path of result.unreadable) lines.push(`  - ${path}`);
  }
  return lines.join("\n");
}

function formatMemoryReprojectResult(result: ReprojectSubstrateMemoryProjectionResult): string {
  return [
    "Soma memory reproject",
    `reindexed: ${result.reindexed ? "yes (memory/INDEX.md rebuilt — a note was newer)" : "no (already up to date)"}`,
    result.projected ? `projected: ${result.projected}` : "projected: (nothing to project — no memory file for this substrate, or the index is empty)",
  ].join("\n");
}

function formatMemoryWriteResult(result: SomaMemoryWriteResult): string {
  const lines = [
    `Soma memory ${result.mode}`,
    `id: ${result.note.id}`,
    `type: ${result.note.type}`,
    `trust: ${result.note.trust}`,
    `provenance: ${result.note.provenance}`,
    `path: ${result.path}`,
  ];
  if (result.supersededId) lines.push(`superseded: ${result.supersededId} (valid_until set)`);
  lines.push(`event: ${result.event.id}`);
  return lines.join("\n");
}

function formatMemoryVerifyResult(result: SomaMemoryVerifyResult): string {
  return [
    "Soma memory verify",
    `id: ${result.note.id}`,
    `last_verified: ${result.note.last_verified}`,
    `resurface_count: ${result.note.resurface_count}`,
    `path: ${result.path}`,
    `event: ${result.event.id}`,
  ].join("\n");
}

function formatMemoryResurfaceResult(result: SomaMemoryResurfaceResult): string {
  if (!result.mutated) {
    return [
      "Soma memory used",
      `id: ${result.note.id}`,
      `trust: ${result.note.trust}`,
      "no-op: already unconditionally admitted (principal-trust) — nothing written.",
      `path: ${result.path}`,
    ].join("\n");
  }
  return [
    "Soma memory used",
    `id: ${result.note.id}`,
    `last_verified: ${result.note.last_verified}`,
    `resurface_count: ${result.note.resurface_count}`,
    `path: ${result.path}`,
    `event: ${result.event?.id}`,
  ].join("\n");
}

function formatMemorySearchResult(result: SomaMemorySearchResult): string {
  return [
    "Soma memory search",
    `query: ${result.query}`,
    `somaHome: ${result.somaHome}`,
    "",
    "Matches:",
    ...(result.matches.length > 0
      ? result.matches.map(
          (match) =>
            `- ${match.path}:${match.line} [${match.sourceClass}] [score ${match.score}] ${match.snippet}`,
        )
      : ["- none"]),
  ].join("\n");
}

/**
 * Render one recalled note to its output lines (heading + banner + body). Every
 * note-derived field is sanitized here — the id/linkedFrom are slug-validated by
 * the parser (they cannot hold control chars in a note that parsed at all), but
 * sanitizing them anyway keeps every note-derived field on one rendering path, so
 * no future edit can reintroduce a raw one.
 */
function formatRecalledMatch(match: SomaMemoryRecallResult["matches"][number]): string[] {
  const id = sanitizeNoteText(match.id);
  const heading =
    match.via === "match"
      ? `━━ ${id} [${match.type}] · ${match.score} term${match.score === 1 ? "" : "s"} matched`
      : `━━ ${id} [${match.type}] · via link from ${sanitizeNoteText(match.linkedFrom ?? "")}`;
  return [heading, sanitizeNoteText(match.banner), "", sanitizeNoteText(match.note.body), ""];
}

function formatMemoryRecallResult(result: SomaMemoryRecallResult): string {
  const lines = [
    "Soma memory recall",
    // The query is principal-supplied and the note body/banner can carry imported
    // or quarantined tool/web content — never render any of it to the terminal raw
    // (ANSI/OSC escapes could spoof output or touch clipboard/title state).
    `query: ${sanitizeNoteText(result.query)}`,
    `terms: ${result.terms.length > 0 ? result.terms.map((term) => sanitizeNoteText(term)).join(", ") : "(none — needs a 3+char term)"}`,
    // somaHome is derived from a caller-supplied --soma-home; a path with ANSI/OSC
    // bytes must not reach the terminal raw either.
    `somaHome: ${sanitizeNoteText(result.somaHome)}`,
    "",
  ];

  if (result.matches.length === 0) {
    lines.push("No active notes matched.");
  } else {
    for (const match of result.matches) lines.push(...formatRecalledMatch(match));
  }

  // Legacy matches come after every governed note and carry their badge on the
  // heading, so no reader can take one for a verified note.
  if (result.legacy !== undefined) {
    lines.push("", "Legacy matches (unverified, outside the note schema):");
    if (result.legacy.length === 0) lines.push("No legacy files matched.");
    for (const legacy of result.legacy) {
      lines.push(
        `━━ [legacy-unverified] ${sanitizeNoteText(legacy.relativePath)} · ${legacy.score} term${legacy.score === 1 ? "" : "s"} matched · ${legacy.ageDays}d since modified`,
        `path: ${sanitizeNoteText(legacy.path)}`,
        "",
        sanitizeNoteText(legacy.body),
        "",
      );
    }
  }

  // Surface both blind spots explicitly — recall never hides an unresolved link or
  // an unreadable corpus file behind a clean-looking result.
  if (result.unresolvedLinks.length > 0) {
    const rendered = result.unresolvedLinks.map((link) => sanitizeNoteText(link)).join(", ");
    lines.push(`Unresolved 1-hop links (missing or superseded): ${rendered}`);
  }
  if (result.unreadable.length > 0) {
    lines.push(`⚠ ${result.unreadable.length} corpus file(s) unreadable — recall was partial:`);
    for (const path of result.unreadable) lines.push(`  - ${sanitizeNoteText(path)}`);
  }

  return lines.join("\n").trimEnd();
}

function formatMemoryPromotionResult(result: SomaMemoryPromotionResult): string {
  return [
    "Soma memory promotion created",
    `store: ${result.store}`,
    `path: ${result.path}`,
    `noteId: ${result.noteId}`,
    `notePath: ${result.notePath}`,
    `sourceRunPath: ${result.sourceRunPath}`,
    `event: ${result.event.id}`,
  ].join("\n");
}
