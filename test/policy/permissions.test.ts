/**
 * The permissions table gate (node #1208): one principal-authored table decides
 * push, merge, deploy, delete, send and .env edits, and the policy guard denies
 * a matching tool call the table does not allow.
 */
import { chmod, mkdir, mkdtemp, writeFile } from "node:fs/promises";
import { homedir, tmpdir } from "node:os";
import { join } from "node:path";
import { expect, test } from "bun:test";
import { parseBehaviorPolicy } from "../../src/policy/behavior-policy";
import { classifyPermissionActions, evaluatePermissionGate, parsePermissionsTable, permissionBoundaryCoverage, type PermissionsTable } from "../../src/policy/permissions";
import { evaluateToolCallPolicyGuard } from "../../src/policy/tool-policy-guard";
import { parsePolicyArgs, runPolicyCli } from "../../src/cli/policy";

const ALL_ASK = {
  push: "ask", merge: "ask", deploy: "ask", delete: "ask", send: "ask", spend: "ask",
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
  expect((await evaluatePermissionGate({ ...ctx, ...bash("cd sub && git push"), cwd: "/work/granted" })).decision).toBe("allow");
  for (const elsewhere of ["git --git-dir=/other/.git push", "git --work-tree /other push", "GIT_DIR=/other/.git git push", "cd $OTHER && git push", "git -C `pwd`/../x push",
    "pushd /work/granted && popd && git push", "cd - && git push", "pushd +1 && git push", "cd ~bob && git push",
    "export GIT_DIR=/other/.git && git push", "GIT_WORK_TREE=/other; git push", "declare -x GIT_DIR=/other/.git; git push",
    "typeset -x GIT_WORK_TREE=/other && git push"]) {
    expect((await evaluatePermissionGate({ ...ctx, ...bash(elsewhere), cwd: "/work/granted" })).decision).toBe("ask");
  }
  const anywhere = await home({ actions: ALL_ASK, grants: [{ action: "push" }] });
  expect((await evaluatePermissionGate({ ...anywhere, ...bash("cd $OTHER && git push"), cwd: "/work" })).decision).toBe("allow");
  const root = await home({ actions: ALL_ASK, grants: [{ action: "push", cwd: "/" }] });
  expect((await evaluatePermissionGate({ ...root, ...bash("git push"), cwd: "/work/any" })).decision).toBe("allow");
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
  expect(actions("git -C ../x push origin main")).toEqual(["push"]);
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
  expect(actions("bash <<'EOF'\ngit push origin main\nEOF")).toEqual(["push"]);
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

test("the composite guard reports a permissions denial as its own stage", async () => {
  const ctx = await home({ actions: ALL_ASK });
  const result = await evaluateToolCallPolicyGuard({ substrate: "claude-code", ...ctx, ...bash("git push origin main"), cwd: "/work/repo", record: "none" });
  expect(result.decision).toBe("ask");
  expect(result.stage).toBe("permissions");
});
