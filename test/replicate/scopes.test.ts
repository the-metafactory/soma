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

test("scope roots match their canonical spelling only, while the guards ignore case", () => {
  expect(scopeForPath("MEMORY/semantic/note.md")).toBeUndefined();
  expect(scopeForPath("memory/state/work.json")).toBeUndefined();
  expect(scopeForPath("Profile/principal.md")).toBeUndefined();
  expect(scopeForPath("memory/STATE/current-work-Abc-12.json")).toBe("work-state");
  expect(refusalFor("POLICY/Permissions.json")).toBe("machine-local");
});

test("a remote must name its destination and carry no credentials", () => {
  for (const alias of ["origin", "backup/home", "relative/repo.git"]) {
    expect(() => assertSafeRemote(alias)).toThrow(/not a git remote name/);
  }
  for (const secret of [
    "https://me:s3cret@example.com/home.git",
    "https://t0ken@example.com/home.git",
    "me:s3cret@example.com:home.git",
    "https://example.com/home.git?access_token=s3cret",
    "https://me:s3cret@example.com/home.git\n",
  ]) {
    let message = "";
    try {
      assertSafeRemote(secret);
    } catch (error) {
      message = (error as Error).message;
    }
    expect(message).toMatch(/^Refusing replication remote: /);
    expect(message).not.toMatch(/s3cret|t0ken/);
  }
  for (const destination of ["ssh://git@example.com/me/home.git", "https://example.com/me/home.git", "git@example.com:me/home.git", "/srv/git/home.git"]) {
    expect(() => assertSafeRemote(destination)).not.toThrow();
  }
});

test("a work registry whose sessions are not an object is refused, not read as empty", () => {
  const local = JSON.stringify({ sessions: { s1: { phase: "a" } } });
  expect(() => mergeKeyedWorkState("memory/STATE/work.json", { base: local, local, remote: JSON.stringify({ sessions: null }) }))
    .toThrow(/remote memory\/STATE\/work\.json: sessions is not a JSON object/);
  expect(JSON.parse(mergeKeyedWorkState("memory/STATE/work.json", { base: local, local, remote: "{}" }).merged ?? "{}")).toEqual({ sessions: {} });
});
