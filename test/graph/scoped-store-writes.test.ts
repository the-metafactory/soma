import { expect, test } from "bun:test";
import {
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

interface WriteAttempt {
  readonly verb: string;
  readonly call: (store: GraphStore) => Promise<unknown>;
}

/**
 * Every write verb both stores expose. A read scope grants reads only, so each
 * of these refuses on a scoped store — and refuses before the first transport
 * call, which is what the zero-request assertion holds the stores to.
 */
const attempts: readonly WriteAttempt[] = [
  { verb: "createNode", call: async (store) => await store.createNode(spec) },
  { verb: "attachToParent", call: async (store) => await store.attachToParent(own, other) },
  { verb: "addBlockingEdge", call: async (store) => await store.addBlockingEdge(other, own) },
  { verb: "claim", call: async (store) => await store.claim(own, "fixture") },
  { verb: "release", call: async (store) => await store.release(own, "fixture") },
  { verb: "postComment", call: async (store) => await store.postComment(own, "Synthetic comment") },
  { verb: "editContent", call: async (store) => await editContent(store) },
  { verb: "writeRawBody", call: async (store) => await store.writeRawBody(own, "Synthetic body") },
  { verb: "close", call: async (store) => await store.close(own, receipt) },
];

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

test("every GitHub write verb refuses on a scoped store before any request", async () => {
  const { store, requests } = githubStore(githubScope);
  for (const attempt of attempts) {
    await expect(attempt.call(store)).rejects.toThrow(/read-scoped/u);
    expect({ verb: attempt.verb, requests: requests.length }).toEqual({ verb: attempt.verb, requests: 0 });
  }
  expect(requests).toEqual([]);
});

test("every GitLab write verb refuses on a scoped store before any request", async () => {
  const { store, requests } = gitlabStore(gitlabScope);
  for (const attempt of attempts) {
    await expect(attempt.call(store)).rejects.toThrow(/read-scoped/u);
    expect({ verb: attempt.verb, requests: requests.length }).toEqual({ verb: attempt.verb, requests: 0 });
  }
  expect(requests).toEqual([]);
});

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
