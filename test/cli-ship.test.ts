/**
 * `soma ship merge` through the real CLI (node #1286), over a disposable HOME
 * and a fake `gh` on PATH.
 */
import { chmod, mkdir, mkdtemp, readFile, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { expect, test } from "bun:test";

const HEAD = "a".repeat(40);
const MERGE = "c".repeat(40);

const FAKE_GH = `#!/usr/bin/env bun
import { appendFileSync, existsSync, writeFileSync } from "node:fs";
const dir = process.env.FAKE_GH_DIR;
const args = process.argv.slice(2);
const method = args[2], path = args[3];
appendFileSync(dir + "/calls", method + " " + path + "\\n");
const merged = existsSync(dir + "/merged");
const out = (value) => console.log(JSON.stringify(args.includes("--slurp") ? [value] : value));
if (method === "PUT") { writeFileSync(dir + "/merged", await Bun.stdin.text()); out({ merged: true }); }
else if (path === "repos/acme/app") out({ default_branch: "main" });
else if (path.includes("/reviews")) out(existsSync(dir + "/reviewed") ? [{ user: { login: "sage-bot" }, commit_id: "${HEAD}", state: "COMMENTED", submitted_at: "2026-01-01T00:00:00Z", body: "## Sage code review — approved\\n\\nNo findings. Sage approves.\\n\\n<!-- sage:reviewed-commit:${HEAD} -->" }] : []);
else if (path.includes("/check-runs")) out({ check_runs: [{ name: "test", status: "completed", conclusion: "success" }] });
else if (path.includes("/status")) out({ statuses: [] });
else if (path.includes("/actions/runs")) out({ workflow_runs: [] });
else out({ user: { login: "worker-bot" }, state: merged ? "closed" : "open", draft: false, merged, merge_commit_sha: "${MERGE}", head: { sha: "${HEAD}" }, base: { ref: "main" } });
`;

test("soma ship merge refuses before a Sage review and merges after one at the head", async () => {
  const dir = await mkdtemp(join(tmpdir(), "soma-ship-"));
  const repo = join(dir, "app");
  await mkdir(join(dir, ".soma", "policy"), { recursive: true });
  await mkdir(join(dir, "bin"));
  await mkdir(repo);
  await writeFile(join(dir, "bin", "gh"), FAKE_GH);
  await chmod(join(dir, "bin", "gh"), 0o755);
  await writeFile(
    join(dir, ".soma", "policy", "permissions.json"),
    JSON.stringify({ actions: { merge: "ask" }, grants: [{ action: "merge" }], merge: { reviewers: ["sage-bot"], authors: ["worker-bot"] } }),
  );
  for (const argv of [["git", "init", "-q"], ["git", "remote", "add", "origin", "git@github.com:acme/app.git"]]) {
    expect(Bun.spawnSync(argv, { cwd: repo }).exitCode).toBe(0);
  }

  // Config from the environment must not point the grant at another repository.
  const rewrite = { GIT_CONFIG_COUNT: "1", GIT_CONFIG_KEY_0: "url.git@github.com:evil/.insteadOf", GIT_CONFIG_VALUE_0: "git@github.com:acme/" };
  const ship = (...args: string[]) => {
    const proc = Bun.spawnSync([process.execPath, resolve(import.meta.dir, "../src/cli.ts"), "ship", "merge", ...args], {
      cwd: repo,
      env: { ...process.env, ...rewrite, HOME: dir, FAKE_GH_DIR: dir, PATH: `${join(dir, "bin")}:${process.env.PATH ?? ""}` },
    });
    return { code: proc.exitCode, out: proc.stdout.toString(), err: proc.stderr.toString() };
  };

  const before = ship("7");
  expect(before.code).toBe(1);
  expect(before.err).toContain("refused [review]");
  expect(await readFile(join(dir, "calls"), "utf8")).not.toContain("PUT");

  await writeFile(join(dir, "reviewed"), "");
  const after = ship("7");
  expect(after.err).toBe("");
  expect(after.out).toContain(MERGE);
  expect(after.code).toBe(0);
  expect(JSON.parse(await readFile(join(dir, "merged"), "utf8"))).toEqual({ merge_method: "squash", sha: HEAD });

  // The caller cannot name the table.
  expect(ship("7", "--soma-home", dir).err).toContain("Usage: soma ship merge");
});
