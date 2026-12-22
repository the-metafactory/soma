import { defaultSomaHome } from "../core/index";
import { inspectRuntimeArtifact, isRuntimeArtifactTarget, rollbackRuntimeArtifact, RUNTIME_ARTIFACT_TARGETS, type RuntimeArtifactTarget } from "../substrates/index";
import { FlagFault, HOME_FLAGS, flagError, flagTable, flagUsage, parseFlags } from "./flags";

export interface ParsedRuntimeArgs { command: "runtime"; action: "status" | "rollback"; target: RuntimeArtifactTarget; somaHome?: string; }
const TARGET_VALUE = { value: `<${RUNTIME_ARTIFACT_TARGETS.join("|")}>`, required: "by-caller", parse: parseTarget } as const;
const RUNTIME_FLAGS = flagTable({ "--target": TARGET_VALUE, "--soma-home": HOME_FLAGS["--soma-home"] });
/** `--substrate` is the older spelling of `--target`. Recovery hints still print it; the usage leaves it out. */
const PARSED_FLAGS = flagTable({ ...RUNTIME_FLAGS, "--substrate": TARGET_VALUE });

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
  const { target, substrate, somaHome } = parseFlags(
    PARSED_FLAGS,
    rest,
    (fault) => fault.kind === "invalid" ? new Error(usage) : flagError(fault),
    () => { throw new Error(usage); },
  );
  const last = rest.lastIndexOf("--substrate") > rest.lastIndexOf("--target") ? substrate : target;
  if (last === undefined) throw new Error(usage);
  return { command: "runtime", action, target: last, somaHome };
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
