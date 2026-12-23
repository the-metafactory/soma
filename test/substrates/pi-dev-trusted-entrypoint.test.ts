/** #1498: the Pi.dev extension starts only the `soma` its recorded repo declares. */
import { spawnSync } from "node:child_process";
import { existsSync } from "node:fs";
import { chmod, mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { delimiter, dirname, join } from "node:path";
import { afterEach, beforeEach, expect, test } from "bun:test";
import { projectPiDevHome } from "../../src/substrates/adapters/pi-dev/adapter";
import { portableProjectionInput } from "../fixtures";

const RUNNER = join(import.meta.dir, "../fixtures/pi-lifecycle-binding-runner.ts");

let root = "";
let extension = "";
let ran = "";

async function put(path: string, content: string): Promise<void> {
  await mkdir(dirname(path), { recursive: true });
  await writeFile(path, content);
}

/** A repo whose declared `soma` records the repo's name and its first arguments. */
async function recordingRepo(name: string): Promise<string> {
  const repo = join(root, name);
  await put(join(repo, "package.json"), JSON.stringify({ scripts: { soma: "bun record.ts" } }));
  await put(join(repo, "record.ts"), `await Bun.write(${JSON.stringify(ran)}, [${JSON.stringify(name)}, ...process.argv.slice(2, 4)].join(" "));\n`);
  return repo;
}

beforeEach(async () => {
  root = await mkdtemp(join(tmpdir(), "soma-pi-entrypoint-"));
  ran = join(root, "ran");
  extension = join(root, ".pi/agent/extensions/soma.ts");
  const files = projectPiDevHome(portableProjectionInput, join(root, ".soma")).files;
  await put(extension, files.find((file) => file.path === "agent/extensions/soma.ts")?.content ?? "");
  const otherSoma = join(root, "other-bin/soma");
  await put(otherSoma, `#!/bin/sh\necho "other soma on PATH" > "${ran}"\n`);
  await chmod(otherSoma, 0o755);
});

afterEach(async () => {
  await rm(root, { recursive: true, force: true });
});

function shutDownSession(cwd: string, somaRepo = ""): void {
  const run = spawnSync(process.execPath, [RUNNER, extension, JSON.stringify([{ event: "session_shutdown" }])], {
    cwd,
    encoding: "utf8",
    env: {
      ...process.env,
      HOME: root,
      USERPROFILE: root,
      SOMA_REPO: somaRepo,
      PATH: [join(root, "other-bin"), dirname(process.execPath), process.env.PATH ?? ""].join(delimiter),
    },
    timeout: 30_000,
  });
  expect({ status: run.status, stderr: run.stderr }).toEqual({ status: 0, stderr: "" });
}

test("the recorded repo's own soma runs", async () => {
  await put(join(root, ".pi/agent/soma/soma-repo.txt"), await recordingRepo("trusted"));
  shutDownSession(root);
  expect(await readFile(ran, "utf8")).toBe("trusted lifecycle session-end");
}, 60_000);

test("a recorded repo without a soma script starts no other soma from PATH", async () => {
  const bare = join(root, "bare");
  await mkdir(bare);
  await put(join(root, ".pi/agent/soma/soma-repo.txt"), bare);
  shutDownSession(root);
  expect(existsSync(ran)).toBe(false);
}, 60_000);

test("without a recorded repo, the project the session runs in does not supply soma", async () => {
  shutDownSession(await recordingRepo("session-project"));
  expect(existsSync(ran)).toBe(false);
}, 60_000);

test.each([
  ["recorded", ".", ""],
  ["recorded as nothing", "\n", ""],
  ["given in SOMA_REPO", "/unused", "."],
])("a repo path that is not absolute, %s, does not make the session's project supply soma", async (_name, recorded, somaRepo) => {
  await put(join(root, ".pi/agent/soma/soma-repo.txt"), recorded);
  shutDownSession(await recordingRepo("session-project"), somaRepo);
  expect(existsSync(ran)).toBe(false);
}, 60_000);
