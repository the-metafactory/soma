import { createGitHubGraphStore, encodeNodeBlock, WorkGraphError, type GitHubApiRequest } from "../../src/graph/index";

export const REPO = "example/graph";

export function isSubtreeBatchQuery(query: string): boolean {
  return query.startsWith("query{n0:");
}

export function parseSubtreeBatchAliases(query: string): { alias: string; number: string }[] {
  return [...query.matchAll(/(n\d+): repository[\s\S]*?issue\(number:(\d+)\)/gu)]
    .map(([, alias, number]) => ({ alias, number }));
}

const AT = "2026-12-10T23:00:00Z";
const children = new Map<number, number[]>([
  [1, Array.from({ length: 8 }, (_, index) => index + 2)],
  ...Array.from({ length: 8 }, (_, index): [number, number[]] => [index + 2, Array.from({ length: 7 }, (_, child) => 10 + index * 7 + child)]),
]);
const body = encodeNodeBlock({ title: "fixture", autonomy: "approve", checkpointId: "fixture" });
const connection = (nodes: unknown[], totalCount = nodes.length) => ({ nodes, totalCount, pageInfo: { hasNextPage: false, endCursor: null } });
function issue(number: number, depth = 0): unknown {
  const refs = children.get(number) ?? [];
  const width = [20, 3, 3][depth];
  return {
    number, databaseId: number + 1000, title: `node ${number}`, body, state: number === 1 ? "OPEN" : "CLOSED",
    updatedAt: AT, author: { login: "ivy-agent" }, assignees: connection([]), blockedBy: connection([]),
    subIssues: width === undefined ? { totalCount: refs.length } : connection(refs.slice(0, width).map((ref) => issue(ref, depth + 1)), refs.length),
  };
}
export function graphCallFixture(createStore: typeof createGitHubGraphStore = createGitHubGraphStore, ErrorType = WorkGraphError) {
  const calls: GitHubApiRequest[] = [];
  const transport = async (request: GitHubApiRequest): Promise<unknown> => {
    calls.push(request);
    if (request.path === "graphql") {
      const query = request.body?.query;
      if (typeof query !== "string") throw new Error("Missing query");
      if (query.includes("comments(first:")) {
        return { data: Object.fromEntries([...query.matchAll(/(n\d+): repository[\s\S]*?issue\(number: (\d+)\)/gu)].map(([, alias]) => [alias, { issue: { comments: connection([]) } }])) };
      }
      if (isSubtreeBatchQuery(query)) {
        return { data: Object.fromEntries(parseSubtreeBatchAliases(query).map(({ alias, number }) => [alias, { issue: issue(Number(number)) }])) };
      }
      const variables = request.body?.variables;
      if (typeof variables !== "object" || variables === null || !("number" in variables) || typeof variables.number !== "number") throw new Error("Missing issue number");
      return { data: { repository: { issue: issue(variables.number) } } };
    }
    if (request.path === `repos/${REPO}/issues/1`) return { number: 1, id: 1001, title: "node 1", body, state: "open", updated_at: AT, user: { login: "ivy-agent" }, assignees: [] };
    if (request.path.endsWith("/parent")) throw new ErrorType("backend", "HTTP 404: Not Found");
    if (request.path.endsWith("/dependencies/blocked_by")) return [];
    throw new Error(`Unexpected request: ${request.path}`);
  };
  const store = createStore({ repo: REPO, transport });
  return { calls, store, transport };
}
