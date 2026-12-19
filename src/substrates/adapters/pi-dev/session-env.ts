/**
 * pi's session primitive, resolved only at the adapter boundary. pi's bash tool
 * exports PI_SESSION_ID to the commands it runs unless an extension sets
 * `exposeSessionEnvironment: false` (verified on pi-coding-agent 1.10.0).
 */
export function piDevSessionId(env: Readonly<Record<string, string | undefined>>): string | undefined {
  const sessionId = env.PI_SESSION_ID;
  return sessionId === "" ? undefined : sessionId;
}
