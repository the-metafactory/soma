import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { bootstrapSomaHome } from "../../src/flows/onboarding/index";
import { loadSomaHome, readTasteIndex } from "../../src/home/index";
import type { ProjectionInput } from "../../src/home/types";
import { projectAnthropicCoworkHome } from "../../src/substrates/adapters/anthropic-cowork";
import { projectAntigravity, projectAntigravityHome } from "../../src/substrates/adapters/antigravity/adapter";
import { projectClaudeCode, projectClaudeCodeHome } from "../../src/substrates/adapters/claude-code";
import { projectCodex, projectCodexHome } from "../../src/substrates/adapters/codex/adapter";
import { configureCodexAgentsImport } from "../../src/substrates/adapters/codex/install";
import { projectCursor } from "../../src/substrates/adapters/cursor";
import { projectDsh, projectDshHome } from "../../src/substrates/adapters/dsh/adapter";
import { projectGrok, projectGrokHome } from "../../src/substrates/adapters/grok/adapter";
import { projectPiDev, projectPiDevHome } from "../../src/substrates/adapters/pi-dev/adapter";
import { allInstallSpecs } from "../../src/substrates/index";
import type { Projection } from "../../src/substrates/types";
import { portableProjectionInput } from "../fixtures";

const TASTE = "# Taste\n\n## Writing: `/home/profile/taste/writing.md`\n\nShort sentences.\n";

const withTaste: ProjectionInput = {
  ...portableProjectionInput,
  profile: { ...portableProjectionInput.profile, taste: { content: TASTE } },
};

interface Surface {
  name: string;
  project: (input: ProjectionInput) => Projection;
  path: string;
  /** The file that tells the substrate to read the index; absent where the substrate loads it unprompted. */
  reader?: string;
}

const SURFACES: Surface[] = [
  { name: "claude-code workspace", project: projectClaudeCode, path: ".claude/soma/taste.md", reader: "CLAUDE.md" },
  { name: "claude-code", project: projectClaudeCodeHome, path: "rules/soma/TASTE.md" },
  { name: "cursor", project: projectCursor, path: ".cursor/rules/soma/TASTE.md", reader: ".cursorrules" },
  { name: "anthropic-cowork", project: projectAnthropicCoworkHome, path: "soma/taste.md", reader: "SOMA.md" },
  { name: "pi-dev workspace", project: projectPiDev, path: ".pi/extensions/soma-core/taste.md", reader: ".pi/extensions/soma-core/context.md" },
  { name: "pi-dev", project: (input) => projectPiDevHome(input, "/tmp/soma-home"), path: "agent/soma/taste.md", reader: "agent/extensions/soma.ts" },
  { name: "codex workspace", project: projectCodex, path: ".codex/soma/taste.md", reader: ".codex/soma/context.md" },
  { name: "codex", project: (input) => projectCodexHome(input, "/tmp/soma-home"), path: "memories/soma/taste.md", reader: "skills/soma/SKILL.md" },
  { name: "grok workspace", project: projectGrok, path: ".grok/rules/soma/taste.md", reader: ".grok/rules/soma/README.md" },
  { name: "grok", project: (input) => projectGrokHome(input, "/tmp/soma-home"), path: "skills/soma/taste.md", reader: "skills/soma/SKILL.md" },
  { name: "dsh workspace", project: projectDsh, path: ".dsh/soma/taste.md", reader: ".dsh/soma/context.md" },
  { name: "dsh", project: (input) => projectDshHome(input, "/tmp/soma-home"), path: "skills/soma/taste.md", reader: "skills/soma/SKILL.md" },
  { name: "antigravity", project: (input) => projectAntigravityHome(input, "/tmp/soma-home"), path: "plugins/soma/skills/soma/taste.md", reader: "plugins/soma/rules/AGENTS.md" },
];

function content(projection: Projection, path: string): string | undefined {
  return projection.files.find((file) => file.path === path)?.content;
}

test("the surfaces below cover every substrate that installs", () => {
  const covered = new Set(SURFACES.map((surface) => surface.name.split(" ")[0]));
  for (const spec of allInstallSpecs()) expect(covered.has(spec.substrate), `${spec.substrate} has no taste surface`).toBe(true);
});

describe.each(SURFACES)("$name", ({ project, path, reader }) => {
  test("projects the index unchanged", () => {
    expect(content(project(withTaste), path)).toBe(TASTE);
  });

  test("projects no index for a home without one", () => {
    expect(content(project(portableProjectionInput), path)).toBeUndefined();
  });

  test.if(reader !== undefined)("is told to read it", () => {
    expect(content(project(withTaste), reader ?? "")).toMatch(/taste\.md/i);
  });
});

test("the Antigravity workspace overlay, which can be committed, carries no taste", () => {
  const files = projectAntigravity(withTaste).files;
  expect(files.filter((file) => /taste/i.test(file.path) || /taste\.md|Short sentences/i.test(file.content))).toEqual([]);
});

test("pi-dev puts the index in the system prompt, read once per session", () => {
  const extension = content(projectPiDevHome(withTaste, "/tmp/soma-home"), "agent/extensions/soma.ts") ?? "";
  expect(extension).toContain("${taste}");
  expect(extension).toContain("cachedTaste = undefined;");
  const messagePath = extension.slice(extension.indexOf('pi.on("before_agent_start"'), extension.indexOf("const somaPrompt"));
  expect(messagePath).toContain("const taste = tasteIndex();");
  expect(messagePath).not.toContain("/taste.md");
  new Bun.Transpiler({ loader: "ts" }).transformSync(extension);
});

describe("on disk", () => {
  let root: string;
  beforeEach(async () => { root = await mkdtemp(join(tmpdir(), "soma-taste-")); });
  afterEach(async () => { await rm(root, { recursive: true, force: true }); });

  test("a bootstrapped home has no taste index and loads as before", async () => {
    const somaHome = join(root, ".soma");
    await bootstrapSomaHome({ somaHome });
    expect((await loadSomaHome(somaHome)).profile).not.toHaveProperty("taste");
  });

  test("every pointer in the projected index resolves to a file a session can open", async () => {
    const somaHome = join(root, ".soma");
    await bootstrapSomaHome({ somaHome });
    const tasteDir = join(somaHome, "profile", "taste");
    await mkdir(join(tasteDir, "brands"), { recursive: true });
    await writeFile(join(tasteDir, "writing.md"), "writing detail");
    await writeFile(join(tasteDir, "brands", "acme.json"), "{}");
    await writeFile(join(tasteDir, "index.md"), "# Taste\n\nOpen `taste/writing.md` first, then `taste/brands/acme.json`. Plain taste/writing.md stays.\n");

    const projected = content(projectClaudeCodeHome(await loadSomaHome(somaHome)), "rules/soma/TASTE.md") ?? "";
    const pointers = [...projected.matchAll(/`([^`]+)`/g)].map((match) => match[1]);
    expect(pointers).toEqual([join(tasteDir, "writing.md"), join(tasteDir, "brands", "acme.json")]);
    expect(await readFile(pointers[0], "utf8")).toBe("writing detail");
    expect(await readFile(pointers[1], "utf8")).toBe("{}");
    expect(projected).toContain("Plain taste/writing.md stays.");
  });

  test("an index that exists but cannot be read fails loudly", async () => {
    await mkdir(join(root, "taste", "index.md"), { recursive: true });
    await expect(readTasteIndex(root)).rejects.toThrow();
  });

  test("the codex AGENTS import follows the projected file", async () => {
    const line = "@./memories/soma/taste.md";
    const agents = () => readFile(join(root, "AGENTS.md"), "utf8");
    await mkdir(join(root, "memories/soma"), { recursive: true });
    await configureCodexAgentsImport(root);
    expect(await agents()).not.toContain(line);

    await writeFile(join(root, "memories/soma/taste.md"), TASTE);
    await configureCodexAgentsImport(root);
    await configureCodexAgentsImport(root);
    expect((await agents()).split("\n").filter((entry) => entry === line)).toHaveLength(1);

    await rm(join(root, "memories/soma/taste.md"));
    await configureCodexAgentsImport(root);
    expect(await agents()).not.toContain(line);
  });
});
