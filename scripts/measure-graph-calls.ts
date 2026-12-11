import { parseGraphArgs, runGraphCli } from "../src/cli/graph";
import { createGhCliTransport, createGitHubGraphStore, type GitHubApiRequest } from "../src/graph/index";
import { graphCallFixture } from "../test/fixtures/graph-call-budget";

const argv = Bun.argv.slice(2);
const fixture = argv.includes("--fixture");
function option(flag: string, fallback: string): string {
  const index = argv.indexOf(flag);
  if (index === -1) return fallback;
  const value = argv.at(index + 1);
  if (value === undefined || value.startsWith("--")) throw new Error(`${flag} needs a value`);
  return value;
}
const root = option("--root", fixture ? "1" : "781");
const repo = option("--repo", fixture ? "example/graph" : "the-metafactory/soma");
const samples = Number(option("--samples", "1"));
if (!Number.isSafeInteger(samples) || samples < 1) throw new Error("--samples must be a positive integer");

for (let sample = 1; sample <= samples; sample += 1) {
  for (const verb of ["frontier", "audit", "node"]) {
    const calls: GitHubApiRequest[] = [];
    const seeded = fixture ? graphCallFixture() : undefined;
    const inner = seeded?.transport ?? createGhCliTransport({ hostname: "github.com" });
    let transportFailures = 0;
    let graphqlErrorResponses = 0;
    const store = createGitHubGraphStore({ repo, transport: async (request) => {
      calls.push(request);
      try {
        const response = await inner(request);
        if (request.path === "graphql" && typeof response === "object" && response !== null
          && "errors" in response && Array.isArray(response.errors) && response.errors.length > 0) {
          graphqlErrorResponses += 1;
        }
        return response;
      } catch (error) {
        transportFailures += 1;
        throw error;
      }
    } });
    const output: unknown = JSON.parse(await runGraphCli(parseGraphArgs(["graph", verb, root, "--repo", repo, "--json"]), {
      createStore: () => store,
      ...(fixture ? { listProbeRegistryEntries: () => Promise.resolve({ status: "absent" as const, path: "/absent" }) } : {}),
    }));
    if (typeof output !== "object" || output === null || Array.isArray(output)) throw new Error("Expected a JSON object");
    if ("githubCalls" in output) delete output.githubCalls;
    if ("gitlabCalls" in output) delete output.gitlabCalls;
    const requests = calls;
    const rest = requests.filter((call) => call.path !== "graphql").length;
    const groups = new Map<string, number>();
    for (const call of requests) {
      const query = call.body?.query;
      const label = call.path === "graphql"
        ? typeof query === "string" && query.includes("comments(first:") ? "graphql comments" : typeof query === "string" && query.includes("subIssues(") ? "graphql subtree" : "graphql issues"
        : `${call.method} ${call.path.replace(/\d+/gu, "N")}`;
      groups.set(label, (groups.get(label) ?? 0) + 1);
    }
    console.log(JSON.stringify({
      sample, verb, repo, root, rest, graphql: requests.length - rest, transportFailures, graphqlErrorResponses,
      nodes: "nodes" in output ? output.nodes : undefined,
      outputSha256: new Bun.CryptoHasher("sha256").update(JSON.stringify(output)).digest("hex"),
      groups: Object.fromEntries(groups),
    }));
  }
}
