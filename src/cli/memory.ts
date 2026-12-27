import { cancelMemoryIntention, fireMemoryIntentions, listMemoryIntentions, resolveIntentionProject, writeMemoryIntention, type CancelMemoryIntentionOptions, type ListMemoryIntentionsOptions, type MemoryIntentionOrigin, type WriteMemoryIntentionOptions } from "../memory/index";
import { computeNoteRetrievalCounts } from "../memory/index";
import { MemoryNoteError, NOTE_ID_MAX_LEN, RECALL_TRIGGER_MAX } from "../memory/memory-note";
import { collectDurableNotes, loadNoteById, resolveMutationGovernance, writeNotesAtomically, type LoadedNote } from "../memory/memory-write";
import { createPaths } from "../core/index";
import type { SomaMemoryEvent } from "../events/index";
import { auditMemory, consolidateMemory, loadProjectMemory, rebuildMemoryIndex, recallMemory, resurfaceMemoryNote, runMemoryBackfill, searchSomaMemory, verifyMemoryNote, writeMemoryAction, writeMemoryNote, writeMemoryReport, writeSessionDigest } from "../memory/index";
import { promoteAlgorithmRunMemory, reprojectSubstrateMemoryProjection, type ReprojectSubstrateMemoryProjectionResult } from "../flows/lifecycle/index";
import { WRITABLE_NOTE_TYPES, isWritableNoteType, sanitizeNoteText, SOMA_MEMORY_ACTION_APPROVALS } from "../memory/index";
import { SOMA_MEMORY_PROMOTION_STORES } from "../core/index";
import type { SomaMemoryPromotionOptions, SomaMemoryPromotionResult } from "../flows/lifecycle/types";
import type { SubstrateId } from "../core/types";
import type { SomaFeedbackActor } from "../events/index";
import type {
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
  WritableNoteType,
} from "../memory/index";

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
import { FlagFault, HOME_FLAGS, flagError, flagTable, flagUsage, oneOfUsage, parseFlags, positiveInteger, refuseUnknown, requireTogether, type FlagOptions, type FlagTable } from "./flags";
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
  | { command: "memory"; action: "project-index"; options: { cwd: string; homeDir?: string; somaHome?: string } }
  | ParsedMemoryReprojectArgs
  | ParsedMemoryDigestArgs
  | ParsedMemoryActionArgs
  | ParsedMemoryConsolidateArgs
  | ParsedMemoryAuditArgs
  | { command: "memory"; action: "report"; options: MemoryReportCliOptions }
  | ParsedMemoryBackfillArgs
  | ParsedMemoryQuarantineArgs;

const MEMORY_ACTIONS = ["intend", "intentions", "cancel-intention", "fire-intentions", "search", "recall", "promote", "write", "verify", "used", "reindex", "project-index", "reproject", "digest", "action", "consolidate", "audit", "report", "backfill", "quarantine"] as const;
type MemoryAction = (typeof MEMORY_ACTIONS)[number];

const SUBSTRATE_FLAGS = flagTable({ "--substrate": { value: "<s>", parse: parseSubstrate }, ...HOME_FLAGS });
const PROJECT_SCOPE_FLAGS = flagTable({ "--project": { value: "<key>", required: "by-caller" } });
const GLOBAL_SCOPE_FLAGS = flagTable({ "--global": { required: "by-caller" } });
const INTENTION_FLAGS = flagTable({
  "--trigger": { value: "<phrase>", required: "by-caller", repeat: true },
  "--body": { value: "<text>", required: true },
  "--origin": { value: "<principal|assistant>", required: true, parse: intentionOrigin },
});
const EXPIRY_FLAGS = flagTable({ "--expires": { value: "<YYYY-MM-DD>" }, ...HOME_FLAGS });
const INTENTIONS_FLAGS = flagTable({ "--all": {}, ...HOME_FLAGS });
const CANCEL_INTENTION_FLAGS = flagTable({ "--session": { value: "<id>" }, ...HOME_FLAGS });
const FIRE_INTENTIONS_FLAGS = flagTable({ "--session": { value: "<id>" }, "--cwd": { value: "<dir>" }, ...HOME_FLAGS });
const LIMIT_FLAGS = flagTable({ "--limit": { value: "<n>", parse: positiveInteger("--limit") } });
const QUERY_FLAGS = flagTable({ "--query": { value: "<text>" }, ...LIMIT_FLAGS });
// Each include flag means something to one of the two query verbs only; the other refuses it.
const SEARCH_FLAGS = flagTable({ ...QUERY_FLAGS, "--include-state": {}, ...HOME_FLAGS });
const RECALL_FLAGS = flagTable({ ...QUERY_FLAGS, "--include-legacy": {}, ...HOME_FLAGS });
const PROMOTE_FLAGS = flagTable({
  "--from-run": { value: "<run-id>", required: "by-caller" },
  "--store": { value: `<${SOMA_MEMORY_PROMOTION_STORES.join("|")}>`, required: "by-caller", parse: oneOf("--store", SOMA_MEMORY_PROMOTION_STORES) },
  "--title": { value: "<text>", required: "by-caller" },
  "--principal-authority": { required: "by-caller" },
  "--lesson": { value: "<text>", required: "by-caller" },
  "--applies-when": { value: "<text>", required: "by-caller" },
  "--evidence": { value: "<pointer>", required: "by-caller", repeat: true },
  ...SUBSTRATE_FLAGS,
});
const WRITE_FLAGS = flagTable({
  "--trigger": { value: "<principal-correction|import>", required: "by-caller", parse: writeTrigger },
  "--body": { value: "<text>", required: "by-caller" },
});
const CREATE_FLAGS = flagTable({
  "--id": { value: "<slug>", required: "by-caller" },
  "--type": { value: `<${WRITABLE_NOTE_TYPES.join("|")}>`, required: "by-caller", parse: writeType },
});
const COLLISION_FLAGS = flagTable({ "--force": {}, "--upsert": {} });
const MERGE_FLAGS = flagTable({ "--merge": { value: "<id>", required: "by-caller" } });
const SUPERSEDE_FLAGS = flagTable({ "--supersede": { value: "<id>", required: "by-caller" } });
const NOTE_FIELD_FLAGS = flagTable({
  "--principal-authority": {},
  "--project": { value: "<key>" },
  "--source-of-truth": { value: "<ref>" },
  "--links": { value: "a,b", parse: noteLinks },
  "--recall-trigger": { value: "<text>", parse: recallTriggerText },
  "--review": { value: "<text>" },
  "--provenance": { value: "<import|tool:name>" },
  ...SUBSTRATE_FLAGS,
});
const USED_FLAGS = flagTable({ "--id": { value: "<id>" }, ...SUBSTRATE_FLAGS });
const VERIFY_FLAGS = flagTable({ "--id": { value: "<id>" }, "--principal-authority": {}, ...SUBSTRATE_FLAGS });
const PROJECT_INDEX_FLAGS = flagTable({ "--cwd": { value: "<dir>", required: true }, ...HOME_FLAGS });
const REPROJECT_FLAGS = flagTable({ ...SUBSTRATE_FLAGS, "--substrate-home": { value: "<dir>" } });
const DIGEST_FLAGS = flagTable({
  "--session": { value: "<id>", required: "by-caller" },
  "--body": { value: "<text>", required: "by-caller" },
  ...SUBSTRATE_FLAGS,
});
const ACTION_FLAGS = flagTable({
  "--slug": { value: "<slug>", required: "by-caller" },
  "--planned-action": { value: "<text>", required: "by-caller" },
  "--approval": { value: `<${SOMA_MEMORY_ACTION_APPROVALS.join("|")}>`, required: "by-caller", parse: oneOf("--approval", SOMA_MEMORY_ACTION_APPROVALS) },
  "--outcome": { value: "<text>" },
  "--session": { value: "<id>" },
  ...SUBSTRATE_FLAGS,
});
const CONSOLIDATE_FLAGS = flagTable({ "--dry-run": {}, "--gc-state": {}, ...SUBSTRATE_FLAGS });
const AUDIT_FLAGS = flagTable({ "--replication-stale-hours": { value: "<n>", parse: positiveInteger("--replication-stale-hours") }, ...HOME_FLAGS });
const REPORT_FLAGS = flagTable({ "--out": { value: "<path>" }, ...HOME_FLAGS });
const BACKFILL_FLAGS = flagTable({
  "--from": { value: "<dir>" },
  "--type": { value: `<${WRITABLE_NOTE_TYPES.join("|")}>`, parse: backfillType },
  "--project": { value: "<key>" },
  "--dry-run": {},
  ...SUBSTRATE_FLAGS,
});
const QUARANTINE_LIST_FLAGS = flagTable({ ...LIMIT_FLAGS, ...HOME_FLAGS });
const QUARANTINE_APPROVE_FLAGS = flagTable({
  "--principal-authority": { required: "by-caller" },
  "--body": { value: "<text>" },
  "--id": { value: "<new-id>" },
  ...SUBSTRATE_FLAGS,
});

export const MEMORY_COMMAND_HELP: { usage: string; subcommands: Record<MemoryAction, string> } = {
  usage: `Usage: soma memory <${MEMORY_ACTIONS.join("|")}> ...`,
  subcommands: {
    intend: `Usage: soma memory intend ${flagUsage(INTENTION_FLAGS)} (${flagUsage(PROJECT_SCOPE_FLAGS)} | ${flagUsage(GLOBAL_SCOPE_FLAGS)}) ${flagUsage(EXPIRY_FLAGS)}. Interactive sessions only; assistant intentions expire within 30 days and have a cap of 10 live entries.`,
    intentions: `Usage: soma memory intentions ${flagUsage(INTENTIONS_FLAGS)}. Lists live intentions, or every intention with its state.`,
    "cancel-intention": `Usage: soma memory cancel-intention <id> ${flagUsage(CANCEL_INTENTION_FLAGS)}. Appends cancellation without editing the intention file.`,
    "fire-intentions": `Usage: soma memory fire-intentions ${flagUsage(FIRE_INTENTIONS_FLAGS)} < prompt. Reads the prompt on stdin and prints the live intentions it matches, each fired once. Interactive sessions only.`,
    search: `Usage: soma memory search [query] ${flagUsage(SEARCH_FLAGS)}`,
    recall:
      `Usage: soma memory recall <query> ${flagUsage(RECALL_FLAGS)}. ` +
      "Note-aware retrieval over durable notes: term-scored whole-file matches (limit 3) + 1-hop links, " +
      "superseded notes excluded, each result carrying a verification banner. " +
      "--include-legacy also scores the pre-note markdown under memory/WORK, KNOWLEDGE and LEARNING and lists those matches " +
      "after the governed notes, each badged [legacy-unverified]; files already backfilled into a note are left out. " +
      "Use `soma memory search` for a line-level grep over the whole memory tree. Mutates no note (read-only); " +
      "appends one `memory.recall` journal event per call for the retrieval-quality audit probe (`soma memory audit`).",
    promote:
      `Usage: soma memory promote ${flagUsage(PROMOTE_FLAGS)}. ` +
      "--principal-authority is required: promotion mints a principal-trust durable note, a deliberate, logged escalation " +
      "(same surface as `soma memory write --principal-authority`); omitting it refuses the promotion (fail-closed). " +
      "Each lesson is one claim of at most 600 characters with a recall trigger and evidence; at most 3 promotions per source run across all stores.",
    write:
      `Usage: soma memory write ${flagUsage(WRITE_FLAGS)} (create: ${flagUsage(CREATE_FLAGS)} ${oneOfUsage(COLLISION_FLAGS)}) ` +
      `(${flagUsage(MERGE_FLAGS)} | ${flagUsage(SUPERSEDE_FLAGS)}) ${flagUsage(NOTE_FIELD_FLAGS)}. ` +
      "Trust is DERIVED from --trigger; there is no --trust flag. principal-correction requires " +
      "--principal-authority. (The consolidation trigger, which mints assistant trust, is an internal " +
      "M6 SDK path and is not accepted on the public CLI.) " +
      "--upsert (#428): on a recall-first-refusal collision, delta-merge into the BEST-scoring near-dup " +
      "(the existing --merge semantics, target chosen automatically) instead of refusing — an opt-in " +
      "resolution, not a silent auto-merge; governance is unchanged. Mutually exclusive with --force/--merge/--supersede.",
    verify:
      `Usage: soma memory verify <id> ${flagUsage(VERIFY_FLAGS)}. ` +
      "Verifying a principal-trust note requires --principal-authority (assistant-trust notes are an internal SDK path).",
    used:
      `Usage: soma memory used <id> ${flagUsage(USED_FLAGS)}. ` +
      "#427 — the low-friction 'this recalled note helped' signal: performs the SAME bump verify does " +
      "(last_verified = today, resurface_count += 1), distinct from verify (an assertion the FACT still holds) " +
      "in that it asserts USEFULNESS observed and needs no authority flag. assistant-trust notes are bumped " +
      "freely (the whole point — verify's assistant path is an internal-only SDK capability, unreachable here); " +
      "principal-trust notes no-op (already always-admitted); quarantined notes are refused. " +
      "Emits a `memory.resurface` event, counted by `soma memory audit`'s verify-follows-recall probe.",
    reindex:
      `Usage: soma memory reindex ${flagUsage(HOME_FLAGS)}. ` +
      "Rebuild memory/INDEX.md from note frontmatter (earned-inclusion ladder, retention-score budget); " +
      "ages are computed against the current date, so 'verified Nd ago' advances day to day. Quarantined notes never appear. " +
      "Notes with a --project are counted in a footer and load only in that project.",
    "project-index":
      `Usage: soma memory project-index ${flagUsage(PROJECT_INDEX_FLAGS)}. ` +
      "Print the index rows of the project the directory belongs to: the name of its Git repository's folder, also from a linked " +
      "worktree. Prints nothing when there are none. Session-start hooks add the output to the session.",
    reproject:
      `Usage: soma memory reproject ${flagUsage(REPROJECT_FLAGS)}. ` +
      "The SessionStart-style SMART reproject (M8): rebuild memory/INDEX.md ONLY if a note file is newer than it or an older Soma wrote it in another format " +
      "(an idle tree never rebuilds — no age restamp, no churn), then re-project JUST the substrate's memory " +
      "bundle file (e.g. claude-code's rules/soma/MEMORY.md) — CONTEXT.md/PURPOSE.md/SKILLS.md etc. are left " +
      "untouched. --substrate defaults to claude-code; a substrate with no memory-projecting adapter no-ops.",
    digest:
      `Usage: soma memory digest ${flagUsage(DIGEST_FLAGS)}. ` +
      "Write the ONE assistant-authored session digest (8–15 non-empty lines). A second digest for the same session no-ops with an event. " +
      "(The deterministic SessionEnd fallback is a Claude Code adapter concern — see `soma lifecycle session-end`.)",
    action:
      `Usage: soma memory action ${flagUsage(ACTION_FLAGS)}. ` +
      "Log one planned-action→approval→outcome entry (id YYYYMMDD-<slug>; collision refused).",
    consolidate:
      `Usage: soma memory consolidate ${flagUsage(CONSOLIDATE_FLAGS)}. ` +
      "Deterministic maintenance: prune aged episodic → digest+archive, mark aged-unverified semantic review:stale, " +
      "list lexically-similar note pairs (near-duplicates for review; no semantic check), auto-merge the assistant-trust " +
      "subset of those pairs (#428 — delta-merge + close, never delete; principal-trust pairs always stay report-only), " +
      "rebuild INDEX. --gc-state additionally DELETES current-work state >7d (explicit override). " +
      "--dry-run prints the plan without touching anything.",
    audit:
      `Usage: soma memory audit ${flagUsage(AUDIT_FLAGS)}. ` +
      "Deterministic, read-only health check of the memory tree (no LLM): schema validity, INDEX freshness, " +
      "digest coverage, orphaned archive notes, event/note ratio, and (when the soma home is its own git clone) home replication. " +
      "EXITS NON-ZERO on any health-gating failure: an abnormal note root (root-integrity), a schema-invalid note, a stale INDEX, " +
      "or a stuck home-replication clone (rebase/merge in progress, detached HEAD, or an upstream ref not updated for " +
      "--replication-stale-hours, default 24).",
    report:
      `Usage: soma memory report ${flagUsage(REPORT_FLAGS)}. ` +
      "Writes one self-contained, read-only HTML page over the memory home: overview counts and audit probes, " +
      "durable notes, session and action digests, consolidate dry run and audit output. " +
      "Default output is soma-memory-report.html in the current directory, owner-readable only; " +
      "it holds note text, and a path inside the memory tree is refused. Never uploads or opens the file.",
    backfill:
      `Usage: soma memory backfill ${flagUsage(BACKFILL_FLAGS)}. ` +
      "Bulk-import legacy free-form markdown (default source: <somaHome>/memory category dirs) into schema-valid notes via the import trigger. " +
      "Every note lands at QUARANTINED trust (recall-discoverable with a ⚠ banner, excluded from INDEX until re-authored at higher trust); category dir → type is mapped (LEARNING→procedural, KNOWLEDGE→semantic) unless --type forces one. " +
      "Deterministic, idempotent (SHA manifest); --dry-run prints the plan without writing.",
    quarantine:
      `Usage: soma memory quarantine list ${flagUsage(QUARANTINE_LIST_FLAGS)} | approve <id> ${flagUsage(QUARANTINE_APPROVE_FLAGS)} | archive <id> ${flagUsage(SUBSTRATE_FLAGS)}. ` +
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
      return { command, action, options: parseFlags(INTENTIONS_FLAGS, rest, usageRefusal(action)) };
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
      return { command, action, options: parseFlags(HOME_FLAGS, rest, flagError, refuseUnknown) };
    case "project-index":
      return { command, action, options: parseFlags(PROJECT_INDEX_FLAGS, rest, flagError, refuseUnknown) };
    case "reproject":
      return { command, action, options: parseFlags(REPROJECT_FLAGS, rest, flagError, refuseUnknown) };
    case "digest":
      return { command, action, options: parseMemoryDigestArgs(rest) };
    case "action":
      return { command, action, options: parseMemoryActionArgs(rest) };
    case "consolidate":
      return { command, action, options: parseFlags(CONSOLIDATE_FLAGS, rest, flagError, refuseUnknown) };
    case "audit":
      return { command, action, options: parseFlags(AUDIT_FLAGS, rest, usageRefusal(action)) };
    case "report":
      return { command, action, options: parseFlags(REPORT_FLAGS, rest, usageRefusal(action)) };
    case "backfill":
      return { command, action, options: parseFlags(BACKFILL_FLAGS, rest, usageRefusal(action)) };
    case "quarantine":
      return { command, action, options: parseMemoryQuarantineArgs(rest) };
  }
}

function isQuarantineAction(value: string | undefined): value is QuarantineAction {
  return (QUARANTINE_ACTIONS as readonly (string | undefined)[]).includes(value);
}

function intentionOrigin(value: string): MemoryIntentionOrigin {
  if (value !== "principal" && value !== "assistant") throw new FlagFault("invalid", "--origin must be principal or assistant");
  return value;
}

function oneOf<Value extends string>(flag: string, values: readonly Value[]): (value: string) => Value {
  return (value) => {
    const known = values.find((candidate) => candidate === value);
    if (known === undefined) throw new FlagFault("invalid", `${flag} must be one of ${values.join(", ")}`);
    return known;
  };
}

function writeTrigger(value: string): SomaMemoryWriteTrigger {
  // `consolidation` is a valid SDK trigger but not a public-CLI one — it needs
  // consolidationAuthority, which is SDK-only. Reject it here with a clear parse
  // error instead of letting it fail later inside the writer.
  if (value === "consolidation") {
    throw new FlagFault("invalid", "--trigger consolidation is an internal (M6) SDK path, not available on the public CLI");
  }
  if (value === "principal-correction" || value === "import") {
    return value;
  }
  throw new FlagFault("invalid", "--trigger must be principal-correction or import (consolidation is SDK-only)");
}

function recallTriggerText(value: string): string {
  if (value.length > RECALL_TRIGGER_MAX) {
    throw new FlagFault("invalid", `--recall-trigger is ${value.length} characters; an index row shows ${RECALL_TRIGGER_MAX}. Name the situation more briefly`);
  }
  return value;
}

function writeType(value: string): SomaMemoryNoteType {
  if (!isWritableNoteType(value)) {
    throw new FlagFault("invalid", `--type must be ${WRITABLE_NOTE_TYPES.join(" or ")} (episodic writes go through digest/action, M5)`);
  }
  return value;
}

function backfillType(value: string): WritableNoteType {
  if (!isWritableNoteType(value)) throw usageError("backfill");
  return value;
}

function noteLinks(value: string): string[] {
  return value.split(",").map((entry) => entry.trim()).filter((entry) => entry.length > 0);
}

function usageError(action: MemoryAction): Error {
  return new Error(MEMORY_COMMAND_HELP.subcommands[action]);
}

/** For the verbs that answer an unknown argument or an absent required flag with their usage. */
function usageRefusal(action: MemoryAction): (fault: FlagFault) => Error {
  return (fault) => fault.kind === "unknown" || fault.kind === "required" ? usageError(action) : flagError(fault);
}

/** The refusals of a verb with one positional argument: a dash-led argument is unknown, any other is one too many. */
function refuseArgument(command: string, noun: string, unknown = "Unknown option"): (argument: string) => Error {
  return (argument) => new Error(argument.startsWith("-")
    ? `${unknown}: ${argument}`
    : `soma memory ${command} accepts only one ${noun}; unexpected argument: ${argument}`);
}

/** Read the table's flags and at most one positional argument; `refuse` makes the error for any other. */
function readOnePositional<Table extends FlagTable>(
  table: Table, args: string[], refuse: (argument: string) => Error, report: (fault: FlagFault) => Error = flagError,
): [options: FlagOptions<Table>, positional: string | undefined] {
  const positional: string[] = [];
  const options = parseFlags(table, args, report, (argument) => {
    if (argument.startsWith("-") || positional.length > 0) throw refuse(argument);
    positional.push(argument);
  });
  return [options, positional.at(0)];
}

function parseMemoryQuarantineArgs([quarantineAction, ...rest]: string[]): MemoryQuarantineCliOptions {
  if (!isQuarantineAction(quarantineAction)) throw usageError("quarantine");
  const unknown = `Unknown option for soma memory quarantine ${quarantineAction}`;
  if (quarantineAction === "list") {
    return { quarantineAction, options: parseFlags(QUARANTINE_LIST_FLAGS, rest, flagError, (argument) => { throw new Error(`${unknown}: ${argument}`); }) };
  }
  const refuse = refuseArgument(`quarantine ${quarantineAction}`, "note id", unknown);
  const noteId = (id: string | undefined): string => {
    if (id === undefined) throw new Error(`soma memory quarantine ${quarantineAction} needs the quarantined note id as its argument.`);
    return id;
  };
  if (quarantineAction === "archive") {
    const [options, id] = readOnePositional(SUBSTRATE_FLAGS, rest, refuse);
    return { quarantineAction, options: { ...options, id: noteId(id) } };
  }
  const [{ id: newId, ...options }, positional] = readOnePositional(QUARANTINE_APPROVE_FLAGS, rest, refuse);
  const id = noteId(positional);
  // Fail closed at the parser too, so a missing flag is reported before any read.
  if (!options.principalAuthority) {
    throw new Error("soma memory quarantine approve mints a principal-trust note and requires --principal-authority.");
  }
  return { quarantineAction, options: { ...options, id, newId } };
}

function parseMemoryIntendArgs(args: string[]): MemoryIntendCliOptions {
  const { trigger, ...options } = parseFlags(
    { ...INTENTION_FLAGS, ...PROJECT_SCOPE_FLAGS, ...GLOBAL_SCOPE_FLAGS, ...EXPIRY_FLAGS }, args, usageRefusal("intend"),
  );
  return { ...options, triggers: trigger };
}

function parseMemoryCancelIntentionArgs(args: string[]): CancelMemoryIntentionOptions {
  const usage = () => usageError("cancel-intention");
  const [{ session, ...options }, id] = readOnePositional(CANCEL_INTENTION_FLAGS, args, usage, usageRefusal("cancel-intention"));
  if (!id) throw usage();
  return { ...options, sessionId: session, id };
}

function parseMemoryFireIntentionsArgs(args: string[]): FireIntentionsCliOptions {
  const { session, ...options } = parseFlags(FIRE_INTENTIONS_FLAGS, args, usageRefusal("fire-intentions"));
  return { ...options, sessionId: session };
}

function parseMemoryDigestArgs(args: string[]): SomaMemoryDigestOptions {
  const { session, body, ...options } = parseFlags(DIGEST_FLAGS, args, flagError, refuseUnknown);
  const given = requireTogether("memory digest", { "--session": session, "--body": body });
  return { ...options, sessionId: given["--session"], body: given["--body"] };
}

function parseMemoryActionArgs(args: string[]): SomaMemoryActionOptions {
  const { slug, plannedAction, approval, session, ...options } = parseFlags(ACTION_FLAGS, args, flagError, refuseUnknown);
  const given = requireTogether("memory action", { "--slug": slug, "--planned-action": plannedAction, "--approval": approval });
  return { ...options, sessionId: session, slug: given["--slug"], plannedAction: given["--planned-action"], approval: given["--approval"] };
}

function requireQuery(command: "search" | "recall", query: string | undefined): string {
  if (!query) throw new Error(`soma memory ${command} needs a query; pass it as the first argument or --query <text>.`);
  return query;
}

function parseMemorySearchArgs(args: string[]): SomaMemorySearchOptions {
  const [{ query, includeState, ...options }, positional] = readOnePositional(SEARCH_FLAGS, args, refuseArgument("search", "positional query"));
  return { ...options, query: requireQuery("search", query ?? positional), ...(includeState ? { includeState } : {}) };
}

function parseMemoryRecallArgs(args: string[]): SomaMemoryRecallOptions {
  const [{ query, includeLegacy, ...options }, positional] = readOnePositional(RECALL_FLAGS, args, refuseArgument("recall", "positional query"));
  return { ...options, query: requireQuery("recall", query ?? positional), ...(includeLegacy ? { includeLegacy } : {}) };
}

function parseMemoryPromoteArgs(args: string[]): SomaMemoryPromotionOptions {
  const { fromRun, store, title, ...options } = parseFlags(PROMOTE_FLAGS, args, flagError, refuseUnknown);
  const given = requireTogether("memory promote", { "--from-run": fromRun, "--store": store, "--title": title });
  // The promotion itself refuses a missing lesson, recall condition, evidence or authority.
  return { ...options, fromRun: given["--from-run"], store: given["--store"], title: given["--title"] } as SomaMemoryPromotionOptions;
}

function refuseWriteArgument(argument: string): never {
  if (argument !== "--trust") refuseUnknown(argument);
  throw new Error(
    "soma memory write has no --trust flag: trust is derived from --trigger " +
      "(principal-correction→principal, import→quarantined, consolidation→assistant).",
  );
}

function parseMemoryWriteArgs(args: string[]): SomaMemoryWriteOptions {
  const { trigger, body, merge, supersede, recallTrigger, ...fields } = parseFlags(
    { ...WRITE_FLAGS, ...CREATE_FLAGS, ...COLLISION_FLAGS, ...MERGE_FLAGS, ...SUPERSEDE_FLAGS, ...NOTE_FIELD_FLAGS },
    args, flagError, refuseWriteArgument,
  );

  if (merge !== undefined && supersede !== undefined) {
    throw new Error("soma memory write accepts --merge or --supersede, not both.");
  }
  if (fields.upsert && (merge !== undefined || supersede !== undefined)) {
    throw new Error("soma memory write --upsert only applies to a create-mode collision; it cannot be combined with --merge or --supersede.");
  }
  if (fields.upsert && fields.force) {
    throw new Error("soma memory write --upsert and --force are mutually exclusive (force skips the dedup scan entirely; upsert needs it to run).");
  }
  if (!trigger) {
    throw new Error("soma memory write needs --trigger <principal-correction|import>.");
  }
  if (body === undefined) {
    throw new Error("soma memory write needs --body <text>.");
  }

  // `--recall-trigger` is the note's `hook` frontmatter field (M0 schema); the
  // flag avoids the reserved `hook` term (CONTEXT.md).
  const options = { ...fields, trigger, body, ...(recallTrigger !== undefined ? { hook: recallTrigger } : {}) };
  if (merge !== undefined) {
    // merge edits an existing note in place — it takes neither a new id nor a
    // type. Reject them rather than silently ignoring (the target is --merge <id>).
    if (fields.id !== undefined || fields.type !== undefined) {
      throw new Error("soma memory write --merge takes neither --id nor --type; the target is --merge <id>.");
    }
    return { ...options, mode: "merge", targetId: merge };
  }
  // create + supersede both mint a new note and need id + type.
  const mode = supersede === undefined ? "create" : "supersede";
  requireTogether(`memory ${mode}`, { "--id": fields.id, "--type": fields.type });
  return { ...options, mode, ...(supersede !== undefined ? { targetId: supersede } : {}) };
}

/** Both verbs change the note, so two different ids are refused rather than one silently preferred. */
function requireNoteId(command: "verify" | "used", id: string | undefined, positional: string | undefined): string {
  if (id !== undefined && positional !== undefined && id !== positional) {
    throw new Error(`soma memory ${command} got two different ids ("${positional}" and --id "${id}"); pass only one.`);
  }
  const noteId = id ?? positional;
  if (!noteId) throw new Error(`soma memory ${command} needs a note id; pass it as the first argument or --id <id>.`);
  return noteId;
}

function parseMemoryVerifyArgs(args: string[]): SomaMemoryVerifyOptions {
  const [{ id, ...options }, positional] = readOnePositional(VERIFY_FLAGS, args, refuseArgument("verify", "positional id"));
  return { ...options, id: requireNoteId("verify", id, positional) };
}

/**
 * #427 — `soma memory used <id>`. No `--principal-authority`/consolidation flag:
 * unlike verify, the "used" signal needs no per-call authority (see
 * `resurfaceMemoryNote`'s docstring in `memory-write.ts` for the trust-scoping).
 */
function parseMemoryUsedArgs(args: string[]): SomaMemoryResurfaceOptions {
  const [{ id, ...options }, positional] = readOnePositional(USED_FLAGS, args, refuseArgument("used", "positional id"));
  return { ...options, id: requireNoteId("used", id, positional) };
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
    case "project-index":
      return await loadProjectMemory(parsed.options) ?? "";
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
    `project notes: ${result.scoped} (load only in their project)`,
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
    `reindexed: ${result.reindexed ? "yes (memory/INDEX.md rebuilt — it was missing, older than a note, or in an older format)" : "no (already up to date)"}`,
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
