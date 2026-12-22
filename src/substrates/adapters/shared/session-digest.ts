/**
 * The SessionEnd digest fallback every substrate shares: it decides whether a
 * transcript may be read, skips sub-agents and sessions that already have a
 * digest, and writes the note through governed memory. An adapter supplies
 * where its transcripts live and how one becomes a digest body.
 */
import { constants as fsConstants, createReadStream } from "node:fs";
import { lstat, open } from "node:fs/promises";
import { homedir } from "node:os";
import { isAbsolute, join, relative, resolve, sep } from "node:path";
import { isEnoent } from "../../../core/index";
import type { SubstrateId } from "../../../core/types";
import { registerSessionEndTranscriptHandler, type SessionEndDigestOutcome } from "../../../home/lifecycle-registry";
import { hasSessionDigest, writeSessionDigest } from "../../../memory/memory-episodic";
import type { SomaMemoryDigestResult } from "../../../memory/types";

/** Folds the lines of one transcript into a digest body. */
export interface DigestBuilder {
  addLine: (raw: string) => void;
  /** The body, or `undefined` when the session is too thin for a digest. */
  render: () => string | undefined;
}

export interface SessionDigestAdapter {
  substrate: SubstrateId;
  /** The substrate's name in result reasons. */
  label: string;
  /** Recorded on the note, so recall shows that no assistant wrote the body. */
  provenance: `tool:${string}`;
  transcriptRoot: (homeDir: string) => string;
  /** Whether a transcript may sit in these folders below the root (`[]` is the root itself). */
  allowsFolders: (folders: readonly string[]) => boolean;
  /** The outcome this substrate reports for a transcript that does not exist. */
  missingTranscript: Extract<SessionEndDigestOutcome, "refused" | "unreadable">;
  newDigest: () => DigestBuilder;
}

export interface SessionDigestOptions {
  homeDir?: string;
  somaHome?: string;
  substrate?: SubstrateId;
  now?: Date;
  sessionId: string;
  /** Hook-controlled, so it is checked against the transcript root before it is read. */
  transcriptPath: string;
  /** Overrides the adapter's transcript root. */
  transcriptRoot?: string;
  /** Sub-agent markers from the hook payload. An unmarked sub-agent is not detected. */
  subagentId?: string;
  subagentType?: string;
  /** Write even for a marked sub-agent. */
  forcePrimary?: boolean;
  /** Suppress the digest; wins over `forcePrimary`. */
  forceSubagent?: boolean;
}

export interface SessionDigestResult {
  outcome: SessionEndDigestOutcome;
  /** Present when a write or a lost write race happened. */
  digest?: SomaMemoryDigestResult;
  reason: string;
}

export type SessionDigestWriter = (options: SessionDigestOptions) => Promise<SessionDigestResult>;

type TranscriptCheck =
  | { status: "readable"; path: string }
  | { status: "refused" }
  | { status: "missing" | "unreadable"; detail: string };

function errorDetail(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

function isAbsent(error: unknown): boolean {
  return isEnoent(error) || (error instanceof Error && "code" in error && error.code === "ENOTDIR");
}

/**
 * The one containment rule: an absolute `.jsonl` path below the root, in folders
 * the substrate uses, naming a regular file with no symlink between the root and
 * it. The root itself may be a symlink. Returns the normalized path, because the
 * raw one can reach another file through `link/..`.
 */
async function checkTranscript(adapter: SessionDigestAdapter, options: SessionDigestOptions): Promise<TranscriptCheck> {
  const root = resolve(options.transcriptRoot ?? adapter.transcriptRoot(options.homeDir ?? homedir()));
  const path = resolve(options.transcriptPath);
  const rel = relative(root, path);
  if (!isAbsolute(options.transcriptPath) || !options.transcriptPath.endsWith(".jsonl")) return { status: "refused" };
  if (rel === "" || rel.startsWith("..") || isAbsolute(rel)) return { status: "refused" };
  const segments = rel.split(sep);
  if (!adapter.allowsFolders(segments.slice(0, -1))) return { status: "refused" };

  try {
    let current = root;
    for (const segment of segments) {
      current = join(current, segment);
      if ((await lstat(current)).isSymbolicLink()) return { status: "refused" };
    }
    return (await lstat(path)).isFile() ? { status: "readable", path } : { status: "refused" };
  } catch (error) {
    return { status: isAbsent(error) ? "missing" : "unreadable", detail: errorDetail(error) };
  }
}

/** Streams the transcript, so a long session is never held in memory whole. */
async function digestFile(path: string, digest: DigestBuilder): Promise<string | undefined> {
  const handle = await open(path, fsConstants.O_RDONLY | fsConstants.O_NOFOLLOW);
  try {
    let partial = "";
    for await (const chunk of createReadStream("", { fd: handle.fd, encoding: "utf8", autoClose: false })) {
      const [end = "", ...rest] = String(chunk).split("\n");
      partial += end;
      for (const next of rest) {
        digest.addLine(partial);
        partial = next;
      }
    }
    digest.addLine(partial);
    return digest.render();
  } finally {
    await handle.close();
  }
}

/** The digest body of a transcript already in memory. */
export function digestText(transcript: string, digest: DigestBuilder): string | undefined {
  for (const line of transcript.split("\n")) digest.addLine(line);
  return digest.render();
}

/**
 * Registers the adapter's fallback with the session-end lifecycle and returns
 * it. The writer reports every transcript problem as an outcome; it throws only
 * when Soma's own memory cannot be read or written.
 */
export function registerSessionDigest(adapter: SessionDigestAdapter): SessionDigestWriter {
  const write: SessionDigestWriter = async (options) => {
    const isMarked = [options.subagentId, options.subagentType].some((marker) => (marker ?? "").trim().length > 0);
    if (options.forceSubagent === true || (options.forcePrimary !== true && isMarked)) {
      return { outcome: "suppressed", reason: `${adapter.label} sub-agent session (ADR 0014) — no fallback digest written` };
    }

    const check = await checkTranscript(adapter, options);
    if (check.status === "refused" || (check.status === "missing" && adapter.missingTranscript === "refused")) {
      return {
        outcome: "refused",
        reason: `transcript path is outside the allowed ${adapter.label} transcript layout or not a regular .jsonl file: ${options.transcriptPath}`,
      };
    }

    const { homeDir, somaHome, sessionId } = options;
    if (await hasSessionDigest({ homeDir, somaHome, sessionId })) {
      return { outcome: "duplicate", reason: "a digest already exists for this session — no-op (no transcript read)" };
    }

    const unreadable = (detail: string): SessionDigestResult => ({
      outcome: "unreadable",
      reason: `transcript could not be read at ${options.transcriptPath} (${detail})`,
    });
    if (check.status !== "readable") return unreadable(check.detail);
    let body: string | undefined;
    try {
      body = await digestFile(check.path, adapter.newDigest());
    } catch (error) {
      return unreadable(errorDetail(error));
    }
    if (body === undefined) {
      return { outcome: "skipped", reason: "transcript has too few principal prompts for a fallback digest" };
    }

    const digest = await writeSessionDigest({
      homeDir,
      somaHome,
      substrate: options.substrate ?? adapter.substrate,
      now: options.now,
      sessionId,
      body,
      lifecycleEvent: "session-end",
      provenance: adapter.provenance,
    });
    return digest.created
      ? { outcome: "written", digest, reason: `wrote a deterministic ${adapter.label} session-end fallback digest` }
      : { outcome: "duplicate", digest, reason: "a digest already exists for this session — no-op" };
  };

  registerSessionEndTranscriptHandler(adapter.substrate, async (input) => {
    const { outcome, digest } = await write(input);
    return { outcome, path: digest?.path };
  });
  return write;
}
