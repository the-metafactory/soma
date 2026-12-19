import { mkdir, readdir, readFile, writeFile } from "node:fs/promises";
import { join, relative } from "node:path";
import { describe, expect, test } from "bun:test";
import { runSomaCli } from "../../src/cli";
import { INSTALL_SUBSTRATES, parseExportArgs, parseInstallArgs } from "../../src/cli/substrate-lifecycle";
import { bootstrapSomaHome } from "../../src/flows/onboarding/index";
import { loadSomaHome } from "../../src/home/index";
import {
  PUBLIC_SAFE_SOMA_HOME,
  PublicSafeProjectionError,
  assertPublicSafeProjection,
  isPublicSkill,
  publicSafePrivateMarkers,
  scrubProjectionInputForPublicSafe,
} from "../../src/substrates/public-safe";
import type { ProjectionInput } from "../../src/home/types";
import { buildSubstrateHomeProjection, installBundledSkillsIntoHome } from "../../src/substrates/index";
import { STUB_RUNTIME } from "../fixtures/stub-runtime";
import { withTempHome } from "../fixtures/temp-home";

// One canary per compartment the plan names. Each is a token no public text
// contains, so a hit anywhere in the output is a leak.
const CANARY = {
  principal: "CanaryPrincipalQuokka",
  principalProfile: "CanaryProfileWombat",
  assistant: "CanaryAssistantNumbat",
  mission: "CanaryMissionPlatypus",
  principle: "CanaryPrincipleBilby",
  commitment: "CanaryCommitmentDingo",
  goal: "CanaryGoalWording Echidna",
  goalBody: "CanaryGoalBodyKookaburra",
  semantic: "CanarySemanticMemoryWallaby",
  relationship: "CanaryRelationshipCassowary",
  memoryIndex: "CanaryMemoryIndexPossum",
  privateSkill: "CanaryPrivateSkillTaipan",
  localOverlay: "CanaryLocalOverlayGalah",
} as const;

const PUBLIC_SKILL_TEXT = "PublicSkillBodyMarker";
const OFFICIAL_SKILL_TEXT = "OfficialPackSkillMarker";

async function writeHomeFile(somaHome: string, path: string, content: string): Promise<void> {
  await mkdir(join(somaHome, path, ".."), { recursive: true });
  await writeFile(join(somaHome, path), content, "utf8");
}

/** A Soma home with a canary in every private compartment, and one public skill of each kind. */
async function seedCanaryHome(homeDir: string): Promise<string> {
  const { somaHome } = await bootstrapSomaHome({ homeDir });
  await installBundledSkillsIntoHome({ homeDir });
  await writeHomeFile(somaHome, "profile/assistant.md", `# Assistant\n\nName: ${CANARY.assistant}\nDisplay name: ${CANARY.assistant}\n`);
  await writeHomeFile(
    somaHome,
    "profile/principal.md",
    `# Principal\n\nName: ${CANARY.principal}\nPreferred name: ${CANARY.principal}\n\n## Profile\n\n- location: ${CANARY.principalProfile}\n`,
  );
  await writeHomeFile(
    somaHome,
    "profile/purpose.md",
    [
      "# Purpose",
      "",
      `Mission: ${CANARY.mission}`,
      "",
      "## Missions",
      "",
      `- M0 — ${CANARY.mission}`,
      "",
      "## Principles",
      "",
      `- ${CANARY.principle}`,
      "",
      "## Commitments",
      "",
      `- ${CANARY.commitment}`,
      "",
    ].join("\n"),
  );
  await writeHomeFile(
    somaHome,
    "profile/goals/G5.md",
    `---\nid: G5\nstatus: active\nsupports: [M0]\nsensor: canary-sensor\nreview_by: 2027-01-01\n---\n${CANARY.goal}\n\n${CANARY.goalBody}\n`,
  );
  await writeHomeFile(somaHome, "memory/semantic/canary.md", `# Note\n\n${CANARY.semantic}\n`);
  await writeHomeFile(somaHome, "memory/RELATIONSHIP/canary.md", `# Note\n\n${CANARY.relationship}\n`);
  await writeHomeFile(somaHome, "relationship/canary.md", `# Note\n\n${CANARY.relationship}\n`);
  await writeHomeFile(somaHome, "memory/INDEX.md", `# Soma Memory Index\n\n## Semantic\n- ${CANARY.memoryIndex} — private note\n`);
  await writeHomeFile(
    somaHome,
    "skills/private-notes/SKILL.md",
    `---\nname: private-notes\ndescription: ${CANARY.privateSkill}\n---\n\n# Private\n\n${CANARY.privateSkill}\n`,
  );
  await writeHomeFile(
    somaHome,
    "skills/shared-tool/SKILL.md",
    `---\nname: shared-tool\ndescription: A shared tool.\nvisibility: public\n---\n\n# Shared\n\n${PUBLIC_SKILL_TEXT}\n`,
  );
  await writeHomeFile(
    somaHome,
    "skills/soma-example/SKILL.md",
    `---\nname: soma-example\ndescription: An official pack skill.\n---\n\n# Example\n\n${OFFICIAL_SKILL_TEXT}\n`,
  );
  await writeHomeFile(somaHome, "skills/the-algorithm/references/principles.local.md", `# Local\n\n${CANARY.localOverlay}\n`);
  return somaHome;
}

function canaryHits(text: string): string[] {
  return Object.entries(CANARY).filter(([, value]) => text.includes(value)).map(([key]) => key);
}

async function walkFiles(root: string): Promise<{ path: string; content: string }[]> {
  const out: { path: string; content: string }[] = [];
  async function recurse(dir: string): Promise<void> {
    for (const entry of await readdir(dir, { withFileTypes: true })) {
      const abs = join(dir, entry.name);
      if (entry.isDirectory()) await recurse(abs);
      else if (entry.isFile()) out.push({ path: relative(root, abs), content: await readFile(abs, "utf8") });
    }
  }
  await recurse(root);
  return out;
}

describe("soma export --public-safe", () => {
  for (const substrate of INSTALL_SUBSTRATES) {
    test(`${substrate} bundle carries no private canary and no home path`, async () => {
      await withTempHome(async (homeDir) => {
        const somaHome = await seedCanaryHome(homeDir);

        // Control: without the flag the same home does reach the bundle, so the
        // zero below is the scrubber's work, not an empty fixture.
        const plain = await runSomaCli(["export", substrate, "--home-dir", homeDir]);
        expect(canaryHits(plain).length).toBeGreaterThan(0);

        const output = await runSomaCli(["export", substrate, "--public-safe", "--home-dir", homeDir]);
        const bundle = JSON.parse(output) as { path: string; content: string }[];
        expect(bundle.length).toBeGreaterThan(0);
        const all = bundle.map((file) => `${file.path}\n${file.content}`).join("\n");
        expect(canaryHits(all)).toEqual([]);
        expect(all).not.toContain(somaHome);
        expect(all).not.toContain(homeDir);
      });
    });
  }

  test("keeps the communication contract, behavioral policy, working method and public skills", async () => {
    await withTempHome(async (homeDir) => {
      const somaHome = await seedCanaryHome(homeDir);
      await writeHomeFile(somaHome, "policy/behavior.md", "# Behavior\n\n## Verification\n\n- Probe before claiming done.\n");
      // codex projects skill files itself; claude-code takes skills through its
      // loader links, which a public-safe install does not create.
      const bundle = JSON.parse(await runSomaCli(["export", "codex", "--public-safe", "--home-dir", homeDir])) as { path: string; content: string }[];
      const all = bundle.map((file) => file.content).join("\n");
      const paths = bundle.map((file) => file.path);

      expect(all).toContain("Probe before claiming done.");
      expect(all).toContain("# Communication Contract");
      expect(all).toContain("# Working Method");
      expect(all).toContain(`${PUBLIC_SAFE_SOMA_HOME}/skills/the-algorithm/references`);
      expect(all).toContain(PUBLIC_SKILL_TEXT);
      expect(all).toContain(OFFICIAL_SKILL_TEXT);
      expect(paths).toContain("skills/the-algorithm/SKILL.md");
      expect(paths).not.toContain("skills/the-algorithm/references/principles.local.md");
      expect(paths.some((path) => path.includes("private-notes"))).toBe(false);
    });
  });

  test("writes the bundle with --out", async () => {
    await withTempHome(async (homeDir) => {
      await seedCanaryHome(homeDir);
      const out = join(homeDir, "public-bundle");
      const output = await runSomaCli(["export", "codex", "--public-safe", "--out", out, "--home-dir", homeDir]);
      expect(output).toContain("Soma export applied");
      const written = await walkFiles(out);
      expect(written.length).toBeGreaterThan(0);
      expect(canaryHits(written.map((file) => file.content).join("\n"))).toEqual([]);
    });
  });
});

describe("soma install --workspace --public-safe", () => {
  for (const substrate of ["claude-code", "antigravity"] as const) {
    test(`${substrate} workspace carries no private canary`, async () => {
      await withTempHome(async (homeDir) => {
        await seedCanaryHome(homeDir);
        const workspace = join(homeDir, "workspace");
        await mkdir(workspace, { recursive: true });
        const output = await runSomaCli(
          ["install", substrate, "--apply", "--workspace", "--public-safe", "--home-dir", homeDir, "--substrate-home", workspace],
          STUB_RUNTIME,
        );
        expect(output).toContain("Soma install applied");
        const written = await walkFiles(workspace);
        expect(written.length).toBeGreaterThan(0);
        const all = written.map((file) => `${file.path}\n${file.content}`).join("\n");
        expect(canaryHits(all)).toEqual([]);
        expect(all).not.toContain(homeDir);
      });
    });
  }

  test("rejects --public-safe without --workspace, and with --skills or --claude-md", () => {
    expect(() => parseInstallArgs(["install", "codex", "--public-safe"])).toThrow("--public-safe requires --workspace.");
    expect(() => parseInstallArgs(["install", "codex", "--workspace", "--public-safe", "--skills", "x"])).toThrow("--skills");
    expect(() => parseInstallArgs(["install", "claude-code", "--workspace", "--public-safe", "--claude-md"])).toThrow("--claude-md");
    expect(parseInstallArgs(["install", "codex", "--workspace", "--public-safe"]).options.publicSafe).toBe(true);
    expect(parseExportArgs(["export", "codex", "--public-safe"]).options.publicSafe).toBe(true);
  });
});

describe("public-safe guard", () => {
  test("fails closed before writing when a private marker survives the scrub", async () => {
    await withTempHome(async (homeDir) => {
      const somaHome = await seedCanaryHome(homeDir);
      const input = await loadSomaHome(somaHome);
      const markers = publicSafePrivateMarkers(input, { somaHome, homeDir });
      const leaked = [{ path: "rules/leak.md", content: `owner: ${CANARY.principal}\nhome: ${somaHome}/memory` }];

      let caught: unknown;
      try {
        assertPublicSafeProjection(leaked, markers);
      } catch (error) {
        caught = error;
      }
      expect(caught).toBeInstanceOf(PublicSafeProjectionError);
      const message = (caught as Error).message;
      expect(message).toContain("rules/leak.md: Soma home path");
      expect(message).toContain("rules/leak.md: principal identity");
      // The refusal names the compartment, never the private value it caught.
      expect(message).not.toContain(CANARY.principal);
    });
  });

  test("a projection that forgets to scrub is refused, not written", async () => {
    await withTempHome(async (homeDir) => {
      const somaHome = await seedCanaryHome(homeDir);
      const input = await loadSomaHome(somaHome);
      // An input that claims to be scrubbed but is not: the guard reads the
      // markers from the original, so the adapter output still fails.
      const unscrubbed: ProjectionInput = { ...input, publicSafe: true };
      const bundle = buildSubstrateHomeProjection("codex", unscrubbed, { homeDir, somaHome }).bundle.files;
      expect(() => {
        assertPublicSafeProjection(bundle, publicSafePrivateMarkers(input, { somaHome, homeDir }));
      }).toThrow(PublicSafeProjectionError);
    });
  });

  test("keeps only the goal the active VSA serves, by ID", async () => {
    await withTempHome(async (homeDir) => {
      const somaHome = await seedCanaryHome(homeDir);
      const input = await loadSomaHome(somaHome);
      const withVsa = {
        ...input,
        activeVsa: { slug: "demo", frontmatter: { task: "demo", effort: "standard", serves: "G5", phase: "observe", progress: "0/0", verified: false, updated: "2026-01-01" }, sections: [] },
      } as unknown as ProjectionInput;

      const served = scrubProjectionInputForPublicSafe(withVsa, { somaHome, homeDir }).profile.purpose.goals ?? [];
      expect(served.map((goal) => goal.id)).toEqual(["G5"]);
      expect(JSON.stringify(served)).not.toContain(CANARY.goal);
      expect(scrubProjectionInputForPublicSafe(input, { somaHome, homeDir }).profile.purpose.goals).toBeUndefined();
    });
  });

  test("a skill is public when it is official, repo-bundled or marked visibility: public", () => {
    const skill = (name: string, frontmatter = "") => ({
      name,
      path: `/home/x/.soma/skills/${name}`,
      description: "",
      triggers: [],
      files: [{ path: "SKILL.md", content: `---\nname: ${name}\n${frontmatter}---\n` }],
    });
    expect(isPublicSkill(skill("soma-pack-tool"))).toBe(true);
    expect(isPublicSkill(skill("the-algorithm"), ["the-algorithm"])).toBe(true);
    expect(isPublicSkill(skill("mine", "visibility: public\n"))).toBe(true);
    expect(isPublicSkill(skill("mine", "visibility: private\n"))).toBe(false);
    expect(isPublicSkill(skill("mine"))).toBe(false);
  });
});
