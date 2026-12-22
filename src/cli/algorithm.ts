// Hot path (node #794): every import here names its defining module, never the
// ../index barrel — `soma algorithm classify` runs on each prompt, and the
// barrel drags in ~200 modules Bun cannot tree-shake. The flows and graph
// modules only some actions use are imported inside those actions: statically
// they made classify load 3 MB of code it never runs.
import {
  applyAlgorithmBatch,
  advanceAlgorithmRunUntil,
  advanceAlgorithmRun,
  algorithmPhaseOrder,
  algorithmSessionId,
  createAlgorithmRun,
  recordAlgorithmChange,
  recordAlgorithmDecision,
  recordAlgorithmMetaReflection,
  recordAlgorithmObservation,
  recordAlgorithmLearning,
  recordAlgorithmSession,
  requirePlanStep,
  setAlgorithmPlan,
  syncBridgedPlanStep,
  updateAlgorithmPlanStep,
  verifyAlgorithmCriterion,
} from "../algorithm/algorithm";
import { listAlgorithmRuns, listAlgorithmRunSummaries, readAlgorithmRunById, writeAlgorithmRun } from "../algorithm/algorithm-store";
import { runAlgorithmClassify } from "./algorithm-classify";
import { buildReflectionDigest, renderReflectionDigest, type ReflectionForDigest } from "../algorithm/algorithm-reflection-digest";
import { parsePaiReflections } from "../algorithm/algorithm-reflection-import";
import { recordAlgorithmCapabilityInvocation, removeAlgorithmCapabilitySelection, selectAlgorithmCapability } from "../algorithm/algorithm-capabilities";
import { appendSomaMemoryEvent } from "../events/index";
import type { BridgedNodeReport } from "../graph/types";
// VerificationGateError is a CLI-only classification detail — imported straight
// from its defining module, deliberately NOT re-exported through the public
// barrel (Sage review, PR #455): keeping it off ../index leaves the internal
// error shape free to change without a public-API break.
import { VerificationGateError, getAlgorithmReferences, recordAlgorithmReference, resolveAlgorithmReference } from "../algorithm/algorithm";
import { readFile } from "node:fs/promises";
import { loadSomaHomeAlgorithmCapabilityRegistry, mergedAlgorithmCapabilityRegistry, registerSomaHomeAlgorithmCapabilities } from "../algorithm/algorithm-capabilities";
import type { SomaHomeAlgorithmCapabilityRegistry } from "../algorithm/algorithm-capabilities";
import { defaultSomaHome } from "../core/index";
import { algorithmTouchedBy } from "../algorithm/algorithm-provenance";
import { datePrefixSlug } from "../core/index";
import { defaultEvidenceKind, getCriteria, getGoal } from "../vsa/index";
import { getRunPhase } from "../algorithm/algorithm-lifecycle";
import { renderAlgorithmRun } from "../algorithm/algorithm-render";
import { HOME_FLAGS, flagError, flagTable, flagUsage, oneOfUsage, parseFlags, type FlagOptions, type FlagTable } from "./flags";
import { parseSubstrate } from "./substrate";
import type { RunLedgerDeps, RunOutcome } from "../flows/goals/index";
import { resolveSubstrateSessionEnv } from "../substrates/adapters/session-env";
import { ALGORITHM_REFERENCE_VERDICTS } from "../algorithm/types";
import { ALGORITHM_EFFORT_TIERS, type AlgorithmEffortTier, type AlgorithmPhase, type EvidenceKind, type SubstrateId } from "../core/types";
import type { AlgorithmBatchOperation, AlgorithmPlanStep, AlgorithmRun, AlgorithmReference, AlgorithmReferenceVerdict, AlgorithmRunInput } from "../algorithm/types";

export const ALGORITHM_ACTIONS = [
  "new",
  "classify",
  "list",
  "show",
  "capabilities",
  "invoke",
  "remove-capability",
  "plan",
  "observe",
  "decision",
  "change",
  "ref",
  "resolve",
  "step",
  "verify",
  "learn",
  "reflect",
  "reflections",
  "batch",
  "advance",
  "resume",
  "sync-from-isa",
] as const;

export type AlgorithmCliAction = (typeof ALGORITHM_ACTIONS)[number];

const RUN_FLAGS = flagTable({ "--id": { value: "<run-id>", required: "by-caller" } });
const SUBSTRATE_FLAGS = flagTable({ "--substrate": { value: "<id>", parse: parseSubstrate }, ...HOME_FLAGS });
const TEXT_FLAGS = flagTable({ "--text": { value: "<text>", required: "by-caller" } });
const EVIDENCE_FLAGS = flagTable({ "--evidence": { value: "<text>", required: "by-caller" } });
const EVIDENCE_KIND_FLAGS = flagTable({ "--evidence-kind": { value: "<specified|probed|tested>", parse: parseEvidenceKind } });
const PROMPT_FLAGS = flagTable({ "--prompt": { value: "<text>", required: "by-caller" }, "--json": {} });
const RECORD_FLAGS = flagTable({ "--session": { value: "<id>" }, ...SUBSTRATE_FLAGS });
const CAPABILITY_FLAGS = flagTable({ "--capability": { value: "<name>", required: "by-caller", repeat: true } });
const REASON_FLAGS = flagTable({ "--reason": { value: "<text>", required: "by-caller" } });
const REGISTRY_FLAGS = flagTable({ "--list": { required: "by-caller" }, "--json": {} });
const SELECTION_FLAGS = flagTable({
  ...RUN_FLAGS,
  ...CAPABILITY_FLAGS,
  "--phase": { value: "<phase>", parse: (value) => parseAlgorithmPhase(value, "--phase") },
  "--reason": { value: "<text>" },
});
const STEP_FLAGS = flagTable({ ...RUN_FLAGS, "--step-id": { value: "<id>", required: "by-caller" } });
const STEP_STATUS_FLAGS = flagTable({
  "--status": { value: "<open|done|blocked>", required: "by-caller", parse: parseStepStatus },
  "--evidence": { value: "<text>" },
});
const NODE_FLAGS = flagTable({ "--node": { value: "<node-id>", required: "by-caller" } });
const SYNC_FLAGS = flagTable({ "--sync": { required: "by-caller" } });
const REPO_FLAGS = flagTable({ "--repo": { value: "<forge>:<host>/<path>" } });
const SIGNAL_FLAGS = flagTable({
  ...RUN_FLAGS,
  "--missed-early-step": { value: "<text>" },
  "--missed-verify-or-parallel": { value: "<text>" },
  "--highest-value-move": { value: "<text>" },
  "--satisfaction": { value: "<0-10>", parse: parseSatisfaction },
});
const BUDGET_FLAGS = flagTable({ "--within-budget": {}, "--over-budget": {} });
const OPERATION_FLAGS = flagTable({
  "--op": { value: "<kind:...>", required: "by-caller", repeat: true, parse: (value) => [parseBatchOperation(value)] },
  "--ops-json": { value: "<json>", repeat: true, parse: parseBatchOperationsJson },
});

const ALGORITHM_FLAGS = {
  new: flagTable({
    "--prompt": { value: "<text>", required: "by-caller" },
    "--intent": { value: "<text>", required: "by-caller" },
    "--current-state": { value: "<text>", required: "by-caller" },
    "--goal": { value: "<text>", required: "by-caller" },
    "--criterion": { value: "<id:text>", required: "by-caller", repeat: true, parse: parseCriterion },
    "--anti-criterion": { value: "<id:text>", repeat: true, parse: parseCriterion },
    "--effort": { value: `<${ALGORITHM_EFFORT_TIERS.join("|")}>`, parse: parseEffort },
    "--id": { value: "<run-id>" },
    ...SUBSTRATE_FLAGS,
  }),
  // parseAlgorithmClassifyArgs reads the same flags by hand: the hook's worker loads that module on every prompt, without ./flags.
  classify: flagTable({ ...PROMPT_FLAGS, "--record": {}, ...RECORD_FLAGS }),
  list: HOME_FLAGS,
  show: flagTable({ ...RUN_FLAGS, "--render": {}, ...HOME_FLAGS }),
  capabilities: flagTable({ ...REGISTRY_FLAGS, ...SELECTION_FLAGS, ...SUBSTRATE_FLAGS }),
  invoke: flagTable({ ...RUN_FLAGS, ...CAPABILITY_FLAGS, ...EVIDENCE_FLAGS, ...SUBSTRATE_FLAGS }),
  "remove-capability": flagTable({ ...RUN_FLAGS, ...CAPABILITY_FLAGS, ...REASON_FLAGS, ...SUBSTRATE_FLAGS }),
  plan: flagTable({
    ...RUN_FLAGS,
    "--step": { value: "<id:criteria:text>", required: "by-caller", repeat: true, parse: parsePlanStep },
    ...SUBSTRATE_FLAGS,
  }),
  observe: flagTable({
    ...RUN_FLAGS,
    "--claim": { value: "<text>", required: "by-caller" },
    ...EVIDENCE_FLAGS,
    ...EVIDENCE_KIND_FLAGS,
    ...SUBSTRATE_FLAGS,
  }),
  decision: flagTable({ ...RUN_FLAGS, ...TEXT_FLAGS, ...SUBSTRATE_FLAGS }),
  change: flagTable({ ...RUN_FLAGS, ...TEXT_FLAGS, ...SUBSTRATE_FLAGS }),
  ref: flagTable({
    ...RUN_FLAGS,
    "--code": { value: "<F1>", required: "by-caller" },
    ...TEXT_FLAGS,
    "--label": { value: "<what it labels>" },
    ...SUBSTRATE_FLAGS,
  }),
  resolve: flagTable({
    ...RUN_FLAGS,
    "--code": { value: "<F1>", required: "by-caller" },
    "--verdict": { value: `<${ALGORITHM_REFERENCE_VERDICTS.join("|")}>`, required: "by-caller", parse: parseReferenceVerdict },
    "--note": { value: "<text>" },
    ...SUBSTRATE_FLAGS,
  }),
  step: flagTable({ ...STEP_FLAGS, ...STEP_STATUS_FLAGS, ...NODE_FLAGS, ...SYNC_FLAGS, ...REPO_FLAGS, ...SUBSTRATE_FLAGS }),
  verify: flagTable({
    ...RUN_FLAGS,
    "--criterion-id": { value: "<id>", required: "by-caller" },
    "--status": { value: "<passed|failed|dropped|deferred-probe>", required: "by-caller", parse: parseCriterionStatus },
    ...EVIDENCE_FLAGS,
    ...EVIDENCE_KIND_FLAGS,
    ...SUBSTRATE_FLAGS,
  }),
  learn: flagTable({ ...RUN_FLAGS, ...TEXT_FLAGS, ...SUBSTRATE_FLAGS }),
  reflect: flagTable({ ...SIGNAL_FLAGS, ...BUDGET_FLAGS, ...SUBSTRATE_FLAGS }),
  reflections: flagTable({ "--id": { value: "<run-id>" }, "--digest": {}, "--pai-source": { value: "<jsonl-path>" }, ...HOME_FLAGS }),
  batch: flagTable({
    ...RUN_FLAGS,
    "--op": { ...OPERATION_FLAGS["--op"], emptyWhenMissing: true, parse: batchParser("--op", OPERATION_FLAGS["--op"].parse) },
    "--ops-json": { ...OPERATION_FLAGS["--ops-json"], emptyWhenMissing: true, parse: batchParser("--ops-json", OPERATION_FLAGS["--ops-json"].parse) },
    ...SUBSTRATE_FLAGS,
  }),
  advance: flagTable({ ...RUN_FLAGS, ...SUBSTRATE_FLAGS }),
  resume: flagTable({
    ...RUN_FLAGS,
    "--until-phase": { value: "<phase>", required: "by-caller", parse: (value) => parseAlgorithmPhase(value, "--until-phase") },
    ...SUBSTRATE_FLAGS,
  }),
  "sync-from-isa": flagTable({
    "--isa": { value: "<path>", required: "by-caller" },
    "--substrate": { value: "<id>", required: "by-caller", parse: parseSubstrate },
    "--promote-on-complete": {},
    "--principal-authority": {},
    "--lesson": { value: "<text>" },
    "--applies-when": { value: "<text>" },
    "--evidence": { value: "<pointer>", repeat: true },
    ...HOME_FLAGS,
  }),
} satisfies Record<AlgorithmCliAction, FlagTable>;

/** Refused on every verb whose table lacks them. */
const VERB_ONLY_FLAGS: ReadonlySet<string> = new Set([
  "--node", "--sync", "--repo", "--status", "--code", "--label", "--verdict", "--note", "--lesson", "--applies-when",
]);

/** Any other flag is read, and checked, on every verb; a verb whose table lacks it ignores the value. */
const SHARED_FLAGS: FlagTable = {
  ...Object.fromEntries(
    Object.values<FlagTable>(ALGORITHM_FLAGS).flatMap((table) => Object.entries(table)).filter(([flag]) => !VERB_ONLY_FLAGS.has(flag)),
  ),
  ...OPERATION_FLAGS,
};

function verbUsage(action: AlgorithmCliAction, flags = flagUsage(ALGORITHM_FLAGS[action])): string {
  return `Usage: soma algorithm ${action} ${flags}`;
}

/** These verbs read the first --capability only. */
function oneCapabilityUsage(action: "invoke" | "remove-capability"): string {
  return verbUsage(action, flagUsage({ ...ALGORITHM_FLAGS[action], "--capability": { value: "<name>", required: "by-caller" } }));
}

export const ALGORITHM_COMMAND_HELP: { usage: string; subcommands: Record<AlgorithmCliAction, string> } = {
  usage: `Usage: soma algorithm <${ALGORITHM_ACTIONS.join("|")}> ...`,
  subcommands: {
    new: verbUsage("new"),
    classify: verbUsage("classify", `${flagUsage(PROMPT_FLAGS)} [--record ${flagUsage(RECORD_FLAGS)}]`),
    batch: `${verbUsage("batch", `${flagUsage(RUN_FLAGS)} (--op ${OPERATION_FLAGS["--op"].value} | --ops-json ${OPERATION_FLAGS["--ops-json"].value})... ${flagUsage(SUBSTRATE_FLAGS)}`)}\nVerify: --op "verify:<criterion-id>:<passed|failed|dropped|deferred-probe>[+specified|+probed|+tested]:<evidence>". A passed result requires +probed or +tested.`,
    list: verbUsage("list"),
    show: `${verbUsage("show")}. --render prints the phase banner (the closing summary once the run is complete) from run state.`,
    capabilities:
      `${verbUsage("capabilities", `(${flagUsage(REGISTRY_FLAGS)} | ${flagUsage(SELECTION_FLAGS)}) ${flagUsage(SUBSTRATE_FLAGS)}`)}. ` +
      "--list shows the resolved registry (the closed vocabulary for THIS machine) plus any rows that resolved to nothing, and fails when a table row is malformed. Selecting a name outside the registry fails.",
    invoke: oneCapabilityUsage("invoke"),
    "remove-capability": oneCapabilityUsage("remove-capability"),
    plan: verbUsage("plan"),
    observe: `${verbUsage("observe")} (kind defaults to specified; assert probed/tested to clear the OBSERVE floor)`,
    decision: verbUsage("decision"),
    change: verbUsage("change"),
    ref:
      `${verbUsage("ref")}. ` +
      "Records a conversational reference point so a later `keep D1` resolves to a durable row. `C` and `P` are reserved (VSA criteria, plan steps); `D` codes also append to the run's decisions.",
    resolve: verbUsage("resolve"),
    step:
      `${verbUsage("step", `${flagUsage(STEP_FLAGS)} (${flagUsage(STEP_STATUS_FLAGS)} | (${flagUsage(NODE_FLAGS)} | ${flagUsage(SYNC_FLAGS)}) ${flagUsage(REPO_FLAGS)}) ${flagUsage(SUBSTRATE_FLAGS)}`)}. ` +
      "--node bridges the step to a work-graph node and derives its status from it; --sync re-derives an already-bridged step. " +
      "The bridged arm takes NEITHER --status nor --evidence — both are derived from the node, which is the step's one authoritative home (docs/work-graph.md §2.7).",
    verify: verbUsage("verify"),
    learn: verbUsage("learn"),
    reflect:
      `${verbUsage("reflect", `${flagUsage(SIGNAL_FLAGS)} ${oneOfUsage(BUDGET_FLAGS)} ${flagUsage(SUBSTRATE_FLAGS)}`)} ` +
      "(at least one smarterRun signal required; gate-flags are computed from the run)",
    reflections:
      `${verbUsage("reflections")} ` +
      "(--id lists one run's reflections; --digest ranks the cross-run improvement backlog, optionally folding in a PAI reflections jsonl)",
    advance: verbUsage("advance"),
    resume: verbUsage("resume"),
    "sync-from-isa":
      `${verbUsage("sync-from-isa")}. ` +
      "--promote-on-complete requires --principal-authority (a deliberate, logged escalation) to mint the promotion's principal-trust durable note — omitting it refuses (fail-closed). Promotion requires an explicit lesson (at most 600 characters), recall trigger and evidence; at most 3 lessons per run across all stores.",
  },
};

type VerbOptions<Action extends AlgorithmCliAction> = FlagOptions<(typeof ALGORITHM_FLAGS)[Action]>;

/** The verbs whose options are more than what their table yields. */
interface ComposedOptions {
  new: FlagOptions<typeof HOME_FLAGS> & { run: AlgorithmRunInput };
  reflect: Omit<VerbOptions<"reflect">, "withinBudget" | "overBudget"> & { withinBudget?: boolean };
  batch: Omit<VerbOptions<"batch">, "op" | "opsJson"> & { operations: AlgorithmBatchOperation[] };
}

export type ParsedAlgorithmArgs = {
  [Action in AlgorithmCliAction]: {
    command: "algorithm";
    action: Action;
    options: Action extends keyof ComposedOptions ? ComposedOptions[Action] : VerbOptions<Action>;
  };
}[AlgorithmCliAction];

/** What every verb that reads or updates one run takes. */
interface RunOptions extends FlagOptions<typeof HOME_FLAGS> {
  id?: string;
  substrate?: SubstrateId;
}

function isAlgorithmAction(value: string | undefined): value is AlgorithmCliAction {
  return value !== undefined && (ALGORITHM_ACTIONS as readonly string[]).includes(value);
}

function parseCriterion(value: string): { id: string; text: string } {
  const separator = value.indexOf(":");

  if (separator === -1) {
    throw new Error("--criterion requires id:text.");
  }

  return {
    id: value.slice(0, separator).trim(),
    text: value.slice(separator + 1).trim(),
  };
}

function isAntiCriterion(criterion: { id: string }): boolean {
  return criterion.id.toLowerCase() === "anti" || criterion.id.toLowerCase().startsWith("anti-");
}

function parseEffort(value: string): AlgorithmEffortTier {
  const effort = ALGORITHM_EFFORT_TIERS.find((tier) => tier === value);
  if (effort !== undefined) return effort;

  throw new Error(`--effort must be one of ${new Intl.ListFormat("en", { type: "disjunction" }).format(ALGORITHM_EFFORT_TIERS)}.`);
}

function parseStepStatus(value: string): AlgorithmPlanStep["status"] {
  if (value === "open" || value === "done" || value === "blocked") {
    return value;
  }

  throw new Error("--status must be one of open, done, or blocked.");
}

function parseCriterionStatus(value: string): "passed" | "failed" | "dropped" | "deferred-probe" {
  if (value === "passed" || value === "failed" || value === "dropped" || value === "deferred-probe") {
    return value;
  }

  throw new Error("--status must be one of passed, failed, dropped, or deferred-probe.");
}

function parseEvidenceKind(value: string): EvidenceKind {
  if (value === "specified" || value === "probed" || value === "tested") {
    return value;
  }

  throw new Error("--evidence-kind must be one of specified, probed, or tested.");
}

function parseSatisfaction(value: string): number {
  const n = Number.parseInt(value, 10);
  if (!Number.isInteger(n) || n < 0 || n > 10) {
    throw new Error("--satisfaction must be an integer between 0 and 10.");
  }
  return n;
}

function parsePlanStep(value: string): AlgorithmPlanStep {
  const [id, criteria, ...textParts] = value.split(":");
  const text = textParts.join(":").trim();

  if (!id || !criteria || !text) {
    throw new Error("--step requires id:criterion[,criterion]:text.");
  }

  return {
    id: id.trim(),
    criteriaIds: criteria
      .split(",")
      .map((criterionId) => criterionId.trim())
      .filter((criterionId) => criterionId.length > 0),
    text,
    status: "open",
  };
}

function parseReferenceVerdict(value: string): AlgorithmReferenceVerdict {
  const normalized = value.trim().toLowerCase();
  if ((ALGORITHM_REFERENCE_VERDICTS as readonly string[]).includes(normalized)) {
    return normalized as AlgorithmReferenceVerdict;
  }
  throw new Error(`--verdict must be one of ${ALGORITHM_REFERENCE_VERDICTS.join("|")}, got: ${value}`);
}

function parseBatchOperation(value: string): AlgorithmBatchOperation {
  const [kind, ...rest] = value.split(":");
  const payload = rest.join(":").trim();

  if (kind === "decision" || kind === "change" || kind === "learn") {
    if (!payload) throw new Error(`--op ${kind} requires text.`);
    return { kind, text: payload };
  }

  if (kind === "ref") {
    // `ref:<code>:<text>` — the code cannot contain ':' (it is letter+digits),
    // so everything after the first separator is the text.
    const separator = payload.indexOf(":");
    const code = separator === -1 ? "" : payload.slice(0, separator).trim();
    const text = separator === -1 ? "" : payload.slice(separator + 1).trim();
    if (!code || !text) throw new Error("--op ref requires ref:<code>:<text>.");
    return { kind, code, text };
  }

  if (kind === "resolve") {
    // `resolve:<code>:<verdict>[:<note>]`.
    const parts = payload.split(":");
    const code = (parts[0] ?? "").trim();
    const verdict = (parts[1] ?? "").trim();
    const note = parts.slice(2).join(":").trim();
    if (!code || !verdict) throw new Error("--op resolve requires resolve:<code>:<verdict>[:<note>].");
    return { kind, code, verdict: parseReferenceVerdict(verdict), ...(note === "" ? {} : { note }) };
  }

  if (kind === "observe") {
    // `observe:<claim>:<kind>:<evidence>` — the claim must not contain ':'.
    // Evidence is REQUIRED and not auto-derived from the claim. (Like every
    // evidence surface, the content is caller-asserted: nothing here can confirm
    // the evidence is more than a restatement — the gate makes the claim explicit
    // and auditable, it does not verify it.)
    const parts = payload.split(":");
    const claim = parts[0].trim();
    const evidence = parts.slice(2).join(":").trim();
    if (parts.length < 3 || !claim || !evidence) {
      throw new Error("--op observe requires observe:<claim>:<kind>:<evidence> (the claim must not contain ':').");
    }
    return { kind, claim, evidence, evidenceKind: parseEvidenceKind(parts[1].trim()) };
  }

  if (kind === "capability") {
    if (!payload) throw new Error("--op capability requires a capability name.");
    return { kind, capability: payload };
  }

  if (kind === "capability-invocation") {
    return parseCapabilityInvocationOperation(payload);
  }

  if (kind === "capability-removal") {
    const [capability, ...reasonParts] = payload.split(":");
    const reason = reasonParts.join(":").trim();
    if (!capability || !reason) {
      throw new Error("--op capability-removal requires capability-removal:<name>:<reason>.");
    }
    return {
      kind,
      capability: capability.trim(),
      reason,
    };
  }

  if (kind === "advance") {
    return { kind };
  }

  if (kind === "step") {
    const [stepId, status, ...evidenceParts] = payload.split(":");
    if (!stepId || !status) throw new Error("--op step requires step:<step-id>:<open|done|blocked>[:evidence].");
    return {
      kind,
      stepId: stepId.trim(),
      status: parseStepStatus(status.trim()),
      evidence: evidenceParts.join(":").trim() || undefined,
    };
  }

  if (kind === "verify") {
    const [criterionId = "", statusWithKind = "", ...evidenceParts] = payload.split(":");
    const evidence = evidenceParts.join(":").trim();
    if (!criterionId.trim() || !statusWithKind.trim() || !evidence) {
      throw new Error("--op verify requires verify:<criterion-id>:<passed|failed|dropped|deferred-probe>[+specified|+probed|+tested]:<evidence>.");
    }
    // Put the kind on the status so legacy evidence may still contain colons.
    const separator = statusWithKind.indexOf("+");
    const status = separator === -1 ? statusWithKind : statusWithKind.slice(0, separator);
    const evidenceKind = separator === -1 ? undefined : parseEvidenceKind(statusWithKind.slice(separator + 1).trim());
    return {
      kind,
      criterionId: criterionId.trim(),
      status: parseCriterionStatus(status.trim()),
      evidence,
      ...(evidenceKind === undefined ? {} : { evidenceKind }),
    };
  }

  throw new Error("--op must start with observe, decision, change, learn, capability, capability-invocation, capability-removal, step, verify, or advance.");
}

function parseCapabilityInvocationOperation(payload: string): AlgorithmBatchOperation {
  const parts = payload.split(":");
  const capability = parts[0];
  const restParts = parts.slice(2);
  const maybeSubstrateValue = parts.length > 1 ? parts[1].trim() : "";
  const explicitSubstrate = maybeSubstrateValue.startsWith("substrate=")
    ? maybeSubstrateValue.slice("substrate=".length)
    : undefined;
  const evidence = (explicitSubstrate ? restParts : parts.slice(1)).join(":").trim();

  if (!capability || !evidence) {
    throw new Error("--op capability-invocation requires capability-invocation:<name>:<evidence> or capability-invocation:<name>:substrate=<id>:<evidence>.");
  }

  return {
    kind: "capability-invocation",
    capability: capability.trim(),
    substrate: explicitSubstrate ? parseSubstrate(explicitSubstrate) : undefined,
    evidence,
  };
}

function parseBatchOperationsJson(value: string): AlgorithmBatchOperation[] {
  const parsed = JSON.parse(value) as unknown;

  if (!Array.isArray(parsed)) {
    throw new Error("--ops-json must be a JSON array.");
  }

  return parsed.map((operation) => {
    if (!operation || typeof operation !== "object" || !("kind" in operation)) {
      throw new Error("--ops-json entries must be objects with kind.");
    }

    return operation as AlgorithmBatchOperation;
  });
}

// Only use before persistence: a write/lifecycle failure may follow saved ops.
// Preserve the error class and metadata used for VerificationGate telemetry.
function batchRefusal(error: unknown): Error {
  const refusal = error instanceof Error ? error : new Error(String(error));
  refusal.message = `Algorithm batch refused; no ops recorded. ${refusal.message}`;
  return refusal;
}

/** Refuses a missing value itself, so that this refusal also says that no op was recorded. */
function batchParser(flag: string, parse: (value: string) => AlgorithmBatchOperation[]): (value: string) => AlgorithmBatchOperation[] {
  return (value) => {
    try {
      if (!value) throw new Error(`${flag} requires a value.`);
      return parse(value);
    } catch (error) {
      throw batchRefusal(error);
    }
  };
}

function parseAlgorithmPhase(value: string, optionName: string): AlgorithmPhase {
  const phases = algorithmPhaseOrder();
  if (phases.includes(value as AlgorithmPhase)) {
    return value as AlgorithmPhase;
  }

  throw new Error(`${optionName} must be one of ${phases.join(", ")}.`);
}

function refuseArgument(argument: string): never {
  if (!VERB_ONLY_FLAGS.has(argument)) throw new Error(`Unknown option: ${argument}`);
  const verbs = ALGORITHM_ACTIONS.filter((action) => argument in ALGORITHM_FLAGS[action]);
  throw new Error(`${argument} is only valid for ${verbs.join(" or ")}.`);
}

function readVerbFlags<Action extends AlgorithmCliAction>(action: Action, args: readonly string[]): VerbOptions<Action> {
  const table: (typeof ALGORITHM_FLAGS)[Action] = { ...SHARED_FLAGS, ...ALGORITHM_FLAGS[action] };
  return parseFlags(table, args, flagError, refuseArgument);
}

/** The values of several repeated flags in the order they were given. A value never starts with `--`, so each occurrence of a flag has one. */
function inOrderGiven<Value>(args: readonly string[], values: Record<`--${string}`, readonly Value[]>): [flag: string, value: Value][] {
  const remaining = new Map(Object.entries(values).map(([flag, given]) => [flag, [...given]]));
  return args.flatMap((flag) => (remaining.get(flag)?.splice(0, 1) ?? []).map((value): [string, Value] => [flag, value]));
}

function parseNewArgs(args: readonly string[]): ComposedOptions["new"] {
  const { prompt, intent, currentState, goal, criterion, antiCriterion, effort, id, substrate, ...homes } = readVerbFlags("new", args);
  const given = inOrderGiven(args, { "--criterion": criterion, "--anti-criterion": antiCriterion });
  const isAnti = ([flag, value]: (typeof given)[number]) => flag === "--anti-criterion" || isAntiCriterion(value);
  const criteria = given.filter((entry) => !isAnti(entry)).map(([, value]) => value);
  const antiCriteria = given.filter(isAnti).map(([, value]) => value);

  if (!prompt || !intent || !currentState || !goal || criteria.length === 0) {
    const required = { "--prompt": prompt, "--intent": intent, "--current-state": currentState, "--goal": goal, "--criterion": criteria.length };
    const missing = Object.entries(required).filter(([, value]) => !value).map(([flag]) => flag);
    throw new Error(`soma algorithm new is missing required option(s): ${missing.join(", ")}.`);
  }

  return { ...homes, run: { id: id ?? datePrefixSlug(intent), substrate, prompt, intent, currentState, goal, criteria, antiCriteria, effort } };
}

function parseReflectArgs(args: readonly string[]): ComposedOptions["reflect"] {
  const { withinBudget, overBudget, ...options } = readVerbFlags("reflect", args);
  if (!withinBudget && !overBudget) return options;
  return { ...options, withinBudget: args.lastIndexOf("--within-budget") > args.lastIndexOf("--over-budget") };
}

function parseBatchArgs(args: readonly string[]): ComposedOptions["batch"] {
  const { op, opsJson, ...options } = readVerbFlags("batch", args);
  return { ...options, operations: inOrderGiven(args, { "--op": op, "--ops-json": opsJson }).flatMap(([, operations]) => operations) };
}

function parseSyncArgs(args: readonly string[]): VerbOptions<"sync-from-isa"> {
  const options = readVerbFlags("sync-from-isa", args);
  if (!options.promoteOnComplete) {
    if (options.lesson !== undefined) throw new Error("--lesson requires --promote-on-complete.");
    if (options.appliesWhen !== undefined) throw new Error("--applies-when requires --promote-on-complete.");
    if (options.evidence.length > 0) throw new Error("--evidence requires --promote-on-complete.");
  }
  return options;
}

export function parseAlgorithmArgs(args: string[]): ParsedAlgorithmArgs {
  const [command, action, ...rest] = args;

  if (command !== "algorithm" || !isAlgorithmAction(action)) {
    throw new Error(ALGORITHM_COMMAND_HELP.usage);
  }

  switch (action) {
    case "new":
      return { command, action, options: parseNewArgs(rest) };
    case "reflect":
      return { command, action, options: parseReflectArgs(rest) };
    case "batch":
      return { command, action, options: parseBatchArgs(rest) };
    case "sync-from-isa":
      return { command, action, options: parseSyncArgs(rest) };
    default:
      return { command, action, options: readVerbFlags(action, rest) } as ParsedAlgorithmArgs;
  }
}

function formatAlgorithmRunResult(result: { path: string; run: AlgorithmRun }): string {
  return [
    "Soma Algorithm run created",
    `id: ${result.run.id}`,
    `phase: ${getRunPhase(result.run)}`,
    `effort: ${result.run.effort}`,
    `path: ${result.path}`,
  ].join("\n");
}

function formatAlgorithmCapabilityRegistry(
  registry: SomaHomeAlgorithmCapabilityRegistry,
  shadowed: readonly string[] = [],
): string {
  const lines = [`Soma Algorithm capability registry — ${registry.definitions.length} resolved`, ""];

  for (const definition of [...registry.definitions].sort((a, b) => a.name.localeCompare(b.name))) {
    // Flag CONTRACT rows so "resolved" is not read as "invocable here". Keyed on
    // the `contract` kind, not on `adapter` (Sage review): a skill manifest may
    // declare `adapter` for a capability that targets a real skill and invokes
    // fine, and flagging it would contradict what `algorithm invoke` does.
    const suffix = definition.kind === "contract" ? "  ← needs a local binding" : "";
    const model = definition.invoke.model ? ` @${definition.invoke.model}` : "";
    lines.push(`- ${definition.name} [${definition.kind}] ${definition.phases.join(",")} → ${definition.invoke.target}${model}${suffix}`);
  }

  if (shadowed.length > 0) {
    lines.push(
      "",
      `Row did not resolve, capability still available from a built-in — ${shadowed.length}:`,
      ...shadowed.map((name) => `- ${name}`),
      "",
      "The capability above is usable, but NOT from the row you wrote: that row",
      "resolved to nothing and a compiled-in definition is answering instead.",
    );
  }

  if (registry.unsupported.length > 0) {
    lines.push(
      "",
      `Unsupported — ${registry.unsupported.length} row(s) resolved to nothing and were dropped:`,
      ...registry.unsupported.map((name) => `- ${name}`),
      "",
      "A dropped row is not selectable. Usual causes: a Skill(\"…\") target this home",
      "does not have, or an invoke cell in none of the recognised shapes.",
    );
  }

  if (registry.warnings.length > 0) {
    lines.push(
      "",
      `Warnings — ${registry.warnings.length}:`,
      ...registry.warnings.map((warning) => `- ${warning}`),
    );
  }

  return lines.join("\n");
}

function formatAlgorithmRun(run: AlgorithmRun, path: string): string {
  const touchedBy = algorithmTouchedBy(run);
  return [
    "Soma Algorithm run",
    `id: ${run.id}`,
    `phase: ${getRunPhase(run)}`,
    `effort: ${run.effort}`,
    `effortSource: ${run.effortSource}`,
    `mode: ${run.mode}`,
    `classificationReason: ${run.classificationReason}`,
    `path: ${path}`,
    `goal: ${getGoal(run.vsa) ?? ""}`,
    `touched by: ${touchedBy.length > 0 ? touchedBy.join(", ") : "none"}`,
    "",
    "Criteria:",
    ...getCriteria(run.vsa).map((criterion) => `- [${criterion.status}] ${criterion.id}: ${criterion.text}${criterion.verification ? ` | ${criterion.verification}` : ""}`),
    "",
    "Plan:",
    ...(run.planSteps.length > 0
      ? run.planSteps.map(
          (step) =>
            `- [${step.status}] ${step.id}: ${step.text} (${step.criteriaIds.join(",")})` +
            // Naming the node makes the status's authority visible: without it a
            // derived status reads exactly like a hand-written one.
            (step.nodeId === undefined ? "" : ` → node ${step.nodeId}`),
        )
      : ["- none"]),
    "",
    "Capabilities:",
    ...((run.capabilitySelections ?? []).length > 0
      ? (run.capabilitySelections ?? []).map((selection) =>
          `- [${selection.status}] ${selection.name} (${selection.phase})${selection.invocation ? ` | ${selection.invocation.evidence}` : ""}`,
        )
      : run.capabilities.length > 0
        ? run.capabilities.map((capability) => `- [legacy] ${capability}`)
        : ["- none"]),
    ...formatAlgorithmReferences(run),
  ].join("\n");
}

/**
 * Reference points, omitted entirely when the run has none — most runs never
 * use them, and an always-present "References: - none" block would push the
 * sections that matter further down every `show`.
 */
function formatAlgorithmReferences(run: AlgorithmRun): string[] {
  const references = getAlgorithmReferences(run);
  if (references.length === 0) return [];

  return [
    "",
    "References:",
    ...references.map((reference: AlgorithmReference) => {
      const verdict = reference.verdict ?? "open";
      const note = reference.verdictNote === undefined ? "" : ` | ${reference.verdictNote}`;
      const label = reference.label === undefined ? "" : ` (${reference.label})`;
      return `- [${verdict}] ${reference.code}${label}: ${reference.text}${note}`;
    }),
  ];
}

function requireAlgorithmId(options: RunOptions): string {
  if (!options.id) {
    throw new Error("--id is required.");
  }

  return options.id;
}

function requireText(options: { text?: string }): string {
  if (!options.text) {
    throw new Error("--text is required.");
  }

  return options.text;
}

export async function appendVerificationGateViolationEvent(
  options: Pick<RunOptions, "homeDir" | "somaHome" | "substrate">,
  runId: string,
  error: VerificationGateError,
  runSubstrate?: AlgorithmRun["substrate"],
  env: RunLedgerDeps["env"] = process.env,
): Promise<void> {
  const sessionId = algorithmSessionId(resolveSubstrateSessionEnv(env, options.substrate ?? runSubstrate));
  try {
    await appendSomaMemoryEvent(defaultSomaHome({ homeDir: options.homeDir, somaHome: options.somaHome }), {
      // Attribute to the run's own substrate when the CLI flag is absent — a
      // `verify` that omits --substrate must not mislabel a claude-code (or any)
      // run's gate refusal as "custom" telemetry.
      substrate: options.substrate ?? runSubstrate ?? "custom",
      kind: "verification.gate_violation",
      summary: `VerificationGate refused a hollow pass on ${runId}/${error.criterionId} (${error.reason}).`,
      metadata: {
        runId,
        criterionId: error.criterionId,
        reason: error.reason,
        evidenceKind: error.evidenceKind ?? null,
        ...(sessionId === undefined ? {} : { sessionId }),
      },
    });
  } catch {
    // Telemetry is best-effort; the gate error itself is what matters.
  }
}

/** How a run that reaches each terminal phase finished, for the run ledger. */
const FINISHED_OUTCOMES: Partial<Record<AlgorithmPhase, RunOutcome>> = {
  complete: "succeeded",
  abandoned: "cancelled",
};

/**
 * The outcome when `after` finishes the run `before` described, else
 * `undefined`. Only the move into a terminal phase finishes a run: a verb on a
 * run already terminal must not report it twice.
 */
function finishedOutcome(before: AlgorithmRun, after: AlgorithmRun): RunOutcome | undefined {
  if (FINISHED_OUTCOMES[getRunPhase(before)] !== undefined) return undefined;
  return FINISHED_OUTCOMES[getRunPhase(after)];
}

/**
 * Exported as the test seam for terminal transitions no verb reaches yet
 * (`abandoned`). Every Algorithm verb that writes a run comes through here, so
 * this is the one place a run is seen to finish.
 */
export async function updateAndReportAlgorithmRun(
  options: RunOptions,
  deps: RunLedgerDeps,
  update: (run: AlgorithmRun, env: NonNullable<RunLedgerDeps["env"]>) => AlgorithmRun,
  registration: { registerCapabilities?: boolean; batch?: boolean } = {},
): Promise<string> {
  const id = requireAlgorithmId(options);
  const { run } = await readAlgorithmRunById(id, {
    homeDir: options.homeDir,
    somaHome: options.somaHome,
  });
  const env = resolveSubstrateSessionEnv(deps.env ?? process.env, options.substrate ?? run.substrate);
  const registered =
    registration.registerCapabilities === true
      ? await registerSomaHomeAlgorithmCapabilities(run, {
          homeDir: options.homeDir,
          somaHome: options.somaHome,
          substrate: run.substrate,
        })
      : run;
  let updated: AlgorithmRun;
  try {
    updated = update(registered, env);
  } catch (error) {
    // A VerificationGate refusal is the most on-mission signal this CLI sees —
    // an attempted hollow "done". The 2026-07-10 proxy-drift audit found it was
    // detected and then discarded (bare throw, no trace), making the hollow-pass
    // attempt rate unmeasurable. Record it before rethrowing. Every substrate
    // funnels through this CLI, so the emission is substrate-neutral by
    // construction. Best-effort: a telemetry failure must never mask the gate.
    if (error instanceof VerificationGateError) {
      await appendVerificationGateViolationEvent(options, id, error, run.substrate, env);
    }
    throw registration.batch ? batchRefusal(error) : error;
  }
  const written = await writeAlgorithmRun(recordAlgorithmSession(updated, env), {
    homeDir: options.homeDir,
    somaHome: options.somaHome,
  });

  // The funnel never throws.
  const outcome = finishedOutcome(run, written.run);
  if (outcome !== undefined) {
    const { publishRunFinished } = await import("../flows/goals/index");
    await publishRunFinished(
      {
        kind: "algorithm",
        ref: written.run.id,
        runId: written.run.id,
        outcome,
        startedAt: written.run.createdAt,
        endedAt: written.run.updatedAt,
        detailRef: written.path,
      },
      {
        somaHome: defaultSomaHome({ homeDir: options.homeDir, somaHome: options.somaHome }),
        substrate: options.substrate ?? written.run.substrate ?? "custom",
        env,
        publish: deps.publishRunFinished,
      },
    );
  }

  const { runSomaLifecycleAlgorithmUpdated } = await import("../flows/lifecycle/index");
  await runSomaLifecycleAlgorithmUpdated({
    homeDir: options.homeDir,
    somaHome: options.somaHome,
    substrate: "custom",
  });

  return formatAlgorithmRun(written.run, written.path);
}

/**
 * The bridge's read path (§2.7), injectable so the planSteps tests can exercise
 * the contract without a tracker. Production resolves to `readNodeForBridge`,
 * which is `soma graph node <id>`'s own seam.
 */
export interface AlgorithmCliDeps extends RunLedgerDeps {
  readNode: (nodeId: string, options: { repo?: string }) => Promise<BridgedNodeReport>;
}

/** Which node an already-bridged step defers to — read off the run, not argv. */
async function resolveBridgedNodeId(options: RunOptions, stepId: string): Promise<string> {
  const id = requireAlgorithmId(options);
  const { run } = await readAlgorithmRunById(id, { homeDir: options.homeDir, somaHome: options.somaHome });
  // The core's lookup, not a third copy of it and its message.
  const { step } = requirePlanStep(run, stepId);

  if (step.nodeId === undefined) {
    throw new Error(`Algorithm plan step ${stepId} is not bridged to a work-graph node. Bridge it with --node <node-id>.`);
  }

  return step.nodeId;
}

/**
 * `soma algorithm step` — three shapes: a direct status write on a run-owned
 * step, `--node` to bridge one to a work-graph node, and `--sync` to re-derive an
 * already-bridged one (§2.7). Its own function rather than a fifth inline branch
 * in the dispatcher's if-chain.
 */
async function runStepAction(options: VerbOptions<"step">, deps: AlgorithmCliDeps): Promise<string> {
  if (!options.stepId) throw new Error("--step-id is required.");
  const stepId = options.stepId;
  const bind = options.node !== undefined;
  const sync = options.sync;

  if (bind && sync) throw new Error("--node already derives the status; pass one of --node or --sync.");

  if (bind || sync) {
    // Naming a collision beats silently preferring one side of it. `--status` is
    // the write §2.7 refuses outright; `--evidence` is subtler — the derived
    // pointer always overwrites it, so accepting it would discard it in silence.
    if (options.status !== undefined) {
      throw new Error("--status cannot be combined with --node or --sync: a bridged step's status derives from its node.");
    }
    if (options.evidence !== undefined) {
      throw new Error(
        "--evidence cannot be combined with --node or --sync: a bridged step's evidence is the derived pointer to its node.",
      );
    }
    const nodeId = options.node ?? (await resolveBridgedNodeId(options, stepId));
    const state = await deps.readNode(nodeId, { repo: options.repo });
    return updateAndReportAlgorithmRun(options, deps, (run) => syncBridgedPlanStep(run, stepId, state, { bind }));
  }

  if (!options.status) throw new Error("--status is required (or use --node/--sync for a bridged step).");
  const stepStatus = options.status;
  return updateAndReportAlgorithmRun(options, deps, (run) => updateAlgorithmPlanStep(run, stepId, stepStatus, options.evidence));
}

export async function runAlgorithmCli(
  parsed: ParsedAlgorithmArgs,
  overrides: Partial<AlgorithmCliDeps> = {},
): Promise<string> {
  const { action, options } = parsed;
  const deps: AlgorithmCliDeps = { readNode: async (nodeId, opts) => {
    const { readNodeForBridge } = await import("../graph/work-graph-bridge");
    return await readNodeForBridge(nodeId, opts);
  }, ...overrides };
  const sessionEnv = (substrate: SubstrateId | undefined) => resolveSubstrateSessionEnv(deps.env ?? process.env, substrate);

  if (action === "classify") {
    return await runAlgorithmClassify(options);
  }

  if (action === "new") {
    const input = options.run;
    const run = await registerSomaHomeAlgorithmCapabilities(createAlgorithmRun(input, sessionEnv(input.substrate)), {
      homeDir: options.homeDir,
      somaHome: options.somaHome,
      substrate: input.substrate,
    });
    const written = await writeAlgorithmRun(run, {
      homeDir: options.homeDir,
      somaHome: options.somaHome,
    });
    const { runSomaLifecycleAlgorithmUpdated } = await import("../flows/lifecycle/index");
    await runSomaLifecycleAlgorithmUpdated({
      homeDir: options.homeDir,
      somaHome: options.somaHome,
      substrate: "custom",
    });
    return formatAlgorithmRunResult(written);
  }

  if (action === "list") {
    const summaries = await listAlgorithmRunSummaries({ homeDir: options.homeDir, somaHome: options.somaHome });
    return [
      "Soma Algorithm runs",
      ...summaries.map((run) => `- ${run.id}: ${run.phase} ${run.progress} ${run.effort} - ${run.goal}`),
    ].join("\n");
  }

  if (action === "show") {
    const { path, run } = await readAlgorithmRunById(requireAlgorithmId(options), {
      homeDir: options.homeDir,
      somaHome: options.somaHome,
    });
    return options.render ? renderAlgorithmRun(run) : formatAlgorithmRun(run, path);
  }

  if (action === "capabilities") {
    const capabilities = options.capability;
    // soma#574: the capability vocabulary is closed but PER-MACHINE — it resolves
    // from the bundled table, the adopter's capabilities.local.md, skill
    // manifests, and every installed skill. Doctrine tells the agent to select
    // names verbatim from that registry and treat anything else as a phantom,
    // which was unactionable while no verb could show it. `unsupported` was
    // likewise computed and never surfaced, so a row that resolved to nothing
    // was indistinguishable from a row nobody wrote.
    if (options.list) {
      const resolved = await loadSomaHomeAlgorithmCapabilityRegistry({
        homeDir: options.homeDir,
        somaHome: options.somaHome,
        substrate: options.substrate,
      });
      // The home registry is only part of what a run can select: the compiled-in
      // defaults sit underneath it. Listing the home half alone would omit
      // ReReadCheck — which doctrine calls mandatory at EVERY tier — from the
      // very output the agent is told to select verbatim from (Sage review).
      if (resolved.malformed.length > 0) {
        throw new Error(
          [
            `Capability registry has ${resolved.malformed.length} malformed row(s); fix them before selecting from it:`,
            ...resolved.malformed.map((row) => `- ${row}`),
          ].join("\n"),
        );
      }
      const registry = mergedAlgorithmCapabilityRegistry(resolved);
      // `mergedAlgorithmCapabilityRegistry` keeps `definitions` and `unsupported`
      // disjoint, so a broken row whose name a compiled-in also answers to drops
      // out of both — the adopter sees a clean list and believes their override
      // resolved (Sage review). Recover those here and report them separately:
      // the capability IS available, but not from the row they wrote.
      const shadowed = resolved.unsupported.filter((name) =>
        registry.definitions.some((definition) => definition.name === name),
      );
      if (options.json) {
        return JSON.stringify(registry, null, 2);
      }
      return formatAlgorithmCapabilityRegistry(registry, shadowed);
    }
    if (capabilities.length === 0) {
      throw new Error("--capability is required (or --list to show the resolved registry).");
    }
    if (capabilities.length > 1 && options.reason) {
      throw new Error("--reason can only be used with one --capability at a time.");
    }
    return updateAndReportAlgorithmRun(
      options,
      deps,
      (run) =>
        capabilities.reduce(
          (current, capability) =>
            selectAlgorithmCapability(current, {
              name: capability,
              phase: options.phase,
              reason: options.reason,
            }),
          run,
        ),
      { registerCapabilities: true },
    );
  }

  if (action === "invoke") {
    const [capability] = options.capability;
    if (!capability || !options.evidence) {
      throw new Error("--capability and --evidence are required.");
    }
    return updateAndReportAlgorithmRun(
      options,
      deps,
      (run) =>
        recordAlgorithmCapabilityInvocation(run, {
          name: capability,
          substrate: options.substrate,
          evidence: options.evidence ?? "",
        }),
      { registerCapabilities: true },
    );
  }

  if (action === "remove-capability") {
    const [capability] = options.capability;
    if (!capability || !options.reason) {
      throw new Error("--capability and --reason are required.");
    }
    return updateAndReportAlgorithmRun(options, deps, (run) =>
      removeAlgorithmCapabilitySelection(run, {
        name: capability,
        reason: options.reason ?? "",
      }),
    );
  }

  if (action === "plan") {
    return updateAndReportAlgorithmRun(options, deps, (run) => setAlgorithmPlan(run, options.step));
  }

  if (action === "observe") {
    if (!options.claim || !options.evidence) {
      throw new Error("--claim and --evidence are required.");
    }
    const claim = options.claim;
    const evidence = options.evidence;
    // Default to the weak 'specified', mirroring the verify gate (#330): clearing
    // the OBSERVE→THINK floor requires the caller to EXPLICITLY assert
    // `--evidence-kind probed` (or tested). Defaulting to a floor-clearing value
    // would fail open for a gate whose whole point is rejecting unverified claims.
    const evidenceKind = options.evidenceKind ?? "specified";
    return updateAndReportAlgorithmRun(options, deps, (run) =>
      recordAlgorithmObservation(run, { claim, evidence, evidenceKind }, undefined, { substrate: options.substrate }),
    );
  }

  if (action === "decision") {
    const text = requireText(options);
    return updateAndReportAlgorithmRun(options, deps, (run) => recordAlgorithmDecision(run, text));
  }

  if (action === "change") {
    const text = requireText(options);
    return updateAndReportAlgorithmRun(options, deps, (run) => recordAlgorithmChange(run, text));
  }

  if (action === "ref") {
    const text = requireText(options);
    const code = options.code;
    if (!code) throw new Error("--code is required.");
    const label = options.label;
    return updateAndReportAlgorithmRun(options, deps, (run) => recordAlgorithmReference(run, { code, text, label }));
  }

  if (action === "resolve") {
    const code = options.code;
    const verdict = options.verdict;
    if (!code || !verdict) throw new Error("--code and --verdict are required.");
    const note = options.note;
    return updateAndReportAlgorithmRun(options, deps, (run) => resolveAlgorithmReference(run, { code, verdict, note }));
  }

  if (action === "step") {
    return runStepAction(options, deps);
  }

  if (action === "verify") {
    if (!options.criterionId || !options.status || !options.evidence) {
      throw new Error("--criterion-id, --status, and --evidence are required.");
    }
    const criterionId = options.criterionId;
    const criterionStatus = options.status;
    const evidence = options.evidence;
    if (options.evidenceKind !== undefined && criterionStatus !== "passed") {
      throw new Error("--evidence-kind only applies to --status passed.");
    }
    // A 'passed' with no explicit kind defaults to the weak 'specified', which the
    // LEARN gate refuses. The kind is caller-asserted: the gate forces an explicit
    // probed/tested claim (or deferred-probe), making a hollow pass auditable — it
    // does not verify the probe actually happened.
    const evidenceKind = defaultEvidenceKind(options.evidenceKind, criterionStatus);
    return updateAndReportAlgorithmRun(options, deps, (run, runEnv) =>
      verifyAlgorithmCriterion(run, criterionId, criterionStatus, evidence, {
        provenance: { substrate: options.substrate }, evidenceKind, env: runEnv,
      }),
    );
  }

  if (action === "learn") {
    const text = requireText(options);
    return updateAndReportAlgorithmRun(options, deps, (run) => recordAlgorithmLearning(run, text, undefined, { substrate: options.substrate }));
  }

  if (action === "reflect") {
    // recordAlgorithmMetaReflection compacts the smarterRun and validates ≥1 signal.
    const smarterRun = {
      missedEarlyStep: options.missedEarlyStep,
      missedVerifyOrParallel: options.missedVerifyOrParallel,
      highestValueMove: options.highestValueMove,
    };
    return updateAndReportAlgorithmRun(options, deps, (run) =>
      recordAlgorithmMetaReflection(
        run,
        { smarterRun, satisfaction: options.satisfaction, withinBudget: options.withinBudget },
        undefined,
        { substrate: options.substrate },
      ),
    );
  }

  if (action === "reflections") {
    if (options.id !== undefined && options.digest) {
      throw new Error("reflections takes either --id (list one run) or --digest (rank across runs), not both.");
    }
    // Single-run listing: `--id` without `--digest`.
    if (options.id !== undefined) {
      const { run } = await readAlgorithmRunById(options.id, { homeDir: options.homeDir, somaHome: options.somaHome });
      if (run.metaReflection.length === 0) return `No meta-reflections for ${run.id}.`;
      return [
        `Meta-reflections for ${run.id}:`,
        ...run.metaReflection.map((r) => {
          const gates = `floor=${r.gatesFired.currentStateFloor} learn=${r.gatesFired.learnGateClean} complete=${r.gatesFired.completeness}`;
          const signals = [r.smarterRun.missedEarlyStep, r.smarterRun.missedVerifyOrParallel, r.smarterRun.highestValueMove]
            .filter((s): s is string => s !== undefined)
            .join("; ");
          return `- [${r.phase}] gates: ${gates} — ${signals}`;
        }),
      ].join("\n");
    }
    // Cross-run digest (default, or explicit `--digest`).
    const runs = await listAlgorithmRuns({ homeDir: options.homeDir, somaHome: options.somaHome });
    const collected: ReflectionForDigest[] = runs.flatMap(({ run }) =>
      run.metaReflection.map((reflection) => ({ runId: run.id, reflection })),
    );
    if (options.paiSource !== undefined) {
      const content = await readFile(options.paiSource, "utf8");
      collected.push(...parsePaiReflections(content));
    }
    return renderReflectionDigest(buildReflectionDigest(collected));
  }

  if (action === "batch") {
    const operations = options.operations;
    return updateAndReportAlgorithmRun(options, deps, (run, runEnv) => applyAlgorithmBatch(run, operations, undefined, { substrate: options.substrate }, runEnv), {
      registerCapabilities: true,
      batch: true,
    });
  }

  if (action === "sync-from-isa") {
    if (!options.isa) throw new Error("--isa is required.");
    if (!options.substrate) throw new Error("--substrate is required.");
    const { syncAlgorithmRunFromVsa, formatSyncResult } = await import("../flows/lifecycle/index");
    const result = await syncAlgorithmRunFromVsa({
      vsaPath: options.isa,
      substrate: options.substrate,
      homeDir: options.homeDir,
      somaHome: options.somaHome,
      promoteOnComplete: options.promoteOnComplete,
      lesson: options.lesson,
      appliesWhen: options.appliesWhen,
      evidence: options.evidence,
      principalAuthority: options.principalAuthority,
      env: sessionEnv(options.substrate),
    });
    return formatSyncResult(result);
  }

  if (action === "resume") {
    if (!options.untilPhase) throw new Error("--until-phase is required.");
    const untilPhase = options.untilPhase;
    return updateAndReportAlgorithmRun(options, deps, (run) =>
      advanceAlgorithmRunUntil(run, untilPhase, undefined, { substrate: options.substrate }),
      { registerCapabilities: true },
    );
  }

  return updateAndReportAlgorithmRun(options, deps, (run) => advanceAlgorithmRun(run, undefined, { substrate: options.substrate }), {
    registerCapabilities: true,
  });
}
