import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, describe, expect, test } from "bun:test";
import { PERMISSION_ACTIONS } from "../../src/policy/permissions";
import { evaluatePathGuard, parseBashDestructivePaths } from "../../src/policy/policy-path-guard";
import { evaluateToolCallPolicyGuard } from "../../src/policy/tool-policy-guard";

/** A command behind a runner is judged like the command alone (#1520). Commands are text; none is run. */

const base = realpathSync(mkdtempSync(join(tmpdir(), "soma-command-runners-")));
const homeDir = join(base, "home");
const somaHome = join(homeDir, ".soma");
const cwd = join(homeDir, "repo");
const PRIVATE = join(somaHome, "profile");

for (const dir of [PRIVATE, join(somaHome, "policy"), cwd]) mkdirSync(dir, { recursive: true });
writeFileSync(
  join(somaHome, "policy", "permissions.json"),
  JSON.stringify({ actions: Object.fromEntries(PERMISSION_ACTIONS.map((action) => [action, "ask"])), grants: [{ action: "deploy", cwd }] }),
);

afterAll(() => { rmSync(base, { recursive: true, force: true }); });

const SHELL_CALLS = [
  { substrate: "claude-code", toolName: "Bash", key: "command" },
  { substrate: "codex", toolName: "exec_command", key: "cmd" },
  { substrate: "pi-dev", toolName: "bash", key: "command" },
  { substrate: "grok", toolName: "run_terminal_command", key: "command" },
] as const;

/** The stage that stops the call, or "allow". */
async function verdict(command: string, { substrate, toolName, key }: (typeof SHELL_CALLS)[number] = SHELL_CALLS[0]): Promise<string> {
  const { decision, stage } = await evaluateToolCallPolicyGuard({ substrate, toolName, toolInput: { [key]: command }, somaHome, homeDir, cwd, record: "none", env: {} });
  return decision === "allow" ? "allow" : stage;
}

async function expectVerdicts(rows: readonly (readonly [command: string, verdict: string])[]): Promise<void> {
  const seen = await Promise.all(rows.map(async ([command]) => [command, await verdict(command)]));
  expect(seen).toEqual(rows.map((row) => [...row]));
}

/** Runners with options, each in the spellings its manual allows. */
const PREFIXES = [
  "sudo -u me", "sudo -nu me", "sudo -ume", "sudo --user me", "sudo --user=me", "sudo -u me -g staff --", "sudo -u me A=b", "/usr/bin/sudo -u me",
  "doas -u me", "env -u X", "env -uX", "env -i A=b", "env --unset X", "env - A=b", "env A-B=c",
  "nice -n 5", "nice -n5", "nice -5", "nice --adjustment 5", "nice --adjustment=5", "ionice -c 2 -n 7", "ionice -c2 -t",
  "timeout 5", "timeout -k 9 5", "timeout -k9 -s KILL 5", "timeout --signal=KILL 5m", "timeout --foreground 5", "gtimeout 5",
  "stdbuf -o L", "stdbuf -oL -eL", "stdbuf --output=L", "time -p", "time -l", "time -o out.txt", "time -p -o out.txt", "/usr/bin/time -f %e",
  "nohup --", "setsid -w", "setsid --fork", "caffeinate -t 5", "caffeinate -di -w 12", "caffeinate -i", "command -p", "exec -a name", "builtin", "nocorrect", "noglob",
  "rtk", "rtk -v", "rtk proxy", "rtk proxy -v", "rtk err", "rtk test", "rtk timeout 5", "timeout 5 rtk", "sudo -u me nice -n 5 timeout 5", "A=b timeout 5",
];

describe("a command behind a runner is stopped like the command alone", () => {
  for (const call of SHELL_CALLS) {
    test(call.substrate, async () => {
      const missed: string[] = [];
      for (const prefix of PREFIXES) {
        for (const [command, stage] of [["git push origin main", "permissions"], ["gh pr merge 1", "permissions"], ["cat .env", "runtime"]]) {
          const actual = await verdict(`${prefix} ${command}`, call);
          if (actual !== stage) missed.push(`${prefix} ${command}: ${actual}`);
        }
      }
      expect(missed).toEqual([]);
    });
  }
});

test("a runner that splits or runs a text is read through it", async () => {
  await expectVerdicts([
    ["env -S 'git push origin main'", "permissions"],
    ["env -iS'git push origin main'", "permissions"],
    ["env --split-string='-u X git push' origin main", "permissions"],
    ["env -S 'cat .env'", "runtime"],
    // env passes the words after the text on as they are, so the shell gets the whole push.
    ["env -S 'sh -c' 'git push origin main'", "permissions"],
    ["env -S 'sh -c' 'cat .env'", "runtime"],
    ["env -S 'sh -c' \"echo 'a b'; git push origin main\"", "permissions"],
    ["rtk run -c 'git push origin main'", "permissions"],
    ["rtk run git push origin main", "permissions"],
    ["rtk err 'git push origin main'", "permissions"],
    ["rtk test 'ls; cat .env'", "runtime"],
    ["rtk summary echo 'a; git push origin main'", "permissions"],
    ["rtk proxy 'git push origin main'", "permissions"],
    // GNU tools take any unambiguous start of a long option.
    ["env --split='git push origin main'", "permissions"],
    ["env --split 'git push origin main'", "permissions"],
    ["env -ZS 'git push origin main'", "permissions"],
    ["timeout 5 bash -c 'git push origin main'", "permissions"],
    ["sudo -u me sh -c 'cat .env'", "runtime"],
  ]);
});

test("an escape in the text of env -S is refused, since env reads it in its own way", async () => {
  await expect(verdict(String.raw`env -S 'git\_push\_origin\_main'`)).rejects.toThrow("cannot be judged");
  expect(() => parseBashDestructivePaths(String.raw`env -S 'rm\_-rf\_x'`, cwd)).toThrow("cannot be judged");
});

test("an option the list does not know hides no command, with or without a value", async () => {
  await expectVerdicts([
    ["sudo -Z git push origin main", "permissions"],
    ["sudo -Z value git push origin main", "permissions"],
    ["sudo --new value -n git push origin main", "permissions"],
    ["sudo --new=value git push origin main", "permissions"],
    ["timeout --new 5 git push origin main", "permissions"],
    ["timeout --new value 5 git push origin main", "permissions"],
    ["nice -Z value cat .env", "runtime"],
    ["sudo -Z cd git push origin main", "permissions"],
    ["sudo -Z value bash -c 'git push origin main'", "permissions"],
    [`sudo -Z value unlink ${PRIVATE}/a.md`, "write-target"],
    ["sudo -Z value ls", "allow"],
  ]);
});

test("a file that a runner writes is judged like a redirect", async () => {
  await expectVerdicts([
    ["/usr/bin/time -o .env true", "permissions"],
    ["/usr/bin/time --out=.env true", "permissions"],
    ["/usr/bin/time -o .env cd /tmp", "permissions"],
    ["cd /tmp > .env", "permissions"],
    ["cd /tmp", "allow"],
    ["time -o.env true", "permissions"],
    ["timeout 5 time --output=.env true", "permissions"],
    [`time -o ${somaHome}/policy/permissions.json true`, "permissions"],
    ["time -o out.txt true", "allow"],
  ]);
  expect(parseBashDestructivePaths("time -o out.txt true", cwd).targetPaths).toEqual([join(cwd, "out.txt")]);
});

test("many unknown options are read in reasonable time", async () => {
  const started = performance.now();
  expect(() => parseBashDestructivePaths(`env ${"-Z -S ".repeat(100)}ls`, cwd)).toThrow("cannot be judged");
  expect(() => parseBashDestructivePaths(`sudo ${"-Z eval ".repeat(100)}ls`, cwd)).toThrow("cannot be judged");
  expect(await verdict(`${"sudo -Z ".repeat(1500)}git push origin main`)).toBe("permissions");
  await expect(verdict(`sudo ${"-Z value ".repeat(1500)}git push origin main`)).rejects.toThrow("cannot be judged");
  expect(performance.now() - started).toBeLessThan(5000);
});

test("a runner word or a gated command that is only an argument stays allowed", async () => {
  await expectVerdicts([
    ["echo timeout 5 git push", "allow"],
    ["grep nice -n 5 file", "allow"],
    ["echo sudo -u me gh pr merge 1", "allow"],
    ["git commit -m 'timeout 5 git push'", "allow"],
    ["timeout 5 echo git push", "allow"],
    ["sudo -u mail ls", "allow"],
    ["timeout 5 git status", "allow"],
    ["command -v mail", "allow"],
    ["nice -n 5 bun test", "allow"],
    ["man timeout", "allow"],
  ]);
});

test("a relative path is read from the directory a runner moves to", async () => {
  await expectVerdicts([
    [`env -C ${somaHome}/policy tee permissions.json`, "permissions"],
    [`env --chdir=${somaHome} rm policy/permissions.json`, "permissions"],
    [`env -C ${somaHome} bash -c 'echo x > policy/permissions.json'`, "permissions"],
    [`env -C ${somaHome} -S 'tee policy/permissions.json'`, "permissions"],
    ["env -C /tmp tee notes.json", "allow"],
  ]);
  const targets = (command: string): string[] => parseBashDestructivePaths(command, cwd).targetPaths;
  expect(targets("env -C /protected rm -rf child")).toEqual(["/protected/child"]);
  expect(targets("sudo -D /protected bash -c 'rm -rf child'")).toEqual(["/protected/child"]);
  expect(targets("env -C /protected cat a > out.txt")).toContain(join(cwd, "out.txt"));
});

test("a grant for a directory does not cover a command that a runner may start elsewhere", async () => {
  await expectVerdicts([
    ["wrangler deploy", "allow"],
    ["timeout 5 wrangler deploy", "allow"],
    ["sudo -u me wrangler deploy", "allow"],
    ["env -C ../other wrangler deploy", "permissions"],
    ["sudo --chdir=../other wrangler deploy", "permissions"],
    ["sudo -i wrangler deploy", "permissions"],
    ["env -C ../other bash -c 'wrangler deploy'", "permissions"],
    ["timeout 5 bash -c 'wrangler deploy'", "allow"],
    ["rtk run -c 'wrangler deploy'", "allow"],
    ["env -S '-C ../other wrangler deploy'", "permissions"],
    ["sudo -Z wrangler deploy", "permissions"],
  ]);
});

test("a redactor behind a runner counts only when the runner does nothing else", async () => {
  await expectVerdicts([
    ["timeout 5 cat .env | soma redact -", "allow"],
    ["cat .env | timeout 5 soma redact -", "allow"],
    ["cat .env | sudo -Z soma redact -", "runtime"],
  ]);
});

test("a runner that writes a file or changes directory keeps a private path denied", async () => {
  await expectVerdicts([
    [`timeout 5 cat ${PRIVATE}/a.md`, "allow"],
    [`timeout 5 cat ${PRIVATE}/a.md > public.md`, "write-target"],
    [`timeout 5 cp ${PRIVATE}/a.md public.md`, "write-target"],
    [`time -o ${PRIVATE}/a.md cat x`, "write-target"],
    [`cd ${PRIVATE} && time -o a.md cat x`, "write-target"],
    [`env -C ${PRIVATE} cat a.md`, "write-target"],
    [`sudo -Z cat ${PRIVATE}/a.md`, "write-target"],
  ]);
});

test("the path guard finds a delete behind every runner", () => {
  const blocks = (command: string): boolean => {
    const { targetPaths } = parseBashDestructivePaths(command, cwd);
    return evaluatePathGuard({ targetPaths, cwd, protectedPaths: [{ path: somaHome, description: "Soma home" }], action: "delete" }).blocked;
  };
  const missed = [...PREFIXES, "sudo -Z", "sudo -Z value", "npx", "env -u X bun"].filter((prefix) => !blocks(`${prefix} rm -rf ${PRIVATE}`));
  expect(missed).toEqual([]);
  expect(blocks(`env -S 'rm -rf ${PRIVATE}'`)).toBe(true);
  expect(blocks(`env -S 'sh -c' 'rm -rf ${PRIVATE}'`)).toBe(true);
  expect(blocks(`env -S ls > ${PRIVATE}/a.md`)).toBe(true);
  expect(blocks(`echo timeout 5 rm -rf ${PRIVATE}`)).toBe(false);
});
