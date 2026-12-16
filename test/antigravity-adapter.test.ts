import { lstat, mkdir, mkdtemp, readdir, readFile, readlink, rm, stat, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { expect, test } from "bun:test";
import { runSomaCli } from "../src/cli";
import { parseDoctorArgs } from "../src/cli/onboarding";
import {
  parseExportArgs,
  parseInstallArgs,
  parseUninstallArgs,
} from "../src/cli/substrate-lifecycle";
import { planSomaForAntigravityInstall, uninstallSomaForAntigravity } from "../src/flows/onboarding/index";
import type { ProjectionInput } from "../src/home/index";
import { behaviorPolicyAdvisory, parseBehaviorPolicy } from "../src/policy/behavior-policy";
import { ANTIGRAVITY_DEFAULT_HOME } from "../src/policy/private-roots";
import { somaProjectionPrivateRoots } from "../src/policy/projection-private-roots";
import {
  ANTIGRAVITY_RULES_MAX_BYTES,
  antigravityDetect,
  antigravityMemoryIndexFile,
} from "../src/substrates/adapters/antigravity/adapter";
import { diagnoseAntigravityPluginValidation } from "../src/substrates/adapters/antigravity/doctor";
import {
  ANTIGRAVITY_HOME_FILES,
  ANTIGRAVITY_WORKSPACE_FILES,
  antigravityInstallSpec,
} from "../src/substrates/adapters/antigravity/install";
import { hasProvenanceHeader } from "../src/substrates/adapters/shared/provenance";
import {
  antigravityAdapter,
  buildAntigravityHomeProjection,
  projectAntigravity,
  projectAntigravityHome,
} from "../src/substrates/index";
import { expectPlanCoversApplyModuloBundledSkills, portableProjectionInput } from "./fixtures";
import { installSomaForAntigravity } from "./fixtures/shared-runtime";

const ANTIGRAVITY_MEMORY_INDEX = "plugins/soma/skills/soma/memory-index.md";

function withIndex(indexContent?: string): ProjectionInput {
  return indexContent === undefined
    ? portableProjectionInput
    : { ...portableProjectionInput, memory: { indexContent } };
}

test("antigravity home projection emits plugin.json v1.0.0, rules/AGENTS.md, entry skill, and refs", () => {
  const bundle = projectAntigravityHome(portableProjectionInput, "/tmp/soma-home");

  expect(bundle.substrate).toBe("antigravity");
  expect(bundle.files.map((file) => file.path)).toEqual([
    "plugins/soma/plugin.json",
    "plugins/soma/rules/AGENTS.md",
    "plugins/soma/skills/soma/SKILL.md",
    "plugins/soma/skills/soma/memory-layout.md",
    "plugins/soma/skills/soma/policy.md",
    "plugins/soma/skills/soma/lifecycle.md",
    "plugins/soma/skills/soma/communication.md",
    "plugins/soma/skills/soma/principles.md",
    "plugins/soma/skills/soma/active-vsa.md",
    "plugins/soma/hooks.json",
    "plugins/soma/hooks/soma-hook-entry.mjs",
    "plugins/soma/hooks/soma-policy-normalize.mjs",
    "plugins/soma/hooks/soma-lifecycle.config.json",
  ]);

  const pluginJson = JSON.parse(
    bundle.files.find((file) => file.path === "plugins/soma/plugin.json")?.content ?? "",
  ) as { name: string; version: string };
  expect(pluginJson).toEqual({ name: "soma", version: "1.0.0" });

  const skill = bundle.files.find((file) => file.path === "plugins/soma/skills/soma/SKILL.md")?.content ?? "";
  expect(skill.startsWith("---\n")).toBe(true);
  expect(hasProvenanceHeader(skill)).toBe(false);
  expect(skill).toContain("name: soma");
  expect(skill).toContain("description:");

  const rules = bundle.files.find((file) => file.path === "plugins/soma/rules/AGENTS.md")?.content ?? "";
  expect(hasProvenanceHeader(rules)).toBe(true);
  expect(Buffer.byteLength(rules, "utf8")).toBeLessThanOrEqual(ANTIGRAVITY_RULES_MAX_BYTES);
  expect(rules).toContain("plugins/soma/skills/soma/principles.md");
  expect(rules).toContain("plugins/soma/skills/soma/active-vsa.md");
});

test("antigravity rules/AGENTS.md stays <= 24,000 bytes and falls back to pointer on oversized communication contract", () => {
  const oversizedContract = `# Communication Contract\n\n${"a".repeat(25_000)}\n`;
  const input: ProjectionInput = {
    ...portableProjectionInput,
    profile: {
      ...portableProjectionInput.profile,
      communication: { content: oversizedContract },
    },
  };

  const bundle = projectAntigravityHome(input, "/tmp/soma-home");
  const rules = bundle.files.find((file) => file.path === "plugins/soma/rules/AGENTS.md")?.content ?? "";
  const commFile = bundle.files.find((file) => file.path === "plugins/soma/skills/soma/communication.md")?.content ?? "";

  expect(Buffer.byteLength(rules, "utf8")).toBeLessThanOrEqual(ANTIGRAVITY_RULES_MAX_BYTES);
  expect(hasProvenanceHeader(rules)).toBe(true);
  expect(rules).toContain("plugins/soma/skills/soma/communication.md");
  expect(rules).not.toContain("a".repeat(200));
  // The full verbatim contract still projects into skills/soma/communication.md.
  expect(commFile).toBe(oversizedContract);

  // Pathological mission string exceeding 24,000 bytes still obeys the cap.
  const hugeMissionInput: ProjectionInput = {
    ...portableProjectionInput,
    profile: {
      ...portableProjectionInput.profile,
      purpose: {
        ...portableProjectionInput.profile.purpose,
        mission: "m".repeat(30_000),
      },
    },
  };
  const hugeBundle = projectAntigravityHome(hugeMissionInput, "/tmp/soma-home");
  const hugeRules = hugeBundle.files.find((file) => file.path === "plugins/soma/rules/AGENTS.md")?.content ?? "";
  expect(Buffer.byteLength(hugeRules, "utf8")).toBeLessThanOrEqual(ANTIGRAVITY_RULES_MAX_BYTES);
});

test("antigravity projects verbatim communication contract, behavioral policy without drift, active VSA, and memory index", () => {
  const indexContent = "# Soma Memory Index\n\n## Procedural\n- test-entry\n";
  const behaviorMd = "# Behavioral Policy\n\n## Verification\n\n- Verify before claiming done.\n";
  const mutatedBehaviorMd = "# Behavioral Policy\n\n## Verification\n\n- VERIFY BEFORE CLAIMING DONE.\n";
  const input: ProjectionInput = {
    ...withIndex(indexContent),
    behavior: parseBehaviorPolicy(behaviorMd),
  };
  const mutatedInput: ProjectionInput = {
    ...input,
    behavior: parseBehaviorPolicy(mutatedBehaviorMd),
  };

  const absent = projectAntigravityHome(portableProjectionInput, "/tmp/soma-home");
  expect(absent.files.map((file) => file.path)).not.toContain(ANTIGRAVITY_MEMORY_INDEX);
  expect(antigravityMemoryIndexFile(withIndex(""))).toHaveLength(0);
  expect(antigravityMemoryIndexFile(withIndex("   \n"))).toHaveLength(0);

  const bundle = projectAntigravityHome(input, "/tmp/soma-home");
  const comm = bundle.files.find((file) => file.path === "plugins/soma/skills/soma/communication.md")?.content;
  expect(comm).toBe(portableProjectionInput.profile.communication?.content);
  expect(bundle.files.find((file) => file.path === ANTIGRAVITY_MEMORY_INDEX)?.content).toBe(indexContent);
  expect(bundle.files.find((file) => file.path === "plugins/soma/skills/soma/active-vsa.md")?.content).toContain("ISC-PORTABLE-1");

  const policy = bundle.files.find((file) => file.path === "plugins/soma/skills/soma/policy.md")?.content ?? "";
  for (const line of behaviorPolicyAdvisory(input.behavior)) {
    expect(policy).toContain(`- ${line}`);
  }

  const mutatedBundle = projectAntigravityHome(mutatedInput, "/tmp/soma-home");
  const mutatedPolicy = mutatedBundle.files.find((file) => file.path === "plugins/soma/skills/soma/policy.md")?.content ?? "";
  expect(mutatedPolicy).not.toContain("Verify before claiming done.");
  expect(mutatedPolicy).toContain("VERIFY BEFORE CLAIMING DONE.");
});

test("antigravity workspace projection emits .agents/plugins/soma and --workspace targets <cwd>/.agents", () => {
  const bundle = projectAntigravity(portableProjectionInput);

  expect(bundle.substrate).toBe("antigravity");
  expect(bundle.files.map((file) => file.path)).toEqual([
    ".agents/plugins/soma/plugin.json",
    ".agents/plugins/soma/rules/AGENTS.md",
    ".agents/plugins/soma/skills/soma/SKILL.md",
    ".agents/plugins/soma/skills/soma/memory-layout.md",
    ".agents/plugins/soma/skills/soma/policy.md",
    ".agents/plugins/soma/skills/soma/communication.md",
    ".agents/plugins/soma/skills/soma/principles.md",
  ]);
  expect(bundle.instructions).toContain("Antigravity");

  const parsed = parseInstallArgs(["install", "antigravity", "--workspace"]);
  expect(parsed.workspace).toBe(true);
  expect(parsed.options.substrateHome).toBe(join(process.cwd(), ".agents"));
});

test("antigravity --workspace --apply writes the public-safe overlay and no private principal data", async () => {
  const root = await mkdtemp(join(tmpdir(), "soma-agy-workspace-"));
  try {
    const homeDir = join(root, "home");
    const workspaceHome = join(root, "repo", ".agents");
    await installSomaForAntigravity({ homeDir });
    const somaHome = join(homeDir, ".soma");
    const privateMarker = "PRIVATE-PRINCIPAL-MARKER";
    await writeFile(join(somaHome, "profile/principal.md"), `# Principal\n\nName: ${privateMarker}\n`, "utf8");
    await writeFile(join(somaHome, "profile/purpose.md"), `# Purpose\n\nMission: ${privateMarker}\n`, "utf8");
    // A workspace written before the overlay existed holds these private files.
    const leaked = join(workspaceHome, "plugins/soma/skills/soma/memory-index.md");
    await mkdir(join(workspaceHome, "plugins/soma/skills/soma"), { recursive: true });
    await writeFile(leaked, privateMarker, "utf8");

    const args = ["install", "antigravity", "--workspace", "--home-dir", homeDir, "--substrate-home", workspaceHome];
    const plan = await runSomaCli(args);
    expect(plan).not.toContain("startup-context.md");
    expect(plan).not.toContain("Skills to project");
    await runSomaCli([...args, "--apply"]);

    expect(ANTIGRAVITY_WORKSPACE_FILES.map((path) => `.agents/${path}`)).toEqual(
      projectAntigravity(portableProjectionInput).files.map((file) => file.path),
    );
    const written = (await readdir(workspaceHome, { recursive: true, withFileTypes: true }))
      .filter((entry) => !entry.isDirectory())
      .map((entry) => join(entry.parentPath, entry.name));
    const overlay = projectAntigravity(portableProjectionInput).files.map((file) => join(workspaceHome, "..", file.path));
    expect(written.filter((path) => !overlay.includes(path))).toEqual([]);
    expect(written).toContain(join(workspaceHome, "plugins/soma/rules/AGENTS.md"));
    for (const path of written) {
      const content = await readFile(path, "utf8");
      expect(content).not.toContain(privateMarker);
      expect(content).not.toContain(join(somaHome, "memory"));
    }
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test("antigravity detect() checks ~/.gemini/config and ~/.gemini/antigravity-cli", async () => {
  const root = await mkdtemp(join(tmpdir(), "soma-agy-detect-"));
  try {
    expect(antigravityDetect(root)).toBe(false);
    await mkdir(join(root, ".gemini/antigravity-cli"), { recursive: true });
    expect(antigravityDetect(root)).toBe(true);

    const originalHome = process.env.HOME;
    try {
      process.env.HOME = root;
      expect(await antigravityAdapter.detect()).toBe(true);
    } finally {
      if (originalHome === undefined) delete process.env.HOME;
      else process.env.HOME = originalHome;
    }
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test("antigravity install + uninstall round-trip removes Soma artifacts while preserving foreign files and cleaning registry symlinks", async () => {
  const homeDir = await mkdtemp(join(tmpdir(), "soma-agy-install-"));
  try {
    const plan = planSomaForAntigravityInstall({ homeDir });
    expect(plan.substrateHome).toBe(join(homeDir, ANTIGRAVITY_DEFAULT_HOME));
    expect(plan.substrateFiles).toEqual(ANTIGRAVITY_HOME_FILES.map((file) => join(homeDir, ANTIGRAVITY_DEFAULT_HOME, file)));

    const result = await installSomaForAntigravity({ homeDir });
    await expectPlanCoversApplyModuloBundledSkills(plan.substrateFiles, result.substrateHome.files);

    const substrateHome = join(homeDir, ANTIGRAVITY_DEFAULT_HOME);
    expect(result.projectedSkills.length).toBeGreaterThan(0);
    const algorithmLink = join(substrateHome, "skills/the-algorithm");
    const target = resolve(await readlink(algorithmLink));
    expect(target.startsWith(resolve(homeDir, ".soma/skills"))).toBe(true);

    // Add foreign files/symlinks alongside Soma projections.
    const foreignConfig = join(substrateHome, "config.json");
    const foreignPlugin = join(substrateHome, "plugins/other-plugin/plugin.json");
    const foreignSkillTarget = join(homeDir, "custom-skill");
    const foreignSkillLink = join(substrateHome, "skills/custom-foreign");
    await mkdir(join(substrateHome, "plugins/other-plugin"), { recursive: true });
    await mkdir(foreignSkillTarget, { recursive: true });
    await writeFile(foreignConfig, '{"enabledPlugins":["soma"]}\n', "utf8");
    await writeFile(foreignPlugin, '{"name":"other-plugin"}\n', "utf8");
    await symlink(foreignSkillTarget, foreignSkillLink);

    expect(somaProjectionPrivateRoots({ homeDir, substrate: "antigravity" })).toEqual([
      join(substrateHome, "plugins/soma"),
    ]);

    const uninstallResult = await uninstallSomaForAntigravity({ homeDir });
    expect(uninstallResult.substrate).toBe("antigravity");
    expect(uninstallResult.removed).toContain(join(substrateHome, "plugins/soma"));
    expect(uninstallResult.removed).toContain(join(substrateHome, "skills/VSA"));
    expect(uninstallResult.removed).toContain(algorithmLink);

    await expect(stat(join(substrateHome, "plugins/soma"))).rejects.toThrow();
    await expect(stat(join(substrateHome, "skills/VSA"))).rejects.toThrow();
    await expect(lstat(algorithmLink)).rejects.toThrow();

    // Foreign files and non-Soma symlinks survive uninstall.
    await expect(readFile(foreignConfig, "utf8")).resolves.toContain("soma");
    await expect(readFile(foreignPlugin, "utf8")).resolves.toContain("other-plugin");
    await expect(lstat(foreignSkillLink)).resolves.toBeDefined();
  } finally {
    await rm(homeDir, { recursive: true, force: true });
  }
});

test("antigravity uninstall refuses to remove foreign plugins/soma or skills/VSA without Soma markers", async () => {
  const homeDir = await mkdtemp(join(tmpdir(), "soma-agy-foreign-"));
  try {
    const substrateHome = join(homeDir, ANTIGRAVITY_DEFAULT_HOME);
    await mkdir(join(substrateHome, "plugins/soma"), { recursive: true });
    await mkdir(join(substrateHome, "skills/VSA"), { recursive: true });
    await writeFile(join(substrateHome, "plugins/soma/plugin.json"), '{"name":"foreign"}\n', "utf8");
    await writeFile(join(substrateHome, "skills/VSA/SKILL.md"), "# Foreign VSA\n", "utf8");

    const uninstallResult = await uninstallSomaForAntigravity({ homeDir });
    expect(uninstallResult.removed).toEqual([]);
    await expect(readFile(join(substrateHome, "plugins/soma/plugin.json"), "utf8")).resolves.toContain("foreign");
    await expect(readFile(join(substrateHome, "skills/VSA/SKILL.md"), "utf8")).resolves.toContain("Foreign VSA");
  } finally {
    await rm(homeDir, { recursive: true, force: true });
  }
});

test("antigravity codeOnly projection omits plugins/soma/skills/* while keeping plugin.json, rules/AGENTS.md, and hooks", () => {
  const codeOnly = buildAntigravityHomeProjection(portableProjectionInput, {
    homeDir: "/tmp/soma-agy-code-only",
    codeOnly: true,
  });

  expect(codeOnly.bundle.files.map((file) => file.path)).toEqual([
    "plugins/soma/plugin.json",
    "plugins/soma/rules/AGENTS.md",
    "plugins/soma/hooks.json",
    "plugins/soma/hooks/soma-hook-entry.mjs",
    "plugins/soma/hooks/soma-policy-normalize.mjs",
    "plugins/soma/hooks/soma-lifecycle.config.json",
  ]);
  expect(antigravityInstallSpec.homeProjection.isSkillProjectionPath("plugins/soma/skills/soma/SKILL.md")).toBe(true);
  expect(antigravityInstallSpec.homeProjection.isSkillProjectionPath("skills/VSA/SKILL.md")).toBe(true);
  expect(antigravityInstallSpec.homeProjection.isSkillProjectionPath("plugins/soma/rules/AGENTS.md")).toBe(false);
});

test("diagnoseAntigravityPluginValidation handles valid, strict warning/error, and missing agy CLI", async () => {
  const validFindings = await diagnoseAntigravityPluginValidation({
    homeDir: "/tmp/agy-doctor",
    runValidate: async () =>
      JSON.stringify({
        dir: "/tmp/agy-doctor/.gemini/config/plugins/soma",
        findings: [
          { severity: "note", file: "plugin.json", message: "no logo" },
        ],
      }),
  });
  expect(validFindings).toEqual([]);

  const warningErrorFindings = await diagnoseAntigravityPluginValidation({
    homeDir: "/tmp/agy-doctor",
    runValidate: async () =>
      JSON.stringify({
        dir: "/tmp/agy-doctor/.gemini/config/plugins/soma",
        findings: [
          { severity: "warning", file: "plugin.json", message: "no version" },
          { severity: "error", file: "skills/soma/SKILL.md", message: "invalid frontmatter" },
          { severity: "note", file: "plugin.json", message: "no logo" },
        ],
      }),
  });
  expect(warningErrorFindings).toEqual([
    {
      id: "antigravity-plugin-invalid",
      severity: "warning",
      message: "Antigravity plugin validation warning (plugin.json): no version",
      action: "soma reproject antigravity",
    },
    {
      id: "antigravity-plugin-invalid",
      severity: "error",
      message: "Antigravity plugin validation error (skills/soma/SKILL.md): invalid frontmatter",
      action: "soma reproject antigravity",
    },
  ]);

  const missingCliFindings = await diagnoseAntigravityPluginValidation({
    homeDir: "/tmp/agy-doctor",
    runValidate: async () => null,
  });
  expect(missingCliFindings).toEqual([
    {
      id: "antigravity-validate-unavailable",
      severity: "info",
      message: "Antigravity CLI (`agy`) not found — skipped `agy plugin validate` checks. Install `agy` to enable plugin validation.",
      action: "soma doctor --substrate antigravity",
    },
  ]);
});

test("CLI parses install, export, uninstall, and doctor for antigravity and runs round-trip", async () => {
  expect(parseInstallArgs(["install", "antigravity", "--apply"])).toMatchObject({
    command: "install",
    substrate: "antigravity",
    apply: true,
  });
  expect(parseExportArgs(["export", "antigravity"])).toMatchObject({
    command: "export",
    substrate: "antigravity",
  });
  expect(parseUninstallArgs(["uninstall", "antigravity"])).toMatchObject({
    command: "uninstall",
    substrate: "antigravity",
  });
  expect(parseDoctorArgs(["doctor", "--substrate", "antigravity"])).toMatchObject({
    command: "doctor",
    options: { substrate: "antigravity" },
  });

  const homeDir = await mkdtemp(join(tmpdir(), "soma-agy-cli-"));
  try {
    const installOutput = await runSomaCli(["install", "antigravity", "--apply", "--home-dir", homeDir]);
    expect(installOutput).toContain("Soma install applied");
    expect(installOutput).toContain("substrate: antigravity");

    const exportJson = await runSomaCli(["export", "antigravity", "--home-dir", homeDir]);
    const exported = JSON.parse(exportJson) as { path: string; content: string }[];
    expect(exported.some((entry) => entry.path === "plugins/soma/plugin.json")).toBe(true);
    expect(exported.some((entry) => entry.path === "skills/VSA/SKILL.md")).toBe(true);

    const uninstallOutput = await runSomaCli(["uninstall", "antigravity", "--home-dir", homeDir]);
    expect(uninstallOutput).toContain("soma uninstall antigravity");
    expect(uninstallOutput).toContain("Removed:");
  } finally {
    await rm(homeDir, { recursive: true, force: true });
  }
});

test("antigravity reproject --code-only preserves existing skills/soma while updating rules/AGENTS.md", async () => {
  const homeDir = await mkdtemp(join(tmpdir(), "soma-agy-reproject-"));
  try {
    await runSomaCli(["install", "antigravity", "--apply", "--home-dir", homeDir]);
    const skillPath = join(homeDir, ANTIGRAVITY_DEFAULT_HOME, "plugins/soma/skills/soma/SKILL.md");
    const rulesPath = join(homeDir, ANTIGRAVITY_DEFAULT_HOME, "plugins/soma/rules/AGENTS.md");
    await writeFile(skillPath, "---\nname: soma\ndescription: custom\n---\n# Custom Skill\n", "utf8");
    await writeFile(rulesPath, "# stale rules\n", "utf8");

    await runSomaCli(["reproject", "antigravity", "--code-only", "--home-dir", homeDir]);

    expect(await readFile(skillPath, "utf8")).toContain("# Custom Skill");
    expect(await readFile(rulesPath, "utf8")).toContain("# Soma Antigravity Rules");

    // Verify real `agy plugin validate` passes when `agy` is present (and emits info when absent).
    const doctorFindings = await diagnoseAntigravityPluginValidation({ homeDir });
    expect(doctorFindings.filter((finding) => finding.severity !== "info")).toEqual([]);
  } finally {
    await rm(homeDir, { recursive: true, force: true });
  }
});
