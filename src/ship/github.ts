/** The GitHub side of the merge gate: `gh api` calls shaped into `ShipForge`. */
import { z } from "zod";
import { createGhCliTransport, GITHUB_DOTCOM, parseRemoteUrl, runCommand, type GitHubApiTransport } from "../graph/index";
import type { ForgeCheck, ShipForge } from "./merge";

const repoSchema = z.object({ default_branch: z.string().min(1) });
const pullSchema = z.object({
  state: z.string(),
  draft: z.boolean(),
  merged: z.boolean(),
  merge_commit_sha: z.string().nullable(),
  user: z.object({ login: z.string() }).nullable(),
  head: z.object({ sha: z.string().min(1) }),
  base: z.object({ ref: z.string().min(1) }),
});
const reviewsSchema = z.array(z.object({
  user: z.object({ login: z.string() }).nullable(),
  commit_id: z.string().nullable(),
  state: z.string(),
  body: z.string().nullable(),
  submitted_at: z.string().optional(),
}));
const runSchema = z.object({ name: z.string().nullable(), status: z.string().nullable(), conclusion: z.string().nullable() });
const checkRunPages = z.array(z.object({ check_runs: z.array(runSchema) }));
const workflowRunPages = z.array(z.object({ workflow_runs: z.array(runSchema) }));
const statusPages = z.array(z.object({ statuses: z.array(z.object({ context: z.string(), state: z.string() })) }));

function checkRunResult(run: z.infer<typeof runSchema>): ForgeCheck["result"] {
  if (run.status !== "completed") return "pending";
  if (run.conclusion === "success") return "success";
  return run.conclusion === "neutral" || run.conclusion === "skipped" ? "skipped" : "failed";
}

/**
 * A workflow that has not made its check runs yet (queued, awaiting approval,
 * or broken at startup) shows only here. A finished run's failures are already
 * check runs, and a superseded run is `cancelled`, so only these count.
 */
function workflowRunChecks(run: z.infer<typeof runSchema>): ForgeCheck[] {
  const name = `workflow ${run.name ?? "unnamed"}`;
  if (run.status !== "completed" || run.conclusion === "action_required") return [{ name, result: "pending" }];
  return run.conclusion === "startup_failure" ? [{ name, result: "failed" }] : [];
}

export function createGitHubShipForge(repo: string, transport: GitHubApiTransport): ShipForge {
  const root = `repos/${repo}`;
  const get = (path: string): Promise<unknown> => transport({ method: "GET", path });
  const pages = (path: string): Promise<unknown> => transport({ method: "GET", path, paginate: true });
  return {
    repo,
    async defaultBranch() {
      return repoSchema.parse(await get(root)).default_branch;
    },
    async pull(number) {
      const pull = pullSchema.parse(await get(`${root}/pulls/${number}`));
      return {
        open: pull.state === "open",
        draft: pull.draft,
        merged: pull.merged,
        author: pull.user?.login ?? "",
        headSha: pull.head.sha,
        baseRef: pull.base.ref,
        ...(pull.merged && pull.merge_commit_sha !== null ? { mergeSha: pull.merge_commit_sha } : {}),
      };
    },
    async reviews(number) {
      return reviewsSchema.parse(await pages(`${root}/pulls/${number}/reviews?per_page=100`)).map((review) => ({
        author: review.user?.login ?? "",
        ...(review.commit_id === null ? {} : { commitSha: review.commit_id }),
        state: review.state,
        body: review.body ?? "",
        submittedAt: review.submitted_at ?? "",
      }));
    },
    async checks(sha) {
      const commit = `${root}/commits/${sha}`;
      const [checkRunData, statusData, workflowRunData] = await Promise.all([
        pages(`${commit}/check-runs?per_page=100`),
        pages(`${commit}/status?per_page=100`),
        pages(`${root}/actions/runs?head_sha=${sha}&per_page=100`),
      ]);
      const checkRuns = checkRunPages.parse(checkRunData);
      const statuses = statusPages.parse(statusData);
      const workflowRuns = workflowRunPages.parse(workflowRunData);
      return [
        ...checkRuns.flatMap((page) => page.check_runs).map((run) => ({ name: run.name ?? "unnamed", result: checkRunResult(run) })),
        ...statuses.flatMap((page) => page.statuses).map((status): ForgeCheck => ({
          name: status.context,
          result: status.state === "success" || status.state === "pending" ? status.state : "failed",
        })),
        ...workflowRuns.flatMap((page) => page.workflow_runs).flatMap(workflowRunChecks),
      ];
    },
    async squashMerge(number, headSha) {
      await transport({ method: "PUT", path: `${root}/pulls/${number}/merge`, body: { merge_method: "squash", sha: headSha } });
    },
  };
}

/**
 * The forge for the repository `cwd`'s origin remote names: the directory the
 * grant covers decides the repository. Only the repository's own config is read,
 * with every `GIT_*` variable dropped: those and a `url.*.insteadOf` rewrite
 * would name another repository.
 */
export async function githubShipForgeFor(cwd: string): Promise<ShipForge> {
  const env = Object.fromEntries(
    Object.entries(process.env).filter((entry): entry is [string, string] => entry[1] !== undefined && !entry[0].toUpperCase().startsWith("GIT_")),
  );
  const remote = await runCommand({ argv: ["git", "config", "--local", "--get", "remote.origin.url"], timeoutSec: 30, cwd, env });
  const location = remote.exitCode === 0 ? parseRemoteUrl(remote.stdout) : undefined;
  if (location === undefined) throw new Error(`soma ship merge: ${cwd} has no origin remote that names a repository.`);
  if (location.host !== GITHUB_DOTCOM) throw new Error(`soma ship merge: ${location.host} is not supported yet; only github.com is.`);
  return createGitHubShipForge(location.path, createGhCliTransport({ hostname: GITHUB_DOTCOM, cwd }));
}
