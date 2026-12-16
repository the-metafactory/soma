import { afterEach, describe, expect, test } from "bun:test";
import { mkdir, mkdtemp, readFile, readdir, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { createHash } from "node:crypto";
import {
  errataClusterSlug, proposeFromCluster, readErrataLandingRegistry, runErrataTriage,
  type ErrataProposalDeps, type ErrataTriageDeps,
} from "../../src/flows/errata/errata";
import { proposalQuotesComplaint, type ErrataMemoryRuleVerdict, type ErrataProposalInput, type ErrataProposalVerdict } from "../../src/flows/errata/errata-classifier";
import { parseMemoryNote } from "../../src/memory/index";
import { proposalNodeSpec, readProposalFile } from "../../src/graph/index";
import { publishRunFinished, runLedgerSpoolPath } from "../../src/flows/goals/run-ledger";
import { loadSomaConfig } from "../../src/home/index";
import type { ExecutionRunFinishedEvent } from "@the-metafactory/myelin";
import type { ErrataCluster, ErrataEvent, ErrataPassedBy, ErrataRecord } from "../../src/flows/errata/types";
import type { SomaMemoryEvent } from "../../src/events/index";

const homes: string[] = [];
afterEach(async () => { await Promise.all(homes.splice(0).map((dir) => rm(dir, { recursive: true, force: true }))); });

const CLOSED_LOOPBACK = "nats://127.0.0.1:1";
const at = "2026-10-15T06:00:00.000Z";
const registry = { "the-metafactory/soma": 909 };

const check = { kind: "algorithm-verify", runId: "outline-empty-section", criterionId: "C3" } as const satisfies ErrataPassedBy;
const receipt: ErrataPassedBy = { kind: "close-receipt", repo: "the-metafactory/soma", nodeId: "848", receiptCommentId: "6177164346" };
/** The ref and checkpoint `soma graph file-proposal` will see for the `check` cluster below. */
const SLUG = "check-algorithm-verify-outline-empty-section-C3-d6aeed13f03b7215";
const complaint = "You said the outline was verified, but the Thursday section had no slot in it at all.";

const buildBrief: ErrataProposalVerdict = {
  proposal_kind: "deterministic-check",
  title: "Refuse an outline whose section is empty",
  defect: "An outline section reached the principal with nothing in it, and the pass reported the criterion as met.",
  check: "An Algorithm probe that reads the outline sections and fails when one holds neither a slot nor a draft.",
  deliverable: "A probe over the outline file, wired to the criterion it proves, that refuses an empty section.",
  criteria: [
    "The probe fails on an outline fixture whose section holds nothing.",
    "The probe passes on an outline whose every section has a slot or a draft.",
  ],
  reason: "Every one of these is caught by reading the file the pass already opened.",
  backendVersion: "test-cli-1",
};

const grilling: ErrataProposalVerdict = {
  proposal_kind: "reviewer-standard",
  title: "Settle what a section must hold before it counts as written",
  defect: "The work counted a heading with no content as a finished section, and nothing said that was wrong.",
  question: "Is an outline section written when it names a slot, when it names a slot and a draft, or only when you have approved it?",
  reason: "The rule is a judgement the principal owns, not a check.",
  backendVersion: "test-cli-1",
};

function member(id: string, overrides: Partial<ErrataRecord> = {}): ErrataRecord {
  return {
    id, status: "active", createdAt: "2026-10-15T05:00:00.000Z", sessionId: `session-${id}`, rejectedTurnUuid: `U-${id}`,
    rejectedAt: "2026-10-15T05:58:00.000Z", complaintAt: "2026-10-15T05:59:00.000Z", complaint, artifacts: ["src/goal-outline.ts"],
    passedBy: check, ...overrides,
  };
}

const cluster = (members: string[], key: ErrataCluster["key"] = { kind: "check", passedBy: check }): ErrataCluster =>
  ({ id: "EC1", key, errataIds: members, status: "ripe", createdAt: "2026-10-15T05:00:00.000Z" });

const created = (record: ErrataRecord): ErrataEvent => ({ kind: "created", record });
const clustered = (id: string, at2: string): ErrataEvent => ({ kind: "clustered", id, clusterId: "EC1", key: { kind: "check", passedBy: check }, at: at2 });
const proposed = (generation: number, at2: string): Extract<ErrataEvent, { kind: "proposed" }> =>
  ({ kind: "proposed", clusterId: "EC1", ref: `errata-${SLUG}-g${generation}`, generation, landing: "the-metafactory/soma", proposalKind: "deterministic-check", at: at2 });
const answered = (kind: "expired" | "dismissed" | "resolved", generation: number, at2: string): ErrataEvent =>
  ({ kind, clusterId: "EC1", ref: `errata-${SLUG}-g${generation}`, at: at2 });

/** In-memory ledger over a real soma-home, so committed files can be read back through file-proposal. */
async function harness(initial: ErrataEvent[], verdict: ErrataProposalVerdict | (() => ErrataProposalVerdict)) {
  const somaHome = await mkdtemp(join(tmpdir(), "soma-proposals-")); homes.push(somaHome);
  const events = [...initial];
  const inputs: ErrataProposalInput[] = [];
  const deps: ErrataProposalDeps = {
    somaHome, cluster: cluster(["E1"]), landing: registry, now: () => new Date(at),
    readLedger: async () => events,
    appendEvent: async (event) => { events.push(event); },
    readTurn: async (sessionId) => ({ sessionId, cwd: "/checkout/soma", excerpt: "Delivered: wrote the weekly outline and reported the section as complete." }),
    resolveRepo: async (cwd) => cwd === "/checkout/soma" ? "the-metafactory/soma" : undefined,
    classify: async (input) => {
      inputs.push(structuredClone(input));
      return typeof verdict === "function" ? verdict() : verdict;
    },
  };
  return { somaHome, events, inputs, deps, appended: () => events.slice(initial.length) };
}

async function proposalFiles(somaHome: string): Promise<string[]> {
  try { return (await readdir(join(somaHome, "proposals"))).sort(); }
  catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return [];
    throw error;
  }
}

describe("proposeFromCluster", () => {
  test("a ripe rejected-pass cluster mints one deterministic-check brief that file-proposal accepts", async () => {
    const { somaHome, deps, inputs, appended } = await harness([created(member("E1")), clustered("E1", "2026-10-15T05:00:00.000Z")], buildBrief);
    deps.members = [member("E1")];

    expect(await proposeFromCluster(deps)).toMatchObject({
      status: "proposed", ref: `errata-${SLUG}-g1`, envelopeRef: `soma:proposals/errata-${SLUG}-g1.md`, generation: 1, proposalKind: "deterministic-check",
    });
    expect(await proposalFiles(somaHome)).toEqual([`errata-${SLUG}-g1.md`]);

    // The read `soma graph file-proposal` performs on approve, not a copy of its schema.
    const proposal = await readProposalFile(somaHome, `errata-${SLUG}-g1`);
    expect(proposal.frontMatter).toEqual({
      proposal_kind: "deterministic-check", landing: "the-metafactory/soma", map_root: 909,
      title: buildBrief.title, checkpoint: `errata-${SLUG}`, cites: ["E1"],
    });
    expect(proposal.body).toContain("## Deliverable");
    expect(proposal.body).toContain("## Acceptance criteria");
    expect(proposal.body).toContain("An Algorithm probe");
    expect(proposal.body).toContain("Cites: E1.");
    expect(proposalNodeSpec(proposal)).toMatchObject({ kind: "build", autonomy: "propose", checkpointId: `errata-${SLUG}` });
    expect(proposalQuotesComplaint(`${proposal.frontMatter.title} ${proposal.body}`, [complaint])).toBe(false);
    expect(appended()).toEqual([{
      kind: "proposed", clusterId: "EC1", ref: `errata-${SLUG}-g1`, generation: 1, landing: "the-metafactory/soma", proposalKind: "deterministic-check", at,
    }]);

    // The draft reads the cluster, its check and the rejected turn; nothing of the home leaks in.
    expect(inputs).toHaveLength(1);
    expect(inputs[0]).toMatchObject({ cluster: "check-algorithm-verify-outline-empty-section-C3", landing: "the-metafactory/soma", privateStrings: [somaHome, "/checkout/soma"] });
    expect(inputs[0].members[0]).toMatchObject({ id: "E1", passedBy: "algorithm-verify outline-empty-section C3" });
    expect(inputs[0].sessions).toEqual([{ errataId: "E1", sessionId: "session-E1", excerpt: expect.stringContaining("Delivered:") }]);
    expect(JSON.stringify(appended()) + proposal.body).not.toContain("You said");
  });

  test("a judgement-call cluster is filed as a grilling question, not a build brief", async () => {
    const { somaHome, deps } = await harness([created(member("E1")), clustered("E1", "2026-10-15T05:00:00.000Z")], grilling);
    deps.members = [member("E1")];

    expect(await proposeFromCluster(deps)).toMatchObject({ status: "proposed", proposalKind: "reviewer-standard" });
    const proposal = await readProposalFile(somaHome, `errata-${SLUG}-g1`);
    expect(proposal.frontMatter.proposal_kind).toBe("reviewer-standard");
    expect(proposal.body).toContain("## Question");
    expect(proposal.body).toContain("Is an outline section written");
    expect(proposal.body).not.toContain("## Deliverable");
    expect(proposalNodeSpec(proposal)).toMatchObject({ kind: "grilling", autonomy: "approve" });
  });

  test("a cluster whose members share two Errata cites every one of them", async () => {
    const { somaHome, deps } = await harness([
      created(member("E1")), created(member("E2", { complaintAt: "2026-10-15T05:59:30.000Z" })),
      clustered("E1", "2026-10-15T05:00:00.000Z"), clustered("E2", "2026-10-15T06:00:00.000Z"),
    ], buildBrief);
    deps.cluster = cluster(["E1", "E2"]);
    deps.members = [member("E1"), member("E2", { complaintAt: "2026-10-15T05:59:30.000Z" })];

    await proposeFromCluster(deps);
    expect((await readProposalFile(somaHome, `errata-${SLUG}-g1`)).frontMatter.cites).toEqual(["E1", "E2"]);
  });

  test("a draft that carries more than 40 characters of a complaint is refused and writes nothing", async () => {
    const quoted = { ...buildBrief, defect: `${buildBrief.defect} ${complaint}` };
    const { somaHome, deps, appended } = await harness([created(member("E1")), clustered("E1", "2026-10-15T05:00:00.000Z")], quoted);
    deps.members = [member("E1")];

    await expect(proposeFromCluster(deps)).rejects.toThrow(/quotes a complaint/);
    expect(await proposalFiles(somaHome)).toEqual([]);
    expect(appended()).toEqual([]);
  });

  test("a draft naming a local path is refused", async () => {
    const leaked = { ...buildBrief, deliverable: "Read /checkout/soma/src/goal-outline.ts and refuse an empty section." };
    const { somaHome, deps } = await harness([created(member("E1")), clustered("E1", "2026-10-15T05:00:00.000Z")], leaked);
    deps.members = [member("E1")];

    await expect(proposeFromCluster(deps)).rejects.toThrow(/names a private path/);
    expect(await proposalFiles(somaHome)).toEqual([]);
  });

  test.each([
    "/vault/customer/outline.md", "C:\\private\\outline.md", "\\\\server\\private\\outline.md", "~/private/outline.md", "file:///vault/outline.md",
  ])("a draft naming an unlisted local path %s is refused", async (path) => {
    const leaked = { ...buildBrief, deliverable: `Read ${path} and refuse an empty section.` };
    const { somaHome, deps, appended } = await harness([created(member("E1")), clustered("E1", "2026-10-15T05:00:00.000Z")], leaked);
    deps.readTurn = async (sessionId) => ({ sessionId, cwd: "/checkout/soma", excerpt: `Delivered: Read ${path}` });

    await expect(proposeFromCluster(deps)).rejects.toThrow(/names a private path/);
    expect(await proposalFiles(somaHome)).toEqual([]);
    expect(appended()).toEqual([]);
  });

  test("relative repository paths and public links remain usable in a brief", async () => {
    const brief = { ...buildBrief, deliverable: "Read src/goal-outline.ts; follow https://example.com/docs/outline and refuse an empty section." };
    const { deps } = await harness([created(member("E1")), clustered("E1", "2026-10-15T05:00:00.000Z")], brief);
    expect(await proposeFromCluster(deps)).toMatchObject({ status: "proposed" });
  });

  test.each(["/correct", "GET /api", "GET /healthz"])("a brief naming %s remains usable", async (command) => {
    const brief = { ...buildBrief, deliverable: `Probe ${command} and refuse an empty section.` };
    const { deps } = await harness([created(member("E1")), clustered("E1", "2026-10-15T05:00:00.000Z")], brief);
    expect(await proposeFromCluster(deps)).toMatchObject({ status: "proposed" });
  });

  test("an unanswered proposal stays the only one: a second run writes nothing new", async () => {
    const seed = [created(member("E1")), clustered("E1", "2026-10-15T05:00:00.000Z"), proposed(1, "2026-10-15T05:30:00.000Z")];
    const { somaHome, deps, appended } = await harness(seed, buildBrief);
    deps.members = [member("E1")];

    expect(await proposeFromCluster(deps)).toEqual({ status: "waiting" });
    expect(appended()).toEqual([]);
    expect(await proposalFiles(somaHome)).toEqual([]);
  });

  test("a new Errata that joined while the proposal was open does not mint a generation either", async () => {
    const { somaHome, deps, appended } = await harness([
      created(member("E1")), created(member("E2")),
      clustered("E1", "2026-10-15T05:00:00.000Z"), proposed(1, "2026-10-15T05:30:00.000Z"), clustered("E2", "2026-10-15T05:40:00.000Z"),
    ], buildBrief);
    deps.cluster = cluster(["E1", "E2"]);
    deps.members = [member("E1"), member("E2")];

    expect(await proposeFromCluster(deps)).toEqual({ status: "waiting" });
    expect(appended()).toEqual([]);
    expect(await proposalFiles(somaHome)).toEqual([]);
  });

  test("a node-closed measurement event does not become an answer that releases another generation", async () => {
    const { deps, appended } = await harness([
      created(member("E1")), created(member("E2")),
      clustered("E1", "2026-10-15T05:00:00.000Z"), proposed(1, "2026-10-15T05:30:00.000Z"),
      { kind: "node-closed", clusterId: "EC1", ref: `errata-${SLUG}-g1`, at: "2026-10-15T06:00:00.000Z" },
      clustered("E2", "2026-10-16T05:00:00.000Z"),
    ], buildBrief);
    deps.cluster = cluster(["E1", "E2"]);
    deps.members = [member("E1"), member("E2")];
    expect(await proposeFromCluster(deps)).toEqual({ status: "waiting" });
    expect(appended()).toEqual([]);
  });

  test.each(["expired", "dismissed", "resolved"] as const)("a %s answer and a new Errata mint the next generation", async (kind) => {
    const { somaHome, deps, appended } = await harness([
      created(member("E1")), created(member("E2")),
      clustered("E1", "2026-10-15T05:00:00.000Z"), proposed(1, "2026-10-15T05:30:00.000Z"),
      answered(kind, 1, "2026-10-15T06:00:00.000Z"), clustered("E2", "2026-10-16T05:00:00.000Z"),
    ], buildBrief);
    deps.cluster = cluster(["E1", "E2"]);
    deps.members = [member("E1"), member("E2")];

    expect(await proposeFromCluster(deps)).toMatchObject({ status: "proposed", ref: `errata-${SLUG}-g2`, envelopeRef: `soma:proposals/errata-${SLUG}-g2.md`, generation: 2 });
    expect(await proposalFiles(somaHome)).toEqual([`errata-${SLUG}-g2.md`]);
    expect(appended().at(-1)).toMatchObject({ kind: "proposed", generation: 2, ref: `errata-${SLUG}-g2` });
    expect((await readProposalFile(somaHome, `errata-${SLUG}-g2`)).frontMatter.cites).toEqual(["E1", "E2"]);
  });

  test("an answer alone, with no Errata after it, proposes nothing", async () => {
    const { deps, appended } = await harness([
      created(member("E1")), clustered("E1", "2026-10-15T05:00:00.000Z"),
      proposed(1, "2026-10-15T05:30:00.000Z"), answered("expired", 1, "2026-10-15T06:00:00.000Z"),
    ], buildBrief);
    deps.members = [member("E1")];

    expect(await proposeFromCluster(deps)).toEqual({ status: "waiting" });
    expect(appended()).toEqual([]);
  });

  test("a close receipt names the landing repo without reading a transcript", async () => {
    const sessions: string[] = [];
    const { somaHome, deps, inputs } = await harness([created(member("E1", { passedBy: receipt })), clustered("E1", "2026-10-15T05:00:00.000Z")], buildBrief);
    deps.cluster = cluster(["E1"], { kind: "check", passedBy: receipt });
    deps.members = [member("E1", { passedBy: receipt })];
    deps.readTurn = async (sessionId) => { sessions.push(sessionId); return { sessionId, excerpt: "Delivered: nothing." }; };

    await proposeFromCluster(deps);
    expect(sessions).toEqual(["session-E1"]);
    expect(inputs[0]).toMatchObject({ landing: "the-metafactory/soma", members: [{ passedBy: "close-receipt the-metafactory/soma 848" }] });
    expect((await readProposalFile(somaHome, `errata-${errataClusterSlug({ kind: "check", passedBy: receipt })}-g1`)).frontMatter.landing).toBe("the-metafactory/soma");
  });
});

const memoryRule: ErrataMemoryRuleVerdict = {
  title: "Read the file before reporting a section complete",
  rule: "Report a document section as complete only after reading its content back.",
  recall_when: "Reporting that a written section or document is finished.",
  reason: "Each rejection followed a completion report nothing had checked.",
  backendVersion: "test-cli-1",
};

describe("proposeFromCluster with no repository (node #1283)", () => {
  const members = [member("E1"), member("E2", { complaintAt: "2026-10-18T05:59:00.000Z" })];
  const seed = [created(members[0]), created(members[1]), clustered("E1", "2026-10-15T05:00:00.000Z"), clustered("E2", "2026-10-15T05:10:00.000Z")];

  async function memoryHarness(initial: ErrataEvent[] = seed, rule: ErrataMemoryRuleVerdict = memoryRule) {
    const h = await harness(initial, buildBrief);
    h.deps.classify = async () => { throw new Error("A repo draft has no repo to land on."); };
    h.deps.cluster = cluster(["E1", "E2"]);
    h.deps.members = members;
    h.deps.resolveRepo = async () => undefined;
    h.deps.classifyMemoryRule = async () => rule;
    return h;
  }

  const memoryFiles = async (somaHome: string) => (await proposalFiles(somaHome)).includes("memory")
    ? readdir(join(somaHome, "proposals", "memory")) : [];

  test("writes the draft note, its evidence and its hash, and no memory note", async () => {
    const { somaHome, deps, appended } = await memoryHarness();
    const ref = `errata-${SLUG}-g1`;

    expect(await proposeFromCluster(deps)).toMatchObject({
      status: "memory-proposed", ref, envelopeRef: `soma:proposals/memory/${ref}.md`, generation: 1,
    });
    expect(await memoryFiles(somaHome)).toEqual([`${ref}.md`]);

    const text = await readFile(join(somaHome, "proposals", "memory", `${ref}.md`), "utf8");
    const frontMatter = Bun.YAML.parse(text.split("---\n")[1]) as Record<string, unknown>;
    const payload = text.slice(text.indexOf("~~~~markdown\n") + "~~~~markdown\n".length, text.lastIndexOf("~~~~"));
    const payloadHash = createHash("sha256").update(payload).digest("hex");
    expect(frontMatter).toMatchObject({
      landing: "memory", title: memoryRule.title, rule: memoryRule.rule, recall_when: memoryRule.recall_when,
      type: "procedural", trust: "assistant", payload_hash: payloadHash,
      errata: [{ id: "E1", complaint_date: "2026-10-15" }, { id: "E2", complaint_date: "2026-10-18" }],
    });
    expect(parseMemoryNote(payload)).toMatchObject({ type: "procedural", trust: "assistant", hook: memoryRule.recall_when });
    expect(text).not.toContain("You said");

    expect(appended()).toEqual([{ kind: "memory-proposed", clusterId: "EC1", ref, generation: 1, payloadHash, at }]);
    // Only the harness's in-memory ledger took an event: nothing was written under memory/.
    await expect(readdir(join(somaHome, "memory"))).rejects.toThrow(/ENOENT/);
  });

  test("a named but unregistered repository is still reported, not drafted", async () => {
    const { somaHome, deps, appended } = await memoryHarness();
    deps.resolveRepo = async () => "the-metafactory/cortex";
    deps.classifyMemoryRule = async () => { throw new Error("No memory draft for a named repo."); };

    expect(await proposeFromCluster(deps)).toEqual({ status: "unroutable", repo: "the-metafactory/cortex" });
    expect(await proposalFiles(somaHome)).toEqual([]);
    expect(appended()).toEqual([{ kind: "unroutable", clusterId: "EC1", repo: "the-metafactory/cortex", at }]);
  });

  test.each(["rule", "recall_when"] as const)("the preview fence contains a tilde run in %s", async (field) => {
    const { somaHome, deps } = await memoryHarness(seed, { ...memoryRule, [field]: "~~~~~~~" });
    await proposeFromCluster(deps);
    const text = await readFile(join(somaHome, "proposals", "memory", `errata-${SLUG}-g1.md`), "utf8");
    const opening = /^(~{4,})markdown\n/m.exec(text);
    if (opening?.index === undefined) throw new Error("Missing draft note fence.");
    const fence = opening[1];
    const start = opening.index + opening[0].length;
    const end = text.indexOf(`\n${fence}\n`, start);
    expect(end).toBeGreaterThan(start);
    const payload = text.slice(start, end + 1);
    expect(payload).toContain("\n~~~~~~~\n");
    expect(fence.length).toBeGreaterThan(7);
    const frontMatter = Bun.YAML.parse(text.split("---\n")[1]) as Record<string, unknown>;
    expect(frontMatter).toMatchObject({ payload_hash: createHash("sha256").update(payload).digest("hex") });
    expect(parseMemoryNote(payload)).toMatchObject({ type: "procedural", trust: "assistant" });
  });

  test("a second run writes nothing new, even after another Errata joins", async () => {
    const { somaHome, deps, appended } = await memoryHarness();
    await proposeFromCluster(deps);
    expect(await proposeFromCluster(deps)).toEqual({ status: "waiting" });
    expect(appended()).toHaveLength(1);
    expect(await memoryFiles(somaHome)).toHaveLength(1);

    const later = await memoryHarness([...seed, ...appended(), clustered("E2", "2026-10-19T05:00:00.000Z")]);
    expect(await proposeFromCluster(later.deps)).toEqual({ status: "waiting" });
  });

  test("an answered memory proposal and a newer Errata mint the next generation", async () => {
    const first = await memoryHarness();
    await proposeFromCluster(first.deps);
    const { deps } = await memoryHarness([
      ...seed, ...first.appended(), answered("dismissed", 1, "2026-10-16T05:00:00.000Z"), clustered("E2", "2026-10-17T05:00:00.000Z"),
    ]);
    expect(await proposeFromCluster(deps)).toMatchObject({ status: "memory-proposed", generation: 2 });
  });

  test("file-proposal refuses the memory proposal and files no node", async () => {
    const { somaHome, deps } = await memoryHarness();
    await proposeFromCluster(deps);
    await expect(readProposalFile(somaHome, `memory/errata-${SLUG}-g1`)).rejects.toThrow(/landing: must be owner\/repo/);
    await expect(readProposalFile(somaHome, `soma:proposals/memory/errata-${SLUG}-g1.md`)).rejects.toThrow(/landing: must be owner\/repo/);

    const child = Bun.spawn([process.execPath, resolve(import.meta.dir, "../../src/cli.ts"), "graph", "file-proposal", `memory/errata-${SLUG}-g1`], {
      env: { ...process.env, SOMA_HOME: somaHome }, stdout: "ignore", stderr: "pipe",
    });
    const stderr = await new Response(child.stderr).text();
    expect(await child.exited).toBe(1);
    expect(stderr).toContain("file-proposal refused");
  });

  test.each<[string, Partial<ErrataMemoryRuleVerdict>, RegExp]>([
    ["a quoted complaint", { rule: complaint }, /quotes a complaint/],
    ["an absolute path", { recall_when: "Editing /vault/customer/outline.md again." }, /names a private path/],
    ["the session working directory", { title: "Check /checkout/soma first" }, /names a private path/],
  ])("a draft carrying %s is refused and writes nothing", async (_name, override, error) => {
    const { somaHome, deps, appended } = await memoryHarness(seed, { ...memoryRule, ...override });
    await expect(proposeFromCluster(deps)).rejects.toThrow(error);
    expect(await proposalFiles(somaHome)).toEqual([]);
    expect(appended()).toEqual([]);
  });

  test("a draft naming the Soma home is refused", async () => {
    const { somaHome, deps } = await memoryHarness();
    deps.classifyMemoryRule = async () => ({ ...memoryRule, rule: `Read ${somaHome} before reporting.` });
    await expect(proposeFromCluster(deps)).rejects.toThrow(/names a private path/);
    expect(await proposalFiles(somaHome)).toEqual([]);
  });
});

describe("errataClusterSlug", () => {
  test("punctuation, accents and joined check fields do not alias distinct keys", () => {
    const pairs: [ErrataCluster["key"], ErrataCluster["key"]][] = [
      [{ kind: "artifact", path: "src/a-b.ts" }, { kind: "artifact", path: "src/a/b.ts" }],
      [{ kind: "theme", label: "Über" }, { kind: "theme", label: "Uber" }],
      [{ kind: "theme", label: "a..b" }, { kind: "theme", label: "a-b" }],
      [{ kind: "check", passedBy: { ...check, runId: "a-b", criterionId: "c" } },
        { kind: "check", passedBy: { ...check, runId: "a", criterionId: "b-c" } }],
    ];
    for (const [a, b] of pairs) expect(errataClusterSlug(a)).not.toBe(errataClusterSlug(b));
    expect(errataClusterSlug({ kind: "check", passedBy: {
      criterionId: check.criterionId, runId: check.runId, kind: check.kind,
    } })).toBe(SLUG);
  });

  test("a theme label is slugged to the ref alphabet, and a long one keeps its head and a hash", () => {
    expect(errataClusterSlug({ kind: "theme", label: "Skipped the probe" })).toBe("theme-Skipped-the-probe-132f4b1cfb1d40bf");
    expect(errataClusterSlug({ kind: "theme", label: "Über assumption, twice stated ✓" })).toBe("theme-Uber-assumption-twice-stated-6219f4a548c97432");

    const label = "very long label ".repeat(10).trim();
    const slug = errataClusterSlug({ kind: "theme", label });
    expect(slug.startsWith("theme-very-long-label")).toBe(true);
    expect(slug.length).toBeLessThanOrEqual(80);
    expect(slug).toMatch(/-[a-f0-9]{16}$/);
    expect(`errata-${slug}`).toMatch(/^errata-[A-Za-z0-9][A-Za-z0-9._-]*$/);
    expect(errataClusterSlug({ kind: "theme", label: `${label} twice` })).not.toBe(slug);
  });
});

describe("errata.landing registry", () => {
  test("config declares the registry, and a row outside the proposal grammar is refused", async () => {
    const somaHome = await mkdtemp(join(tmpdir(), "soma-landing-")); homes.push(somaHome);
    expect(await readErrataLandingRegistry(somaHome)).toEqual({});
    await writeFile(join(somaHome, "config.yaml"), "errata:\n  landing:\n    the-metafactory/soma: 909\n", "utf8");
    expect(await readErrataLandingRegistry(somaHome)).toEqual(registry);
    expect((await loadSomaConfig({ somaHome })).errata?.landing).toEqual(registry);
    await writeFile(join(somaHome, "config.yaml"), "errata:\n  landing:\n    two/segments/deep: 909\n", "utf8");
    await expect(readErrataLandingRegistry(somaHome)).rejects.toThrow(/Invalid errata\.landing entry/);
    await writeFile(join(somaHome, "config.yaml"), "errata:\n  landing:\n    the-metafactory/soma: zero\n", "utf8");
    await expect(readErrataLandingRegistry(somaHome)).rejects.toThrow(/Invalid Soma config/);
  });
});

/** Triage drives the envelope and the registry: promote one candidate, cluster it, propose it. */
async function triageHarness(overrides: Partial<ErrataTriageDeps> = {}) {
  const somaHome = await mkdtemp(join(tmpdir(), "soma-triage-proposal-")); homes.push(somaHome);
  const candidate: SomaMemoryEvent = {
    id: "evt-1", timestamp: at, substrate: "claude-code", kind: "feedback.candidate", summary: "Feedback candidate",
    metadata: { actor: "interactive", sessionId: "S1", transcriptPath: join(somaHome, "transcript.jsonl"), redactedExcerpt: complaint },
  };
  const reports: { resultRef?: string; proposalRefs?: readonly string[] }[] = [];
  const deps: ErrataTriageDeps = {
    somaHome, now: () => new Date(at), readEvents: async () => [candidate],
    classify: async () => ({ verdict: "promote", reason: "Rejects delivered output.", backendVersion: "test-cli-1" }),
    classifyTheme: async () => { throw new Error("A linked pass needs no theme."); },
    link: async () => ({
      status: "linked", warnings: [],
      errata: { sessionId: "S1", rejectedTurnUuid: "U1", rejectedAt: "2026-10-15T05:58:00.000Z", complaintAt: "2026-10-15T05:59:00.000Z", complaint, artifacts: ["src/goal-outline.ts"], passedBy: check },
    }),
    classifyProposal: async () => buildBrief,
    readTurn: async (sessionId) => ({ sessionId, cwd: "/checkout/soma", excerpt: "Delivered: wrote the weekly outline." }),
    resolveRepo: async (cwd) => cwd === "/checkout/soma" ? "the-metafactory/soma" : undefined,
    publishRun: async (report) => { reports.push(report); },
    ...overrides,
  };
  return { somaHome, candidate, deps, reports };
}

async function triageBacklog(count: number) {
  const h = await triageHarness({ landing: registry });
  const link = h.deps.link!;
  h.deps.readEvents = async () => Array.from({ length: count }, (_, i) => ({
    ...h.candidate, id: `evt-${i + 1}`,
    metadata: { ...h.candidate.metadata, sessionId: `S${i + 1}` },
  }));
  h.deps.link = async (candidate) => {
    const linked = await link(candidate);
    if (linked.status !== "linked") throw new Error("Expected linked fixture.");
    return { ...linked, errata: { ...linked.errata, sessionId: candidate.sessionId,
      passedBy: { ...check, runId: `${check.runId}-${candidate.sessionId}` } } };
  };
  const refs = Array.from({ length: count }, (_, i) => `errata-${errataClusterSlug({
    kind: "check", passedBy: { ...check, runId: `${check.runId}-S${i + 1}` },
  })}-g1`);
  return { ...h, refs };
}

describe("runErrataTriage proposals", () => {
  test("a legacy proposal ref is delivered as recorded without renaming or redrafting", async () => {
    const { somaHome, deps, reports } = await triageHarness({ landing: registry, readEvents: async () => [] });
    const legacyRef = "errata-check-algorithm-verify-outline-empty-section-C3-g1";
    const events: ErrataEvent[] = [created(member("E1")), clustered("E1", at), { ...proposed(1, at), ref: legacyRef }];
    const directory = join(somaHome, "memory", "STATE", "errata");
    await mkdir(directory, { recursive: true });
    await writeFile(join(directory, "ledger.jsonl"), events.map((event) => JSON.stringify(event)).join("\n") + "\n");
    await mkdir(join(somaHome, "proposals"));
    await writeFile(join(somaHome, "proposals", `${legacyRef}.md`), "Existing proposal bytes.\n");
    deps.classifyProposal = async () => { throw new Error("An open legacy proposal must not be redrafted."); };
    expect(await runErrataTriage(deps)).toMatchObject({ outcome: "succeeded", proposed: 0 });
    expect(reports[0].proposalRefs).toEqual([`soma:proposals/${legacyRef}.md`]);
    expect(await proposalFiles(somaHome)).toEqual([`${legacyRef}.md`]);
    expect(await readFile(join(somaHome, "proposals", `${legacyRef}.md`), "utf8")).toBe("Existing proposal bytes.\n");
    await runErrataTriage(deps);
    expect(reports[1].proposalRefs).toBeUndefined();
  });

  test("clusters with the same readable slug keep separate files, refs and delivery receipts", async () => {
    const { somaHome, deps, reports } = await triageHarness({ landing: registry, readEvents: async () => [] });
    const keys: ErrataCluster["key"][] = [
      { kind: "artifact", path: "src/a-b.ts" }, { kind: "artifact", path: "src/a/b.ts" },
    ];
    const events: ErrataEvent[] = keys.flatMap((key, index) => [0, 1].flatMap((offset) => {
      const id = `E${index * 2 + offset + 1}`;
      return [created(member(id, { passedBy: null })),
        { kind: "clustered", id, clusterId: `EC${index + 1}`, key, at }];
    }));
    const directory = join(somaHome, "memory", "STATE", "errata");
    await mkdir(directory, { recursive: true });
    await writeFile(join(directory, "ledger.jsonl"), events.map((event) => JSON.stringify(event)).join("\n") + "\n");
    deps.publishRun = async () => "disabled";
    expect(await runErrataTriage(deps)).toMatchObject({ outcome: "succeeded", proposed: 2 });
    const files = await proposalFiles(somaHome);
    expect(files).toHaveLength(2);
    const refs = keys.map((key) => `errata-${errataClusterSlug(key)}-g1`);
    expect((await readProposalFile(somaHome, refs[0])).frontMatter.cites).toEqual(["E1", "E2"]);
    expect((await readProposalFile(somaHome, refs[1])).frontMatter.cites).toEqual(["E3", "E4"]);

    // A receipt for the first proposal cannot acknowledge the second one.
    const deliveries = join(directory, "proposal-deliveries");
    await mkdir(deliveries);
    await writeFile(join(deliveries, `${refs[0]}.delivered`), "");
    deps.publishRun = async (report) => { reports.push(report); };
    expect(await runErrataTriage(deps)).toMatchObject({ outcome: "succeeded", proposed: 0 });
    expect(reports[0].proposalRefs).toEqual([`soma:proposals/${refs[1]}.md`]);
    expect((await readdir(deliveries)).sort()).toEqual(refs.map((ref) => `${ref}.delivered`).sort());
    await runErrataTriage(deps);
    expect(reports[1].proposalRefs).toBeUndefined();
    expect(await proposalFiles(somaHome)).toEqual(files);
  });

  test.each([false, true])("a pending notice survives a dissolved cluster (missing key: %s)", async (missingKey) => {
    const { somaHome, deps, reports } = await triageHarness({ landing: {}, readEvents: async () => [] });
    const events: ErrataEvent[] = [
      ...(missingKey ? [] : [created(member("E1")), clustered("E1", at),
        { kind: "dropped" as const, id: "E1", at }]),
      { kind: "unroutable", clusterId: "EC1", repo: "the-metafactory/soma", at },
      proposed(1, at),
    ];
    const directory = join(somaHome, "memory", "STATE", "errata");
    await mkdir(directory, { recursive: true });
    await writeFile(join(directory, "ledger.jsonl"), events.map((event) => JSON.stringify(event)).join("\n") + "\n");
    expect(await runErrataTriage(deps)).toMatchObject({ outcome: "succeeded", proposed: 0 });
    expect(reports[0].resultRef).toBe("soma:outputs/errata-unroutable-2026-10-15.md");
    expect(reports[0].proposalRefs).toEqual([`soma:proposals/errata-${SLUG}-g1.md`]);
    const summary = await readFile(join(somaHome, "outputs", "errata-unroutable-2026-10-15.md"), "utf8");
    expect(summary).toContain(missingKey ? "`EC1`" : `\`errata-${SLUG}\``);
    expect(summary).toContain("the-metafactory/soma");
    await runErrataTriage(deps);
    expect(reports[1].resultRef).toBeUndefined();
    expect(reports[1].proposalRefs).toBeUndefined();
  });

  test("a later commit failure leaves earlier proposals pending for the next successful run", async () => {
    const { somaHome, deps, reports, refs } = await triageBacklog(2);
    const obstruction = join(somaHome, "proposals", `${refs[1]}.md`);
    await mkdir(obstruction, { recursive: true });
    expect((await runErrataTriage(deps)).outcome).toBe("failed");
    const original = await readFile(join(somaHome, "proposals", `${refs[0]}.md`), "utf8");
    expect(reports[0].proposalRefs).toBeUndefined();

    await rm(obstruction, { recursive: true });
    expect(await runErrataTriage(deps)).toMatchObject({ outcome: "succeeded", proposed: 1 });
    expect(reports[1].proposalRefs).toEqual(refs.map((ref) => `soma:proposals/${ref}.md`));
    expect(await readFile(join(somaHome, "proposals", `${refs[0]}.md`), "utf8")).toBe(original);
    await runErrataTriage(deps);
    expect(reports[2].proposalRefs).toBeUndefined();
  });

  test("a report write failure leaves the committed proposal pending without redrafting", async () => {
    const { somaHome, deps, reports } = await triageHarness({ landing: registry });
    const obstruction = join(somaHome, "memory", "STATE", "errata", "triage-runs");
    await mkdir(join(obstruction, ".."), { recursive: true });
    await writeFile(obstruction, "block the report directory");
    expect(await runErrataTriage(deps)).toMatchObject({ outcome: "failed", proposed: 1 });
    expect(reports[0].proposalRefs).toBeUndefined();

    await rm(obstruction);
    deps.classifyProposal = async () => { throw new Error("Must not redraft a committed proposal."); };
    expect(await runErrataTriage(deps)).toMatchObject({ outcome: "succeeded", proposed: 0 });
    expect(reports[1].proposalRefs).toEqual([`soma:proposals/errata-${SLUG}-g1.md`]);
  });

  test("failure before spooling retains pending delivery across runs", async () => {
    const { somaHome, deps } = await triageHarness({ landing: registry, publishRun: undefined });
    deps.env = { SOMA_PRINCIPAL: "jc", SOMA_NATS_CREDS: join(somaHome, "missing.creds") };
    expect((await runErrataTriage(deps)).proposed).toBe(1);
    const events: ExecutionRunFinishedEvent[] = [];
    deps.env = { SOMA_PRINCIPAL: "jc" };
    deps.publishRunFinished = async (event) => { events.push(event); };
    expect((await runErrataTriage(deps)).proposed).toBe(0);
    expect(events[0].input.payload.proposal_refs).toEqual([`soma:proposals/errata-${SLUG}-g1.md`]);
    await runErrataTriage(deps);
    expect(events[1].input.payload.proposal_refs).toBeUndefined();
    expect(await proposalFiles(somaHome)).toEqual([`errata-${SLUG}-g1.md`]);
  });

  test("proposal planning is bounded and every plan finishes before any commit", async () => {
    const { somaHome, deps } = await triageBacklog(9);
    let active = 0;
    let peak = 0;
    let calls = 0;
    const filesDuringPlanning: string[][] = [];
    deps.classifyProposal = async () => {
      active++;
      peak = Math.max(peak, active);
      calls++;
      filesDuringPlanning.push(await proposalFiles(somaHome));
      await new Promise((resolve) => setTimeout(resolve, 10));
      active--;
      return buildBrief;
    };
    expect(await runErrataTriage(deps)).toMatchObject({ outcome: "succeeded", proposed: 9 });
    expect(calls).toBe(9);
    expect(peak).toBeGreaterThan(1);
    expect(peak).toBeLessThanOrEqual(3);
    expect(filesDuringPlanning.every((files) => files.length === 0)).toBe(true);
  });

  test("a refused plan settles in-flight workers and commits no part of the batch", async () => {
    const { somaHome, deps } = await triageBacklog(9);
    let active = 0;
    let calls = 0;
    deps.classifyProposal = async () => {
      const index = calls++;
      active++;
      try {
        await new Promise((resolve) => setTimeout(resolve, index === 0 ? 0 : 20));
        if (index === 0) throw new Error("Refuse the first draft.");
        return buildBrief;
      } finally { active--; }
    };
    expect((await runErrataTriage(deps)).outcome).toBe("failed");
    expect(active).toBe(0);
    expect(calls).toBe(3);
    expect(await proposalFiles(somaHome)).toEqual([]);
    expect(await readFile(join(somaHome, "memory", "STATE", "errata", "ledger.jsonl"), "utf8")).not.toContain('"kind":"proposed"');
  });

  test("overlapping jobs acknowledge a pending proposal only once", async () => {
    const { deps, reports } = await triageHarness({ landing: registry });
    await Promise.all([runErrataTriage(deps), runErrataTriage(deps)]);
    expect(reports.flatMap((report) => report.proposalRefs ?? [])).toEqual([`soma:proposals/errata-${SLUG}-g1.md`]);
  });

  test("disabled delivery leaves the proposal pending, and a throwing publisher does too", async () => {
    const { deps, reports } = await triageHarness({ landing: registry });
    deps.publishRun = async () => "disabled";
    expect((await runErrataTriage(deps)).proposed).toBe(1);
    deps.publishRun = async () => { throw new Error("Delivery unavailable."); };
    await expect(runErrataTriage(deps)).rejects.toThrow("Delivery unavailable.");
    deps.publishRun = async (report) => { reports.push(report); };
    expect((await runErrataTriage(deps)).proposed).toBe(0);
    expect(reports[0].proposalRefs).toEqual([`soma:proposals/errata-${SLUG}-g1.md`]);
  });

  test("a ripe cluster's ref rides the run envelope, and the next run carries nothing and writes nothing", async () => {
    const { somaHome, deps, reports } = await triageHarness({ landing: registry });

    expect(await runErrataTriage(deps)).toMatchObject({ outcome: "succeeded", promoted: 1, clustered: 1, ripe: 1, proposed: 1, unroutable: 0 });
    expect(await proposalFiles(somaHome)).toEqual([`errata-${SLUG}-g1.md`]);
    expect(reports[0]).toMatchObject({ proposalRefs: [`soma:proposals/errata-${SLUG}-g1.md`] });

    expect(await runErrataTriage(deps)).toMatchObject({ outcome: "succeeded", promoted: 0, proposed: 0, unroutable: 0 });
    expect(await proposalFiles(somaHome)).toEqual([`errata-${SLUG}-g1.md`]);
    expect(reports[1].proposalRefs).toBeUndefined();
  });

  test("myelin builds the envelope: proposal_refs are soma refs on a succeeded run", async () => {
    const { somaHome, deps } = await triageHarness({ landing: registry, publishRun: undefined });
    const events: ExecutionRunFinishedEvent[] = [];
    deps.env = { SOMA_PRINCIPAL: "jc" };
    deps.publishRunFinished = async (event) => { events.push(event); };

    expect((await runErrataTriage(deps)).outcome).toBe("succeeded");
    expect(await proposalFiles(somaHome)).toEqual([`errata-${SLUG}-g1.md`]);
    expect(events).toHaveLength(1);
    expect(events[0].input.payload).toMatchObject({
      ran: { kind: "job", ref: "errata-triage" }, outcome: "succeeded", proposal_refs: [`soma:proposals/errata-${SLUG}-g1.md`],
    });
    expect(JSON.stringify(events)).not.toContain(complaint);
  });

  test("a refused draft fails the run and writes nothing, so the next run still owes generation 1", async () => {
    const { somaHome, deps, reports } = await triageHarness({ landing: registry, classifyProposal: async () => { throw new Error("PRIVATE BACKEND FAILURE"); } });

    expect(await runErrataTriage(deps)).toMatchObject({ outcome: "failed", proposed: 0 });
    expect(await proposalFiles(somaHome)).toEqual([]);
    expect(reports[0].proposalRefs).toBeUndefined();
    const failed = await readFile(join(somaHome, "memory", "STATE", "errata", "ledger.jsonl"), "utf8");
    expect(failed).not.toContain('"kind":"proposed"');

    deps.classifyProposal = async () => buildBrief;
    expect(await runErrataTriage(deps)).toMatchObject({ outcome: "succeeded", proposed: 1 });
    expect(await proposalFiles(somaHome)).toEqual([`errata-${SLUG}-g1.md`]);
    expect(reports[1]).toMatchObject({ proposalRefs: [`soma:proposals/errata-${SLUG}-g1.md`] });
  });

  test("an unreachable bus spools the envelope, and the proposal file is still written once", async () => {
    const { somaHome, deps } = await triageHarness({ landing: registry, publishRun: undefined });
    deps.env = { SOMA_PRINCIPAL: "jc", SOMA_NATS_URL: CLOSED_LOOPBACK };

    expect((await runErrataTriage(deps)).proposed).toBe(1);
    const spool = (await readFile(runLedgerSpoolPath(somaHome), "utf8")).trim().split("\n").map((line) => JSON.parse(line) as { op: string; envelope?: { payload?: { proposal_refs?: string[] } } });
    expect(spool).toHaveLength(1);
    expect(spool[0]).toMatchObject({ op: "put", envelope: { payload: { proposal_refs: [`soma:proposals/errata-${SLUG}-g1.md`] } } });

    expect((await runErrataTriage(deps)).proposed).toBe(0);
    expect(await proposalFiles(somaHome)).toEqual([`errata-${SLUG}-g1.md`]);
    const delivered: ExecutionRunFinishedEvent[] = [];
    deps.publishRunFinished = async (event) => { delivered.push(event); };
    await runErrataTriage(deps);
    expect(delivered[0].input.payload.proposal_refs).toBeUndefined();
  });

  test("an unregistered landing repo is reported once, as a waiting result naming the repo", async () => {
    const { somaHome, deps, reports } = await triageHarness({ landing: { "the-metafactory/cortex": 12 } });

    expect(await runErrataTriage(deps)).toMatchObject({ outcome: "succeeded", proposed: 0, unroutable: 1, ripe: 1 });
    const filename = "errata-unroutable-2026-10-15.md";
    const report = await readFile(join(somaHome, "outputs", filename), "utf8");
    expect(reports[0]).toMatchObject({ resultRef: `soma:outputs/${filename}` });
    expect(reports[0].proposalRefs).toBeUndefined();
    expect(report).toContain(`\`errata-${SLUG}\``);
    expect(report).toContain("the-metafactory/soma");
    expect(report).not.toContain(complaint);
    const ledger = await readFile(join(somaHome, "memory", "STATE", "errata", "ledger.jsonl"), "utf8");
    expect(ledger).toContain('"kind":"unroutable"');
    expect(ledger.split('"kind":"unroutable"').length - 1).toBe(1);

    // Reported once: the next run appends nothing and offers no result again.
    expect(await runErrataTriage(deps)).toMatchObject({ outcome: "succeeded", unroutable: 0 });
    const repeated = await readFile(join(somaHome, "memory", "STATE", "errata", "ledger.jsonl"), "utf8");
    expect(repeated.split('"kind":"unroutable"').length - 1).toBe(1);
    expect(reports[1].resultRef).toBeUndefined();
  });

  test.each(["outputs", "summary", "run-report"])("an unroutable notice survives a blocked %s write", async (blocked) => {
    const { somaHome, deps, reports } = await triageHarness({ landing: {} });
    const obstruction = blocked === "outputs" ? join(somaHome, "outputs")
      : blocked === "summary" ? join(somaHome, "outputs", "errata-unroutable-2026-10-15.md")
        : join(somaHome, "memory", "STATE", "errata", "triage-runs");
    await mkdir(join(obstruction, ".."), { recursive: true });
    if (blocked === "summary") await mkdir(obstruction);
    else await writeFile(obstruction, "block the report write");
    expect((await runErrataTriage(deps)).outcome).toBe("failed");
    expect(reports[0].resultRef).toBeUndefined();

    await rm(obstruction, { recursive: true });
    deps.now = () => new Date("2026-10-16T06:00:00Z");
    deps.readTurn = async () => { throw new Error("Do not replan a committed unroutable cluster."); };
    expect(await runErrataTriage(deps)).toMatchObject({ outcome: "succeeded", unroutable: 0 });
    expect(reports[1].resultRef).toBe("soma:outputs/errata-unroutable-2026-10-16.md");
    expect(await readFile(join(somaHome, "outputs", "errata-unroutable-2026-10-16.md"), "utf8")).toContain("the-metafactory/soma");
    await runErrataTriage(deps);
    expect(reports[2].resultRef).toBeUndefined();
    const ledger = await readFile(join(somaHome, "memory", "STATE", "errata", "ledger.jsonl"), "utf8");
    expect(ledger.split('"kind":"unroutable"').length - 1).toBe(1);
  });

  test.each(["failed", "disabled", "throw"])("an unroutable notice survives %s publication", async (failure) => {
    const { somaHome, deps, reports } = await triageHarness({ landing: {} });
    deps.publishRun = async () => {
      if (failure === "throw") throw new Error("Delivery unavailable.");
      return failure === "failed" ? "failed" : "disabled";
    };
    if (failure === "throw") await expect(runErrataTriage(deps)).rejects.toThrow("Delivery unavailable.");
    else expect((await runErrataTriage(deps)).unroutable).toBe(1);

    deps.publishRun = async (report) => { reports.push(report); };
    expect(await runErrataTriage(deps)).toMatchObject({ outcome: "succeeded", unroutable: 0 });
    expect(reports[0].resultRef).toBe("soma:outputs/errata-unroutable-2026-10-15.md");
    expect(await readFile(join(somaHome, "outputs", "errata-unroutable-2026-10-15.md"), "utf8")).toContain("the-metafactory/soma");
    await runErrataTriage(deps);
    expect(reports[1].resultRef).toBeUndefined();
  });

  test("confirmed spooling acknowledges an unroutable notice and preserves its result envelope", async () => {
    const { somaHome, deps, reports } = await triageHarness({ landing: {}, publishRun: undefined });
    deps.env = { SOMA_PRINCIPAL: "jc", SOMA_NATS_URL: CLOSED_LOOPBACK };
    expect((await runErrataTriage(deps)).unroutable).toBe(1);
    const spool = (await readFile(runLedgerSpoolPath(somaHome), "utf8")).trim().split("\n").map((line) => JSON.parse(line));
    expect(spool).toHaveLength(1);
    expect(spool[0]).toMatchObject({ op: "put", envelope: { payload: { result_ref: "soma:outputs/errata-unroutable-2026-10-15.md" } } });
    deps.publishRun = async (report) => { reports.push(report); };
    await runErrataTriage(deps);
    expect(reports[0].resultRef).toBeUndefined();
  });

  test("recovery reports every unregistered repo and acknowledges each notice", async () => {
    const { somaHome, deps, reports } = await triageBacklog(2);
    deps.landing = {};
    deps.readTurn = async (sessionId) => ({ sessionId, cwd: `/checkout/${sessionId}`, excerpt: "Delivered an outline." });
    deps.resolveRepo = async (cwd) => cwd.endsWith("S1") ? "the-metafactory/soma" : "the-metafactory/cortex";
    deps.publishRun = async () => "failed";
    expect((await runErrataTriage(deps)).unroutable).toBe(2);
    deps.publishRun = async (report) => { reports.push(report); };
    expect((await runErrataTriage(deps)).unroutable).toBe(0);
    const text = await readFile(join(somaHome, "outputs", "errata-unroutable-2026-10-15.md"), "utf8");
    expect(text).toContain("the-metafactory/soma");
    expect(text).toContain("the-metafactory/cortex");
    expect(reports[0].resultRef).toBeDefined();
    await runErrataTriage(deps);
    expect(reports[1].resultRef).toBeUndefined();
  });

  test("a newer Errata creates a fresh unroutable notice after the earlier one was delivered", async () => {
    const { deps, reports, candidate } = await triageHarness({ landing: {} });
    expect((await runErrataTriage(deps)).unroutable).toBe(1);
    deps.now = () => new Date("2026-10-16T06:00:00Z");
    deps.readEvents = async () => [{ ...candidate, id: "evt-2" }];
    const link = deps.link!;
    deps.link = async (input) => {
      const linked = await link(input);
      if (linked.status !== "linked") throw new Error("Expected linked fixture.");
      return { ...linked, errata: { ...linked.errata, rejectedTurnUuid: "U2", complaintAt: "2026-10-16T05:00:00Z" } };
    };
    expect((await runErrataTriage(deps)).unroutable).toBe(1);
    expect(reports[1].resultRef).toBe("soma:outputs/errata-unroutable-2026-10-16.md");
    await runErrataTriage(deps);
    expect(reports[2].resultRef).toBeUndefined();
  });

  test("overlapping jobs deliver an unroutable notice only once", async () => {
    const { deps, reports } = await triageHarness({ landing: {} });
    await Promise.all([runErrataTriage(deps), runErrataTriage(deps)]);
    expect(reports.flatMap((report) => report.resultRef ? [report.resultRef] : [])).toEqual(["soma:outputs/errata-unroutable-2026-10-15.md"]);
  });

  test("registering a previously unroutable repo proposes without a new Errata", async () => {
    const { somaHome, deps, reports } = await triageHarness({ landing: undefined });
    expect(await runErrataTriage(deps)).toMatchObject({ outcome: "succeeded", promoted: 1, proposed: 0, unroutable: 1 });
    expect(await runErrataTriage(deps)).toMatchObject({ outcome: "succeeded", promoted: 0, proposed: 0, unroutable: 0 });
    await writeFile(join(somaHome, "config.yaml"), "errata:\n  landing:\n    the-metafactory/soma: 909\n", "utf8");

    expect(await runErrataTriage(deps)).toMatchObject({ outcome: "succeeded", promoted: 0, proposed: 1, unroutable: 0 });
    expect((await readProposalFile(somaHome, `errata-${SLUG}-g1`)).frontMatter.map_root).toBe(909);
    expect(reports[2].proposalRefs).toEqual([`soma:proposals/errata-${SLUG}-g1.md`]);
    expect(reports[2].resultRef).toBeUndefined();
    expect(await runErrataTriage(deps)).toMatchObject({ outcome: "succeeded", proposed: 0, unroutable: 0 });
    expect(reports[3].proposalRefs).toBeUndefined();
    const ledger = await readFile(join(somaHome, "memory", "STATE", "errata", "ledger.jsonl"), "utf8");
    expect(ledger.split('"kind":"unroutable"').length - 1).toBe(1);
    expect(ledger.split('"kind":"proposed"').length - 1).toBe(1);
  });

  test("a cluster no session can place yields a memory proposal, delivered once by ref", async () => {
    const { somaHome, deps, reports } = await triageHarness({ landing: registry, readTurn: async () => null, classifyMemoryRule: async () => memoryRule });

    expect(await runErrataTriage(deps)).toMatchObject({ outcome: "succeeded", proposed: 1, unroutable: 0 });
    expect(await readdir(join(somaHome, "proposals", "memory"))).toEqual([`errata-${SLUG}-g1.md`]);
    expect(reports[0].proposalRefs).toEqual([`soma:proposals/memory/errata-${SLUG}-g1.md`]);
    expect(reports[0].resultRef).toBeUndefined();

    expect(await runErrataTriage(deps)).toMatchObject({ outcome: "succeeded", proposed: 0, unroutable: 0 });
    expect(reports[1].proposalRefs).toBeUndefined();
    expect(await readdir(join(somaHome, "proposals", "memory"))).toEqual([`errata-${SLUG}-g1.md`]);
  });

  test.each(["published", "spooled"] as const)("a failed memory batch retains its proposal after the run report is %s", async (delivery) => {
    const { somaHome, deps, reports, refs } = await triageBacklog(2);
    deps.readTurn = async () => null;
    deps.classifyMemoryRule = async () => memoryRule;
    deps.publishRun = async (report) => { reports.push(report); return delivery; };
    const obstruction = join(somaHome, "proposals", "memory", `${refs[1]}.md`);
    await mkdir(obstruction, { recursive: true });

    expect(await runErrataTriage(deps)).toMatchObject({ outcome: "failed" });
    expect(reports[0]).toMatchObject({ outcome: "failed" });
    expect(reports[0].proposalRefs).toBeUndefined();
    const path = join(somaHome, "proposals", "memory", `${refs[0]}.md`);
    const original = await readFile(path, "utf8");
    await expect(readdir(join(somaHome, "memory", "STATE", "errata", "proposal-deliveries"))).rejects.toThrow(/ENOENT/);

    await rm(obstruction, { recursive: true });
    expect(await runErrataTriage(deps)).toMatchObject({ outcome: "succeeded", proposed: 1 });
    expect(reports[1].proposalRefs).toEqual(refs.map((ref) => `soma:proposals/memory/${ref}.md`));
    expect(await readFile(path, "utf8")).toBe(original);
    await runErrataTriage(deps);
    expect(reports[2].proposalRefs).toBeUndefined();
  });

  test.each(["published", "spooled"] as const)("a memory proposal survives a report write failure when publication is %s", async (delivery) => {
    const { somaHome, deps, reports } = await triageHarness({
      landing: registry, readTurn: async () => null, classifyMemoryRule: async () => memoryRule,
    });
    deps.publishRun = async (report) => { reports.push(report); return delivery; };
    const obstruction = join(somaHome, "memory", "STATE", "errata", "triage-runs");
    await mkdir(join(obstruction, ".."), { recursive: true });
    await writeFile(obstruction, "block the report directory");

    expect(await runErrataTriage(deps)).toMatchObject({ outcome: "failed", proposed: 1 });
    expect(reports[0]).toMatchObject({ outcome: "failed" });
    expect(reports[0].proposalRefs).toBeUndefined();
    await expect(readdir(join(somaHome, "memory", "STATE", "errata", "proposal-deliveries"))).rejects.toThrow(/ENOENT/);

    await rm(obstruction);
    deps.classifyMemoryRule = async () => { throw new Error("Must not redraft a committed proposal."); };
    expect(await runErrataTriage(deps)).toMatchObject({ outcome: "succeeded", proposed: 0 });
    expect(reports[1].proposalRefs).toEqual([`soma:proposals/memory/errata-${SLUG}-g1.md`]);
    await runErrataTriage(deps);
    expect(reports[2].proposalRefs).toBeUndefined();
  });

  test("a repo-less report from an earlier run is released into a memory proposal", async () => {
    const { somaHome, deps } = await triageHarness({ landing: registry, readEvents: async () => [], readTurn: async () => null, classifyMemoryRule: async () => memoryRule });
    const events: ErrataEvent[] = [created(member("E1")), clustered("E1", at), { kind: "unroutable", clusterId: "EC1", repo: null, at }];
    const directory = join(somaHome, "memory", "STATE", "errata");
    await mkdir(directory, { recursive: true });
    await writeFile(join(directory, "ledger.jsonl"), events.map((event) => JSON.stringify(event)).join("\n") + "\n");

    expect(await runErrataTriage(deps)).toMatchObject({ outcome: "succeeded", proposed: 1 });
    expect(await runErrataTriage(deps)).toMatchObject({ outcome: "succeeded", proposed: 0 });
  });

  test("the proposal stage reads the config registry when the caller injects none", async () => {
    const { somaHome, deps } = await triageHarness({ landing: undefined });
    await mkdir(somaHome, { recursive: true });
    await writeFile(join(somaHome, "config.yaml"), "errata:\n  landing:\n    the-metafactory/soma: 909\n", "utf8");

    expect((await runErrataTriage(deps)).proposed).toBe(1);
    expect(await proposalFiles(somaHome)).toEqual([`errata-${SLUG}-g1.md`]);
  });
});

describe("publishRunFinished proposalRefs", () => {
  const finished = {
    kind: "job", ref: "errata-triage", runId: "run-1", outcome: "succeeded",
    startedAt: "2026-10-15T06:00:00Z", endedAt: "2026-10-15T06:01:00Z",
  } as const;

  test("the funnel carries proposal_refs, and an empty list is not an envelope field", async () => {
    const somaHome = await mkdtemp(join(tmpdir(), "soma-refs-")); homes.push(somaHome);
    const payloads: ExecutionRunFinishedEvent["input"]["payload"][] = [];
    const options = { somaHome, substrate: "claude-code" as const, env: { SOMA_PRINCIPAL: "jc" } };
    const publish = async (event: ExecutionRunFinishedEvent) => { payloads.push(event.input.payload); };

    expect(await publishRunFinished({ ...finished, proposalRefs: [`soma:proposals/${SLUG}-g1.md`] }, { ...options, publish })).toBe("published");
    expect(payloads[0].proposal_refs).toEqual([`soma:proposals/${SLUG}-g1.md`]);
    expect(await publishRunFinished({ ...finished, proposalRefs: [] }, { ...options, publish })).toBe("published");
    expect(payloads[1].proposal_refs).toBeUndefined();
    expect(await publishRunFinished(finished, { ...options, publish })).toBe("published");
    expect(payloads[2].proposal_refs).toBeUndefined();
  });
});
