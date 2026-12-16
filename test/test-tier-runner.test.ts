import { describe, expect, test } from "bun:test";
import { readdirSync } from "node:fs";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { dirname, join, resolve } from "node:path";
import {
  discoverTestFiles,
  filesForTier,
  isIntegrationTest,
  isTestTier,
  partitionTestFiles,
  TEST_TIERS,
} from "../scripts/run-test-tier";

const root = resolve(import.meta.dir, "..");

/**
 * The one non-hidden directory whose contents are not the repository's own test
 * files. Dot-directories are skipped separately, and a fixture test below checks
 * that `bun test` ignores both.
 */
const NOT_REPO_SOURCE = new Set(["node_modules"]);

/**
 * The file-name shapes `bun test` treats as test files, as a regex rather than a
 * glob. The fixture test below asks bun itself which of the shapes it runs, so
 * this regex is checked against bun rather than trusted.
 */
const BUN_TEST_FILE = /[._](?:test|spec)\.(?:ts|tsx|js|jsx|mjs|cjs|mts|cts)$/u;

/**
 * Walks the tree with node's `readdir` and matches file names with a regex.
 * It shares no discovery code with the runner, so a wrong glob in the runner
 * fails here instead of agreeing with itself.
 */
function walkTestFiles(dir: string, prefix = ""): string[] {
  const found: string[] = [];
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    if (entry.isDirectory()) {
      if (entry.name.startsWith(".") || NOT_REPO_SOURCE.has(entry.name)) continue;
      const nested = prefix === "" ? entry.name : `${prefix}/${entry.name}`;
      found.push(...walkTestFiles(join(dir, entry.name), nested));
    } else if (entry.isFile() && BUN_TEST_FILE.test(entry.name)) {
      found.push(`${prefix}/${entry.name}`);
    }
  }
  return found;
}

function oracleTestFiles(): string[] {
  return walkTestFiles(root).sort();
}

describe("test tier partition", () => {
  test("discovery finds exactly the files bun test treats as tests, and all of them live under test/", () => {
    const all = oracleTestFiles();
    expect(all.length).toBeGreaterThan(0);
    expect(all.filter((path) => !path.startsWith("test/"))).toEqual([]);
    expect(discoverTestFiles(root)).toEqual(all);
  });

  test("unit and integration together hold every test file under test/, and neither holds a file twice", () => {
    const all = oracleTestFiles();
    const { unit, integration } = partitionTestFiles(all);
    expect(unit.filter((file) => integration.includes(file))).toEqual([]);
    expect([...unit, ...integration].sort()).toEqual(all);
    expect(new Set([...unit, ...integration]).size).toBe(all.length);
  });

  test("both tiers are non-empty", () => {
    const { unit, integration } = partitionTestFiles(oracleTestFiles());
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
      "test/substrates/claude-code-policy-guard-runtime.test.ts",
      "test/substrates/claude-code-mode-classifier-worker.test.ts",
      "test/substrates/runtime-artifact.test.ts",
      "test/flows/claude-code-statusline.test.ts",
      "test/knowledge-eval-trial.test.ts",
      "test/harness-gate-ledger.test.ts",
      "test/cli.test.ts",
      "test/boundaries.test.ts",
      "test/substrates/skill-projection.test.ts",
      "test/substrates/tool-nudges.test.ts",
    ];
    const { unit, integration: classified } = partitionTestFiles(oracleTestFiles());
    for (const file of integration) {
      expect({ file, tier: classified.includes(file) ? "integration" : "unit" }).toEqual({
        file,
        tier: "integration",
      });
    }
    expect(unit).toContain("test/core/paths.test.ts");
    expect(unit).toContain("test/cli-goal.test.ts");
  });

  test("discovery sorts its result and each tier preserves the order it is given", () => {
    const discovered = discoverTestFiles(root);
    expect(discovered).toEqual([...discovered].sort());
    const all = oracleTestFiles();
    for (const tier of TEST_TIERS) {
      const forward = filesForTier(tier, all);
      expect(filesForTier(tier, [...all].reverse())).toEqual([...forward].reverse());
    }
  });

  test("a slash pattern matches the repository-relative path, a bare pattern matches any base name", () => {
    expect(isIntegrationTest("test/cli.test.ts")).toBe(true);
    expect(isIntegrationTest("test/substrates/cli.test.ts")).toBe(false);
    expect(isIntegrationTest("test/substrates/anything-hook.test.ts")).toBe(true);
    expect(isIntegrationTest("test/core/paths.test.ts")).toBe(false);
  });

  test("a family pattern matches every test-file shape discovery accepts, not only .test.ts", () => {
    expect(isIntegrationTest("test/substrates/anything-hook.spec.ts")).toBe(true);
    expect(isIntegrationTest("test/substrates/foo-install.test.tsx")).toBe(true);
    expect(isIntegrationTest("test/substrates/a-worker_test.mjs")).toBe(true);
  });

  test("discovery matches what bun test runs, asked of bun itself in a fixture tree", async () => {
    await mkdir(join(root, ".tmp-tests"), { recursive: true });
    const fixture = await mkdtemp(join(root, ".tmp-tests", "tier-discovery-"));
    try {
      const shapes = [
        "a.test.ts",
        "b.test.tsx",
        "c.spec.ts",
        "d.test.js",
        "e.test.mjs",
        "f.test.mts",
        "g.test.cts",
        "h.test.cjs",
        "i_test.ts",
        "j_spec.ts",
        "k.spec.tsx",
        "l.spec.js",
        "m.test.jsx",
        "n_test.jsx",
        "nested/o.test.ts",
      ];
      await mkdir(join(fixture, "test", "nested"), { recursive: true });
      for (const name of [...shapes, "plain.ts"]) {
        await writeFile(
          join(fixture, "test", name),
          `import { test, expect } from "bun:test";\ntest(${JSON.stringify(name)}, () => { expect(1).toBe(1); });\n`,
        );
      }
      const reportPath = join(fixture, "junit.xml");
      const child = Bun.spawn(
        [process.execPath, "test", "--reporter=junit", `--reporter-outfile=${reportPath}`],
        { cwd: fixture, stdout: "ignore", stderr: "pipe" },
      );
      const [stderr, status] = await Promise.all([new Response(child.stderr).text(), child.exited]);
      expect(status, stderr).toBe(0);
      const report = await Bun.file(reportPath).text();
      const ranByBun = [...report.matchAll(/<testsuite name="([^"]+)"/gu)].map((match) => match[1]).sort();
      expect(ranByBun.length).toBeGreaterThan(0);
      expect(ranByBun).not.toContain("test/plain.ts");
      expect(discoverTestFiles(fixture)).toEqual(shapes.map((shape) => `test/${shape}`).sort());
      expect(ranByBun).toEqual(discoverTestFiles(fixture));
    } finally {
      await rm(fixture, { recursive: true, force: true });
    }
  });

  test("bun test ignores node_modules and dot-directories, the two places the oracle does not walk", async () => {
    await mkdir(join(root, ".tmp-tests"), { recursive: true });
    const fixture = await mkdtemp(join(root, ".tmp-tests", "tier-ignored-"));
    try {
      const ignored = [
        join("node_modules", "pkg", "a.test.ts"),
        join(".hidden", "b.test.ts"),
      ];
      for (const name of ignored) {
        await mkdir(dirname(join(fixture, name)), { recursive: true });
        await writeFile(
          join(fixture, name),
          `import { test, expect } from "bun:test";\ntest(${JSON.stringify(name)}, () => { expect(1).toBe(1); });\n`,
        );
      }
      const reportPath = join(fixture, "junit.xml");
      const child = Bun.spawn(
        [
          process.execPath,
          "test",
          "--pass-with-no-tests",
          "--reporter=junit",
          `--reporter-outfile=${reportPath}`,
        ],
        { cwd: fixture, stdout: "ignore", stderr: "pipe" },
      );
      const [stderr, status] = await Promise.all([new Response(child.stderr).text(), child.exited]);
      expect(status, stderr).toBe(0);
      expect(await Bun.file(reportPath).exists()).toBe(false);
    } finally {
      await rm(fixture, { recursive: true, force: true });
    }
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
