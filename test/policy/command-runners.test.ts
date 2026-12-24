import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, describe, expect, test } from "bun:test";
import { PERMISSION_ACTIONS } from "../../src/policy/permissions";
import { evaluateToolCallPolicyGuard } from "../../src/policy/tool-policy-guard";

/** A command behind a runner is judged like the command alone, or refused (#1520). Commands are text; none is run. */

const base = realpathSync(mkdtempSync(join(tmpdir(), "soma-command-runners-")));
const homeDir = join(base, "home");
const somaHome = join(homeDir, ".soma");
const cwd = join(homeDir, "repo");

for (const dir of [join(somaHome, "policy"), join(base, "no-table"), cwd]) mkdirSync(dir, { recursive: true });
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

/** The stage that stops the call, with the decision of the permissions gate, "refused" for an option the list does not have, or "allow". */
async function verdict(command: string, { substrate, toolName, key }: (typeof SHELL_CALLS)[number] = SHELL_CALLS[0], home = somaHome): Promise<string> {
  const { decision, stage, reason } = await evaluateToolCallPolicyGuard({ substrate, toolName, toolInput: { [key]: command }, somaHome: home, homeDir, cwd, record: "none", env: {} });
  if (decision === "allow") return "allow";
  if (decision === "deny" && reason.includes("Run the command without it")) return "refused";
  return stage === "permissions" ? `${stage}: ${decision}` : stage;
}

async function expectVerdict(expected: string, commands: readonly string[]): Promise<void> {
  const seen = await Promise.all(commands.map(async (command) => [command, await verdict(command)]));
  expect(seen).toEqual(commands.map((command) => [command, expected]));
}

/** Runners with listed options, in the spellings their manuals allow. */
const LISTED = [
  "sudo -u me", "sudo -nu me", "sudo -ume", "sudo --user me", "sudo --user=me", "sudo -u me -g staff --", "sudo -E A=b", "sudo A=b -u me", "/usr/bin/sudo -u me", "doas -u me",
  "env -u X", "env -uX", "env -i A=b", "env --unset=X", "env - A=b", "env A-B=c",
  "nice -n 5", "nice -n5", "nice -5", "nice --adjustment=5", "ionice -c 2 -n 7", "ionice -c2 -t",
  "timeout 5", "timeout -k 9 5", "timeout -k9 -s KILL 5", "timeout --signal=KILL 5m", "timeout --preserve-status 5", "gtimeout 5",
  "stdbuf -o L", "stdbuf -oL -eL", "stdbuf --output=L", "time -p", "time -l", "nohup --", "setsid -w", "setsid --fork",
  "caffeinate -t 5", "caffeinate -di -w 12", "command -p", "exec -l", "builtin",
  "rtk proxy", "rtk timeout 5", "rtk proxy timeout 5", "timeout 5 rtk proxy", "sudo -u me nice -n 5 timeout 5", "A=b timeout 5",
];

/** Options that change the command, its directory or a file, and options the list does not know. */
const UNLISTED = [
  "env -S 'git status'", "env -iS 'git status'", "env --split-string='git status'", "env --split='git status'", "env -C /tmp", "env --chdir=/tmp", "env -P /tmp",
  "sudo -D /tmp", "sudo A=b -D /tmp", "sudo -i", "sudo -s", "sudo -R /tmp", "sudo -nZ", "sudo -p git", "sudo --us me", "doas -s", "time -o out.txt", "time -p -o out.txt", "/usr/bin/time --out=out.txt",
  "timeout --new 5", "nice -Z 5", "caffeinate -Z", "nohup -Z", "exec -a cat", "rtk -v", "rtk proxy -v", "rtk run -c", "nice -n 5 env -C /tmp", "rtk env -C /tmp",
  "sudo /tmp/a=b", "sudo -- /tmp/a=b", "env A=b /tmp/a=b", "nice X=dir/file", "timeout 5 A=b", "rtk proxy X=dir/file", "env --help", "sudo --version",
];

describe("on the substrates whose hooks call the guard", () => {
  for (const call of SHELL_CALLS) {
    test(`${call.substrate} judges the command behind a listed option and refuses any other option`, async () => {
      const wrong: string[] = [];
      const expectStage = async (command: string, stage: string): Promise<void> => {
        const actual = await verdict(command, call);
        if (actual !== stage) wrong.push(`${command}: ${actual}`);
      };
      await Promise.all(LISTED.flatMap((prefix) => [
        expectStage(`${prefix} git push origin main`, "permissions: ask"),
        expectStage(`${prefix} gh pr merge 1`, "permissions: deny"),
        expectStage(`${prefix} cat .env`, "runtime"),
        expectStage(`${prefix} git status`, "allow"),
      ]));
      await Promise.all(UNLISTED.map(async (prefix) => expectStage(`${prefix} git status`, "refused")));
      expect(wrong).toEqual([]);
    });
  }
});

test("an unlisted option is refused wherever the command stands", async () => {
  await expectVerdict("refused", [
    "ls && env -C /tmp ls",
    "echo \"$(sudo -i ls)\"",
    "bash -c 'env -S ls'",
    "timeout 5 bash -c 'time -o x ls'",
    "if true; then time -o x ls; fi",
  ]);
});

test("a program whose path holds an equals sign is refused, whatever its name", async () => {
  await expectVerdict("refused", ["sudo /tmp/a=b/git push origin main", "env /tmp/a=b/git push origin main", "rtk proxy X=dir/git push origin main"]);
});

test("the refusal names the option without its value", async () => {
  const reasons = await Promise.all(["env --split-string=hunter2 ls", "env -Shunter2 ls", "sudo /tmp/a=hunter2 ls", "nice TOKEN=hunter2 ls"].map(async (command) =>
    (await evaluateToolCallPolicyGuard({ substrate: "claude-code", toolName: "Bash", toolInput: { command }, somaHome, homeDir, cwd, record: "none", env: {} })).reason));
  expect(reasons.map((reason) => /behind (\S+),/u.exec(reason)?.[1])).toEqual(["--split-string=…", "-S…", "/tmp/a=…", "TOKEN=…"]);
  expect(reasons.join("\n")).not.toContain("hunter2");
});

test("without a permissions table an unlisted option is refused too", async () => {
  const [call] = SHELL_CALLS;
  expect(await verdict("env -S 'cat .env'", call, join(base, "no-table"))).toBe("refused");
  expect(await verdict("timeout 5 git push origin main", call, join(base, "no-table"))).toBe("allow");
});

test("too many xargs or find calls in one command are refused, with and without a permissions table", async () => {
  const [call] = SHELL_CALLS;
  for (const command of ["xargs ".repeat(5) + "cat .env", "find . -exec ".repeat(5) + "ls"]) {
    const seen = await Promise.all([...SHELL_CALLS.map(async (each) => verdict(command, each)), verdict(command, call, join(base, "no-table"))]);
    expect(seen.filter((answer) => answer !== "refused")).toEqual([]);
  }
});

test("words that rtk hands to a shell are read as shell text", async () => {
  await expectVerdict("permissions: ask", ["rtk run 'git push origin main'", "rtk run git push origin main", "rtk err 'git push origin main'", "rtk test 'ls; git push origin main'", "rtk summary timeout 5 git push origin main"]);
});

test("a runner that is only an argument, or only describes itself, is not a runner", async () => {
  await expectVerdict("allow", [
    "echo timeout 5 git push", "grep nice -n 5 file", "echo sudo -u me gh pr merge 1", "echo env -S x", "git commit -m 'env -S x'",
    "timeout 5 echo git push", "man timeout", "command -v mail", "command -pv mail", "command -vp mail", "command -V mail", "command -p -v mail", "timeout --version", "rtk --help", "sudo --version",
    "cat <<'EOF'\ntime -o x ls\nEOF",
  ]);
});

test("a grant for a directory still covers a command behind a listed option", async () => {
  await expectVerdict("allow", ["wrangler deploy", "timeout 5 wrangler deploy", "sudo -u me wrangler deploy"]);
});

/** Each can put another program in front of the words after it (`sudo /tmp/copy=1 …` runs `/tmp/copy=1`). */
const UNTRUSTED = [
  "A=b", "X=dir/cat", "sudo", "sudo -n", "nice", "nice -n 5", "env A=b", "command", "timeout 5", "caffeinate",
  "./nice", "./rtk", "nice X=dir/file", "nice -- X=dir/file", "sudo /tmp/copy=1", "env /tmp/copy=1", "rtk nice", "rtk proxy nice",
];

test("a redactor and the filters before it are trusted behind no runner but rtk", async () => {
  await expectVerdict("runtime", [
    ...UNTRUSTED.flatMap((prefix) => [`cat .env | ${prefix} soma redact -`, `cat .env | ${prefix} grep x | soma redact -`]),
    "cat .env | rtk soma redact -",
    "cat .env | rtk proxy soma redact -",
    ...["./soma redact -", "/tmp/soma redact -", "./redact-cat", "bun run ./soma redact -", "./bun run soma redact -"].map((redactor) => `cat .env | ${redactor}`),
    ...["./grep x", "/tmp/grep x", "rtk proxy ./grep x"].map((filter) => `cat .env | ${filter} | soma redact -`),
  ]);
  await expectVerdict("allow", [
    "cat .env | soma redact -", "cat .env | redact-cat", "cat .env | bun run soma redact -", "timeout 5 cat .env | soma redact -", "cat .env | grep x | soma redact -",
    "cat .env | rtk grep x | soma redact -", "cat .env | rtk proxy grep x | soma redact -",
  ]);
});

test("a heredoc body is data only when the sink is the command itself", async () => {
  const body = "<<'EOF'\ncat .env\nEOF";
  await expectVerdict("runtime", UNTRUSTED.map((prefix) => `${prefix} cat ${body}`));
  await expectVerdict("runtime", [`X=dir/cat bash ${body}`, `./cat ${body}`, `/tmp/cat ${body}`]);
  await expectVerdict("allow", [`cat ${body}`, `cat ${body.replace("EOF'", "EOF' | tee notes.txt")}`]);
});
