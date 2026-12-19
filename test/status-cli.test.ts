import { chmod, mkdir, mkdtemp, readdir, rm, utimes, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, test } from "bun:test";
import { runSomaCli } from "../src/cli";
import { SomaCliError } from "../src/cli/errors";
import { parseStatusArgs, runStatusCli } from "../src/cli/status";
import { upsertSomaWorkRegistryEntry } from "../src/home/index";
import { setActiveVsa } from "../src/vsa/index";
import { STUB_RUNTIME } from "./fixtures/stub-runtime";

async function withTempHome<T>(fn: (homeDir: string) => Promise<T>): Promise<T> {
  const homeDir = await mkdtemp(join(tmpdir(), "soma-status-"));
  try {
    return await fn(homeDir);
  } finally {
    await rm(homeDir, { recursive: true, force: true });
  }
}

const inFuture = new Date(Date.now() + 60 * 60 * 1000);

function substrateLine(output: string, substrate: string): string | undefined {
  return output.split("\n").find((line) => line.startsWith(`- ${substrate}:`));
}

test("status on an empty home reports no projection, no active VSA and no sessions", async () => {
  await withTempHome(async (homeDir) => {
    const output = await runSomaCli(["status", "--home-dir", homeDir]);
    expect(output.split("\n")).toEqual([
      "soma status",
      `somaHome: ${join(homeDir, ".soma")}`,
      "sources changed: never (profile, policy, skills)",
      "substrates: none projected (run soma install <substrate> --apply)",
      "active VSA: none",
      "work registry: 0 active (open, updated in the last 24h), 0 open, 0 total",
    ]);
  });
});

test("status marks a projection stale once a profile, policy or principal skill source changes after it", async () => {
  await withTempHome(async (homeDir) => {
    await runSomaCli(["install", "claude-code", "--apply", "--home-dir", homeDir], STUB_RUNTIME);
    const somaHome = join(homeDir, ".soma");
    expect(substrateLine(await runSomaCli(["status", "--home-dir", homeDir]), "claude-code")).toEndWith("(current)");

    // Every install rewrites the bundled skills into the home: their copies are install output, not a source edit.
    await utimes(join(somaHome, "skills", "Memory", "SKILL.md"), inFuture, inFuture);
    expect(substrateLine(await runSomaCli(["status", "--home-dir", homeDir]), "claude-code")).toEndWith("(current)");

    const principalSkill = join(somaHome, "skills", "sample-skill", "SKILL.md");
    await mkdir(join(somaHome, "skills", "sample-skill"), { recursive: true });
    await writeFile(principalSkill, "---\nname: sample-skill\ndescription: A sample.\n---\n", "utf8");
    await utimes(principalSkill, inFuture, inFuture);
    const stale = await runSomaCli(["status", "--home-dir", homeDir]);
    expect(substrateLine(stale, "claude-code")).toEndWith("(stale: sources changed since; run soma reproject --all)");
    expect(stale).toContain(`sources changed: ${inFuture.toISOString()}`);
    expect(substrateLine(stale, "codex")).toBeUndefined();

    // Touching one projected file is not a reprojection: the oldest owned file dates it.
    await utimes(join(homeDir, ".claude", "rules", "soma", "CONTEXT.md"), inFuture, inFuture);
    expect(substrateLine(await runSomaCli(["status", "--home-dir", homeDir]), "claude-code")).toContain("(stale:");
  });
});

test("status marks a projection stale once a projected principal skill is deleted", async () => {
  await withTempHome(async (homeDir) => {
    const somaHome = join(homeDir, ".soma");
    const principalSkillDir = join(somaHome, "skills", "sample-skill");
    await mkdir(principalSkillDir, { recursive: true });
    await writeFile(join(principalSkillDir, "SKILL.md"), "---\nname: sample-skill\ndescription: A sample.\n---\n", "utf8");
    await runSomaCli(["install", "claude-code", "--apply", "--home-dir", homeDir], STUB_RUNTIME);
    expect(substrateLine(await runSomaCli(["status", "--home-dir", homeDir]), "claude-code")).toEndWith("(current)");

    await Bun.sleep(20);
    await rm(principalSkillDir, { recursive: true });
    expect(substrateLine(await runSomaCli(["status", "--home-dir", homeDir]), "claude-code")).toContain("(stale:");
  });
});

test("status marks a projection stale once a whole source root is deleted", async () => {
  await withTempHome(async (homeDir) => {
    await runSomaCli(["install", "claude-code", "--apply", "--home-dir", homeDir], STUB_RUNTIME);
    const somaHome = join(homeDir, ".soma");
    expect(substrateLine(await runSomaCli(["status", "--home-dir", homeDir]), "claude-code")).toEndWith("(current)");

    await Bun.sleep(20);
    await rm(join(somaHome, "policy"), { recursive: true });
    expect(substrateLine(await runSomaCli(["status", "--home-dir", homeDir]), "claude-code")).toContain("(stale:");
  });
});

test("an unreadable substrate home is reported by status and reproject --all, and the others still run", async () => {
  await withTempHome(async (homeDir) => {
    await runSomaCli(["install", "codex", "--apply", "--home-dir", homeDir], STUB_RUNTIME);
    await runSomaCli(["install", "claude-code", "--apply", "--home-dir", homeDir], STUB_RUNTIME);
    const codexMemories = join(homeDir, ".codex", "memories");
    await chmod(codexMemories, 0o000);
    try {
      // A privileged runner reads through mode 000, so there is no unreadable home to report.
      if (await readdir(codexMemories).then(() => true, () => false)) return;
      expect(substrateLine(await runSomaCli(["status", "--home-dir", homeDir]), "codex")).toContain("unreadable at");
      const failure = await runSomaCli(["reproject", "--all", "--code-only", "--home-dir", homeDir], STUB_RUNTIME).then(
        () => undefined,
        (error: unknown) => error,
      );
      expect(failure).toBeInstanceOf(SomaCliError);
      expect((failure as SomaCliError).exitCode).toBe(1);
      expect((failure as SomaCliError).message).toMatch(/^- codex: failed at .*\.codex: /m);
      expect((failure as SomaCliError).message).toMatch(/^- claude-code: reprojected \d+ files/m);
    } finally {
      await chmod(codexMemories, 0o755);
    }
  });
});

test("status names the active VSA and counts recently updated open sessions", async () => {
  await withTempHome(async (homeDir) => {
    await setActiveVsa("sample-vsa", { homeDir });
    const now = new Date("2026-06-02T12:00:00.000Z");
    const sessions = [
      { sessionId: "recent-open", phase: "native", timestamp: "2026-06-02T08:00:00.000Z" },
      { sessionId: "old-open", phase: "native", timestamp: "2026-05-01T08:00:00.000Z" },
      { sessionId: "recent-complete", phase: "complete", timestamp: "2026-06-02T09:00:00.000Z" },
    ];
    for (const session of sessions) {
      await upsertSomaWorkRegistryEntry({ homeDir, substrate: "claude-code", ...session });
    }

    const output = await runStatusCli(parseStatusArgs(["status", "--home-dir", homeDir]), { now: () => now });

    expect(output).toContain("active VSA: sample-vsa (file missing)");
    expect(output).toContain("work registry: 1 active (open, updated in the last 24h), 2 open, 3 total");
  });
});

test("status refuses unknown options", () => {
  expect(() => parseStatusArgs(["status", "--json"])).toThrow("Usage: soma status");
});
