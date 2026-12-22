import { defaultSomaHome } from "../core/index";
import { inspectRuntimeArtifact, isRuntimeArtifactTarget, rollbackRuntimeArtifact, RUNTIME_ARTIFACT_TARGETS, type RuntimeArtifactTarget } from "../substrates/index";
import { FlagFault, HOME_FLAGS, flagError, flagTable, flagUsage, parseFlags } from "./flags";

export interface ParsedRuntimeArgs { command: "runtime"; action: "status" | "rollback"; target: RuntimeArtifactTarget; somaHome?: string; }
const RUNTIME_FLAGS = flagTable({
  "--target": { value: `<${RUNTIME_ARTIFACT_TARGETS.join("|")}>`, required: "by-caller", parse: parseTarget },
  "--soma-home": HOME_FLAGS["--soma-home"],
});

export const RUNTIME_COMMAND_HELP = {
  usage: `Usage: soma runtime <status|rollback> ${flagUsage(RUNTIME_FLAGS)}`,
  subcommands: {
    status: `Usage: soma runtime status ${flagUsage(RUNTIME_FLAGS)}`,
    rollback: `Usage: soma runtime rollback ${flagUsage(RUNTIME_FLAGS)}`,
  },
};

function parseTarget(value: string): RuntimeArtifactTarget {
  if (!isRuntimeArtifactTarget(value)) throw new FlagFault("invalid", `unknown runtime target ${value}`);
  return value;
}

export function parseRuntimeArgs(args: string[]): ParsedRuntimeArgs {
  const [, action, ...rest] = args;
  if (action !== "status" && action !== "rollback") throw new Error(RUNTIME_COMMAND_HELP.usage);
  const usage = RUNTIME_COMMAND_HELP.subcommands[action];
  const { target, somaHome } = parseFlags(
    RUNTIME_FLAGS,
    // The older spelling of --target, which recovery hints still print; the usage leaves it out.
    rest.map((argument) => argument === "--substrate" ? "--target" : argument),
    (fault) => fault.kind === "invalid" ? new Error(`${fault.message}.\n${usage}`) : flagError(fault),
    () => { throw new Error(usage); },
  );
  if (target === undefined) throw new Error(usage);
  return { command: "runtime", action, target, somaHome };
}

export async function runRuntimeCli(args: ParsedRuntimeArgs): Promise<string> {
  const somaHome = defaultSomaHome({ somaHome: args.somaHome });
  if (args.action === "rollback") {
    const state = await rollbackRuntimeArtifact(somaHome, args.target);
    return `soma runtime — activated retained ${args.target} artifact ${state.active}`;
  }
  const result = await inspectRuntimeArtifact(somaHome, args.target);
  if (result.status === "ready") return `soma runtime — active ${args.target} artifact ${result.state?.active}`;
  return `soma runtime — ${args.target} ${result.status}${result.detail ? `: ${result.detail}` : ""}`;
}
