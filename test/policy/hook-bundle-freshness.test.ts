import { afterAll, beforeAll, expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { HOOK_BUNDLES, REPO_ROOT, renderHookBundles } from "../../scripts/generate-hook-bundles";

/**
 * Freshness gate for the generated hook policy-target bundles (S4).
 *
 * The codex and grok hooks ship as standalone `.mjs` files that must run under
 * Bun and Node without a checkout, so they cannot import `src/` at runtime.
 * `scripts/generate-hook-bundles.ts` derives them from
 * `src/policy/shell-policy-core.ts` and the adapters' descriptors. Editing that
 * TypeScript without regenerating leaves a shipped hook enforcing stale
 * security logic — exactly the drift this slice removes — so it fails here.
 *
 * Regenerate with `bun run generate-hook-bundles`.
 */

let rendered: Record<string, string> = {};

beforeAll(async () => {
  rendered = await renderHookBundles();
}, 120_000);

afterAll(() => {
  rendered = {};
});

test("every shipped hook policy-target bundle matches the TypeScript it is built from", () => {
  const stale = HOOK_BUNDLES.filter((spec) => {
    const onDisk = readFileSync(join(REPO_ROOT, spec.artifact), "utf8");
    return onDisk !== rendered[spec.artifact];
  }).map((spec) => `${spec.artifact} is stale: run \`bun run generate-hook-bundles\``);

  expect(stale).toEqual([]);
});

test("a hook bundle is standalone: no checkout path, no process cwd read", () => {
  // The artifacts are projected into a substrate home, so a checkout path in
  // the bytes would leak the machine layout and a `process.cwd()` read would
  // resolve relative paths against the substrate's directory instead of the
  // tool call's own cwd.
  for (const spec of HOOK_BUNDLES) {
    const text = rendered[spec.artifact];
    expect({ artifact: spec.artifact, leak: text.includes(REPO_ROOT) }).toEqual({ artifact: spec.artifact, leak: false });
    expect({ artifact: spec.artifact, cwdRead: text.includes("process.cwd") }).toEqual({ artifact: spec.artifact, cwdRead: false });
  }
});

test("a hook bundle imports only node builtins and its declared siblings", () => {
  for (const spec of HOOK_BUNDLES) {
    const specifiers = [...rendered[spec.artifact].matchAll(/^import\s.*?from\s+"([^"]+)";$/gmu)].map((match) => match[1]);
    const unexpected = specifiers.filter(
      (specifier) => !specifier.startsWith("node:") && !(spec.siblings ?? []).some((sibling) => sibling.path === specifier),
    );
    expect({ artifact: spec.artifact, unexpected }).toEqual({ artifact: spec.artifact, unexpected: [] });
  }
});

test("the bundle banner names the entry it is built from and the adapter's uninstall marker", () => {
  for (const spec of HOOK_BUNDLES) {
    const banner = rendered[spec.artifact].split("\n").slice(0, 6).join("\n");
    expect({ artifact: spec.artifact, namesEntry: banner.includes(`from ${spec.entry}.`) }).toEqual({
      artifact: spec.artifact,
      namesEntry: true,
    });
    if (spec.marker !== undefined) {
      expect({ artifact: spec.artifact, namesMarker: banner.includes(`Soma ownership marker: ${spec.marker}`) }).toEqual({
        artifact: spec.artifact,
        namesMarker: true,
      });
    }
  }
});
