// Facts only: each adapter's `spec.ts` declares its home files and skill-loader
// facts without its projection code. A caller that runs an install reads the
// hooks through the hooks registry; importing it, or any adapter's install
// module, here would put every adapter's code back in this module's closure
// (test/boundaries.test.ts guards this).
import { anthropicCoworkInstallFacts } from "./adapters/anthropic-cowork/spec";
import { antigravityInstallFacts } from "./adapters/antigravity/spec";
import { claudeCodeInstallFacts } from "./adapters/claude-code/spec";
import { codexInstallFacts } from "./adapters/codex/spec";
import { cursorInstallFacts } from "./adapters/cursor/spec";
import { dshInstallFacts } from "./adapters/dsh/spec";
import { grokInstallFacts } from "./adapters/grok/spec";
import { piDevInstallFacts } from "./adapters/pi-dev/spec";
import type { InstallSpecFacts } from "./install-spec";
import type { InstallSubstrate } from "../policy/types";

type InstallFactsRegistry = { [S in InstallSubstrate]: InstallSpecFacts<S> };

const INSTALL_FACTS = {
  codex: codexInstallFacts,
  "pi-dev": piDevInstallFacts,
  "claude-code": claudeCodeInstallFacts,
  cursor: cursorInstallFacts,
  grok: grokInstallFacts,
  dsh: dshInstallFacts,
  antigravity: antigravityInstallFacts,
  "anthropic-cowork": anthropicCoworkInstallFacts,
} satisfies InstallFactsRegistry;

export function installSpecFor<S extends InstallSubstrate>(substrate: S): InstallFactsRegistry[S] {
  return INSTALL_FACTS[substrate];
}

export function allInstallSpecs(): readonly InstallSpecFacts[] {
  return Object.values(INSTALL_FACTS);
}

export function isRegisteredInstallSubstrate(value: string | undefined): value is InstallSubstrate {
  return value !== undefined && Object.prototype.hasOwnProperty.call(INSTALL_FACTS, value);
}

export function defaultSubstrateHome(substrate: InstallSubstrate): string {
  return installSpecFor(substrate).defaultHome;
}
