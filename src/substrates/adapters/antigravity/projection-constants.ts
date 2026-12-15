// Leaf module: constants shared by adapter.ts, install.ts, and shared lifecycle binding.
// Keep this module dependency-free to avoid import cycles through install-spec-registry.

export const ANTIGRAVITY_PLUGIN_VERSION = "1.0.0";
export const ANTIGRAVITY_RULES_MAX_BYTES = 24_000;

export const ANTIGRAVITY_STARTUP_CONTEXT_PATH = "plugins/soma/skills/soma/startup-context.md";
export const ANTIGRAVITY_SOMA_REPO_POINTER_PATH = "plugins/soma/skills/soma/soma-repo.txt";

export const ANTIGRAVITY_HOOKS_JSON_PATH = "plugins/soma/hooks.json";
export const ANTIGRAVITY_HOOK_ENTRY_PATH = "plugins/soma/hooks/soma-hook-entry.mjs";
export const ANTIGRAVITY_POLICY_NORMALIZE_PATH = "plugins/soma/hooks/soma-policy-normalize.mjs";
export const ANTIGRAVITY_LIFECYCLE_CONFIG_PATH = "plugins/soma/hooks/soma-lifecycle.config.json";

export const ANTIGRAVITY_HOOK_ENTRY_MARKER = "handleAntigravityHook";
export const ANTIGRAVITY_POLICY_NORMALIZE_MARKER = "normalizeAntigravityToolCall";
