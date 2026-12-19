/**
 * Codex's session primitive, resolved only at the adapter boundary. Codex
 * (verified on codex-cli 0.177.4) exports the thread id to every tool shell as
 * CODEX_THREAD_ID, the name its shell environment policy keeps.
 */
export function codexSessionId(env: Readonly<Record<string, string | undefined>>): string | undefined {
  const sessionId = env.CODEX_THREAD_ID;
  return sessionId === "" ? undefined : sessionId;
}
