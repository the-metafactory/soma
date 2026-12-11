/**
 * Node #1208 live probe, scripted: the installed Claude Code policy guard hook
 * denies `git push` when the principal's permissions table holds no grant, and
 * lets it through under one. Node #1287: with a table and a merge grant, it
 * still denies a raw `gh pr merge` and names `soma ship merge`.
 */
import { spawnSync } from "node:child_process";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, test } from "bun:test";
import { installSomaForClaudeCode } from "../fixtures/shared-runtime";

const GUARD_REL = ".claude/hooks/soma/soma-policy-guard.mjs";
const GUARD_CONFIG_REL = ".claude/hooks/soma/soma-policy-guard.config.json";

function runGuard(homeDir: string, command: string, cwd: string): { decision: string; reason: string } {
  const result = spawnSync(process.execPath, [join(homeDir, GUARD_REL)], {
    input: JSON.stringify({ hook_event_name: "PreToolUse", tool_name: "Bash", tool_input: { command }, cwd }),
    encoding: "utf8",
  });
  const parsed = JSON.parse(result.stdout) as { continue?: boolean; hookSpecificOutput?: { permissionDecision?: string; permissionDecisionReason?: string } };
  return {
    decision: parsed.continue === true ? "allow" : (parsed.hookSpecificOutput?.permissionDecision ?? "unknown"),
    reason: parsed.hookSpecificOutput?.permissionDecisionReason ?? "",
  };
}

test("node #1208: the installed hook denies git push without a grant and allows it with one", async () => {
  const homeDir = await mkdtemp(join(tmpdir(), "soma-1208-"));
  try {
    await installSomaForClaudeCode({ homeDir, policyGuard: true });
    const { somaHome } = JSON.parse(await readFile(join(homeDir, GUARD_CONFIG_REL), "utf8")) as { somaHome: string };
    const repo = join(homeDir, "repo");
    await mkdir(join(somaHome, "policy"), { recursive: true });
    const tablePath = join(somaHome, "policy", "permissions.json");

    await writeFile(tablePath, JSON.stringify({ actions: { push: "ask" } }), "utf8");
    const denied = runGuard(homeDir, "git push origin feat/x", repo);
    expect(denied.decision).toBe("deny");
    expect(denied.reason).toContain("push needs a grant");

    await writeFile(tablePath, JSON.stringify({ actions: { push: "ask" }, grants: [{ action: "push", cwd: repo }] }), "utf8");
    expect(runGuard(homeDir, "git push origin feat/x", repo).decision).toBe("allow");

    await writeFile(tablePath, JSON.stringify({ actions: { merge: "ask" }, grants: [{ action: "merge", cwd: repo }] }), "utf8");
    const merge = runGuard(homeDir, "gh pr merge 12 --squash", repo);
    expect(merge.decision).toBe("deny");
    expect(merge.reason).toContain("soma ship merge");
  } finally {
    await rm(homeDir, { recursive: true, force: true });
  }
}, 120000);
