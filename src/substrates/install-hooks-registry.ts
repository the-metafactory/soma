// The executable half of every install spec. Each `adapters/<id>/install`
// module composes its facts with its projection builders, install steps and
// uninstaller, so importing this registry reaches all eight adapters' code.
// The imports are static on purpose: `scripts/check-boundaries.ts` records a
// dynamic `import()` as an edge too, so a lazy loader would not shrink the
// closure. A caller that reads facts only uses `install-spec-registry.ts`.
import { anthropicCoworkInstallSpec } from "./adapters/anthropic-cowork/install";
import { antigravityInstallSpec } from "./adapters/antigravity/install";
import { claudeCodeInstallSpec } from "./adapters/claude-code/install";
import { codexInstallSpec } from "./adapters/codex/install";
import { cursorInstallSpec } from "./adapters/cursor/install";
import { dshInstallSpec } from "./adapters/dsh/install";
import { grokInstallSpec } from "./adapters/grok/install";
import { piDevInstallSpec } from "./adapters/pi-dev/install";
import type { InstallSpecHooks, SubstrateInstallSpec } from "./install-spec";
import type { InstallSubstrate } from "../policy/types";

type InstallSpecRegistry = { [S in InstallSubstrate]: SubstrateInstallSpec<S> };

const INSTALL_SPECS = {
  codex: codexInstallSpec,
  "pi-dev": piDevInstallSpec,
  "claude-code": claudeCodeInstallSpec,
  cursor: cursorInstallSpec,
  grok: grokInstallSpec,
  dsh: dshInstallSpec,
  antigravity: antigravityInstallSpec,
  "anthropic-cowork": anthropicCoworkInstallSpec,
} satisfies InstallSpecRegistry;

/** The adapter's own `*InstallSpec` object: facts and hooks together. */
export function installSpecWithHooksFor<S extends InstallSubstrate>(substrate: S): InstallSpecRegistry[S] {
  return INSTALL_SPECS[substrate];
}

export function installHooksFor<S extends InstallSubstrate>(substrate: S): InstallSpecHooks<S> {
  return installSpecWithHooksFor(substrate);
}

export function allInstallSpecsWithHooks(): readonly SubstrateInstallSpec[] {
  return Object.values(INSTALL_SPECS);
}
