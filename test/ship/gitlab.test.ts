/** The merge gate on GitLab: MR notes, diff versions, reviewers and pipelines shaped into `ShipForge`. */
import { expect, test } from "bun:test";
import { mkdtemp } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { GitLabApiRequest } from "../../src/graph/index";
import { parsePermissionsTable, type PermissionsTableLoad } from "../../src/policy/permissions";
import { createGitLabShipForge, shipForgeFor, shipMerge, ShipRefusal } from "../../src/ship/index";

const HEAD = "a".repeat(40);
const OLD = "b".repeat(40);
const MERGE = "c".repeat(40);
const MR = "projects/group%2Fapp/merge_requests/7";

function sageNote(createdAt: string, commit = HEAD, author = "sage.bot") {
  return {
    system: false,
    author: { username: author },
    body: `## Sage code review — approved\n\nNo findings. Sage approves.\n\n---\n<!-- sage:reviewed-commit:${commit} -->`,
    created_at: createdAt,
  };
}

interface Server {
  notes?: unknown[];
  versions?: unknown[];
  reviewers?: unknown[];
  pipelines?: unknown[];
}

function fakeGitLab(server: Server = {}) {
  const mergeRequest: Record<string, unknown> = {
    state: "opened", draft: false, author: { username: "worker.bot" }, sha: HEAD, target_branch: "main", merge_commit_sha: null, squash_commit_sha: null,
  };
  const requests: GitLabApiRequest[] = [];
  const transport = async (request: GitLabApiRequest): Promise<unknown> => {
    requests.push(request);
    const path = request.path.split("?")[0];
    if (request.method === "PUT" && path === `${MR}/merge`) {
      Object.assign(mergeRequest, { state: "merged", merge_commit_sha: MERGE });
      return mergeRequest;
    }
    if (path === "projects/group%2Fapp") return { default_branch: "main" };
    if (path === MR) return { ...mergeRequest };
    if (path === `${MR}/notes`) return server.notes ?? [sageNote("2026-12-01T10:05:00Z")];
    if (path === `${MR}/versions`) return server.versions ?? [{ head_commit_sha: HEAD, created_at: "2026-12-01T10:00:00Z" }];
    if (path === `${MR}/reviewers`) return server.reviewers ?? [];
    if (path === "projects/group%2Fapp/pipelines") return server.pipelines ?? [{ id: 1, ref: "feature", status: "success" }];
    throw new Error(`unexpected ${request.method} ${request.path}`);
  };
  return { forge: createGitLabShipForge("group/app", transport), requests };
}

const TABLE: PermissionsTableLoad = (() => {
  const table = parsePermissionsTable({ actions: { merge: "ask" }, grants: [{ action: "merge", cwd: "/work" }], merge: { reviewers: ["sage.bot"], authors: ["worker.bot"] } });
  if (typeof table === "string") throw new Error(table);
  return { status: "ok", path: "permissions.json", table };
})();

async function merge(server: Server = {}) {
  const fake = fakeGitLab(server);
  const outcome = await shipMerge({ number: 7, cwd: "/work/app", table: TABLE, forge: async () => fake.forge }).then(
    (result) => ({ result, refusal: undefined }),
    (error: unknown) => {
      if (!(error instanceof ShipRefusal)) throw error;
      return { result: undefined, refusal: error };
    },
  );
  return { ...fake, ...outcome };
}

test("a Sage note at the head and a green pipeline: squash-merges pinned to the head", async () => {
  const { result, refusal, requests } = await merge();
  expect(refusal).toBeUndefined();
  expect(result).toEqual({ repo: "group/app", number: 7, headSha: HEAD, baseRef: "main", mergeSha: MERGE });
  expect(requests.find((request) => request.method === "PUT")?.body).toEqual({ squash: true, sha: HEAD });
});

test("a note written before the head was pushed does not clear it, even when its marker names the head", async () => {
  const { refusal, requests } = await merge({
    versions: [{ head_commit_sha: OLD, created_at: "2026-12-01T09:00:00Z" }, { head_commit_sha: HEAD, created_at: "2026-12-01T11:00:00Z" }],
  });
  expect(refusal?.check).toBe("review");
  expect(refusal?.message).toContain("commit_id none");
  expect(requests.some((request) => request.method === "PUT")).toBe(false);
});

test("a note posted after a push during the review does not clear the new head", async () => {
  const { refusal, requests } = await merge({
    notes: [sageNote("2026-12-01T10:05:00Z", OLD)],
    versions: [{ head_commit_sha: OLD, created_at: "2026-12-01T09:00:00Z" }, { head_commit_sha: HEAD, created_at: "2026-12-01T10:00:00Z" }],
  });
  expect(refusal?.check).toBe("review");
  expect(refusal?.message).toContain("no Sage review");
  expect(requests.some((request) => request.method === "PUT")).toBe(false);
});

test("a reviewer's standing change request refuses the merge", async () => {
  const { refusal } = await merge({ reviewers: [{ user: { username: "sage.bot" }, state: "requested_changes" }] });
  expect(refusal?.check).toBe("review");
  expect(refusal?.message).toContain("requested changes");
});

test("system notes and notes by other accounts are no verdict", async () => {
  const { refusal } = await merge({ notes: [{ ...sageNote("2026-12-01T10:05:00Z"), system: true }, sageNote("2026-12-01T10:06:00Z", HEAD, "someone.else")] });
  expect(refusal?.check).toBe("review");
  expect(refusal?.message).toContain("no Sage review");
});

test("only the newest pipeline per ref counts, and a running one holds the merge", async () => {
  const { forge } = fakeGitLab({
    pipelines: [
      { id: 1, ref: "feature", status: "failed" },
      { id: 3, ref: "feature", status: "success" },
      { id: 2, ref: "refs/merge-requests/7/head", status: "running" },
    ],
  });
  expect(await forge.checks(HEAD)).toEqual([
    { name: "pipeline 3 (feature)", result: "success" },
    { name: "pipeline 2 (refs/merge-requests/7/head)", result: "pending" },
  ]);
  const { refusal } = await merge({ pipelines: [{ id: 4, ref: "feature", status: "canceled" }] });
  expect(refusal?.check).toBe("ci");
});

async function repoWithOrigin(url: string): Promise<string> {
  const dir = await mkdtemp(join(tmpdir(), "soma-ship-forge-"));
  for (const argv of [["git", "init", "-q"], ["git", "remote", "add", "origin", url]]) expect(Bun.spawnSync(argv, { cwd: dir }).exitCode).toBe(0);
  return dir;
}

test("a host that answers as GitLab gets the GitLab forge; any other host is refused", async () => {
  const gitlab = await repoWithOrigin("git@gitlab.example.org:group/app.git");
  const asked: string[] = [];
  const forge = await shipForgeFor(gitlab, { classifyHost: async (host) => (asked.push(host), "gitlab") });
  expect(forge.repo).toBe("group/app");
  expect(asked).toEqual(["gitlab.example.org"]);

  const unknown = await repoWithOrigin("git@git.example.org:group/app.git");
  await expect(shipForgeFor(unknown, { classifyHost: async () => undefined })).rejects.toThrow("did not answer GET /api/v4/version as GitLab");
});
