/**
 * The principal's presence check for `soma policy grant` and `soma policy
 * revoke`. On macOS a small Swift helper asks LocalAuthentication for the
 * device owner (Touch ID, with the login password as the fallback) and exits 0
 * only when the principal confirmed. An in-substrate assistant cannot press
 * the sensor or type the password into the system dialog, so a session that
 * clears its session variables still cannot change the table through the verbs.
 *
 * The helper is built from the source below on every check, into a fresh
 * private directory that is removed afterwards. Nothing is cached or installed,
 * so there is no binary on disk that a session could swap for one that always
 * exits 0. The compiler and the helper run with a fixed environment, so no
 * `DYLD_*`, `DEVELOPER_DIR` or `PATH` from the caller reaches them. Any outcome
 * other than exit 0 refuses: a cancel, a failed match, a missing compiler, a
 * compile error, a timeout or another platform. There is no override by flag,
 * environment variable or file.
 *
 * Loaded only by the grant and revoke paths (src/cli/policy.ts imports it on
 * use), so the policy guard that runs on every tool call never loads it.
 */
import { spawn } from "node:child_process";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { homedir, tmpdir } from "node:os";
import { join } from "node:path";
import type { ConfirmPrincipalPresence } from "./permissions";

const HELPER_SOURCE = `import Foundation
import LocalAuthentication

let arguments = CommandLine.arguments
let context = LAContext()
var availabilityError: NSError?
let available = context.canEvaluatePolicy(.deviceOwnerAuthentication, error: &availabilityError)
if arguments.count == 2 && arguments[1] == "--check-available" {
  exit(available ? 0 : 3)
}
guard arguments.count == 3, arguments[1] == "--evaluate", !arguments[2].isEmpty else { exit(64) }
guard available else { exit(3) }
let settled = DispatchSemaphore(value: 0)
var present = false
context.evaluatePolicy(.deviceOwnerAuthentication, localizedReason: arguments[2]) { success, _ in
  present = success
  settled.signal()
}
settled.wait()
exit(present ? 0 : 1)
`;

/** What the helper's exit status says. Only `0` means the principal is present. */
const HELPER_EXIT: Readonly<Record<number, string>> = {
  1: "the Touch ID or password prompt was cancelled or did not match",
  3: "this Mac offers no Touch ID or login password check to this process",
  64: "the presence helper was called wrongly",
};

const COMPILE_TIMEOUT_MS = 120_000;
const PROMPT_TIMEOUT_MS = 120_000;
const FIXED_PATH = "/usr/bin:/bin:/usr/sbin:/sbin";

export interface PrincipalPresenceCheckOptions {
  platform: NodeJS.Platform;
  /** Absolute path of the Swift compiler. */
  swiftc: string;
  compileTimeoutMs?: number;
  promptTimeoutMs?: number;
}

/** The check the CLI uses: macOS, the system Swift compiler at its fixed path. */
export const confirmPrincipalPresence: ConfirmPrincipalPresence = (reason) => createPrincipalPresenceCheck({ platform: process.platform, swiftc: "/usr/bin/swiftc" })(reason);

/**
 * A principal presence check for one platform and compiler. Resolves when the
 * principal confirmed, and rejects with a message that says the table is
 * unchanged otherwise. Tests build one with a stand-in compiler or another
 * platform to reach every outcome without showing a prompt.
 */
export function createPrincipalPresenceCheck(options: PrincipalPresenceCheckOptions): ConfirmPrincipalPresence {
  return async (reason) => {
    if (options.platform !== "darwin") {
      throw new Error(
        `${reason}: refused. Grant and revoke need the principal's presence (Touch ID or the login password), which Soma can check only on macOS; the table is unchanged. On this platform, edit policy/permissions.json in the soma home by hand.`,
      );
    }
    const outcome = await runHelper(options, ["--evaluate", reason], options.promptTimeoutMs ?? PROMPT_TIMEOUT_MS);
    if (outcome.kind === "exit" && outcome.code === 0) return;
    throw new Error(`${reason}: refused, the principal's presence was not confirmed (${describeOutcome(outcome, HELPER_EXIT)}); the table is unchanged.`);
  };
}

/**
 * Build the helper and ask only whether this process could run the check
 * (LocalAuthentication's canEvaluatePolicy). It never shows a prompt, so a
 * probe can confirm the build on a Mac. Resolves true when the check is
 * available.
 */
export async function principalPresenceHelperAvailable(options: PrincipalPresenceCheckOptions): Promise<boolean> {
  if (options.platform !== "darwin") return false;
  const outcome = await runHelper(options, ["--check-available"], options.compileTimeoutMs ?? COMPILE_TIMEOUT_MS);
  return outcome.kind === "exit" && outcome.code === 0;
}

/** Build the helper in a new private directory, run it once with `args`, and remove the directory. Rejects only when the build fails. */
async function runHelper(options: PrincipalPresenceCheckOptions, args: string[], timeoutMs: number): Promise<RunOutcome> {
  const workDir = await mkdtemp(join(tmpdir(), "soma-presence-"));
  try {
    return await run(await buildHelper(workDir, options), args, workDir, timeoutMs);
  } finally {
    await rm(workDir, { recursive: true, force: true });
  }
}

async function buildHelper(workDir: string, options: PrincipalPresenceCheckOptions): Promise<string> {
  const source = join(workDir, "presence.swift");
  const helper = join(workDir, "soma-presence");
  await writeFile(source, HELPER_SOURCE, { mode: 0o600 });
  const outcome = await run(
    options.swiftc,
    ["-swift-version", "5", "-module-cache-path", join(workDir, "module-cache"), "-o", helper, source],
    workDir,
    options.compileTimeoutMs ?? COMPILE_TIMEOUT_MS,
  );
  if (outcome.kind === "exit" && outcome.code === 0) return helper;
  const detail = outcome.kind === "exit" && outcome.stderr.trim() !== "" ? `: ${outcome.stderr.trim().split("\n")[0]}` : "";
  throw new Error(
    `Soma could not build its presence helper with ${options.swiftc} (${describeOutcome(outcome, {})}${detail}); the table is unchanged. Install the Xcode command line tools (xcode-select --install) and retry.`,
  );
}

type RunOutcome = { kind: "exit"; code: number | null; signal: NodeJS.Signals | null; stderr: string } | { kind: "timeout"; ms: number } | { kind: "spawn-error"; message: string };

/** Run a program with a fixed environment and a deadline. Never rejects: every failure is an outcome the caller refuses on. */
function run(program: string, args: string[], workDir: string, timeoutMs: number): Promise<RunOutcome> {
  return new Promise((settle) => {
    const child = spawn(program, args, {
      cwd: workDir,
      env: { PATH: FIXED_PATH, HOME: homedir(), TMPDIR: `${workDir}/` },
      stdio: ["ignore", "ignore", "pipe"],
    });
    let stderr = "";
    let finished = false;
    const finish = (outcome: RunOutcome): void => {
      if (finished) return;
      finished = true;
      clearTimeout(timer);
      settle(outcome);
    };
    const timer = setTimeout(() => {
      child.kill("SIGKILL");
      finish({ kind: "timeout", ms: timeoutMs });
    }, timeoutMs);
    child.stderr.on("data", (chunk: Buffer) => {
      stderr += chunk.toString("utf8");
    });
    child.on("error", (error) => {
      finish({ kind: "spawn-error", message: error.message });
    });
    child.on("close", (code, signal) => {
      finish({ kind: "exit", code, signal, stderr });
    });
  });
}

function describeOutcome(outcome: RunOutcome, meanings: Readonly<Record<number, string>>): string {
  if (outcome.kind === "timeout") return `no answer within ${outcome.ms / 1000} s`;
  if (outcome.kind === "spawn-error") return outcome.message;
  if (outcome.signal !== null) return `stopped by ${outcome.signal}`;
  return (outcome.code === null ? undefined : meanings[outcome.code]) ?? `exit status ${String(outcome.code)}`;
}
