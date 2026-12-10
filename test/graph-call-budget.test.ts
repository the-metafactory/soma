import { expect, test } from "bun:test";
import { parseGraphArgs, runGraphCli } from "../src/cli/graph";
import { SomaCliError } from "../src/cli/errors";
import { createGitHubGraphStore, createGitLabGraphStore, withGraphCallCounts } from "../src/graph/index";
import { graphCallFixture as fixture, REPO } from "./fixtures/graph-call-budget";

const args = (verb: string, flags: string[] = []) => parseGraphArgs(["graph", verb, "1", "--repo", REPO, ...flags]);

for (const verb of ["frontier", "audit", "node"]) {
  test(`${verb} JSON counts exactly the injected transport invocations`, async () => {
    const { store, calls } = fixture();
    const output = JSON.parse(await runGraphCli(args(verb, ["--json"]), {
      createStore: () => store,
      listProbeRegistryEntries: async () => ({ status: "absent", path: "/absent" }),
    }));
    const rest = calls.filter((call) => call.path !== "graphql").length;
    expect(output.githubCalls).toEqual({ rest, graphql: calls.length - rest });
    if (verb === "audit") {
      expect(output.nodes).toBe(65);
      expect(output.closedWithoutReceipt).toHaveLength(64);
      expect(calls).toHaveLength(6);
    }
  });
}

test("--calls leaves human output unchanged and writes counts only on stderr", async () => {
  const { store } = fixture();
  const stderr: string[] = [];
  const deps = { createStore: () => store, warn: (line: string) => stderr.push(line) };
  const plain = await runGraphCli(args("node"), deps);
  expect(stderr).toEqual([]);
  expect(await runGraphCli(args("node", ["--calls"]), deps)).toBe(plain);
  expect(stderr).toEqual(["GitHub calls: REST 3, GraphQL 0"]);
});

test("overlapping invocations and reused stores have independent counts", async () => {
  const { store } = fixture();
  const deps = { createStore: () => store };
  const outputs = await Promise.all(Array.from({ length: 5 }, () => runGraphCli(args("node", ["--json"]), deps)));
  for (const output of outputs) expect(JSON.parse(output).githubCalls).toEqual({ rest: 3, graphql: 0 });
  expect(JSON.parse(await runGraphCli(args("node", ["--json"]), deps)).githubCalls).toEqual({ rest: 3, graphql: 0 });
});

test("a failed transport invocation is counted in JSON and --calls", async () => {
  const stderr: string[] = [];
  const store = createGitHubGraphStore({ repo: REPO, transport: async () => { throw new Error("forge unavailable"); } });
  let failure: unknown;
  try {
    await runGraphCli(args("node", ["--json", "--calls"]), { createStore: () => store, warn: (line) => stderr.push(line) });
  } catch (error) {
    failure = error;
  }
  expect(failure).toBeInstanceOf(SomaCliError);
  if (!(failure instanceof SomaCliError)) throw new Error("Expected CLI refusal");
  expect(failure.exitCode).toBe(1);
  expect(JSON.parse(failure.message)).toEqual({ error: "forge unavailable", githubCalls: { rest: 1, graphql: 0 } });
  expect(stderr).toEqual(["GitHub calls: REST 1, GraphQL 0"]);
});

test("maps sums multiple GitHub stores inside one invocation", async () => {
  const roots = ["github:github.com/example/first#1", "github:github.com/example/second#1"];
  const output = await runGraphCli(parseGraphArgs(["graph", "maps", ...roots.flatMap((root) => ["--root", root]), "--read-repo", "github:github.com/example/first", "--read-repo", "github:github.com/example/second", "--json", "--calls"]), {
    createStore: () => fixture().store,
    warn: () => undefined,
  });
  expect(JSON.parse(output).githubCalls).toEqual({ rest: 6, graphql: 0 });
  expect(JSON.parse(output).maps).toHaveLength(2);
});

test("GitLab uses its own provider counts without charging GitHub", async () => {
  const store = createGitLabGraphStore({ host: "gitlab.example.test", transport: async () => ({ username: "ivy-agent" }) });
  const stderr: string[] = [];
  await withGraphCallCounts(async (counts) => {
    await store.actingIdentity();
    expect(counts.githubCalls).toEqual({ rest: 0, graphql: 0 });
    expect(counts.gitlabCalls).toEqual({ rest: 1, graphql: 0 });
  });
  const output = await runGraphCli(args("node", ["--json", "--calls"]), {
    createStore: () => {
      const fixtureStore = fixture().store;
      const read = fixtureStore.readNode.bind(fixtureStore);
      fixtureStore.readNode = async (ref, options) => { await store.actingIdentity(); return await read(ref, options); };
      return fixtureStore;
    },
    warn: (line) => stderr.push(line),
  });
  expect(JSON.parse(output).githubCalls).toEqual({ rest: 3, graphql: 0 });
  expect(JSON.parse(output).gitlabCalls).toEqual({ rest: 1, graphql: 0 });
  expect(stderr).toEqual(["GitHub calls: REST 3, GraphQL 0", "GitLab calls: REST 1, GraphQL 0"]);
});

test("a failed parallel read settles its remaining transport work before reporting counts", async () => {
  let calls = 0;
  const backend = createGitHubGraphStore({ repo: REPO, transport: async () => {
    calls += 1;
    if (calls === 1) throw new Error("first read failed");
    await new Promise((resolve) => setTimeout(resolve, 1));
    return { login: "ivy-agent" };
  } });
  const { store } = fixture();
  const read = store.readNode.bind(store);
  store.readNode = async (ref) => {
    await Promise.all([
      backend.actingIdentity(),
      (async () => { await backend.actingIdentity(); await backend.actingIdentity(); })(),
    ]);
    return await read(ref);
  };
  let failure: unknown;
  try {
    await runGraphCli(args("node", ["--json"]), { createStore: () => store });
  } catch (error) {
    failure = error;
  }
  if (!(failure instanceof SomaCliError)) throw new Error("Expected CLI refusal");
  expect(calls).toBe(3);
  expect(JSON.parse(failure.message).githubCalls).toEqual({ rest: calls, graphql: 0 });
});
