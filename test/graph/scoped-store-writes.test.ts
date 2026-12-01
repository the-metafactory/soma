import { expect, test } from "bun:test";
import {
  GRAPH_WRITE_VERBS,
  createGitHubGraphStore,
  createGitLabGraphStore,
  parseNodeSpec,
  parseRepoRef,
  type CloseReceipt,
  type CreateNodeSpec,
  type GitHubApiRequest,
  type GitLabApiRequest,
  type GraphReadScope,
  type GraphStore,
  type GraphWriteVerb,
} from "../../src/graph/index";

const github = parseRepoRef("github:github.com/example/allowed");
const gitlab = parseRepoRef("gitlab:gitlab.example.test/example/allowed");
const githubScope: GraphReadScope = { repositories: [github], namespaces: [] };
const gitlabScope: GraphReadScope = { repositories: [gitlab], namespaces: [] };

const receipt: CloseReceipt = {
  checkpointId: "scope",
  closedBy: "fixture",
  at: "2026-11-09T00:00:00Z",
  evidence: [{ kind: "tested", summary: "Synthetic probe passed" }],
  probeResults: [],
  attestation: "unverified",
};

const spec: CreateNodeSpec = parseNodeSpec({ title: "Synthetic node", autonomy: "approve", checkpointId: "scope" });
const own = { id: "1" };
const other = { id: "2" };

/** `editContent` is an optional seam member; this store test needs it implemented, never absent. */
function editContent(store: GraphStore): Promise<void> {
  if (store.editContent === undefined) throw new Error("editContent is not implemented on this store");
  return store.editContent(own, { title: "Synthetic title" });
}

/**
 * One synthetic call per write verb, and the mapped type is the point: it is
 * keyed by {@link GraphWriteVerb}, so a verb added to `GraphStore` and the
 * member table makes this file fail typecheck until it carries a call. A verb
 * with no call here would silently escape the scope-refusal assertion below.
 */
const attempts: Record<GraphWriteVerb, (store: GraphStore) => Promise<unknown>> = {
  createNode: async (store) => await store.createNode(spec),
  attachToParent: async (store) => await store.attachToParent(own, other),
  addBlockingEdge: async (store) => await store.addBlockingEdge(other, own),
  claim: async (store) => await store.claim(own, "fixture"),
  release: async (store) => await store.release(own, "fixture"),
  postComment: async (store) => await store.postComment(own, "Synthetic comment"),
  editContent: (store) => editContent(store),
  writeRawBody: async (store) => await store.writeRawBody(own, "Synthetic body"),
  close: async (store) => await store.close(own, receipt),
};

function githubStore(readScope?: GraphReadScope) {
  const requests: GitHubApiRequest[] = [];
  const store = createGitHubGraphStore({
    repo: github.path,
    ...(readScope === undefined ? {} : { readScope }),
    transport: async (request) => {
      requests.push(request);
      return {};
    },
  });
  return { store, requests };
}

function gitlabStore(readScope?: GraphReadScope) {
  const requests: GitLabApiRequest[] = [];
  const store = createGitLabGraphStore({
    host: gitlab.host,
    ...(readScope === undefined ? {} : { readScope }),
    transport: async (request) => {
      requests.push(request);
      return {};
    },
  });
  return { store, requests };
}

const backends = [
  ["GitHub", () => githubStore(githubScope)],
  ["GitLab", () => gitlabStore(gitlabScope)],
] as const;

/**
 * A read scope grants reads only, so every verb `GRAPH_WRITE_VERBS` names
 * refuses on a scoped store — and refuses before the first transport call,
 * which is what the zero-request assertion holds the stores to.
 */
for (const [name, make] of backends) {
  test(`every ${name} write verb refuses on a scoped store before any request`, async () => {
    const { store, requests } = make();
    for (const verb of GRAPH_WRITE_VERBS) {
      await expect(attempts[verb](store)).rejects.toThrow(/read-scoped/u);
      expect({ verb, requests: requests.length }).toEqual({ verb, requests: 0 });
    }
    expect(requests).toEqual([]);
  });
}

test("an unscoped store still reaches the transport for the same verbs", async () => {
  const gitHub = githubStore();
  await editContent(gitHub.store);
  await gitHub.store.writeRawBody(own, "Synthetic body");
  await gitHub.store.postComment(own, "Synthetic comment").catch(() => undefined);
  expect(gitHub.requests.map((request) => `${request.method} ${request.path}`)).toEqual([
    "PATCH repos/example/allowed/issues/1",
    "PATCH repos/example/allowed/issues/1",
    "POST repos/example/allowed/issues/1/comments",
  ]);

  const gitLab = gitlabStore();
  await gitLab.store.claim(own, "fixture").catch(() => undefined);
  expect(gitLab.requests.length).toBeGreaterThan(0);
  expect(gitLab.requests[0]).toEqual({ method: "GET", path: "user" });
});

test("the refusal names the verb and grants no wording a caller could read as partial support", async () => {
  const { store } = githubStore(githubScope);
  await expect(store.writeRawBody(own, "Synthetic body")).rejects.toThrow(
    "writeRawBody is unavailable on a read-scoped graph store: the scope grants reads only",
  );
});
