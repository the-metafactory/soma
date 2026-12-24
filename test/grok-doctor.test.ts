import { mkdir, rm, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { expect, test } from "bun:test";
import { diagnoseGrokProjectionDrift } from "../src/substrates/adapters/grok/doctor";
import { GROK_AGENTS_BLOCK_BEGIN, GROK_AGENTS_BLOCK_END } from "../src/substrates/adapters/grok/config-patch";
import { GROK_HOOK_FILE_MARKERS } from "../src/substrates/adapters/grok/install";
import { diagnoseSomaDoctor } from "../src/flows/onboarding/onboarding";
import { runSomaCli } from "../src/cli";
import { withTempHome as withSharedTempHome } from "./fixtures/temp-home";

const withTempHome = <T>(fn: (homeDir: string) => Promise<T>): Promise<T> =>
  withSharedTempHome(fn, "soma-grok-doctor-");

// Fixture mirroring the captured `grok inspect --json` shape (grok 0.2.38):
// `projectInstructions[]` entries carry `path`/`scope`, `skills[]` entries
// carry `name` + `source.{type,path}`, `hooks[]` entries carry `target`.
function inspectFixture(homeDir: string, overrides: {
  skills?: { name: string; path: string }[];
  projectInstructions?: { path: string; scope: string }[];
  hooks?: { target: string }[];
} = {}): string {
  const skills = overrides.skills ?? [
    { name: "soma", path: join(homeDir, ".grok/skills/soma/SKILL.md") },
    { name: "the-algorithm", path: join(homeDir, ".grok/skills/the-algorithm/SKILL.md") },
  ];
  const projectInstructions = overrides.projectInstructions ?? [
    { path: join(homeDir, ".grok/AGENTS.md"), scope: "global" },
  ];
  const hooks = overrides.hooks ?? [
    { target: join(homeDir, ".grok/hooks/soma-lifecycle.json") },
  ];
  return JSON.stringify({
    grokVersion: "0.2.38",
    projectInstructions: projectInstructions.map((entry) => ({
      ...entry,
      fileType: "agents_md",
      sizeBytes: 438,
    })),
    hooks: hooks.map((hook) => ({
      event: "SessionStart",
      hookType: "command",
      target: hook.target,
      source: { type: "user", path: join(homeDir, ".grok") },
      matcher: null,
    })),
    skills: skills.map((skill) => ({
      name: skill.name,
      description: `${skill.name} skill`,
      source: { type: "user", path: skill.path },
      userInvocable: true,
    })),
  });
}

// Minimal on-disk Soma hook file set: doctor's integrity check greps each
// file for its ownership marker, so marker-bearing stubs are sufficient
// (it never parses or imports the files).
async function writeSomaHookFiles(homeDir: string): Promise<void> {
  const hooksDir = join(homeDir, ".grok/hooks");
  await mkdir(hooksDir, { recursive: true });
  for (const [file, marker] of Object.entries(GROK_HOOK_FILE_MARKERS)) {
    await writeFile(join(hooksDir, file), `// fixture stub\n${marker}\n`, "utf8");
  }
}

async function writePatchedAgentsFile(homeDir: string): Promise<void> {
  await mkdir(join(homeDir, ".grok"), { recursive: true });
  await writeFile(
    join(homeDir, ".grok/AGENTS.md"),
    `# Mine\n\nforeign content\n\n${GROK_AGENTS_BLOCK_BEGIN}\n## Soma\n${GROK_AGENTS_BLOCK_END}\n`,
    "utf8",
  );
}

test("grok doctor reports no findings when the projection and hook are discovered", async () => {
  await withTempHome(async (homeDir) => {
    await writePatchedAgentsFile(homeDir);

    const findings = await diagnoseGrokProjectionDrift({
      homeDir,
      runInspect: async () => inspectFixture(homeDir),
    });

    expect(findings).toEqual([]);
  });
});

test("grok doctor stays silent on a complete, Soma-owned hook file set", async () => {
  await withTempHome(async (homeDir) => {
    await writePatchedAgentsFile(homeDir);
    await writeSomaHookFiles(homeDir);

    const findings = await diagnoseGrokProjectionDrift({
      homeDir,
      runInspect: async () => inspectFixture(homeDir),
    });

    expect(findings).toEqual([]);
  });
});

test("grok doctor flags a missing hook sibling as integrity drift", async () => {
  await withTempHome(async (homeDir) => {
    await writePatchedAgentsFile(homeDir);
    await writeSomaHookFiles(homeDir);
    // A partial reproject or stray delete leaves the hook in place but a
    // file it loads gone.
    await rm(join(homeDir, ".grok/hooks/soma-hook-steps.mjs"));

    const findings = await diagnoseGrokProjectionDrift({
      homeDir,
      runInspect: async () => inspectFixture(homeDir),
    });

    expect(findings.map((finding) => finding.id)).toEqual(["grok-hook-files-incomplete"]);
    expect(findings[0]?.severity).toBe("warning");
    expect(findings[0]?.message).toContain("soma-hook-steps.mjs is missing");
    expect(findings[0]?.action).toBe("soma reproject grok");
  });
});

test("grok doctor says that a complete hook set from an earlier Soma still works", async () => {
  await withTempHome(async (homeDir) => {
    await writePatchedAgentsFile(homeDir);
    await writeSomaHookFiles(homeDir);
    // Soma was updated, `soma reproject grok` has not run: the older hook has
    // grok-hook-verbs.mjs and never had soma-hook-steps.mjs. It still works.
    await rm(join(homeDir, ".grok/hooks/soma-hook-steps.mjs"));
    await writeFile(join(homeDir, ".grok/hooks/grok-hook-verbs.mjs"), 'export const GROK_PRE_TOOL_USE_VERB = "pre-tool-use";\n', "utf8");

    const findings = await diagnoseGrokProjectionDrift({
      homeDir,
      runInspect: async () => inspectFixture(homeDir),
    });

    expect(findings.map((finding) => finding.id)).toEqual(["grok-hook-files-incomplete"]);
    expect(findings[0]?.message).toContain("soma-hook-steps.mjs is missing");
    expect(findings[0]?.message).toContain("from an earlier Soma");
    expect(findings[0]?.message).toContain("A complete set from an earlier Soma still works.");
    expect(findings[0]?.message).not.toContain("denies every tool call");
    expect(findings[0]?.action).toBe("soma reproject grok");
  });
});

test("grok doctor flags a hook file that lost its Soma ownership marker", async () => {
  await withTempHome(async (homeDir) => {
    await writePatchedAgentsFile(homeDir);
    await writeSomaHookFiles(homeDir);
    await writeFile(join(homeDir, ".grok/hooks/grok-hook-entry.mjs"), "// foreign content\n", "utf8");

    const findings = await diagnoseGrokProjectionDrift({
      homeDir,
      runInspect: async () => inspectFixture(homeDir),
    });

    expect(findings.map((finding) => finding.id)).toEqual(["grok-hook-files-incomplete"]);
    expect(findings[0]?.message).toContain("grok-hook-entry.mjs lacks its Soma ownership marker");
  });
});

test("grok doctor hook-file integrity runs even without a grok binary", async () => {
  await withTempHome(async (homeDir) => {
    await writeSomaHookFiles(homeDir);
    await rm(join(homeDir, ".grok/hooks/grok-hook-entry.mjs"));

    // No runInspect override and no binary on disk: the inspect leg
    // degrades to its info note, but the filesystem integrity check
    // must still fire — file damage needs no discovery oracle.
    const findings = await diagnoseGrokProjectionDrift({ homeDir });

    expect(findings.map((finding) => finding.id)).toEqual([
      "grok-hook-files-incomplete",
      "grok-inspect-unavailable",
    ]);
  });
});

// The interpreter frozen into the registered hook commands can vanish after
// install (bun upgrade/relocation) — fail-open drift the install-time
// validation and smoke cannot see. The doctor verifies the first bare-exec
// token of every registered command still resolves on disk.
async function writeHookRegistration(homeDir: string, interpreter: string): Promise<void> {
  const hooksDir = join(homeDir, ".grok/hooks");
  const command = `${interpreter} ${join(hooksDir, "soma-lifecycle.mjs")} pre-tool-use`;
  await writeFile(
    join(hooksDir, "soma-lifecycle.json"),
    JSON.stringify({ hooks: { PreToolUse: [{ matcher: "Shell", hooks: [{ type: "command", command, timeout: 30 }] }] } }),
    "utf8",
  );
}

test("grok doctor stays silent when the registered hook interpreter exists", async () => {
  await withTempHome(async (homeDir) => {
    await writePatchedAgentsFile(homeDir);
    await writeSomaHookFiles(homeDir);
    // process.execPath is by definition an existing interpreter binary.
    await writeHookRegistration(homeDir, process.execPath);

    const findings = await diagnoseGrokProjectionDrift({
      homeDir,
      runInspect: async () => inspectFixture(homeDir),
    });

    expect(findings).toEqual([]);
  });
});

test("grok doctor flags a vanished hook interpreter as fail-open drift", async () => {
  await withTempHome(async (homeDir) => {
    await writePatchedAgentsFile(homeDir);
    await writeSomaHookFiles(homeDir);
    const gone = join(homeDir, "upgraded-away", "bun.exe");
    await writeHookRegistration(homeDir, gone);

    const findings = await diagnoseGrokProjectionDrift({
      homeDir,
      runInspect: async () => inspectFixture(homeDir),
    });

    expect(findings.map((finding) => finding.id)).toEqual(["grok-hook-interpreter-missing"]);
    expect(findings[0]?.severity).toBe("warning");
    expect(findings[0]?.message).toContain(gone);
    expect(findings[0]?.message).toContain("fail-open");
    expect(findings[0]?.action).toBe("soma reproject grok");
  });
});

test("grok doctor interpreter check runs even without a grok binary", async () => {
  await withTempHome(async (homeDir) => {
    await writeSomaHookFiles(homeDir);
    await writeHookRegistration(homeDir, join(homeDir, "missing-interpreter"));

    const findings = await diagnoseGrokProjectionDrift({ homeDir });

    expect(findings.map((finding) => finding.id)).toEqual([
      "grok-hook-interpreter-missing",
      "grok-inspect-unavailable",
    ]);
  });
});

test("grok doctor flags an undiscovered Soma skill as projection drift", async () => {
  await withTempHome(async (homeDir) => {
    await writePatchedAgentsFile(homeDir);

    const findings = await diagnoseGrokProjectionDrift({
      homeDir,
      runInspect: async () => inspectFixture(homeDir, {
        skills: [{ name: "the-algorithm", path: join(homeDir, ".grok/skills/the-algorithm/SKILL.md") }],
      }),
    });

    expect(findings).toEqual([{
      id: "grok-projection-stale",
      severity: "warning",
      message: "Grok does not discover the projected skill(s): soma.",
      action: "soma reproject grok",
    }]);
  });
});

test("grok doctor ignores a same-named skill discovered outside ~/.grok/skills", async () => {
  await withTempHome(async (homeDir) => {
    await writePatchedAgentsFile(homeDir);

    // A claude-vendored `soma` skill must not satisfy the projection check.
    const findings = await diagnoseGrokProjectionDrift({
      homeDir,
      runInspect: async () => inspectFixture(homeDir, {
        skills: [
          { name: "soma", path: join(homeDir, ".claude/skills/soma/SKILL.md") },
          { name: "the-algorithm", path: join(homeDir, ".grok/skills/the-algorithm/SKILL.md") },
        ],
      }),
    });

    expect(findings.map((finding) => finding.id)).toEqual(["grok-projection-stale"]);
  });
});

test("grok doctor flags a missing AGENTS.md pointer block as projection drift", async () => {
  await withTempHome(async (homeDir) => {
    // AGENTS.md exists and is discovered, but a user removed the Soma block.
    await mkdir(join(homeDir, ".grok"), { recursive: true });
    await writeFile(join(homeDir, ".grok/AGENTS.md"), "# Mine\n\nforeign content only\n", "utf8");

    const findings = await diagnoseGrokProjectionDrift({
      homeDir,
      runInspect: async () => inspectFixture(homeDir),
    });

    expect(findings).toEqual([{
      id: "grok-projection-stale",
      severity: "warning",
      message: "~/.grok/AGENTS.md is missing the Soma pointer block.",
      action: "soma reproject grok",
    }]);
  });
});

test("grok doctor flags an undiscovered AGENTS.md as projection drift", async () => {
  await withTempHome(async (homeDir) => {
    await writePatchedAgentsFile(homeDir);

    const findings = await diagnoseGrokProjectionDrift({
      homeDir,
      runInspect: async () => inspectFixture(homeDir, { projectInstructions: [] }),
    });

    expect(findings).toEqual([{
      id: "grok-projection-stale",
      severity: "warning",
      message: "Grok does not list ~/.grok/AGENTS.md among its discovered instructions.",
      action: "soma reproject grok",
    }]);
  });
});

test("grok doctor matches Windows extended-length, case-shifted inspect paths", async () => {
  await withTempHome(async (homeDir) => {
    await writePatchedAgentsFile(homeDir);

    // grok 0.2.38 reports e.g. `\\?\C:\Users\...\.grok\Agents.md` — the
    // extended-length prefix, backslash separators, and filesystem casing
    // must all normalize away.
    const windowsForm = `\\\\?\\${join(homeDir, ".grok/Agents.md").replace(/\//g, "\\")}`;

    const findings = await diagnoseGrokProjectionDrift({
      homeDir,
      runInspect: async () => inspectFixture(homeDir, {
        projectInstructions: [{ path: windowsForm, scope: "global" }],
      }),
    });

    expect(findings).toEqual([]);
  });
});

test("grok doctor flags a missing Soma lifecycle hook", async () => {
  await withTempHome(async (homeDir) => {
    await writePatchedAgentsFile(homeDir);

    const findings = await diagnoseGrokProjectionDrift({
      homeDir,
      runInspect: async () => inspectFixture(homeDir, { hooks: [] }),
    });

    expect(findings).toEqual([{
      id: "grok-hook-missing",
      severity: "warning",
      message: "Grok does not register the Soma lifecycle hook.",
      action: "soma install grok --apply",
    }]);
  });
});

test("grok doctor reports an informational finding when no grok binary is installed", async () => {
  await withTempHome(async (homeDir) => {
    const findings = await diagnoseGrokProjectionDrift({ homeDir });

    expect(findings).toEqual([{
      id: "grok-inspect-unavailable",
      severity: "info",
      message: "Grok binary not found — skipped `grok inspect` discovery checks. Install the Grok CLI to enable them.",
      action: "soma doctor --substrate grok",
    }]);
  });
});

test("grok doctor degrades to a warning on unparseable inspect output", async () => {
  await withTempHome(async (homeDir) => {
    const findings = await diagnoseGrokProjectionDrift({
      homeDir,
      runInspect: async () => "grok exploded: not json",
    });

    expect(findings.map((finding) => finding.id)).toEqual(["grok-inspect-unavailable"]);
    expect(findings[0]?.severity).toBe("warning");
  });
});

test("grok doctor degrades to a warning when the inspect probe throws", async () => {
  await withTempHome(async (homeDir) => {
    const findings = await diagnoseGrokProjectionDrift({
      homeDir,
      runInspect: async () => {
        throw new Error("spawn timed out");
      },
    });

    expect(findings.map((finding) => finding.id)).toEqual(["grok-inspect-unavailable"]);
    expect(findings[0]?.severity).toBe("warning");
    expect(findings[0]?.message).toContain("spawn timed out");
  });
});

test("every grok doctor finding action is an executable soma command", async () => {
  await withTempHome(async (homeDir) => {
    // Drive every finding path: inspect throws, returns unparseable
    // output, no binary, projection stale, and hook missing.
    const scenarios = [
      diagnoseGrokProjectionDrift({ homeDir }), // no binary (info)
      diagnoseGrokProjectionDrift({ homeDir, runInspect: async () => "not json" }), // unparseable
      diagnoseGrokProjectionDrift({
        homeDir,
        runInspect: async () => {
          throw new Error("spawn timed out");
        },
      }),
      diagnoseGrokProjectionDrift({ homeDir, runInspect: async () => inspectFixture(homeDir, { skills: [] }) }),
      diagnoseGrokProjectionDrift({ homeDir, runInspect: async () => inspectFixture(homeDir, { hooks: [] }) }),
    ];

    // Hook-file integrity finding: partial Soma hook set on disk.
    await writeSomaHookFiles(homeDir);
    await rm(join(homeDir, ".grok/hooks/soma-hook-steps.mjs"));
    scenarios.push(diagnoseGrokProjectionDrift({ homeDir, runInspect: async () => inspectFixture(homeDir) }));

    const actions = (await Promise.all(scenarios))
      .flat()
      .map((finding) => finding.action)
      .filter((action): action is string => typeof action === "string");

    expect(actions.length).toBeGreaterThan(0);
    // No prose: an agent execs these verbatim, so each must be a `soma`
    // command, not human repair text.
    for (const action of actions) {
      expect(action).toMatch(/^soma /);
    }
  });
});

test("soma doctor --substrate grok no longer rejects as unsupported", async () => {
  await withTempHome(async (homeDir) => {
    // Clean temp home: never bootstrapped (so content-compare cannot build a
    // source projection → info not-diagnosable) AND no grok binary (so the
    // oracle records its info skip note). Both are info, so the overall
    // status must read as ok, not drift. Content-compare findings compose
    // BEFORE the oracle's (see diagnoseProjectionDrift's grok branch).
    const diagnosis = await diagnoseSomaDoctor({ homeDir, substrate: "grok" });

    expect(diagnosis.status).toBe("ok");
    expect(diagnosis.findings).toEqual([
      {
        id: "grok-not-diagnosable",
        severity: "info",
        message:
          "Cannot diagnose Grok projection drift — Soma is not installed, or the Soma home is incomplete, so the source projection cannot be built to compare against. No comparison was performed.",
        action: "soma install grok",
      },
      {
        id: "grok-inspect-unavailable",
        severity: "info",
        message: "Grok binary not found — skipped `grok inspect` discovery checks. Install the Grok CLI to enable them.",
        action: "soma doctor --substrate grok",
      },
    ]);
  });
});

test("soma doctor CLI surfaces informational grok notes without reporting drift", async () => {
  await withTempHome(async (homeDir) => {
    const output = await runSomaCli(["doctor", "--substrate", "grok", "--home-dir", homeDir]);

    expect(output).toContain("soma doctor — ok");
    expect(output).toContain("grok-inspect-unavailable");
    expect(output).not.toContain("soma doctor — drift detected");
  });
});
