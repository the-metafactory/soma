import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { mkdir, mkdtemp, realpath, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { expect, test } from "bun:test";
import { SomaCliError } from "../src/cli/errors";
import {
  GRAPH_COMMAND_HELP,
  parseGraphArgs,
  parseProbeTreeStatus,
  probeTreeStatusArgv,
  runGraphCli,
  selectRatification,
  type GraphCliDeps,
} from "../src/cli/graph";
import {
  type ConfinementResult,
  type RepoRef,
  decodeNodeBlock,
  encodeNodeBlock,
} from "../src/graph/index";
// Receipt-rendering tests reach the defining module directly (sage on
// #584); collapseHome stays internal to graph.
import { collapseHome, describeProbeTree } from "../src/graph/work-graph";
import { WorkGraph, WorkGraphError, closeDeadlineSec, listProbeRegistryEntries, probeRegistryPath, renderCloseReceipt, runProbe, runProbes, scanCommentsForReceipt, type DeclaredCommand, type ClaimResult, type ReleaseResult, type CloseReceipt, type CommentRef, type CreateNodeOptions, type CreateNodeSpec, type RehomeSelection, type GraphStore, type NodeComment, type NodeRef, type NodeState, type Probe, type ProbeRegistry, type ProbeRegistryEntries, type ProbeResult, type Reaction, type WorkGraphNode } from "../src/graph/index";
import { walkFakeSubtree } from "./fixtures/work-graph-fixtures";

const SERVES_CHART = ["graph", "chart", "--title", "map", "--autonomy", "approve", "--checkpoint", "cp-map"];

test("chart serves persists in the typed block and node text/JSON", async () => {
  const store = new FakeStore();
  const warnings: string[] = [];
  const overrides = { goalStatus: () => "active" as const, warn: (message: string) => warnings.push(message) };
  await run([...SERVES_CHART, "--serves", "G5"], store, overrides);
  expect(JSON.parse(decodeNodeBlock(encodeNodeBlock(store.created[0])).raw!)).toMatchObject({ serves: "G5" });
  expect(await run(["graph", "node", "900"], store, overrides)).toContain("serves: G5");
  expect(JSON.parse(await run(["graph", "node", "900", "--json"], store, overrides)).node.serves).toBe("G5");
  expect(warnings).toEqual([]);
  await run(["graph", "add", "900", "--title", "child", "--autonomy", "approve", "--checkpoint", "child-cp"], store, overrides);
  expect(store.created[1]?.serves).toBeUndefined();
});

for (const status of [undefined, "draft", "paused", "dropped", "achieved"] as const) {
  test(`chart serves warns once for ${status ?? "unknown"} and creates root`, async () => {
    const store = new FakeStore();
    const warnings: string[] = [];
    await run([...SERVES_CHART, "--serves", "G9", "--json"], store, {
      goalStatus: () => status, warn: (message) => warnings.push(message),
    });
    expect(store.created[0]?.serves).toBe("G9");
    expect(warnings).toHaveLength(1);
    expect(warnings[0]).toContain("G9");
    expect(warnings[0]).toContain(status ?? "unknown");
  });
}

test("serves refuses child flags and malformed chart IDs", () => {
  for (const action of ["add", "link"]) {
    expect(() => parseGraphArgs(["graph", action, "1", "--serves", "G5"])).toThrow(/serves belongs on the root only.*D10/u);
  }
  for (const id of ["g5", "G", "G-1", "G5x", " G5", "../G5"]) {
    expect(() => parseGraphArgs([...SERVES_CHART, "--serves", id])).toThrow(/G<n>/u);
  }
});

test("legacy chart and node do not look up goals or warn", async () => {
  const store = new FakeStore();
  const overrides = {
    goalStatus: () => { throw new Error("must not look up goals"); },
    warn: () => { throw new Error("must not warn"); },
  };
  await run(SERVES_CHART, store, overrides);
  expect(await run(["graph", "node", "900"], store, overrides)).not.toContain("serves:");
  expect(JSON.parse(await run(["graph", "node", "900", "--json"], store, overrides)).node).not.toHaveProperty("serves");
});

const REPO = "the-metafactory/soma";
const REPO_REF: RepoRef = { forge: "github", host: "github.com", path: REPO };
const AT = new Date("2026-08-04T09:00:00.000Z");
const PROBE_RUN = "bun test";
const PROBE: Probe = { type: "command", run: PROBE_RUN, timeoutSec: 600, expectExit: 0 };
const REGISTRY_PATH = "/home/.soma/policy/probe-registry.json";

function validReceipt(checkpointId: string, gist?: string): string {
  return renderCloseReceipt({
    checkpointId,
    closedBy: "ivy-agent",
    at: "2026-08-04T09:00:00.000Z",
    ...(gist === undefined ? {} : { gist }),
    evidence: [{ kind: "tested", summary: "passed" }],
    probeResults: [],
    attestation: "unverified",
  });
}
/** What a machine that has authorised this repo's one probe looks like (§2.2). */
const DECLARED: ProbeRegistry = {
  status: "loaded",
  repo: REPO,
  path: REGISTRY_PATH,
  commands: [{ run: PROBE_RUN, cwd: "/repo" }],
  urlHosts: [],
};

interface SeedNode {
  node: WorkGraphNode;
  status?: "open" | "closed";
  writable?: boolean;
  assignees?: string[];
  blockedBy?: { id: string; status: "open" | "closed"; abandoned?: boolean }[];
  author?: string;
  parent?: string;
  typed?: boolean;
  children?: string[];
  rawBody?: string;
  body?: string;
}

class FakeStore implements GraphStore {
  listCommentsBatch?: (refs: readonly NodeRef[]) => Promise<NodeComment[][]>;
  readonly attestation = "verifiable" as const;
  // The verbs ask the store (#537 D2). The default is an isolated session acting
  // as ivy-agent; a test about either answer reassigns it.
  actingIdentity = async (): Promise<string> => "ivy-agent";
  checkConfinement = async (): Promise<ConfinementResult> => ({
    checked: true,
    reachableIdentities: ["ivy-agent"],
    at: AT.toISOString(),
    probes: [],
  });
  readonly nodes = new Map<string, SeedNode>();
  readonly comments = new Map<string, { author: string; body: string; nodeId: string }>();
  readonly reactions = new Map<string, Reaction[]>();
  readonly closed: { ref: NodeRef; receipt: CloseReceipt }[] = [];
  readonly created: CreateNodeSpec[] = [];
  readonly edges: [string, string][] = [];
  claimResult: ClaimResult | undefined;
  releaseResult: ReleaseResult | undefined;
  private nextId = 900;

  seed(id: string, seed: SeedNode): this {
    this.nodes.set(id, seed);
    return this;
  }

  /** Every open seeded node, whatever map it sits under — the repo-wide read the registry audit needs (node #1107). */
  async listOpenNodeProbes(): Promise<{ id: string; probes: readonly Probe[] }[]> {
    return [...this.nodes.entries()]
      .filter(([, seed]) => (seed.status ?? "open") === "open")
      .map(([id, seed]) => ({ id, probes: seed.node.probes ?? [] }));
  }

  /** Every topology write, in order, so a test can assert what landed before what (#740). */
  readonly calls: string[] = [];

  async createNode(spec: CreateNodeSpec, _rehome?: RehomeSelection, options: CreateNodeOptions = {}): Promise<NodeRef> {
    this.created.push(spec);
    const id = String(this.nextId++);
    this.nodes.set(id, { node: { ...spec, id } });
    this.calls.push(`create ${id}`);
    if (spec.parent !== undefined && options.detached !== true) await this.attachToParent({ id }, spec.parent);
    return { id };
  }

  failAttach = false;

  async attachToParent(child: NodeRef, parent: NodeRef): Promise<void> {
    if (this.failAttach) throw new Error("sub_issues write failed");
    this.calls.push(`attach ${child.id} ${parent.id}`);
    const seed = this.nodes.get(child.id);
    if (seed !== undefined) seed.parent = parent.id;
  }

  /** Blocker ids whose edge write fails, as a forge error would. */
  readonly failingEdges = new Set<string>();
  readonly claims: [string, string][] = [];

  async addBlockingEdge(blocker: NodeRef, blocked: NodeRef): Promise<void> {
    if (this.failingEdges.has(blocker.id)) throw new WorkGraphError("backend", `edge write for ${blocker.id} failed`);
    this.calls.push(`edge ${blocker.id} ${blocked.id}`);
    this.edges.push([blocker.id, blocked.id]);
  }

  async readNode(ref: NodeRef): Promise<NodeState> {
    const seed = this.nodes.get(ref.id);
    if (seed === undefined) throw new WorkGraphError("backend", `no such node ${ref.id}`);
    return {
      ref: { id: ref.id },
      node: seed.node,
      status: seed.status ?? "open",
      ...(seed.writable === undefined ? {} : { writable: seed.writable }),
      assignees: seed.assignees ?? [],
      blockedBy: seed.blockedBy ?? [],
      author: seed.author ?? "jcfischer",
      updatedAt: "2026-10-14T10:00:00Z",
      typed: seed.typed ?? true,
      ...(seed.body === undefined ? {} : { body: seed.body }),
      ...(seed.parent === undefined ? {} : { parent: { id: seed.parent } }),
    };
  }

  async readSubtree(root: NodeRef): Promise<NodeState[]> {
    return walkFakeSubtree(root, (id) => this.nodes.get(id)?.children ?? [], (ref) => this.readNode(ref));
  }

  async claim(ref: NodeRef, identity: string): Promise<ClaimResult> {
    this.claims.push([ref.id, identity]);
    return this.claimResult ?? { held: true, identity, holder: identity, assignees: [identity] };
  }

  async release(_ref: NodeRef, identity: string): Promise<ReleaseResult> {
    return this.releaseResult ?? { released: true, identity, assignees: [identity] };
  }

  async postComment(ref: NodeRef, body: string): Promise<CommentRef> {
    const id = `c${this.comments.size + 1}`;
    this.comments.set(id, { author: "ivy-agent", body, nodeId: ref.id });
    return { id, nodeId: ref.id, author: "ivy-agent", url: `https://github.test/c/${id}` };
  }

  async readComment(ref: CommentRef): Promise<CommentRef> {
    const comment = this.comments.get(ref.id);
    if (comment === undefined) throw new WorkGraphError("backend", `no such comment ${ref.id}`);
    return { id: ref.id, nodeId: comment.nodeId, author: comment.author, url: `https://github.test/c/${ref.id}` };
  }

  async readCommentReactions(ref: CommentRef): Promise<Reaction[]> {
    return this.reactions.get(ref.id) ?? [];
  }

  async listComments(ref: NodeRef): Promise<NodeComment[]> {
    return [...this.comments.entries()]
      .filter(([, comment]) => comment.nodeId === ref.id)
      .map(([id, comment]) => ({ id, author: comment.author, body: comment.body }));
  }

  async readRawBody(ref: NodeRef): Promise<string> {
    return this.nodes.get(ref.id)?.rawBody ?? "";
  }

  async editContent(ref: NodeRef, changes: { title?: string; body?: string }): Promise<void> {
    const seed = this.nodes.get(ref.id)!;
    if (changes.title !== undefined) seed.node.title = changes.title;
    if (changes.body !== undefined) seed.rawBody = changes.body;
  }

  async writeRawBody(ref: NodeRef, body: string): Promise<void> {
    const seed = this.nodes.get(ref.id);
    if (seed === undefined) throw new WorkGraphError("backend", `no such node ${ref.id}`);
    seed.rawBody = body;
  }

  async close(ref: NodeRef, receipt: CloseReceipt): Promise<void> {
    this.closed.push({ ref, receipt });
  }
}

function deps(store: FakeStore, overrides: Partial<GraphCliDeps> = {}): Partial<GraphCliDeps> {
  return {
    createStore: () => store,
    resolveRepo: async () => REPO_REF,
    // Hermetic: the default would read the developer's own ~/.soma.
    loadProbeRegistry: async () => DECLARED,
    listProbeRegistryEntries: async () => ({ status: "absent", path: REGISTRY_PATH }),
    directoryExists: () => true,
    runProbes: async (probes) =>
      probes.map<ProbeResult>((probe) => ({
        probe,
        state: "probed",
        outcome: "pass",
        observed: "exit 0",
        at: AT.toISOString(),
      })),
    probeCwd: () => "/repo",
    describeProbeTree: async (dir) => ({ dir, head: "abc1234", dirty: false }),
    readTextFile: async () => "proposal body",
    // Hermetic: the default shells out to git for the tool stamp.
    describeTool: async () => "soma 0.0.0-test (dev tree)",
    now: () => AT,
    assertInstalledRuntime: async () => undefined,
    fromDevTree: false,
    ...overrides,
  };
}

/**
 * Every close carries prose (#556), so every close test that is not *about* that
 * rule has to supply it. Spread in explicitly rather than injected by `run`: a
 * helper that quietly satisfied the requirement would leave no test exercising
 * the argv a walker actually types.
 */
const RESOLUTION = ["--resolution-file", "resolution.md"] as const;

// Auto closes must cite a CI check run (§3.1). Inject one into the argv for
// auto-node close tests so they exercise the real gate rather than a stub that
// quietly satisfies it; HITL closes are left untouched (no CI required).
function injectAutoCi(args: string[], store: FakeStore): string[] {
  if (args[0] !== "graph" || args[1] !== "close") return args;
  const target = args[2];
  if (target === undefined || store.nodes.get(target)?.node.autonomy !== "auto") return args;
  return [args[0], args[1], target, "--ci", "98765@deadbeef", ...args.slice(3)];
}

async function run(args: string[], store: FakeStore, overrides: Partial<GraphCliDeps> = {}): Promise<string> {
  return await runGraphCli(parseGraphArgs(injectAutoCi(args, store)), deps(store, overrides));
}

async function failure(args: string[], store: FakeStore, overrides: Partial<GraphCliDeps> = {}): Promise<string> {
  try {
    await run(args, store, overrides);
  } catch (error) {
    return error instanceof Error ? error.message : String(error);
  }
  return "no-throw";
}

function autoNode(id: string, overrides: Partial<WorkGraphNode> = {}): WorkGraphNode {
  return { id, title: `node ${id}`, autonomy: "auto", probes: [PROBE], checkpointId: `cp-${id}`, ...overrides } as WorkGraphNode;
}

/** An auto node whose probe is the cheap type check, so an audit of it is not flagged for a full-suite probe (node #1106). */
function cleanNode(id: string): WorkGraphNode {
  return autoNode(id, { probes: [{ type: "command", run: "bunx tsc --noEmit", timeoutSec: 300, expectExit: 0 }] });
}

// --- parsing ---------------------------------------------------------------

test("the parser accepts exactly the verbs of §2.6, including chart", () => {
  for (const action of ["frontier", "node", "claim", "release", "abandon", "add", "link", "chart", "close", "audit", "decisions"]) {
    const parsed = parseGraphArgs(
      action === "abandon"
        ? ["graph", action, "495", "--reason-file", "reason.md"]
        : action === "add" || action === "chart"
        ? ["graph", action, ...(action === "add" ? ["495"] : []), "--title", "t", "--autonomy", "approve", "--checkpoint", "cp-t"]
        : action === "link"
          ? ["graph", action, "495", "--blocked-by", "498"]
          : ["graph", action, "495"],
    );
    expect(parsed.action).toBe(action as never);
  }
  expect(() => parseGraphArgs(["graph", "delete", "495"])).toThrow(
    /frontier\|node\|edit\|claim\|release\|abandon\|add\|link\|chart\|close\|audit\|decisions/u,
  );
});

test("add refuses a node with no checkpoint — it could never close, and no verb attaches one later", () => {
  // Three of map #495's scaffold nodes shipped checkpoint-less and every one
  // needed its node block hand-edited on the tracker. The verb now refuses at
  // the cheap end instead.
  expect(() => parseGraphArgs(["graph", "add", "495", "--title", "t", "--autonomy", "approve"])).toThrow(
    /--checkpoint.*never close/u,
  );
});

test("chart refuses blockers rather than silently dropping them", () => {
  expect(() => parseGraphArgs(["graph", "chart", "--title", "t", "--autonomy", "approve", "--checkpoint", "cp-t", "--blocked-by", "495"])).toThrow(/chart does not support --blocked-by/u);
});

test("chart creates a typed root for either forge and carries GitLab home to its store", async () => {
  const github = new FakeStore();
  await run(["graph", "chart", "--title", "map", "--autonomy", "approve", "--checkpoint", "cp-map"], github);
  expect(github.created[0]).toMatchObject({ title: "map", autonomy: "approve", checkpointId: "cp-map" });
  expect(github.created[0]?.parent).toBeUndefined();

  const gitlab = new FakeStore();
  (gitlab as unknown as { parseCreateData: (value: unknown) => unknown }).parseCreateData = (value) => ({ capability: "gitlab", ...(value as Record<string, unknown>) });
  await run(
    ["graph", "chart", "--title", "map", "--autonomy", "approve", "--checkpoint", "cp-map", "--home-project", "saca/secacademy"],
    gitlab,
    { resolveRepo: async () => ({ forge: "gitlab", host: "gitlab-int.switch.ch", path: "saca/secacademy" }) },
  );
  expect(gitlab.created[0]?.storeData).toMatchObject({ homeProject: "saca/secacademy", scopeProject: "saca/secacademy" });
  expect(gitlab.created[0]?.parent).toBeUndefined();
});

test("a verb without a target is a usage error, not a request against node 'undefined'", () => {
  expect(() => parseGraphArgs(["graph", "node"])).toThrow(/soma graph node/u);
  expect(() => parseGraphArgs(["graph", "node", "--json"])).toThrow(/soma graph node/u);
});

test("--evidence is typed at the boundary", () => {
  expect(() => parseGraphArgs(["graph", "close", "1", "--evidence", "not json"])).toThrow(/valid JSON/u);
  expect(() => parseGraphArgs(["graph", "close", "1", "--evidence", '{"kind":"vibes","summary":"s"}'])).toThrow(
    /"kind" must be one of/u,
  );
  const parsed = parseGraphArgs(["graph", "close", "1", "--evidence", '{"kind":"tested","summary":"s","pointer":"p"}']);
  expect(parsed.action === "close" ? parsed.options.evidence : []).toEqual([
    { kind: "tested", summary: "s", pointer: "p" },
  ]);
});

// --- frontier ---------------------------------------------------------------

test("frontier reports open, unassigned, unblocked children and says it is advisory", async () => {
  const store = new FakeStore()
    .seed("495", { node: autoNode("495"), children: ["498", "499", "500", "501"] })
    .seed("498", { node: autoNode("498") })
    .seed("499", { node: autoNode("499"), blockedBy: [{ id: "498", status: "open" }] })
    .seed("500", { node: autoNode("500"), assignees: ["jcfischer"] })
    .seed("501", { node: autoNode("501"), status: "closed" });

  const output = await run(["graph", "frontier", "495", "--repo", REPO], store);

  expect(output).toContain("- 498");
  expect(output).not.toContain("- 499");
  expect(output).not.toContain("- 500");
  expect(output).not.toContain("- 501");
  expect(output).toContain("1 node(s) open, unassigned, and unblocked.");
  expect(output).toContain("Advisory (§2.4)");
  expect(output).not.toContain("Skipped:");
  expect(output).toBe([
    `Work graph frontier — root 495 (${REPO})`,
    "",
    "- 498 node 498 [auto, no kind, typed] — unblocks 1 · depth 1",
    "",
    "1 node(s) open, unassigned, and unblocked.",
    "Advisory (§2.4): the frontier can read short when membership edges are missing or the tracker index lags.",
  ].join("\n"));
});

test("frontier --json emits the confirmed node states", async () => {
  const store = new FakeStore()
    .seed("495", { node: autoNode("495"), children: ["498"] })
    .seed("498", { node: autoNode("498") });

  const parsed = JSON.parse(await run(["graph", "frontier", "495", "--repo", REPO, "--json"], store)) as {
    root: string;
    frontier: { ref: { id: string } }[];
    notWritable: NodeState[];
  };

  expect(parsed.root).toBe("495");
  expect(parsed.frontier.map((state) => state.ref.id)).toEqual(["498"]);
  expect(parsed.notWritable).toEqual([]);
});

const SIBLING = "the-metafactory/ranger#498";

function mixedWritabilityStore(): FakeStore {
  return new FakeStore()
    .seed("495", { node: autoNode("495"), children: ["498", SIBLING, "closed", "claimed", "blocked"] })
    .seed("498", { node: autoNode("498") })
    .seed(SIBLING, { node: autoNode(SIBLING), writable: false })
    .seed("closed", { node: autoNode("closed"), writable: false, status: "closed" })
    .seed("claimed", { node: autoNode("claimed"), writable: false, assignees: ["ivy-agent"] })
    .seed("blocked", { node: autoNode("blocked"), writable: false, blockedBy: [{ id: "498", status: "open" }] });
}

test("frontier text lists ready unwritable members only under Skipped", async () => {
  const store = mixedWritabilityStore();

  const output = await run(["graph", "frontier", "495", "--repo", REPO], store);
  const [frontier, skipped] = output.split("Skipped: this store cannot write these (another repo):");
  expect(frontier).toContain("- 498");
  expect(frontier).not.toContain(`- ${SIBLING}`);
  expect(skipped).toContain(`- ${SIBLING}`);
  expect(output).toContain("1 writable node(s) open, unassigned, and unblocked (1 skipped).");
  for (const id of ["closed", "claimed", "blocked"]) expect(output).not.toContain(`- ${id}`);
});

test("frontier --json carries ready unwritable states in the additive notWritable array", async () => {
  const store = mixedWritabilityStore();

  const parsed = JSON.parse(await run(["graph", "frontier", "495", "--repo", REPO, "--json"], store)) as {
    frontier: NodeState[];
    notWritable: NodeState[];
  };
  expect(parsed.frontier.map((state) => state.ref.id)).toEqual(["498"]);
  expect(parsed.notWritable.map((state) => state.ref.id)).toEqual([SIBLING]);
  expect(parsed.notWritable[0]).toMatchObject({ writable: false, node: { title: `node ${SIBLING}` } });
});

test("frontier with only unwritable ready members still renders an empty frontier", async () => {
  const store = new FakeStore()
    .seed("495", { node: autoNode("495"), children: [SIBLING] })
    .seed(SIBLING, { node: autoNode(SIBLING), writable: false });
  const output = await run(["graph", "frontier", "495", "--repo", REPO], store);
  expect(output).toContain("\n- none\n");
  expect(output).toContain(`Skipped: this store cannot write these (another repo):\n- ${SIBLING}`);
  expect(output).toContain("0 writable node(s) open, unassigned, and unblocked (1 skipped).");
});

// --- node -------------------------------------------------------------------

test("node renders a hand-authored ticket as the fail-safe class it reports", async () => {
  const store = new FakeStore().seed("498", {
    node: { id: "498", title: "soma graph verbs", autonomy: "approve" },
    typed: false,
    parent: "495",
    blockedBy: [{ id: "497", status: "closed" }],
  });

  const output = await run(["graph", "node", "498", "--repo", REPO], store);

  expect(output).toContain("autonomy: approve");
  expect(output).toContain("typed: false");
  expect(output).toContain("no readable node block");
  expect(output).toContain("probes: none declared");
  expect(output).toContain("blocked by: 497 (closed)");
  expect(output).toContain("parent: 495");
});

test("node --json reports the close deadline from closeDeadlineSec", async () => {
  const command = (timeoutSec: number): Probe => ({ type: "command", run: "bun run test", timeoutSec, expectExit: 0 });
  const gitRef: Probe = { type: "git-ref-exists", ref: "HEAD" };
  const store = new FakeStore()
    .seed("601", { node: autoNode("601", { probes: [command(1800), gitRef] }) })
    .seed("602", { node: autoNode("602", { probes: [command(1900), gitRef] }) })
    .seed("603", { node: { id: "603", title: "no probes", autonomy: "approve", checkpointId: "cp-603" } })
    .seed("604", { node: autoNode("604", { probes: [command(300)] }) });
  const deadline = async (id: string): Promise<unknown> => JSON.parse(await run(["graph", "node", id, "--json"], store)).closeDeadlineSec;

  expect(await deadline("601")).toBe(closeDeadlineSec([command(1800), gitRef]));
  expect(await deadline("601")).toBe(1860);
  expect(await deadline("602")).toBe(1960);
  expect(await deadline("603")).toBe(900);
  expect(await deadline("604")).toBe(900);
});

test("node --json omits the close deadline for an untyped node, and text is unchanged", async () => {
  const store = new FakeStore().seed("605", {
    node: { id: "605", title: "hand-authored", autonomy: "approve" },
    typed: false,
  });
  expect(JSON.parse(await run(["graph", "node", "605", "--json"], store))).not.toHaveProperty("closeDeadlineSec");
  expect(await run(["graph", "node", "605"], store)).not.toContain("closeDeadlineSec");
});

// --- the ref selects the store (#535 D1, #536 D1) -----------------------------

test("a qualified target names its own store — no repo resolution runs", async () => {
  const store = new FakeStore().seed("498", { node: autoNode("498") });
  const opened: RepoRef[] = [];

  const output = await run(["graph", "node", "github:github.com/the-metafactory/arc#498"], store, {
    resolveRepo: async () => {
      throw new Error("a qualified target must not fall back to repo resolution");
    },
    createStore: (repo) => {
      opened.push(repo);
      return store;
    },
  });

  expect(opened).toEqual([{ forge: "github", host: "github.com", path: "the-metafactory/arc" }]);
  expect(output).toContain("Work graph node 498 (the-metafactory/arc)");
});

test("a --repo that disagrees with a qualified target refuses rather than choosing", async () => {
  const store = new FakeStore().seed("498", { node: autoNode("498") });
  const message = await failure(["graph", "node", "github:github.com/the-metafactory/arc#498", "--repo", REPO], store);
  expect(message).toContain("never spans two stores");
});

test("a GitLab target never reaches a GitHub store", async () => {
  const store = new FakeStore();
  const opened: RepoRef[] = [];
  await failure(["graph", "node", "gitlab:gitlab-int.switch.ch/csoc/soc-reporter#12"], store, {
    createStore: (repo) => {
      opened.push(repo);
      throw new Error("no GitLab backend in this fake");
    },
  });
  expect(opened).toEqual([{ forge: "gitlab", host: "gitlab-int.switch.ch", path: "csoc/soc-reporter" }]);
});

test("--blocked-by takes a ref in this repo or a sibling one, and refuses one on another forge (#749)", async () => {
  const store = new FakeStore()
    .seed("495", { node: autoNode("495") })
    .seed("498", { node: autoNode("498") })
    .seed("the-metafactory/arc#498", { node: autoNode("the-metafactory/arc#498") });
  const add = (blocker: string): string[] => [
    "graph",
    "add",
    "495",
    "--title",
    "t",
    "--autonomy",
    "approve",
    "--checkpoint",
    "cp-1",
    "--blocked-by",
    blocker,
    "--repo",
    REPO,
  ];

  await run(add("github:github.com/the-metafactory/soma#498"), store);
  expect(store.edges).toEqual([["498", "900"]]);

  await run(add("#498"), store);
  expect(store.edges).toEqual([["498", "900"], ["498", "901"]]);

  await run(add("the-metafactory/arc#498"), store);
  expect(store.edges.at(-1)).toEqual(["the-metafactory/arc#498", "902"]);

  expect(await failure(add("gitlab:gitlab-int.switch.ch/csoc/x#3"), store)).toContain("never on another forge or host");
  expect(await failure(add("foo/bar"), store)).toContain("is not a node ref");
  expect(store.created).toHaveLength(3);
});

test("a target named owner/name#N stays in the store: this repo resolves, a sibling refuses (#749)", async () => {
  const store = new FakeStore().seed("495", { node: autoNode("495") }).seed("498", { node: autoNode("498") });

  expect(await run(["graph", "claim", "the-metafactory/soma#498", "--repo", REPO], store)).toContain("Claimed node 498");
  expect(await failure(["graph", "claim", "the-metafactory/arc#498", "--repo", REPO], store)).toContain("never spans two stores");
  expect(await failure(["graph", "add", "the-metafactory/arc#1", "--title", "t", "--autonomy", "approve", "--checkpoint", "cp-1", "--repo", REPO], store)).toContain(
    "never spans two stores",
  );
  expect(await failure(["graph", "link", "the-metafactory/arc#1", "--blocked-by", "498", "--repo", REPO], store)).toContain("never spans two stores");
  expect(store.claims).toEqual([["498", "ivy-agent"]]);
  expect(store.created).toHaveLength(0);
});

test("the store names the acting identity (#537 D2)", async () => {
  const store = new FakeStore().seed("498", { node: autoNode("498") });
  store.actingIdentity = async () => "store-identity";

  expect(await run(["graph", "claim", "498", "--repo", REPO], store)).toContain("Claimed node 498 as store-identity");
});

test("the store runs conjunct 2, and its answer lands in the receipt (#537 D2)", async () => {
  const store = new FakeStore()
    .seed("495", { node: autoNode("495"), author: "jcfischer" })
    .seed("530", { node: { id: "530", title: "hitl", autonomy: "approve", checkpointId: "cp-530" }, parent: "495" });
  store.checkConfinement = async () => ({
    checked: true,
    reachableIdentities: ["ivy-agent", "file:store-probe"],
    at: AT.toISOString(),
    probes: [{ name: "the store's own probe", observed: "reachable" }],
  });

  await run(["graph", "close", "530", "--repo", REPO, ...RESOLUTION], store);

  const facts = store.closed[0].receipt.attestationFacts;
  expect(facts?.confinement?.probes).toEqual([{ name: "the store's own probe", observed: "reachable" }]);
  expect(facts?.reasons?.join(" ")).toContain("file:store-probe");
});

// --- claim ------------------------------------------------------------------

test("claim reports the holder and exits non-zero when the tie-break goes the other way", async () => {
  const store = new FakeStore().seed("498", { node: autoNode("498") });
  store.claimResult = { held: false, identity: "ivy-agent", holder: "aaa-bot", assignees: ["aaa-bot"] };

  const message = await failure(["graph", "claim", "498", "--repo", REPO], store);
  expect(message).toContain("held by aaa-bot");
  expect(message).toContain("code-point tie-break");

  store.claimResult = { held: true, identity: "ivy-agent", holder: "ivy-agent", assignees: ["ivy-agent"] };
  expect(await run(["graph", "claim", "498", "--repo", REPO], store)).toContain("Claimed node 498 as ivy-agent");
});

test("claim refuses a closed node rather than reopening a settled race", async () => {
  const store = new FakeStore().seed("498", { node: autoNode("498"), status: "closed" });
  expect(await failure(["graph", "claim", "498", "--repo", REPO], store)).toContain("nothing to claim");
});

// --- release ------------------------------------------------------------------

test("release abandons a held claim and reports the resulting assignee set", async () => {
  const store = new FakeStore().seed("498", { node: autoNode("498") });
  store.releaseResult = { released: true, identity: "ivy-agent", assignees: [] };

  const output = await run(["graph", "release", "498", "--repo", REPO], store);
  expect(output).toContain("Released node 498 as ivy-agent");
  expect(output).toContain("assignees: —");
});

test("release of a claim you do not hold is a non-error no-op", async () => {
  const store = new FakeStore().seed("498", { node: autoNode("498") });
  store.releaseResult = { released: false, identity: "ivy-agent", assignees: ["Ada"] };

  const output = await run(["graph", "release", "498", "--repo", REPO], store);
  expect(output).toContain("is not claimed by ivy-agent");
  expect(output).toContain("assignees: Ada");
});

test("release refuses a closed node", async () => {
  const store = new FakeStore().seed("498", { node: autoNode("498"), status: "closed" });
  expect(await failure(["graph", "release", "498", "--repo", REPO], store)).toContain("nothing to release");
});

// --- add --------------------------------------------------------------------

test.each([
  "bun test", "bun test test/graph --timeout=60000", " \tbun\ttest\t--parallel=4 ",
  "CI=1 bun test", "CI=1 FOO=bar bun test test/graph", 'FOO="two words" bun test',
  "cd pkg && bun test", "cd pkg;bun test", "false || bun test --bail",
  "printf x | bun test", "printf x\nbun test", "cd pkg && CI=1 bun test; echo done",
  "env CI=1 bun test", "time bun test", "exec bun test", "time env CI=1 bun test",
  "/usr/local/bin/bun test", '"bun" test', "'bun' test", "(bun test)", "( bun test )",
])(
  "add refuses bare test command %j before writing anything",
  async (runCommand) => {
    const store = new FakeStore().seed("495", { node: autoNode("495") }).seed("498", { node: autoNode("498") });
    const message = await failure([
      ...addArgs("498"), "--probe", JSON.stringify({ ...PROBE, run: runCommand }),
    ], store);

    expect(message).toContain("bun run test");
    expect(store.created).toEqual([]);
    expect(store.edges).toEqual([]);
    expect(store.calls).toEqual([]);
  },
);

test("add attaches the node under the root it was given and wires blocking edges", async () => {
  const store = new FakeStore().seed("495", { node: autoNode("495") }).seed("498", { node: autoNode("498") });

  const output = await run(
    [
      "graph",
      "add",
      "495",
      "--title",
      "scaffold node",
      "--autonomy",
      "auto",
      "--kind",
      "  TASK ",
      "--checkpoint",
      "cp-1",
      "--probe",
      JSON.stringify({ ...PROBE, run: "bun run test" }),
      "--blocked-by",
      "498",
      "--repo",
      REPO,
    ],
    store,
  );

  expect(store.created).toHaveLength(1);
  expect(store.created[0].parent).toEqual({ id: "495" });
  expect(store.created[0].kind).toBe("task");
  expect(store.edges).toEqual([["498", "900"]]);
  expect(output).toContain("Created node 900 under 495");
});

function addArgs(...blockers: string[]): string[] {
  return ["graph", "add", "495", "--title", "t", "--autonomy", "approve", "--checkpoint", "cp-1", ...blockers.flatMap((id) => ["--blocked-by", id]), "--repo", REPO];
}

test.each([
  "bun run test", "bun run test test/graph --parallel=4", "bun run typecheck", "echo bun test", "bun testing",
  "CI=1 bun run test", "cd pkg && bun run test --parallel=4", "cd pkg; echo bun test",
  'echo "x; bun test"', "echo 'x && bun test'", 'FOO="x; bun test" bun run test',
  "echo x\\; bun test",
  "env CI=1 bun run test", "time bun run test", "exec bun run typecheck",
  "/usr/local/bin/bun run test", '"bun" run test', "(bun run test)", 'echo "(bun test)"',
])(
  "add accepts command %j unchanged",
  async (runCommand) => {
    const store = new FakeStore().seed("495", { node: autoNode("495") });
    const probe = { ...PROBE, run: runCommand };
    await run([...addArgs(), "--probe", JSON.stringify(probe)], store);
    expect(store.created[0]?.probes).toEqual([probe]);
  },
);

test("add refuses before creating anything when any blocker cannot be read (#750)", async () => {
  const store = new FakeStore().seed("495", { node: autoNode("495") }).seed("97", { node: autoNode("97") });

  const message = await failure(addArgs("the-metafactory/arc#707", "97", "404"), store);

  expect(message).toContain("2 blocker(s) cannot be read, so nothing was written");
  expect(message).toContain("the-metafactory/arc#707");
  expect(message).toContain("404");
  expect(store.created).toHaveLength(0);
  expect(store.edges).toHaveLength(0);
});

test("an add refused for an unreadable blocker is JSON under --json", async () => {
  const store = new FakeStore().seed("495", { node: autoNode("495") });

  const parsed = JSON.parse(await failure([...addArgs("404"), "--json"], store));

  expect(parsed.refused).toBe(true);
  expect(parsed.unreadable.map((entry: { id: string }) => entry.id)).toEqual(["404"]);
  expect(store.created).toHaveLength(0);
});

test("add still reports unreadable blockers before invalid node data", async () => {
  const store = new FakeStore().seed("495", { node: autoNode("495") });
  const args = addArgs("404").map((arg) => arg === "approve" ? "auto" : arg);

  expect(await failure(args, store)).toBe("soma graph add refused: 1 blocker(s) cannot be read, so nothing was written.\n- 404: no such node 404");
  expect(store.calls).toEqual([]);
});

test.each([
  ["add", false],
  ["add", true],
  ["link", false],
  ["link", true],
] as const)("%s preserves unreadable-blocker refusal and exit code (json=%s)", async (verb, json) => {
  const store = new FakeStore().seed("495", { node: autoNode("495") }).seed("97", { node: autoNode("97") });
  const args = verb === "add" ? addArgs("97", "404") : ["graph", "link", "495", "--blocked-by", "97", "--blocked-by", "404", "--repo", REPO];
  const error = await run([...args, ...(json ? ["--json"] : [])], store).catch((caught: unknown) => caught);

  expect(error).toBeInstanceOf(SomaCliError);
  expect(error).toMatchObject({ exitCode: 1 });
  const message = (error as SomaCliError).message;
  if (json) {
    expect(message).toBe(JSON.stringify({ refused: true, written: [], unreadable: [{ id: "404", reason: "no such node 404" }], githubCalls: { rest: 0, graphql: 0 } }, null, 2));
  } else {
    expect(message).toBe(`soma graph ${verb} refused: 1 blocker(s) cannot be read, so nothing was written.\n- 404: no such node 404`);
  }
  expect(store.calls).toEqual([]);
});

test("add writes every blocking edge before it attaches the node to its parent (#740)", async () => {
  const store = new FakeStore()
    .seed("495", { node: autoNode("495") })
    .seed("96", { node: autoNode("96") })
    .seed("97", { node: autoNode("97") });

  await run(addArgs("96", "97"), store);

  expect(store.calls).toEqual(["create 900", "edge 96 900", "edge 97 900", "attach 900 495"]);
});

test("an edge that fails after creation does not strand the others, and the node is left unattached (#740)", async () => {
  const store = new FakeStore()
    .seed("495", { node: autoNode("495") })
    .seed("96", { node: autoNode("96") })
    .seed("97", { node: autoNode("97") });
  store.failingEdges.add("96");

  const message = await failure(addArgs("96", "97"), store);

  expect(store.calls).toEqual(["create 900", "edge 97 900"]);
  expect(store.claims).toEqual([]);
  expect(message).toContain("1 of 2 blocking edge(s) failed");
  expect(message).toContain("- blocked by 96: edge write for 96 failed");
  expect(message).toContain("Edges written: 900 blocked by 97");
  expect(message).toContain("Node 900 was not attached to 495, so it is unattached: on no frontier, and invisible to audit.");
  expect(message).toContain(`soma graph link 900 --blocked-by 96 --parent 495 --repo github:github.com/the-metafactory/soma`);
  expect(message).not.toContain("soma graph release");
});

test("an attach that fails after the edges landed prints the reason and the --parent repair (#740)", async () => {
  const store = new FakeStore().seed("495", { node: autoNode("495") }).seed("96", { node: autoNode("96") });
  store.failAttach = true;

  const message = await failure(addArgs("96"), store);

  expect(message).toContain("Created node 900 and wrote its blocking edges, but attaching it to 495 failed: sub_issues write failed");
  expect(message).toContain("Edges written: 900 blocked by 96");
  expect(message).toContain("soma graph link 900 --parent 495 --repo github:github.com/the-metafactory/soma");
  expect(JSON.parse(await failure([...addArgs("96"), "--json"], store))).toMatchObject({ attached: false, attachError: "sub_issues write failed", failed: [] });
});

test("the printed repair command quotes ids a shell would misread", async () => {
  const store = new FakeStore().seed("495", { node: autoNode("495") }).seed("the-metafactory/arc#707", { node: autoNode("the-metafactory/arc#707") });
  store.failingEdges.add("the-metafactory/arc#707");

  expect(await failure(addArgs("the-metafactory/arc#707"), store)).toContain("soma graph link 900 --blocked-by 'the-metafactory/arc#707' --parent 495 --repo");
});

test("a partly wired add under --json fails with JSON, naming what landed and that it is unattached", async () => {
  const store = new FakeStore()
    .seed("495", { node: autoNode("495") })
    .seed("96", { node: autoNode("96") })
    .seed("97", { node: autoNode("97") });
  store.failingEdges.add("96");

  const message = await failure([...addArgs("96", "97"), "--json"], store);

  expect(JSON.parse(message)).toEqual({
    repo: "the-metafactory/soma",
    node: "900",
    parent: "495",
    written: ["97"],
    failed: [{ id: "96", reason: "edge write for 96 failed" }],
    attached: false,
    githubCalls: { rest: 0, graphql: 0 },
  });
});

// --- link -------------------------------------------------------------------

test("link wires blocking edges onto an existing node, cross-repo included, and skips ones it has", async () => {
  const store = new FakeStore()
    .seed("116", { node: autoNode("116"), blockedBy: [{ id: "97", status: "open" }] })
    .seed("97", { node: autoNode("97") })
    .seed("the-metafactory/arc#707", { node: autoNode("the-metafactory/arc#707") });

  const output = await run(["graph", "link", "116", "--blocked-by", "the-metafactory/arc#707", "--blocked-by", "#97", "--repo", REPO], store);

  expect(store.edges).toEqual([["the-metafactory/arc#707", "116"]]);
  expect(output).toContain("- blocked by the-metafactory/arc#707: written");
  expect(output).toContain("- blocked by 97: already there");
});

test("link runs the cycle check and refuses an unreadable blocker before writing", async () => {
  const store = new FakeStore()
    .seed("116", { node: autoNode("116") })
    .seed("97", { node: autoNode("97"), blockedBy: [{ id: "116", status: "open" }] });

  expect(await failure(["graph", "link", "116", "--blocked-by", "97", "--repo", REPO], store)).toContain("would close a cycle");
  expect(await failure(["graph", "link", "116", "--blocked-by", "404", "--repo", REPO], store)).toContain("cannot be read");
  expect(store.edges).toEqual([]);
  expect(() => parseGraphArgs(["graph", "link", "116"])).toThrow(/missing required option: --blocked-by or --parent/u);
});

test("link --parent finishes a partly wired add: the edge first, then the attach (#740)", async () => {
  const store = new FakeStore()
    .seed("900", { node: autoNode("900") })
    .seed("495", { node: autoNode("495") })
    .seed("96", { node: autoNode("96") });

  const output = await run(["graph", "link", "900", "--blocked-by", "96", "--parent", "#495", "--repo", REPO], store);

  expect(store.calls).toEqual(["edge 96 900", "attach 900 495"]);
  expect(output).toContain("- blocked by 96: written");
  expect(output).toContain("- under 495: attached");
  expect(await run(["graph", "link", "900", "--parent", "495", "--repo", REPO], store)).toContain("- under 495: already there");
  expect(store.calls).toHaveLength(2);
});

test("link --parent does not attach while an edge still fails", async () => {
  const store = new FakeStore()
    .seed("900", { node: autoNode("900") })
    .seed("495", { node: autoNode("495") })
    .seed("96", { node: autoNode("96") });
  store.failingEdges.add("96");

  const message = await failure(["graph", "link", "900", "--blocked-by", "96", "--parent", "495", "--repo", REPO], store);

  expect(message).toContain("- under 495: NOT attached — an edge failed");
  expect(store.calls).toEqual([]);
  expect(() => parseGraphArgs(["graph", "link", "900"])).toThrow(/--blocked-by or --parent/u);
});

test("link --parent reports a failed attach with the edges that landed, as JSON under --json", async () => {
  const store = new FakeStore()
    .seed("900", { node: autoNode("900") })
    .seed("495", { node: autoNode("495") })
    .seed("96", { node: autoNode("96") });
  store.failAttach = true;

  const message = await failure(["graph", "link", "900", "--blocked-by", "96", "--parent", "495", "--repo", REPO], store);
  expect(message).toContain("- blocked by 96: written");
  expect(message).toContain("- under 495: attach FAILED — sub_issues write failed");

  const parsed = JSON.parse(await failure(["graph", "link", "900", "--parent", "495", "--repo", REPO, "--json"], store));
  expect(parsed).toMatchObject({ parent: "495", parentStatus: "failed", attachError: "sub_issues write failed" });
});

test("link --parent with a failed edge reports a node already under that parent as already there", async () => {
  const store = new FakeStore()
    .seed("900", { node: autoNode("900"), parent: "495" })
    .seed("495", { node: autoNode("495") })
    .seed("96", { node: autoNode("96") });
  store.failingEdges.add("96");

  const message = await failure(["graph", "link", "900", "--blocked-by", "96", "--parent", "495", "--repo", REPO], store);

  expect(message).toContain("- under 495: already there");
  expect(store.calls).toEqual([]);
});

test("claim refuses a node with an open blocker (#740)", async () => {
  const store = new FakeStore().seed("86", { node: autoNode("86"), blockedBy: [{ id: "81", status: "open" }] });

  expect(await failure(["graph", "claim", "86", "--repo", REPO], store)).toContain("blocked by open node(s) 81");
  expect(store.claims).toEqual([]);
});

test("add refuses an auto node with no probes — zero machine-checkable evidence at close", async () => {
  const store = new FakeStore().seed("495", { node: autoNode("495") });
  const message = await failure(
    ["graph", "add", "495", "--title", "t", "--autonomy", "auto", "--checkpoint", "cp-t", "--repo", REPO],
    store,
  );

  expect(message).toContain("at least one probe");
  expect(store.created).toHaveLength(0);
});

test("GitLab Epic parents retain their declared home-project route", async () => {
  const store = new FakeStore().seed("saca&1", { node: { id: "saca&1", title: "epic", autonomy: "approve" } });
  (store as unknown as { parseCreateData: (value: unknown) => { capability: "gitlab"; scopeProject?: string } }).parseCreateData = (value) => ({ capability: "gitlab", ...(value as Record<string, unknown>) });
  await run(
    ["graph", "add", "gitlab:gitlab-int.switch.ch/saca&1", "--title", "route", "--autonomy", "approve", "--checkpoint", "cp-route"],
    store,
    { resolveRepo: async () => ({ forge: "gitlab", host: "gitlab-int.switch.ch", path: "saca" }) },
  );
  expect((store.created[0]?.storeData as Record<string, unknown> | undefined)?.scopeProject).toBeUndefined();
});

// --- close ------------------------------------------------------------------

function autoGraph(): FakeStore {
  return new FakeStore()
    .seed("495", { node: autoNode("495"), author: "jcfischer" })
    .seed("520", { node: autoNode("520"), parent: "495", author: "ivy-agent" });
}

/** The auto graph with 520 already closed — by the verb or by the tracker, the store cannot tell. */
function closedNodeStore(): FakeStore {
  return autoGraph().seed("520", { node: autoNode("520"), parent: "495", status: "closed" });
}

test("an auto close runs the probes, derives probed evidence, and writes the receipt", async () => {
  const store = autoGraph();
  const output = await run(["graph", "close", "520", "--repo", REPO, ...RESOLUTION], store);

  expect(store.closed).toHaveLength(1);
  const receipt = store.closed[0].receipt;
  expect(receipt.checkpointId).toBe("cp-520");
  expect(receipt.probeResults).toHaveLength(1);
  expect(
    receipt.evidence.some(
      (entry) => entry.kind === "probed" && entry.pointer === "HEAD abc1234 in /repo (clean)",
    ),
  ).toBe(true);
  expect(receipt.probeTrees).toEqual([{ dir: "/repo", head: "abc1234", dirty: false }]);
  expect(output).toContain("Closed node 520");
});

test("a failing probe refuses the close — nothing reaches the tracker", async () => {
  const store = autoGraph();
  const message = await failure(["graph", "close", "520", "--repo", REPO, ...RESOLUTION], store, {
    runProbes: async (probes) =>
      probes.map<ProbeResult>((probe) => ({
        probe,
        state: "probed",
        outcome: "fail",
        observed: "exit 1",
        at: AT.toISOString(),
      })),
  });

  expect(message).toContain("ran and failed");
  expect(store.closed).toHaveLength(0);
});

test("a node with no attached checkpoint cannot be closed at all", async () => {
  const store = new FakeStore().seed("520", {
    node: { id: "520", title: "no checkpoint", autonomy: "auto", probes: [PROBE] },
  });

  const message = await failure(["graph", "close", "520", "--repo", REPO, ...RESOLUTION], store);
  expect(message).toContain("no attached checkpoint");
  expect(store.closed).toHaveLength(0);
});

test("an auto receipt is honestly unverified — no human ratified it", async () => {
  const store = autoGraph();
  await run(["graph", "close", "520", "--repo", REPO, ...RESOLUTION], store);

  const receipt = store.closed[0].receipt;
  expect(receipt.attestation).toBe("unverified");
  expect(receipt.attestationFacts?.reasons ?? []).toContain(
    "no ratification found — nothing was attested by a second credential",
  );
});

test("a bare `close` on a HITL node works — no proposal, no ratification", async () => {
  // The exact command closing.md documents, and the exact shape #499 was stuck
  // in. Relaxing `assertClosable` alone did not fix it: this CLI branch still
  // refused, which is the layer #499 actually hit.
  const store = new FakeStore()
    .seed("495", { node: autoNode("495"), author: "jcfischer" })
    .seed("530", { node: { id: "530", title: "hitl", autonomy: "approve", checkpointId: "cp-530" }, parent: "495" });

  const output = await run(["graph", "close", "530", "--repo", REPO, ...RESOLUTION], store);

  expect(store.closed).toHaveLength(1);
  expect(output).toContain("Closed node 530");
  // No proposal was read, so the receipt names none — and RECORDS THE ABSENCE.
  // That record is the whole after-the-fact audit story for a multi-party
  // deployment, so it is pinned here rather than left to prose.
  const receipt = store.closed[0].receipt;
  expect(receipt.attestation).toBe("unverified");
  expect(receipt.attestationFacts?.proposal).toBeUndefined();
  const reasons = receipt.attestationFacts?.reasons?.join(" ") ?? "";
  expect(reasons).toContain("no proposal comment recorded");
  expect(reasons).toContain("no ratification found");
});

test("--propose posts the proposal comment and closes nothing", async () => {
  const store = new FakeStore()
    .seed("495", { node: autoNode("495"), author: "jcfischer" })
    .seed("530", { node: { id: "530", title: "hitl", autonomy: "approve", checkpointId: "cp-530" }, parent: "495" });

  const output = await run(["graph", "close", "530", "--propose", "--body", "the resolution", "--repo", REPO], store);

  expect(store.comments.size).toBe(1);
  expect(store.closed).toHaveLength(0);
  expect(output).toContain("Posted proposal comment c1");
  expect(output).toContain("--proposal-comment c1");
});

test("a 👍 from the graph root's author on an isolated session yields a verified receipt", async () => {
  const store = new FakeStore()
    .seed("495", { node: autoNode("495"), author: "jcfischer" })
    .seed("530", { node: { id: "530", title: "hitl", autonomy: "approve", checkpointId: "cp-530" }, parent: "495" });

  await run(["graph", "close", "530", "--propose", "--body", "the resolution", "--repo", REPO], store);
  store.reactions.set("c1", [{ id: "r1", content: "+1", author: "jcfischer" }]);

  const output = await run(["graph", "close", "530", "--proposal-comment", "c1", "--repo", REPO], store);

  const receipt = store.closed[0].receipt;
  expect(receipt.attestation).toBe("verified");
  expect(receipt.evidence.some((entry) => entry.kind === "approved")).toBe(true);
  expect(receipt.attestationFacts?.ratification?.author).toBe("jcfischer");
  expect(output).toContain("attestation: verified");
});

test("the same reaction with the principal's credential reachable is unverified — #496's case", async () => {
  const store = new FakeStore()
    .seed("495", { node: autoNode("495"), author: "jcfischer" })
    .seed("530", { node: { id: "530", title: "hitl", autonomy: "approve", checkpointId: "cp-530" }, parent: "495" });

  await run(["graph", "close", "530", "--propose", "--body", "the resolution", "--repo", REPO], store);
  store.reactions.set("c1", [{ id: "r1", content: "+1", author: "jcfischer" }]);

  store.checkConfinement = async () => ({
    checked: true,
    reachableIdentities: ["ivy-agent", "jcfischer"],
    at: AT.toISOString(),
    probes: [],
  });
  await run(["graph", "close", "530", "--proposal-comment", "c1", "--repo", REPO], store);

  expect(store.closed[0].receipt.attestation).toBe("unverified");
});

test("a 👍 from someone other than the root author closes, but never as verified", async () => {
  const store = new FakeStore()
    .seed("495", { node: autoNode("495"), author: "jcfischer" })
    .seed("530", { node: { id: "530", title: "hitl", autonomy: "approve", checkpointId: "cp-530" }, parent: "495" });

  await run(["graph", "close", "530", "--propose", "--body", "x", "--repo", REPO], store);
  store.reactions.set("c1", [{ id: "r1", content: "+1", author: "mellanon" }]);

  await run(["graph", "close", "530", "--proposal-comment", "c1", "--repo", REPO], store);

  expect(store.closed[0].receipt.attestation).toBe("unverified");
  expect(store.closed[0].receipt.attestationFacts?.reasons?.join(" ")).toContain("not the author of graph root");
});

test("a 👎 from the root author blocks ratification, so the close is refused", async () => {
  const store = new FakeStore()
    .seed("495", { node: autoNode("495"), author: "jcfischer" })
    .seed("530", { node: { id: "530", title: "hitl", autonomy: "approve", checkpointId: "cp-530" }, parent: "495" });

  await run(["graph", "close", "530", "--propose", "--body", "x", "--repo", REPO], store);
  store.reactions.set("c1", [
    { id: "r1", content: "-1", author: "jcfischer" },
    { id: "r2", content: "+1", author: "mellanon" },
  ]);

  // Ratification is no longer required, but an explicit refusal is still
  // honoured: dropping "you must be approved" must not become "you may ignore
  // being refused". A 👎 from the map's owner is the one reaction that
  // unambiguously means no — even with a second account's 👍 present.
  const message = await failure(["graph", "close", "530", "--proposal-comment", "c1", "--repo", REPO], store);
  expect(message).toContain("was refused");
  expect(message).toContain("jcfischer");
  expect(store.closed).toHaveLength(0);
});

test("a proposal comment on an auto node is read on the same terms", async () => {
  // Keying the block on the comment id alone (rather than on autonomy) made
  // `--proposal-comment` take effect for `auto` nodes too. That is a real
  // behaviour change and it is pinned here rather than asserted in a comment:
  // a root-author 👎 refuses an auto close, because an explicit human "no"
  // should not depend on the node's class.
  const store = autoGraph();
  await run(["graph", "close", "520", "--propose", "--body", "x", "--repo", REPO], store);
  store.reactions.set("c1", [{ id: "r1", content: "-1", author: "jcfischer" }]);

  expect(await failure(["graph", "close", "520", "--proposal-comment", "c1", "--repo", REPO], store)).toContain(
    "was refused",
  );
  expect(store.closed).toHaveLength(0);

  // And with a ratification instead, the auto close proceeds — its probe-derived
  // evidence is what gates it, with the approval recorded alongside.
  const ratified = autoGraph();
  await run(["graph", "close", "520", "--propose", "--body", "x", "--repo", REPO], ratified);
  ratified.reactions.set("c1", [{ id: "r1", content: "+1", author: "jcfischer" }]);
  await run(["graph", "close", "520", "--proposal-comment", "c1", "--repo", REPO], ratified);

  expect(ratified.closed).toHaveLength(1);
  expect(ratified.closed[0].receipt.evidence.some((e) => e.kind === "approved")).toBe(true);
  expect(ratified.closed[0].receipt.evidence.some((e) => e.kind === "probed")).toBe(true);
});

test("the veto is one close deep — a fresh proposal carries no refusal", async () => {
  // Pins a documented LIMIT rather than a guarantee. The docs call the veto a
  // speed bump and say re-proposing closes cleanly; that claim is executable
  // here so it cannot quietly become false in either direction.
  const store = new FakeStore()
    .seed("495", { node: autoNode("495"), author: "jcfischer" })
    .seed("530", { node: { id: "530", title: "hitl", autonomy: "approve", checkpointId: "cp-530" }, parent: "495" });

  await run(["graph", "close", "530", "--propose", "--body", "x", "--repo", REPO], store);
  store.reactions.set("c1", [{ id: "r1", content: "-1", author: "jcfischer" }]);
  expect(await failure(["graph", "close", "530", "--proposal-comment", "c1", "--repo", REPO], store)).toContain(
    "was refused",
  );

  // Re-propose: a new comment id, no reactions on it, and the close proceeds.
  await run(["graph", "close", "530", "--propose", "--body", "x", "--repo", REPO], store);
  await run(["graph", "close", "530", "--proposal-comment", "c2", "--repo", REPO], store);
  expect(store.closed).toHaveLength(1);
});

test("an amended proposal inherits no ratification — the replay-rebind invariant", async () => {
  // §3.2's amendment rule: a materially amended proposal is re-posted and needs
  // FRESH ratification. #525 was going to enforce it; #549 removed the gate it
  // would have served, so nothing enforces it now — it is CALLER DISCIPLINE, and
  // this test pins the half the runtime does supply: ratification is read from
  // the comment id passed, so the new proposal starts unratified. Pass the
  // superseded id instead and the old 👍 still ratifies; nothing rejects that.
  //
  // Both arms run against the SAME seeded 👍, because asserting the amended
  // close is unratified proves nothing on its own: it follows from c2 carrying
  // no reactions, and would read identically if the 👍 on c1 had never been
  // admissible. Arm A establishes that this exact reaction, in this exact
  // store, does derive a ratified `verified` receipt. Arm B then shows the
  // amended close declining to reach it. The discrimination is between the two
  // arms; neither carries it alone.
  const seeded = () =>
    new FakeStore()
      .seed("495", { node: autoNode("495"), author: "jcfischer" })
      .seed("530", { node: { id: "530", title: "hitl", autonomy: "approve", checkpointId: "cp-530" }, parent: "495" });

  // Arm A — the ratification is live and sufficient.
  const ratified = seeded();
  await run(["graph", "close", "530", "--propose", "--body", "the resolution", "--repo", REPO], ratified);
  ratified.reactions.set("c1", [{ id: "r1", content: "+1", author: "jcfischer" }]);
  await run(["graph", "close", "530", "--proposal-comment", "c1", "--repo", REPO], ratified);

  expect(ratified.closed[0].receipt.attestationFacts?.ratification?.id).toBe("r1");
  expect(ratified.closed[0].receipt.attestation).toBe("verified");

  // Arm B — same proposal, same 👍, then amended. The 👍 stays on c1, live and
  // unretracted; the close against the amended comment must not reach it.
  const amended = seeded();
  await run(["graph", "close", "530", "--propose", "--body", "the resolution", "--repo", REPO], amended);
  amended.reactions.set("c1", [{ id: "r1", content: "+1", author: "jcfischer" }]);
  await run(["graph", "close", "530", "--propose", "--body", "the AMENDED resolution", "--repo", REPO], amended);
  await run(["graph", "close", "530", "--proposal-comment", "c2", "--repo", REPO], amended);

  const receipt = amended.closed[0].receipt;
  expect(amended.reactions.get("c1")).toHaveLength(1); // still there — not consumed, not retracted
  expect(receipt.attestationFacts?.proposal?.commentId).toBe("c2");
  expect(receipt.attestationFacts?.ratification).toBeUndefined();
  expect(receipt.evidence.some((entry) => entry.kind === "approved")).toBe(false);
  expect(receipt.attestation).toBe("unverified");
  expect(receipt.attestationFacts?.reasons?.join(" ")).toContain("no ratification found");
});

test("without a 👎, a HITL node closes on the session's say-so", async () => {
  const store = new FakeStore()
    .seed("495", { node: autoNode("495"), author: "jcfischer" })
    .seed("530", { node: { id: "530", title: "hitl", autonomy: "approve", checkpointId: "cp-530" }, parent: "495" });

  await run(["graph", "close", "530", "--propose", "--body", "x", "--repo", REPO], store);
  // No reactions at all — the #499 case, which used to be unclosable.
  await run(["graph", "close", "530", "--proposal-comment", "c1", "--repo", REPO], store);

  expect(store.closed).toHaveLength(1);
  // The receipt still records what it always did; the label is unchanged.
  expect(store.closed[0].receipt.attestation).toBe("unverified");
});

test("only 👍 ratifies — every other reaction is inert", () => {
  // §3.2 states this as an absolute ("matched on `+1`, so no other emoji
  // ratifies"), and until now nothing exercised it: every test seeded `+1`.
  // A spec absolute with no probe behind it is the claim this repo keeps
  // learning not to make.
  const enthusiasm: Reaction[] = [
    { id: "r1", content: "heart", author: "jcfischer" },
    { id: "r2", content: "hooray", author: "jcfischer" },
    { id: "r3", content: "rocket", author: "jcfischer" },
    { id: "r4", content: "eyes", author: "jcfischer" },
  ];
  expect(selectRatification(enthusiasm, "ivy-agent", "jcfischer")).toBeUndefined();

  // And the companion half of the same sentence: whose 👍 it is decides
  // `attestation`, not admissibility — a non-proposer stranger still ratifies.
  expect(selectRatification([{ id: "r5", content: "+1", author: "a-stranger" }], "ivy-agent", "jcfischer")).toEqual({
    kind: "reaction",
    id: "r5",
    author: "a-stranger",
  });
});

test("selectRatification prefers the root author and ignores the proposer's own reaction", () => {
  const reactions: Reaction[] = [
    { id: "r1", content: "+1", author: "ivy-agent" },
    { id: "r2", content: "+1", author: "mellanon" },
    { id: "r3", content: "+1", author: "jcfischer" },
  ];

  expect(selectRatification(reactions, "ivy-agent", "jcfischer")?.author).toBe("jcfischer");
  expect(selectRatification(reactions, "ivy-agent", undefined)?.author).toBe("jcfischer");
  expect(selectRatification([{ id: "r1", content: "+1", author: "ivy-agent" }], "ivy-agent", "jcfischer")).toBeUndefined();
});

test("--dry-run previews the verdict and the receipt without writing either", async () => {
  const store = autoGraph();
  const output = await run(["graph", "close", "520", "--dry-run", "--repo", REPO, ...RESOLUTION], store);

  expect(store.closed).toHaveLength(0);
  expect(store.comments.size).toBe(0);
  expect(output).toContain("nothing written");
  expect(output).toContain("would be ACCEPTED");
  expect(output).toContain("## Close receipt");
});

test("--dry-run names the refusal instead of throwing it away", async () => {
  const store = autoGraph();
  const output = await run(["graph", "close", "520", "--dry-run", "--repo", REPO], store, {
    runProbes: async (probes) =>
      probes.map<ProbeResult>((probe) => ({
        probe,
        state: "probed",
        outcome: "fail",
        observed: "exit 1",
        at: AT.toISOString(),
      })),
  });

  expect(output).toContain("would be REFUSED");
  expect(store.closed).toHaveLength(0);
});

// --- the probe registry gate (DD-16 Amendment A, #526) ----------------------

/**
 * Wires the real runner behind the CLI so the registry actually gates something,
 * and so the directory the CLI resolved is the one probes are dispatched to.
 *
 * `spawned` collects each spawn's cwd for the tests that assert on *where* a
 * probe ran rather than on what the gate said.
 */
function realRunner(
  registry: ProbeRegistry,
  overrides: Partial<GraphCliDeps> = {},
  spawned?: string[],
): Partial<GraphCliDeps> {
  return {
    loadProbeRegistry: async () => registry,
    // Takes the cwd the CLI resolved rather than naming one of its own: the
    // thing under test in #580 is that one stated value reaches the runner.
    runProbes: async (probes, supplied, cwd, options) =>
      await runProbes(probes, {
        cwd,
        registry: supplied,
        ...options,
        deps: {
          runCommand: async (request) => {
            spawned?.push(request.cwd ?? "<inherited>");
            return { exitCode: 0, stdout: "640 pass", stderr: "", timedOut: false };
          },
          now: () => AT,
        },
      }),
    ...overrides,
  };
}

test("close refuses an undeclared command probe and hands back the entry to add", async () => {
  const store = autoGraph();
  const message = await failure(
    ["graph", "close", "520", "--repo", REPO, ...RESOLUTION],
    store,
    realRunner({ status: "loaded", repo: REPO, path: REGISTRY_PATH, commands: [], urlHosts: [] }),
  );

  expect(store.closed).toHaveLength(0);
  expect(message).toContain("not authorised on this machine");
  expect(message).toContain(PROBE_RUN);
  expect(message).toContain(`{"run": "bun test", "cwd": "/repo"}`);
  expect(message).toContain(REGISTRY_PATH);
});

test("close on a machine with no registry refuses rather than running tracker content", async () => {
  const store = autoGraph();
  const message = await failure(
    ["graph", "close", "520", "--repo", REPO, ...RESOLUTION],
    store,
    realRunner({ status: "absent", repo: REPO, path: REGISTRY_PATH }),
  );

  expect(store.closed).toHaveLength(0);
  expect(message).toContain("no registry exists at");
});

test("a declared command probe closes exactly as before — the gate is not a new hurdle", async () => {
  const store = autoGraph();
  const output = await run(["graph", "close", "520", "--repo", REPO, ...RESOLUTION], store, realRunner(DECLARED));

  expect(store.closed).toHaveLength(1);
  expect(output).toContain("Closed node 520");
});

test("--dry-run still renders the receipt when the registry refused a probe", async () => {
  const store = autoGraph();
  const output = await run(
    ["graph", "close", "520", "--dry-run", "--repo", REPO],
    store,
    realRunner({ status: "absent", repo: REPO, path: REGISTRY_PATH }),
  );

  expect(store.closed).toHaveLength(0);
  expect(output).toContain("would be REFUSED");
  expect(output).toContain("1 of 1 probe(s) refused");
  expect(output).toContain("## Close receipt");
});

// --- a dry run lists command probes rather than running them (#1103) --------

test("--dry-run lists a declared command probe without running it, and never reports it passed", async () => {
  const store = autoGraph();
  const spawned: string[] = [];
  const output = await run(
    ["graph", "close", "520", "--dry-run", "--repo", REPO, ...RESOLUTION],
    store,
    realRunner(DECLARED, {}, spawned),
  );

  expect(spawned).toEqual([]);
  expect(store.closed).toHaveLength(0);
  expect(output).toContain("close would be ACCEPTED pending 1 command probe(s)");
  expect(output).toContain("would run: `bun test` in /repo, bound 600s");
  expect(output).toContain("`command:bun test||600|0` — specified, not run");
  expect(output).not.toContain("**pass**");
  expect(output).not.toContain("ran and passed");
});

test("--dry-run --run-probes runs the command probes, as a close would", async () => {
  const store = autoGraph();
  const spawned: string[] = [];
  const output = await run(
    ["graph", "close", "520", "--dry-run", "--run-probes", "--repo", REPO, ...RESOLUTION],
    store,
    realRunner(DECLARED, {}, spawned),
  );

  expect(spawned).toEqual(["/repo"]);
  expect(store.closed).toHaveLength(0);
  expect(output).toContain("close would be ACCEPTED");
  expect(output).not.toContain("pending");
  expect(output).not.toContain("would run:");
  expect(output).toContain("**pass**");
});

test("--dry-run still refuses an undeclared command probe without running it", async () => {
  const store = autoGraph();
  const spawned: string[] = [];
  const output = await run(
    ["graph", "close", "520", "--dry-run", "--repo", REPO, ...RESOLUTION],
    store,
    realRunner({ status: "loaded", repo: REPO, path: REGISTRY_PATH, commands: [], urlHosts: [] }, {}, spawned),
  );

  expect(spawned).toEqual([]);
  expect(output).toContain("close would be REFUSED");
  expect(output).toContain("1 of 1 probe(s) refused");
  expect(output).not.toContain("would run:");
});

test("--dry-run still reports a refusal it can reach without running the command probes", async () => {
  const store = autoGraph();
  const spawned: string[] = [];
  const output = await run(["graph", "close", "520", "--dry-run", "--repo", REPO], store, realRunner(DECLARED, {}, spawned));

  expect(spawned).toEqual([]);
  expect(output).toContain("close would be REFUSED");
  expect(output).toContain("without a resolution");
  expect(output).toContain("would run: `bun test`");
});

test("--run-probes without --dry-run is refused rather than ignored", () => {
  expect(() => parseGraphArgs(["graph", "close", "520", "--run-probes", ...RESOLUTION])).toThrow(/--run-probes needs --dry-run/u);
});

// --- the probe tree is stated, not inherited (#579, #580) -------------------

/** A registry that authorises the one probe in the tree the CLI states it will use. */
function declaredIn(dir: string): ProbeRegistry {
  return { status: "loaded", repo: REPO, path: REGISTRY_PATH, commands: [{ run: PROBE_RUN, cwd: dir }], urlHosts: [] };
}

test("probes run in the stated directory, not the process's — and the receipt names it", async () => {
  // The test #579 needed and did not have. Asserting "probes run in the session
  // cwd" passes on the broken code too, because on the developer's machine the
  // two were the same directory; the only falsifiable version makes them differ.
  const stated = "/work/tree-under-review";
  expect(stated).not.toBe(process.cwd());

  const spawned: string[] = [];
  const store = autoGraph();
  const output = await run(
    ["graph", "close", "520", "--repo", REPO, ...RESOLUTION],
    store,
    realRunner(
      declaredIn(stated),
      { probeCwd: () => stated, describeProbeTree: async (dir) => ({ dir, head: "f00dcafe", dirty: false }) },
      spawned,
    ),
  );

  expect(output).toContain("Closed node 520");
  // Where it actually ran …
  expect(spawned).toEqual([stated]);
  // … and what the receipt says about it — the two agreeing is the whole fix.
  const receipt = store.closed[0].receipt;
  expect(receipt.probeTrees).toEqual([{ dir: stated, head: "f00dcafe", dirty: false }]);
  expect(receipt.evidence.some((entry) => entry.kind === "probed" && entry.pointer?.includes(stated))).toBe(true);
});

test("the registry match follows the stated tree, so a declaration for another checkout does not authorise", async () => {
  // #579's second half: the install tree was declared, so the gate was satisfied
  // by a directory the caller never chose. Authorisation has to track the value
  // the runner is handed, not whatever tree happens to hold a declaration.
  const store = autoGraph();
  const message = await failure(
    ["graph", "close", "520", "--repo", REPO, ...RESOLUTION],
    store,
    realRunner(declaredIn("/install/tree"), { probeCwd: () => "/work/tree-under-review" }),
  );

  expect(store.closed).toHaveLength(0);
  expect(message).toContain("not authorised on this machine");
  expect(message).toContain(`{"run": "bun test", "cwd": "/work/tree-under-review"}`);
});

test("every tree the probes ran in is described, and each line says which one", async () => {
  // Sage on #584: a `command` probe may carry its own absolute `cwd`, so one
  // recorded tree would speak for a probe that never touched it — #579's
  // mislabel one level down. Every directory the probes resolve to is described.
  const elsewhere = "/some/other/checkout";
  const store = new FakeStore()
    .seed("495", { node: autoNode("495"), author: "jcfischer" })
    .seed("520", {
      node: autoNode("520", { probes: [PROBE, { ...PROBE, cwd: elsewhere }] }),
      parent: "495",
      author: "ivy-agent",
    });

  await run(
    ["graph", "close", "520", "--repo", REPO, ...RESOLUTION],
    store,
    realRunner({
      status: "loaded",
      repo: REPO,
      path: REGISTRY_PATH,
      commands: [
        { run: PROBE_RUN, cwd: "/repo" },
        { run: PROBE_RUN, cwd: elsewhere },
      ],
      urlHosts: [],
    }),
  );

  const receipt = store.closed[0].receipt;
  expect(receipt.probeResults.map((result) => (result.state === "probed" ? result.cwd : undefined))).toEqual([
    "/repo",
    elsewhere,
  ]);
  expect(receipt.probeTrees?.map((tree) => tree.dir)).toEqual(["/repo", elsewhere]);
  const probed = receipt.evidence.find((entry) => entry.kind === "probed");
  expect(probed?.summary).toContain("across 2 trees");
  // Both trees in the pointer: one standing in for the other is the whole bug.
  expect(probed?.pointer).toContain("/repo");
  expect(probed?.pointer).toContain(elsewhere);
  const rendered = renderCloseReceipt(receipt);
  expect(rendered).toContain("Ran across 2 trees:");
  expect(rendered).toContain(`[in ${elsewhere}]`);
  expect(rendered).toContain(`[in /repo]`);
});

test("a base tree no probe ran in is never described, let alone used as the anchor", async () => {
  // Sage on #584 round 3: with every probe naming an absolute `cwd`, describing
  // the base would anchor the close on a HEAD nothing was tested against — and
  // would paper over that tree's own missing HEAD.
  const only = "/some/other/checkout";
  const store = new FakeStore()
    .seed("495", { node: autoNode("495"), author: "jcfischer" })
    .seed("520", { node: autoNode("520", { probes: [{ ...PROBE, cwd: only }] }), parent: "495", author: "ivy-agent" });

  const described: string[] = [];
  await run(
    ["graph", "close", "520", "--repo", REPO, ...RESOLUTION],
    store,
    realRunner(declaredIn(only), {
      describeProbeTree: async (dir) => {
        described.push(dir);
        return { dir, head: "f00dcafe", dirty: false };
      },
    }),
  );

  expect(described).toEqual([only]);
  expect(store.closed[0].receipt.probeTrees?.map((tree) => tree.dir)).toEqual([only]);
  expect(store.closed[0].receipt.evidence.find((entry) => entry.kind === "probed")?.pointer).toContain(only);
});

test("a probe tree outside the stated tree is never read, let alone described (#582)", async () => {
  // The pre-flight spawns `git status` in a directory a **node body** names, and
  // it runs before any gate has refused anything. An escaping `repo` would get
  // that tree read and its HEAD published on the way to being refused, which is
  // the disclosure containment exists to remove — so the uncontained directory
  // is dropped before the read, not after it.
  const store = new FakeStore()
    .seed("495", { node: autoNode("495"), author: "jcfischer" })
    .seed("520", {
      node: autoNode("520", { probes: [{ type: "git-ref-exists", ref: "HEAD", repo: "/elsewhere" }] }),
      parent: "495",
      author: "ivy-agent",
    });

  const described: string[] = [];
  const message = await failure(
    ["graph", "close", "520", "--repo", REPO, ...RESOLUTION],
    store,
    realRunner(DECLARED, {
      describeProbeTree: async (dir) => {
        described.push(dir);
        return { dir, head: "f00dcafe", dirty: false };
      },
    }),
  );

  expect(described).toEqual([]);
  expect(store.closed).toHaveLength(0);
  // Surfaced with its reason, not swallowed into assertClosable's generic "ran
  // and failed" — the message names the path and the tree, and the fix is the
  // node, never the registry.
  expect(message).toContain("outside the probe tree");
  expect(message).toContain("/elsewhere");
  expect(message).toContain("Make the path tree-relative on the node");
  expect(message).not.toContain("The registry is yours to edit");
});

test("one probe tree without a HEAD unanchors the whole set", async () => {
  // `2/2 passed` beside a pointer that can only account for one of the trees is
  // the overstatement this change exists to remove, so it withholds instead.
  const other = "/some/other/checkout";
  const store = new FakeStore()
    .seed("495", { node: autoNode("495"), author: "jcfischer" })
    .seed("520", {
      node: autoNode("520", { probes: [PROBE, { ...PROBE, cwd: other }] }),
      parent: "495",
      author: "ivy-agent",
    });

  const message = await failure(["graph", "close", "520", "--repo", REPO, ...RESOLUTION], store, {
    describeProbeTree: async (dir) => (dir === other ? { dir } : { dir, head: "abc1234", dirty: false }),
  });

  expect(store.closed).toHaveLength(0);
  expect(message).toContain("needs at least one");
});

test("the probe tree is read before the probes run, not after they have written to it", async () => {
  // A probe is free to dirty the tree it tests — `bun test` leaving a fixture
  // behind would otherwise make the receipt report dirt the probes caused
  // rather than the state they ran against.
  const order: string[] = [];
  const store = autoGraph();
  await run(["graph", "close", "520", "--repo", REPO, ...RESOLUTION], store, {
    describeProbeTree: async (dir) => {
      order.push("describe");
      return { dir, head: "abc1234", dirty: false };
    },
    runProbes: async (probes) => {
      order.push("probes");
      return probes.map<ProbeResult>((probe) => ({
        probe,
        state: "probed",
        outcome: "pass",
        observed: "exit 0",
        at: AT.toISOString(),
        cwd: "/repo",
      }));
    },
  });

  expect(order).toEqual(["describe", "probes"]);
});

test("a url-only close records no tree, and anchors on the targets it actually checked", async () => {
  // Sage on #584 round 2: a `url` probe runs against a host. Rendering "Ran in
  // HEAD … " over it would name a checkout the close never read — the same
  // mislabel, pointing the other way.
  const target = "https://status.example.test/health";
  const store = new FakeStore()
    .seed("495", { node: autoNode("495"), author: "jcfischer" })
    .seed("520", {
      node: autoNode("520", { probes: [{ type: "url", target, expectStatus: 200 }] }),
      parent: "495",
      author: "ivy-agent",
    });

  let described = 0;
  await run(["graph", "close", "520", "--repo", REPO, ...RESOLUTION], store, {
    describeProbeTree: async (dir) => {
      described += 1;
      return { dir, head: "abc1234", dirty: false };
    },
  });

  const receipt = store.closed[0].receipt;
  expect(described).toBe(0);
  expect(receipt.probeTrees).toBeUndefined();
  expect(receipt.evidence.find((entry) => entry.kind === "probed")?.pointer).toBe(`targets: ${target}`);
  expect(renderCloseReceipt(receipt)).not.toContain("Ran in");
});

test("a mixed close anchors on both halves — trees and targets", async () => {
  // Sage on #584 round 7: naming only the trees would put `n/n passed` beside a
  // pointer that silently drops the host checks, which is the same partial
  // accounting the all-or-nothing tree rule refuses.
  const target = "https://status.example.test/health";
  const store = new FakeStore()
    .seed("495", { node: autoNode("495"), author: "jcfischer" })
    .seed("520", {
      node: autoNode("520", { probes: [PROBE, { type: "url", target, expectStatus: 200 }] }),
      parent: "495",
      author: "ivy-agent",
    });

  await run(["graph", "close", "520", "--repo", REPO, ...RESOLUTION], store);

  const pointer = store.closed[0].receipt.evidence.find((entry) => entry.kind === "probed")?.pointer;
  expect(pointer).toContain("HEAD abc1234 in /repo");
  expect(pointer).toContain(`targets: ${target}`);
});

test("pre-flight tree reads are bounded, however many directories the tracker names", async () => {
  // The directory list is tracker content. Unbounded, a node body declaring a
  // hundred probes with a hundred `cwd`s fans out a hundred git processes on the
  // closing machine before the registry has refused any of them.
  const dirs = Array.from({ length: 12 }, (_unused, index) => `/tree-${index}`);
  const store = new FakeStore()
    .seed("495", { node: autoNode("495"), author: "jcfischer" })
    .seed("520", {
      node: autoNode("520", { probes: dirs.map((dir) => ({ ...PROBE, cwd: dir })) }),
      parent: "495",
      author: "ivy-agent",
    });

  let inFlight = 0;
  let peak = 0;
  await run(["graph", "close", "520", "--repo", REPO, ...RESOLUTION], store, {
    describeProbeTree: async (dir) => {
      inFlight += 1;
      peak = Math.max(peak, inFlight);
      await Promise.resolve();
      inFlight -= 1;
      return { dir, head: "abc1234", dirty: false };
    },
  });

  expect(store.closed[0].receipt.probeTrees?.map((tree) => tree.dir)).toEqual(dirs);
  expect(peak).toBeLessThanOrEqual(4);
});

test("a relative probe directory is resolved before it is recorded or compared", async () => {
  // The runner resolves its cwd; if the receipt kept the relative spelling, every
  // "did this run outside the tree?" comparison is between two spellings of the
  // same directory and every probe reads as elsewhere.
  const store = autoGraph();
  await run(
    ["graph", "close", "520", "--repo", REPO, ...RESOLUTION],
    store,
    realRunner(declaredIn(process.cwd()), {
      probeCwd: () => ".",
      describeProbeTree: async (dir) => ({ dir, head: "abc1234", dirty: false }),
    }),
  );

  const receipt = store.closed[0].receipt;
  expect(receipt.probeTrees?.[0]?.dir).toBe(process.cwd());
  expect(renderCloseReceipt(receipt)).not.toContain("[in ");
});

test("a dirty probe tree is recorded, never refused (#579)", async () => {
  const store = autoGraph();
  const output = await run(["graph", "close", "520", "--repo", REPO, ...RESOLUTION], store, {
    describeProbeTree: async (dir) => ({ dir, head: "abc1234", dirty: true }),
  });

  expect(output).toContain("Closed node 520");
  expect(store.closed[0].receipt.probeTrees?.[0]?.dirty).toBe(true);
  const pointer = store.closed[0].receipt.evidence.find((entry) => entry.kind === "probed")?.pointer;
  expect(pointer).toBe("HEAD abc1234 in /repo (dirty)");
});

test("a tree with no readable HEAD anchors nothing, so an auto close still refuses", async () => {
  // Unchanged from before #580 — moving where the sha is read must not widen
  // what closes an `auto` node.
  const store = autoGraph();
  const message = await failure(["graph", "close", "520", "--repo", REPO, ...RESOLUTION], store, {
    describeProbeTree: async (dir) => ({ dir }),
  });

  expect(store.closed).toHaveLength(0);
  expect(message).toContain("needs at least one");
});

test("the rendered receipt names the probe tree next to the probe results", async () => {
  const store = autoGraph();
  const output = await run(["graph", "close", "520", "--dry-run", "--repo", REPO], store, {
    describeProbeTree: async (dir) => ({ dir, head: "abc1234", dirty: true }),
  });

  expect(output).toContain("### Probes");
  expect(output).toContain("Ran in HEAD abc1234 in /repo (dirty).");
});

test("the pre-flight status call refuses the target repo's choice of program", () => {
  // The directory comes from a node body, and this read happens before the
  // registry has refused anything — so `core.fsmonitor`, a program path in the
  // target repo's own config, would be tracker content reaching execution on a
  // probe the gate was about to reject.
  const argv = probeTreeStatusArgv("/some/other/checkout");

  expect(argv).toEqual([
    "git",
    "-c",
    "core.fsmonitor=false",
    "-c",
    "core.pager=cat",
    "-C",
    "/some/other/checkout",
    "status",
    "--porcelain=v2",
    "--branch",
  ]);
});

test("a published tree path drops the home prefix but keeps what distinguishes checkouts", () => {
  const home = "/Users/someone";
  const tree = { dir: `${home}/work/soma/.worktrees/x`, head: "abc1234", dirty: false };

  expect(describeProbeTree(tree, home)).toBe("HEAD abc1234 in ~/work/soma/.worktrees/x (clean)");
  // Outside home, and home itself: unchanged, and not mangled.
  expect(describeProbeTree({ ...tree, dir: "/srv/build" }, home)).toContain("in /srv/build ");
  expect(describeProbeTree({ ...tree, dir: home }, home)).toContain("in ~ ");
  // A prefix that is not a path boundary is not a home match.
  expect(describeProbeTree({ ...tree, dir: "/Users/someone-else/x" }, home)).toContain("in /Users/someone-else/x ");
  // The runner has a win32 branch, so a backslash-separated directory can reach
  // here — and a `/`-only boundary check would publish the full path on exactly
  // the platform this is protecting.
  expect(describeProbeTree({ ...tree, dir: String.raw`C:\Users\someone\work\x` }, String.raw`C:\Users\someone`)).toContain(
    String.raw`in ~\work\x `,
  );
});

test("parseProbeTreeStatus reads HEAD and dirt out of one git call", () => {
  const clean = parseProbeTreeStatus("/repo", "# branch.oid abc1234\n# branch.head main\n");
  expect(clean).toEqual({ dir: "/repo", head: "abc1234", dirty: false });

  const dirty = parseProbeTreeStatus(
    "/repo",
    "# branch.oid abc1234\n# branch.head main\n1 .M N... 100644 100644 100644 aaa bbb src/x.ts\n? scratch.md\n",
  );
  expect(dirty).toEqual({ dir: "/repo", head: "abc1234", dirty: true });

  // A repo with no commit yet has no HEAD to name — and no sha to invent.
  expect(parseProbeTreeStatus("/repo", "# branch.oid (initial)\n# branch.head main\n")).toEqual({
    dir: "/repo",
    dirty: false,
  });
});

test("--evidence cannot supply the kind that closes the node", async () => {
  // The hole this closes: assertClosable counts any admissible-kind entry with a
  // pointer and cannot tell derived from hand-written, so without a boundary
  // check a caller closes an approve-class node with no proposal and no human.
  const hitl = new FakeStore()
    .seed("495", { node: autoNode("495"), author: "jcfischer" })
    .seed("520", {
      node: { id: "520", title: "hitl", autonomy: "approve", checkpointId: "cp-520" },
      parent: "495",
      author: "ivy-agent",
    });

  const forged = await failure(
    ["graph", "close", "520", "--repo", REPO, ...RESOLUTION, "--evidence", '{"kind":"approved","summary":"looks fine","pointer":"trust me"}'],
    hitl,
  );
  expect(forged).toContain("--evidence cannot carry `approved`");
  expect(forged).toContain("ratified proposal comment");
  expect(hitl.closed).toHaveLength(0);

  // Same rule on the AFK side: `probed`/`tested` are what a passed probe earns.
  const afk = autoGraph();
  const selfReport = await failure(
    ["graph", "close", "520", "--repo", REPO, ...RESOLUTION, "--evidence", '{"kind":"tested","summary":"ran it myself","pointer":"HEAD"}'],
    afk,
  );
  expect(selfReport).toContain("--evidence cannot carry");
  expect(afk.closed).toHaveLength(0);

  // Informational kinds still pass through.
  const informed = autoGraph();
  await run(
    ["graph", "close", "520", "--repo", REPO, ...RESOLUTION, "--evidence", '{"kind":"judged","summary":"sage reviewed","pointer":"pr#1"}'],
    informed,
  );
  expect(informed.closed[0].receipt.evidence.some((entry) => entry.kind === "judged")).toBe(true);
});

test("close takes no flag that relocates the probe registry", async () => {
  // A caller-selectable registry path is the hole the soma-home placement closes:
  // point it at a file you just wrote and the exact-match authorises itself.
  const store = autoGraph();
  const message = await failure(["graph", "close", "520", "--repo", REPO, "--soma-home", "/tmp/mine"], store);

  expect(message).toContain("Unknown option: --soma-home");
  expect(store.closed).toHaveLength(0);
  expect(GRAPH_COMMAND_HELP.subcommands.close).not.toContain("--soma-home");
});

test("--propose refuses to publish a proposal on a node that cannot close", async () => {
  const store = new FakeStore()
    .seed("495", { node: autoNode("495"), author: "jcfischer" })
    .seed("520", {
      node: { id: "520", title: "no checkpoint", autonomy: "approve" },
      parent: "495",
      author: "ivy-agent",
    });

  const message = await failure(["graph", "close", "520", "--propose", "--body", "done", "--repo", REPO], store);

  expect(message).toContain("no attached checkpoint");
  expect(store.comments.size).toBe(0); // nothing published for a 👍 that could never be used
});

test("--propose refuses --dry-run rather than posting under a preview flag", () => {
  expect(() => parseGraphArgs(["graph", "close", "520", "--propose", "--body", "x", "--dry-run"])).toThrow(
    /cannot be combined with --dry-run/u,
  );
});

test("the gate is uniform — a HITL node is refused on the same terms as an auto one", async () => {
  const store = autoGraph().seed("520", {
    node: { id: "520", title: "hitl", autonomy: "approve", checkpointId: "cp-520", probes: [PROBE] },
    parent: "495",
    author: "ivy-agent",
  });

  const message = await failure(
    ["graph", "close", "520", "--repo", REPO, ...RESOLUTION],
    store,
    realRunner({ status: "absent", repo: REPO, path: REGISTRY_PATH }),
  );

  // Refused before the proposal path is even reached: the registry answers
  // whose code this is, which is not an autonomy question.
  expect(message).toContain("not authorised on this machine");
  expect(message).not.toContain("--propose");
  expect(store.closed).toHaveLength(0);
});

test("reading is not executing — node and frontier never consult the registry", async () => {
  const store = autoGraph();
  const explode = async (): Promise<never> => {
    throw new Error("the read path must not consult the probe registry — a node is data");
  };

  const node = await run(["graph", "node", "520", "--repo", REPO], store, { loadProbeRegistry: explode });
  expect(node).toContain("node: 520");
  expect(node).toContain(PROBE_RUN); // the undeclared probe still reads back verbatim

  const rooted = autoGraph().seed("495", { node: autoNode("495"), author: "jcfischer", children: ["520"] });
  const frontier = await run(["graph", "frontier", "495", "--repo", REPO], rooted, { loadProbeRegistry: explode });
  expect(frontier).toContain("- 520");
});

test("closing refuses before reading the node when the installed runtime is invalid", async () => {
  const store = autoGraph();
  const message = await failure(["graph", "close", "520", "--repo", REPO, ...RESOLUTION], store, {
    assertInstalledRuntime: async () => { throw new Error("installed runtime invalid"); },
  });
  expect(message).toContain("installed runtime invalid");
  expect(store.closed).toHaveLength(0);
});

test("a closed node is not closed twice", async () => {
  const store = closedNodeStore();
  const message = await failure(["graph", "close", "520", "--repo", REPO, ...RESOLUTION], store);
  expect(message).toContain("node 520 is already closed");
  // Conditional: a node closed properly through the verb hits this refusal too.
  expect(message).toContain("If the tracker closed it itself");
});

test("--dry-run refuses a closed node the way the write does, before a probe runs (#600)", async () => {
  // The live instance: the tracker closed the node on a merge, the dry run said
  // "close would be ACCEPTED", and the real close then refused.
  const store = closedNodeStore();
  const probed: string[] = [];
  const message = await failure(["graph", "close", "520", "--dry-run", "--repo", REPO, ...RESOLUTION], store, {
    runProbes: async (probes) => {
      probed.push("ran");
      return probes.map<ProbeResult>((probe) => ({ probe, state: "probed", outcome: "pass", observed: "exit 0", at: AT.toISOString() }));
    },
  });

  expect(message).toContain("already closed");
  expect(message).not.toContain("would be ACCEPTED");
  expect(probed).toEqual([]);
  expect(store.closed).toHaveLength(0);
  expect(store.comments.size).toBe(0);
});

test("--propose on a closed node refuses rather than publish a proposal nobody can act on (#600)", async () => {
  const store = closedNodeStore();

  expect(await failure(["graph", "close", "520", "--propose", "--body", "x", "--repo", REPO], store)).toContain("already closed");
  expect(store.comments.size).toBe(0);
});

// --- every close carries prose (#556) --------------------------------------

test("an auto close with no --resolution-file refuses, before a single probe runs", async () => {
  const store = autoGraph();
  const probed: string[] = [];
  const message = await failure(["graph", "close", "520", "--repo", REPO], store, {
    runProbes: async (probes) => {
      probed.push("ran");
      return probes.map<ProbeResult>((probe) => ({
        probe,
        state: "probed",
        outcome: "pass",
        observed: "exit 0",
        at: AT.toISOString(),
      }));
    },
  });

  expect(message).toContain("has no resolution");
  expect(message).toContain("--resolution-file");
  // Before the probes, deliberately: a missing paragraph must not cost a
  // 900-second `bun test` before the refusal arrives.
  expect(probed).toEqual([]);
  expect(store.closed).toHaveLength(0);
  expect(store.comments.size).toBe(0);
});

test("a bare HITL close needs prose too — it has no proposal body to stand in", async () => {
  // The hole #556 found: closing.md makes the bare close the normal
  // single-operator route, so exempting HITL wholesale would let a grilling node
  // — whose entire output IS a decision — close with no human-readable half.
  const store = new FakeStore()
    .seed("495", { node: autoNode("495"), author: "jcfischer" })
    .seed("530", { node: { id: "530", title: "hitl", autonomy: "approve", checkpointId: "cp-530" }, parent: "495" });

  expect(await failure(["graph", "close", "530", "--repo", REPO], store)).toContain("has no resolution");
  expect(store.closed).toHaveLength(0);
});

test("a close naming a ratified proposal needs no --resolution-file — that body is the resolution", async () => {
  const store = new FakeStore()
    .seed("495", { node: autoNode("495"), author: "jcfischer" })
    .seed("530", { node: { id: "530", title: "hitl", autonomy: "approve", checkpointId: "cp-530" }, parent: "495" });
  await run(["graph", "close", "530", "--propose", "--body", "the resolution", "--repo", REPO], store);
  store.reactions.set("c1", [{ id: "r1", content: "+1", author: "jcfischer" }]);

  const output = await run(["graph", "close", "530", "--proposal-comment", "c1", "--repo", REPO], store);

  expect(output).toContain("Closed node 530");
  expect(store.closed).toHaveLength(1);
});

test("the resolution rides the receipt — no comment of its own is posted", async () => {
  const store = autoGraph();
  await run(["graph", "close", "520", "--repo", REPO, ...RESOLUTION], store, {
    readTextFile: async () => "Containment holds: the resolved path must stay under the stated tree.",
  });

  // On the receipt, not beside it: the backend's `close` posts one comment from
  // exactly this value, so there is no ordering in which one half lands without
  // the other. (The rendered order is pinned in work-graph.test.ts.)
  expect(store.closed[0].receipt.resolution).toContain("Containment holds");
  expect(store.comments.size).toBe(0);
});

test("--dry-run renders the prose and writes nothing", async () => {
  const store = autoGraph();
  const output = await run(["graph", "close", "520", "--dry-run", "--repo", REPO, ...RESOLUTION], store, {
    readTextFile: async () => "Why this closed.",
  });

  expect(output).toContain("would be ACCEPTED");
  expect(output).toContain("## Resolution");
  expect(output).toContain("Why this closed.");
  expect(store.closed).toHaveLength(0);
  expect(store.comments.size).toBe(0);
});

test("an empty resolution file refuses — a blank paragraph satisfies nothing", async () => {
  const store = autoGraph();
  const message = await failure(["graph", "close", "520", "--repo", REPO, ...RESOLUTION], store, {
    readTextFile: async () => "   \n\n  ",
  });

  expect(message).toContain("is empty");
  expect(store.closed).toHaveLength(0);
});

// --- the receipt has to fit in a tracker comment (#527/#592) ---------------

test("a node whose worst-case receipt cannot fit refuses before any probe runs", async () => {
  // GitHub caps a comment at 65,536 characters and the receipt POST happens
  // AFTER every probe — so without this the wall sits at the far end of the
  // expensive part. 60 probes at their failing-case size overruns the budget.
  const many = Array.from({ length: 60 }, (_, i) => ({
    type: "command" as const,
    run: `check-${i}`,
    timeoutSec: 60,
    expectExit: 0,
  }));
  const store = new FakeStore()
    .seed("495", { node: autoNode("495"), author: "jcfischer" })
    .seed("520", { node: autoNode("520", { probes: many }), parent: "495", author: "ivy-agent" });

  const probed: string[] = [];
  const message = await failure(["graph", "close", "520", "--repo", REPO, ...RESOLUTION], store, {
    runProbes: async () => {
      probed.push("ran");
      return [];
    },
  });

  expect(message).toContain("too large for the tracker");
  expect(message).toContain("60 declared probe(s)");
  expect(probed).toEqual([]);
  expect(store.closed).toHaveLength(0);
});

test("a long resolution pushes an otherwise-fitting node over, and the refusal says so", async () => {
  // #588's prose rides the same comment as the receipt. Neither half is at fault
  // alone; they overrun together, so the estimate counts both.
  const store = autoGraph();
  const message = await failure(["graph", "close", "520", "--repo", REPO, ...RESOLUTION], store, {
    readTextFile: async () => "p".repeat(70_000),
  });

  expect(message).toContain("too large for the tracker");
  expect(message).toContain("70,000 characters of resolution prose");
  expect(store.closed).toHaveLength(0);
});

test("an ordinary close is nowhere near the budget", async () => {
  const store = autoGraph();
  const output = await run(["graph", "close", "520", "--repo", REPO, ...RESOLUTION], store);
  expect(output).toContain("Closed node 520");
});

test("an unreadable resolution file names the path, not an ENOENT stack", async () => {
  const store = autoGraph();
  const message = await failure(["graph", "close", "520", "--repo", REPO, ...RESOLUTION], store, {
    readTextFile: async () => {
      throw new Error("ENOENT: no such file or directory");
    },
  });

  expect(message).toContain("resolution.md");
  expect(message).toContain("could not be read");
  expect(store.closed).toHaveLength(0);
});

test("--propose with --resolution-file refuses rather than posting the prose twice", () => {
  expect(() =>
    parseGraphArgs(["graph", "close", "520", "--propose", "--body", "x", ...RESOLUTION]),
  ).toThrow(/the proposal body is the resolution/u);
});

// --- node prints its body; audit and decisions read the graph (#495 review) --

test("soma graph node prints the body — reading a node must not require the tracker's own CLI", async () => {
  class BodyStore extends FakeStore {
    override async readNode(ref: NodeRef): Promise<NodeState> {
      const state = await super.readNode(ref);
      return { ...state, body: "## The question\n\nDoes the verb show this?" };
    }
  }
  const store = new BodyStore().seed("495", { node: autoNode("495") });

  const output = await run(["graph", "node", "495", "--repo", REPO], store);

  expect(output).toContain("## The question");
  expect(output).toContain("Does the verb show this?");
});

test("audit flags a closed node with no receipt — the tracker closed it, the gate never ran", async () => {
  const store = new FakeStore()
    .seed("495", { node: autoNode("495"), children: ["520", "521", "522"] })
    .seed("520", { node: autoNode("520"), status: "closed", parent: "495" })
    .seed("521", { node: autoNode("521"), status: "closed", parent: "495" })
    .seed("522", {
      node: { id: "522", title: "no gate", autonomy: "approve" },
      typed: false,
      parent: "495",
      assignees: ["ivy-agent"],
    });
  // 520 closed properly — its receipt comment is on the node. 521 was
  // auto-closed by the tracker: closed, no receipt anywhere.
  await store.postComment({ id: "520" }, validReceipt("cp-520"));

  const output = await run(["graph", "audit", "495", "--repo", REPO], store);

  expect(output).toContain("Closed without a close receipt");
  expect(output).toContain("521");
  expect(output).not.toMatch(/^- 520 /mu);
  expect(output).toContain("Open with no checkpoint");
  expect(output).toContain("522");
  expect(output).toContain("Open and claimed");
});

test("audit lists open nodes that declare a full-suite command probe, and spares closed and targeted ones (node #1106)", async () => {
  const command = (run: string) => ({ type: "command", run, cwd: "/canonical", timeoutSec: 1800, expectExit: 0 }) as const;
  const store = new FakeStore()
    .seed("495", { node: cleanNode("495"), children: ["520", "521", "522", "523"] })
    .seed("520", { node: autoNode("520", { probes: [command("bun run test")] }), parent: "495" })
    .seed("521", { node: autoNode("521", { probes: [command("bunx tsc --noEmit")] }), parent: "495" })
    .seed("522", { node: autoNode("522", { probes: [command("bun test")] }), status: "closed", parent: "495" })
    .seed("523", { node: autoNode("523", { probes: [command("bun run test test/graph/work-graph-probes.test.ts")] }), parent: "495" });
  await store.postComment({ id: "522" }, validReceipt("cp-522"));

  const output = await run(["graph", "audit", "495", "--repo", REPO], store);
  expect(output).toContain("Open with a full-suite command probe");
  expect(output).toMatch(/^- 520 /mu);
  expect(output).not.toMatch(/^- 521 /mu);
  expect(output).not.toMatch(/^- 522 /mu);
  expect(output).not.toMatch(/^- 523 /mu);
  expect(output).not.toContain("Clean");

  const json = JSON.parse(await run(["graph", "audit", "495", "--repo", REPO, "--json"], store)) as { openWithFullSuiteProbe: string[] };
  expect(json.openWithFullSuiteProbe).toEqual(["520"]);
});

test("audit lists a plain bun test probe under the bare bun test section only (node #1106)", async () => {
  const command = (run: string) => ({ type: "command", run, cwd: "/canonical", timeoutSec: 1800, expectExit: 0 }) as const;
  const store = new FakeStore()
    .seed("495", { node: cleanNode("495"), children: ["520", "521"] })
    .seed("520", { node: autoNode("520", { probes: [command("bun test")] }), parent: "495" })
    .seed("521", { node: autoNode("521", { probes: [command("bun test --bail"), command("bun run test")] }), parent: "495" });

  const json = JSON.parse(await run(["graph", "audit", "495", "--repo", REPO, "--json"], store)) as { openWithFullSuiteProbe: string[]; openWithBareBunTestProbe: string[] };
  expect(json.openWithBareBunTestProbe).toEqual(["520", "521"]);
  expect(json.openWithFullSuiteProbe).toEqual(["521"]);
});

test("audit reports open bare bun test probes in text and JSON, including the root", async () => {
  const store = new FakeStore()
    .seed("495", { node: autoNode("495"), children: ["520", "521", "522", "523"] })
    .seed("520", { node: autoNode("520", { probes: [{ ...PROBE, run: "bun test test/graph" }] }), parent: "495" })
    .seed("521", { node: autoNode("521"), status: "closed", parent: "495" })
    .seed("522", { node: autoNode("522", { probes: [{ ...PROBE, run: "bun run test test/graph" }] }), parent: "495" })
    .seed("523", { node: autoNode("523", { probes: [{ type: "artifact-exists", path: "bun test" }] }), parent: "495" });
  await store.postComment({ id: "521" }, validReceipt("cp-521"));
  const args = ["graph", "audit", "495", "--repo", REPO];

  const output = await run(args, store);
  expect(output).toContain("Open with bare bun test command probes");
  expect(output).toContain("bun run test <file>, never the full suite");
  expect(output).toContain("- 495 node 495");
  expect(output).toContain("- 520 node 520");
  expect(output).not.toMatch(/^- 52[123] /mu);
  expect(output).not.toContain("Clean:");
  expect(JSON.parse(await run([...args, "--json"], store)).openWithBareBunTestProbe).toEqual(["495", "520"]);
  expect(JSON.parse(await run([...args, "--scope", "build-brief-not-ready", "--json"], store))).not.toHaveProperty("openWithBareBunTestProbe");
  expect(store.calls).toEqual([]);
});

test.each([
  "CI=1 bun test", "cd pkg && bun test", "cd pkg;CI=1 bun test --bail", "printf x | bun test",
  "env CI=1 bun test", "time bun test", "exec bun test", "time env CI=1 bun test",
  "/usr/local/bin/bun test", '"bun" test', "'bun' test", "(bun test)", "( bun test )",
])(
  "audit reports open wrapped bare test command %j",
  async (runCommand) => {
    const store = new FakeStore()
      .seed("495", { node: cleanNode("495"), children: ["520", "521", "522"] })
      .seed("520", { node: autoNode("520", { probes: [{ ...PROBE, run: runCommand }] }), parent: "495" })
      .seed("521", { node: autoNode("521", { probes: [{ ...PROBE, run: runCommand }] }), status: "closed", parent: "495" })
      .seed("522", { node: autoNode("522", { probes: [{ ...PROBE, run: 'echo "x; bun test"' }] }), parent: "495" });
    await store.postComment({ id: "521" }, validReceipt("cp-521"));
    const args = ["graph", "audit", "495", "--repo", REPO];

    const output = await run(args, store);
    expect(output).toContain("bun run test <file>, never the full suite");
    expect(output).toContain("- 520 node 520");
    expect(output).not.toMatch(/^- (?:495|521|522) /mu);
    expect(JSON.parse(await run([...args, "--json"], store)).openWithBareBunTestProbe).toEqual(["520"]);
    expect(store.calls).toEqual([]);
  },
);

test("a clean subtree audits clean", async () => {
  const store = new FakeStore()
    .seed("495", { node: cleanNode("495"), children: ["520"] })
    .seed("520", { node: cleanNode("520"), status: "closed", parent: "495" });
  await store.postComment({ id: "520" }, validReceipt("cp-520"));

  const output = await run(["graph", "audit", "495", "--repo", REPO], store);

  expect(output).toContain("Clean");
});

// --- audit reports stale probe-registry entries (node #1107) -----------------

const GONE = "/gone/worktree";
const STALE_ENTRIES: ProbeRegistryEntries = {
  status: "loaded",
  path: REGISTRY_PATH,
  commands: [
    { repo: "github.com/the-metafactory/soma", run: "bun test", cwd: "/repo" },
    { repo: "github.com/the-metafactory/soma", run: "bun test", cwd: GONE },
    { repo: "github.com/the-metafactory/soma", run: "bunx tsc --noEmit", cwd: "/repo" },
    { repo: "github.com/the-metafactory/ranger", run: "bun test", cwd: GONE },
  ],
};

function staleAuditStore(): FakeStore {
  return new FakeStore()
    .seed("495", { node: autoNode("495", { probes: [] }), children: ["520", "521"] })
    .seed("520", { node: autoNode("520"), parent: "495" })
    .seed("521", { node: autoNode("521"), status: "closed", parent: "495" });
}

function staleAuditDeps(entries: ProbeRegistryEntries): Partial<GraphCliDeps> {
  return {
    listProbeRegistryEntries: async () => entries,
    directoryExists: (path) => path !== GONE,
  };
}

test("audit applies the test-file prefix rule and displays prefix declarations", async () => {
  const store = new FakeStore()
    .seed("495", { node: autoNode("495", { probes: [] }), children: ["520", "521", "522"] })
    .seed("520", { node: autoNode("520", { probes: [{ ...PROBE, run: "bun run test test/a.test.ts" }] }), parent: "495" })
    .seed("521", { node: autoNode("521", { probes: [{ ...PROBE, run: "bun run test test/a.test.ts;whoami" }] }), parent: "495" })
    .seed("522", { node: autoNode("522", { probes: [{ ...PROBE, run: "bun run test test/b.test.ts", cwd: GONE }] }), parent: "495" });
  const command = { repo: "github.com/the-metafactory/soma", prefix: "bun run test", cwd: "/repo", arg: "test-file" } satisfies DeclaredCommand & { repo: string };
  const entries: ProbeRegistryEntries = {
    status: "loaded", path: REGISTRY_PATH,
    commands: [command, { ...command, cwd: "/unused" }],
  };
  const args = ["graph", "audit", "495", "--repo", REPO, "--verbose"];
  const json = JSON.parse(await run([...args, "--json"], store, staleAuditDeps(entries)));
  expect(json.probeRegistry.inUse).toEqual([{ ...command, nodes: ["520"] }]);
  expect(json.probeRegistry.unusedByOpenNodes).toEqual([{ ...command, cwd: "/unused" }]);
  const text = await run(args, store, staleAuditDeps(entries));
  expect(text).toContain('"bun run test <test-file>" in /repo');
  expect(text).toContain('"bun run test <test-file>" in /unused');
});

test("audit lists a registry entry whose cwd is gone, across every repo, with repo, run and cwd", async () => {
  const store = staleAuditStore();
  await store.postComment({ id: "521" }, validReceipt("cp-521"));

  const output = await run(["graph", "audit", "495", "--repo", REPO], store, staleAuditDeps(STALE_ENTRIES));

  expect(output).toContain("cwd missing");
  expect(output).toContain(`- github.com/the-metafactory/soma: "bun test" in ${GONE}`);
  expect(output).toContain(`- github.com/the-metafactory/ranger: "bun test" in ${GONE}`);
  expect(output).not.toContain("Clean");
});

test("audit lists an audited-repo entry no open node matches by run and cwd, and not one an open node uses", async () => {
  const store = staleAuditStore();
  await store.postComment({ id: "521" }, validReceipt("cp-521"));

  const json = JSON.parse(await run(["graph", "audit", "495", "--repo", REPO, "--json"], store, staleAuditDeps(STALE_ENTRIES)));

  expect(json.probeRegistry.unusedByOpenNodes).toEqual([
    { repo: "github.com/the-metafactory/soma", run: "bun test", cwd: GONE },
    { repo: "github.com/the-metafactory/soma", run: "bunx tsc --noEmit", cwd: "/repo" },
  ]);
  expect(json.probeRegistry.cwdMissing).toHaveLength(2);
  expect(json.probeRegistry.inUse).toEqual([
    { repo: "github.com/the-metafactory/soma", run: "bun test", cwd: "/repo", nodes: ["520"] },
  ]);
});

test("a closed node's probe does not keep a registry entry in use", async () => {
  const store = new FakeStore()
    .seed("495", { node: autoNode("495", { probes: [] }), children: ["521"] })
    .seed("521", { node: autoNode("521"), status: "closed", parent: "495" });
  await store.postComment({ id: "521" }, validReceipt("cp-521"));

  const json = JSON.parse(await run(["graph", "audit", "495", "--repo", REPO, "--json"], store, staleAuditDeps(STALE_ENTRIES)));

  expect(json.probeRegistry.unusedByOpenNodes).toContainEqual({ repo: "github.com/the-metafactory/soma", run: "bun test", cwd: "/repo" });
  expect(json.probeRegistry.inUse).toEqual([]);
});

test("a probe cwd of its own is matched against the entry after resolution, like the close does", async () => {
  const store = new FakeStore()
    .seed("495", { node: autoNode("495", { probes: [] }), children: ["520"] })
    .seed("520", { node: autoNode("520", { probes: [{ ...PROBE, cwd: "sub" }] }), parent: "495" });
  const entries: ProbeRegistryEntries = {
    status: "loaded",
    path: REGISTRY_PATH,
    commands: [{ repo: "github.com/the-metafactory/soma", run: "bun test", cwd: "/repo/sub" }],
  };

  const json = JSON.parse(await run(["graph", "audit", "495", "--repo", REPO, "--json", "--verbose"], store, staleAuditDeps(entries)));

  expect(json.probeRegistry.unusedByOpenNodes).toEqual([]);
  expect(json.probeRegistry.inUse[0].nodes).toEqual(["520"]);
});

test("an entry used only by an open node under another map is not reported unused", async () => {
  const store = staleAuditStore();
  store.seed("700", { node: autoNode("700", { probes: [{ ...PROBE, run: "bunx tsc --noEmit" }] }) });
  await store.postComment({ id: "521" }, validReceipt("cp-521"));

  const json = JSON.parse(await run(["graph", "audit", "495", "--repo", REPO, "--json"], store, staleAuditDeps(STALE_ENTRIES)));

  expect(json.probeRegistry.unusedByOpenNodes).toEqual([
    { repo: "github.com/the-metafactory/soma", run: "bun test", cwd: GONE },
  ]);
  expect(json.probeRegistry.inUse).toContainEqual(
    { repo: "github.com/the-metafactory/soma", run: "bunx tsc --noEmit", cwd: "/repo", nodes: ["700"] },
  );
});

test("a store that cannot list open nodes still reports cwd missing but never claims non-use", async () => {
  const store = staleAuditStore();
  store.listOpenNodeProbes = undefined as never;
  await store.postComment({ id: "521" }, validReceipt("cp-521"));

  const json = JSON.parse(await run(["graph", "audit", "495", "--repo", REPO, "--json"], store, staleAuditDeps(STALE_ENTRIES)));
  const text = await run(["graph", "audit", "495", "--repo", REPO, "--verbose"], store, staleAuditDeps(STALE_ENTRIES));

  expect(json.probeRegistry.cwdMissing).toHaveLength(2);
  expect(json.probeRegistry.unusedByOpenNodes).toBeUndefined();
  expect(text).toContain("cwd missing");
  expect(text).toContain("were not checked");
  expect(text).not.toContain("unused by open nodes —");
});

test("audit --verbose names the open nodes using each entry in the text output", async () => {
  const store = staleAuditStore();
  await store.postComment({ id: "521" }, validReceipt("cp-521"));

  const plain = await run(["graph", "audit", "495", "--repo", REPO], store, staleAuditDeps(STALE_ENTRIES));
  const verbose = await run(["graph", "audit", "495", "--repo", REPO, "--verbose"], store, staleAuditDeps(STALE_ENTRIES));

  expect(plain).not.toContain("in use by open nodes");
  expect(verbose).toContain(`in use by open nodes:\n- github.com/the-metafactory/soma: "bun test" in /repo — nodes 520`);
});

test("audit output is unchanged when the registry has no stale entries", async () => {
  const store = new FakeStore()
    .seed("495", { node: cleanNode("495"), children: ["521"] })
    .seed("521", { node: autoNode("521"), status: "closed", parent: "495" });
  await store.postComment({ id: "521" }, validReceipt("cp-521"));
  const live: ProbeRegistryEntries = {
    status: "loaded",
    path: REGISTRY_PATH,
    commands: [{ repo: "github.com/the-metafactory/soma", run: "bunx tsc --noEmit", cwd: "/repo" }],
  };

  const withRegistry = await run(["graph", "audit", "495", "--repo", REPO], store, staleAuditDeps(live));
  const withoutRegistry = await run(["graph", "audit", "495", "--repo", REPO], store);
  const jsonWith = JSON.parse(await run(["graph", "audit", "495", "--repo", REPO, "--json"], store, staleAuditDeps(live)));

  expect(withRegistry).toBe(withoutRegistry);
  expect(withRegistry).toContain("Clean");
  expect(jsonWith.probeRegistry).toBeUndefined();
});

test("the scoped audit does not read the registry", async () => {
  const store = staleAuditStore();
  const output = await run(["graph", "audit", "495", "--repo", REPO, "--scope", "build-brief-not-ready"], store, {
    listProbeRegistryEntries: async () => { throw new Error("scope must not read the registry"); },
  });
  expect(output).toContain("No build-brief-not-ready findings.");
});

test("audit names an unusable registry document", async () => {
  const store = new FakeStore().seed("495", { node: autoNode("495") });
  const output = await run(["graph", "audit", "495", "--repo", REPO], store, {
    listProbeRegistryEntries: async () => ({ status: "invalid", path: REGISTRY_PATH, reason: "is not valid JSON" }),
  });
  expect(output).toContain(`Probe registry unusable`);
  expect(output).toContain(`${REGISTRY_PATH} is not valid JSON`);
});

test("audit never writes the registry file", async () => {
  const home = mkdtempSync(join(tmpdir(), "soma-audit-registry-"));
  try {
    const registryPath = probeRegistryPath({ homeDir: home });
    mkdirSync(dirname(registryPath), { recursive: true });
    const raw = JSON.stringify({
      version: 2,
      repos: { "github.com/the-metafactory/soma": { commands: [{ run: "bun test", cwd: join(home, "gone") }] } },
    }, null, 2);
    writeFileSync(registryPath, raw);
    const before = statSync(registryPath).mtimeMs;
    const store = staleAuditStore();
    await store.postComment({ id: "521" }, validReceipt("cp-521"));

    const output = await run(["graph", "audit", "495", "--repo", REPO], store, {
      listProbeRegistryEntries: async () => await listProbeRegistryEntries({ homeDir: home }),
      directoryExists: (path) => existsSync(path),
    });

    expect(output).toContain("cwd missing");
    expect(readFileSync(registryPath, "utf8")).toBe(raw);
    expect(statSync(registryPath).mtimeMs).toBe(before);
  } finally {
    rmSync(home, { recursive: true, force: true });
  }
});

test("audit build-brief scope reads no comments and omits findings it did not check", async () => {
  const store = new FakeStore()
    .seed("495", { node: autoNode("495", { kind: "build" }), body: "## Deliverable", children: ["520", "521", "522"] })
    .seed("520", { node: autoNode("520", { kind: "build" }), status: "closed", parent: "495" })
    .seed("521", { node: autoNode("521", { kind: "build" }), body: "[NEEDS CLARIFICATION]", parent: "495" })
    .seed("522", { node: { id: "522", title: "no gate", autonomy: "approve", kind: "task" }, parent: "495", assignees: ["ivy-agent"] });
  const args = ["graph", "audit", "495", "--repo", REPO];
  const full = JSON.parse(await run([...args, "--json"], store));
  let commentReads = 0;
  store.listComments = async () => { commentReads += 1; throw new Error("scope must not read comments"); };

  const scoped = JSON.parse(await run([...args, "--scope", "build-brief-not-ready", "--json"], store));
  expect(scoped).toEqual({
    repo: REPO, root: "495", nodes: 4,
    githubCalls: { rest: 0, graphql: 0 },
    buildBriefNotReady: [
      { id: "495", missing: ["## Acceptance criteria", "Live probe"] },
      { id: "521", missing: ["## Deliverable", "## Acceptance criteria", "[NEEDS CLARIFICATION]", "Live probe"] },
    ],
  });
  expect(scoped.buildBriefNotReady).toEqual(full.buildBriefNotReady);
  const text = await run([...args, "--scope", "build-brief-not-ready"], store);
  expect(text).toContain("build-brief-not-ready");
  expect(text).not.toContain("Closed without");
  expect(text).not.toContain("Open with no checkpoint");
  expect(text).not.toContain("Open and claimed");
  expect(commentReads).toBe(0);
});

test("full audits batch a 400-node map with bounded fan-out and read fresh receipts on repeat", async () => {
  const store = new FakeStore();
  const ids = Array.from({ length: 399 }, (_, index) => String(index + 2));
  store.seed("1", { node: cleanNode("1"), children: ids });
  for (const [index, id] of ids.entries()) {
    store.seed(id, { node: cleanNode(id), parent: "1", status: index < 340 ? "closed" : "open" });
    if (index < 340 && id !== "2") await store.postComment({ id }, validReceipt(`cp-${id}`));
  }
  const readComments = store.listComments.bind(store);
  const batches: number[] = [];
  let active = 0;
  let peak = 0;
  store.listComments = async () => { throw new Error("batch-capable audit must not read individual nodes"); };
  store.listCommentsBatch = async (refs) => {
    batches.push(refs.length);
    peak = Math.max(peak, ++active);
    await new Promise((resolve) => setTimeout(resolve, 1));
    active -= 1;
    return Promise.all(refs.map(readComments));
  };
  const args = ["graph", "audit", "1", "--repo", REPO, "--json"];
  const first = JSON.parse(await run(args, store));
  expect(first).toEqual({ repo: REPO, root: "1", nodes: 400, closedWithoutReceipt: ["2"], openWithoutCheckpoint: [], openWithFullSuiteProbe: [], openWithBareBunTestProbe: [], openClaimed: [], buildBriefNotReady: [], spawn: expect.any(Object), githubCalls: { rest: 0, graphql: 0 } });
  expect(batches).toEqual([100, 100, 100, 40]);
  expect(peak).toBeGreaterThan(1);
  expect(peak).toBeLessThanOrEqual(4);

  await store.postComment({ id: "2" }, validReceipt("cp-2"));
  expect(JSON.parse(await run(args, store)).closedWithoutReceipt).toEqual([]);
  expect(batches).toEqual([100, 100, 100, 40, 100, 100, 100, 40]);
});

test("audit rejects unknown scopes and scope is an audit-only option", () => {
  expect(() => parseGraphArgs(["graph", "audit", "1", "--scope", "typo"])).toThrow(/Unknown audit scope/u);
  expect(() => parseGraphArgs(["graph", "audit", "1", "--scope"])).toThrow();
  expect(() => parseGraphArgs(["graph", "node", "1", "--scope", "build-brief-not-ready"])).toThrow(/Unknown option/u);
});

test("a clean scoped audit does not claim receipt or checkpoint checks passed", async () => {
  const store = new FakeStore().seed("1", { node: { id: "1", title: "No gate", autonomy: "approve" }, status: "closed" });
  const args = ["graph", "audit", "1", "--repo", REPO, "--scope", "build-brief-not-ready"];
  expect(JSON.parse(await run([...args, "--json"], store))).toEqual({ repo: REPO, root: "1", nodes: 1, buildBriefNotReady: [], githubCalls: { rest: 0, graphql: 0 } });
  const text = await run(args, store);
  expect(text).toContain("other findings were not checked");
  expect(text).toContain("No build-brief-not-ready findings");
  expect(text).not.toContain("Clean:");
});

test("a full audit refuses a batch that omitted a node", async () => {
  const store = new FakeStore().seed("1", { node: autoNode("1"), status: "closed" });
  store.listCommentsBatch = async () => [];
  expect(await failure(["graph", "audit", "1", "--repo", REPO, "--json"], store)).toContain("comment batch omitted nodes");
});

test("audit checks the root itself — a standalone node is not 'Clean, 0 nodes' (#600)", async () => {
  // claw/crisis-simulator#61: no parent, no children, closed by a merge with no
  // receipt. The subtree walk returns descendants only, so it was never checked.
  const store = new FakeStore().seed("61", { node: autoNode("61"), status: "closed" });

  const output = await run(["graph", "audit", "61", "--repo", REPO], store);
  expect(output).toContain("1 node(s)");
  expect(output).toContain("Closed without a close receipt");
  expect(output).toMatch(/^- 61 /mu);
  expect(output).not.toContain("Clean");

  const json = JSON.parse(await run(["graph", "audit", "61", "--repo", REPO, "--json"], store)) as {
    nodes: number;
    closedWithoutReceipt: string[];
  };
  expect(json.nodes).toBe(1);
  expect(json.closedWithoutReceipt).toEqual(["61"]);
});

test("a charted map root is counted by audit and still audits clean (#600)", async () => {
  // `chart` refuses a root without --checkpoint, so counting the root adds one
  // node and no finding to an ordinary map.
  const store = new FakeStore()
    .seed("495", { node: cleanNode("495"), children: ["520"] })
    .seed("520", { node: cleanNode("520"), status: "closed", parent: "495" });
  await store.postComment({ id: "520" }, validReceipt("cp-520"));

  const output = await run(["graph", "audit", "495", "--repo", REPO], store);

  expect(output).toContain("2 node(s)");
  expect(output).toContain("Clean");
});

test("decisions derives the index from receipts — gist when recorded, honest fallbacks otherwise", async () => {
  const store = new FakeStore()
    .seed("495", { node: autoNode("495"), children: ["520", "521", "522"] })
    .seed("520", { node: autoNode("520", { title: "contain the probes" }), status: "closed", parent: "495" })
    .seed("521", { node: autoNode("521", { title: "prose on every close" }), status: "closed", parent: "495" })
    .seed("522", { node: autoNode("522", { title: "auto-closed by the tracker" }), status: "closed", parent: "495" });
  await store.postComment(
    { id: "520" },
    validReceipt("cp-520", "resolved paths must stay under the stated tree"),
  );
  await store.postComment({ id: "521" }, validReceipt("cp-521"));

  const output = await run(["graph", "decisions", "495", "--repo", REPO], store);

  expect(output).toContain("[contain the probes]");
  expect(output).toContain("resolved paths must stay under the stated tree");
  expect(output).toContain("no gist on the receipt");
  expect(output).toContain("closed without a receipt");
});

test("decisions --write splices between the markers and refuses without them", async () => {
  const withMarkers = new FakeStore()
    .seed("495", {
      node: autoNode("495"),
      children: ["520"],
      rawBody: `# Map\n\nprose above\n\n<!-- soma:decisions:begin -->\nstale hand-written list\n<!-- soma:decisions:end -->\n\nprose below`,
    })
    .seed("520", { node: autoNode("520", { title: "a decision" }), status: "closed", parent: "495" });
  await withMarkers.postComment({ id: "520" }, validReceipt("cp-520", "the decided thing"));

  await run(["graph", "decisions", "495", "--write", "--repo", REPO], withMarkers);
  const body = await withMarkers.readRawBody({ id: "495" });

  expect(body).toContain("the decided thing");
  expect(body).not.toContain("stale hand-written list");
  // The verb owns the section, never the prose around it.
  expect(body).toContain("prose above");
  expect(body).toContain("prose below");
  expect(body).toContain("<!-- soma:decisions:begin -->");

  const withoutMarkers = new FakeStore()
    .seed("495", { node: autoNode("495"), children: [], rawBody: "# Map with no markers" })
    .seed("520", { node: autoNode("520"), status: "closed", parent: "495" });
  const message = await failure(["graph", "decisions", "495", "--write", "--repo", REPO], withoutMarkers);
  expect(message).toContain("no decisions markers");
  expect(await withoutMarkers.readRawBody({ id: "495" })).toBe("# Map with no markers");
});

test("the close stamps gist and tool into the receipt, and the renderer's gist line is what decisions parses", async () => {
  const store = autoGraph();
  await run(
    ["graph", "close", "520", "--repo", REPO, ...RESOLUTION, "--gist", "one line for the index"],
    store,
    { describeTool: async () => "soma 9.9.9 @ abc1234 (dev tree)" },
  );

  const receipt = store.closed[0].receipt;
  expect(receipt.gist).toBe("one line for the index");
  expect(receipt.closedWith).toBe("soma 9.9.9 @ abc1234 (dev tree)");

  // Round-trip: the rendered receipt is exactly what scanCommentsForReceipt
  // reads. One renderer, one parser — this is the pin that keeps them together.
  const scan = scanCommentsForReceipt([renderCloseReceipt(receipt)]);
  expect(scan.hasReceipt).toBe(true);
  expect(scan.gist).toBe("one line for the index");
});

test("--gist refuses multi-line text — it is the index entry, not the resolution", () => {
  expect(() =>
    parseGraphArgs(["graph", "close", "520", ...RESOLUTION, "--gist", "line one\nline two"]),
  ).toThrow(/one non-empty line/u);
});

test("SomaCliError carries a non-zero exit for a lost claim", async () => {
  const store = new FakeStore().seed("498", { node: autoNode("498") });
  store.claimResult = { held: false, identity: "ivy-agent", holder: "aaa-bot", assignees: ["aaa-bot"] };

  try {
    await run(["graph", "claim", "498", "--repo", REPO], store);
    throw new Error("expected a refusal");
  } catch (error) {
    expect(error).toBeInstanceOf(SomaCliError);
    expect((error as SomaCliError).exitCode).toBe(1);
  }
});

// --- the probe tree is the tree soma was invoked from (#662) ----------------

/**
 * A real git repository, somewhere that is emphatically not soma's own tree,
 * with one committed artifact.
 *
 * Real rather than stubbed because the failure being closed lives *inside* git:
 * `git cat-file -e HEAD:<path>` run in the wrong directory exits 128, and a fake
 * runner returning a chosen exit code would be asserting the fix on the way in.
 */
async function repoContaining(path: string): Promise<string> {
  // `realpath` because $TMPDIR is a symlink on macOS and every comparison below
  // is string equality against a path the CLI resolved lexically.
  const dir = await realpath(await mkdtemp(join(tmpdir(), "soma-662-")));
  await mkdir(join(dir, "docs"), { recursive: true });
  await writeFile(join(dir, path), "the artifact the node claims\n", "utf8");
  for (const argv of [
    ["init", "--initial-branch=main"],
    ["config", "user.email", "test@example.test"],
    ["config", "user.name", "soma test"],
    ["add", "."],
    ["commit", "-m", "seed"],
  ]) {
    const proc = Bun.spawn(["git", "-C", dir, ...argv], { stdout: "pipe", stderr: "pipe" });
    expect(await proc.exited).toBe(0);
  }
  return dir;
}

test("a close probes the repo it was invoked from, even when the launcher cd'd elsewhere (#662)", async () => {
  // AC-2. The failure: an arc-generated shim `cd`s into soma's install tree
  // before `exec`, so `process.cwd()` is that tree and every declared probe
  // resolved against it — `git cat-file` reported the node's artifact "absent"
  // while it sat, committed, in the checkout the operator ran the close from.
  //
  // Falsifiable by construction: `docs/only-here.md` exists in the temp repo and
  // in no soma checkout, so a probe base that fell back to `process.cwd()` (this
  // test file's own tree) fails the probe and the close refuses.
  const repoDir = await repoContaining("docs/only-here.md");
  const previous = process.env.ARC_INVOCATION_CWD;
  process.env.ARC_INVOCATION_CWD = repoDir;

  try {
    const probe: Probe = { type: "artifact-exists", path: "docs/only-here.md", atRef: "HEAD" };
    const store = new FakeStore()
      .seed("495", { node: autoNode("495"), author: "jcfischer" })
      .seed("520", { node: autoNode("520", { probes: [probe] }), parent: "495", author: "ivy-agent" });

    // `probeCwd` and `describeProbeTree` are dropped rather than stubbed: the
    // thing under test *is* the default `probeCwd`, and a test that injected one
    // would pass against the broken code. Everything else stays hermetic.
    const { probeCwd: _useTheDefault, describeProbeTree: _readTheRealTree, ...overrides } = deps(store, {
      runProbes: async (probes, registry, cwd) => await runProbes(probes, { cwd, registry, deps: { now: () => AT } }),
    });

    const output = await runGraphCli(
      parseGraphArgs(["graph", "close", "520", "--repo", REPO, "--ci", "98765@deadbeef", ...RESOLUTION]),
      overrides,
    );

    expect(output).toContain("Closed node 520");
    const receipt = store.closed[0].receipt;
    // Where it ran …
    const [result] = receipt.probeResults;
    if (result.state !== "probed") throw new Error("the runner returned a specified result — it must run the probe");
    expect(result.outcome).toBe("pass");
    expect(result.cwd).toBe(repoDir);
    // … and what the receipt says about it, read from the real tree.
    const [tree] = receipt.probeTrees ?? [];
    expect(tree?.dir).toBe(repoDir);
    expect(tree?.head).toMatch(/^[0-9a-f]{4,40}$/u);
  } finally {
    if (previous === undefined) delete process.env.ARC_INVOCATION_CWD;
    else process.env.ARC_INVOCATION_CWD = previous;
    await rm(repoDir, { recursive: true, force: true });
  }
});

test("the same close, run from a directory that is not a repository, says so instead of 'absent' (#662)", async () => {
  // AC-3 at the CLI seam. The half of #662 that cost the reporter the most time
  // was not the wrong directory — it was the receipt describing the wrong
  // directory in the vocabulary of a missing file.
  const notARepo = await realpath(await mkdtemp(join(tmpdir(), "soma-662-bare-")));
  const previous = process.env.ARC_INVOCATION_CWD;
  process.env.ARC_INVOCATION_CWD = notARepo;

  try {
    const probe: Probe = { type: "artifact-exists", path: "docs/only-here.md", atRef: "HEAD" };
    const store = new FakeStore()
      .seed("495", { node: autoNode("495"), author: "jcfischer" })
      .seed("520", { node: autoNode("520", { probes: [probe] }), parent: "495", author: "ivy-agent" });

    const { probeCwd: _useTheDefault, ...overrides } = deps(store, {
      runProbes: async (probes, registry, cwd) => await runProbes(probes, { cwd, registry, deps: { now: () => AT } }),
    });

    // `--dry-run` rather than the refusal: the refusal message summarises
    // ("ran and failed"), and the string the operator actually reads their
    // diagnosis out of is the rendered receipt.
    const output = await runGraphCli(
      parseGraphArgs(["graph", "close", "520", "--dry-run", "--repo", REPO]),
      overrides,
    );

    expect(store.closed).toHaveLength(0);
    expect(output).toContain("would be REFUSED");
    expect(output).toContain(`could not reach HEAD in ${notARepo}`);
    // Our wording and a verified exit code, never git's prose. This line used to
    // assert `not a git repository` — real git's phrasing, in a real-git test,
    // which is the same assumption class that turned the B2 arm red on CI. It
    // happens to hold on both platforms; it is still the wrong thing to depend
    // on, since git reworders and localises its messages and we control neither.
    expect(output).toContain("git exited 128");
    expect(output).not.toContain("absent");
  } finally {
    if (previous === undefined) delete process.env.ARC_INVOCATION_CWD;
    else process.env.ARC_INVOCATION_CWD = previous;
    await rm(notARepo, { recursive: true, force: true });
  }
});

test("artifact-exists at a ref: the four outcomes, against real git (#662 review B1/m3)", async () => {
  // The test whose absence let B1 ship green. Every other assertion about this
  // branch's exit codes runs against a stub, and the stub encoded a value real
  // git never returns: `cat-file -e <ref>:<path>` reports a MISSING PATH as a
  // fatal (128), not as exit 1 — the same code a missing repository gives. A
  // split that read reachability off that call therefore called every genuine
  // absence "unreachable". Only real git can hold this contract honest.
  const repoDir = await repoContaining("docs/only-here.md");
  const notARepo = await realpath(await mkdtemp(join(tmpdir(), "soma-662-nonrepo-")));

  const run = async (dir: string, path: string, atRef: string) => {
    const result = await runProbe({ type: "artifact-exists", path, atRef }, { cwd: dir, deps: { now: () => AT } });
    if (result.state !== "probed") throw new Error("the runner must always run the probe");
    return result;
  };

  try {
    // 1. Present at a valid ref.
    const present = await run(repoDir, "docs/only-here.md", "HEAD");
    expect(present.outcome).toBe("pass");
    expect(present.observed).toBe("docs/only-here.md present at HEAD");

    // 2. Genuinely absent at a valid ref, in a reachable repo. This is the one
    //    B1 broke: real git exits 128 here.
    const absent = await run(repoDir, "docs/never-committed.md", "HEAD");
    expect(absent.outcome).toBe("fail");
    expect(absent.observed).toBe("docs/never-committed.md absent at HEAD");
    expect(absent.observed).not.toContain("could not reach");

    // 3. Reachable repo, ref that does not resolve.
    const badRef = await run(repoDir, "docs/only-here.md", "nosuchref");
    expect(badRef.outcome).toBe("fail");
    expect(badRef.observed).toBe(`nosuchref does not resolve in ${collapseHome(repoDir)}`);

    // 4. Not a repository at all — #662's reported symptom.
    const unreachable = await run(notARepo, "docs/only-here.md", "HEAD");
    expect(unreachable.outcome).toBe("fail");
    expect(unreachable.observed).toContain(`could not reach HEAD in ${collapseHome(notARepo)}`);
    expect(unreachable.observed).not.toContain("absent");
  } finally {
    await rm(repoDir, { recursive: true, force: true });
    await rm(notARepo, { recursive: true, force: true });
  }
});

/** Run `body` with `HOME` pointed somewhere else, restoring it whatever happens. */
async function withHome<T>(home: string, body: () => Promise<T>): Promise<T> {
  const previous = process.env.HOME;
  process.env.HOME = home;
  try {
    return await body();
  } finally {
    if (previous === undefined) delete process.env.HOME;
    else process.env.HOME = previous;
  }
}

test("a probe failure never publishes the operator's home path — deterministic arm (#662 review B2)", async () => {
  // THE POSITIVE PROOF LIVES HERE, on injected deps, because it is the only arm
  // that behaves the same on every git.
  //
  // The first version of this test asserted `~/…` against REAL git's stderr and
  // went red on CI: a gitfile whose target is missing makes Linux git say
  // `fatal: not a git repository: (null)` while macOS git names the path. So
  // there was nothing to redact there and the assertion waited for a string that
  // could not appear. That is this branch's own lesson one layer out — I asserted
  // a git MESSAGE FORMAT, having spent four rounds learning not to assume git's
  // exit codes.
  //
  // A crafted stderr is honest here in a way it was not for B1: the unit under
  // test is *our redaction of arbitrary subprocess text*, not git's phrasing, so
  // the stub encodes no belief about git at all.
  const home = "/Users/tester";
  const leaked = `${home}/.ssh/secret/.git`;

  const result = await withHome(home, async () =>
    await runProbe(
      { type: "artifact-exists", path: "docs/x.md", atRef: "HEAD" },
      {
        cwd: "/repo",
        deps: {
          runCommand: async () => ({
            exitCode: 128,
            stdout: "",
            stderr: `fatal: not a git repository: ${leaked}\n`,
            timedOut: false,
          }),
          now: () => AT,
        },
      },
    ),
  );
  if (result.state !== "probed") throw new Error("the runner must always run the probe");

  expect(result.outcome).toBe("fail");
  // The negative — the property we actually care about.
  expect(result.observed).not.toContain(home);
  // …and the positive: the redirect is still named, wearing `~`, so the redaction
  // is proved to have FIRED rather than the message merely having lost its path.
  expect(result.observed).toContain("~/.ssh/secret/.git");
});

test("…and the same holds against real git, when this git names the path at all (#662 review B2)", async () => {
  // The real-git arm, kept but made SELF-CHECKING rather than assuming.
  //
  // Kept, rather than dropped, because the gitfile redirect is the shape that
  // beats containment — git reaching a path no probe was allowed to read — and
  // retiring it would leave that scenario covered only by a string I wrote
  // myself. Made conditional because whether git echoes the target is a message
  // format, and this branch's whole subject is not assuming those.
  //
  // `HOME` points at a temp directory (#662 review n3) so an interrupted run
  // cannot litter the operator's real home. `redactHome` reads `HOME` at call
  // time through the same ambient default it uses in production, so the real
  // lookup is still exercised; git is told nothing about the swap.
  const home = await realpath(await mkdtemp(join(tmpdir(), "soma-662-home-")));
  const elsewhere = await realpath(await mkdtemp(join(tmpdir(), "soma-662-notahome-")));
  const redirected = join(home, ".soma-662-b2-fixture");
  const probeTree = await realpath(await mkdtemp(join(tmpdir(), "soma-662-gitfile-")));

  try {
    await mkdir(redirected, { recursive: true });
    await writeFile(join(probeTree, ".git"), `gitdir: ${join(redirected, ".git")}\n`, "utf8");

    const probe = async (): Promise<string> => {
      const result = await runProbe(
        { type: "artifact-exists", path: "docs/x.md", atRef: "HEAD" },
        { cwd: probeTree, deps: { now: () => AT } },
      );
      if (result.state !== "probed") throw new Error("the runner must always run the probe");
      expect(result.outcome).toBe("fail");
      return result.observed;
    };

    // Control: HOME somewhere unrelated, so nothing is redacted and the raw
    // message is visible. This is how we learn what THIS git says, instead of
    // deciding in advance.
    const control = await withHome(elsewhere, probe);
    const namesThePath = control.includes(redirected);

    const observed = await withHome(home, probe);

    // Unconditional, true on every git: the raw home prefix is never published.
    expect(observed).not.toContain(home);

    if (namesThePath) {
      // This git echoes the gitfile target, so redaction had something to do and
      // must be seen to have done it.
      expect(observed).toContain("~/.soma-662-b2-fixture");
    } else {
      // This git does not name the path (Linux says `(null)`), so there is
      // nothing to redact. Assert the message is still the useful one rather than
      // letting the test pass vacuously.
      expect(observed).toContain("could not reach HEAD");
    }
  } finally {
    await rm(probeTree, { recursive: true, force: true });
    await rm(home, { recursive: true, force: true });
    await rm(elsewhere, { recursive: true, force: true });
  }
});


test("node --section repeats and comma lists return only selected content", async () => {
  const store = new FakeStore().seed("495", { node: autoNode("495"), body: "## Destination\nprivate long text\n## Constraints\nKeep portable\n### Nested\nstill constraints\n```md\n## Example\n```\n## Notes\nRead ancestor #1\n## Other\nexcluded" });
  const args = ["graph", "node", "495", "--section", "Constraints", "--section", "Notes,Constraints"];
  const output = await run(args, store);
  expect(output).toContain("Keep portable");
  expect(output).toContain("## Example");
  expect(output).toContain("Read ancestor #1");
  expect(output).not.toContain("private long text");
  expect(output).not.toContain("excluded");
  const json = JSON.parse(await run([...args, "--json"], store));
  expect(json.sections.map((s: { name: string }) => s.name)).toEqual(["Constraints", "Notes"]);
  expect(json.body).toBeUndefined();
  expect(await failure(["graph", "node", "495", "--section", "Missing"], store)).toContain("Missing section(s): Missing");
  expect(() => parseGraphArgs(["graph", "node", "495", "--section", "Notes,"])).toThrow("non-empty");
});


test("edit updates title and prose, retaining metadata and rejecting tampering", async () => {
  const block = '<!-- soma:work-graph-node\n{"autonomy":"auto","checkpointId":"cp-495","unknown":"preserve"}\n-->';
  const store = new FakeStore().seed("495", { node: autoNode("495"), rawBody: `Old prose\n\n${block}` });
  await run(["graph", "edit", "495", "--title", "New title", "--body-file", "body.md"], store, { readTextFile: async () => "New prose" });
  expect(store.nodes.get("495")?.node.title).toBe("New title");
  expect(store.nodes.get("495")?.rawBody).toBe(`New prose\n\n${block}`);
  const before = store.nodes.get("495")?.rawBody;
  expect(await failure(["graph", "edit", "495", "--body-file", "body.md"], store, { readTextFile: async () => block.replace('"auto"', '"approve"') })).toContain("cannot change graph metadata");
  expect(store.nodes.get("495")?.rawBody).toBe(before);
  expect(() => parseGraphArgs(["graph", "edit", "495"])).toThrow(/Usage/);
  expect(() => parseGraphArgs(["graph", "edit", "495", "--title", " "])).toThrow(/empty/);
});

test("close preserves a supplied Resolution heading without doubling it", () => {
  for (const resolution of ["Answer", "## Resolution\n\nAnswer", "  ## Resolution — fire groups\n\nAnswer  "]) {
    const output = renderCloseReceipt({ checkpointId: "cp", closedBy: "ivy", at: AT.toISOString(), evidence: [], probeResults: [], attestation: "unverified", resolution });
    expect(output.match(/^## Resolution/gm)).toHaveLength(1);
    expect(output).toContain("Answer");
    if (resolution.includes("fire groups")) expect(output).toContain("## Resolution — fire groups");
  }
});

// --- rule: a ruling recorded in the node body (cortex#2829) -----------------

class RulingStore extends FakeStore {
  writes = 0;
  readBackOverride: string | undefined;

  override async readNode(ref: NodeRef): Promise<NodeState> {
    const state = await super.readNode(ref);
    const raw = this.nodes.get(ref.id)?.rawBody;
    return raw === undefined ? state : { ...state, body: decodeNodeBlock(raw).text };
  }

  override async writeRawBody(ref: NodeRef, body: string): Promise<void> {
    this.writes += 1;
    await super.writeRawBody(ref, this.readBackOverride ?? body);
  }
}

const TYPED_BLOCK = encodeNodeBlock({ title: "t", autonomy: "approve", checkpointId: "cp-700" });
const RULE_AT = new Date("2026-10-31T07:05:00.000Z");

function rulingStore(rawBody: string, seed: Partial<SeedNode> = {}): RulingStore {
  return new RulingStore().seed("700", { node: autoNode("700", { autonomy: "approve" }), rawBody, ...seed });
}

function rule(store: RulingStore, args: string[], overrides: Partial<GraphCliDeps> = {}): Promise<string> {
  return run(["graph", "rule", "700", "--repo", REPO, ...args], store, { now: () => RULE_AT, ...overrides });
}

function ruleFailure(store: RulingStore, args: string[], overrides: Partial<GraphCliDeps> = {}): Promise<string> {
  return failure(["graph", "rule", "700", "--repo", REPO, ...args], store, { now: () => RULE_AT, ...overrides });
}

test("rule adds a Rulings section before the typed block, and node shows it", async () => {
  const store = rulingStore(`## Deliverable\n\nThe thing.\n\n${TYPED_BLOCK}`);

  const output = await rule(store, ["--text", "Use the shared drum"]);

  expect(output).toContain("2026-10-31 07:05 UTC by ivy-agent");
  const body = await store.readRawBody({ id: "700" });
  expect(body).toBe(`## Deliverable\n\nThe thing.\n\n## Rulings\n\n- 2026-10-31 07:05 (ivy-agent): Use the shared drum\n\n${TYPED_BLOCK}`);
  expect(decodeNodeBlock(body).raw).toBe(decodeNodeBlock(TYPED_BLOCK).raw);
  expect(await run(["graph", "node", "700", "--repo", REPO], store)).toContain("- 2026-10-31 07:05 (ivy-agent): Use the shared drum");
  expect(await run(["graph", "node", "700", "--section", "Rulings", "--repo", REPO], store)).toBe("## Rulings\n\n- 2026-10-31 07:05 (ivy-agent): Use the shared drum");
});

test("a second ruling appends below the first and leaves earlier entries byte-identical", async () => {
  const earlier = "## Rulings\n\n- 2026-10-30 18:00 (jcfischer): First call\n  with a second line\n";
  const store = rulingStore(`## Deliverable\n\nThe thing.\n\n${earlier}\n## Notes\n\nKeep.\n\n${TYPED_BLOCK}`);

  await rule(store, ["--text", "Second call"]);

  const body = await store.readRawBody({ id: "700" });
  expect(body).toBe(`## Deliverable\n\nThe thing.\n\n${earlier}- 2026-10-31 07:05 (ivy-agent): Second call\n\n## Notes\n\nKeep.\n\n${TYPED_BLOCK}`);
});

test("a multi-line ruling from --text-file is one entry with its lines indented", async () => {
  const store = rulingStore(TYPED_BLOCK);

  await rule(store, ["--text-file", "ruling.md"], { readTextFile: async () => "Take option B.\r\n\r\nReason: the drum is shared.\n" });

  expect(await store.readRawBody({ id: "700" })).toBe(
    `## Rulings\n\n- 2026-10-31 07:05 (ivy-agent): Take option B.\n\n  Reason: the drum is shared.\n\n${TYPED_BLOCK}`,
  );
});

for (const [name, text, expected] of [
  ["a heading line", "Fine.\n## Notes", "looks like a Markdown heading"],
  ["an indented heading", "Fine.\n   # Title", "looks like a Markdown heading"],
  ["a soma marker", "Fine.\n<!-- soma:work-graph-node {} -->", "<!-- soma: marker"],
  ["an empty ruling", " \n\t\n", "is empty"],
] as const) {
  test(`rule refuses ${name} and writes nothing`, async () => {
    const store = rulingStore(TYPED_BLOCK);
    const message = await ruleFailure(store, ["--text-file", "r.md"], { readTextFile: async () => text });
    expect(message).toContain(expected);
    expect(store.writes).toBe(0);
    expect(await store.readRawBody({ id: "700" })).toBe(TYPED_BLOCK);
  });
}

test("rule refuses a closed node, a typed node whose raw body has no block, and an unterminated block", async () => {
  const closed = rulingStore(TYPED_BLOCK, { status: "closed" });
  expect(await ruleFailure(closed, ["--text", "x"])).toContain("node 700 is closed");
  expect(closed.writes).toBe(0);

  const unreadable = rulingStore("");
  expect(await ruleFailure(unreadable, ["--text", "x"])).toContain("no typed block to read back");
  expect(unreadable.writes).toBe(0);

  const broken = rulingStore("prose\n\n<!-- soma:work-graph-node\n{}");
  expect(await ruleFailure(broken, ["--text", "x"])).toContain("unterminated");
  expect(broken.writes).toBe(0);
});

test("rule reports a write whose read-back differs", async () => {
  const store = rulingStore(TYPED_BLOCK);
  store.readBackOverride = "something else";
  expect(await ruleFailure(store, ["--text", "x"])).toContain("read back differs");
});

test("rule --json prints repo, node and the ruling's time and author", async () => {
  const store = rulingStore(TYPED_BLOCK);
  expect(JSON.parse(await rule(store, ["--text", "Go", "--json"]))).toEqual({
    repo: REPO,
    node: "700",
    ruling: { at: "2026-10-31T07:05:00.000Z", by: "ivy-agent" },
    githubCalls: { rest: 0, graphql: 0 },
  });
});

test("rule needs exactly one of --text and --text-file", () => {
  expect(() => parseGraphArgs(["graph", "rule", "700"])).toThrow("exactly one of --text or --text-file");
  expect(() => parseGraphArgs(["graph", "rule", "700", "--text", "a", "--text-file", "b"])).toThrow("exactly one of --text or --text-file");
  expect(() => parseGraphArgs(["graph", "rule", "700", "--text", "a", "--write"])).toThrow("Unknown option: --write");
});

// --- abandon (node #1158) -----------------------------------------------------

const REASON = "The upstream API was withdrawn, so this work will not be done.";

function abandonStore(seed: Partial<SeedNode> = {}): FakeStore {
  return new FakeStore().seed("700", { node: autoNode("700", { title: "doomed" }), ...seed });
}

test("abandon closes the node with an abandoned receipt carrying the reason, and runs no probes", async () => {
  const store = abandonStore();
  const probed: string[] = [];
  const output = await run(["graph", "abandon", "700", "--reason-file", "reason.md", "--repo", REPO], store, {
    readTextFile: async () => REASON,
    runProbes: async (probes) => { probed.push(...probes.map(() => "ran")); return []; },
  });

  expect(output).toContain("Abandoned node 700");
  expect(probed).toEqual([]);
  expect(store.closed).toHaveLength(1);
  const receipt = store.closed[0].receipt;
  expect(receipt.kind).toBe("abandoned");
  expect(receipt.resolution).toBe(REASON);
  const body = renderCloseReceipt(receipt);
  expect(body).toContain(REASON);
  const scan = scanCommentsForReceipt([body]);
  expect(scan).toMatchObject({ hasReceipt: true, abandoned: true });
});

test("abandon refuses a missing or empty reason file and closes nothing", async () => {
  const empty = abandonStore();
  expect(await failure(["graph", "abandon", "700", "--reason-file", "r.md", "--repo", REPO], empty, { readTextFile: async () => "  \n" })).toContain("is empty");
  expect(empty.closed).toEqual([]);

  const missing = abandonStore();
  const message = await failure(["graph", "abandon", "700", "--reason-file", "r.md", "--repo", REPO], missing, {
    readTextFile: async () => { throw new Error("ENOENT"); },
  });
  expect(message).toContain("could not be read");
  expect(missing.closed).toEqual([]);
  expect(() => parseGraphArgs(["graph", "abandon", "700"])).toThrow(/reason-file/u);
});

test("abandon refuses an identity that is not the acting one, and a node another identity holds", async () => {
  const other = abandonStore();
  const overrides = { readTextFile: async () => REASON };
  expect(await failure(["graph", "abandon", "700", "--reason-file", "r.md", "--identity", "mallory", "--repo", REPO], other, overrides)).toContain("not the acting identity");
  expect(other.closed).toEqual([]);

  const held = abandonStore({ assignees: ["Ada"] });
  expect(await failure(["graph", "abandon", "700", "--reason-file", "r.md", "--repo", REPO], held, overrides)).toContain("only the holder");
  expect(held.closed).toEqual([]);

  const mine = abandonStore({ assignees: ["ivy-agent"] });
  await run(["graph", "abandon", "700", "--reason-file", "r.md", "--repo", REPO], mine, overrides);
  expect(mine.closed).toHaveLength(1);
});

test("an abandoned blocker keeps its dependent off the frontier and unclaimable", async () => {
  const store = new FakeStore()
    .seed("495", { node: autoNode("495"), children: ["701"] })
    .seed("701", { node: autoNode("701"), parent: "495", blockedBy: [{ id: "700", status: "closed", abandoned: true }] });
  expect((await new WorkGraph(store).frontier({ id: "495" })).map((state) => state.ref.id)).toEqual([]);
  expect(await failure(["graph", "claim", "701", "--repo", REPO], store)).toContain("blocked");
});

test("audit accepts an abandoned close as receipted, and decisions marks it abandoned", async () => {
  const store = new FakeStore()
    .seed("495", { node: cleanNode("495"), children: ["700"] })
    .seed("700", { node: cleanNode("700"), status: "closed", parent: "495" });
  await store.postComment({ id: "700" }, renderCloseReceipt({
    kind: "abandoned",
    checkpointId: "cp-700",
    closedBy: "ivy-agent",
    at: AT.toISOString(),
    gist: "upstream withdrawn",
    resolution: REASON,
    evidence: [],
    probeResults: [],
    attestation: "unverified",
    autonomy: "auto",
  }));

  expect(await run(["graph", "audit", "495", "--repo", REPO], store)).toContain("Clean");
  const decisions = await run(["graph", "decisions", "495", "--repo", REPO], store);
  expect(decisions).toContain("ABANDONED");
  expect(decisions).toContain("upstream withdrawn");
});

test("close --json wraps its receipt preview with transport counts", async () => {
  const store = autoGraph();
  const args = ["graph", "close", "520", "--dry-run", "--repo", REPO, ...RESOLUTION];
  const preview = await run(args, store);
  expect(JSON.parse(await run([...args, "--json"], store))).toEqual({ output: preview, githubCalls: { rest: 0, graphql: 0 } });
});

// --- close, pinned whole before its rules moved behind WorkGraph (#1462) ----

/** The effects a refusal "before the probes" must not have reached. */
const PROBE_PHASE = ["registry", "describe", "probes"];

/** Wraps every store call and CLI effect a close makes, so a test can assert what ran and in which order. */
function recorded(store: FakeStore, overrides: Partial<GraphCliDeps> = {}): { log: string[]; overrides: Partial<GraphCliDeps> } {
  const log: string[] = [];
  for (const method of ["readNode", "readComment", "readCommentReactions", "postComment", "close", "actingIdentity", "checkConfinement"] as const) {
    const original = (store[method] as (...args: unknown[]) => Promise<unknown>).bind(store);
    Object.defineProperty(store, method, {
      value: async (...args: unknown[]) => {
        log.push(method === "readNode" ? `readNode ${(args[0] as NodeRef).id}` : method);
        return await original(...args);
      },
    });
  }
  const base = { ...deps(store), ...overrides } as GraphCliDeps;
  return {
    log,
    overrides: {
      assertInstalledRuntime: async () => { log.push("runtime"); return await base.assertInstalledRuntime(); },
      readTextFile: async (path) => { log.push("readTextFile"); return await base.readTextFile(path); },
      loadProbeRegistry: async (repo) => { log.push("registry"); return await base.loadProbeRegistry(repo); },
      describeProbeTree: async (dir) => { log.push("describe"); return await base.describeProbeTree(dir); },
      runProbes: async (...args) => { log.push("probes"); return await base.runProbes(...args); },
      describeTool: async (...args) => { log.push("describeTool"); return await base.describeTool(...args); },
      now: () => { log.push("now"); return base.now(); },
    },
  };
}

interface CloseFailure { message: string; exitCode: number | undefined; code: string | undefined; log: string[] }

/** Runs a close that must fail. `exitCode` is set only for a SomaCliError and `code` only for a WorkGraphError. */
async function closeFailure(args: string[], store: FakeStore, overrides: Partial<GraphCliDeps> = {}): Promise<CloseFailure> {
  const recording = recorded(store, overrides);
  try {
    await run(["graph", "close", ...args, "--repo", REPO], store, recording.overrides);
  } catch (error) {
    if (!(error instanceof Error)) throw error;
    return {
      message: error.message,
      exitCode: error instanceof SomaCliError ? error.exitCode : undefined,
      code: error instanceof WorkGraphError ? error.code : undefined,
      log: recording.log,
    };
  }
  throw new Error("the close was expected to fail");
}

function hitlGraph(overrides: Partial<SeedNode> = {}): FakeStore {
  return new FakeStore()
    .seed("495", { node: autoNode("495"), author: "jcfischer" })
    .seed("530", { node: { id: "530", title: "hitl", autonomy: "approve", checkpointId: "cp-530" }, parent: "495", ...overrides });
}

function withProposal(store: FakeStore, nodeId: string, reactions: Reaction[]): FakeStore {
  store.comments.set("c1", { author: "ivy-agent", body: "the resolution", nodeId });
  store.reactions.set("c1", reactions);
  return store;
}

const EVIDENCE = (kind: string): string[] => ["--evidence", JSON.stringify({ kind, summary: `${kind} by hand`, pointer: "p" })];
const OVERSIZED: Partial<GraphCliDeps> = { readTextFile: async () => "p".repeat(70_000) };
const UNREADABLE: Partial<GraphCliDeps> = { readTextFile: async () => { throw new Error("ENOENT: no such file"); } };
const BLANK: Partial<GraphCliDeps> = { readTextFile: async () => " \n " };

test("close output is pinned: an unverified close names its reasons, a verified one does not", async () => {
  expect(await run(["graph", "close", "520", "--repo", REPO, ...RESOLUTION], autoGraph())).toMatchInlineSnapshot(`
    "Closed node 520 (the-metafactory/soma) — attestation: unverified.

    Unverified because:
    - no ratification found — nothing was attested by a second credential
    - no proposal comment recorded — there is nothing for a ratification to bind to

    Receipt posted to the tracker."
  `);
  const ratified = withProposal(hitlGraph(), "530", [{ id: "r1", content: "+1", author: "jcfischer" }]);
  expect(await run(["graph", "close", "530", "--proposal-comment", "c1", "--repo", REPO], ratified)).toMatchInlineSnapshot(`
    "Closed node 530 (the-metafactory/soma) — attestation: verified.

    Receipt posted to the tracker."
  `);
});

test("close dry-run output is pinned for an accepted, a pending and a refused verdict", async () => {
  const dryRun = ["graph", "close", "520", "--dry-run", "--repo", REPO];
  expect(await run([...dryRun, "--run-probes", ...RESOLUTION], autoGraph(), realRunner(DECLARED))).toMatchInlineSnapshot(`
    "Dry run for node 520 (the-metafactory/soma) — nothing written.
    close would be ACCEPTED

    ## Resolution

    proposal body

    ## Close receipt

    - **checkpoint:** \`cp-520\`
    - **closed by:** ivy-agent
    - **autonomy:** \`approve\`
    - **closed with:** soma 0.0.0-test (dev tree)
    - **at:** 2026-08-04T09:00:00.000Z
    - **ci:** \`98765@deadbeef\`
    - **attestation:** \`unverified\`

    ### Evidence

    - \`probed\` — 1/1 declared probes ran and passed (HEAD abc1234 in /repo (clean))

    ### Probes

    Ran in HEAD abc1234 in /repo (clean).

    - \`command:bun test||600|0\` — **pass** at 2026-08-04T09:00:00.000Z: exit 0: 640 pass

    ### Attestation facts

    \`\`\`json
    {
      "backendCapability": "verifiable",
      "confinement": {
        "checked": true,
        "reachableIdentities": [
          "ivy-agent"
        ],
        "at": "2026-08-04T09:00:00.000Z",
        "probes": []
      },
      "root": {
        "nodeId": "495",
        "author": "jcfischer"
      },
      "reasons": [
        "no ratification found — nothing was attested by a second credential",
        "no proposal comment recorded — there is nothing for a ratification to bind to"
      ]
    }
    \`\`\`"
  `);
  expect(await run([...dryRun, ...RESOLUTION], autoGraph(), realRunner(DECLARED))).toMatchInlineSnapshot(`
    "Dry run for node 520 (the-metafactory/soma) — nothing written.
    close would be ACCEPTED pending 1 command probe(s)

    Not run (1 command probe(s); --run-probes runs them):
    - would run: \`bun test\` in /repo, bound 600s

    ## Resolution

    proposal body

    ## Close receipt

    - **checkpoint:** \`cp-520\`
    - **closed by:** ivy-agent
    - **autonomy:** \`approve\`
    - **closed with:** soma 0.0.0-test (dev tree)
    - **at:** 2026-08-04T09:00:00.000Z
    - **ci:** \`98765@deadbeef\`
    - **attestation:** \`unverified\`

    ### Evidence


    ### Probes

    Ran in HEAD abc1234 in /repo (clean).

    - \`command:bun test||600|0\` — specified, not run

    ### Attestation facts

    \`\`\`json
    {
      "backendCapability": "verifiable",
      "confinement": {
        "checked": true,
        "reachableIdentities": [
          "ivy-agent"
        ],
        "at": "2026-08-04T09:00:00.000Z",
        "probes": []
      },
      "root": {
        "nodeId": "495",
        "author": "jcfischer"
      },
      "reasons": [
        "no ratification found — nothing was attested by a second credential",
        "no proposal comment recorded — there is nothing for a ratification to bind to"
      ]
    }
    \`\`\`"
  `);
  expect(await run(dryRun, autoGraph(), realRunner({ status: "absent", repo: REPO, path: REGISTRY_PATH }))).toMatchInlineSnapshot(`
    "Dry run for node 520 (the-metafactory/soma) — nothing written.
    close would be REFUSED — probe command:bun test||600|0 on node 520 ran and failed: probe refused by the probe registry (DD-16 Amendment A): \`command\` probes are gated and no registry exists at /home/.soma/policy/probe-registry.json.
    A machine with no declaration refuses these closes. Create the file for the-metafactory/soma:
    {
      "version": 2,
      "repos": {
        "the-metafactory/soma": {
          "commands": [
            {"run": "bun test", "cwd": "/repo"}
          ],
          "urlHosts": []
        }
      }
    }

    Probe registry: 1 of 1 probe(s) refused (/home/.soma/policy/probe-registry.json).

    ## Close receipt

    - **checkpoint:** \`cp-520\`
    - **closed by:** ivy-agent
    - **autonomy:** \`approve\`
    - **closed with:** soma 0.0.0-test (dev tree)
    - **at:** 2026-08-04T09:00:00.000Z
    - **ci:** \`98765@deadbeef\`
    - **attestation:** \`unverified\`

    ### Evidence


    ### Probes

    Ran in HEAD abc1234 in /repo (clean).

    - \`command:bun test||600|0\` — **fail** at 2026-08-04T09:00:00.000Z: probe refused by the probe registry (DD-16 Amendment A): \`command\` probes are gated and no registry exists at /home/.soma/policy/probe-registry.json.
    A machine with no declaration refuses these closes. Create the file for the-metafactory/soma:
    {
      "version": 2,
      "repos": {
        "the-metafactory/soma": {
          "commands": [
            {"run": "bun test", "cwd": "/repo"}
          ],
          "urlHosts": []
        }
      }
    }

    ### Attestation facts

    \`\`\`json
    {
      "backendCapability": "verifiable",
      "confinement": {
        "checked": true,
        "reachableIdentities": [
          "ivy-agent"
        ],
        "at": "2026-08-04T09:00:00.000Z",
        "probes": []
      },
      "root": {
        "nodeId": "495",
        "author": "jcfischer"
      },
      "reasons": [
        "no ratification found — nothing was attested by a second credential",
        "no proposal comment recorded — there is nothing for a ratification to bind to"
      ]
    }
    \`\`\`"
  `);
});

test("each refusal before the probes is pinned: text, exit code, and no probe effect reached", async () => {
  const refusals = {
    closed: await closeFailure(["520", ...RESOLUTION], closedNodeStore()),
    reservedAuto: await closeFailure(["520", ...RESOLUTION, ...EVIDENCE("tested"), ...EVIDENCE("judged")], autoGraph()),
    reservedHitl: await closeFailure(["530", ...RESOLUTION, ...EVIDENCE("approved")], hitlGraph()),
    unreadable: await closeFailure(["520", ...RESOLUTION], autoGraph(), UNREADABLE),
    blank: await closeFailure(["520", ...RESOLUTION], autoGraph(), BLANK),
    oversized: await closeFailure(["520", ...RESOLUTION], autoGraph(), OVERSIZED),
    missing: await closeFailure(["520"], autoGraph()),
  };

  for (const refusal of Object.values(refusals)) {
    expect(refusal.exitCode).toBe(1);
    expect(refusal.log.filter((entry) => PROBE_PHASE.includes(entry))).toEqual([]);
    expect(refusal.log).not.toContain("close");
  }
  expect(Object.fromEntries(Object.entries(refusals).map(([name, refusal]) => [name, refusal.message]))).toMatchInlineSnapshot(`
    {
      "blank": "soma graph close --resolution-file resolution.md is empty — a resolution is prose, and a blank one satisfies nothing.",
      "closed": 
    "Close refused: node 520 is already closed.

    If the tracker closed it itself — a merged PR with a closing keyword before its number — it carries no receipt; \`soma graph audit\` names those.

    Nothing was written, and no probe ran."
    ,
      "missing": 
    "Close refused: node 520 has no resolution.

    Every close carries prose — the human-readable half, above the receipt in one comment (#556).
      soma graph close 520 --resolution-file <path>

    Exempt only when a proposal already carries it: a close naming --proposal-comment reuses that body.

    Nothing was written, and no probe ran."
    ,
      "oversized": 
    "Close refused: node 520 would produce a receipt too large for the tracker.

    Worst case ~74,500 characters against a budget of 60,000 (the tracker's hard cap is 65,536).
    That is 1 declared probe(s) at their failing-case size, plus 70,000 characters of resolution prose.

    Split the node, or shorten the resolution. Nothing was written, and no probe ran."
    ,
      "reservedAuto": 
    "--evidence cannot carry \`probed\` or \`tested\` on a auto-class node.
    Those kinds are what closes it, so the runtime derives them — from probes that ran and passed (§3.1) — and a hand-written one would be exactly the self-declared verification the gate exists to refuse.
    Refused: tested — tested by hand
    Use --evidence for informational kinds (specified, judged, approved)."
    ,
      "reservedHitl": 
    "--evidence cannot carry \`approved\` on a approve-class node.
    Those kinds are what closes it, so the runtime derives them — from a ratified proposal comment (§3.2) — and a hand-written one would be exactly the self-declared verification the gate exists to refuse.
    Refused: approved — approved by hand
    Use --evidence for informational kinds (specified, probed, tested, judged)."
    ,
      "unreadable": "soma graph close --resolution-file resolution.md could not be read: ENOENT: no such file",
    }
  `);
});

test("the order of the refusals before the probes is fixed: the earlier rule wins when two fail", async () => {
  // Closed beats reserved evidence, and neither reads the file.
  const closed = await closeFailure(["520", ...RESOLUTION, ...EVIDENCE("tested")], closedNodeStore(), UNREADABLE);
  expect(closed.message).toContain("already closed");
  expect(closed.log).toEqual(["runtime", "readNode 520"]);

  // Reserved evidence beats every resolution failure: the file is read after it.
  for (const file of [UNREADABLE, BLANK, OVERSIZED]) {
    const reserved = await closeFailure(["520", ...RESOLUTION, ...EVIDENCE("tested")], autoGraph(), file);
    expect(reserved.message).toContain("--evidence cannot carry");
    expect(reserved.log).toEqual(["runtime", "readNode 520"]);
  }
  expect((await closeFailure(["520", ...EVIDENCE("tested")], autoGraph())).message).toContain("--evidence cannot carry");

  // An unreadable or blank file beats the size budget, which beats a missing resolution.
  const many = Array.from({ length: 60 }, (_, index) => ({ ...PROBE, run: `check-${index}` })) as [Probe, ...Probe[]];
  const crowded = (): FakeStore => autoGraph().seed("520", { node: autoNode("520", { probes: many }), parent: "495" });
  expect((await closeFailure(["520", ...RESOLUTION], crowded(), UNREADABLE)).message).toContain("could not be read");
  expect((await closeFailure(["520", ...RESOLUTION], crowded(), BLANK)).message).toContain("is empty");
  expect((await closeFailure(["520"], crowded())).message).toContain("too large for the tracker");
});

test("a dry run throws the same refusals before the probes, except a missing resolution, which it previews", async () => {
  const cases: [string[], FakeStore, Partial<GraphCliDeps>, string][] = [
    [["520", ...RESOLUTION, ...EVIDENCE("probed")], autoGraph(), {}, "--evidence cannot carry"],
    [["520", ...RESOLUTION], autoGraph(), UNREADABLE, "could not be read"],
    [["520", ...RESOLUTION], autoGraph(), BLANK, "is empty"],
    [["520", ...RESOLUTION], autoGraph(), OVERSIZED, "too large for the tracker"],
  ];
  for (const [args, store, overrides, expected] of cases) {
    const refusal = await closeFailure([...args, "--dry-run"], store, overrides);
    expect(refusal.message).toContain(expected);
    expect(refusal.exitCode).toBe(1);
    expect(refusal.log.filter((entry) => PROBE_PHASE.includes(entry))).toEqual([]);
  }
  expect(await run(["graph", "close", "520", "--dry-run", "--repo", REPO], autoGraph())).toContain("would be REFUSED — node 520 closes without a resolution");
});

test("unauthorised and escaping probes are reported in separate sections, and a dry run previews past both", async () => {
  const store = (): FakeStore => autoGraph().seed("520", {
    node: autoNode("520", { probes: [PROBE, { type: "git-ref-exists", ref: "HEAD", repo: "/elsewhere" }] }),
    parent: "495",
  });
  const gated = realRunner({ status: "loaded", repo: REPO, path: REGISTRY_PATH, commands: [], urlHosts: [] });
  const refusal = await closeFailure(["520", ...RESOLUTION], store(), gated);
  expect(refusal.exitCode).toBe(1);
  expect(refusal.log).not.toContain("readNode 495");
  expect(refusal.message).toMatchInlineSnapshot(`
    "Close refused.

    1 of 2 declared probe(s) are not authorised on this machine.

    probe refused by the probe registry (DD-16 Amendment A): \`bun test\` in /repo is not declared for the-metafactory/soma
    (0 command(s) declared in /home/.soma/policy/probe-registry.json).
    The match requires the declared \`cwd\` and either exact \`run\` bytes or a declared prefix with one plain relative test-file argument. To allow it, add under repos["the-metafactory/soma"].commands:
    {"run": "bun test", "cwd": "/repo"}

    The registry is yours to edit — soma has no verb that widens it (§4: loosening is identity-bound).

    1 of 2 declared probe(s) name a path outside the probe tree.

    probe refused — outside the probe tree (DD-16 Amendment A): \`repo: "/elsewhere"\`
    resolves to /elsewhere, which is not /repo or a descendant of it.
    An ungated probe reads the stated probe tree and nothing else: its result is published to the tracker,
    so any directory it can reach is a directory it can disclose.

    Make the path tree-relative on the node. There is no declaration that widens this one: an ungated probe reads the tree being closed, and nothing else.

    Nothing was written."
  `);

  const preview = await run(["graph", "close", "520", "--dry-run", "--repo", REPO, ...RESOLUTION], store(), gated);
  expect(preview).toContain("would be REFUSED");
  expect(preview).toContain(`Probe registry: 1 of 2 probe(s) refused (${REGISTRY_PATH}).`);
});

test("the veto is read after the probes, with fixed text, on a close and on a dry run", async () => {
  const vetoed = (): FakeStore => withProposal(autoGraph(), "520", [{ id: "r1", content: "-1", author: "jcfischer" }]);
  for (const flags of [[], ["--dry-run"]]) {
    const refusal = await closeFailure(["520", "--proposal-comment", "c1", ...flags], vetoed());
    expect(refusal.exitCode).toBe(1);
    expect(refusal.message).toBe(
      "Node 520 was refused: jcfischer left a 👎 on proposal comment c1.\n" +
        "Nothing here can stop you closing anyway — this is a reminder, not a gate.",
    );
    expect(refusal.log).toEqual([
      "runtime", "readNode 520", "actingIdentity", "registry", "describe", "probes", "readNode 520", "readNode 495", "readComment", "readCommentReactions",
    ]);
  }

  // Only the root author's 👎 refuses, and an unreachable root refuses nothing.
  const stranger = withProposal(autoGraph(), "520", [{ id: "r1", content: "-1", author: "mellanon" }]);
  expect(await run(["graph", "close", "520", "--proposal-comment", "c1", "--repo", REPO], stranger)).toContain("Closed node 520");
  const rootless = vetoed();
  rootless.nodes.delete("495");
  expect(await run(["graph", "close", "520", "--proposal-comment", "c1", "--repo", REPO], rootless)).toContain("graph root unreachable");
});

test("a close makes its reads and effects in a fixed order, and gates on a fresh read", async () => {
  const store = withProposal(autoGraph(), "520", [{ id: "r1", content: "+1", author: "jcfischer" }]);
  const { log, overrides } = recorded(store);
  await run(["graph", "close", "520", "--proposal-comment", "c1", "--repo", REPO, ...RESOLUTION, ...EVIDENCE("judged")], store, overrides);

  expect(log).toEqual([
    "runtime", "readNode 520", "readTextFile", "actingIdentity", "registry", "describe", "probes",
    "readNode 520", "readNode 495", "readComment", "readCommentReactions", "checkConfinement", "describeTool", "now",
    "readNode 520", "close",
  ]);
  expect(store.closed[0].receipt.evidence.map((entry) => entry.kind)).toEqual(["judged", "probed", "approved"]);
});

test("the graph root is read after the probes, so a node moved meanwhile is attested against its new root", async () => {
  const store = autoGraph().seed("600", { node: autoNode("600"), author: "new-owner" });
  await run(["graph", "close", "520", "--repo", REPO, ...RESOLUTION], store, {
    runProbes: async (probes) => {
      const seed = store.nodes.get("520");
      if (seed !== undefined) seed.parent = "600";
      return probes.map<ProbeResult>((probe) => ({ probe, state: "probed", outcome: "pass", observed: "exit 0", at: AT.toISOString() }));
    },
  });
  expect(store.closed[0].receipt.attestationFacts?.root).toEqual({ nodeId: "600", author: "new-owner" });
});

test("a refusal by the final gate surfaces the contract's own error, unwrapped", async () => {
  const failing: Partial<GraphCliDeps> = {
    runProbes: async (probes) => probes.map<ProbeResult>((probe) => ({ probe, state: "probed", outcome: "fail", observed: "exit 1", at: AT.toISOString() })),
  };
  const failed = await closeFailure(["520", ...RESOLUTION], autoGraph(), failing);
  expect(failed).toMatchObject({ code: "close-refused", exitCode: undefined });
  expect(failed.message).toBe("probe command:bun test||600|0 on node 520 ran and failed: exit 1");
  expect(failed.log).not.toContain("close");

  const mismatch = await closeFailure(["520", ...RESOLUTION, "--checkpoint", "cp-other"], autoGraph());
  expect(mismatch).toMatchObject({ code: "close-refused", exitCode: undefined });
  expect(mismatch.message).toBe("receipt names checkpoint cp-other, node 520 is gated by cp-520");

  // Closed by someone else while the probes ran: the fresh read refuses, without the CLI's pre-probe hint.
  const raced = autoGraph();
  const late = await closeFailure(["520", ...RESOLUTION], raced, {
    runProbes: async (probes) => {
      const seed = raced.nodes.get("520");
      if (seed !== undefined) seed.status = "closed";
      return probes.map<ProbeResult>((probe) => ({ probe, state: "probed", outcome: "pass", observed: "exit 0", at: AT.toISOString() }));
    },
  });
  expect(late).toMatchObject({ code: "node-closed", exitCode: undefined, message: "node 520 is already closed" });
  expect(raced.closed).toHaveLength(0);
});

test("close flags reach the receipt, and the installed runtime's hash reaches the tool stamp", async () => {
  const store = autoGraph();
  await run(
    ["graph", "close", "520", "--repo", REPO, ...RESOLUTION, "--gist", "the gist", "--identity", "someone", "--checkpoint", "cp-520"],
    store,
    { assertInstalledRuntime: async () => "hash123", describeTool: async (fromDevTree, hash) => `tool ${String(fromDevTree)} ${hash ?? "none"}` },
  );
  expect(store.closed[0].receipt).toMatchObject({
    gist: "the gist",
    closedBy: "someone",
    closedWith: "tool false hash123",
    resolution: "proposal body",
    ci: { checkRunId: "98765", headSha: "deadbeef" },
    at: AT.toISOString(),
  });
});

test("--propose checks the runtime and the node first, reads the body next, and runs no probe", async () => {
  const blank = await closeFailure(["530", "--propose", "--body-file", "b.md"], hitlGraph(), BLANK);
  expect(blank).toMatchObject({ exitCode: 1, message: "soma graph close --propose needs a non-empty --body or --body-file." });
  expect(blank.log).toEqual(["runtime", "readNode 530", "readTextFile"]);

  const store = hitlGraph();
  const { log, overrides } = recorded(store);
  expect(await run(["graph", "close", "530", "--propose", "--body", "x", "--repo", REPO], store, overrides)).toMatchInlineSnapshot(`
    "Posted proposal comment c1 on node 530 (the-metafactory/soma).
    url: https://github.test/c/c1

    The receipt is a 👍 on THIS comment from the graph root's author (§3.2). Once it is there:
      soma graph close 530 --proposal-comment c1"
  `);
  expect(log).toEqual(["runtime", "readNode 530", "postComment"]);
});
