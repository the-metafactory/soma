import { mkdir, mkdtemp, readFile, writeFile } from "node:fs/promises";
import { join, resolve } from "node:path";
import { z } from "zod";

const root = resolve(import.meta.dir, "..");
const outputRoot = join(root, ".tmp-tests");
await mkdir(outputRoot, { recursive: true });
const output = await mkdtemp(join(outputRoot, "test-timings-"));
const timingsPath = join(output, "files.json");
const args = process.argv.slice(2);
const command = [process.execPath, "run", "test", ...args, `--timings=${timingsPath}`, "--update-timings"];
const startedAt = new Date().toISOString();
const started = performance.now();
const child = Bun.spawn(command, { cwd: root, stdin: "inherit", stdout: "inherit", stderr: "inherit" });
const exitCode = await child.exited;
const wallMs = performance.now() - started;

const schema = z.object({ version: z.literal(1), files: z.record(z.string(), z.number().nonnegative()) });
let timings: z.infer<typeof schema>;
try {
  timings = schema.parse(JSON.parse(await readFile(timingsPath, "utf8")));
} catch (error) {
  process.exitCode = exitCode || 1;
  throw new Error(`Unable to read per-file timings; test exit code ${exitCode}`, { cause: error });
}
const files = Object.entries(timings.files)
  .map(([file, ms]) => ({ file, ms }))
  .sort((left, right) => right.ms - left.ms || left.file.localeCompare(right.file));
if (files.length === 0) throw new Error(`No per-file timings were recorded; test exit code ${exitCode}`);
const fileMs = files.reduce((sum, entry) => sum + entry.ms, 0);
const top = files.slice(0, 20);
const share = (ms: number, total: number): string => `${(total === 0 ? 0 : 100 * ms / total).toFixed(1)}%`;
const seconds = (ms: number): string => (ms / 1000).toFixed(3);
const reportPath = join(output, "report.json");
await writeFile(reportPath, `${JSON.stringify({
  startedAt,
  bunVersion: Bun.version,
  args,
  exitCode,
  wallMs,
  fileMs,
  files,
}, null, 2)}\n`);

console.log(`\nTest timings: ${files.length} files, exit ${exitCode}, wall ${seconds(wallMs)}s, cumulative file time ${seconds(fileMs)}s`);
console.log("Seconds   File share   Wall ratio   File (slowest first)");
for (const entry of top) {
  console.log(`${seconds(entry.ms).padStart(7)}   ${share(entry.ms, fileMs).padStart(10)}   ${share(entry.ms, wallMs).padStart(10)}   ${entry.file}`);
}
console.log(`Top ${top.length}: ${share(top.reduce((sum, entry) => sum + entry.ms, 0), fileMs)} of cumulative file time.`);
console.log("File times overlap with parallel workers; wall ratios do not add to 100%.");
console.log(`All file timings and run metadata: ${reportPath}`);
process.exitCode = exitCode;
