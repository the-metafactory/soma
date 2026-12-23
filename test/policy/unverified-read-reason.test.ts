import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { mkdir, mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { evaluateToolCallPolicyGuard } from "../../src/policy/tool-policy-guard";

let homeDir: string;
let somaHome: string;
let cwd: string;

beforeAll(async () => {
  homeDir = await mkdtemp(join(tmpdir(), "soma-unverified-read-"));
  somaHome = join(homeDir, ".soma");
  cwd = join(homeDir, "public");
  await mkdir(somaHome);
  await mkdir(cwd);
});

afterAll(async () => {
  await rm(homeDir, { recursive: true, force: true });
});

const UNVERIFIED_REASON = "Could not verify this command, which refers to the private Soma home. If it only reads, run the read on its own, without variables, loops or command substitution.";

const DIALECTS = [
  { substrate: "claude-code", toolName: "Bash", commandKey: "command" },
  { substrate: "codex", toolName: "exec_command", commandKey: "cmd" },
  { substrate: "grok", toolName: "Shell", commandKey: "command" },
  { substrate: "pi-dev", toolName: "bash", commandKey: "command" },
] as const;

for (const { substrate, toolName, commandKey } of DIALECTS) {
  describe(`${substrate}: unverified private-home read`, () => {
    const guard = (command: string) => evaluateToolCallPolicyGuard({
      substrate, toolName, toolInput: { [commandKey]: command },
      homeDir, somaHome, cwd, record: "none", env: {},
    });

    test("a loop ends reader trust and the denial explains how to run the read", async () => {
      const result = await guard('find ~/.soma -maxdepth 5 -name "x.yaml"; for n in 1 2; do echo $n; done');
      expect(result).toEqual({ decision: "deny", stage: "write-target", reason: UNVERIFIED_REASON });
    });

    test("literal reads stay allowed and command substitution stays denied", async () => {
      for (const command of [
        'find ~/.soma -maxdepth 5 -name "x.yaml"',
        'grep -rl word ~/.soma/policy',
      ]) {
        expect((await guard(command)).decision, command).toBe("allow");
      }
      expect(await guard('F=$(grep -rl word ~/.soma/policy)')).toEqual({
        decision: "deny", stage: "write-target", reason: UNVERIFIED_REASON,
      });
    });

    test("guessed arguments and directories also explain verification failure", async () => {
      const directory = join(somaHome, "memory");
      for (const command of [
        `inspect $word ${directory}`,
        `cd ${directory}; find . -name x; for n in 1 2; do echo $n; done`,
      ]) {
        expect(await guard(command), command).toEqual({
          decision: "deny", stage: "write-target", reason: UNVERIFIED_REASON,
        });
      }
    });

    test("named transfers keep their destination reason", async () => {
      const source = join(somaHome, "memory", "x.json");
      for (const command of [
        `cp ${source} ./x.json`,
        `mv ${source} ./x.json`,
        `cat ${source} | tee ./x.json`,
        `cat ${source} > ./x.json`,
      ]) {
        expect(await guard(command), command).toEqual({
          decision: "deny", stage: "write-target",
          reason: "Private Soma context cannot be written to public destination ~/public/x.json.",
        });
      }
      // This source is recovered only by the backstop, which assumes cwd as
      // the target. Keep its existing transfer reason and decision as well.
      expect(await guard('cp ~/.soma/policy/x.json ./x.json')).toEqual({
        decision: "deny", stage: "write-target",
        reason: "Private Soma context cannot be written to public destination ~/public.",
      });
    });

    test("a named denial wins over an earlier assumed destination", async () => {
      // Both targets come from the backstop, in command order.
      const assumed = 'F=$(grep -rl word ~/.soma/policy)';
      const named = 'Copy-Item ~/.soma/policy/x.json ./x.json';
      expect((await guard(assumed)).reason).toBe(UNVERIFIED_REASON);
      for (const command of [`${assumed}; ${named}`, `${named}; ${assumed}`]) {
        expect(await guard(command)).toEqual({
          decision: "deny", stage: "write-target",
          reason: "Private Soma context cannot be written to public destination ~/public.",
        });
      }
      const source = join(somaHome, "memory", "x.json");
      // Exercise the same precedence when both targets come from the dialect pass.
      expect((await guard(`inspect $word ${source}`)).reason).toBe(UNVERIFIED_REASON);
      expect(await guard(`inspect $word ${source}; Copy-Item ${source} ./x.json`)).toEqual({
        decision: "deny", stage: "write-target",
        reason: "Private Soma context cannot be written to public destination ~/public/x.json.",
      });
    });
  });
}
