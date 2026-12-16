import { mkdir, mkdtemp, readFile, rm, stat, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { expect, test } from "bun:test";
import { bootstrapSomaHome } from "../../src/flows/onboarding/home-bootstrap";
import { buildCodexHomeProjection } from "../../src/substrates/index";
import { loadSomaHome, loadSomaProfile } from "../../src/home/index";

async function withTempHome<T>(fn: (homeDir: string) => Promise<T>): Promise<T> {
  const homeDir = await mkdtemp(join(tmpdir(), "soma-bootstrap-"));

  try {
    return await fn(homeDir);
  } finally {
    await rm(homeDir, { recursive: true, force: true });
  }
}

test("bootstraps a soma home with starter profile and memory layout", async () => {
  await withTempHome(async (homeDir) => {
    const result = await bootstrapSomaHome({ homeDir });
    const somaHome = join(homeDir, ".soma");

    expect(result.somaHome).toBe(somaHome);
    expect(result.context.profile.assistant.name).toBe("soma");
    expect(result.context.profile.principal.preferredName).toBe("Principal");
    expect(result.context.profile.purpose.missions).toContain("Establish Soma as the durable personal assistant home.");
    expect(result.context.profile.memory.learning).toBe(join(somaHome, "memory/LEARNING"));

    await expect(readFile(join(somaHome, "profile/assistant.md"), "utf8")).resolves.toContain("# Assistant");
    const workMemory = await stat(join(somaHome, "memory/WORK"));
    expect(workMemory.isDirectory()).toBe(true);
    await expect(readFile(join(somaHome, "policy/README.md"), "utf8")).resolves.toContain("Soma Policy");
  });
});

test("soma#329: loads a pre-rename home that still has profile/telos.md", async () => {
  await withTempHome(async (homeDir) => {
    const { somaHome } = await bootstrapSomaHome({ homeDir });

    // Simulate a home created before the Telos→Purpose rename: drop the new
    // purpose.md and leave a legacy telos.md in its place.
    await rm(join(somaHome, "profile/purpose.md"), { force: true });
    await writeFile(
      join(somaHome, "profile/telos.md"),
      "# Telos\n\nMission: Legacy mission from a pre-rename home.\n\n## Goals\n\n- Keep loading after the rename.\n",
      "utf8",
    );

    const profile = await loadSomaProfile(somaHome);
    expect(profile.purpose.mission).toBe("Legacy mission from a pre-rename home.");
    expect(profile.purpose.missions).toContain("Keep loading after the rename.");
  });
});

test("loads edited soma home profile files into context", async () => {
  await withTempHome(async (homeDir) => {
    const { somaHome } = await bootstrapSomaHome({ homeDir });

    await writeFile(
      join(somaHome, "profile/principal.md"),
      ["# Principal", "", "Name: jc", "Preferred name: JC", "", "## Profile", "", "- timezone: Europe/Zurich"].join("\n"),
      "utf8",
    );

    const context = await loadSomaHome(somaHome);

    expect(context.profile.principal.name).toBe("jc");
    expect(context.profile.principal.preferredName).toBe("JC");
    expect(context.profile.principal.profile).toEqual({
      timezone: "Europe/Zurich",
    });
  });
});

test("loads profile without loading skill file payloads", async () => {
  await withTempHome(async (homeDir) => {
    const { somaHome } = await bootstrapSomaHome({ homeDir });
    await mkdir(join(somaHome, "skills", "heavy"), { recursive: true });
    await writeFile(join(somaHome, "skills", "heavy", "SKILL.md"), "# Heavy\n\nname: heavy\n", "utf8");
    await writeFile(join(somaHome, "skills", "heavy", "payload.md"), "large payload that startup context must not read\n", "utf8");

    const profile = await loadSomaProfile(somaHome);

    expect(profile.principal.preferredName).toBe("Principal");
    expect("skills" in profile).toBe(false);
  });
});

test("skill file scan skips vendor dirs and binary files", async () => {
  await withTempHome(async (homeDir) => {
    const { somaHome } = await bootstrapSomaHome({ homeDir });
    const skillRoot = join(somaHome, "skills", "vendored");
    await mkdir(join(skillRoot, "node_modules", "dep"), { recursive: true });
    await writeFile(join(skillRoot, "SKILL.md"), "---\nname: vendored\n---\n\n# Vendored\n", "utf8");
    await writeFile(join(skillRoot, "README.md"), "keep me\n", "utf8");
    await writeFile(join(skillRoot, "node_modules", "dep", "index.js"), "module.exports = {};\n", "utf8");
    await writeFile(join(skillRoot, "binary.bin"), Buffer.from([0, 1, 2, 3, 0, 4]));

    const context = await loadSomaHome(somaHome);
    const skill = context.profile.skills.find((entry) => entry.name === "vendored");

    expect(skill).toBeDefined();
    const paths = (skill?.files ?? []).map((file) => file.path);
    expect(paths).toContain("README.md");
    expect(paths.some((path) => path.startsWith("node_modules/"))).toBe(false);
    expect(paths).not.toContain("binary.bin");
  });
});

test("bootstrapped soma home feeds codex home projection", async () => {
  await withTempHome(async (homeDir) => {
    const { context, somaHome } = await bootstrapSomaHome({ homeDir });
    const projection = buildCodexHomeProjection(context, { homeDir });

    expect(projection.somaHome).toBe(somaHome);
    expect(projection.bundle.instructions).toContain("Soma source of truth");
    expect(projection.bundle.files.find((file) => file.path === "memories/soma/context.md")?.content).toContain(
      "Establish Soma as the durable personal assistant home.",
    );
  });
});

test("bootstrap does not overwrite existing profile files", async () => {
  await withTempHome(async (homeDir) => {
    const first = await bootstrapSomaHome({ homeDir });
    await writeFile(join(first.somaHome, "profile/assistant.md"), "# Assistant\n\nName: custom\n", "utf8");

    const second = await bootstrapSomaHome({ homeDir });

    expect(second.context.profile.assistant.name).toBe("custom");
  });
});

test("AC-1: bootstrap creates ~/.soma/vsa/ + .templates/ + INDEX.md + memory/STATE/", async () => {
  const { stat } = await import("node:fs/promises");
  await withTempHome(async (homeDir) => {
    const { somaHome } = await bootstrapSomaHome({ homeDir });
    const vsaDir = await stat(join(somaHome, "vsa"));
    expect(vsaDir.isDirectory()).toBe(true);
    const templatesDir = await stat(join(somaHome, "vsa", ".templates"));
    expect(templatesDir.isDirectory()).toBe(true);
    const stateDir = await stat(join(somaHome, "memory", "STATE"));
    expect(stateDir.isDirectory()).toBe(true);
    const indexFile = await stat(join(somaHome, "vsa", "INDEX.md"));
    expect(indexFile.isFile()).toBe(true);
  });
});

test("AC-6: bootstrap is idempotent for VSA storage layout", async () => {
  const { stat, readFile } = await import("node:fs/promises");
  await withTempHome(async (homeDir) => {
    const first = await bootstrapSomaHome({ homeDir });
    const firstIndex = await readFile(join(first.somaHome, "vsa", "INDEX.md"), "utf8");

    // User edits INDEX.md — second bootstrap must not overwrite
    await writeFile(join(first.somaHome, "vsa", "INDEX.md"), "# Custom Index\n\nMy entries.\n", "utf8");

    const second = await bootstrapSomaHome({ homeDir });
    const secondIndex = await readFile(join(second.somaHome, "vsa", "INDEX.md"), "utf8");

    expect(secondIndex).toBe("# Custom Index\n\nMy entries.\n");
    expect(firstIndex).not.toBe(secondIndex);
    // Directories still present
    expect((await stat(join(second.somaHome, "vsa", ".templates"))).isDirectory()).toBe(true);
  });
});

test("AC-3: SomaActiveVsaState type exported with correct shape", () => {
  // Type-only export — verify usable shape via type-checked literal.
  const sample: import("../../src/vsa/types").SomaActiveVsaState = {
    activeSlug: null,
    runId: null,
    updatedAt: "2026-05-17T00:00:00.000Z",
  };
  expect(sample.activeSlug).toBeNull();
  expect(sample.runId).toBeNull();
  expect(sample.updatedAt).toContain("2026");
});

test("AC-5: ProjectionInput.activeVsa unchanged shape after bootstrap", async () => {
  await withTempHome(async (homeDir) => {
    const { context } = await bootstrapSomaHome({ homeDir });
    // No activeVsa expected on fresh bootstrap — bootstrap doesn't seed one
    expect(context.activeVsa).toBeUndefined();
    // Bootstrap returns the same shape callers always saw
    expect(context.profile).toBeDefined();
  });
});
