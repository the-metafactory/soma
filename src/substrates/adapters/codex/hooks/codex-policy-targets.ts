/**
 * Codex's policy-target descriptor and the extractor set its shipped hook
 * imports.
 *
 * `codex-policy-targets.mjs` is generated from this file by
 * `scripts/generate-hook-bundles.ts`. Codex ships a self-contained hook file
 * (its hook assets are inlined into the compiled binary as text), so the
 * generator bundles `src/policy/shell-policy-core.ts` into this artifact;
 * the descriptor below is the only codex-specific input.
 */
import {
  createAdapterPolicyTargets,
  type AdapterPolicyTargetDescriptor,
} from "../../../../policy/shell-policy-core";

/**
 * Codex's descriptor. The path-prefix matrix reproduces the predicates the
 * untyped hook shipped with: a bare `.soma` is private; `.codex/memories` and
 * `.claude` are protected; the Soma projections inside them are private when a
 * trailing path is present. Tool names are codex's (`apply_patch`,
 * `exec_command` and `Bash`/`Shell` all reach the shell extractor), and the
 * payload keys are snake_case first with the camelCase aliases as fallbacks.
 */
export const CODEX_SHELL_POLICY_DESCRIPTOR = Object.freeze({
  privatePathPrefixes: [
    { path: ".soma", bare: true },
    { path: ".codex/memories/soma", bare: false },
    { path: ".pi/agent/soma", bare: false },
  ],
  protectedPathPrefixes: [
    { path: ".codex/memories", bare: true },
    { path: ".claude", bare: true },
  ],
  targetExtractors: {
    Write: "write",
    Edit: "edit",
    MultiEdit: "multi-edit",
    apply_patch: "apply-patch",
    Bash: "shell",
    Shell: "shell",
    exec_command: "shell",
  },
  inboundTargetExtractors: ["Read"],
  keys: {
    toolName: ["tool_name", "toolName"],
    toolInput: ["tool_input", "toolInput"],
    filePath: ["file_path", "filePath"],
    sourcePath: ["source_path", "sourcePath"],
    content: ["content"],
    editContent: ["new_string", "newString"],
    command: ["command", "cmd"],
  },
} as const satisfies AdapterPolicyTargetDescriptor);

const codexPolicyTargets = createAdapterPolicyTargets(CODEX_SHELL_POLICY_DESCRIPTOR);

export const extractWriteTargets = codexPolicyTargets.extractWriteTargets;
export const extractInboundContentTargets = codexPolicyTargets.extractInboundContentTargets;
export const shouldCheckPolicyTarget = codexPolicyTargets.shouldCheckPolicyTarget;
