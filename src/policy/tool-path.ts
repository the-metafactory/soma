import { homedir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";

const UNICODE_SPACES = /[\u00A0\u2000-\u200A\u202F\u205F\u3000]/gu;

/**
 * The path pi's file tools open for the path the model wrote, as pi 1.9.1 reads
 * it: a leading `@` dropped and Unicode spaces made plain, then `~` and `file://`
 * resolved. A relative path stays relative to the session's directory.
 */
export function piDevToolPath(written: string, homeDir?: string): string {
  return resolveHomeAndFileUrl(written.replace(UNICODE_SPACES, " ").replace(/^@/u, ""), homeDir);
}

/**
 * The path grok's file tools open, as the hook guide of grok 1.0.116 describes
 * it: `~` and `file://` resolved. A relative path stays relative to the
 * session's directory.
 */
export function grokToolPath(written: string, homeDir?: string): string {
  return resolveHomeAndFileUrl(written, homeDir);
}

function resolveHomeAndFileUrl(path: string, homeDir = homedir()): string {
  if (path === "~" || path.startsWith("~/")) return join(homeDir, path.slice(1));
  if (!path.startsWith("file://")) return path;
  try {
    return fileURLToPath(path);
  } catch (error) {
    // The tool fails the call on the same URL, so there is no file to name.
    if (error instanceof TypeError) return path;
    throw error;
  }
}
