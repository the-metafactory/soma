/**
 * Codex hook assets, inlined at bundle time so they survive `bun build --compile`.
 *
 * These were read at runtime via `readFileSync(new URL("./x.mjs",
 * import.meta.url))`. Inside a single-file bundle that resolves to
 * `/$bunfs/root/…`, where the .mjs files do not exist, so `soma install codex
 * --apply` died with ENOENT before writing anything (soma#531 — the c-005 pack
 * ships a compiled soma to people who have no bun and no repo).
 *
 * `with { type: "text" }` makes bun inline the bytes at bundle time and still
 * read from disk in dev, so both paths get the same content. TypeScript has no
 * notion of text imports and resolves `.mjs` as a module, hence the
 * suppressions — a blanket `declare module "*.mjs"` is NOT an option: grok
 * imports `grok-hook-verbs.mjs` as a real module elsewhere, and a global text
 * declaration would break that.
 */
// @ts-expect-error text import: inlined by bun, unknown to tsc
import codexHookEntry from "./codex-hook-entry.mjs" with { type: "text" };
// @ts-expect-error text import: inlined by bun, unknown to tsc
import somaLifecycle from "./soma-lifecycle.mjs" with { type: "text" };
// @ts-expect-error text import: inlined by bun, unknown to tsc
import somaHookSteps from "../../shared/soma-hook-steps.mjs" with { type: "text" };

type CodexHookAsset =
  | "codex-hook-entry.mjs"
  | "soma-hook-steps.mjs"
  | "soma-lifecycle.mjs";

const ASSETS: Record<CodexHookAsset, string> = {
  "codex-hook-entry.mjs": codexHookEntry as string,
  "soma-hook-steps.mjs": somaHookSteps as string,
  "soma-lifecycle.mjs": somaLifecycle as string,
};

export function readCodexHookAsset(name: CodexHookAsset): string {
  return ASSETS[name];
}
