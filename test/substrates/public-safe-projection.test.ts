import { mkdir, readdir, readFile, symlink, writeFile } from "node:fs/promises";
import { dirname, join, relative } from "node:path";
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

// One canary per compartment the plan names, plus each way a private skill
// file could slip in. Each is a token no public text contains, so a hit
// anywhere in the output is a leak.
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
  prefixedSkill: "CanaryPrefixedSkillBandicoot",
  localOverlay: "CanaryLocalOverlayGalah",
  multiExtensionOverlay: "CanaryOverlayBackupLyrebird",
} as const;

const PUBLIC_SKILL_TEXT = "PublicSkillBodyMarker";
const OFFICIAL_SKILL_TEXT = "OfficialPackSkillMarker";

interface BundleFile {
  path: string;
  content: string;
}

async function writeFileAt(path: string, content: string): Promise<void> {
  await mkdir(dirname(path), { recursive: true });
  await writeFile(path, content, "utf8");
}

async function writeHomeFile(somaHome: string, path: string, content: string): Promise<void> {
  await writeFileAt(join(somaHome, path), content);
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
  // A principal-authored skill that only borrows the official prefix.
  await writeHomeFile(
    somaHome,
    "skills/soma-private-notes/SKILL.md",
    `---\nname: soma-private-notes\ndescription: Mine.\n---\n\n# Mine\n\n${CANARY.prefixedSkill}\n`,
  );
  await writeHomeFile(
    somaHome,
    "skills/shared-tool/SKILL.md",
    `---\nname: shared-tool\ndescription: A shared tool.\nvisibility: public\n---\n\n# Shared\n\n${PUBLIC_SKILL_TEXT}\n`,
  );
  // An official pack skill reaches the home the way arc installs it: a symlink into the pack checkout.
  const packSkill = join(homeDir, "packs", "soma-example-pack", "skills", "pack-tool");
  await writeFileAt(join(packSkill, "SKILL.md"), `---\nname: pack-tool\ndescription: An official pack skill.\n---\n\n# Pack\n\n${OFFICIAL_SKILL_TEXT}\n`);
  await symlink(packSkill, join(somaHome, "skills", "pack-tool"));
  await writeHomeFile(somaHome, "skills/the-algorithm/references/principles.local.md", `# Local\n\n${CANARY.localOverlay}\n`);
  await writeHomeFile(somaHome, "skills/the-algorithm/references/notes.local.backup.md", `# Local\n\n${CANARY.multiExtensionOverlay}\n`);
  return somaHome;
}

function canaryHits(text: string): string[] {
  return Object.entries(CANARY).filter(([, value]) => text.includes(value)).map(([key]) => key);
}

/** The one privacy check every output mode must pass: no canary and no home path, in any path or byte. */
function expectPublicBundle(files: readonly BundleFile[], homeDir: string): void {
  expect(files.length).toBeGreaterThan(0);
  const all = files.map((file) => `${file.path}\n${file.content}`).join("\n");
  expect(canaryHits(all)).toEqual([]);
  expect(all).not.toContain(homeDir);
}

async function walkFiles(root: string): Promise<BundleFile[]> {
  const out: BundleFile[] = [];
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
        await seedCanaryHome(homeDir);

        // Control: without the flag the same home does reach the bundle, so the
        // zero below is the scrubber's work, not an empty fixture.
        const plain = await runSomaCli(["export", substrate, "--home-dir", homeDir]);
        expect(canaryHits(plain).length).toBeGreaterThan(0);

        const output = await runSomaCli(["export", substrate, "--public-safe", "--home-dir", homeDir]);
        expectPublicBundle(JSON.parse(output) as BundleFile[], homeDir);
      });
    });
  }

  test("keeps the communication contract, behavioral policy, working method and public skills", async () => {
    await withTempHome(async (homeDir) => {
      const somaHome = await seedCanaryHome(homeDir);
      await writeHomeFile(somaHome, "policy/behavior.md", "# Behavior\n\n## Verification\n\n- Probe before claiming done.\n");
      // codex projects skill files itself; claude-code takes skills through its
      // loader links, which a public-safe install does not create.
      const bundle = JSON.parse(await runSomaCli(["export", "codex", "--public-safe", "--home-dir", homeDir])) as BundleFile[];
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
      expectPublicBundle(await walkFiles(out), homeDir);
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
        expectPublicBundle(await walkFiles(workspace), homeDir);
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

function refusal(files: readonly BundleFile[], markers: Parameters<typeof assertPublicSafeProjection>[1]): PublicSafeProjectionError {
  try {
    assertPublicSafeProjection(files, markers);
  } catch (error) {
    if (error instanceof PublicSafeProjectionError) return error;
    throw error;
  }
  throw new Error("expected the projection to be refused");
}

describe("public-safe guard", () => {
  test("fails closed before writing when a private marker survives the scrub", async () => {
    await withTempHome(async (homeDir) => {
      const somaHome = await seedCanaryHome(homeDir);
      const markers = publicSafePrivateMarkers(await loadSomaHome(somaHome), { somaHome, homeDir });
      const message = refusal([{ path: "rules/leak.md", content: `home: ${somaHome}/memory` }], markers).message;

      expect(message).toContain("rules/leak.md: Soma home path");
      expect(message).not.toContain(somaHome);
    });
  });

  test("a name at the end of a sentence still matches", async () => {
    await withTempHome(async (homeDir) => {
      const somaHome = await seedCanaryHome(homeDir);
      const markers = publicSafePrivateMarkers(await loadSomaHome(somaHome), { somaHome, homeDir });
      for (const content of [`Ask ${CANARY.principal}.`, `(${CANARY.principal})`, `${CANARY.principal}-approved`]) {
        expect(refusal([{ path: "rules/leak.md", content }], markers).message).toContain("rules/leak.md: principal identity");
      }
      // A longer word that only contains the marker is not a hit.
      expect(() => {
        assertPublicSafeProjection([{ path: "rules/ok.md", content: `${CANARY.principal}son` }], markers);
      }).not.toThrow();
    });
  });

  test("a path that carries the private value is reported redacted", async () => {
    await withTempHome(async (homeDir) => {
      const somaHome = await seedCanaryHome(homeDir);
      const markers = publicSafePrivateMarkers(await loadSomaHome(somaHome), { somaHome, homeDir });
      const message = refusal([{ path: `skills/${CANARY.principal}/SKILL.md`, content: "clean" }], markers).message;

      expect(message).toContain("skills/<redacted>/SKILL.md: principal identity");
      expect(message).not.toContain(CANARY.principal);
    });
  });

  test("a projection that skips the scrub is refused, not written", async () => {
    await withTempHome(async (homeDir) => {
      const somaHome = await seedCanaryHome(homeDir);
      const input = await loadSomaHome(somaHome);
      const bundle = buildSubstrateHomeProjection("codex", input, { homeDir, somaHome }).bundle.files;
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

  test("a skill is public by its own visibility, or by repo or pack provenance", () => {
    const skill = (name: string, frontmatter = "") => ({
      name,
      path: `/home/x/.soma/skills/${name}`,
      description: "",
      triggers: [],
      files: [{ path: "SKILL.md", content: `---\nname: ${name}\n${frontmatter}---\n` }],
    });
    const intoPack = (path: string) => path.replace("/home/x/.soma/skills/", "/repos/soma-pstack/skills/");
    const unresolved = () => undefined;

    expect(isPublicSkill(skill("mine", "visibility: public\n"), [], unresolved)).toBe(true);
    expect(isPublicSkill(skill("mine"), [], unresolved)).toBe(false);
    expect(isPublicSkill(skill("the-algorithm"), ["the-algorithm"], unresolved)).toBe(true);
    expect(isPublicSkill(skill("playbooks"), [], intoPack)).toBe(true);
    // The prefix alone proves nothing, and an explicit private visibility beats provenance.
    expect(isPublicSkill(skill("soma-notes"), [], unresolved)).toBe(false);
    expect(isPublicSkill(skill("playbooks", "visibility: private\n"), [], intoPack)).toBe(false);
    expect(isPublicSkill(skill("the-algorithm", "visibility: private\n"), ["the-algorithm"], unresolved)).toBe(false);
  });
});
