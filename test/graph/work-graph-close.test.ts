import { expect, test } from "bun:test";
import {
  WorkGraph,
  WorkGraphError,
  hashGatedNodeFields,
  type CloseEffects,
  type CloseOutcome,
  type CloseReceipt,
  type CloseRefusal,
  type CloseRequest,
  type ConfinementResult,
  type GraphStore,
  type NodeRef,
  type NodeState,
  type Probe,
  type ProbeRegistry,
  type ProbeResult,
  type Reaction,
  type WorkGraphNode,
} from "../../src/graph/index";
import { selectRatification } from "../../src/graph/work-graph-close";

// The close rules, tested through `WorkGraph.close` on typed outcomes (#1462).
// What `soma graph close` prints for each outcome is pinned in `test/cli-graph.test.ts`.

const AT = new Date("2026-12-22T09:00:00.000Z");
const PROBE: Probe = { type: "command", run: "check", timeoutSec: 60, expectExit: 0 };
const REGISTRY: ProbeRegistry = { status: "loaded", repo: "o/r", path: "/home/registry.json", commands: [], urlHosts: [] };
const CI = { checkRunId: "1", headSha: "abc" };

const AUTO: WorkGraphNode = { id: "7", title: "auto", autonomy: "auto", checkpointId: "cp-7", probes: [PROBE] };
const HITL: WorkGraphNode = { id: "7", title: "hitl", autonomy: "approve", checkpointId: "cp-7" };

type ClosingStore = Pick<GraphStore, "attestation" | "actingIdentity" | "checkConfinement" | "readNode" | "readComment" | "readCommentReactions" | "close">;

/** Node 7 below root 1, whose author is `owner`. `log` records every read, effect and write in order. */
class Closing implements ClosingStore {
  readonly attestation = "verifiable" as const;
  readonly log: string[] = [];
  readonly written: { receipt: CloseReceipt; hash: string | undefined }[] = [];
  status: "open" | "closed" = "open";
  parent = "1";
  reactions: Reaction[] = [];

  constructor(public node: WorkGraphNode) {}

  async actingIdentity(): Promise<string> { return "agent"; }
  async checkConfinement(): Promise<ConfinementResult> {
    return { checked: true, reachableIdentities: ["agent"], at: AT.toISOString(), probes: [] };
  }
  async readNode(ref: NodeRef): Promise<NodeState> {
    this.log.push(`read ${ref.id}`);
    const shared = { assignees: [], blockedBy: [], updatedAt: AT.toISOString(), typed: true };
    if (ref.id === "7") return { ...shared, ref, node: this.node, status: this.status, author: "agent", parent: { id: this.parent } };
    return { ...shared, ref, node: { ...HITL, id: ref.id }, status: "open", author: ref.id === "1" ? "owner" : `owner-of-${ref.id}` };
  }
  async readComment(ref: { id: string; nodeId: string }): Promise<{ id: string; nodeId: string; author: string }> {
    return { ...ref, author: "agent" };
  }
  async readCommentReactions(): Promise<Reaction[]> {
    this.log.push("reactions");
    return this.reactions;
  }
  async close(_ref: NodeRef, receipt: CloseReceipt, hash?: string): Promise<void> {
    this.log.push("write");
    this.written.push({ receipt, hash });
    this.status = "closed";
  }

  effects(overrides: Partial<CloseEffects> = {}): CloseEffects {
    return {
      assertRuntime: async () => { this.log.push("runtime"); return "hash"; },
      loadProbeRegistry: async () => { this.log.push("registry"); return REGISTRY; },
      probeCwd: () => "/repo",
      describeProbeTree: async (dir) => { this.log.push("describe"); return { dir, head: "abc1234", dirty: false }; },
      runProbes: async (probes, _registry, _cwd, { listCommands }) => {
        this.log.push("probes");
        return probes.map((probe) => (listCommands ? { probe, state: "specified" } : passed(probe)));
      },
      describeTool: async (hash) => `tool ${hash ?? "none"}`,
      now: () => AT,
      ...overrides,
    };
  }

  /** The request defaults to one that closes; a test names only what it changes. */
  async run(request: Partial<CloseRequest> = {}, overrides: Partial<CloseEffects> = {}): Promise<CloseOutcome> {
    const graph = new WorkGraph(this as unknown as GraphStore);
    return await graph.close({ id: "7" }, { readResolution: async () => "why it resolved", ci: CI, ...request }, this.effects(overrides));
  }

  async refusal(request: Partial<CloseRequest> = {}, overrides: Partial<CloseEffects> = {}): Promise<CloseRefusal> {
    const outcome = await this.run(request, overrides);
    if (outcome.status !== "refused") throw new Error(`expected a refusal, got ${outcome.status}`);
    expect(this.written).toEqual([]);
    return outcome.refusal;
  }
}

function passed(probe: Probe): ProbeResult {
  return { probe, state: "probed", outcome: "pass", observed: "exit 0", at: AT.toISOString(), cwd: "/repo" };
}

function failed(probe: Probe, observed: string): ProbeResult {
  return { probe, state: "probed", outcome: "fail", observed, at: AT.toISOString(), cwd: "/repo" };
}

function preview(outcome: CloseOutcome): Extract<CloseOutcome, { status: "preview" }> {
  if (outcome.status !== "preview") throw new Error(`expected a preview, got ${outcome.status}`);
  return outcome;
}

test("a close derives its receipt and binds the write to the node as it is stored", async () => {
  const closing = new Closing(AUTO);
  const outcome = await closing.run({ evidence: [{ kind: "judged", summary: "reviewed" }], gist: "g" });

  expect(outcome).toEqual({ status: "closed", receipt: closing.written[0].receipt });
  expect(closing.written[0].hash).toBe(hashGatedNodeFields(AUTO));
  expect(closing.written[0].receipt).toMatchObject({
    checkpointId: "cp-7",
    closedBy: "agent",
    closedWith: "tool hash",
    autonomy: "auto",
    resolution: "why it resolved",
    gist: "g",
    attestation: "unverified",
    evidence: [
      { kind: "judged", summary: "reviewed" },
      { kind: "probed", summary: "1/1 declared probes ran and passed", pointer: "HEAD abc1234 in /repo (clean)" },
    ],
  });
});

test("no caller closes on hand-written evidence of a kind that closes the node", async () => {
  for (const kind of ["probed", "tested"] as const) {
    const entry = { kind, summary: "trust me", pointer: "p" };
    expect(await new Closing(AUTO).refusal({ evidence: [entry, { kind: "judged", summary: "fine" }] })).toEqual({
      reason: "reserved-evidence", autonomy: "auto", reserved: ["probed", "tested"], supplied: [entry],
    });
  }
  expect(await new Closing(HITL).refusal({ evidence: [{ kind: "approved", summary: "trust me", pointer: "p" }] })).toMatchObject({
    reason: "reserved-evidence", autonomy: "approve", reserved: ["approved"],
  });
});

test("evidence changed after it was judged does not reach the receipt", async () => {
  const closing = new Closing(HITL);
  const entry: { kind: "judged" | "approved"; summary: string } = { kind: "judged", summary: "reviewed" };
  const evidence = [entry];
  await closing.run({ evidence }, {
    runProbes: async () => {
      entry.kind = "approved";
      evidence.push({ kind: "approved", summary: "late" });
      return [];
    },
  });
  expect(closing.written[0].receipt.evidence).toEqual([{ kind: "judged", summary: "reviewed" }]);
});

test("every refusal that needs no probe comes before the probes, in a fixed order", async () => {
  const unreadable = async (): Promise<string> => { throw new Error("ENOENT"); };
  const reserved = [{ kind: "tested" as const, summary: "s", pointer: "p" }];
  const crowded: WorkGraphNode = { ...AUTO, probes: Array.from({ length: 60 }, () => PROBE) as [Probe, ...Probe[]] };
  // Each case also fails every later rule it can, so the reason names the winner.
  const cases: [Closing, Partial<CloseRequest>, CloseRefusal["reason"]][] = [
    [Object.assign(new Closing(crowded), { status: "closed" as const }), { evidence: reserved, readResolution: unreadable }, "node-closed"],
    [new Closing(crowded), { evidence: reserved, readResolution: unreadable }, "reserved-evidence"],
    [new Closing(crowded), { readResolution: unreadable }, "resolution-unreadable"],
    [new Closing(crowded), { readResolution: async () => " \n " }, "resolution-empty"],
    [new Closing(crowded), { readResolution: undefined }, "receipt-too-large"],
    [new Closing(AUTO), { readResolution: undefined }, "resolution-missing"],
  ];
  for (const [closing, request, reason] of cases) {
    expect((await closing.refusal(request)).reason).toBe(reason);
    expect(closing.log).toEqual(["runtime", "read 7"]);
  }
});

test("the size refusal carries the numbers a caller needs to explain it", async () => {
  expect(await new Closing(AUTO).refusal({ readResolution: async () => "p".repeat(70_000) })).toEqual({
    reason: "receipt-too-large", estimatedChars: 74_500, budget: 60_000, limit: 65_536, probeCount: 1, resolutionChars: 70_000,
  });
});

test("a runtime that may not close throws before the node is read", async () => {
  const closing = new Closing(AUTO);
  const run = closing.run({}, { assertRuntime: async () => { throw new Error("stale runtime"); } });
  await expect(run).rejects.toThrow("stale runtime");
  expect(closing.log).toEqual([]);
});

test("probes the registry refused and probes that escaped the tree are reported apart", async () => {
  const escaping: Probe = { type: "git-ref-exists", ref: "HEAD", repo: "/elsewhere" };
  const closing = new Closing({ ...AUTO, probes: [PROBE, escaping] });
  const { runProbes } = await import("../../src/graph/index");
  const real: Partial<CloseEffects> = { runProbes: async (probes, registry, cwd, options) => await runProbes(probes, { registry, cwd, ...options }) };
  const refusal = await closing.refusal({}, real);
  if (refusal.reason !== "probes-blocked") throw new Error(refusal.reason);
  expect(refusal.probeCount).toBe(2);
  expect(refusal.unauthorised).toHaveLength(1);
  expect(refusal.unauthorised[0]).toContain("/home/registry.json");
  expect(refusal.escaped).toHaveLength(1);
  expect(refusal.escaped[0]).toContain("/elsewhere");

  // A preview reports the same facts and still shows the receipt.
  expect(preview(await closing.run({ preview: "list-commands" }, real))).toMatchObject({
    unauthorised: 1, registryPath: "/home/registry.json", listed: [], verdict: { accepted: false },
  });
});

test("the final gate refuses with the contract's error, against a fresh read of the node", async () => {
  const failing = await new Closing(AUTO).refusal({}, { runProbes: async (probes) => probes.map((probe) => failed(probe, "exit 1")) });
  if (failing.reason !== "not-closable") throw new Error(failing.reason);
  expect(failing.error).toBeInstanceOf(WorkGraphError);
  expect(failing.error).toMatchObject({ code: "close-refused" });
  expect(failing.error.message).toContain("ran and failed: exit 1");

  expect(await new Closing(AUTO).refusal({ checkpointId: "cp-other" })).toMatchObject({ reason: "not-closable" });
  expect(await new Closing(AUTO).refusal({ ci: undefined })).toMatchObject({ reason: "not-closable" });

  // The probes a runner leaves out count as never run.
  expect(await new Closing(AUTO).refusal({}, { runProbes: async () => [] })).toMatchObject({ reason: "not-closable" });

  // A probe declared while the probes ran was never run, so the close it would have gated refuses.
  const edited = new Closing(AUTO);
  expect(await edited.refusal({}, {
    runProbes: async (probes) => {
      edited.node = { ...AUTO, probes: [PROBE, { ...PROBE, run: "added" }] };
      return probes.map(passed);
    },
  })).toMatchObject({ reason: "not-closable", error: { code: "close-refused" } });

  const raced = new Closing(AUTO);
  expect(await raced.refusal({}, {
    runProbes: async (probes) => { raced.status = "closed"; return probes.map(passed); },
  })).toMatchObject({ reason: "not-closable", error: { code: "node-closed" } });
});

test("the graph root is read after the probes, so a moved node is attested against its new root", async () => {
  const closing = new Closing(AUTO);
  await closing.run({}, { runProbes: async (probes) => { closing.parent = "2"; return probes.map(passed); } });
  expect(closing.written[0].receipt.attestationFacts?.root).toEqual({ nodeId: "2", author: "owner-of-2" });
});

test("a ratified proposal stands in for the resolution and makes the receipt verified", async () => {
  const closing = new Closing(HITL);
  closing.reactions = [{ id: "r1", content: "+1", author: "owner" }];
  await closing.run({ readResolution: undefined, proposalCommentId: "c1" });
  expect(closing.written[0].receipt).toMatchObject({
    attestation: "verified",
    evidence: [{ kind: "approved", summary: "ratified by owner via reaction on proposal comment c1", pointer: "comment:c1" }],
  });
});

test("the root author's 👎 vetoes a close and a preview, after the probes and over anyone's 👍", async () => {
  for (const mode of [undefined, "list-commands"] as const) {
    const closing = new Closing(AUTO);
    closing.reactions = [{ id: "r1", content: "-1", author: "owner" }, { id: "r2", content: "+1", author: "stranger" }];
    expect(await closing.refusal({ proposalCommentId: "c1", ...(mode === undefined ? {} : { preview: mode }) })).toEqual({
      reason: "vetoed", by: "owner", proposalCommentId: "c1",
    });
    expect(closing.log).toEqual(["runtime", "read 7", "registry", "describe", "probes", "read 7", "read 1", "reactions"]);
  }
});

test("a 👎 from anyone but the root author refuses nothing", async () => {
  const closing = new Closing(HITL);
  closing.reactions = [{ id: "r1", content: "-1", author: "stranger" }];
  expect((await closing.run({ proposalCommentId: "c1" })).status).toBe("closed");
});

test("a preview writes nothing and never reports a listed probe as passed", async () => {
  const closing = new Closing(AUTO);
  const listed = preview(await closing.run({ preview: "list-commands" }));
  expect(listed.verdict).toEqual({ accepted: true });
  expect(listed.listed).toEqual([{ probe: PROBE, dir: "/repo" }]);
  expect(listed.receipt.probeResults).toEqual([{ probe: PROBE, state: "specified" }]);
  expect(listed.receipt.evidence).toEqual([]);

  const ran = preview(await closing.run({ preview: "run-commands" }));
  expect(ran.listed).toEqual([]);
  expect(ran.receipt.evidence.map((entry) => entry.kind)).toEqual(["probed"]);
  expect(closing.written).toEqual([]);
});

test("a preview reports a missing resolution in its verdict rather than refusing", async () => {
  const outcome = preview(await new Closing(AUTO).run({ preview: "list-commands", readResolution: undefined }));
  expect(outcome.verdict).toMatchObject({ accepted: false, message: expect.stringContaining("without a resolution") });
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
