/**
 * Slice S8 (ISC-10): the permissions table is enforced the same way on every
 * substrate's tool-call path. Claude Code and Codex run it inside `soma policy
 * guard`; Grok runs it through the installed hook's `soma policy inspect
 * --permissions-cwd`; Pi.dev runs it in the projected extension. Each path must
 * deny an outbound send the table omits, deny an in-session `soma policy
 * grant`, and let an ordinary command through.
 */
import { spawnSync } from "node:child_process";
import { realpathSync } from "node:fs";
import { chmod, mkdir, mkdtemp, readdir, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, beforeAll, expect, test } from "bun:test";
import { evaluateToolCallPolicyGuard } from "../../src/policy/tool-policy-guard";
import { installSomaForCodex, installSomaForGrok, installSomaForPiDev } from "../fixtures/shared-runtime";

const REPO_ROOT = join(import.meta.dir, "..", "..");
const TABLE_WITHOUT_SEND = {
  actions: { push: "ask", "push-trunk": "ask", merge: "ask", deploy: "ask", delete: "ask", spend: "ask", "env-edit": "ask", "principal-content": "ask", irreversible: "ask" },
};
const CASES = [
  { command: "gh pr comment 12 --body hi", decision: "deny", reason: "send is not in the table" },
  { command: "soma policy grant send --ttl 1h", decision: "deny", reason: "soma policy grant" },
  { command: "ls -la", decision: "allow", reason: "" },
] as const;

const SUBSTRATES = ["claude-code", "codex", "grok", "pi-dev"] as const;
type Substrate = (typeof SUBSTRATES)[number];
interface Verdict {
  decision: "allow" | "deny";
  reason: string;
}

let root = "";
let homeDir = "";
let somaHome = "";
let workDir = "";
let piToolCall: (event: unknown, ctx: unknown) => Promise<{ block?: boolean; reason?: string } | undefined>;

async function unseal(path: string): Promise<void> {
  await chmod(path, 0o755);
  for (const entry of await readdir(path, { withFileTypes: true })) {
    if (entry.isSymbolicLink()) continue;
    const child = join(path, entry.name);
    if (entry.isDirectory()) await unseal(child);
    else if (entry.isFile()) await chmod(child, 0o644);
  }
}

beforeAll(async () => {
  root = realpathSync.native(await mkdtemp(join(tmpdir(), "soma-permissions-parity-")));
  homeDir = join(root, "home");
  somaHome = join(homeDir, ".soma");
  workDir = join(homeDir, "work", "app");
  await mkdir(workDir, { recursive: true });
  await installSomaForCodex({ homeDir });
  await installSomaForGrok({ homeDir });
  const pi = await installSomaForPiDev({ homeDir });
  await mkdir(join(somaHome, "policy"), { recursive: true });
  const table = { ...TABLE_WITHOUT_SEND, grants: [{ action: "push", cwd: workDir, note: "parity" }] };
  await writeFile(join(somaHome, "policy", "permissions.json"), JSON.stringify(table), "utf8");

  const extension = pi.substrateHome.files.find((file) => file.endsWith("soma-path-guard.ts"));
  if (extension === undefined) throw new Error("the pi-dev install projected no soma-path-guard.ts");
  const handlers: Record<string, typeof piToolCall> = {};
  const register = ((await import(extension)) as { default: (pi: unknown) => void }).default;
  register({ on: (event: string, handler: typeof piToolCall) => (handlers[event] = handler) });
  piToolCall = handlers.tool_call;
}, 240_000);

afterAll(async () => {
  if (root === "") return;
  await unseal(root);
  await rm(root, { recursive: true, force: true });
});

function runHook(substrate: "codex" | "grok", command: string, cwd: string, processCwd = REPO_ROOT): Verdict {
  const input =
    substrate === "codex"
      ? { hook_event_name: "PreToolUse", tool_name: "Bash", tool_input: { command }, cwd }
      : { hookEventName: "pre_tool_use", sessionId: "s8-parity", toolName: "Shell", toolInput: { command }, cwd };
  const result = spawnSync("node", [join(homeDir, `.${substrate}`, "hooks", "soma-lifecycle.mjs"), "pre-tool-use"], {
    cwd: processCwd,
    env: { ...process.env, HOME: homeDir, USERPROFILE: homeDir },
    input: JSON.stringify(input),
    encoding: "utf8",
  });
  const output = JSON.parse(result.stdout) as { decision?: string; reason?: string; hookSpecificOutput?: { permissionDecision?: string; permissionDecisionReason?: string } };
  if (substrate === "codex") {
    const denied = output.hookSpecificOutput?.permissionDecision === "deny";
    return { decision: denied ? "deny" : "allow", reason: output.hookSpecificOutput?.permissionDecisionReason ?? "" };
  }
  return { decision: output.decision === "deny" ? "deny" : "allow", reason: output.reason ?? "" };
}

async function verdict(substrate: Substrate, command: string, cwd = workDir): Promise<Verdict> {
  if (substrate === "claude-code") {
    const result = await evaluateToolCallPolicyGuard({ substrate, somaHome, homeDir, toolName: "Bash", toolInput: { command }, cwd, record: "none" });
    return { decision: result.decision === "deny" || result.decision === "ask" ? "deny" : "allow", reason: result.decision === "allow" ? "" : result.reason };
  }
  if (substrate === "pi-dev") {
    const result = await piToolCall({ toolName: "bash", input: { command } }, { cwd });
    return { decision: result?.block === true ? "deny" : "allow", reason: result?.reason ?? "" };
  }
  return runHook(substrate, command, cwd);
}

for (const substrate of SUBSTRATES) {
  test(`S8 parity: ${substrate} enforces the permissions table like Claude Code`, async () => {
    for (const { command, decision, reason } of CASES) {
      const result = await verdict(substrate, command);
      expect([command, result.decision]).toEqual([command, decision]);
      expect(result.reason).toContain(reason);
    }
  }, 120_000);

  test(`S8 parity: ${substrate} honors a grant only inside its directory`, async () => {
    const inside = await verdict(substrate, "git push origin feature-x");
    const outside = await verdict(substrate, "git push origin feature-x", homeDir);
    expect([inside.decision, outside.decision]).toEqual(["allow", "deny"]);
    expect(outside.reason).toContain("push");
  }, 120_000);
}

for (const substrate of ["codex", "grok"] as const) {
  test(`S8 parity: ${substrate} denies a relative cwd even when the hook runs inside a grant`, () => {
    const result = runHook(substrate, "git push origin feature-x", "work/app", workDir);
    expect(result.decision).toBe("deny");
    expect(result.reason).toContain("absolute working directory");
  }, 120_000);
}

test("S8 parity: pi-dev lets the path guard's denial win over a held permissions ask", async () => {
  const tableOnly = await verdict("pi-dev", `rm -rf ${join(workDir, "build")}`);
  expect(tableOnly.decision).toBe("deny");
  expect(tableOnly.reason).toContain("Soma permissions table: delete needs a grant");
  expect(tableOnly.reason).not.toContain("Soma path guard");
  const result = await verdict("pi-dev", `rm -rf ${join(somaHome, "profile")}`);
  expect(result.decision).toBe("deny");
  expect(result.reason).toContain("Soma path guard");
}, 120_000);
