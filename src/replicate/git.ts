import { spawnSync } from "node:child_process";
import { createHash, randomUUID } from "node:crypto";
import { rm } from "node:fs/promises";
import { join } from "node:path";
import { isEnoent } from "../core/index";

/**
 * Git transport for home replication. Every command names the home's own
 * `.git` directory, so a home nested inside another work tree never writes to
 * the outer one, and replication state lives only under `refs/soma/replica/`:
 * the snapshot branch, its index and the working files are left alone.
 */
export interface ReplicaRefs {
  /** Short hash naming the destination (remote and branch). */
  key: string;
  /** The last tree this home exchanged with the destination. */
  base: string;
  /** The destination branch as last fetched. */
  remote: string;
}

/**
 * Refs are namespaced by destination, so pointing a replica at another remote
 * or branch starts an independent history: a commit made for one remote never
 * becomes an ancestor of what another remote receives.
 */
export function replicaRefs(remote: string, branch: string): ReplicaRefs {
  const key = createHash("sha256").update(`${remote}\n${branch}`).digest("hex").slice(0, 16);
  return { key, base: `refs/soma/replica/${key}/base`, remote: `refs/soma/replica/${key}/remote` };
}

const GIT_TIMEOUT_MS = 120_000;
const MAX_BUFFER = 512 * 1024 * 1024;
const BATCH_BYTES = 64 * 1024 * 1024;
const REPLICA_IDENTITY = {
  GIT_AUTHOR_NAME: "Soma Replica",
  GIT_AUTHOR_EMAIL: "soma-replica@localhost",
  GIT_COMMITTER_NAME: "Soma Replica",
  GIT_COMMITTER_EMAIL: "soma-replica@localhost",
};

export interface TreeEntry {
  path: string;
  mode: string;
  oid: string;
}

export class ReplicaGit {
  readonly gitDir: string;

  constructor(readonly somaHome: string) {
    this.gitDir = join(somaHome, ".git");
  }

  run(args: string[], options: { input?: string | Uint8Array; env?: Record<string, string>; allowFailure?: boolean } = {}): { status: number; stdout: string; stderr: string } {
    const result = spawnSync("git", [`--git-dir=${this.gitDir}`, ...args], {
      cwd: this.somaHome,
      input: options.input,
      encoding: "utf8",
      timeout: GIT_TIMEOUT_MS,
      maxBuffer: MAX_BUFFER,
      env: { ...process.env, GIT_TERMINAL_PROMPT: "0", LC_ALL: "C", ...options.env },
    });
    if (result.error !== undefined) {
      if (isEnoent(result.error)) throw new Error("git is not installed: home replication needs git on PATH.", { cause: result.error });
      throw new Error(`git ${args[0] ?? ""} could not run`, { cause: result.error });
    }
    const status = result.status ?? 1;
    if (status !== 0 && options.allowFailure !== true) {
      throw new Error(`git ${args[0] ?? ""} failed: ${(result.stderr || result.stdout).trim()}`);
    }
    return { status, stdout: result.stdout, stderr: result.stderr };
  }

  /** The commit a ref names, or `undefined` when the ref does not exist. */
  resolveRef(ref: string): string | undefined {
    const result = this.run(["rev-parse", "--verify", "--quiet", `${ref}^{commit}`], { allowFailure: true });
    return result.status === 0 ? result.stdout.trim() : undefined;
  }

  updateRef(ref: string, commit: string): void {
    this.run(["update-ref", ref, commit]);
  }

  deleteRef(ref: string): void {
    this.run(["update-ref", "-d", ref], { allowFailure: true });
  }

  /** Fetches the remote branch into `ref`; returns its commit, or `undefined` when the branch does not exist yet. */
  fetch(remote: string, branch: string, ref: string): string | undefined {
    const listed = this.run(["ls-remote", "--heads", remote, `refs/heads/${branch}`]).stdout.trim();
    if (listed === "") {
      this.deleteRef(ref);
      return undefined;
    }
    this.run(["fetch", "--quiet", "--no-tags", "--no-write-fetch-head", remote, `+refs/heads/${branch}:${ref}`]);
    return this.resolveRef(ref);
  }

  /** Blob ids already in the object store, out of `oids`. */
  existingObjects(oids: readonly string[]): Set<string> {
    if (oids.length === 0) return new Set();
    const output = this.run(["cat-file", "--batch-check"], { input: `${oids.join("\n")}\n` }).stdout;
    return new Set(output.split("\n").filter((line) => line !== "" && !line.endsWith(" missing")).map((line) => line.split(" ")[0] ?? ""));
  }

  /**
   * How many `url.<base>.insteadOf` / `pushInsteadOf` rules in any git config
   * this home sees would rewrite `remote`, so that git sends somewhere else.
   * Only the count leaves here: a rule's base may itself carry a credential.
   */
  urlRewriteCount(remote: string): number {
    const result = this.run(["config", "--null", "--get-regexp", "^url\\..*\\.(pushinsteadof|insteadof)$"], { allowFailure: true });
    // Exit 1 means no key matched; anything else is a real failure.
    if (result.status === 1) return 0;
    if (result.status !== 0) throw new Error(`git config failed: ${result.stderr.trim()}`);
    // With --null each record is `<key>\n<value>\0`; a key may hold spaces, never a newline.
    return result.stdout.split("\0").filter((record) => {
      const newline = record.indexOf("\n");
      return newline > 0 && remote.startsWith(record.slice(newline + 1));
    }).length;
  }

  /** Pushes without force: a remote that moved since the fetch rejects the push. */
  push(remote: string, branch: string, commit: string): void {
    this.run(["push", "--quiet", "--no-verify", remote, `${commit}:refs/heads/${branch}`]);
  }

  listTree(commit: string | undefined): Map<string, TreeEntry> {
    const entries = new Map<string, TreeEntry>();
    if (commit === undefined) return entries;
    const output = this.run(["ls-tree", "-r", "-z", "--full-tree", commit]).stdout;
    for (const record of output.split("\0")) {
      if (record === "") continue;
      const tab = record.indexOf("\t");
      const [mode = "", , oid = ""] = record.slice(0, tab).split(" ");
      const path = record.slice(tab + 1);
      entries.set(path, { path, mode, oid });
    }
    return entries;
  }

  readBlob(oid: string): Buffer {
    const blob = this.readBlobs([oid]).get(oid);
    if (blob === undefined) throw new Error(`git cat-file: ${oid} is not a stored blob`);
    return blob;
  }

  /**
   * Reads many blobs through `cat-file --batch`, in batches whose combined
   * size stays under `BATCH_BYTES`, so the limit applies per batch (and per
   * blob), never to the whole pull.
   */
  readBlobs(oids: readonly string[]): Map<string, Buffer> {
    const unique = [...new Set(oids)];
    const blobs = new Map<string, Buffer>();
    if (unique.length === 0) return blobs;
    const sizes = this.run(["cat-file", "--batch-check"], { input: `${unique.join("\n")}\n` }).stdout.split("\n");
    const batches: string[][] = [];
    let current: string[] = [];
    let currentBytes = 0;
    unique.forEach((oid, index) => {
      const [listed = "", type = "", size = ""] = (sizes[index] ?? "").split(" ");
      if (listed !== oid || type !== "blob") throw new Error(`git cat-file: ${oid} is not a stored blob`);
      const bytes = Number(size);
      if (current.length > 0 && currentBytes + bytes > BATCH_BYTES) {
        batches.push(current);
        current = [];
        currentBytes = 0;
      }
      current.push(oid);
      currentBytes += bytes;
    });
    if (current.length > 0) batches.push(current);
    for (const batch of batches) this.readBatch(batch, blobs);
    return blobs;
  }

  private readBatch(oids: readonly string[], into: Map<string, Buffer>): void {
    const result = spawnSync("git", [`--git-dir=${this.gitDir}`, "cat-file", "--batch"], {
      cwd: this.somaHome,
      input: `${oids.join("\n")}\n`,
      maxBuffer: MAX_BUFFER,
      timeout: GIT_TIMEOUT_MS,
    });
    if (result.error !== undefined) throw new Error("git cat-file --batch could not run", { cause: result.error });
    if (result.status !== 0) throw new Error(`git cat-file --batch failed: ${result.stderr.toString().trim()}`);
    const output = result.stdout;
    let offset = 0;
    for (const oid of oids) {
      const newline = output.indexOf(10, offset);
      const header = output.subarray(offset, newline).toString("utf8").split(" ");
      if (header[0] !== oid || header[1] !== "blob") throw new Error(`git cat-file --batch: ${oid} is not a stored blob`);
      const size = Number(header[2]);
      into.set(oid, oids.length === 1 ? output.subarray(newline + 1, newline + 1 + size) : Buffer.from(output.subarray(newline + 1, newline + 1 + size)));
      offset = newline + 1 + size + 1;
    }
  }

  writeBlob(content: Uint8Array): string {
    return this.run(["hash-object", "-w", "--stdin"], { input: content }).stdout.trim();
  }

  /** Writes a tree from entries through a throwaway index, leaving the home's own index untouched. */
  async writeTree(entries: readonly TreeEntry[]): Promise<string> {
    const indexFile = join(this.gitDir, `soma-replica-index-${randomUUID()}`);
    try {
      const env = { GIT_INDEX_FILE: indexFile };
      this.run(["read-tree", "--empty"], { env });
      if (entries.length > 0) {
        const info = entries.map((entry) => `${entry.mode} ${entry.oid}\t${entry.path}`).join("\0");
        this.run(["update-index", "-z", "--index-info"], { env, input: `${info}\0` });
      }
      return this.run(["write-tree"], { env }).stdout.trim();
    } finally {
      await rm(indexFile, { force: true });
    }
  }

  objectFormat(): ObjectFormat {
    const format = this.run(["rev-parse", "--show-object-format"]).stdout.trim();
    if (format !== "sha1" && format !== "sha256") throw new Error(`Unsupported git object format: ${format}`);
    return format;
  }

  treeOf(commit: string): string {
    return this.run(["rev-parse", `${commit}^{tree}`]).stdout.trim();
  }

  commitTree(tree: string, parent: string | undefined, message: string): string {
    const args = ["commit-tree", "--no-gpg-sign", tree, ...(parent === undefined ? [] : ["-p", parent]), "-m", message];
    return this.run(args, { env: REPLICA_IDENTITY }).stdout.trim();
  }
}

export type ObjectFormat = "sha1" | "sha256";

/** The git blob id of `content`, computed without a subprocess. */
export function blobOid(content: Uint8Array, format: ObjectFormat): string {
  return createHash(format).update(`blob ${content.byteLength}\0`).update(content).digest("hex");
}
