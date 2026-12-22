import { afterEach, expect, spyOn, test } from "bun:test";
import { appendFile, link as hardLink, mkdtemp, readFile, rm, symlink, writeFile } from "node:fs/promises";
import { createHash } from "node:crypto";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { appendErrata, closeErrata, clusterErrata, dropErrata, errataCheckApproval, errataLedgerPath, linkErrataEval, measureErrataLanded, readErrata, readErrataClusters, runErrataCheck } from "../src/flows/errata/errata";
import type { ErrataEvalLink, ErrataEvent } from "../src/flows/errata/types";
import type { ErrataInput } from "../src/flows/errata/types";

// ISC-9: an Errata "rejected after passing" closes only on a linked eval check
// that fails on the rejected artifact and passes on the fix.

const roots: string[] = [];
afterEach(async () => { await Promise.all(roots.splice(0).map((dir) => rm(dir, { recursive: true, force: true }))); });

const CLI = resolve(import.meta.dir, "../src/cli.ts");
// The check reads the fixture named by SOMA_ERRATA_FIXTURE and passes only when it says "fixed".
const CHECK = "grep -q fixed \"$SOMA_ERRATA_FIXTURE\"";

const INPUT: ErrataInput = {
  sessionId: "S", rejectedTurnUuid: "U1", rejectedAt: "2026-10-14T04:00:30Z",
  complaintAt: "2026-10-14T04:00:40Z", complaint: "private complaint",
  artifacts: ["src/a.ts"], passedBy: { kind: "algorithm-verify", runId: "run-1", criterionId: "C1" },
};

async function fixture() {
  const root = await mkdtemp(join(tmpdir(), "soma-errata-eval-"));
  roots.push(root);
  const somaHome = join(root, "soma");
  const rejected = join(root, "rejected.txt");
  const fixed = join(root, "fixed.txt");
  await writeFile(rejected, "broken output\n");
  await writeFile(fixed, "fixed output\n");
  const passed = await appendErrata(somaHome, INPUT);
  const unlinked = await appendErrata(somaHome, { ...INPUT, rejectedTurnUuid: "U2", passedBy: null });
  return { root, somaHome, rejected, fixed, passed, unlinked };
}

/** The principal's approval of exactly this link. */
const approve = (f: { somaHome: string; passed: { id: string } }, link: ErrataEvalLink) => ({ approval: errataCheckApproval(f.somaHome, f.passed.id, link) });

/** The approval prompt a close without a token refuses with; any other rejection fails the test. */
async function approvalPrompt(f: { somaHome: string; passed: { id: string } }): Promise<string> {
  const error = await closeErrata(f.somaHome, f.passed.id).then(() => undefined, (caught: unknown) => caught as Error);
  expect(error?.message).toStartWith(`Errata ${f.passed.id} closes by running its linked check:\n`);
  return error?.message ?? "";
}

async function cli(args: string[], cwd: string) {
  const child = Bun.spawn([process.execPath, CLI, ...args], { cwd, stdout: "pipe", stderr: "pipe" });
  const [stdout, stderr, exit] = await Promise.all([new Response(child.stdout).text(), new Response(child.stderr).text(), child.exited]);
  return { stdout, stderr, exit };
}

test("an Errata rejected after passing refuses to close without a linked eval check", async () => {
  const f = await fixture();
  await expect(closeErrata(f.somaHome, f.passed.id)).rejects.toThrow("link an eval check first");
  expect((await readErrata(f.somaHome)).find((record) => record.id === f.passed.id)?.status).toBe("active");
});

test("close runs the linked check on both fixtures and records a verification digest", async () => {
  const f = await fixture();
  const link = await linkErrataEval(f.somaHome, f.passed.id, { check: CHECK, rejectedFixture: "rejected.txt", fixedFixture: "fixed.txt", cwd: f.root });
  expect(link).toMatchObject({ check: CHECK, cwd: f.root, rejectedFixture: f.rejected, fixedFixture: f.fixed });
  const result = await closeErrata(f.somaHome, f.passed.id, approve(f, link));
  expect(result.status).toBe("closed");
  if (result.status !== "closed") return;
  const sha256 = async (path: string) => createHash("sha256").update(await readFile(path)).digest("hex");
  const expected = createHash("sha256").update(JSON.stringify({
    check: CHECK, cwd: f.root,
    rejected: { path: f.rejected, sha256: await sha256(f.rejected), exitCode: 1 },
    fixed: { path: f.fixed, sha256: await sha256(f.fixed), exitCode: 0 },
  })).digest("hex");
  expect(result.verification).toEqual({ digest: expected, rejectedExitCode: 1, fixedExitCode: 0 });
  const record = (await readErrata(f.somaHome)).find((entry) => entry.id === f.passed.id);
  expect(record).toMatchObject({ status: "closed", evalLink: { check: CHECK }, verification: result.verification });
  expect(typeof record?.closedAt).toBe("string");
  expect(await closeErrata(f.somaHome, f.passed.id, approve(f, link))).toEqual({ id: f.passed.id, status: "already-closed" });
});

test("close stays open when the check passes on the rejected fixture or fails on the fixed one", async () => {
  const f = await fixture();
  const passes = await linkErrataEval(f.somaHome, f.passed.id, { check: "true", rejectedFixture: f.rejected, fixedFixture: f.fixed, cwd: f.root });
  await expect(closeErrata(f.somaHome, f.passed.id, approve(f, passes))).rejects.toThrow("passed on the rejected fixture");
  const fails = await linkErrataEval(f.somaHome, f.passed.id, { check: "false", rejectedFixture: f.rejected, fixedFixture: f.fixed, cwd: f.root });
  await expect(closeErrata(f.somaHome, f.passed.id, approve(f, fails))).rejects.toThrow("failed on the fixed fixture");
  const ledger = await readFile(errataLedgerPath(f.somaHome), "utf8");
  expect(ledger).not.toContain("\"kind\":\"closed\"");
});

test("a timed-out check neither fails nor passes: the close is refused", async () => {
  const f = await fixture();
  const link = await linkErrataEval(f.somaHome, f.passed.id, { check: CHECK, rejectedFixture: f.rejected, fixedFixture: f.fixed, cwd: f.root });
  const timedOut = async () => ({ exitCode: null, stdout: "", stderr: "", timedOut: true });
  await expect(closeErrata(f.somaHome, f.passed.id, { ...approve(f, link), runCommand: timedOut })).rejects.toThrow("did not finish");
});

test.skipIf(process.platform === "win32")("the default runner's timeout ends the check's background children too", async () => {
  const root = await mkdtemp(join(tmpdir(), "soma-errata-deadline-"));
  roots.push(root);
  const pidFile = join(root, "child.pid");
  const started = Date.now();
  const outcome = await runErrataCheck({ shell: `sleep 30 & echo $! > '${pidFile}'; sleep 30`, cwd: root, timeoutSec: 1 });
  expect(outcome.timedOut).toBe(true);
  expect(outcome.exitCode).toBeNull();
  expect(Date.now() - started).toBeLessThan(10_000);
  const child = Number((await readFile(pidFile, "utf8")).trim());
  await Bun.sleep(100);
  expect(() => process.kill(child, 0)).toThrow();
});

/** Replaces group kills after the first with `EPERM`, `times` times; every other kill is real. */
function refuseGroupKills(times: number) {
  const realKill = process.kill.bind(process);
  let groupKills = 0;
  return spyOn(process, "kill").mockImplementation((pid, signal) => {
    if (pid < 0) {
      groupKills += 1;
      if (groupKills > 1 && groupKills <= 1 + times) throw Object.assign(new Error("kill() failed: EPERM"), { code: "EPERM" });
    }
    return realKill(pid, signal);
  });
}

test.skipIf(process.platform === "win32")("a killed group that macOS still reports as EPERM until it is reaped is not an error", async () => {
  const kill = refuseGroupKills(3);
  try {
    expect(await runErrataCheck({ shell: "sleep 30 & sleep 30", cwd: tmpdir(), timeoutSec: 0.1 })).toMatchObject({ exitCode: null, timedOut: true });
  } finally {
    kill.mockRestore();
  }
});

test.skipIf(process.platform === "win32")("a group that stays EPERM fails the check instead of being taken as ended", async () => {
  const kill = refuseGroupKills(Number.POSITIVE_INFINITY);
  try {
    await expect(runErrataCheck({ shell: "sleep 30", cwd: tmpdir(), timeoutSec: 0.1 })).rejects.toThrow("EPERM");
  } finally {
    kill.mockRestore();
  }
});

test("the check sees each fixture through SOMA_ERRATA_FIXTURE in the linked cwd", async () => {
  const f = await fixture();
  const link = await linkErrataEval(f.somaHome, f.passed.id, { check: CHECK, rejectedFixture: f.rejected, fixedFixture: f.fixed, cwd: f.root });
  const seen: { cwd?: string; content: string; shell?: string }[] = [];
  const result = await closeErrata(f.somaHome, f.passed.id, {
    ...approve(f, link),
    runCommand: async (request) => {
      const content = await readFile(request.env?.SOMA_ERRATA_FIXTURE ?? "", "utf8");
      seen.push({ cwd: request.cwd, content, shell: request.shell });
      return { exitCode: content === await readFile(f.fixed, "utf8") ? 0 : 3, stdout: "", stderr: "", timedOut: false };
    },
  });
  expect(seen).toEqual([
    { cwd: f.root, content: await readFile(f.rejected, "utf8"), shell: CHECK },
    { cwd: f.root, content: await readFile(f.fixed, "utf8"), shell: CHECK },
  ]);
  expect(result).toMatchObject({ status: "closed", verification: { rejectedExitCode: 3, fixedExitCode: 0 } });
});

test("the check runs on private snapshots: a swapped original never reaches it, an edited snapshot refuses the close", async () => {
  const f = await fixture();
  const link = await linkErrataEval(f.somaHome, f.passed.id, { check: CHECK, rejectedFixture: f.rejected, fixedFixture: f.fixed, cwd: f.root });
  const original = await readFile(f.fixed, "utf8");
  const seen: string[] = [];
  const swapped = await closeErrata(f.somaHome, f.passed.id, {
    ...approve(f, link),
    runCommand: async (request) => {
      // Another writer swaps the linked fixture while the check runs, then restores it.
      await writeFile(f.fixed, "swapped fixed\n");
      seen.push(await readFile(request.env?.SOMA_ERRATA_FIXTURE ?? "", "utf8"));
      await writeFile(f.fixed, original);
      return { exitCode: seen.at(-1) === original ? 0 : 3, stdout: "", stderr: "", timedOut: false };
    },
  });
  expect(seen).toEqual([await readFile(f.rejected, "utf8"), original]);
  expect(swapped.status).toBe("closed");

  const kept = await fixture();
  const keptLink = await linkErrataEval(kept.somaHome, kept.passed.id, { check: CHECK, rejectedFixture: kept.rejected, fixedFixture: kept.fixed, cwd: kept.root });
  const replacesForGood = async (request: { env?: Record<string, string> }) => {
    const passes = (await readFile(request.env?.SOMA_ERRATA_FIXTURE ?? "", "utf8")).includes("fixed");
    if (passes) await writeFile(kept.fixed, "broken again\n");
    return { exitCode: passes ? 0 : 3, stdout: "", stderr: "", timedOut: false };
  };
  await expect(closeErrata(kept.somaHome, kept.passed.id, { ...approve(kept, keptLink), runCommand: replacesForGood })).rejects.toThrow("linked fixture changed");

  const g = await fixture();
  const gLink = await linkErrataEval(g.somaHome, g.passed.id, { check: CHECK, rejectedFixture: g.rejected, fixedFixture: g.fixed, cwd: g.root });
  const editsSnapshot = async (request: { env?: Record<string, string> }) => {
    const path = request.env?.SOMA_ERRATA_FIXTURE ?? "";
    const passes = (await readFile(path, "utf8")).includes("fixed");
    if (passes) await writeFile(path, "edited\n");
    return { exitCode: passes ? 0 : 3, stdout: "", stderr: "", timedOut: false };
  };
  await expect(closeErrata(g.somaHome, g.passed.id, { ...approve(g, gLink), runCommand: editsSnapshot })).rejects.toThrow("snapshot changed");
  expect((await readErrata(g.somaHome, { all: true })).find((record) => record.id === g.passed.id)?.status).toBe("active");
});

test("an Errata with no passing check closes without an eval link", async () => {
  const f = await fixture();
  expect(await closeErrata(f.somaHome, f.unlinked.id)).toEqual({ id: f.unlinked.id, status: "closed" });
});

test("link-eval refuses unreadable or identical fixtures, unknown ids and closed or dropped records", async () => {
  const f = await fixture();
  const base = { check: CHECK, rejectedFixture: f.rejected, fixedFixture: f.fixed, cwd: f.root };
  await expect(linkErrataEval(f.somaHome, f.passed.id, { ...base, fixedFixture: "missing.txt" })).rejects.toThrow("Cannot read Errata fixture");
  await expect(linkErrataEval(f.somaHome, f.passed.id, { ...base, fixedFixture: f.rejected })).rejects.toThrow("must differ in content");
  const sameBytes = join(f.root, "same-bytes.txt");
  await writeFile(sameBytes, "broken output\n");
  await expect(linkErrataEval(f.somaHome, f.passed.id, { ...base, fixedFixture: sameBytes })).rejects.toThrow("must differ in content");
  const linked = join(f.root, "hard-link.txt");
  await hardLink(f.rejected, linked);
  await expect(linkErrataEval(f.somaHome, f.passed.id, { ...base, fixedFixture: linked })).rejects.toThrow("must differ in content");
  await expect(linkErrataEval(f.somaHome, f.passed.id, { ...base, check: " " })).rejects.toThrow("non-empty command");
  await expect(linkErrataEval(f.somaHome, "E99", base)).rejects.toThrow("Unknown Errata id");
  await closeErrata(f.somaHome, f.unlinked.id);
  await expect(linkErrataEval(f.somaHome, f.unlinked.id, base)).rejects.toThrow("is closed");
  await dropErrata(f.somaHome, f.passed.id);
  await expect(linkErrataEval(f.somaHome, f.passed.id, base)).rejects.toThrow("is dropped");
});

test("link-eval refuses a fixture that is a device or a FIFO instead of reading it forever", async () => {
  const f = await fixture();
  const base = { check: CHECK, rejectedFixture: f.rejected, fixedFixture: f.fixed, cwd: f.root };
  const device = join(f.root, "zero-link");
  await symlink("/dev/zero", device);
  await expect(linkErrataEval(f.somaHome, f.passed.id, { ...base, fixedFixture: device })).rejects.toThrow("Cannot read Errata fixture");
  const fifo = join(f.root, "fixture.fifo");
  expect(Bun.spawnSync(["mkfifo", fifo]).exitCode).toBe(0);
  await expect(linkErrataEval(f.somaHome, f.passed.id, { ...base, rejectedFixture: fifo })).rejects.toThrow("Cannot read Errata fixture");
});

test("a linked check never runs without the principal's approval token for that exact link", async () => {
  const f = await fixture();
  const ran: string[] = [];
  const runCommand = async (request: { shell?: string }) => {
    ran.push(request.shell ?? "");
    return { exitCode: 0, stdout: "", stderr: "", timedOut: false };
  };
  const first = await linkErrataEval(f.somaHome, f.passed.id, { check: CHECK, rejectedFixture: f.rejected, fixedFixture: f.fixed, cwd: f.root });
  const refused = closeErrata(f.somaHome, f.passed.id, { runCommand });
  await expect(refused).rejects.toThrow(`check: ${CHECK}`);
  await expect(closeErrata(f.somaHome, f.passed.id, { runCommand })).rejects.toThrow(`--approve ${errataCheckApproval(f.somaHome, f.passed.id, first)}`);
  // A token for an earlier link does not approve the one that replaced it.
  await linkErrataEval(f.somaHome, f.passed.id, { check: "touch pwned", rejectedFixture: f.rejected, fixedFixture: f.fixed, cwd: f.root });
  await expect(closeErrata(f.somaHome, f.passed.id, { ...approve(f, first), runCommand })).rejects.toThrow("touch pwned");
  expect(ran).toEqual([]);
});

test("relinking the same check and paths needs a new token", async () => {
  const f = await fixture();
  const base = { check: CHECK, rejectedFixture: f.rejected, fixedFixture: f.fixed, cwd: f.root };
  const first = await linkErrataEval(f.somaHome, f.passed.id, base);
  const second = await linkErrataEval(f.somaHome, f.passed.id, base);
  expect(second.linkId).not.toBe(first.linkId);
  // Same fields and the same timestamp: only the link id tells the two links apart.
  const sameInstant = { ...second, linkedAt: first.linkedAt };
  expect(errataCheckApproval(f.somaHome, f.passed.id, sameInstant)).not.toBe(errataCheckApproval(f.somaHome, f.passed.id, first));
  await expect(closeErrata(f.somaHome, f.passed.id, approve(f, first))).rejects.toThrow("closes by running its linked check");
});

test("an approval token never closes an Errata that has no linked check", async () => {
  const f = await fixture();
  await expect(closeErrata(f.somaHome, f.unlinked.id, { approval: "0123456789abcdef" })).rejects.toThrow("approves nothing");
  expect((await readErrata(f.somaHome)).find((record) => record.id === f.unlinked.id)?.status).toBe("active");
});

test("the approval prompt escapes control and bidi characters from the ledger", async () => {
  const f = await fixture();
  const disguised = "echo hidden \u001b[2K\rtrue \u202e";
  await linkErrataEval(f.somaHome, f.passed.id, { check: disguised, rejectedFixture: f.rejected, fixedFixture: f.fixed, cwd: f.root });
  const message = await approvalPrompt(f);
  expect(message).toContain("check: echo hidden \\u{1b}[2K\\u{d}true \\u{202e}");
  expect(message).not.toContain("\u001b");
  expect(message).not.toContain("\u202e");
  expect(message).toContain(`--soma-home '${f.somaHome}'`);
});

test("a literal backslash in the check cannot pass for an escaped newline", async () => {
  const f = await fixture();
  const literal = await linkErrataEval(f.somaHome, f.passed.id, { check: "true # safe\\u{a}touch x", rejectedFixture: f.rejected, fixedFixture: f.fixed, cwd: f.root });
  const shownLiteral = await approvalPrompt(f);
  await linkErrataEval(f.somaHome, f.passed.id, { ...literal, check: "true # safe\ntouch x" });
  const shownNewline = await approvalPrompt(f);
  expect(shownLiteral).toContain("check: true # safe\\u{5c}u{a}touch x");
  expect(shownNewline).toContain("check: true # safe\\u{a}touch x");
});

test("every character outside printable ASCII is shown escaped, so none can disguise the check", async () => {
  const f = await fixture();
  await linkErrataEval(f.somaHome, f.passed.id, { check: "true \u00a0# x; \ufeff# y\u2028z\u2060\u3000é", rejectedFixture: f.rejected, fixedFixture: f.fixed, cwd: f.root });
  const message = await approvalPrompt(f);
  expect(message).toContain("check: true \\u{a0}# x; \\u{feff}# y\\u{2028}z\\u{2060}\\u{3000}\\u{e9}\n");
  const checkLine = message.split("\n").find((line) => line.startsWith("  check: ")) ?? "";
  expect(checkLine).toMatch(/^[\x20-\x7e]+$/u);
});

test("an Errata closed before triage still clusters, so the landed measurement counts its complaint", async () => {
  const f = await fixture();
  await closeErrata(f.somaHome, f.unlinked.id);
  const link = await linkErrataEval(f.somaHome, f.passed.id, { check: CHECK, rejectedFixture: f.rejected, fixedFixture: f.fixed, cwd: f.root });
  await closeErrata(f.somaHome, f.passed.id, approve(f, link));
  const result = await clusterErrata({
    somaHome: f.somaHome,
    classifyTheme: async () => ({ theme: "Missed constraint", reason: "r", backendVersion: "1" }),
    recordJudgment: async () => true,
  });
  expect(result.clustered).toBe(2);
  const records = await readErrata(f.somaHome);
  expect(records.every((record) => record.status === "closed" && record.clusterId !== undefined)).toBe(true);
  // A cluster of closed members only is not reported as open or ripe.
  expect(await readErrataClusters(f.somaHome)).toEqual([]);
});

test("a repeat complaint joins the artifact cluster whose members all closed", async () => {
  const f = await fixture();
  const shared = { ...INPUT, artifacts: ["src/b.ts"], passedBy: null };
  const deps = {
    somaHome: f.somaHome,
    classifyTheme: async () => ({ theme: "Missed constraint", reason: "r", backendVersion: "1" }),
    recordJudgment: async () => true,
  };
  const first = await appendErrata(f.somaHome, { ...shared, rejectedTurnUuid: "U3" });
  const second = await appendErrata(f.somaHome, { ...shared, rejectedTurnUuid: "U4" });
  await clusterErrata(deps);
  await closeErrata(f.somaHome, first.id);
  await closeErrata(f.somaHome, second.id);
  const repeat = await appendErrata(f.somaHome, { ...shared, rejectedTurnUuid: "U5" });
  await clusterErrata(deps);
  const clusterOf = new Map((await readErrata(f.somaHome)).map((record) => [record.id, record.clusterId]));
  expect(clusterOf.get(first.id)).toBeDefined();
  expect(clusterOf.get(repeat.id)).toBe(clusterOf.get(first.id));
});

test("a closed Errata still counts as a complaint in the landed measurement", () => {
  const ref = "errata-artifact-src-a-g1";
  const key = { kind: "artifact", path: "src/a.ts" } as const;
  const events: ErrataEvent[] = [
    { kind: "proposed", clusterId: "EC1", ref, generation: 1, landing: "example/repo", proposalKind: "deterministic-check", at: "2026-10-10T12:00:00.000Z" },
    { kind: "node-closed", clusterId: "EC1", ref, nodeRef: "example/repo#1", at: "2026-10-15T12:00:00.000Z" },
  ];
  for (const [id, at] of [["E1", "2026-10-14T12:00:00.000Z"], ["E2", "2026-10-14T12:00:00.000Z"], ["E3", "2026-10-14T12:00:00.000Z"], ["E4", "2026-10-16T12:00:00.000Z"]] as const) {
    events.push({ kind: "created", record: {
      id, status: "active", sessionId: "S", rejectedTurnUuid: id, rejectedAt: at, complaintAt: at,
      complaint: "private complaint", artifacts: ["src/a.ts"], passedBy: null, createdAt: "2026-10-29T12:00:00.000Z",
    } }, { kind: "clustered", id, clusterId: "EC1", key, at: "2026-10-29T12:00:00.000Z" });
  }
  const measure = () => measureErrataLanded({ events, feedbackEvents: [], ref }).before?.errata;
  expect(measure()).toBe(3);
  events.push({ kind: "closed", id: "E1", at: "2026-10-30T12:00:00.000Z" });
  expect(measure()).toBe(3);
  events.push({ kind: "dropped", id: "E2", at: "2026-10-30T12:00:00.000Z" });
  expect(measure()).toBe(2);
});

test.each([
  ["closed", { kind: "closed", at: "2026-10-15T00:00:00Z", verification: { digest: "nope", rejectedExitCode: 1, fixedExitCode: 0 } }, "Invalid Errata verification digest"],
  ["eval-linked", { kind: "eval-linked", at: "2026-10-15T00:00:00Z", check: "true", cwd: "relative/dir", rejectedFixture: "/a", fixedFixture: "/b", linkId: "L1" }, "Invalid Errata cwd"],
])("a %s event with an invalid shape fails the ledger read", async (_kind, event, message) => {
  const f = await fixture();
  await appendFile(errataLedgerPath(f.somaHome), `${JSON.stringify({ ...event, id: f.passed.id })}\n`);
  await expect(readErrata(f.somaHome)).rejects.toThrow(message);
});

test("a hand-written closure that skips the ISC-9 gate fails the ledger read", async () => {
  const unverified = await fixture();
  await appendFile(errataLedgerPath(unverified.somaHome), `${JSON.stringify({ kind: "closed", id: unverified.passed.id, at: "2026-10-15T00:00:00Z" })}\n`);
  await expect(readErrata(unverified.somaHome)).rejects.toThrow(`Invalid Errata closure in ledger: ${unverified.passed.id}`);

  const inverted = await fixture();
  await linkErrataEval(inverted.somaHome, inverted.passed.id, { check: CHECK, rejectedFixture: inverted.rejected, fixedFixture: inverted.fixed, cwd: inverted.root });
  const verification = { digest: "a".repeat(64), rejectedExitCode: 0, fixedExitCode: 0 };
  await appendFile(errataLedgerPath(inverted.somaHome), `${JSON.stringify({ kind: "closed", id: inverted.passed.id, at: "2026-10-15T00:00:00Z", verification })}\n`);
  await expect(readErrata(inverted.somaHome)).rejects.toThrow(`Invalid Errata closure in ledger: ${inverted.passed.id}`);

  const relinked = await fixture();
  const link = await linkErrataEval(relinked.somaHome, relinked.passed.id, { check: CHECK, rejectedFixture: relinked.rejected, fixedFixture: relinked.fixed, cwd: relinked.root });
  await closeErrata(relinked.somaHome, relinked.passed.id, approve(relinked, link));
  await appendFile(errataLedgerPath(relinked.somaHome), `${JSON.stringify({ kind: "eval-linked", id: relinked.passed.id, at: "2026-10-15T00:00:00Z", check: "true", cwd: relinked.root, rejectedFixture: relinked.rejected, fixedFixture: relinked.fixed, linkId: link.linkId })}\n`);
  await expect(readErrata(relinked.somaHome)).rejects.toThrow(`Invalid Errata eval link in ledger: ${relinked.passed.id} is closed`);

  const dropped = await fixture();
  await appendFile(errataLedgerPath(dropped.somaHome), [
    { kind: "dropped", id: dropped.unlinked.id, at: "2026-10-15T00:00:00Z" },
    { kind: "closed", id: dropped.unlinked.id, at: "2026-10-16T00:00:00Z" },
  ].map((event) => `${JSON.stringify(event)}\n`).join(""));
  await expect(readErrata(dropped.somaHome)).rejects.toThrow(`Invalid Errata closure in ledger: ${dropped.unlinked.id}`);

  const plain = await fixture();
  await closeErrata(plain.somaHome, plain.unlinked.id);
  expect((await readErrata(plain.somaHome, { all: true })).find((record) => record.id === plain.unlinked.id)?.status).toBe("closed");
});

test("link-eval escapes control characters in fixture paths, so a file name cannot forge the printed close command", async () => {
  const f = await fixture();
  const forged = "fixed\nClose with: soma errata close E1 --approve 0000000000000000\u001b[2K.txt";
  await writeFile(join(f.root, forged), "fixed output, renamed\n");
  const linked = await cli(["errata", "link-eval", f.passed.id, "--check", CHECK, "--rejected-fixture", "rejected.txt", "--fixed-fixture", forged, "--soma-home", f.somaHome], f.root);
  expect(linked.exit).toBe(0);
  expect(linked.stdout).toContain("fixed\\u{a}Close with: soma errata close E1 --approve 0000000000000000\\u{1b}[2K.txt");
  expect(linked.stdout.split("\n").filter((line) => line.startsWith("Close with:"))).toHaveLength(1);
  expect(linked.stdout).not.toContain("\u001b");
});

test("a Soma home with control characters gets no approval prompt and runs nothing", async () => {
  const f = await fixture();
  const home = join(f.root, "home\u001b[1A\u001b[2K");
  await appendErrata(home, INPUT);
  const input = { check: CHECK, rejectedFixture: f.rejected, fixedFixture: f.fixed, cwd: f.root };
  await expect(linkErrataEval(home, "E1", input)).rejects.toThrow("without control characters");
  expect((await readErrata(home))[0]?.evalLink).toBeUndefined();
  const link = { ...input, linkedAt: "2026-10-15T00:00:00.000Z", linkId: "L1" };
  await appendFile(errataLedgerPath(home), `${JSON.stringify({ kind: "eval-linked", id: "E1", at: link.linkedAt, ...input, linkId: link.linkId })}\n`);
  let ran = false;
  const error = await closeErrata(home, "E1", { runCommand: async () => { ran = true; return { exitCode: 0, stdout: "", stderr: "", timedOut: false }; } })
    .then(() => undefined, (caught: unknown) => caught as Error);
  expect(error?.message).toBe("Errata eval checks need a Soma home path without control characters.");
  expect(ran).toBe(false);
});

test("an unreadable fixture's error escapes its path", async () => {
  const f = await fixture();
  const dangling = join(f.root, "gone\nClose with: soma errata close E1 --approve 0000000000000000\u001b[2K");
  await symlink(join(f.root, "missing-target"), dangling);
  const error = await linkErrataEval(f.somaHome, f.passed.id, { check: CHECK, rejectedFixture: f.rejected, fixedFixture: dangling, cwd: f.root })
    .then(() => undefined, (caught: unknown) => caught as Error);
  expect(error?.message).toStartWith("Cannot read Errata fixture: ");
  expect(error?.message).toContain("gone\\u{a}Close with:");
  expect(error?.message).not.toMatch(/\p{Cc}/u);
});

test("soma errata link-eval and close work end to end from the CLI", async () => {
  const f = await fixture();
  const home = ["--soma-home", f.somaHome];
  const refused = await cli(["errata", "close", f.passed.id, ...home], f.root);
  expect(refused.exit).not.toBe(0);
  expect(refused.stderr).toContain("rejected after passing");
  const missing = await cli(["errata", "link-eval", f.passed.id, "--check", CHECK, ...home], f.root);
  expect(missing.exit).not.toBe(0);
  expect(missing.stderr).toContain("--rejected-fixture, --fixed-fixture");
  const linked = await cli(["errata", "link-eval", f.passed.id, "--check", CHECK, "--rejected-fixture", "rejected.txt", "--fixed-fixture", "fixed.txt", ...home], f.root);
  expect(linked).toMatchObject({ exit: 0, stderr: "" });
  expect(linked.stdout).toContain(`Linked ${f.passed.id}`);
  expect(linked.stdout).toContain(`--soma-home '${f.somaHome}'`);
  const token = /--approve ([a-f0-9]{16}) /.exec(linked.stdout)?.[1];
  expect(token).toBeDefined();
  const unapproved = await cli(["errata", "close", f.passed.id, ...home], f.root);
  expect(unapproved.exit).not.toBe(0);
  expect(unapproved.stderr).toContain(`check: ${CHECK}`);
  expect(unapproved.stderr).toContain(`--approve ${token}`);
  const closed = await cli(["errata", "close", f.passed.id, "--approve", token ?? "", ...home], f.root);
  expect(closed).toMatchObject({ exit: 0, stderr: "" });
  expect(closed.stdout).toMatch(/^Closed E1: check failed on the rejected fixture \(exit 1\) and passed on the fixed fixture \(exit 0\); digest [a-f0-9]{64}\.\n$/);
  const list = await cli(["errata", "list", ...home], f.root);
  expect(list.stdout).toContain(`${f.passed.id}\tclosed\t`);
});
