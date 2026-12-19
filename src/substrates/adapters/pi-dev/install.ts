import { installToolNudges } from "../shared/tool-nudges";
import type { SubstrateInstallSpec } from "../../install-spec";
import { validatePiDevInstallRuntime } from "./version";
import { isPiDevSkillProjectionPath, projectPiDevHome } from "./adapter";
// The home file set is an install fact declared in `./spec`; this module
// exports it unchanged so its own consumers keep working.
import { PI_DEV_HOME_FILES, piDevInstallFacts } from "./spec";

export { PI_DEV_HOME_FILES };

export const piDevInstallSpec: SubstrateInstallSpec<"pi-dev"> = {
  ...piDevInstallFacts,
  homeProjection: {
    build: (input, context) => projectPiDevHome(input, context.somaHome, context.homeDir, context.somaRepoPath),
    isSkillProjectionPath: isPiDevSkillProjectionPath,
  },
  validator: validatePiDevInstallRuntime,
  postProjection: [{ name: "tool-nudges", run: installToolNudges }],
  uninstall: {
    kind: "reserved",
    reason: "Pi.dev uninstall is not implemented yet; extension and skill removal need a follow-up that preserves user-owned Pi.dev agent files.",
  },
};
