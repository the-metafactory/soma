import { dlopen } from "bun:ffi";
import { closeSync, constants, fchmodSync, fstatSync, fsyncSync, writeFileSync } from "node:fs";
import { lockExclusiveDescriptor } from "../core/dir-lock";
import { withCatalogProfile } from "./catalog-directory";
import { projectSource } from "./project-catalog";

const darwin = process.platform === "darwin";
const closeOnExec = darwin ? 0x1000000 : 0x80000;
const removeDirectory = darwin ? 0x80 : 0x200;
const exclusive = darwin ? 4 : 1;
const rename = darwin ? "renameatx_np" : "renameat2";
const { symbols } = dlopen(darwin ? "/usr/lib/libSystem.B.dylib" : "libc.so.6", {
  mkdirat: { args: ["i32", "cstring", "i32"], returns: "i32" },
  openat: { args: ["i32", "cstring", "i32", "i32"], returns: "i32" },
  unlinkat: { args: ["i32", "cstring", "i32"], returns: "i32" },
  [rename]: { args: ["i32", "cstring", "i32", "cstring", "i32"], returns: "i32" },
});
const file = Buffer.from("projects.yaml\0");

function stage(directory: number, text: string) {
  const flags = constants.O_WRONLY | constants.O_NOFOLLOW | constants.O_CREAT | constants.O_EXCL | closeOnExec;
  const fd = symbols.openat(directory, file, flags, 0o600);
  if (fd < 0) throw new Error("Cannot stage project document");
  try {
    fchmodSync(fd, 0o600);
    writeFileSync(fd, text);
    fsyncSync(fd);
  } finally {
    closeSync(fd);
  }
}

async function withStagingDirectory<T>(parent: number, work: (dir: number) => Promise<T>) {
  const temp = Buffer.from(`.projects-${crypto.randomUUID()}\0`);
  if (symbols.mkdirat(parent, temp, 0o700) !== 0) throw new Error("Cannot stage project data");
  try {
    const dir = symbols.openat(parent, temp, constants.O_RDONLY | constants.O_DIRECTORY | constants.O_NOFOLLOW | closeOnExec, 0);
    if (dir < 0) throw new Error("Cannot pin staging directory");
    try {
      return await work(dir);
    } finally {
      symbols.unlinkat(dir, file, 0);
      closeSync(dir);
    }
  } finally {
    symbols.unlinkat(parent, temp, removeDirectory);
  }
}

type Snapshot = Awaited<ReturnType<typeof projectSource>>;

export async function publishProjects(home: string, snapshot: Snapshot, text: string) {
  let parent: number | undefined;
  try {
    await withCatalogProfile(home, profile => {
      if (profile.identity() !== snapshot.identity) throw new Error("Profile moved");
      parent = profile.pin();
      return Promise.resolve();
    });
    if (parent === undefined) throw new Error("Missing profile");
    const fd = parent;
    const stat = fstatSync(fd);
    if (stat.uid !== process.getuid?.() || (stat.mode & 0o022) !== 0) throw new Error("Untrusted profile");
    lockExclusiveDescriptor(fd, "profile");
    return await withStagingDirectory(fd, async dir => {
      stage(dir, text);
      const fresh = await withCatalogProfile(home, projectSource);
      if (fresh.identity !== snapshot.identity || fresh.text !== snapshot.text || fresh.goals.size !== snapshot.goals.size ||
          [...fresh.goals].some(id => !snapshot.goals.has(id))) return false;
      if (symbols[rename](dir, file, fd, file, snapshot.text === null ? exclusive : 0) !== 0) {
        throw new Error("Cannot publish project document");
      }
      return true;
    });
  } finally {
    if (parent !== undefined) closeSync(parent);
  }
}
