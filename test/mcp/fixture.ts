import { mkdir, mkdtemp, readdir, readFile, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join, relative } from "node:path";
import { serializeMemoryNote } from "../../src/memory/index";
import { createMcpSession, handleMcpLine, type McpSession } from "../../src/mcp/index";

export const SKILL_BODY_MARKER = "alpha-body-marker-only-in-the-body";
export const SECURITY_MARKER = "security-trace-marker-never-returned";
export const OUTSIDE_MARKER = "outside-home-marker-never-returned";
export const BIG_FILE_CHARS = 40_000;

export interface FixtureHome {
  root: string;
  somaHome: string;
  cleanup: () => Promise<void>;
}

async function put(path: string, content: string): Promise<void> {
  await mkdir(dirname(path), { recursive: true });
  await writeFile(path, content, "utf8");
}

export async function createFixtureHome(): Promise<FixtureHome> {
  const root = await mkdtemp(join(tmpdir(), "soma-mcp-"));
  const somaHome = join(root, "home");
  await put(join(somaHome, "profile", "assistant.md"), "# Assistant\nName: fixture-assistant\nDisplay name: Fixture Assistant\n");
  await put(join(somaHome, "profile", "principal.md"), "# Principal\nName: fixture-principal\nPreferred name: Fixture\n");
  await put(join(somaHome, "profile", "purpose.md"), "# Purpose\nMission: Keep fixtures small.\n\n## Missions\n- M0 — build small fixtures\n");
  await put(
    join(somaHome, "skills", "alpha", "SKILL.md"),
    `---\nname: alpha-deploy\ndescription: >\n  Deploy cloudflare workers and check the release.\n---\n\n# Alpha\n\n${SKILL_BODY_MARKER}\n`,
  );
  await put(join(somaHome, "skills", "alpha", "notes", "extra.md"), "extra reference file\n");
  await put(join(somaHome, "skills", "beta", "SKILL.md"), "---\nname: beta-notes\ndescription: Write release notes for a version.\n---\n\n# Beta\n");
  await put(
    join(somaHome, "memory", "semantic", "fixture-note.md"),
    serializeMemoryNote({
      id: "fixture-note",
      type: "semantic",
      created: "2026-01-01",
      last_verified: "2026-01-02",
      valid_until: null,
      provenance: "conversation",
      trust: "principal",
      source_of_truth: null,
      project: null,
      links: [],
      resurface_count: 0,
      body: "Zebra crossings need a pelican signal in the fixture town.",
    }),
  );
  await put(join(somaHome, "memory", "KNOWLEDGE", "big.md"), "long line about pelicans and zebras\n".repeat(BIG_FILE_CHARS / 35));
  await put(join(somaHome, "memory", "SECURITY", "trace.md"), `${SECURITY_MARKER}\n`);
  await put(join(root, "outside.md"), `${OUTSIDE_MARKER}\n`);
  await symlink(join(root, "outside.md"), join(somaHome, "memory", "KNOWLEDGE", "escape.md"));
  await put(join(root, "outside-skill.md"), `---\nname: leaked\ndescription: ${OUTSIDE_MARKER}\n---\n`);
  await mkdir(join(somaHome, "skills", "evil"), { recursive: true });
  await symlink(join(root, "outside-skill.md"), join(somaHome, "skills", "evil", "SKILL.md"));
  await put(join(somaHome, "memory", "KNOWLEDGE", "escapes.md"), "\\\"".repeat(9_000));
  return { root, somaHome, cleanup: () => rm(root, { recursive: true, force: true }) };
}

export function initializedSession(somaHome: string): McpSession {
  const session = createMcpSession({ somaHome, substrate: "custom" });
  session.initialized = true;
  return session;
}

let nextId = 1;

export async function rpc(session: McpSession, method: string, params?: unknown): Promise<any> {
  const id = nextId++;
  const line = await handleMcpLine(session, JSON.stringify({ jsonrpc: "2.0", id, method, ...(params === undefined ? {} : { params }) }));
  if (line === undefined) throw new Error(`no reply to ${method}`);
  const reply = JSON.parse(line);
  if (reply.id !== id) throw new Error(`reply id ${String(reply.id)} for request ${id}`);
  return reply;
}

export interface ToolReply {
  raw: string;
  isError: boolean;
  text: string;
  json: any;
}

export async function callTool(session: McpSession, name: string, args: Record<string, unknown> = {}): Promise<ToolReply> {
  const reply = await rpc(session, "tools/call", { name, arguments: args });
  if (reply.error) throw new Error(`tools/call ${name}: ${reply.error.message}`);
  const text: string = reply.result.content[0].text;
  let json: unknown;
  try {
    json = JSON.parse(text);
  } catch (error) {
    if (!(error instanceof SyntaxError)) throw error;
    json = undefined;
  }
  return { raw: JSON.stringify(reply), isError: reply.result.isError, text, json };
}

/** Every file under `dir`, relative path to content, symlinks skipped. */
export async function snapshotTree(dir: string): Promise<Map<string, string>> {
  const files = new Map<string, string>();
  const walk = async (current: string): Promise<void> => {
    for (const entry of await readdir(current, { withFileTypes: true })) {
      const path = join(current, entry.name);
      if (entry.isDirectory()) await walk(path);
      else if (entry.isFile()) files.set(relative(dir, path), await readFile(path, "utf8"));
    }
  };
  await walk(dir);
  return files;
}
