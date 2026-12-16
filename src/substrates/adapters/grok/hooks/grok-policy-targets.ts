/**
 * Grok's policy-target descriptor and the extractor set its shipped hook
 * imports.
 *
 * `grok-policy-targets.mjs` is generated from this file by
 * `scripts/generate-hook-bundles.ts`; every byte of shell parsing and target
 * extraction lives in `src/policy/shell-policy-core.ts` and stays out of this
 * bundle (the generator leaves the `./shell-policy-core.mjs` sibling external).
 * What is here is Grok's own surface only: the relative path-prefix matrix and
 * the tool-name / input-key spellings the runtime actually sends.
 */
import {
  createAdapterPolicyTargets,
  type AdapterPolicyTargetDescriptor,
} from "../../../../policy/shell-policy-core";

/**
 * Grok's descriptor. The predicate matrix is intentionally uneven — `bare`
 * controls whether the exact bare token (no trailing path) matches: a bare
 * `.soma` is private, but a bare `.grok/skills/soma` matches only the
 * PROTECTED check (its private entry is prefix-only). Exported so the
 * descriptor-sensitivity tests assert against the shipped value, not a copy.
 *
 * Tool names are the verified Grok runtime names (2026-06-10-003 enumeration);
 * the PreToolUse matcher admits exactly these, so enumerate live before adding
 * more. Input keys are Grok's (`path`, `contents`, `new_string`), with the
 * snake_case codex aliases kept as fallbacks for safety.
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
  },
  inboundTargetExtractors: ["Read"],
  keys: {
    toolName: ["toolName", "tool_name"],
    toolInput: ["toolInput", "tool_input"],
    filePath: ["path", "file_path", "filePath"],
    sourcePath: ["source_path", "sourcePath"],
    content: ["contents", "content"],
    editContent: ["new_string", "newString"],
    command: ["command", "cmd"],
  },
} as const satisfies AdapterPolicyTargetDescriptor);

const grokPolicyTargets = createAdapterPolicyTargets(GROK_SHELL_POLICY_DESCRIPTOR);

export const extractWriteTargets = grokPolicyTargets.extractWriteTargets;
export const extractInboundContentTargets = grokPolicyTargets.extractInboundContentTargets;
export const shouldCheckPolicyTarget = grokPolicyTargets.shouldCheckPolicyTarget;
