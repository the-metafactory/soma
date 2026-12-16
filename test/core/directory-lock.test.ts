import { expect, spyOn, test } from "bun:test";
import * as fs from "node:fs/promises";
import { mkdir, mkdtemp, readdir, rm, utimes } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { withDirectoryLock } from "../../src/core/portable-directory-lock";

test("age alone cannot displace a live writer or an ownerless legacy intention lock", async () => {
  const dir = await mkdtemp(join(tmpdir(), "soma-lock-"));
  const lock = join(dir, "writer.lock");
  const old = new Date(Date.now() - 60_000);
  const compete = async () => {
    await utimes(lock, old, old);
    await expect(withDirectoryLock(lock, { timeout: 20 }, async () => "entered")).rejects.toThrow("Timed out");
    expect(await readdir(dir)).toEqual(["writer.lock"]);
  };
  try {
    await withDirectoryLock(lock, { timeout: 1000 }, compete);
    await mkdir(lock);
    await compete();
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test("an older writer can claim an empty lock after the last missing-path observation", async () => {
  const dir = await mkdtemp(join(tmpdir(), "soma-legacy-race-"));
  const lock = join(dir, "writer.lock");
  const original = fs.lstat;
  let claimed = false;
  const probe = spyOn(fs, "lstat").mockImplementation(new Proxy(original, {
    async apply(target, _receiver, args: Parameters<typeof original>) {
      try {
        return await target(...args);
      } catch (error) {
        if (args[0] === lock && !claimed) {
          await mkdir(lock);
          claimed = true;
        }
        throw error;
      }
    },
  }));
  try {
    await expect(withDirectoryLock(lock, { timeout: 50 }, async () => "entered")).rejects.toThrow("Remove an abandoned lock only after confirming its writer has stopped");
    expect(claimed).toBe(true);
    expect(await readdir(lock)).toEqual([]);
  } finally {
    probe.mockRestore();
    await rm(dir, { recursive: true, force: true });
  }
});
