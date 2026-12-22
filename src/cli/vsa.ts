import { mkdir, readFile, rename, stat } from "node:fs/promises";
import { dirname, isAbsolute, join } from "node:path";
import {
  VsaFileReadError,
  VsaReconcileConflictError,
  appendVsaEntry,
  checkCompleteness,
  getActiveVsa,
  hasErrorConflict,
  isVsaAppendKind,
  readVsaAt,
  reconcileVsa,
  vsaDir,
  vsaPath,
  listAvailableTiers,
  listVsas,
  resolveSomaHome,
  scaffoldVsa,
  setActiveVsa,
  type EffortTier,
  type VerificationStateArtifact,
  type VsaAppendField,
  type VsaListEntry,
  type VsaConflictPolicy,
  type VsaReconcileReport,
} from "../vsa/index";
import { checkProjectVsa } from "../vsa/vsa-project";
import { evaluateVsaReadBeforeEditGate, SOMA_SESSION_ENV, vsaGateActorFromEnv, vsaGateCallFromToolInput } from "../policy/index";
import { datePrefixSlug, isEnoent } from "../core/index";
import { ALGORITHM_PHASES, type AlgorithmPhase } from "../core/types";
import { HOME_FLAGS, flagTable, flagUsage, parseFlags, type FlagOptions } from "./flags";
import { optionValue } from "./parse-utils";

/**
 * `soma vsa <action>` CLI surface (#36). Thin shell over the library
 * (#34) — every command is exit-code correct, every mutation is
 * dry-runnable, every error is contextualized.
 */

export interface VsaCliResult {
  exitCode: 0 | 1 | 2;
  text: string;
}

export async function runVsaCli(rawArgs: string[]): Promise<VsaCliResult> {
  const args = [...rawArgs];
  const action = args.shift();
  if (action === undefined || action === "help") {
    return { exitCode: 0, text: VSA_USAGE };
  }
  try {
    switch (action) {
      case "list":
        return await runList(args);
      case "show":
        return await runShow(args);
      case "active":
        return await runActive(args);
      case "use":
        return await runUse(args);
      case "scaffold":
        return await runScaffold(args);
      case "check":
        return await runCheck(args);
      case "append":
        return await runAppend(args);
      case "reconcile":
        return await runReconcile(args);
      case "archive":
        return await runArchive(args);
      case "skill":
        return await runSkill(args);
      case "gate":
        return await runGate(args);
      default:
        return { exitCode: 2, text: `Unknown soma vsa action: '${action}'.\n\n${VSA_USAGE}` };
    }
  } catch (error: unknown) {
    const message = error instanceof Error ? error.message : String(error);
    // Distinguish user errors (validation, missing slug) from system errors.
    const exitCode: 0 | 1 | 2 = /Invalid|requires|already exists|not found|no active/i.test(message) ? 1 : 2;
    return { exitCode, text: `Error: ${message}\n` };
  }
}

const DRY_RUN_FLAGS = flagTable({ "--dry-run": {}, ...HOME_FLAGS });
const LIST_FLAGS = flagTable({ "--phase": { value: "<phase>" }, "--active-only": {}, ...HOME_FLAGS });
const ACTIVE_FLAGS = flagTable({ "--json": {}, ...HOME_FLAGS });
const SCAFFOLD_FLAGS = flagTable({
  "--slug": { value: "<name>", required: "by-caller" },
  "--effort": { value: "<E1|E2|E3|E4|E5>", required: "by-caller" },
  "--goal": { value: "<text>", required: "by-caller" },
  "--force": {},
  "--dry-run": {},
});
const DECISION_FLAGS = flagTable({ "--text": { value: "<text>", required: "by-caller" } });
const CHANGELOG_FLAGS = flagTable({
  "--conjectured": { value: "<text>", required: "by-caller" },
  "--refuted-by": { value: "<text>", required: "by-caller" },
  "--learned": { value: "<text>", required: "by-caller" },
  "--criterion-now": { value: "<text>", required: "by-caller" },
});
const VERIFICATION_FLAGS = flagTable({
  "--criterion": { value: "<id>", required: "by-caller" },
  "--probe": { value: "<type>", required: "by-caller" },
  "--evidence": { value: "<text>", required: "by-caller" },
});
const APPEND_FLAGS = flagTable({ "--phase": { value: "<phase>" }, "--dry-run": {} });
const RECONCILE_FLAGS = flagTable({
  "--on-conflict": { value: "<error|prefer-master|prefer-feature>" },
  "--dry-run": {},
  "--json": {},
});
const GATE_FLAGS = flagTable({
  "--cwd": { value: "<dir>", required: "by-caller" },
  "--tool-name": { value: "<name>", required: "by-caller" },
  "--tool-input-env": { value: "<name>", required: "by-caller" },
  "--session-id": { value: "<id>" },
  ...HOME_FLAGS,
  "--json": {},
});

/** Every verb accepts the flags of all verbs and ignores the ones it does not use. */
const VSA_FLAGS = flagTable({
  ...DRY_RUN_FLAGS, ...LIST_FLAGS, ...ACTIVE_FLAGS, ...SCAFFOLD_FLAGS, ...DECISION_FLAGS, ...CHANGELOG_FLAGS,
  ...VERIFICATION_FLAGS, ...APPEND_FLAGS, ...RECONCILE_FLAGS, ...GATE_FLAGS,
});

interface ParsedVsaArgs {
  options: FlagOptions<typeof HOME_FLAGS>;
  flags: Omit<FlagOptions<typeof VSA_FLAGS>, "homeDir" | "somaHome">;
  positional: string[];
}

function parseVsaFlags(args: string[]): ParsedVsaArgs {
  const positional: string[] = [];
  const { homeDir, somaHome, ...flags } = parseFlags(VSA_FLAGS, args, (fault) => new Error(`${fault.message}.`), (argument) => {
    if (argument.startsWith("--")) throw new Error(`Unknown flag: '${argument}'.`);
    positional.push(argument);
  });
  return { options: { homeDir, somaHome }, flags, positional };
}

function requirePositionalSlug(args: string[], action: string): string | { error: string } {
  if (args.length === 0) return { error: `soma vsa ${action} requires <slug>.\n` };
  const slug = args[0];
  if (slug.startsWith("--")) return { error: `soma vsa ${action} requires <slug>.\n` };
  return slug;
}

/**
 * Shared <slug> + flag parser for commands that take a positional slug
 * plus optional flags. Returns either { slug, parsed } on success or an
 * VsaCliResult to bubble straight up. Extracted to keep show/use/check/
 * archive consistent and reduce duplication (Sage round-2 suggestion).
 */
function parseSlugAction(args: string[], action: string): { slug: string; parsed: ParsedVsaArgs } | VsaCliResult {
  const slugOrError = requirePositionalSlug(args, action);
  if (typeof slugOrError !== "string") return { exitCode: 1, text: slugOrError.error };
  return { slug: slugOrError, parsed: parseVsaFlags(args.slice(1)) };
}

/**
 * Single source of truth for the `soma vsa` help surface. Exported so the
 * cli.ts top-level help renderer can re-use it instead of duplicating
 * subcommand strings (Sage round-1 maintainability suggestion).
 */
export const VSA_USAGE_HEADER = "Usage: soma vsa <list|show|active|use|scaffold|check|append|reconcile|archive|skill|gate> [options]";

export const VSA_SUBCOMMAND_HELP: Record<string, string> = {
  list: `Usage: soma vsa list ${flagUsage(LIST_FLAGS)}`,
  show: `Usage: soma vsa show <slug> ${flagUsage(HOME_FLAGS)}`,
  active: `Usage: soma vsa active ${flagUsage(ACTIVE_FLAGS)}`,
  use: `Usage: soma vsa use <slug> ${flagUsage(DRY_RUN_FLAGS)}`,
  scaffold: `Usage: soma vsa scaffold ${flagUsage(SCAFFOLD_FLAGS)}`,
  check: `Usage: soma vsa check <slug> ${flagUsage(HOME_FLAGS)} | soma vsa check --project <repo-dir|VSA.md>`,
  append: `Usage: soma vsa append <slug> decision ${flagUsage(DECISION_FLAGS)} | changelog ${flagUsage(CHANGELOG_FLAGS)} | verification ${flagUsage(VERIFICATION_FLAGS)} ${flagUsage(APPEND_FLAGS)}`,
  reconcile: `Usage: soma vsa reconcile <slug> <feature-vsa-path> ${flagUsage(RECONCILE_FLAGS)}`,
  archive: `Usage: soma vsa archive <slug> ${flagUsage(DRY_RUN_FLAGS)}`,
  skill: `Usage: soma vsa skill upgrade ${flagUsage(DRY_RUN_FLAGS)}`,
  gate: `Usage: soma vsa gate ${flagUsage(GATE_FLAGS)}`,
};

const VSA_USAGE = [
  VSA_USAGE_HEADER,
  "",
  "Actions:",
  ...Object.entries(VSA_SUBCOMMAND_HELP).map(([name, usage]) => `  ${name.padEnd(10)} ${usage}`),
  "",
  "Common options:",
  "  --home-dir <path>     Override $HOME",
  "  --soma-home <path>    Override ~/.soma",
  "",
].join("\n");

async function runList(args: string[]): Promise<VsaCliResult> {
  const { options, flags: { phase, activeOnly } } = parseVsaFlags(args);
  const entries = await listVsas(options);
  // --active-only narrows to the currently-active VSA (per
  // memory/STATE/active.json), NOT all non-complete VSAs (Sage
  // round-1 important). If no active slug is set, the result is empty.
  const activeSlug = activeOnly
    ? (await getActiveVsa(options))?.activeSlug ?? null
    : null;
  const filtered = entries.filter((e) => {
    if (activeOnly && e.slug !== activeSlug) return false;
    if (phase !== undefined && e.phase !== phase) return false;
    return true;
  });
  if (filtered.length === 0) {
    return { exitCode: 0, text: "No VSAs found.\n" };
  }
  return { exitCode: 0, text: `${renderList(filtered)}\n` };
}

function renderList(entries: VsaListEntry[]): string {
  const headers = ["SLUG", "PHASE", "PROGRESS", "UPDATED"];
  const rows = entries.map((e) => [e.slug, e.phase, e.progress, e.updated]);
  const widths = headers.map((h, i) => Math.max(h.length, ...rows.map((r) => r[i].length)));
  const fmt = (row: string[]): string => row.map((cell, i) => cell.padEnd(widths[i])).join("  ");
  return [fmt(headers), fmt(headers.map((_, i) => "-".repeat(widths[i]))), ...rows.map(fmt)].join("\n");
}

async function runShow(args: string[]): Promise<VsaCliResult> {
  const result = parseSlugAction(args, "show");
  if ("exitCode" in result) return result;
  const { slug, parsed } = result;
  const somaHome = resolveSomaHome(parsed.options);
  const path = vsaPath(somaHome, slug);
  try {
    const raw = await readFile(path, "utf8");
    return { exitCode: 0, text: raw.endsWith("\n") ? raw : `${raw}\n` };
  } catch (error: unknown) {
    if (error instanceof Error && "code" in error && error.code === "ENOENT") {
      return { exitCode: 1, text: `VSA not found: '${slug}'\n` };
    }
    throw error;
  }
}

async function runActive(args: string[]): Promise<VsaCliResult> {
  const { options, flags } = parseVsaFlags(args);
  const state = await getActiveVsa(options);
  if (state?.activeSlug == null) {
    return { exitCode: 1, text: "no active VSA\n" };
  }
  if (flags.json) {
    return { exitCode: 0, text: `${JSON.stringify(state, null, 2)}\n` };
  }
  return { exitCode: 0, text: `${state.activeSlug}\n` };
}

async function runUse(args: string[]): Promise<VsaCliResult> {
  const result = parseSlugAction(args, "use");
  if ("exitCode" in result) return result;
  const { slug, parsed } = result;
  const somaHome = resolveSomaHome(parsed.options);
  try {
    await stat(vsaPath(somaHome, slug));
  } catch (error: unknown) {
    if (error instanceof Error && "code" in error && error.code === "ENOENT") {
      return { exitCode: 1, text: `VSA not found: '${slug}'. Scaffold one with: soma vsa scaffold --slug ${slug} --effort E1 --goal "..."\n` };
    }
    throw error;
  }
  if (parsed.flags.dryRun) {
    const current = await getActiveVsa(parsed.options);
    const currentSlug = current?.activeSlug ?? "(none)";
    return {
      exitCode: 0,
      text: `[dry-run] Would set active VSA: ${currentSlug} → ${slug}\n`,
    };
  }
  const setResult = await setActiveVsa(slug, parsed.options);
  const prev = setResult.previousSlug ?? "(none)";
  return {
    exitCode: 0,
    text: `Active VSA set: ${prev} → ${slug}\n`,
  };
}

async function runScaffold(args: string[]): Promise<VsaCliResult> {
  const { options, flags: { goal, force, dryRun, ...flags } } = parseVsaFlags(args);
  const slug = flags.slug === undefined ? undefined : datePrefixSlug(flags.slug);
  const effort = flags.effort?.toUpperCase() as EffortTier | undefined;
  if (slug === undefined) return { exitCode: 1, text: "soma vsa scaffold requires --slug.\n" };
  if (effort === undefined) return { exitCode: 1, text: "soma vsa scaffold requires --effort.\n" };
  if (goal === undefined) return { exitCode: 1, text: "soma vsa scaffold requires --goal.\n" };
  if (!listAvailableTiers().includes(effort)) {
    return { exitCode: 1, text: `Invalid effort tier: '${effort}'. Must be one of ${listAvailableTiers().join(", ")}.\n` };
  }
  const somaHome = resolveSomaHome(options);
  const targetPath = vsaPath(somaHome, slug);
  const exists = await stat(targetPath).then(() => true, () => false);
  if (exists && !force) {
    return { exitCode: 1, text: `VSA already exists: '${slug}'. Use --force to overwrite.\n` };
  }
  if (dryRun) {
    return {
      exitCode: 0,
      text: `[dry-run] Would scaffold ${slug} (${effort}) → ${targetPath}\n`,
    };
  }
  const { path } = await scaffoldVsa({ ...options, slug, effort, goal });
  return { exitCode: 0, text: `Scaffolded ${slug} (${effort}) → ${path}\n` };
}

async function runCheck(args: string[]): Promise<VsaCliResult> {
  if (args[0] === "--project") return runCheckProject(optionValue(args, 0));
  const result = parseSlugAction(args, "check");
  if ("exitCode" in result) return result;
  const { slug, parsed } = result;
  try {
    const report = await checkCompleteness(slug, parsed.options);
    if (report.passed) {
      return { exitCode: 0, text: `${slug}: passed completeness check at ${report.tier}.\n` };
    }
    const gapLines = report.gaps.map((g) => `  - ${g.section}: ${g.reason}`).join("\n");
    return {
      exitCode: 1,
      text: `${slug}: incomplete at ${report.tier}.\n\nGaps:\n${gapLines}\n`,
    };
  } catch (error: unknown) {
    if (error instanceof Error && "code" in error && error.code === "ENOENT") {
      return { exitCode: 1, text: `VSA not found: '${slug}'\n` };
    }
    throw error;
  }
}

async function runCheckProject(target: string | undefined): Promise<VsaCliResult> {
  if (target === undefined) return { exitCode: 1, text: `${VSA_SUBCOMMAND_HELP.check}\n` };
  const info = await stat(target).catch((error: unknown) => {
    if (isEnoent(error)) return null;
    throw error;
  });
  const path = info?.isDirectory() === true ? join(target, "VSA.md") : target;
  try {
    const report = await checkProjectVsa(path);
    if (report.passed) return { exitCode: 0, text: `${path}: passed project completeness check at ${report.tier}.\n` };
    const gapLines = report.gaps.map((g) => `  - ${g.section}: ${g.reason}`).join("\n");
    return { exitCode: 1, text: `${path}: incomplete project VSA at ${report.tier}.\n\nGaps:\n${gapLines}\n` };
  } catch (error: unknown) {
    if (error instanceof Error && "code" in error && error.code === "ENOENT") return { exitCode: 1, text: `VSA not found: '${path}'\n` };
    throw error;
  }
}

async function runArchive(args: string[]): Promise<VsaCliResult> {
  const result = parseSlugAction(args, "archive");
  if ("exitCode" in result) return result;
  const { slug, parsed } = result;
  const somaHome = resolveSomaHome(parsed.options);
  const source = vsaPath(somaHome, slug);
  const archived = join(vsaDir(somaHome), ".archived", `${slug}.md`);
  const exists = await stat(source).then(() => true, () => false);
  if (!exists) return { exitCode: 1, text: `VSA not found: '${slug}'\n` };
  // If archiving the currently-active VSA, also clear active state so
  // `soma vsa active` doesn't keep pointing at a moved file (Sage
  // round-2 suggestion).
  const active = await getActiveVsa(parsed.options);
  const wasActive = active?.activeSlug === slug;
  if (parsed.flags.dryRun) {
    const activeNote = wasActive ? " (would also clear active state)" : "";
    return { exitCode: 0, text: `[dry-run] Would archive ${slug} → ${archived}${activeNote}\n` };
  }
  await mkdir(dirname(archived), { recursive: true });
  await rename(source, archived);
  if (wasActive) {
    await setActiveVsa(null, parsed.options);
  }
  const activeSuffix = wasActive ? " (active state cleared)" : "";
  return { exitCode: 0, text: `Archived ${slug} → ${archived}${activeSuffix}\n` };
}

function removedNote(removed: readonly string[] | undefined): string {
  if (removed === undefined || removed.length === 0) return "";
  return `; removed ${removed.join(", ")}`;
}

async function runSkill(args: string[]): Promise<VsaCliResult> {
  if (args.length === 0 || args[0] !== "upgrade") {
    const sub = args.length === 0 ? "" : args[0];
    return { exitCode: 2, text: `Unknown soma vsa skill action: '${sub}'. Use 'upgrade'.\n` };
  }
  const { options, flags } = parseVsaFlags(args.slice(1));
  if (flags.dryRun) {
    return { exitCode: 0, text: `[dry-run] Would re-run VSA skill installer.\n` };
  }
  // Loaded here, not at the top: an older hook runs `soma vsa gate` on every edit and must not pay for the installers.
  const { installVsaSkill } = await import("../substrates/index");
  const result = await installVsaSkill({ ...options, force: true });
  return {
    exitCode: 0,
    text: `VSA skill upgraded: ${result.action} (source ${result.sourceVersion}, runtime ${result.runtimeVersion ?? "(none)"})${removedNote(result.filesRemoved)}\n`,
  };
}

async function runAppend(args: string[]): Promise<VsaCliResult> {
  const result = parseSlugAction(args, "append");
  if ("exitCode" in result) return result;
  const { slug, parsed } = result;
  const kind = parsed.positional.at(0);
  if (kind === undefined || !isVsaAppendKind(kind)) {
    return { exitCode: 1, text: `soma vsa append requires an entry kind: decision, changelog or verification.\n${VSA_SUBCOMMAND_HELP.append}\n` };
  }
  const { phase, dryRun, text, conjectured, refutedBy, learned, criterionNow, criterion, probe, evidence } = parsed.flags;
  if (phase !== undefined && !isAlgorithmPhase(phase)) {
    return { exitCode: 1, text: `Invalid phase: '${phase}'. Must be one of ${ALGORITHM_PHASES.join(", ")}.\n` };
  }
  // appendVsaEntry reads the fields of its kind and ignores the others.
  const fields: Record<VsaAppendField, string | undefined> = {
    text, conjectured, "refuted-by": refutedBy, learned, "criterion-now": criterionNow, criterion, probe, evidence,
  };
  try {
    const appended = await appendVsaEntry(slug, kind, fields, {
      ...parsed.options,
      phase,
      dryRun,
    });
    const verb = dryRun ? "[dry-run] Would append" : "Appended";
    return { exitCode: 0, text: `${verb} to ${appended.section} in ${appended.path}:\n${appended.line}\n` };
  } catch (error: unknown) {
    if (error instanceof VsaFileReadError) return { exitCode: 1, text: `${error.message}\n` };
    throw error;
  }
}

function isAlgorithmPhase(value: string): value is AlgorithmPhase {
  return (ALGORITHM_PHASES as readonly string[]).includes(value);
}

async function runReconcile(args: string[]): Promise<VsaCliResult> {
  const result = parseSlugAction(args, "reconcile");
  if ("exitCode" in result) return result;
  const { slug, parsed } = result;
  const featurePath = parsed.positional.at(0);
  if (featurePath === undefined) return { exitCode: 1, text: `soma vsa reconcile requires <feature-vsa-path>.\n${VSA_SUBCOMMAND_HELP.reconcile}\n` };
  const somaHome = resolveSomaHome(parsed.options);
  const masterPath = vsaPath(somaHome, slug);
  let feature: VerificationStateArtifact;
  try {
    await readVsaAt(masterPath, somaHome);
    feature = await readVsaAt(featurePath, somaHome);
  } catch (error: unknown) {
    if (error instanceof VsaFileReadError) return { exitCode: 1, text: `${error.message}\n` };
    throw error;
  }
  const { onConflict, dryRun, json } = parsed.flags;
  try {
    const merged = await reconcileVsa(slug, feature, {
      ...parsed.options,
      onConflict: onConflict as VsaConflictPolicy | undefined,
      timestamp: new Date().toISOString(),
      dryRun,
    });
    return { exitCode: hasErrorConflict(merged.report) ? 1 : 0, text: renderReconcile(masterPath, featurePath, merged.report, { dryRun, json }) };
  } catch (error: unknown) {
    if (error instanceof VsaReconcileConflictError) {
      return { exitCode: 1, text: renderReconcile(masterPath, featurePath, error.report, { dryRun, json }) };
    }
    throw error;
  }
}

function renderReconcile(
  masterPath: string,
  featurePath: string,
  report: VsaReconcileReport,
  mode: { dryRun: boolean; json: boolean },
): string {
  const blocked = hasErrorConflict(report);
  if (mode.json) {
    return `${JSON.stringify({ master: masterPath, feature: featurePath, dryRun: mode.dryRun, applied: !mode.dryRun && !blocked, report }, null, 2)}\n`;
  }
  const status = blocked
    ? `refused: ${report.conflicts.filter((conflict) => conflict.resolution === "error").length} conflict(s) under policy ${report.policy}; master unchanged`
    : `${mode.dryRun ? "[dry-run] would be " : ""}${report.changed ? "changed" : "unchanged"} (policy ${report.policy})`;
  const lines = [
    `${masterPath} <- ${featurePath}: ${status}`,
    `  criteria merged: ${report.mergedCriteria.length === 0 ? "none" : report.mergedCriteria.join(", ")}`,
    `  sections merged: ${report.mergedSections.length === 0 ? "none" : report.mergedSections.join(", ")}`,
    `  log entries merged: ${report.mergedLogs.length}`,
  ];
  if (report.conflicts.length > 0) {
    lines.push("  conflicts:");
    for (const conflict of report.conflicts) {
      lines.push(`    - ${conflict.kind} ${conflict.target}: ${conflict.resolution} (${conflict.detail})`);
    }
  }
  return `${lines.join("\n")}\n`;
}

/** `soma vsa gate`: the read-the-VSA gate on its own, for Codex and Grok hooks installed before they called `soma policy guard`. Allow and deny exit 0; such a hook denies on any other exit. */
async function runGate(args: string[]): Promise<VsaCliResult> {
  const { options, flags: { cwd, toolName, toolInputEnv: inputEnv, sessionId, json } } = parseVsaFlags(args);
  if (cwd === undefined || !isAbsolute(cwd) || toolName === undefined || inputEnv === undefined) {
    return { exitCode: 2, text: `soma vsa gate requires an absolute --cwd, --tool-name and --tool-input-env.\n${VSA_SUBCOMMAND_HELP.gate}\n` };
  }

  // The hook passes the tool input through an environment variable, so no shell quoting touches it.
  const input: unknown = JSON.parse(process.env[inputEnv] ?? "null");
  if (input === null || typeof input !== "object" || Array.isArray(input)) {
    throw new Error(`Invalid --tool-input-env ${inputEnv}: requires a JSON object.`);
  }

  const result = await evaluateVsaReadBeforeEditGate({
    somaHome: resolveSomaHome(options),
    sessionId: sessionId ?? process.env[SOMA_SESSION_ENV],
    actor: vsaGateActorFromEnv(process.env),
    cwd,
    toolName,
    ...vsaGateCallFromToolInput(input as Record<string, unknown>),
  });
  return { exitCode: 0, text: json ? `${JSON.stringify(result)}\n` : `${result.decision}: ${result.reason}\n` };
}
