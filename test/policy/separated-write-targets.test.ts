import { mkdir, mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, beforeAll, expect, test } from "bun:test";
import { evaluateToolCallPolicyGuard } from "../../src/policy/index";

/**
 * The write-target check judges a command after a newline or a lone `&` like
 * the command on its own (#1505). Commands here are text; none is run.
 */

let homeDir = "";
let somaHome = "";
let dir = "";

beforeAll(async () => {
  homeDir = await mkdtemp(join(tmpdir(), "soma-separated-write-targets-"));
  somaHome = join(homeDir, ".soma");
  dir = `${somaHome}/profile`;
  await mkdir(dir, { recursive: true });
});

afterAll(async () => {
  await rm(homeDir, { recursive: true, force: true });
});

const SHELL_CALLS = [
  { substrate: "claude-code", toolName: "Bash", key: "command" },
  { substrate: "codex", toolName: "exec_command", key: "cmd" },
  { substrate: "pi-dev", toolName: "bash", key: "command" },
  { substrate: "grok", toolName: "run_terminal_command", key: "command" },
] as const;

async function decisions(command: string): Promise<string[]> {
  return Promise.all(
    SHELL_CALLS.map(async ({ substrate, toolName, key }) => {
      const result = await evaluateToolCallPolicyGuard({
        substrate, toolName, toolInput: { [key]: command }, somaHome, homeDir, cwd: homeDir, record: "none", env: {},
      });
      return `${result.decision}/${result.stage}`;
    }),
  );
}

const DENIED = SHELL_CALLS.map(() => "deny/write-target");
const ALLOWED = SHELL_CALLS.map(() => "allow/none");

async function expectAll(commands: readonly string[], expected: string[]): Promise<void> {
  for (const command of commands) expect(await decisions(command), command).toEqual(expected);
}

const SEPARATED_FORMS: readonly ((command: string) => string)[] = [
  (command) => `echo "$X"\n${command}`,
  (command) => `echo hi # n\n${command}`,
  (command) => `echo hi # n \\\n${command}`,
  (command) => `echo hi & ${command}`,
  (command) => `ls & ${command}`,
  (command) => `echo "$X" \\&& ${command}`,
  (command) => `echo "$X" \\<& ${command}`,
  (command) => `echo "$X" \\&\\\n& ${command}`,
  (command) => `echo "$X" 2>&1 &\n${command}`,
  (command) => `echo $((1<<2))\n${command}`,
  (command) => `cat <<'EOF'\nnote\nEOF\n${command}`,
  (command) => `cat <<EOF\nEOF\n${command}`,
  (command) => `echo "$X"\nif true; then\n${command}\nfi`,
  (command) => `echo "$X"\ncase $X in\na) ${command} ;;\nesac`,
  (command) => `echo "$(echo "$X"\n${command})"`,
  (command) => `bash -c 'echo "$X"\n${command}'`,
];

test("a private write after a newline or a lone & is denied like the write on its own", async () => {
  const writes = [`rm -rf ${dir}`, `cp ${dir}/identity.md ./public.md`, `cat ${dir}/identity.md > ./public.md`, `cat ${dir}/identity.md |\n  tee ./public.md`];
  for (const write of writes) await expectAll([write, ...SEPARATED_FORMS.map((form) => form(write))], DENIED);
  await expectAll([`dir & del ${dir}`, `Write-Output "$X"\nRemove-Item -Recurse -Force ${dir}`], DENIED);
});

test("a private source and a public write on different lines are denied", async () => {
  await expectAll(
    [
      `x=$(cat ${dir}/identity.md)\necho "$x" > public.md`,
      `echo hi\nx=$(cat ${dir}/identity.md)\necho "$x" > public.md`,
      `f=${dir}/identity.md\necho "$X"\ncp "$f" public.md`,
      `echo "$X"\nf=${dir}/identity.md\ncp "$f" public.md`,
      `echo "$X"\nf=${dir}/identity.md\nexport f\npython3 send.py`,
      `echo "$X"\nHOME=${dir}; cp ~/identity.md public.md`,
      `echo "$X"\ncd ${dir}\nrm -rf notes`,
      `echo "$X"\n{ cat ${dir}/identity.md; echo; } > public.md`,
      `echo "$X"; while read -r l; do\ncat ${dir}/$l\ndone < list | tee public.md`,
      `echo "$X"\nf() { cat ${dir}/identity.md; }; f > public.md`,
    ],
    DENIED,
  );
});

test("text that starts no command, and a command that only reads, stay allowed", async () => {
  await expectAll(
    [
      `echo "a\nrm -rf ${dir}"`,
      `echo 'a & rm -rf ${dir}'`,
      `echo a \\\nrm -rf ${dir}`,
      `echo hi >&2 rm -rf ${dir}`,
      `echo hi >\\\n&2 rm -rf ${dir}`,
      `echo hi # & rm -rf ${dir}`,
      `echo "$X" # rm -rf ${dir}\nls`,
      `cat <<'EOF'\nx & y\nrm -rf ${dir}\nEOF\necho "$X"`,
      `cat <<'rm -rf ${dir}'\nnote\nrm -rf ${dir}\necho "$X"`,
      `echo "$X"\ncat ${dir}/identity.md | head -3`,
      `echo "$X" &\ngit -C ${dir} status`,
      `echo "$X"\nd=${dir}\nls "$d"`,
      `echo "$X"\ncd ${dir}\nls`,
      `echo "$X"\ncase $X in\na) cat ${dir}/identity.md ;;\nesac`,
      `echo "$X" && ls\nrm -rf ./build`,
    ],
    ALLOWED,
  );
});
