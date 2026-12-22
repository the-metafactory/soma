/**
 * The policy-target extractor set Grok's shipped hook imports.
 *
 * `grok-policy-targets.mjs` is generated from this file by
 * `scripts/generate-hook-bundles.ts`; every byte of shell parsing and target
 * extraction lives in `src/policy/shell-policy-core.ts` and stays out of this
 * bundle (the generator leaves the `./shell-policy-core.mjs` sibling external).
 * The bundle holds Grok's own surface only: its descriptor, owned by
 * `src/policy/grok-tool-dialect.ts`.
 */
import {
  createAdapterPolicyTargets,
} from "../../../../policy/shell-policy-core";
import { GROK_SHELL_POLICY_DESCRIPTOR } from "../../../../policy/grok-tool-dialect";

const grokPolicyTargets = createAdapterPolicyTargets(GROK_SHELL_POLICY_DESCRIPTOR);

export const extractWriteTargets = grokPolicyTargets.extractWriteTargets;
export const extractInboundContentTargets = grokPolicyTargets.extractInboundContentTargets;
export const shouldCheckPolicyTarget = grokPolicyTargets.shouldCheckPolicyTarget;
export { GROK_SHELL_POLICY_DESCRIPTOR };
