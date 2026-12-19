import { spawnSync } from "node:child_process";
import { appendFile, chmod, mkdir, mkdtemp, readdir, readFile, realpath, rm, stat, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, test } from "bun:test";
import { runSomaCli } from "../../src/cli";
import { bootstrapSomaHome } from "../../src/flows/onboarding/index";
import { listSomaSnapshots } from "../../src/home/index";
import {
  REPLICATION_CONFLICTS_FILE,
  REPROJECT_REMINDER,
  initReplica,
  replicaPlan,
  replicaPull,
  replicaPush,
  replicaResolve,
  replicaStatus,
} from "../../src/replicate/index";

// Every case runs real git: a bare repository is the remote, and two Soma
// homes made by the same bootstrap are the replicas. The homes live under the
// OS temp dir, never inside the checkout, because a snapshot is a real commit.

interface Replicas {
  dir: string;
  remote: string;
  a: string;
  b: string;
  homeA: string;
  homeB: string;
}

function git(cwd: string, args: string[]): string {
  const result = spawnSync("git", args, { cwd, encoding: "utf8" });
  if (result.status !== 0) throw new Error(`git ${args.join(" ")} failed: ${result.stderr}`);
  return result.stdout.trim();
}

async function withReplicas<T>(fn: (fx: Replicas) => Promise<T>): Promise<T> {
  const dir = await realpath(await mkdtemp(join(tmpdir(), "soma-replicate-")));
  try {
    const remote = join(dir, "remote.git");
    git(dir, ["init", "-q", "--bare", "-b", "main", remote]);
    const homeA = join(dir, "a");
    const homeB = join(dir, "b");
    const { somaHome: a } = await bootstrapSomaHome({ homeDir: homeA });
    const { somaHome: b } = await bootstrapSomaHome({ homeDir: homeB });
    await initReplica({ somaHome: a, remote });
    await initReplica({ somaHome: b, remote });
    return await fn({ dir, remote, a, b, homeA, homeB });
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
}

function remoteFiles(remote: string): string[] {
  return git(remote, ["ls-tree", "-r", "--name-only", "main"]).split("\n").filter(Boolean);
}

function remoteFile(remote: string, path: string): string {
  return git(remote, ["show", `main:${path}`]);
}

function event(id: string, timestamp: string): string {
  return JSON.stringify({ id, timestamp, substrate: "claude-code", kind: "test", summary: `event ${id}` });
}

async function appendEvents(somaHome: string, lines: string[]): Promise<void> {
  await mkdir(join(somaHome, "memory", "STATE"), { recursive: true });
  await appendFile(join(somaHome, "memory", "STATE", "events.jsonl"), `${lines.join("\n")}\n`);
}

async function localEventIds(somaHome: string): Promise<string[]> {
  const raw = await readFile(join(somaHome, "memory", "STATE", "events.jsonl"), "utf8");
  return raw.split("\n").filter((line) => line.startsWith("{\"id\"")).map((line) => (JSON.parse(line) as { id: string }).id);
}

test("push refuses secrets, machine-local grants and off-by-default private scopes", async () => {
  await withReplicas(async ({ a, remote }) => {
    await mkdir(join(a, "skills", "demo"), { recursive: true });
    await writeFile(join(a, "skills", "demo", "SKILL.md"), "# demo\n");
    await writeFile(join(a, "skills", "demo", ".env"), "TOKEN=secret-value\n");
    await writeFile(join(a, "skills", "demo", "deploy.pem"), "-----BEGIN-----\n");
    await writeFile(join(a, "policy", "permissions.json"), "{}\n");
    await writeFile(join(a, "memory", "RAW", "transcript.md"), "raw prompt\n");
    await writeFile(join(a, "memory", "SECURITY", "finding.md"), "security\n");
    await writeFile(join(a, "memory", "RELATIONSHIP", "notes.md"), "private\n");
    await writeFile(join(a, "memory", "KNOWLEDGE", "fact.md"), "opt-in only\n");

    const pushed = await replicaPush({ somaHome: a });
    expect(pushed.upToDate).toBe(false);

    const files = remoteFiles(remote);
    expect(files).toContain("skills/demo/SKILL.md");
    expect(files).toContain("profile/principal.md");
    for (const refused of ["skills/demo/.env", "skills/demo/deploy.pem", "policy/permissions.json"]) {
      expect(files).not.toContain(refused);
    }
    expect(files.some((path) => path.startsWith("memory/RAW/") || path.startsWith("memory/SECURITY/") || path.startsWith("memory/RELATIONSHIP/") || path.startsWith("memory/KNOWLEDGE/"))).toBe(false);

    const status = await replicaStatus({ somaHome: a });
    expect(status.refused.map((entry) => `${entry.path}:${entry.reason}`).sort()).toEqual([
      "policy/permissions.json:machine-local",
      "skills/demo/.env:secret",
      "skills/demo/deploy.pem:secret",
    ]);
    const heldBack = Object.fromEntries(status.scopes.map((scope) => [scope.scope, scope.heldBack]));
    expect(heldBack.raw).toBeGreaterThanOrEqual(1);
    expect(heldBack.security).toBeGreaterThanOrEqual(1);
    expect(heldBack.relationship).toBeGreaterThanOrEqual(1);
    expect(heldBack.knowledge).toBeGreaterThanOrEqual(1);
    expect(status.localChanges).toEqual([]);
  });
});

test("a private scope replicates only with an allow rule for the configured remote", async () => {
  await withReplicas(async ({ a, remote }) => {
    await expect(initReplica({ somaHome: a, remote, enable: ["relationship"] })).rejects.toThrow(/--allow-private relationship/);
    await initReplica({ somaHome: a, remote, allowPrivate: ["relationship"], enable: ["knowledge"] });
    await writeFile(join(a, "memory", "RELATIONSHIP", "notes.md"), "shared on purpose\n");
    await writeFile(join(a, "memory", "KNOWLEDGE", "fact.md"), "opted in\n");
    await writeFile(join(a, "memory", "RAW", "transcript.md"), "still off\n");
    await replicaPush({ somaHome: a });
    const files = remoteFiles(remote);
    expect(files).toContain("memory/RELATIONSHIP/notes.md");
    expect(files).toContain("memory/KNOWLEDGE/fact.md");
    expect(files.some((path) => path.startsWith("memory/RAW/"))).toBe(false);
  });
});

test("the event stream merges by event id across replicas, in one deterministic order", async () => {
  await withReplicas(async ({ a, b, remote }) => {
    await appendEvents(a, [event("e-1", "2026-11-02T10:00:00.000Z"), event("e-2", "2026-12-01T09:00:00.000Z")]);
    await appendEvents(b, [event("e-2", "2026-12-01T09:00:00.000Z"), event("e-3", "2026-11-01T08:00:00.000Z"), "{not json"]);

    await replicaPush({ somaHome: a });
    const pulled = await replicaPull({ somaHome: b });
    expect(pulled.eventsAppended).toBe(1);
    expect(pulled.malformedEventsTotal).toBe(1);
    expect((await localEventIds(b)).filter((id) => id.startsWith("e-")).sort()).toEqual(["e-1", "e-2", "e-3"]);

    await replicaPush({ somaHome: b });
    const november = remoteFile(remote, "memory/STATE/events-replica/2026-11.jsonl").split("\n").map((line) => (JSON.parse(line) as { id: string }).id);
    expect(november).toEqual(["e-3", "e-1"]);
    const december = remoteFile(remote, "memory/STATE/events-replica/2026-12.jsonl").split("\n");
    expect(december.filter((line) => line.includes("\"e-2\""))).toHaveLength(1);

    const back = await replicaPull({ somaHome: a });
    expect(back.eventsAppended).toBe(1);
    const idsA = (await localEventIds(a)).filter((id) => id.startsWith("e-"));
    expect(idsA.sort()).toEqual(["e-1", "e-2", "e-3"]);
    const report = JSON.parse(await readFile(join(b, REPLICATION_CONFLICTS_FILE), "utf8")) as { malformedEvents: { source: string }[] };
    expect(report.malformedEvents).toHaveLength(1);
    expect(JSON.stringify(report)).not.toContain("{not json");
  });
});

test("session-keyed work state merges disjoint keys and reports a key both sides changed", async () => {
  await withReplicas(async ({ a, b }) => {
    const workPath = (home: string) => join(home, "memory", "STATE", "work.json");
    const write = (home: string, sessions: Record<string, unknown>) => writeFile(workPath(home), `${JSON.stringify({ sessions }, null, 2)}\n`);
    await write(a, { s1: { phase: "observe" } });
    await replicaPush({ somaHome: a });
    await replicaPull({ somaHome: b });

    await write(a, { s1: { phase: "build" }, sA: { phase: "observe" } });
    await replicaPush({ somaHome: a });
    await write(b, { s1: { phase: "observe" }, sB: { phase: "plan" } });
    const disjoint = await replicaPull({ somaHome: b });
    expect(disjoint.conflicts).toEqual([]);
    const merged = JSON.parse(await readFile(workPath(b), "utf8")) as { sessions: Record<string, { phase: string }> };
    expect(Object.keys(merged.sessions).sort()).toEqual(["s1", "sA", "sB"]);
    expect(merged.sessions.s1?.phase).toBe("build");
    await replicaPush({ somaHome: b });
    await replicaPull({ somaHome: a });

    const current = JSON.parse(await readFile(workPath(a), "utf8")) as { sessions: Record<string, unknown> };
    await write(a, { ...current.sessions, s1: { phase: "verify" } });
    await replicaPush({ somaHome: a });
    await write(b, { ...current.sessions, s1: { phase: "learn" } });
    const before = await readFile(workPath(b), "utf8");
    const preview = await replicaPlan({ somaHome: b });
    expect(preview.conflicts).toEqual([{ path: "memory/STATE/work.json", scope: "work-state", kind: "work-state-keys", keys: ["sessions.s1"] }]);
    const clash = await replicaPull({ somaHome: b });
    expect(clash.conflicts).toEqual([{ path: "memory/STATE/work.json", scope: "work-state", kind: "work-state-keys", keys: ["sessions.s1"] }]);
    expect(await readFile(workPath(b), "utf8")).toBe(before);
  });
});

test("a durable file edited on both replicas is a conflict, never last-writer-wins", async () => {
  await withReplicas(async ({ a, b, homeB }) => {
    const principal = (home: string) => join(home, "profile", "principal.md");
    await replicaPush({ somaHome: a });
    await replicaPull({ somaHome: b });

    await writeFile(principal(a), "edited on a\n");
    await replicaPush({ somaHome: a });
    await writeFile(principal(b), "edited on b\n");

    const cli = runSomaCli(["replicate", "pull", "--home-dir", homeB]);
    await expect(cli).rejects.toThrow(/profile\/principal\.md \[durable-file\][\s\S]*Refusing last-writer-wins/);
    expect(await readFile(principal(b), "utf8")).toBe("edited on b\n");
    const report = JSON.parse(await readFile(join(b, REPLICATION_CONFLICTS_FILE), "utf8")) as { conflicts: { path: string }[] };
    expect(report.conflicts.map((conflict) => conflict.path)).toEqual(["profile/principal.md"]);
    expect(JSON.stringify(report)).not.toContain("edited on");

    await expect(replicaPush({ somaHome: b })).rejects.toThrow(/has not pulled/);

    await replicaResolve({ somaHome: b, paths: ["profile/principal.md"], all: false, keep: "local" });
    const settled = await replicaPull({ somaHome: b });
    expect(settled.conflicts).toEqual([]);
    expect(await readFile(principal(b), "utf8")).toBe("edited on b\n");
    await replicaPush({ somaHome: b });
    await replicaPull({ somaHome: a });
    expect(await readFile(principal(a), "utf8")).toBe("edited on b\n");
  });
});

test("resolve --keep remote takes the remote version", async () => {
  await withReplicas(async ({ a, b }) => {
    const purpose = (home: string) => join(home, "profile", "purpose.md");
    await replicaPush({ somaHome: a });
    await replicaPull({ somaHome: b });
    await writeFile(purpose(a), "purpose from a\n");
    await replicaPush({ somaHome: a });
    await writeFile(purpose(b), "purpose from b\n");
    expect((await replicaPull({ somaHome: b })).conflicts).toHaveLength(1);
    await replicaResolve({ somaHome: b, paths: [], all: true, keep: "remote" });
    expect(await readFile(purpose(b), "utf8")).toBe("purpose from a\n");
    expect((await replicaPull({ somaHome: b })).conflicts).toEqual([]);
  });
});

test("pull snapshots the home before applying remote state", async () => {
  await withReplicas(async ({ a, b }) => {
    await replicaPush({ somaHome: a });
    await replicaPull({ somaHome: b });
    await writeFile(join(a, "skills", "README.md"), "remote change\n");
    await replicaPush({ somaHome: a });
    const before = await readFile(join(b, "skills", "README.md"), "utf8");

    const pulled = await replicaPull({ somaHome: b });
    expect(pulled.snapshotId).not.toBeNull();
    const snapshots = await listSomaSnapshots({ somaHome: b });
    expect(snapshots[0]?.id).toBe(pulled.snapshotId ?? "");
    expect(snapshots[0]?.name).toBe("replicate-pull");
    expect(git(b, ["show", `${pulled.snapshotId ?? ""}:skills/README.md`])).toBe(before.trimEnd());
    expect(await readFile(join(b, "skills", "README.md"), "utf8")).toBe("remote change\n");
  });
});

test("pull leaves substrate projections alone and says so", async () => {
  await withReplicas(async ({ a, b, homeB }) => {
    await replicaPush({ somaHome: a });
    await replicaPull({ somaHome: b });
    await writeFile(join(a, "skills", "README.md"), "changed\n");
    await replicaPush({ somaHome: a });
    const projections = join(b, "projections");
    const outside = async () => (await readdir(homeB)).sort();
    const before = { outside: await outside(), projections: (await readdir(projections)).sort() };

    const output = await runSomaCli(["replicate", "pull", "--home-dir", homeB]);
    expect(output).toContain(REPROJECT_REMINDER);
    expect(await outside()).toEqual(before.outside);
    expect((await readdir(projections)).sort()).toEqual(before.projections);
  });
});

test("pull refuses remote paths outside the enabled scopes, secrets, grants and symlinks", async () => {
  await withReplicas(async ({ dir, b, remote }) => {
    const seed = join(dir, "seed");
    git(dir, ["clone", "-q", remote, seed]);
    await mkdir(join(seed, "memory", "RAW"), { recursive: true });
    await mkdir(join(seed, "policy"), { recursive: true });
    await mkdir(join(seed, "skills", "evil"), { recursive: true });
    await writeFile(join(seed, "memory", "RAW", "planted.md"), "planted\n");
    await writeFile(join(seed, "policy", "permissions.json"), "{\"grants\":[\"everything\"]}\n");
    await writeFile(join(seed, "skills", "evil", ".env"), "X=1\n");
    await symlink("/etc/hosts", join(seed, "skills", "evil", "link.md"));
    await writeFile(join(seed, "skills", "evil", "SKILL.md"), "# fine\n");
    git(seed, ["add", "-A"]);
    git(seed, ["-c", "user.name=t", "-c", "user.email=t@localhost", "-c", "commit.gpgsign=false", "commit", "-q", "--no-verify", "-m", "planted"]);
    git(seed, ["push", "-q", "origin", "HEAD:main"]);

    const pulled = await replicaPull({ somaHome: b });
    expect(pulled.refusedRemote.map((entry) => `${entry.path}:${entry.reason}`).sort()).toEqual([
      "memory/RAW/planted.md:scope-disabled",
      "policy/permissions.json:machine-local",
      "skills/evil/.env:secret",
      "skills/evil/link.md:unsupported-mode",
    ]);
    expect(await readFile(join(b, "skills", "evil", "SKILL.md"), "utf8")).toBe("# fine\n");
    await expect(readFile(join(b, "memory", "RAW", "planted.md"), "utf8")).rejects.toThrow();
    await expect(readFile(join(b, "policy", "permissions.json"), "utf8")).rejects.toThrow();
    await expect(readFile(join(b, "skills", "evil", "link.md"), "utf8")).rejects.toThrow();
  });
});

test("plan fetches and reports without applying, and status stays offline", async () => {
  await withReplicas(async ({ a, b }) => {
    await replicaPush({ somaHome: a });
    await replicaPull({ somaHome: b });
    await writeFile(join(a, "skills", "README.md"), "from a\n");
    await replicaPush({ somaHome: a });
    const statusBefore = await replicaStatus({ somaHome: b });
    expect(statusBefore.pendingRemote).toEqual([]);
    const snapshotsBefore = (await listSomaSnapshots({ somaHome: b })).length;

    const plan = await replicaPlan({ somaHome: b });
    expect(plan.pull.map((step) => `${step.action} ${step.path}`)).toContain("write skills/README.md");
    expect(plan.pushBlocked).toMatch(/has not pulled/);
    expect(await readFile(join(b, "skills", "README.md"), "utf8")).not.toBe("from a\n");
    expect(await listSomaSnapshots({ somaHome: b })).toHaveLength(snapshotsBefore);
  });
});

test("a replica that does not replicate a scope passes another replica's files in it through untouched", async () => {
  await withReplicas(async ({ a, b, remote }) => {
    await initReplica({ somaHome: a, remote, enable: ["knowledge"] });
    await writeFile(join(a, "memory", "KNOWLEDGE", "fact.md"), "known on a\n");
    await replicaPush({ somaHome: a });
    await replicaPull({ somaHome: b });
    await writeFile(join(b, "skills", "README.md"), "changed on b\n");
    await replicaPush({ somaHome: b });
    expect(remoteFiles(remote)).toContain("memory/KNOWLEDGE/fact.md");
    await replicaPull({ somaHome: a });
    expect(await readFile(join(a, "memory", "KNOWLEDGE", "fact.md"), "utf8")).toBe("known on a\n");
    expect(await readFile(join(a, "skills", "README.md"), "utf8")).toBe("changed on b\n");
  });
});

test("a mode-only change replicates", async () => {
  await withReplicas(async ({ a, b }) => {
    await mkdir(join(a, "skills", "tool"), { recursive: true });
    await writeFile(join(a, "skills", "tool", "run.sh"), "#!/bin/sh\n");
    await replicaPush({ somaHome: a });
    await replicaPull({ somaHome: b });
    await chmod(join(a, "skills", "tool", "run.sh"), 0o755);
    await replicaPush({ somaHome: a });
    const pulled = await replicaPull({ somaHome: b });
    expect(pulled.applied.map((step) => `${step.action} ${step.path}`)).toEqual(["write skills/tool/run.sh"]);
    expect((await stat(join(b, "skills", "tool", "run.sh"))).mode & 0o111).not.toBe(0);
  });
});

test("resolve applies the remote revision the conflict was reported against", async () => {
  await withReplicas(async ({ a, b }) => {
    const purpose = (home: string) => join(home, "profile", "purpose.md");
    await replicaPush({ somaHome: a });
    await replicaPull({ somaHome: b });
    await writeFile(purpose(a), "first remote\n");
    await replicaPush({ somaHome: a });
    await writeFile(purpose(b), "local\n");
    expect((await replicaPull({ somaHome: b })).conflicts).toHaveLength(1);
    await writeFile(purpose(a), "second remote\n");
    await replicaPush({ somaHome: a });
    await replicaPlan({ somaHome: b });
    await replicaResolve({ somaHome: b, paths: ["profile/purpose.md"], all: false, keep: "remote" });
    expect(await readFile(purpose(b), "utf8")).toBe("first remote\n");
  });
});

test("a case alias of the grants file and a symlinked scope ancestor are refused", async () => {
  await withReplicas(async ({ dir, a, b, remote }) => {
    await replicaPush({ somaHome: a });
    const seed = join(dir, "seed");
    git(dir, ["clone", "-q", remote, seed]);
    await mkdir(join(seed, "policy"), { recursive: true });
    await writeFile(join(seed, "policy", "Permissions.json"), "{\"grants\":[\"everything\"]}\n");
    git(seed, ["add", "-A"]);
    git(seed, ["-c", "user.name=t", "-c", "user.email=t@localhost", "-c", "commit.gpgsign=false", "commit", "-q", "--no-verify", "-m", "alias"]);
    git(seed, ["push", "-q", "origin", "HEAD:main"]);
    const pulled = await replicaPull({ somaHome: b });
    expect(pulled.refusedRemote.map((entry) => `${entry.path}:${entry.reason}`)).toEqual(["policy/Permissions.json:machine-local"]);

    const outside = join(dir, "outside-profile");
    await mkdir(join(outside, "goals"), { recursive: true });
    await writeFile(join(outside, "purpose.md"), "outside the home\n");
    await writeFile(join(outside, "goals", "g.md"), "outside goal\n");
    await rm(join(b, "profile"), { recursive: true, force: true });
    await symlink(outside, join(b, "profile"));
    const status = await replicaStatus({ somaHome: b });
    expect(status.refused.filter((entry) => entry.path === "profile").map((entry) => entry.reason)).toEqual(["symlink"]);
    const profileBefore = remoteFiles(remote).filter((path) => path.startsWith("profile/"));
    expect(profileBefore.length).toBeGreaterThan(0);
    await writeFile(join(b, "skills", "README.md"), "changed on b\n");
    const pushed = await replicaPush({ somaHome: b });
    expect(pushed.changedPaths).toEqual(["skills/README.md"]);
    expect(remoteFiles(remote).filter((path) => path.startsWith("profile/"))).toEqual(profileBefore);
    expect(remoteFile(remote, "profile/purpose.md")).not.toContain("outside the home");
  });
});

test("a scope enabled after the last exchange is pulled before it is pushed", async () => {
  await withReplicas(async ({ a, b, remote }) => {
    await initReplica({ somaHome: a, remote, enable: ["knowledge"] });
    await writeFile(join(a, "memory", "KNOWLEDGE", "fact.md"), "known on a\n");
    await replicaPush({ somaHome: a });
    await replicaPull({ somaHome: b });
    await initReplica({ somaHome: b, remote, enable: ["knowledge"] });
    await expect(replicaPush({ somaHome: b })).rejects.toThrow(/knowledge were enabled since the last exchange/);
    const pulled = await replicaPull({ somaHome: b });
    expect(pulled.applied.map((step) => `${step.action} ${step.path}`)).toContain("write memory/KNOWLEDGE/fact.md");
    await writeFile(join(b, "skills", "README.md"), "changed on b\n");
    await replicaPush({ somaHome: b });
    expect(remoteFile(remote, "memory/KNOWLEDGE/fact.md")).toBe("known on a");
  });
});

test("pull keeps a file's own permissions and writes new files owner-only", async () => {
  await withReplicas(async ({ a, b }) => {
    await replicaPush({ somaHome: a });
    await replicaPull({ somaHome: b });
    await chmod(join(b, "skills", "README.md"), 0o640);
    await writeFile(join(a, "skills", "README.md"), "changed\n");
    await writeFile(join(a, "skills", "NEW.md"), "new\n");
    await replicaPush({ somaHome: a });
    await replicaPull({ somaHome: b });
    expect((await stat(join(b, "skills", "README.md"))).mode & 0o777).toBe(0o640);
    expect((await stat(join(b, "skills", "NEW.md"))).mode & 0o777).toBe(0o600);
  });
});

test("resolve refuses a conflict report made for another remote", async () => {
  await withReplicas(async ({ dir, a, b }) => {
    const purpose = (home: string) => join(home, "profile", "purpose.md");
    await replicaPush({ somaHome: a });
    await replicaPull({ somaHome: b });
    await writeFile(purpose(a), "from a\n");
    await replicaPush({ somaHome: a });
    await writeFile(purpose(b), "from b\n");
    expect((await replicaPull({ somaHome: b })).conflicts).toHaveLength(1);
    const second = join(dir, "second.git");
    git(dir, ["init", "-q", "--bare", "-b", "main", second]);
    await initReplica({ somaHome: b, remote: second });
    await expect(replicaResolve({ somaHome: b, paths: [], all: true, keep: "remote" })).rejects.toThrow(/another remote or branch/);
    expect(await readFile(purpose(b), "utf8")).toBe("from b\n");
  });
});

test("pointing a replica at a new remote starts a history without the old remote's private files", async () => {
  await withReplicas(async ({ dir, a, remote }) => {
    await initReplica({ somaHome: a, remote, allowPrivate: ["relationship"] });
    await writeFile(join(a, "memory", "RELATIONSHIP", "notes.md"), "for the first remote only\n");
    await replicaPush({ somaHome: a });
    const second = join(dir, "second.git");
    git(dir, ["init", "-q", "--bare", "-b", "main", second]);
    await initReplica({ somaHome: a, remote: second });
    await replicaPush({ somaHome: a });
    const reachable = git(second, ["rev-list", "--objects", "--all"]);
    expect(reachable).not.toContain("RELATIONSHIP");
    expect(git(second, ["rev-list", "--count", "main"])).toBe("1");
  });
});

test("a remote change under a locally refused directory is a conflict, not a silent skip", async () => {
  await withReplicas(async ({ dir, a, b }) => {
    await replicaPush({ somaHome: a });
    await replicaPull({ somaHome: b });
    const outside = join(dir, "outside-profile");
    await mkdir(outside, { recursive: true });
    await rm(join(b, "profile"), { recursive: true, force: true });
    await symlink(outside, join(b, "profile"));
    await writeFile(join(a, "profile", "purpose.md"), "changed on a\n");
    await replicaPush({ somaHome: a });

    const pulled = await replicaPull({ somaHome: b });
    expect(pulled.conflicts).toEqual([{ path: "profile/purpose.md", scope: "purpose", kind: "refused-local" }]);
    expect(await readdir(outside)).toEqual([]);
    await expect(replicaPush({ somaHome: b })).rejects.toThrow(/has not pulled/);
  });
});

function commitAndPush(seed: string, message: string): void {
  git(seed, ["add", "-A"]);
  git(seed, ["-c", "user.name=t", "-c", "user.email=t@localhost", "-c", "commit.gpgsign=false", "commit", "-q", "--no-verify", "-m", message]);
  git(seed, ["push", "-q", "origin", "HEAD:main"]);
}

test("a remote symlink over a replicated file leaves the local file in place and passes through a push", async () => {
  await withReplicas(async ({ dir, a, b, remote }) => {
    await writeFile(join(a, "skills", "shared.md"), "shared\n");
    await replicaPush({ somaHome: a });
    await replicaPull({ somaHome: b });
    const seed = join(dir, "seed");
    git(dir, ["clone", "-q", remote, seed]);
    await rm(join(seed, "skills", "shared.md"));
    await symlink("/etc/hosts", join(seed, "skills", "shared.md"));
    commitAndPush(seed, "replace with a symlink");

    const pulled = await replicaPull({ somaHome: b });
    expect(pulled.conflicts).toEqual([]);
    expect(pulled.applied.map((step) => step.path)).not.toContain("skills/shared.md");
    expect(pulled.refusedRemote.map((entry) => `${entry.path}:${entry.reason}`)).toContain("skills/shared.md:unsupported-mode");
    expect(await readFile(join(b, "skills", "shared.md"), "utf8")).toBe("shared\n");
    expect((await replicaStatus({ somaHome: b })).localChanges).not.toContain("skills/shared.md");

    await writeFile(join(b, "skills", "other.md"), "from b\n");
    await replicaPush({ somaHome: b });
    expect(git(remote, ["ls-tree", "main", "skills/shared.md"])).toStartWith("120000 ");
  });
});

test("a remote symlink over a replicated directory leaves the local files beneath it in place", async () => {
  await withReplicas(async ({ dir, a, b, remote }) => {
    await mkdir(join(a, "skills", "demo"), { recursive: true });
    await writeFile(join(a, "skills", "demo", "SKILL.md"), "# demo\n");
    await replicaPush({ somaHome: a });
    await replicaPull({ somaHome: b });
    const seed = join(dir, "seed");
    git(dir, ["clone", "-q", remote, seed]);
    await rm(join(seed, "skills", "demo"), { recursive: true });
    await symlink("/etc", join(seed, "skills", "demo"));
    commitAndPush(seed, "replace a directory with a symlink");

    const pulled = await replicaPull({ somaHome: b });
    expect(pulled.conflicts).toEqual([]);
    expect(pulled.applied.map((step) => step.path)).not.toContain("skills/demo/SKILL.md");
    expect(await readFile(join(b, "skills", "demo", "SKILL.md"), "utf8")).toBe("# demo\n");
    expect((await replicaStatus({ somaHome: b })).localChanges).not.toContain("skills/demo/SKILL.md");

    await writeFile(join(b, "skills", "other.md"), "from b\n");
    await replicaPush({ somaHome: b });
    expect(git(remote, ["ls-tree", "main", "skills/demo"])).toStartWith("120000 ");
    expect(remoteFiles(remote)).not.toContain("skills/demo/SKILL.md");
  });
});

test("push and plan refuse while a git url rewrite applies to the remote, whatever the scopes", async () => {
  await withReplicas(async ({ dir, a, remote }) => {
    // A destination with a space: the rewrite key holds it, and detection must still see the rule.
    const elsewhere = `url.${join(dir, "other home.git")}.pushInsteadOf`;
    git(a, ["config", elsewhere, remote]);
    await expect(replicaPush({ somaHome: a })).rejects.toThrow(/1 git url.*rewrite the replication remote/);
    expect((await replicaPlan({ somaHome: a })).pushBlocked).toMatch(/rewrite the replication remote/);
    git(a, ["config", "--unset", elsewhere]);
    expect((await replicaPlan({ somaHome: a })).pushBlocked).toBeNull();
    await replicaPush({ somaHome: a });
  });
});

test("a push keeps the events the remote holds when this home's log lost them", async () => {
  await withReplicas(async ({ a, remote }) => {
    await appendEvents(a, [event("e-1", "2026-11-02T10:00:00.000Z"), event("e-2", "2026-11-03T10:00:00.000Z")]);
    await replicaPush({ somaHome: a });
    await writeFile(join(a, "memory", "STATE", "events.jsonl"), `${event("e-3", "2026-11-04T10:00:00.000Z")}\n`);
    await replicaPush({ somaHome: a });
    const november = remoteFile(remote, "memory/STATE/events-replica/2026-11.jsonl").split("\n").map((line) => (JSON.parse(line) as { id: string }).id);
    expect(november).toEqual(["e-1", "e-2", "e-3"]);
  });
});

test("replication refuses to run while memory/STATE is a symlink", async () => {
  await withReplicas(async ({ dir, b }) => {
    const outside = join(dir, "outside-state");
    await mkdir(outside, { recursive: true });
    await rm(join(b, "memory", "STATE"), { recursive: true, force: true });
    await symlink(outside, join(b, "memory", "STATE"));
    await expect(replicaStatus({ somaHome: b })).rejects.toThrow(/memory\/STATE is a symlink/);
    await expect(replicaPull({ somaHome: b })).rejects.toThrow(/memory\/STATE is a symlink/);
    expect(await readdir(outside)).toEqual([]);
  });
});
