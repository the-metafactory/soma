/**
 * Grok hook assets, still read at runtime, not inlined with the
 * `with { type: "text" }` imports the codex adapter uses for soma#531.
 * Consequence: `soma install grok --apply` does not work from a compiled
 * binary (ENOENT under /$bunfs).
 */
import { readFileSync } from "node:fs";

const ASSETS = {
  "grok-hook-entry.mjs": "./grok-hook-entry.mjs",
  "soma-hook-steps.mjs": "../../shared/soma-hook-steps.mjs",
  "soma-lifecycle.mjs": "./soma-lifecycle.mjs",
};

export function readGrokHookAsset(name: keyof typeof ASSETS): string {
  return readFileSync(new URL(ASSETS[name], import.meta.url), "utf8");
}
