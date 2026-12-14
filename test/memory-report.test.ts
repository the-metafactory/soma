import { mkdir, mkdtemp, readdir, readFile, rm, stat, symlink, writeFile } from "node:fs/promises";
import { join, relative } from "node:path";
import { tmpdir } from "node:os";
import { expect, test } from "bun:test";
import { auditMemory, rebuildMemoryIndex, serializeMemoryNote, writeMemoryNote, writeMemoryReport, writeSessionDigest } from "../src/memory/index";
import type { SomaMemoryNote } from "../src/memory/types";
import { parseMemoryArgs, runMemoryCli } from "../src/cli/memory";

const NOW = new Date("2026-07-04T10:00:00.000Z");
const DIGEST_BODY = Array.from({ length: 10 }, (_, i) => `- line ${i + 1} of the digest`).join("\n");
const HOSTILE = '</script><script>alert("x")</script> <img src=https://example.invalid/a.png>';
const FORMAT = { audit: () => "audit text", consolidate: () => "consolidate text" };

async function withTempSoma<T>(fn: (somaHome: string, dir: string) => Promise<T>): Promise<T> {
  const dir = await mkdtemp(join(tmpdir(), "soma-report-"));
  try {
    return await fn(join(dir, ".soma"), dir);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
}

async function putNote(somaHome: string, subdir: string, note: Partial<SomaMemoryNote> & { id: string }): Promise<void> {
  const dir = join(somaHome, "memory", subdir);
  await mkdir(dir, { recursive: true });
  await writeFile(
    join(dir, `${note.id}.md`),
    serializeMemoryNote({
      type: "semantic",
      created: "2026-05-02",
      last_verified: "2026-05-02",
      valid_until: null,
      provenance: "import",
      trust: "assistant",
      source_of_truth: null,
      project: null,
      links: [],
      resurface_count: 0,
      body: `Body of ${note.id}.`,
      ...note,
    }),
    "utf8",
  );
}

async function fixture(somaHome: string): Promise<void> {
  await writeMemoryNote({ somaHome, now: NOW, mode: "create", trigger: "principal-correction", principalAuthority: true, id: "hostile", type: "semantic", body: HOSTILE });
  await writeMemoryNote({ somaHome, now: NOW, mode: "create", trigger: "principal-correction", principalAuthority: true, id: "old-fact", type: "semantic", body: "The deploy runs on Friday afternoons." });
  await writeMemoryNote({ somaHome, now: NOW, mode: "supersede", targetId: "old-fact", trigger: "principal-correction", principalAuthority: true, id: "new-fact", type: "semantic", body: "Releases are cut every Tuesday morning." });
  await putNote(somaHome, "semantic", { id: "untrusted", trust: "quarantined", review: "stale" });
  await putNote(somaHome, "procedural", { id: "aging", type: "procedural", review: "stale" });
  await writeSessionDigest({ somaHome, now: NOW, sessionId: "self", body: DIGEST_BODY });
  await writeSessionDigest({ somaHome, now: NOW, sessionId: "fallback", body: DIGEST_BODY, lifecycleEvent: "session-end", provenance: "tool:claude-session-end" });
  await putNote(somaHome, "archive/episodic/sessions/2026-03", { id: "20260301-gone", type: "episodic", created: "2026-03-01", hook: "session-end" });
  await putNote(somaHome, "archive/episodic/actions/2026-03", { id: "20260302-act", type: "episodic", created: "2026-03-02" });
  await rebuildMemoryIndex({ somaHome, now: NOW });
}

/** Path → content of every file under the home, so any write at all is visible. */
async function snapshot(root: string): Promise<Record<string, string>> {
  const entries = await readdir(root, { recursive: true, withFileTypes: true });
  const files: Record<string, string> = {};
  for (const entry of entries) {
    if (!entry.isFile()) continue;
    const path = join(entry.parentPath, entry.name);
    files[relative(root, path)] = await readFile(path, "utf8");
  }
  return files;
}

/** Just enough DOM for the page script: it builds nodes and sets text, nothing else. */
class FakeNode {
  children: FakeNode[] = [];
  attributes: Record<string, string> = {};
  listeners: Record<string, () => void> = {};
  value = "";
  private text = "";
  constructor(readonly tag: string) {}
  set textContent(value: string) {
    this.text = value;
    this.children = [];
  }
  get textContent(): string {
    return this.text + this.children.map((child) => child.textContent).join("");
  }
  appendChild(child: FakeNode): void {
    this.children.push(child);
  }
  replaceChildren(...children: FakeNode[]): void {
    this.text = "";
    this.children = children;
  }
  setAttribute(name: string, value: string): void {
    this.attributes[name] = value;
  }
  addEventListener(name: string, listener: () => void): void {
    this.listeners[name] = listener;
  }
  find(match: (node: FakeNode) => boolean): FakeNode[] {
    return [...(match(this) ? [this] : []), ...this.children.flatMap((child) => child.find(match))];
  }
}

interface PageData {
  tiles: [string, string][];
  months: { month: string; selfWritten: number; fallback: number; durable: number }[];
  notes: { id: string; status: string; inIndex: boolean; supersededBy: string[]; body: string }[];
  digests: { id: string; kind: string; fallback: boolean; archived: boolean }[];
}

function pageScripts(html: string): { json: string; script: string } {
  const [data, script] = [...html.matchAll(/<script[^>]*>([\s\S]*?)<\/script>/g)].map((match) => match[1]);
  return { json: data, script };
}

/** Run the page's own script at `hash` and return the rendered root. */
function renderPage(html: string, hash: string): FakeNode {
  const { json, script } = pageScripts(html);
  const app = new FakeNode("main");
  const dataNode = new FakeNode("script");
  dataNode.textContent = json;
  const document = {
    getElementById: (id: string) => (id === "app" ? app : dataNode),
    createElement: (tag: string) => new FakeNode(tag),
    createTextNode: (text: string) => {
      const node = new FakeNode("#text");
      node.textContent = text;
      return node;
    },
  };
  // eslint-disable-next-line @typescript-eslint/no-implied-eval -- runs the generated page script against the stub
  new Function("document", "location", "window", script)(document, { hash }, { addEventListener: () => undefined });
  return app;
}

async function report(somaHome: string, dir: string): Promise<{ html: string; data: PageData }> {
  const out = join(dir, "report.html");
  await writeMemoryReport({ somaHome, now: NOW, out, format: FORMAT });
  const html = await readFile(out, "utf8");
  return { html, data: JSON.parse(pageScripts(html).json) as PageData };
}

test("report changes nothing in the memory home, and the file is owner-only", async () => {
  await withTempSoma(async (somaHome, dir) => {
    await fixture(somaHome);
    const before = await snapshot(somaHome);
    await report(somaHome, dir);
    expect(await snapshot(somaHome)).toEqual(before);
    expect((await stat(join(dir, "report.html"))).mode & 0o777).toBe(0o600);
    expect((await readdir(dir)).sort()).toEqual([".soma", "report.html"]);
  });
});

test("status, INDEX membership, supersede link and digest kinds", async () => {
  await withTempSoma(async (somaHome, dir) => {
    await fixture(somaHome);
    const { data } = await report(somaHome, dir);
    const notes = Object.fromEntries(data.notes.map((n) => [n.id, n]));
    expect(Object.fromEntries(data.notes.map((n) => [n.id, n.status]))).toEqual({
      hostile: "active",
      "old-fact": "superseded",
      "new-fact": "active",
      untrusted: "quarantined",
      aging: "stale",
    });
    expect(notes["old-fact"].supersededBy).toEqual(["new-fact"]);
    expect(notes["new-fact"].inIndex).toBe(true);
    expect(notes.untrusted.inIndex).toBe(false);
    expect(data.digests.filter((d) => d.fallback).length).toBe(2);
    expect(data.digests.filter((d) => d.archived).map((d) => d.kind).sort()).toEqual(["action", "session"]);
    expect(data.months).toEqual([
      { month: "2026-03", selfWritten: 1, fallback: 1, durable: 0 },
      { month: "2026-04", selfWritten: 0, fallback: 0, durable: 0 },
      { month: "2026-05", selfWritten: 0, fallback: 0, durable: 2 },
      { month: "2026-06", selfWritten: 0, fallback: 0, durable: 0 },
      { month: "2026-07", selfWritten: 1, fallback: 1, durable: 3 },
    ]);
  });
});

test("Overview counts match soma memory audit for the same home", async () => {
  await withTempSoma(async (somaHome, dir) => {
    await fixture(somaHome);
    await writeFile(join(somaHome, "memory/semantic/broken.md"), "not a note", "utf8");
    const audit = await auditMemory({ somaHome, now: NOW });
    const { data } = await report(somaHome, dir);
    const tiles = Object.fromEntries(data.tiles);
    const durable = ["Active durable notes", "Quarantined", "Superseded", "Flagged stale"].reduce((sum, key) => sum + Number(tiles[key]), 0);
    expect(durable).toBe(audit.notesByType.semantic + audit.notesByType.procedural);
    expect(data.digests.length).toBe(audit.notesByType.episodic);
    expect(Number(tiles["Session digests"])).toBe(audit.digests.sessionNotes);
    expect(tiles["Fallback share"]).toBe("67% (2 of 3)");
  });
});

test("the page makes no request and renders note markup as literal text", async () => {
  await withTempSoma(async (somaHome, dir) => {
    await fixture(somaHome);
    const { html, data } = await report(somaHome, dir);
    expect(data.notes.find((n) => n.id === "hostile")?.body).toBe(HOSTILE);
    expect(html).not.toContain(HOSTILE);
    expect(html).not.toContain("<img");
    expect(html.match(/<script/g)?.length).toBe(2);
    expect(html).not.toMatch(/<link\b|\ssrc=["']|url\(|@import/);
    expect(html).toContain("default-src 'none'");
    expect(pageScripts(html).script).not.toMatch(/innerHTML|outerHTML|insertAdjacentHTML|document\.write|fetch\(|XMLHttpRequest/);

    const page = renderPage(html, "#notes:hostile");
    expect(page.find((n) => n.tag === "pre").map((n) => n.textContent)).toEqual([HOSTILE]);
    expect(page.find((n) => n.tag === "script" || n.tag === "img")).toEqual([]);
  });
});

test("every view renders, and a hash link opens its note", async () => {
  await withTempSoma(async (somaHome, dir) => {
    await fixture(somaHome);
    const { html } = await report(somaHome, dir);
    expect(renderPage(html, "").textContent).toContain("Writes per month");
    expect(renderPage(html, "#notes:old-fact").textContent).toContain("Superseded by: new-fact");
    expect(renderPage(html, "#digests:20260301-gone").textContent).toContain("Body of 20260301-gone.");
    expect(renderPage(html, "#maintenance").textContent).toContain("consolidate text");

    const list = renderPage(html, "#notes");
    const rows = () => list.find((n) => n.tag === "tbody")[0].children.length;
    expect(rows()).toBe(5);
    const [type, , status] = list.find((n) => n.tag === "select");
    status.value = "stale";
    status.listeners.change();
    expect(rows()).toBe(1);
    type.value = "semantic";
    type.listeners.change();
    expect(rows()).toBe(0);
  });
});

test("an empty home still produces a report", async () => {
  await withTempSoma(async (somaHome, dir) => {
    const { html } = await report(somaHome, dir);
    expect(renderPage(html, "").textContent).toContain("No writes yet.");
  });
});

test("--out inside the memory tree is refused, directly or through a symlinked parent", async () => {
  await withTempSoma(async (somaHome, dir) => {
    await fixture(somaHome);
    await symlink(join(somaHome, "memory/semantic"), join(dir, "alias"));
    const before = await snapshot(somaHome);
    for (const out of [join(somaHome, "memory/INDEX.md"), join(somaHome, "memory/new/report.html"), join(dir, "alias/hostile.md")]) {
      await expect(writeMemoryReport({ somaHome, now: NOW, out, format: FORMAT })).rejects.toThrow("outside the memory tree");
    }
    expect(await snapshot(somaHome)).toEqual(before);
  });
});

test("soma memory report prints the path and a one-line count", async () => {
  await withTempSoma(async (somaHome, dir) => {
    await fixture(somaHome);
    const out = join(dir, "page.html");
    const printed = await runMemoryCli(parseMemoryArgs(["memory", "report", "--out", out, "--soma-home", somaHome]));
    expect(printed).toBe(`Soma memory report: ${out}\n5 durable note(s), 4 digest(s)`);
    const html = await readFile(out, "utf8");
    expect(renderPage(html, "#maintenance").textContent).toContain("Soma memory consolidate (dry-run");
    expect(renderPage(html, "#maintenance").textContent).toContain("Soma memory audit:");
  });
});
