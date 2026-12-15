import { describe, expect, test } from "bun:test";
import { join, resolve, sep } from "node:path";
import {
  discoverTestFiles,
  filesForTier,
  isIntegrationTest,
  isTestTier,
  partitionTestFiles,
  TEST_TIERS,
} from "../scripts/run-test-tier";

const root = resolve(import.meta.dir, "..");

function allTestFiles(): string[] {
  const found: string[] = [];
  for (const path of new Bun.Glob("**/*.test.ts").scanSync({ cwd: join(root, "test") })) {
    found.push(`test/${path.split(sep).join("/")}`);
  }
  return found.sort();
}

describe("test tier partition", () => {
  test("unit and integration together hold every test file under test/, and neither holds a file twice", () => {
    const all = allTestFiles();
    expect(all.length).toBeGreaterThan(0);
    expect(discoverTestFiles(root)).toEqual(all);
    const { unit, integration } = partitionTestFiles(all);
    const union = [...unit, ...integration].sort();
    expect(union).toEqual(all);
    expect(new Set(union).size).toBe(union.length);
    expect(unit.filter((file) => integration.includes(file))).toEqual([]);
  });

  test("both tiers are non-empty", () => {
    const { unit, integration } = partitionTestFiles(allTestFiles());
    expect(integration.length).toBeGreaterThan(0);
    expect(unit.length).toBeGreaterThan(0);
  });

  test("heavy installation, hook, doctor and CLI files are integration; the rest are unit", () => {
    const integration = [
      "test/install.test.ts",
      "test/greenfield-install.test.ts",
      "test/claude-code-install.test.ts",
      "test/onboarding-doctor.test.ts",
      "test/substrates/grok-hook.test.ts",
      "test/substrates/runtime-artifact.test.ts",
      "test/flows/claude-code-statusline.test.ts",
      "test/knowledge-eval-trial.test.ts",
      "test/harness-gate-ledger.test.ts",
      "test/cli.test.ts",
      "test/boundaries.test.ts",
      "test/substrates/skill-projection.test.ts",
      "test/substrates/tool-nudges.test.ts",
    ];
    const { unit, integration: classified } = partitionTestFiles(allTestFiles());
    for (const file of integration) {
      expect({ file, tier: classified.includes(file) ? "integration" : "unit" }).toEqual({
        file,
        tier: "integration",
      });
    }
    expect(unit).toContain("test/core/paths.test.ts");
    expect(unit).toContain("test/cli-goal.test.ts");
  });

  test("each tier keeps the sorted order of the input and does not depend on discovery order", () => {
    const all = allTestFiles();
    for (const tier of TEST_TIERS) {
      const forward = filesForTier(tier, all);
      const reversed = filesForTier(tier, [...all].reverse());
      expect(reversed).toEqual(forward);
      expect(forward).toEqual([...forward].sort());
    }
  });

  test("a slash pattern matches the repository-relative path, a bare pattern matches any base name", () => {
    expect(isIntegrationTest("test/cli.test.ts")).toBe(true);
    expect(isIntegrationTest("test/substrates/cli.test.ts")).toBe(false);
    expect(isIntegrationTest("test/substrates/anything-hook.test.ts")).toBe(true);
    expect(isIntegrationTest("test/core/paths.test.ts")).toBe(false);
  });
});

describe("run-test-tier argument handling", () => {
  test("isTestTier accepts exactly the two tier names", () => {
    expect(TEST_TIERS).toEqual(["unit", "integration"]);
    expect(isTestTier("unit")).toBe(true);
    expect(isTestTier("integration")).toBe(true);
    expect(isTestTier("")).toBe(false);
    expect(isTestTier("Unit")).toBe(false);
    expect(isTestTier("all")).toBe(false);
  });

  test("an unknown tier exits 2 and prints the usage naming both tiers", async () => {
    for (const args of [[], ["nope"], ["unit", "extra"]]) {
      const child = Bun.spawn([process.execPath, "scripts/run-test-tier.ts", ...args], {
        cwd: root,
        stdout: "pipe",
        stderr: "pipe",
      });
      const [stderr, status] = await Promise.all([new Response(child.stderr).text(), child.exited]);
      expect(status).toBe(2);
      expect(stderr).toContain("Usage: bun scripts/run-test-tier.ts <unit|integration>");
    }
  });
});
