import { expect, test } from "bun:test";
import { parseGraphArgs, runGraphCli } from "../src/cli/graph";
import { isSubtreeBatchQuery, parseSubtreeBatchAliases } from "./fixtures/graph-call-budget";
import { WorkGraph, WorkGraphError, SUBTREE_QUERY_PRIMARY_RATE_POINTS, checkGitHubConfinement, createGitHubGraphStore, decodeNodeBlock, encodeNodeBlock, estimateSubtreeQueryPrimaryRatePoints, ghApiArgs, hashGatedNodeFields, parseGhApiOutput, parseNodeSpec, type GitHubApiRequest, type ConfinementDeps, type GitHubApiTransport, type Probe } from "../src/graph/index";

const REPO = "the-metafactory/soma";
const PROBE: Probe = { type: "command", run: "bun test", timeoutSec: 600, expectExit: 0 };

test("comment batches retain each node's full posting order across independent cursors", async () => {
  const comment = (id: string, body: string) => ({ fullDatabaseId: id, body, author: { login: "ivy-agent" }, createdAt: "2026-10-10T10:00:00Z", url: `https://github.test/c/${id}` });
  const page = (nodes: unknown[], totalCount: number, hasNextPage = false, endCursor: string | null = null) => ({ issue: { comments: { nodes, totalCount, pageInfo: { hasNextPage, endCursor } } } });
  const queries: string[] = [];
  const transport: GitHubApiTransport = async (request) => {
    expect(request.path).toBe("graphql");
    const query = String(request.body?.query);
    queries.push(query);
    if (queries.length === 1) return { data: {
      n0: page([comment("3000000001", "first")], 2, true, "cursor-a"),
      n1: page([comment("3000000002", "other node")], 1),
    } };
    expect(query).toContain('after: "cursor-a"');
    expect(query).not.toContain("n1:");
    return { data: { n0: page([comment("3000000003", "receipt on last page")], 2) } };
  };
  const graph = new WorkGraph(createGitHubGraphStore({ repo: REPO, transport }));
  expect(await graph.listCommentsBatch([{ id: "497" }, { id: "jcfischer/seelite#10" }])).toEqual([
    [
      { id: "3000000001", body: "first", author: "ivy-agent", createdAt: "2026-10-10T10:00:00Z", url: "https://github.test/c/3000000001" },
      { id: "3000000003", body: "receipt on last page", author: "ivy-agent", createdAt: "2026-10-10T10:00:00Z", url: "https://github.test/c/3000000003" },
    ],
    [{ id: "3000000002", body: "other node", author: "ivy-agent", createdAt: "2026-10-10T10:00:00Z", url: "https://github.test/c/3000000002" }],
  ]);
  expect(queries).toHaveLength(2);
  expect(queries[0]).toContain('repository(owner: "jcfischer", name: "seelite")');
  expect(queries[0]).toContain("comments(first: 100");
});

test("a 340-node GitHub comment scan takes four bounded requests on every read", async () => {
  const sizes: number[] = [];
  const store = new WorkGraph(createGitHubGraphStore({ repo: REPO, transport: async (request) => {
    expect(request.path).toBe("graphql");
    const aliases = [...String(request.body?.query).matchAll(/(n\d+): repository/gu)].map((match) => match[1]);
    sizes.push(aliases.length);
    return { data: Object.fromEntries(aliases.map((alias) => [alias, { issue: { comments: {
      nodes: [], totalCount: 0, pageInfo: { hasNextPage: false, endCursor: null },
    } } }])) };
  } }));
  const refs = Array.from({ length: 340 }, (_, index) => ({ id: String(index + 1) }));
  expect(await store.listCommentsBatch(refs)).toEqual(Array.from({ length: 340 }, () => []));
  expect(await store.listCommentsBatch(refs)).toHaveLength(340);
  expect(sizes).toEqual([100, 100, 100, 40, 100, 100, 100, 40]);
  expect(await store.listCommentsBatch([])).toEqual([]);
  expect(sizes).toHaveLength(8);
});

test.each([
  ["missing issue", { data: { n0: { issue: null } } }],
  ["partial errors", { errors: [{ message: "unreadable" }], data: { n0: { issue: { comments: { nodes: [], totalCount: 0, pageInfo: { hasNextPage: false } } } } } }],
  ["short final page", { data: { n0: { issue: { comments: { nodes: [], totalCount: 1, pageInfo: { hasNextPage: false } } } } } }],
  ["missing cursor", { data: { n0: { issue: { comments: { nodes: [], totalCount: 1, pageInfo: { hasNextPage: true } } } } } }],
  ["unknown page status", { data: { n0: { issue: { comments: { nodes: [], totalCount: 0, pageInfo: {} } } } } }],
])("comment batches refuse %s instead of reporting clean", async (_name, response) => {
  const store = new WorkGraph(createGitHubGraphStore({ repo: REPO, transport: async () => response }));
  await expect(store.listCommentsBatch([{ id: "497" }])).rejects.toBeInstanceOf(WorkGraphError);
});

test("comment batches refuse a repeating cursor", async () => {
  let reads = 0;
  const store = new WorkGraph(createGitHubGraphStore({ repo: REPO, transport: async () => {
    reads += 1;
    return { data: { n0: { issue: { comments: {
      nodes: [{ fullDatabaseId: "1", body: "not a receipt" }], totalCount: 3,
      pageInfo: { hasNextPage: true, endCursor: "same" },
    } } } } };
  } }));
  await expect(store.listCommentsBatch([{ id: "497" }])).rejects.toThrow(/unusable pagination/u);
  expect(reads).toBe(2);
});

test("comment batches fall back to complete REST reads only on GraphQL quota exhaustion", async () => {
  const calls: string[] = [];
  const store = new WorkGraph(createGitHubGraphStore({ repo: REPO, transport: async (request) => {
    calls.push(request.path);
    if (request.path === "graphql") throw new WorkGraphError("backend", "GraphQL: API rate limit exceeded");
    expect(request.paginate).toBe(true);
    return [{ id: 1, body: "receipt", user: { login: "ivy-agent" } }];
  } }));
  expect(await store.listCommentsBatch([{ id: "497" }])).toEqual([[{ id: "1", body: "receipt", author: "ivy-agent" }]]);
  expect(calls).toEqual(["graphql", `repos/${REPO}/issues/497/comments`]);
});

test("scoped audit skips receipt enrichment even for a closed root with a completion binding", async () => {
  const { transport, calls } = fakeTransport({
    "POST graphql": { data: { repository: { issue: gql(497, "CLOSED", conn([])) } } },
    [`GET repos/${REPO}/issues/497`]: issuePayload({ state: "closed", body: typedBody({ autonomy: "approve", checkpointId: "cp-497", completion: validCompletion }) }),
    [`GET repos/${REPO}/issues/497/dependencies/blocked_by`]: [],
  });
  const output = await runGraphCli(parseGraphArgs(["graph", "audit", "497", "--scope", "build-brief-not-ready", "--json"]), {
    createStore: () => createGitHubGraphStore({ repo: REPO, transport }),
    resolveRepo: async () => ({ forge: "github", host: "github.com", path: REPO }),
  });
  expect(JSON.parse(output)).toEqual({ repo: REPO, root: "497", nodes: 1, buildBriefNotReady: [], githubCalls: { rest: 3, graphql: 1 } });
  expect(calls.some((call) => call.path.includes("comments"))).toBe(false);
});

test("scoped audit skips receipt enrichment when a closed descendant needs a state repair", async () => {
  const { transport, calls } = fakeTransport({
    "POST graphql": { data: { repository: { issue: gql(495, "OPEN", conn([
      gql(497, "CLOSED", counted(0), { assignees: { totalCount: 2, nodes: [] } }),
    ])) } } },
    [`GET repos/${REPO}/issues/495`]: issuePayload({ number: 495 }),
    [`GET repos/${REPO}/issues/495/dependencies/blocked_by`]: [],
    [`GET repos/${REPO}/issues/497`]: issuePayload({ state: "closed", body: typedBody({ autonomy: "approve", checkpointId: "cp-497", completion: validCompletion }) }),
    [`GET repos/${REPO}/issues/497/dependencies/blocked_by`]: [],
  });
  const output = await runGraphCli(parseGraphArgs(["graph", "audit", "495", "--scope", "build-brief-not-ready", "--json"]), {
    createStore: () => createGitHubGraphStore({ repo: REPO, transport }),
    resolveRepo: async () => ({ forge: "github", host: "github.com", path: REPO }),
  });
  expect(JSON.parse(output)).toEqual({ repo: REPO, root: "495", nodes: 2, buildBriefNotReady: [], githubCalls: { rest: 6, graphql: 1 } });
  expect(calls.some((call) => call.path.includes("comments"))).toBe(false);
});

interface Recorded extends GitHubApiRequest {
  key: string;
}

/** A tracker that never leaves the process: canned responses keyed by `METHOD path`. */
function fakeTransport(responses: Record<string, unknown>): { transport: GitHubApiTransport; calls: Recorded[] } {
  const calls: Recorded[] = [];
  const transport: GitHubApiTransport = async (request) => {
    const key = `${request.method} ${request.path}`;
    calls.push({ ...request, key });
    if (!(key in responses)) {
      // The ordinary issue payload omits the parent. Default the dedicated REST
      // endpoint to 404 and let parent-specific tests stub another result.
      if (request.path.endsWith("/parent")) {
        throw new WorkGraphError("backend", `gh api GET ${request.path} failed (exit 1): HTTP 404: Not Found`);
      }
      throw new Error(`unstubbed request: ${key}`);
    }
    return responses[key];
  };
  return { transport, calls };
}

function issuePayload(overrides: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    number: 497,
    id: 5043603420,
    title: "GraphStore seam + GitHub backend",
    body: "## Task\n\nimplement the seam",
    state: "open",
    updated_at: "2026-10-14T10:00:00Z",
    user: { login: "jcfischer" },
    assignees: [],
    html_url: "https://github.com/the-metafactory/soma/issues/497",
    ...overrides,
  };
}

function typedBody(block: Record<string, unknown>, text = "## Task\n\nimplement the seam"): string {
  return `${text}\n\n<!-- soma:work-graph-node\n${JSON.stringify(block)}\n-->`;
}

// --- transport and query budgets -------------------------------------------

test("paginated gh calls request slurped pages and flatten array responses", () => {
  const request: GitHubApiRequest = { method: "GET", path: `repos/${REPO}/issues/495/sub_issues`, paginate: true };

  expect(ghApiArgs(request)).toEqual([
    "api",
    "--method",
    "GET",
    `repos/${REPO}/issues/495/sub_issues`,
    "--paginate",
    "--slurp",
  ]);
  expect(parseGhApiOutput('[[{"number":501}],[{"number":510}]]', request)).toEqual([
    { number: 501 },
    { number: 510 },
  ]);
});

test("non-paginated gh responses retain their JSON shape", () => {
  const request: GitHubApiRequest = { method: "GET", path: `repos/${REPO}/issues/495` };
  expect(parseGhApiOutput('[[{"number":501}],[{"number":510}]]', request)).toEqual([
    [{ number: 501 }],
    [{ number: 510 }],
  ]);
});

test("the shipped subtree query stays inside its primary-rate budget", () => {
  expect(SUBTREE_QUERY_PRIMARY_RATE_POINTS).toBe(8);
  expect(SUBTREE_QUERY_PRIMARY_RATE_POINTS).toBeLessThanOrEqual(10);
  expect(estimateSubtreeQueryPrimaryRatePoints([50, 25, 10])).toBe(414);
});

// --- the node block ---------------------------------------------------------

test("the node block round-trips through the issue body and leaves the human text intact", () => {
  const spec = parseNodeSpec({
    title: "seam",
    autonomy: "auto",
    kind: "task",
    checkpointId: "cp-497",
    probes: [PROBE],
    body: "## Task\n\nimplement the seam",
  });
  const body = `${spec.body ?? ""}\n\n${encodeNodeBlock(spec)}`;
  const decoded = decodeNodeBlock(body);

  expect(decoded.text).toBe("## Task\n\nimplement the seam");
  expect(parseNodeSpec({ ...(JSON.parse(decoded.raw ?? "{}") as object), title: "seam" })).toEqual(
    parseNodeSpec({ title: "seam", autonomy: "auto", kind: "task", checkpointId: "cp-497", probes: [PROBE] }),
  );
});

test("an issue with no block decodes to plain text", () => {
  expect(decodeNodeBlock("just a question")).toEqual({ text: "just a question" });
});

// --- readNode ---------------------------------------------------------------

test("readNode types the node from the block and reports blockers with their status", async () => {
  const { transport } = fakeTransport({
    [`GET repos/${REPO}/issues/497`]: issuePayload({
      body: typedBody({ autonomy: "auto", kind: "Task", checkpointId: "cp-497", probes: [PROBE] }),
      assignees: [{ login: "jcfischer" }],
    }),
    [`GET repos/${REPO}/issues/497/dependencies/blocked_by`]: [
      issuePayload({ number: 495, id: 1, state: "closed" }),
      issuePayload({ number: 502, id: 2, state: "open" }),
    ],
  });

  const state = await createGitHubGraphStore({ repo: REPO, transport }).readNode({ id: "497" });

  expect(state.typed).toBe(true);
  expect(state.node.autonomy).toBe("auto");
  expect(state.node.kind).toBe("task");
  expect(state.node.probes).toEqual([PROBE]);
  expect(state.node.id).toBe("497");
  expect(state.writable).not.toBe(false);
  expect(state.author).toBe("jcfischer");
  expect(state.assignees).toEqual(["jcfischer"]);
  expect(state.body).toBe("## Task\n\nimplement the seam");
  expect(state.blockedBy).toEqual([
    { id: "495", status: "closed" },
    { id: "502", status: "open" },
  ]);
});

test("the parent edge comes from the dedicated REST endpoint without spending GraphQL quota", async () => {
  const { transport, calls } = fakeTransport({
    [`GET repos/${REPO}/issues/497`]: issuePayload(),
    [`GET repos/${REPO}/issues/497/parent`]: issuePayload({ number: 495, id: 5_000_495 }),
    [`GET repos/${REPO}/issues/497/dependencies/blocked_by`]: [],
  });

  const state = await createGitHubGraphStore({ repo: REPO, transport }).readNode({ id: "497" });

  expect(state.parent).toEqual({ id: "495" });
  expect(calls.map((call) => call.key)).toEqual([
    `GET repos/${REPO}/issues/497`,
    `GET repos/${REPO}/issues/497/parent`,
    `GET repos/${REPO}/issues/497/dependencies/blocked_by`,
  ]);
});

for (const status of [404, 410]) {
  test(`a REST parent ${status} is undefined, never an assumed root`, async () => {
    const transport: GitHubApiTransport = async (request) => {
      const key = `${request.method} ${request.path}`;
      if (key === `GET repos/${REPO}/issues/497`) return issuePayload();
      if (key === `GET repos/${REPO}/issues/497/parent`) {
        throw new WorkGraphError("backend", `gh api GET ${request.path} failed (exit 1): HTTP ${status}`);
      }
      if (key === `GET repos/${REPO}/issues/497/dependencies/blocked_by`) return [];
      throw new Error(`unstubbed request: ${key}`);
    };

    const state = await createGitHubGraphStore({ repo: REPO, transport }).readNode({ id: "497" });
    expect(state.parent).toBeUndefined();
  });
}

test("a non-missing REST parent error surfaces", async () => {
  const transport: GitHubApiTransport = async (request) => {
    const key = `${request.method} ${request.path}`;
    if (key === `GET repos/${REPO}/issues/497`) return issuePayload();
    if (key === `GET repos/${REPO}/issues/497/parent`) {
      throw new WorkGraphError("backend", `gh api GET ${request.path} failed (exit 1): HTTP 500`);
    }
    throw new Error(`unstubbed request: ${key}`);
  };

  expect(createGitHubGraphStore({ repo: REPO, transport }).readNode({ id: "497" })).rejects.toThrow(/HTTP 500/);
});

test("a hand-authored issue reads as the most-gated class, never as auto", async () => {
  const { transport } = fakeTransport({
    [`GET repos/${REPO}/issues/497`]: issuePayload(),
    [`GET repos/${REPO}/issues/497/dependencies/blocked_by`]: [],
  });

  const state = await createGitHubGraphStore({ repo: REPO, transport }).readNode({ id: "497" });

  expect(state.typed).toBe(false);
  expect(state.node.autonomy).toBe("approve");
  expect(state.node.probes).toBeUndefined();
  expect(state.node.checkpointId).toBeUndefined(); // and therefore cannot close
  expect(state.parseError).toBeUndefined();
});

test("a corrupt node block downgrades visibly — fail-safe class plus the reason", async () => {
  const { transport } = fakeTransport({
    [`GET repos/${REPO}/issues/497`]: issuePayload({
      body: typedBody({ autonomy: "auto", checkpointId: "cp-497" }), // auto with no probes
    }),
    [`GET repos/${REPO}/issues/497/dependencies/blocked_by`]: [],
  });

  const state = await createGitHubGraphStore({ repo: REPO, transport }).readNode({ id: "497" });

  expect(state.typed).toBe(false);
  expect(state.node.autonomy).toBe("approve");
  expect(state.parseError).toContain("probe");
});

// --- writes -----------------------------------------------------------------

test("createNode writes the block into the body and attaches to the parent by database id", async () => {
  const { transport, calls } = fakeTransport({
    [`POST repos/${REPO}/issues`]: issuePayload({ number: 513, id: 999 }),
    [`POST repos/${REPO}/issues/495/sub_issues`]: {},
  });

  const ref = await createGitHubGraphStore({ repo: REPO, transport }).createNode(
    parseNodeSpec({
      title: "verbs",
      autonomy: "auto",
      probes: [PROBE],
      body: "## Task\n\nbuild the verbs",
      parent: { id: "495" },
    }),
  );

  expect(ref).toEqual({ id: "513" });
  const created = calls[0]?.body as { title: string; body: string };
  expect(created.title).toBe("verbs");
  expect(created.body).toContain("## Task\n\nbuild the verbs");
  expect(created.body).toContain("soma:work-graph-node");
  // The sub-issue endpoint takes the database id, not the issue number.
  expect(calls[1]?.body).toEqual({ sub_issue_id: 999 });
});

test("a node created with blockers gets every blocked_by edge before its sub_issues link (#740)", async () => {
  const { transport, calls } = fakeTransport({
    [`POST repos/${REPO}/issues`]: issuePayload({ number: 513, id: 999 }),
    [`GET repos/${REPO}/issues/498`]: issuePayload({ number: 498, id: 4980 }),
    [`GET repos/${REPO}/issues/498/dependencies/blocked_by`]: [],
    [`POST repos/${REPO}/issues/513/dependencies/blocked_by`]: {},
    [`GET repos/${REPO}/issues/513`]: issuePayload({ number: 513, id: 999 }),
    [`POST repos/${REPO}/issues/495/sub_issues`]: {},
  });

  const created = await new WorkGraph(createGitHubGraphStore({ repo: REPO, transport })).createNode(
    { title: "blocked", autonomy: "approve", checkpointId: "cp", parent: { id: "495" } },
    [{ id: "498" }],
  );

  expect(created.attached).toBe(true);
  const writes = calls.filter((call) => call.method === "POST").map((call) => call.key);
  expect(writes).toEqual([
    `POST repos/${REPO}/issues`,
    `POST repos/${REPO}/issues/513/dependencies/blocked_by`,
    `POST repos/${REPO}/issues/495/sub_issues`,
  ]);
  expect(calls.at(-1)?.body).toEqual({ sub_issue_id: 999 });
});

test("a failed blocked_by write leaves the GitHub issue with no sub_issues link (#740)", async () => {
  const { transport, calls } = fakeTransport({
    [`POST repos/${REPO}/issues`]: issuePayload({ number: 513, id: 999 }),
    [`GET repos/${REPO}/issues/498`]: issuePayload({ number: 498, id: 4980 }),
    [`GET repos/${REPO}/issues/498/dependencies/blocked_by`]: [],
  });

  const created = await new WorkGraph(createGitHubGraphStore({ repo: REPO, transport })).createNode(
    { title: "blocked", autonomy: "approve", checkpointId: "cp", parent: { id: "495" } },
    [{ id: "498" }],
  );

  expect(created.attached).toBe(false);
  expect(created.edges.failed.map((edge) => edge.id)).toEqual(["498"]);
  expect(calls.some((call) => call.path.endsWith("/sub_issues"))).toBe(false);
});

test("createNode writes labels through, deduplicated and trimmed", async () => {
  const { transport, calls } = fakeTransport({
    [`POST repos/${REPO}/issues`]: issuePayload({ number: 514, id: 1000 }),
  });

  const spec = parseNodeSpec({
    title: "labelled",
    autonomy: "propose",
    kind: "grilling",
    body: "## Question\n\nwhich?",
    labels: ["orienteer:grilling", "orienteer:grilling", " orienteer:map "],
  });
  await createGitHubGraphStore({ repo: REPO, transport }).createNode(spec);

  // The whole POST body, not just the labels key — the transport contract is
  // what a reader trusts, so pin all of it rather than the part that changed.
  expect(calls[0]?.body).toEqual({
    title: "labelled",
    body: `## Question\n\nwhich?\n\n${encodeNodeBlock(spec)}`,
    labels: ["orienteer:grilling", "orienteer:map"],
  });
});

test("a node created without labels sends no labels key at all", async () => {
  const { transport, calls } = fakeTransport({
    [`POST repos/${REPO}/issues`]: issuePayload({ number: 515, id: 1001 }),
  });

  await createGitHubGraphStore({ repo: REPO, transport }).createNode(
    parseNodeSpec({ title: "bare", autonomy: "propose" }),
  );

  expect(calls[0]?.body).not.toHaveProperty("labels");
});

test("a label on the tracker cannot change what a verb decides", async () => {
  // The whole safety argument for labels: they are a derived view. An issue
  // labelled `orienteer:task` whose block says `grilling` reports grilling.
  const { transport } = fakeTransport({
    [`GET repos/${REPO}/issues/520`]: issuePayload({
      number: 520,
      id: 1,
      body: `## Question\n\n<!-- soma:work-graph-node\n{"autonomy":"approve","kind":"grilling"}\n-->`,
      labels: [{ name: "orienteer:task" }],
    }),
    [`GET repos/${REPO}/issues/520/dependencies/blocked_by`]: [],
  });

  const state = await createGitHubGraphStore({ repo: REPO, transport }).readNode({ id: "520" });
  expect(state.node.kind).toBe("grilling");
  expect(state.node.autonomy).toBe("approve");
});

test("addBlockingEdge resolves the blocker's database id and writes the native dependency", async () => {
  const { transport, calls } = fakeTransport({
    [`GET repos/${REPO}/issues/497`]: issuePayload({ number: 497, id: 5043603420 }),
    [`POST repos/${REPO}/issues/498/dependencies/blocked_by`]: {},
  });

  await createGitHubGraphStore({ repo: REPO, transport }).addBlockingEdge({ id: "497" }, { id: "498" });

  expect(calls[1]?.key).toBe(`POST repos/${REPO}/issues/498/dependencies/blocked_by`);
  expect(calls[1]?.body).toEqual({ issue_id: 5043603420 });
});

// --- cross-repo blockers (#749) ---------------------------------------------

const RANGER = "the-metafactory/ranger";

test("a blocker from a sibling repo reads back with its repo; one from this repo stays bare", async () => {
  const { transport } = fakeTransport({
    [`GET repos/${REPO}/issues/497`]: issuePayload(),
    [`GET repos/${REPO}/issues/497/dependencies/blocked_by`]: [
      issuePayload({ number: 116, id: 1, state: "open", repository_url: `https://api.github.com/repos/${RANGER}` }),
      issuePayload({ number: 495, id: 2, state: "closed", repository_url: "https://api.github.com/repos/The-Metafactory/Soma" }),
    ],
  });

  const state = await createGitHubGraphStore({ repo: REPO, transport }).readNode({ id: "497" });

  expect(state.blockedBy).toEqual([
    { id: `${RANGER}#116`, status: "open" },
    { id: "495", status: "closed" },
  ]);
});

test("a located id is read in its own repo, and its blockers are named relative to this store", async () => {
  const { transport, calls } = fakeTransport({
    [`GET repos/${RANGER}/issues/116`]: issuePayload({ number: 116, repository_url: `https://api.github.com/repos/${RANGER}` }),
    [`GET repos/${RANGER}/issues/116/dependencies/blocked_by`]: [
      issuePayload({ number: 497, id: 3, repository_url: `https://api.github.com/repos/${REPO}` }),
    ],
  });

  const state = await createGitHubGraphStore({ repo: REPO, transport }).readNode({ id: `${RANGER}#116` });

  expect(state.ref.id).toBe(`${RANGER}#116`);
  expect(state.writable).toBe(false);
  expect(state.blockedBy).toEqual([{ id: "497", status: "open" }]);
  expect(calls.map((call) => call.key)).toEqual([
    `GET repos/${RANGER}/issues/116`,
    `GET repos/${RANGER}/issues/116/parent`,
    `GET repos/${RANGER}/issues/116/dependencies/blocked_by`,
  ]);
});

test("a located read keeps its repo when the payload names none, and so does its parent", async () => {
  const { transport } = fakeTransport({
    [`GET repos/${RANGER}/issues/116`]: issuePayload({ number: 116, parent: { number: 98 } }),
    [`GET repos/${RANGER}/issues/116/dependencies/blocked_by`]: [],
  });

  const state = await createGitHubGraphStore({ repo: REPO, transport }).readNode({ id: `${RANGER}#116` });

  expect(state.ref.id).toBe(`${RANGER}#116`);
  expect(state.writable).toBe(false);
  expect(state.parent).toEqual({ id: `${RANGER}#98` });
});

test("readNode treats a differently cased own-repo path as writable", async () => {
  const { transport } = fakeTransport({
    [`GET repos/${REPO}/issues/497`]: issuePayload({ repository_url: `https://api.github.com/repos/${REPO.toUpperCase()}` }),
    [`GET repos/${REPO}/issues/497/dependencies/blocked_by`]: [],
  });
  const state = await createGitHubGraphStore({ repo: REPO, transport }).readNode({ id: "497" });
  expect(state.ref.id).toBe("497");
  expect(state.writable).not.toBe(false);
});

test("addBlockingEdge reads a sibling-repo blocker's database id where it lives", async () => {
  const { transport, calls } = fakeTransport({
    [`GET repos/${RANGER}/issues/97`]: issuePayload({ number: 97, id: 7_000_097 }),
    [`POST repos/${REPO}/issues/498/dependencies/blocked_by`]: {},
  });

  await createGitHubGraphStore({ repo: REPO, transport }).addBlockingEdge({ id: `${RANGER}#97` }, { id: "498" });

  expect(calls.map((call) => call.key)).toEqual([`GET repos/${RANGER}/issues/97`, `POST repos/${REPO}/issues/498/dependencies/blocked_by`]);
  expect(calls[1]?.body).toEqual({ issue_id: 7_000_097 });
});

test("the store never writes to a sibling repo's node, whatever id it is handed", async () => {
  const { transport, calls } = fakeTransport({
    // Assigned to the acting identity, so a release would have to write.
    [`GET repos/${RANGER}/issues/116`]: issuePayload({ number: 116, assignees: [{ login: "ivy" }] }),
    [`GET repos/${REPO}/issues/497`]: issuePayload(),
  });
  const store = createGitHubGraphStore({ repo: REPO, transport });
  const sibling = { id: `${RANGER}#116` };

  await expect(store.claim(sibling, "ivy")).rejects.toThrow(/writes only to its own repository/u);
  await expect(store.release(sibling, "ivy")).rejects.toThrow(/writes only to its own repository/u);
  await expect(store.postComment(sibling, "hi")).rejects.toThrow(/writes only to its own repository/u);
  await expect(store.writeRawBody(sibling, "body")).rejects.toThrow(/writes only to its own repository/u);
  await expect(store.addBlockingEdge({ id: "497" }, sibling)).rejects.toThrow(/writes only to its own repository/u);
  await expect(store.createNode({ title: "t", autonomy: "approve", checkpointId: "cp", parent: sibling } as never)).rejects.toThrow(/writes only to its own repository/u);
  // Nothing written — not even the child issue a sibling parent would have orphaned.
  expect(calls.filter((call) => call.method !== "GET")).toEqual([]);
});

test("a sibling repo's path reads back lower-cased, the same id a typed ref resolves to", async () => {
  const { transport } = fakeTransport({
    [`GET repos/${REPO}/issues/497`]: issuePayload(),
    [`GET repos/${REPO}/issues/497/dependencies/blocked_by`]: [
      issuePayload({ number: 116, id: 1, repository_url: "https://api.github.com/repos/The-Metafactory/Ranger" }),
    ],
  });

  const state = await createGitHubGraphStore({ repo: REPO, transport }).readNode({ id: "497" });

  expect(state.blockedBy).toEqual([{ id: `${RANGER}#116`, status: "open" }]);
});

test("an id that is neither a number nor owner/name#N never reaches a request path", async () => {
  const { transport, calls } = fakeTransport({});
  const store = createGitHubGraphStore({ repo: REPO, transport });
  for (const id of [REPO, "a#b", "../x#1", `${REPO}/extra#1`, "csoc&5", "root"]) {
    await expect(store.readNode({ id })).rejects.toThrow();
  }
  expect(calls).toEqual([]);
});

// --- readSubtree: the membership subtree, confirmed (#557, #576) ------------
//
// These pin behaviour a direct-children fixture cannot reach, so it is worth
// recording how they were shown to bite. Each mutation below was applied to
// `src/work-graph-github.ts` by hand and reverted; there is no committed
// harness, so treat this as a reproduction recipe rather than a standing gate:
//
//   1. `readSubtree`: prune closed subtrees instead of descending — return
//      early from `visit` when the node is closed.     → 3 of these fail
//   2. `completeChildren`: drop the `childrenTruncated` check and always
//      return `node.children`.                         → 2 of these fail
//   3. `visit`: remove the `seen` guard.               → does not terminate
//   4. `readSubtree`: ignore `stateTruncated` and trust the short page.
//                                                      → 1 of these fails
//
// Mutation 3 is why the cycle case asserts at all: a `seen` set over a shape
// GitHub currently guarantees to be a tree reads like dead code until you take
// it out.

/** A `subIssues` connection as GraphQL returns it. */
function conn(nodes: unknown[], overrides: { totalCount?: number; hasNextPage?: boolean; endCursor?: string } = {}) {
  return {
    totalCount: overrides.totalCount ?? nodes.length,
    pageInfo: { hasNextPage: overrides.hasNextPage ?? false, endCursor: overrides.endCursor ?? null },
    nodes,
  };
}

/** A node on the walk's bottom row: counted, not fetched. */
function counted(totalCount: number) {
  return { totalCount };
}

/**
 * One node as the walk query returns it — every field of `NODE_FIELDS`, since
 * the whole point of #576 is that the walk carries a complete `NodeState`.
 */
function gql(
  number: number,
  state: "OPEN" | "CLOSED",
  subIssues: unknown = counted(0),
  overrides: Record<string, unknown> = {},
) {
  return {
    number,
    state,
    updatedAt: "2026-10-14T10:00:00Z",
    title: `node ${number}`,
    body: "",
    url: `https://github.com/${REPO}/issues/${number}`,
    databaseId: 5_000_000 + number,
    author: { login: "jcfischer" },
    assignees: { totalCount: 0, nodes: [] },
    blockedBy: { totalCount: 0, nodes: [] },
    subIssues,
    ...overrides,
  };
}

const ids = (states: { ref: { id: string } }[]) => states.map((state) => state.ref.id);

/**
 * Serves the walk query by `variables.number` (and by cursor where a test pages),
 * so one fake can answer the re-rooted follow-ups the walk issues. REST paths
 * fall through to `rest`, which is how the `readNode` repair path is stubbed.
 */
function subtreeTransport(
  pages: Record<string, unknown>,
  rest: Record<string, unknown> = {},
): { transport: GitHubApiTransport; keys: string[] } {
  const keys: string[] = [];
  const transport: GitHubApiTransport = async (request) => {
    if (request.path !== "graphql") {
      const key = `${request.method} ${request.path}`;
      keys.push(key);
      if (request.path.endsWith("/parent")) {
        throw new WorkGraphError("backend", `gh api GET ${request.path} failed (exit 1): HTTP 404: Not Found`);
      }
      if (!(key in rest)) throw new Error(`unstubbed rest request: ${key}`);
      return rest[key];
    }
    const query = request.body?.query;
    if (typeof query === "string" && isSubtreeBatchQuery(query)) {
      const refs = parseSubtreeBatchAliases(query);
      keys.push(`batch:${refs.map(({ number }) => number).join(",")}`);
      return { data: Object.fromEntries(refs.map(({ alias, number }) => [alias, { issue: pages[number] }])) };
    }
    const variables = (request.body?.variables ?? {}) as { number?: number; after?: string | null };
    const key = variables.after == null ? String(variables.number) : `${variables.number}@${variables.after}`;
    keys.push(key);
    if (!(key in pages)) throw new Error(`unstubbed subtree request: ${key}`);
    return { data: { repository: { issue: pages[key] } } };
  };
  return { transport, keys };
}

test("the GitHub frontier reports sibling-repo members as unwritable in one subtree read, matching claim confinement", async () => {
  const { transport, keys } = subtreeTransport({
    "495": gql(495, "OPEN", conn([
      gql(497, "OPEN", counted(0), { repository: { nameWithOwner: REPO.toUpperCase() } }),
      gql(497, "OPEN", counted(0), { repository: { nameWithOwner: RANGER } }),
    ])),
  }, {
    [`GET repos/${RANGER}/issues/497`]: issuePayload({ repository_url: `https://api.github.com/repos/${RANGER}` }),
  });
  const store = createGitHubGraphStore({ repo: REPO, transport });
  const graph = new WorkGraph(store);
  const report = await graph.frontierReport({ id: "495" });

  expect(ids(report.frontier)).toEqual(["497"]);
  expect(report.frontier[0]?.writable).not.toBe(false);
  expect(ids(report.notWritable)).toEqual([`${RANGER}#497`]);
  expect(report.notWritable[0]?.writable).toBe(false);
  expect(keys).toEqual(["495"]);
  await expect(store.claim(report.notWritable[0].ref, "ivy-agent")).rejects.toThrow(/writes only to its own repository/u);
  expect(keys).toEqual(["495", `GET repos/${RANGER}/issues/497`]);
});

test("the walk descends into closed nodes and reports the whole subtree depth-first", async () => {
  // #501 and #510 are closed and each carries open scaffold — the case a
  // one-level walk lost twice over, and the common one, not the exotic one.
  // Closed nodes are *reported* now, not filtered here: §2.4 is the contract
  // layer's predicate, and a store that pre-filters is deciding it instead.
  const { transport } = subtreeTransport({
    "495": gql(
      495,
      "OPEN",
      conn([
        gql(497, "OPEN"),
        gql(501, "CLOSED", conn([gql(556, "OPEN")])),
        gql(510, "CLOSED", conn([gql(560, "OPEN"), gql(561, "CLOSED")])),
      ]),
    ),
  });

  const subtree = await createGitHubGraphStore({ repo: REPO, transport }).readSubtree({ id: "495" });

  // Pre-order: each node is followed by its own scaffold, so provenance reads
  // off the listing itself.
  expect(ids(subtree)).toEqual(["497", "501", "556", "510", "560", "561"]);
});

test("every node arrives confirmed, with the parent the walk arrived on", async () => {
  // The whole of #576: no second read is needed because the walk already holds
  // status, assignees, blockers, author and the typed block. `parent` is free —
  // it is the edge we traversed.
  const { transport, keys } = subtreeTransport({
    "495": gql(
      495,
      "OPEN",
      conn([
        gql(501, "CLOSED", conn([
          gql(556, "OPEN", counted(0), {
            body: typedBody({ autonomy: "approve", kind: "grilling" }, "the question"),
            assignees: { totalCount: 1, nodes: [{ login: "ivy-agent" }] },
            blockedBy: { totalCount: 1, nodes: [{ number: 499, state: "CLOSED" }] },
          }),
        ])),
      ]),
    ),
  });

  const subtree = await createGitHubGraphStore({ repo: REPO, transport }).readSubtree({ id: "495" });
  const scaffold = subtree.find((state) => state.ref.id === "556");

  expect(scaffold?.parent).toEqual({ id: "501" });
  expect(scaffold?.assignees).toEqual(["ivy-agent"]);
  expect(scaffold?.blockedBy).toEqual([{ id: "499", status: "closed" }]);
  expect(scaffold?.author).toBe("jcfischer");
  expect(scaffold?.typed).toBe(true);
  expect(scaffold?.node.kind).toBe("grilling");
  expect(scaffold?.body).toBe("the question");
  // One query. That is the property, and counting calls is the only assertion
  // that actually holds it.
  expect(keys).toEqual(["495"]);
});

test("a short assignees or blockedBy page is repaired by a direct read, never trusted", async () => {
  // A short `assignees` page makes a claimed node look unclaimed and a short
  // `blockedBy` page makes a blocked node look takeable — false *positives*,
  // and with the second read gone nothing downstream would catch them.
  const { transport, keys } = subtreeTransport(
    {
      "495": gql(
        495,
        "OPEN",
        conn([gql(497, "OPEN", counted(0), { assignees: { totalCount: 40, nodes: [{ login: "a" }] } })]),
      ),
    },
    {
      [`GET repos/${REPO}/issues/497`]: issuePayload({ number: 497, assignees: [{ login: "a" }, { login: "b" }] }),
      [`GET repos/${REPO}/issues/497/dependencies/blocked_by`]: [],
    },
  );

  const subtree = await createGitHubGraphStore({ repo: REPO, transport }).readSubtree({ id: "495" });

  expect(subtree[0]?.assignees).toEqual(["a", "b"]);
  // The repair must not cost the membership edge: `readNode` resolves a parent
  // of its own (here the fake says none), and the walk's answer is the one the
  // seam promised.
  expect(subtree[0]?.parent).toEqual({ id: "495" });
  expect(keys).toEqual([
    "495",
    `GET repos/${REPO}/issues/497`,
    `GET repos/${REPO}/issues/497/parent`,
    `GET repos/${REPO}/issues/497/dependencies/blocked_by`,
  ]);
});

test("the walk names a sibling-repo child with its repo and re-roots it there (#749)", async () => {
  const pages: Record<string, unknown> = {
    "495": gql(495, "OPEN", conn([gql(116, "OPEN", counted(1), { repository: { nameWithOwner: "the-metafactory/ranger" } })])),
  };
  const seen: unknown[] = [];
  const transport: GitHubApiTransport = async (request) => {
    if (request.path !== "graphql") throw new Error(`unexpected rest ${request.path}`);
    const variables = (request.body as { variables: { owner: string; name: string; number: number } }).variables;
    seen.push(variables);
    if (variables.name === "ranger") return { data: { repository: { issue: gql(116, "OPEN", conn([gql(5, "OPEN", counted(0), { repository: { nameWithOwner: "the-metafactory/ranger" } })]), { repository: { nameWithOwner: "the-metafactory/ranger" } }) } } };
    return { data: { repository: { issue: pages[String(variables.number)] } } };
  };

  const subtree = await createGitHubGraphStore({ repo: REPO, transport }).readSubtree({ id: "495" });

  expect(ids(subtree)).toEqual(["the-metafactory/ranger#116", "the-metafactory/ranger#5"]);
  expect(seen).toContainEqual(expect.objectContaining({ owner: "the-metafactory", name: "ranger", number: 116 }));
});

test("the walk names a sibling-repo blocker with its repo (#749)", async () => {
  const blockedBy = {
    totalCount: 2,
    nodes: [
      { number: 116, state: "OPEN", repository: { nameWithOwner: "the-metafactory/ranger" } },
      { number: 495, state: "CLOSED", repository: { nameWithOwner: REPO } },
    ],
  };
  const { transport } = subtreeTransport({ "495": gql(495, "OPEN", conn([gql(497, "OPEN", counted(0), { blockedBy })])) });

  const subtree = await createGitHubGraphStore({ repo: REPO, transport }).readSubtree({ id: "495" });

  expect(subtree[0]?.blockedBy).toEqual([
    { id: "the-metafactory/ranger#116", status: "open" },
    { id: "495", status: "closed" },
  ]);
});

test("the root itself is never in its own subtree, however it is stated", async () => {
  const { transport } = subtreeTransport({ "495": gql(495, "OPEN", conn([gql(497, "OPEN")])) });

  expect(ids(await createGitHubGraphStore({ repo: REPO, transport }).readSubtree({ id: "495" }))).toEqual(["497"]);
});

test("a GraphQL rate limit falls back to a whole REST subtree in depth-first order", async () => {
  const calls: string[] = [];
  const transport: GitHubApiTransport = async (request) => {
    const key = `${request.method} ${request.path}`;
    calls.push(key);
    if (key === "POST graphql") {
      throw new WorkGraphError(
        "backend",
        "gh api POST graphql failed (exit 1): gh: API rate limit already exceeded for user ID 1.",
      );
    }
    const responses: Record<string, unknown> = {
      [`GET repos/${REPO}/issues/495/sub_issues?per_page=100`]: [
        issuePayload({ number: 501, id: 5_000_501, state: "closed", title: "node 501" }),
      ],
      [`GET repos/${REPO}/issues/501/dependencies/blocked_by`]: [],
      [`GET repos/${REPO}/issues/501/sub_issues?per_page=100`]: [
        issuePayload({ number: 556, id: 5_000_556, state: "open", title: "node 556" }),
      ],
      [`GET repos/${REPO}/issues/556/dependencies/blocked_by`]: [
        issuePayload({ number: 499, id: 5_000_499, state: "closed" }),
      ],
      [`GET repos/${REPO}/issues/556/sub_issues?per_page=100`]: [],
    };
    if (!(key in responses)) throw new Error(`unstubbed request: ${key}`);
    return responses[key];
  };

  const subtree = await createGitHubGraphStore({ repo: REPO, transport }).readSubtree({ id: "495" });

  expect(ids(subtree)).toEqual(["501", "556"]);
  expect(subtree.map((state) => state.parent?.id)).toEqual(["495", "501"]);
  expect(subtree[1]?.blockedBy).toEqual([{ id: "499", status: "closed" }]);
  expect(calls).toEqual([
    "POST graphql",
    `GET repos/${REPO}/issues/495/sub_issues?per_page=100`,
    `GET repos/${REPO}/issues/501/dependencies/blocked_by`,
    `GET repos/${REPO}/issues/501/sub_issues?per_page=100`,
    `GET repos/${REPO}/issues/556/dependencies/blocked_by`,
    `GET repos/${REPO}/issues/556/sub_issues?per_page=100`,
  ]);
});

test("the REST fallback reads a sibling-repo child's blockers in that repo (#749)", async () => {
  const calls: string[] = [];
  const transport: GitHubApiTransport = async (request) => {
    const key = `${request.method} ${request.path}`;
    calls.push(key);
    if (key === "POST graphql") throw new WorkGraphError("backend", "GraphQL: API rate limit exceeded");
    const responses: Record<string, unknown> = {
      [`GET repos/${REPO}/issues/495/sub_issues?per_page=100`]: [
        issuePayload({ number: 116, id: 5_000_116, repository_url: "https://api.github.com/repos/the-metafactory/ranger" }),
      ],
      [`GET repos/the-metafactory/ranger/issues/116/dependencies/blocked_by`]: [],
      [`GET repos/the-metafactory/ranger/issues/116/sub_issues?per_page=100`]: [],
    };
    if (!(key in responses)) throw new Error(`unstubbed request: ${key}`);
    return responses[key];
  };

  const subtree = await createGitHubGraphStore({ repo: REPO, transport }).readSubtree({ id: "495" });

  expect(ids(subtree)).toEqual(["the-metafactory/ranger#116"]);
  expect(subtree[0]?.writable).toBe(false);
  expect(calls).toContain(`GET repos/the-metafactory/ranger/issues/116/dependencies/blocked_by`);
});

test("REST subtree fallback deduplicates repeated and cyclic membership edges", async () => {
  const transport: GitHubApiTransport = async (request) => {
    const key = `${request.method} ${request.path}`;
    if (key === "POST graphql") throw new WorkGraphError("backend", "GraphQL: API rate limit exceeded");
    const responses: Record<string, unknown> = {
      [`GET repos/${REPO}/issues/495/sub_issues?per_page=100`]: [
        issuePayload({ number: 501, id: 5_000_501 }),
        issuePayload({ number: 501, id: 5_000_501 }),
      ],
      [`GET repos/${REPO}/issues/501/dependencies/blocked_by`]: [],
      [`GET repos/${REPO}/issues/501/sub_issues?per_page=100`]: [
        issuePayload({ number: 495, id: 5_000_495 }),
      ],
    };
    if (!(key in responses)) throw new Error(`unstubbed request: ${key}`);
    return responses[key];
  };

  expect(ids(await createGitHubGraphStore({ repo: REPO, transport }).readSubtree({ id: "495" }))).toEqual(["501"]);
});

test("a non-rate-limit GraphQL subtree error never falls back", async () => {
  const calls: string[] = [];
  const transport: GitHubApiTransport = async (request) => {
    calls.push(`${request.method} ${request.path}`);
    throw new WorkGraphError("backend", "GraphQL: field unavailable");
  };

  expect(createGitHubGraphStore({ repo: REPO, transport }).readSubtree({ id: "495" })).rejects.toThrow(
    /field unavailable/,
  );
  expect(calls).toEqual(["POST graphql"]);
});

test("a node deeper than the query reaches is re-rooted, not silently dropped", async () => {
  // #564 sits on the bottom row: the walk has its count but not its children.
  const { transport, keys } = subtreeTransport({
    "495": gql(495, "OPEN", conn([gql(557, "CLOSED", conn([gql(564, "CLOSED", counted(1))]))])),
    "564": gql(564, "CLOSED", conn([gql(999, "OPEN")])),
  });

  const subtree = await createGitHubGraphStore({ repo: REPO, transport }).readSubtree({ id: "495" });

  expect(ids(subtree)).toEqual(["557", "564", "999"]);
  expect(keys).toEqual(["495", "564"]);
});

test("a level that hit its page size is completed by re-rooting, where the children page", async () => {
  // Re-fetching in place would return the same truncated set — the completion
  // has to happen where the children are the *top* connection.
  const { transport, keys } = subtreeTransport({
    "495": gql(495, "OPEN", conn([gql(501, "CLOSED", conn([gql(556, "OPEN")], { totalCount: 2 }))])),
    "501": gql(501, "CLOSED", conn([gql(556, "OPEN"), gql(560, "OPEN")])),
  });

  const subtree = await createGitHubGraphStore({ repo: REPO, transport }).readSubtree({ id: "495" });

  expect(ids(subtree)).toEqual(["501", "556", "560"]);
  expect(keys).toEqual(["495", "501"]);
});

test("the root's children are cursor-paged to completion", async () => {
  const { transport, keys } = subtreeTransport({
    "495": gql(495, "OPEN", conn([gql(497, "OPEN")], { totalCount: 2, hasNextPage: true, endCursor: "Y3Vy" })),
    "495@Y3Vy": gql(495, "OPEN", conn([gql(511, "OPEN")], { totalCount: 2 })),
  });

  const subtree = await createGitHubGraphStore({ repo: REPO, transport }).readSubtree({ id: "495" });

  expect(ids(subtree)).toEqual(["497", "511"]);
  expect(keys).toEqual(["495", "495@Y3Vy"]);
});

test("more pages with no cursor to fetch them refuses, rather than reading short", async () => {
  const { transport } = subtreeTransport({
    "495": gql(495, "OPEN", conn([gql(497, "OPEN")], { totalCount: 2, hasNextPage: true })),
  });

  expect(createGitHubGraphStore({ repo: REPO, transport }).readSubtree({ id: "495" })).rejects.toThrow(
    /more children but no cursor/,
  );
});

test("an unreadable hasNextPage refuses instead of passing for a last page", async () => {
  // `!== true` would have read this as "that was the last page" and returned a
  // short list — the one direction §2.4 cannot recover.
  const { transport } = subtreeTransport({
    "495": gql(495, "OPEN", { totalCount: 1, pageInfo: {}, nodes: [gql(497, "OPEN")] }),
  });

  expect(createGitHubGraphStore({ repo: REPO, transport }).readSubtree({ id: "495" })).rejects.toThrow(
    /no usable hasNextPage/,
  );
});

test("a repeated pagination cursor refuses instead of looping forever", async () => {
  // Without the progress check this never terminates, so it never reaches the
  // totalCount check that would otherwise catch the bad page run.
  const { transport } = subtreeTransport({
    "495": gql(495, "OPEN", conn([gql(497, "OPEN")], { totalCount: 9, hasNextPage: true, endCursor: "same" })),
    "495@same": gql(495, "OPEN", conn([gql(511, "OPEN")], { totalCount: 9, hasNextPage: true, endCursor: "same" })),
  });

  expect(createGitHubGraphStore({ repo: REPO, transport }).readSubtree({ id: "495" })).rejects.toThrow(
    /repeated a pagination cursor/,
  );
});

test("a page run that does not add up to totalCount refuses", async () => {
  // Nothing is left to recover with at the top level: the count is the only
  // witness that the walk saw every child.
  const { transport } = subtreeTransport({
    "495": gql(495, "OPEN", conn([gql(497, "OPEN")], { totalCount: 2 })),
  });

  expect(createGitHubGraphStore({ repo: REPO, transport }).readSubtree({ id: "495" })).rejects.toThrow(
    /reported 2 children but paging returned 1/,
  );
});

test("a node reachable twice is reported once, and a cycle terminates", async () => {
  const { transport } = subtreeTransport({
    "495": gql(495, "OPEN", conn([gql(497, "OPEN", conn([gql(511, "OPEN")])), gql(511, "OPEN", conn([gql(497, "OPEN")]))])),
  });

  expect(ids(await createGitHubGraphStore({ repo: REPO, transport }).readSubtree({ id: "495" }))).toEqual([
    "497",
    "511",
  ]);
});

test("a non-numeric node ref is refused before any request goes out", async () => {
  const { transport, keys } = subtreeTransport({});

  expect(createGitHubGraphStore({ repo: REPO, transport }).readSubtree({ id: "root" })).rejects.toThrow(
    /not an issue number/,
  );
  expect(keys).toEqual([]);
});

test("the frontier is one backend call over the whole subtree", async () => {
  // The #530 target, stated as the only assertion that can hold it. Before
  // #576 this shape cost 1 + 3N spawns at ~600ms each; the count is the unit
  // that actually costs, and a wall-clock assertion would measure the network.
  const { transport, keys } = subtreeTransport({
    "495": gql(
      495,
      "OPEN",
      conn([
        gql(527, "OPEN"),
        gql(501, "CLOSED", conn([gql(556, "OPEN")])),
        gql(510, "CLOSED", conn([
          gql(560, "OPEN"),
          gql(561, "OPEN", counted(0), { assignees: { totalCount: 1, nodes: [{ login: "jcfischer" }] } }),
          gql(562, "OPEN", counted(0), { blockedBy: { totalCount: 1, nodes: [{ number: 560, state: "OPEN" }] } }),
        ])),
      ]),
    ),
  });

  const graph = new WorkGraph(createGitHubGraphStore({ repo: REPO, transport }));
  const frontier = await graph.frontier({ id: "495" });

  // 561 withheld as claimed, 562 as blocked, 501/510 as closed; 560 first because it blocks 562.
  expect(ids(frontier)).toEqual(["560", "527", "556"]);
  expect(keys).toEqual(["495"]);
});

// --- claim ------------------------------------------------------------------

test("an uncontested claim is held after the re-read", async () => {
  const { transport, calls } = fakeTransport({
    [`GET repos/${REPO}/issues/497`]: issuePayload({ assignees: [{ login: "ivy-agent" }] }),
    [`POST repos/${REPO}/issues/497/assignees`]: {},
  });

  const result = await createGitHubGraphStore({ repo: REPO, transport }).claim({ id: "497" }, "ivy-agent");

  expect(result).toEqual({ held: true, identity: "ivy-agent", holder: "ivy-agent", assignees: ["ivy-agent"] });
  expect(calls.map((call) => call.key)).toEqual([
    `GET repos/${REPO}/issues/497`,
    `POST repos/${REPO}/issues/497/assignees`,
    `GET repos/${REPO}/issues/497`,
  ]);
});

test("a losing racer removes itself, so the assignee set converges on one holder", async () => {
  const { transport, calls } = fakeTransport({
    // Re-read shows the race: "Ada" sorts first by code point.
    [`GET repos/${REPO}/issues/497`]: issuePayload({ assignees: [{ login: "ivy-agent" }, { login: "Ada" }] }),
    [`POST repos/${REPO}/issues/497/assignees`]: {},
    [`DELETE repos/${REPO}/issues/497/assignees`]: {},
  });

  const result = await createGitHubGraphStore({ repo: REPO, transport }).claim({ id: "497" }, "ivy-agent");

  expect(result.held).toBe(false);
  expect(result.holder).toBe("Ada");
  expect(result.assignees).toEqual(["Ada"]);
  expect(calls.at(-1)?.key).toBe(`DELETE repos/${REPO}/issues/497/assignees`);
  expect(calls.at(-1)?.body).toEqual({ assignees: ["ivy-agent"] });
});

test("claiming a closed issue is refused by the backend too", async () => {
  const { transport, calls } = fakeTransport({
    [`GET repos/${REPO}/issues/497`]: issuePayload({ state: "closed" }),
  });

  let thrown: unknown;
  try {
    await createGitHubGraphStore({ repo: REPO, transport }).claim({ id: "497" }, "ivy-agent");
  } catch (error) {
    thrown = error;
  }
  expect(thrown).toBeInstanceOf(WorkGraphError);
  expect((thrown as WorkGraphError).code).toBe("node-closed");
  expect(calls).toHaveLength(1);
});

// --- release ----------------------------------------------------------------

test("a self-release removes the acting identity from the assignee set", async () => {
  const { transport, calls } = fakeTransport({
    [`GET repos/${REPO}/issues/497`]: issuePayload({ assignees: [{ login: "ivy-agent" }] }),
    [`DELETE repos/${REPO}/issues/497/assignees`]: {},
  });

  const result = await createGitHubGraphStore({ repo: REPO, transport }).release({ id: "497" }, "ivy-agent");

  expect(result).toEqual({ released: true, identity: "ivy-agent", assignees: [] });
  expect(calls.map((call) => call.key)).toEqual([
    `GET repos/${REPO}/issues/497`,
    `DELETE repos/${REPO}/issues/497/assignees`,
    `GET repos/${REPO}/issues/497`,
  ]);
  expect(calls[1]?.body).toEqual({ assignees: ["ivy-agent"] });
});

test("releasing a claim you do not hold is a no-op — it never unassigns another identity", async () => {
  const { transport, calls } = fakeTransport({
    [`GET repos/${REPO}/issues/497`]: issuePayload({ assignees: [{ login: "Ada" }] }),
  });

  const result = await createGitHubGraphStore({ repo: REPO, transport }).release({ id: "497" }, "ivy-agent");

  expect(result).toEqual({ released: false, identity: "ivy-agent", assignees: ["Ada"] });
  expect(calls).toHaveLength(1);
  expect(calls[0]?.key).toBe(`GET repos/${REPO}/issues/497`);
});

test("releasing a closed issue is refused by the backend too", async () => {
  const { transport, calls } = fakeTransport({
    [`GET repos/${REPO}/issues/497`]: issuePayload({ state: "closed" }),
  });

  let thrown: unknown;
  try {
    await createGitHubGraphStore({ repo: REPO, transport }).release({ id: "497" }, "ivy-agent");
  } catch (error) {
    thrown = error;
  }
  expect(thrown).toBeInstanceOf(WorkGraphError);
  expect((thrown as WorkGraphError).code).toBe("node-closed");
  expect(calls).toHaveLength(1);
});

// --- comments, reactions, close --------------------------------------------

test("reaction authors come from the API author field, never from body text", async () => {
  const { transport } = fakeTransport({
    [`GET repos/${REPO}/issues/comments/42/reactions`]: [
      { id: 7, content: "+1", user: { login: "jcfischer" }, created_at: "2026-08-04T10:00:00Z" },
    ],
  });

  const reactions = await createGitHubGraphStore({ repo: REPO, transport }).readCommentReactions({
    id: "42",
    nodeId: "497",
  });

  expect(reactions).toEqual([
    { id: "7", content: "+1", author: "jcfischer", createdAt: "2026-08-04T10:00:00Z" },
  ]);
});

test("close posts the receipt before flipping the state", async () => {
  const { transport, calls } = fakeTransport({
    [`GET repos/${REPO}/issues/497`]: issuePayload({ body: typedBody({ autonomy: "auto", checkpointId: "cp-497", probes: [PROBE] }) }),
    [`POST repos/${REPO}/issues/497/comments`]: { id: 42, user: { login: "ivy-agent" } },
    [`PATCH repos/${REPO}/issues/497`]: issuePayload({ state: "closed" }),
  });

  await createGitHubGraphStore({ repo: REPO, transport }).close(
    { id: "497" },
    {
      checkpointId: "cp-497",
      closedBy: "ivy-agent",
      at: "2026-08-04T10:00:00.000Z",
      evidence: [{ kind: "probed", summary: "bun test exit 0", pointer: "https://example.test/run/1" }],
      probeResults: [{ probe: PROBE, state: "probed", outcome: "pass", observed: "exit 0", at: "2026-08-04T09:59:00.000Z" }],
      attestation: "unverified",
    },
  );

  expect(calls.map((call) => call.key)).toEqual([
    `GET repos/${REPO}/issues/497`,
    `POST repos/${REPO}/issues/497/comments`,
    `PATCH repos/${REPO}/issues/497`,
  ]);
  expect((calls[1]?.body as { body: string }).body).toContain("cp-497");
  const closeWrite = calls[2]?.body as { body: string; state: string };
  expect(closeWrite.body).toContain("receiptCommentId");
  expect(closeWrite.state).toBe("closed");
});

// --- construction -----------------------------------------------------------

test("a graph is bound to one owner/name repo", () => {
  const { transport } = fakeTransport({});
  expect(() => createGitHubGraphStore({ repo: "soma", transport })).toThrow(WorkGraphError);
  expect(() => createGitHubGraphStore({ repo: REPO, transport })).not.toThrow();
});

test("readNode ignores a receipt from before reopen and current reclose", async () => {
  const receipt = "## Close receipt\n\n- **checkpoint:** `cp-497`\n- **closed by:** ivy\n- **autonomy:** `approve`\n- **at:** 2026-01-01T00:00:00.000Z\n- **attestation:** `unverified`\n\n### Evidence\n";
  const { transport } = fakeTransport({
    [`GET repos/${REPO}/issues/497`]: issuePayload({ state: "closed", body: typedBody({ autonomy: "approve", checkpointId: "cp-497" }) }),
    [`GET repos/${REPO}/issues/497/dependencies/blocked_by`]: [],
    [`GET repos/${REPO}/issues/497/comments`]: [{ id: 1, body: receipt, created_at: "2026-01-01T00:00:00.000Z", user: { login: "ivy" } }],
    [`GET repos/${REPO}/issues/497/events`]: [
      { event: "closed", created_at: "2026-01-01T01:00:00.000Z" },
      { event: "reopened", created_at: "2026-01-02T00:00:00.000Z" },
      { event: "closed", created_at: "2026-01-03T00:00:00.000Z" },
    ],
  });
  const state = await createGitHubGraphStore({ repo: REPO, transport }).readNode({ id: "497" });
  expect(state.currentCloseReceipt).toBe(false);
});

interface CompletionFixture { receiptCommentId: string; checkpointId: string; autonomy: "approve"; closer: string; closedAt: string; gatedNodeHash: string }

async function currentCloseReceipt(completion?: CompletionFixture, kindLine = ""): Promise<boolean | undefined> {
  const { transport } = fakeTransport({
    [`GET repos/${REPO}/issues/497`]: issuePayload({ state: "closed", body: typedBody({ autonomy: "approve", checkpointId: "cp-497", ...(completion === undefined ? {} : { completion }) }) }),
    [`GET repos/${REPO}/issues/497/dependencies/blocked_by`]: [],
    [`GET repos/${REPO}/issues/comments/42`]: { id: 42, user: { login: "ivy" } },
    [`GET repos/${REPO}/issues/497/comments`]: [{ id: 42, body: "## Close receipt\n\n- **checkpoint:** `cp-497`\n- **closed by:** ivy\n- **autonomy:** `approve`\n" + kindLine + "- **at:** 2026-01-03T00:00:00.000Z\n- **attestation:** `verified`\n- **gated node hash:** `" + hashGatedNodeFields({ autonomy: "approve", checkpointId: "cp-497", probes: [] }) + "`\n\n### Evidence\n", created_at: "2026-01-03T00:00:00.000Z", user: { login: "ivy" } }],
    [`GET repos/${REPO}/issues/497/events`]: [{ event: "closed", created_at: "2026-01-03T00:00:00.000Z", actor: { login: "ivy" } }],
  });
  return (await createGitHubGraphStore({ repo: REPO, transport }).readNode({ id: "497" })).currentCloseReceipt;
}

const validCompletion: CompletionFixture = { receiptCommentId: "42", checkpointId: "cp-497", autonomy: "approve", closer: "ivy", closedAt: "2026-01-03T00:00:00.000Z", gatedNodeHash: hashGatedNodeFields({ autonomy: "approve", checkpointId: "cp-497", probes: [] }) };

test("readNode rejects a missing completion binding", async () => { expect(await currentCloseReceipt()).toBe(false); });
test("readNode rejects a stale completion binding", async () => { expect(await currentCloseReceipt({ ...validCompletion, checkpointId: "cp-stale" })).toBe(false); });
test("readNode rejects a forged completion binding", async () => { expect(await currentCloseReceipt({ ...validCompletion, autonomy: "approve", closer: "mallory" })).toBe(false); });
test("readNode accepts a valid persisted completion binding", async () => { expect(await currentCloseReceipt(validCompletion)).toBe(true); });

// Auto completion is forge-proof only through its cited CI check run: an issue
// editor can write the receipt, the binding, and the close, but not a check-run
// `success` conclusion (Checks API is GitHub-App-only). Pin the rejection.
function autoCompletion(): Record<string, unknown> {
  return {
    receiptCommentId: "42",
    checkpointId: "cp-497",
    autonomy: "auto",
    closer: "ivy",
    closedAt: "2026-01-03T00:00:00.000Z",
    gatedNodeHash: hashGatedNodeFields({ autonomy: "auto", checkpointId: "cp-497", probes: [PROBE] }),
    autoProbeKeys: [JSON.stringify(PROBE)],
    ciCheckRunId: "98765",
    ciHeadSha: "deadbeef",
  };
}

async function autoCurrentCloseReceipt(checkRun: Record<string, unknown>, scopedForeign = false, ciId = "98765"): Promise<boolean | undefined> {
  const completion: Record<string, unknown> = { ...autoCompletion(), ciCheckRunId: ciId };
  const readRepo = scopedForeign ? "example/allowed" : REPO;
  const receiptBody =
    "## Close receipt\n\n- **checkpoint:** `cp-497`\n- **closed by:** ivy\n- **autonomy:** `auto`\n- **at:** 2026-01-03T00:00:00.000Z\n- **gated node hash:** `" + (completion.gatedNodeHash as string) +
    "`\n- **ci:** `98765@deadbeef`\n- **attestation:** `unverified`\n\n### Evidence\n\n- `probed` — bun test exit 0 (https://example.test/run/1)\n";
  const { transport, calls } = fakeTransport({
    "POST graphql": { data: { repository: { issue: { parent: null, blockedBy: { nodes: [], pageInfo: { hasNextPage: false } }, subIssues: { nodes: [], pageInfo: { hasNextPage: false } } } } } },
    [`GET repos/${readRepo}/issues/497`]: issuePayload({ state: "closed", body: typedBody({ autonomy: "auto", checkpointId: "cp-497", probes: [PROBE], completion }) }),
    [`GET repos/${readRepo}/issues/497/dependencies/blocked_by`]: [],
    [`GET repos/${readRepo}/issues/497/comments`]: [{ id: 42, body: receiptBody, created_at: "2026-01-03T00:00:00.000Z", user: { login: "ivy" } }],
    [`GET repos/${readRepo}/issues/497/events`]: [{ event: "closed", created_at: "2026-01-03T00:00:00.000Z", actor: { login: "ivy" } }],
    [`GET repos/${readRepo}/check-runs/98765`]: checkRun,
  });
  const store = createGitHubGraphStore({ repo: REPO, transport, ...(scopedForeign ? { readScope: { repositories: [{ forge: "github" as const, host: "github.com", path: readRepo }] } } : {}) });
  const state = await store.readNode({ id: scopedForeign ? `${readRepo}#497` : "497" });
  if (scopedForeign) {
    expect(calls.some((call) => call.key === `GET repos/${readRepo}/check-runs/98765`)).toBe(true);
    expect(calls.some((call) => call.key.startsWith(`GET repos/${REPO}/`))).toBe(false);
  }
  return state.currentCloseReceipt;
}

test("readNode rejects an auto completion citing a failed CI check run", async () => {
  expect(await autoCurrentCloseReceipt({ conclusion: "failure", head_sha: "deadbeef" })).toBe(false);
});

test("readNode rejects an auto completion citing a check run for another commit", async () => {
  expect(await autoCurrentCloseReceipt({ conclusion: "success", head_sha: "another-sha" })).toBe(false);
});

test("readNode accepts an auto completion citing a successful CI check run", async () => {
  expect(await autoCurrentCloseReceipt({ conclusion: "success", head_sha: "deadbeef" })).toBe(true);
});

// --- the store owns identity and conjunct 2 (#537 D2) ------------------------

test("ghApiArgs names the host it is given, so an ambient GH_HOST cannot redirect a call", () => {
  const request: GitHubApiRequest = { method: "GET", path: "user" };
  expect(ghApiArgs(request)).toEqual(["api", "--method", "GET", "user"]);
  expect(ghApiArgs(request, "github.com")).toEqual(["api", "--method", "GET", "user", "--hostname", "github.com"]);
  expect(ghApiArgs(request, "ghe.example.com")).toEqual(["api", "--method", "GET", "user", "--hostname", "ghe.example.com"]);
});

test("the acting identity is the login GET /user returns", async () => {
  const { transport, calls } = fakeTransport({ "GET user": { login: "ivy-agent", id: 1 } });
  expect(await createGitHubGraphStore({ repo: REPO, transport }).actingIdentity()).toBe("ivy-agent");
  expect(calls.map((call) => call.key)).toEqual(["GET user"]);
});

test("a /user answer with no login is a backend error, not an empty identity", async () => {
  const { transport } = fakeTransport({ "GET user": { id: 1 } });
  expect(createGitHubGraphStore({ repo: REPO, transport }).actingIdentity()).rejects.toThrow(/no login/);
});

function recordingConfinement(): { argv: string[][]; deps: ConfinementDeps } {
  const argv: string[][] = [];
  return {
    argv,
    deps: {
      runCommand: async (request) => {
        argv.push([...(request.argv ?? [])]);
        return { exitCode: 1, stdout: "", stderr: "", timedOut: false };
      },
      env: { PATH: "/usr/bin", GH_HOST: "elsewhere.example.com" },
      platform: "darwin",
      now: () => new Date("2026-09-18T00:00:00.000Z"),
    },
  };
}

test("on github.com every gh probe names github.com — an ambient GH_HOST cannot move the check", async () => {
  const { argv, deps } = recordingConfinement();
  const { transport } = fakeTransport({});
  const result = await createGitHubGraphStore({ repo: REPO, transport, confinement: deps }).checkConfinement();

  expect(argv).toEqual([
    ["gh", "auth", "status", "--hostname", "github.com"],
    ["gh", "auth", "token", "--hostname", "github.com"],
    ["security", "find-generic-password", "-s", "gh:github.com"],
  ]);
  expect(result.checked).toBe(true);
});

test("the gh probe set scopes every probe to the host it is given", async () => {
  const { argv, deps } = recordingConfinement();
  await checkGitHubConfinement(deps, "ghe.example.com");

  expect(argv).toEqual([
    ["gh", "auth", "status", "--hostname", "ghe.example.com"],
    ["gh", "auth", "token", "--hostname", "ghe.example.com"],
    ["security", "find-generic-password", "-s", "gh:ghe.example.com"],
  ]);
});

test("each gh probe record names the host it probed, so a receipt shows what actually ran", async () => {
  const { deps } = recordingConfinement();
  const result = await checkGitHubConfinement(deps, "ghe.example.com");
  expect(result.probes.map((probe) => probe.name)).toEqual([
    "gh auth status --hostname ghe.example.com (token env stripped)",
    "gh auth token --hostname ghe.example.com (token env stripped)",
    "security find-generic-password -s gh:ghe.example.com",
  ]);
});

test("the store itself refuses any host but github.com — the exported constructor cannot skip the guard", () => {
  const { transport } = fakeTransport({});
  for (const host of ["ghe.example.com", "attacker.example"]) {
    expect(() => createGitHubGraphStore({ repo: REPO, host, transport })).toThrow(/github.com only/);
  }
  expect(() => createGitHubGraphStore({ repo: REPO, host: "GitHub.com", transport })).not.toThrow();
});

test("a dot-prefixed repo name is a real repo; a traversal segment is not", () => {
  const { transport } = fakeTransport({});
  expect(() => createGitHubGraphStore({ repo: "the-metafactory/.github", transport })).not.toThrow();
  expect(() => createGitHubGraphStore({ repo: "../soma", transport })).toThrow(WorkGraphError);
});


test("GitHub edit writes title and body in one scoped request", async () => {
  const requests: GitHubApiRequest[] = [];
  const store = createGitHubGraphStore({ repo: REPO, transport: async (request) => { requests.push(request); return {}; } });
  await store.editContent!({ id: "777" }, { title: "new", body: "prose" });
  expect(requests).toEqual([{ method: "PATCH", path: `repos/${REPO}/issues/777`, body: { title: "new", body: "prose" } }]);
  await expect(store.editContent!({ id: "other/repo#1" }, { title: "bad" })).rejects.toThrow();
  expect(requests).toHaveLength(1);
});

test("readNode never treats an abandoned receipt as completion authority", async () => { expect(await currentCloseReceipt(validCompletion, "- **kind:** `abandoned`\n")).toBe(false); });


test("scoped foreign auto completion checks CI only in the permitted node repository", async () => {
  expect(await autoCurrentCloseReceipt({ conclusion: "success", head_sha: "deadbeef" }, true)).toBe(true);
});


test("scoped completion refuses a traversal-shaped check-run identifier before transport", async () => {
  await expect(autoCurrentCloseReceipt({ conclusion: "success", head_sha: "deadbeef" }, true, "../../../../repos/example/private/issues/9")).rejects.toThrow("positive decimal");
});

test("batched subtree repairs retain independent pagination and depth-first output", async () => {
  const { transport, keys } = subtreeTransport({
    "495": gql(495, "OPEN", conn([gql(497, "CLOSED", counted(2)), gql(498, "OPEN", counted(1))])),
    "497": gql(497, "CLOSED", conn([gql(501, "OPEN")], { totalCount: 2, hasNextPage: true, endCursor: "next" })),
    "497@next": gql(497, "CLOSED", conn([gql(502, "OPEN")], { totalCount: 2 })),
    "498": gql(498, "OPEN", conn([gql(503, "OPEN")])),
  });
  const states = await createGitHubGraphStore({ repo: REPO, transport }).readSubtree({ id: "495" });
  expect(ids(states)).toEqual(["497", "501", "502", "498", "503"]);
  expect(states.map((state) => state.parent?.id)).toEqual(["495", "497", "497", "495", "498"]);
  expect(keys).toEqual(["495", "batch:497,498", "497@next"]);
});

for (const missing of ["issue", "child", "cursor"]) {
  test(`a batched subtree with a missing ${missing} refuses the entire read`, async () => {
    const { transport } = subtreeTransport({
      "495": gql(495, "OPEN", conn([gql(497, "OPEN", counted(1)), gql(498, "OPEN", counted(1))])),
      "497": missing === "issue" ? null : gql(497, "OPEN", conn([], { totalCount: 1, hasNextPage: missing === "cursor" })),
      "498": gql(498, "OPEN", conn([gql(503, "OPEN")])),
    });
    await expect(createGitHubGraphStore({ repo: REPO, transport }).readSubtree({ id: "495" })).rejects.toThrow(WorkGraphError);
  });
}

test("a failed batched subtree discards the partial walk and falls back only on quota exhaustion", async () => {
  for (const quota of [true, false]) {
    const requests: GitHubApiRequest[] = [];
    const { transport } = subtreeTransport({
      "495": gql(495, "OPEN", conn([gql(497, "OPEN", counted(1)), gql(498, "OPEN", counted(1))])),
    }, { [`GET repos/${REPO}/issues/495/sub_issues?per_page=100`]: [] });
    const store = createGitHubGraphStore({ repo: REPO, transport: async (request) => {
      requests.push(request);
      if (typeof request.body?.query === "string" && isSubtreeBatchQuery(request.body.query)) {
        throw new WorkGraphError("backend", quota ? "API rate limit exceeded" : "HTTP 502");
      }
      return await transport(request);
    } });
    if (quota) {
      expect(await store.readSubtree({ id: "495" })).toEqual([]);
      expect(requests.at(-1)?.path).toBe(`repos/${REPO}/issues/495/sub_issues?per_page=100`);
    } else {
      await expect(store.readSubtree({ id: "495" })).rejects.toThrow("HTTP 502");
      expect(requests.every((request) => request.path === "graphql")).toBe(true);
    }
  }
});

test("independent subtree batches overlap within a bound and retain depth-first order", async () => {
  const parents = Array.from({ length: 20 }, (_, index) => gql(500 + index, "OPEN", conn([
    gql(1000 + index * 2, "OPEN", counted(1)), gql(1001 + index * 2, "OPEN", counted(1)),
  ])));
  const releases: (() => void)[] = [];
  let active = 0;
  let peak = 0;
  const store = createGitHubGraphStore({ repo: REPO, transport: async (request) => {
    const query = request.body?.query;
    if (typeof query !== "string" || !isSubtreeBatchQuery(query)) {
      return { data: { repository: { issue: gql(495, "OPEN", conn(parents)) } } };
    }
    peak = Math.max(peak, ++active);
    await new Promise<void>((resolve) => releases.push(resolve));
    active -= 1;
    return { data: Object.fromEntries(parseSubtreeBatchAliases(query).map(({ alias, number }) => [alias, {
      issue: gql(Number(number), "OPEN", conn([gql(Number(number) + 1000, "OPEN")])),
    }])) };
  } });
  const result = store.readSubtree({ id: "495" });
  await Bun.sleep(0);
  const initialBatches = releases.length;
  for (let round = 0; round < 5; round += 1) {
    for (const release of releases.splice(0).reverse()) release();
    await Bun.sleep(0);
  }
  const states = await result;
  expect(initialBatches).toBe(4);
  expect(peak).toBe(4);
  expect(ids(states)).toEqual(Array.from({ length: 20 }, (_, index) => [
    String(500 + index), String(1000 + index * 2), String(2000 + index * 2),
    String(1001 + index * 2), String(2001 + index * 2),
  ]).flat());
});

for (const otherFailure of [false, true]) {
  test(`subtree quota fallback waits for other batches${otherFailure ? " and refuses their non-quota failure" : " to finish"}`, async () => {
    const requests: GitHubApiRequest[] = [];
    const pending = Promise.withResolvers<undefined>();
    const store = createGitHubGraphStore({ repo: REPO, transport: async (request) => {
      requests.push(request);
      if (request.path !== "graphql") return [];
      const query = request.body?.query;
      if (typeof query !== "string" || !isSubtreeBatchQuery(query)) {
        return { data: { repository: { issue: gql(495, "OPEN", conn(
          Array.from({ length: 16 }, (_, index) => gql(500 + index, "OPEN", counted(1))),
        )) } } };
      }
      const refs = parseSubtreeBatchAliases(query);
      if (refs[0].number === "500") throw new WorkGraphError("backend", "API rate limit exceeded");
      await pending.promise;
      if (otherFailure) throw new WorkGraphError("backend", "HTTP 502");
      return { data: Object.fromEntries(refs.map(({ alias, number }) => [alias, { issue: gql(Number(number), "OPEN", conn([])) }])) };
    } });
    const result = store.readSubtree({ id: "495" });
    const outcome = result.then((value) => ({ value }), (error: unknown) => ({ error }));
    await Bun.sleep(0);
    const beforeRelease = requests.map((request) => request.path);
    pending.resolve(undefined);
    const settled = await outcome;
    if (otherFailure) {
      expect(settled).toMatchObject({ error: { message: "HTTP 502" } });
    } else {
      expect(settled).toEqual({ value: [] });
    }
    expect(beforeRelease).toEqual(["graphql", "graphql", "graphql"]);
    expect(requests.at(-1)?.path).toBe(otherFailure ? "graphql" : `repos/${REPO}/issues/495/sub_issues?per_page=100`);
  });
}

for (const batched of [false, true]) {
  for (const quota of [false, true]) {
    test(`${batched ? "batched" : "single"} subtree response errors ${quota ? "use REST on quota exhaustion" : "retain diagnostics and refuse partial data"}`, async () => {
      const requests: GitHubApiRequest[] = [];
      const store = createGitHubGraphStore({ repo: REPO, transport: async (request) => {
        requests.push(request);
        if (request.path !== "graphql") return [];
        const initial = { data: { repository: { issue: gql(495, "OPEN", conn([
          gql(497, "OPEN", counted(1)), gql(498, "OPEN", counted(1)),
        ])) } } };
        if (batched && requests.length === 1) return initial;
        return {
          ...initial,
          errors: [{ type: quota ? "RATE_LIMITED" : "FORBIDDEN", message: quota ? "Quota exhausted" : "Access refused" }],
        };
      } });
      if (quota) {
        expect(await store.readSubtree({ id: "495" })).toEqual([]);
        expect(requests.at(-1)?.path).toBe(`repos/${REPO}/issues/495/sub_issues?per_page=100`);
      } else {
        await expect(store.readSubtree({ id: "495" })).rejects.toThrow("FORBIDDEN: Access refused");
        expect(requests.every((request) => request.path === "graphql")).toBe(true);
      }
    });
  }
}

test("comment response quota errors use REST and other response errors retain diagnostics", async () => {
  for (const quota of [true, false]) {
    const requests: GitHubApiRequest[] = [];
    const store = new WorkGraph(createGitHubGraphStore({ repo: REPO, transport: async (request) => {
      requests.push(request);
      if (request.path !== "graphql") return [];
      return { errors: [{ type: quota ? "RATE_LIMITED" : "FORBIDDEN", message: quota ? "Quota exhausted" : "Access refused" }] };
    } }));
    if (quota) {
      expect(await store.listCommentsBatch([{ id: "497" }])).toEqual([[]]);
      expect(requests.at(-1)?.path).toBe(`repos/${REPO}/issues/497/comments`);
    } else {
      await expect(store.listCommentsBatch([{ id: "497" }])).rejects.toThrow("FORBIDDEN: Access refused");
      expect(requests).toHaveLength(1);
    }
  }
});
