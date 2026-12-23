import type { AdapterPolicyTargetDescriptor } from "./shell-policy-core";
import { grokToolPath } from "./tool-path";

/**
 * Grok's descriptor. The predicate matrix is intentionally uneven — `bare`
 * controls whether the exact bare token (no trailing path) matches: a bare
 * `.soma` is private, but a bare `.grok/skills/soma` matches only the
 * PROTECTED check (its private entry is prefix-only). Exported so the
 * descriptor-sensitivity tests assert against the shipped value, not a copy.
 *
 * Tool names come from two sources: `Write`, `StrReplace`, `Shell` and `Read`
 * from a live enumeration of grok 0.2.38, the rest from the hook guide and tool
 * schemas in the grok 1.0.116 binary. That guide lists `StrReplace`, `Shell`,
 * `EditNotebook` and `Delete` for its Cursor preset only; elsewhere hooks get
 * `search_replace` and `run_terminal_command`. The hook matchers are built from
 * these names, so a tool listed here is also one Grok asks the hook about.
 */
export const GROK_SHELL_POLICY_DESCRIPTOR = Object.freeze({
  privatePathPrefixes: [
    { path: ".soma", bare: true },
    { path: ".grok/skills/soma", bare: false },
    { path: ".codex/memories/soma", bare: false },
    { path: ".pi/agent/soma", bare: false },
  ],
  protectedPathPrefixes: [
    { path: ".grok/skills/soma", bare: true },
    { path: ".codex/memories", bare: true },
    { path: ".claude", bare: true },
  ],
  targetExtractors: {
    Write: "write",
    StrReplace: "edit",
    Shell: "shell",
    write: "write",
    write_file: "write",
    search_replace: "edit",
    hashline_edit: "multi-edit",
    apply_patch: "apply-patch",
    EditNotebook: "edit",
    // It adds no text; as an edit it counts for the file it names.
    Delete: "edit",
    run_terminal_command: "shell",
    run_terminal_cmd: "shell",
  },
  inboundTargetExtractors: ["Read", "read_file", "hashline_read"],
  keys: {
    toolName: ["toolName", "tool_name"],
    toolInput: ["toolInput", "tool_input"],
    filePath: ["path", "file_path", "filePath", "target_file", "target_notebook"],
    sourcePath: ["source_path", "sourcePath"],
    content: ["contents", "content"],
    editContent: ["new_string", "newString", "content"],
    command: ["command", "cmd"],
  },
  toolPath: grokToolPath,
} as const satisfies AdapterPolicyTargetDescriptor);
