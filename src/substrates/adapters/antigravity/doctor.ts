import { execFile } from "node:child_process";
import { join } from "node:path";
import { promisify } from "node:util";
import { isFsUtilsEnoent as isEnoent, pathExists } from "../../../core/index";
import { ANTIGRAVITY_DEFAULT_HOME } from "../../../policy/private-roots";
import type { SomaDoctorFinding } from "../../types";

const execFileAsync = promisify(execFile);

const ANTIGRAVITY_VALIDATE_TIMEOUT_MS = 30_000;
const ANTIGRAVITY_VALIDATE_MAX_BUFFER = 8 * 1024 * 1024;

/**
 * Returns `agy plugin validate <pluginDir> --strict --json` stdout, or null
 * when `agy` is not installed. May throw when `agy` fails without producing
 * structured JSON output.
 */
export type AntigravityValidateRunner = (pluginDir: string) => Promise<string | null>;

async function runAntigravityValidateBinary(pluginDir: string): Promise<string | null> {
  try {
    const { stdout } = await execFileAsync(
      "agy",
      ["plugin", "validate", pluginDir, "--strict", "--json"],
      {
        encoding: "utf8",
        timeout: ANTIGRAVITY_VALIDATE_TIMEOUT_MS,
        maxBuffer: ANTIGRAVITY_VALIDATE_MAX_BUFFER,
        windowsHide: true,
      },
    );
    return stdout;
  } catch (error) {
    if (isEnoent(error)) return null;
    // `agy plugin validate --strict --json` exits non-zero when warnings or
    // errors exist, while still emitting the JSON report on stdout.
    const execError = error as { stdout?: unknown };
    if (typeof execError.stdout === "string" && execError.stdout.trim().length > 0) {
      return execError.stdout;
    }
    throw error;
  }
}

interface AntigravityValidateFinding {
  severity: "error" | "warning" | "note";
  file: string;
  message: string;
}

interface AntigravityValidateReport {
  findings: AntigravityValidateFinding[];
}

function asString(value: unknown): string {
  return typeof value === "string" ? value : "";
}

function parseValidateSeverity(value: unknown): AntigravityValidateFinding["severity"] {
  if (value === "error" || value === "warning") return value;
  return "note";
}

function parseValidateReport(raw: string): AntigravityValidateReport | null {
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch (error) {
    if (error instanceof SyntaxError) return null;
    throw error;
  }
  if (typeof parsed !== "object" || parsed === null) return null;
  const record = parsed as Record<string, unknown>;
  if (!Array.isArray(record.findings)) return null;

  const findings: AntigravityValidateFinding[] = record.findings
    .filter((entry): entry is Record<string, unknown> => typeof entry === "object" && entry !== null)
    .map((entry) => ({
      severity: parseValidateSeverity(entry.severity),
      file: asString(entry.file),
      message: asString(entry.message),
    }));

  return { findings };
}

export async function diagnoseAntigravityPluginValidation(options: {
  homeDir: string;
  substrateHome?: string;
  runValidate?: AntigravityValidateRunner;
}): Promise<SomaDoctorFinding[]> {
  const substrateHome = options.substrateHome ?? join(options.homeDir, ANTIGRAVITY_DEFAULT_HOME);
  const pluginDir = join(substrateHome, "plugins/soma");

  // When running against the real `agy` CLI and the plugin directory does not
  // exist yet (uninstalled / unbootstrapped home), content-compare already
  // emits `antigravity-not-diagnosable` or `antigravity-projection-missing`.
  if (options.runValidate === undefined && !(await pathExists(pluginDir))) {
    return [];
  }

  const runValidate = options.runValidate ?? runAntigravityValidateBinary;

  let raw: string | null;
  try {
    raw = await runValidate(pluginDir);
  } catch (error) {
    return [{
      id: "antigravity-validate-unavailable",
      severity: "warning",
      message: `\`agy plugin validate\` failed: ${error instanceof Error ? error.message : String(error)}. Run \`agy plugin validate ${pluginDir} --strict --json\` manually to inspect the Antigravity plugin.`,
      action: "soma doctor --substrate antigravity",
    }];
  }

  if (raw === null) {
    return [{
      id: "antigravity-validate-unavailable",
      severity: "info",
      message: "Antigravity CLI (`agy`) not found — skipped `agy plugin validate` checks. Install `agy` to enable plugin validation.",
      action: "soma doctor --substrate antigravity",
    }];
  }

  const report = parseValidateReport(raw);
  if (report === null) {
    return [{
      id: "antigravity-validate-unavailable",
      severity: "warning",
      message: "`agy plugin validate --strict --json` returned unparseable output.",
      action: "soma doctor --substrate antigravity",
    }];
  }

  const findings: SomaDoctorFinding[] = [];
  for (const finding of report.findings) {
    if (finding.severity !== "error" && finding.severity !== "warning") continue;
    findings.push({
      id: "antigravity-plugin-invalid",
      severity: finding.severity,
      message: finding.file
        ? `Antigravity plugin validation ${finding.severity} (${finding.file}): ${finding.message}`
        : `Antigravity plugin validation ${finding.severity}: ${finding.message}`,
      action: "soma reproject antigravity",
    });
  }
  return findings;
}
