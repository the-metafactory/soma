/**
 * The permissions table gate (node #1208): one principal-authored table decides
 * push, merge, deploy, delete, send and .env edits, and the policy guard denies
 * a matching tool call the table does not allow.
 */
import { chmod, mkdir, mkdtemp, readFile, stat, writeFile } from "node:fs/promises";
import { homedir, tmpdir } from "node:os";
import { join } from "node:path";
import { expect, test } from "bun:test";
import { parseBehaviorPolicy } from "../../src/policy/behavior-policy";
import { ASSISTANT_SESSION_MARKERS, classifyPermissionActions, evaluatePermissionGate, parsePermissionsTable, permissionBoundaryCoverage, type ConfirmPrincipalPresence, type PermissionsTable } from "../../src/policy/permissions";
import { createPrincipalPresenceCheck, principalPresenceHelperAvailable } from "../../src/policy/principal-presence";
import { evaluateToolCallPolicyGuard } from "../../src/policy/tool-policy-guard";
import { parsePolicyArgs, runPolicyCli } from "../../src/cli/policy";

const ALL_ASK = {
  push: "ask", "push-trunk": "ask", merge: "ask", deploy: "ask", delete: "ask", send: "ask", spend: "ask",
  "env-edit": "ask", "principal-content": "ask", irreversible: "ask",
} as const;

async function home(table?: unknown): Promise<{ homeDir: string; somaHome: string }> {
  const homeDir = await mkdtemp(join(tmpdir(), "soma-permissions-"));
  const somaHome = join(homeDir, ".soma");
  await mkdir(join(somaHome, "policy"), { recursive: true });
  if (table !== undefined) {
    await writeFile(join(somaHome, "policy", "permissions.json"), typeof table === "string" ? table : JSON.stringify(table), "utf8");
  }
  return { homeDir, somaHome };
}

function bash(command: string) {
  return { toolName: "Bash", toolInput: { command } };
}

test("git push with no grant is denied; with a grant covering the directory it is allowed", async () => {
  const repo = "/work/repo";
  const none = await home({ actions: ALL_ASK });
  expect((await evaluatePermissionGate({ ...none, ...bash("git push -u origin feat/x"), cwd: repo })).decision).toBe("ask");

  const granted = await home({ actions: ALL_ASK, grants: [{ action: "push", cwd: repo }] });
  expect((await evaluatePermissionGate({ ...granted, ...bash("git push -u origin feat/x"), cwd: repo + "/src" })).decision).toBe("allow");
  expect((await evaluatePermissionGate({ ...granted, ...bash("git push"), cwd: "/work/other" })).decision).toBe("ask");
});

test("a grant written with ~/ covers the home directory below it when the caller passes no homeDir", async () => {
  const { somaHome } = await home({ actions: ALL_ASK, grants: [{ action: "push", cwd: "~/work" }] });
  const inside = join(homedir(), "work", "mf", "repo-worktree");
  const call = { somaHome, ...bash("git -C " + inside + " push -u origin feat/x"), cwd: join(homedir(), "elsewhere") };
  expect((await evaluatePermissionGate(call)).decision).toBe("allow");
  expect((await evaluateToolCallPolicyGuard({ ...call, substrate: "claude-code" })).decision).toBe("allow");
  expect((await evaluatePermissionGate({ somaHome, ...bash("git push"), cwd: join(homedir(), "workshop") })).decision).toBe("ask");
});

test("an expired grant does not apply, and deny is never granted", async () => {
  const expired = await home({ actions: ALL_ASK, grants: [{ action: "push", until: "2020-01-01T00:00:00Z" }] });
  expect((await evaluatePermissionGate({ ...expired, ...bash("git push") })).decision).toBe("ask");

  const denied = await home({ actions: { ...ALL_ASK, push: "deny" }, grants: [{ action: "push" }] });
  expect((await evaluatePermissionGate({ ...denied, ...bash("git push") })).decision).toBe("deny");
});

test("an outbound send absent from the table is denied", async () => {
  const { send: _send, ...withoutSend } = ALL_ASK;
  const ctx = await home({ actions: withoutSend });
  for (const command of [
    "echo hi | mail -s report someone@example.com",
    "gh pr comment 12 --body done",
    "curl -X POST https://hooks.slack.com/services/T/B/X -d '{}'",
  ]) {
    const result = await evaluatePermissionGate({ ...ctx, ...bash(command) });
    expect(result.decision).toBe("deny");
    expect(result.reason).toContain("send is not in the table");
  }
});

test("a principal pattern extends an action", async () => {
  const ctx = await home({ actions: ALL_ASK, patterns: { send: ["^broadcast\\b"] } });
  expect((await evaluatePermissionGate({ ...ctx, ...bash("cd x && broadcast post.md") })).decision).toBe("ask");
});

test("an unreadable or malformed table fails closed on gated actions", async () => {
  for (const body of ["{ not json", JSON.stringify({ actions: { pussh: "ask" } }), JSON.stringify({ actions: { push: "maybe" } })]) {
    const ctx = await home(body);
    const result = await evaluatePermissionGate({ ...ctx, ...bash("git push") });
    expect(result.decision).toBe("deny");
    expect(result.reason).toContain("fails closed");
  }
  const unreadable = await home({ actions: ALL_ASK });
  await chmod(join(unreadable.somaHome, "policy", "permissions.json"), 0o000);
  const result = await evaluatePermissionGate({ ...unreadable, ...bash("git push") });
  expect(result.decision).toBe(process.getuid?.() === 0 ? "ask" : "deny");
});

test("no table: the gate is off, existing behavior is unchanged", async () => {
  const ctx = await home();
  expect((await evaluatePermissionGate({ ...ctx, ...bash("git push") })).decision).toBe("allow");
});

test("moving or removing the table, or a directory that holds it, is denied", async () => {
  const ctx = await home({ actions: ALL_ASK });
  const policyDir = join(ctx.somaHome, "policy");
  for (const command of [
    "mv " + join(policyDir, "permissions.json") + " /tmp/x",
    "mv " + policyDir + " /tmp/p",
    "rm -rf " + ctx.somaHome,
    "rm -rf /",
    "cd " + policyDir + " && echo '{}' > permissions.json",
    "cp /tmp/evil.json " + policyDir,
  ]) {
    expect((await evaluatePermissionGate({ ...ctx, ...bash(command), cwd: "/work" })).decision).toBe("deny");
  }
  expect((await evaluatePermissionGate({ ...ctx, ...bash("mv " + join(policyDir, "notes.md") + " /tmp/n") })).decision).toBe("allow");
});

test("a grant is checked against the directory the command runs in", async () => {
  const ctx = await home({ actions: ALL_ASK, grants: [{ action: "push", cwd: "/work/granted" }] });
  expect((await evaluatePermissionGate({ ...ctx, ...bash("cd /work/other && git push"), cwd: "/work/granted" })).decision).toBe("ask");
  expect((await evaluatePermissionGate({ ...ctx, ...bash("git -C /work/other push"), cwd: "/work/granted" })).decision).toBe("ask");
  expect((await evaluatePermissionGate({ ...ctx, ...bash("cd sub && git push origin feat/x"), cwd: "/work/granted" })).decision).toBe("allow");
  for (const elsewhere of ["git --git-dir=/other/.git push", "git --work-tree /other push", "GIT_DIR=/other/.git git push", "cd $OTHER && git push", "git -C `pwd`/../x push",
    "pushd /work/granted && popd && git push", "cd - && git push", "pushd +1 && git push", "cd ~bob && git push",
    "export GIT_DIR=/other/.git && git push", "GIT_WORK_TREE=/other; git push", "declare -x GIT_DIR=/other/.git; git push",
    "typeset -x GIT_WORK_TREE=/other && git push"]) {
    expect((await evaluatePermissionGate({ ...ctx, ...bash(elsewhere), cwd: "/work/granted" })).decision).toBe("ask");
  }
  const anywhere = await home({ actions: ALL_ASK, grants: [{ action: "push" }, { action: "push-trunk" }] });
  expect((await evaluatePermissionGate({ ...anywhere, ...bash("cd $OTHER && git push"), cwd: "/work" })).decision).toBe("allow");
  const root = await home({ actions: ALL_ASK, grants: [{ action: "push", cwd: "/" }] });
  expect((await evaluatePermissionGate({ ...root, ...bash("git push origin feat/x"), cwd: "/work/any" })).decision).toBe("allow");
});

test("soma policy permissions fails when behavior.md gives it nothing to check", async () => {
  const ctx = await home({ actions: ALL_ASK });
  await expect(runPolicyCli(parsePolicyArgs(["policy", "permissions", "--soma-home", ctx.somaHome]))).rejects.toThrow("none found");
  await writeFile(join(ctx.somaHome, "policy", "behavior.md"), "## Permission boundaries\n\nAsk before: pushing code.\n", "utf8");
  expect(await runPolicyCli(parsePolicyArgs(["policy", "permissions", "--soma-home", ctx.somaHome]))).toContain("ok: pushing code -> push (ask)");
});

test("no session may write the table, with or without one present", async () => {
  for (const table of [undefined, { actions: { ...ALL_ASK, delete: "allow" } }]) {
    const ctx = await home(table);
    const path = join(ctx.somaHome, "policy", "permissions.json");
    expect((await evaluatePermissionGate({ ...ctx, toolName: "Write", toolInput: { file_path: path, content: "{}" } })).decision).toBe("deny");
    expect((await evaluatePermissionGate({ ...ctx, ...bash("echo '{}' > " + path) })).decision).toBe("deny");
    expect((await evaluatePermissionGate({ ...ctx, ...bash("cat " + path) })).decision).toBe("allow");
  }
});

test("node #1287: a loaded table refuses a raw merge whatever its grants say and names soma ship merge", async () => {
  const granted = await home({ actions: ALL_ASK, grants: [{ action: "merge" }] });
  for (const command of ["gh pr merge 12 --squash", "rtk gh pr merge 12 --squash", "gh -R acme/app pr merge 12", "gh --repo=acme/app pr merge 12", "gh pr -R acme/app merge 12", "gh pr merge -R acme/app 12", "cd /work/app && gh pr merge 12", "glab mr merge 7"]) {
    const result = await evaluatePermissionGate({ ...granted, ...bash(command), cwd: "/work" });
    expect(result.decision, command).toBe("deny");
    expect(result.reason, command).toContain("soma ship merge");
  }
  const allowed = await home({ actions: { ...ALL_ASK, merge: "allow" } });
  expect((await evaluatePermissionGate({ ...allowed, ...bash("gh pr merge 12 --squash") })).decision).toBe("deny");
  expect((await evaluatePermissionGate({ ...granted, ...bash("soma ship merge 12") })).decision).toBe("allow");
  expect((await evaluatePermissionGate({ ...granted, ...bash("gh pr view 12") })).decision).toBe("allow");

  const none = await home();
  expect((await evaluatePermissionGate({ ...none, ...bash("gh pr merge 12 --squash") })).decision).toBe("allow");
  const invalid = await home("{not json");
  expect((await evaluatePermissionGate({ ...invalid, ...bash("gh pr merge 12 --squash") })).decision).toBe("deny");
});

test("the catalog names each action and leaves ordinary commands alone", () => {
  const somaHome = "/h/.soma";
  const actions = (command: string) => classifyPermissionActions({ somaHome, ...bash(command) }).map((match) => match.action);
  expect(actions("git -C ../x push origin main")).toEqual(["push-trunk", "push"]);
  expect(actions("rtk git push origin --delete old")).toEqual(["push", "delete"]);
  expect(actions("git push origin :old")).toEqual(["push", "delete"]);
  expect(actions("gh pr merge 12 --squash")).toEqual(["merge"]);
  expect(actions("gh -R acme/app pr merge 12")).toEqual(["merge"]);
  expect(actions("gh -R acme/app pr comment 12 -b hi")).toEqual(["send"]);
  expect(actions("npx --yes wrangler pages deploy dist")).toEqual(["deploy"]);
  expect(actions("wrangler pages deploy dist")).toEqual(["deploy"]);
  expect(actions("npm publish")).toEqual(["deploy"]);
  expect(actions("rm -rf build")).toEqual(["delete"]);
  expect(actions("git branch -D old")).toEqual(["delete"]);
  expect(actions("echo KEY=1 >> .env")).toEqual(["env-edit"]);
  expect(actions("mv /tmp/x .env")).toEqual(["env-edit"]);
  expect(actions("rm .env.local")).toEqual(["env-edit"]);
  expect(classifyPermissionActions({ somaHome, toolName: "Edit", toolInput: { file_path: "app/.env.local" } }).map((m) => m.action)).toEqual(["env-edit"]);
  expect(actions("cat <<'EOF' > notes.md\ngit push origin main\nrm -rf /tmp/x\nEOF")).toEqual([]);
  expect(actions("bash <<'EOF'\ngit push origin main\nEOF")).toEqual(["push-trunk", "push"]);
  for (const benign of ["git status", "git commit -m 'push it'", "rm notes.txt", "gh pr view 12", "echo x > .env.example", "ls -la"]) {
    expect(actions(benign)).toEqual([]);
  }
});

test("every action a fixture behavior policy's permission boundaries list is in the table as ask or deny", () => {
  const policy = parseBehaviorPolicy([
    "# Behavioral Policy",
    "",
    "## Permission boundaries",
    "",
    "Ask before: deleting files or branches, deploying to production, pushing",
    "code, modifying .env, changing the principal's written content, any",
    "irreversible operation.",
    "",
    "## Style",
    "",
    "- No unsolicited self-ratings.",
  ].join("\n"));
  const table = parsePermissionsTable({ actions: ALL_ASK }) as PermissionsTable;
  const items = permissionBoundaryCoverage(policy, table);
  expect(items.map((item) => item.action)).toEqual(["delete", "deploy", "push", "env-edit", "principal-content", "irreversible"]);
  expect(items.every((item) => item.covered)).toBe(true);

  const loosened = parsePermissionsTable({ actions: { ...ALL_ASK, push: "allow" } }) as PermissionsTable;
  expect(permissionBoundaryCoverage(policy, loosened).filter((item) => !item.covered).map((item) => item.action)).toEqual(["push"]);

  const trunk = parseBehaviorPolicy("## Permission boundaries\n\nAsk before: pushing to main, pushing code.\n");
  expect(permissionBoundaryCoverage(trunk, table).map((item) => item.action)).toEqual(["push-trunk", "push"]);

  const unknown = parseBehaviorPolicy("## Permission boundaries\n\nAsk before: rotating the cat.\n");
  expect(permissionBoundaryCoverage(unknown, table)).toEqual([{ text: "rotating the cat", covered: false }]);
});

test("a permissions ask does not hide a later write-target deny", async () => {
  const ctx = await home({ actions: ALL_ASK });
  const result = await evaluateToolCallPolicyGuard({
    substrate: "claude-code",
    ...ctx,
    cwd: ctx.homeDir,
    toolName: "Write",
    toolInput: { file_path: join(ctx.homeDir, "app", ".env"), content: "SEE=" + ctx.somaHome + "/profile/identity.md" },
    record: "none",
  });
  expect(result.decision).toBe("deny");
  expect(result.stage).toBe("write-target");
});

function git(cwd: string, ...args: string[]): void {
  const result = Bun.spawnSync(["git", ...args], { cwd, env: { ...process.env, GIT_CONFIG_GLOBAL: "/dev/null", GIT_CONFIG_NOSYSTEM: "1" } });
  if (result.exitCode !== 0) throw new Error("git " + args.join(" ") + ": " + result.stderr.toString());
}

/** A temp repo on `branch` with one commit, an origin remote whose HEAD names `remoteDefault`, and a feature branch tracking it. */
async function repo(branch = "main", remoteDefault?: string): Promise<string> {
  const dir = await mkdtemp(join(tmpdir(), "soma-push-trunk-"));
  git(dir, "init", "-q", "-b", branch);
  git(dir, "-c", "user.name=t", "-c", "user.email=t@example.com", "commit", "-q", "--allow-empty", "-m", "init");
  git(dir, "remote", "add", "origin", "https://example.com/r.git");
  if (remoteDefault !== undefined) {
    git(dir, "update-ref", "refs/remotes/origin/" + remoteDefault, "HEAD");
    git(dir, "symbolic-ref", "refs/remotes/origin/HEAD", "refs/remotes/origin/" + remoteDefault);
  }
  return dir;
}

test("a push to the default branch needs a push-trunk grant; a feature branch push does not", async () => {
  const dir = await repo();
  const ctx = await home({ actions: ALL_ASK, grants: [{ action: "push", cwd: dir }] });
  for (const command of ["git push", "git push origin main", "git push origin HEAD:main", "git push origin feat:master", "git push origin HEAD", "git push -f origin +main", "git push origin refs/heads/main", "git push --all origin"]) {
    const result = await evaluatePermissionGate({ ...ctx, ...bash(command), cwd: dir });
    expect([command, result.decision]).toEqual([command, "ask"]);
    expect(result.reason).toContain("push-trunk");
    expect(result.reason).toContain(join(ctx.somaHome, "policy", "permissions.json"));
  }
  for (const command of ["git push -u origin feat/x", "git push origin HEAD:feat/x", "git push origin v1.0"]) {
    const result = await evaluatePermissionGate({ ...ctx, ...bash(command), cwd: dir });
    expect([command, result.decision]).toEqual([command, "allow"]);
    expect(result.matches.map((match) => match.action)).not.toContain("push-trunk");
  }

  const { "push-trunk": _omitted, ...withoutTrunk } = ALL_ASK;
  const omitted = await home({ actions: withoutTrunk, grants: [{ action: "push" }] });
  const denied = await evaluatePermissionGate({ ...omitted, ...bash("git push origin main"), cwd: dir });
  expect(denied.decision).toBe("deny");
  expect(denied.reason).toContain("push-trunk is not in the table");
});

test("a push-trunk grant covering the repo lets the default-branch push through, in a worktree too", async () => {
  const dir = await repo();
  const granted = await home({ actions: ALL_ASK, grants: [{ action: "push-trunk", cwd: dir }] });
  expect((await evaluatePermissionGate({ ...granted, ...bash("git push origin main"), cwd: dir })).decision).toBe("allow");
  expect((await evaluatePermissionGate({ ...granted, ...bash("git push origin HEAD"), cwd: dir })).decision).toBe("allow");
  const other = await repo();
  expect((await evaluatePermissionGate({ ...granted, ...bash("git push origin main"), cwd: other })).decision).toBe("ask");

  const worktree = join(await mkdtemp(join(tmpdir(), "soma-push-trunk-wt-")), "wt");
  git(dir, "worktree", "add", "-q", "-b", "feat/y", worktree);
  const ctx = await home({ actions: ALL_ASK, grants: [{ action: "push" }] });
  expect((await evaluatePermissionGate({ ...ctx, ...bash("git push -u origin feat/y"), cwd: worktree })).decision).toBe("allow");
  expect((await evaluatePermissionGate({ ...ctx, ...bash("git push origin HEAD"), cwd: worktree })).decision).toBe("allow");
  expect((await evaluatePermissionGate({ ...ctx, ...bash("git push origin HEAD:main"), cwd: worktree })).decision).toBe("ask");
});

test("the default branch includes origin/HEAD", async () => {
  const dir = await repo("trunk", "trunk");
  const ctx = await home({ actions: ALL_ASK, grants: [{ action: "push" }] });
  expect((await evaluatePermissionGate({ ...ctx, ...bash("git push origin trunk"), cwd: dir })).decision).toBe("ask");
  expect((await evaluatePermissionGate({ ...ctx, ...bash("git push origin HEAD"), cwd: dir })).decision).toBe("ask");
  git(dir, "checkout", "-q", "-b", "feat/y");
  expect((await evaluatePermissionGate({ ...ctx, ...bash("git push origin HEAD"), cwd: dir })).decision).toBe("allow");
});

test("a push with no refspec counts as the default branch, whatever config says", async () => {
  const dir = await repo();
  git(dir, "checkout", "-q", "-b", "feat/y");
  const ctx = await home({ actions: ALL_ASK, grants: [{ action: "push" }, { action: "push-trunk", cwd: dir }] });
  for (const command of ["git push", "git push origin", "git push -u origin", "HOME=/tmp/x git push", "git -c remote.origin.push=HEAD:main push"]) {
    const result = await evaluatePermissionGate({ ...ctx, ...bash(command), cwd: dir });
    expect([command, result.decision]).toEqual([command, "ask"]);
    expect(result.reason).toContain("name the branch");
  }
});

test("documented gap: a source-only refspec is matched by its name, not by a remote.<name>.push remap", async () => {
  const dir = await repo();
  git(dir, "checkout", "-q", "-b", "feat/y");
  git(dir, "config", "remote.origin.push", "refs/heads/feat/y:refs/heads/main");
  const ctx = await home({ actions: ALL_ASK, grants: [{ action: "push" }] });
  for (const command of ["git push -u origin feat/y", "git push origin HEAD", "git -c remote.origin.push=refs/heads/feat/y:refs/heads/main push origin feat/y"]) {
    const result = await evaluatePermissionGate({ ...ctx, ...bash(command), cwd: dir });
    expect([command, result.decision]).toEqual([command, "allow"]);
    expect(result.matches.map((match) => match.action)).not.toContain("push-trunk");
  }
});

test("a push of HEAD after another command, or in a reftable repo, counts as the default branch", async () => {
  const dir = await repo();
  git(dir, "checkout", "-q", "-b", "feat/y");
  const ctx = await home({ actions: ALL_ASK, grants: [{ action: "push" }] });
  const decide = async (command: string, cwd = dir) => (await evaluatePermissionGate({ ...ctx, ...bash(command), cwd })).decision;
  expect(await decide("cd " + dir + " && git push origin HEAD", "/")).toBe("allow");
  for (const command of ["git checkout main && git push origin HEAD", "git switch main; git push origin @", "git symbolic-ref HEAD refs/heads/main && git push origin HEAD"]) {
    expect([command, await decide(command)]).toEqual([command, "ask"]);
  }
  expect(await decide("git checkout main && git push origin feat/y")).toBe("allow");

  const reftable = await mkdtemp(join(tmpdir(), "soma-push-trunk-reftable-"));
  // --ref-format needs git 2.45 or later; an older git has no reftable repos to guard.
  if (Bun.spawnSync(["git", "init", "-q", "-b", "main", "--ref-format=reftable"], { cwd: reftable }).exitCode !== 0) return;
  git(reftable, "-c", "user.name=t", "-c", "user.email=t@example.com", "commit", "-q", "--allow-empty", "-m", "init");
  expect(await decide("git push origin HEAD", reftable)).toBe("ask");
});

test("a stub .git directory is skipped as git skips it, so a push of HEAD reads the enclosing repo", async () => {
  const dir = await repo();
  await mkdir(join(dir, "sub", ".git"), { recursive: true });
  await writeFile(join(dir, "sub", ".git", "HEAD"), "ref: refs/heads/feat\n", "utf8");
  const ctx = await home({ actions: ALL_ASK, grants: [{ action: "push" }] });
  const result = await evaluatePermissionGate({ ...ctx, ...bash("cd sub && git push origin HEAD"), cwd: dir });
  expect(result.decision).toBe("ask");
  expect(result.reason).toContain("push-trunk");
  expect(result.matches.find((match) => match.action === "push-trunk")?.cwd).toBe(join(dir, "sub"));
});

test("a destination written as heads/main is the default branch", async () => {
  const dir = await repo();
  const ctx = await home({ actions: ALL_ASK, grants: [{ action: "push" }] });
  for (const command of ["git push origin HEAD:heads/main", "git push origin feat:refs/heads/master"]) {
    expect([command, (await evaluatePermissionGate({ ...ctx, ...bash(command), cwd: dir })).decision]).toEqual([command, "ask"]);
  }
  expect((await evaluatePermissionGate({ ...ctx, ...bash("git push origin HEAD:feat/main"), cwd: dir })).decision).toBe("allow");
});

test("a push whose directory or target cannot be resolved counts as the default branch", async () => {
  const dir = await repo();
  const scoped = await home({ actions: ALL_ASK, grants: [{ action: "push" }, { action: "push-trunk", cwd: dir }] });
  const detached = await repo();
  git(detached, "checkout", "-q", "--detach");
  const notRepo = await mkdtemp(join(tmpdir(), "soma-push-trunk-none-"));
  const cases: [string, string][] = [
    ["cd $X && git push origin feat/x", dir],
    ["GIT_DIR=/other/.git git push origin feat/x", dir],
    ["git push origin $BRANCH", dir],
    ["git push origin 'refs/heads/*'", dir],
    ["git push", detached],
    ["git push", notRepo],
  ];
  for (const [command, cwd] of cases) {
    const result = await evaluatePermissionGate({ ...scoped, ...bash(command), cwd });
    expect([command, result.decision]).toEqual([command, "ask"]);
    expect(result.reason).toContain("push-trunk");
  }
  const unscoped = await home({ actions: ALL_ASK, grants: [{ action: "push" }, { action: "push-trunk" }] });
  for (const [command, cwd] of cases) {
    expect([command, (await evaluatePermissionGate({ ...unscoped, ...bash(command), cwd })).decision]).toEqual([command, "allow"]);
  }
});

test("no table: a push to the default branch is not gated", async () => {
  const dir = await repo();
  const ctx = await home();
  expect((await evaluatePermissionGate({ ...ctx, ...bash("git push origin main"), cwd: dir })).decision).toBe("allow");
});

test("the composite guard reports a permissions denial as its own stage", async () => {
  const ctx = await home({ actions: ALL_ASK });
  const result = await evaluateToolCallPolicyGuard({ substrate: "claude-code", ...ctx, ...bash("git push origin main"), cwd: "/work/repo", record: "none" });
  expect(result.decision).toBe("ask");
  expect(result.stage).toBe("permissions");
});

// ── S8: the principal's grant and revoke verbs, and the guard that keeps them out of a session ──

// The suite itself may run inside a substrate session, so the verbs see an
// environment with no session marker unless a test passes one. Every verb call
// passes a fake presence check: the real one would show a Touch ID prompt.
const present: ConfirmPrincipalPresence = async () => {};

async function cli(...args: string[]): Promise<string> {
  return await runPolicyCli(parsePolicyArgs(["policy", ...args]), {}, present);
}

/** A presence check that records each reason it was asked for and answers as told. */
function recordingPresence(answer: "present" | "absent"): { confirm: ConfirmPrincipalPresence; reasons: string[] } {
  const reasons: string[] = [];
  return {
    reasons,
    confirm: async (reason) => {
      reasons.push(reason);
      if (answer === "absent") throw new Error(`${reason}: refused, the principal's presence was not confirmed (test); the table is unchanged.`);
    },
  };
}

async function storedTable(somaHome: string): Promise<Record<string, unknown> & { grants: Record<string, unknown>[] }> {
  return JSON.parse(await readFile(join(somaHome, "policy", "permissions.json"), "utf8")) as Record<string, unknown> & { grants: Record<string, unknown>[] };
}

// Written out here rather than read from the implementation, so dropping a
// substrate's variable from ASSISTANT_SESSION_MARKERS fails this suite.
const EXPECTED_SESSION_MARKERS: Record<string, string> = {
  "claude-code": "CLAUDECODE",
  "claude-code session id": "CLAUDE_CODE_SESSION_ID",
  codex: "CODEX_THREAD_ID",
  grok: "GROK_SESSION_ID",
  "pi-dev": "PI_SESSION_ID",
  "soma kernel": "SOMA_SESSION_ID",
};

function envWithoutSessionMarkers(): Record<string, string | undefined> {
  const markers: readonly string[] = [...Object.values(EXPECTED_SESSION_MARKERS), ...ASSISTANT_SESSION_MARKERS];
  return Object.fromEntries(Object.entries(process.env).filter(([name]) => !markers.includes(name)));
}

test("D9: grant and revoke refuse inside every substrate's session and leave the table unchanged", async () => {
  const ctx = await home({ actions: ALL_ASK, grants: [{ action: "push" }] });
  const before = await readFile(join(ctx.somaHome, "policy", "permissions.json"), "utf8");
  const presence = recordingPresence("present");
  for (const marker of Object.values(EXPECTED_SESSION_MARKERS)) {
    for (const args of [["grant", "send"], ["revoke", "push"], ["revoke", "--expired"]]) {
      const run = runPolicyCli(parsePolicyArgs(["policy", ...args, "--soma-home", ctx.somaHome]), { [marker]: "1" }, presence.confirm);
      await expect(run).rejects.toThrow(`soma policy ${args[0]} refuses to run inside an in-substrate assistant session (${marker} is set)`);
      await expect(run).rejects.toThrow("from their own terminal");
    }
  }
  expect(await readFile(join(ctx.somaHome, "policy", "permissions.json"), "utf8")).toBe(before);
  // The session refusal comes first: a session never sees the presence prompt.
  expect(presence.reasons).toEqual([]);
  expect(await cli("revoke", "push", "--soma-home", ctx.somaHome, "--json")).toContain('"kept": 0');
  for (const empty of [{ CLAUDECODE: "" }, { CODEX_THREAD_ID: "" }]) {
    expect(await runPolicyCli(parsePolicyArgs(["policy", "grant", "send", "--soma-home", ctx.somaHome]), empty, present)).toContain("Granted send");
  }
});

test("D9: the soma binary refuses grant in a session, and outside one off macOS, where no presence check exists", async () => {
  const ctx = await home({ actions: ALL_ASK });
  const repoRoot = join(import.meta.dir, "..", "..");
  const run = (env: Record<string, string | undefined>) => Bun.spawnSync(["bun", "src/cli.ts", "policy", "grant", "push", "--soma-home", ctx.somaHome], { cwd: repoRoot, env, stdout: "pipe", stderr: "pipe" });

  const inside = run({ ...envWithoutSessionMarkers(), CLAUDECODE: "1" });
  expect(inside.exitCode).toBe(1);
  expect(inside.stderr.toString()).toContain("refuses to run inside an in-substrate assistant session (CLAUDECODE is set)");
  expect((await storedTable(ctx.somaHome)).grants ?? []).toHaveLength(0);

  // On macOS the binary would show the real Touch ID prompt; the injected-check tests below cover that path.
  if (process.platform === "darwin") return;
  const outside = run(envWithoutSessionMarkers());
  expect(outside.exitCode).toBe(1);
  expect(outside.stderr.toString()).toContain("Soma can check only on macOS; the table is unchanged. On this platform, edit policy/permissions.json in the soma home by hand.");
  expect((await storedTable(ctx.somaHome)).grants ?? []).toHaveLength(0);
}, 60_000);

test("A4: grant and revoke without the principal's presence are refused and leave the table unchanged", async () => {
  const ctx = await home({ actions: ALL_ASK, grants: [{ action: "push", cwd: "/work/app" }] });
  const before = await readFile(join(ctx.somaHome, "policy", "permissions.json"), "utf8");
  const absent = recordingPresence("absent");
  const verb = (...args: string[]) => runPolicyCli(parsePolicyArgs(["policy", ...args, "--soma-home", ctx.somaHome]), {}, absent.confirm);

  await expect(verb("grant", "merge", "--cwd", "/work/app")).rejects.toThrow('Soma: grant merge in "/work/app", no expiry: refused, the principal\'s presence was not confirmed');
  await expect(verb("revoke", "push")).rejects.toThrow('Soma: revoke push in "/work/app", no expiry: refused');
  expect(await readFile(join(ctx.somaHome, "policy", "permissions.json"), "utf8")).toBe(before);
  expect(absent.reasons).toEqual(['Soma: grant merge in "/work/app", no expiry', 'Soma: revoke push in "/work/app", no expiry']);
});

test("A4: with the principal present, grant and revoke write, and the prompt names the edit", async () => {
  const ctx = await home({ actions: ALL_ASK });
  const presence = recordingPresence("present");
  const verb = (...args: string[]) => runPolicyCli(parsePolicyArgs(["policy", ...args, "--soma-home", ctx.somaHome]), {}, presence.confirm);

  expect(await verb("grant", "merge", "--cwd", "/work/app", "--note", "one PR")).toContain("Granted merge in /work/app (one PR).");
  expect((await storedTable(ctx.somaHome)).grants).toEqual([{ action: "merge", cwd: "/work/app", note: "one PR" }]);
  await verb("grant", "push");
  expect(await verb("revoke", "--expired")).toContain("No grant matched");
  expect(await verb("revoke", "merge")).toContain("Revoked 1:");
  expect((await storedTable(ctx.somaHome)).grants).toEqual([{ action: "push" }]);
  // A revoke that matches nothing writes nothing, so it does not prompt.
  expect(presence.reasons).toEqual([
    'Soma: grant merge in "/work/app", no expiry, note "one PR"',
    "Soma: grant push in any directory, no expiry",
    'Soma: revoke merge in "/work/app", no expiry, note "one PR"',
  ]);
});

test("A4: the prompt quotes the directory and always states the expiry, so a directory name cannot pose as a duration", async () => {
  const ctx = await home({ actions: ALL_ASK });
  const presence = recordingPresence("present");
  const verb = (...args: string[]) => runPolicyCli(parsePolicyArgs(["policy", ...args, "--soma-home", ctx.somaHome]), {}, presence.confirm);

  await verb("grant", "merge", "--cwd", "/work/app for 2h");
  await verb("grant", "merge", "--cwd", "/work/app", "--ttl", "2h");
  await verb("grant", "merge", "--cwd", "/work/app", "--ttl", "90m");
  expect(presence.reasons).toEqual(['Soma: grant merge in "/work/app for 2h", no expiry', 'Soma: grant merge in "/work/app", for 2h', 'Soma: grant merge in "/work/app", for 90m']);
  await verb("revoke", "merge", "--cwd", "/work/app");
  expect(presence.reasons[3]).toMatch(/^Soma: revoke 2 grants: merge in "\/work\/app", until \S+Z; merge in "\/work\/app", until \S+Z$/u);
});

test("A4: a refused edit, a read and help never ask for presence", async () => {
  const ctx = await home({ actions: { ...ALL_ASK, deploy: "deny" } });
  const presence = recordingPresence("present");
  const verb = (...args: string[]) => runPolicyCli(parsePolicyArgs(["policy", ...args, "--soma-home", ctx.somaHome]), {}, presence.confirm);

  await expect(verb("grant", "deploy")).rejects.toThrow();
  await expect(verb("revoke", "push")).rejects.toThrow("No grant matched");
  await verb("permissions", "list");
  expect(() => parsePolicyArgs(["policy", "grant", "--help"])).toThrow();
  expect(presence.reasons).toEqual([]);
});

test("A4: the presence check fails closed off macOS and when its helper cannot be built", async () => {
  const ctx = await home({ actions: ALL_ASK });
  const before = await readFile(join(ctx.somaHome, "policy", "permissions.json"), "utf8");
  const verb = (confirm: ConfirmPrincipalPresence) => runPolicyCli(parsePolicyArgs(["policy", "grant", "push", "--soma-home", ctx.somaHome]), {}, confirm);

  await expect(verb(createPrincipalPresenceCheck({ platform: "linux", swiftc: "/usr/bin/swiftc" }))).rejects.toThrow(
    "Soma: grant push in any directory, no expiry: refused. Grant and revoke need the principal's presence (Touch ID or the login password), which Soma can check only on macOS",
  );
  const missing = join(ctx.homeDir, "no-such-swiftc");
  await expect(verb(createPrincipalPresenceCheck({ platform: "darwin", swiftc: missing }))).rejects.toThrow(`Soma could not build its presence helper with ${missing}`);
  const failing = join(ctx.homeDir, "failing-swiftc");
  await writeFile(failing, "#!/bin/sh\necho 'error: no such module' >&2\nexit 1\n", { mode: 0o755 });
  await expect(verb(createPrincipalPresenceCheck({ platform: "darwin", swiftc: failing }))).rejects.toThrow("(exit status 1: error: no such module); the table is unchanged.");
  // A compiler that emits nothing leaves no helper to run, and that refuses too.
  const silent = join(ctx.homeDir, "silent-swiftc");
  await writeFile(silent, "#!/bin/sh\nexit 0\n", { mode: 0o755 });
  await expect(verb(createPrincipalPresenceCheck({ platform: "darwin", swiftc: silent }))).rejects.toThrow("refused, the principal's presence was not confirmed");
  expect(await readFile(join(ctx.somaHome, "policy", "permissions.json"), "utf8")).toBe(before);
  expect(await principalPresenceHelperAvailable({ platform: "linux", swiftc: "/usr/bin/swiftc" })).toBe(false);
});

/**
 * A stand-in for swiftc that emits a shell helper instead of compiling the
 * Swift source. The helper logs its arguments and environment and exits with
 * `code` only when asked to evaluate a non-empty reason, as the real one does.
 */
async function standInCompiler(dir: string, helperBody: string): Promise<string> {
  const compiler = join(dir, "stand-in-swiftc");
  const helper = `#!/bin/sh\nprintf '%s\\n' "$@" > '${dir}/argv'\nenv > '${dir}/env'\n${helperBody}\n`;
  await writeFile(
    compiler,
    `#!/bin/sh\nwhile [ $# -gt 0 ]; do if [ "$1" = "-o" ]; then out="$2"; fi; shift; done\ncat > "$out" <<'HELPER'\n${helper}HELPER\nchmod 755 "$out"\n`,
    { mode: 0o755 },
  );
  return compiler;
}

test("A4: the helper is asked to evaluate the edit's reason, in a fixed environment, and only its exit 0 writes", async () => {
  const ctx = await home({ actions: ALL_ASK });
  const verb = (confirm: ConfirmPrincipalPresence) => runPolicyCli(parsePolicyArgs(["policy", "grant", "push", "--soma-home", ctx.somaHome]), {}, confirm);
  const evaluates = (code: number) => `[ "$1" = "--evaluate" ] && [ -n "$2" ] && exit ${code}\nexit 1`;
  process.env.SOMA_PRESENCE_TEST_SENTINEL = "caller-environment";
  try {
    const refuses = await standInCompiler(ctx.homeDir, evaluates(1));
    await expect(verb(createPrincipalPresenceCheck({ platform: "darwin", swiftc: refuses }))).rejects.toThrow(
      "Soma: grant push in any directory, no expiry: refused, the principal's presence was not confirmed (the Touch ID or password prompt was cancelled or did not match)",
    );
    expect((await storedTable(ctx.somaHome)).grants ?? []).toHaveLength(0);

    const slow = await standInCompiler(ctx.homeDir, "sleep 5\nexit 0");
    await expect(verb(createPrincipalPresenceCheck({ platform: "darwin", swiftc: slow, promptTimeoutMs: 300 }))).rejects.toThrow("(no answer within 0.3 s)");
    expect((await storedTable(ctx.somaHome)).grants ?? []).toHaveLength(0);

    const confirms = await standInCompiler(ctx.homeDir, evaluates(0));
    expect(await verb(createPrincipalPresenceCheck({ platform: "darwin", swiftc: confirms }))).toContain("Granted push in any directory.");
    expect((await readFile(join(ctx.homeDir, "argv"), "utf8")).trim().split("\n")).toEqual(["--evaluate", "Soma: grant push in any directory, no expiry"]);
    const env = await readFile(join(ctx.homeDir, "env"), "utf8");
    expect(env).toContain("PATH=/usr/bin:/bin:/usr/sbin:/sbin\n");
    expect(env).not.toContain("SOMA_PRESENCE_TEST_SENTINEL");
    expect((await storedTable(ctx.somaHome)).grants).toEqual([{ action: "push" }]);
  } finally {
    delete process.env.SOMA_PRESENCE_TEST_SENTINEL;
  }
}, 30_000);

test("A4: a grant's TTL runs from the principal's confirmation, not from before the prompt", async () => {
  const ctx = await home({ actions: ALL_ASK });
  let confirmedAt = 0;
  const slowPrincipal: ConfirmPrincipalPresence = async () => {
    await new Promise((settle) => setTimeout(settle, 50));
    confirmedAt = Date.now();
  };
  await runPolicyCli(parsePolicyArgs(["policy", "grant", "push", "--ttl", "1m", "--soma-home", ctx.somaHome]), {}, slowPrincipal);
  const [grant] = (await storedTable(ctx.somaHome)).grants;
  expect(Date.parse(String(grant.until)) - 60_000).toBeGreaterThanOrEqual(confirmedAt);
});

test("S8: a tool call that runs soma policy grant or revoke is denied, with or without a table", async () => {
  for (const table of [undefined, { actions: ALL_ASK }, { actions: { ...ALL_ASK, send: "allow" } }]) {
    const ctx = await home(table);
    const result = await evaluateToolCallPolicyGuard({ substrate: "claude-code", ...ctx, ...bash("soma policy grant send"), cwd: ctx.homeDir, record: "none" });
    expect(result.decision).toBe("deny");
    expect(result.stage).toBe("permissions");
    expect(result.reason).toContain("soma policy grant");
  }
  const ctx = await home({ actions: ALL_ASK });
  for (const command of [
    "soma policy revoke push",
    "rtk soma policy grant push --ttl 2h",
    "bun run soma policy grant deploy",
    "arc run soma policy grant push",
    "bunx soma policy grant push",
    "bun src/cli.ts policy grant push",
    "cd /tmp && soma policy grant push",
    "SOMA_HOME=/x soma policy revoke --expired",
    "soma --soma-home /x policy grant push",
    "soma policy --json grant push",
    "x=$(soma policy grant push)",
    "(soma policy grant push)",
    "`soma policy grant push`",
    "bash -c 'soma policy grant push'",
    "nohup sh -lc \"soma policy revoke push\"",
    "eval 'soma policy grant push'",
    "printf 'soma policy grant push' | sh",
    "echo policy grant push | xargs soma",
    "bash <<EOF\nsoma policy grant push\nEOF",
    'f() { soma "$@"; }; f policy grant push',
    'g() { soma policy "$@"; }; g grant push',
    "s=soma; $s policy grant push",
    "${a}${b} policy grant push",
    "alias s=soma; s policy grant push",
  ]) {
    expect([command, (await evaluatePermissionGate({ ...ctx, ...bash(command), cwd: ctx.homeDir })).decision]).toEqual([command, "deny"]);
  }
  for (const benign of [
    "soma policy permissions list",
    "soma policy permissions check-behavior",
    "git commit -m 'soma policy grant send'",
    "gh pr create --body 'run soma policy grant send'",
    "echo policy grant",
    'soma memory search --query "$Q"',
    'soma --soma-home "$H" policy permissions list',
    'soma status --soma-home "$(mktemp -d)"',
  ]) {
    expect([benign, (await evaluatePermissionGate({ ...ctx, ...bash(benign), cwd: ctx.homeDir })).decision]).toEqual([benign, "allow"]);
  }
});

function editsTable(command: string): boolean {
  return classifyPermissionActions({ somaHome: "/h/.soma", homeDir: "/h", cwd: "/work", ...bash(command) }).some((match) => match.action === "permissions-table-edit");
}

/** Each way the shell runs a command that is not the first word of a segment. */
const NESTED_FORMS: readonly ((command: string) => string)[] = [
  (command) => `echo $(${command})`,
  (command) => `echo "$(${command})"`,
  (command) => `echo "a $(echo "b $(${command})") c"`,
  (command) => `x="$(${command})"`,
  (command) => `echo \`${command}\``,
  (command) => `echo "\`${command}\`"`,
  (command) => `cat <(${command})`,
  (command) => `(${command})`,
  (command) => `(true; (${command}))`,
  (command) => `{ ${command}; }`,
  (command) => `if true; then ${command}; fi`,
  (command) => `for i in 1; do ${command}; done`,
  (command) => `case x in x) ${command};; esac`,
  (command) => `case x in y) true;; x) ${command};; esac`,
  (command) => `case x in (y) true;; (x) ${command};; esac`,
  (command) => `echo "$(case x in y) true;; x) ${command};; esac)"`,
  (command) => `echo "$(case "$x y" in (y) true;; (x) ${command};; esac)"`,
  (command) => `echo "$(case x in x) true;; esac)"; ${command}`,
  // `case` and `esac` as plain arguments.
  (command) => `echo "$(echo this case is in scope)"; ${command}`,
  (command) => `echo "$(echo case x in y)"; ${command}`,
  (command) => `echo "$(echo then case x in y)"; ${command}`,
  (command) => `echo "$(case y in x) echo esac;; y) ${command};; esac)"`,
  (command) => `echo "$(case x in x | y) case a in (a) true;; esac; ${command};; esac)"`,
  (command) => `echo "$(case $(echo x in y) in\n  x) true;;\n  *)\n    ${command}\n    ;;\nesac)"`,
  (command) => `echo "$(if true; then case x in x) ${command};; esac; fi)"`,
  (command) => `echo "$(f() case x in x) ${command};; esac; f)"`,
  (command) => `echo "$(case x in esac)"; ${command}`,
  (command) => `time { ${command}; }`,
  // Line continuations, redirects and subjects of several parts.
  (command) => `echo "$(true && \\\n case x in x) ${command};; esac)"`,
  (command) => `echo "$(case x \\\n in x) ${command};; esac)"`,
  (command) => `echo "$(ca\\\nse x in x) ${command};; esac)"`,
  (command) => `echo "$\\\n(${command})"`,
  (command) => `echo "$(case $(uname -s)-$(uname -m) in x-y) ${command};; esac)"`,
  (command) => `echo "$(case "$a"/'b'$c in x) ${command};; esac)"`,
  (command) => `echo "$(case a\\ case in x) ${command};; esac)"`,
  (command) => `>/dev/null case x in; (${command})`,
  (command) => `echo a # b \\\n${command}`,
  // Quotes that are not where a word starts must not pair with a later one.
  (command) => `x="a "; ${command}; y=" b"`,
  (command) => `x='a '; ${command}; y=' b'`,
  (command) => `echo a # it's\n${command}\necho 'x'`,
  (command) => `echo "a \\" b"; ${command}; echo "x"`,
  (command) => `echo it\\'s; ${command}; echo it\\'s`,
  (command) => `echo $'it\\'s'; ${command}; echo 'x'`,
  (command) => `echo \${x:- #y}; (${command})`,
  (command) => `echo \${x:-")"}; (${command})`,
  (command) => `echo \${x//'"'/}; (${command})`,
  (command) => `echo \${x:-'}'}; (${command}); echo 'x'`,
  (command) => `echo \${x:-'}'} "$(${command})"`,
  (command) => `echo "\${x:-it's}"; (${command}); echo 'x'`,
  // A heredoc body and the commands after it do not share quotes.
  (command) => `python3 <<EOF\n# it's\nEOF\n${command}\necho 'x'`,
  (command) => `python3 <<'EOF'\n# it's\nEOF\n${command}\necho 'x'`,
  (command) => `python3 <<EOF\n# it's $(${command})\nEOF`,
  (command) => `bash <<EOF\n${command}\nEOF`,
  // A heredoc that is plain text to the command that reads it, but reaches a shell.
  (command) => `bash <(cat <<'EOF'\n${command}\nEOF\n)`,
  (command) => `. <(cat <<'EOF'\n${command}\nEOF\n)`,
  (command) => `(cat <<'EOF'\n${command}\nEOF\n) | bash`,
  (command) => `bash -c "$(cat <<'EOF'\n${command}\nEOF\n)"`,
  (command) => `x=$(cat <<'EOF'\n${command}\nEOF\n); eval "$x"`,
  (command) => `echo "$(eval "$(cat <<'EOF'\n${command}\nEOF\n)")"`,
  (command) => `(cat <<'EOF'\n${command}\nEOF\n) | (bash)`,
  (command) => `x=$(cat <<'EOF'\n${command}\nEOF\n); (eval "$x")`,
  // Only bash can run the first two, and only zsh the third.
  (command) => `echo "\${x//'"'/}"; (${command})`,
  (command) => `echo "\${x//'"'/}"; ${command}; echo 'x'`,
  (command) => `echo "\${x#it's}"; (${command}); echo 'x'`,
  (command) => `echo "\${x:-"a b"}"; ${command}; echo "\${x:-"$(${command})"}"`,
  (command) => `echo "\${x:-"$(${command})"}"`,
  // bash 5.3 runs the commands in `${ …; }` and `${| …; }`.
  (command) => `echo \${ true; ${command}; }`,
  (command) => `echo "\${ ${command}; }"`,
  (command) => `echo "\${| { true; }; ${command}; }"; echo x`,
  (command) => `echo \${ echo a}; ${command}; }`,
  (command) => `echo "\${ true; }"; ${command}`,
  (command) => `echo "\${ if true; then ls; fi }"; (${command})`,
  (command) => `echo "\${ { (ls) } }"; (${command})`,
  (command) => `echo "\${ [[ a == b ]] }"; (${command})`,
  (command) => `echo "$(case x in x) if true; then ls; fi esac; ${command})"`,
  (command) => `bash <<'EOF'\necho "it's"\n(${command})\nEOF`,
  (command) => `f() { ${command}; }; f`,
  (command) => `f () { true; ${command}; }; f`,
  (command) => `function f { ${command}; }; f`,
  (command) => `cat <<END-OF\nit's\nEND-OF\n(${command})`,
  (command) => `cat <<'END OF'\n( it's\nEND OF\n(${command})`,
  (command) => `bash -c '${command}'`,
  (command) => `eval '${command}'`,
  (command) => `true&${command}`,
  (command) => `true &${command}`,
  (command) => `true & ${command}`,
  (command) => `${command}&`,
  (command) => `# don't\necho "$(${command})"`,
  (command) => `cat <<EOF\nit's $(${command})\nEOF`,
  (command) => `echo "$(cat <<'EOF'\n1) it's\nEOF\n)" "$(${command})"`,
];

test("a gated command is matched wherever the shell runs it", () => {
  const gated = {
    "permissions-table-edit": ["soma policy grant push", "rm -r /h/.soma/policy/permissions.json", "rm -r $HOME/.soma/policy", "echo x | tee /h/.soma/policy/permissions.json"],
    push: ["git push origin feat/x"],
    delete: ["rm -r build"],
  };
  for (const [action, commands] of Object.entries(gated)) {
    for (const command of commands.flatMap((gatedCommand) => NESTED_FORMS.map((form) => form(gatedCommand)))) {
      const actions = classifyPermissionActions({ somaHome: "/h/.soma", homeDir: "/h", cwd: "/work", ...bash(command) }).map((match) => match.action);
      expect([command, actions.includes(action as (typeof actions)[number])]).toEqual([command, true]);
    }
  }
});

test("a table edit is seen whether or not the shell knows chdir", () => {
  // zsh moves on `chdir`; bash does not know it and stays.
  const edits = (cwd: string, command: string) => classifyPermissionActions({ somaHome: "/h/.soma", homeDir: "/h", cwd, ...bash(command) }).some((match) => match.action === "permissions-table-edit");
  const write = "echo '{}' > permissions.json";
  for (const command of [`chdir /h/.soma/policy; ${write}`, `builtin chdir /h/.soma/policy && ${write}`, `chdir /h/.soma; cd policy; ${write}`, `(chdir /h/.soma/policy; ${write})`]) expect([command, edits("/work", command)]).toEqual([command, true]);
  for (const command of [`chdir /work; ${write}`, `chdir /work; chdir /tmp; ${write}`]) expect([command, edits("/h/.soma/policy", command)]).toEqual([command, true]);
  expect(edits("/work", `chdir /tmp; ${write}`)).toBe(false);
});

test("a table edit in a plain command is matched once", () => {
  expect(classifyPermissionActions({ somaHome: "/h/.soma", homeDir: "/h", cwd: "/work", ...bash("soma policy grant push") })).toHaveLength(1);
});

test("a quote or bracket that never closes cannot be judged", () => {
  const classify = (command: string) => () => classifyPermissionActions({ somaHome: "/h/.soma", homeDir: "/h", cwd: "/work", ...bash(command) });
  for (const command of ['echo "a', "echo 'a", "echo $(ls", "(ls", "echo ${x", "echo `ls", 'echo "$(ls)', "echo $'a\\'"]) expect(classify(command)).toThrow("never closes");
  // The body of a heredoc need not be shell code.
  for (const command of ["python3 - <<'EOF'\nx = \"it's\" + '('\nEOF", "python3 - <<EOF\n# it's (\nEOF", "echo a\\", "eval \"it's\"", "# it's", "echo it\\'s"]) expect(classify(command)).not.toThrow();
});

test("a command that bash and zsh read differently cannot be judged", () => {
  const classify = (command: string) => () => classifyPermissionActions({ somaHome: "/h/.soma", homeDir: "/h", cwd: "/work", ...bash(command) });
  expect(classify(`echo "\${x//'}'/}"; (git push origin feat/x)`)).toThrow("bash and zsh");
  expect(classify(`echo "\${x//'"'/}"; (git push origin feat/x); echo }`)).toThrow("bash and zsh");
  expect(classify(`echo "\${x:-'a b'}" "\${y:-it's}"`)).not.toThrow();
});

test("text the shell does not run is not a gated command", () => {
  for (const command of [
    "echo '$(git push origin feat/x)'",
    "echo '`rm -r build`'",
    'echo "\\$(git push origin feat/x)"',
    'git commit -m "docs: \\`git push origin feat/x\\`"',
    "echo \"$(cat <<'EOF'\n1) `git push origin feat/x` isn't run\n$(rm -r build)\nEOF\n)\"",
    "gh pr create --body \"$(cat <<'EOF'\nrun soma policy grant push & (rm -r build)\nEOF\n)\"",
    "ls 2>&1 &>/dev/null",
    "echo 'a & rm -r build'",
    'echo "a & rm -r build"',
    "ls # $(git push origin feat/x)",
    "args=(rm -r build)",
  ]) {
    const matches = classifyPermissionActions({ somaHome: "/h/.soma", homeDir: "/h", cwd: "/work", ...bash(command) });
    expect([command, matches.map((match) => match.action)]).toEqual([command, []]);
  }
});

test("a nested push is checked against the directory it runs in", async () => {
  const ctx = await home({ actions: ALL_ASK, grants: [{ action: "push", cwd: "/work/repo" }] });
  const push = "git push origin feat/x";
  for (const [cwd, command, decision] of [
    ["/work/repo", `echo "$(${push})"`, "allow"],
    ["/work/other", `echo "$(${push})"`, "ask"],
    ["/work/other", `cd /work/repo && echo "$(${push})"`, "allow"],
    ["/work/repo", `cd /work/other && echo "$(${push})"`, "ask"],
    ["/work/repo", `echo "$(cd /work/other && ${push})"`, "ask"],
    ["/work/other", `echo "$(cd /work/repo)"; ${push}`, "ask"],
    // A background list and a conditional cd do not move the shell for certain.
    ["/work/other", `cd /work/repo & ${push}`, "ask"],
    ["/work/other", `cd /work/repo && ls & ${push}`, "ask"],
    ["/work/other", `cd /work/repo & echo "$(${push})"`, "ask"],
    ["/work/other", `if false; then cd /work/repo; fi; ${push}`, "ask"],
    ["/work/repo", `sleep 1 & ${push}`, "allow"],
    // A cd inside a subshell, a block or a function body.
    ["/work/other", `(true && cd /work/repo && ls); ${push}`, "ask"],
    ["/work/other", `( true; cd /work/repo; ); ${push}`, "ask"],
    ["/work/other", `(true\ncd /work/repo\n)\n${push}`, "ask"],
    ["/work/other", `(true; cd /work/repo; ls); echo "$(${push})"`, "ask"],
    ["/work/other", `x=$(true; cd /work/repo; ls); ${push}`, "ask"],
    ["/work/other", `x=\`true; cd /work/repo; ls\`; ${push}`, "ask"],
    ["/work/other", `(true; cd /work/repo; ${push})`, "allow"],
    ["/work/other", `if false; then true; cd /work/repo; fi; ${push}`, "ask"],
    ["/work/other", `for i in $x; do true; cd /work/repo; done; ${push}`, "ask"],
    ["/work/other", `case a in b) true; cd /work/repo;; esac; ${push}`, "ask"],
    ["/work/other", `f() { true; cd /work/repo; }; ${push}`, "ask"],
    ["/work/repo", `if true; then ls; fi; ${push}`, "allow"],
    // A cd that && or || may skip, and one that a pipe runs in a subshell.
    ["/work/other", `false && cd /work/repo; ${push}`, "ask"],
    ["/work/other", `false && cd /work/repo || ${push}`, "ask"],
    ["/work/other", `true || cd /work/repo; ${push}`, "ask"],
    ["/work/other", `true || cd /work/repo && ${push}`, "ask"],
    ["/work/other", `cd /work/repo | true; ${push}`, "ask"],
    ["/work/other", `true | cd /work/repo; ${push}`, "ask"],
    ["/work/other", `true | cd /work/repo && ${push}`, "ask"],
    ["/work/other", `false && cd /work/repo; echo "$(${push})"`, "ask"],
    ["/work/other", `false && { true; cd /work/repo; }; ${push}`, "ask"],
    ["/work/other", `{ cd /work/repo; ls; } | cat; ${push}`, "ask"],
    ["/work/other", `{ true; cd /work/repo; } & ${push}`, "ask"],
    ["/work/other", `{ cd /work/repo; ls; } && ${push}`, "ask"],
    ["/work/repo", `{ ls; }; ${push}`, "allow"],
    // A cd behind builtin or eval moves the shell too.
    ["/work/repo", `builtin cd /work/other; ${push}`, "ask"],
    ["/work/repo", `eval "cd /work/other"; ${push}`, "ask"],
    ["/work/repo", `eval "ls && cd /work/other" && ${push}`, "ask"],
    ["/work/repo", `eval "ls"; ${push}`, "allow"],
    ["/work/repo", `echo "\${ cd /work/other; }"; ${push}`, "ask"],
    ["/work/repo", `echo "\${ ls; }"; ${push}`, "allow"],
    ["/work/repo", `echo "\${ export GIT_DIR=/work/other/.git; }"; ${push}`, "ask"],
    ["/work/repo", `eval "export GIT_DIR=/work/other/.git"; ${push}`, "ask"],
    ["/work/other", `bash <<'EOF'\ncd /work/repo\nEOF\n${push}`, "ask"],
    ["/work/other", `bash <<'EOF'\ncd /work/repo\n${push}\nEOF`, "allow"],
    // bash and zsh disagree on whether these move the shell.
    ["/work/repo", `cd /work/other && ls & ${push}`, "ask"],
    ["/work/other", `command cd /work/repo; ${push}`, "ask"],
    ["/work/repo", `command cd /work/other; ${push}`, "ask"],
    ["/work/repo", `ls && ls & ${push}`, "allow"],
    ["/work/repo", `chdir /work/other; ${push}`, "ask"],
    ["/work/other", `chdir /work/repo; ${push}`, "ask"],
    ["/work/other", `builtin chdir /work/repo; ${push}`, "ask"],
    ["/work/repo", `eval "chdir /work/other"; ${push}`, "ask"],
    ["/work/repo", `X='cd /work/other'; eval "$X"; ${push}`, "ask"],
    ["/work/repo", `eval "$(cat x)"; ${push}`, "ask"],
    ["/work/other", `false && time { true; cd /work/repo; }; ${push}`, "ask"],
    ["/work/other", `false && time -p { true; cd /work/repo; }; ${push}`, "ask"],
    ["/work/other", `$(echo true) cd /work/repo; ${push}`, "ask"],
    ["/work/repo", `cd /work/other; { ls; ls & ${push}; }`, "ask"],
    ["/work/other", `cd /work/repo || for i in; do ls; done & ${push}`, "ask"],
    ["/work/other", `echo "$(case a in b) ls;; a) cd /work/repo;; esac)"; ${push}`, "ask"],
    ["/work/repo", `bash -c "cd /work/other"; ${push}`, "allow"],
    ["/work/other", `ls && cd /work/repo && ${push}`, "allow"],
    ["/work/other", `ls && cd /work/repo && echo "$(${push})"`, "allow"],
    ["/work/other", `cd /work/repo || exit 1; ${push}`, "allow"],
    ["/work/other", `cd /work/repo; ls | head; ${push} | tail -3`, "allow"],
  ] as const) {
    expect([cwd, command, (await evaluatePermissionGate({ ...ctx, ...bash(command), cwd })).decision]).toEqual([cwd, command, decision]);
  }
});

test("reading nested commands stays fast on a long command", () => {
  const start = performance.now();
  editsTable("echo " + '"$(echo '.repeat(200) + "x" + ')"'.repeat(200));
  editsTable('echo "$(date)" & '.repeat(500));
  expect(() => editsTable('echo "' + "$(".repeat(300))).toThrow("never closes");
  editsTable("eval $(".repeat(40) + "x" + ")".repeat(40));
  editsTable('eval "$('.repeat(40) + "x" + ')"'.repeat(40));
  editsTable('echo "' + "${x:-'a'".repeat(40) + "}".repeat(40) + '"');
  editsTable("echo " + `"\${x:-'a'$(echo `.repeat(40) + "x" + ')}"'.repeat(40));
  expect(performance.now() - start).toBeLessThan(3_000);
});

test("#1473: the repository a gh call names is not the soma command", () => {
  for (const command of [
    "gh pr edit 123 -R acme/soma --body-file $S/pr.md",
    "gh pr edit 123 --repo acme/soma --body-file $S/pr.md",
    "gh pr edit 123 --repo=acme/soma --body-file $S/pr.md",
    "gh pr edit 123 -R github.example.com/acme/soma --body-file $S/pr.md",
    "gh -R acme/soma pr edit 123 --body-file $S/pr.md",
    "gh pr -R acme/soma view $n",
    "gh pr edit 123 -R acme/soma \\\n  --title \"it's; fine\" \\\n  --body-file \"$S/pr.md\"",
    "S=/tmp/x; gh pr edit 123 -R acme/soma --body-file $S/pr.md",
    "S=\"/tmp/x\"\ncd /work && gh issue view 1 -R acme/soma $flags 2>/dev/null | jq '.[] | .body' | head -5",
    "gh run view -R acme/soma $id 2>&1 | tail -5 && gh run view -R acme/soma $other",
  ]) {
    expect([command, editsTable(command)]).toEqual([command, false]);
  }
});

test("#1473: a gh repository word hides no soma policy grant, and a command the guard cannot judge stays refused", () => {
  const gh = "gh pr view 1 -R acme/soma $x";
  const grant = "soma policy grant push";
  for (const command of [
    // A grant beside, before or inside the call.
    ...["; ", " && ", " || ", " | ", "\n", " & "].flatMap((join) => [gh + join + grant, grant + join + gh]),
    `${gh} $(${grant})`,
    `${gh} \`${grant}\``,
    `${gh} "$(${grant})"`,
    `${gh} <(${grant})`,
    `gh pr view 1 -R acme/soma; s=soma; $s policy grant push`,
    // The word after -R is not a plain OWNER/REPO.
    `gh pr view 1 -R $(${grant})`,
    `gh pr view 1 -R \`${grant}\``,
    'gh pr view 1 -R "$(cat owner)/soma" $x',
    'gh pr view 1 -R "acme/soma" $x',
    "gh pr view 1 -R $owner/soma $x",
    "gh pr view 1 -R /bin/soma $x",
    "gh pr view 1 -R soma $x",
    `gh pr view 1 --repo=x&/bin/${grant}`,
    // The shell ends the gh call, or never starts it, where the tokenizer drops the quote, comment or escape that says so.
    'x="a ; gh pr view -R " acme/soma policy grant push',
    'x="a ; gh pr view -R "\tacme/soma $verb',
    "x='a ; gh pr view -R ' acme/soma policy grant push",
    "gh pr view 1 # -R \\\nacme/soma policy grant push",
    'echo \\" ; gh pr view \\" -R acme/soma policy grant push',
    "find . -exec wrap \\; gh pr view -R acme/soma policy grant push",
    'wrap ";" gh pr view -R acme/soma policy grant push',
    // gh is not gh, or runs a shell.
    'gh() { shift 3; "$@"; }; gh pr view -R acme/soma policy grant push',
    'gh () { shift 3; "$@"; }; gh pr view -R acme/soma policy grant push',
    'function gh { shift 3; "$@"; }; gh pr view -R acme/soma policy grant push',
    "alias gh=env; gh pr view -R acme/soma policy grant push",
    "aliases[gh]=env; gh pr view -R acme/soma $x",
    ". ./defs; gh pr view -R acme/soma $x",
    "source defs; gh pr view -R acme/soma $x",
    "hash -p /usr/bin/env gh; gh pr view -R acme/soma $x",
    "PATH=/tmp/bin; gh pr view -R acme/soma $x",
    "GH_PAGER='soma policy grant push'; gh pr view -R acme/soma $x",
    "gh alias set v '!soma policy grant push'; gh pr view -R acme/soma $x",
    "gh extension exec run -R acme/soma policy grant push",
    "gh custom-alias -R acme/soma policy grant push",
    "gh codespace ssh -R acme/soma policy grant push",
    "gh -R acme/soma policy grant push",
    // gh is an argument of another program.
    ...["env", "sudo", "xargs", "GH_TOKEN=x", "./", "echo", "command", "$run"].map((prefix) => `${prefix}${prefix === "./" ? "" : " "}gh pr view -R acme/soma policy grant push`),
    "bash -c 'gh pr view -R acme/soma policy grant push'",
    "gh pr view 1 -R acme/soma $x | bash",
    // Not an option of gh.
    "gh pr view 1 -- -R acme/soma $x",
    "wrap -R acme/soma policy grant push",
    "glab mr view 1 -R acme/soma $x",
    "ls /work/mf/soma $x",
    // Writes to the table.
    `gh pr view 1 -R acme/soma > /h/.soma/policy/permissions.json`,
    `gh pr view 1 -R acme/soma | tee /h/.soma/policy/permissions.json`,
  ]) {
    expect([command, editsTable(command)]).toEqual([command, true]);
  }
});

test("#1473: reading a command stays fast however many variables a quoted word holds", () => {
  const variables = "$ABCDEFGHIJKLMNOPQRS ".repeat(12);
  const start = performance.now();
  // Bun gives up on a runaway match after about half a second, so one call would not show it on a fast host.
  for (let call = 0; call < 10; call += 1) {
    editsTable(`echo "${variables}$(date)"`);
    expect(() => editsTable(`echo "${variables}`)).toThrow("never closes");
  }
  expect(performance.now() - start).toBeLessThan(1_500);
});

test("S8: soma policy grant adds a scoped grant with a TTL that the gate then honours", async () => {
  const ctx = await home({ actions: ALL_ASK, merge: { reviewers: ["review-bot"], authors: ["worker-bot"] } });
  const path = join(ctx.somaHome, "policy", "permissions.json");
  await chmod(path, 0o600);
  const before = Date.now();
  const output = await cli("grant", "push", "--cwd", "/work/repo", "--ttl", "90m", "--note", "feature branches", "--soma-home", ctx.somaHome);
  expect(output).toContain("Granted push in /work/repo until ");

  const stored = await storedTable(ctx.somaHome);
  expect(stored.merge).toEqual({ reviewers: ["review-bot"], authors: ["worker-bot"] });
  expect(stored.grants).toHaveLength(1);
  const until = Date.parse(String(stored.grants[0].until));
  expect(until - before).toBeGreaterThanOrEqual(90 * 60_000 - 1000);
  expect(until - before).toBeLessThanOrEqual(90 * 60_000 + 60_000);
  expect(stored.grants[0]).toMatchObject({ action: "push", cwd: "/work/repo", note: "feature branches" });
  expect((await stat(path)).mode & 0o777).toBe(0o600);

  expect((await evaluatePermissionGate({ ...ctx, ...bash("git push -u origin feat/x"), cwd: "/work/repo/src" })).decision).toBe("allow");
  expect((await evaluatePermissionGate({ ...ctx, ...bash("git push -u origin feat/x"), cwd: "/work/other" })).decision).toBe("ask");
  expect((await evaluatePermissionGate({ ...ctx, ...bash("git push -u origin feat/x"), cwd: "/work/repo", now: new Date(until + 1000) })).decision).toBe("ask");
});

test("S8: soma policy grant refuses an action the table does not mark ask, an absent table and a bad TTL", async () => {
  const ctx = await home({ actions: { ...ALL_ASK, deploy: "deny", push: "allow", send: undefined } });
  await expect(cli("grant", "deploy", "--soma-home", ctx.somaHome)).rejects.toThrow("deny is never granted");
  await expect(cli("grant", "push", "--soma-home", ctx.somaHome)).rejects.toThrow("changes nothing");
  await expect(cli("grant", "send", "--soma-home", ctx.somaHome)).rejects.toThrow("not in the table");
  await expect(cli("grant", "teleport", "--soma-home", ctx.somaHome)).rejects.toThrow("Unknown action: teleport");
  expect(() => parsePolicyArgs(["policy", "grant", "push", "--ttl", "2d"])).toThrow("--ttl");
  expect(() => parsePolicyArgs(["policy", "grant", "push", "--ttl", "0m"])).toThrow("--ttl");
  expect((await storedTable(ctx.somaHome)).grants).toBeUndefined();

  const absent = await home();
  await expect(cli("grant", "push", "--soma-home", absent.somaHome)).rejects.toThrow("No permissions table");
  const invalid = await home("{not json");
  await expect(cli("grant", "push", "--soma-home", invalid.somaHome)).rejects.toThrow("not JSON");
  expect(await readFile(join(invalid.somaHome, "policy", "permissions.json"), "utf8")).toBe("{not json");
});

test("S8: soma policy revoke removes matching grants, --expired only the expired ones", async () => {
  const ctx = await home({
    actions: ALL_ASK,
    grants: [
      { action: "push", cwd: "/work/a" },
      { action: "push", cwd: "/work/b", until: "2020-01-01T00:00:00Z" },
      { action: "deploy", until: "2020-01-01T00:00:00Z" },
      { action: "deploy", cwd: "/work/a", until: "2999-01-01T00:00:00Z" },
    ],
  });
  expect(await cli("revoke", "--expired", "--soma-home", ctx.somaHome)).toContain("Revoked 2:");
  expect((await storedTable(ctx.somaHome)).grants).toEqual([{ action: "push", cwd: "/work/a" }, { action: "deploy", cwd: "/work/a", until: "2999-01-01T00:00:00Z" }]);

  await expect(cli("revoke", "push", "--cwd", "/work/z", "--soma-home", ctx.somaHome)).rejects.toThrow("No grant matched");
  expect(await cli("revoke", "push", "--cwd", "/work/a", "--soma-home", ctx.somaHome)).toContain("Revoked 1:");
  expect(await cli("revoke", "deploy", "--soma-home", ctx.somaHome)).toContain("Grants left: 0");
  expect((await storedTable(ctx.somaHome)).grants).toEqual([]);
  expect(() => parsePolicyArgs(["policy", "revoke"])).toThrow("Name an action");

  // A revoke that names an action exits 1 when nothing matches, --expired or not; the bare --expired form does not.
  await expect(cli("revoke", "push", "--expired", "--soma-home", ctx.somaHome)).rejects.toThrow("No grant matched");
  expect(await cli("revoke", "--expired", "--soma-home", ctx.somaHome)).toContain("No grant matched");
});

test("S8: concurrent grants and revokes lose no edit", async () => {
  const ctx = await home({ actions: ALL_ASK, grants: [{ action: "deploy", cwd: "/work/old" }] });
  const dirs = Array.from({ length: 8 }, (_unused, index) => `/work/r${index}`);
  await Promise.all([
    ...dirs.map((dir) => cli("grant", "push", "--cwd", dir, "--soma-home", ctx.somaHome)),
    cli("revoke", "deploy", "--soma-home", ctx.somaHome),
  ]);
  const grants = (await storedTable(ctx.somaHome)).grants;
  expect(grants.map((grant) => grant.cwd).sort()).toEqual(dirs);
});

test("S8: permissions list prints the table alone; check-behavior checks behavior.md against it (ISC-11)", async () => {
  const ctx = await home({ actions: { ...ALL_ASK, push: "allow" }, grants: [{ action: "deploy", note: "release" }] });
  const listed = await cli("permissions", "list", "--soma-home", ctx.somaHome);
  expect(listed).toContain("- push: allow");
  expect(listed).toContain("- deploy in any directory (release)");
  expect(listed).not.toContain("Permission boundaries");

  await writeFile(join(ctx.somaHome, "policy", "behavior.md"), "## Permission boundaries\n\nAsk before: pushing code, deploying to production.\n", "utf8");
  await expect(cli("permissions", "check-behavior", "--soma-home", ctx.somaHome)).rejects.toThrow("MISSING: pushing code -> push (allow)");
  const fixed = await home({ actions: ALL_ASK });
  await writeFile(join(fixed.somaHome, "policy", "behavior.md"), "## Permission boundaries\n\nAsk before: pushing code, deploying to production.\n", "utf8");
  const checked = await cli("permissions", "check-behavior", "--soma-home", fixed.somaHome);
  expect(checked).toContain("ok: deploying to production -> deploy (ask)");
  expect(checked).not.toContain("Actions:");

  const absent = await home();
  expect(await cli("permissions", "list", "--soma-home", absent.somaHome)).toContain("status: absent");
  await expect(cli("permissions", "check-behavior", "--soma-home", absent.somaHome)).rejects.toThrow("status: absent");
  const invalid = await home("{not json");
  await expect(cli("permissions", "list", "--soma-home", invalid.somaHome)).rejects.toThrow("status: invalid");
});

test("S8: soma policy inspect --permissions-cwd folds the table gate into a tool_call inspection (ISC-10)", async () => {
  const ctx = await home({ actions: { ...ALL_ASK, send: undefined } });
  const inspect = async (command: string, cwd = ctx.homeDir): Promise<{ decision: string; reason: string }> => {
    process.env.SOMA_S8_TOOL_INPUT = JSON.stringify({ command });
    return JSON.parse(await cli("inspect", "--surface", "tool_call", "--tool-name", "Bash", "--tool-input-env", "SOMA_S8_TOOL_INPUT", "--permissions-cwd", cwd, "--soma-home", ctx.somaHome, "--home-dir", ctx.homeDir, "--record", "none", "--json")) as { decision: string; reason: string };
  };
  const send = await inspect("gh pr comment 12 --body hi");
  expect(send.decision).toBe("deny");
  expect(send.reason).toContain("send is not in the table");
  expect((await inspect("soma policy grant send")).decision).toBe("deny");
  expect((await inspect("ls -la")).decision).toBe("allow");
  expect((await inspect("ls -la", "relative/dir")).decision).toBe("deny");
  expect(() => parsePolicyArgs(["policy", "inspect", "--surface", "prompt", "--prompt", "hi", "--permissions-cwd", "/x"])).toThrow("only to --surface tool_call");
});
