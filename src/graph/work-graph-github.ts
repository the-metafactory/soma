import { assertGraphRead, assertGraphWrite, permitsGraphRead, scopeNodeState, validateGraphReadScope, type GraphReadScope } from "./work-graph-read-scope";
/**
 * GitHub backend for the work graph (`docs/work-graph.md` §2.5, #497).
 *
 * Day-one store: tracker issues *are* the graph surface (§5). Topology rides on
 * GitHub's native relationships — sub-issues for membership, issue dependencies
 * for blocking — so the frontier renders in the tracker's own UI and a human can
 * read the graph without soma installed.
 *
 * The typed part of a node (autonomy, probes, checkpoint, budget) rides in an
 * HTML-comment block in the issue body: invisible when rendered, readable in
 * raw markdown, and the tracker never becomes a typed database (§5). An issue
 * with no block is a hand-authored ticket — reported fail-safe as `approve`
 * with no probes, never `auto`.
 *
 * I/O only. Every rule (validation, cycle rejection, frontier confirmation,
 * close gating) lives in {@link WorkGraph}.
 */

import {
  WorkGraphError,
  decodeRepoFileContent,
  parseNodeSpec,
  renderCloseReceipt,
  isStructurallyValidCloseReceipt,
  isAbandonedReceipt,
  hashGatedNodeFields,
  resolveClaimRace,
  toNode,
  type AttestationCapability,
  type BlockingRef,
  type ClaimResult,
  type CloseReceipt,
  type CommentRef,
  type CreateNodeOptions,
  type CreateNodeSpec,
  type GraphStore,
  type LabeledNode,
  type GraphReadOptions,
  type NodeComment,
  type NodeListPage,
  type NodeListRequest,
  type NodeListing,
  type NodeListState,
  type NodeRef,
  type NodeState,
  type NodeStatus,
  type OpenNodeProbes,
  type Reaction,
  type RehomeSelection,
  type ReleaseResult,
  type WorkGraphNode,
  type ConfinementProbeRecord,
  type ConfinementResult,
} from "./work-graph";
import { decodeNodeBlock, encodeNodeBlock } from "./work-graph-node-block";
import { envWithoutTokens, type ConfinementDeps } from "./work-graph-attestation";
import { limitConcurrency } from "./limit-concurrency";
import { countGraphTransport } from "./work-graph-calls";
import { runCommand } from "./work-graph-probes";
import {
  assertNodeListRequest,
  decodeNodeListCursor,
  encodeNodeListCursor,
  pageNodeListings,
  readCursorField,
  toNodeListing,
} from "./work-graph-list";
import { GITHUB_DOTCOM, gitHubNodeId, parseLocatedNodeId, sameStore, validateRepoRef } from "./work-graph-ref";

export interface GitHubApiRequest {
  method: "GET" | "POST" | "PUT" | "PATCH" | "DELETE";
  /** API path without a leading slash, e.g. `repos/owner/name/issues/1`. */
  path: string;
  body?: Record<string, unknown>;
  paginate?: boolean;
}

/** The one seam the backend needs — makes the store testable without a network or a tracker. */
export type GitHubApiTransport = (request: GitHubApiRequest) => Promise<unknown>;

export interface GhCliTransportOptions {
  binary?: string;
  cwd?: string;
  /**
   * The GitHub host every call names. The store always sets it, github.com
   * included: unnamed, `gh` falls back to an ambient `GH_HOST`, and the store
   * would write to a different host than the ref and the receipt name.
   */
  hostname?: string;
}

/** Build the `gh api` argv once so pagination semantics are unit-testable. */
export function ghApiArgs(request: GitHubApiRequest, hostname?: string): string[] {
  const args = ["api", "--method", request.method, request.path];
  if (hostname !== undefined) args.push("--hostname", hostname);
  if (request.paginate === true) args.push("--paginate", "--slurp");
  if (request.body !== undefined) args.push("--input", "-");
  return args;
}

/** Decode one `gh api` response, flattening the page arrays emitted by `--slurp`. */
export function parseGhApiOutput(stdout: string, request: GitHubApiRequest): unknown {
  const trimmed = stdout.trim();
  if (trimmed.length === 0) return null;
  try {
    const parsed = JSON.parse(trimmed) as unknown;
    if (request.paginate === true && Array.isArray(parsed) && parsed.every((page) => Array.isArray(page))) {
      return parsed.flat();
    }
    return parsed;
  } catch {
    throw new WorkGraphError("backend", `gh api ${request.method} ${request.path} returned unparseable JSON`);
  }
}

/**
 * Default transport: shell out to `gh api`.
 *
 * `gh` owns credential resolution, which is the point — the identity a session
 * acts as is a deployment fact (§5), not something soma re-implements. Sessions
 * run with `GH_TOKEN` set to the agent PAT; what else a session can *reach* is
 * the confinement question (#511), decided outside this module.
 */
export function createGhCliTransport(options: GhCliTransportOptions = {}): GitHubApiTransport {
  const binary = options.binary ?? "gh";
  return async (request: GitHubApiRequest): Promise<unknown> => {
    const args = ghApiArgs(request, options.hostname);

    const proc = Bun.spawn([binary, ...args], {
      stdin: request.body === undefined ? "ignore" : new TextEncoder().encode(JSON.stringify(request.body)),
      stdout: "pipe",
      stderr: "pipe",
      ...(options.cwd === undefined ? {} : { cwd: options.cwd }),
    });
    const [stdout, stderr, exitCode] = await Promise.all([
      new Response(proc.stdout).text(),
      new Response(proc.stderr).text(),
      proc.exited,
    ]);
    if (exitCode !== 0) {
      throw new WorkGraphError(
        "backend",
        `gh api ${request.method} ${request.path} failed (exit ${exitCode}): ${stderr.trim()}`,
      );
    }
    return parseGhApiOutput(stdout, request);
  };
}

function isGraphQLRateLimitError(error: unknown): boolean {
  return (
    error instanceof WorkGraphError &&
    error.code === "backend" &&
    /(?:API\s+)?rate limit (?:already )?exceeded|\bRATE_LIMITED\b/i.test(error.message)
  );
}

function assertGraphQLSuccess(response: Record<string, unknown>, context: string): void {
  if (response.errors === undefined) return;
  const errors = asArray(response.errors, context);
  if (errors.length === 0) return;
  const details = errors.map((entry) => {
    const error = asRecord(entry, context);
    const message = typeof error.message === "string" ? error.message : "Unknown GraphQL error";
    return typeof error.type === "string" ? `${error.type}: ${message}` : message;
  }).join("; ");
  throw new WorkGraphError("backend", `${context}: GraphQL returned errors: ${details}`);
}

function isMissingRestResource(error: unknown): boolean {
  return (
    error instanceof WorkGraphError &&
    error.code === "backend" &&
    /(?:HTTP\s+)?(?:404|410)\b|\bNot Found\b|\bGone\b/i.test(error.message)
  );
}

export interface GitHubGraphStoreOptions {
  readScope?: GraphReadScope;
  /** `owner/name`. A graph records its backend at creation and lives there forever (§2.5). */
  repo: string;
  /** The GitHub host (#536 D1). Defaults to `github.com`, and must be it: any other host refuses (GHES is out of scope until a host allow-list exists). */
  host?: string;
  transport?: GitHubApiTransport;
  /** Conjunct 2's environment, injectable so a test never probes the developer's real credentials. */
  confinement?: ConfinementDeps;
}

function defaultConfinementDeps(): ConfinementDeps {
  return { runCommand, env: process.env, platform: process.platform, now: () => new Date() };
}

/** Credential-bearing environment variables the `gh` probe set strips before probing. */
const GH_TOKEN_ENV_KEYS = ["GH_TOKEN", "GITHUB_TOKEN", "GH_ENTERPRISE_TOKEN", "GITHUB_ENTERPRISE_TOKEN"] as const;

/**
 * Logins `gh auth status` reports. Both output shapes are matched — `account
 * <login>` (current) and `as <login>` (older) — because a parser that silently
 * matches neither reports an empty reachable set, which reads as *isolated* and
 * would raise attestation on a parse failure.
 */
export function parseAuthStatusLogins(output: string): string[] {
  const logins = new Set<string>();
  for (const match of output.matchAll(/(?:account|as)\s+([A-Za-z0-9][A-Za-z0-9-]*)/gu)) {
    logins.add(match[1]);
  }
  return [...logins].sort();
}

/**
 * GitHub's conjunct-2 probe set (§3.2), run with the token env stripped: `gh
 * auth status`, `gh auth token`, and (on darwin) a direct read of the `gh`
 * keychain item — the three ways #496's own probe script reached the principal's
 * credential.
 *
 * Every probe names the store's host, github.com included. Left unnamed, `gh`
 * falls back to an ambient `GH_HOST`, so the check could answer for a different
 * host than the one the store writes to.
 */
export async function checkGitHubConfinement(deps: ConfinementDeps, host: string = GITHUB_DOTCOM): Promise<ConfinementResult> {
  const env = envWithoutTokens(deps.env, GH_TOKEN_ENV_KEYS);
  const at = deps.now().toISOString();
  const probes: ConfinementProbeRecord[] = [];
  const reachable = new Set<string>();
  const keychainService = `gh:${host}`;

  const status = await deps.runCommand({ argv: ["gh", "auth", "status", "--hostname", host], timeoutSec: 30, env });
  const statusOutput = `${status.stdout}\n${status.stderr}`;
  const logins = parseAuthStatusLogins(statusOutput);
  for (const login of logins) reachable.add(login);
  probes.push({
    name: `gh auth status --hostname ${host} (token env stripped)`,
    observed: `exit ${status.exitCode}; identities: ${logins.length > 0 ? logins.join(", ") : "none"}`,
  });

  const token = await deps.runCommand({ argv: ["gh", "auth", "token", "--hostname", host], timeoutSec: 30, env });
  const tokenReachable = token.exitCode === 0 && token.stdout.trim().length > 0;
  if (tokenReachable && logins.length === 0) {
    // A credential is reachable but unnamed — it still counts, and it must not
    // be swallowed just because the status parse came back empty.
    reachable.add("unidentified-credential");
  }
  probes.push({
    name: `gh auth token --hostname ${host} (token env stripped)`,
    observed: tokenReachable ? "printed a credential" : `refused (exit ${token.exitCode})`,
  });

  if (deps.platform === "darwin") {
    const keychain = await deps.runCommand({
      argv: ["security", "find-generic-password", "-s", keychainService],
      timeoutSec: 30,
      env,
    });
    const keychainReachable = keychain.exitCode === 0;
    if (keychainReachable) reachable.add(`keychain:${keychainService}`);
    probes.push({
      name: `security find-generic-password -s ${keychainService}`,
      observed: keychainReachable ? "keychain item readable" : `refused (exit ${keychain.exitCode})`,
    });
  }

  return { checked: true, reachableIdentities: [...reachable].sort(), at, probes };
}

interface GitHubIssue {
  number: number;
  /** Database id — what the sub-issue and dependency endpoints take, never the issue number. */
  id: number;
  title: string;
  body: string;
  status: NodeStatus;
  /** Closed as not planned: an abandoned node (node #1158). */
  abandoned?: boolean;
  updatedAt: string;
  author: string;
  assignees: string[];
  url?: string;
  /** `owner/name` the issue lives in, when the payload says — a blocker or parent may sit in a sibling repo (#749). */
  repo?: string;
  parent?: { number: number; repo?: string };
}

interface GitHubComment {
  id: number;
  author: string;
  url?: string;
}

function asRecord(value: unknown, context: string): Record<string, unknown> {
  if (typeof value !== "object" || value === null || Array.isArray(value)) {
    throw new WorkGraphError("backend", `${context}: expected an object from the GitHub API`);
  }
  return value as Record<string, unknown>;
}

function asArray(value: unknown, context: string): unknown[] {
  if (!Array.isArray(value)) {
    throw new WorkGraphError("backend", `${context}: expected an array from the GitHub API`);
  }
  return value;
}

function readNumber(record: Record<string, unknown>, key: string, context: string): number {
  const value = record[key];
  if (typeof value !== "number") {
    throw new WorkGraphError("backend", `${context}: "${key}" missing from the GitHub response`);
  }
  return value;
}

function readLogin(value: unknown): string {
  if (typeof value !== "object" || value === null) return "";
  const login = (value as Record<string, unknown>).login;
  return typeof login === "string" ? login : "";
}

function readUpdatedAt(value: unknown, context: string): string {
  if (typeof value !== "string"
    || !/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d+)?(?:Z|[+-]\d{2}:\d{2})$/u.test(value)
    || !Number.isFinite(Date.parse(value))) {
    throw new WorkGraphError("backend", `${context}: missing or invalid API update time`);
  }
  return value;
}

/**
 * The `owner/name` an issue payload says it lives in: REST carries
 * `repository_url` (and sometimes `repository.full_name`), GraphQL
 * `repository.nameWithOwner`. Undefined when the payload names none, which the
 * caller reads as the store's own repo — the only answer before #749.
 */
function readIssueRepo(record: Record<string, unknown>): string | undefined {
  const repository = typeof record.repository === "object" && record.repository !== null ? (record.repository as Record<string, unknown>) : undefined;
  const named = repository?.nameWithOwner ?? repository?.full_name;
  if (typeof named === "string") return named;
  const url = record.repository_url;
  if (typeof url !== "string") return undefined;
  return /\/repos\/([^/]+\/[^/]+)$/u.exec(url)?.[1];
}

/**
 * The store-local id of an issue (#749), through {@link gitHubNodeId}: the
 * bare number in the store's own repo, `owner/name#N` in a sibling, which
 * {@link GitHubGraphStore.readPath} routes back to its own repo.
 */
function localIssueId(storeRepo: string, issue: { number: number; repo?: string }): string {
  return gitHubNodeId(storeRepo, issue.repo ?? storeRepo, issue.number);
}

/** Repository confinement shared by state reporting and writePath, not a permission probe. */
function isForeignRepo(repo: string | undefined, storeRepo: string): boolean {
  return repo !== undefined && repo.toLowerCase() !== storeRepo.toLowerCase();
}

function withRepo(repo: string | undefined): { repo?: string } {
  return repo === undefined ? {} : { repo };
}

function readIssue(value: unknown, context: string): GitHubIssue {
  const record = asRecord(value, context);
  const assignees = Array.isArray(record.assignees)
    ? record.assignees.map((entry) => readLogin(entry)).filter((login) => login.length > 0)
    : [];
  const parentRecord = typeof record.parent === "object" && record.parent !== null ? (record.parent as Record<string, unknown>) : undefined;
  const parent =
    typeof parentRecord?.number === "number" ? { number: parentRecord.number, repo: readIssueRepo(parentRecord) } : undefined;
  const repo = readIssueRepo(record);
  return {
    number: readNumber(record, "number", context),
    id: readNumber(record, "id", context),
    title: typeof record.title === "string" ? record.title : "",
    body: typeof record.body === "string" ? record.body : "",
    status: record.state === "closed" ? "closed" : "open",
    ...(record.state === "closed" && record.state_reason === "not_planned" ? { abandoned: true } : {}),
    updatedAt: readUpdatedAt(record.updated_at, context),
    author: readLogin(record.user),
    assignees,
    ...(typeof record.html_url === "string" ? { url: record.html_url } : {}),
    ...withRepo(repo),
    ...(parent === undefined ? {} : { parent }),
  };
}

// --- the membership subtree (#557) ------------------------------------------

/**
 * One entry per nested `subIssues` level in the walk query; the value is that
 * level's page size. Depth and width are round-trip tuning only — a subtree
 * that outgrows them is *detected* (see {@link SubtreeNode.childrenTruncated})
 * and completed by a follow-up query, so no shape of graph can read short.
 *
 * ## Two independent budgets
 *
 * GitHub rejects a query whose worst-case node count exceeds **500 000**, and
 * separately charges its primary GraphQL quota from the connection expansion.
 * A query can pass the former while rapidly exhausting the latter: the old
 * `50/25/10` shape was valid at 440 330 nodes but predicted 414 primary points,
 * allowing only twelve successful subtree calls in a 5 000-point hour.
 *
 * A node costs `1 + ASSIGNEE_PAGE + BLOCKER_PAGE` = **31** — its own slot plus
 * its two connections — while the primary point estimate counts three
 * connections per visited position: `subIssues`, `assignees`, and `blockedBy`.
 * With the shipped `20/3/3` shape:
 *
 * ```
 *   node limit = 20×31 + 60×31 + 180×31 + 180 + 30 = 8 270
 *   primary connection requests = 3×(1 + 20 + 60 + 180) = 783
 *   predicted primary points = round(783 / 100) = 8
 * ```
 *
 * Width and depth remain round-trip tuning, not correctness limits: short
 * levels are detected and re-rooted below. Any new connection in NODE_FIELDS
 * must update `NODE_CONNECTION_COUNT` and re-open both calculations.
 */
const SUBTREE_PAGE_SIZES = [20, 3, 3] as const;
const NODE_CONNECTION_COUNT = 2;
const SUBTREE_PRIMARY_RATE_POINT_BUDGET = 10;

/** GitHub's documented primary-cost estimate: unique connection requests / 100, rounded. */
export function estimateSubtreeQueryPrimaryRatePoints(pageSizes: readonly number[]): number {
  let positions = 1;
  let connectionRequests = NODE_CONNECTION_COUNT + 1;
  for (const size of pageSizes) {
    if (!Number.isInteger(size) || size < 1) throw new TypeError("subtree page sizes must be positive integers");
    positions *= size;
    connectionRequests += positions * (NODE_CONNECTION_COUNT + 1);
  }
  return Math.max(1, Math.round(connectionRequests / 100));
}

export const SUBTREE_QUERY_PRIMARY_RATE_POINTS = estimateSubtreeQueryPrimaryRatePoints(SUBTREE_PAGE_SIZES);
if (SUBTREE_QUERY_PRIMARY_RATE_POINTS > SUBTREE_PRIMARY_RATE_POINT_BUDGET) {
  throw new Error(
    `subtree GraphQL query predicts ${SUBTREE_QUERY_PRIMARY_RATE_POINTS} primary points, budget is ${SUBTREE_PRIMARY_RATE_POINT_BUDGET}`,
  );
}

/** Per-node connection widths. Short reads on either are detected — see {@link SubtreeNode.stateTruncated}. */
const ASSIGNEE_PAGE = 10;
const BLOCKER_PAGE = 20;

/**
 * Everything {@link NodeState} carries, for one node (#576).
 *
 * The frontier used to re-read each candidate through `readNode` — three `gh`
 * spawns apiece at ~600ms each, which was the entire cost of the read path.
 * Selecting the same fields inside the walk collapses that to nothing: the
 * subtree arrives already confirmed. `parent` is deliberately absent, because
 * the walk *knows* it — a node's parent is whoever it was reached from, so
 * asking the API would be paying for an answer already in hand.
 *
 * **Every connection here carries `totalCount`.** A short `assignees` page
 * would make a claimed node look unclaimed and a short `blockedBy` page would
 * make a blocked node look takeable — both are false *positives* on the
 * frontier, which is the direction §2.4 says a reader cannot detect for itself.
 *
 * **The trade, stated:** this hydrates every node traversed, including the
 * closed history the frontier will discard, and `body` dominates the payload —
 * 57KB for map #495's 21-node subtree.
 *
 * The alternative is a narrow traversal plus a second call hydrating only the
 * survivors: one round trip when the frontier is empty, two whenever it is not,
 * against one either way here. The narrow pass cannot be very narrow, since the
 * predicate needs `state`, `assignees` and `blockedBy` — what one pass
 * over-fetches is `title`, `url` and `body` for discarded nodes.
 *
 * Measured on map #495, one pass costs 929ms where the old shape cost 9 606ms.
 * That is one map, and the honest limit of the claim: this scales with *closed*
 * history, which only grows, so a much larger map pays more payload for the same
 * few frontier nodes. Nothing here establishes where that crosses over — revisit
 * when payload rather than round trips is what a real map is paying.
 */
const NODE_FIELDS = `number title state body updatedAt url databaseId repository{nameWithOwner} author{login} assignees(first:${ASSIGNEE_PAGE}){totalCount nodes{login}} blockedBy(first:${BLOCKER_PAGE}){totalCount nodes{number state stateReason repository{nameWithOwner}}}`;

// Scan the live repo connection, not search (which has index lag and a result
// cap). Hydrate only goal candidates; totalCount proves the scan is complete.
const OPEN_ROOTS_QUERY = `query($owner:String!,$name:String!,$after:String){repository(owner:$owner,name:$name){issues(first:100,states:[OPEN],orderBy:{field:CREATED_AT,direction:ASC},after:$after){totalCount pageInfo{hasNextPage endCursor} nodes{number title body}}}}`;

/** A node in the walk: its confirmed state, its children, and what arrived short. */
interface SubtreeNode {
  state: NodeState;
  children: SubtreeNode[];
  /**
   * The children in hand are not all of them — the level hit its page size, or
   * this node sits on the bottom row where only a count was fetched. Either way
   * the walk must ask again rather than report what it happens to hold.
   */
  childrenTruncated: boolean;
  /**
   * `assignees` or `blockedBy` came back short, so this node's *state* is not
   * trustworthy even though its identity is. Repaired by a direct `readNode`,
   * whose REST paths paginate — the one place the old two-phase read is still
   * the right tool.
   */
  stateTruncated: boolean;
}

/**
 * The nested `subIssues` selection for one level and everything below it.
 *
 * The bottom row is a `totalCount`-only probe: it costs one node per parent and
 * answers the only question that matters there — *is there more?* Without it a
 * leaf and an unfetched subtree are indistinguishable, which is the silent
 * truncation this walk exists to avoid.
 */
function subtreeSelection(level: number): string {
  const size = SUBTREE_PAGE_SIZES.at(level);
  if (size === undefined) return "subIssues(first:1){totalCount}";
  return `subIssues(first:${size}){totalCount nodes{${NODE_FIELDS} ${subtreeSelection(level + 1)}}}`;
}

/**
 * The walk query. Only the **top** connection takes a cursor, and that
 * asymmetry is what makes the walk terminate correctly.
 *
 * A node whose children did not all arrive is re-fetched *as the root of its
 * own query*, where its children become the top connection and are therefore
 * paged to completion. Re-fetching it in place would be useless — the same
 * query with the same page size returns the same truncated set — so completion
 * by re-rooting is not an optimisation, it is the mechanism. Every re-root
 * strictly descends, so the recursion is bounded by the depth of the tree.
 */
function subtreeFields(after: string): string {
  return `${NODE_FIELDS} subIssues(first:${SUBTREE_PAGE_SIZES[0]},after:${after}){totalCount pageInfo{hasNextPage endCursor} nodes{${NODE_FIELDS} ${subtreeSelection(1)}}}`;
}

const SUBTREE_QUERY = `query($owner:String!,$name:String!,$number:Int!,$after:String){repository(owner:$owner,name:$name){issue(number:$number){${subtreeFields("$after")}}}}`;

const SUBTREE_BATCH_SIZE = 8;
const GITHUB_COMMENT_BATCH_SIZE = 100;

/**
 * GraphQL states are upper-case, and `state` also carries CLOSED-as-not-planned.
 * Anything that is not literally OPEN is closed to the walk — a policy worth
 * stating once, since the walk reads status at two levels and a drift between
 * them would silently change which nodes get reported.
 */
function readGraphQLStatus(record: Record<string, unknown>): NodeStatus {
  return record.state === "OPEN" ? "open" : "closed";
}

function readGraphQLAbandoned(record: Record<string, unknown>): { abandoned: true } | Record<string, never> {
  return record.state === "CLOSED" && record.stateReason === "NOT_PLANNED" ? { abandoned: true } : {};
}

/**
 * One page of the repo's nodes (`soma graph list`, node #1155), ordered by
 * creation so a page cursor never repeats or skips: `after` continues exactly
 * where the previous page stopped, and a new issue lands at the end instead of
 * shifting rows the caller already holds.
 *
 * `body` rides along because the free-form `kind` lives in the typed block and
 * has no second home: without it every row would cost another REST read for one
 * small string. Nothing else about the body is returned.
 */
const NODE_LIST_FIELDS = `number title state body updatedAt url repository{nameWithOwner} parent{number repository{nameWithOwner}}`;

function nodeListQuery(state: NodeListState): string {
  const states = state === "all" ? "[OPEN,CLOSED]" : state === "open" ? "[OPEN]" : "[CLOSED]";
  return `query($owner:String!,$name:String!,$limit:Int!,$after:String){repository(owner:$owner,name:$name){issues(first:$limit,states:${states},orderBy:{field:CREATED_AT,direction:ASC},after:$after){pageInfo{hasNextPage endCursor} nodes{${NODE_LIST_FIELDS}}}}}`;
}

/** The forge page cursor a listing's `next` carries, or a refusal for anything else. */
function readNodeListAfter(cursor: string, context: string): string {
  return readCursorField(decodeNodeListCursor(cursor, context), "after", context);
}

/**
 * One listing row from a GraphQL issue node.
 *
 * The typed block is decoded through {@link nodeFromIssue}, so a row's `kind` is
 * the same `kind` `soma graph node` reports for that issue, including its
 * fail-soft on an unreadable block; the row is then projected by
 * {@link toNodeListing}, the one projection both backends answer with. This
 * function only decodes the wire shape, so a change to the projection (the
 * parent-scoping rule, a new field) reaches GitHub and GitLab at once.
 */
function listingFromIssue(
  storeRepo: string,
  value: unknown,
  context: string,
  permitted: (ref: NodeRef) => boolean,
): NodeListing {
  const record = asRecord(value, context);
  const number = readNumber(record, "number", context);
  const title = typeof record.title === "string" ? record.title : "";
  const body = typeof record.body === "string" ? record.body : "";
  if (record.state !== "OPEN" && record.state !== "CLOSED") {
    throw new WorkGraphError("backend", `${context}: issue ${number} has an unreadable state`);
  }
  const { node, typed } = nodeFromIssue({ number, title, body });
  const parentRecord = typeof record.parent === "object" && record.parent !== null
    ? (record.parent as Record<string, unknown>)
    : undefined;
  const parent =
    parentRecord === undefined
      ? undefined
      : {
          id: localIssueId(storeRepo, {
            number: readNumber(parentRecord, "number", context),
            repo: readIssueRepo(parentRecord),
          }),
        };
  // Only the fields the projection reads are assembled: a listing is never a
  // hydrated state, so the rest of {@link NodeState} stays empty here.
  const state: NodeState = {
    ref: { id: localIssueId(storeRepo, { number, repo: readIssueRepo(record) }) },
    node,
    status: record.state === "OPEN" ? "open" : "closed",
    updatedAt: typeof record.updatedAt === "string" ? record.updatedAt : "",
    author: "",
    assignees: [],
    blockedBy: [],
    typed,
    ...(parent === undefined ? {} : { parent }),
    ...(typeof record.url === "string" ? { url: record.url } : {}),
  };
  return toNodeListing(state, permitted);
}

/** A connection read as `{totalCount, nodes}`, with the shortfall reported rather than swallowed. */
function readCountedNodes(
  value: unknown,
  context: string,
): { entries: unknown[]; truncated: boolean } {
  const record = asRecord(value, context);
  const totalCount = readNumber(record, "totalCount", context);
  const entries = asArray(record.nodes, context);
  return { entries, truncated: totalCount > entries.length };
}

/**
 * The one place a {@link NodeState} is assembled.
 *
 * Both read paths land here — `readNode` over REST and the subtree walk over
 * GraphQL — so a field added to `NodeState` has a single production site. Each
 * caller's job is only to decode its own wire shape into a {@link GitHubIssue}
 * plus blockers; the same argument as reusing `nodeFromIssue` for the typed
 * block, one level up: two assemblers would be two answers.
 */
function toNodeState(
  storeRepo: string,
  issue: GitHubIssue,
  blockedBy: readonly BlockingRef[],
  parent?: NodeRef,
): NodeState {
  const { node, typed, parseError, text } = nodeFromIssue(issue);
  const foreign = isForeignRepo(issue.repo, storeRepo);
  return {
    ref: { id: localIssueId(storeRepo, issue) },
    node,
    status: issue.status,
    updatedAt: issue.updatedAt,
    ...(foreign ? { writable: false } : {}),
    assignees: issue.assignees,
    blockedBy,
    author: issue.author,
    ...(parent === undefined ? {} : { parent }),
    ...(text.length === 0 ? {} : { body: text }),
    ...(issue.url === undefined ? {} : { url: issue.url }),
    typed,
    ...(parseError === undefined ? {} : { parseError }),
  };
}

/**
 * A walk node's own state — everything `readNode` would have returned except
 * `parent`, which the walk supplies from the edge it arrived on.
 */
function readSubtreeState(storeRepo: string, record: Record<string, unknown>): { state: NodeState; truncated: boolean } {
  const context = "subtree walk";
  const number = readNumber(record, "number", context);
  const assignees = readCountedNodes(record.assignees, context);
  const blockers = readCountedNodes(record.blockedBy, context);

  const issue: GitHubIssue = {
    number,
    id: typeof record.databaseId === "number" ? record.databaseId : 0,
    title: typeof record.title === "string" ? record.title : "",
    body: typeof record.body === "string" ? record.body : "",
    status: readGraphQLStatus(record),
    updatedAt: readUpdatedAt(record.updatedAt, context),
    author: readLogin(record.author),
    assignees: assignees.entries.map((entry) => readLogin(entry)).filter((login) => login.length > 0),
    ...(typeof record.url === "string" ? { url: record.url } : {}),
    ...withRepo(readIssueRepo(record)),
  };

  return {
    truncated: assignees.truncated || blockers.truncated,
    state: toNodeState(
      storeRepo,
      issue,
      blockers.entries.map((entry) => {
        const blocker = asRecord(entry, context);
        const located = { number: readNumber(blocker, "number", context), repo: readIssueRepo(blocker) };
        return { id: localIssueId(storeRepo, located), status: readGraphQLStatus(blocker), ...readGraphQLAbandoned(blocker) };
      }),
    ),
  };
}

function readSubtreeNode(storeRepo: string, value: unknown): SubtreeNode {
  const context = "subtree walk";
  const record = asRecord(value, context);
  const connection = record.subIssues;

  // The bottom row selects `totalCount` without `nodes`, so "no nodes key" is a
  // depth limit rather than a childless node — and both must recurse when the
  // count says there is something down there.
  const counted = connection === undefined || connection === null ? undefined : asRecord(connection, context);
  const totalCount = counted === undefined ? 0 : readNumber(counted, "totalCount", context);
  const children = Array.isArray(counted?.nodes)
    ? (counted.nodes as unknown[]).map((entry) => readSubtreeNode(storeRepo, entry))
    : undefined;
  const { state, truncated } = readSubtreeState(storeRepo, record);

  return {
    state,
    children: children ?? [],
    childrenTruncated: children === undefined ? totalCount > 0 : totalCount > children.length,
    stateTruncated: truncated,
  };
}

function readComment(value: unknown, context: string): GitHubComment {
  const record = asRecord(value, context);
  return {
    id: readNumber(record, "id", context),
    author: readLogin(record.user),
    ...(typeof record.html_url === "string" ? { url: record.html_url } : {}),
  };
}

/** The typed half of a node, as stored in the issue body. Title lives in the issue title; parent is a native edge. */

/**
 * An issue with no readable node block still has to answer `readNode` — the
 * dogfooding walk runs over hand-authored tickets. It reports as the most-gated
 * class with no probes: nothing declared how to check it by machine, so nothing
 * may close it by machine.
 */
function untypedNode(issue: Pick<GitHubIssue, "number" | "title" | "body">): WorkGraphNode {
  return { id: String(issue.number), title: issue.title, autonomy: "approve" };
}

function nodeFromIssue(issue: Pick<GitHubIssue, "number" | "title" | "body">): { node: WorkGraphNode; typed: boolean; parseError?: string; text: string } {
  const decoded = decodeNodeBlock(issue.body);
  if (decoded.raw === undefined) {
    return { node: untypedNode(issue), typed: false, text: decoded.text };
  }
  try {
    const block = asRecord(JSON.parse(decoded.raw) as unknown, "node block");
    const rawCompletion = block.completion;
    delete block.completion;
    const spec = parseNodeSpec({ ...block, title: issue.title });
    const node = toNode(String(issue.number), spec);
    if (rawCompletion === undefined) return { node, typed: true, text: decoded.text };
    const completion = asRecord(rawCompletion, "node completion");
    const fields = ["receiptCommentId", "checkpointId", "closer", "closedAt", "gatedNodeHash"] as const;
    if (fields.some((field) => typeof completion[field] !== "string")
      || !["auto", "propose", "approve"].includes(String(completion.autonomy))) {
      throw new WorkGraphError("invalid-node", "invalid persisted completion binding");
    }
    const autoProbeKeys = completion.autoProbeKeys;
    if (autoProbeKeys !== undefined && (!Array.isArray(autoProbeKeys) || autoProbeKeys.some((key) => typeof key !== "string"))) {
      throw new WorkGraphError("invalid-node", "invalid persisted completion probe keys");
    }
    const ciCheckRunId = completion.ciCheckRunId;
    const ciHeadSha = completion.ciHeadSha;
    if ((ciCheckRunId !== undefined && typeof ciCheckRunId !== "string") || (ciHeadSha !== undefined && typeof ciHeadSha !== "string")) {
      throw new WorkGraphError("invalid-node", "invalid persisted completion CI binding");
    }
    // eslint-disable-next-line @typescript-eslint/non-nullable-type-assertion-style -- the ! form this rule asks for is forbidden by no-non-null-assertion
    return { node: { ...node, completion: { receiptCommentId: completion.receiptCommentId as string, checkpointId: completion.checkpointId as string, autonomy: completion.autonomy as WorkGraphNode["autonomy"], closer: completion.closer as string, closedAt: completion.closedAt as string, gatedNodeHash: completion.gatedNodeHash as string, ...(autoProbeKeys === undefined ? {} : { autoProbeKeys: autoProbeKeys as string[] }), ...(ciCheckRunId === undefined ? {} : { ciCheckRunId: ciCheckRunId, ciHeadSha: ciHeadSha as string }) } }, typed: true, text: decoded.text };
  } catch (error) {
    // Visible state, never a silent downgrade: the node falls back to the
    // most-gated class AND says why.
    return {
      node: untypedNode(issue),
      typed: false,
      parseError: error instanceof Error ? error.message : String(error),
      text: decoded.text,
    };
  }
}

/** A store id naming an issue in the store's own repo: the bare number. */
const BARE_ISSUE_ID = /^[1-9]\d*$/u;

class GitHubGraphStore implements GraphStore {
  /** GitHub can attest comment and reaction authorship via its API (§2.5). Capability, not verdict. */
  readonly attestation: AttestationCapability = "verifiable";

  private readonly readScope?: GraphReadScope;
  private readonly repo: string;
  private readonly host: string;
  private readonly transport: GitHubApiTransport;
  /** Issue number → database id for nodes this store created detached, so their attach skips a re-read (#740). */
  private readonly detachedIds = new Map<string, number>();
  private readonly confinement: ConfinementDeps;

  constructor(options: GitHubGraphStoreOptions) {
    this.readScope = options.readScope === undefined ? undefined : validateGraphReadScope(options.readScope);
    // The ref grammar's own path rule, not a looser local one: `../x` must
    // never reach a `repos/…` API path.
    const checked = validateRepoRef({ forge: "github", host: options.host ?? GITHUB_DOTCOM, path: options.repo });
    // **github.com only**, enforced here so no entry point can skip it — the
    // barrel exports this constructor. A host is caller- and tracker-supplied
    // text, and `gh --hostname <host>` hands any non-github.com host the
    // session's `GH_ENTERPRISE_TOKEN` / `GITHUB_ENTERPRISE_TOKEN`: a
    // `github:attacker.example/x/y#1` pasted from an issue body would ship that
    // token to the attacker's `/api/v3`. GitHub Enterprise is out of scope until
    // an adopter-declared host allow-list exists (map #533).
    if (checked.host !== GITHUB_DOTCOM) {
      throw new WorkGraphError(
        "backend",
        `github:${checked.host}/${checked.path} names a GitHub Enterprise host. soma opens GitHub stores on github.com only until GHES hosts have an allow-list: a ref's host is untrusted text, and gh would send it the enterprise token.`,
      );
    }
    this.repo = checked.path;
    this.host = checked.host;
    this.transport = countGraphTransport("github", options.transport ?? createGhCliTransport({ hostname: this.host }));
    this.confinement = options.confinement ?? defaultConfinementDeps();
  }

  /**
   * The REST path of one issue **to read**. A store id is the bare number in
   * this repo, or `owner/name#N` for a node in a sibling repo (#749), the form
   * {@link localIssueId} produces: a blocker may live there, and reading it is
   * how its status, database id and cycle walk are resolved. Anything else
   * refuses rather than landing in a URL, where `#707` became a fragment.
   */
  private readPath(ref: NodeRef): string {
    const { repo, number } = this.checkedLocation(ref);
    return `repos/${repo}/issues/${number}`;
  }

  /** Where a readable id lives: this repo for a bare number, its own repo for `owner/name#N`. */
  private locate(ref: NodeRef): { repo: string; number: number } {
    if (BARE_ISSUE_ID.test(ref.id)) return { repo: this.repo, number: Number(ref.id) };
    const located = parseLocatedNodeId(ref.id);
    if (located?.sigil === "#") {
      return { repo: validateRepoRef({ forge: "github", host: this.host, path: located.path }).path, number: located.iid };
    }
    throw new WorkGraphError("invalid-node", `"${ref.id}" is not a GitHub node id: expected an issue number or owner/name#<number>.`);
  }

  /**
   * The REST path of one issue **to write**: this repo only. A store is one
   * repository, so a claim, comment, body rewrite, close or child never lands
   * on a sibling's node — enforced here rather than only in the CLI's target
   * resolution, because `readNode` hands back located ids in `blockedBy` and a
   * library caller could feed one straight into `claim` or `close`.
   */
  private writePath(ref: NodeRef): string {
    const { repo, number } = this.locate(ref);
    if (isForeignRepo(repo, this.repo)) {
      throw new WorkGraphError(
        "invalid-node",
        `"${ref.id}" is not a node in ${this.repo}: this store writes only to its own repository. A node in another repo can only be a blocker.`,
      );
    }
    return `repos/${this.repo}/issues/${number}`;
  }

  /** `contents` without a ref answers from the default branch. */
  async readDefaultBranchFile(repoPath: string, file: string): Promise<string | undefined> {
    const path = `repos/${validateRepoRef({ forge: "github", host: this.host, path: repoPath }).path}/contents/${encodeURIComponent(file)}`;
    const response = await this.transport({ method: "GET", path }).catch((error: unknown) => { if (isMissingRestResource(error)) return undefined; throw error; });
    return response === undefined ? undefined : decodeRepoFileContent(response, path);
  }

  /** `GET /user` — the login `gh` authenticates as, the same call `gh api user` made before the store owned it. */
  async actingIdentity(): Promise<string> {
    const user = asRecord(await this.transport({ method: "GET", path: "user" }), "actingIdentity");
    const login = user.login;
    if (typeof login !== "string" || login.length === 0) {
      throw new WorkGraphError("backend", "actingIdentity: GET /user returned no login");
    }
    return login;
  }

  /** The `gh` probe set (§3.2 conjunct 2), scoped to this store's host. */
  async checkConfinement(): Promise<ConfinementResult> {
    return await checkGitHubConfinement(this.confinement, this.host);
  }

  async createNode(spec: CreateNodeSpec, _rehome?: RehomeSelection, options: CreateNodeOptions = {}): Promise<NodeRef> {
    assertGraphWrite(this.readScope, "createNode");
    // Resolved before the issue exists: a parent outside this repo must refuse
    // the create, not strand an orphan issue after it.
    const parentPath = spec.parent === undefined ? undefined : this.writePath(spec.parent);
    const body = [spec.body ?? "", encodeNodeBlock(spec)].filter((part) => part.length > 0).join("\n\n");
    const created = readIssue(
      await this.transport({
        method: "POST",
        path: `repos/${this.repo}/issues`,
        body: {
          title: spec.title,
          body,
          // Write-only: GitHub's own index over the issue list. Never read back
          // — `readNode` derives `kind` and `autonomy` from the typed block, so
          // a label edited on the tracker changes what a human sees and nothing
          // a verb decides.
          ...(spec.labels === undefined || spec.labels.length === 0 ? {} : { labels: [...spec.labels] }),
        },
      }),
      "createNode",
    );
    if (parentPath !== undefined && options.detached !== true) await this.postSubIssue(parentPath, created.id);
    if (options.detached === true) this.detachedIds.set(String(created.number), created.id);
    return { id: String(created.number) };
  }

  async attachToParent(child: NodeRef, parent: NodeRef): Promise<void> {
    assertGraphWrite(this.readScope, "attachToParent");
    const parentPath = this.writePath(parent);
    // `sub_issues` keys on the database id, not the issue number. A detached
    // create already holds it; the `link --parent` repair reads it.
    const databaseId = this.detachedIds.get(child.id) ?? (await this.fetchIssue(child)).id;
    await this.postSubIssue(parentPath, databaseId);
    this.detachedIds.delete(child.id);
  }

  private async postSubIssue(parentPath: string, subIssueId: number): Promise<void> {
    await this.transport({
      method: "POST",
      path: `${parentPath}/sub_issues`,
      body: { sub_issue_id: subIssueId },
    });
  }

  /**
   * The blocker may live in a sibling repo (#749): its database id is read
   * where it lives, and the edge is written on the blocked node's repo.
   */
  async addBlockingEdge(blocker: NodeRef, blocked: NodeRef): Promise<void> {
    assertGraphWrite(this.readScope, "addBlockingEdge");
    const blockerIssue = await this.fetchIssue(blocker);
    await this.transport({
      method: "POST",
      path: `${this.writePath(blocked)}/dependencies/blocked_by`,
      // The dependency endpoint keys on the database id, not the issue number.
      body: { issue_id: blockerIssue.id },
    });
  }

  private allowed(ref: NodeRef): boolean {
    return permitsGraphRead(this.readScope, { forge: "github", host: this.host, path: this.locate(ref).repo });
  }

  private assertRepoReadable(): void {
    assertGraphRead(this.readScope, { forge: "github", host: this.host, path: this.repo });
  }

  private readApiId(id: string): string {
    if (!/^[1-9]\d*$/u.test(id)) throw new WorkGraphError("invalid-node", "Graph read requires a positive decimal API identifier");
    return id;
  }

  /**
   * The one owner of a comment's API path: the node must be readable and, under
   * a read scope, the comment id must be a positive decimal API id — checked
   * before any transport call, so a traversal id never reaches a request line.
   * An unscoped read keeps the id its caller supplied.
   */
  private commentPath(ref: CommentRef, subresource?: "reactions"): string {
    this.assertRepoReadable();
    this.checkedLocation({ id: ref.nodeId });
    const id = this.readScope === undefined ? ref.id : this.readApiId(ref.id);
    return `repos/${this.repo}/issues/comments/${id}${subresource === undefined ? "" : `/${subresource}`}`;
  }

  private checkedLocation(ref: NodeRef): { repo: string; number: number } {
    const location = this.locate(ref);
    assertGraphRead(this.readScope, { forge: "github", host: this.host, path: location.repo });
    return location;
  }

  private async scopedLinks(ref: NodeRef, relation: "parent" | "blockedBy" | "subIssues"): Promise<NodeRef[]> {
    const { repo, number } = this.checkedLocation(ref);
    const [owner, name] = repo.split("/");
    const refs: NodeRef[] = [];
    const cursors = new Set<string>();
    let after: string | null = null;
    for (let pageIndex = 0; pageIndex < 100; pageIndex += 1) {
      const selection = relation === "parent" ? "parent{number repository{nameWithOwner}}" : `${relation}(first:100,after:$after){nodes{number repository{nameWithOwner}} pageInfo{hasNextPage endCursor}}`;
      const query = `query($owner:String!,$name:String!,$number:Int!${relation === "parent" ? "" : ",$after:String"}){repository(owner:$owner,name:$name){issue(number:$number){${selection}}}}`;
      const response = asRecord(await this.transport({ method: "POST", path: "graphql", body: { query, variables: { owner, name, number, ...(relation === "parent" ? {} : { after }) } } }), "scoped graph links");
      if (response.errors !== undefined) throw new WorkGraphError("backend", "Scoped graph links unavailable");
      const data = asRecord(response.data, "scoped graph links data");
      const issue = asRecord(asRecord(data.repository, "scoped graph repository").issue, "scoped graph issue");
      const value = issue[relation];
      if (relation === "parent" && value === null) return [];
      const connection = asRecord(value, "scoped graph connection");
      const entries = relation === "parent" ? [connection] : asArray(connection.nodes, "scoped graph links");
      for (const entry of entries) {
        const record = asRecord(entry, "scoped graph link");
        const path = readIssueRepo(record);
        if (path === undefined) throw new WorkGraphError("backend", "Scoped graph link has no repository identity");
        const id = localIssueId(this.repo, { number: readNumber(record, "number", "scoped graph link"), repo: path });
        this.locate({ id });
        refs.push({ id });
      }
      if (relation === "parent") return refs;
      const page = asRecord(connection.pageInfo, "scoped graph page");
      if (page.hasNextPage === false) return refs;
      if (page.hasNextPage !== true || typeof page.endCursor !== "string" || cursors.has(page.endCursor) || cursors.size >= 100) throw new WorkGraphError("backend", "Scoped graph links have invalid or excessive pagination");
      after = page.endCursor;
      cursors.add(after);
    }
    throw new WorkGraphError("backend", "Scoped graph links exceed the pagination bound");
  }

  private async scopedSubtree(root: NodeRef, options: GraphReadOptions): Promise<NodeState[]> {
    this.checkedLocation(root);
    const issues: IssueMemo = new Map();
    const bounded = limitConcurrency(8);
    const seen = new Set<string>([root.id]);
    const children = new Map<string, NodeRef[]>();
    const states = new Map<string, NodeState>();
    // One claim per node, in level and sibling order: a node reachable by two
    // paths joins the walk where breadth-first discovery first met it, and the
    // read phase below never issues a second link query for it.
    const claim = (parent: NodeRef, subIssues: NodeRef[]): NodeRef[] => {
      const claimed = subIssues.filter((ref) => !seen.has(ref.id) && this.allowed(ref));
      for (const ref of claimed) seen.add(ref.id);
      children.set(parent.id, claimed);
      return claimed;
    };
    let level: { ref: NodeRef; parent: NodeRef }[] = claim(root, await this.scopedLinks(root, "subIssues"))
      .map((ref) => ({ ref, parent: root }));
    while (level.length > 0) {
      const reads = await Promise.all(level.map((entry) => bounded(async () => {
        const subIssues = await this.scopedLinks(entry.ref, "subIssues");
        const state = await this.scopedNodeState(entry.ref, options, { parent: entry.parent, subIssues, issues });
        return { ref: entry.ref, subIssues, state };
      })));
      const next: typeof level = [];
      for (const read of reads) {
        states.set(read.ref.id, read.state);
        for (const ref of claim(read.ref, read.subIssues)) next.push({ ref, parent: read.ref });
      }
      level = next;
    }
    // Assemble depth-first pre-order from the claimed tree, so read completion
    // order (and the bounded concurrency) never reorders the result.
    const ordered: NodeState[] = [];
    const pending: NodeRef[] = [...(children.get(root.id) ?? [])].reverse();
    while (pending.length > 0) {
      const ref = pending.pop();
      if (ref === undefined) break;
      const state = states.get(ref.id);
      if (state !== undefined) ordered.push(state);
      for (const child of [...(children.get(ref.id) ?? [])].reverse()) pending.push(child);
    }
    return ordered;
  }

  private async scopedNodeState(ref: NodeRef, options: GraphReadOptions, known: { parent?: NodeRef; subIssues?: NodeRef[]; issues?: IssueMemo }): Promise<NodeState> {
    const issue = await this.fetchIssue(ref, known.issues);
    const parent = known.parent ?? (await this.scopedLinks(ref, "parent")).at(0);
    const subIssues = known.subIssues ?? await this.scopedLinks(ref, "subIssues");
    const state = scopeNodeState(toNodeState(this.repo, issue, await this.fetchBlockers(ref, known.issues), parent === undefined ? undefined : { id: parent.id }), (target) => this.allowed(target), subIssues);
    return await this.withCloseReceipt(ref, issue, state, options);
  }

  private async withCloseReceipt(ref: NodeRef, issue: GitHubIssue, state: NodeState, options: GraphReadOptions): Promise<NodeState> {
    if (issue.status !== "closed" || options.includeCurrentCloseReceipt === false) return state;
    if (state.node.completion === undefined) return { ...state, currentCloseReceipt: false };
    return { ...state, currentCloseReceipt: await this.hasCurrentCloseReceipt(ref, issue, state.node.completion) };
  }

  async readNode(ref: NodeRef, options: GraphReadOptions = {}): Promise<NodeState> {
    if (this.readScope !== undefined) return await this.scopedNodeState(ref, options, {});
    const issue = await this.fetchIssue(ref);
    const parentId = issue.parent === undefined ? await this.fetchParentId(ref, issue.repo) : this.parentId(issue.parent, issue.repo);
    const state = toNodeState(this.repo, issue, await this.fetchBlockers(ref), parentId === undefined ? undefined : { id: parentId });
    return await this.withCloseReceipt(ref, issue, state, options);
  }

  async findNodesByBodyMarker(marker: string): Promise<NodeState[]> {
    this.assertRepoReadable();
    const context = `findNodesByBodyMarker in ${this.repo}`;
    if (marker.length === 0) throw new WorkGraphError("invalid-node", `${context}: marker must not be empty`);
    try {
      // The live issues endpoint has no search-index lag. The transport follows
      // every page; state=all includes a closed or detached partial creation.
      const issues = asArray(await this.transport({
        method: "GET",
        path: `repos/${this.repo}/issues?state=all&sort=created&direction=asc&per_page=100`,
        paginate: true,
      }), context);
      const matches: NodeState[] = [];
      for (const entry of issues) {
        const issue = asRecord(entry, context);
        if (issue.pull_request !== undefined) continue;
        if (issue.body !== null && typeof issue.body !== "string") {
          throw new WorkGraphError("backend", `${context}: missing issue body`);
        }
        if (typeof issue.body !== "string" || !issue.body.includes(marker)) continue;
        const number = readNumber(issue, "number", context);
        const state = await this.readNode({ id: String(number) }, { includeCurrentCloseReceipt: false });
        if (state.body?.includes(marker)) matches.push(state);
      }
      return matches;
    } catch (error) {
      throw new WorkGraphError("backend", `${context}: ${error instanceof Error ? error.message : String(error)}`);
    }
  }

  /**
   * One page of `soma graph list` (node #1155). Ordered by creation, so the
   * cursor continues where the page stopped and a newly filed issue lands at
   * the end rather than shifting rows the caller already holds.
   */
  async listNodes(request: NodeListRequest): Promise<NodeListPage> {
    assertNodeListRequest(request);
    if (!sameStore(request.repo, { forge: "github", host: this.host, path: this.repo })) {
      throw new WorkGraphError(
        "invalid-node",
        `this store lists only ${this.repo}; ${request.repo.path} is another repository`,
      );
    }
    this.assertRepoReadable();
    if (request.root !== undefined) {
      // Each page re-reads the subtree whole (see `pageNodeListings`): every row
      // is reported at its current state, at the cost of one traversal per page.
      const subtree = await this.readSubtree(request.root, { includeCurrentCloseReceipt: false });
      return pageNodeListings(request.root.id, subtree, request, (ref) => this.allowed(ref));
    }
    const context = `listNodes in ${this.repo}`;
    const [owner, name] = this.repo.split("/");
    const after = request.cursor === undefined ? null : readNodeListAfter(request.cursor, context);
    const response = asRecord(
      await this.transport({
        method: "POST",
        path: "graphql",
        body: { query: nodeListQuery(request.state), variables: { owner, name, limit: request.limit, after } },
      }),
      context,
    );
    if (response.errors !== undefined && asArray(response.errors, context).length > 0) {
      throw new WorkGraphError("backend", `${context}: GraphQL returned errors`);
    }
    const connection = asRecord(asRecord(asRecord(response.data, context).repository, context).issues, context);
    const nodes = asArray(connection.nodes, context).map((entry) =>
      listingFromIssue(this.repo, entry, context, (ref) => this.allowed(ref)),
    );
    if (nodes.length > request.limit) {
      throw new WorkGraphError("backend", `${context}: the forge returned ${nodes.length} rows for a ${request.limit}-row page`);
    }
    const pageInfo = asRecord(connection.pageInfo, context);
    if (pageInfo.hasNextPage === false) return { nodes, next: null };
    if (pageInfo.hasNextPage !== true || typeof pageInfo.endCursor !== "string" || pageInfo.endCursor.length === 0) {
      throw new WorkGraphError("backend", `${context}: unusable pagination cursor or hasNextPage`);
    }
    // An empty page that claims more nodes is not a page boundary; reporting it
    // would let a caller that stops on an empty page read a forge failure as
    // the end of a repo with no nodes.
    if (nodes.length === 0) {
      throw new WorkGraphError("backend", `${context}: an empty page reported more nodes; refusing a page that reads as the end`);
    }
    return { nodes, next: encodeNodeListCursor({ after: pageInfo.endCursor }) };
  }

  async listNodesByLabel(label: string, author: string): Promise<LabeledNode[]> {
    this.assertRepoReadable();
    const context = `listNodesByLabel ${JSON.stringify(label)} by ${JSON.stringify(author)} in ${this.repo}`;
    if (label.trim().length === 0 || label.includes(",")) {
      throw new WorkGraphError("invalid-node", `${context}: GitHub lists one non-empty label without commas`);
    }
    if (author.trim().length === 0) {
      throw new WorkGraphError("invalid-node", `${context}: the author is empty`);
    }
    try {
      const issues = asArray(await this.transport({
        method: "GET",
        path: `repos/${this.repo}/issues?labels=${encodeURIComponent(label)}&creator=${encodeURIComponent(author)}&state=all&per_page=100`,
        paginate: true,
      }), context);
      return issues.flatMap((entry) => {
        const issue = asRecord(entry, context);
        if (issue.pull_request !== undefined && issue.pull_request !== null) return [];
        if (issue.body !== null && typeof issue.body !== "string") {
          throw new WorkGraphError("backend", `${context}: missing issue body`);
        }
        const number = readNumber(issue, "number", context);
        return [{ id: String(number), author: readLogin(issue.user), body: decodeNodeBlock(issue.body ?? "").text }];
      });
    } catch (error) {
      if (error instanceof WorkGraphError) throw error;
      throw new WorkGraphError("backend", `${context}: ${error instanceof Error ? error.message : String(error)}`);
    }
  }

  async listOpenRoots(serves: string): Promise<NodeState[]> {
    this.assertRepoReadable();
    if (!/^G\d+$/u.test(serves)) {
      throw new WorkGraphError("invalid-node", `listOpenRoots in ${this.repo}: serves must be a G<n> goal ID`);
    }
    const context = `listOpenRoots in ${this.repo}`;
    try {
      const candidates: NodeRef[] = [];
      for (const issue of await this.pageOpenIssues(context)) {
        const decoded = nodeFromIssue(issue);
        if (decoded.typed && decoded.node.serves === serves) candidates.push({ id: String(issue.number) });
      }
      const roots: NodeState[] = [];
      for (const candidate of candidates) {
        const state = await this.readNode(candidate, { includeCurrentCloseReceipt: false });
        if (state.status === "open" && state.parent === undefined && state.typed && state.node.serves === serves) {
          roots.push(state);
        }
      }
      return roots;
    } catch (error) {
      throw new WorkGraphError("backend", `${context}: ${error instanceof Error ? error.message : String(error)}`);
    }
  }

  /** Every open typed node in the repo with the probes it declares, from one paged read of the open issues. */
  async listOpenNodeProbes(): Promise<OpenNodeProbes[]> {
    this.assertRepoReadable();
    const context = `listOpenNodeProbes in ${this.repo}`;
    try {
      const nodes: OpenNodeProbes[] = [];
      for (const issue of await this.pageOpenIssues(context)) {
        const decoded = nodeFromIssue(issue);
        if (decoded.typed) nodes.push({ id: String(issue.number), probes: decoded.node.probes ?? [] });
      }
      return nodes;
    } catch (error) {
      throw new WorkGraphError("backend", `${context}: ${error instanceof Error ? error.message : String(error)}`);
    }
  }

  /** Complete all pages of the repo's open issues or reject; never a partial list. */
  private async pageOpenIssues(context: string): Promise<{ number: number; title: string; body: string }[]> {
    const [owner, name] = this.repo.split("/");
    const issues: { number: number; title: string; body: string }[] = [];
    const seen = new Set<number>();
    const cursors = new Set<string>();
    let after: string | null = null;
    let totalCount: number | undefined;
    for (;;) {
      const response = asRecord(await this.transport({
        method: "POST", path: "graphql",
        body: { query: OPEN_ROOTS_QUERY, variables: { owner, name, after } },
      }), context);
      if (response.errors !== undefined && asArray(response.errors, context).length > 0) {
        throw new WorkGraphError("backend", `${context}: GraphQL returned errors`);
      }
      const repository = asRecord(asRecord(response.data, context).repository, context);
      const connection = asRecord(repository.issues, context);
      const count = readNumber(connection, "totalCount", context);
      if (!Number.isInteger(count) || count < 0 || (totalCount !== undefined && totalCount !== count)) {
        throw new WorkGraphError("backend", `${context}: inconsistent issue count while paging`);
      }
      totalCount = count;
      for (const entry of asArray(connection.nodes, context)) {
        const issue = asRecord(entry, context);
        const number = readNumber(issue, "number", context);
        if (!Number.isSafeInteger(number) || number < 1 || seen.has(number)) {
          throw new WorkGraphError("backend", `${context}: invalid or duplicate issue number`);
        }
        seen.add(number);
        if (typeof issue.title !== "string" || typeof issue.body !== "string") {
          throw new WorkGraphError("backend", `${context}: missing issue title or body`);
        }
        issues.push({ number, title: issue.title, body: issue.body });
      }
      const pageInfo = asRecord(connection.pageInfo, context);
      if (pageInfo.hasNextPage === false) break;
      if (pageInfo.hasNextPage !== true || typeof pageInfo.endCursor !== "string"
        || pageInfo.endCursor.length === 0 || cursors.has(pageInfo.endCursor)) {
        throw new WorkGraphError("backend", `${context}: unusable pagination cursor or hasNextPage`);
      }
      cursors.add(pageInfo.endCursor);
      after = pageInfo.endCursor;
    }
    if (seen.size !== totalCount) {
      throw new WorkGraphError("backend", `${context}: reported ${totalCount} issues but paging returned ${seen.size}`);
    }
    return issues;
  }

  /**
   * Membership comes from native sub-issue edges — the same relationship the
   * tracker UI renders — walked **transitively** (#557).
   *
   * GraphQL on the normal path rather than recursive REST, because the walk must descend into
   * *closed* nodes to reach the scaffold beneath them: a REST walk costs one
   * request per visited node and therefore scales with the map's closed
   * history, which only grows, so a map would get slower as it succeeded.
   * Nested `subIssues` returns {@link SUBTREE_PAGE_SIZES}`.length` levels per
   * round trip instead. If GitHub's separate GraphQL quota is exhausted, the
   * same contract is reconstructed through the paginated REST sub-issues
   * endpoint; slower is preferable to making every graph verb unavailable.
   *
   * `totalCount` at every level is what keeps that honest rather than merely
   * cheap, and the two levels answer a shortfall differently. **Below the top**
   * it is recoverable: the node is flagged truncated and completed by a
   * follow-up query. **At the top** there is nothing left to recover with, so a
   * page run that does not add up refuses outright. Either way a subtree wider
   * or deeper than one query fetched is never silently dropped.
   *
   * Each node arrives **confirmed** — {@link NODE_FIELDS} selects everything
   * `readNode` would have returned, so the contract layer filters in memory
   * instead of re-reading (#576). The one exception is a node whose `assignees`
   * or `blockedBy` page came back short: its state is repaired by a direct
   * `readNode`, whose REST paths paginate.
   */
  async readSubtree(root: NodeRef, options: GraphReadOptions = {}): Promise<NodeState[]> {
    if (this.readScope !== undefined) return await this.scopedSubtree(root, options);
    if (!BARE_ISSUE_ID.test(root.id)) {
      throw new WorkGraphError("backend", `readSubtree: ${root.id} is not an issue number`);
    }

    const states: NodeState[] = [];
    // Guards the result against a node reachable by two paths, and the walk
    // against a cycle. Sub-issues are a tree today; the seam promises nothing.
    // Keyed by store id, not number: a sub-issue in a sibling repo may share one.
    const seen = new Set<string>([root.id]);
    let completed: Map<string, SubtreeNode>;

    const visit = async (node: SubtreeNode, parent: NodeRef): Promise<void> => {
      const id = node.state.ref.id;
      if (seen.has(id)) return;
      seen.add(id);
      // The walk knows the parent — it is whoever we arrived from — so the
      // membership edge costs nothing to report. Traverse closed nodes and
      // report them too: `readSubtree` states what the subtree holds, and §2.4
      // filtering is the contract layer's job, not the store's.
      // `parent` is the walk's answer either way. On the repair path `readNode`
      // resolves a parent of its own, and letting that win would make the two
      // able to disagree about the edge we are standing on — the seam promises
      // the edge it arrived by, not whatever a second lookup reports.
      states.push(
        node.stateTruncated ? { ...(await this.readNode(node.state.ref, options)), parent } : { ...node.state, parent },
      );
      for (const child of (completed.get(id) ?? node).children) await visit(child, node.state.ref);
    };

    try {
      const rootNode = await this.fetchSubtree(root);
      completed = await this.repairTruncated(rootNode);
      for (const child of rootNode.children) await visit(child, root);
      return states;
    } catch (error) {
      if (!isGraphQLRateLimitError(error)) throw error;
      // Start over rather than mixing observations if a re-rooted or paged
      // GraphQL walk failed after contributing some states.
      return this.readSubtreeRest(root);
    }
  }

  private async repairTruncated(root: SubtreeNode): Promise<Map<string, SubtreeNode>> {
    const completed = new Map<string, SubtreeNode>();
    const discovered = new Set<string>([root.state.ref.id]);
    const bounded = limitConcurrency(4);
    let pending = [root];
    while (pending.length > 0) {
      const truncated: SubtreeNode[] = [];
      const collect = (node: SubtreeNode): void => {
        if (node.childrenTruncated) {
          truncated.push(node);
          return;
        }
        for (const child of node.children) {
          if (discovered.has(child.state.ref.id)) continue;
          discovered.add(child.state.ref.id);
          collect(child);
        }
      };
      for (const node of pending) collect(node);
      const batches: SubtreeNode[][] = [];
      for (let offset = 0; offset < truncated.length; offset += SUBTREE_BATCH_SIZE) {
        batches.push(truncated.slice(offset, offset + SUBTREE_BATCH_SIZE));
      }
      const fetched = await Promise.allSettled(batches.map((batch) => bounded(async () =>
        await this.fetchSubtreeBatch(batch.map((node) => node.state.ref)),
      )));
      for (const result of fetched) {
        if (result.status === "rejected" && !isGraphQLRateLimitError(result.reason)) throw result.reason;
      }
      pending = [];
      for (const [index, result] of fetched.entries()) {
        if (result.status === "rejected") throw result.reason;
        for (const [nodeIndex, node] of result.value.entries()) {
          completed.set(batches[index][nodeIndex].state.ref.id, node);
          pending.push(node);
        }
      }
    }
    return completed;
  }

  /**
   * Quota-exhaustion path for the membership walk.
   *
   * REST exposes only one level of sub-issues at a time, so this costs one
   * child-list request per visited node plus one blocker request per returned
   * node. That is deliberately a fallback, not the normal path. Pagination is
   * still whole through the transport, closed nodes are traversed, and the
   * result preserves the same depth-first pre-order and parent-edge contract
   * as the nested GraphQL walk.
   */
  private async readSubtreeRest(root: NodeRef): Promise<NodeState[]> {
    const states: NodeState[] = [];
    const seen = new Set<string>([root.id]);

    const visitChildren = async (parent: NodeRef): Promise<void> => {
      const children = asArray(
        await this.transport({
          method: "GET",
          path: `${this.readPath(parent)}/sub_issues?per_page=100`,
          paginate: true,
        }),
        `REST subtree children of ${parent.id}`,
      );

      for (const entry of children) {
        const issue = readIssue(entry, `REST subtree child of ${parent.id}`);
        const ref = { id: localIssueId(this.repo, issue) };
        if (seen.has(ref.id)) continue;
        seen.add(ref.id);
        states.push(toNodeState(this.repo, issue, await this.fetchBlockers(ref), parent));
        await visitChildren(ref);
      }
    };

    await visitChildren(root);
    return states;
  }

  /**
   * A node's children, whole. If the enclosing query could not carry them all —
   * it hit a page size, or bottomed out at the depth probe — the node is
   * re-fetched as its own root, where {@link fetchSubtree} pages them.
   */
  private async fetchSubtreeBatch(refs: readonly NodeRef[]): Promise<SubtreeNode[]> {
    if (refs.length === 1) return [await this.fetchSubtree(refs[0])];
    const fields = refs.map((ref, index) => {
      const { repo, number } = this.locate(ref);
      const [owner, name] = repo.split("/");
      return `n${index}: repository(owner:${JSON.stringify(owner)},name:${JSON.stringify(name)}){issue(number:${number}){${subtreeFields("null")}}}`;
    });
    const response = asRecord(await this.transport({ method: "POST", path: "graphql", body: { query: `query{${fields.join("\n")}}` } }), "subtree batch");
    assertGraphQLSuccess(response, "subtree batch");
    const data = asRecord(response.data, "subtree batch");
    const results: SubtreeNode[] = [];
    for (const [index, ref] of refs.entries()) {
      const repository = asRecord(data[`n${index}`], "subtree batch repository");
      results.push(await this.fetchSubtree(ref, asRecord(repository.issue, "subtree batch issue")));
    }
    return results;
  }

  /**
   * The subtree below `issueNumber`: children **complete** (cursor-paged),
   * deeper levels as far as {@link SUBTREE_QUERY} reaches and flagged where
   * they stop.
   *
   * Every exit from the paging loop is checked, because this is the one place
   * a short read cannot be caught later: deeper levels announce their own
   * shortfall through {@link SubtreeNode.childrenTruncated}, but a top level
   * that quietly ends is indistinguishable from a complete one.
   */
  private async fetchSubtree(ref: NodeRef, firstPage?: Record<string, unknown>): Promise<SubtreeNode> {
    const context = "subtree walk";
    // A hand-added sub-issue in a sibling repo is re-rooted in its own repo.
    const { repo, number: issueNumber } = this.locate(ref);
    const [owner, name] = repo.split("/");
    const children: SubtreeNode[] = [];
    let self: { state: NodeState; truncated: boolean };
    let after: string | null = null;
    let totalCount: number;
    // A backend that keeps saying "there is more" while handing back a cursor
    // it already gave would spin here forever, accumulating children — and
    // never reach the count check below, which is what would otherwise catch a
    // bad page run. Progress has to be asserted, not assumed.
    const cursors = new Set<string>();

    for (;;) {
      const response = asRecord(firstPage === undefined ? await this.transport({
        method: "POST",
        path: "graphql",
        body: { query: SUBTREE_QUERY, variables: { owner, name, number: issueNumber, after } },
      }) : { data: { repository: { issue: firstPage } } }, context);
      assertGraphQLSuccess(response, context);
      firstPage = undefined;
      const issue = (response as { data?: { repository?: { issue?: unknown } | null } } | null)?.data?.repository
        ?.issue;
      if (issue === undefined || issue === null) {
        throw new WorkGraphError("backend", `${context}: issue ${issueNumber} not found in ${repo}`);
      }

      const record = asRecord(issue, context);
      self = readSubtreeState(this.repo, record);
      const connection = asRecord(record.subIssues, context);
      totalCount = readNumber(connection, "totalCount", context);
      for (const entry of asArray(connection.nodes, context)) children.push(readSubtreeNode(this.repo, entry));

      const pageInfo = asRecord(connection.pageInfo, context);
      if (pageInfo.hasNextPage === false) break;
      // Anything other than a literal `false` is an answer we cannot read, and
      // treating it as "that was the last page" is precisely the silent
      // truncation §2.4 cannot recover. Refuse instead.
      if (pageInfo.hasNextPage !== true) {
        throw new WorkGraphError("backend", `${context}: issue ${issueNumber} reported no usable hasNextPage`);
      }
      if (typeof pageInfo.endCursor !== "string") {
        throw new WorkGraphError("backend", `${context}: issue ${issueNumber} has more children but no cursor`);
      }
      if (cursors.has(pageInfo.endCursor)) {
        throw new WorkGraphError("backend", `${context}: issue ${issueNumber} repeated a pagination cursor`);
      }
      cursors.add(pageInfo.endCursor);
      after = pageInfo.endCursor;
    }

    // The connection said how many children exist; paging must have produced
    // exactly that many. A mismatch means either a short page run or a
    // concurrent edit, and in both cases the honest answer is that this list
    // cannot be vouched for — the caller can retry.
    if (children.length !== totalCount) {
      throw new WorkGraphError(
        "backend",
        `${context}: issue ${issueNumber} reported ${totalCount} children but paging returned ${children.length}`,
      );
    }

    return { state: self.state, children, childrenTruncated: false, stateTruncated: self.truncated };
  }

  /**
   * GitHub offers no compare-and-swap, so: assign, re-read, and let the
   * deterministic tie-break decide. A loser removes itself, so the assignee set
   * converges to the single holder without coordination (§2.4).
   */
  async claim(ref: NodeRef, identity: string): Promise<ClaimResult> {
    assertGraphWrite(this.readScope, "claim");
    const before = await this.fetchIssue(ref);
    if (before.status === "closed") {
      throw new WorkGraphError("node-closed", `node ${ref.id} is closed — nothing to claim`);
    }
    await this.transport({
      method: "POST",
      path: `${this.writePath(ref)}/assignees`,
      body: { assignees: [identity] },
    });

    const after = await this.fetchIssue(ref);
    const { held, holder } = resolveClaimRace(identity, after.assignees);
    if (!held && after.assignees.includes(identity)) {
      await this.transport({
        method: "DELETE",
        path: `${this.writePath(ref)}/assignees`,
        body: { assignees: [identity] },
      });
      return { held, identity, holder, assignees: after.assignees.filter((login) => login !== identity) };
    }
    return { held, identity, holder, assignees: after.assignees };
  }

  /**
   * Identity-bound self-release. The same DELETE the claim-race loser
   * performs, promoted to a verb so a walker can abandon its own claim
   * without a raw tracker write. It only ever unassigns the acting identity
   * — a claim you do not hold is a no-op, never a release of someone else's.
   */
  async release(ref: NodeRef, identity: string): Promise<ReleaseResult> {
    assertGraphWrite(this.readScope, "release");
    const before = await this.fetchIssue(ref);
    if (before.status === "closed") {
      throw new WorkGraphError("node-closed", `node ${ref.id} is closed — nothing to release`);
    }
    if (!before.assignees.includes(identity)) {
      return { released: false, identity, assignees: before.assignees };
    }
    await this.transport({
      method: "DELETE",
      path: `${this.writePath(ref)}/assignees`,
      body: { assignees: [identity] },
    });
    const after = await this.fetchIssue(ref);
    // Filter the re-read defensively, matching the claim-race loser's branch:
    // the DELETE just happened, so the identity is gone even if the re-read
    // reflects a slightly earlier snapshot.
    return { released: true, identity, assignees: after.assignees.filter((login) => login !== identity) };
  }

  async postComment(ref: NodeRef, body: string): Promise<CommentRef> {
    assertGraphWrite(this.readScope, "postComment");
    const comment = readComment(
      await this.transport({ method: "POST", path: `${this.writePath(ref)}/comments`, body: { body } }),
      "postComment",
    );
    return {
      id: String(comment.id),
      nodeId: ref.id,
      author: comment.author,
      ...(comment.url === undefined ? {} : { url: comment.url }),
    };
  }

  /** Re-read a comment for its API author field — the proposal half of §3.2 conjunct 3. */
  async readComment(ref: CommentRef): Promise<CommentRef> {
    const comment = readComment(
      await this.transport({ method: "GET", path: this.commentPath(ref) }),
      "readComment",
    );
    return {
      id: String(comment.id),
      nodeId: ref.nodeId,
      author: comment.author,
      ...(comment.url === undefined ? {} : { url: comment.url }),
    };
  }

  /** Authors come from the API author field — the whole point of reading reactions here (§3.2 conjunct 3). */
  async readCommentReactions(ref: CommentRef): Promise<Reaction[]> {
    const reactions = asArray(
      await this.transport({
        method: "GET",
        path: this.commentPath(ref, "reactions"),
        paginate: true,
      }),
      "readCommentReactions",
    );
    return reactions.map((entry) => {
      const record = asRecord(entry, "readCommentReactions");
      const createdAt = record.created_at;
      return {
        id: String(readNumber(record, "id", "readCommentReactions")),
        content: typeof record.content === "string" ? record.content : "",
        author: readLogin(record.user),
        ...(typeof createdAt === "string" ? { createdAt } : {}),
      };
    });
  }

  /** Completion is authority only when its persisted binding matches this closure. */
  private async hasCurrentCloseReceipt(ref: NodeRef, issue: GitHubIssue, completion: NonNullable<WorkGraphNode["completion"]>): Promise<boolean> {
    const node = nodeFromIssue(issue).node;
    if (completion.autonomy !== node.autonomy) return false;
    if (completion.gatedNodeHash !== hashGatedNodeFields(node)) return false;
    const [comments, events] = await Promise.all([
      this.listComments(ref),
      this.transport({ method: "GET", path: `${this.readPath(ref)}/events`, paginate: true }),
    ]);
    const comment = comments.find((entry) => entry.id === completion.receiptCommentId);
    if (comment?.author !== completion.closer || !isStructurallyValidCloseReceipt(comment.body)) return false;
    if (completion.checkpointId !== node.checkpointId || isAbandonedReceipt(comment.body)) return false;
    const timeline = asArray(events, "issue events").flatMap((entry) => {
      const record = asRecord(entry, "issue event");
      const at = typeof record.created_at === "string" ? Date.parse(record.created_at) : NaN;
      const event = record.event;
      const actor = event === "closed" ? readLogin(record.actor) : undefined;
      return Number.isFinite(at) && (event === "closed" || event === "reopened") ? [{ event, at, actor }] : [];
    }).sort((left, right) => left.at - right.at);
    const close = [...timeline].reverse().find((entry) => entry.event === "closed");
    if (close?.actor === undefined) return false;
    const reopened = [...timeline].reverse().find((entry) => entry.event === "reopened" && entry.at < close.at);
    const commentAt = comment.createdAt === undefined ? NaN : Date.parse(comment.createdAt);
    const boundAt = Date.parse(completion.closedAt);
    const checkpoint = /^- \*\*checkpoint:\*\* `([^`\n]+)`$/mu.exec(comment.body)?.[1];
    const autonomy = /^- \*\*autonomy:\*\* `([^`\n]+)`$/mu.exec(comment.body)?.[1];
    const receiptAt = /^- \*\*at:\*\* ([^\n]+)$/mu.exec(comment.body)?.[1];
    const gatedNodeHash = /^- \*\*gated node hash:\*\* `([a-f0-9]{64})`$/mu.exec(comment.body)?.[1];
    if (close.actor !== completion.closer
      || !Number.isFinite(commentAt) || !Number.isFinite(boundAt)
      || commentAt > close.at || (reopened !== undefined && commentAt < reopened.at)
      || checkpoint !== completion.checkpointId || autonomy !== completion.autonomy
      || receiptAt !== completion.closedAt || gatedNodeHash !== completion.gatedNodeHash) {
      return false;
    }
    // Auto completion is only as strong as the CI run it cites: a check-run
    // `success` conclusion is written by a GitHub App, not an issue editor, so
    // it is the one completion fact a tracker-writer cannot forge. Verify it live.
    if (node.autonomy === "auto") {
      if (completion.ciCheckRunId === undefined || completion.ciHeadSha === undefined) return false;
      const run = await this.fetchCheckRun(completion.ciCheckRunId, ref);
      if (run.conclusion !== "success" || run.headSha !== completion.ciHeadSha) return false;
    }
    return true;
  }

  /** The one immutable completion fact an issue editor cannot mint: a GitHub check-run conclusion. */
  private async fetchCheckRun(checkRunId: string, ref: NodeRef): Promise<{ conclusion: string; headSha: string }> {
    const { repo } = this.checkedLocation(ref);
    const record = asRecord(
      await this.transport({ method: "GET", path: `repos/${repo}/check-runs/${this.readApiId(checkRunId)}` }),
      "check run",
    );
    return {
      conclusion: typeof record.conclusion === "string" ? record.conclusion : "",
      headSha: typeof record.head_sha === "string" ? record.head_sha : "",
    };
  }

  /** Bodies included — the read half of {@link postComment}. Paginated: receipts are often the last comment. */
  async listComments(ref: NodeRef): Promise<NodeComment[]> {
    const comments = asArray(
      await this.transport({
        method: "GET",
        path: `${this.readPath(ref)}/comments`,
        paginate: true,
      }),
      "listComments",
    );
    return comments.map((entry) => {
      const record = asRecord(entry, "listComments");
      return {
        id: String(readNumber(record, "id", "listComments")),
        author: readLogin(record.user),
        body: typeof record.body === "string" ? record.body : "",
        ...(typeof record.created_at === "string" ? { createdAt: record.created_at } : {}),
        ...(typeof record.html_url === "string" ? { url: record.html_url } : {}),
      };
    });
  }

  /** Bounded independent comment connections per request, with complete pagination. */
  async listCommentsBatch(refs: readonly NodeRef[]): Promise<NodeComment[][]> {
    for (const ref of refs) this.checkedLocation(ref);
    const results: NodeComment[][] = [];
    for (let offset = 0; offset < refs.length; offset += GITHUB_COMMENT_BATCH_SIZE) {
      const batch = refs.slice(offset, offset + GITHUB_COMMENT_BATCH_SIZE);
      try {
        results.push(...await this.fetchCommentBatch(batch));
      } catch (error) {
        if (!isGraphQLRateLimitError(error)) throw error;
        // Match the subtree walk's quota fallback. Serial here preserves the
        // caller's bound on in-flight batches without multiplying REST fan-out.
        for (const ref of batch) results.push(await this.listComments(ref));
      }
    }
    return results;
  }

  private async fetchCommentBatch(refs: readonly NodeRef[]): Promise<NodeComment[][]> {
    const context = "comment batch";
    const entries = refs.map((ref, index) => ({
      ...this.locate(ref), alias: `n${index}`, after: null as string | null,
      cursors: new Set<string>(), comments: [] as NodeComment[],
    }));
    let pending = entries;
    while (pending.length > 0) {
      const fields = pending.map(({ repo, number, alias, after }) => {
        const [owner, name] = repo.split("/");
        return `${alias}: repository(owner: ${JSON.stringify(owner)}, name: ${JSON.stringify(name)}) {
          issue(number: ${number}) {
            comments(first: 100, after: ${JSON.stringify(after)}) {
              totalCount nodes { fullDatabaseId body author { login } createdAt url }
              pageInfo { hasNextPage endCursor }
            }
          }
        }`;
      });
      const response = asRecord(await this.transport({
        method: "POST", path: "graphql", body: { query: `query { ${fields.join("\n")} }` },
      }), context);
      assertGraphQLSuccess(response, context);
      const data = asRecord(response.data, context);
      const more: typeof entries = [];
      for (const entry of pending) {
        const repository = asRecord(data[entry.alias], context);
        const issue = asRecord(repository.issue, context);
        const connection = asRecord(issue.comments, context);
        const nodes = asArray(connection.nodes, context);
        for (const node of nodes) {
          const record = asRecord(node, context);
          const id = record.fullDatabaseId;
          if ((typeof id !== "string" && typeof id !== "number") || !/^\d+$/u.test(String(id))) {
            throw new WorkGraphError("backend", `${context}: comment has no database id`);
          }
          entry.comments.push({
            id: String(id), author: readLogin(record.author),
            body: typeof record.body === "string" ? record.body : "",
            ...(typeof record.createdAt === "string" ? { createdAt: record.createdAt } : {}),
            ...(typeof record.url === "string" ? { url: record.url } : {}),
          });
        }
        const totalCount = readNumber(connection, "totalCount", context);
        const pageInfo = asRecord(connection.pageInfo, context);
        if (pageInfo.hasNextPage === false) {
          if (entry.comments.length !== totalCount) {
            throw new WorkGraphError("backend", `${context}: ${entry.repo}#${entry.number} comments truncated`);
          }
          continue;
        }
        const cursor = pageInfo.endCursor;
        if (pageInfo.hasNextPage !== true || typeof cursor !== "string" || cursor.length === 0
          || entry.cursors.has(cursor) || nodes.length === 0) {
          throw new WorkGraphError("backend", `${context}: unusable pagination for ${entry.repo}#${entry.number}`);
        }
        entry.cursors.add(cursor);
        entry.after = cursor;
        more.push(entry);
      }
      pending = more;
    }
    return entries.map((entry) => entry.comments);
  }

  async readRawBody(ref: NodeRef): Promise<string> {
    return (await this.fetchIssue(ref)).body;
  }

  async editContent(ref: NodeRef, changes: { title?: string; body?: string }): Promise<void> {
    assertGraphWrite(this.readScope, "editContent");
    await this.transport({ method: "PATCH", path: this.writePath(ref), body: changes });
  }

  async writeRawBody(ref: NodeRef, body: string): Promise<void> {
    assertGraphWrite(this.readScope, "writeRawBody");
    await this.transport({
      method: "PATCH",
      path: this.writePath(ref),
      body: { body },
    });
  }

  /** Receipt first, then the state change: a close that fails halfway leaves the evidence, not a bare closed issue. */
  async close(ref: NodeRef, receipt: CloseReceipt, expectedGatedNodeHash?: string): Promise<void> {
    assertGraphWrite(this.readScope, "close");
    const issue = await this.fetchIssue(ref);
    const decoded = nodeFromIssue(issue);
    const node = decoded.node;
    const gatedNodeHash = hashGatedNodeFields(node);
    if (expectedGatedNodeHash !== undefined && gatedNodeHash !== expectedGatedNodeHash) {
      throw new WorkGraphError("invalid-node", `node ${ref.id} changed after close validation`);
    }
    const boundReceipt = { ...receipt, autonomy: node.autonomy, gatedNodeHash };
    const posted = await this.postComment(ref, renderCloseReceipt(boundReceipt));
    if (posted.author === undefined || posted.author.length === 0) {
      throw new WorkGraphError("backend", "posted close receipt has no authenticated author");
    }
    const completion = {
      receiptCommentId: posted.id,
      checkpointId: receipt.checkpointId,
      autonomy: receipt.autonomy ?? node.autonomy,
      closer: posted.author,
      closedAt: boundReceipt.at,
      gatedNodeHash,
      // eslint-disable-next-line @typescript-eslint/no-unnecessary-condition -- node comes from a decoded issue body; keep the fallback for a node without probes
      ...(node.autonomy === "auto" ? { autoProbeKeys: (node.probes ?? []).map((probe) => JSON.stringify(probe)).sort() } : {}),
      ...(receipt.ci === undefined ? {} : { ciCheckRunId: receipt.ci.checkRunId, ciHeadSha: receipt.ci.headSha }),
    };
    const body = [decoded.text, encodeNodeBlock({ ...node, title: issue.title, completion })]
      .filter((part) => part.length > 0).join("\n\n");
    await this.transport({
      method: "PATCH",
      path: this.writePath(ref),
      body: { body, state: "closed", state_reason: receipt.kind === "abandoned" ? "not_planned" : "completed" },
    });
  }

  /**
   * The sub-issue *parent* edge, which the ordinary REST issue payload does not
   * carry. GitHub's dedicated REST `/parent` endpoint keeps this one-edge read
   * out of the separate GraphQL quota entirely.
   *
   * This matters well beyond display: §3.2 conjunct 4 derives the authorized
   * ratifier by walking parent edges to the graph root. With no parent, every
   * node resolves to itself as root, and "the root's author may ratify" quietly
   * degrades into "a ticket's own author may ratify its close" — an
   * authorization bypass, not a cosmetic gap.
   *
   * A missing or unreadable parent returns undefined, which the caller reads as
   * "root unreachable" and downgrades on. Never an assumed root.
   */
  private async fetchParentId(ref: NodeRef, childRepo: string | undefined): Promise<string | undefined> {
    try {
      const parent = readIssue(
        await this.transport({ method: "GET", path: `${this.readPath(ref)}/parent` }),
        `parent of issue ${ref.id}`,
      );
      return this.parentId(parent, childRepo);
    } catch (error) {
      if (isMissingRestResource(error)) return undefined;
      throw error;
    }
  }

  /** A parent the payload does not place lives with its child, never in the store's repo by default. */
  private parentId(parent: { number: number; repo?: string }, childRepo: string | undefined): string {
    return localIssueId(this.repo, { ...parent, repo: parent.repo ?? childRepo });
  }

  /** An issue lives where its id routed when the payload does not say, so a located read never comes back bare. */
  private async fetchIssue(ref: NodeRef, memo?: IssueMemo): Promise<GitHubIssue> {
    if (memo === undefined) return await this.readIssueRecord(ref);
    const location = this.locate(ref);
    const key = `${location.repo}#${location.number}`;
    let pending = memo.get(key);
    if (pending === undefined) {
      pending = this.readIssueRecord(ref);
      memo.set(key, pending);
    }
    return await pending;
  }

  private async readIssueRecord(ref: NodeRef): Promise<GitHubIssue> {
    const issue = readIssue(await this.transport({ method: "GET", path: this.readPath(ref) }), `issue ${ref.id}`);
    return issue.repo === undefined ? { ...issue, repo: this.locate(ref).repo } : issue;
  }

  private async fetchBlockers(ref: NodeRef, memo?: IssueMemo): Promise<BlockingRef[]> {
    if (this.readScope !== undefined) {
      const targets = await this.scopedLinks(ref, "blockedBy");
      return await Promise.all(targets.map(async (target): Promise<BlockingRef> => {
        if (!this.allowed(target)) return { id: target.id, status: "unavailable" };
        const issue = await this.fetchIssue(target, memo);
        return { id: target.id, status: issue.status, ...(issue.abandoned === true ? { abandoned: true } : {}) };
      }));
    }
    return asArray(
      await this.transport({
        method: "GET",
        path: `${this.readPath(ref)}/dependencies/blocked_by`,
        paginate: true,
      }),
      `node ${ref.id} blocked_by`,
    ).map((entry) => {
      const blocker = readIssue(entry, `node ${ref.id} blocked_by`);
      return { id: localIssueId(this.repo, blocker), status: blocker.status, ...(blocker.abandoned === true ? { abandoned: true } : {}) };
    });
  }
}

/** Issue reads shared by one scoped `readSubtree` call; dropped when it returns. */
type IssueMemo = Map<string, Promise<GitHubIssue>>;

export function createGitHubGraphStore(options: GitHubGraphStoreOptions): GraphStore {
  return new GitHubGraphStore(options);
}
