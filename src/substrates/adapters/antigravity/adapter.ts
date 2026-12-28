import { existsSync } from "node:fs";
import { homedir } from "node:os";
import { resolve } from "node:path";
import { defaultSomaRepoPath, resolveBunExecutable } from "../../../core/index";
import type { Projection, SomaAdapter } from "../../types";
import type { ProjectionInput } from "../../../home/types";
import { activeVsaBundleFile } from "../../../vsa/index";
import { behaviorPolicyAdvisory } from "../../../policy/behavior-policy";
import { SELF_HEALING_DOCTRINE_ADVISORY } from "../../../policy/self-healing-doctrine";
import {
  communicationContractFile,
  renderAssistantCore,
  renderMemoryLayout,
  renderPolicyProjection,
  renderSubstrateInstructions,
  workingMethodFile,
  tasteIndexFile,
} from "../shared/index";
import { withProvenance } from "../shared/provenance";
import { readAntigravityHookAsset } from "./hooks/assets";
import {
  ANTIGRAVITY_HOOK_ENTRY_PATH,
  ANTIGRAVITY_HOOKS_JSON_PATH,
  ANTIGRAVITY_LIFECYCLE_CONFIG_PATH,
  ANTIGRAVITY_PLUGIN_VERSION,
  ANTIGRAVITY_POLICY_NORMALIZE_PATH,
  ANTIGRAVITY_RULES_MAX_BYTES,
} from "./projection-constants";

export { ANTIGRAVITY_PLUGIN_VERSION, ANTIGRAVITY_RULES_MAX_BYTES };

const ANTIGRAVITY_SOMA_CLI = "cd $(cat ~/.gemini/config/plugins/soma/skills/soma/soma-repo.txt) && bun run soma";

export function isAntigravitySkillProjectionPath(path: string): boolean {
  return path.startsWith("plugins/soma/skills/") || path.startsWith("skills/");
}

function renderAntigravityPluginJson(): string {
  return `${JSON.stringify({ name: "soma", version: ANTIGRAVITY_PLUGIN_VERSION }, null, 2)}\n`;
}

function renderAntigravityPolicy(input: ProjectionInput): string {
  return renderPolicyProjection(
    "antigravity",
    ["Antigravity tool approval and sandbox model when enabled"],
    [
      "Assistant behavior instructions",
      "Verification reporting",
      "Private context handling",
      ...behaviorPolicyAdvisory(input.behavior),
      ...SELF_HEALING_DOCTRINE_ADVISORY,
    ],
  );
}

function renderInstructions(input: ProjectionInput): string {
  return renderSubstrateInstructions({ substrate: "Antigravity", runtimeLabel: "Antigravity" }, input);
}

function renderAntigravityEntrySkill(
  input: ProjectionInput,
  somaHome: string,
  options: { workspace?: boolean } = {},
): string {
  const isWorkspace = options.workspace === true;
  const lines = [
    "---",
    "name: soma",
    "description: Use when work depends on portable personal assistant context, Soma identity, purpose, VSA criteria, memory layout, skills, policy, or default assistant behavior across substrates.",
    "---",
    "",
    "# Soma",
    "",
    "Soma is the portable personal assistant core. It keeps assistant identity, principal context, purpose, memory, skills, policy, and VSA semantics outside any one substrate.",
    "",
    `Source of truth: ${somaHome}`,
    "",
    "## Use",
    "",
    "- Read `plugins/soma/skills/soma/memory-layout.md` before using persistent memory.",
    "- Read `plugins/soma/skills/soma/policy.md` for the enforceable/advisory policy projection.",
    "- Read `plugins/soma/skills/soma/communication.md`, when present, for how to communicate: patterns, banned phrases, reference codes, and aliases.",
    "- Read `plugins/soma/skills/soma/principles.md`, when present: the principles and playbooks that apply to every task.",
  ];

  if (!isWorkspace) {
    lines.push(
      "- Read `plugins/soma/skills/soma/taste.md`, when present: what the principal likes, and the taste file to open before each kind of work.",
      "- When present, read `plugins/soma/skills/soma/memory-index.md` for the durable memory INDEX (Tier-0 orientation).",
      "- Read `plugins/soma/skills/soma/active-vsa.md` when an active VSA bundle is present.",
      "- Read `plugins/soma/skills/soma/startup-context.md` for lifecycle-generated active work and recent learning context when present.",
      "- Read `plugins/soma/skills/soma/lifecycle.md` for lifecycle refresh commands.",
      `- Use \`${ANTIGRAVITY_SOMA_CLI} memory recall --query "..."\` before making durable claims that may depend on prior knowledge, learning, relationship, work, or imported context.`,
    );
  }

  lines.push(
    "",
    "## Current Projection",
    "",
    isWorkspace ? renderWorkspaceCore() : renderAssistantCore(input),
  );

  return lines.join("\n");
}

function renderAntigravityLifecycleProjection(somaHome: string): string {
  return [
    "# Soma Lifecycle Projection",
    "",
    "Soma lifecycle is the substrate-neutral session writeback surface.",
    "",
    "## Live Commands",
    "",
    "Run from the Soma repo when lifecycle state should be refreshed:",
    "",
    `- \`${ANTIGRAVITY_SOMA_CLI} lifecycle session-start --substrate antigravity\``,
    `- \`${ANTIGRAVITY_SOMA_CLI} lifecycle algorithm-updated --substrate antigravity\``,
    `- \`${ANTIGRAVITY_SOMA_CLI} lifecycle session-end --substrate antigravity\``,
    `- \`${ANTIGRAVITY_SOMA_CLI} memory recall --query "..."\``,
    `- \`${ANTIGRAVITY_SOMA_CLI} memory digest --session <id> --body "8-15 lines"\``,
    "",
    "Do not use `command -v soma`; Soma is installed as a repo CLI, not a global binary.",
    "",
    "## Source Files",
    "",
    `- Algorithm work index: ${somaHome}/memory/STATE/algorithm-work-index.json`,
    `- Lifecycle event log: ${somaHome}/memory/STATE/events.jsonl`,
    `- Completed Algorithm learnings: ${somaHome}/memory/LEARNING/ALGORITHM/`,
    "",
    "## Antigravity Use",
    "",
    "Read `startup-context.md` at session start when available. It is a generated snapshot; refresh it with `session-start` when stale.",
  ].join("\n");
}

function renderCompactSummaryCore(input: ProjectionInput): string {
  const { profile, activeVsa } = input;
  const lines = [
    "## Assistant",
    `Name: ${profile.assistant.name}`,
    "",
    "## Principal",
    `Name: ${profile.principal.name}`,
    "",
    "## Purpose",
    `Mission: ${profile.purpose.mission ?? "None declared"}`,
    "",
    "## Active VSA",
    activeVsa ? `Slug: ${activeVsa.slug} (${activeVsa.frontmatter.phase})` : "No active VSA was provided.",
  ];
  return lines.join("\n");
}

function renderWorkspaceCore(): string {
  return [
    "## Assistant Context",
    "",
    "This workspace overlay carries no principal profile, purpose, memory or active VSA, because it can be committed. They live in the Soma home projection (`~/.gemini/config/plugins/soma/`), when one is installed; do not assume it is loaded.",
  ].join("\n");
}

/** The default layout: the profile's roots are absolute paths on the principal's machine. */
function renderWorkspaceMemoryLayout(): string {
  return [
    "# Soma Memory Layout",
    "",
    "Memory lives under `~/.soma/memory` by default and is never copied into a workspace.",
  ].join("\n");
}

function renderSkillPointersSection(workspace: boolean): string {
  const lines = [
    "## Soma Reference Files (Read On Demand)",
    "",
    "- `plugins/soma/skills/soma/SKILL.md` — entry skill and recall guidance",
    "- `plugins/soma/skills/soma/memory-layout.md` — persistent memory layout",
    "- `plugins/soma/skills/soma/policy.md` — enforceable and advisory policy projection",
    "- `plugins/soma/skills/soma/communication.md` — communication contract (read when present)",
    "- `plugins/soma/skills/soma/principles.md` — working method: principles and playbooks (read when present)",
  ];
  if (!workspace) {
    lines.push(
      "- `plugins/soma/skills/soma/taste.md` — what the principal likes, and where the detail is (read when present)",
      "- `plugins/soma/skills/soma/memory-index.md` — Tier-0 durable memory INDEX (when present)",
      "- `plugins/soma/skills/soma/active-vsa.md` — active VSA bundle (when present)",
      "- `plugins/soma/skills/soma/startup-context.md` — lifecycle startup context (when present)",
      "- `plugins/soma/skills/soma/lifecycle.md` — lifecycle refresh commands",
    );
  }
  return lines.join("\n");
}

function truncateUtf8ToMaxBytes(text: string, maxBytes: number): string {
  if (Buffer.byteLength(text, "utf8") <= maxBytes) return text;
  const suffix = "\n\n... (truncated to fit Antigravity 24,000-byte rules cap; read `plugins/soma/skills/soma/SKILL.md`)\n";
  const budget = Math.max(0, maxBytes - Buffer.byteLength(suffix, "utf8"));
  let end = Math.min(text.length, budget);
  while (end > 0 && Buffer.byteLength(text.slice(0, end), "utf8") > budget) {
    end -= 1;
  }
  return `${text.slice(0, end).trimEnd()}${suffix}`;
}

function renderAntigravityRulesBody(
  input: ProjectionInput,
  options: {
    somaHome: string;
    workspace: boolean;
    compactCore: boolean;
    inlineCommunication: boolean;
  },
): string {
  const communication = input.profile.communication?.content;
  const hasCommunication = communication !== undefined && communication.trim().length > 0;

  const homeCore = options.compactCore ? renderCompactSummaryCore(input) : renderAssistantCore(input);
  const activeVsaPointer = [
    "",
    "## Active VSA Pointer",
    "",
    input.activeVsa
      ? "Active VSA bundle: `plugins/soma/skills/soma/active-vsa.md`."
      : "No active VSA is currently set; when activated, it projects to `plugins/soma/skills/soma/active-vsa.md`.",
  ];
  const sections: string[] = [
    "# Soma Antigravity Rules",
    "",
    "Portable personal assistant context projected for Antigravity.",
    `Source of truth: ${options.somaHome}`,
    "",
    ...(options.workspace ? [renderWorkspaceCore()] : [homeCore, ...activeVsaPointer]),
    "",
    "## Working Method",
    "",
    "Read `plugins/soma/skills/soma/principles.md`, when present, for principles and playbooks that apply to every task.",
    "",
    renderSkillPointersSection(options.workspace),
  ];

  if (hasCommunication) {
    sections.push("", "## Communication Contract", "");
    if (options.inlineCommunication) {
      sections.push(communication);
    } else {
      sections.push(
        "Read `plugins/soma/skills/soma/communication.md` for the full communication contract (omitted inline to stay within the 24,000-byte rules budget).",
      );
    }
  } else {
    sections.push(
      "",
      "## Communication Contract",
      "",
      "Read `plugins/soma/skills/soma/communication.md`, when present, for communication patterns and reference codes.",
    );
  }

  return sections.join("\n");
}

function renderAntigravityRules(
  input: ProjectionInput,
  options: { somaHome: string; provenance: boolean; workspace: boolean },
): string {
  const finalize = (body: string) => (options.provenance ? withProvenance("antigravity", body) : body);

  const candidates: { compactCore: boolean; inlineCommunication: boolean }[] = [
    { compactCore: false, inlineCommunication: true },
    { compactCore: false, inlineCommunication: false },
    { compactCore: true, inlineCommunication: false },
  ];

  for (const candidate of candidates) {
    const rendered = finalize(
      renderAntigravityRulesBody(input, {
        somaHome: options.somaHome,
        workspace: options.workspace,
        compactCore: candidate.compactCore,
        inlineCommunication: candidate.inlineCommunication,
      }),
    );
    if (Buffer.byteLength(rendered, "utf8") <= ANTIGRAVITY_RULES_MAX_BYTES) {
      return rendered;
    }
  }

  const fallback = finalize(
    renderAntigravityRulesBody(input, {
      somaHome: options.somaHome,
      workspace: options.workspace,
      compactCore: true,
      inlineCommunication: false,
    }),
  );
  return truncateUtf8ToMaxBytes(fallback, ANTIGRAVITY_RULES_MAX_BYTES);
}

export function antigravityMemoryIndexFile(input: ProjectionInput): { path: string; content: string }[] {
  const indexContent = input.memory?.indexContent;
  if (indexContent === undefined || indexContent.trim().length === 0) return [];
  return [{ path: "plugins/soma/skills/soma/memory-index.md", content: indexContent }];
}

export function projectAntigravity(input: ProjectionInput): Projection {
  const instructions = renderInstructions(input);

  return {
    substrate: "antigravity",
    instructions,
    files: [
      {
        path: ".agents/plugins/soma/plugin.json",
        content: renderAntigravityPluginJson(),
      },
      {
        path: ".agents/plugins/soma/rules/AGENTS.md",
        content: renderAntigravityRules(input, {
          somaHome: "~/.soma",
          provenance: false,
          workspace: true,
        }),
      },
      {
        path: ".agents/plugins/soma/skills/soma/SKILL.md",
        content: renderAntigravityEntrySkill(input, "~/.soma", { workspace: true }),
      },
      {
        path: ".agents/plugins/soma/skills/soma/memory-layout.md",
        content: renderWorkspaceMemoryLayout(),
      },
      {
        path: ".agents/plugins/soma/skills/soma/policy.md",
        content: renderAntigravityPolicy(input),
      },
      ...communicationContractFile(input, ".agents/plugins/soma/skills/soma/communication.md"),
      ...workingMethodFile(input, ".agents/plugins/soma/skills/soma/principles.md"),
    ],
  };
}

const ANTIGRAVITY_HOOK_TIMEOUT_SECONDS = 30;

function formatAntigravityBunToken(bunPath: string): string {
  if (!/\s/.test(bunPath)) return bunPath;
  return process.platform === "win32"
    ? JSON.stringify(bunPath)
    : `'${bunPath.replaceAll("'", "'\\''")}'`;
}

function renderAntigravityHooksJson(bunPath: string): string {
  const commandFor = (event: string) => `${formatAntigravityBunToken(bunPath)} ./hooks/soma-hook-entry.mjs ${event}`;
  const entry = (event: string) => ({
    command: commandFor(event),
    timeout: ANTIGRAVITY_HOOK_TIMEOUT_SECONDS,
  });

  return `${JSON.stringify(
    {
      soma: {
        SessionStart: [entry("SessionStart")],
        PreInvocation: [entry("PreInvocation")],
        PreToolUse: [{ matcher: ".*", hooks: [entry("PreToolUse")] }],
        PostToolUse: [{ matcher: ".*", hooks: [entry("PostToolUse")] }],
        Stop: [entry("Stop")],
      },
    },
    null,
    2,
  )}\n`;
}

function renderAntigravityLifecycleConfig(
  somaHome: string,
  homeDir: string | undefined,
  somaRepoPath: string,
  bunPath: string,
): string {
  const trustedSomaRepo = somaRepoPath.trim().length > 0 ? somaRepoPath : defaultSomaRepoPath();
  return `${JSON.stringify(
    {
      somaHome,
      homeDir: resolve(homeDir ?? homedir()),
      trustedSomaRepo,
      bunPath,
    },
    null,
    2,
  )}\n`;
}

export function projectAntigravityHome(
  input: ProjectionInput,
  somaHome: string,
  homeDir?: string,
  somaRepoPath = defaultSomaRepoPath(),
  bunPath = resolveBunExecutable(),
): Projection {
  return {
    substrate: "antigravity",
    instructions: renderInstructions(input),
    files: [
      {
        path: "plugins/soma/plugin.json",
        content: renderAntigravityPluginJson(),
      },
      {
        path: "plugins/soma/rules/AGENTS.md",
        content: renderAntigravityRules(input, {
          somaHome,
          provenance: true,
          workspace: false,
        }),
      },
      {
        path: "plugins/soma/skills/soma/SKILL.md",
        content: renderAntigravityEntrySkill(input, somaHome),
      },
      {
        path: "plugins/soma/skills/soma/memory-layout.md",
        content: withProvenance("antigravity", renderMemoryLayout(input)),
      },
      {
        path: "plugins/soma/skills/soma/policy.md",
        content: withProvenance("antigravity", renderAntigravityPolicy(input)),
      },
      {
        path: "plugins/soma/skills/soma/lifecycle.md",
        content: withProvenance("antigravity", renderAntigravityLifecycleProjection(somaHome)),
      },
      ...communicationContractFile(input, "plugins/soma/skills/soma/communication.md"),
      ...workingMethodFile(input, "plugins/soma/skills/soma/principles.md"),
      // Taste index: omitted when the home has no `profile/taste/index.md`.
      ...tasteIndexFile(input, "plugins/soma/skills/soma/taste.md"),
      ...antigravityMemoryIndexFile(input),
      ...activeVsaBundleFile("antigravity", input.activeVsa),
      {
        path: ANTIGRAVITY_HOOKS_JSON_PATH,
        content: renderAntigravityHooksJson(bunPath),
      },
      {
        path: ANTIGRAVITY_HOOK_ENTRY_PATH,
        content: readAntigravityHookAsset("soma-hook-entry.mjs"),
      },
      {
        path: ANTIGRAVITY_POLICY_NORMALIZE_PATH,
        content: readAntigravityHookAsset("soma-policy-normalize.mjs"),
      },
      {
        path: ANTIGRAVITY_LIFECYCLE_CONFIG_PATH,
        content: renderAntigravityLifecycleConfig(somaHome, homeDir, somaRepoPath, bunPath),
      },
    ],
  };
}

export function antigravityDetect(homeDir?: string): boolean {
  const base =
    homeDir ??
    (process.platform === "win32"
      ? process.env.USERPROFILE ?? homedir()
      : process.env.HOME ?? homedir());
  return existsSync(resolve(base, ".gemini/config")) || existsSync(resolve(base, ".gemini/antigravity-cli"));
}

export const antigravityAdapter: SomaAdapter = {
  name: "antigravity",
  detect() {
    return Promise.resolve(antigravityDetect());
  },
  project(input) {
    return Promise.resolve(projectAntigravity(input));
  },
};
