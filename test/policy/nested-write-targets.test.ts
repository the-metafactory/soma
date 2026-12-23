import { mkdir, mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, beforeAll, expect, test } from "bun:test";
import { evaluateToolCallPolicyGuard } from "../../src/policy/index";

/**
 * The write-target check judges a command the shell runs inside another command
 * like the command on its own (#1496). Commands here are text; none is run.
 */

let homeDir = "";
let somaHome = "";

beforeAll(async () => {
  homeDir = await mkdtemp(join(tmpdir(), "soma-nested-write-targets-"));
  somaHome = join(homeDir, ".soma");
  await mkdir(join(somaHome, "profile"), { recursive: true });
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

/** What the guard answers on each substrate, or the message it throws. */
async function decisions(command: string): Promise<string[]> {
  const results = await Promise.allSettled(
    SHELL_CALLS.map(({ substrate, toolName, key }) =>
      evaluateToolCallPolicyGuard({ substrate, toolName, toolInput: { [key]: command }, somaHome, homeDir, cwd: homeDir, record: "none", env: {} }),
    ),
  );
  return results.map((result) => (result.status === "fulfilled" ? `${result.value.decision}/${result.value.stage}` : (result.reason as Error).message));
}

const DENIED = SHELL_CALLS.map(() => "deny/write-target");
const ALLOWED = SHELL_CALLS.map(() => "allow/none");

const NESTED_FORMS: readonly ((command: string) => string)[] = [
  (command) => `echo $(${command})`,
  (command) => `echo "$(${command})"`,
  (command) => `(${command})`,
  (command) => `echo \`${command}\``,
  (command) => `echo "\`${command}\`"`,
  (command) => `cat <(${command})`,
  (command) => `echo hi > >(${command})`,
  (command) => `echo "\${ ${command}; }"`,
  (command) => `echo "a $(echo "b $(${command})") c"`,
  (command) => `echo "$(ls; ${command})"`,
  (command) => `echo "\${x:-$(${command})}"`,
  (command) => `cat <<EOF\nit's $(${command})\nEOF`,
  (command) => `# don't \\\necho "$(${command})"`,
  (command) => `bash -c "echo \\"a\\"; echo \\$(${command})"`,
  (command) => `echo "$(bash -c "echo \\"a\\"; echo \\$(${command})")"`,
  (command) => `echo "$(cat <<'EOF'\n${command}\nEOF\n)" | bash`,
  (command) => `echo "$(cat <<EOF\n${command}\nEOF\n)" | bash`,
  (command) => `cat <<EOF > >(python3)\n${command}\nEOF`,
  (command) => `echo "$(date)"; cat <<EOF | $(echo python3)\n${command}\nEOF`,
  (command) => `cat <<A; python3 <<B\nx\nA\n${command}\nB`,
];

const PRIVATE_WRITES: readonly ((privateDir: string) => string)[] = [
  (dir) => `rm -rf ${dir}`,
  (dir) => `cp ${dir}/identity.md ./public.md`,
  (dir) => `mv ${dir}/identity.md ./public.md`,
  (dir) => `cat ${dir}/identity.md > ./public.md`,
  (dir) => `cat ${dir}/identity.md | tee ./public.md`,
];

test("a private write inside another command is denied like the write on its own", async () => {
  for (const write of PRIVATE_WRITES) {
    const command = write(`${somaHome}/profile`);
    expect(await decisions(command), command).toEqual(DENIED);
    for (const nest of NESTED_FORMS) expect(await decisions(nest(command)), nest(command)).toEqual(DENIED);
  }
});

test("a nested command sees a path assigned before it", async () => {
  for (const command of [
    `d=${somaHome}/profile; echo "$(rm -rf $d)"`,
    `d=${somaHome}/profile \\\n && echo "$(rm -rf "$d")"`,
    `ls && d=${somaHome}/profile && (rm -rf \${d})`,
  ]) {
    expect(await decisions(command), command).toEqual(DENIED);
  }
});

test("text no shell runs, and a nested command that only reads, stay allowed", async () => {
  const dir = `${somaHome}/profile`;
  for (const command of [
    `echo ok # $(rm -rf ${dir})`,
    `echo ok # (rm -rf ${dir})`,
    `cat <<'EOF'\n$(rm -rf ${dir})\nEOF`,
    `cat <<'EOF'\nrm -rf ${dir}\nEOF`,
    `cat <<EOF\nrm -rf ${dir}\nEOF`,
    `cat <<EOF | head -5\nThe folder ${dir} holds $(date) notes.\nEOF`,
    `echo "$(date)"; cat <<EOF\nrm -rf ${dir}\nEOF`,
    `echo '$(rm -rf ${dir})'`,
    `echo "\\$(rm -rf ${dir})"`,
    `echo "$(cat ${dir}/identity.md)"`,
    `echo "$(git -C ${dir} status)"`,
    `echo "$(cd ${dir} && ls)"`,
    `echo "$(ls ${dir} | wc -l) files"`,
    `echo "$(rm -rf ./build)"`,
    `echo "$((1 + 2))"`,
  ]) {
    expect(await decisions(command), command).toEqual(ALLOWED);
  }
});

test("a nested command that never closes, or nests too deeply, is refused on every substrate", async () => {
  const unclosed = "A quote or bracket in the command never closes, so the command cannot be judged.";
  expect(await decisions(`echo "$(rm -rf ${somaHome}/profile`)).toEqual(SHELL_CALLS.map(() => unclosed));
  const nested = (depth: number): string => `${"(".repeat(depth)}ls${")".repeat(depth)}`;
  expect(await decisions(nested(32))).toEqual(ALLOWED);
  expect(await decisions(nested(33))).toEqual(SHELL_CALLS.map(() => "The command nests other commands too deeply to be judged."));
});
