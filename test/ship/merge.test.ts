/**
 * The merge gate (node #1286): a PR merges only when the permissions table,
 * the base branch, the Sage review and CI all hold at its current head.
 */
import { expect, test } from "bun:test";
import { parsePermissionsTable, type PermissionsTableLoad } from "../../src/policy/permissions";
import { createGitHubShipForge, shipMerge, ShipRefusal, type ForgeCheck, type ForgePull, type ForgeReview, type ShipCheck, type ShipForge } from "../../src/ship/index";

const HEAD = "a".repeat(40);
const OLD = "b".repeat(40);
const MERGE = "c".repeat(40);
const CWD = "/work/app";

const GRANTED = { actions: { merge: "ask" }, grants: [{ action: "merge", cwd: "/work" }], merge: { reviewers: ["Sage-Bot"], authors: ["Worker-Bot"] } };

function loaded(raw: unknown): PermissionsTableLoad {
  const table = parsePermissionsTable(raw);
  if (typeof table === "string") return { status: "invalid", path: "permissions.json", error: table };
  return { status: "ok", path: "permissions.json", table };
}

function sageBody(heading: string, summary: string, commit = HEAD): string {
  return `## Sage code review — ${heading}\n\n${summary}\n\n---\n_Posted by Sage._\n<!-- sage:reviewed-commit:${commit} -->`;
}

const APPROVED = sageBody("approved", "No findings. Sage approves.");

function review(overrides: Partial<ForgeReview> = {}): ForgeReview {
  return { author: "sage-bot", commitSha: HEAD, state: "COMMENTED", body: APPROVED, submittedAt: "2026-01-01T00:00:00Z", ...overrides };
}

interface FakeState {
  pull?: Partial<ForgePull>;
  reviews?: ForgeReview[];
  checks?: ForgeCheck[];
  /** What happens to the PR while its checks are read. */
  onChecks?: (pull: ForgePull) => void;
  /** What the merge call does to the PR; the default merges it. */
  onMerge?: (pull: ForgePull) => void;
}

function fakeForge(state: FakeState = {}) {
  const pull: ForgePull = { open: true, draft: false, merged: false, author: "worker-bot", headSha: HEAD, baseRef: "main", ...state.pull };
  const merges: [number, string][] = [];
  const calls: string[] = [];
  const forge: ShipForge = {
    repo: "acme/app",
    defaultBranch: async () => {
      calls.push("defaultBranch");
      return "main";
    },
    pull: async () => ({ ...pull }),
    reviews: async () => state.reviews ?? [review()],
    checks: async () => {
      state.onChecks?.(pull);
      return state.checks ?? [{ name: "test", result: "success" }];
    },
    squashMerge: async (number, headSha) => {
      merges.push([number, headSha]);
      (state.onMerge ?? ((target) => Object.assign(target, { open: false, merged: true, mergeSha: MERGE })))(pull);
    },
  };
  return { forge, merges, calls };
}

async function run(state: FakeState = {}, table: PermissionsTableLoad = loaded(GRANTED)) {
  const fake = fakeForge(state);
  const outcome = await shipMerge({ number: 7, cwd: CWD, table, forge: async () => fake.forge }).then(
    (result) => ({ result, refusal: undefined }),
    (error: unknown) => {
      if (!(error instanceof ShipRefusal)) throw error;
      return { result: undefined, refusal: error };
    },
  );
  return { ...fake, ...outcome };
}

test("every precondition at the head: squash-merges pinned to it and returns the merge SHA", async () => {
  const { result, merges } = await run();
  expect(result?.mergeSha).toBe(MERGE);
  expect(merges).toEqual([[7, HEAD]]);
});

test("the approved heading decides, whatever sentence follows it", async () => {
  const { result } = await run({ reviews: [review({ body: sageBody("approved", "Nothing to report.") })] });
  expect(result?.mergeSha).toBe(MERGE);
});

test("commented with only suggestions and nits, and skipped checks beside a success, merges", async () => {
  const body = sageBody("commented (prose only)", "3 finding(s): 2 suggestion, 1 nit.");
  const { result } = await run({ reviews: [review({ body })], checks: [{ name: "a", result: "success" }, { name: "b", result: "skipped" }] });
  expect(result?.mergeSha).toBe(MERGE);
});

test("a table that does not allow the merge refuses before any forge call", async () => {
  const tables: PermissionsTableLoad[] = [
    { status: "absent", path: "permissions.json" },
    { status: "invalid", path: "permissions.json", error: "not JSON" },
    loaded({ ...GRANTED, actions: { merge: "deny" } }),
    loaded({ ...GRANTED, actions: {} }),
    loaded({ ...GRANTED, grants: [] }),
    loaded({ ...GRANTED, grants: [{ action: "merge", cwd: "/elsewhere" }] }),
    loaded({ ...GRANTED, grants: [{ action: "merge", until: "2020-01-01T00:00:00Z" }] }),
    loaded({ ...GRANTED, grants: [{ action: "push" }] }),
    loaded({ ...GRANTED, merge: { reviewers: "sage-bot" } }),
  ];
  for (const table of tables) {
    const { refusal, calls, merges } = await run({}, table);
    expect(refusal?.check).toBe("permissions");
    expect(calls).toEqual([]);
    expect(merges).toEqual([]);
  }
  for (const merge of [undefined, {}, { reviewers: [] }]) {
    const { refusal, calls } = await run({}, loaded({ ...GRANTED, merge }));
    expect(refusal?.check).toBe("reviewers");
    expect(calls).toEqual([]);
  }
  for (const authors of [undefined, []]) {
    const { refusal, calls } = await run({}, loaded({ ...GRANTED, merge: { reviewers: ["sage-bot"], authors } }));
    expect(refusal?.check).toBe("authors");
    expect(calls).toEqual([]);
  }
});

test("a review that does not clear the head refuses", async () => {
  const cases: ForgeReview[][] = [
    [],
    [review({ author: "someone-else" })],
    [review({ commitSha: OLD, body: sageBody("approved", "No findings. Sage approves.", OLD) })],
    [review({ commitSha: OLD })],
    [review({ body: sageBody("approved", "No findings. Sage approves.", OLD) })],
    [review({ body: "## Sage code review — approved\n\nNo findings. Sage approves." })],
    [review({ body: "LGTM", state: "APPROVED" })],
    [review({ body: sageBody("changes-requested", "1 finding(s): 1 suggestion.") })],
    [review({ body: sageBody("incomplete", "1 lens(es) failed to run: Security.") })],
    [review({ body: sageBody("approved-ish", "No findings. Sage approves.") })],
    [review({ body: sageBody("approved", "1 finding(s): 1 important.") })],
    [review({ body: sageBody("commented", "1 finding(s): 1 important.") })],
    [review({ body: sageBody("commented", "2 finding(s): 1 blocker, 1 nit.") })],
    [review({ body: sageBody("commented", "2 finding(s): 1 nit.") })],
    [review({ body: sageBody("commented", "1 finding(s): 1 nit; 1 lens(es) failed to run: Security.") })],
    [review({ body: sageBody("commented", "1 finding(s): 1 nit.\n\n- **[important]** `a.ts:1` — **x**") })],
    [review({ state: "DISMISSED" })],
    // A later verdict on the same head replaces the earlier approval.
    [review(), review({ body: sageBody("changes-requested", "1 finding(s): 1 blocker."), submittedAt: "2026-01-02T00:00:00Z" })],
    [review(), review({ state: "CHANGES_REQUESTED", body: "not yet", submittedAt: "2026-01-02T00:00:00Z" })],
  ];
  for (const reviews of cases) {
    const { refusal, merges } = await run({ reviews });
    expect(refusal?.check).toBe("review");
    expect(merges).toEqual([]);
  }
});

test("CI pending, red or missing, another base, a draft and a closed PR each refuse by name", async () => {
  const cases: [FakeState, ShipCheck, string][] = [
    [{ checks: [{ name: "test", result: "pending" }] }, "ci", "test pending"],
    [{ checks: [{ name: "test", result: "success" }, { name: "lint", result: "failed" }] }, "ci", "lint failed"],
    [{ checks: [] }, "ci", "no successful check"],
    [{ pull: { baseRef: "release" } }, "base-branch", "release"],
    [{ pull: { draft: true } }, "pull-request", "draft"],
    [{ pull: { open: false } }, "pull-request", "not open"],
    [{ pull: { author: "someone-else" } }, "authors", "someone-else"],
    [{ pull: { author: "" } }, "authors", "an unknown account"],
  ];
  for (const [state, check, named] of cases) {
    const { refusal, merges } = await run(state);
    expect(refusal?.check).toBe(check);
    expect(refusal?.message).toContain(named);
    expect(merges).toEqual([]);
  }
});

test("a PR retargeted while the checks are read does not merge", async () => {
  const { refusal, merges } = await run({ onChecks: (pull) => void (pull.baseRef = "release") });
  expect(refusal?.check).toBe("base-branch");
  expect(merges).toEqual([]);
});

test("a failed forge read refuses under its check and keeps the error", async () => {
  const cause = new Error("404 Not Found");
  const cases: [keyof ShipForge, ShipCheck][] = [["defaultBranch", "base-branch"], ["pull", "pull-request"], ["reviews", "review"], ["checks", "ci"]];
  for (const [method, check] of cases) {
    const fake = fakeForge();
    const forge: ShipForge = { ...fake.forge, [method]: async () => Promise.reject(cause) };
    const outcome = shipMerge({ number: 7, cwd: CWD, table: loaded(GRANTED), forge: async () => forge });
    await expect(outcome).rejects.toMatchObject({ check, cause });
    expect(fake.merges).toEqual([]);
  }
});

test("a merge that does not read back as MERGED is reported as not merged", async () => {
  const queued = await run({ onMerge: () => undefined });
  expect(queued.refusal?.check).toBe("read-back");
  expect(queued.refusal?.message).toContain("does not read back as MERGED");

  const failed = await run({
    onMerge: () => {
      throw new Error("405 merge queue required");
    },
  });
  expect(failed.refusal?.check).toBe("merge");
  expect(failed.refusal?.message).toContain("not merged");
});

test("the GitHub adapter reads a workflow with no check run yet as pending", async () => {
  const forge = createGitHubShipForge("acme/app", async ({ path }) => {
    if (path.includes("/check-runs")) return [{ check_runs: [{ name: "test", status: "completed", conclusion: "success" }] }];
    if (path.includes("/status")) return [{ statuses: [{ context: "external", state: "error" }] }];
    return [{ workflow_runs: [{ name: "deploy-check", status: "queued", conclusion: null }, { name: "old", status: "completed", conclusion: "cancelled" }] }];
  });
  expect(await forge.checks(HEAD)).toEqual([
    { name: "test", result: "success" },
    { name: "external", result: "failed" },
    { name: "workflow deploy-check", result: "pending" },
  ]);
});
