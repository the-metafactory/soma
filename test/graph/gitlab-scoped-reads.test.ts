import { expect, test } from "bun:test";
import { createGitLabGraphStore, parseRepoRef, type GitLabApiRequest, type GraphReadScope } from "../../src/graph/index";

const repo = parseRepoRef("gitlab:gitlab.example.test/example/allowed");
const scope: GraphReadScope = { repositories: [repo], namespaces: [] };
const allowed = repo.path;
const denied = "example/private";
const block = '<!-- soma:work-graph-node\n{"autonomy":"approve"}\n-->';

// The selections as they stood before the owned builder, byte for byte. A scoped
// read must not change the unscoped query; only the scoped variants drop the
// linked target's state.
const ITEM_FIELDS = `id iid title description state updatedAt workItemType{name} namespace{fullPath} author{username} widgets{type ... on WorkItemWidgetAssignees{assignees{nodes{username}}} ... on WorkItemWidgetHierarchy{parent{iid namespace{fullPath} workItemType{name}}} ... on WorkItemWidgetLinkedItems{linkedItems(first:100){nodes{linkType workItem{iid namespace{fullPath} state workItemType{name}}} pageInfo{hasNextPage}}}}`;
const SUBTREE_ITEM_FIELDS = `id iid title description state updatedAt workItemType{name} namespace{fullPath} author{username} widgets{type ... on WorkItemWidgetAssignees{assignees{nodes{username}}} ... on WorkItemWidgetHierarchy{parent{iid namespace{fullPath} workItemType{name}} children(first:100){nodes{iid namespace{fullPath} workItemType{name}} pageInfo{hasNextPage}}} ... on WorkItemWidgetLinkedItems{linkedItems(first:100){nodes{linkType workItem{iid namespace{fullPath} state workItemType{name}}} pageInfo{hasNextPage}}}}`;
const ITEM_QUERY = `query($fullPath:ID!,$iid:String!){namespace(fullPath:$fullPath){workItem(iid:$iid){${ITEM_FIELDS}}}}`;
const SUBTREE_ITEM_QUERY = `query($fullPath:ID!,$iid:String!){namespace(fullPath:$fullPath){workItem(iid:$iid){${SUBTREE_ITEM_FIELDS}}}}`;

interface ItemOptions { path?: string; type?: string; state?: string; children?: unknown[]; links?: unknown[]; }

function edge(path: string, iid: string, type = "Issue") {
  return { iid, namespace: { fullPath: path }, workItemType: { name: type } };
}

function item(iid: string, options: ItemOptions = {}) {
  const path = options.path ?? allowed;
  const type = options.type ?? "Issue";
  return {
    id: `gid://gitlab/WorkItem/${iid}`, iid, workItemType: type, namespace: { fullPath: path },
    title: "Synthetic node", description: block, state: options.state ?? "OPEN",
    updatedAt: "2026-11-09T00:00:00Z", author: { username: "fixture" },
    widgets: [
      { type: "ASSIGNEES", assignees: { nodes: [] } },
      { type: "HIERARCHY", children: { nodes: options.children ?? [], pageInfo: { hasNextPage: false } } },
      { type: "LINKED_ITEMS", linkedItems: { nodes: options.links ?? [], pageInfo: { hasNextPage: false } } },
    ],
  };
}

function blockedBy(path: string, iid: string, type = "Issue") {
  return { linkType: "IS_BLOCKED_BY", workItem: edge(path, iid, type) };
}

// A scoped query asks for linked identity only, so the fixture answers without
// the linked target's state. The store must recover the status from the walk or
// from a permitted batch read.
function scopedView(value: unknown): unknown {
  const record = value as Record<string, unknown>;
  const widgets = Array.isArray(record.widgets) ? record.widgets.map((widget) => {
    const entry = widget as Record<string, unknown>;
    if (entry.type !== "LINKED_ITEMS") return entry;
    const linked = entry.linkedItems as { nodes?: unknown[]; pageInfo?: unknown };
    return { ...entry, linkedItems: { ...linked, nodes: (linked.nodes ?? []).map((node) => {
      const link = node as Record<string, unknown>;
      const workItem = link.workItem as Record<string, unknown>;
      return { ...link, workItem: Object.fromEntries(Object.entries(workItem).filter(([key]) => key !== "state")) };
    }) } };
  }) : [];
  return { ...record, widgets };
}

function fixtureStore(items: readonly unknown[], readScope?: GraphReadScope) {
  const calls: GitLabApiRequest[] = [];
  const byId = new Map<string, unknown>();
  for (const entry of items) {
    const record = entry as Record<string, unknown>;
    const namespace = record.namespace as { fullPath: string };
    byId.set(`${namespace.fullPath}#${String(record.iid)}`, entry);
  }
  const store = createGitLabGraphStore({ host: repo.host, ...(readScope === undefined ? {} : { readScope }), transport: async (request) => {
    calls.push(request);
    const query = String(request.body?.query);
    const scoped = !query.includes("workItem{iid namespace{fullPath} state workItemType");
    const lookup = (path: string, iid: string): unknown => {
      const found = byId.get(`${path}#${iid}`);
      if (found === undefined) throw new Error(`unexpected read ${path}#${iid}`);
      return scoped ? scopedView(found) : found;
    };
    const variables = request.body?.variables as Record<string, string>;
    if (variables.fullPath !== undefined) return { data: { namespace: { workItem: lookup(variables.fullPath, variables.iid) } } };
    const data = Object.fromEntries(Object.keys(variables).filter((key) => key.startsWith("path")).map((key) => {
      const suffix = key.slice(4);
      return [`item${suffix}`, { workItem: lookup(variables[key], variables[`iid${suffix}`]) }];
    }));
    return { data };
  } });
  return { store, calls };
}

function selections(query: string, start: string): string[] {
  const result: string[] = [];
  let from = 0;
  for (;;) {
    const index = query.indexOf(start, from);
    if (index === -1) return result;
    const open = index + start.length - 1;
    let depth = 0;
    let end = open;
    for (; end < query.length; end += 1) {
      if (query[end] === "{") depth += 1;
      else if (query[end] === "}") { depth -= 1; if (depth === 0) break; }
    }
    result.push(query.slice(open + 1, end));
    from = end + 1;
  }
}

test("scoped queries request linked-target identity without state, title or description", async () => {
  const root = item("1", { type: "Epic", children: [edge(allowed, "2"), edge(allowed, "3"), edge(denied, "9")] });
  const child2 = item("2", { links: [blockedBy(allowed, "3")] });
  const child3 = item("3", { state: "CLOSED" });
  const { store, calls } = fixtureStore([root, child2, child3], scope);
  await store.readNode({ id: `${allowed}#1` });
  await store.readSubtree({ id: `${allowed}#1` });
  expect(calls.length).toBeGreaterThan(0);
  for (const call of calls) {
    const query = String(call.body?.query);
    expect(query).not.toContain("fullPath} state workItemType");
    const linked = selections(query, "workItem{");
    const children = selections(query, "children(first:100){");
    expect(linked.length).toBeGreaterThan(0);
    expect(children.length).toBeGreaterThan(0);
    for (const selection of [...linked, ...children]) {
      expect(selection).not.toContain("state");
      expect(selection).not.toContain("title");
      expect(selection).not.toContain("description");
    }
  }
});

test("unscoped queries are byte-identical to the current constants", async () => {
  const root = item("1", { type: "Epic", children: [edge(allowed, "2")] });
  const child = item("2");
  const { store, calls } = fixtureStore([root, child]);
  await store.readNode({ id: `${allowed}#1` });
  expect(String(calls[0]?.body?.query)).toBe(ITEM_QUERY);
  calls.length = 0;
  await store.readSubtree({ id: `${allowed}#1` });
  expect(String(calls[0]?.body?.query)).toBe(SUBTREE_ITEM_QUERY);
});

test("scoped readSubtree reads a nine-node fixture in three requests and never names a denied namespace", async () => {
  const allowedIids = ["2", "3", "4", "5", "6", "7", "8", "9"];
  const root = item("1", { type: "Epic", children: [...allowedIids.map((iid) => edge(allowed, iid)), edge(denied, "9")] });
  const children = allowedIids.map((iid) => iid === "3" ? item("3", { state: "CLOSED" }) : item(iid, { links: [blockedBy(allowed, "3")] }));
  const { store, calls } = fixtureStore([root, ...children], scope);
  const states = await store.readSubtree({ id: `${allowed}#1` });
  expect(states.map((state) => state.ref.id)).toEqual(allowedIids.map((iid) => `${allowed}#${iid}`));
  expect(calls).toHaveLength(3);
  for (const state of states.filter((entry) => entry.ref.id !== `${allowed}#3`)) expect(state.blockedBy).toContainEqual({ id: `${allowed}#3`, status: "closed" });
  expect(states.find((entry) => entry.ref.id === `${allowed}#3`)?.blockedBy).toEqual([]);
  for (const call of calls) {
    const variables = call.body?.variables as Record<string, string>;
    for (const [key, value] of Object.entries(variables)) {
      if (key === "fullPath" || key.startsWith("path")) expect(value).not.toBe(denied);
    }
  }
});

test("scoped readSubtree batches thirteen distinct external blockers into three requests", async () => {
  const blockerIids = Array.from({ length: 13 }, (_, index) => String(index + 20));
  const root = item("1", { type: "Epic", children: [edge(allowed, "2")] });
  const child = item("2", { links: blockerIids.map((iid) => blockedBy(allowed, iid)) });
  const blockers = blockerIids.map((iid, index) => item(iid, { state: index % 2 === 0 ? "CLOSED" : "OPEN" }));
  const { store, calls } = fixtureStore([root, child, ...blockers], scope);
  const states = await store.readSubtree({ id: `${allowed}#1` });
  expect(states).toHaveLength(1);
  expect(states[0].blockedBy).toHaveLength(13);
  // Every batched answer is keyed by the ref the caller holds, not by an id
  // rebuilt from the returned record.
  expect(states[0].blockedBy).toEqual(blockerIids.map((iid, index) => ({ id: `${allowed}#${iid}`, status: index % 2 === 0 ? "closed" : "open" })));
  expect(calls).toHaveLength(5);
  expect(calls.slice(2).map((call) => Object.keys(call.body?.variables as object).filter((key) => key.startsWith("iid")).length)).toEqual([6, 6, 1]);
});
