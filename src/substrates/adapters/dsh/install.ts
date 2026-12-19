import type { SubstrateInstallSpec } from "../../install-spec";
import { configureDshAgentsPointer } from "./config-patch";
import { installDshHostPlugin } from "./plugin";
import { isDshSkillProjectionPath, projectDshHome } from "./adapter";
// The file sets are install facts declared in `./spec`; this module exports
// them unchanged so its own consumers keep working.
import { DSH_HOME_FILES, DSH_LIFECYCLE_FILES, DSH_PATCH_TARGETS, DSH_PROJECTED_SKILL_NAMES, DSH_STATIC_PROJECTION_FILES, dshInstallFacts } from "./spec";

export { DSH_HOME_FILES, DSH_LIFECYCLE_FILES, DSH_PATCH_TARGETS, DSH_PROJECTED_SKILL_NAMES, DSH_STATIC_PROJECTION_FILES };

export const dshInstallSpec: SubstrateInstallSpec<"dsh"> = {
  ...dshInstallFacts,
  homeProjection: {
    build: (input, context) => projectDshHome(input, context.somaHome, context.homeDir, context.somaRepoPath),
    isSkillProjectionPath: isDshSkillProjectionPath,
  },
  postProjection: [
    {
      name: "dsh-agents-pointer",
      run: async (context) => [await configureDshAgentsPointer(context.substrateHome, context.somaHome)],
    },
    {
      // Installer-managed host-plugin activation (see plugin.ts): copy the
      // plugin from the running soma installation into the soma home, add it
      // to the composed profile via pnpm, then upsert the marker-guarded
      // cordis.patch.yml row. Conditional by nature — skipped without a
      // composed profile — so it is deliberately NOT part of DSH_HOME_FILES.
      name: "dsh-host-plugin",
      run: async (context) => {
        const result = await installDshHostPlugin({ dshHome: context.substrateHome, somaHome: context.somaHome });
        for (const note of result.notes) console.log(`[dsh] ${note}`);
        return result.files;
      },
    },
  ],
  uninstall: {
    kind: "reserved",
    reason:
      "Removing Soma from a DSH home means unpatching the marker-guarded AGENTS.md block and cordis.patch.yml row, pruning skills/soma, removing registry symlinks, the copied integrations/dsh/soma-host under the soma home, and the profile's file: dependency. Patch counterparts exist (removeDshAgentsBlock, removeDshCordisPatchBlock) but the full uninstaller has not landed yet.",
  },
};
