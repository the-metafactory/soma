/**
 * The tool dialect of each substrate whose tool names or input keys differ from
 * Claude Code's: which tool is a write, an edit, a patch, a shell or a read, and
 * the keys its input uses.
 *
 * One owner, two readers. The policy guard looks a call's substrate up in
 * `TOOL_DIALECTS`. The Codex and Grok hook bundles import their own descriptor
 * from `codex-tool-dialect.ts` and `grok-tool-dialect.ts`, so run
 * `bun run generate-hook-bundles` after a change there. Each has its own module
 * so that a bundle carries no other substrate's.
 */
import type { SubstrateId } from "../core/types";
import { CODEX_SHELL_POLICY_DESCRIPTOR } from "./codex-tool-dialect";
import { GROK_SHELL_POLICY_DESCRIPTOR } from "./grok-tool-dialect";
import type { AdapterPolicyTargetDescriptor, ShellPolicyPathDescriptor } from "./shell-policy-core";

/** The relative paths treated as private or protected when a substrate adds none of its own. */
export const DEFAULT_PATH_PREFIXES: ShellPolicyPathDescriptor = {
  privatePathPrefixes: [
    { path: ".soma", bare: true },
    { path: ".codex/memories/soma", bare: false },
    { path: ".pi/agent/soma", bare: false },
  ],
  protectedPathPrefixes: [
    { path: ".codex/memories", bare: true },
    { path: ".claude", bare: true },
  ],
};

/**
 * Pi.dev's descriptor, read from the tool schemas of pi 1.9.1. Its `edit` always
 * carries an `edits` list here: pi folds the single-edit forms into one before
 * it emits `tool_call`.
 */
const PI_DEV_DESCRIPTOR: AdapterPolicyTargetDescriptor = {
  ...DEFAULT_PATH_PREFIXES,
  targetExtractors: {
    write: "write",
    edit: "multi-edit",
    bash: "shell",
  },
  inboundTargetExtractors: ["read"],
  keys: {
    toolName: ["toolName"],
    toolInput: ["input"],
    filePath: ["path", "file_path"],
    sourcePath: ["source_path", "sourcePath"],
    content: ["content"],
    editContent: ["newText"],
    command: ["command"],
  },
};

/** A substrate without an entry sends Claude Code's tool names, or its hook translates to them. */
export const TOOL_DIALECTS: Partial<Record<SubstrateId, AdapterPolicyTargetDescriptor>> = {
  codex: CODEX_SHELL_POLICY_DESCRIPTOR,
  grok: GROK_SHELL_POLICY_DESCRIPTOR,
  "pi-dev": PI_DEV_DESCRIPTOR,
};
