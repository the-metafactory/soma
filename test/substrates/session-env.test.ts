import { expect, test } from "bun:test";
import { resolveSubstrateSessionEnv } from "../../src/substrates/adapters/session-env";

const NATIVE = [
  ["claude-code", "CLAUDE_CODE_SESSION_ID"],
  ["codex", "CODEX_THREAD_ID"],
  ["grok", "GROK_SESSION_ID"],
  ["pi-dev", "PI_SESSION_ID"],
] as const;

test.each(NATIVE)("%s projects %s into SOMA_SESSION_ID without mutating the environment", (substrate, variable) => {
  const env = { [variable]: "native-1" };
  expect(resolveSubstrateSessionEnv(env, substrate)).toEqual({ ...env, SOMA_SESSION_ID: "native-1" });
  expect(env).not.toHaveProperty("SOMA_SESSION_ID");
});

test.each(NATIVE)("%s reads only its own primitive, never another substrate's", (substrate, variable) => {
  const foreign = Object.fromEntries(NATIVE.filter(([, other]) => other !== variable).map(([, other]) => [other, "foreign"]));
  expect(resolveSubstrateSessionEnv(foreign, substrate)).toBe(foreign);
});

test.each(NATIVE)("%s treats an empty %s as no session", (substrate, variable) => {
  const env = { [variable]: "" };
  expect(resolveSubstrateSessionEnv(env, substrate)).toBe(env);
});

test("an explicit SOMA_SESSION_ID wins over every native primitive", () => {
  const env = { SOMA_SESSION_ID: "neutral", CODEX_THREAD_ID: "t", GROK_SESSION_ID: "g", PI_SESSION_ID: "p" };
  for (const [substrate] of NATIVE) expect(resolveSubstrateSessionEnv(env, substrate)).toBe(env);
});

test("substrates without a verified primitive invent no session", () => {
  const env = { DSH_SESSION_ID: "guess", CURSOR_SESSION_ID: "guess", CODEX_SESSION_ID: "alias" };
  for (const substrate of ["dsh", "cursor", "antigravity", "custom"] as const) {
    expect(resolveSubstrateSessionEnv({ ...env, CODEX_THREAD_ID: "t" }, substrate).SOMA_SESSION_ID).toBeUndefined();
  }
  expect(resolveSubstrateSessionEnv(env)).toBe(env);
});

test("an unknown substrate falls back to the first verified primitive present", () => {
  expect(resolveSubstrateSessionEnv({ PI_SESSION_ID: "p" }).SOMA_SESSION_ID).toBe("p");
  expect(resolveSubstrateSessionEnv({ GROK_SESSION_ID: "g" }).SOMA_SESSION_ID).toBe("g");
});
