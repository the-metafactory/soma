import { homedir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";

const UNICODE_SPACES = /[\u00A0\u2000-\u200A\u202F\u205F\u3000]/gu;

/**
 * The path pi's file tools open for the path the model wrote, as pi 1.9.1 reads
 * it: a leading `@` dropped, Unicode spaces made plain, `~` and `file://`
 * resolved. A relative path stays relative to the session's directory.
 */
export function piDevToolPath(written: string, homeDir = homedir()): string {
  const path = written.replace(UNICODE_SPACES, " ").replace(/^@/u, "");
  if (path === "~" || path.startsWith("~/")) return join(homeDir, path.slice(1));
  if (!path.startsWith("file://")) return path;
  try {
    return fileURLToPath(path);
  } catch (error) {
    // Pi fails the call on the same URL, so there is no file to name.
    if (error instanceof TypeError) return path;
    throw error;
  }
}
