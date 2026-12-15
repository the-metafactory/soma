import type { SomaInstallOptions } from "../../types";

export interface ClaudeCodeInstallOptions extends SomaInstallOptions {
  modeClassifier?: boolean;
  policyGuard?: boolean;
  /** Compaction-survival handover hook (PreCompact capture + UserPromptSubmit resurface). */
  preCompact?: boolean;
  /** soma#368: generate ~/.claude/CLAUDE.md as a projection (overlay-preserving). */
  claudeMd?: boolean;
  /** Soma status line (settings.json `statusLine` → bundled soma-statusline.sh). */
  statusLine?: boolean;
  /** One-shot memory intention hook on UserPromptSubmit. */
  intention?: boolean;
  /** Feedback capture on UserPromptSubmit (correction candidates with redacted excerpts). */
  feedbackCapture?: boolean;
}

export function isClaudeCodeInstallOptions(options: unknown): options is ClaudeCodeInstallOptions {
  return typeof options === "object" && options !== null && !Array.isArray(options);
}
