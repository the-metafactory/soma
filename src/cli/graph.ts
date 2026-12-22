/**
 * `soma graph` — the CLI verb layer over the GraphStore seam
 * (`docs/work-graph.md` §2.6, #498).
 *
 * Five verbs, exactly the spec's list:
 *
 * ```
 * soma graph frontier <root>   open, unassigned, unblocked — confirmed by direct fetch
 * soma graph node <id>         read one node — also the planSteps bridge's read path (§2.7)
 * soma graph claim <node>      assign, re-read, tie-break on race
 * soma graph add <root> …      create node (+ edges) — additive, structurally validated
 * soma graph close <node>      runs declared probes; refuses a hollow close
 * ```
 *
 * The rules live in {@link WorkGraph}; this module only gathers inputs, calls
 * it, and renders. A close included (#1462): {@link WorkGraph.close} runs the
 * declared probes and derives the evidence and attestation (DD-16 Amendment B).
 * What stays here is each flag, each file read, each word printed, and the
 * default effects a close runs with ({@link GraphCliDeps}).
 *
 * Evidence is derived from the two mechanisms the spec names — passed probes
 * (`probed`, §3.1) and a ratified proposal (`approved`, §3.2) — rather than
 * hand-written by the closing session, which would be the self-declared
 * verification the whole design exists to refuse. `--evidence` adds entries; it
 * cannot substitute for either.
 */

import { defaultSomaHome, selectMarkdownSections } from "../core/index";
import { statSync } from "node:fs";
import { resolve } from "node:path";

import packageJson from "../../package.json";
import { assertActiveCliRuntime } from "../substrates/index";
// Repo resolution and the bridge's node read live in the graph component,
// not here: a seam only `src/cli/` can import forces a library/MCP/daemon consumer
// to re-implement it, becoming the second reader §2.7 forbids. No re-export — the
// other importers use graph's public entry, so there is one path to each symbol.
import {
  withGraphCallCounts,
  type GraphCallUsage,
  buildBriefMissing,
  filingBriefMissing,
  declaredRepositories,
  foreignRepository,
  governingRepositories,
  normalizeKind,
  REPOSITORY_MISMATCH,
  declaresFullSuiteProbe,
  WorkGraph,
  WorkGraphError,
  UnreadableBlockersError,
  assertNodeOpen,
  closeDeadlineSec,
  renderCloseReceipt,
  scanCommentsForReceipt,
  spliceSection,
  DECISIONS_BEGIN,
  DECISIONS_END,
  RulingRefusal,
  formatRulingEntry,
  hasMetadataBlock,
  rulingStamp,
  spliceRuling,
  type CloseEffects,
  type CloseEvidence,
  type ClosePreview,
  type CloseRefusal,
  type CloseRequest,
  type CreatedNode,
  unavailableMembership,
  type GraphReadScope,
  assertGraphRead,
  permitsGraphRead,
  NODE_LIST_DEFAULT_LIMIT,
  NODE_LIST_MAX_LIMIT,
  NODE_LIST_STATES,
  type NodeListState,
  parseRepoRef,
  parseQualifiedNodeRef,
  formatQualifiedNodeRef,
  type GraphStore,
  type NodeRef,
  type NodeState,
  type Probe,
  type ProbeResult,
  type ProbeTree,
  type ReceiptScan,
  type WorkGraphEvidenceKind,
  checkSpawnBudget,
  spawnReport,
  type SpawnBudget,
  type SpawnCap,
  type FrontierRank,
  type SpawnExcess,
  type SpawnReport,
  GITHUB_DOTCOM,
  displayRepo,
  formatRepoRef,
  parseLocatedNodeId,
  type RepoRef,
  ProposalFileError,
  hasProposalMarker,
  proposalMarker,
  proposalNodeSpec,
  readProposalFile,
  type ProposalFile,
  describeDeclaredCommand,
  isBareBunTestProbe,
  loadProbeRegistry as defaultLoadProbeRegistry,
  listProbeRegistryEntries as defaultListProbeRegistryEntries,
  findStaleRegistryEntries,
  type ProbeRegistry,
  type ProbeRegistryEntries,
  type StaleRegistryFindings,
  runCommand,
  runProbes as defaultRunProbes,
  createGraphStore,
  localBlockerId,
  localNodeId,
  probeRegistryKey,
  resolveGraphRepo,
  resolveNodeTarget,
} from "../graph/index";
import { ISC_ID, VSA_FILE, bodyIscCitation, citedBody, iscCitationRefusal, kindNeedsIscCitation, type IscCitation } from "./graph-isc";

import { invocationCwd } from "../core/index";
import { SomaCliError } from "./errors";
import { readOption } from "./parse-utils";
import { GOAL_ID_PATTERN, readGoalStatus, warnServes, type ServesOptions } from "../goal-reference";

const SOMA_VERSION: string = packageJson.version;

const GRAPH_ACTIONS = ["maps", "list", "frontier", "node", "edit", "claim", "release", "abandon", "add", "link", "chart", "close", "audit", "decisions", "rule", "file-proposal"] as const;
type GraphAction = (typeof GRAPH_ACTIONS)[number];

const SCOPED_READ_ACTIONS = ["node", "frontier", "audit", "decisions"] as const;
function isScopedReadAction(action: string): action is (typeof SCOPED_READ_ACTIONS)[number] {
  return (SCOPED_READ_ACTIONS as readonly string[]).includes(action);
}
const MAX_MAP_ROOTS = 100;

const EVIDENCE_KINDS: readonly WorkGraphEvidenceKind[] = ["specified", "probed", "tested", "judged", "approved"];

const GRAPH_OUTPUT_OPTIONS = "[--json] [--calls]";

export const GRAPH_COMMAND_HELP: { usage: string; subcommands: Record<GraphAction, string> } = {
  usage: "Usage: soma graph <maps|list|frontier|node|edit|claim|release|abandon|add|link|chart|close|audit|decisions|rule|file-proposal> ...",
  subcommands: {
    maps: `Usage: soma graph maps --root <forge>:<host>/<path>#<iid>... --read-repo <forge>:<host>/<path>... [--read-namespace <gitlab>:<host>/<path>]... ${GRAPH_OUTPUT_OPTIONS}`,
    list: `Usage: soma graph list [--repo <forge>:<host>/<path>] [--root <id>] [--state open|closed|all] [--limit <n>] [--cursor <opaque>] [--read-repo <forge>:<host>/<path>]... [--read-namespace <gitlab>:<host>/<path>]... ${GRAPH_OUTPUT_OPTIONS} — one bounded page of nodes from one repository or one root's subtree; --state defaults to open, --limit to 50 and refuses above 100`,
    frontier: `Usage: soma graph frontier <root> [--repo <forge>:<host>/<path>] [--read-repo <forge>:<host>/<path>]... [--read-namespace <gitlab>:<host>/<path>]... ${GRAPH_OUTPUT_OPTIONS}`,
    node: `Usage: soma graph node <id> [--section <name,...>]... [--repo <forge>:<host>/<path>] [--read-repo <forge>:<host>/<path>]... [--read-namespace <gitlab>:<host>/<path>]... ${GRAPH_OUTPUT_OPTIONS}`,
    edit: `Usage: soma graph edit <id> [--title <text>] [--body-file <path>] | [--spawn-children-per-node <n>] [--spawn-open-nodes <n>] | [--spawn-budget none] [--repo <forge>:<host>/<path>] ${GRAPH_OUTPUT_OPTIONS} — the spawn flags set or change the caps on a map root (caps not named are kept); --spawn-budget none clears them`,
    claim: `Usage: soma graph claim <id> [--identity <login>] [--repo <forge>:<host>/<path>] ${GRAPH_OUTPUT_OPTIONS}`,
    release:
      `Usage: soma graph release <id> [--identity <login>] [--repo <forge>:<host>/<path>] ${GRAPH_OUTPUT_OPTIONS} — identity-bound self-release: abandon your own claim (only ever unassigns the acting identity)`,
    abandon:
      `Usage: soma graph abandon <id> --reason-file <path> [--identity <login>] [--repo <forge>:<host>/<path>] ${GRAPH_OUTPUT_OPTIONS} — close a node whose work was deliberately not done: closed as not planned, with an \`abandoned\` receipt carrying the reason; runs no probes, keeps dependents blocked, and only the acting identity that holds (or nobody holds) the node may do it`,
    add: `Usage: soma graph add <root> --title <text> --autonomy <auto|propose|approve> --checkpoint <id> [--kind <k>] [--label <name>]... [--body <text>|--body-file <path>] [--probe <json>]... [--blocked-by <ref>]... [--budget-tokens <n>] [--budget-invocations <n>] [--budget-minutes <n>] [--over-budget <reason>] [--isc <ISC-n>]... | [--isc-none <reason>] [--once <marker> [--dry-run]] [--repo <forge>:<host>/<path>] ${GRAPH_OUTPUT_OPTIONS} — a --kind build body needs the "## Deliverable" and "## Acceptance criteria" headings, and no body of any kind may carry [NEEDS CLARIFICATION]; otherwise nothing is filed (build-brief-not-ready). A --kind build node is refused (repository-mismatch) when a "Repository: <owner>/<name>" line under "## Touches", in its body or else its parent's, names another repository than the one it would be filed in. A task or build node in a repo whose default branch has a root VSA.md needs --isc naming each criterion it moves (a "- [ ] ISC-n:" line there) or --isc-none with the reason none fits; the body then opens with "Serves: ISC-n." or "ISC: none (<reason>)", and a body that already has such a line counts without either flag. Refuses when the parent already has its map root's declared children-per-node cap of children, or the map is at its declared open-node cap; --over-budget files anyway and records the reason under "## Over budget" in the body. With --once, nothing is filed when a node under the first --label, authored by you, ends with <marker>; otherwise <marker> becomes the body's last line. --dry-run only reports that node, found or not, with its parent or null, and writes nothing; when none is found it still applies the repository-mismatch refusal`,
    link: `Usage: soma graph link <id> [--blocked-by <ref>]... [--parent <id>] [--repo <forge>:<host>/<path>] ${GRAPH_OUTPUT_OPTIONS} — add blocking edges to an existing node, then (with --parent) attach an unattached one; a <ref> may name another repo on the same forge (owner/name#N), a parent may not`,
    chart: `Usage: soma graph chart --title <text> --autonomy <auto|propose|approve> --checkpoint <id> [--serves G<n>] [--home-project <group/project> (required on GitLab)] [--spawn-children-per-node <n>] [--spawn-open-nodes <n>] [--label <name>]... [--body <text>|--body-file <path>] [--once <marker> [--dry-run]] [--repo <forge>:<host>/<path>] ${GRAPH_OUTPUT_OPTIONS} — with --once, nothing is charted when a node under the first --label, authored by you, ends with <marker>, and that node is printed with "existing": true; otherwise <marker> becomes the body's last line. --dry-run only reports that node, found or not, and writes nothing`,
    close:
      `Usage: soma graph close <id> --resolution-file <path> [--gist <one line>] [--ci <checkRunId>@<headSha>] [--propose --body <text>|--body-file <path>] [--proposal-comment <id>] [--checkpoint <id>] [--evidence <json>]... [--identity <login>] [--dry-run [--run-probes]] [--repo <forge>:<host>/<path>] ${GRAPH_OUTPUT_OPTIONS} — a dry run lists command probes without running them; --run-probes runs them`,
    audit: `Usage: soma graph audit <root> [--scope build-brief-not-ready] [--repo <forge>:<host>/<path>] [--read-repo <forge>:<host>/<path>]... [--read-namespace <gitlab>:<host>/<path>]... ${GRAPH_OUTPUT_OPTIONS} [--verbose] — scoped audits omit unchecked findings; --verbose also lists the probe-registry entries open nodes use`,
    decisions: `Usage: soma graph decisions <root> [--write] [--repo <forge>:<host>/<path>] [--read-repo <forge>:<host>/<path>]... [--read-namespace <gitlab>:<host>/<path>]... ${GRAPH_OUTPUT_OPTIONS}`,
    rule: `Usage: soma graph rule <id> (--text <ruling>|--text-file <path>) [--repo <forge>:<host>/<path>] ${GRAPH_OUTPUT_OPTIONS} — append a dated ruling under the node body's ## Rulings section, before its typed block; append-only`,
    "file-proposal":
      `Usage: soma graph file-proposal <proposal_ref> ${GRAPH_OUTPUT_OPTIONS} — file the node a <soma-home>/proposals/<ref>.md proposal describes under its landing map; a second run returns the node already filed`,
  },
};

interface GraphSharedOptions {
  readScope?: GraphReadScope;
  repo?: string;
  json?: boolean;
  calls?: boolean;
}

export interface ParsedGraphFrontierArgs {
  command: "graph";
  action: "frontier";
  target: string;
  options: GraphSharedOptions;
}

export interface ParsedGraphNodeArgs {
  command: "graph";
  action: "node";
  target: string;
  options: GraphSharedOptions & { sections?: string[] };
}

export interface ParsedGraphEditArgs {
  command: "graph";
  action: "edit";
  target: string;
  options: GraphSharedOptions & { title?: string; bodyFile?: string; spawnBudget?: SpawnBudget | null };
}

export interface ParsedGraphClaimArgs {
  command: "graph";
  action: "claim";
  target: string;
  options: GraphSharedOptions & { identity?: string };
}

export interface ParsedGraphReleaseArgs {
  command: "graph";
  action: "release";
  target: string;
  options: GraphSharedOptions & { identity?: string };
}

export interface ParsedGraphAbandonArgs {
  command: "graph";
  action: "abandon";
  target: string;
  options: GraphSharedOptions & { identity?: string; reasonFile: string };
}

export interface ParsedGraphAddArgs {
  command: "graph";
  action: "add";
  target: string;
  options: GraphSharedOptions & {
    /** Untyped on purpose — {@link WorkGraph.createNode} is the one validation barrier (§2.1). */
    spec: Record<string, unknown>;
    blockedBy: string[];
    once?: OnceMarker;
    dryRun?: boolean;
    overBudget?: string;
    /** `--isc` / `--isc-none`: the VSA criterion the node moves, or why none fits. */
    isc?: IscCitation;
  };
}

interface OnceMarker { marker: string; label: string }
type OnceVerb = "add" | "chart";

export interface ParsedGraphLinkArgs {
  command: "graph";
  action: "link";
  target: string;
  options: GraphSharedOptions & { blockedBy: string[]; parent?: string };
}

export interface ParsedGraphChartArgs {
  command: "graph";
  action: "chart";
  options: GraphSharedOptions & { spec: Record<string, unknown>; once?: OnceMarker; dryRun?: boolean };
}

export interface ParsedGraphCloseArgs {
  command: "graph";
  action: "close";
  target: string;
  options: GraphSharedOptions & {
    propose?: boolean;
    body?: string;
    bodyFile?: string;
    /** Path to the resolution prose (#556). File-only: a resolution is a paragraph, not an argv string. */
    resolutionFile?: string;
    /** One line for the map's decision index, stored on the receipt. */
    gist?: string;
    proposalComment?: string;
    checkpointId?: string;
    ci?: { checkRunId: string; headSha: string };
    identity?: string;
    dryRun?: boolean;
    /** Only with `dryRun`: run the command probes too, for the full parity check (#1103). */
    runProbes?: boolean;
    evidence: CloseEvidence[];
  };
}

export interface ParsedGraphAuditArgs {
  command: "graph";
  action: "audit";
  target: string;
  options: GraphSharedOptions & { scope?: "build-brief-not-ready"; verbose?: boolean };
}

export interface ParsedGraphDecisionsArgs {
  command: "graph";
  action: "decisions";
  target: string;
  options: GraphSharedOptions & {
    /** Splice the rendered list into the map body between the decisions markers. */
    write?: boolean;
  };
}

export interface ParsedGraphRuleArgs {
  command: "graph";
  action: "rule";
  target: string;
  options: GraphSharedOptions & { text?: string; textFile?: string };
}

export interface ParsedGraphFileProposalArgs {
  command: "graph";
  action: "file-proposal";
  target: string;
  /** No `--repo`: the proposal's `landing` names the store. */
  options: Pick<GraphSharedOptions, "json" | "calls">;
}

export interface ParsedGraphMapsArgs {
  command: "graph";
  action: "maps";
  options: Pick<GraphSharedOptions, "json" | "calls"> & { roots: string[]; readScope: GraphReadScope };
}

export interface ParsedGraphListArgs {
  command: "graph";
  action: "list";
  /** No positional target: the repository, or the root's subtree, is the selection. */
  options: GraphSharedOptions & {
    state: NodeListState;
    limit: number;
    root?: string;
    cursor?: string;
  };
}

export type ParsedGraphArgs =
  | ParsedGraphMapsArgs
  | ParsedGraphListArgs
  | ParsedGraphFileProposalArgs
  | ParsedGraphFrontierArgs
  | ParsedGraphNodeArgs
  | ParsedGraphEditArgs
  | ParsedGraphClaimArgs
  | ParsedGraphReleaseArgs
  | ParsedGraphAbandonArgs
  | ParsedGraphAddArgs
  | ParsedGraphLinkArgs
  | ParsedGraphChartArgs
  | ParsedGraphCloseArgs
  | ParsedGraphAuditArgs
  | ParsedGraphDecisionsArgs
  | ParsedGraphRuleArgs;

// ---------------------------------------------------------------------------
// Parsing
// ---------------------------------------------------------------------------

function isGraphAction(value: string | undefined): value is GraphAction {
  return value !== undefined && (GRAPH_ACTIONS as readonly string[]).includes(value);
}

function readShared(options: GraphSharedOptions, args: string[], index: number, arg: string): number | undefined {
  switch (arg) {
    case "--repo":
      options.repo = readOption(args, index, arg);
      return index + 1;
    case "--calls":
      options.calls = true;
      return index;
    case "--json":
      options.json = true;
      return index;
    default:
      return undefined;
  }
}

const SPAWN_CAP_FLAGS: Readonly<Record<string, SpawnCap>> = { "--spawn-children-per-node": "childrenPerNode", "--spawn-open-nodes": "openNodes" };

function readSpawnCapFlag(args: string[], index: number, arg: string): SpawnBudget | undefined {
  const cap = Object.hasOwn(SPAWN_CAP_FLAGS, arg) ? SPAWN_CAP_FLAGS[arg] : undefined;
  return cap === undefined ? undefined : { [cap]: readPositiveInteger(args, index, arg) };
}

function readPositiveInteger(args: string[], index: number, arg: string): number {
  const raw = readOption(args, index, arg);
  if (!/^[1-9]\d*$/.test(raw)) {
    throw new Error(`${arg} must be a positive integer.`);
  }
  return Number(raw);
}

function parseJsonOption(raw: string, arg: string): unknown {
  try {
    return JSON.parse(raw) as unknown;
  } catch {
    throw new Error(`${arg} must be valid JSON.`);
  }
}

function parseEvidenceOption(raw: string): CloseEvidence {
  const value = parseJsonOption(raw, "--evidence");
  if (typeof value !== "object" || value === null || Array.isArray(value)) {
    throw new Error(`--evidence must be a JSON object: {"kind":"tested","summary":"…","pointer":"…"}`);
  }
  const record = value as Record<string, unknown>;
  const kind = record.kind;
  if (typeof kind !== "string" || !(EVIDENCE_KINDS as readonly string[]).includes(kind)) {
    throw new Error(`--evidence "kind" must be one of: ${EVIDENCE_KINDS.join(", ")}.`);
  }
  const summary = record.summary;
  if (typeof summary !== "string" || summary.trim().length === 0) {
    throw new Error(`--evidence "summary" must be a non-empty string.`);
  }
  const pointer = record.pointer;
  if (pointer !== undefined && typeof pointer !== "string") {
    throw new Error(`--evidence "pointer" must be a string when present.`);
  }
  return {
    kind: kind as WorkGraphEvidenceKind,
    summary,
    ...(pointer === undefined ? {} : { pointer }),
  };
}

function requireTarget(action: GraphAction, target: string | undefined): string {
  if (target === undefined || target.startsWith("--") || target.trim().length === 0) {
    throw new Error(GRAPH_COMMAND_HELP.subcommands[action]);
  }
  return target.trim();
}

const ONCE_MARKER_MAX = 300;
const onceNeedsLabel = (verb: OnceVerb): string => `soma graph ${verb} --once needs a --label: the first label scopes the marker lookup.`;
const dryRunNeedsOnce = (verb: OnceVerb): string => `soma graph ${verb} --dry-run needs --once: a dry run only reports the node already filed under that marker.`;

function readOnceMarker(value: string): string {
  const marker = value.trim();
  if (marker.length === 0 || marker.length > ONCE_MARKER_MAX || /[\r\n]/u.test(marker)) {
    throw new Error(`--once must be one line of 1-${ONCE_MARKER_MAX} characters.`);
  }
  return marker;
}

function parseAddArgs(target: string, rest: string[], chart = false): ParsedGraphAddArgs {
  const options: ParsedGraphAddArgs["options"] = { spec: {}, blockedBy: [] };
  const probes: unknown[] = [];
  const labels: string[] = [];
  const budget: Record<string, number> = {};
  let spawnBudget: SpawnBudget = {};
  let onceMarker: string | undefined;
  const iscIds: string[] = [];
  let iscNone: string | undefined;
  const verb: OnceVerb = chart ? "chart" : "add";

  for (let index = 0; index < rest.length; index += 1) {
    const arg = rest[index];
    const shared = readShared(options, rest, index, arg);
    if (shared !== undefined) {
      index = shared;
      continue;
    }

    const spawnCap = readSpawnCapFlag(rest, index, arg);
    if (spawnCap !== undefined) {
      if (!chart) throw new Error("spawnBudget belongs on the map root only; set it with soma graph chart or soma graph edit <root>.");
      spawnBudget = { ...spawnBudget, ...spawnCap };
      index += 1;
      continue;
    }

    switch (arg) {
      case "--serves": {
        if (!chart) throw new Error("serves belongs on the root only (D10); use soma graph chart --serves G<n>");
        const serves = readOption(rest, index, arg);
        if (!GOAL_ID_PATTERN.test(serves)) throw new Error("--serves must match G<n> (^G\\d+$)");
        options.spec.serves = serves;
        index += 1;
        break;
      }
      case "--title":
        options.spec.title = readOption(rest, index, arg);
        index += 1;
        break;
      case "--autonomy":
        options.spec.autonomy = readOption(rest, index, arg);
        index += 1;
        break;
      case "--kind":
        options.spec.kind = readOption(rest, index, arg);
        index += 1;
        break;
      case "--home-project":
        options.spec.storeData = { homeProject: readOption(rest, index, arg) };
        index += 1;
        break;
      case "--body":
        options.spec.body = readOption(rest, index, arg);
        index += 1;
        break;
      case "--body-file":
        options.spec.bodyFile = readOption(rest, index, arg);
        index += 1;
        break;
      case "--checkpoint":
        options.spec.checkpointId = readOption(rest, index, arg);
        index += 1;
        break;
      case "--probe":
        probes.push(parseJsonOption(readOption(rest, index, arg), arg));
        index += 1;
        break;
      case "--blocked-by":
        options.blockedBy.push(readOption(rest, index, arg));
        index += 1;
        break;
      case "--label":
        labels.push(readOption(rest, index, arg));
        index += 1;
        break;
      case "--once":
        onceMarker = readOnceMarker(readOption(rest, index, arg));
        index += 1;
        break;
      case "--dry-run":
        options.dryRun = true;
        break;
      case "--budget-tokens":
        budget.tokens = readPositiveInteger(rest, index, arg);
        index += 1;
        break;
      case "--budget-invocations":
        budget.agentInvocations = readPositiveInteger(rest, index, arg);
        index += 1;
        break;
      case "--budget-minutes":
        budget.wallClockMin = readPositiveInteger(rest, index, arg);
        index += 1;
        break;
      case "--isc": {
        if (chart) throw new Error("--isc belongs on soma graph add: a map root cites no criterion.");
        const id = readOption(rest, index, arg).trim();
        if (!ISC_ID.test(id)) throw new Error(`--isc must match ISC-<n> or ISC-<n>.<m>, got ${JSON.stringify(id)}.`);
        iscIds.push(id);
        index += 1;
        break;
      }
      case "--isc-none": {
        if (chart) throw new Error("--isc-none belongs on soma graph add: a map root cites no criterion.");
        const reason = readOption(rest, index, arg).replace(/\s+/gu, " ").trim();
        if (reason.length === 0) throw new Error("--isc-none needs a non-empty reason.");
        iscNone = reason;
        index += 1;
        break;
      }
      case "--over-budget": {
        if (chart) throw new Error("soma graph chart has no parent, so --over-budget does not apply.");
        const reason = readOption(rest, index, arg).trim();
        if (reason.length === 0) throw new Error("--over-budget needs a non-empty reason.");
        options.overBudget = reason;
        index += 1;
        break;
      }
      default:
        throw new Error(`Unknown option: ${arg}`);
    }
  }

  if (iscIds.length > 0 && iscNone !== undefined) throw new Error("Pass --isc or --isc-none, not both.");
  if (iscIds.length > 0) options.isc = { ids: [...new Set(iscIds)] };
  if (iscNone !== undefined) options.isc = { none: iscNone };
  if (probes.length > 0) options.spec.probes = probes;
  if (labels.length > 0) options.spec.labels = labels;
  if (Object.keys(budget).length > 0) options.spec.budget = budget;
  if (Object.keys(spawnBudget).length > 0) options.spec.spawnBudget = spawnBudget;
  // An add dry run without a label still checks the repository, so runAdd raises the label error after that check.
  const unlabelledAddDryRun = onceMarker !== undefined && labels.length === 0 && verb === "add" && options.dryRun === true;
  if (onceMarker !== undefined && !unlabelledAddDryRun) {
    const label = labels.at(0);
    if (label === undefined) throw new Error(onceNeedsLabel(verb));
    options.once = { marker: onceMarker, label };
  }
  if (options.dryRun === true && options.once === undefined && !unlabelledAddDryRun) throw new Error(dryRunNeedsOnce(verb));
  if (options.spec.title === undefined) {
    throw new Error("soma graph add is missing required option: --title.");
  }
  if (options.spec.autonomy === undefined) {
    throw new Error("soma graph add is missing required option: --autonomy.");
  }
  // Required at creation because no verb attaches one later: a node closes only
  // through its checkpoint's completion gate, so a checkpoint-less node is a
  // node that can never close — three of map #495's scaffold nodes shipped that
  // way and every one needed its node block hand-edited on the tracker, which is
  // exactly the raw write the verbs exist to prevent.
  if (options.spec.checkpointId === undefined) {
    throw new Error(
      "soma graph add is missing required option: --checkpoint. A node without one can never close, and no verb attaches one later.",
    );
  }

  return { command: "graph", action: "add", target, options };
}

function parseLinkArgs(target: string, rest: string[]): ParsedGraphLinkArgs {
  const options: ParsedGraphLinkArgs["options"] = { blockedBy: [] };
  for (let index = 0; index < rest.length; index += 1) {
    const arg = rest[index];
    const shared = readShared(options, rest, index, arg);
    if (shared !== undefined) {
      index = shared;
      continue;
    }
    if (arg === "--serves") {
      throw new Error("serves belongs on the root only (D10); use soma graph chart --serves G<n>");
    } else if (arg === "--parent") {
      options.parent = readOption(rest, index, arg);
    } else if (arg === "--blocked-by") {
      options.blockedBy.push(readOption(rest, index, arg));
    } else {
      throw new Error(`Unknown option: ${arg}`);
    }
    index += 1;
  }
  if (options.blockedBy.length === 0 && options.parent === undefined) throw new Error("soma graph link is missing required option: --blocked-by or --parent.");
  return { command: "graph", action: "link", target, options };
}

function parseChartArgs(rest: string[]): ParsedGraphChartArgs {
  const parsed = parseAddArgs("__chart__", rest, true);
  if (parsed.options.blockedBy.length > 0) throw new Error("soma graph chart does not support --blocked-by");
  const { blockedBy: _blockedBy, overBudget: _overBudget, ...options } = parsed.options;
  return { command: "graph", action: "chart", options };
}

function parseCloseArgs(target: string, rest: string[]): ParsedGraphCloseArgs {
  const options: ParsedGraphCloseArgs["options"] = { evidence: [] };

  for (let index = 0; index < rest.length; index += 1) {
    const arg = rest[index];
    const shared = readShared(options, rest, index, arg);
    if (shared !== undefined) {
      index = shared;
      continue;
    }

    switch (arg) {
      case "--propose":
        options.propose = true;
        break;
      case "--body":
        options.body = readOption(rest, index, arg);
        index += 1;
        break;
      case "--body-file":
        options.bodyFile = readOption(rest, index, arg);
        index += 1;
        break;
      case "--resolution-file":
        options.resolutionFile = readOption(rest, index, arg);
        index += 1;
        break;
      case "--gist": {
        const gist = readOption(rest, index, arg).trim();
        if (gist.length === 0 || gist.includes("\n")) {
          throw new Error("--gist must be one non-empty line — it is the map index's entry, not the resolution.");
        }
        options.gist = gist;
        index += 1;
        break;
      }
      case "--proposal-comment":
        options.proposalComment = readOption(rest, index, arg);
        index += 1;
        break;
      case "--checkpoint":
        options.checkpointId = readOption(rest, index, arg);
        index += 1;
        break;
      case "--ci": {
        const value = readOption(rest, index, arg);
        const at = value.lastIndexOf("@");
        if (at <= 0 || at === value.length - 1) {
          throw new Error("--ci must be <checkRunId>@<headSha>");
        }
        options.ci = { checkRunId: value.slice(0, at), headSha: value.slice(at + 1) };
        index += 1;
        break;
      }
      case "--identity":
        options.identity = readOption(rest, index, arg);
        index += 1;
        break;
      case "--evidence":
        options.evidence.push(parseEvidenceOption(readOption(rest, index, arg)));
        index += 1;
        break;
      case "--dry-run":
        options.dryRun = true;
        break;
      case "--run-probes":
        options.runProbes = true;
        break;
      default:
        throw new Error(`Unknown option: ${arg}`);
    }
  }

  if (options.propose === true && options.body === undefined && options.bodyFile === undefined) {
    throw new Error("soma graph close --propose needs --body or --body-file.");
  }
  // `--propose` posts a public comment and returns before the dry-run branch is
  // ever reached, so the two together would write exactly what `--dry-run`
  // promises not to. Refuse the combination rather than silently honouring one.
  if (options.propose === true && options.dryRun === true) {
    throw new Error(
      "soma graph close --propose cannot be combined with --dry-run: proposing posts a comment, which is a write.",
    );
  }
  // Refused rather than ignored, the way `--propose --dry-run` is: a close always
  // runs every probe, so the flag would do nothing there, and a caller who typed
  // it believed otherwise.
  if (options.runProbes === true && options.dryRun !== true) {
    throw new Error(
      "soma graph close --run-probes needs --dry-run: a close always runs its probes; the flag makes a dry run run them too.",
    );
  }
  // Refused rather than silently preferring one: `--propose`'s body already *is*
  // the resolution (#556), so passing both asks for the same prose twice and the
  // author cannot tell which copy the close will use.
  if (options.propose === true && options.resolutionFile !== undefined) {
    throw new Error(
      "soma graph close --propose cannot be combined with --resolution-file: the proposal body is the resolution.",
    );
  }

  return { command: "graph", action: "close", target, options };
}

function parseRuleArgs(target: string, rest: string[]): ParsedGraphRuleArgs {
  const options: ParsedGraphRuleArgs["options"] = {};
  for (let index = 0; index < rest.length; index += 1) {
    const arg = rest[index];
    const shared = readShared(options, rest, index, arg);
    if (shared !== undefined) {
      index = shared;
      continue;
    }
    if (arg === "--text") options.text = readOption(rest, index, arg);
    else if (arg === "--text-file") options.textFile = readOption(rest, index, arg);
    else throw new Error(`Unknown option: ${arg}`);
    index += 1;
  }
  if ((options.text === undefined) === (options.textFile === undefined)) {
    throw new Error(`soma graph rule needs exactly one of --text or --text-file.\n${GRAPH_COMMAND_HELP.subcommands.rule}`);
  }
  return { command: "graph", action: "rule", target, options };
}

function readScopeOption(options: GraphSharedOptions, args: string[], index: number): boolean {
  const arg = args[index];
  if (arg !== "--read-repo" && arg !== "--read-namespace") return false;
  const repo = parseRepoRef(readOption(args, index, arg));
  if (arg === "--read-namespace" && repo.forge !== "gitlab") throw new Error("Read namespaces require GitLab refs");
  const scope = options.readScope ?? { repositories: [], namespaces: [] };
  options.readScope = arg === "--read-repo" ? { ...scope, repositories: [...scope.repositories, repo] } : { ...scope, namespaces: [...(scope.namespaces ?? []), repo] };
  return true;
}

function parseMapsArgs(args: string[]): ParsedGraphMapsArgs {
  const options: GraphSharedOptions = {};
  const roots: string[] = [];
  for (let index = 0; index < args.length; index += 1) {
    if (readScopeOption(options, args, index)) { index += 1; continue; }
    if (args[index] === "--root") {
      roots.push(formatQualifiedNodeRef(parseQualifiedNodeRef(readOption(args, index, "--root"))));
      index += 1;
    } else if (args[index] === "--json") options.json = true;
    else if (args[index] === "--calls") options.calls = true;
    else throw new Error(`Unknown option: ${args[index]}`);
  }
  if (roots.length === 0 || roots.length > MAX_MAP_ROOTS || options.readScope === undefined) throw new Error(GRAPH_COMMAND_HELP.subcommands.maps);
  return { command: "graph", action: "maps", options: { roots: [...new Set(roots)], readScope: options.readScope, json: options.json, ...(options.calls === undefined ? {} : { calls: options.calls }) } };
}

function parseListArgs(args: string[]): ParsedGraphListArgs {
  const options: ParsedGraphListArgs["options"] = { state: "open", limit: NODE_LIST_DEFAULT_LIMIT };
  for (let index = 0; index < args.length; index += 1) {
    if (readScopeOption(options, args, index)) { index += 1; continue; }
    const arg = args[index];
    const shared = readShared(options, args, index, arg);
    if (shared !== undefined) { index = shared; continue; }
    switch (arg) {
      case "--root":
        options.root = readOption(args, index, arg);
        index += 1;
        break;
      case "--state": {
        const state = readOption(args, index, arg);
        if (!(NODE_LIST_STATES as readonly string[]).includes(state)) {
          throw new Error(`--state must be one of ${NODE_LIST_STATES.join(", ")}, not ${JSON.stringify(state)}.`);
        }
        options.state = state as NodeListState;
        index += 1;
        break;
      }
      case "--limit": {
        const limit = readPositiveInteger(args, index, arg);
        // Refused, not clamped: a caller that asked for 500 rows and silently got
        // 100 would believe it had read everything it asked for.
        if (limit > NODE_LIST_MAX_LIMIT) throw new Error(`--limit must be ${NODE_LIST_MAX_LIMIT} or fewer; a page nobody can hold is not a page.`);
        options.limit = limit;
        index += 1;
        break;
      }
      case "--cursor": {
        const cursor = readOption(args, index, arg);
        if (cursor.trim().length === 0) throw new Error("--cursor must not be empty; pass the previous page's next verbatim.");
        options.cursor = cursor;
        index += 1;
        break;
      }
      default:
        throw new Error(`Unknown option: ${arg}`);
    }
  }
  return { command: "graph", action: "list", options };
}

export function parseGraphArgs(args: string[]): ParsedGraphArgs {
  const [command, action, target, ...rest] = args;

  if (command !== "graph" || !isGraphAction(action)) {
    throw new Error(GRAPH_COMMAND_HELP.usage);
  }

  if (action === "maps") return parseMapsArgs(args.slice(2));
  if (action === "list") return parseListArgs(args.slice(2));
  if (action === "chart") return parseChartArgs([target, ...rest]);

  const resolvedTarget = requireTarget(action, target);

  if (action === "add") return parseAddArgs(resolvedTarget, rest);
  if (action === "link") return parseLinkArgs(resolvedTarget, rest);
  if (action === "close") return parseCloseArgs(resolvedTarget, rest);
  if (action === "rule") return parseRuleArgs(resolvedTarget, rest);
  if (action === "file-proposal") {
    const unknown = rest.find((arg) => arg !== "--json" && arg !== "--calls");
    if (unknown !== undefined) throw new Error(`Unknown option: ${unknown}`);
    return { command, action, target: resolvedTarget, options: { ...(rest.includes("--json") ? { json: true } : {}), ...(rest.includes("--calls") ? { calls: true } : {}) } };
  }

  const options: GraphSharedOptions & { identity?: string; reasonFile?: string; title?: string; bodyFile?: string; spawnBudget?: SpawnBudget | null; write?: boolean; sections?: string[]; scope?: "build-brief-not-ready"; verbose?: boolean } = {};
  for (let index = 0; index < rest.length; index += 1) {
    const arg = rest[index];
    if (isScopedReadAction(action) && readScopeOption(options, rest, index)) { index += 1; continue; }
    const shared = readShared(options, rest, index, arg);
    if (shared !== undefined) {
      index = shared;
      continue;
    }
    if (action === "edit" && (arg === "--title" || arg === "--body-file")) {
      const value = readOption(rest, index, arg);
      if (!value.trim()) throw new Error(`${arg} must not be empty.`);
      if (arg === "--title") options.title = value;
      else options.bodyFile = value;
      index += 1;
      continue;
    }
    const spawnCap = action === "edit" ? readSpawnCapFlag(rest, index, arg) : undefined;
    if (spawnCap !== undefined) {
      if (options.spawnBudget === null) throw new Error("--spawn-budget none cannot be combined with a spawn cap.");
      options.spawnBudget = { ...options.spawnBudget, ...spawnCap };
      index += 1;
      continue;
    }
    if (action === "edit" && arg === "--spawn-budget") {
      if (readOption(rest, index, arg) !== "none") throw new Error("--spawn-budget takes only none; set caps with --spawn-children-per-node and --spawn-open-nodes.");
      if (options.spawnBudget !== undefined && options.spawnBudget !== null) throw new Error("--spawn-budget none cannot be combined with a spawn cap.");
      options.spawnBudget = null;
      index += 1;
      continue;
    }
    if (arg === "--section" && action === "node") {
      const names = readOption(rest, index, arg).split(",").map((name) => name.trim());
      if (names.some((name) => !name)) throw new Error("--section needs non-empty section names.");
      options.sections = [...new Set([...(options.sections ?? []), ...names])];
      index += 1;
      continue;
    }
    if (arg === "--reason-file" && action === "abandon") {
      const value = readOption(rest, index, arg);
      if (!value.trim()) throw new Error("--reason-file must not be empty.");
      options.reasonFile = value;
      index += 1;
      continue;
    }
    if (arg === "--identity" && (action === "claim" || action === "release" || action === "abandon")) {
      options.identity = readOption(rest, index, arg);
      index += 1;
      continue;
    }
    if (arg === "--write" && action === "decisions") {
      options.write = true;
      continue;
    }
    if (arg === "--verbose" && action === "audit") {
      options.verbose = true;
      continue;
    }
    if (arg === "--scope" && action === "audit") {
      const scope = readOption(rest, index, arg);
      if (scope !== "build-brief-not-ready") throw new Error(`Unknown audit scope: ${scope}. Expected build-brief-not-ready.`);
      options.scope = scope;
      index += 1;
      continue;
    }
    throw new Error(`Unknown option: ${arg}`);
  }

  if (action === "edit" && options.title === undefined && options.bodyFile === undefined && options.spawnBudget === undefined) throw new Error(GRAPH_COMMAND_HELP.subcommands.edit);
  if (action === "edit" && options.spawnBudget !== undefined && (options.title !== undefined || options.bodyFile !== undefined)) {
    throw new Error("soma graph edit changes the spawn budget or the content, not both in one call.");
  }
  if (action === "claim") return { command, action, target: resolvedTarget, options };
  if (action === "release") return { command, action, target: resolvedTarget, options };
  if (action === "abandon") {
    if (options.reasonFile === undefined) throw new Error(GRAPH_COMMAND_HELP.subcommands.abandon);
    return { command, action, target: resolvedTarget, options: { ...options, reasonFile: options.reasonFile } };
  }
  if (action === "decisions") {
    if (options.write && options.readScope) throw new Error("Scoped graph reads cannot write decisions");
    return { command, action, target: resolvedTarget, options };
  }
  return { command, action, target: resolvedTarget, options };
}

// ---------------------------------------------------------------------------
// Dependencies
// ---------------------------------------------------------------------------

/** `somaHome` is where `file-proposal` reads `proposals/` (and serves checks read goals); unset means `SOMA_HOME`, otherwise `~/.soma`. */
export interface GraphCliDeps extends Pick<ServesOptions, "goalStatus" | "warn" | "somaHome"> {
  /** The store for a resolved ref (#535 D1) — the ref's forge decides the backend. */
  createStore: (repo: RepoRef, readScope?: GraphReadScope) => GraphStore;
  /** `explicit` is `--repo` as typed; see {@link resolveGraphRepo} for the order. */
  resolveRepo: (explicit?: string) => Promise<RepoRef>;
  /**
   * The registry is loaded per close and handed to the runner rather than read
   * inside it: one place decides which repo's declarations apply, and the
   * refusal messages can name the document the adopter has to edit.
   *
   * Takes the repo and **nothing else**. There is deliberately no caller-supplied
   * path: the registry's location is the one thing the closing session may not
   * choose, or it authorises itself by pointing at a file it just wrote. An
   * adopter whose soma home is not `~/.soma` configures that for the environment,
   * never per invocation.
   */
  loadProbeRegistry: (repo: RepoRef) => Promise<ProbeRegistry>;
  /** Every repo's commands, for `audit`'s stale-entry report (node #1107). Read-only: nothing authorises through it. */
  listProbeRegistryEntries: () => Promise<ProbeRegistryEntries>;
  directoryExists: (path: string) => boolean;
  /** `listCommands` is set on a dry run without `--run-probes` (#1103); see `ProbeRunnerOptions.listCommands`. */
  runProbes: (
    probes: readonly Probe[],
    registry: ProbeRegistry,
    cwd: string,
    options?: { listCommands?: boolean },
  ) => Promise<ProbeResult[]>;
  /**
   * The directory the probes run in, resolved **once** per close and passed
   * everywhere it is needed — the runner, the registry match, and the receipt.
   *
   * The default is the *invocation* cwd, not the process's ({@link invocationCwd}).
   * #579 read `process.cwd()` here and called a `cd`-ing launcher an unfixable
   * limit — "nothing here can stop the next one that does" — and #662 was that
   * next one: arc regenerates its shim with a `cd` into the install tree, so
   * every arc install silently reintroduced #579 no matter what a hand-edited
   * launcher did. The premise was wrong rather than the reasoning. A shim that
   * `cd`s exports where it came from first, and soma already read that value on
   * another path (#315); reading it here is the difference between detecting a
   * substituted tree in the receipt and never substituting one.
   *
   * What stays true: a launcher that `cd`s *without* exporting the caller's
   * directory still moves this, and nothing here can tell. That case is still
   * detection-only — the value is read once and recorded, so the substituted
   * tree shows up in the receipt as a directory and a HEAD that are not the ones
   * under review. Refusing a probe tree that does not contain the work is the
   * prevention, and it needs to know which commit a node claims — #579 named it
   * and left it out of scope.
   */
  probeCwd: () => string;
  /**
   * Describe the tree the probes ran in: resolved directory, HEAD, dirty state.
   *
   * This is the anchor for probe evidence, and it clears "externally checkable"
   * only partly: HEAD may be unpushed, and a dirty tree means the sha does not
   * fully describe what was tested. Both are *recorded* rather than refused —
   * #579 decided that explicitly, since making a dirty tree unclosable changes
   * what closes an `auto` node, which is a decision, not a default.
   */
  describeProbeTree: (cwd: string) => Promise<ProbeTree>;
  readTextFile: (path: string) => Promise<string>;
  /** The receipt's `closedWith` stamp — version, source, best-effort commit. Injected so tests stay hermetic. */
  describeTool: (fromDevTree: boolean, runtimeHash?: string) => Promise<string>;
  now: () => Date;
  /** Fail before any close write unless this module is in the active, valid CLI artifact. */
  assertInstalledRuntime: () => Promise<string | undefined>;
  /** True when the running CLI is the dev tree rather than the installed binary (§1 clause 5). */
  fromDevTree: boolean;
}

/**
 * HEAD and dirt in **one** spawn. `--porcelain=v2 --branch` reports
 * `# branch.oid <sha>` alongside the working-tree entries, so the receipt gets
 * both facts for the cost of one — #530 established the cost model here is
 * per-spawn (~600ms), and a separate `rev-parse` plus `status` would double a
 * per-close tax to learn two halves of one thing.
 */
export function parseProbeTreeStatus(dir: string, stdout: string): ProbeTree {
  let head: string | undefined;
  let dirty = false;
  for (const line of stdout.split("\n")) {
    if (line.startsWith("# branch.oid ")) {
      const oid = line.slice("# branch.oid ".length).trim();
      // `(initial)` on a repo with no commit yet — a tree with no HEAD to name.
      if (oid.length > 0 && oid !== "(initial)") head = oid;
      continue;
    }
    if (line.startsWith("#")) continue;
    // Anything else is a changed, staged, unmerged, or untracked path.
    if (line.trim().length > 0) dirty = true;
  }
  return { dir, ...(head === undefined ? {} : { head }), dirty };
}

/**
 * `Promise.all` with a ceiling, preserving input order.
 *
 * Keeps a tracker-sized list from becoming a machine-sized process count.
 */
async function mapBounded<T, R>(items: readonly T[], limit: number, run: (item: T) => Promise<R>): Promise<R[]> {
  const results: R[] = new Array<R>(items.length);
  let next = 0;
  const worker = async (): Promise<void> => {
    for (let index = next++; index < items.length; index = next++) {
      results[index] = await run(items[index]);
    }
  };
  await Promise.all(Array.from({ length: Math.min(limit, items.length) }, worker));
  return results;
}

/** One line for a probe a dry run listed instead of running (#1103): what would run, where, and for how long at most. */
function describeListedProbe(probe: Probe, dir: string): string {
  if (probe.type !== "command") return `would run: ${probe.type}`;
  return `would run: \`${probe.run}\` in ${dir}, bound ${probe.timeoutSec}s`;
}

/**
 * Config a *target repository* must not get to choose while we read it.
 *
 * This status call runs in a directory a **node body** can name, via a probe's
 * `cwd`/`repo`, and it runs before the registry has refused anything. `git
 * status` honours `core.fsmonitor`, which is a program path in the target
 * repo's own `.git/config` — so without that override, tracker content picks a
 * local repository and the pre-flight read executes its hook on a probe the gate
 * was about to refuse. Command-line `-c` beats repo config.
 *
 * `core.fsmonitor` is the reachable vector; `core.pager` is belt-and-braces, and
 * named as such: `--porcelain` output is not paged, so the pager is not a hole
 * here today — it is simply the other knob in `git status`'s reach that names a
 * program, and pinning it costs nothing.
 */
const GIT_READ_ONLY_CONFIG = ["-c", "core.fsmonitor=false", "-c", "core.pager=cat"] as const;

/** Exported so the overrides above are a checked property, not a comment. */
export function probeTreeStatusArgv(dir: string): string[] {
  return ["git", ...GIT_READ_ONLY_CONFIG, "-C", dir, "status", "--porcelain=v2", "--branch"];
}

async function defaultDescribeProbeTree(dir: string): Promise<ProbeTree> {
  // Not a git tree, no git on PATH, directory gone — all the same answer, and a
  // throw is one of them: `Bun.spawn` raises rather than exiting non-zero when
  // the binary is missing, and an unreadable tree must not abort a close that
  // has not run its probes yet. The directory is still the honest answer to
  // "where did this go", and the absent `dirty` says the rest.
  try {
    const status = await runCommand({ argv: probeTreeStatusArgv(dir), timeoutSec: 30 });
    if (status.exitCode !== 0) return { dir };
    return parseProbeTreeStatus(dir, status.stdout);
  } catch {
    return { dir };
  }
}

function defaultDeps(): GraphCliDeps {
  return {
    goalStatus: readGoalStatus,
    warn: (message) => { console.warn(message); },
    createStore: createGraphStore,
    resolveRepo: async (explicit) => await resolveGraphRepo(explicit),
    loadProbeRegistry: async (repo) => await defaultLoadProbeRegistry({ repo: probeRegistryKey(repo) }),
    runProbes: async (probes, registry, cwd, options) => await defaultRunProbes(probes, { registry, cwd, ...options }),
    listProbeRegistryEntries: async () => await defaultListProbeRegistryEntries(),
    directoryExists: (path) => statSync(path, { throwIfNoEntry: false })?.isDirectory() === true,
    probeCwd: () => invocationCwd(),
    describeProbeTree: defaultDescribeProbeTree,
    readTextFile: async (path) => await Bun.file(path).text(),
    describeTool: defaultDescribeTool,
    now: () => new Date(),
    assertInstalledRuntime: defaultAssertInstalledRuntime,
    fromDevTree: !import.meta.url.includes("/runtime/cli/current/") && !import.meta.url.includes("/runtime/artifacts/"),
  };
}

async function defaultAssertInstalledRuntime(): Promise<string> {
  const somaHome = defaultSomaHome();
  try { return await assertActiveCliRuntime(somaHome, import.meta.url); }
  catch (error) {
    throw new SomaCliError(`soma graph close requires the active installed CLI runtime: ${error instanceof Error ? error.message : String(error)}. Run soma install <substrate> --apply or soma runtime rollback --target cli.`, 1);
  }
}

/**
 * The `closedWith` stamp: version, source tree, and the tool tree's commit when
 * it is a git checkout. Best-effort on the commit — an installed copy may not be
 * a repository, and a receipt with `soma 0.x (installed)` still dates the
 * enforcement it ran under, which is the point (#495 review: "merged" and
 * "enforced" are different dates, and before this stamp the only way to tell
 * which rules produced a receipt was to grep the installed tree).
 */
async function defaultDescribeTool(fromDevTree: boolean, runtimeHash?: string): Promise<string> {
  const source = fromDevTree ? "dev tree" : "installed";
  if (!fromDevTree && runtimeHash) return `soma ${SOMA_VERSION} @ sha256:${runtimeHash.slice(0, 12)} (${source})`;
  // src/cli/graph.ts → the tree root is two directories up.
  const toolRoot = resolve(new URL(".", import.meta.url).pathname, "..", "..");
  try {
    const head = await runCommand({
      argv: ["git", "-C", toolRoot, "rev-parse", "--short", "HEAD"],
      timeoutSec: 10,
    });
    const sha = head.stdout.trim();
    if (head.exitCode === 0 && /^[0-9a-f]{4,40}$/.test(sha)) {
      return `soma ${SOMA_VERSION} @ ${sha} (${source})`;
    }
  } catch {
    // Not a git tree, or git absent — the version and source still stamp.
  }
  return `soma ${SOMA_VERSION} (${source})`;
}

// ---------------------------------------------------------------------------
// Rendering
// ---------------------------------------------------------------------------

function describeProbes(probes: readonly Probe[] | undefined): string[] {
  if (probes === undefined || probes.length === 0) return ["probes: none declared"];
  return ["probes:", ...probes.map((probe) => `  - ${JSON.stringify(probe)}`)];
}

function renderNodeState(state: NodeState): string {
  const node = state.node;
  return [
    `node: ${state.ref.id}`,
    `title: ${node.title}`,
    `status: ${state.status}`,
    `autonomy: ${node.autonomy}`,
    `kind: ${node.kind ?? "—"}`,
    `checkpoint: ${node.checkpointId ?? "—"}`,
    ...(node.serves === undefined ? [] : [`serves: ${node.serves}`]),
    ...(node.spawnBudget === undefined ? [] : [`spawn budget: ${JSON.stringify(node.spawnBudget)}`]),
    ...(typeof state.storeFields?.home === "string" ? [`home: ${state.storeFields.home}`] : []),
    `author: ${state.author.length > 0 ? state.author : "—"}`,
    `assignees: ${state.assignees.length > 0 ? state.assignees.join(", ") : "—"}`,
    `parent: ${state.parent?.id ?? "—"}`,
    `blocked by: ${
      state.blockedBy.length > 0
        ? state.blockedBy.map((blocker) => `${blocker.id} (${blocker.status})`).join(", ")
        : "—"
    }`,
    `typed: ${state.typed}${state.typed ? "" : " (no readable node block — reported fail-safe as approve with no probes)"}`,
    ...(state.parseError === undefined ? [] : [`parse error: ${state.parseError}`]),
    ...describeProbes(node.probes),
    ...(state.url === undefined ? [] : [`url: ${state.url}`]),
    // The body is the node — a walker reads the question before resolving it,
    // and a verb that withheld it made `gh issue view` step one of every
    // session, which is the reach-past-the-verbs the doctrine forbids.
    ...(state.body === undefined || state.body.length === 0 ? [] : ["", state.body]),
  ].join("\n");
}

function nodeSummary(state: NodeState): string {
  const node = state.node;
  const tags = [node.autonomy, node.kind ?? "no kind", state.typed ? "typed" : "untyped"].join(", ");
  return `- ${state.ref.id} ${node.title} [${tags}]`;
}

// ---------------------------------------------------------------------------
// Verbs
// ---------------------------------------------------------------------------

function renderUnavailableMembership(edges: ReturnType<typeof unavailableMembership>): string[] {
  return edges.map((edge) => `Unavailable membership: ${edge.source.id} -> ${edge.target.id}`);
}

function skippedSection(notWritable: NodeState[]): string[] {
  if (notWritable.length === 0) return [];
  return ["", "Skipped: this store cannot write these (another repo):", ...notWritable.map(nodeSummary)];
}

function frontierFooter(confirmed: NodeState[], notWritable: NodeState[]): string {
  if (notWritable.length === 0) return `${confirmed.length} node(s) open, unassigned, and unblocked.`;
  return `${confirmed.length} writable node(s) open, unassigned, and unblocked (${notWritable.length} skipped).`;
}

function withRank(rank: FrontierRank | undefined): { rank?: FrontierRank } {
  return rank === undefined ? {} : { rank: { unblocks: rank.unblocks, depth: rank.depth } };
}

function rankReason(rank: FrontierRank | undefined): string {
  return rank === undefined ? "" : ` — unblocks ${rank.unblocks} · depth ${rank.depth}`;
}

/** The one root read a scoped verb makes: the root's own omitted children plus those of the nodes already read. */
async function readRootOmissions(
  scoped: boolean,
  graph: WorkGraph,
  root: NodeRef,
  subtree: NodeState[],
): Promise<{ rootState?: NodeState; unavailable: ReturnType<typeof unavailableMembership> }> {
  if (!scoped) return { unavailable: unavailableMembership(subtree) };
  const rootState = await graph.readNode(root);
  return { rootState, unavailable: unavailableMembership([rootState, ...subtree]) };
}

async function runFrontier(parsed: ParsedGraphFrontierArgs, graph: WorkGraph, repo: string): Promise<string> {
  const { frontier: confirmed, notWritable, ranks, unavailableMembership: omitted = [] } = await graph.frontierReport({ id: parsed.target });
  const { rootState, unavailable: rootOmissions } = await readRootOmissions(parsed.options.readScope !== undefined, graph, { id: parsed.target }, []);
  const unavailable = [...rootOmissions, ...omitted];
  if (parsed.options.json === true) {
    const ranked = confirmed.map((state) => ({ ...state, ...withRank(ranks.get(state.ref.id)) }));
    return JSON.stringify({ repo, root: parsed.target, frontier: ranked, notWritable, ...(rootState === undefined ? {} : { unavailableChildren: rootState.unavailableChildren, unavailableMembership: unavailable }) }, null, 2);
  }

  return [
    `Work graph frontier — root ${parsed.target} (${repo})`,
    "",
    ...(confirmed.length > 0 ? confirmed.map((state) => `${nodeSummary(state)}${rankReason(ranks.get(state.ref.id))}`) : ["- none"]),
    ...skippedSection(notWritable),
    ...renderUnavailableMembership(unavailable),
    "",
    frontierFooter(confirmed, notWritable),
    "Advisory (§2.4): the frontier can read short when membership edges are missing or the tracker index lags.",
  ].join("\n");
}

async function runNode(parsed: ParsedGraphNodeArgs, graph: WorkGraph, repo: string): Promise<string> {
  const state = await graph.readNode({ id: parsed.target });
  if (parsed.options.sections) {
    const selected = selectMarkdownSections(state.body ?? "", parsed.options.sections);
    if (selected.missing.length) throw new SomaCliError(`Missing section(s): ${selected.missing.join(", ")}`, 1);
    if (parsed.options.json) return JSON.stringify({ repo, ref: state.ref, sections: selected.sections }, null, 2);
    return selected.sections.map((section) => section.markdown).join("\n\n");
  }
  if (parsed.options.json === true) {
    // An untyped node cannot close through the gate, so no deadline applies to it.
    const deadline = state.typed ? { closeDeadlineSec: closeDeadlineSec(state.node.probes ?? []) } : {};
    return JSON.stringify({ repo, ...state, ...deadline }, null, 2);
  }
  return [`Work graph node ${parsed.target} (${repo})`, "", renderNodeState(state)].join("\n");
}

async function runClaim(
  parsed: ParsedGraphClaimArgs,
  graph: WorkGraph,
  store: GraphStore,
  repo: string,
): Promise<string> {
  const identity = parsed.options.identity ?? (await store.actingIdentity());
  const result = await graph.claim({ id: parsed.target }, identity);

  if (parsed.options.json === true) {
    const rendered = JSON.stringify({ repo, node: parsed.target, ...result }, null, 2);
    if (!result.held) throw new SomaCliError(rendered, 1);
    return rendered;
  }

  if (!result.held) {
    throw new SomaCliError(
      [
        `Node ${parsed.target} is held by ${result.holder ?? "another session"} — code-point tie-break (§2.4).`,
        `${identity} withdrew its assignment; assignees now: ${result.assignees.join(", ") || "—"}`,
      ].join("\n"),
      1,
    );
  }

  return [
    `Claimed node ${parsed.target} as ${identity} (${repo}).`,
    `assignees: ${result.assignees.join(", ")}`,
  ].join("\n");
}

async function runRelease(
  parsed: ParsedGraphReleaseArgs,
  graph: WorkGraph,
  store: GraphStore,
  repo: string,
): Promise<string> {
  const identity = parsed.options.identity ?? (await store.actingIdentity());
  const result = await graph.release({ id: parsed.target }, identity);

  if (parsed.options.json === true) {
    return JSON.stringify({ repo, node: parsed.target, ...result }, null, 2);
  }

  if (!result.released) {
    return [
      `Node ${parsed.target} is not claimed by ${identity} — nothing to release.`,
      `assignees: ${result.assignees.join(", ") || "—"}`,
    ].join("\n");
  }

  return [
    `Released node ${parsed.target} as ${identity} (${repo}).`,
    `assignees: ${result.assignees.join(", ") || "—"}`,
  ].join("\n");
}

async function runAbandon(
  parsed: ParsedGraphAbandonArgs,
  graph: WorkGraph,
  store: GraphStore,
  repo: string,
  deps: GraphCliDeps,
): Promise<string> {
  const runtimeHash = await deps.assertInstalledRuntime();
  let reason: string;
  try {
    reason = (await deps.readTextFile(resolve(parsed.options.reasonFile))).trim();
  } catch (error) {
    throw new SomaCliError(`soma graph abandon --reason-file ${parsed.options.reasonFile} could not be read: ${errorMessage(error)}. Nothing was closed.`, 1);
  }
  if (reason.length === 0) {
    throw new SomaCliError(`soma graph abandon --reason-file ${parsed.options.reasonFile} is empty — the reason is the receipt. Nothing was closed.`, 1);
  }
  const acting = await store.actingIdentity();
  const identity = parsed.options.identity ?? acting;
  try {
    await graph.abandon({ id: parsed.target }, reason, identity, acting, {
      closedBy: acting,
      closedWith: await deps.describeTool(deps.fromDevTree, runtimeHash),
      at: deps.now().toISOString(),
      gist: reason.split("\n")[0].trim().slice(0, 200),
    });
  } catch (error) {
    if (!(error instanceof WorkGraphError)) throw error;
    throw new SomaCliError(`soma graph abandon refused: ${error.message}. Nothing was closed.`, 1);
  }
  if (parsed.options.json === true) {
    return JSON.stringify({ repo, node: parsed.target, abandoned: true, closedBy: acting }, null, 2);
  }
  return [`Abandoned node ${parsed.target} (${repo}) as ${acting}: closed as not planned.`, "", "Receipt posted to the tracker; dependents stay blocked."].join("\n");
}

async function resolveBody(
  deps: GraphCliDeps,
  body: string | undefined,
  bodyFile: string | undefined,
): Promise<string | undefined> {
  if (bodyFile !== undefined) return await deps.readTextFile(bodyFile);
  return body;
}

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

/**
 * A node id as a shell word for a printed command: a GitLab epic id (`csoc&5`)
 * would background the pasted command, and `#` is a glob operator under zsh's
 * extendedglob, so anything beyond plain path characters is single-quoted.
 */
function shellWord(id: string): string {
  return /^[A-Za-z0-9_./-]+$/u.test(id) ? id : `'${id.replaceAll("'", `'\\''`)}'`;
}

function edgeLabel(node: string, blocker: string): string {
  return `${node} blocked by ${blocker}`;
}

/** Render WorkGraph's pre-write refusal with the verbs' existing text and JSON shape. */
function unreadableBlockersRefusal(error: UnreadableBlockersError, verb: string, json: boolean): SomaCliError {
  const { unreadable } = error;
  if (json) return new SomaCliError(JSON.stringify({ refused: true, written: [], unreadable }, null, 2), 1);
  return new SomaCliError([`soma graph ${verb} refused: ${error.message}`, ...unreadable.map((entry) => `- ${entry.id}: ${entry.reason}`)].join("\n"), 1);
}

/**
 * Create the node, wire its blocking edges, and only then attach it to the
 * parent (#740, through {@link WorkGraph.createNode}): a frontier walk reaches
 * a node only through its parent, so it is never reachable and unblocked. An
 * edge that fails leaves the node unattached, off every frontier.
 */
async function runAdd(
  parsed: ParsedGraphAddArgs,
  graph: WorkGraph,
  store: GraphStore,
  repo: RepoRef,
  deps: GraphCliDeps,
): Promise<string> {
  const { bodyFile, ...rest } = parsed.options.spec;
  const readGiven = () => resolveBody(deps, typeof rest.body === "string" ? rest.body : undefined, typeof bodyFile === "string" ? bodyFile : undefined);
  if (parsed.options.dryRun === true) {
    const checkRepository = async () => {
      // Only a build node is checked; no other kind's dry run reads the body.
      if (normalizeKind(rest.kind) !== "build") return;
      await refuseForeignRepository(graph, repo, parsed.target, rest.kind, await readGiven());
    };
    if (parsed.options.once !== undefined) {
      return await reportOnceNode(store, repo, parsed.options.once, parsed.options.json === true, "add", checkRepository);
    }
    await checkRepository();
    throw new SomaCliError(onceNeedsLabel("add"), 1);
  }
  const given = await readGiven();
  const blockedBy = parsed.options.blockedBy;
  const { once } = parsed.options;
  const json = parsed.options.json === true;
  if (once !== undefined) {
    const found = await findOnceNode(store, once, json, "add");
    if (found !== undefined) return finishOnceNode(graph, repo, found, parsed.target, blockedBy, once.marker, json);
  }
  refuseUnreadyBrief(rest.kind, given);
  await refuseForeignRepository(graph, repo, parsed.target, rest.kind, given);
  const cited = await enforceIscCitation(store, repo, rest.kind, parsed.options.isc, given);
  const overBudget = await enforceSpawnBudget(graph, parsed.target, parsed.options.overBudget, json);
  const reasoned = overBudget === undefined ? cited : withOverBudgetSection(cited, overBudget);
  const body = once === undefined ? reasoned : withOnceMarker(reasoned, once.marker);
  // Again on the body as filed: --once, --isc-none and --over-budget write their text into it.
  refuseUnreadyBrief(rest.kind, body);
  const onceResult = { ...(once === undefined ? {} : { existing: false }), ...(overBudget === undefined ? {} : { overBudget }) };

  const isGitLabEpic = repo.forge === "gitlab" && parseLocatedNodeId(parsed.target)?.sigil === "&";
  const storeData = repo.forge !== "gitlab" ? rest.storeData : { ...(rest.storeData !== undefined && typeof rest.storeData === "object" ? rest.storeData as Record<string, unknown> : {}), ...(isGitLabEpic ? {} : { scopeProject: repo.path }) };
  const created = await graph.createNode(
    {
      ...rest,
      ...(storeData === undefined ? {} : { storeData }),
      ...(body === undefined ? {} : { body }),
      parent: { id: parsed.target },
    },
    blockedBy.map((id) => ({ id })),
  );

  const rehomed = created.rehomedFrom === undefined ? {} : { rehomedFrom: created.rehomedFrom.id, rehomedTo: created.rehomedTo?.id };
  const base = { repo: displayRepo(repo), node: created.id, parent: parsed.target, ...rehomed };
  const parentShown = created.rehomedTo?.id ?? parsed.target;
  const { edges } = created;
  if (!created.attached) {
    if (json) {
      const attachError = created.attachError === undefined ? {} : { attachError: created.attachError };
      throw new SomaCliError(JSON.stringify({ ...base, ...edges, attached: false, ...attachError, ...onceResult }, null, 2), 1);
    }
    throw new SomaCliError(partialAddReport(parentShown, repo, created), 1);
  }

  if (json) {
    return JSON.stringify({ ...base, blockedBy, ...onceResult }, null, 2);
  }

  return [
    `Created node ${created.id} under ${parentShown} (${displayRepo(repo)}).`,
    ...(created.rehomedFrom === undefined ? [] : [`Re-homed from Task ${created.rehomedFrom.id}: GitLab Tasks require an Issue parent; linked with relates_to.`]),
    ...(edges.written.length > 0 ? ["", "Blocking edges:", ...edges.written.map((id) => `- ${edgeLabel(created.id, id)}`)] : []),
  ].join("\n");
}

function refuseUnreadyBrief(kind: unknown, body: string | undefined): void {
  const unready = filingBriefMissing(kind, body);
  if (unready.length > 0) throw new SomaCliError(`soma graph add refused: build-brief-not-ready — ${unready.join(", ")}`, 1);
}

/**
 * Refuse a build node bound for a repository other than the one its brief, or
 * failing that its parent's, declares: a walker builds a node in the repository
 * its issue is filed in.
 */
async function refuseForeignRepository(graph: WorkGraph, repo: RepoRef, target: string, kind: unknown, body: string | undefined): Promise<void> {
  if (normalizeKind(kind) !== "build") return;
  const own = declaredRepositories(body);
  const located = repo.forge === "gitlab" ? parseLocatedNodeId(target) : undefined;
  const epic = located?.sigil === "&";
  let parent: NodeState | undefined;
  if (own.length === 0 || epic) {
    try {
      parent = await graph.readNode({ id: target }, { includeCurrentCloseReceipt: false });
    } catch (error) {
      throw new SomaCliError(`soma graph add refused: cannot read parent ${target}, so the node's repository cannot be checked and nothing is filed: ${errorMessage(error)}`, 1);
    }
  }
  // A child of a GitLab epic lands in the epic's home project, not in the epic's group.
  const filedIn = epic ? parent?.storeFields?.home : located?.path ?? repo.path;
  if (typeof filedIn !== "string") return; // An epic with no home project: createNode refuses it.
  const declared = governingRepositories(own, parent?.body);
  const foreign = foreignRepository(declared, filedIn);
  if (foreign === undefined) return;
  const source = own.length > 0 ? "the brief" : `parent ${target}`;
  const wanted = displayRepo({ ...repo, path: foreign });
  throw new SomaCliError(
    `soma graph add refused: ${REPOSITORY_MISMATCH} — ${source} declares Repository: ${wanted}, but this node would be filed in ${displayRepo({ ...repo, path: filedIn })}, so nothing is filed. File it with --repo ${wanted}, under a parent in that repository.`,
    1,
  );
}

/**
 * Refuse a task or build node that cites no criterion of the repo's `VSA.md`,
 * or cites one it does not declare (D1, 2026-11-17); otherwise return the body
 * with the citation as its first paragraph. A VSA.md read that fails for any
 * reason but "not found" refuses: filing an uncited node ranger will not claim
 * is the outcome this check exists to prevent. A store that cannot read repo
 * files enforces nothing.
 */
async function enforceIscCitation(
  store: GraphStore,
  repo: RepoRef,
  kind: unknown,
  citation: IscCitation | undefined,
  body: string | undefined,
): Promise<string | undefined> {
  if (citation === undefined && !kindNeedsIscCitation(kind)) return body;
  let vsa: string | undefined;
  if (store.readDefaultBranchFile !== undefined) {
    try {
      vsa = await store.readDefaultBranchFile(repo.path, VSA_FILE);
    } catch (error) {
      throw new SomaCliError(`soma graph add refused: could not read ${VSA_FILE} from ${displayRepo(repo)}, so the node's criterion cannot be checked and nothing is filed: ${errorMessage(error)}`, 1);
    }
  }
  const inBody = bodyIscCitation(body);
  const where = displayRepo(repo);
  const refusal = iscCitationRefusal({ kind, citation: citation ?? inBody, vsa, where })
    ?? (citation === undefined || inBody === undefined ? undefined : iscCitationRefusal({ kind, citation: inBody, vsa, where }));
  if (refusal !== undefined) throw new SomaCliError(`soma graph add refused: ${refusal}`, 1);
  return citedBody(citation, body);
}

/** Why an add went over budget: the caps it exceeded, or why the budget could not be checked. */
type OverBudget = { reason: string; exceeded: SpawnExcess[] } | { reason: string; budgetUnreadable: string };

function describeExcess(excess: SpawnExcess, tense: "refusal" | "record"): string {
  const children = excess.cap === "childrenPerNode";
  const refusal = tense === "refusal";
  const subject = `${children ? "node" : "map"} ${excess.node} ${refusal ? "has" : "had"} ${excess.count} ${children ? "children" : "open nodes"}`;
  const cap = refusal ? `at ${children ? "the" : "its"} cap of` : "cap";
  return `${subject}${children && refusal ? " (open and closed)" : ""}, ${cap} ${excess.limit}${children ? " per node" : ""}`;
}

/**
 * Refuse an add over the spawn budget, or one whose budget cannot be checked,
 * unless it carries a reason. Returns the reason with the caps it exceeds or
 * why the budget could not be checked, or undefined when nothing is exceeded.
 */
async function enforceSpawnBudget(graph: WorkGraph, target: string, reason: string | undefined, json: boolean): Promise<OverBudget | undefined> {
  let check: Awaited<ReturnType<typeof checkSpawnBudget>>;
  try {
    check = await checkSpawnBudget(graph, { id: target });
  } catch (error) {
    const unread = `cannot read the spawn budget above ${target}: ${errorMessage(error)}`;
    if (reason !== undefined) return { reason, budgetUnreadable: unread };
    throw new SomaCliError(`soma graph add refused: ${unread}, so nothing is filed.`, 1);
  }
  if (check.budgetError !== undefined) {
    const unread = `map root ${check.root} has a typed block that does not parse, so its spawn budget is unknown: ${check.budgetError}`;
    if (reason !== undefined) return { reason, budgetUnreadable: unread };
    if (json) throw new SomaCliError(JSON.stringify({ refused: true, written: [], budgetError: { root: check.root, error: check.budgetError } }, null, 2), 1);
    throw new SomaCliError(`soma graph add refused: ${unread}. Repair the root's typed block, or pass --over-budget "<reason>" to file it anyway; the reason is recorded on the node.`, 1);
  }
  if (check.exceeded.length === 0) return undefined;
  if (reason !== undefined) return { reason, exceeded: check.exceeded };
  if (json) throw new SomaCliError(JSON.stringify({ refused: true, written: [], overBudget: check.exceeded }, null, 2), 1);
  throw new SomaCliError([
    "soma graph add refused: over the spawn budget, so nothing is filed.",
    ...check.exceeded.map((excess) => `- ${describeExcess(excess, "refusal")}`),
    `File it under another node, close or abandon open ones, or pass --over-budget "<reason>" to file it anyway; the reason is recorded on the node.`,
  ].join("\n"), 1);
}

function withOverBudgetSection(body: string | undefined, overBudget: OverBudget): string {
  const detail = "exceeded" in overBudget
    ? `Exceeded: ${overBudget.exceeded.map((excess) => describeExcess(excess, "record")).join("; ")}.`
    : `Budget not checked: ${overBudget.budgetUnreadable}.`;
  const section = ["## Over budget", "", overBudget.reason, "", detail].join("\n");
  return body === undefined || body.trim().length === 0 ? section : `${body.trimEnd()}\n\n${section}`;
}

async function finishOnceNode(graph: WorkGraph, repo: RepoRef, found: string, target: string, blockedBy: readonly string[], marker: string, json: boolean): Promise<string> {
  const node = { id: found };
  const { written, already, failed, state } = await graph.linkBlockers(node, blockedBy.map((id) => ({ id })));
  let parent = state.parent?.id ?? null;
  let attachError: string | undefined;
  if (parent === null && failed.length === 0) {
    try {
      await graph.attach(node, { id: target });
      parent = target;
    } catch (error) {
      attachError = errorMessage(error);
    }
  }
  const complete = failed.length === 0 && parent !== null;
  if (json) {
    const result = JSON.stringify({
      repo: displayRepo(repo),
      node: found,
      parent,
      blockedBy: [...written, ...already],
      existing: true,
      ...(complete ? {} : { attached: parent !== null, failed, ...(attachError === undefined ? {} : { attachError }) }),
    }, null, 2);
    if (!complete) throw new SomaCliError(result, 1);
    return result;
  }
  const where = parent === null ? "has no parent" : `sits under ${parent}`;
  const lines = [
    `Node ${found} already carries ${marker} and ${where} (${displayRepo(repo)}); nothing new filed.`,
    ...written.map((id) => `- blocked by ${id}: written`),
    ...failed.map((edge) => `- blocked by ${edge.id}: FAILED — ${edge.reason}`),
    ...(attachError === undefined ? [] : [`- under ${target}: FAILED — ${attachError}`]),
  ];
  if (!complete) throw new SomaCliError(lines.join("\n"), 1);
  return lines.join("\n");
}

async function reportOnceNode(store: GraphStore, repo: RepoRef, once: OnceMarker, json: boolean, verb: OnceVerb, beforeNotFound?: () => Promise<void>): Promise<string> {
  const found = await findOnceNode(store, once, json, verb);
  if (found === undefined) {
    await beforeNotFound?.();
    return json ? JSON.stringify({ found: false }, null, 2) : `No node under ${once.label} by you carries ${once.marker} (${displayRepo(repo)}); nothing filed.`;
  }
  let parent: string | null;
  try {
    parent = (await store.readNode({ id: found }, { includeCurrentCloseReceipt: false })).parent?.id ?? null;
  } catch (error) {
    throw new SomaCliError(`soma graph ${verb} --dry-run: node ${found} carries ${once.marker} but cannot be read: ${errorMessage(error)}`, 1);
  }
  if (json) return JSON.stringify({ found: true, repo: displayRepo(repo), node: found, parent }, null, 2);
  const where = parent === null ? "has no parent" : `sits under ${parent}`;
  return `Node ${found} carries ${once.marker} and ${where} (${displayRepo(repo)}); nothing filed.`;
}

function lastLine(body: string): string {
  return body.trimEnd().split(/\r?\n/u).at(-1)?.trim() ?? "";
}

function withOnceMarker(body: string | undefined, marker: string): string {
  if (body === undefined || body.trim().length === 0) return marker;
  return lastLine(body) === marker ? body : `${body.trimEnd()}\n\n${marker}`;
}

async function findOnceNode(store: GraphStore, { label, marker }: OnceMarker, json: boolean, verb: OnceVerb): Promise<string | undefined> {
  let hits: string[];
  try {
    if (store.listNodesByLabel === undefined) throw new Error("this store cannot list nodes by label");
    const identity = (await store.actingIdentity()).trim();
    if (identity.length === 0) throw new Error("the acting identity is unknown");
    const nodes = await store.listNodesByLabel(label, identity);
    hits = [...new Set(nodes
      .filter((node) => node.author.toLowerCase() === identity.toLowerCase() && lastLine(node.body) === marker)
      .map((node) => node.id))];
  } catch (error) {
    throw new SomaCliError(`soma graph ${verb} --once refused: cannot check label ${label} for ${marker}, so nothing is filed: ${errorMessage(error)}`, 1);
  }
  if (hits.length > 1) {
    if (json) throw new SomaCliError(JSON.stringify({ error: "once-ambiguous", marker, nodes: hits }), 1);
    throw new SomaCliError(`nodes ${hits.map((id) => `#${id}`).join(", ")} all carry ${marker}; nothing more is filed`, 1);
  }
  return hits[0];
}

/**
 * What a partly wired `add` says (#740): what failed (an edge, or the attach
 * after every edge landed), what landed, that the node is unattached, and the
 * one command that finishes the job. `audit` cannot see an unattached node, so
 * this message is the only pointer to it.
 */
function partialAddReport(parent: string, repo: RepoRef, created: CreatedNode): string {
  const { written, failed } = created.edges;
  const blockers = failed.map((edge) => `--blocked-by ${shellWord(edge.id)} `).join("");
  return [
    failed.length > 0
      ? `Created node ${created.id}, but ${failed.length} of ${failed.length + written.length} blocking edge(s) failed:`
      : `Created node ${created.id} and wrote its blocking edges, but attaching it to ${parent} failed: ${created.attachError ?? "unknown error"}`,
    ...failed.map((edge) => `- blocked by ${edge.id}: ${edge.reason}`),
    written.length > 0 ? `Edges written: ${written.map((id) => edgeLabel(created.id, id)).join("; ")}` : "No blocking edges were written.",
    `Node ${created.id} was not attached to ${parent}, so it is unattached: on no frontier, and invisible to audit.`,
    `Finish wiring: soma graph link ${shellWord(created.id)} ${blockers}--parent ${shellWord(parent)} --repo ${formatRepoRef(repo)}`,
  ].join("\n");
}

type ParentStatus = "attached" | "already" | "not attached" | "failed";

const PARENT_STATUS_TEXT: Record<ParentStatus, string> = { attached: "attached", already: "already there", "not attached": "NOT attached — an edge failed", failed: "attach FAILED" };

/**
 * Add blocking edges to a node that already exists (#750, #703) — the way to
 * wire a dependency discovered later — and, with `--parent`, attach it: the
 * repair for a partly wired `add` (#740). Edges go through
 * {@link WorkGraph.linkBlockers}, so the cycle check runs; an edge the node
 * already has is skipped, so a re-run is safe. The parent is attached last,
 * and only when every edge landed, for the same reason `add` orders it so. A
 * failed attach is reported with the edges that landed, never thrown past them.
 */
async function runLink(parsed: ParsedGraphLinkArgs, graph: WorkGraph, repo: RepoRef): Promise<string> {
  const blocked = { id: parsed.target };
  const { written, already, failed, state } = await graph.linkBlockers(blocked, parsed.options.blockedBy.map((id) => ({ id })));
  const parent = parsed.options.parent;
  // With an edge failed the attach does not run, but a node already under `parent` is not "not attached".
  let parentStatus: ParentStatus = parent !== undefined && state.parent?.id === parent ? "already" : "not attached";
  let attachError: string | undefined;
  if (parent !== undefined && failed.length === 0 && parentStatus !== "already") {
    try {
      parentStatus = (await graph.attach(blocked, { id: parent })).status;
    } catch (error) {
      parentStatus = "failed";
      attachError = errorMessage(error);
    }
  }
  const parentResult = parent === undefined ? {} : { parent, parentStatus, ...(attachError === undefined ? {} : { attachError }) };
  const incomplete = failed.length > 0 || parentStatus === "failed";

  if (parsed.options.json === true) {
    const result = JSON.stringify({ repo: displayRepo(repo), node: parsed.target, written, already, failed, ...parentResult }, null, 2);
    if (incomplete) throw new SomaCliError(result, 1);
    return result;
  }
  const lines = [
    `Node ${parsed.target} (${displayRepo(repo)}):`,
    ...written.map((id) => `- blocked by ${id}: written`),
    ...already.map((id) => `- blocked by ${id}: already there`),
    ...failed.map((edge) => `- blocked by ${edge.id}: FAILED — ${edge.reason}`),
    ...(parent === undefined ? [] : [`- under ${parent}: ${PARENT_STATUS_TEXT[parentStatus]}${attachError === undefined ? "" : ` — ${attachError}`}`]),
  ];
  if (incomplete) throw new SomaCliError(lines.join("\n"), 1);
  return lines.join("\n");
}

async function runChart(parsed: ParsedGraphChartArgs, graph: WorkGraph, store: GraphStore, repo: RepoRef, deps: GraphCliDeps): Promise<string> {
  const { once } = parsed.options;
  const json = parsed.options.json === true;
  if (parsed.options.dryRun === true && once !== undefined) return await reportOnceNode(store, repo, once, json, "chart");
  const { bodyFile, ...rest } = parsed.options.spec;
  const given = await resolveBody(deps, typeof rest.body === "string" ? rest.body : undefined, typeof bodyFile === "string" ? bodyFile : undefined);
  if (once !== undefined) {
    const found = await findOnceNode(store, once, json, "chart");
    if (found !== undefined) {
      if (json) return JSON.stringify({ repo: displayRepo(repo), node: found, existing: true }, null, 2);
      return `Root ${found} already carries ${once.marker} (${displayRepo(repo)}); nothing new charted.`;
    }
  }
  const body = once === undefined ? given : withOnceMarker(given, once.marker);
  const storeData = repo.forge !== "gitlab" || rest.storeData === undefined || typeof rest.storeData !== "object" ? rest.storeData : { ...(rest.storeData as Record<string, unknown>), scopeProject: repo.path };
  if (typeof rest.serves === "string") warnServes(rest.serves, deps);
  const created = await graph.createNode({ ...rest, ...(storeData === undefined ? {} : { storeData }), ...(body === undefined ? {} : { body }) });
  if (json) return JSON.stringify({ repo: displayRepo(repo), node: created.id, ...(once === undefined ? {} : { existing: false }) }, null, 2);
  return `Created typed graph root ${created.id} (${displayRepo(repo)}).`;
}

/**
 * `close --propose`: post the proposal comment a human may ratify, and stop.
 *
 * Not part of {@link WorkGraph.close}, because it closes nothing. It is an
 * additive write (§1 clause 2) with no probe, evidence, receipt or verdict, so a
 * close request carrying it would be a request whose outcome is none of the
 * three. What it shares with a close is two preconditions, and both are the
 * core's: the node is open, and it has a checkpoint.
 */
async function runPropose(parsed: ParsedGraphCloseArgs, graph: WorkGraph, repo: string, deps: GraphCliDeps): Promise<string> {
  await deps.assertInstalledRuntime();
  const ref: NodeRef = { id: parsed.target };
  const state = await graph.readNode(ref);
  // A proposal on a closed node is one nobody can act on (#600).
  try {
    assertNodeOpen(state);
  } catch (error) {
    if (!(error instanceof WorkGraphError)) throw error;
    throw closedNodeRefusal(error);
  }

  const body = await resolveBody(deps, parsed.options.body, parsed.options.bodyFile);
  if (body === undefined || body.trim().length === 0) {
    throw new SomaCliError("soma graph close --propose needs a non-empty --body or --body-file.", 1);
  }
  // Posting is a write, and phase one must not publish a proposal that phase
  // two will refuse: a node with no attached checkpoint cannot close at all,
  // and no verb attaches one afterwards, so the 👍 it collects would be
  // permanently unusable. Check what is checkable now — the probes have not
  // run yet, so this is the checkpoint and nothing more.
  if (state.node.checkpointId === undefined || state.node.checkpointId.length === 0) {
    throw new SomaCliError(
      [
        `Node ${ref.id} has no attached checkpoint, so it cannot close — proposing would publish a comment nobody can act on.`,
        `Attach one to the node block first; there is no verb that adds it after creation.`,
      ].join("\n"),
      1,
    );
  }
  const comment = await graph.postComment(ref, body);
  return [
    `Posted proposal comment ${comment.id} on node ${ref.id} (${repo}).`,
    comment.url === undefined ? undefined : `url: ${comment.url}`,
    "",
    "The receipt is a 👍 on THIS comment from the graph root's author (§3.2). Once it is there:",
    `  soma graph close ${ref.id} --proposal-comment ${comment.id}`,
  ]
    .filter((line) => line !== undefined)
    .join("\n");
}

/** The core owns the rule; this adds the hint a CLI user needs. */
function closedNodeRefusal(error: WorkGraphError): SomaCliError {
  return new SomaCliError(
    [
      `Close refused: ${error.message}.`,
      "",
      "If the tracker closed it itself — a merged PR with a closing keyword before its number — it carries no receipt; `soma graph audit` names those.",
      "",
      "Nothing was written, and no probe ran.",
    ].join("\n"),
    1,
  );
}

/** The wording of every close refusal. The rules and their order live in `src/graph/work-graph-close.ts`. */
function closeRefusal(refusal: CloseRefusal, parsed: ParsedGraphCloseArgs): Error {
  const { target, options } = parsed;
  const resolutionFile = options.resolutionFile ?? "";
  switch (refusal.reason) {
    case "node-closed":
      return closedNodeRefusal(refusal.error);
    case "reserved-evidence":
      return new SomaCliError(
        [
          `--evidence cannot carry ${refusal.reserved.map((kind) => `\`${kind}\``).join(" or ")} on a ${refusal.autonomy}-class node.`,
          `Those kinds are what closes it, so the runtime derives them — ${
            refusal.autonomy === "auto"
              ? "from probes that ran and passed (§3.1)"
              : "from a ratified proposal comment (§3.2)"
          } — and a hand-written one would be exactly the self-declared verification the gate exists to refuse.`,
          `Refused: ${refusal.supplied.map((entry) => `${entry.kind} — ${entry.summary}`).join("; ")}`,
          `Use --evidence for informational kinds (${EVIDENCE_KINDS.filter((kind) => !refusal.reserved.includes(kind)).join(", ")}).`,
        ].join("\n"),
        1,
      );
    // Named rather than raised raw: the flag is required on every close, so a
    // mistyped path is the most common way this verb will fail, and `ENOENT`
    // with a stack is a worse answer than the path that was not there.
    case "resolution-unreadable":
      return new SomaCliError(
        `soma graph close --resolution-file ${resolutionFile} could not be read: ${errorMessage(refusal.cause)}`,
        1,
      );
    case "resolution-empty":
      return new SomaCliError(
        `soma graph close --resolution-file ${resolutionFile} is empty — a resolution is prose, and a blank one satisfies nothing.`,
        1,
      );
    case "receipt-too-large":
      return new SomaCliError(
        [
          `Close refused: node ${target} would produce a receipt too large for the tracker.`,
          "",
          `Worst case ~${refusal.estimatedChars.toLocaleString("en-US")} characters against a budget of ${refusal.budget.toLocaleString("en-US")} (the tracker's hard cap is ${refusal.limit.toLocaleString("en-US")}).`,
          `That is ${refusal.probeCount} declared probe(s) at their failing-case size, plus ${refusal.resolutionChars.toLocaleString("en-US")} characters of resolution prose.`,
          "",
          "Split the node, or shorten the resolution. Nothing was written, and no probe ran.",
        ].join("\n"),
        1,
      );
    case "resolution-missing":
      return new SomaCliError(
        [
          `Close refused: node ${target} has no resolution.`,
          "",
          "Every close carries prose — the human-readable half, above the receipt in one comment (#556).",
          `  soma graph close ${target} --resolution-file <path>`,
          "",
          "Exempt only when a proposal already carries it: a close naming --proposal-comment reuses that body.",
          "",
          "Nothing was written, and no probe ran.",
        ].join("\n"),
        1,
      );
    case "probes-blocked":
      return blockedProbesRefusal(refusal);
    case "vetoed":
      return new SomaCliError(
        [
          `Node ${target} was refused: ${refusal.by} left a 👎 on proposal comment ${refusal.proposalCommentId}.`,
          `Nothing here can stop you closing anyway — this is a reminder, not a gate.`,
        ].join("\n"),
        1,
      );
    case "not-closable":
      return refusal.error;
  }
}

/**
 * Two sections, not one list: they have different fixes, and the trailer is the
 * fix. Telling an adopter to edit their registry over a path that escaped the
 * tree would send them to widen a gate that was never the one refusing (#582).
 */
function blockedProbesRefusal({ probeCount, unauthorised, escaped }: Extract<CloseRefusal, { reason: "probes-blocked" }>): SomaCliError {
  const sections: string[] = [];
  if (unauthorised.length > 0) {
    sections.push(
      `${unauthorised.length} of ${probeCount} declared probe(s) are not authorised on this machine.`,
      "",
      ...unauthorised,
      "",
      "The registry is yours to edit — soma has no verb that widens it (§4: loosening is identity-bound).",
    );
  }
  if (escaped.length > 0) {
    if (sections.length > 0) sections.push("");
    sections.push(
      `${escaped.length} of ${probeCount} declared probe(s) name a path outside the probe tree.`,
      "",
      ...escaped,
      "",
      "Make the path tree-relative on the node. There is no declaration that widens this one: an ungated probe reads the tree being closed, and nothing else.",
    );
  }
  return new SomaCliError(["Close refused.", "", ...sections, "", "Nothing was written."].join("\n"), 1);
}

function renderClosePreview(preview: ClosePreview, target: string, repo: string): string {
  const { verdict, listed, unauthorised, receipt } = preview;
  const accepted = listed.length === 0 ? "would be ACCEPTED" : `would be ACCEPTED pending ${listed.length} command probe(s)`;
  return [
    `Dry run for node ${target} (${repo}) — nothing written.`,
    `close ${verdict.accepted ? accepted : `would be REFUSED — ${verdict.message}`}`,
    ...(unauthorised > 0
      ? ["", `Probe registry: ${unauthorised} of ${receipt.probeResults.length} probe(s) refused (${preview.registryPath}).`]
      : []),
    ...(listed.length > 0
      ? [
          "",
          `Not run (${listed.length} command probe(s); --run-probes runs them):`,
          ...listed.map(({ probe, dir }) => `- ${describeListedProbe(probe, dir)}`),
        ]
      : []),
    "",
    renderCloseReceipt(receipt),
  ].join("\n");
}

function closeRequest({ options }: ParsedGraphCloseArgs, deps: GraphCliDeps): CloseRequest {
  const { resolutionFile } = options;
  return {
    evidence: options.evidence,
    ...(resolutionFile === undefined ? {} : { readResolution: async () => await deps.readTextFile(resolutionFile) }),
    ...(options.proposalComment === undefined ? {} : { proposalCommentId: options.proposalComment }),
    ...(options.checkpointId === undefined ? {} : { checkpointId: options.checkpointId }),
    ...(options.identity === undefined ? {} : { identity: options.identity }),
    ...(options.gist === undefined ? {} : { gist: options.gist }),
    ...(options.ci === undefined ? {} : { ci: options.ci }),
    ...(options.dryRun === true ? { preview: options.runProbes === true ? "run-commands" : "list-commands" } : {}),
  };
}

function closeEffects(repoRef: RepoRef, deps: GraphCliDeps): CloseEffects {
  return {
    assertRuntime: deps.assertInstalledRuntime,
    loadProbeRegistry: async () => await deps.loadProbeRegistry(repoRef),
    probeCwd: deps.probeCwd,
    describeProbeTree: deps.describeProbeTree,
    runProbes: deps.runProbes,
    describeTool: async (runtimeHash) => await deps.describeTool(deps.fromDevTree, runtimeHash),
    now: deps.now,
  };
}

async function runClose(parsed: ParsedGraphCloseArgs, graph: WorkGraph, repoRef: RepoRef, deps: GraphCliDeps): Promise<string> {
  const repo = displayRepo(repoRef);
  if (parsed.options.propose === true) return await runPropose(parsed, graph, repo, deps);

  const outcome = await graph.close({ id: parsed.target }, closeRequest(parsed, deps), closeEffects(repoRef, deps));
  if (outcome.status === "refused") throw closeRefusal(outcome.refusal, parsed);
  if (outcome.status === "preview") return renderClosePreview(outcome, parsed.target, repo);

  const { attestation, attestationFacts } = outcome.receipt;
  const reasons = attestationFacts?.reasons;
  return [
    `Closed node ${parsed.target} (${repo}) — attestation: ${attestation}.`,
    ...(attestation === "unverified" && reasons !== undefined
      ? ["", "Unverified because:", ...reasons.map((reason) => `- ${reason}`)]
      : []),
    "",
    "Receipt posted to the tracker.",
  ].join("\n");
}

/** Bound process fan-out while bulk-capable stores amortise tracker round trips. */
const COMMENT_BATCH_CONCURRENCY = 4;
const COMMENT_BATCH_SIZE = 100;

interface ScannedNode {
  state: NodeState;
  scan: ReceiptScan;
}

/**
 * Closed nodes of the subtree, receipts scanned, in the walk's order. Shared by audit and decisions.
 *
 * `readSubtree` returns descendants only. `includeRoot` puts the root first, for
 * the audit: without it a node with no children audits as "Clean, 0 nodes"
 * whatever its own state (#600). `decisions` leaves it out — the map root holds
 * the index, it is not an entry in it.
 */
async function scanClosedNodes(
  graph: WorkGraph,
  root: NodeRef,
  options: { includeRoot?: boolean; readReceipts?: boolean } = {},
): Promise<{ subtree: NodeState[]; closed: ScannedNode[] }> {
  const readOptions = options.readReceipts === false ? { includeCurrentCloseReceipt: false } : undefined;
  const descendants = await graph.readSubtree(root, readOptions);
  const subtree = options.includeRoot === true ? [await graph.readNode(root, readOptions), ...descendants] : descendants;
  if (options.readReceipts === false) return { subtree, closed: [] };
  const closedStates = subtree.filter((state) => state.status === "closed");
  const batches: NodeState[][] = [];
  for (let index = 0; index < closedStates.length; index += COMMENT_BATCH_SIZE) {
    batches.push(closedStates.slice(index, index + COMMENT_BATCH_SIZE));
  }
  const closed = (await mapBounded(batches, COMMENT_BATCH_CONCURRENCY, async (states) => {
    const comments = await graph.listCommentsBatch(states.map((state) => state.ref));
    return states.map((state, index) => ({ state, scan: scanCommentsForReceipt(comments[index].map((comment) => comment.body)) }));
  })).flat();
  return { subtree, closed };
}

/** The subtree by id, plus the audited root's own parent when the root's brief has to inherit from it. */
async function briefParents(graph: WorkGraph, subtree: readonly NodeState[]): Promise<Map<string, NodeState>> {
  const nodes = new Map(subtree.map((state) => [state.ref.id, state]));
  const root = subtree.at(0);
  if (root?.parent !== undefined && root.status === "open" && root.node.kind === "build" && declaredRepositories(root.body).length === 0) {
    nodes.set(root.parent.id, await graph.readNode(root.parent, { includeCurrentCloseReceipt: false }));
  }
  return nodes;
}

/**
 * What the gates cannot see, reported rather than guessed at (#588's lesson):
 *
 * - **Closed with no receipt** — the tracker closed it, the gate never ran.
 *   GitHub auto-closes a node when a PR whose body holds a closing keyword
 *   before its number merges — on #588 the past-tense prose "closed #588" did
 *   it (#600) — and `state: closed` is not evidence a close happened properly; only
 *   a receipt is. This is the fail-open path §2.4 names, made visible.
 * - **Open with no checkpoint** — a node that can never close. `add` now refuses
 *   to create one, but hand-authored tickets and pre-rule nodes still exist.
 * - **Open with a full-suite command probe** — a close that repeats the suite
 *   CI and the supervisor gate already ran (node #1106); probes cannot be edited
 *   after `add`, so the principal decides per node.
 * - **Open and claimed** — informational: in flight somewhere, or stale.
 * - **Open build brief not ready** — required sections or live probe absent,
 *   clarification outstanding, or a repository other than the node's declared.
 *   Reporting on kind does not enforce it at creation.
 * - **Stale probe-registry entries** — a `cwd` that no longer exists, or an entry
 *   of this repo that no open node declares (node #1107). The registry stays
 *   principal-edited; the audit only says which entries to look at.
 *
 * Read-only, deliberately: an auditor that reopened nodes would be a second
 * writer with its own race. It names; the human acts.
 */
async function runAudit(
  parsed: ParsedGraphAuditArgs,
  graph: WorkGraph,
  store: GraphStore,
  repoRef: RepoRef,
  deps: GraphCliDeps,
): Promise<string> {
  const repo = parsed.options.readScope === undefined ? displayRepo(repoRef) : formatRepoRef(repoRef);
  const full = parsed.options.scope === undefined;
  const { subtree, closed } = await scanClosedNodes(graph, { id: parsed.target }, { includeRoot: true, readReceipts: full });

  const unreceipted = closed.filter((entry) => !entry.scan.hasReceipt).map((entry) => entry.state);
  const uncloseable = full ? subtree.filter(
    (state) => state.status === "open" && (state.node.checkpointId === undefined || state.node.checkpointId.length === 0),
  ) : [];
  const claimed = full ? subtree.filter((state) => state.status === "open" && state.assignees.length > 0) : [];
  const fullSuiteProbe = full ? subtree.filter((state) => state.status === "open" && declaresFullSuiteProbe(state.node.probes)) : [];
  const bareBunTest = full ? subtree.filter(
    (state) => state.status === "open" && state.node.probes?.some(isBareBunTestProbe),
  ) : [];
  const repositoryParents = await briefParents(graph, subtree);
  const buildBriefNotReady = subtree.flatMap((state) => {
    if (state.status !== "open" || state.node.kind !== "build") return [];
    const missing = buildBriefMissing(state.body);
    const own = declaredRepositories(state.body);
    const declared = governingRepositories(own, repositoryParents.get(state.parent?.id ?? "")?.body);
    // A GitHub sibling's id and every GitLab id carry the node's own repository.
    if (foreignRepository(declared, parseLocatedNodeId(state.ref.id)?.path ?? repoRef.path) !== undefined) missing.push(REPOSITORY_MISMATCH);
    return missing.length === 0 ? [] : [{ state, missing }];
  });
  const registry = full && parsed.options.readScope === undefined ? await auditProbeRegistry(store, repoRef, deps) : undefined;
  const staleRegistry = registry?.findings;
  const registryStale = staleRegistry !== undefined && (staleRegistry.cwdMissing.length > 0 || (staleRegistry.unusedByOpenNodes?.length ?? 0) > 0);
  const registryInvalid = registry?.invalid;
  const verbose = parsed.options.verbose === true;
  const spawn = full && subtree.length > 0 ? spawnReport(subtree[0], subtree.slice(1)) : undefined;

  if (parsed.options.json === true) {
    return JSON.stringify(
      {
        repo,
        root: parsed.target,
        nodes: subtree.length,
        ...(parsed.options.readScope === undefined ? {} : { unavailableMembership: unavailableMembership(subtree) }),
        ...(full ? {
          closedWithoutReceipt: unreceipted.map((state) => state.ref.id),
          openWithoutCheckpoint: uncloseable.map((state) => state.ref.id),
          openWithFullSuiteProbe: fullSuiteProbe.map((state) => state.ref.id),
          openWithBareBunTestProbe: bareBunTest.map((state) => state.ref.id),
          openClaimed: claimed.map((state) => ({ id: state.ref.id, assignees: state.assignees })),
        } : {}),
        ...(spawn === undefined ? {} : { spawn }),
        buildBriefNotReady: buildBriefNotReady.map(({ state, missing }) => ({ id: state.ref.id, missing })),
        ...(staleRegistry !== undefined && (registryStale || verbose) ? {
          probeRegistry: {
            cwdMissing: staleRegistry.cwdMissing,
            unusedByOpenNodes: staleRegistry.unusedByOpenNodes,
            inUse: staleRegistry.inUse,
          },
        } : {}),
        ...(registryInvalid === undefined ? {} : { probeRegistryInvalid: registryInvalid }),
      },
      null,
      2,
    );
  }

  const clean = unreceipted.length === 0 && uncloseable.length === 0 && fullSuiteProbe.length === 0 && bareBunTest.length === 0 && buildBriefNotReady.length === 0
    && !registryStale && registryInvalid === undefined;
  return [
    `Work graph audit — root ${parsed.target} (${repo}), ${subtree.length} node(s)`,
    ...(full ? [] : [`Scope: build-brief-not-ready; other findings were not checked.`]),
    "",
    ...renderUnavailableMembership(unavailableMembership(subtree)),
    ...(unreceipted.length > 0
      ? [
          `Closed without a close receipt — the tracker closed these; no gate ran (§2.4 fail-open):`,
          ...unreceipted.map((state) => nodeSummary(state)),
          "",
        ]
      : []),
    ...(uncloseable.length > 0
      ? [
          `Open with no checkpoint — cannot close until the node block is repaired:`,
          ...uncloseable.map((state) => nodeSummary(state)),
          "",
        ]
      : []),
    ...(fullSuiteProbe.length > 0
      ? [
          `Open with a full-suite command probe — its close repeats the suite that CI and the supervisor gate already ran; probes cannot be edited, so decide per node:`,
          ...fullSuiteProbe.map((state) => nodeSummary(state)),
          "",
        ]
      : []),
    ...(bareBunTest.length > 0
      ? [
          `Open with bare bun test command probes — they skip the package test script's configured limits; probes cannot be edited, so decide per node (a replacement is a type check or bun run test <file>, never the full suite):`,
          ...bareBunTest.map((state) => nodeSummary(state)),
          "",
        ]
      : []),
    ...(buildBriefNotReady.length > 0
      ? [
          `Open build brief not ready (build-brief-not-ready):`,
          ...buildBriefNotReady.map(({ state, missing }) => `${nodeSummary(state)} — ${missing.join(", ")}`),
          "",
        ]
      : []),
    ...(registryInvalid === undefined ? [] : [`Probe registry unusable — every command probe close refuses until it parses: ${registryInvalid}`, ""]),
    ...(staleRegistry === undefined ? [] : renderStaleRegistry(staleRegistry, verbose)),
    ...(spawn === undefined ? [] : renderSpawn(spawn)),
    ...(claimed.length > 0
      ? [
          `Open and claimed — in flight, or stale:`,
          ...claimed.map((state) => `- ${state.ref.id} ${state.node.title} [${state.assignees.join(", ")}]`),
          "",
        ]
      : []),
    !full
      ? (clean ? `No build-brief-not-ready findings.` : `The audit names; it does not repair.`)
      : clean
      ? `Clean: every closed node carries a receipt and every open node can close.`
      : `The audit names; it does not repair. A receipt-less close is re-opened and re-closed through the verb, or ratified by hand with a comment saying why.`,
  ].join("\n");
}

function renderSpawn(spawn: SpawnReport): string[] {
  const { caps } = spawn;
  const rate = spawn.spawnRate === null ? "no closed node below the root yet" : `${spawn.spawnRate.toFixed(2)} children per closed node`;
  return [
    `Spawn: ${spawn.open} open, ${spawn.closed} closed below the root; spawn rate R = ${rate}.`,
    spawn.budgetError !== undefined
      ? `Caps: BROKEN — the root's typed block does not parse, so its spawn budget is unknown: ${spawn.budgetError}`
      : `Caps: ${caps.childrenPerNode === undefined ? "no children cap declared" : `${caps.childrenPerNode} children per node`}; ${caps.openNodes === undefined ? "no open-node cap declared" : `${caps.openNodes} open nodes`}.`,
    ...(spawn.overChildrenCap !== undefined && spawn.overChildrenCap.length > 0
      ? [`Over the children cap:`, ...spawn.overChildrenCap.map((entry) => `- ${entry.id} ${entry.title} — ${entry.children} children`)]
      : []),
    ...(spawn.openOverCap === true ? [`Open nodes exceed the cap: ${spawn.open} > ${caps.openNodes}.`] : []),
    "",
  ];
}

async function auditProbeRegistry(
  store: GraphStore,
  repoRef: RepoRef,
  deps: GraphCliDeps,
): Promise<{ findings?: StaleRegistryFindings; invalid?: string }> {
  const entries = await deps.listProbeRegistryEntries();
  if (entries.status === "absent") return {};
  if (entries.status === "invalid") return { invalid: `${entries.path} ${entries.reason}` };
  return {
    findings: findStaleRegistryEntries({
      entries: entries.commands,
      repoKey: probeRegistryKey(repoRef),
      openNodes: store.listOpenNodeProbes === undefined ? undefined : await store.listOpenNodeProbes(),
      baseCwd: deps.probeCwd(),
      directoryExists: deps.directoryExists,
    }),
  };
}

function renderStaleRegistry(findings: StaleRegistryFindings, verbose: boolean): string[] {
  const entry = (item: StaleRegistryFindings["cwdMissing"][number]): string =>
    `- ${item.repo}: ${JSON.stringify(describeDeclaredCommand(item))} in ${item.cwd}`;
  return [
    ...(findings.cwdMissing.length > 0
      ? [`Probe registry entry, cwd missing — the directory no longer exists on this machine:`, ...findings.cwdMissing.map(entry), ""]
      : []),
    ...(findings.unusedByOpenNodes === undefined
      ? (verbose ? [`Probe registry entries unused by open nodes were not checked — this store cannot list the repo's open nodes.`, ""] : [])
      : findings.unusedByOpenNodes.length > 0
      ? [`Probe registry entry, unused by open nodes — no open node in the repo declares a command probe matching run and cwd:`, ...findings.unusedByOpenNodes.map(entry), ""]
      : []),
    ...(verbose && findings.inUse.length > 0
      ? [`Probe registry entry, in use by open nodes:`, ...findings.inUse.map((item) => `${entry(item)} — nodes ${item.nodes.join(", ")}`), ""]
      : []),
  ];
}

/** One derived index line: title, link, gist — the map entry a receipt earns. */
function decisionLine(entry: ScannedNode): string {
  const title = entry.state.node.title;
  const target = entry.state.url ?? entry.state.ref.id;
  const gist = entry.scan.hasReceipt
    ? `${entry.scan.abandoned === true ? "ABANDONED, not done: " : ""}${entry.scan.gist ?? "no gist on the receipt — read the node"}`
    : "closed without a receipt (see `soma graph audit`)";
  return `- [${title}](${target}) — ${gist}`;
}

/**
 * The map's decision index, derived from close receipts (#495 review finding 2).
 *
 * The map is an index, not a store — but until this verb the index was
 * hand-maintained prose, kept honest by discipline alone, and the gists
 * demonstrably drifted toward restating. Deriving it from receipts makes the
 * invariant structural: a decision lives in exactly one place (its node's
 * receipt), and the map body carries a projection nobody edits by hand.
 *
 * `--write` splices between the decisions markers in the map body, and refuses
 * when they are absent: the verb owns the section, never the prose around it.
 */
async function runDecisions(parsed: ParsedGraphDecisionsArgs, graph: WorkGraph, repo: string): Promise<string> {
  const root: NodeRef = { id: parsed.target };
  const { subtree, closed } = await scanClosedNodes(graph, root);
  const { rootState, unavailable } = await readRootOmissions(parsed.options.readScope !== undefined, graph, root, subtree);
  const lines = closed.map((entry) => decisionLine(entry));
  const rendered = lines.length > 0 ? lines.join("\n") : "- none yet";

  if (parsed.options.write === true) {
    const body = await graph.readRawBody(root);
    const spliced = spliceSection(body, rendered);
    if (spliced === undefined) {
      throw new SomaCliError(
        [
          `Map ${parsed.target} has no decisions markers — nothing to write into.`,
          `Add these two lines to the map body where the derived index should live:`,
          DECISIONS_BEGIN,
          DECISIONS_END,
          `The verb owns the section between them and never touches the prose around it.`,
        ].join("\n"),
        1,
      );
    }
    await graph.writeRawBody(root, spliced);
    return [
      `Wrote ${closed.length} decision line(s) into map ${parsed.target} (${repo}).`,
      "",
      rendered,
    ].join("\n");
  }

  if (parsed.options.json === true) {
    return JSON.stringify(
      {
        repo,
        root: parsed.target,
        ...(rootState === undefined ? {} : { unavailableChildren: rootState.unavailableChildren, unavailableMembership: unavailable }),
        decisions: closed.map((entry) => ({
          id: entry.state.ref.id,
          title: entry.state.node.title,
          url: entry.state.url,
          hasReceipt: entry.scan.hasReceipt,
          abandoned: entry.scan.abandoned === true,
          gist: entry.scan.gist,
        })),
      },
      null,
      2,
    );
  }

  return [`Decisions — root ${parsed.target} (${repo}), derived from close receipts`, "", rendered, ...renderUnavailableMembership(unavailable)].join("\n");
}

function ruleRefusal(message: string): SomaCliError {
  return new SomaCliError(`soma graph rule refused: ${message}`, 1);
}

async function runRule(parsed: ParsedGraphRuleArgs, graph: WorkGraph, store: GraphStore, repo: string, deps: GraphCliDeps): Promise<string> {
  const ref: NodeRef = { id: parsed.target };
  const text = parsed.options.textFile === undefined ? (parsed.options.text ?? "") : await deps.readTextFile(resolve(parsed.options.textFile));
  const state = await graph.readNode(ref);
  if (state.status === "closed") throw ruleRefusal(`node ${ref.id} is closed, so nothing was written.`);
  if (state.writable === false) throw ruleRefusal(`node ${ref.id} is not writable by this store, so nothing was written.`);
  const by = await store.actingIdentity();
  const at = deps.now();
  let body: string;
  let spliced: string;
  try {
    const entry = formatRulingEntry(text, at, by);
    body = await graph.readRawBody(ref);
    if (state.typed && !hasMetadataBlock(body)) {
      throw new RulingRefusal(`the store's raw body of node ${ref.id} has no typed block to read back, so nothing was written.`);
    }
    spliced = spliceRuling(body, entry);
  } catch (error) {
    if (error instanceof RulingRefusal) throw ruleRefusal(error.message);
    throw error;
  }
  await graph.writeRawBody(ref, spliced);
  const after = await graph.readRawBody(ref);
  if (after !== spliced) {
    throw new SomaCliError(`soma graph rule wrote node ${ref.id} (${repo}), but the body read back differs from what was written; check the node with soma graph node ${shellWord(ref.id)}.`, 1);
  }
  const ruling = { at: at.toISOString(), by };
  if (parsed.options.json === true) return JSON.stringify({ repo, node: ref.id, ruling }, null, 2);
  return `Recorded a ruling on node ${ref.id} (${repo}) at ${rulingStamp(at)} UTC by ${by}.`;
}

/** `owner/repo#N` for a node of the landing store; a foreign node's id already carries its repo. */
function landingNodeRef(landing: string, id: string): string {
  return /^\d+$/u.test(id) ? `${landing}#${id}` : id;
}

/** A body marker is untrusted text; only the authenticated filer's API author can bind it. */
async function authenticatedProposalMatch(store: GraphStore, matches: NodeState[], proposalRef: string): Promise<NodeState | undefined> {
  if (matches.length === 0) return undefined;
  const filer = await store.actingIdentity();
  if (filer.length === 0) throw new Error("cannot verify proposal authorship: authenticated filer is missing");
  for (const match of matches) {
    // GitHub logins are case-insensitive. Missing/deleted authors never match.
    if (match.author.length === 0 || match.author.toLowerCase() !== filer.toLowerCase()) {
      throw new Error(`node ${match.ref.id} carries proposal ${proposalRef}'s marker but its author ${JSON.stringify(match.author)} is not authenticated filer ${JSON.stringify(filer)}; refusing to use it`);
    }
  }
  if (matches.length > 1) throw new Error(`multiple nodes carry proposal ${proposalRef}'s marker; refusing another create`);
  return matches[0];
}

/** Recover a failed membership write from live forge state, after verifying who filed it. */
async function recoverPartialProposalNode(store: GraphStore, graph: WorkGraph, proposal: ProposalFile, mapRoot: number): Promise<NodeRef | undefined> {
  if (store.findNodesByBodyMarker === undefined) throw new Error("store cannot discover unattached proposal nodes");
  const matches = await store.findNodesByBodyMarker(proposalMarker(proposal.ref));
  const partial = await authenticatedProposalMatch(store, matches, proposal.ref);
  if (partial === undefined) return undefined;
  await graph.attach(partial.ref, { id: String(mapRoot) });
  return partial.ref;
}

const ERRATA_ISC_CITATION: IscCitation = { none: "errata: deterministic check" };

/**
 * File the node a proposal describes (soma#903 D6, D9). Everything the file can
 * get wrong is refused before the store is opened; the marker search reads the
 * whole map, closed nodes included, so a re-run after the node closed still
 * returns it rather than filing a second. A repo-wide live marker lookup also
 * finds a creation whose membership write failed; retries attach that node.
 * Matches must be authored by the authenticated filer before they are used.
 * The create goes through {@link WorkGraph.createNode} — `soma graph add`'s
 * one validation barrier. A refused or partial write is reported; a later
 * invocation can recover a partial creation without creating another node.
 */
async function runFileProposal(parsed: ParsedGraphFileProposalArgs, deps: GraphCliDeps): Promise<string> {
  let proposal: ProposalFile;
  try {
    proposal = await readProposalFile(deps.somaHome ?? defaultSomaHome(), parsed.target);
  } catch (error) {
    if (error instanceof ProposalFileError) throw new SomaCliError(`soma graph file-proposal refused: ${error.message}`, 1);
    throw error;
  }

  const { landing, map_root: mapRoot } = proposal.frontMatter;
  const mapRef = `${landing}#${mapRoot}`;
  const store = deps.createStore({ forge: "github", host: GITHUB_DOTCOM, path: landing });
  const graph = new WorkGraph(store);
  const render = (ref: string, created: boolean): string => parsed.options.json === true
    ? JSON.stringify({ ref, created }, null, 2)
    : created ? `Filed ${ref} under ${mapRef} for proposal ${proposal.ref}.` : `Proposal ${proposal.ref} was already filed as ${ref}.`;

  let subtree: NodeState[];
  try {
    subtree = await graph.readSubtree({ id: String(mapRoot) }, { includeCurrentCloseReceipt: false });
  } catch (error) {
    throw new SomaCliError(`soma graph file-proposal: map ${mapRef} is unreadable, nothing filed: ${errorMessage(error)}`, 1);
  }
  try {
    const existing = await authenticatedProposalMatch(store, subtree.filter((state) => hasProposalMarker(state.body, proposal.ref)), proposal.ref);
    if (existing !== undefined) return render(landingNodeRef(landing, existing.ref.id), false);
    const partial = await recoverPartialProposalNode(store, graph, proposal, mapRoot);
    if (partial !== undefined) return render(landingNodeRef(landing, partial.id), false);
  } catch (error) {
    throw new SomaCliError(`soma graph file-proposal: retry discovery or attachment under ${mapRef} failed, nothing created: ${errorMessage(error)}`, 1);
  }

  const proposed = proposalNodeSpec(proposal);
  // D4 (2026-11-17): proposals carry no citation field, so a filed build node cites none.
  const spec = kindNeedsIscCitation(proposed.kind) ? { ...proposed, body: citedBody(ERRATA_ISC_CITATION, proposed.body) ?? proposed.body } : proposed;
  let created: CreatedNode;
  try {
    created = await graph.createNode({ ...spec, parent: { id: String(mapRoot) } });
  } catch (error) {
    throw new SomaCliError(`soma graph file-proposal: the forge refused the node under ${mapRef}: ${errorMessage(error)}`, 1);
  }
  const ref = landingNodeRef(landing, created.id);
  if (!created.attached) {
    throw new SomaCliError(`soma graph file-proposal: created ${ref} but attaching it to ${mapRef} failed: ${created.attachError ?? "unknown error"}. Finish wiring: soma graph link ${shellWord(created.id)} --parent ${mapRoot} --repo ${landing}`, 1);
  }
  return render(ref, true);
}

/**
 * Which store the verb opens, and the target and edge ids as that store reads
 * them — through the bridge's {@link resolveNodeTarget}, so a verb and a
 * bridged plan step can never resolve one ref two ways. A cross-store target or
 * edge refuses as a usage error.
 */
async function resolveGraphTarget(
  parsed: Exclude<ParsedGraphArgs, ParsedGraphFileProposalArgs | ParsedGraphMapsArgs | ParsedGraphListArgs>,
  deps: GraphCliDeps,
): Promise<{ repo: RepoRef; parsed: Exclude<ParsedGraphArgs, ParsedGraphFileProposalArgs | ParsedGraphMapsArgs | ParsedGraphListArgs> }> {
  try {
    if (parsed.action === "chart") return { repo: await deps.resolveRepo(parsed.options.repo), parsed };
    const { repo, id: target } = await resolveNodeTarget(parsed.target, parsed.options.repo, deps.resolveRepo);
    if (parsed.action !== "add" && parsed.action !== "link") return { repo, parsed: { ...parsed, target } };
    // Blockers may name a sibling repo on the same forge (#749); targets never leave the store.
    const blockedBy = [...new Set(parsed.options.blockedBy.map((id) => localBlockerId(id, repo)))];
    const resolved = withBlockers(parsed, target, blockedBy);
    if (resolved.action !== "link" || resolved.options.parent === undefined) return { repo, parsed: resolved };
    return { repo, parsed: { ...resolved, options: { ...resolved.options, parent: localNodeId(resolved.options.parent, repo) } } };
  } catch (error) {
    if (error instanceof WorkGraphError && error.code === "invalid-node") throw new SomaCliError(error.message, 1);
    throw error;
  }
}

function withBlockers<T extends ParsedGraphAddArgs | ParsedGraphLinkArgs>(parsed: T, target: string, blockedBy: string[]): T {
  return { ...parsed, target, options: { ...parsed.options, blockedBy } };
}

async function runMaps(parsed: ParsedGraphMapsArgs, deps: GraphCliDeps): Promise<string> {
  if (parsed.options.roots.length === 0 || parsed.options.roots.length > MAX_MAP_ROOTS) throw new SomaCliError(`Maps requires 1 to ${MAX_MAP_ROOTS} configured roots`, 1);
  const maps: { ref: string; state?: NodeState; unavailable?: true }[] = [];
  for (const root of parsed.options.roots) {
    const ref = parseQualifiedNodeRef(root);
    if (!permitsGraphRead(parsed.options.readScope, ref.repo)) { maps.push({ ref: root, unavailable: true }); continue; }
    const { repo, id } = await resolveNodeTarget(root, undefined, deps.resolveRepo);
    const state = await deps.createStore(repo, parsed.options.readScope).readNode({ id });
    maps.push({ ref: root, state });
  }
  return parsed.options.json ? JSON.stringify({ maps }, null, 2) : maps.map((map) => map.state === undefined ? `${map.ref}: unavailable` : `${map.ref}: ${map.state.node.title}`).join("\n");
}

/**
 * `soma graph list` (node #1155): one bounded page of nodes from one repository
 * or one root's subtree, from a store that only ever reads.
 *
 * The scope check runs **before** the store is built and before any transport
 * call, and its refusal names no repository — a conversation tool that asks for
 * a repository outside its grant learns that the read is unavailable, not what
 * lives there. A forge failure rejects, so the verb exits nonzero having
 * printed nothing: an empty page is only ever a real end of the listing.
 */
async function runList(parsed: ParsedGraphListArgs, deps: GraphCliDeps): Promise<string> {
  let repoRef: RepoRef;
  let root: NodeRef | undefined;
  if (parsed.options.root === undefined) {
    repoRef = await deps.resolveRepo(parsed.options.repo);
  } else {
    try {
      const target = await resolveNodeTarget(parsed.options.root, parsed.options.repo, deps.resolveRepo);
      repoRef = target.repo;
      root = { id: target.id };
    } catch (error) {
      if (error instanceof WorkGraphError && error.code === "invalid-node") throw new SomaCliError(error.message, 1);
      throw error;
    }
  }
  assertGraphRead(parsed.options.readScope, repoRef);
  const store = deps.createStore(repoRef, parsed.options.readScope);
  if (store.listNodes === undefined) throw new SomaCliError("this store cannot list nodes", 1);
  const page = await store.listNodes({
    repo: repoRef,
    state: parsed.options.state,
    ...(root === undefined ? {} : { root }),
    limit: parsed.options.limit,
    ...(parsed.options.cursor === undefined ? {} : { cursor: parsed.options.cursor }),
  });
  // A fixed set of keys, nulls included: a caller can page without guessing
  // which fields the store happened to have.
  const nodes = page.nodes.map((row) => ({
    ref: row.ref,
    title: row.title,
    status: row.status,
    kind: row.kind ?? null,
    parent: row.parent ?? null,
    url: row.url ?? null,
  }));
  if (parsed.options.json === true) return JSON.stringify({ nodes, next: page.next }, null, 2);

  const where = `${formatRepoRef(repoRef)}${root === undefined ? "" : ` under ${root.id}`}`;
  return [
    `Work graph list — ${where} (state ${parsed.options.state}, limit ${parsed.options.limit})`,
    "",
    ...(nodes.length > 0
      ? nodes.map((row) => `- ${row.ref.id} ${row.title} [${row.status}${row.kind === null ? "" : `, ${row.kind}`}]${row.url === null ? "" : ` ${row.url}`}`)
      : ["- none"]),
    "",
    page.next === null ? "End of listing." : `More: --cursor ${shellWord(page.next)}`,
  ].join("\n");
}

async function executeGraphCli(input: ParsedGraphArgs, overrides: Partial<GraphCliDeps> = {}): Promise<string> {
  const deps: GraphCliDeps = { ...defaultDeps(), ...overrides };
  if (input.action === "maps") return await runMaps(input, deps);
  if (input.action === "list") return await runList(input, deps);
  const scoped = "readScope" in input.options && input.options.readScope !== undefined;
  if (scoped && (!isScopedReadAction(input.action) || input.action === "decisions" && "write" in input.options && input.options.write)) throw new SomaCliError("Scoped graph operations are read-only", 1);
  if (input.action === "file-proposal") return await runFileProposal(input, deps);
  const { repo: repoRef, parsed } = await resolveGraphTarget(input, deps);
  assertGraphRead(parsed.options.readScope, repoRef);
  const store = deps.createStore(repoRef, parsed.options.readScope);
  const graph = new WorkGraph(store);
  const repo = parsed.options.readScope === undefined ? displayRepo(repoRef) : formatRepoRef(repoRef);

  switch (parsed.action) {
    case "frontier":
      return await runFrontier(parsed, graph, repo);
    case "node":
      return await runNode(parsed, graph, repo);
    case "edit": {
      if (parsed.options.spawnBudget !== undefined) {
        const state = await graph.setSpawnBudget({ id: parsed.target }, parsed.options.spawnBudget);
        return parsed.options.json ? JSON.stringify({ repo, ...state }, null, 2) : `Updated the spawn budget of ${parsed.target} (${repo})\n${renderNodeState(state)}`;
      }
      const state = await graph.editNode({ id: parsed.target }, {
        ...(parsed.options.title === undefined ? {} : { title: parsed.options.title }),
        ...(parsed.options.bodyFile === undefined ? {} : { body: await deps.readTextFile(resolve(parsed.options.bodyFile)) }),
      });
      return parsed.options.json ? JSON.stringify({ repo, ...state }, null, 2) : `Updated node ${parsed.target} (${repo})\n${renderNodeState(state)}`;
    }
    case "claim":
      return await runClaim(parsed, graph, store, repo);
    case "release":
      return await runRelease(parsed, graph, store, repo);
    case "abandon":
      return await runAbandon(parsed, graph, store, repo, deps);
    case "add":
    case "link":
      try {
        return parsed.action === "add" ? await runAdd(parsed, graph, store, repoRef, deps) : await runLink(parsed, graph, repoRef);
      } catch (error) {
        if (error instanceof UnreadableBlockersError) throw unreadableBlockersRefusal(error, parsed.action, parsed.options.json === true);
        throw error;
      }
    case "chart":
      return await runChart(parsed, graph, store, repoRef, deps);
    case "close":
      return await runClose(parsed, graph, repoRef, deps);
    case "audit":
      return await runAudit(parsed, graph, store, repoRef, deps);
    case "decisions":
      return await runDecisions(parsed, graph, repo);
    case "rule":
      return await runRule(parsed, graph, store, repo, deps);
  }
}

function usedGitLab(counts: GraphCallUsage): boolean {
  return counts.gitlabCalls.rest + counts.gitlabCalls.graphql > 0;
}

function callFields(counts: GraphCallUsage): { githubCalls: GraphCallUsage["githubCalls"]; gitlabCalls?: GraphCallUsage["gitlabCalls"] } {
  return {
    githubCalls: counts.githubCalls,
    ...(usedGitLab(counts) ? { gitlabCalls: counts.gitlabCalls } : {}),
  };
}

function renderWithCalls(rendered: string, counts: GraphCallUsage): string {
  let value: unknown;
  try {
    value = JSON.parse(rendered);
  } catch (error) {
    if (!(error instanceof SyntaxError)) throw error;
    value = { output: rendered };
  }
  const fields = typeof value === "object" && value !== null && !Array.isArray(value) ? value : { output: value };
  return JSON.stringify({ ...fields, ...callFields(counts) }, null, 2);
}

export async function runGraphCli(input: ParsedGraphArgs, overrides: Partial<GraphCliDeps> = {}): Promise<string> {
  return await withGraphCallCounts(async (counts, settle) => {
    try {
      const rendered = await executeGraphCli(input, overrides);
      await settle();
      return input.options.json === true ? renderWithCalls(rendered, counts) : rendered;
    } catch (error) {
      await settle();
      if (input.options.json !== true) throw error;
      const message = error instanceof Error ? error.message : String(error);
      throw new SomaCliError(renderWithCalls(message.startsWith("{") ? message : JSON.stringify({ error: message }), counts), error instanceof SomaCliError ? error.exitCode : 1);
    } finally {
      if (input.options.calls === true) {
        const warn = overrides.warn ?? defaultDeps().warn;
        warn?.(`GitHub calls: REST ${counts.githubCalls.rest}, GraphQL ${counts.githubCalls.graphql}`);
        if (usedGitLab(counts)) warn?.(`GitLab calls: REST ${counts.gitlabCalls.rest}, GraphQL ${counts.gitlabCalls.graphql}`);
      }
    }
  });
}
