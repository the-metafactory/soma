/**
 * The merge gate (node #1286, S13): a PR merges only when every shipping
 * precondition holds at its current head, and a refusal names the check that
 * failed. The verdict is Sage's posted review; the grant comes from the
 * permissions table. Pure over `ShipForge`, so it runs against a fake forge.
 */
import { permissionRefusal, type PermissionsTableLoad } from "../policy/permissions";

export interface ForgePull {
  open: boolean;
  draft: boolean;
  merged: boolean;
  headSha: string;
  baseRef: string;
  mergeSha?: string;
}

export interface ForgeReview {
  author: string;
  /** The forge's `commit_id` for the review. */
  commitSha?: string;
  /** `APPROVED`, `CHANGES_REQUESTED`, `COMMENTED`, `DISMISSED` or `PENDING`. */
  state: string;
  body: string;
  submittedAt: string;
}

export interface ForgeCheck {
  name: string;
  result: "success" | "skipped" | "pending" | "failed";
}

export interface ShipForge {
  /** `owner/name`, for messages. */
  repo: string;
  defaultBranch(): Promise<string>;
  pull(number: number): Promise<ForgePull>;
  reviews(number: number): Promise<ForgeReview[]>;
  /** Every check run, commit status and workflow run on the commit. */
  checks(sha: string): Promise<ForgeCheck[]>;
  /** Squash-merge, refused by the forge unless the PR head is still `headSha`. */
  squashMerge(number: number, headSha: string): Promise<void>;
}

export type ShipCheck = "permissions" | "reviewers" | "pull-request" | "base-branch" | "review" | "ci" | "merge" | "read-back";

export class ShipRefusal extends Error {
  readonly check: ShipCheck;

  constructor(check: ShipCheck, reason: string) {
    super(`soma ship merge refused [${check}]: ${reason}`);
    this.name = "ShipRefusal";
    this.check = check;
  }
}

export interface ShipMergeOptions {
  number: number;
  /** The directory a `merge` grant is checked against. */
  cwd: string;
  table: PermissionsTableLoad;
  /** Called only once the table allows the merge. */
  forge: () => Promise<ShipForge>;
  homeDir?: string;
  now?: Date;
}

export interface ShipMergeResult {
  repo: string;
  number: number;
  headSha: string;
  baseRef: string;
  mergeSha: string;
}

const SAGE_HEADING = "## Sage code review";
const VERDICT_HEADING = /^## Sage code review — (approved|commented)(?: \(prose only\))?$/u;
const REVIEWED_COMMIT = /<!-- sage:reviewed-commit:([0-9a-f]{7,64}) -->/gu;
/** Sage's severities are blocker, important, suggestion and nit; only the last two pass. */
const PASSING_COUNT = /^([1-9]\d*) (?:suggestion|nit)$/u;
const BLOCKING_FINDING = /^\s*- \*\*\[(?!(?:suggestion|nit)\])/mu;

function bodyLines(body: string): string[] {
  return body.split("\n").map((line) => line.trimEnd());
}

/** The marker Sage's footer carries: the last one, since a finding above it may quote another. */
function reviewedCommit(body: string): string | undefined {
  return [...body.matchAll(REVIEWED_COMMIT)].at(-1)?.[1];
}

/** Why this Sage review does not clear the head, or undefined when it does. Anything it cannot parse is a reason. */
export function verdictRefusal(review: ForgeReview, headSha: string): string | undefined {
  if (review.state === "DISMISSED") return "was dismissed";
  if (review.commitSha !== headSha) return `has commit_id ${review.commitSha ?? "none"}, not the head`;
  const marked = reviewedCommit(review.body);
  if (marked !== headSha) return `has sage:reviewed-commit ${marked ?? "none"}, not the head`;
  const [heading = "", ...rest] = bodyLines(review.body);
  const decision = VERDICT_HEADING.exec(heading)?.[1];
  if (decision === undefined) return `is headed "${heading}", not approved or commented`;
  const summary = rest.find((line) => line !== "") ?? "";
  if (BLOCKING_FINDING.test(review.body)) return "lists a blocker or major finding";
  if (decision === "approved") return summary === "No findings. Sage approves." ? undefined : `is approved with an unrecognised summary "${summary}"`;
  const counted = /^([1-9]\d*) finding\(s\): (.+)\.$/u.exec(summary);
  const counts = (counted?.[2] ?? "").split(", ").map((part) => PASSING_COUNT.exec(part)?.[1]);
  const total = counts.reduce((sum, count) => sum + Number(count ?? Number.NaN), 0);
  if (counted === null || total !== Number(counted[1])) return `reports a blocker or major finding, or a summary that cannot be parsed: "${summary}"`;
  return undefined;
}

/**
 * The review gate: an allowlisted reviewer posted a Sage review of the head,
 * every such reviewer's latest one passes, and none of them left a standing
 * change request on the head.
 */
function checkReviews(reviews: ForgeReview[], reviewers: readonly string[], headSha: string): void {
  const allowed = new Set(reviewers.map((login) => login.toLowerCase()));
  const atHead = reviews
    .filter((review) => allowed.has(review.author.toLowerCase()) && review.state !== "PENDING")
    .filter((review) => review.commitSha === headSha || reviewedCommit(review.body) === headSha)
    .sort((a, b) => a.submittedAt.localeCompare(b.submittedAt));

  const standing = new Map<string, ForgeReview>();
  const latestSage = new Map<string, ForgeReview>();
  for (const review of atHead) {
    const author = review.author.toLowerCase();
    if (review.state !== "COMMENTED") standing.set(author, review);
    if (review.body.startsWith(SAGE_HEADING)) latestSage.set(author, review);
  }
  for (const review of standing.values()) {
    if (review.state === "CHANGES_REQUESTED") throw new ShipRefusal("review", `${review.author} requested changes on head ${headSha}`);
  }
  if (latestSage.size === 0) {
    throw new ShipRefusal("review", `no Sage review of head ${headSha} by an allowlisted reviewer (${reviewers.join(", ")})`);
  }
  for (const review of latestSage.values()) {
    const reason = verdictRefusal(review, headSha);
    if (reason !== undefined) throw new ShipRefusal("review", `the latest Sage review by ${review.author} ${reason}`);
  }
}

function checkCi(checks: ForgeCheck[], headSha: string): void {
  const open = checks.filter((check) => check.result === "pending" || check.result === "failed");
  if (open.length > 0) throw new ShipRefusal("ci", `not green on ${headSha}: ${open.map((check) => `${check.name} ${check.result}`).join(", ")}`);
  if (!checks.some((check) => check.result === "success")) throw new ShipRefusal("ci", `no successful check on ${headSha}`);
}

/** The table's answer, before the first forge call. */
function checkTable(options: ShipMergeOptions): readonly string[] {
  const loaded = options.table;
  if (loaded.status === "absent") throw new ShipRefusal("permissions", `no permissions table at ${loaded.path}`);
  if (loaded.status === "invalid") throw new ShipRefusal("permissions", `the permissions table at ${loaded.path} is invalid: ${loaded.error}`);
  const refusal = permissionRefusal(loaded.table, { action: "merge", cwd: options.cwd }, options.homeDir, options.now ?? new Date());
  if (refusal !== undefined) throw new ShipRefusal("permissions", `merge ${refusal.why} (${loaded.path})`);
  const reviewers = loaded.table.merge?.reviewers ?? [];
  if (reviewers.length === 0) throw new ShipRefusal("reviewers", `"merge.reviewers" in ${loaded.path} lists no login`);
  return reviewers;
}

function errorText(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

async function readBack(forge: ShipForge, number: number): Promise<ForgePull> {
  try {
    return await forge.pull(number);
  } catch (error) {
    throw new ShipRefusal("read-back", `cannot read #${number} back, so its merge state is unknown: ${errorText(error)}`);
  }
}

/** Check every precondition at the current head, squash-merge pinned to it, and read the result back. */
export async function shipMerge(options: ShipMergeOptions): Promise<ShipMergeResult> {
  const reviewers = checkTable(options);
  const forge = await options.forge();
  const { number } = options;

  const defaultBranch = await forge.defaultBranch();
  const pull = await forge.pull(number);
  if (pull.merged || !pull.open) throw new ShipRefusal("pull-request", `${forge.repo}#${number} is not open`);
  if (pull.draft) throw new ShipRefusal("pull-request", `${forge.repo}#${number} is a draft`);
  if (pull.baseRef !== defaultBranch) {
    throw new ShipRefusal("base-branch", `base is ${pull.baseRef}, not the default branch ${defaultBranch}`);
  }
  checkReviews(await forge.reviews(number), reviewers, pull.headSha);
  checkCi(await forge.checks(pull.headSha), pull.headSha);

  try {
    await forge.squashMerge(number, pull.headSha);
  } catch (error) {
    const after = await readBack(forge, number);
    throw new ShipRefusal("merge", `the merge call failed and #${number} reads back as ${after.merged ? "MERGED" : "not merged"}: ${errorText(error)}`);
  }

  const after = await readBack(forge, number);
  if (!after.merged || after.mergeSha === undefined) {
    throw new ShipRefusal("read-back", `#${number} does not read back as MERGED; a queued or auto-merge is not a merge`);
  }
  if (after.baseRef !== defaultBranch || after.headSha !== pull.headSha) {
    throw new ShipRefusal("read-back", `#${number} is MERGED at head ${after.headSha} into ${after.baseRef}, not at ${pull.headSha} into ${defaultBranch}`);
  }
  return { repo: forge.repo, number, headSha: pull.headSha, baseRef: after.baseRef, mergeSha: after.mergeSha };
}
