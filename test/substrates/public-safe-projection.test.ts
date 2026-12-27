import { mkdir, readdir, readFile, symlink, writeFile } from "node:fs/promises";
import { dirname, join, relative } from "node:path";
import { describe, expect, test } from "bun:test";
import { runSomaCli } from "../../src/cli";
import { INSTALL_SUBSTRATES, parseExportArgs, parseInstallArgs } from "../../src/cli/substrate-lifecycle";
import { bootstrapSomaHome, installSoma } from "../../src/flows/onboarding/index";
import { loadSomaHome } from "../../src/home/index";
import {
  PUBLIC_SAFE_SOMA_HOME,
  PublicSafeProjectionError,
  assertPublicSafeProjection,
  canonicalPath,
  publicSafePrivateMarkers,
  publicSkillVersion,
  scrubProjectionInputForPublicSafe,
} from "../../src/substrates/public-safe";
import type { ProjectionInput } from "../../src/home/types";
import type { VerificationStateArtifact } from "../../src/vsa/types";
import { buildSubstrateHomeProjection, installBundledSkillsIntoHome, installSubstrateHomeProjection } from "../../src/substrates/index";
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
  taste: "CanaryTasteQuoll",
  commitment: "CanaryCommitmentDingo",
  goal: "CanaryGoalWording Echidna",
  goalBody: "CanaryGoalBodyKookaburra",
  semantic: "CanarySemanticMemoryWallaby",
  relationship: "CanaryRelationshipCassowary",
  memoryIndex: "CanaryMemoryIndexPossum",
  privateSkill: "CanaryPrivateSkillTaipan",
  colonSkill: "CanaryColonSkillBrolga",
  prefixedSkill: "CanaryPrefixedSkillBandicoot",
  localOverlay: "CanaryLocalOverlayGalah",
  multiExtensionOverlay: "CanaryOverlayBackupLyrebird",
  editedBundledSkill: "CanaryEditedBundledSkillCurrawong",
  officialLookingPack: "CanaryOfficialLookingPackKoala",
} as const;

const PUBLIC_SKILL_TEXT = "PublicSkillBodyMarker";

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

/**
 * A pack checkout as arc installs one, `<root>/<name>/arc-manifest.yaml` and
 * `skills/<skill>`, whose manifest claims an official name and publisher.
 * Anyone holding the checkout can write that manifest, so it proves nothing.
 */
async function writeOfficialLookingPack(root: string, name: string, skill: string, body: string, author = "The MetaFactory"): Promise<string> {
  const pack = join(root, name);
  await writeFileAt(join(pack, "arc-manifest.yaml"), `schema: arc/v1\nname: ${name}\nauthor:\n  name: ${author}\n`);
  await writeFileAt(join(pack, "skills", skill, "SKILL.md"), `---\nname: ${skill}\ndescription: An official pack skill.\n---\n\n# Pack\n\n${body}\n`);
  return join(pack, "skills", skill);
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
  await writeHomeFile(somaHome, "profile/taste/index.md", `# Taste\n\n${CANARY.taste}\n`);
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
    `---\nname: private-notes\ndescription: ${CANARY.privateSkill}\nroute: ${CANARY.privateSkill}\n---\n\n# Private\n\n${CANARY.privateSkill}\n`,
  );
  // Names that a rendered `- name: route` line cannot tell from the public `shared-tool`.
  if (process.platform !== "win32") {
    for (const name of ["private:notes", "shared-tool: private"]) {
      await writeHomeFile(somaHome, `skills/${name}/SKILL.md`, `---\nname: colon-notes\ndescription: Mine.\nroute: ${CANARY.colonSkill}\n---\n\n# Mine\n`);
    }
  }
  // A principal-authored skill that only borrows the official prefix.
  await writeHomeFile(
    somaHome,
    "skills/soma-private-notes/SKILL.md",
    `---\nname: soma-private-notes\ndescription: Mine.\n---\n\n# Mine\n\n${CANARY.prefixedSkill}\n`,
  );
  await writeHomeFile(
    somaHome,
    "skills/shared-tool/SKILL.md",
    `---\nname: shared-tool\ndescription: A shared tool.\nroute: a shared task\nvisibility: public\n---\n\n# Shared\n\n${PUBLIC_SKILL_TEXT}\n`,
  );
  // A pack skill reaches the home the way arc installs it: a symlink into the
  // pack checkout. Its manifest looks official, yet the skill stays private (#1443).
  const packSkill = await writeOfficialLookingPack(join(homeDir, "packs"), "soma-example-pack", "pack-tool", CANARY.officialLookingPack);
  await symlink(packSkill, join(somaHome, "skills", "pack-tool"));
  // Overlays inside a skill that is itself public, so only the overlay filter keeps them out.
  await writeHomeFile(somaHome, "skills/shared-tool/references/principles.local.md", `# Local\n\n${CANARY.localOverlay}\n`);
  await writeHomeFile(somaHome, "skills/shared-tool/references/notes.local.backup.md", `# Local\n\n${CANARY.multiExtensionOverlay}\n`);
  await writeHomeFile(somaHome, "skills/shared-tool/references/credentials.local-backup.md", `# Local\n\n${CANARY.multiExtensionOverlay}\n`);
  await writeHomeFile(somaHome, "skills/shared-tool/references/notes.local~", `# Local\n\n${CANARY.multiExtensionOverlay}\n`);
  await writeHomeFile(somaHome, "skills/shared-tool/principles-local/extra.md", `# Local\n\n${CANARY.localOverlay}\n`);
  // A principal's edit to the home copy of a repo-bundled skill.
  const algorithmSkill = join(somaHome, "skills", "the-algorithm", "SKILL.md");
  await writeFile(algorithmSkill, `${await readFile(algorithmSkill, "utf8")}\n${CANARY.editedBundledSkill}\n`, "utf8");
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
      // A public-safe output holds no link: a link would point back into the private home.
      else if (entry.isSymbolicLink()) throw new Error(`public-safe output holds a symbolic link: ${relative(root, abs)}`);
      else out.push({ path: relative(root, abs), content: await readFile(abs, "utf8") });
    }
  }
  await recurse(root);
  return out;
}

/** Both public-safe entry points, `installSoma` and the library projection installer, refuse the target. */
async function expectPublicSafeRefusal(substrate: (typeof INSTALL_SUBSTRATES)[number], homeDir: string, substrateHome: string): Promise<void> {
  const refused = "publicSafe requires a workspace substrateHome";
  await expect(installSoma(substrate, { homeDir, substrateHome, publicSafe: true, workspace: true, ...STUB_RUNTIME })).rejects.toThrow(refused);
  const { context: input } = await bootstrapSomaHome({ homeDir });
  await expect(installSubstrateHomeProjection(substrate, input, { homeDir, substrateHome, publicSafe: true })).rejects.toThrow(refused);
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
      expect(all).toContain("- shared-tool: a shared task");
      expect(paths).toContain("skills/the-algorithm/SKILL.md");
      expect(paths).toContain("skills/shared-tool/SKILL.md");
      expect(paths.filter((path) => path.startsWith("skills/shared-tool/"))).toEqual(["skills/shared-tool/SKILL.md"]);
      expect(paths.some((path) => path.includes("private-notes"))).toBe(false);
      expect(paths.some((path) => path.includes("pack-tool"))).toBe(false);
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

  test("a library install refuses publicSafe over the home install before writing anything", async () => {
    await withTempHome(async (homeDir) => {
      const refused = "publicSafe requires a workspace substrateHome";
      await expect(installSoma("codex", { homeDir, publicSafe: true, ...STUB_RUNTIME })).rejects.toThrow(refused);
      await expect(installSoma("codex", { homeDir, substrateHome: join(homeDir, ".codex"), publicSafe: true, workspace: true, ...STUB_RUNTIME })).rejects.toThrow(refused);
      // A workspace that is the home install, or inside it, through a symbolic link.
      await mkdir(join(homeDir, ".codex"));
      await symlink(join(homeDir, ".codex"), join(homeDir, "workspace"));
      for (const substrateHome of [join(homeDir, "workspace"), join(homeDir, "workspace", "nested", "deeper")]) {
        await expect(installSoma("codex", { homeDir, substrateHome, publicSafe: true, workspace: true, ...STUB_RUNTIME })).rejects.toThrow(refused);
      }
      expect((await readdir(homeDir)).sort()).toEqual([".codex", "workspace"]);
      expect(await readdir(join(homeDir, ".codex"))).toEqual([]);
    });
  });

  test("the library projection installer refuses publicSafe over the home install before writing anything", async () => {
    await withTempHome(async (homeDir) => {
      const refused = "publicSafe requires a workspace substrateHome";
      const { context: input } = await bootstrapSomaHome({ homeDir });
      await expect(installSubstrateHomeProjection("codex", input, { homeDir, publicSafe: true })).rejects.toThrow(refused);
      await expect(installSubstrateHomeProjection("codex", input, { homeDir, substrateHome: join(homeDir, ".codex", "nested"), publicSafe: true })).rejects.toThrow(refused);
      expect(await readdir(homeDir)).not.toContain(".codex");
    });
  });

  test("cursor, whose home install is the home directory, accepts a workspace under home and refuses home and its managed subtree", async () => {
    await withTempHome(async (homeDir) => {
      const workspace = join(homeDir, "work", "project");
      await mkdir(workspace, { recursive: true });
      const output = await runSomaCli(
        ["install", "cursor", "--apply", "--workspace", "--public-safe", "--home-dir", homeDir, "--substrate-home", workspace],
        STUB_RUNTIME,
      );
      expect(output).toContain("Soma install applied");
      expect(await readdir(workspace)).toContain(".cursorrules");
      const { context: input } = await bootstrapSomaHome({ homeDir });
      await installSubstrateHomeProjection("cursor", input, { homeDir, substrateHome: join(homeDir, "work", "other"), publicSafe: true });
      expect(await readdir(join(homeDir, "work", "other"))).toContain(".cursorrules");
      for (const substrateHome of [homeDir, join(homeDir, ".cursor", "rules", "soma", "nested")]) {
        await expectPublicSafeRefusal("cursor", homeDir, substrateHome);
      }
      expect(await readdir(homeDir)).not.toContain(".cursorrules");
    });
  });

  test("a link inside the workspace into the home install is refused before writing anything", async () => {
    await withTempHome(async (homeDir) => {
      // Cursor: `<workspace>/.cursor` → `~/.cursor`, and `<workspace>/.cursorrules` → `~/.cursorrules`.
      await mkdir(join(homeDir, ".cursor", "rules", "soma"), { recursive: true });
      const viaDir = join(homeDir, "work", "via-dir");
      await mkdir(viaDir, { recursive: true });
      await symlink(join(homeDir, ".cursor"), join(viaDir, ".cursor"));
      const viaFile = join(homeDir, "work", "via-file");
      await mkdir(viaFile, { recursive: true });
      await writeFile(join(homeDir, ".cursorrules"), "home rules\n");
      await symlink(join(homeDir, ".cursorrules"), join(viaFile, ".cursorrules"));
      for (const substrateHome of [viaDir, viaFile]) await expectPublicSafeRefusal("cursor", homeDir, substrateHome);
      expect(await readdir(join(homeDir, ".cursor", "rules", "soma"))).toEqual([]);
      expect(await readFile(join(homeDir, ".cursorrules"), "utf8")).toBe("home rules\n");
      // Codex: a workspace outside home whose skills directory links into `~/.codex`.
      await mkdir(join(homeDir, ".codex", "skills"), { recursive: true });
      const codexWorkspace = join(homeDir, "work", "codex-ws");
      await mkdir(codexWorkspace, { recursive: true });
      await symlink(join(homeDir, ".codex", "skills"), join(codexWorkspace, "skills"));
      await expectPublicSafeRefusal("codex", homeDir, codexWorkspace);
      expect(await readdir(join(homeDir, ".codex", "skills"))).toEqual([]);
    });
  });

  test("a home path that links out fences where it lands", async () => {
    await withTempHome(async (homeDir) => {
      // `~/.codex/memories/soma` → `<workspace>/memories/soma`.
      const linkedBack = join(homeDir, "work", "linked-back");
      await mkdir(join(linkedBack, "memories", "soma"), { recursive: true });
      await mkdir(join(homeDir, ".codex", "memories"), { recursive: true });
      await symlink(join(linkedBack, "memories", "soma"), join(homeDir, ".codex", "memories", "soma"));
      // `~/.codex/skills` and `<workspace>/skills` both → one shared directory.
      const shared = join(homeDir, "shared-skills");
      await mkdir(shared);
      await symlink(shared, join(homeDir, ".codex", "skills"));
      const sharing = join(homeDir, "work", "sharing");
      await mkdir(sharing, { recursive: true });
      await symlink(shared, join(sharing, "skills"));
      for (const substrateHome of [linkedBack, sharing]) await expectPublicSafeRefusal("codex", homeDir, substrateHome);
      expect(await readdir(join(linkedBack, "memories", "soma"))).toEqual([]);
      expect(await readdir(shared)).toEqual([]);
    });
  });

  test("a home path inside a workspace directory that is reconciled is refused", async () => {
    await withTempHome(async (homeDir) => {
      // `~/.codex/memories/soma` → `<workspace>/memories/soma/old`: reconciling the
      // workspace's owned subtree would prune the home projection.
      const holding = join(homeDir, "work", "holding");
      await mkdir(join(holding, "memories", "soma", "old"), { recursive: true });
      await mkdir(join(homeDir, ".codex", "memories"), { recursive: true });
      await symlink(join(holding, "memories", "soma", "old"), join(homeDir, ".codex", "memories", "soma"));
      await expectPublicSafeRefusal("codex", homeDir, holding);
      expect(await readdir(join(holding, "memories", "soma"))).toEqual(["old"]);
    });
  });

  test("an optional home file that links into the workspace is fenced", async () => {
    await withTempHome(async (homeDir) => {
      // `~/.claude/CLAUDE.md` (written only under --claude-md) → `<workspace>/rules/soma/CONTEXT.md`.
      const workspace = join(homeDir, "work", "claude-ws");
      await mkdir(join(workspace, "rules", "soma"), { recursive: true });
      await writeFile(join(workspace, "rules", "soma", "CONTEXT.md"), "home claude md\n");
      await mkdir(join(homeDir, ".claude"));
      await symlink(join(workspace, "rules", "soma", "CONTEXT.md"), join(homeDir, ".claude", "CLAUDE.md"));
      await expectPublicSafeRefusal("claude-code", homeDir, workspace);
      expect(await readFile(join(homeDir, ".claude", "CLAUDE.md"), "utf8")).toBe("home claude md\n");
    });
  });

  test("a home install that is a dangling link to the workspace is refused", async () => {
    await withTempHome(async (homeDir) => {
      const workspace = join(homeDir, "not-yet", "workspace");
      await symlink(workspace, join(homeDir, ".codex"));
      await expect(installSoma("codex", { homeDir, substrateHome: workspace, publicSafe: true, workspace: true, ...STUB_RUNTIME }))
        .rejects.toThrow("publicSafe requires a workspace substrateHome");
      expect(await readdir(homeDir)).toEqual([".codex"]);
      // A link loop fails closed instead of hanging.
      await symlink(join(homeDir, "loop-b"), join(homeDir, "loop-a"));
      await symlink(join(homeDir, "loop-a"), join(homeDir, "loop-b"));
      expect(() => canonicalPath(join(homeDir, "loop-a", "workspace"))).toThrow("Too many symbolic links");
    });
  });

  test("a link inside a dangling home link is followed before the `..` after it", async () => {
    await withTempHome(async (homeDir) => {
      // `.codex` → `alias/../workspace`, `alias` → `other/subdir`: the filesystem
      // lands on `other/workspace`, not `<home>/workspace`.
      await mkdir(join(homeDir, "other", "subdir"), { recursive: true });
      await symlink(join("other", "subdir"), join(homeDir, "alias"));
      // A literal target: `join` would collapse the `..` before the link is read.
      await symlink("alias/../workspace", join(homeDir, ".codex"));
      const workspace = join(homeDir, "other", "workspace");
      await expect(installSoma("codex", { homeDir, substrateHome: workspace, publicSafe: true, workspace: true, ...STUB_RUNTIME }))
        .rejects.toThrow("publicSafe requires a workspace substrateHome");
      expect(await readdir(join(homeDir, "other"))).toEqual(["subdir"]);
    });
  });

  test.skipIf(process.platform === "win32")("a backslash is part of a POSIX filename, not a separator", async () => {
    await withTempHome(async (homeDir) => {
      await mkdir(join(homeDir, ".codex"));
      await symlink(join(homeDir, ".codex"), join(homeDir, "a\\b"));
      await expect(installSoma("codex", { homeDir, substrateHome: join(homeDir, "a\\b"), publicSafe: true, workspace: true, ...STUB_RUNTIME }))
        .rejects.toThrow("publicSafe requires a workspace substrateHome");
      expect(await readdir(join(homeDir, ".codex"))).toEqual([]);
    });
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

  test("a two-letter principal or assistant name is still a marker", async () => {
    await withTempHome(async (homeDir) => {
      const somaHome = await seedCanaryHome(homeDir);
      const input = await loadSomaHome(somaHome);
      const shortNames = {
        ...input,
        profile: {
          ...input.profile,
          principal: { ...input.profile.principal, preferredName: "JC" },
          assistant: { ...input.profile.assistant, displayName: "Li" },
        },
      };
      const markers = publicSafePrivateMarkers(shortNames, { somaHome, homeDir });
      expect(refusal([{ path: "rules/leak.md", content: "Address me as JC." }], markers).message).toContain("principal identity");
      expect(refusal([{ path: "rules/leak.md", content: "Ask Li before publishing" }], markers).message).toContain("assistant identity");
      expect(() => {
        assertPublicSafeProjection([{ path: "rules/ok.md", content: "JCB and Lint and jc" }], markers);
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
      const activeVsa: VerificationStateArtifact = {
        slug: "demo",
        frontmatter: { task: "demo", effort: "E2", mode: "algorithm", serves: "G5", phase: "observe", progress: "0/0", verified: false, updated: "2026-01-01" },
        sections: [],
      };
      const withVsa: ProjectionInput = { ...input, activeVsa };

      const served = scrubProjectionInputForPublicSafe(withVsa, { somaHome, homeDir }).profile.purpose.goals ?? [];
      expect(served.map((goal) => goal.id)).toEqual(["G5"]);
      expect(JSON.stringify(served)).not.toContain(CANARY.goal);
      expect(scrubProjectionInputForPublicSafe(input, { somaHome, homeDir }).profile.purpose.goals).toBeUndefined();
    });
  });

  test("a skill is public by its own visibility or by shipping in the Soma repository, never by its pack", async () => {
    await withTempHome(async (root) => {
      const somaHome = join(root, "soma-home");
      const skill = (path: string, frontmatter = "") => ({
        name: path,
        path,
        description: "",
        triggers: [],
        files: [{ path: "SKILL.md", content: `---\nname: x\n${frontmatter}---\n` }],
      });
      const kept = (path: string, frontmatter = "", officialSkills = new Map<string, { path: string; content: string }[]>()) =>
        publicSkillVersion(skill(path, frontmatter), { somaHome, officialSkills }) !== undefined;
      const homeSkill = (name: string) => join(somaHome, "skills", name);

      expect(kept(homeSkill("mine"), "visibility: public\n")).toBe(true);
      expect(kept(homeSkill("mine"), "visibility: \"public\" # shared\n")).toBe(true);
      expect(kept(homeSkill("mine"))).toBe(false);

      // A repo-bundled skill projects the repository's files, not the home copy.
      const official = new Map([["the-algorithm", [{ path: "SKILL.md", content: "repo copy" }]]]);
      const bundled = publicSkillVersion(skill(homeSkill("the-algorithm")), { somaHome, officialSkills: official });
      expect(bundled?.files).toEqual([{ path: "SKILL.md", content: "repo copy" }]);

      // A pack's own manifest is not provenance: a checkout that claims an
      // official name and publisher stays out, inside or outside the Soma home.
      const packs = join(root, "packs");
      await mkdir(somaHome, { recursive: true });
      const playbooks = await writeOfficialLookingPack(packs, "soma-pstack", "playbooks", "x");
      expect(kept(playbooks)).toBe(false);
      expect(kept(await writeOfficialLookingPack(root, "soma-home", "inside-home", "x"))).toBe(false);

      // An explicit private declaration beats repository provenance however the
      // YAML spells it, and frontmatter that does not parse counts as private.
      for (const frontmatter of ["visibility: private\n", "visibility: private # personal\n", "\"visibility\": private\n", "visibility: [unclosed\n", "---notes: personal\nvisibility: private\n"]) {
        expect(kept(homeSkill("the-algorithm"), frontmatter, official)).toBe(false);
      }
      const unclosed = { ...skill(homeSkill("the-algorithm")), files: [{ path: "SKILL.md", content: "---\nvisibility: private\n\n# Algorithm\n" }] };
      expect(publicSkillVersion(unclosed, { somaHome, officialSkills: official })).toBeUndefined();
      await writeFileAt(join(somaHome, "skills", "soma-notes", "SKILL.md"), "---\nname: soma-notes\n---\n");
      expect(kept(homeSkill("soma-notes"))).toBe(false);
    });
  });
});
