import {
  ANTHROPIC_COWORK_INIT_UNSUPPORTED_MESSAGE,
  installSoma,
  PAI_MIGRATION_REMOVED_NOTICE,
  planSomaInstall,
  applySomaInit,
  diagnoseSomaDoctor,
  planSomaInit,
  uninstallSoma,
  type UninstallClaudeCodeOptions,
} from "../flows/onboarding/index";
import { DOCTOR_SUPPORTED_SUBSTRATES, DOCTOR_UNSUPPORTED_SUBSTRATE_MESSAGE, isDoctorSubstrate, type SomaInstallOptions } from "../substrates/index";
import type { SomaDoctorDiagnosis, SomaInitPlan, SomaOnboardingOptions } from "../flows/onboarding/types";
import {
  MODE_FLAGS,
  TARGET_HOME_FLAGS,
  formatClaudeUninstallResult,
  formatInstallResult,
  formatPlan,
  parseOnboardingSubstrate,
} from "./substrate-lifecycle";
import { HOME_FLAGS, flagError, flagTable, flagUsage, lastSwitch, parseFlags, refuseUnknown } from "./flags";
import { warnDeprecatedYesFlag } from "./deprecated-flags";
import { SomaCliError } from "./errors";

export interface ParsedInitArgs {
  command: "init";
  apply: boolean;
  options: SomaOnboardingOptions;
}

export interface ParsedDoctorArgs {
  command: "doctor";
  options: SomaOnboardingOptions;
}

export interface ParsedAdoptArgs {
  command: "adopt";
  substrate: "claude";
  mode: "plan" | "apply" | "uninstall";
  options: SomaInstallOptions & UninstallClaudeCodeOptions;
}

export type ParsedOnboardingArgs = ParsedInitArgs | ParsedDoctorArgs | ParsedAdoptArgs;

const DOCTOR_FLAGS = flagTable({ ...HOME_FLAGS, "--substrate": { value: `<${DOCTOR_SUPPORTED_SUBSTRATES.join("|")}>`, parse: parseSubstrateFlag } });
/** `--yes` is the deprecated spelling of `--apply`, so the usage leaves it out. */
const INIT_MODE_FLAGS = flagTable({ ...MODE_FLAGS, "--yes": {} });
const ADOPT_MODE_FLAGS = flagTable({ ...MODE_FLAGS, "--uninstall": {} });

export const ONBOARDING_FLAGS = {
  init: flagTable({ ...INIT_MODE_FLAGS, ...DOCTOR_FLAGS }),
  doctor: DOCTOR_FLAGS,
  adopt: flagTable({ ...ADOPT_MODE_FLAGS, ...TARGET_HOME_FLAGS }),
};

const ADOPT_CLAUDE_USAGE = `Usage: soma adopt claude ${flagUsage(ONBOARDING_FLAGS.adopt)}`;
const INIT_USAGE = `Usage: soma init ${flagUsage({ ...MODE_FLAGS, ...DOCTOR_FLAGS })}`;
const DOCTOR_USAGE = `Usage: soma doctor ${flagUsage(DOCTOR_FLAGS)}`;

export const ONBOARDING_COMMAND_HELP: Record<ParsedOnboardingArgs["command"], { usage: string; subcommands?: Record<string, string> }> = {
  init: {
    usage: INIT_USAGE,
  },
  doctor: {
    usage: DOCTOR_USAGE,
  },
  adopt: {
    usage: ADOPT_CLAUDE_USAGE,
    subcommands: { claude: ADOPT_CLAUDE_USAGE },
  },
};

export function parseInitArgs(args: string[]): ParsedInitArgs {
  const [, ...rest] = args;
  for (const arg of rest) if (arg === "--yes") warnDeprecatedYesFlag();
  const mode = lastSwitch(INIT_MODE_FLAGS, rest);
  // The mode flags are taken out first, so one between a flag and its value does not separate them.
  const optionArgs = rest.filter((arg) => !Object.hasOwn(INIT_MODE_FLAGS, arg));
  return { command: "init", apply: mode === "--apply" || mode === "--yes", options: parseFlags(DOCTOR_FLAGS, optionArgs, flagError, refuseUnknown) };
}

export function parseDoctorArgs(args: string[]): ParsedDoctorArgs {
  const [, ...rest] = args;
  const options = parseFlags(DOCTOR_FLAGS, rest, flagError, refuseUnknown);
  if (options.substrate && !isDoctorSubstrate(options.substrate)) {
    throw new Error(DOCTOR_UNSUPPORTED_SUBSTRATE_MESSAGE);
  }
  return { command: "doctor", options };
}

export function parseAdoptArgs(args: string[]): ParsedAdoptArgs {
  const [command, substrate, ...rest] = args;
  if (command !== "adopt" || substrate !== "claude") {
    throw new Error(ONBOARDING_COMMAND_HELP.adopt.subcommands?.[substrate] ?? ONBOARDING_COMMAND_HELP.adopt.usage);
  }
  const { homeDir, somaHome, substrateHome } = parseFlags(ONBOARDING_FLAGS.adopt, rest, flagError, (argument) => {
    // `soma adopt claude --help` never gets here; a direct caller does.
    if (argument === "--help") throw new Error(ADOPT_CLAUDE_USAGE);
    refuseUnknown(argument);
  });
  const last = lastSwitch(ADOPT_MODE_FLAGS, rest);
  return {
    command: "adopt",
    substrate: "claude",
    mode: last === "--apply" ? "apply" : last === "--uninstall" ? "uninstall" : "plan",
    options: {
      ...(homeDir !== undefined && { homeDir }),
      ...(somaHome !== undefined && { somaHome }),
      ...(substrateHome !== undefined && { substrateHome }),
    },
  };
}

function parseSubstrateFlag(value: string): NonNullable<SomaOnboardingOptions["substrate"]> {
  const substrate = parseOnboardingSubstrate(value);
  if (substrate === "anthropic-cowork") throw new Error(ANTHROPIC_COWORK_INIT_UNSUPPORTED_MESSAGE);
  return substrate;
}

export async function runOnboardingCli(parsed: ParsedOnboardingArgs): Promise<string> {
  if (parsed.command === "doctor") {
    const diagnosis = await diagnoseSomaDoctor(parsed.options);
    const text = formatSomaDoctorDiagnosis(diagnosis);
    // soma#370: CI-friendly exit codes — 0 clean, 1 warnings/drift, 2 errors
    // (a rendered projection file missing on disk). Mirrors the
    // SomaCliError(text, exitCode) pattern the `vsa` command already uses
    // (src/cli.ts) to propagate a non-zero exit through the top-level
    // try/catch without changing this function's return type for the
    // common (clean) case.
    if (diagnosis.status === "error") throw new SomaCliError(text, 2);
    if (diagnosis.status === "drift") throw new SomaCliError(text, 1);
    return text;
  }

  if (parsed.command === "init") {
    if (!parsed.apply) {
      return formatSomaInitPlan(await planSomaInit(parsed.options));
    }
    const applied = await applySomaInit(parsed.options);
    return formatSomaInitApplied(applied.steps, paiNoticeLines(applied.plan));
  }

  if (parsed.mode === "uninstall") {
    return formatClaudeUninstallResult(await uninstallSoma("claude-code", parsed.options));
  }
  if (parsed.mode === "plan") {
    return formatPlan(planSomaInstall("claude-code", parsed.options));
  }
  return formatInstallResult(await installSoma("claude-code", parsed.options));
}

function formatClaudeSkillsDetection(plan: SomaInitPlan): string {
  const dir = plan.detected.claudeSkillsDir;
  if (!dir) return "not found";
  switch (plan.detected.claudeSkillsStatus) {
    case "importable":
      return dir;
    case "empty":
      return `${dir} (empty — nothing to import)`;
    case "unreadable":
      // sage cycle 2 on #309: a read failure is not a structural verdict.
      return `${dir} (could not be read — check permissions, then run \`soma migrate claude-skills --from ${dir}\` for details)`;
    default:
      // sage review on #309: a non-flat tree must not be labeled
      // "empty" — point at the command that explains why.
      return `${dir} (found, but not an importable flat skills tree — run \`soma migrate claude-skills --from ${dir}\` for details)`;
  }
}

function formatSomaInitPlan(plan: SomaInitPlan): string {
  const claudeSkillsStatus = plan.detected.claudeSkillsStatus;
  const freshMachine =
    !plan.detected.paiInstall && (claudeSkillsStatus === "missing" || claudeSkillsStatus === "empty");
  return [
    `soma init — ${plan.mode === "apply" ? "apply plan" : "plan (dry-run; pass --apply to execute)"}`,
    "",
    "Creates the Soma home (identity, purpose, memory, skills, policy) and",
    "imports context from an existing Claude Code / PAI installation when one",
    "is detected.",
    "",
    `Home:       ${plan.homeDir}`,
    `Soma home:  ${plan.somaHome}`,
    `Substrate:  ${plan.substrate}`,
    "",
    "Detected import sources:",
    `  - PAI install:    ${plan.detected.paiInstall ?? "not found"}`,
    `  - Claude skills:  ${formatClaudeSkillsDetection(plan)}`,
    `  - CORE_USER:      ${plan.detected.coreUserDir ?? "not found"}`,
    ...(freshMachine
      ? ["", "No existing installation to import — starting from the Soma starter profile."]
      : []),
    "",
    "Soma state:",
    `  - exists:          ${plan.soma.exists ? "yes" : "no"}`,
    `  - starter profile: ${plan.soma.starterProfile ? "yes" : "no"}`,
    `  - skills:          ${plan.soma.skillsPopulated ? "populated" : "empty"}`,
    `  - Algorithm skill: ${plan.soma.algorithmSkillPresent ? "present" : "missing"}`,
    "",
    "Steps:",
    ...plan.steps.map((step, index) => `${index + 1}. ${step.kind === "command" ? step.command : step.action}`),
    ...paiNoticeLines(plan),
    "",
  ].join("\n");
}

function paiNoticeLines(plan: SomaInitPlan): string[] {
  return plan.detected.paiInstall ? ["", PAI_MIGRATION_REMOVED_NOTICE] : [];
}

function formatSomaInitApplied(
  results: { id: string; status: "applied" | "skipped"; detail: string }[],
  notice: string[],
): string {
  return [
    "soma init — applied",
    "",
    ...results.map((result) => `${result.id}: ${result.status}${result.detail ? ` (${result.detail})` : ""}`),
    ...notice,
    "",
  ].join("\n");
}

function formatSomaDoctorDiagnosis(diagnosis: SomaDoctorDiagnosis): string {
  if (diagnosis.status === "ok") {
    return [
      "soma doctor — ok",
      "",
      `Home:      ${diagnosis.homeDir}`,
      `Soma home: ${diagnosis.somaHome}`,
      "No onboarding drift detected.",
      // Informational findings don't constitute drift but are still worth
      // surfacing (e.g. discovery checks skipped because grok is absent).
      ...(diagnosis.findings.length > 0
        ? ["", "Notes:", ...diagnosis.findings.map((finding) => `- ${finding.id}: ${finding.message}\n  action: ${finding.action}`)]
        : []),
      "",
    ].join("\n");
  }
  return [
    diagnosis.status === "error" ? "soma doctor — errors detected" : "soma doctor — drift detected",
    "",
    `Home:      ${diagnosis.homeDir}`,
    `Soma home: ${diagnosis.somaHome}`,
    "",
    "Findings:",
    ...diagnosis.findings.map((finding) => `- ${finding.id}: ${finding.message}\n  action: ${finding.action}`),
    "",
  ].join("\n");
}
