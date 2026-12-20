import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { lstat, mkdir, readFile, rename, symlink, writeFile } from "node:fs/promises";
import { join } from "node:path";
import {
  MCP_DEFERRED_TOOL_NAMES,
  MCP_PAGE_BYTE_BUDGET,
  MCP_READ_TOOL_NAMES,
  MCP_REQUEST_BYTE_LIMIT,
  MCP_RESPONSE_BYTE_BUDGET,
  createMcpSession,
  handleMcpLine,
  mcpToolManifest,
} from "../../src/mcp/index";
import { readScopedTextPage } from "../../src/mcp/scope";
import { boundedLines } from "../../src/mcp/server";
import { scaffoldVsa, setActiveVsa } from "../../src/vsa/index";
import {
  BIG_FILE_CHARS,
  OUTSIDE_MARKER,
  SECURITY_MARKER,
  SKILL_BODY_MARKER,
  callTool,
  createFixtureHome,
  initializedSession,
  rpc,
  snapshotTree,
  type FixtureHome,
} from "./fixture";

let home: FixtureHome;

beforeEach(async () => {
  home = await createFixtureHome();
});

afterEach(async () => {
  await home.cleanup();
});

async function activateDemoVsa(): Promise<void> {
  await scaffoldVsa({
    somaHome: home.somaHome,
    slug: "demo",
    goal: "Ship the fixture.",
    effort: "E1",
    initialCriteria: [{ id: "C1", text: "The fixture ships.", status: "open" }],
  });
  await setActiveVsa("demo", { somaHome: home.somaHome });
}

describe("protocol", () => {
  test("initialize negotiates the version and gates tools until it runs", async () => {
    const session = createMcpSession({ somaHome: home.somaHome, substrate: "custom" });
    expect((await rpc(session, "tools/list")).error.code).toBe(-32002);
    const init = await rpc(session, "initialize", { protocolVersion: "2025-03-26", capabilities: {}, clientInfo: { name: "t", version: "1" } });
    expect(init.result.protocolVersion).toBe("2025-03-26");
    expect(init.result.capabilities.tools).toBeDefined();
    expect(init.result.serverInfo.name).toBe("soma");
    expect((await rpc(session, "initialize", { protocolVersion: "1999-01-01" })).result.protocolVersion).toBe("2025-06-18");
    expect((await rpc(session, "tools/list")).result.tools).toHaveLength(MCP_READ_TOOL_NAMES.length);
  });

  test("malformed, unknown and oversized messages get JSON-RPC errors; notifications get none", async () => {
    const session = initializedSession(home.somaHome);
    expect(JSON.parse((await handleMcpLine(session, "{not json")) ?? "").error.code).toBe(-32700);
    expect(JSON.parse((await handleMcpLine(session, "[1,2]")) ?? "").error.code).toBe(-32600);
    expect(JSON.parse((await handleMcpLine(session, JSON.stringify({ jsonrpc: "1.0", id: 1, method: "ping" }))) ?? "").error.code).toBe(-32600);
    expect((await rpc(session, "resources/list")).error.code).toBe(-32601);
    expect(await handleMcpLine(session, JSON.stringify({ jsonrpc: "2.0", method: "notifications/initialized" }))).toBeUndefined();
    expect(await handleMcpLine(session, JSON.stringify({ jsonrpc: "2.0", id: 9, result: {} }))).toBeUndefined();
    const huge = JSON.stringify({ jsonrpc: "2.0", id: 1, method: "ping", params: { pad: "x".repeat(MCP_REQUEST_BYTE_LIMIT) } });
    expect(JSON.parse((await handleMcpLine(session, huge)) ?? "").error.code).toBe(-32600);
    expect((await rpc(session, "tools/call", { name: "soma_nope" })).error.code).toBe(-32602);
    for (const inherited of ["constructor", "__proto__", "toString"]) {
      expect((await rpc(session, "tools/call", { name: inherited })).error.code).toBe(-32602);
    }
    const extra = await callTool(session, "soma_algorithm_classify", { prompt: "ok", sneaky: true });
    expect(extra.isError).toBe(true);
    expect(extra.text).toContain("Unknown argument");
  });
});

describe("stdio framing", () => {
  async function collect(chunks: (Buffer | string)[]): Promise<(string | undefined)[]> {
    const lines: (string | undefined)[] = [];
    for await (const line of boundedLines((async function* () { yield* chunks; })())) lines.push(line);
    return lines;
  }

  test("lines reassemble across chunks, including a split multi-byte character", async () => {
    const encoded = Buffer.from('{"a":"ü"}\n{"b":2}');
    expect(await collect([encoded.subarray(0, 7), encoded.subarray(7)])).toEqual(['{"a":"ü"}', '{"b":2}']);
  });

  test("an oversized line is refused while streaming and the next line still parses", async () => {
    const chunk = "x".repeat(64 * 1024);
    const lines = await collect([...Array.from({ length: 8 }, () => chunk), "\nnext\n"]);
    expect(lines).toEqual([undefined, "next"]);
  });
});

describe("schema budget", () => {
  test("the default manifest is the read-only first slice, small and closed", () => {
    const manifest = mcpToolManifest();
    expect(manifest.map((tool) => tool.name)).toEqual([...MCP_READ_TOOL_NAMES]);
    for (const deferred of MCP_DEFERRED_TOOL_NAMES) expect(manifest.map((tool) => tool.name)).not.toContain(deferred);
    for (const tool of manifest) {
      expect(tool.description.split(/\s+/).length).toBeLessThanOrEqual(40);
      expect(tool.inputSchema.type).toBe("object");
      expect(tool.inputSchema.additionalProperties).toBe(false);
    }
    expect(Buffer.byteLength(JSON.stringify(manifest))).toBeLessThan(8_000);
  });
});

describe("identity and algorithm", () => {
  test("identity context is bounded to names and missions", async () => {
    const reply = await callTool(initializedSession(home.somaHome), "soma_identity_context");
    expect(reply.isError).toBe(false);
    expect(reply.json.assistant.name).toBe("fixture-assistant");
    expect(reply.json.principal.preferredName).toBe("Fixture");
    expect(reply.json.missions).toEqual(["M0 — build small fixtures"]);
  });

  test("classify returns the mode without recording", async () => {
    const reply = await callTool(initializedSession(home.somaHome), "soma_algorithm_classify", { prompt: "ok" });
    expect(reply.json.mode).toBe("minimal");
  });
});

describe("skills", () => {
  test("the registry lists skills without their bodies", async () => {
    const reply = await callTool(initializedSession(home.somaHome), "soma_skill_registry");
    expect(reply.json.skills.map((skill: { id: string }) => skill.id)).toEqual(["alpha", "beta"]);
    expect(reply.json.skills[0].summary).toBe("Deploy cloudflare workers and check the release.");
    expect(reply.raw).not.toContain(SKILL_BODY_MARKER);
    expect(reply.raw).not.toContain(OUTSIDE_MARKER);
    expect((await callTool(initializedSession(home.somaHome), "soma_skill_load", { skill: "evil" })).text).toBe("Unknown skill: evil");
    const paged = await callTool(initializedSession(home.somaHome), "soma_skill_registry", { limit: 1 });
    expect(paged.json.nextCursor).toBe("1");
    const second = await callTool(initializedSession(home.somaHome), "soma_skill_registry", { limit: 1, cursor: "1" });
    expect(second.json.skills[0].id).toBe("beta");
  });

  test("cyclic symlinks are skipped without hiding healthy skills", async () => {
    await mkdir(join(home.somaHome, "skills", "loop"), { recursive: true });
    await symlink(join(home.somaHome, "skills", "loop", "SKILL.md"), join(home.somaHome, "skills", "loop", "SKILL.md"));
    await symlink(join(home.somaHome, "skills", "cycle"), join(home.somaHome, "skills", "cycle"));
    const session = initializedSession(home.somaHome);
    const registry = await callTool(session, "soma_skill_registry");
    expect(registry.isError).toBe(false);
    expect(registry.json.skills.map((skill: { id: string }) => skill.id)).toEqual(["alpha", "beta"]);
    expect((await callTool(session, "soma_skill_load", { skill: "alpha" })).json.text).toContain(SKILL_BODY_MARKER);
    const loopFile = await callTool(session, "soma_skill_load", { skill: "alpha", file: "notes/../../loop/SKILL.md" });
    expect(loopFile.isError).toBe(true);
    await symlink("self", join(home.somaHome, "skills", "alpha", "self"));
    const selfLoop = await callTool(session, "soma_skill_load", { skill: "alpha", file: "self" });
    expect(selfLoop.isError).toBe(true);
    expect(selfLoop.text).toBe("Path is out of scope: self");
  });

  test("a pinned root replaced by a symlink after pinning is refused", async () => {
    const skillDir = join(home.somaHome, "skills", "alpha");
    const pinned = await lstat(skillDir);
    const elsewhere = join(home.root, "elsewhere");
    await mkdir(elsewhere, { recursive: true });
    await writeFile(join(elsewhere, "SKILL.md"), `${OUTSIDE_MARKER}\n`);
    await rename(skillDir, join(home.root, "alpha-moved"));
    await symlink(elsewhere, skillDir);
    const read = readScopedTextPage(skillDir, "SKILL.md", () => true, 0, { dev: pinned.dev, ino: pinned.ino });
    await expect(read).rejects.toThrow("Path is out of scope: SKILL.md");
    expect((await readScopedTextPage(skillDir, "SKILL.md", () => true, 0)).text).toContain(OUTSIDE_MARKER);
  });

  test("frontmatter longer than the discovery prefix still routes on its early description", async () => {
    const longField = `notes: ${"x".repeat(10_000)}`;
    await mkdir(join(home.somaHome, "skills", "gamma"), { recursive: true });
    await writeFile(join(home.somaHome, "skills", "gamma", "SKILL.md"), `---\nname: gamma\ndescription: Tune the harpsichord temperament.\n${longField}\n---\n\nbody\n`);
    const route = await callTool(initializedSession(home.somaHome), "soma_skill_route", { task: "harpsichord temperament" });
    expect(route.json.matches.map((match: { id: string }) => match.id)).toEqual(["gamma"]);
  });

  test("empty frontmatter yields no metadata from the body", async () => {
    await mkdir(join(home.somaHome, "skills", "delta"), { recursive: true });
    await writeFile(join(home.somaHome, "skills", "delta", "SKILL.md"), "---\n---\ndescription: body-only marimba text\n");
    const registry = await callTool(initializedSession(home.somaHome), "soma_skill_registry");
    const delta = registry.json.skills.find((skill: { id: string }) => skill.id === "delta");
    expect(delta).toMatchObject({ name: "delta", summary: "" });
    const route = await callTool(initializedSession(home.somaHome), "soma_skill_route", { task: "marimba" });
    expect(route.json.matches).toEqual([]);
  });

  test("unclosed frontmatter in a whole file yields no metadata from the body", async () => {
    await mkdir(join(home.somaHome, "skills", "zeta"), { recursive: true });
    await writeFile(join(home.somaHome, "skills", "zeta", "SKILL.md"), "---\ndescription: body-only ocarina text\n");
    const registry = await callTool(initializedSession(home.somaHome), "soma_skill_registry");
    const zeta = registry.json.skills.find((skill: { id: string }) => skill.id === "zeta");
    expect(zeta).toMatchObject({ name: "zeta", summary: "" });
    const route = await callTool(initializedSession(home.somaHome), "soma_skill_route", { task: "ocarina" });
    expect(route.json.matches).toEqual([]);
  });

  test("a block description keeps paragraphs after a blank line", async () => {
    await mkdir(join(home.somaHome, "skills", "epsilon"), { recursive: true });
    await writeFile(
      join(home.somaHome, "skills", "epsilon", "SKILL.md"),
      "---\nname: epsilon\ndescription: >\n  First paragraph.\n\n  Second paragraph about xylophones.\n---\nbody\n",
    );
    const registry = await callTool(initializedSession(home.somaHome), "soma_skill_registry");
    const epsilon = registry.json.skills.find((skill: { id: string }) => skill.id === "epsilon");
    expect(epsilon.summary).toBe("First paragraph. Second paragraph about xylophones.");
  });

  test("route ranks by terms and load reads only inside the selected skill", async () => {
    const session = initializedSession(home.somaHome);
    const route = await callTool(session, "soma_skill_route", { task: "deploy the cloudflare worker" });
    expect(route.json.matches[0].id).toBe("alpha");
    expect(route.raw).not.toContain(SKILL_BODY_MARKER);
    expect((await callTool(session, "soma_skill_load", { skill: "alpha-deploy" })).json.text).toContain(SKILL_BODY_MARKER);
    expect((await callTool(session, "soma_skill_load", { skill: "alpha", file: "notes/extra.md" })).json.text).toBe("extra reference file\n");
    const escape = await callTool(session, "soma_skill_load", { skill: "alpha", file: "../beta/SKILL.md" });
    expect(escape.isError).toBe(true);
    expect(escape.text).toContain("out of scope");
    const missing = await callTool(session, "soma_skill_load", { skill: "gamma" });
    expect(missing.isError).toBe(true);
    expect(missing.text).toBe("Unknown skill: gamma");
  });
});

describe("vsa", () => {
  test("no active VSA reads as inactive and check fails closed", async () => {
    const session = initializedSession(home.somaHome);
    expect((await callTool(session, "soma_vsa_active")).json).toEqual({ active: false });
    expect((await callTool(session, "soma_vsa_active", { limit: 0 })).isError).toBe(true);
    const check = await callTool(session, "soma_vsa_check", { criterionId: "C1", evidence: "ran it" });
    expect(check.isError).toBe(true);
    expect(check.text).toBe("No VSA is active.");
  });

  test("active summary, isa alias and a gate check that writes nothing", async () => {
    await activateDemoVsa();
    const session = initializedSession(home.somaHome);
    const active = await callTool(session, "soma_isa_active");
    expect(active.json).toMatchObject({ active: true, slug: "demo", effort: "E1", goal: "Ship the fixture." });
    expect(active.json.criteria).toEqual([{ id: "C1", status: "open", text: "The fixture ships." }]);

    const before = await readFile(join(home.somaHome, "vsa", "demo.md"), "utf8");
    const rote = await callTool(session, "soma_vsa_check", { criterionId: "C1", evidence: "done", evidenceKind: "probed" });
    expect(rote.json).toMatchObject({ found: true, currentStatus: "open", wouldPass: false, reason: "rote_evidence" });
    const probed = await callTool(session, "soma_isa_check", { criterionId: "C1", evidence: "bun test printed 4 pass", evidenceKind: "probed" });
    expect(probed.json).toMatchObject({ found: true, wouldPass: true });
    expect((await callTool(session, "soma_vsa_check", { criterionId: "C9", evidence: "x" })).json.found).toBe(false);
    expect((await callTool(session, "soma_vsa_check", { criterionId: "C1", evidence: "x", evidenceKind: "vibes" })).isError).toBe(true);
    expect(await readFile(join(home.somaHome, "vsa", "demo.md"), "utf8")).toBe(before);
  });
});

describe("memory", () => {
  test("recall and search return bounded results with home-relative paths", async () => {
    const session = initializedSession(home.somaHome);
    const recall = await callTool(session, "soma_memory_recall", { query: "zebra pelican" });
    expect(recall.json.notes[0]).toMatchObject({ id: "fixture-note", path: "memory/semantic/fixture-note.md", via: "match", quarantined: false });
    const search = await callTool(session, "soma_memory_search", { query: "pelicans", limit: 25 });
    expect(search.json.matches.length).toBeGreaterThan(0);
    expect(Number(search.json.matches.length) + Number(search.json.omitted)).toBe(25);
    expect(search.raw).not.toContain(home.somaHome);
    expect((await callTool(session, "soma_memory_search", { query: "pelicans", limit: 26 })).isError).toBe(true);
  });

  async function readAllPages(path: string): Promise<{ text: string; pages: number }> {
    const session = initializedSession(home.somaHome);
    let text = "";
    let cursor: string | undefined;
    let pages = 0;
    do {
      const page = await callTool(session, "soma_memory_read", { path, ...(cursor === undefined ? {} : { cursor }) });
      expect(page.isError).toBe(false);
      expect(Buffer.byteLength(page.raw)).toBeLessThanOrEqual(MCP_RESPONSE_BYTE_BUDGET);
      expect(Buffer.byteLength(JSON.stringify(JSON.stringify(page.json.text)))).toBeLessThanOrEqual(MCP_PAGE_BYTE_BUDGET);
      text += String(page.json.text);
      cursor = page.json.nextCursor;
      pages += 1;
    } while (cursor !== undefined);
    return { text, pages };
  }

  test("read by id or path pages a large file inside the byte budgets", async () => {
    expect((await callTool(initializedSession(home.somaHome), "soma_memory_read", { id: "fixture-note" })).json.text).toContain("Zebra crossings");
    const expected = await readFile(join(home.somaHome, "memory", "KNOWLEDGE", "big.md"), "utf8");
    expect(expected.length).toBeGreaterThan(BIG_FILE_CHARS - 100);
    const { text, pages } = await readAllPages("memory/KNOWLEDGE/big.md");
    expect(pages).toBeGreaterThan(2);
    expect(text).toBe(expected);
  });

  test("an escape-heavy file pages inside the byte budgets", async () => {
    const expected = await readFile(join(home.somaHome, "memory", "KNOWLEDGE", "escapes.md"), "utf8");
    expect((await readAllPages("memory/KNOWLEDGE/escapes.md")).text).toBe(expected);
  });

  test("out-of-scope reads fail closed without an excerpt", async () => {
    const session = initializedSession(home.somaHome);
    const refused = [
      { path: "../outside.md" },
      { path: join(home.root, "outside.md") },
      { path: "memory/KNOWLEDGE/escape.md" },
      { path: "memory/SECURITY/trace.md" },
      { path: "memory/STATE/events.jsonl" },
      { path: "skills/alpha/SKILL.md" },
      { path: "memory" },
      { id: "../semantic/fixture-note" },
      { id: "fixture-note", path: "memory/semantic/fixture-note.md" },
      {},
    ];
    for (const args of refused) {
      const reply = await callTool(session, "soma_memory_read", args);
      expect(reply.isError).toBe(true);
      expect(reply.raw).not.toContain(OUTSIDE_MARKER);
      expect(reply.raw).not.toContain(SECURITY_MARKER);
      expect(reply.raw).not.toContain(SKILL_BODY_MARKER);
    }
    expect((await callTool(session, "soma_memory_read", { path: "memory/nothing-here.md" })).text).toBe("Not found: memory/nothing-here.md");
  });

  test("the STATE and SECURITY exclusions ignore case", async () => {
    const session = initializedSession(home.somaHome);
    for (const path of ["memory/state/events.jsonl", "memory/State/events.jsonl", "memory/security/trace.md", "memory/sEcUrItY/trace.md"]) {
      const reply = await callTool(session, "soma_memory_read", { path });
      expect(reply.isError).toBe(true);
      expect(reply.text).toBe(`Path is out of scope: ${path}`);
      expect(reply.raw).not.toContain(SECURITY_MARKER);
    }
  });
});

describe("read-only guarantees", () => {
  test("deferred write tools answer requires_confirmation and change nothing", async () => {
    const session = initializedSession(home.somaHome);
    const before = await snapshotTree(home.somaHome);
    for (const name of [...MCP_DEFERRED_TOOL_NAMES, "soma_isa_scaffold"]) {
      const reply = await callTool(session, name, { slug: "x", goal: "y" });
      expect(reply.isError).toBe(false);
      expect(reply.json.status).toBe("requires_confirmation");
    }
    expect(await snapshotTree(home.somaHome)).toEqual(before);
  });

  test("classify, check, route and loads persist nothing; memory search and recall append only their recall event", async () => {
    await activateDemoVsa();
    const session = initializedSession(home.somaHome);
    const promptMarker = "raw-prompt-marker-7f3a never persist this";
    const before = await snapshotTree(home.somaHome);
    await callTool(session, "soma_algorithm_classify", { prompt: promptMarker });
    await callTool(session, "soma_vsa_check", { criterionId: "C1", evidence: promptMarker, evidenceKind: "probed" });
    await callTool(session, "soma_vsa_active");
    await callTool(session, "soma_identity_context");
    await callTool(session, "soma_skill_registry");
    await callTool(session, "soma_skill_route", { task: promptMarker });
    await callTool(session, "soma_skill_load", { skill: "alpha" });
    await callTool(session, "soma_memory_read", { id: "fixture-note" });
    expect(await snapshotTree(home.somaHome)).toEqual(before);

    await callTool(session, "soma_memory_search", { query: "pelicans" });
    await callTool(session, "soma_memory_recall", { query: "zebra" });
    const after = await snapshotTree(home.somaHome);
    const events = join("memory", "STATE", "events.jsonl");
    for (const [path, content] of before) if (path !== events) expect(after.get(path)).toBe(content);
    expect([...after.keys()].sort()).toEqual([...before.keys()].sort());
    const history = before.get(events) ?? "";
    expect((after.get(events) ?? "").startsWith(history)).toBe(true);
    const appended = (after.get(events) ?? "").slice(history.length).trim().split("\n");
    const recallEvents = appended.map((line) => JSON.parse(line));
    expect(recallEvents.map((event) => [event.kind, event.substrate, event.metadata.query])).toEqual([
      ["memory.recall", "custom", "pelicans"],
      ["memory.recall", "custom", "zebra"],
    ]);
    for (const content of after.values()) expect(content).not.toContain("raw-prompt-marker-7f3a");
  });
});
