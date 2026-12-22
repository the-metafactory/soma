/**
 * The policy-target extractor set Codex's shipped hook imports.
 *
 * `codex-policy-targets.mjs` is generated from this file by
 * `scripts/generate-hook-bundles.ts`. Codex ships a self-contained hook file
 * (its hook assets are inlined into the compiled binary as text), so the
 * generator bundles `src/policy/shell-policy-core.ts` into this artifact;
 * the descriptor, owned by `src/policy/codex-tool-dialect.ts`, is the only
 * codex-specific input.
 */
import { createAdapterPolicyTargets } from "../../../../policy/shell-policy-core";
import { CODEX_SHELL_POLICY_DESCRIPTOR } from "../../../../policy/codex-tool-dialect";

const codexPolicyTargets = createAdapterPolicyTargets(CODEX_SHELL_POLICY_DESCRIPTOR);

export const extractWriteTargets = codexPolicyTargets.extractWriteTargets;
export const extractInboundContentTargets = codexPolicyTargets.extractInboundContentTargets;
export const shouldCheckPolicyTarget = codexPolicyTargets.shouldCheckPolicyTarget;
export { CODEX_SHELL_POLICY_DESCRIPTOR };
