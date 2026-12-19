import { readFile, realpath, stat } from "node:fs/promises";
import { isAbsolute, relative, resolve, sep } from "node:path";
import { isEnoent, isInsidePath } from "../core/index";

/** Ceiling on one tool result's serialized text; a larger result is refused, not truncated. */
export const MCP_RESPONSE_BYTE_BUDGET = 16_384;
/** Share of the response budget one page of a body or list may fill. */
export const MCP_PAGE_BYTE_BUDGET = 12_288;

/** A tool failure whose message is safe to return: it carries no file content. */
export class McpToolError extends Error {
  override name = "McpToolError";
}

export type ScopePredicate = (segments: readonly string[]) => boolean;

function segmentsUnder(root: string, path: string): string[] {
  return relative(root, path).split(sep);
}

function isScoped(root: string, path: string, allowed: ScopePredicate): boolean {
  return path !== root && isInsidePath(path, root) && allowed(segmentsUnder(root, path));
}

function hasErrorCode(error: unknown, code: string): boolean {
  return typeof error === "object" && error !== null && "code" in error && error.code === code;
}

/**
 * Resolve a client-supplied relative path to a regular file under `root`. The
 * check runs on the lexical path and again on the real path, so neither `..`
 * nor a symlink reaches a file outside `root` or outside the `allowed` scope.
 */
export async function resolveScopedFile(root: string, requested: string, allowed: ScopePredicate = () => true): Promise<string> {
  const label = clip(requested, 200);
  const refusal = new McpToolError(`Path is out of scope: ${label}`);
  if (requested.trim() === "" || isAbsolute(requested) || requested.includes("\0")) throw refusal;
  const lexical = resolve(root, requested);
  if (!isScoped(root, lexical, allowed)) throw refusal;

  let realRoot: string;
  let real: string;
  try {
    [realRoot, real] = await Promise.all([realpath(root), realpath(lexical)]);
  } catch (error) {
    if (isEnoent(error) || hasErrorCode(error, "ENOTDIR")) throw new McpToolError(`Not found: ${label}`, { cause: error });
    throw error;
  }
  if (!isScoped(realRoot, real, allowed)) throw refusal;
  if (!(await stat(real)).isFile()) throw new McpToolError(`Not a file: ${label}`);
  return real;
}

export function clip(text: string, max: number): string {
  return text.length <= max ? text : `${text.slice(0, max - 1)}…`;
}

export function readCursor(value: unknown): number {
  if (value === undefined) return 0;
  if (typeof value !== "string" || !/^\d{1,9}$/.test(value)) {
    throw new McpToolError("cursor must be a nextCursor value from an earlier call.");
  }
  return Number(value);
}

export function readLimit(value: unknown, fallback: number, max: number): number {
  if (value === undefined) return fallback;
  if (typeof value !== "number" || !Number.isInteger(value) || value < 1 || value > max) {
    throw new McpToolError(`limit must be an integer from 1 to ${max}.`);
  }
  return value;
}

/** Bytes `value` costs on the wire: the payload is JSON inside the reply's JSON `text` field. */
function wireBytes(value: unknown): number {
  return Buffer.byteLength(JSON.stringify(JSON.stringify(value)));
}

/** One page of `items` from `start`, capped by `limit` and by the page byte budget. */
export function pageList<T>(items: readonly T[], start: number, limit: number): { items: T[]; nextCursor?: string } {
  if (start > items.length) throw new McpToolError("cursor is past the end of the list.");
  const page: T[] = [];
  let bytes = 0;
  for (const item of items.slice(start, start + limit)) {
    const size = wireBytes(item);
    if (page.length > 0 && bytes + size > MCP_PAGE_BYTE_BUDGET) break;
    page.push(item);
    bytes += size;
  }
  const next = start + page.length;
  return next < items.length ? { items: page, nextCursor: String(next) } : { items: page };
}

/** One page of `text` from character `start`, sized so its wire form fits the page byte budget. */
export function pageText(text: string, start: number): { text: string; nextCursor?: string } {
  if (start > text.length) throw new McpToolError("cursor is past the end of the text.");
  let end = Math.min(text.length, start + MCP_PAGE_BYTE_BUDGET);
  if (wireBytes(text.slice(start, end)) > MCP_PAGE_BYTE_BUDGET) {
    let fits = start;
    while (fits < end) {
      const middle = Math.ceil((fits + end) / 2);
      if (wireBytes(text.slice(start, middle)) <= MCP_PAGE_BYTE_BUDGET) fits = middle;
      else end = middle - 1;
    }
    end = fits;
  }
  if (end < text.length && end > start && /[\uD800-\uDBFF]/.test(text.charAt(end - 1))) end -= 1;
  const page = text.slice(start, end);
  return end < text.length ? { text: page, nextCursor: String(end) } : { text: page };
}

/** One page of a scoped text file; a file holding a NUL byte is refused as binary. */
export async function readScopedTextPage(
  root: string,
  requested: string,
  allowed: ScopePredicate,
  start: number,
): Promise<{ totalChars: number; text: string; nextCursor?: string }> {
  const content = await readFile(await resolveScopedFile(root, requested, allowed), "utf8");
  if (content.includes("\0")) throw new McpToolError(`Not a text file: ${clip(requested, 200)}`);
  return { totalChars: content.length, ...pageText(content, start) };
}
