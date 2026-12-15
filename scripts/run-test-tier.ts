/**
 * Runs one tier of the suite: `unit` for the files that do not drive a real
 * substrate install or hook runtime, or `integration` for the files that do.
 * The two tiers partition every test file `bun test` runs under `test/`, and
 * test/test-tier-runner.test.ts proves the partition drops none of them.
 *
 * The tier runs through `bun run test`, so the timeout and worker count keep
 * one owner in package.json instead of a second copy here.
 *
 * A tier is a working aid, not the verification gate: the full `bun run test`
 * stays the command that says the change is done.
 */
import { basename, join, resolve, sep } from "node:path";

/** The two tiers, and the only accepted argument to this script. */
export const TEST_TIERS = ["unit", "integration"] as const;

export type TestTier = (typeof TEST_TIERS)[number];

/**
 * Every file name `bun test` treats as a test file: `<name>{.test,_test,.spec,_spec}`
 * with a JavaScript or TypeScript extension. Measured against bun 1.4.4, which
 * discovers all thirteen shapes below. Discovery uses this glob, so a file bun
 * runs is a file some tier also runs.
 */
const TEST_FILE_GLOB = "**/*{.test,_test,.spec,_spec}.{ts,tsx,js,jsx,mjs,cjs,mts,cts}";

/**
 * A file is integration when its path matches any pattern below. A pattern
 * without a slash matches the file's base name anywhere under test/; a pattern
 * with a slash matches the repository-relative POSIX path exactly.
 */
const INTEGRATION_PATTERNS = [
  "*install*.test.ts",
  "*doctor*.test.ts",
  "*hook*.test.ts",
  "*policy-guard*.test.ts",
  "*worker*.test.ts",
  "*runtime-artifact*.test.ts",
  "*statusline*.test.ts",
  "*knowledge-eval*.test.ts",
  "*harness-gate*.test.ts",
  "test/cli.test.ts",
  "test/boundaries.test.ts",
  "test/substrates/skill-projection.test.ts",
  "test/substrates/tool-nudges.test.ts",
] as const;

const integrationPatterns = INTEGRATION_PATTERNS.map((pattern) => ({
  matchesPath: pattern.includes("/"),
  glob: new Bun.Glob(pattern),
}));

export function isTestTier(value: string): value is TestTier {
  return TEST_TIERS.some((tier) => tier === value);
}

/** Code-unit order on repository-relative POSIX paths, so the list is the same on every host. */
function comparePaths(left: string, right: string): number {
  if (left === right) return 0;
  return left < right ? -1 : 1;
}

export function isIntegrationTest(relativePath: string): boolean {
  return integrationPatterns.some(({ matchesPath, glob }) =>
    glob.match(matchesPath ? relativePath : basename(relativePath)),
  );
}

/** Every test file under `test/`, as sorted repository-relative POSIX paths. */
export function discoverTestFiles(root: string): string[] {
  const found: string[] = [];
  for (const path of new Bun.Glob(TEST_FILE_GLOB).scanSync({ cwd: join(root, "test") })) {
    found.push(`test/${path.split(sep).join("/")}`);
  }
  return found.sort(comparePaths);
}

export interface TierPartition {
  unit: string[];
  integration: string[];
}

export function partitionTestFiles(files: readonly string[]): TierPartition {
  const unit: string[] = [];
  const integration: string[] = [];
  for (const file of files) {
    if (isIntegrationTest(file)) integration.push(file);
    else unit.push(file);
  }
  return { unit: unit.sort(comparePaths), integration: integration.sort(comparePaths) };
}

export function filesForTier(tier: TestTier, files: readonly string[]): string[] {
  return partitionTestFiles(files)[tier];
}

async function main(argv: readonly string[]): Promise<number> {
  const tier = argv.at(0);
  if (tier === undefined || argv.length > 1 || !isTestTier(tier)) {
    console.error(`Usage: bun scripts/run-test-tier.ts <${TEST_TIERS.join("|")}>`);
    return 2;
  }
  const root = resolve(import.meta.dir, "..");
  const files = filesForTier(tier, discoverTestFiles(root));
  if (files.length === 0) {
    console.error(`No ${tier} test files found under test/`);
    return 1;
  }
  console.error(`Running ${files.length} test files in the ${tier} tier.`);
  const child = Bun.spawn([process.execPath, "run", "test", ...files], {
    cwd: root,
    stdin: "inherit",
    stdout: "inherit",
    stderr: "inherit",
  });
  return child.exited;
}

if (import.meta.main) {
  process.exitCode = await main(process.argv.slice(2));
}
