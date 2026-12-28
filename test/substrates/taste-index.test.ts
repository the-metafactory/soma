import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { existsSync } from "node:fs";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { bootstrapSomaHome, installSomaForAnthropicCowork, installSomaForClaudeCode, installSomaForCodex, installSomaForCursor, installSomaForDsh, installSomaForPiDev } from "../../src/flows/onboarding/index";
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
import type { InstallSubstrate } from "../../src/policy/types";
import type { Projection, SomaInstallOptions, SomaInstallResult } from "../../src/substrates/types";
import { portableProjectionInput } from "../fixtures";
import { recordingBun, runPiExtension } from "../fixtures/fake-pi";
import { installSomaForAntigravity, installSomaForGrok } from "../fixtures/shared-runtime";
import { STUB_RUNTIME_SOURCE } from "../fixtures/stub-runtime";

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

type Installer = (options: SomaInstallOptions) => Promise<SomaInstallResult>;

const onStub = (install: Installer): Installer => (options) => install({ ...options, runtimeSourceRoot: STUB_RUNTIME_SOURCE });

const INSTALLERS: [InstallSubstrate, Installer][] = [
  ["claude-code", onStub(installSomaForClaudeCode)],
  ["codex", onStub(installSomaForCodex)],
  ["pi-dev", onStub(installSomaForPiDev)],
  ["cursor", onStub(installSomaForCursor)],
  ["grok", installSomaForGrok],
  ["dsh", onStub(installSomaForDsh)],
  ["antigravity", installSomaForAntigravity],
  ["anthropic-cowork", onStub(installSomaForAnthropicCowork)],
];

test("the installers below cover every substrate that installs", () => {
  expect(INSTALLERS.map(([substrate]) => substrate).sort()).toEqual(allInstallSpecs().map((spec) => spec.substrate).sort());
});

function content(projection: Projection, path: string): string | undefined {
  return projection.files.find((file) => file.path === path)?.content;
}

function homeSurface(substrate: InstallSubstrate): Surface {
  const surface = SURFACES.find((entry) => entry.name === substrate);
  if (surface === undefined) throw new Error(`No home surface for ${substrate}`);
  return surface;
}

/** Soma does not own the folder here, so an install deletes nothing in it. */
const KEEPS_COPY: InstallSubstrate[] = ["grok", "anthropic-cowork"];

/** The files that name the index only while there is one. The other substrates load it by folder or say "when present". */
const CONDITIONAL_READERS = new Map<InstallSubstrate, string[]>([
  ["codex", ["AGENTS.md"]],
  ["grok", ["skills/soma/SKILL.md", "agents/soma-explore.md"]],
  ["anthropic-cowork", ["SOMA.md"]],
]);

test("the surfaces above cover every substrate that installs", () => {
  for (const spec of allInstallSpecs()) expect(homeSurface(spec.substrate).name).toBe(spec.substrate);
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

  test.each(INSTALLERS)("after the index is deleted, no %s session is sent to its copy", async (substrate, install) => {
    const surface = homeSurface(substrate);
    const index = join(root, ".soma", "profile", "taste", "index.md");
    await bootstrapSomaHome({ somaHome: join(root, ".soma") });
    await mkdir(join(index, ".."), { recursive: true });
    await writeFile(index, TASTE);
    const { rootDir } = (await install({ homeDir: root })).substrateHome;
    const copy = join(rootDir, surface.path);
    const readers = (CONDITIONAL_READERS.get(substrate) ?? []).map((path) => join(rootDir, path));
    expect(await readFile(copy, "utf8")).toBe(TASTE);
    for (const reader of readers) expect(await readFile(reader, "utf8")).toMatch(/taste\.md/i);

    await rm(index);
    await install({ homeDir: root });
    expect(existsSync(copy)).toBe(KEEPS_COPY.includes(substrate));
    for (const reader of readers) expect(await readFile(reader, "utf8")).not.toMatch(/taste\.md/i);
  }, 60_000);

  test.each(INSTALLERS.filter(([substrate]) => KEEPS_COPY.includes(substrate)))("an install on %s without an index leaves the principal's own taste.md alone", async (substrate, install) => {
    const { rootDir } = (await install({ homeDir: root })).substrateHome;
    const own = join(rootDir, homeSurface(substrate).path);
    await writeFile(own, "written by hand");
    await install({ homeDir: root });
    expect(await readFile(own, "utf8")).toBe("written by hand");
  }, 60_000);

  test("pi-dev puts the index in the system prompt and reads it once per session", async () => {
    const copy = join(root, ".pi/agent/soma/taste.md");
    await mkdir(join(copy, ".."), { recursive: true });
    await writeFile(copy, "first taste");
    const extension = content(projectPiDevHome(withTaste, join(root, ".soma")), "agent/extensions/soma.ts") ?? "";
    await writeFile(join(root, "soma.ts"), extension);
    const extensionPath = join(root, "with-put-taste.ts");
    await writeFile(extensionPath, `import { writeFileSync } from "node:fs";
import soma from "./soma.ts";
export default (pi) => {
  soma(pi);
  pi.registerTool({ name: "put_taste", execute: (_id, { text }) => writeFileSync(${JSON.stringify(copy)}, text) });
};
`);

    const prompt = { event: "before_agent_start", payload: { prompt: "hello", systemPrompt: "" } };
    const results = runPiExtension({
      extensionPath, runtimeHome: root, bun: await recordingBun(root), cwd: root,
      calls: [{ event: "session_start" }, prompt, { tool: "put_taste", params: { text: "second taste" } }, prompt, { event: "session_start" }, prompt],
    });
    const seen = [results[1], results[3], results[5]].map((result) => /(first|second) taste/.exec(JSON.stringify(result))?.[0]);
    expect(seen).toEqual(["first taste", "first taste", "second taste"]);
  }, 60_000);

  test("a home path that holds replacement patterns is inserted as it is", async () => {
    const profile = join(root, "$& $$");
    await mkdir(join(profile, "taste"), { recursive: true });
    await writeFile(join(profile, "taste", "index.md"), "Open `taste/writing.md`.");
    expect((await readTasteIndex(profile))?.content).toBe(`Open \`${join(profile, "taste", "writing.md")}\`.`);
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
