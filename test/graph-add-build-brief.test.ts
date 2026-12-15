import { expect, test } from "bun:test";
import { parseGraphArgs, runGraphCli } from "../src/cli/graph";
import { buildBriefMissing, declaredRepositories, renderCloseReceipt, type GraphStore, type NodeState } from "../src/graph/index";
import { walkFakeSubtree } from "./fixtures/work-graph-fixtures";

const REPO = { forge: "github", host: "github.com", path: "the-metafactory/soma" } as const;
const READY = "## Deliverable\nReport readiness.\n\n## Acceptance criteria\n- Audit reports gaps.\n\nLive probe: soma graph audit 1\n";

function state(id: string, body: string | undefined, kind: string | undefined = "build"): NodeState {
  return {
    ref: { id },
    node: { id, title: `Brief ${id}`, autonomy: "propose", checkpointId: `cp-${id}`, ...(kind === undefined ? {} : { kind }) },
    status: "open",
    updatedAt: "2026-10-14T10:00:00Z",
    assignees: [],
    blockedBy: [],
    author: "ivy-agent",
    typed: true,
    ...(body === undefined ? {} : { body }),
  };
}

function fixture(...children: NodeState[]) {
  const root = state("1", "Map destination", "map");
  const nodes = new Map([root, ...children.map((child) => ({ ...child, parent: child.parent ?? { id: "1" } }))].map((node) => [node.ref.id, node]));
  const lookup = (id: string): NodeState => {
    const node = nodes.get(id);
    if (node === undefined) throw new Error(`No fixture node ${id}`);
    return node;
  };
  const unsupported = async (): Promise<never> => { throw new Error("Unexpected store operation"); };
  const store: GraphStore = {
    attestation: "unverified",
    actingIdentity: async () => "ivy-agent",
    checkConfinement: unsupported,
    listNodesByLabel: async () => [],
    createNode: async (spec, _rehome, options) => {
      const id = "900";
      nodes.set(id, {
        ...state(id, spec.body, spec.kind), node: { ...spec, id },
        ...(options?.detached === true || spec.parent === undefined ? {} : { parent: spec.parent }),
      });
      return { id };
    },
    attachToParent: async (child, parent) => { lookup(child.id).parent = parent; },
    addBlockingEdge: unsupported,
    readNode: async (ref) => lookup(ref.id),
    readSubtree: async (rootRef) => walkFakeSubtree(
      rootRef,
      (id) => [...nodes.values()].filter((node) => node.parent?.id === id).map((node) => node.ref.id),
      async (ref) => lookup(ref.id),
    ),
    claim: unsupported,
    release: unsupported,
    postComment: unsupported,
    readComment: unsupported,
    readCommentReactions: unsupported,
    listComments: async (ref) => [{
      id: `receipt-${ref.id}`,
      author: "ivy-agent",
      body: renderCloseReceipt({
        checkpointId: `cp-${ref.id}`, closedBy: "ivy-agent", at: "2026-10-07T10:00:00Z",
        evidence: [{ kind: "tested", summary: "passed" }], probeResults: [], attestation: "unverified",
      }),
    }],
    readRawBody: async (ref) => lookup(ref.id).body ?? "",
    writeRawBody: unsupported,
    close: unsupported,
  };
  return async (args: string[]) => runGraphCli(parseGraphArgs(["graph", ...args, "--repo", REPO.path]), {
    createStore: () => store,
    resolveRepo: async () => REPO,
    assertInstalledRuntime: async () => undefined,
    listProbeRegistryEntries: async () => ({ status: "absent", path: "/home/.soma/policy/probe-registry.json" }),
  });
}

function findings(output: string): unknown {
  return (JSON.parse(output) as { buildBriefNotReady: unknown }).buildBriefNotReady;
}

test("shared brief readiness includes the section-scoped Live probe requirement last", () => {
  expect(buildBriefMissing(READY)).toEqual([]);
  expect(buildBriefMissing("[NEEDS CLARIFICATION]")).toEqual([
    "## Deliverable", "## Acceptance criteria", "[NEEDS CLARIFICATION]", "Live probe",
  ]);
  expect(buildBriefMissing("## Deliverable\nLive probe: soma graph audit 1\n\n## Acceptance criteria\nLive probe: \t\n"))
    .toEqual(["Live probe"]);
});

test("audit reports an open build brief missing Acceptance criteria in JSON and text", async () => {
  const run = fixture(state("2", "## Deliverable\nReport readiness.\n"));
  expect(findings(await run(["audit", "1", "--json"]))).toEqual([
    { id: "2", missing: ["## Acceptance criteria", "Live probe"] },
  ]);
  const text = await run(["audit", "1"]);
  expect(text).toContain("build-brief-not-ready");
  expect(text).toContain("2 Brief 2");
  expect(text).toContain("## Acceptance criteria");
  expect(text).not.toContain("Clean:");
});

test("audit names a literal clarification marker anywhere in an open build body", async () => {
  const run = fixture(state("2", `${READY}\n[NEEDS CLARIFICATION]\n`));
  expect(findings(await run(["audit", "1", "--json"]))).toEqual([
    { id: "2", missing: ["[NEEDS CLARIFICATION]"] },
  ]);
  expect(await run(["audit", "1"])).toContain("[NEEDS CLARIFICATION]");
});

test("audit reports an open build brief missing Deliverable in JSON and text", async () => {
  const run = fixture(state("2", "## Acceptance criteria\n- Audit reports gaps.\nLive probe: soma graph audit 1\n"));
  expect(findings(await run(["audit", "1", "--json"]))).toEqual([
    { id: "2", missing: ["## Deliverable"] },
  ]);
  expect(await run(["audit", "1"])).toContain("## Deliverable");
});

test("audit reports every incomplete open build, including descendants of a closed node", async () => {
  const run = fixture(
    { ...state("4", "", "task"), status: "closed" },
    { ...state("2", undefined), parent: { id: "4" } },
    state("3", "[NEEDS CLARIFICATION]"),
  );
  expect(findings(await run(["audit", "1", "--json"]))).toEqual([
    { id: "2", missing: ["## Deliverable", "## Acceptance criteria", "Live probe"] },
    { id: "3", missing: ["## Deliverable", "## Acceptance criteria", "[NEEDS CLARIFICATION]", "Live probe"] },
  ]);
});

test("audit excludes closed builds and every other kind with the same incomplete body", async () => {
  const body = "[NEEDS CLARIFICATION]";
  const otherKinds = ["grilling", "research", "task", "prototype", "custom"].map((kind, index) => state(String(index + 3), body, kind));
  const noKind = state("8", body);
  delete noKind.node.kind;
  const run = fixture({ ...state("2", body), status: "closed" }, ...otherKinds, noKind);
  expect(findings(await run(["audit", "1", "--json"]))).toEqual([]);
  expect(await run(["audit", "1"])).toContain("Clean:");
});

test("a ready open build keeps audit clean even when its criteria are vague", async () => {
  const run = fixture(state("2", "## Deliverable\r\n\r\n## Acceptance criteria\t\r\n[needs clarification]\r\nTBD\r\nLive probe:\t /verify-soma\t\r\n"));
  expect(findings(await run(["audit", "1", "--json"]))).toEqual([]);
  expect(await run(["audit", "1"])).toContain("Clean:");
});

test("audit accepts a nonempty Live probe under Acceptance criteria in full and scoped output", async () => {
  const run = fixture(state("2", READY));
  for (const scope of [[], ["--scope", "build-brief-not-ready"]]) {
    expect(findings(await run(["audit", "1", ...scope, "--json"]))).toEqual([]);
    expect(await run(["audit", "1", ...scope])).not.toContain("2 Brief 2");
  }
});

test.each([
  ["absent", ""],
  ["empty", "Live probe:"],
  ["spaces and tabs only", "Live probe: \t  \r\n"],
  ["text only on the next line", "Live probe: \t\nRun soma graph audit 1"],
  ["in another H2 section", "## Touches\nLive probe: soma graph audit 1"],
  ["after an H1 boundary", "# Appendix\nLive probe: soma graph audit 1"],
  ["inline mention", "See Live probe: soma graph audit 1"],
  ["list item", "- Live probe: soma graph audit 1"],
])("audit reports a Live probe that is %s in JSON and text", async (_name, suffix) => {
  const body = `${READY.slice(0, READY.indexOf("Live probe:"))}${suffix}`;
  const run = fixture(state("2", body));
  for (const scope of [[], ["--scope", "build-brief-not-ready"]]) {
    expect(findings(await run(["audit", "1", ...scope, "--json"]))).toEqual([
      { id: "2", missing: ["Live probe"] },
    ]);
    expect(await run(["audit", "1", ...scope])).toMatch(/^- 2 Brief 2 .* — Live probe$/m);
  }
});

test("audit ignores a Live probe before Acceptance criteria", async () => {
  const body = "## Deliverable\nLive probe: soma graph audit 1\n\n## Acceptance criteria\n- Audit reports gaps.\n";
  const run = fixture(state("2", body));
  expect(findings(await run(["audit", "1", "--json"]))).toEqual([
    { id: "2", missing: ["Live probe"] },
  ]);
  expect(await run(["audit", "1"])).toMatch(/^- 2 Brief 2 .* — Live probe$/m);
});

test("audit checks headings as whole lines and only the literal clarification marker", async () => {
  const run = fixture(state("2", "Mention ## Deliverable\n### Acceptance criteria\n[needs clarification]"));
  expect(findings(await run(["audit", "1", "--json"]))).toEqual([
    { id: "2", missing: ["## Deliverable", "## Acceptance criteria", "Live probe"] },
  ]);
});

test("audit checks a standalone open build root too", async () => {
  const run = fixture(state("2", ""));
  expect(findings(await run(["audit", "2", "--json"]))).toEqual([
    { id: "2", missing: ["## Deliverable", "## Acceptance criteria", "Live probe"] },
  ]);
});

const ADD = ["add", "1", "--title", "New node", "--autonomy", "propose", "--checkpoint", "cp-new", "--json"];

test.each([
  { name: "no body", body: undefined, missing: "## Deliverable, ## Acceptance criteria" },
  { name: "no Deliverable", body: "## Acceptance criteria\n- x", missing: "## Deliverable" },
  { name: "no Acceptance criteria", body: "## Deliverable\nx", missing: "## Acceptance criteria" },
  { name: "the marker", body: `${READY}\n[NEEDS CLARIFICATION]`, missing: "[NEEDS CLARIFICATION]" },
  { name: "other headings", body: "## Proposed work\nx\n\n## Acceptance\ny", missing: "## Deliverable, ## Acceptance criteria" },
])("graph add refuses a build node with $name and files nothing", async ({ body, missing }) => {
  const run = fixture();
  await expect(run([...ADD, "--kind", "build", ...(body === undefined ? [] : ["--body", body])]))
    .rejects.toThrow(`soma graph add refused: build-brief-not-ready — ${missing}`);
  await expect(run(["node", "900", "--json"])).rejects.toThrow("No fixture node 900");
});

test("graph add reads the build kind as the runtime normalises it", async () => {
  await expect(fixture()([...ADD, "--kind", " Build ", "--body", "x"])).rejects.toThrow("build-brief-not-ready");
});

test("graph add files a build node with both headings and no Live probe, which audit reports", async () => {
  const run = fixture();
  await run([...ADD, "--kind", "build", "--body", "## Deliverable\nx\n\n## Acceptance criteria\n- y"]);
  expect(findings(await run(["audit", "1", "--json"]))).toEqual([{ id: "900", missing: ["Live probe"] }]);
});

test.each(["task", "grilling", "research"])("graph add checks only the marker for a %s node", async (kind) => {
  const accepted = fixture();
  expect(JSON.parse(await accepted([...ADD, "--kind", kind, "--body", "A question."]))).toMatchObject({ node: "900" });
  await expect(fixture()([...ADD, "--kind", kind, "--body", "[NEEDS CLARIFICATION]"]))
    .rejects.toThrow("soma graph add refused: build-brief-not-ready — [NEEDS CLARIFICATION]");
});

const touches = (repository: string): string => `${READY}\n## Touches\n\nRepository: ${repository}\n`;
const FOREIGN = "the-metafactory/soma-pstack";
const MISMATCH = "soma graph add refused: repository-mismatch";

test("declared repositories are the Repository lines under Touches only", () => {
  expect(declaredRepositories(touches("the-metafactory/soma."))).toEqual(["the-metafactory/soma"]);
  expect(declaredRepositories(touches("`the-metafactory/soma-pstack` (new)"))).toEqual([FOREIGN]);
  expect(declaredRepositories(`## Touches\n\n   Repository: ${FOREIGN}\n`)).toEqual([FOREIGN]);
  expect(declaredRepositories(`## Touches\n\n    Repository: ${FOREIGN}\n`)).toEqual([]);
});

test.each([
  ["an indented paragraph continuation", `Files change here.\n    Repository: ${FOREIGN}`],
  ["a continuation after a hard line break", `Files change here.  \n\tRepository: ${FOREIGN}`],
  ["a lazy continuation of a list item", `- src/graph\n    Repository: ${FOREIGN}`],
  ["a later paragraph of a list item", `- src/graph\n\n  Repository: ${FOREIGN}`],
  ["an HTML paragraph", `<p>\nRepository: ${FOREIGN}\n</p>`],
  ["a one-line HTML paragraph", `<p>Repository: ${FOREIGN}</p>`],
  ["an HTML paragraph with > in an attribute", `<p title="a > b">Repository: ${FOREIGN}</p>`],
  ["an HTML paragraph with a comment opener in an attribute", `<p title="<!--">Repository: ${FOREIGN}</p>`],
  ["an HTML paragraph with a code tag in an attribute", `<p title='<pre>'>Repository: ${FOREIGN}</p>`],
  ["a line after a stray end tag", `</div>Repository: ${FOREIGN}`],
  ["an HTML block after a comment", `<!-- note --> Repository: ${FOREIGN}`],
  ["a line after the end of an element an earlier block opened", `<div>\n\n<p>Notes </div>Repository: ${FOREIGN}</p>`],
  ["a line after a stray paragraph end tag", `<div>Notes </p>Repository: ${FOREIGN}</div>`],
])("a Repository line in %s is declared", (_name, touched) => {
  expect(declaredRepositories(`## Touches\n\n${touched}\n`)).toEqual([FOREIGN]);
});

test.each([
  ["an indented code block", `Files change here.\n\n    Repository: ${FOREIGN}`],
  ["a fenced code block", `\`\`\`\nRepository: ${FOREIGN}\n\`\`\``],
  ["a quote", `> Repository: ${FOREIGN}`],
  ["a comment", `<!--\nRepository: ${FOREIGN}\n-->`],
  ["a comment inside a paragraph", `Files change here. <!--\nRepository: ${FOREIGN}\n-->`],
  ["an unclosed comment", `<!--\nRepository: ${FOREIGN}`],
  ["a paragraph after a stray inline end tag", `<p>Notes </span>Repository: ${FOREIGN}</p>`],
  ["a paragraph after a stray block end tag", `<p>Notes </div>Repository: ${FOREIGN}</p>`],
  ["a paragraph after an end tag whose element already closed", `<div>\n</div>\n\n<p>Notes </div>Repository: ${FOREIGN}</p>`],
  ["an HTML code block", `<div>\n<pre>\nRepository: ${FOREIGN}\n</pre>\n</div>`],
  ["inline code that opens the line", `\`Repository: ${FOREIGN}\``],
  ["an HTML code element that opens the line", `<p><code>Repository: ${FOREIGN}</code></p>`],
])("a Repository line in %s is not declared", (_name, touched) => {
  expect(declaredRepositories(`## Touches\n\n${touched}\n`)).toEqual([]);
});

test("under Touches, a Repository mention that opens a list item or follows other text is not declared", () => {
  expect(declaredRepositories(`${READY}\nRepository: ${FOREIGN}\n\n## Touches\n- Repository: ${FOREIGN}\nsee Repository: ${FOREIGN}\n`)).toEqual([]);
  expect(declaredRepositories(`## Touches\n\n- Repository: ${FOREIGN}\n\n- src/graph\n`)).toEqual([]);
});

test.each([
  ["a block an earlier section opened is closed", `<div>\n\n## Touches\n\n<p>Notes </div>Repository: ${FOREIGN}</p>`],
  ["a heading is underlined", `Touches\n---\n\nRepository: ${FOREIGN}`],
])("a Repository line is declared under Touches when %s", (_name, body) => {
  expect(declaredRepositories(body)).toEqual([FOREIGN]);
});

test.each([
  ["an end tag follows the list that held its element", `## Touches\n\n<ul>\n<li>a\n</ul>\n\n<p>Notes </li>Repository: ${FOREIGN}</p>`],
  ["Touches is a lower heading", `### Touches\n\nRepository: ${FOREIGN}`],
  ["a later section has begun", `## Touches\n\n## Notes\n\nRepository: ${FOREIGN}`],
])("a Repository line is not declared when %s", (_name, body) => {
  expect(declaredRepositories(body)).toEqual([]);
});

test("graph add refuses a build brief that declares another repository, naming both and the --repo", async () => {
  const run = fixture();
  await expect(run([...ADD, "--kind", "build", "--body", touches(FOREIGN)])).rejects.toThrow(
    `${MISMATCH} — the brief declares Repository: ${FOREIGN}, but this node would be filed in the-metafactory/soma, so nothing is filed. File it with --repo ${FOREIGN}`,
  );
  await expect(run(["node", "900", "--json"])).rejects.toThrow("No fixture node 900");
});

test("a build child with no Repository line inherits its parent's; its own line overrides", async () => {
  const parent = state("2", touches(FOREIGN), "task");
  const add = ["add", "2", ...ADD.slice(2), "--kind", "build", "--body"];
  await expect(fixture(parent)([...add, READY])).rejects.toThrow(`${MISMATCH} — parent 2 declares Repository: ${FOREIGN}`);
  const run = fixture(parent);
  await run([...add, touches("The-Metafactory/Soma")]);
  expect(findings(await run(["audit", "1", "--json"]))).toEqual([]);
});

test("graph add leaves other kinds and undeclared briefs alone", async () => {
  expect(JSON.parse(await fixture()([...ADD, "--kind", "task", "--body", touches(FOREIGN)]))).toMatchObject({ node: "900" });
  expect(JSON.parse(await fixture()([...ADD, "--kind", "build", "--body", READY]))).toMatchObject({ node: "900" });
});

test.each([
  ["with a --label and no node found", ["--label", "probe"]],
  ["without a --label", []],
])("graph add --dry-run refuses a foreign repository %s", async (_name, label) => {
  const run = fixture();
  await expect(run([...ADD, "--kind", "build", "--body", touches(FOREIGN), "--once", "probe", ...label, "--dry-run"]))
    .rejects.toThrow(`${MISMATCH} — the brief declares Repository: ${FOREIGN}`);
});

test("graph add --dry-run of a non-build node does not read the body file", async () => {
  const add = [...ADD, "--kind", "task", "--body-file", "/nonexistent/brief.md", "--once", "probe", "--label", "probe", "--dry-run"];
  expect(JSON.parse(await fixture()(add))).toMatchObject({ found: false });
});

test("graph add --dry-run without a --label still demands one for a brief that passes", async () => {
  await expect(fixture()([...ADD, "--kind", "build", "--body", READY, "--once", "probe", "--dry-run"]))
    .rejects.toThrow("--once needs a --label");
});

test("audit reports repository-mismatch from the body or else the parent, in full and scoped output", async () => {
  const run = fixture(
    state("2", touches(FOREIGN)),
    state("3", touches(FOREIGN), "task"),
    { ...state("4", READY), parent: { id: "3" } },
    { ...state("5", touches("the-metafactory/soma")), parent: { id: "3" } },
    { ...state("6", touches(FOREIGN)), status: "closed" },
  );
  for (const scope of [[], ["--scope", "build-brief-not-ready"]]) {
    expect(findings(await run(["audit", "1", ...scope, "--json"]))).toEqual([
      { id: "2", missing: ["repository-mismatch"] },
      { id: "4", missing: ["repository-mismatch"] },
    ]);
    expect(await run(["audit", "1", ...scope])).toMatch(/^- 2 Brief 2 .* — repository-mismatch$/m);
  }
  // The audited root inherits from a parent outside its own subtree.
  expect(findings(await run(["audit", "4", "--json"]))).toEqual([{ id: "4", missing: ["repository-mismatch"] }]);
});
