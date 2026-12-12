import { dlopen, type Pointer } from "bun:ffi";
import { closeSync, constants, fstatSync, openSync, readSync, realpathSync } from "node:fs";

const darwin = process.platform === "darwin";
const suffix = darwin && process.arch === "x64" ? "$INODE64" : "";
// Bun's fs.constants omits O_CLOEXEC. Keep pinned descriptors out of children.
const closeOnExec = darwin ? 0x1000000 : 0x80000;
const readFlags = constants.O_RDONLY | constants.O_NOFOLLOW | closeOnExec;
const directoryFlags = readFlags | constants.O_DIRECTORY;
const fileFlags = readFlags | constants.O_NONBLOCK;
const limit = 1024 * 1024;

function libc() {
  const library = darwin ? "/usr/lib/libSystem.B.dylib" : "libc.so.6";
  return dlopen(library, {
    openat: { args: ["i32", "cstring", "i32"], returns: "i32" },
    [`fdopendir${suffix}`]: { args: ["i32"], returns: "ptr" },
    [`readdir_r${suffix}`]: { args: ["ptr", "ptr", "ptr"], returns: "i32" },
    closedir: { args: ["ptr"], returns: "i32" },
  });
}

let library: ReturnType<typeof libc> | undefined;

function openChild(parent: number, name: string, flags: number) {
  if (!name || name === "." || name === ".." || /[/\0]/.test(name)) throw new Error("Invalid name");
  const { openat } = (library ??= libc()).symbols;
  const fd = openat(parent, Buffer.from(name + "\0"), flags);
  if (fd < 0) throw new Error("Cannot open catalog entry");
  return fd;
}

// fdopendir takes ownership. Use a fresh directory description for each
// bounded scan so enumeration never resolves the original pathname again.
function entries(parent: number) {
  const { symbols } = library ??= libc();
  const fd = symbols.openat(parent, Buffer.from(".\0"), directoryFlags);
  if (fd < 0) throw new Error("Cannot open catalog directory");
  const dir = symbols[`fdopendir${suffix}`](fd);
  if (!dir) {
    closeSync(fd);
    throw new Error("Cannot scan catalog directory");
  }
  try {
    // 64-bit Darwin dirent has d_namlen before d_type. Linux omits it.
    // This buffer fits either full struct, including Darwin's 1024-byte name.
    const offset = darwin ? 21 : 19;
    const entry = Buffer.alloc(2048);
    const result = Buffer.alloc(8);
    const files: string[] = [];
    for (let i = 0; i < 4099; i++) {
      if (symbols[`readdir_r${suffix}`](dir, entry, result) !== 0) throw new Error("Catalog scan failed");
      if (!result.readBigUInt64LE()) return files;
      const end = entry.indexOf(0, offset);
      if (end <= offset) throw new Error("Invalid directory entry");
      const name = new TextDecoder("utf8", { fatal: true, ignoreBOM: true }).decode(entry.subarray(offset, end));
      if (name !== "." && name !== "..") files.push(name);
    }
    throw new Error("Too many catalog entries");
  } finally {
    symbols.closedir(dir as Pointer);
  }
}

export type { CatalogDirectory };

class CatalogDirectory {
  private remaining = 8 * limit;
  constructor(private readonly fd: number) {}

  pin() {
    const { openat } = (library ??= libc()).symbols;
    const fd = openat(this.fd, Buffer.from(".\0"), directoryFlags);
    if (fd < 0) throw new Error("Cannot pin catalog directory");
    return fd;
  }

  identity() {
    const { dev, ino } = fstatSync(this.fd, { bigint: true });
    return `${dev}:${ino}`;
  }

  names() {
    return entries(this.fd);
  }

  read(name: string) {
    const fd = openChild(this.fd, name, fileFlags);
    try {
      const stat = fstatSync(fd, { bigint: true });
      if (!stat.isFile() || stat.nlink !== 1n || stat.size > Math.min(limit, this.remaining)) {
        throw new Error("Unsupported catalog file");
      }
      const bytes = Buffer.alloc(Number(stat.size));
      this.remaining -= bytes.length;
      let offset = 0;
      while (offset < bytes.length) {
        const count = readSync(fd, bytes, offset, bytes.length - offset, null);
        if (!count) throw new Error("Short catalog read");
        offset += count;
      }
      if (fstatSync(fd, { bigint: true }).ctimeNs !== stat.ctimeNs) throw new Error("Catalog file changed");
      return new TextDecoder("utf8", { fatal: true }).decode(bytes);
    } finally {
      closeSync(fd);
    }
  }

  async child<T>(name: string, work: (directory: CatalogDirectory) => Promise<T>): Promise<T> {
    const fd = openChild(this.fd, name, directoryFlags);
    try {
      const before = fstatSync(fd, { bigint: true });
      const value = await work(new CatalogDirectory(fd));
      const current = openChild(this.fd, name, directoryFlags);
      try {
        const after = fstatSync(current, { bigint: true });
        if (before.dev !== after.dev || before.ino !== after.ino || before.ctimeNs !== after.ctimeNs && (name === "profile" || name === "goals")) {
          throw new Error("Catalog directory changed");
        }
      } finally {
        closeSync(current);
      }
      return value;
    } finally {
      closeSync(fd);
    }
  }
}

export async function withCatalogProfile<T>(home: string, work: (profile: CatalogDirectory) => Promise<T>) {
  const components = home.split("/");
  if (components.shift() !== "" || components.length > 64) throw new Error("Invalid catalog root");
  const fd = openSync("/", directoryFlags);
  try {
    const visit = (dir: CatalogDirectory, index: number): Promise<T> => {
      if (index < components.length) return dir.child(components[index], child => visit(child, index + 1));
      // Reject case aliases on case-insensitive volumes. All content reads
      // remain relative to the pinned descriptors, even during a rename.
      if (realpathSync.native(home) !== home) throw new Error("Noncanonical catalog root");
      return dir.child("profile", work);
    };
    return await visit(new CatalogDirectory(fd), 0);
  } finally {
    closeSync(fd);
  }
}
