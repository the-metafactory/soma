// Antigravity hook assets, inlined at bundle time so they survive `bun build --compile`.
// @ts-expect-error text import: inlined by bun, unknown to tsc
import somaHookEntry from "./soma-hook-entry.mjs" with { type: "text" };
// @ts-expect-error text import: inlined by bun, unknown to tsc
import somaPolicyNormalize from "./soma-policy-normalize.mjs" with { type: "text" };

type AntigravityHookAsset = "soma-hook-entry.mjs" | "soma-policy-normalize.mjs";

const ASSETS: Record<AntigravityHookAsset, string> = {
  "soma-hook-entry.mjs": somaHookEntry as string,
  "soma-policy-normalize.mjs": somaPolicyNormalize as string,
};

export function readAntigravityHookAsset(name: AntigravityHookAsset): string {
  return ASSETS[name];
}
