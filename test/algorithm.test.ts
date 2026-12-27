import { mkdir, mkdtemp, readFile, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, test } from "bun:test";
import { advanceAlgorithmRun, advanceAlgorithmRunUntil, createAlgorithmRun, recordAlgorithmLearning, recordAlgorithmObservation, applyAlgorithmBatch, setAlgorithmPlan, updateAlgorithmPlanStep, verifyAlgorithmCriterion } from "../src/algorithm/algorithm";
import { ALGORITHM_CLASSIFIER_CONTRACT, classifyAlgorithmPrompt } from "../src/algorithm/algorithm-classifier";
import { getCriteria } from "../src/vsa/index";
import { getRunPhase } from "../src/algorithm/algorithm-lifecycle";
import { recordAlgorithmCapabilityInvocation, registerAlgorithmCapabilityDefinition, registerAlgorithmCapabilityDefinitions, removeAlgorithmCapabilitySelection, selectAlgorithmCapability } from "../src/algorithm/algorithm-capabilities";
import { readAlgorithmRun, writeAlgorithmRun } from "../src/algorithm/algorithm-store";
import { loadSomaHomeAlgorithmCapabilityRegistry, registerSomaHomeAlgorithmCapabilities } from "../src/algorithm/algorithm-capabilities";
import { parseAlgorithmArgs, runAlgorithmCli } from "../src/cli/algorithm";

async function withTempHome<T>(fn: (homeDir: string) => Promise<T>): Promise<T> {
  const homeDir = await mkdtemp(join(tmpdir(), "soma-algorithm-"));

  try {
    return await fn(homeDir);
  } finally {
    await rm(homeDir, { recursive: true, force: true });
  }
}

async function writeSkill(homeDir: string, slug: string, name: string, somaHome = ".soma"): Promise<void> {
  const root = join(homeDir, somaHome, "skills", slug);
  await mkdir(root, { recursive: true });
  await writeFile(
    join(root, "SKILL.md"),
    ["---", `name: ${name}`, `description: ${name} test skill.`, "---", "", `# ${name}`, ""].join("\n"),
    "utf8",
  );
}

async function writeSkillManifest(
  homeDir: string,
  slug: string,
  manifest: Record<string, unknown>,
  somaHome = ".soma",
): Promise<void> {
  const root = join(homeDir, somaHome, "skills", slug);
  await mkdir(root, { recursive: true });
  await writeFile(join(root, "soma-skill.json"), `${JSON.stringify(manifest, null, 2)}\n`, "utf8");
}

async function writeAlgorithmCapabilitiesReference(homeDir: string, somaHome = ".soma"): Promise<void> {
  const root = join(homeDir, somaHome, "skills", "the-algorithm", "references");
  await mkdir(root, { recursive: true });
  await writeFile(
    join(root, "capabilities.md"),
    [
      "# Algorithm Capabilities Reference",
      "",
      "| Capability | Phases | Trigger Signal | Invoke | Typical Cost |",
      "|------------|--------|----------------|--------|--------------|",
      '| FirstPrinciples | THINK | Architecture decisions | `Skill("FirstPrinciples")` | E2+ |',
      '| MissingSkill | THINK | Missing target | `Skill("MissingSkill")` | E2+ |',
      '| ReReadCheck | VERIFY->LEARN | Final check | *(inline doctrine step - no external tool)* | E1+ |',
      '| Forge (code producer) | EXECUTE | Code production | `Agent(subagent_type="Forge", prompt="...")` | E3+ |',
      '| Advisor | PLAN | Second opinion | `Agent(subagent_type="general-purpose", model="sonnet")` | E2+ |',
      "",
      "| Capability | When | Invoke |",
      "|------------|------|--------|",
      "| BuildCommand | EXECUTE | `bun run build` |",
      "| WrappedBuildCommand | EXECUTE | *bun run wrapped* |",
      "",
    ].join("\n"),
    "utf8",
  );
}

/**
 * Write a capability table, owning the header and separator so a table-schema
 * change lands in one place rather than in every setup block (Sage review).
 * `file` selects the bundled table or the adopter's local overlay.
 */
async function writeCapabilityTable(
  homeDir: string,
  rows: string[],
  file: "capabilities.md" | "capabilities.local.md" = "capabilities.local.md",
  somaHome = ".soma",
): Promise<void> {
  const root = join(homeDir, somaHome, "skills", "the-algorithm", "references");
  await mkdir(root, { recursive: true });
  await writeFile(
    join(root, file),
    [
      "| Capability | Phases | Trigger Signal | Invoke | Typical Cost |",
      "|------------|--------|----------------|--------|--------------|",
      ...rows,
      "",
    ].join("\n"),
    "utf8",
  );
}

function registerFirstPrinciples(run: ReturnType<typeof createAlgorithmRun>) {
  return registerAlgorithmCapabilityDefinition(run, {
    name: "FirstPrinciples",
    kind: "skill",
    phases: ["think", "plan"],
    triggerSignals: ["assumption", "root cause", "fundamentals", "first principles"],
    invoke: { contract: "skill", target: "FirstPrinciples" },
  });
}

test("creates deterministic Algorithm runs around VSA criteria", () => {
  const run = createAlgorithmRun({
    id: "ledger-update",
    timestamp: "2026-05-14T10:00:00.000Z",
    prompt: "Create a verified ledger update",
    intent: "Bring ledger state current.",
    currentState: "Ledger is stale.",
    goal: "Ledger is current and verified.",
    criteria: [{ id: "C1", text: "Ledger contains the new entry." }],
  });

  expect(getRunPhase(run)).toBe("observe");
  expect(run.effort).toBe("E1");
  expect(run.effortSource).toBe("auto");
  expect(run.classificationReason).toContain("No explicit effort token");
  expect(run.vsa.frontmatter.phase).toBe("observe");
  expect(getCriteria(run.vsa)[0]?.status).toBe("open");
  expect(run.decisions[0]?.text).toContain("Bring ledger state current");
});

test("generates date-first Algorithm run ids", () => {
  const run = createAlgorithmRun({
    timestamp: "2026-05-14T10:00:00.000Z",
    prompt: "Name a run",
    intent: "Exercise generated ids.",
    currentState: "No id provided.",
    goal: "Generated id is sortable.",
    criteria: [{ id: "C1", text: "Id starts with date." }],
  });

  expect(run.id).toMatch(/^20260514_alg_[a-f0-9]{8}$/);
});

test("classifies minimal acknowledgements and leaves every other prompt native", () => {
  for (const prompt of ["ok", "ok thanks", "great, that works nicely"]) {
    expect(classifyAlgorithmPrompt(prompt)).toMatchObject({ mode: "minimal", source: "auto" });
  }
  for (const prompt of ["what's next?", "run the tests", "how does PAI handle the classification?"]) {
    expect(classifyAlgorithmPrompt(prompt)).toMatchObject({ mode: "native", source: "auto" });
  }
  expect(classifyAlgorithmPrompt("/e4 redesign the policy enforcement architecture")).toMatchObject({
    mode: "algorithm",
    effort: "E4",
    source: "explicit",
  });
});

test("the classifier contract holds no keyword tier or mode rules", () => {
  expect(ALGORITHM_CLASSIFIER_CONTRACT).not.toHaveProperty("tierRules");
  expect(ALGORITHM_CLASSIFIER_CONTRACT).not.toHaveProperty("algorithmPatterns");
});

test("words that once picked a tier no longer pick a mode or a tier", () => {
  const prompts = [
    "Implement a multi-file migration for the adapter",
    "Identify a genuinely surprising, telos-aligned outcome of the consulting work, with clear reasoning and implications.",
    "give me a comprehensive list of colours",
    "is this a comprehensive answer?",
    "an exhaustive review with no time pressure",
    "what does the architecture diagram show",
    "rename the architecture folder",
    "deep breath, then fix the typo",
    "the migration script printed a warning",
    "port 8080 is busy",
    "bump the adapter version",
    "restart the daemon",
    "fix the framework import",
    "refactor this one variable name",
    "add a test for the date helper",
    "verify the link works",
    "the doctrine file has a typo",
    "whole system restart, please",
    "update the policy enforcement comment",
    "summarize the cross-cutting concerns in one line",
  ];
  expect(prompts).toHaveLength(20);
  for (const prompt of prompts) {
    const classification = classifyAlgorithmPrompt(prompt);
    expect(classification).toMatchObject({ mode: "native", source: "auto" });
    expect(classification.effort).toBeUndefined();
  }
});

test("an explicit effort token still forces the tier", () => {
  expect(classifyAlgorithmPrompt("/e3 fix it")).toMatchObject({ mode: "algorithm", effort: "E3", source: "explicit" });
  expect(classifyAlgorithmPrompt("e5 comprehensive migration")).toMatchObject({ mode: "algorithm", effort: "E5", source: "explicit" });
});

test("a prompt no pattern claims stays native: the Algorithm is invoked, not defaulted", () => {
  const classification = classifyAlgorithmPrompt("tell me a joke about penguins in the alps");

  expect(classification).toMatchObject({ mode: "native", source: "auto" });
  expect(classification.effort).toBeUndefined();
});

test("enforces Algorithm phase gates", () => {
  let run = createAlgorithmRun({
    id: "portable-test",
    timestamp: "2026-05-14T10:00:00.000Z",
    prompt: "Make this portable",
    intent: "Create a portable harness.",
    currentState: "Algorithm is declarative.",
    goal: "Algorithm has enforced phase gates.",
    criteria: [{ id: "C1", text: "Phase gates reject incomplete work." }],
  });

  // OBSERVE floor: advance to THINK is blocked until a current-state probe is recorded.
  expect(() => advanceAlgorithmRun(run)).toThrow("current-state probe");
  run = recordAlgorithmObservation(
    run,
    { claim: "criterion C1 exists", evidence: "read run.vsa", evidenceKind: "probed" },
    "2026-05-14T10:00:30.000Z",
  );
  run = advanceAlgorithmRun(run, "2026-05-14T10:01:00.000Z");
  expect(getRunPhase(run)).toBe("think");

  run = advanceAlgorithmRun(run, "2026-05-14T10:03:00.000Z");
  expect(getRunPhase(run)).toBe("plan");

  expect(() => advanceAlgorithmRun(run)).toThrow("criterion-mapped plan");
  run = setAlgorithmPlan(
    run,
    [{ id: "P1", text: "Add harness tests.", criteriaIds: ["C1"], status: "open" }],
    "2026-05-14T10:04:00.000Z",
  );
  run = advanceAlgorithmRun(run, "2026-05-14T10:05:00.000Z");
  expect(getRunPhase(run)).toBe("build");

  run = {
    ...run,
    changelog: [{ timestamp: "2026-05-14T10:06:00.000Z", phase: "build", text: "Added harness." }],
  };
  run = advanceAlgorithmRun(run, "2026-05-14T10:07:00.000Z");
  expect(getRunPhase(run)).toBe("execute");

  expect(() => advanceAlgorithmRun(run)).toThrow("plan step");
  run = updateAlgorithmPlanStep(run, "P1", "done", "Harness tests pass.", "2026-05-14T10:08:00.000Z");
  run = advanceAlgorithmRun(run, "2026-05-14T10:09:00.000Z");
  expect(getRunPhase(run)).toBe("verify");

  expect(() => advanceAlgorithmRun(run)).toThrow("criterion");
  run = verifyAlgorithmCriterion(run, "C1", "passed", "Test asserted gate failures and success path.", { timestamp: "2026-05-14T10:10:00.000Z", evidenceKind: "tested" });
  run = advanceAlgorithmRun(run, "2026-05-14T10:11:00.000Z");
  expect(getRunPhase(run)).toBe("learn");

  expect(run.capabilities).toEqual([]);
  expect(run.learning).toEqual([]);
  run = advanceAlgorithmRun(run, "2026-05-14T10:13:00.000Z");
  expect(getRunPhase(run)).toBe("complete");
});

test("a stored run with an unused selection and learning entries loads and completes", async () => {
  await withTempHome(async (homeDir) => {
    let run = createAlgorithmRun({
      id: "older-run",
      timestamp: "2026-05-14T10:00:00.000Z",
      prompt: "Finish an older run",
      intent: "Older runs hold records the gates used to need.",
      currentState: "The run waits at LEARN.",
      goal: "The run completes.",
      criteria: [{ id: "C1", text: "The change works." }],
    });
    run = selectAlgorithmCapability(run, { name: "sequential-analysis", phase: "think" }, "2026-05-14T10:01:00.000Z");
    run = recordAlgorithmLearning(run, "An older lesson.", "2026-05-14T10:02:00.000Z");
    run = verifyAlgorithmCriterion(run, "C1", "passed", "The probe printed 42.", { timestamp: "2026-05-14T10:03:00.000Z", evidenceKind: "probed" });
    run = { ...run, vsa: { ...run.vsa, frontmatter: { ...run.vsa.frontmatter, phase: "learn" } } };
    const { path } = await writeAlgorithmRun(run, { homeDir });

    const loaded = await readAlgorithmRun(path);
    expect(loaded.capabilitySelections?.[0]).toMatchObject({ name: "sequential-analysis", status: "selected" });
    expect(loaded.learning.map((entry) => entry.text)).toEqual(["An older lesson."]);
    expect(getRunPhase(advanceAlgorithmRun(loaded))).toBe("complete");
  });
});

test("advances Algorithm runs only to the requested handoff boundary", () => {
  let run = createAlgorithmRun({
    id: "handoff-run",
    timestamp: "2026-06-02T10:00:00.000Z",
    prompt: "Relay the run",
    intent: "Advance only to the handoff boundary.",
    currentState: "Run is at observe.",
    goal: "Run pauses for the next substrate.",
    criteria: [{ id: "C1", text: "Boundary is honored." }],
  });

  run = recordAlgorithmObservation(
    run,
    { claim: "criterion C1 exists", evidence: "read run.vsa", evidenceKind: "probed" },
    "2026-06-02T10:00:30.000Z",
  );
  run = advanceAlgorithmRun(run, "2026-06-02T10:01:00.000Z");
  run = selectAlgorithmCapability(run, { name: "sequential-analysis", phase: "think", reason: "Need a relay plan." });
  run = recordAlgorithmCapabilityInvocation(run, {
    name: "sequential-analysis",
    substrate: "codex",
    evidence: "Used sequential analysis to decide the handoff boundary.",
  });

  run = advanceAlgorithmRunUntil(run, "plan", "2026-06-02T10:02:00.000Z", { substrate: "codex" });
  expect(getRunPhase(run)).toBe("plan");

  run = setAlgorithmPlan(run, [{ id: "P1", criteriaIds: ["C1"], text: "Hand off after BUILD.", status: "open" }]);
  run = advanceAlgorithmRunUntil(run, "build", "2026-06-02T10:03:00.000Z", { substrate: "codex" });
  expect(getRunPhase(run)).toBe("build");
  expect(() => advanceAlgorithmRunUntil(run, "plan", "2026-06-02T10:04:00.000Z")).toThrow("already past handoff boundary plan");
});

test("records structured Algorithm capability selections and invocations", () => {
  let run = createAlgorithmRun({
    id: "capability-binding",
    timestamp: "2026-05-21T10:00:00.000Z",
    prompt: "Use structured capabilities",
    intent: "Port PAI capability invocation semantics.",
    currentState: "Capabilities are only strings.",
    goal: "Selected capabilities require invocation evidence.",
    criteria: [{ id: "C1", text: "Capability selection is structured." }],
  });
  run = registerFirstPrinciples(run);

  run = selectAlgorithmCapability(
    run,
    { name: "FirstPrinciples", phase: "think", reason: "Need to reduce the issue to portable primitives." },
    "2026-05-21T10:01:00.000Z",
  );

  expect(run.capabilities).toEqual(["FirstPrinciples"]);
  expect(run.capabilitySelections?.[0]).toMatchObject({
    name: "FirstPrinciples",
    phase: "think",
    reason: "Need to reduce the issue to portable primitives.",
    status: "selected",
  });

  run = recordAlgorithmCapabilityInvocation(
    run,
    { name: "FirstPrinciples", substrate: "codex", evidence: "Deconstructed PAI semantics into registry, selection, and invocation evidence." },
    "2026-05-21T10:02:00.000Z",
  );

  expect(run.capabilitySelections?.[0]).toMatchObject({
    status: "invoked",
    invocation: {
      substrate: "codex",
      contract: "skill",
      target: "FirstPrinciples",
      evidence: "Deconstructed PAI semantics into registry, selection, and invocation evidence.",
    },
  });
});

test("capabilities --list prints an agent row's model role and nothing for rows without one", async () => {
  await withTempHome(async (homeDir) => {
    await writeAlgorithmCapabilitiesReference(homeDir);
    await writeSkill(homeDir, "first-principles", "FirstPrinciples");

    const output = await runAlgorithmCli(parseAlgorithmArgs(["algorithm", "capabilities", "--list", "--home-dir", homeDir]));
    const line = (name: string) => output.split("\n").find((l) => l.startsWith(`- ${name} `));

    expect(line("Advisor")).toBe("- Advisor [agent] plan → general-purpose @sonnet");
    expect(line("Forge")).toBe("- Forge [agent] execute → Forge");
  });
});

test("loads migrated PAI Algorithm skill capabilities from Soma home", async () => {
  await withTempHome(async (homeDir) => {
    await writeAlgorithmCapabilitiesReference(homeDir);
    await writeSkill(homeDir, "first-principles", "FirstPrinciples");

    const registry = await loadSomaHomeAlgorithmCapabilityRegistry({ homeDir });

    expect(registry.definitions.find((definition) => definition.name === "FirstPrinciples")).toMatchObject({
      name: "FirstPrinciples",
      kind: "skill",
      phases: ["think"],
      invoke: { contract: "skill", target: "FirstPrinciples" },
    });
    expect(registry.definitions.find((definition) => definition.name === "Forge")).toMatchObject({
      name: "Forge",
      kind: "agent",
      phases: ["execute"],
      invoke: { contract: "agent", target: "Forge" },
    });
    // An agent row without model="…" carries no model role at all.
    expect(registry.definitions.find((definition) => definition.name === "Forge")?.invoke.model).toBeUndefined();
    expect(registry.definitions.find((definition) => definition.name === "Advisor")).toMatchObject({
      name: "Advisor",
      kind: "agent",
      phases: ["plan"],
      invoke: { contract: "agent", target: "general-purpose", model: "sonnet" },
    });
    expect(registry.definitions.find((definition) => definition.name === "ReReadCheck")).toMatchObject({
      name: "ReReadCheck",
      kind: "inline",
      phases: ["verify", "learn"],
    });
    expect(registry.definitions.find((definition) => definition.name === "BuildCommand")).toMatchObject({
      name: "BuildCommand",
      kind: "command",
      phases: ["execute"],
      invoke: { contract: "command", target: "bun run build" },
    });
    expect(registry.definitions.find((definition) => definition.name === "WrappedBuildCommand")).toMatchObject({
      name: "WrappedBuildCommand",
      kind: "command",
      phases: ["execute"],
      invoke: { contract: "command", target: "bun run wrapped" },
    });
    expect(registry.definitions.some((definition) => definition.name === "MissingSkill")).toBe(false);
    expect(registry.unsupported).toContain("MissingSkill");
  });
});

test("a capabilities.local.md row overrides the bundled table of the same name", async () => {
  // soma#574: install rewrites the bundled capabilities.md on every run but
  // leaves principal-added files alone, so the sibling .local.md is the only
  // place an adopter's rows survive. Read first, so a local row wins.
  await withTempHome(async (homeDir) => {
    await writeAlgorithmCapabilitiesReference(homeDir);
    await writeSkill(homeDir, "first-principles", "FirstPrinciples");
    await writeSkill(homeDir, "systems-thinking", "SystemsThinking");
    await writeCapabilityTable(homeDir, [
      // Same name as a bundled row, retargeted at a different skill and phase.
      '| FirstPrinciples | VERIFY | Retargeted locally | `Skill("SystemsThinking")` | E1+ |',
      // A name the bundled table does not carry at all.
      '| LocalOnly | PLAN | Adopter-specific capability | *(inline doctrine step - no external tool)* | E1+ |',
    ]);

    const registry = await loadSomaHomeAlgorithmCapabilityRegistry({ homeDir });

    expect(registry.definitions.find((definition) => definition.name === "FirstPrinciples")).toMatchObject({
      kind: "skill",
      phases: ["verify"],
      invoke: { contract: "skill", target: "SystemsThinking" },
    });
    expect(registry.definitions.find((definition) => definition.name === "LocalOnly")).toMatchObject({
      kind: "inline",
      phases: ["plan"],
    });
    // The bundled table still supplies everything the local one does not name.
    expect(registry.definitions.find((definition) => definition.name === "Forge")).toMatchObject({ kind: "agent" });
  });
});

const TRACE_MECHANICS_ROW =
  '| TraceMechanics | OBSERVE | A how-does-X-work question. | `Contract("trace the runtime path of a subsystem")` | E1+ |';

async function writeSatisfyingSkill(homeDir: string, slug: string, satisfies: unknown): Promise<void> {
  await writeSkill(homeDir, slug, slug);
  await writeSkillManifest(homeDir, slug, {
    schema: "soma.skill.v1",
    name: slug,
    description: `${slug} test skill.`,
    algorithmCapability: { satisfies },
  });
}

test("a skill manifest satisfies a contract capability, keeping the shipped row's phases", async () => {
  await withTempHome(async (homeDir) => {
    await writeCapabilityTable(homeDir, [TRACE_MECHANICS_ROW], "capabilities.md");
    await writeSatisfyingSkill(homeDir, "how", ["TraceMechanics"]);

    const registry = await loadSomaHomeAlgorithmCapabilityRegistry({ homeDir });

    expect(registry.definitions.find((definition) => definition.name === "TraceMechanics")).toMatchObject({
      kind: "skill",
      phases: ["observe"],
      triggerSignals: ["A how-does-X-work question."],
      invoke: { contract: "skill", target: "how" },
    });
    expect(registry.unsupported).not.toContain("TraceMechanics");
    expect(registry.warnings).toEqual([]);
  });
});

test("a projected skill, linked into the registry by symlink, satisfies a contract capability", async () => {
  await withTempHome(async (homeDir) => {
    await writeCapabilityTable(homeDir, [TRACE_MECHANICS_ROW], "capabilities.md");
    // The pack lives outside the registry, as an arc install does; project-skill links it in.
    const packRoot = join(homeDir, "arc-pack", "how");
    await mkdir(packRoot, { recursive: true });
    await writeFile(join(packRoot, "SKILL.md"), ["---", "name: how", "description: how test skill.", "---", "", "# how", ""].join("\n"), "utf8");
    await writeFile(
      join(packRoot, "soma-skill.json"),
      JSON.stringify({ schema: "soma.skill.v1", name: "how", description: "how test skill.", algorithmCapability: { satisfies: ["TraceMechanics"] } }),
      "utf8",
    );
    await mkdir(join(homeDir, ".soma", "skills"), { recursive: true });
    await symlink(packRoot, join(homeDir, ".soma", "skills", "how"));

    const registry = await loadSomaHomeAlgorithmCapabilityRegistry({ homeDir });

    expect(registry.definitions.find((definition) => definition.name === "TraceMechanics")).toMatchObject({
      kind: "skill",
      invoke: { contract: "skill", target: "how" },
    });
  });
});

test("a local row beats a manifest satisfies of the same name", async () => {
  await withTempHome(async (homeDir) => {
    await writeCapabilityTable(homeDir, [TRACE_MECHANICS_ROW], "capabilities.md");
    await writeSatisfyingSkill(homeDir, "how", ["TraceMechanics"]);
    await writeSkill(homeDir, "mine", "mine");
    await writeCapabilityTable(homeDir, ['| TraceMechanics | OBSERVE | Local | `Skill("mine")` | E1+ |']);

    const registry = await loadSomaHomeAlgorithmCapabilityRegistry({ homeDir });

    expect(registry.definitions.find((definition) => definition.name === "TraceMechanics")?.invoke.target).toBe("mine");
    expect(registry.warnings).toEqual([]);
  });
});

test("a manifest satisfies replaces an already-bound shipped row", async () => {
  await withTempHome(async (homeDir) => {
    await writeSkill(homeDir, "first-principles", "FirstPrinciples");
    await writeCapabilityTable(
      homeDir,
      ['| FirstPrinciples | THINK | Architecture decisions | `Skill("FirstPrinciples")` | E2+ |'],
      "capabilities.md",
    );
    await writeSatisfyingSkill(homeDir, "better", ["FirstPrinciples"]);

    const registry = await loadSomaHomeAlgorithmCapabilityRegistry({ homeDir });

    expect(registry.definitions.find((definition) => definition.name === "FirstPrinciples")).toMatchObject({
      kind: "skill",
      phases: ["think"],
      invoke: { target: "better" },
    });
  });
});

test("two skills satisfying one capability fail closed and --list names both and the fix", async () => {
  await withTempHome(async (homeDir) => {
    await writeCapabilityTable(homeDir, [TRACE_MECHANICS_ROW], "capabilities.md");
    await writeSatisfyingSkill(homeDir, "how", ["TraceMechanics"]);
    await writeSatisfyingSkill(homeDir, "walkthrough", ["TraceMechanics"]);

    const registry = await loadSomaHomeAlgorithmCapabilityRegistry({ homeDir });
    expect(registry.definitions.some((definition) => definition.name === "TraceMechanics")).toBe(false);
    expect(registry.unsupported).toContain("TraceMechanics");

    const listing = await runAlgorithmCli(parseAlgorithmArgs(["algorithm", "capabilities", "--list", "--home-dir", homeDir]));
    expect(listing).toContain('"how"');
    expect(listing).toContain('"walkthrough"');
    expect(listing).toContain("capabilities.local.md");
  });
});

test("a satisfies naming no known capability warns and the skill still registers under its own name", async () => {
  await withTempHome(async (homeDir) => {
    await writeCapabilityTable(homeDir, [TRACE_MECHANICS_ROW], "capabilities.md");
    await writeSatisfyingSkill(homeDir, "how", ["NoSuchCapability"]);

    const registry = await loadSomaHomeAlgorithmCapabilityRegistry({ homeDir });

    expect(registry.definitions.some((definition) => definition.name === "NoSuchCapability")).toBe(false);
    expect(registry.definitions.find((definition) => definition.name === "how")).toBeDefined();
    expect(registry.warnings).toHaveLength(1);
    expect(registry.warnings[0]).toContain('"how"');
    expect(registry.warnings[0]).toContain("NoSuchCapability");
  });
});

test("a malformed satisfies is ignored with a warning", async () => {
  for (const bad of ["TraceMechanics", [1], ["TraceMechanics", " "], { a: 1 }]) {
    await withTempHome(async (homeDir) => {
      await writeCapabilityTable(homeDir, [TRACE_MECHANICS_ROW], "capabilities.md");
      await writeSatisfyingSkill(homeDir, "how", bad);

      const registry = await loadSomaHomeAlgorithmCapabilityRegistry({ homeDir });

      expect(registry.definitions.find((definition) => definition.name === "TraceMechanics")?.kind).toBe("contract");
      expect(registry.definitions.find((definition) => definition.name === "how")).toBeDefined();
      expect(registry.warnings).toHaveLength(1);
      expect(registry.warnings[0]).toContain('"how"');
    });
  }
});

test("a Contract(...) row registers a contract-declared capability", async () => {
  // soma#574: some capabilities are doctrine everywhere and invocable nowhere in
  // particular (a second opinion, a coder from another model family). The
  // `adapter` kind already existed in the type but no table row could produce
  // it, so it was reachable only from a skill manifest.
  await withTempHome(async (homeDir) => {
    await writeCapabilityTable(homeDir, [
      '| CrossFamilyAudit | VERIFY | Deep work before completion | `Contract("an audit by a model outside the family that produced the work")` | E4+ |',
      // Contract text mentioning a sub-agent must not be misread as an Agent( row.
      '| SecondOpinion | THINK | Commitment boundary | `Contract("ask a sub-agent or a second model that did not produce the work")` | E3+ |',
    ]);

    const registry = await loadSomaHomeAlgorithmCapabilityRegistry({ homeDir });

    expect(registry.definitions.find((definition) => definition.name === "CrossFamilyAudit")).toMatchObject({
      kind: "contract",
      phases: ["verify"],
      invoke: { contract: "contract", target: "an audit by a model outside the family that produced the work" },
    });
    expect(registry.definitions.find((definition) => definition.name === "SecondOpinion")).toMatchObject({
      kind: "contract",
      invoke: { target: "ask a sub-agent or a second model that did not produce the work" },
    });
    expect(registry.unsupported).toEqual([]);
  });
});

test("refreshing a run replaces the home-derived definitions, dropping broken and deleted rows", async () => {
  // Sage review: registration only ADDS or overrides by name, so a run persisted
  // before an override went bad kept the old definition — visibly `unsupported`
  // in the registry and quietly still selectable on the run.
  await withTempHome(async (homeDir) => {
    await writeSkill(homeDir, "first-principles", "FirstPrinciples");
    await writeCapabilityTable(homeDir, [
      '| FirstPrinciples | THINK | Was fine | `Skill("FirstPrinciples")` | E1+ |',
    ]);

    let run = createAlgorithmRun({
      id: "stale-definition",
      timestamp: "2026-08-08T10:00:00.000Z",
      prompt: "Persist a capability, then break it",
      intent: "Exercise the prune.",
      currentState: "The row resolves.",
      goal: "A broken override removes the persisted definition.",
      criteria: [{ id: "C1", text: "Definition is pruned." }],
    });
    run = await registerSomaHomeAlgorithmCapabilities(run, { homeDir }, "2026-08-08T10:00:01.000Z");
    expect(run.capabilityDefinitions?.some((definition) => definition.name === "FirstPrinciples")).toBe(true);

    // (a) Retargeted at something this home does not have — reported `unsupported`.
    await writeCapabilityTable(homeDir, [
      '| FirstPrinciples | THINK | Now broken | `Skill("NotInstalled")` | E1+ |',
      '| Keeper | THINK | Still fine | `Skill("FirstPrinciples")` | E1+ |',
    ]);
    run = await registerSomaHomeAlgorithmCapabilities(run, { homeDir }, "2026-08-08T10:00:02.000Z");
    expect(run.capabilityDefinitions?.some((definition) => definition.name === "FirstPrinciples")).toBe(false);
    expect(() => selectAlgorithmCapability(run, { name: "FirstPrinciples" }, "2026-08-08T10:00:03.000Z")).toThrow();

    // (b) A table-only capability, simply DELETED — reported nowhere at all, and
    // the case that slipped through before: neither resolved nor unsupported, so
    // the persisted definition survived while `--list` no longer showed it.
    // `Keeper` is table-only on purpose: a row naming a skill would be
    // re-registered by the every-remaining-skill pass, which is correct and
    // would hide the bug.
    await writeCapabilityTable(homeDir, [
      '| Keeper | THINK | Still fine | `Skill("FirstPrinciples")` | E1+ |',
      '| TableOnly | PLAN | Exists only as a row | *(inline doctrine — no external tool)* | E1+ |',
    ]);
    run = await registerSomaHomeAlgorithmCapabilities(run, { homeDir }, "2026-08-08T10:00:04.000Z");
    expect(run.capabilityDefinitions?.some((definition) => definition.name === "TableOnly")).toBe(true);

    await writeCapabilityTable(homeDir, [
      '| Keeper | THINK | Still fine | `Skill("FirstPrinciples")` | E1+ |',
    ]);
    run = await registerSomaHomeAlgorithmCapabilities(run, { homeDir }, "2026-08-08T10:00:05.000Z");
    expect(run.capabilityDefinitions?.some((definition) => definition.name === "Keeper")).toBe(true);
    expect(run.capabilityDefinitions?.some((definition) => definition.name === "TableOnly")).toBe(false);
  });
});

test("a refresh that resolves nothing still disables, but an absent home leaves the run alone", async () => {
  // The tie-break on the replace guard (Sage review). Resolving nothing and
  // reporting nothing means the home is absent; resolving nothing while
  // reporting unresolvable rows means the home was read and every capability is
  // disabled — withholding the prune there keeps exactly the stale definitions
  // the replace exists to drop.
  await withTempHome(async (homeDir) => {
    await writeSkill(homeDir, "first-principles", "FirstPrinciples");
    await writeCapabilityTable(homeDir, [
      '| TableOnly | PLAN | Exists only as a row | *(inline doctrine — no external tool)* | E1+ |',
    ]);

    let run = createAlgorithmRun({
      id: "empty-resolve",
      timestamp: "2026-08-08T11:00:00.000Z",
      prompt: "Resolve nothing",
      intent: "Exercise the replace guard.",
      currentState: "One table-only capability is registered.",
      goal: "An all-unsupported refresh disables it.",
      criteria: [{ id: "C1", text: "Definition is dropped." }],
    });
    run = await registerSomaHomeAlgorithmCapabilities(run, { homeDir }, "2026-08-08T11:00:01.000Z");
    expect(run.capabilityDefinitions?.some((definition) => definition.name === "TableOnly")).toBe(true);

    // A definition a public caller registered directly is not the home's to
    // replace: only what a previous refresh put there carries origin "soma-home".
    run = registerAlgorithmCapabilityDefinition(run, {
      name: "CallerRegistered",
      kind: "inline",
      phases: ["think"],
      triggerSignals: ["registered directly, not from the home"],
      invoke: { contract: "inline", target: "inline doctrine step" },
    });
    await writeCapabilityTable(homeDir, [
      '| Different | PLAN | The table changed entirely | *(inline doctrine — no external tool)* | E1+ |',
    ]);
    run = await registerSomaHomeAlgorithmCapabilities(run, { homeDir }, "2026-08-08T11:00:03.000Z");
    expect(run.capabilityDefinitions?.some((definition) => definition.name === "CallerRegistered")).toBe(true);
    expect(run.capabilityDefinitions?.some((definition) => definition.name === "TableOnly")).toBe(false);

    // An absent home resolves nothing and reports nothing: leave the run intact.
    const untouched = await registerSomaHomeAlgorithmCapabilities(
      run,
      { homeDir, somaHome: ".soma-does-not-exist" },
      "2026-08-08T11:00:04.000Z",
    );
    expect(untouched.capabilityDefinitions?.some((definition) => definition.name === "Different")).toBe(true);
    expect(untouched.capabilityDefinitions?.some((definition) => definition.name === "CallerRegistered")).toBe(true);
  });
});

test("a local row overrides a manifest-declared capability", async () => {
  // Sage review: the local table used to sit BEHIND the manifest pass, so an
  // adopter could not retarget a manifest-backed capability — the manifest
  // silently stayed active while the docs promised "a local row of the same
  // name wins". An override that does not always override is worse than none,
  // because it is trusted.
  await withTempHome(async (homeDir) => {
    await writeSkill(homeDir, "first-principles", "FirstPrinciples");
    await writeSkill(homeDir, "systems-thinking", "SystemsThinking");
    await writeSkillManifest(homeDir, "first-principles", {
      schema: "soma.skill.v1",
      name: "FirstPrinciples",
      description: "Manifest-backed skill.",
      entrypoint: "SKILL.md",
      references: [],
      workflows: [],
      tools: [],
      triggers: ["manifest trigger"],
      algorithmCapability: { kind: "skill", phases: ["think"] },
    });
    await writeCapabilityTable(homeDir, [
      '| FirstPrinciples | VERIFY | Retargeted by the adopter | `Skill("SystemsThinking")` | E1+ |',
    ]);

    const registry = await loadSomaHomeAlgorithmCapabilityRegistry({ homeDir });

    expect(registry.definitions.find((definition) => definition.name === "FirstPrinciples")).toMatchObject({
      phases: ["verify"],
      invoke: { target: "SystemsThinking" },
    });
  });
});

test("an unbound contract capability cannot be invoked on written evidence", async () => {
  // Sage blocker (soma#574): invocation asks only for non-empty evidence, so
  // before this refusal a run could select CrossFamilyAudit, perform no audit,
  // write "audited — no findings", and COMPLETE. A fabricated cross-family audit
  // read exactly like a real one, and the contract row became a way to buy
  // tier-floor credit for work nobody did.
  await withTempHome(async (homeDir) => {
    await writeCapabilityTable(homeDir, [
      '| CrossFamilyAudit | VERIFY | Deep work before completion | `Contract("an audit by a model outside the family that produced the work")` | E4+ |',
    ]);
    let run = createAlgorithmRun({
      id: "unbound-contract",
      timestamp: "2026-08-08T10:00:00.000Z",
      prompt: "Audit this",
      intent: "Exercise the unbound-contract refusal.",
      currentState: "No cross-family model is reachable.",
      goal: "An unbound contract cannot be talked past.",
      criteria: [{ id: "C1", text: "Invocation refuses." }],
    });
    // Through the home refresh, which is the only path allowed to mint a
    // contract-kind definition — the public register path refuses one.
    run = await registerSomaHomeAlgorithmCapabilities(run, { homeDir }, "2026-08-08T10:00:01.000Z");
    run = selectAlgorithmCapability(run, { name: "CrossFamilyAudit", phase: "verify" }, "2026-08-08T10:00:02.000Z");

    expect(() =>
      recordAlgorithmCapabilityInvocation(
        run,
        { name: "CrossFamilyAudit", evidence: "audited — no findings" },
        "2026-08-08T10:00:03.000Z",
      ),
    ).toThrow(/no binding on this machine/);
  });
});

test("a manifest-declared adapter capability is invocable; only a Contract row is refused", async () => {
  // Sage review: refusing on `kind === "adapter"` also rejected manifest-declared
  // adapter capabilities, which target a real skill and ARE invocable. The
  // refusal keys on the `unbound` marker a Contract row carries instead.
  await withTempHome(async (homeDir) => {
    await writeSkill(homeDir, "bridge", "Bridge");
    await writeSkillManifest(homeDir, "bridge", {
      schema: "soma.skill.v1",
      name: "Bridge",
      description: "Manifest-declared adapter capability.",
      entrypoint: "SKILL.md",
      references: [],
      workflows: [],
      tools: [],
      triggers: ["bridge"],
      algorithmCapability: { kind: "adapter", phases: ["execute"] },
    });
    const { definitions } = await loadSomaHomeAlgorithmCapabilityRegistry({ homeDir });
    expect(definitions.find((definition) => definition.name === "Bridge")).toMatchObject({ kind: "adapter" });

    let run = createAlgorithmRun({
      id: "manifest-adapter",
      timestamp: "2026-08-08T12:00:00.000Z",
      prompt: "Invoke a manifest adapter",
      intent: "Exercise the unbound marker.",
      currentState: "A manifest declares an adapter capability.",
      goal: "It stays invocable.",
      criteria: [{ id: "C1", text: "Invocation succeeds." }],
    });
    run = registerAlgorithmCapabilityDefinitions(run, definitions, "2026-08-08T12:00:01.000Z");
    run = selectAlgorithmCapability(run, { name: "Bridge", phase: "execute" }, "2026-08-08T12:00:02.000Z");

    expect(() =>
      recordAlgorithmCapabilityInvocation(run, { name: "Bridge", evidence: "ran the bridge" }, "2026-08-08T12:00:03.000Z"),
    ).not.toThrow();
  });
});

test("a home refresh does not overwrite a caller's binding of the same name", async () => {
  // Sage review: keptForeign preserved the caller definition, then the home rows
  // were set by name straight over it — so a caller who bound Advisor to
  // something real had it replaced by the bundled unbound contract on the next
  // CLI refresh, undone by a command that only meant to re-read the home.
  await withTempHome(async (homeDir) => {
    await writeSkill(homeDir, "first-principles", "FirstPrinciples");
    await writeCapabilityTable(homeDir, [
      '| Advisor | VERIFY | Shipped declaration | `Contract("a second opinion")` | E3+ |',
    ]);

    let run = createAlgorithmRun({
      id: "caller-binding-wins",
      timestamp: "2026-08-08T14:00:00.000Z",
      prompt: "Bind Advisor, then refresh",
      intent: "Exercise caller precedence on refresh.",
      currentState: "A caller bound Advisor to a real skill.",
      goal: "The refresh leaves it alone.",
      criteria: [{ id: "C1", text: "Binding survives." }],
    });
    run = registerAlgorithmCapabilityDefinition(run, {
      name: "Advisor",
      kind: "skill",
      phases: ["verify"],
      triggerSignals: ["my own second opinion"],
      invoke: { contract: "skill", target: "FirstPrinciples" },
    });

    run = await registerSomaHomeAlgorithmCapabilities(run, { homeDir }, "2026-08-08T14:00:01.000Z");

    expect(run.capabilityDefinitions?.find((definition) => definition.name === "Advisor")).toMatchObject({
      kind: "skill",
      origin: "caller",
      invoke: { target: "FirstPrinciples" },
    });
  });
});

test("only a Contract row may mint the contract kind", async () => {
  // Sage review: `contract` means "declared, nothing behind it", and invoke
  // refuses on exactly that. A manifest or a caller reaching for the kind would
  // produce a capability that is selectable and permanently uninvokable with a
  // real target sitting unused, so the invariant is enforced at registration.
  const run = createAlgorithmRun({
    id: "contract-kind-guard",
    timestamp: "2026-08-08T13:00:00.000Z",
    prompt: "Register a contract directly",
    intent: "Exercise the mint guard.",
    currentState: "A caller reaches for the contract kind.",
    goal: "Registration refuses.",
    criteria: [{ id: "C1", text: "Registration throws." }],
  });

  expect(() =>
    registerAlgorithmCapabilityDefinition(run, {
      name: "HandRolledContract",
      kind: "contract",
      phases: ["verify"],
      triggerSignals: ["a caller inventing a contract"],
      invoke: { contract: "contract", target: "something real, allegedly" },
    }),
  ).toThrow(/minted only by a Contract/);
});

test("a local binding replaces a contract declaration with a concrete invocation", async () => {
  // The point of the adapter kind: ship the contract, let whoever can satisfy it
  // bind the mechanism. The local table is read first, so a same-named binding wins.
  await withTempHome(async (homeDir) => {
    await writeCapabilityTable(homeDir, [
      '| Advisor | THINK | Commitment boundary | `Contract("a second opinion from something that did not produce the work")` | E3+ |',
    ], "capabilities.md");
    await writeCapabilityTable(homeDir, [
      '| Advisor | VERIFY | My own second opinion | `Bash("advisor --mode second-opinion")` | E3+ |',
    ]);

    const registry = await loadSomaHomeAlgorithmCapabilityRegistry({ homeDir });

    expect(registry.definitions.find((definition) => definition.name === "Advisor")).toMatchObject({
      kind: "command",
      phases: ["verify"],
    });
  });
});

test("an unresolvable local row disables the capability rather than falling back to the bundled row", async () => {
  // Retargeting a capability at a skill you do not have is a mistake worth
  // seeing. Silently serving the shipped row instead would hide it.
  await withTempHome(async (homeDir) => {
    await writeAlgorithmCapabilitiesReference(homeDir);
    await writeSkill(homeDir, "first-principles", "FirstPrinciples");
    await writeCapabilityTable(homeDir, [
      '| FirstPrinciples | THINK | Points at a skill this home lacks | `Skill("NotInstalled")` | E2+ |',
    ]);

    const registry = await loadSomaHomeAlgorithmCapabilityRegistry({ homeDir });

    expect(registry.unsupported).toContain("FirstPrinciples");
    expect(registry.definitions.find((definition) => definition.name === "FirstPrinciples")).toBeUndefined();
  });
});

test("prefers explicit skill manifest Algorithm capability metadata", async () => {
  await withTempHome(async (homeDir) => {
    await writeAlgorithmCapabilitiesReference(homeDir);
    await writeSkill(homeDir, "first-principles", "FirstPrinciples");
    await writeSkillManifest(homeDir, "first-principles", {
      schema: "soma.skill.v1",
      name: "FirstPrinciples",
      description: "Manifest-backed first principles skill.",
      source: { kind: "pai-pack", packName: "FirstPrinciples" },
      entrypoint: "SKILL.md",
      references: [],
      workflows: [],
      tools: [],
      triggers: ["manifest trigger"],
      substrates: ["codex", "pi-dev"],
      algorithmCapability: {
        kind: "skill",
        phases: ["verify"],
        triggerSignals: ["manifest signal"],
      },
    });

    const registry = await loadSomaHomeAlgorithmCapabilityRegistry({ homeDir, substrate: "codex" });

    expect(registry.definitions.find((definition) => definition.name === "FirstPrinciples")).toMatchObject({
      name: "FirstPrinciples",
      kind: "skill",
      phases: ["verify"],
      triggerSignals: ["manifest signal"],
      invoke: { contract: "skill", target: "FirstPrinciples" },
    });
  });
});

test("derives manifest capability contract from kind", async () => {
  await withTempHome(async (homeDir) => {
    await writeSkill(homeDir, "delegate", "Delegate");
    await writeSkillManifest(homeDir, "delegate", {
      schema: "soma.skill.v1",
      name: "Delegate",
      description: "Agent-backed delegation skill.",
      source: { kind: "pai-pack", packName: "Delegate" },
      entrypoint: "SKILL.md",
      references: [],
      workflows: [],
      tools: [],
      triggers: ["delegate"],
      substrates: ["codex"],
      algorithmCapability: {
        kind: "agent",
        phases: ["execute"],
        triggerSignals: ["delegate"],
      },
    });

    const registry = await loadSomaHomeAlgorithmCapabilityRegistry({ homeDir, substrate: "codex" });

    expect(registry.definitions.find((definition) => definition.name === "Delegate")).toMatchObject({
      name: "Delegate",
      kind: "agent",
      phases: ["execute"],
      invoke: { contract: "agent", target: "Delegate" },
    });
  });
});

test("treats explicitly invalid manifest capability phases as unsupported", async () => {
  await withTempHome(async (homeDir) => {
    await writeSkill(homeDir, "bad-phases", "BadPhases");
    await writeSkillManifest(homeDir, "bad-phases", {
      schema: "soma.skill.v1",
      name: "BadPhases",
      description: "Invalid phase metadata.",
      source: { kind: "pai-pack", packName: "BadPhases" },
      entrypoint: "SKILL.md",
      references: [],
      workflows: [],
      tools: [],
      triggers: ["bad phases"],
      substrates: ["codex"],
      algorithmCapability: {
        kind: "skill",
        phases: ["verfy"],
        triggerSignals: ["bad phases"],
      },
    });

    const registry = await loadSomaHomeAlgorithmCapabilityRegistry({ homeDir, substrate: "codex" });

    expect(registry.definitions.some((definition) => definition.name === "BadPhases")).toBe(false);
    expect(registry.unsupported).toContain("BadPhases");
  });
});

test("falls back to loaded Soma skills when no Algorithm reference exists", async () => {
  await withTempHome(async (homeDir) => {
    await writeSkill(homeDir, "context-search", "ContextSearch");

    const registry = await loadSomaHomeAlgorithmCapabilityRegistry({ homeDir });

    expect(registry.definitions.find((definition) => definition.name === "ContextSearch")).toMatchObject({
      name: "ContextSearch",
      kind: "skill",
      phases: ["observe", "think", "plan", "build", "execute", "verify", "learn"],
      invoke: { contract: "skill", target: "ContextSearch" },
    });
  });
});

test("filters manifest-declared Algorithm capabilities by substrate", async () => {
  await withTempHome(async (homeDir) => {
    await writeAlgorithmCapabilitiesReference(homeDir);
    await writeSkill(homeDir, "pi-only", "PiOnly");
    await writeSkillManifest(homeDir, "pi-only", {
      schema: "soma.skill.v1",
      name: "PiOnly",
      description: "Pi-only skill.",
      source: { kind: "pai-pack", packName: "PiOnly" },
      entrypoint: "SKILL.md",
      references: [],
      workflows: [],
      tools: [],
      triggers: ["pi only"],
      substrates: ["pi-dev"],
      algorithmCapability: {
        kind: "skill",
        phases: ["think"],
        triggerSignals: ["pi only"],
      },
    });

    const codexRegistry = await loadSomaHomeAlgorithmCapabilityRegistry({ homeDir, substrate: "codex" });
    const piRegistry = await loadSomaHomeAlgorithmCapabilityRegistry({ homeDir, substrate: "pi-dev" });

    expect(codexRegistry.definitions.some((definition) => definition.name === "PiOnly")).toBe(false);
    expect(codexRegistry.unsupported).toContain("PiOnly");
    expect(piRegistry.definitions.find((definition) => definition.name === "PiOnly")).toMatchObject({
      name: "PiOnly",
      phases: ["think"],
    });
  });
});

test("migrated reference rows cannot re-register substrate-unsupported skills", async () => {
  await withTempHome(async (homeDir) => {
    const root = join(homeDir, ".soma", "skills", "the-algorithm", "references");
    await mkdir(root, { recursive: true });
    await writeFile(
      join(root, "capabilities.md"),
      [
        "# Algorithm Capabilities Reference",
        "",
        "| Capability | Phases | Trigger Signal | Invoke | Typical Cost |",
        "|------------|--------|----------------|--------|--------------|",
        '| PiOnly | THINK | Pi only | `Skill("PiOnly")` | E2+ |',
        '| WrapperCapability | THINK | Wraps PiOnly | `Skill("PiOnly")` | E2+ |',
        "",
      ].join("\n"),
      "utf8",
    );
    await writeSkill(homeDir, "pi-only", "PiOnly");
    await writeSkillManifest(homeDir, "pi-only", {
      schema: "soma.skill.v1",
      name: "PiOnly",
      description: "Pi-only skill.",
      source: { kind: "pai-pack", packName: "PiOnly" },
      entrypoint: "SKILL.md",
      references: [],
      workflows: [],
      tools: [],
      triggers: ["pi only"],
      substrates: ["pi-dev"],
      algorithmCapability: {
        kind: "skill",
        phases: ["think"],
        triggerSignals: ["pi only"],
      },
    });

    const registry = await loadSomaHomeAlgorithmCapabilityRegistry({ homeDir, substrate: "codex" });

    expect(registry.definitions.some((definition) => definition.name === "PiOnly")).toBe(false);
    expect(registry.definitions.some((definition) => definition.name === "WrapperCapability")).toBe(false);
    expect(registry.unsupported).toContain("PiOnly");
    expect(registry.unsupported).toContain("WrapperCapability");
  });
});

test("treats malformed manifest substrate metadata as unsupported without throwing", async () => {
  await withTempHome(async (homeDir) => {
    await writeSkill(homeDir, "broken", "BrokenSkill");
    await writeSkillManifest(homeDir, "broken", {
      schema: "soma.skill.v1",
      name: "BrokenSkill",
      description: "Broken substrate metadata.",
      source: { kind: "pai-pack", packName: "BrokenSkill" },
      entrypoint: "SKILL.md",
      references: [],
      workflows: [],
      tools: [],
      triggers: ["broken"],
      substrates: "codex",
      algorithmCapability: {
        kind: "skill",
        phases: ["think"],
        triggerSignals: ["broken"],
      },
    });

    const registry = await loadSomaHomeAlgorithmCapabilityRegistry({ homeDir, substrate: "codex" });

    expect(registry.definitions.some((definition) => definition.name === "BrokenSkill")).toBe(false);
    expect(registry.unsupported).toContain("BrokenSkill");
  });
});

test("ignores malformed manifest trigger metadata without throwing", async () => {
  await withTempHome(async (homeDir) => {
    await writeSkill(homeDir, "broken-triggers", "BrokenTriggers");
    await writeSkillManifest(homeDir, "broken-triggers", {
      schema: "soma.skill.v1",
      name: "BrokenTriggers",
      description: "Broken trigger metadata.",
      source: { kind: "pai-pack", packName: "BrokenTriggers" },
      entrypoint: "SKILL.md",
      references: [],
      workflows: [],
      tools: [],
      triggers: "not-an-array",
      substrates: ["codex"],
      algorithmCapability: {
        kind: "skill",
        phases: ["think"],
        triggerSignals: [123],
      },
    });

    const registry = await loadSomaHomeAlgorithmCapabilityRegistry({ homeDir, substrate: "codex" });

    expect(registry.definitions.find((definition) => definition.name === "BrokenTriggers")).toMatchObject({
      name: "BrokenTriggers",
      phases: ["think"],
      triggerSignals: ["Broken trigger metadata."],
      invoke: { contract: "skill", target: "BrokenTriggers" },
    });
  });
});

test("empty manifest names fall back to SKILL name while preserving metadata", async () => {
  await withTempHome(async (homeDir) => {
    await writeSkill(homeDir, "empty-name", "FallbackName");
    await writeSkillManifest(homeDir, "empty-name", {
      schema: "soma.skill.v1",
      name: "",
      description: "Invalid empty manifest name.",
      source: { kind: "pai-pack", packName: "FallbackName" },
      entrypoint: "SKILL.md",
      references: [],
      workflows: [],
      tools: [],
      triggers: ["invalid"],
      substrates: ["codex"],
      algorithmCapability: {
        kind: "skill",
        phases: ["think"],
        triggerSignals: ["invalid"],
      },
    });

    const registry = await loadSomaHomeAlgorithmCapabilityRegistry({ homeDir, substrate: "codex" });

    expect(registry.definitions.find((definition) => definition.name === "FallbackName")).toMatchObject({
      name: "FallbackName",
      phases: ["think"],
      triggerSignals: ["invalid"],
      invoke: { contract: "skill", target: "FallbackName" },
    });
    expect(registry.definitions.some((definition) => definition.name === "")).toBe(false);
  });
});

test("empty manifest names still preserve substrate filtering", async () => {
  await withTempHome(async (homeDir) => {
    await writeSkill(homeDir, "empty-pi-only", "EmptyPiOnly");
    await writeSkillManifest(homeDir, "empty-pi-only", {
      schema: "soma.skill.v1",
      name: "",
      description: "Pi-only manifest with invalid name.",
      source: { kind: "pai-pack", packName: "EmptyPiOnly" },
      entrypoint: "SKILL.md",
      references: [],
      workflows: [],
      tools: [],
      triggers: ["pi only"],
      substrates: ["pi-dev"],
      algorithmCapability: {
        kind: "skill",
        phases: ["think"],
        triggerSignals: ["pi only"],
      },
    });

    const registry = await loadSomaHomeAlgorithmCapabilityRegistry({ homeDir, substrate: "codex" });

    expect(registry.definitions.some((definition) => definition.name === "EmptyPiOnly")).toBe(false);
    expect(registry.unsupported).toContain("EmptyPiOnly");
  });
});

test("treats non-object manifest capability metadata as absent", async () => {
  await withTempHome(async (homeDir) => {
    await writeSkill(homeDir, "bad-capability-shape", "BadCapabilityShape");
    await writeSkillManifest(homeDir, "bad-capability-shape", {
      schema: "soma.skill.v1",
      name: "BadCapabilityShape",
      description: "Malformed capability metadata.",
      source: { kind: "pai-pack", packName: "BadCapabilityShape" },
      entrypoint: "SKILL.md",
      references: [],
      workflows: [],
      tools: [],
      triggers: ["fallback trigger"],
      substrates: ["codex"],
      algorithmCapability: "bad",
    });

    const registry = await loadSomaHomeAlgorithmCapabilityRegistry({ homeDir, substrate: "codex" });

    expect(registry.definitions.find((definition) => definition.name === "BadCapabilityShape")).toMatchObject({
      name: "BadCapabilityShape",
      kind: "skill",
      phases: ["observe", "think", "plan", "build", "execute", "verify", "learn"],
      triggerSignals: ["fallback trigger"],
      invoke: { contract: "skill", target: "BadCapabilityShape" },
    });
  });
});

test("resolves relative Soma home capability paths under homeDir", async () => {
  await withTempHome(async (homeDir) => {
    await writeAlgorithmCapabilitiesReference(homeDir, "runtime-soma");
    await writeSkill(homeDir, "first-principles", "FirstPrinciples", "runtime-soma");

    const registry = await loadSomaHomeAlgorithmCapabilityRegistry({ homeDir, somaHome: "runtime-soma" });

    expect(registry.definitions.find((definition) => definition.name === "FirstPrinciples")).toMatchObject({
      kind: "skill",
      invoke: { contract: "skill", target: "FirstPrinciples" },
    });
  });
});

test("rejects phantom Algorithm capabilities", () => {
  const run = createAlgorithmRun({
    id: "phantom-capability",
    timestamp: "2026-05-21T10:00:00.000Z",
    prompt: "Reject invented capability",
    intent: "Keep capability names portable.",
    currentState: "Names could drift.",
    goal: "Only registry names are accepted.",
    criteria: [{ id: "C1", text: "Unknown names fail." }],
  });

  expect(() => selectAlgorithmCapability(run, { name: "MadeUpCapability" })).toThrow("not registered");
});

test("rejects Algorithm capabilities selected for unsupported phases", () => {
  let run = createAlgorithmRun({
    id: "wrong-capability-phase",
    timestamp: "2026-05-21T10:00:00.000Z",
    prompt: "Reject wrong phase",
    intent: "Keep capability contracts meaningful.",
    currentState: "Phase can be supplied by callers.",
    goal: "Selection honors registered phases.",
    criteria: [{ id: "C1", text: "Unsupported phases fail." }],
  });
  run = registerFirstPrinciples(run);

  expect(() => selectAlgorithmCapability(run, { name: "FirstPrinciples", phase: "complete" })).toThrow("cannot be selected for complete");
});

test("registers adapter-provided Algorithm skill capabilities", () => {
  let run = createAlgorithmRun({
    id: "adapter-capability",
    timestamp: "2026-05-21T10:00:00.000Z",
    prompt: "Use adapter capability",
    intent: "Allow adapter startup registration.",
    currentState: "Registry is in core.",
    goal: "Adapter capability can be selected.",
    criteria: [{ id: "C1", text: "Registered adapter capability selects." }],
  });
  run = registerAlgorithmCapabilityDefinition(
    run,
    {
      name: "FirstPrinciples",
      kind: "skill",
      phases: ["think", "plan"],
      triggerSignals: ["assumption", "root cause", "fundamentals", "first principles"],
      invoke: { contract: "skill", target: "FirstPrinciples" },
    },
    "2026-05-21T10:01:00.000Z",
  );

  run = selectAlgorithmCapability(
    run,
    { name: "FirstPrinciples", phase: "think", reason: "Registered by adapter startup." },
    "2026-05-21T10:02:00.000Z",
  );

  expect(run.capabilityDefinitions?.[0]?.name).toBe("FirstPrinciples");
  expect(run.capabilitySelections?.[0]).toMatchObject({
    name: "FirstPrinciples",
    status: "selected",
  });
});

test("rejects malformed adapter capability definitions", () => {
  const run = createAlgorithmRun({
    id: "malformed-adapter-capability",
    timestamp: "2026-05-21T10:00:00.000Z",
    prompt: "Reject malformed capability",
    intent: "Validate adapter registrations before cloning.",
    currentState: "Adapter definition is malformed.",
    goal: "Registration fails with a domain error.",
    criteria: [{ id: "C1", text: "Malformed registration is rejected." }],
  });

  expect(() =>
    registerAlgorithmCapabilityDefinition(run, {
      name: "MalformedCapability",
      kind: "contract",
      phases: ["think"],
      invoke: { contract: "adapter", target: "adapter.malformed" },
    } as Parameters<typeof registerAlgorithmCapabilityDefinition>[1]),
  ).toThrow("triggerSignals");
});

test("removes stale adapter capability selections without current definitions", () => {
  let run = createAlgorithmRun({
    id: "stale-adapter-capability",
    timestamp: "2026-05-21T10:00:00.000Z",
    prompt: "Remove stale adapter selection",
    intent: "Unblock completion after registry drift.",
    currentState: "Adapter definition is not registered in this process.",
    goal: "Stored selection can still be removed.",
    criteria: [{ id: "C1", text: "Removal does not require current definition." }],
  });
  run = {
    ...run,
    capabilitySelections: [
      {
        name: "AdapterOnlyCapability",
        phase: "think",
        reason: "Selected in a previous adapter process.",
        status: "selected",
        selectedAt: "2026-05-21T10:01:00.000Z",
      },
    ],
  };

  run = removeAlgorithmCapabilitySelection(run, { name: "AdapterOnlyCapability", reason: "Adapter is not available now." });

  expect(run.capabilitySelections?.[0]).toMatchObject({
    name: "AdapterOnlyCapability",
    status: "removed",
  });
});

test("reselecting an invoked capability creates a fresh unresolved commitment", () => {
  let run = createAlgorithmRun({
    id: "reselected-capability",
    timestamp: "2026-05-21T10:00:00.000Z",
    prompt: "Reselect capability",
    intent: "Avoid stale invocation reuse.",
    currentState: "Capability was invoked for an earlier reason.",
    goal: "New reason requires new evidence.",
    criteria: [{ id: "C1", text: "Reselection is unresolved." }],
  });
  run = registerFirstPrinciples(run);
  run = selectAlgorithmCapability(run, { name: "FirstPrinciples", phase: "think", reason: "Initial decomposition." });
  run = recordAlgorithmCapabilityInvocation(run, { name: "FirstPrinciples", evidence: "Initial invocation." });

  run = selectAlgorithmCapability(run, { name: "FirstPrinciples", phase: "plan", reason: "New planning decomposition." });

  expect(run.capabilitySelections).toHaveLength(2);
  expect(run.capabilitySelections?.[1]).toMatchObject({
    name: "FirstPrinciples",
    phase: "plan",
    reason: "New planning decomposition.",
    status: "selected",
  });
});

test("reselecting an unchanged invoked capability preserves invocation evidence", () => {
  let run = createAlgorithmRun({
    id: "idempotent-reselected-capability",
    timestamp: "2026-05-21T10:00:00.000Z",
    prompt: "Reselect same capability",
    intent: "Keep idempotent selection safe.",
    currentState: "Capability was invoked.",
    goal: "Same selection preserves evidence.",
    criteria: [{ id: "C1", text: "Invocation evidence remains." }],
  });
  run = registerFirstPrinciples(run);
  run = selectAlgorithmCapability(run, { name: "FirstPrinciples", phase: "think", reason: "Initial decomposition." });
  run = recordAlgorithmCapabilityInvocation(run, { name: "FirstPrinciples", evidence: "Initial invocation." });

  run = selectAlgorithmCapability(run, { name: "FirstPrinciples", phase: "think", reason: "Initial decomposition." });

  expect(run.capabilitySelections).toHaveLength(1);
  expect(run.capabilitySelections?.[0]).toMatchObject({
    status: "invoked",
    invocation: { evidence: "Initial invocation." },
  });
});

test("an agent capability's model role is copied into the invocation record, and only then", () => {
  let run = createAlgorithmRun({
    id: "model-role-invocation",
    timestamp: "2026-10-15T10:00:00.000Z",
    prompt: "Record the model role",
    intent: "The run shows which slug the binding asked for.",
    currentState: "Advisor is bound to a sub-agent with a model role.",
    goal: "The invocation record carries the slug; a row without one carries nothing.",
    criteria: [{ id: "C1", text: "Invocation keeps the requested model." }],
  });
  run = registerAlgorithmCapabilityDefinition(run, {
    name: "Advisor",
    kind: "agent",
    phases: ["plan"],
    triggerSignals: ["second opinion"],
    invoke: { contract: "agent", target: "general-purpose", model: "sonnet" },
  });
  run = registerAlgorithmCapabilityDefinition(run, {
    name: "Forge",
    kind: "agent",
    phases: ["plan"],
    triggerSignals: ["code production"],
    invoke: { contract: "agent", target: "Forge" },
  });
  run = selectAlgorithmCapability(run, { name: "Advisor", phase: "plan", reason: "Before committing to the approach." });
  run = selectAlgorithmCapability(run, { name: "Forge", phase: "plan", reason: "Write the code." });
  run = recordAlgorithmCapabilityInvocation(run, { name: "Advisor", evidence: "Asked sonnet about the data shape." });
  run = recordAlgorithmCapabilityInvocation(run, { name: "Forge", evidence: "Diff produced." });

  const advisor = run.capabilitySelections?.find((selection) => selection.name === "Advisor");
  const forge = run.capabilitySelections?.find((selection) => selection.name === "Forge");
  expect(advisor?.invocation).toMatchObject({ target: "general-purpose", model: "sonnet" });
  // The record carries the slug the binding asked for; a row without one must
  // not invent a model, so the key is absent rather than null or empty.
  expect(forge?.invocation).toMatchObject({ target: "Forge" });
  expect(forge?.invocation && "model" in forge.invocation).toBe(false);
});

test("removed Algorithm capabilities do not block completion", () => {
  let run = createAlgorithmRun({
    id: "removed-capability",
    timestamp: "2026-05-21T10:00:00.000Z",
    prompt: "Remove unnecessary capability",
    intent: "Allow explicit de-selection.",
    currentState: "Capability was selected too early.",
    goal: "Completion is not blocked after removal.",
    criteria: [{ id: "C1", text: "Removal records reason." }],
  });

  run = selectAlgorithmCapability(run, { name: "ReReadCheck", phase: "verify", reason: "Initial verification concern." });
  run = removeAlgorithmCapabilitySelection(run, { name: "ReReadCheck", reason: "Covered by a narrower manual check." });

  expect(run.capabilitySelections?.[0]).toMatchObject({
    status: "removed",
    removalReason: "Covered by a narrower manual check.",
  });
});

test("applies Algorithm batch operations with one timestamp", () => {
  let run = createAlgorithmRun({
    id: "batch-timestamp",
    timestamp: "2026-05-21T10:00:00.000Z",
    prompt: "Batch timestamps",
    intent: "Keep batch mutations coherent.",
    currentState: "Batch operations can touch several capability fields.",
    goal: "Batch mutation timestamps are consistent.",
    criteria: [{ id: "C1", text: "Capability selection and invocation share a timestamp." }],
  });
  run = recordAlgorithmObservation(
    run,
    { claim: "criterion C1 exists", evidence: "read run.vsa", evidenceKind: "probed" },
    "2026-05-21T10:00:30.000Z",
  );
  run = advanceAlgorithmRun(run, "2026-05-21T10:01:00.000Z");

  run = applyAlgorithmBatch(
    run,
    [
      { kind: "capability", capability: "sequential-analysis" },
      { kind: "capability-invocation", capability: "sequential-analysis", evidence: "Batch invocation evidence." },
    ],
    "2026-05-21T10:02:00.000Z",
  );

  expect(run.updatedAt).toBe("2026-05-21T10:02:00.000Z");
  expect(run.capabilitySelections?.[0]?.selectedAt).toBe("2026-05-21T10:02:00.000Z");
  expect(run.capabilitySelections?.[0]?.invocation?.timestamp).toBe("2026-05-21T10:02:00.000Z");
});

test("records per-hop substrate provenance for Algorithm mutations", () => {
  let run = createAlgorithmRun({
    id: "provenance-run",
    substrate: "claude-code",
    prompt: "Track cross-substrate provenance.",
    intent: "Track cross-substrate provenance.",
    currentState: "Run is new.",
    goal: "Run records substrate hops.",
    criteria: [{ id: "C1", text: "Criterion is verified." }],
    timestamp: "2026-05-14T10:00:00.000Z",
  });

  run = recordAlgorithmObservation(
    run,
    { claim: "criterion C1 exists", evidence: "read run.vsa", evidenceKind: "probed" },
    "2026-05-14T10:00:30.000Z",
    { substrate: "claude-code" },
  );
  run = advanceAlgorithmRun(run, "2026-05-14T10:01:00.000Z", { substrate: "codex" });
  run = verifyAlgorithmCriterion(
    run,
    "C1",
    "passed",
    "Codex verified the criterion.",
    { timestamp: "2026-05-14T10:02:00.000Z", provenance: { substrate: "codex" }, evidenceKind: "tested" },
  );
  run = recordAlgorithmLearning(run, "Pi.dev captured the lesson.", "2026-05-14T10:03:00.000Z", {
    substrate: "pi-dev",
  });

  expect(run.provenance).toEqual([
    {
      timestamp: "2026-05-14T10:00:00.000Z",
      phase: "observe",
      operation: "run.created",
      substrate: "claude-code",
    },
    {
      timestamp: "2026-05-14T10:00:30.000Z",
      phase: "observe",
      operation: "observation.record",
      substrate: "claude-code",
      detail: "criterion C1 exists",
    },
    {
      timestamp: "2026-05-14T10:01:00.000Z",
      phase: "think",
      operation: "phase.advance",
      substrate: "codex",
    },
    {
      timestamp: "2026-05-14T10:02:00.000Z",
      phase: "think",
      operation: "criterion.verify",
      substrate: "codex",
      detail: "C1",
    },
    {
      timestamp: "2026-05-14T10:03:00.000Z",
      phase: "think",
      operation: "learning.record",
      substrate: "pi-dev",
    },
  ]);
});

test("abandoned runs cannot advance", async () => {
  const { abandonAlgorithmRun } = await import("../src/algorithm/algorithm-lifecycle");
  const run = createAlgorithmRun({
    id: "abandoned-test",
    timestamp: "2026-05-16T10:00:00.000Z",
    prompt: "Test abandonment",
    intent: "Verify terminal state",
    currentState: "Run starts fresh",
    goal: "Run cannot advance after abandonment",
    criteria: [{ id: "C1", text: "Abandonment is terminal" }],
  });
  const abandoned = abandonAlgorithmRun(run, "intentional test abort", "2026-05-16T10:01:00.000Z");
  expect(getRunPhase(abandoned)).toBe("abandoned");
  expect(() => advanceAlgorithmRun(abandoned)).toThrow("abandoned");
});

test("persists Algorithm runs under Soma WORK memory", async () => {
  await withTempHome(async (homeDir) => {
    const run = createAlgorithmRun({
      id: "stored-run",
      prompt: "Store this run",
      intent: "Persist deterministic work state.",
      currentState: "No persisted run.",
      goal: "Run is stored in Soma memory.",
      criteria: [{ id: "C1", text: "JSON file exists." }],
    });
    const written = await writeAlgorithmRun(run, { homeDir });

    expect(written.path).toBe(join(homeDir, ".soma/memory/WORK/algorithm-runs/stored-run.json"));
    await expect(readFile(written.path, "utf8")).resolves.toContain('"phase": "observe"');
  });
});


test("notifications and ranger escalations cannot manufacture explicit Algorithm effort", () => {
  for (const prompt of ["", "  ", "<task-notification>build E1 adapter</task-notification>", "<task-notification>truncated E2", "<system-reminder>algorithm E5</system-reminder>", "Node #870 on jcfischer/seelite stopped and needs me (ranger's reason: E1 implement policy)"]) {
    expect(classifyAlgorithmPrompt(prompt)).toMatchObject({ mode: "native", source: "auto" });
    expect(classifyAlgorithmPrompt(prompt).effort).toBeUndefined();
  }
  expect(classifyAlgorithmPrompt("<task-notification>E5 done</task-notification> /e2 use the Algorithm")).toMatchObject({ mode: "algorithm", source: "explicit", effort: "E2" });
  expect(classifyAlgorithmPrompt("/e4 redesign the policy")).toMatchObject({ mode: "algorithm", source: "explicit", effort: "E4" });
});
