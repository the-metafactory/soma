import { expect, test } from "bun:test";
import { activeScopes, assertSafeRemote, parseReplicaConfig } from "../../src/replicate/config";
import { refusalFor, scopeForPath } from "../../src/replicate/scopes";
import { mergeKeyedWorkState } from "../../src/replicate/work-state";

test("paths map to the DD-11 scopes", () => {
  expect(scopeForPath("profile/principal.md")).toBe("identity");
  expect(scopeForPath("profile/purpose.md")).toBe("purpose");
  expect(scopeForPath("profile/goals/g1.md")).toBe("purpose");
  expect(scopeForPath("vsa/run.md")).toBe("isa");
  expect(scopeForPath("memory/STATE/work.json")).toBe("work-state");
  expect(scopeForPath("memory/STATE/current-work-abc.json")).toBe("work-state");
  expect(scopeForPath("memory/STATE/events-replica/2026-12.jsonl")).toBe("state-events");
  expect(scopeForPath("memory/RAW/x.md")).toBe("raw");
  expect(scopeForPath("memory/STATE/algorithm-work-index.json")).toBeUndefined();
  expect(scopeForPath("projections/README.md")).toBeUndefined();
});

test("the secret guard refuses snapshot safety ignores and machine-local files", () => {
  expect(refusalFor("skills/x/.env")).toBe("secret");
  expect(refusalFor("skills/x/.env.local")).toBe("secret");
  expect(refusalFor("skills/.ssh/config")).toBe("secret");
  expect(refusalFor("skills/x/credentials.json")).toBe("secret");
  expect(refusalFor("skills/x/id_ed25519")).toBe("secret");
  expect(refusalFor("policy/permissions.json")).toBe("machine-local");
  expect(refusalFor("policy/probe-registry.json.bak-2026")).toBe("machine-local");
  expect(refusalFor("skills/../etc/passwd")).toBe("unsafe-path");
  expect(refusalFor("skills/.git/config")).toBe("unsafe-path");
  expect(refusalFor("skills/x/SKILL.md")).toBeUndefined();
});

test("remotes that are options or run commands are refused", () => {
  expect(() => assertSafeRemote("--upload-pack=touch /tmp/x")).toThrow();
  expect(() => assertSafeRemote("ext::sh -c touch% /tmp/x")).toThrow();
  expect(() => assertSafeRemote("git@example.com:me/home.git")).not.toThrow();
});

test("a private scope allow rule binds to the remote it names", () => {
  const config = parseReplicaConfig(JSON.stringify({
    version: 1,
    replicaId: "r-1",
    remote: "git@example.com:me/home.git",
    branch: "main",
    enabledScopes: ["relationship", "knowledge"],
    allowPrivate: [{ scope: "relationship", remote: "git@example.com:other/home.git" }],
  }));
  const scopes = activeScopes(config);
  expect(scopes).toContain("knowledge");
  expect(scopes).not.toContain("relationship");
  expect(scopes).not.toContain("raw");
});

test("work-state merge takes one-sided key changes and reports keys both sides changed", () => {
  const base = JSON.stringify({ sessions: { s1: { phase: "a" }, s2: { phase: "a" } } });
  const local = JSON.stringify({ sessions: { s1: { phase: "local" }, s2: { phase: "a" }, sL: {} } });
  const remote = JSON.stringify({ sessions: { s1: { phase: "a" }, s2: { phase: "remote" }, sR: {} } });
  const merged = mergeKeyedWorkState("memory/STATE/work.json", { base, local, remote });
  expect(JSON.parse(merged.merged ?? "{}")).toEqual({ sessions: { s1: { phase: "local" }, s2: { phase: "remote" }, sL: {}, sR: {} } });

  const clash = mergeKeyedWorkState("memory/STATE/session-names.json", { base: "{\"k\":\"0\"}", local: "{\"k\":\"1\"}", remote: "{\"k\":\"2\"}" });
  expect(clash).toEqual({ conflictingKeys: ["k"] });
  const preferRemote = mergeKeyedWorkState("memory/STATE/session-names.json", { base: "{\"k\":\"0\"}", local: "{\"k\":\"1\"}", remote: "{\"k\":\"2\"}" }, "remote");
  expect(JSON.parse(preferRemote.merged ?? "{}")).toEqual({ k: "2" });
});
