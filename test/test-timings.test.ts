import { expect, test } from "bun:test";
import { copyFile, mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { join, resolve } from "node:path";

const root = resolve(import.meta.dir, "..");

async function runReporter(exitCode: number, timings?: string) {
  const outputRoot = join(root, ".tmp-tests");
  await mkdir(outputRoot, { recursive: true });
  const fixture = await mkdtemp(join(outputRoot, "reporter-test-"));
  try {
    await mkdir(join(fixture, "scripts"));
    await copyFile(join(root, "scripts/test-timings.ts"), join(fixture, "scripts/test-timings.ts"));
    await writeFile(join(fixture, "package.json"), JSON.stringify({ scripts: { test: "bun child.ts" } }));
    await writeFile(join(fixture, "child.ts"), `
const timings = ${JSON.stringify(timings) ?? "undefined"};
if (timings !== undefined) {
  const path = process.argv.find(arg => arg.startsWith("--timings="))?.slice("--timings=".length);
  if (!path) throw new Error("Missing timings argument");
  await Bun.write(path, timings);
}
process.exit(${exitCode});
`);
    const child = Bun.spawn([process.execPath, "scripts/test-timings.ts"], {
      cwd: fixture,
      stdout: "pipe",
      stderr: "pipe",
    });
    const [stdout, stderr, status] = await Promise.all([
      new Response(child.stdout).text(),
      new Response(child.stderr).text(),
      child.exited,
    ]);
    return { stdout, stderr, status };
  } finally {
    await rm(fixture, { recursive: true, force: true });
  }
}

test.each([
  { name: "missing file after success", exitCode: 0, timings: undefined },
  { name: "missing file after failure", exitCode: 7, timings: undefined },
  { name: "malformed JSON", exitCode: 7, timings: "{" },
  { name: "invalid schema", exitCode: 7, timings: '{"version":1,"files":{"test/example.test.ts":-1}}' },
])("reporting $name retains the test exit code in its error", async ({ exitCode, timings }) => {
  const result = await runReporter(exitCode, timings);
  expect(result.status).toBe(1);
  expect(result.stderr).toContain(`test exit code ${exitCode}`);
  expect(result.stderr).toContain("cause:");
});

test.each([0, 7])("a valid report preserves test exit code %i", async exitCode => {
  const result = await runReporter(exitCode, '{"version":1,"files":{"test/example.test.ts":25}}');
  expect(result.status).toBe(exitCode);
  expect(result.stdout).toContain(`Test timings: 1 files, exit ${exitCode}`);
  expect(result.stdout).toContain("test/example.test.ts");
});
