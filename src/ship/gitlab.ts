/** The GitLab side of the merge gate: `glab api` calls shaped into `ShipForge`. */
import { z } from "zod";
import type { GitLabApiTransport } from "../graph/index";
import type { ForgeCheck, ForgeReview, ShipForge } from "./merge";

const projectSchema = z.object({ default_branch: z.string().min(1) });
const mergeRequestSchema = z.object({
  state: z.string(),
  draft: z.boolean(),
  author: z.object({ username: z.string() }).nullable(),
  sha: z.string().min(1),
  target_branch: z.string().min(1),
  merge_commit_sha: z.string().nullable().optional(),
  squash_commit_sha: z.string().nullable().optional(),
});
const notesSchema = z.array(z.object({
  system: z.boolean(),
  author: z.object({ username: z.string() }).nullable(),
  body: z.string().nullable(),
  created_at: z.string(),
}));
const versionsSchema = z.array(z.object({ head_commit_sha: z.string().min(1), created_at: z.string() }));
const reviewersSchema = z.array(z.object({
  user: z.object({ username: z.string() }).nullable(),
  state: z.string().nullable().optional(),
  created_at: z.string().nullable().optional(),
}));
const pipelinesSchema = z.array(z.object({ id: z.number().int(), ref: z.string().nullable(), status: z.string(), source: z.string().nullable().optional() }));

/**
 * GitLab has no review object pinned to a commit. A note's commit is the MR
 * head when it was written, the newest diff version created at or before it,
 * and only when its `sage:reviewed-commit` marker names that same head: a
 * push while Sage reviews moves the head, and the note must not cover it.
 */
function headAt(versions: z.infer<typeof versionsSchema>, at: string): string | undefined {
  const time = Date.parse(at);
  return versions
    .filter((version) => Date.parse(version.created_at) <= time)
    .sort((a, b) => Date.parse(b.created_at) - Date.parse(a.created_at))[0]?.head_commit_sha;
}

const REVIEWED_COMMIT = /<!-- sage:reviewed-commit:([0-9a-f]{7,64}) -->/gu;

function reviewedCommit(body: string): string | undefined {
  return [...body.matchAll(REVIEWED_COMMIT)].at(-1)?.[1];
}

function pipelineResult(status: string): ForgeCheck["result"] {
  if (status === "success") return "success";
  if (status === "skipped") return "skipped";
  return status === "failed" || status === "canceled" ? "failed" : "pending";
}

export function createGitLabShipForge(project: string, transport: GitLabApiTransport): ShipForge {
  const root = `projects/${encodeURIComponent(project)}`;
  const mr = (number: number) => `${root}/merge_requests/${number}`;
  const get = (path: string): Promise<unknown> => transport({ method: "GET", path });
  const pages = (path: string): Promise<unknown> => transport({ method: "GET", path, paginate: true });
  return {
    repo: project,
    async defaultBranch() {
      return projectSchema.parse(await get(root)).default_branch;
    },
    async pull(number) {
      const request = mergeRequestSchema.parse(await get(mr(number)));
      const merged = request.state === "merged";
      const mergeSha = request.merge_commit_sha ?? request.squash_commit_sha ?? undefined;
      return {
        open: request.state === "opened",
        draft: request.draft,
        merged,
        author: request.author?.username ?? "",
        headSha: request.sha,
        baseRef: request.target_branch,
        ...(merged && mergeSha !== undefined ? { mergeSha } : {}),
      };
    },
    async reviews(number) {
      const [noteData, versionData, reviewerData, current] = await Promise.all([
        pages(`${mr(number)}/notes?per_page=100&sort=asc`),
        pages(`${mr(number)}/versions?per_page=100`),
        get(`${mr(number)}/reviewers`),
        get(mr(number)),
      ]);
      const versions = versionsSchema.parse(versionData);
      const notes = notesSchema.parse(noteData).filter((note) => !note.system).map((note): ForgeReview => {
        const pinned = headAt(versions, note.created_at);
        const commitSha = pinned !== undefined && reviewedCommit(note.body ?? "") === pinned ? pinned : undefined;
        return {
          author: note.author?.username ?? "",
          ...(commitSha === undefined ? {} : { commitSha }),
          state: "COMMENTED",
          body: note.body ?? "",
          submittedAt: note.created_at,
        };
      });
      // A reviewer's "requested changes" stands until it is cleared, whatever the head: count it against the current one.
      const head = mergeRequestSchema.parse(current).sha;
      const changeRequests = reviewersSchema.parse(reviewerData)
        .filter((reviewer) => reviewer.state === "requested_changes")
        .map((reviewer): ForgeReview => ({
          author: reviewer.user?.username ?? "",
          commitSha: head,
          state: "CHANGES_REQUESTED",
          body: "",
          submittedAt: reviewer.created_at ?? "",
        }));
      return [...notes, ...changeRequests];
    },
    async checks(sha) {
      // A retried pipeline replaces the one before it on the same ref, so only the newest per ref counts.
      const newest = new Map<string, z.infer<typeof pipelinesSchema>[number]>();
      for (const pipeline of pipelinesSchema.parse(await pages(`${root}/pipelines?sha=${sha}&per_page=100`))) {
        const ref = pipeline.ref ?? "";
        const seen = newest.get(ref);
        if (seen === undefined || pipeline.id > seen.id) newest.set(ref, pipeline);
      }
      return [...newest.values()].map((pipeline) => ({ name: `pipeline ${pipeline.id} (${pipeline.ref ?? "no ref"})`, result: pipelineResult(pipeline.status) }));
    },
    async squashMerge(number, headSha) {
      await transport({ method: "PUT", path: `${mr(number)}/merge`, body: { squash: true, sha: headSha } });
    },
  };
}
