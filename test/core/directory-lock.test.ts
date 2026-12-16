import { expect, test } from "bun:test";
import { mkdir, mkdtemp, readdir, rm, utimes } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { withDirectoryLock } from "../../src/core/directory-lock";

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
