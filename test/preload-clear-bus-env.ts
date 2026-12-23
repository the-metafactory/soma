/**
 * Test preload (bunfig.toml `[test] preload`): no test inherits the run
 * ledger's bus environment from the developer's shell. With these unset the
 * funnel in src/flows/goals/run-ledger.ts builds and publishes nothing, so a test that
 * completes a run cannot reach the real bus (node #820). Tests that need the
 * ledger on inject their own env.
 */
import { RUN_LEDGER_ENV_VARS } from "../src/flows/goals/run-ledger-env";

for (const name of RUN_LEDGER_ENV_VARS) {
  // eslint-disable-next-line @typescript-eslint/no-dynamic-delete -- the names are a fixed list
  delete process.env[name];
}

// The CLI honours SOMA_HOME (#1436), so a test that passes only a temp homeDir
// would otherwise write into whatever home the developer's shell names.
delete process.env.SOMA_HOME;

// Ranger runs this suite with RANGER_JOURNAL_PATH set. The VSA gate lets a
// ranger session through, so a test that reads process.env would see "allow".
delete process.env.RANGER_JOURNAL_PATH;
