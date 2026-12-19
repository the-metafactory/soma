/**
 * Work graph — the declared types (node #810 leaf entry).
 *
 * A type-only consumer imports from here, not from `./index`: a type import
 * still counts as an edge in `scripts/check-boundaries.ts`, and through the
 * barrel it would count the whole graph closure. This module therefore
 * declares its types in place and imports nothing from `src/graph/**`;
 * `work-graph.ts` and `work-graph-ref.ts` import these declarations and
 * export them unchanged, so their own consumers keep working.
 */

import type { EvidenceKind } from "../core/types";

export const FORGES = ["github", "gitlab"] as const;
export type Forge = (typeof FORGES)[number];

/** A repository (GitHub) or namespace path (GitLab) on one host of one forge. */
export interface RepoRef {
  forge: Forge;
  /** Lower-cased; hostnames are case-insensitive. No port — a forge's API is addressed by name. */
  host: string;
  /** `owner/name` on GitHub; `group/sub/project` (or a bare group, for an epic) on GitLab. */
  path: string;
}

/**
 * The only classification the runtime enforces (#485). The work-kind vocabulary
 * (research / prototype / grilling / task / build) is doctrine owned by consumers such
 * as the orienteer skill, and rides on {@link WorkGraphNodeBase.kind}.
 */
export type WorkGraphAutonomy = "auto" | "propose" | "approve";

/** Deterministic circuit breaker (§3.3) — a cap read at claim/execution time, not a scheduler. */
export interface NodeBudget {
  tokens?: number;
  agentInvocations?: number;
  wallClockMin?: number;
}

/** The spawn caps a map root may declare: children per node, and open nodes under the root. */
export const SPAWN_CAPS = ["childrenPerNode", "openNodes"] as const;
export type SpawnCap = (typeof SPAWN_CAPS)[number];

/** A map root's caps on spawning, positive integers; an absent cap is not enforced. */
export type SpawnBudget = Partial<Record<SpawnCap, number>>;

/**
 * A machine-checkable expectation (§2.2). Prose probes are `judged` evidence in
 * disguise (#492 correction 1), so there is no free-text variant. `type` alone
 * is the runner's dispatch key — one switch, no nested discriminants.
 */
export type Probe =
  | { type: "command"; run: string; cwd?: string; timeoutSec: number; expectExit: number }
  | { type: "url"; target: string; expectStatus: number }
  | { type: "git-ref-exists"; ref: string; repo?: string }
  | { type: "git-merged-into"; ref: string; into: string; repo?: string }
  | { type: "artifact-exists"; path: string; atRef?: string; repo?: string };

export type ProbeType = Probe["type"];

/**
 * Evidence typed by whether it was *specified up front* and then *actually
 * probed* — the algorithm-runner P1 lesson (self-declared verification is
 * hollow). `state` never flips to `probed` without recorded output.
 */
export type ProbeResult =
  | { probe: Probe; state: "specified" }
  | {
      probe: Probe;
      state: "probed";
      /** ran-and-passed vs ran-and-failed — close requires every probe probed AND passed. */
      outcome: "pass" | "fail";
      /** command: exit code + bounded output tail; url: status; git/artifact: resolved sha / path presence. */
      observed: string;
      /** ISO timestamp of execution. */
      at: string;
      /**
       * The resolved absolute directory this probe was dispatched to (#580) —
       * where it ran, or where it *would* have: the value is fixed before the
       * registry gate, so a refused probe reports the directory it was refused
       * for. That is the directory the adopter has to declare, which is what a
       * reader of a refusal needs.
       *
       * Per result, not per close, because a probe may name its own `cwd`/`repo`
       * and land in a different tree than the close's base — an absolute `cwd`
       * escapes it entirely. Without this, a probe that ran elsewhere would be
       * reported under a tree it never touched: the #579 mislabel one level down.
       *
       * Absent for `url`, which runs against a host and no tree.
       */
      cwd?: string;
    };

/** Receipt binding persisted by a backend after the gated close write. */
export interface NodeCompletionBinding {
  receiptCommentId: string;
  checkpointId: string;
  autonomy: WorkGraphAutonomy;
  closer: string;
  closedAt: string;
  /** Hash of the close-gated node fields, signed into the receipt comment. */
  gatedNodeHash: string;
  /** Canonical declared probe keys, recorded only for auto nodes. */
  autoProbeKeys?: readonly string[];
  /** CI check run cited at close, recorded only for auto nodes (§3.1: detection, not prevention). */
  ciCheckRunId?: string;
  ciHeadSha?: string;
}

export interface WorkGraphNodeBase {
  /** Backend-native identity (GitHub: issue number), assigned by the store — never caller-supplied. */
  id: string;
  title: string;
  /** Map-root goal ID (D10). Never inherited by or overridden on descendants. */
  serves?: string;
  /** Backend-persisted close binding; absent until a gated close completes. */
  completion?: NodeCompletionBinding;
  /**
   * Free-form doctrine tag (e.g. research, grilling). The runtime never
   * interprets its MEANING but normalizes its FORM at the store boundary:
   * absent is accepted; present is stored trimmed + lowercased, and rejected
   * if it trims to empty.
   */
  kind?: string;
  /**
   * The checkpoint whose completion gate closes this node. May attach after
   * creation, but close REFUSES while it is absent — the required-by-close
   * invariant, enforced in {@link assertClosable}.
   */
  checkpointId?: string;
  budget?: NodeBudget;
  /** Map root only: the caps `soma graph add` enforces below it. */
  spawnBudget?: SpawnBudget;
}

/**
 * The tuple type on `auto` guards TS literal-construction sites only; the
 * authoritative barrier is {@link parseNodeSpec} at the store boundary. Zero
 * probes on an `auto` node would mean zero machine-checkable evidence at close
 * (§1 clause 1).
 */
export type WorkGraphNode =
  | (WorkGraphNodeBase & { autonomy: "auto"; probes: [Probe, ...Probe[]] })
  | (WorkGraphNodeBase & { autonomy: "propose" | "approve"; probes?: Probe[] });

/** `Omit` over a union collapses it; this preserves the `auto` ⇒ non-empty-probes discrimination. */
type DistributiveOmit<T, K extends PropertyKey> = T extends unknown ? Omit<T, K> : never;

/** Opaque handle to a node — backend-native id, the shape callers pass around. */
export interface NodeRef {
  unavailable?: true;
  id: string;
}

/**
 * What `createNode` accepts: the node minus its store-assigned id, plus the two
 * fields a *creation* needs that a node does not carry (spec §2.5 leaves the
 * store-facing types open; see the addendum note on #497):
 *
 * - `body` — the human-readable statement of the node. Doctrine puts the
 *   question in the ticket body; without it a created node is a bare title.
 * - `parent` — where the node attaches. `soma graph add <root>` (§2.6) and the
 *   orienteer rule "scaffold nodes attach below their spawning ticket" (#492)
 *   both need it, and `readSubtree(root)` needs the membership edge
 *   it writes.
 * - `labels` — **write-only decoration.** Caller-supplied, so a list view is
 *   readable without opening every issue. Nothing derives them from the node:
 *   they are a second, independent input that happens to describe the same
 *   thing, and keeping them in step is the caller's discipline.
 *
 *   What the runtime *does* guarantee is the half that matters: they are never
 *   read back. `readNode` takes `kind` and `autonomy` from the typed block
 *   alone, so a mistyped or stale label can mislead a human and can never change
 *   what a verb decides. That is what keeps a second input from becoming a
 *   second authority. A backend with no index concept ignores them.
 */
/** A typed, backend-declared creation capability. */
export interface StoreCreationData {
  /** Discriminates a store's creation-data contract without coupling core to a forge. */
  readonly capability: string;
}

export type CreateNodeSpec<TStoreData extends StoreCreationData = StoreCreationData> = DistributiveOmit<WorkGraphNode, "id" | "completion"> & {
  body?: string;
  parent?: NodeRef;
  /** Store-specific, validated creation data. It is never encoded into the typed node. */
  storeData?: TStoreData;
  labels?: readonly string[];
};

/** A blocker as seen from the blocked node — status included so the frontier needs no second fetch. */
export interface BlockingRef extends NodeRef {
  status: NodeStatus | "unavailable";
  /** Closed as not planned (an abandoned node, node #1158): it never completed, so it keeps its dependents blocked. */
  abandoned?: boolean;
}

export type NodeStatus = "open" | "closed";

/** An open node's id and the probes it declares, for the repo-wide registry audit. */
export interface OpenNodeProbes {
  id: string;
  probes: readonly Probe[];
}

/** A node as the store currently reports it. */
export interface NodeState {
  ref: NodeRef;
  node: WorkGraphNode;
  /** Store-owned fields that affect close or routing, kept outside the shared node schema. */
  storeFields?: Readonly<Record<string, unknown>>;
  status: NodeStatus;
  /** ISO 8601 time of the forge's last update, read from its API, never the node body. */
  updatedAt: string;
  /** False when this node is outside the store's write scope; absent means writable. Not a permission guarantee. */
  writable?: boolean;
  assignees: readonly string[];
  unavailableChildren?: readonly NodeRef[];
  blockedBy: readonly BlockingRef[];
  /** Read from the backend's API author field, never from body text (§3.2 conjunct 3). */
  author: string;
  parent?: NodeRef;
  /** Native work-item type, supplied by stores for capability routing only. */
  trackerType?: string;
  body?: string;
  url?: string;
  /**
   * False when the backing issue carries no typed node block — a hand-authored
   * ticket. Such a node is reported fail-safe as `approve` with no probes: the
   * most-gated class, never `auto`, since nothing declared its probes.
   */
  typed: boolean;
  /** Set when a typed block was present but unreadable. Visible state, never a silent downgrade. */
  parseError?: string;
  /** True only when the production store proved a receipt belongs to this current closure. */
  currentCloseReceipt?: boolean;
}

/**
 * A listing (node #1155) is a **projection**, not a node state: the identity and
 * picker fields of a node, never its body, its edges or its claims. A field
 * outside this type is not a truth the store forgot to read — a caller that
 * needs one reads the node.
 *
 * The projection is what lets a page stay bounded: hydrating whole states for
 * 50 nodes would fetch 50 bodies, 50 blocker sets and 50 child lists to render
 * six fields.
 */
export interface NodeListing {
  ref: NodeRef;
  title: string;
  status: NodeStatus;
  /** The typed block's free-form kind tag; absent on an untyped or unreadable block. */
  kind?: string;
  parent?: NodeRef;
  url?: string;
}

/** The statuses a listing can ask for: one of them, or both. */
export const NODE_LIST_STATES = ["open", "closed", "all"] as const;
export type NodeListState = (typeof NODE_LIST_STATES)[number];
/** The listing's default and its ceiling. Above the ceiling the verb refuses rather than truncating a page. */
export const NODE_LIST_DEFAULT_LIMIT = 50;
export const NODE_LIST_MAX_LIMIT = 100;

/** One request for one bounded page of nodes. */
export interface NodeListRequest {
  /**
   * The repository to list. A GitHub store lists only its own; a GitLab store
   * is host-scoped, so the request names the project and the store authorizes
   * it against the read scope before its first read.
   */
  repo: RepoRef;
  state: NodeListState;
  /** Restrict the page to this node's membership subtree. Absent lists the whole repository. */
  root?: NodeRef;
  /** 1..{@link NODE_LIST_MAX_LIMIT}; the page holds at most this many rows. */
  limit: number;
  /** The previous page's `next`, passed back verbatim. Absent starts at the first page. */
  cursor?: string;
}

/** One page of a listing, plus the cursor that continues it. */
export interface NodeListPage {
  nodes: NodeListing[];
  /** The cursor for the next page, or null only when this page ends the listing. */
  next: string | null;
}

/**
 * The narrow slice of {@link NodeState} a **status derivation** needs — what the
 * graph publishes to the planSteps bridge (§2.7).
 *
 * It lives here, with the graph, because the graph owns the shape it publishes:
 * declaring it in `src/algorithm/algorithm.ts` would point the run module at the graph
 * module and invert §2.7's dependency direction, in which a plan step *references*
 * a node and the two scopes never merge.
 *
 * `Pick`ed rather than re-declared: written by hand it was a claim the compiler
 * did not check, and its `blockedBy?` was optional where `NodeState`'s is
 * required — so a report missing the field type-checked and derived `open` on a
 * `blocked` node.
 */
export type BridgedNodeReport = Pick<NodeState, "ref" | "status" | "blockedBy"> & {
  /** Only a receipt-backed close is Soma-complete; tracker state alone is not a gate result. */
  hasCloseReceipt: boolean;
};

/**
 * Outcome of a claim attempt after the store's post-write re-read (§2.4).
 * `held` is the question every caller actually asks; `holder` names the winner
 * when it is someone else.
 */
export interface ClaimResult {
  held: boolean;
  identity: string;
  holder: string | null;
  assignees: readonly string[];
}

/**
 * Outcome of an identity-bound self-release (§2.4). `released` is whether the
 * acting identity actually held the claim and was removed — a release of a
 * claim you never held is a no-op, never an error, and can never remove a
 * different identity (the verb only ever unassigns itself).
 */
export interface ReleaseResult {
  released: boolean;
  identity: string;
  assignees: readonly string[];
}

export interface CommentRef {
  id: string;
  nodeId: string;
  author?: string;
  url?: string;
}

/**
 * A comment as the store reports it — with its body, unlike {@link CommentRef}.
 *
 * Exists for the read paths that must inspect what was actually posted: `audit`
 * asks "does a close receipt exist on this closed node?" and `decisions` reads
 * the gist out of it. Both questions are about tracker *content*, so a
 * ref-shaped answer cannot serve them.
 */
export interface NodeComment {
  id: string;
  author: string;
  body: string;
  /** Tracker-authored creation timestamp, used to bind a receipt to one closure interval. */
  createdAt?: string;
  url?: string;
}

export interface Reaction {
  id: string;
  content: string;
  /** API author field (§2.5) — never parsed out of body text. */
  author: string;
  createdAt?: string;
}

/**
 * Close evidence vocabulary. Extends the repo's {@link EvidenceKind} with the
 * two the graph spec names: `judged` (a model's opinion — informs, never
 * decides, §1 clause 4) and `approved` (an attestation from a credential the
 * agent does not hold, §3.2).
 */
export type WorkGraphEvidenceKind = EvidenceKind | "judged" | "approved";

export interface CloseEvidence {
  kind: WorkGraphEvidenceKind;
  summary: string;
  /** Externally checkable pointer: commit sha, CI run URL, comment id, probe output location. */
  pointer?: string;
}

export type AttestationState = "verified" | "unverified";

/** Backend capability (§2.5): CAN receipts be independently attested here? Necessary, never sufficient. */
export type AttestationCapability = "verifiable" | "unverified";

/**
 * The facts a receipt records, not just the verdict (§3.2). Every input except
 * the confinement result is re-derivable from the tracker indefinitely; the
 * session's credential topology is not, so an unrecorded check leaves a future
 * reader unable to tell *why* a receipt was unverified.
 *
 * Populated by the verb layer, which owns the derivation rule (#498, gated on
 * #502). The contract layer stores and renders it.
 */
/** One line of the confinement check's probe set (§3.2: probe set, result, and timestamp — not just a verdict). */
export interface ConfinementProbeRecord {
  name: string;
  observed: string;
}

/** What a store's confinement check reports (§3.2 conjunct 2) — see {@link GraphStore.checkConfinement}. */
export interface ConfinementResult {
  checked: boolean;
  /** Every identity on the store's forge the session could reach with the token env stripped. */
  reachableIdentities: string[];
  at: string;
  probes: ConfinementProbeRecord[];
}

/**
 * A ratification recorded on a close receipt.
 *
 * `kind` is deliberately a one-variant discriminant rather than an omitted
 * field. A receipt is a published artifact re-read years later, and *how* this
 * was ratified is part of what it records; a bare `{id, author}` would leave a
 * future reader to infer the mechanism from an id shape. Nothing branches on it
 * today, and nothing should need to.
 *
 * Named rather than spelled inline at each use: dropping the withdrawn
 * `"comment"` member (#525) took a three-file edit, and the next shape change
 * would have taken another.
 */
export interface Ratification {
  /** A reaction, and only ever a reaction — the HITL receipts section of `docs/work-graph.md` has why (#525, #549). */
  kind: "reaction";
  id: string;
  author: string;
}

export interface AttestationFacts {
  backendCapability: AttestationCapability;
  confinement?: {
    checked: boolean;
    reachableIdentities: readonly string[];
    at: string;
    probes?: readonly ConfinementProbeRecord[];
  };
  proposal?: { commentId: string; author: string };
  ratification?: Ratification;
  root?: { nodeId: string; author: string };
  /**
   * Why the verdict came out as it did, one line per failed conjunct — empty on
   * `verified`. The facts above are what a re-audit re-judges; these say which
   * remediation the reader needs, since a wrong ratifier and a reachable keyring
   * look identical in the verdict and are fixed differently.
   */
  reasons?: readonly string[];
}

/**
 * The tree the probes actually ran in (#579, #580).
 *
 * A probe result is only evidence about the thing being closed if it was
 * produced in the thing being closed. That directory used to be ambient — the
 * CLI's process cwd, which the installer's symlink could make some entirely
 * unrelated checkout — and nothing in the receipt said which one it was, so a
 * `bun test` that passed against an ancestor commit read exactly like one that
 * passed against the work. Recording the resolved directory, its HEAD, and
 * whether it was dirty makes a wrong tree *visible* rather than silent.
 *
 * Recorded, never gated: a dirty tree is a fact about the evidence, and #579
 * decided explicitly that it does not refuse the close.
 */
export interface ProbeTree {
  /**
   * Resolved absolute directory. One of these is recorded per directory the
   * declared probes **actually resolve to** — never the base a probe might have
   * ignored by naming its own absolute `cwd`/`repo`, since a receipt describing
   * a tree nothing ran in is the #579 mislabel wearing a new hat.
   */
  dir: string;
  /** HEAD of that directory **as of before the probes ran**, when it is a git tree with a commit. */
  head?: string;
  /** `git status` non-empty there, again before the run — probes may write. Absent when it is not a readable git tree. */
  dirty?: boolean;
}

export interface CloseReceipt {
  /** `abandoned`: the work was deliberately not done (node #1158). Absent for a normal gated close. */
  kind?: "abandoned";
  /** Must match the node's attached checkpoint — one work item, one completion gate. */
  checkpointId: string;
  closedBy: string;
  /** The node autonomy at the authoritative close write. */
  autonomy?: WorkGraphAutonomy;
  /** ISO timestamp. */
  at: string;
  /** Backend-derived hash of the close-gated node fields, rendered into the receipt. */
  gatedNodeHash?: string;
  /**
   * The **human-readable half** of the close: why this node resolved the way it
   * did, in prose (#556).
   *
   * Carried on the receipt rather than posted as a comment of its own so that
   * both halves land in **one write**. Posted separately, the two orderings each
   * lose something: before the probes leaves an orphan resolution on a node whose
   * close then refuses, after them leaves a receipt whose prose failed to post.
   * Folded, neither state is reachable — which is what "two halves of one close"
   * has to mean if it means anything.
   *
   * Optional on the *type*, required by {@link assertClosable} unless the receipt
   * records a proposal, whose body already carries the prose. Optional here
   * because the exemption exists; a required field would make the exempt case
   * unrepresentable.
   */
  resolution?: string;
  /**
   * One line for the map's decision index — the compressed form of
   * {@link CloseReceipt.resolution}, written by the closer at close time.
   *
   * Stored on the receipt because the receipt is the only durable record a
   * close leaves: `soma graph decisions` derives the map's index from receipts,
   * and a gist living anywhere else would make the index a second authoritative
   * home. Optional — a receipt without one still indexes, it just points at the
   * node instead of summarising it.
   */
  gist?: string;
  /**
   * What closed this node — tool version and whether it ran from the dev tree
   * or an install, plus the tool tree's commit when resolvable.
   *
   * Exists because "merged" and "enforced" are different dates (§1 clause 5
   * puts enforcement in the installed binary): a gate shipped at noon binds
   * nothing until the install refreshes, and before this stamp the only way to
   * see which rules a receipt was produced under was to grep the installed
   * tree. Descriptive, never gated on — a stale tool writing an honest stamp
   * beats a stale tool refusing to say so.
   */
  closedWith?: string;
  /**
   * CI evidence for `auto` nodes: a GitHub check run whose `success` conclusion
   * only a GitHub App (GitHub Actions) can create. An issue editor who holds no
   * push/CI-trigger authority cannot mint or edit such a run, so citing one moves
   * completion from self-authored markdown to an immutable, API-verifiable fact.
   *
   * **Detection, not prevention.** Both the run id and the head SHA are supplied
   * by the closer, so a collaborator who *can* push and trigger CI can still mint
   * a passing run on a trivial commit and cite it. The binding refuses the
   * fabricated-run forgery (the common, issue-only-editor case); it does not
   * replace checkpoint-owned verification of what the probes actually ran against.
   */
  ci?: { checkRunId: string; headSha: string };
  evidence: readonly CloseEvidence[];
  probeResults: readonly ProbeResult[];
  /**
   * Every distinct tree the declared probes ran in, described as of *before*
   * the run. Empty or absent when nothing directory-bound ran — no probes at
   * all, or `url` probes only, which test a host and no checkout.
   */
  probeTrees?: readonly ProbeTree[];
  attestation: AttestationState;
  attestationFacts?: AttestationFacts;
}

/**
 * The store seam (§2.5): pure I/O, no contract logic. The tracker is the *sole*
 * authoritative store for topology, claims, and status; soma-home holds at most
 * a disposable derived cache and `nodeId` references, and no sync contract
 * exists (#491).
 *
 * A graph records its backend at creation and lives there forever; moving is a
 * one-way export into a fresh graph.
 */
export interface RehomeSelection {
  readonly parent: NodeRef;
  /** Store-private, operation-scoped hydration. Never persisted or user input. */
  readonly context?: unknown;
}

/** How a store creates a node. */
export interface CreateNodeOptions {
  /**
   * Validate `spec.parent` and derive what it decides (type, project), but write
   * no membership edge: the caller attaches later through
   * {@link GraphStore.attachToParent}. A node is reachable from its root only
   * through that edge, so a node created this way stays off every frontier
   * until it is attached (#740).
   */
  readonly detached?: boolean;
}

/** What writing a set of blocking edges did: every edge is tried, so one failure never strands the rest. */
export interface EdgeWrites {
  written: string[];
  failed: { id: string; reason: string }[];
}

/**
 * What {@link WorkGraph.createNode} did. It resolves even when the wiring is
 * incomplete, because the node exists either way and the caller needs its id
 * to repair it. **A caller must check `attached`:** `false` means the node is
 * unattached (no membership edge, so in no subtree, on no frontier, and
 * invisible to `audit`), and only the caller can tell anyone it is there.
 */
export interface CreatedNode extends NodeRef {
  rehomedFrom?: NodeRef;
  rehomedTo?: NodeRef;
  edges: EdgeWrites;
  /** True when the node sits where it was asked to (always, for a create with no parent). */
  attached: boolean;
  /** Why the attach itself failed, after every edge landed. */
  attachError?: string;
}

export interface LabeledNode {
  id: string;
  author: string;
  body: string;
}

export interface GraphReadOptions {
  /** False omits currentCloseReceipt enrichment (and its comment reads). Defaults to the store's usual read behaviour. */
  includeCurrentCloseReceipt?: boolean;
}

export interface GraphStore<TStoreData extends StoreCreationData = StoreCreationData> {
  /** Backend capability, not a per-receipt verdict — see {@link AttestationCapability}. */
  readonly attestation: AttestationCapability;
  /** Store-native re-home policy. The core only applies the selected parent. */
  selectRehomeParent?(requested: NodeState): Promise<RehomeSelection | undefined>;
  /**
   * The identity this session acts as **on this store's forge** (#537 D2). One
   * session can be `jcfischer` on GitHub and `jens-christian.fischer` on GitLab,
   * so the identity is the store's to name, never a process-wide fact.
   */
  actingIdentity(): Promise<string>;
  /**
   * §3.2 conjunct 2, **per backend** (#537 D2): the store runs its own forge's
   * probe set, scoped to its host. A GitHub token cannot forge a GitLab award, so
   * a close on one forge never probes the other's credentials — and a check
   * shaped for one forge must never run against the other, where it would find
   * nothing and report clean while the real credential sits somewhere it did not
   * look.
   *
   * May lower `attestation`, never raise it on its own. A store that cannot
   * check reports `checked: false`, which reads as unconfined.
   */
  checkConfinement(): Promise<ConfinementResult>;
  /** Parse this store's optional creation capability from untrusted CLI/API input. */
  parseCreateData?(value: unknown): TStoreData;
  /** Store assigns the id. Callers reach this through {@link WorkGraph.createNode}, which validates first. */
  createNode(spec: CreateNodeSpec<TStoreData>, rehome?: RehomeSelection, options?: CreateNodeOptions): Promise<NodeRef>;
  /** Write the membership edge a `detached` create left out. Callers reach this through {@link WorkGraph.attach} or {@link WorkGraph.createNode}. */
  attachToParent(child: NodeRef, parent: NodeRef): Promise<void>;
  addBlockingEdge(blocker: NodeRef, blocked: NodeRef): Promise<void>;
  readNode(ref: NodeRef, options?: GraphReadOptions): Promise<NodeState>;
  /**
   * All open membership roots in this store's repo whose typed block serves
   * the goal ID. A root has no membership parent. Every returned state is
   * current; index-based discovery must re-read candidates (§2.4).
   *
   * Complete all pages or reject, never return a partial list. Failed reads
   * reject with an error naming the repo, rather than reporting no roots.
   * Absent on backends that cannot discover roots; absence is not an empty list.
   */
  listOpenRoots?(serves: string): Promise<NodeState[]>;
  /**
   * Every open typed node in this store's repo, whatever map it sits under, with
   * the probes it declares (node #1107). Complete all pages or reject. Absence
   * means unsupported, never "no nodes declare probes".
   */
  listOpenNodeProbes?(): Promise<OpenNodeProbes[]>;
  /**
   * Find bodies containing an exact marker anywhere in this repo, including
   * closed and unattached nodes. Read live, paginate completely, and reject on
   * any failed read: a false negative could make a retry create a duplicate.
   * Absence means unsupported, never an empty result.
   */
  findNodesByBodyMarker?(marker: string): Promise<NodeState[]>;
  /** A root file's text on the default branch; undefined only when absent, any other failure rejects. Absence of the method means unsupported. */
  readDefaultBranchFile?(repoPath: string, file: string): Promise<string | undefined>;
  /**
   * Every node carrying the label and opened by the author, open and closed,
   * with its API author and its prose body (node block removed). Complete all
   * pages or reject. Absence means unsupported, never an empty result.
   */
  listNodesByLabel?(label: string, author: string): Promise<LabeledNode[]>;
  /**
   * One bounded page of this repository's nodes (node #1155), optionally scoped
   * to one node's membership subtree.
   *
   * **A page, never the list.** At most `limit` rows are returned, and `next`
   * continues from exactly where the page stopped: it is null only when this
   * page ends the listing, so a caller pages until null and never re-reads a
   * row. The cursor is opaque — each backend defines it, and a cursor from
   * another store or another root refuses rather than restarting silently.
   *
   * **Complete or reject.** A failed forge read rejects, naming the repo. An
   * empty page and a failed read are different answers, and a caller that
   * cannot tell them apart would report a forge outage as "no nodes".
   *
   * Absence means unsupported, never "this repo is empty".
   */
  listNodes?(request: NodeListRequest): Promise<NodeListPage>;
  /**
   * Every node in the root's membership **subtree**, at any depth, in
   * depth-first pre-order, each reported at its **current** state.
   *
   * **The subtree, not the direct children** (#557). Depth records where a node
   * came from; it never decides whether the frontier reports it. Doctrine puts
   * scaffold below its spawning node, and a one-level walk turned that into
   * invisibility — worse, into invisibility that arrives exactly when the parent
   * closes and the scaffold becomes takeable. Gating is what a blocking edge
   * means and past-the-destination is what a close means; neither is a depth.
   *
   * **This read confirms** (#576). §2.4 once required {@link WorkGraph.frontier}
   * to re-fetch every candidate, a rule written when discovery was assumed to be
   * a lagging search index. Where discovery is already a live read of the
   * authoritative store, the second read buys nothing and costs coherence: N
   * sequential fetches report a state smeared across however long they take,
   * where one traversal is a single observation. A backend that *does* discover
   * through a stale index still owes the second read — internally, before
   * returning — because the obligation attaches to the staleness, not to the
   * ceremony.
   *
   * Three obligations on an implementation:
   *
   * - **Report closed nodes too, and descend through them.** Filtering is the
   *   contract layer's job. Pruning a closed *node* and pruning its *subtree*
   *   are different acts, and scaffold below a closed parent is the common case.
   * - **Never truncate in silence.** A subtree larger than one request returns
   *   must be detected and completed. A false negative is the direction §2.4
   *   cannot recover, so a short list that reads complete is the one failure
   *   this seam must not produce.
   * - **Every returned state must be whole.** A short `assignees` or `blockedBy`
   *   read would make a claimed node look unclaimed or a blocked node look
   *   takeable — now false *positives*, since nothing re-checks downstream.
   *
   * `parent` is expected on every node but the root's own children, where it is
   * the root: a walk knows the edge it arrived on, so reporting it costs nothing.
   *
   * A backend whose membership relation is only ever one level deep still
   * implements this honestly — its subtree of `root` *is* `root`'s members, and
   * pre-order over a single level is their order. What no backend may do is
   * return everything it holds: the result is scoped to the root's membership,
   * so a store that cannot express membership at all cannot implement this
   * seam, and a flat dump is a wrong answer rather than a degenerate one.
   */
  readSubtree(root: NodeRef, options?: GraphReadOptions): Promise<NodeState[]>;
  /** Assigns, then re-reads (no compare-and-swap exists on GitHub) and applies {@link resolveClaimRace}. */
  claim(ref: NodeRef, identity: string): Promise<ClaimResult>;
  /**
   * Identity-bound self-release: removes the acting identity from the node's
   * assignee set (the same DELETE the claim-race loser performs), so a walker
   * can abandon its own claim without a raw tracker write. Never removes a
   * different identity; releasing a claim you do not hold is a no-op.
   */
  release(ref: NodeRef, identity: string): Promise<ReleaseResult>;
  postComment(ref: NodeRef, body: string): Promise<CommentRef>;
  /**
   * Re-read a comment for its API author field. The HITL close path needs the
   * *proposal's* author to evaluate §3.2 conjunct 3, and the two-phase close
   * spans two process invocations — so the author has to come back from the
   * backend rather than be carried on the command line, where it would be
   * caller-authored and therefore exactly the evidence class the conjunct
   * rejects. (Seam addendum, same class as `CreateNodeSpec.body`/`parent` on #497.)
   */
  readComment(ref: CommentRef): Promise<CommentRef>;
  readCommentReactions(ref: CommentRef): Promise<Reaction[]>;
  /**
   * Every comment on a node, in posting order, bodies included. The read half of
   * what {@link postComment} writes — `audit` needs it to tell a gated close
   * from a tracker-side one (#588's auto-close), and `decisions` reads the gist
   * out of the receipt it finds.
   */
  listComments(ref: NodeRef): Promise<NodeComment[]>;
  /** Optional bulk read: one complete, posting-ordered comment list per ref, in input order. Never truncate or omit an unreadable node. */
  listCommentsBatch?(refs: readonly NodeRef[]): Promise<NodeComment[][]>;
  /**
   * The node's raw body, exactly as stored — node block included, nothing
   * stripped. The write path's counterpart below splices a marked section, and a
   * splice over a *decoded* body would re-write the node block from parsed
   * state, silently normalising what it did not mean to touch.
   */
  readRawBody(ref: NodeRef): Promise<string>;
  /** Replace the node's raw body wholesale. Callers splice; the store writes. */
  writeRawBody(ref: NodeRef, body: string): Promise<void>;
  /** Atomic title/body content update; graph core preserves metadata first. */
  editContent?(ref: NodeRef, changes: { title?: string; body?: string }): Promise<void>;
  close(ref: NodeRef, receipt: CloseReceipt, expectedGatedNodeHash?: string): Promise<void>;
}
