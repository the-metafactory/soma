import { expect, test } from "bun:test";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { projectAntigravity, projectAntigravityHome } from "../../src/substrates/adapters/antigravity/adapter";
import { projectClaudeCode, projectClaudeCodeHome } from "../../src/substrates/adapters/claude-code";
import { projectCodex, projectCodexHome } from "../../src/substrates/adapters/codex/adapter";
import { projectCursor } from "../../src/substrates/adapters/cursor";
import { projectDsh, projectDshHome } from "../../src/substrates/adapters/dsh/adapter";
import { projectGrok, projectGrokHome } from "../../src/substrates/adapters/grok/adapter";
import { projectPiDev, projectPiDevHome } from "../../src/substrates/adapters/pi-dev/adapter";
import type { Projection } from "../../src/substrates/types";
import { type ProjectionInput } from "../../src/home/types";
import { projectAnthropicCoworkHome } from "../../src/substrates/adapters/anthropic-cowork";
import { configureCodexAgentsImport } from "../../src/substrates/adapters/codex/install";
import { readWorkingMethod, WORKING_METHOD_HEADING } from "../../src/home/index";
import { workingMethodFile } from "../../src/substrates/adapters/shared/index";
import { portableProjectionInput } from "../fixtures";

const WORKING_METHOD = `${WORKING_METHOD_HEADING}\n\n## Principles\n\n| \`/home/references/principles/reproduce-first.md\` | a bug report |\n`;

const withMethod: ProjectionInput = {
  ...portableProjectionInput,
  profile: { ...portableProjectionInput.profile, workingMethod: { content: WORKING_METHOD } },
};

const withoutMethod: ProjectionInput = {
  ...portableProjectionInput,
  profile: { ...portableProjectionInput.profile, workingMethod: undefined },
};

function methodFiles(input: ProjectionInput): { name: string; file?: { path: string; content: string } }[] {
  const pick = (name: string, projection: Projection, path: string) => ({
    name,
    file: projection.files.find((candidate) => candidate.path === path),
  });
  return [
    pick("claude-code (workspace)", projectClaudeCode(input), ".claude/soma/principles.md"),
    pick("claude-code (home)", projectClaudeCodeHome(input), "rules/soma/PRINCIPLES.md"),
    pick("cursor", projectCursor(input), ".cursor/rules/soma/PRINCIPLES.md"),
    pick("anthropic-cowork", projectAnthropicCoworkHome(input), "soma/principles.md"),
    pick("pi-dev (workspace)", projectPiDev(input), ".pi/extensions/soma-core/principles.md"),
    pick("pi-dev (home)", projectPiDevHome(input, "/tmp/soma-home"), "agent/soma/principles.md"),
    pick("codex (workspace)", projectCodex(input), ".codex/soma/principles.md"),
    pick("codex (home)", projectCodexHome(input, "/tmp/soma-home"), "memories/soma/principles.md"),
    pick("grok (workspace)", projectGrok(input), ".grok/rules/soma/principles.md"),
    pick("grok (home)", projectGrokHome(input, "/tmp/soma-home"), "skills/soma/principles.md"),
    pick("dsh (workspace)", projectDsh(input), ".dsh/soma/principles.md"),
    pick("dsh (home)", projectDshHome(input, "/tmp/soma-home"), "skills/soma/principles.md"),
    pick("antigravity (workspace)", projectAntigravity(input), ".agents/plugins/soma/skills/soma/principles.md"),
    pick("antigravity (home)", projectAntigravityHome(input, "/tmp/soma-home"), "plugins/soma/skills/soma/principles.md"),
  ];
}

function text(projection: Projection, path: string): string {
  return projection.files.find((file) => file.path === path)?.content ?? "";
}

test("every substrate projects the working method, byte-identical across substrates", () => {
  for (const { name, file } of methodFiles(withMethod)) {
    expect(file, `${name} did not project the working method`).toBeDefined();
    expect(file?.content, `${name} re-rendered the working method`).toBe(WORKING_METHOD);
  }
});

test("no substrate is told to copy a card's steps into the todo list", async () => {
  const root = await mkdtemp(join(tmpdir(), "soma-working-method-card-rule-"));
  try {
    const skillsDir = join(root, "skills");
    const referencesDir = join(skillsDir, "the-algorithm", "references");
    await mkdir(referencesDir, { recursive: true });
    await writeFile(join(referencesDir, "principles.md"), "# Principles\n\n| File | When |\n| --- | --- |\n| `references/principles/reproduce-first.md` | a bug report |\n");
    await mkdir(join(skillsDir, "playbooks"), { recursive: true });
    await writeFile(join(skillsDir, "playbooks", "SKILL.md"), "---\nname: playbooks\n---\n\n# Playbooks\n\n| File | When |\n| --- | --- |\n| `references/bug-fix.md` | broken |\n");
    const workingMethod = await readWorkingMethod(referencesDir, skillsDir);
    const input: ProjectionInput = { ...portableProjectionInput, profile: { ...portableProjectionInput.profile, workingMethod } };
    for (const { name, file } of methodFiles(input)) {
      expect(file?.content, `${name} did not project the card rule`).toContain("the card states what the work must satisfy");
      expect(file?.content, `${name} still says to copy steps`).not.toMatch(/verbatim|todo list|copy its steps/i);
    }
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test("a home without the-algorithm projects no working-method file", () => {
  for (const { name, file } of methodFiles(withoutMethod)) {
    expect(file, `${name} projected a working method with no source`).toBeUndefined();
  }
});

test("every substrate is told to read the working method, not just handed the file", () => {
  const instructionSurfaces: { name: string; text: string }[] = [
    { name: "claude-code (CLAUDE.md)", text: text(projectClaudeCode(withMethod), "CLAUDE.md") },
    { name: "cursor (.cursorrules)", text: text(projectCursor(withMethod), ".cursorrules") },
    { name: "anthropic-cowork (SOMA.md)", text: text(projectAnthropicCoworkHome(withMethod), "SOMA.md") },
    { name: "anthropic-cowork (README)", text: text(projectAnthropicCoworkHome(withMethod), "soma/README.md") },
    { name: "codex (home SKILL.md)", text: text(projectCodexHome(withMethod, "/tmp/soma-home"), "skills/soma/SKILL.md") },
    { name: "grok (home SKILL.md)", text: text(projectGrokHome(withMethod, "/tmp/soma-home"), "skills/soma/SKILL.md") },
    { name: "grok (rules README)", text: text(projectGrok(withMethod), ".grok/rules/soma/README.md") },
    { name: "pi-dev (workspace context)", text: text(projectPiDev(withMethod), ".pi/extensions/soma-core/context.md") },
    { name: "codex (workspace context)", text: text(projectCodex(withMethod), ".codex/soma/context.md") },
    { name: "grok (workspace context)", text: text(projectGrok(withMethod), ".grok/rules/soma/context.md") },
    { name: "dsh (home SKILL.md)", text: text(projectDshHome(withMethod, "/tmp/soma-home"), "skills/soma/SKILL.md") },
    { name: "dsh (workspace context)", text: text(projectDsh(withMethod), ".dsh/soma/context.md") },
    { name: "antigravity (home AGENTS.md)", text: text(projectAntigravityHome(withMethod, "/tmp/soma-home"), "plugins/soma/rules/AGENTS.md") },
    { name: "antigravity (workspace AGENTS.md)", text: text(projectAntigravity(withMethod), ".agents/plugins/soma/rules/AGENTS.md") },
  ];

  const projecting = methodFiles(withMethod)
    .filter((entry) => entry.file !== undefined)
    .map((entry) => entry.name.replace(/ \(.*/, ""));
  for (const substrate of new Set(projecting)) {
    expect(
      instructionSurfaces.some((surface) => surface.name.startsWith(substrate)),
      `${substrate} projects the working method but no instruction surface is checked for it`,
    ).toBe(true);
  }
  for (const { name, text: content } of instructionSurfaces) {
    expect(content.toLowerCase(), `${name} never names principles.md`).toContain("principles.md");
  }
});

test("pi-dev appends the working method to the system prompt, and the extension still parses", () => {
  const extension = text(projectPiDevHome(withMethod, "/tmp/soma-home"), "agent/extensions/soma.ts");
  expect(extension).toContain("cachedWorkingMethod ??= readOptional(`${PI_SOMA_HOME}/principles.md`)");
  expect(extension).toContain("${principles}");
  expect(extension).toContain("cachedWorkingMethod = undefined;");

  const messagePath = extension.slice(extension.indexOf('pi.on("before_agent_start"'), extension.indexOf("const somaPrompt"));
  expect(messagePath).toContain("const principles = workingMethod();");
  expect(messagePath).not.toContain("readOptional(`${PI_SOMA_HOME}/principles.md`)");

  // learning-pi-dev-generated-code-guards: toContain passes on broken output;
  // transpiling is what proves the emitted extension parses.
  new Bun.Transpiler({ loader: "ts" }).transformSync(extension);
});

test("the loader names each index's installed folder once and lists its entries by name", async () => {
  const root = await mkdtemp(join(tmpdir(), "soma-working-method-"));
  try {
    const skillsDir = join(root, "skills");
    const referencesDir = join(skillsDir, "the-algorithm", "references");
    const playbooksDir = join(skillsDir, "playbooks");
    expect(await readWorkingMethod(referencesDir, skillsDir)).toBeUndefined();

    await mkdir(referencesDir, { recursive: true });
    await writeFile(
      join(referencesDir, "principles.md"),
      "# Principles\n\nRead `references/principles.local.md` first.\n\n| File | When |\n| --- | --- |\n| `references/principles/reproduce-first.md` | a bug report |\n",
    );
    const vanilla = (await readWorkingMethod(referencesDir, skillsDir))?.content ?? "";
    expect(vanilla).toContain("## Principles");
    expect(vanilla).not.toContain("## Playbooks");
    expect(vanilla).not.toContain("matches a card");

    await mkdir(playbooksDir, { recursive: true });
    await writeFile(
      join(playbooksDir, "SKILL.md"),
      "---\nname: playbooks\ndisable-model-invocation: true\n---\n\n# Playbooks\n\n| File | When |\n| --- | --- |\n| `references/bug-fix.md` | broken |\n",
    );

    const content = (await readWorkingMethod(referencesDir, skillsDir))?.content ?? "";
    expect(content.startsWith(`${WORKING_METHOD_HEADING}\n`)).toBe(true);
    expect(content).toContain("## Principles");
    expect(content).toContain("## Playbooks");
    expect(content).toContain("the card states what the work must satisfy");
    expect(content).toContain("Its guards bind in every mode");
    expect(content).toContain(`\`${referencesDir}/principles/<name>.md\``);
    expect(content).toContain(`\`${referencesDir}/principles.md\``);
    expect(content).toContain("- reproduce-first: a bug report\n");
    expect(content).toContain(`\`${join(playbooksDir, "references", "<name>.md")}\``);
    expect(content).toContain("- bug-fix: broken");
    expect(content).not.toContain("`references/");
    expect(content).not.toContain("disable-model-invocation");
    expect(content).not.toMatch(/^# (Principles|Playbooks)$/m);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

/** The file a substrate gets, Triggers section included. */
async function projectedMethod(referencesDir: string, skillsDir: string): Promise<string> {
  const workingMethod = await readWorkingMethod(referencesDir, skillsDir);
  const input = { ...portableProjectionInput, profile: { ...portableProjectionInput.profile, workingMethod } };
  return workingMethodFile(input, "principles.md")[0]?.content ?? "";
}

test("the loader lists only installed skills that declare a route, by name", async () => {
  const root = await mkdtemp(join(tmpdir(), "soma-working-method-triggers-"));
  try {
    const skillsDir = join(root, "skills");
    const referencesDir = join(skillsDir, "the-algorithm", "references");
    await mkdir(referencesDir, { recursive: true });
    await writeFile(join(referencesDir, "principles.md"), "# Principles\n\n| File | When |\n| --- | --- |\n| `references/principles/reproduce-first.md` | a bug report |\n");
    await writeFile(join(skillsDir, "the-algorithm", "SKILL.md"), "---\nname: the-algorithm\n---\n\nroute: in the body, not frontmatter\n");
    for (const [name, frontmatter] of [
      ["benchmark-checklist", 'name: benchmark-checklist\ndisable-model-invocation: true\nroute: "running a benchmark | claiming a speedup"'],
      ["hidden-no-route", "name: hidden-no-route\ndisable-model-invocation: true"],
    ]) {
      await mkdir(join(skillsDir, name), { recursive: true });
      await writeFile(join(skillsDir, name, "SKILL.md"), `---\n${frontmatter}\n---\n\n# ${name}\n`);
    }
    await writeFile(join(skillsDir, ".DS_Store"), "");

    const content = await projectedMethod(referencesDir, skillsDir);
    const triggers = content.slice(content.indexOf("## Triggers"));
    expect(triggers).toContain(`\`${join(skillsDir, "<name>", "SKILL.md")}\``);
    expect(triggers.split("\n").filter((line) => line.startsWith("- "))).toEqual(["- benchmark-checklist: running a benchmark | claiming a speedup"]);

    await rm(join(skillsDir, "benchmark-checklist"), { recursive: true });
    expect(await projectedMethod(referencesDir, skillsDir)).not.toContain("## Triggers");
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test("an index without the expected table points at its file instead of listing nothing", async () => {
  const root = await mkdtemp(join(tmpdir(), "soma-working-method-no-table-"));
  try {
    const playbooks = join(root, "playbooks");
    await mkdir(playbooks, { recursive: true });
    await writeFile(join(playbooks, "SKILL.md"), "# Playbooks\n\n- [bug fix](references/bug-fix.md)\n");
    expect((await readWorkingMethod(join(root, "the-algorithm", "references"), root))?.content).toContain(`The full list is in \`${join(playbooks, "SKILL.md")}\`.`);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test("a table with a row the loader cannot read keeps the readable entries and points at the index", async () => {
  const root = await mkdtemp(join(tmpdir(), "soma-working-method-mixed-"));
  try {
    const playbooks = join(root, "playbooks");
    const index = join(playbooks, "SKILL.md");
    const table = "# Playbooks\n\n| Card | Task shape |\n| --- | --- |\n| `references/bug-fix.md` | broken |\n";
    await mkdir(playbooks, { recursive: true });
    const load = async (source: string): Promise<string> => {
      await writeFile(index, source);
      return (await readWorkingMethod(join(root, "the-algorithm", "references"), root))?.content ?? "";
    };
    for (const row of [
      "| `references/feature.md` | new behavior |  ",
      "`references/feature.md` | new behavior",
      "| [feature](references/feature.md) | new behavior |",
      "| `references/elsewhere/feature.md` | new behavior |",
    ]) {
      const content = await load(`${table}${row}\n\n| \`references/outside-a-table.md\` | stray |\n`);
      expect(content).toContain("- bug-fix: broken\n");
      expect(content).not.toContain("- feature:");
      expect(content).toContain(`The full list is in \`${index}\`.`);
    }
    for (const source of [table, table.replaceAll("\n", "\r\n")]) {
      const content = await load(`${source}\nProse with a | pipe.\n`);
      expect(content).toContain("- bug-fix: broken");
      expect(content).not.toContain("The full list is in");
    }
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test("the shipped index leaves no relative pointer behind after rendering, and ships no cards", async () => {
  const referencesDir = join(import.meta.dir, "../..", "src", "skills", "the-algorithm", "references");
  const content = (await readWorkingMethod(referencesDir, join(import.meta.dir, "../..", "src", "skills")))?.content ?? "";
  expect(content).toContain("## Principles");
  expect(content).toContain("Name only principles whose file you read this session");
  expect(content).not.toContain("The full list is in");
  expect(content).not.toContain("## Playbooks");
  expect(content).not.toContain("`references/");
});

test("codex AGENTS import follows the working method: appended when projected, removed when not", async () => {
  const codexHome = await mkdtemp(join(tmpdir(), "soma-codex-wm-"));
  try {
    await mkdir(join(codexHome, "memories/soma"), { recursive: true });
    await configureCodexAgentsImport(codexHome);
    expect(await readFile(join(codexHome, "AGENTS.md"), "utf8")).not.toContain("@./memories/soma/principles.md");

    await writeFile(join(codexHome, "memories/soma/principles.md"), WORKING_METHOD, "utf8");
    await configureCodexAgentsImport(codexHome);
    await configureCodexAgentsImport(codexHome);
    expect((await readFile(join(codexHome, "AGENTS.md"), "utf8")).match(/^@\.\/memories\/soma\/principles\.md$/gm)).toHaveLength(1);

    await rm(join(codexHome, "memories/soma/principles.md"));
    await configureCodexAgentsImport(codexHome);
    expect(await readFile(join(codexHome, "AGENTS.md"), "utf8")).not.toContain("@./memories/soma/principles.md");
  } finally {
    await rm(codexHome, { recursive: true, force: true });
  }
});
