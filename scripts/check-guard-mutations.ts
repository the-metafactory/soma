import { plugin } from "bun";
import { readFileSync } from "node:fs";
import { resolve } from "node:path";

const cases = [
  {
    name: "permission grant",
    test: "test/policy/permissions.test.ts",
    title: "a grant written with ~/",
    source: "src/policy/tool-policy-guard.ts",
    original: 'decision: "allow", reason: "No policy guard findings."',
    mutant: 'decision: "deny", reason: "No policy guard findings."',
  },
  {
    name: "map root limit",
    test: "test/cli-graph-scoped-guards.test.ts",
    title: "runGraphCli accepts exactly 100 maps roots",
    source: "src/cli/graph.ts",
    original: "parsed.options.roots.length > MAX_MAP_ROOTS",
    mutant: "parsed.options.roots.length >= MAX_MAP_ROOTS",
  },
  {
    name: "pack manifest boundary",
    test: "test/skill-check.test.ts",
    title: "a nested sub-skill without its own manifest",
    source: "src/skill-check/lint.ts",
    original: 'parent === dir || statOrNull(join(parent, "SKILL.md")) === null',
    mutant: "parent === dir",
  },
  {
    name: "proven reader redirect",
    test: "test/policy/shell-command-decisions.test.ts",
    title: "a write or a leak that looks like a proven reader is denied",
    source: "src/policy/shell-policy-core.ts",
    original: 'if (words[i] === ">" || words[i] === ">>") return false;',
    mutant: 'if (words[i] === ">>") return false;',
  },
];

if (import.meta.main) {
  for (const probe of cases) {
    for (const mutate of [false, true]) {
      const args = mutate ? ["--preload", import.meta.path] : [];
      const run = Bun.spawnSync([process.execPath, "test", ...args, probe.test, "-t", probe.title], {
        env: { ...process.env, SOMA_GUARD_MUTATION: probe.name, NO_COLOR: "1" },
        timeout: 60_000,
      });
      const output = run.stdout.toString() + run.stderr.toString();
      const killed = run.exitCode === 1 && /^\s*1 fail$/m.test(output) &&
        output.includes("error: expect(") && output.split("\n").some(line => line.includes("(fail)") && line.includes(probe.title));
      if (mutate ? !killed : run.exitCode !== 0 || !/^\s*1 pass$/m.test(output)) {
        throw new Error(`${probe.name}: ${mutate ? "expected an assertion failure" : "expected one passing test"} in ${probe.test}\n${output}`);
      }
    }
    console.log(`Killed mutation: ${probe.name}`);
  }
} else {
  const probe = cases.find(item => item.name === process.env.SOMA_GUARD_MUTATION);
  if (!probe) throw new Error("Unknown guard mutation");
  const target = resolve(probe.source);
  const source = readFileSync(target, "utf8");
  if (source.split(probe.original).length !== 2) throw new Error(`Update the mutation for ${target}: expected one match`);
  plugin({
    name: probe.name,
    setup(build) {
      const filter = new RegExp(`^${target.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}$`);
      build.onLoad({ filter }, () => {
        return { contents: source.replace(probe.original, probe.mutant), loader: "ts" };
      });
    },
  });
}
