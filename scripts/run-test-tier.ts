/**
 * Runs one tier of the suite: `integration` for the test files whose names
 * match `INTEGRATION_PATTERNS`, and `unit` for every other test file under
 * `test/`. The two tiers partition every test file `bun test` runs under
 * `test/`, and test/test-tier-runner.test.ts proves the partition drops none of
 * them.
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
 * with a JavaScript or TypeScript extension. Discovery uses this glob, so a file
 * bun runs is a file some tier also runs; test/test-tier-runner.test.ts checks
 * the shapes against bun itself in a fixture tree.
 */
const TEST_FILE_GLOB = "**/*{.test,_test,.spec,_spec}.{ts,tsx,js,jsx,mjs,cjs,mts,cts}";

/**
 * A file is integration when its path matches any pattern below. A pattern
 * without a slash matches the file's base name anywhere under test/; a pattern
 * with a slash matches the repository-relative POSIX path exactly. Discovery
 * already restricts the input to test files, so a family pattern carries no
 * file suffix and matches whichever test-file shape the file uses.
 */
const INTEGRATION_PATTERNS = [
  "*install*",
  "*doctor*",
  "*hook*",
  "*policy-guard*",
  "*worker*",
  "*runtime-artifact*",
  "*statusline*",
  "*knowledge-eval*",
  "*harness-gate*",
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

export function isIntegrationTest(relativePath: string): boolean {
  return integrationPatterns.some(({ matchesPath, glob }) =>
    glob.match(matchesPath ? relativePath : basename(relativePath)),
  );
}

/**
 * Every test file under `test/`, as sorted repository-relative POSIX paths.
 * Sorting happens here, the single owner of the ordering: a tier keeps the
 * order of the files it is given, and the caller hands it this sorted list.
 */
export function discoverTestFiles(root: string): string[] {
  const found: string[] = [];
  for (const path of new Bun.Glob(TEST_FILE_GLOB).scanSync({ cwd: join(root, "test") })) {
    found.push(`test/${path.split(sep).join("/")}`);
  }
  return found.sort();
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
  return { unit, integration };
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
