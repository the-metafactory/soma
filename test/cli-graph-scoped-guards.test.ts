import { expect, test } from "bun:test";
import { parseGraphArgs, runGraphCli, type ParsedGraphArgs } from "../src/cli/graph";

const REPO = { forge: "github", host: "github.com", path: "the-metafactory/soma" } as const;
const SCOPE = { repositories: [REPO] };

function neverCalled() {
  const calls: unknown[] = [];
  const overrides = {
    createStore: () => { calls.push(1); throw new Error("createStore must not be reached"); },
    resolveRepo: async () => REPO,
  } satisfies NonNullable<Parameters<typeof runGraphCli>[1]>;
  return { calls, overrides };
}

const OUTSIDE_LIST: string[][] = [
  ["graph", "edit", "1", "--title", "t"],
  ["graph", "claim", "1"],
  ["graph", "release", "1"],
  ["graph", "abandon", "1", "--reason-file", "r.md"],
  ["graph", "add", "1", "--title", "t", "--autonomy", "approve", "--checkpoint", "cp"],
  ["graph", "link", "1", "--parent", "2"],
  ["graph", "chart", "--title", "map", "--autonomy", "approve", "--checkpoint", "cp-map"],
  ["graph", "close", "1"],
  ["graph", "rule", "1", "--text", "x"],
  ["graph", "file-proposal", "p"],
];

function withScope(parsed: ParsedGraphArgs, extra: object = {}): ParsedGraphArgs {
  return { ...parsed, options: { ...parsed.options, readScope: SCOPE, ...extra } } as ParsedGraphArgs;
}

test("runGraphCli rejects a readScope on every action outside the scoped read verbs", async () => {
  for (const argv of OUTSIDE_LIST) {
    const parsed = parseGraphArgs(argv);
    const { calls, overrides } = neverCalled();
    await expect(runGraphCli(withScope(parsed), overrides)).rejects.toThrow("Scoped graph operations are read-only");
    expect(calls).toEqual([]);
  }
});

test("runGraphCli rejects decisions --write under a readScope", async () => {
  const { calls, overrides } = neverCalled();
  const parsed = withScope(parseGraphArgs(["graph", "decisions", "1"]), { write: true });
  await expect(runGraphCli(parsed, overrides)).rejects.toThrow("Scoped graph operations are read-only");
  expect(calls).toEqual([]);
});

test("runGraphCli rejects 101 maps roots before building a store", async () => {
  const { calls, overrides } = neverCalled();
  const roots = Array.from({ length: 101 }, (_, i) => `github:github.com/the-metafactory/soma#${i + 1}`);
  const parsed = { command: "graph", action: "maps", options: { roots, readScope: SCOPE } } as ParsedGraphArgs;
  await expect(runGraphCli(parsed, overrides)).rejects.toThrow("1 to 100");
  expect(calls).toEqual([]);
});

test("runGraphCli accepts exactly 100 maps roots and reaches createStore", async () => {
  const { calls, overrides } = neverCalled();
  const roots = Array.from({ length: 100 }, (_, i) => `github:github.com/the-metafactory/soma#${i + 1}`);
  const parsed = { command: "graph", action: "maps", options: { roots, readScope: SCOPE } } as ParsedGraphArgs;
  await expect(runGraphCli(parsed, overrides)).rejects.toThrow("createStore must not be reached");
  expect(calls).toEqual([1]);
});
