import type { AdapterPolicyTargetDescriptor } from "./shell-policy-core";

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
