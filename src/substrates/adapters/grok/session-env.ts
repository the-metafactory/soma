/**
 * Grok's session primitive, resolved only at the adapter boundary. Grok injects
 * GROK_SESSION_ID, equal to the ACP sessionId, into every hook process
 * (verified on grok 0.2.38; see hooks/grok-hook-entry.mjs).
 */
export function grokSessionId(env: Readonly<Record<string, string | undefined>>): string | undefined {
  const sessionId = env.GROK_SESSION_ID;
  return sessionId === "" ? undefined : sessionId;
}
