import { expect, test } from "bun:test";
import { createGitHubGraphStore, parseRepoRef, type GitHubApiRequest, type GraphReadScope } from "../../src/graph/index";

const github = parseRepoRef("github:github.com/example/allowed");
const scope: GraphReadScope = { repositories: [github], namespaces: [] };
const block = '<!-- soma:work-graph-node\n{"autonomy":"approve","checkpointId":"scope"}\n-->';
const identity = (repo: string, number: number) => ({ number, repository: { nameWithOwner: repo } });
const own = (number: number) => identity(github.path, number);
const PRIVATE = "example/private";

const subIssues: Record<number, unknown[]> = {
  1: [own(2), own(3), own(4), identity(PRIVATE, 9)],
  2: [own(5), own(6)],
  3: [own(7)],
};
const blockedBy: Record<number, unknown[]> = {
  4: [own(10)],
  5: [own(3)],
  6: [own(4)],
  7: [identity(PRIVATE, 8)],
};
const parents: Record<number, unknown> = { 2: own(1), 3: own(1), 4: own(1), 5: own(2), 6: own(2), 7: own(3) };

function fixture(options: { reverse?: boolean } = {}) {
  const requests: string[] = [];
  const states = new Map<number, string>();
  const store = createGitHubGraphStore({ repo: github.path, readScope: scope, transport: async (request: GitHubApiRequest) => {
    if (request.path === "graphql") {
      const query = String(request.body?.query);
      const variables = request.body?.variables as { owner: string; name: string; number: number };
      expect(`${variables.owner}/${variables.name}`).toBe(github.path);
      const relation = query.includes("subIssues(") ? "subIssues" : query.includes("blockedBy(") ? "blockedBy" : "parent";
      requests.push(`graphql ${relation} ${variables.number}`);
      const table = relation === "subIssues" ? subIssues : blockedBy;
      const value = relation === "parent" ? (parents[variables.number] ?? null) : { nodes: table[variables.number] ?? [], pageInfo: { hasNextPage: false } };
      return { data: { repository: { issue: { [relation]: value } } } };
    }
    expect(request.path).toMatch(/^repos\/example\/allowed\/issues\/\d+$/u);
    const number = Number(request.path.split("/").at(-1));
    requests.push(`rest ${number}`);
    if (options.reverse === true) await new Promise((resolve) => setTimeout(resolve, (12 - number) * 3));
    return { id: number + 100, number, title: "Synthetic node", body: block, state: states.get(number) ?? "open", updated_at: "2026-11-09T00:00:00Z", user: { login: "fixture" }, assignees: [], html_url: `https://github.com/${github.path}/issues/${number}` };
  } });
  return { store, requests, states };
}

test("scoped readSubtree stays within the request budget and never repeats a read", async () => {
  const { store, requests } = fixture();
  const nodes = await store.readSubtree({ id: "1" });
  expect(nodes.map((node) => node.ref.id)).toEqual(["2", "5", "6", "3", "7", "4"]);
  expect(requests.length).toBeLessThanOrEqual(28);
  expect(new Set(requests).size).toBe(requests.length);
  expect(nodes.find((node) => node.ref.id === "7")?.blockedBy).toEqual([{ id: `${PRIVATE}#8`, status: "unavailable" }]);
  expect(nodes.map((node) => node.parent?.id)).toEqual(["1", "2", "2", "1", "3", "1"]);
});

test("scoped readSubtree reads no denied repository", async () => {
  const { store, requests } = fixture();
  await store.readSubtree({ id: "1" });
  expect(requests.filter((request) => request.startsWith("rest"))).not.toContain("rest 8");
  expect(requests.filter((request) => request.includes("rest 9"))).toEqual([]);
});

test("a second readSubtree call reports state changed between calls", async () => {
  const { store, states } = fixture();
  expect((await store.readSubtree({ id: "1" })).find((node) => node.ref.id === "4")?.status).toBe("open");
  states.set(4, "closed");
  expect((await store.readSubtree({ id: "1" })).find((node) => node.ref.id === "4")?.status).toBe("closed");
});

test("sibling reads resolved in reverse order keep depth-first pre-order", async () => {
  const { store } = fixture({ reverse: true });
  expect((await store.readSubtree({ id: "1" })).map((node) => node.ref.id)).toEqual(["2", "5", "6", "3", "7", "4"]);
});

test("sibling subtrees descend concurrently, out of pre-order of read completion", async () => {
  const tree: Record<number, unknown[]> = {
    1: [own(2), own(3)],
    2: [own(4), own(5), own(6)],
    3: [own(7), own(8), own(9)],
  };
  const treeParents: Record<number, unknown> = {
    2: own(1), 3: own(1), 4: own(2), 5: own(2), 6: own(2), 7: own(3), 8: own(3), 9: own(3),
  };
  let inFlight: number[] = [];
  let crossed = false;
  const store = createGitHubGraphStore({ repo: github.path, readScope: scope, transport: async (request: GitHubApiRequest) => {
    if (request.path === "graphql") {
      const query = String(request.body?.query);
      const variables = request.body?.variables as { owner: string; name: string; number: number };
      const relation = query.includes("subIssues(") ? "subIssues" : query.includes("blockedBy(") ? "blockedBy" : "parent";
      const value = relation === "parent"
        ? (treeParents[variables.number] ?? null)
        : { nodes: relation === "subIssues" ? tree[variables.number] ?? [] : [], pageInfo: { hasNextPage: false } };
      return { data: { repository: { issue: { [relation]: value } } } };
    }
    const number = Number(request.path.split("/").at(-1));
    inFlight.push(number);
    if (inFlight.some((n) => n >= 4 && n <= 6) && inFlight.some((n) => n >= 7 && n <= 9)) crossed = true;
    await new Promise((resolve) => setTimeout(resolve, 5));
    inFlight = inFlight.filter((n) => n !== number);
    return { id: number + 100, number, title: "Synthetic node", body: block, state: "open", updated_at: "2026-11-09T00:00:00Z", user: { login: "fixture" }, assignees: [], html_url: `https://github.com/${github.path}/issues/${number}` };
  } });
  expect((await store.readSubtree({ id: "1" })).map((node) => node.ref.id)).toEqual(["2", "4", "5", "6", "3", "7", "8", "9"]);
  expect(crossed).toBe(true);
});

test("a node's blocker statuses are read concurrently and kept in order", async () => {
  const tree: Record<number, unknown[]> = { 1: [own(2)], 2: [] };
  const blocked: Record<number, unknown[]> = { 2: [own(10), own(11), own(12)] };
  let inFlight: number[] = [];
  let peak = 0;
  const store = createGitHubGraphStore({ repo: github.path, readScope: scope, transport: async (request: GitHubApiRequest) => {
    if (request.path === "graphql") {
      const query = String(request.body?.query);
      const variables = request.body?.variables as { owner: string; name: string; number: number };
      const relation = query.includes("subIssues(") ? "subIssues" : query.includes("blockedBy(") ? "blockedBy" : "parent";
      const value = relation === "parent"
        ? (variables.number === 2 ? own(1) : null)
        : { nodes: (relation === "subIssues" ? tree[variables.number] : blocked[variables.number]) ?? [], pageInfo: { hasNextPage: false } };
      return { data: { repository: { issue: { [relation]: value } } } };
    }
    const number = Number(request.path.split("/").at(-1));
    inFlight.push(number);
    if (number >= 10) peak = Math.max(peak, inFlight.filter((n) => n >= 10).length);
    await new Promise((resolve) => setTimeout(resolve, 5));
    inFlight = inFlight.filter((n) => n !== number);
    return { id: number + 100, number, title: "Synthetic node", body: block, state: "open", updated_at: "2026-11-09T00:00:00Z", user: { login: "fixture" }, assignees: [], html_url: `https://github.com/${github.path}/issues/${number}` };
  } });
  const nodes = await store.readSubtree({ id: "1" });
  expect(nodes.find((node) => node.ref.id === "2")?.blockedBy.map((ref) => ref.id)).toEqual(["10", "11", "12"]);
  expect(peak).toBe(3);
});
